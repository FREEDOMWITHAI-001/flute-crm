// The assistant answers every area (Sai 21 Dec "make sure that the bot will respond all ... not only masterclass, it will
// tell about everything"), and writes drafts to copy. In-memory Postgres (PGlite); OpenAI is mocked, nothing leaves the test.
import { test, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { initDb, q, q1, db } from "../server/db.js";
import { invalidate } from "../server/store.js";
import { invalidateKit } from "../server/kit.js";
import { runTool, runChat, setChatFetch, ROLE_TOOLS, systemPrompt, stepDetail } from "../server/chat.js";
import { todayIst, addDays } from "../server/time.js";

const ADMIN = { id: 1, role: "Admin", name: "Harsh" }, VIEWER = { id: 2, role: "Viewer", name: "Vera" }, TEAM = { id: 3, role: "Team member", name: "Tara" };
const ids = {};

const india = {
  key: "india:2026-12-13", market: "india", day: "2026-12-13", start: "2026-12-13T05:30:00.000Z",
  registered: 120, joined: 70, ncRegistered: 100, ncJoined: 60, paid: 9, already: 20, avgMin: 52,
  segments: { missed: 30, came8pm: 10, left_unpaid: 15, left_paid: 2, stayed_unpaid: 30, stayed_paid: 6, late_unpaid: 6, late_paid: 1 },
  bySrc: { fb: { minutes: 2000 }, organic: { minutes: 1640 } },
  by: {
    source: { "Facebook / Instagram ads": { registered: 80, joined: 45, missed: 25, came8pm: 8, stayed: 28, paid: 7 }, Organic: { registered: 20, joined: 15, missed: 5, came8pm: 2, stayed: 8, paid: 2 } },
    platform: { Facebook: { registered: 50, joined: 30, missed: 15, came8pm: 5, stayed: 18, paid: 4 } }, placement: {}
  }
};
const repeat = {
  key: "repeat:2026-12-13", market: "repeat", day: "2026-12-13", start: "2026-12-13T14:30:00.000Z",
  registered: 30, joined: 20, ncRegistered: 25, ncJoined: 18, paid: 2, already: 5, avgMin: 40,
  segments: { missed: 7, came8pm: 0, left_unpaid: 5, left_paid: 0, stayed_unpaid: 10, stayed_paid: 2, late_unpaid: 1, late_paid: 0 },
  bySrc: { zoom: { minutes: 800 } }, by: { source: {}, platform: {}, placement: {} }
};

before(async () => {
  for (const k of ["KIT_API_KEY", "GOSURILA_API_KEY", "AISENSY_PROJECT_ID", "AISENSY_PROJECT_PWD", "OPENAI_API_KEY"]) delete process.env[k];
  await initDb({ dataDir: ":memory:" });
  for (const u of [ADMIN, VIEWER, TEAM]) await q(`INSERT INTO users (id, email, name, role, password_hash) VALUES ($1, $2, $3, $4, 'x')`, [u.id, `${u.name.toLowerCase()}@example.com`, u.name, u.role]);
  ids.asha = (await q1(`INSERT INTO learners (source_key, name, email, phone, country, payment_date, platform, status)
    VALUES ('test:asha', 'Asha Rao', 'asha@example.com', '+91 9820000001', 'India', $1, 'TagMango', 'paid') RETURNING id`, [addDays(todayIst(), -20)])).id;
  ids.batch = (await q1(`INSERT INTO batches (name, start_date) VALUES ('Current batch', $1) RETURNING id`, [addDays(todayIst(), -14)])).id;
  await q(`INSERT INTO call_logs (learner_id, batch_id, phase, caller_name, outcome) VALUES ($1, $2, 'Phase 1', 'Tara', 'No answer')`, [ids.asha, ids.batch]);
  // Masterclass: the saved numbers (what the Masterclass page reads)
  await q(`INSERT INTO mc_report (key, row, people, curve, built_at) VALUES ('_meta', $1, '[]', '{}', now())`, [JSON.stringify({ builtAt: "2026-12-14T00:00:00.000Z", upcoming: [{ kind: "india", day: "2026-12-20", registered: 44 }] })]);
  for (const r of [india, repeat]) await q(`INSERT INTO mc_report (key, row, people, curve, built_at) VALUES ($1, $2, '[]', '{}', now())`, [r.key, JSON.stringify(r)]);
  // Kit: one person, one tag, one email she opened and clicked
  await q(`INSERT INTO kit_state (key, done_at) VALUES ('people', now()), ('emails', now())`);
  await q(`INSERT INTO kit_people (id, email, first_name, state, created_at) VALUES (1, 'asha@example.com', 'Asha', 'active', '2026-11-01')`);
  await q(`INSERT INTO kit_tags (id, kind, name) VALUES (10, 'tag', '13December2026-FW')`);
  await q(`INSERT INTO kit_people_tags (person_id, tag_id, tagged_at) VALUES (1, 10, '2026-12-10')`);
  await q(`INSERT INTO kit_emails (id, subject, send_at, status, recipients, opened, clicks, unsubscribes, open_rate, click_rate)
    VALUES (100, 'Hi {{ subscriber.first_name }}, class today', '2026-12-12T04:00:00Z', 'completed', 500, 210, 37, 3, 42, 7.4)`);
  await q(`INSERT INTO kit_opens (email_id, person_id, clicked) VALUES (100, 1, true)`);
  // WhatsApp: one chat waiting for our reply
  ids.thread = (await q1(`INSERT INTO wa_threads (phone, learner_id, name, last_at, last_in_at, pending_since, preview, last_dir, unread)
    VALUES ('919820000001', $1, 'Asha Rao', now(), now(), now(), 'When is the class?', 'in', 1) RETURNING id`, [ids.asha])).id;
  await q(`INSERT INTO wa_messages (thread_id, dir, kind, body, status, sent_by, sent_by_name, created_at) VALUES
    ($1, 'out', 'text', 'Hello Asha', 'read', 1, 'Harsh', now() - interval '1 hour'),
    ($1, 'in', 'text', 'When is the class?', NULL, NULL, NULL, now())`, [ids.thread]);
  invalidate();
  invalidateKit();
});

after(async () => { setChatFetch(null); await db().close(); });
beforeEach(() => setChatFetch(async () => { throw new Error("unexpected OpenAI call"); }));

const NOT_ALLOWED = { error: "not allowed for your role" };

test("RULE the assistant has a look-up for every area: Masterclass, Kit, GoSurila, calls, Customers, journey, WhatsApp (Sai 21 Dec)", () => {
  for (const t of ["masterclass_list", "masterclass_detail", "email_summary", "email_list", "email_person", "gosurila_summary", "call_stats", "customers_search", "person_journey", "whatsapp_inbox", "whatsapp_chat", "whatsapp_stats", "ceo_overview", "ceo_marketing", "ceo_masterclass", "ceo_diamond", "ceo_opportunities", "ceo_ads", "ceo_money", "roas_simulator"]) {
    assert.ok(ROLE_TOOLS.Admin.includes(t), `Admin has ${t}`);
  }
  // Viewers: numbers pages only; Team members: their call lists, a learner's emails and the WhatsApp inbox
  assert.deepEqual(ROLE_TOOLS.Viewer.filter(t => !["list_batches", "batch_overview", "list_counts", "week_query", "retention_detail", "session_summary", "app_help"].includes(t)).sort(),
    ["ceo_ads", "ceo_diamond", "ceo_marketing", "ceo_masterclass", "ceo_money", "ceo_opportunities", "ceo_overview", "email_list", "email_summary", "flute_dispatch", "gosurila_analytics", "gosurila_summary", "masterclass_detail", "masterclass_list", "roas_simulator"]); // + the CEO numbers (29 Dec)
  assert.deepEqual(ROLE_TOOLS["Team member"].filter(t => !["list_counts", "find_learner", "learner_details", "app_help"].includes(t)).sort(),
    ["call_stats", "email_person", "whatsapp_chat", "whatsapp_inbox"]);
});

test("masterclass_list: the page's numbers (already customers left out), totals over every match, avg = minutes ÷ who came; Team blocked", async () => {
  const r = await runTool("masterclass_list", {}, ADMIN);
  assert.equal(r.matched, 2);
  assert.deepEqual(r.masterclasses.map(m => m.key), ["repeat:2026-12-13", "india:2026-12-13"]);
  const ind = r.masterclasses[1];
  assert.deepEqual([ind.type, ind.registered, ind.came, ind.missed, ind.missedButCameAt8pm, ind.stayed45Plus, ind.leftBefore45, ind.joinedLate, ind.bought, ind.alreadyCustomers],
    ["India 11 am", 100, 60, 30, 10, 36, 17, 7, 9, 20]);
  assert.equal(r.totals.registered, 125);
  assert.equal(r.totals.came, 78);
  assert.equal(r.totals.bought, 11);
  assert.equal(r.totals.avgMinutes, 49); // (2000 + 1640 + 800) ÷ (70 + 20)
  assert.deepEqual(r.upcoming, [{ day: "2026-12-20", type: "India 11 am", signedUpSoFar: 44 }]);
  assert.equal((await runTool("masterclass_list", { type: "intl" }, ADMIN)).matched, 0);
  assert.equal((await runTool("masterclass_list", { type: "india", from: "2026-12-01", to: "2026-12-31" }, ADMIN)).matched, 1);
  assert.equal((await runTool("masterclass_list", {}, VIEWER)).totals.registered, 125, "Viewers see the numbers");
  assert.deepEqual(await runTool("masterclass_list", {}, TEAM), NOT_ALLOWED);
});

test("masterclass_detail: one masterclass by key or day + type, Harsh's groups and the split by source", async () => {
  const r = await runTool("masterclass_detail", { key: "india:2026-12-13" }, VIEWER);
  assert.equal(r.came, 60);
  assert.equal(r.groups["Attended 45+ min, paid"], 6);
  assert.equal(r.groups["Missed 11 am, came at 8 pm"], 10);
  assert.deepEqual(r.bySource["Facebook / Instagram ads"], { registered: 80, came: 45, missed: 25, cameAt8pm: 8, stayed45Plus: 28, bought: 7 });
  assert.equal(r.byPlatform.Facebook.registered, 50);
  assert.equal((await runTool("masterclass_detail", { day: "2026-12-13", type: "repeat" }, ADMIN)).registered, 25);
  assert.match((await runTool("masterclass_detail", { key: "intl:2026-01-01" }, ADMIN)).error, /isn't in the data/);
  assert.deepEqual(await runTool("masterclass_detail", { key: india.key }, TEAM), NOT_ALLOWED);
});

test("email_summary + email_list: Kit numbers for Admin and Viewer (no people), subject without Kit's placeholder; Team blocked", async () => {
  const s = await runTool("email_summary", {}, VIEWER);
  assert.equal(s.peopleInKit.total, 1);
  assert.equal(s.peopleInKit.active, 1);
  assert.equal(s.emails.sent, 1);
  assert.equal(s.emails.recipients, 500);
  assert.equal(s.emails.opened, 210);
  assert.ok(s.biggestTags.some(t => t.name === "13December2026-FW" && t.n === 1));
  assert.ok(s.tagChecks.length > 0 && s.tagChecks.every(c => typeof c.check === "string" && typeof c.count === "number"), "counts survive the Viewer filter");
  const l = await runTool("email_list", { query: "class" }, VIEWER);
  assert.equal(l.matched, 1);
  assert.deepEqual([l.emails[0].subject, l.emails[0].sentOn, l.emails[0].opened, l.emails[0].clicks], ["Hi (name), class today", "2026-12-12", 210, 37]);
  assert.equal((await runTool("email_list", { query: "nothing like this" }, ADMIN)).matched, 0);
  assert.ok(!JSON.stringify(s).includes("asha@example.com"), "no emails in the Viewer's numbers");
  assert.deepEqual(await runTool("email_summary", {}, TEAM), NOT_ALLOWED);
  assert.deepEqual(await runTool("email_list", {}, TEAM), NOT_ALLOWED);
});

test("email_person: one person's Kit tags and opened emails; Viewer blocked; a caller only for people on their call lists", async () => {
  const p = await runTool("email_person", { email: " Asha@Example.com " }, ADMIN);
  assert.equal(p.inKit, true);
  assert.equal(p.state, "active");
  assert.deepEqual(p.tags, [{ tag: "13December2026-FW", on: "2026-12-10" }]);
  assert.deepEqual(p.opened, [{ subject: "Hi (name), class today", sentOn: "2026-12-12", clicked: true }]);
  assert.equal((await runTool("email_person", { email: "nobody@example.com" }, ADMIN)).inKit, false);
  assert.deepEqual(await runTool("email_person", { email: "asha@example.com" }, VIEWER), NOT_ALLOWED);
  assert.match((await runTool("email_person", { email: "nobody@example.com" }, TEAM)).error, /isn't on your call lists/);
});

test("gosurila_summary: Admin and Viewer, says plainly when GoSurila is not connected; Team blocked", async () => {
  assert.deepEqual(await runTool("gosurila_summary", {}, VIEWER), { connected: false, message: "GoSurila is not connected." });
  assert.deepEqual(await runTool("gosurila_summary", {}, TEAM), NOT_ALLOWED);
});

test("call_stats: calls this week and last week for a batch (Admin and Team member, like the page); Viewer blocked", async () => {
  const r = await runTool("call_stats", {}, TEAM);
  assert.equal(r.batch.id, ids.batch);
  for (const k of ["made", "people", "reached", "willRejoin"]) assert.equal(typeof r.thisWeek[k], "number");
  assert.equal(typeof r.lastWeek.cameOnSunday, "number");
  assert.ok(r.nextLevel.p1 && r.nextLevel.p2);
  assert.ok(!r.error);
  assert.deepEqual(await runTool("call_stats", {}, VIEWER), NOT_ALLOWED);
});

test("customers_search: the Customers list (Admin only), how many match and the first 10", async () => {
  const r = await runTool("customers_search", { query: "asha" }, ADMIN);
  assert.equal(r.matched, 1);
  assert.deepEqual([r.firstTen[0].name, r.firstTen[0].email, r.firstTen[0].status, r.firstTen[0].region, r.firstTen[0].callsMade], ["Asha Rao", "asha@example.com", "paid", "India", 1]);
  assert.equal((await runTool("customers_search", { status: "refunded" }, ADMIN)).matched, 0);
  assert.deepEqual(await runTool("customers_search", {}, VIEWER), NOT_ALLOWED);
  assert.deepEqual(await runTool("customers_search", {}, TEAM), NOT_ALLOWED);
});

test("person_journey: one person's whole journey (Admin only): learner, Kit, WhatsApp and calls on one timeline", async () => {
  const r = await runTool("person_journey", { email: "asha@example.com", phone: "+91 98200 00001" }, ADMIN);
  assert.equal(r.name, "Asha Rao");
  assert.deepEqual(r.learners, [{ id: ids.asha, name: "Asha Rao" }]);
  assert.equal(r.kit.inKit, true);
  assert.equal(r.kit.emailsClicked, 1);
  const what = r.latestEvents.map(e => e.what);
  assert.ok(what.some(w => /^WhatsApp from them: When is the class\?/.test(w)), "WhatsApp is on the timeline");
  assert.ok(what.some(w => w === "Call: No answer"), "calls are on the timeline");
  assert.ok(what.some(w => /Opened and clicked the email/.test(w)), "Kit emails are on the timeline");
  assert.equal(r.events, what.length);
  assert.match((await runTool("person_journey", {}, ADMIN)).error, /Give an email or a phone/);
  assert.deepEqual(await runTool("person_journey", { email: "asha@example.com" }, TEAM), NOT_ALLOWED);
  assert.deepEqual(await runTool("person_journey", { email: "asha@example.com" }, VIEWER), NOT_ALLOWED);
});

test("WhatsApp tools are off unless CHAT_WHATSAPP=1 (Sai 21 Dec: live apart from WhatsApp)", async () => {
  delete process.env.CHAT_WHATSAPP;
  assert.deepEqual(await runTool("whatsapp_inbox", {}, TEAM), NOT_ALLOWED);
  assert.deepEqual(await runTool("whatsapp_inbox", {}, ADMIN), NOT_ALLOWED);
});

test("WhatsApp: inbox and one chat for Admin and Team member (read only), replies per team member for Admin; Viewer blocked", async (t) => {
  process.env.CHAT_WHATSAPP = "1"; t.after(() => { delete process.env.CHAT_WHATSAPP; });
  const inbox = await runTool("whatsapp_inbox", { filter: "waiting" }, TEAM);
  assert.deepEqual(inbox.chats, { all: 1, waiting: 1, unread: 1 });
  assert.deepEqual([inbox.firstTen[0].chatId, inbox.firstTen[0].name, inbox.firstTen[0].lastMessage, inbox.firstTen[0].from], [ids.thread, "Asha Rao", "When is the class?", "them"]);
  const chat = await runTool("whatsapp_chat", { chatId: ids.thread }, TEAM);
  assert.equal(chat.messages, 2);
  assert.deepEqual(chat.latest.map(m => [m.from, m.text]), [["Harsh", "Hello Asha"], ["them", "When is the class?"]]);
  assert.equal(chat.latest[0].status, "read");
  assert.equal((await runTool("whatsapp_chat", { phone: "98200 00001" }, ADMIN)).chatId, ids.thread, "found by phone");
  assert.match((await runTool("whatsapp_chat", { chatId: 999 }, ADMIN)).error, /No WhatsApp chat/);
  const st = await runTool("whatsapp_stats", { from: addDays(todayIst(), -1) }, ADMIN);
  assert.equal(st.waitingNow, 1);
  assert.equal(st.byTeamMember[0].name, "Harsh");
  assert.equal(st.byTeamMember[0].sent, 1);
  assert.deepEqual(await runTool("whatsapp_stats", {}, TEAM), NOT_ALLOWED);
  for (const t of ["whatsapp_inbox", "whatsapp_chat"]) assert.deepEqual(await runTool(t, { chatId: ids.thread }, VIEWER), NOT_ALLOWED);
  // never a send: the WhatsApp look-ups only read
  assert.equal((await q1(`SELECT count(*)::int AS n FROM wa_messages`)).n, 2);
});

test("RULE the assistant's rules: every area, drafts in ```draft blocks, Masterclass and emails are not 'locked' (Sai 21 Dec)", async () => {
  const p = await systemPrompt(ADMIN);
  assert.doesNotMatch(p, /inside the Hackathon attendance app/);
  assert.match(p, /AREAS YOU CAN ANSWER.*Masterclass.*Kit.*GoSurila.*Customers.*WhatsApp/);
  const locked = p.split("\n").find(l => l.startsWith("LOCKED MODULES"));
  assert.doesNotMatch(locked, /marketing/);
  assert.match(locked, /Masterclass, emails \(Kit\), GoSurila and WhatsApp are open/);
  assert.match(p, /DRAFTS: .*always write it.*```draft.*\{name\}.*no em dashes.*never make up a number, date, time, price or link.*\[link\]/);
  assert.match(p, /THE ONE RULE/);
  assert.match(await systemPrompt(TEAM), /WhatsApp inbox/);
  assert.equal(stepDetail({ key: "india:2026-12-13" }), "India 11 am 2026-12-13");
  assert.equal(stepDetail({ from: "2026-12-01", to: "2026-12-31", type: "intl" }), "International · 2026-12-01 to 2026-12-31");
});

// ---- Drafts through the whole chat turn (OpenAI mocked)
const reply = t => new Response(JSON.stringify({ choices: [{ message: { role: "assistant", content: t } }] }), { status: 200, headers: { "Content-Type": "application/json" } });
const toolCall = (name, args) => new Response(JSON.stringify({ choices: [{ message: { role: "assistant", content: null, tool_calls: [{ id: "c1", type: "function", function: { name, arguments: JSON.stringify(args) } }] } }] }), { status: 200, headers: { "Content-Type": "application/json" } });
function mock(...steps) {
  let i = 0;
  setChatFetch(async () => steps[Math.min(i++, steps.length - 1)]());
}

test("RULE a draft with the user's own numbers and gaps like [link] is shown as written (Sai 21 Dec)", async () => {
  mock(() => reply("Here is a WhatsApp reply:\n```draft\nHi {name}, the class is on Sunday at 7 pm. Join here: [link]\n```"));
  const r = await runChat({ messages: [{ role: "user", content: "Draft a reply to Asha: class is Sunday 7 pm" }], user: ADMIN, apiKey: "k" });
  assert.equal(r.checked, true);
  assert.match(r.reply, /```draft\nHi \{name\}, the class is on Sunday at 7 pm/);
});

test("RULE a draft may use numbers from the data looked up, never made-up ones (no prices, dates or links invented)", async () => {
  mock(() => toolCall("masterclass_list", { type: "india" }), () => reply("Draft for the team:\n```draft\nSubject: Last Sunday\n\nHi {name}, 60 people came and 9 bought.\n```"));
  const ok = await runChat({ messages: [{ role: "user", content: "write an email about last masterclass" }], user: ADMIN, apiKey: "k" });
  assert.equal(ok.checked, true, ok.reply);
  mock(() => reply("```draft\nHi {name}, the fee is Rs 4,999 and the next class is on 27 Dec.\n```"));
  const bad = await runChat({ messages: [{ role: "user", content: "write a reply to Asha" }], user: ADMIN, apiKey: "k" });
  assert.equal(bad.checked, false);
  assert.deepEqual(bad.held, ["4,999", "27"]);
  assert.doesNotMatch(bad.reply, /4,999/);
});
