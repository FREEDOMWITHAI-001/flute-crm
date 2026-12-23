// Kit (email), read-only (Sai 19 Dec: "check everything, match everything, don't change any for now").
// The tag check, the "opened the email before the class -> came" link, the email audience in words, and the sync:
// it must only read from Kit (GET, or the subscriber search), and it must save people, tags, emails and opens.
import { test, before } from "node:test";
import assert from "node:assert/strict";
import { initDb, q } from "../server/db.js";
import { tagCheck, emailEffect, audienceOf, classStartOf, KIT_TAGS, tagKey, syncKit, kitSummary, kitPerson, kitCheckPeople, kitEmails, kitEmailPeople, invalidateKit } from "../server/kit.js";

const kitOf = (state, tags) => ({ state, first_name: "", tags: new Map(Object.entries(tags).map(([n, at]) => [tagKey(n), { name: n, at }])) });
const I = KIT_TAGS.india, X = KIT_TAGS.intl;

test("tag check: buyer still tagged Missed, buyer with no Paid tag, buyer not in Kit", () => {
  const kit = new Map([
    ["a@x.com", kitOf("active", { [I.paid]: "2026-09-01T00:00:00Z", [I.missed]: "2026-11-10T00:00:00Z" })],
    ["b@x.com", kitOf("active", { [I.lead]: "2026-12-01T00:00:00Z" })],
    ["gone@x.com", kitOf("cancelled", { [I.missed]: "2026-12-01T00:00:00Z" })]
  ]);
  const buyers = new Map([["a@x.com", { day: "2026-09-01" }], ["b@x.com", { day: "2026-12-06" }], ["c@x.com", { day: "2026-12-06" }], ["gone@x.com", { day: "2026-12-06" }]]);
  const r = tagCheck({ mcPeople: [], buyers, kit });
  assert.deepEqual(r.paid_missed.map(x => x.email), ["a@x.com"]);
  assert.equal(r.paid_missed[0].tag, I.missed, "the tag as written in Kit");
  assert.deepEqual(r.paid_no_tag.map(x => x.email), ["b@x.com"]);
  assert.deepEqual(r.paid_not_in_kit.map(x => x.email), ["c@x.com"]);
  // unsubscribed people get no emails: never listed as a wrong tag
  assert.ok(!Object.values(r).flat().some(x => x.email === "gone@x.com"));
});

test("tag check: judged on the LAST masterclass; came without Attendee; Missed added after the class they came to", () => {
  const mcPeople = [
    { key: "india:2026-12-06", day: "2026-12-06", email: "p@x.com", clock: "missed" },
    { key: "india:2026-12-13", day: "2026-12-13", email: "p@x.com", clock: "stayed" }, // came last time
    { key: "india:2026-12-13", day: "2026-12-13", email: "q@x.com", clock: "left" },
    { key: "intl:2026-12-12", day: "2026-12-12", email: "r@x.com", clock: "missed" },
    { key: "india:2026-12-13", day: "2026-12-13", email: "s@x.com", clock: "missed" },
    { key: "india:2026-12-13", day: "2026-12-13", email: "new@x.com", clock: "missed" }
  ];
  const kit = new Map([
    ["p@x.com", kitOf("active", { [I.missed]: "2026-12-13T09:00:00Z" })], // came on 13 Dec, tagged Missed that day
    ["q@x.com", kitOf("active", {})], // came, no Attendee tag
    ["r@x.com", kitOf("active", { [X.came]: "2026-12-12T18:00:00Z" })], // never came, Attendee
    ["s@x.com", kitOf("active", {})] // missed, no Missed tag
  ]);
  const r = tagCheck({ mcPeople, buyers: new Map(), kit });
  assert.deepEqual(r.came_but_missed.map(x => x.email), ["p@x.com"]);
  assert.deepEqual(r.came_no_attendee.map(x => x.email), ["q@x.com"], "p is listed once, as came-but-Missed");
  assert.deepEqual(r.never_came_attendee.map(x => x.email), ["r@x.com"]);
  assert.deepEqual(r.missed_no_tag.map(x => x.email), ["s@x.com"]);
  assert.deepEqual(r.signed_up_not_in_kit.map(x => x.email), ["new@x.com"]);
});

test("tag check: Kit Paid but not in our sales sheet or TagMango", () => {
  const kit = new Map([["k@x.com", kitOf("active", { [I.paid]: "2026-10-01T00:00:00Z" })], ["t@x.com", kitOf("active", { [I.paid]: "2026-10-01T00:00:00Z" })]]);
  const r = tagCheck({ mcPeople: [], buyers: new Map(), tmEmails: new Set(["t@x.com"]), kit });
  assert.deepEqual(r.kit_paid_not_ours.map(x => x.email), ["k@x.com"]);
});

test("opened the emails before a masterclass -> came: only emails in the 3 days before the class start count", () => {
  const start = classStartOf("india:2026-12-13");
  assert.equal(new Date(start).toISOString(), "2026-12-13T05:30:00.000Z", "India 11:00 IST");
  assert.equal(new Date(classStartOf("intl:2026-12-12")).toISOString(), "2026-12-12T15:00:00.000Z", "International 8:30 pm IST");
  const emails = [
    { id: 1, send_at: new Date(start - 24 * 3600_000).toISOString(), status: "completed", subject: "Tomorrow" },
    { id: 2, send_at: new Date(start - 5 * 86400_000).toISOString(), status: "completed", subject: "Too early" },
    { id: 3, send_at: new Date(start + 3600_000).toISOString(), status: "completed", subject: "After the start" }
  ];
  const kit = new Map([["a@x.com", { id: 10 }], ["b@x.com", { id: 11 }], ["c@x.com", { id: 12 }]]);
  const opensByPerson = new Map([[10, [{ email: 1, clicked: true }]], [11, [{ email: 2, clicked: false }, { email: 3, clicked: false }]]]);
  const mcPeople = [
    { key: "india:2026-12-13", email: "a@x.com", clock: "stayed" },
    { key: "india:2026-12-13", email: "b@x.com", clock: "stayed" },
    { key: "india:2026-12-13", email: "c@x.com", clock: "missed" },
    { key: "india:2026-12-13", email: "notinkit@x.com", clock: "stayed" }
  ];
  const [r] = emailEffect({ mcPeople, emails, opensByPerson, kit });
  assert.equal(r.emails, 1);
  assert.equal(r.inKit, 3);
  assert.deepEqual([r.opened, r.openedCame, r.clicked, r.clickedCame], [1, 1, 1, 1]);
  assert.deepEqual([r.notOpened, r.notOpenedCame], [2, 1], "b only opened emails outside the window");
});

test("who an email went to, in words", () => {
  const tags = new Map([[1, "1 C Webinar Missed (India)"], [2, "1 D Paid Customers (India)"], [3, "3 B All Diamonds"]]);
  assert.equal(audienceOf([{ all: [{ type: "tag", ids: [1] }] }, { none: [{ type: "tag", ids: [2, 3] }] }], tags), "1 C Webinar Missed (India), not 1 D Paid Customers (India) / 3 B All Diamonds");
  assert.equal(audienceOf([{ all: [{ type: "all_subscribers" }] }]), "Everyone");
  assert.equal(audienceOf([{ any: [{ type: "segment", ids: [7] }] }], new Map(), new Map([[7, "Recent Paid customers"]])), "Recent Paid customers");
});

// ---- the sync, against a fake Kit
let calls = [];
function fakeKit() {
  const subs = [
    { id: 1, email_address: "A@X.com", first_name: "Asha", state: "active", created_at: "2026-10-01T00:00:00Z", fields: { phone: "9876543210" } },
    { id: 2, email_address: "b@x.com", first_name: "Bala", state: "active", created_at: "2026-10-02T00:00:00Z", fields: {} }
  ];
  const page = (key, rows) => ({ [key]: rows, pagination: { has_next_page: false } });
  return async (url, init = {}) => {
    const u = new URL(url), m = init.method || "GET";
    calls.push(`${m} ${u.pathname}`);
    const ok = j => ({ ok: true, status: 200, json: async () => j });
    if (m !== "GET" && u.pathname !== "/v4/subscribers/filter") return { ok: false, status: 405, json: async () => ({}) };
    if (u.pathname === "/v4/tags") return ok(page("tags", [{ id: 100, name: "1 C Webinar Missed (India) ", created_at: "2026-01-01T00:00:00Z" }]));
    if (u.pathname === "/v4/segments") return ok(page("segments", []));
    if (u.pathname === "/v4/subscribers") {
      const st = u.searchParams.get("status");
      // b changed state while being read: it comes back in two lists; it must be saved once
      return ok(page("subscribers", st === "active" ? subs : st === "cancelled" ? [{ ...subs[1], state: "cancelled" }] : []));
    }
    if (u.pathname === "/v4/tags/100/subscribers") return ok(page("subscribers", [{ id: 1, tagged_at: "2026-12-13T10:00:00Z" }, { id: 1, tagged_at: "2026-12-13T10:00:00Z" }]));
    if (u.pathname === "/v4/broadcasts") return ok(page("broadcasts", [{ id: 500, subject: " Masterclass tomorrow ", send_at: "2026-12-12T05:30:00Z", subscriber_filter: [{ all: [{ type: "tag", ids: [100] }] }], email_address: "connect@daveharsh.com" }]));
    if (u.pathname === "/v4/broadcasts/stats") return ok(page("broadcasts", [{ id: 500, stats: { status: "completed", recipients: 2, emails_opened: 1, total_clicks: 1, unsubscribes: 0, open_rate: 50, click_rate: 50 } }]));
    if (u.pathname === "/v4/subscribers/filter") {
      const body = JSON.parse(init.body);
      if (body.include_total_count) return ok({ subscribers: [], pagination: { total_count: 7, has_next_page: false } });
      const type = body.all[0].type;
      return ok(page("subscribers", type === "opens" ? [{ id: 1 }] : type === "clicks" ? [{ id: 1 }] : []));
    }
    if (/\/v4\/subscribers\/\d+\/stats/.test(u.pathname)) return ok({ subscriber: { stats: { sent: 9, opened: 4, clicked: 1 } } });
    return { ok: false, status: 404, json: async () => ({}) };
  };
}

before(async () => {
  await initDb({ dataDir: ":memory:" });
  process.env.KIT_API_KEY = "test-key";
  await q(`INSERT INTO mc_report (key, row, people, curve, built_at) VALUES ('india:2026-12-13', '{"day":"2026-12-13"}', $1, '{}', now())`,
    [JSON.stringify([{ email: "a@x.com", name: "Asha", clock: "stayed" }, { email: "b@x.com", name: "Bala", clock: "missed" }])]);
});

test("Kit sync: reads only (GET + the subscriber search), saves people once, tags with dates, emails, who opened / clicked", async () => {
  calls = [];
  const r = await syncKit({ force: true, fetchImpl: fakeKit(), gap: 0 });
  assert.equal(r.done, true, JSON.stringify(r));
  assert.ok(calls.every(c => c.startsWith("GET ") || c === "POST /v4/subscribers/filter"), calls.filter(c => !c.startsWith("GET ")).join(", "));
  assert.equal((await q(`SELECT count(*)::int AS n FROM kit_people`))[0].n, 2);
  assert.equal((await q(`SELECT email FROM kit_people WHERE id = 1`))[0].email, "a@x.com", "emails saved lower-case");
  assert.equal((await q(`SELECT count(*)::int AS n FROM kit_people_tags`))[0].n, 1, "a tag listed twice is saved once");
  const e = (await q(`SELECT subject, recipients, people_at FROM kit_emails WHERE id = 500`))[0];
  assert.equal(e.subject, "Masterclass tomorrow");
  assert.ok(e.people_at, "who opened / clicked was read");
  assert.deepEqual((await q(`SELECT person_id, clicked FROM kit_opens WHERE email_id = 500`)).map(x => [Number(x.person_id), x.clicked]), [[1, true]]);
  // a second run the same day reads nothing again
  calls = [];
  await syncKit({ fetchImpl: fakeKit(), gap: 0 });
  assert.deepEqual(calls.filter(c => c !== "POST /v4/subscribers/filter"), [], "fresh steps are skipped");
});

test("Kit page numbers, the email list, who opened, the tag check and the person card", async () => {
  invalidateKit();
  const s = await kitSummary();
  assert.equal(s.synced, true);
  assert.equal(s.counts.people, 2);
  assert.equal(s.footprints.cold90, 7);
  const emails = await kitEmails();
  assert.equal(emails[0].audience, "1 C Webinar Missed (India)");
  assert.deepEqual((await kitEmailPeople(500, "clicked")).map(p => p.email), ["a@x.com"]);
  // a@x.com came to the 13 Dec masterclass but Kit tagged them Missed that day
  assert.deepEqual((await kitCheckPeople("came_but_missed")).map(p => p.email), ["a@x.com"]);
  assert.equal(await kitCheckPeople("nope"), null);
  const p = await kitPerson(["A@x.com"], { fetchImpl: fakeKit() });
  assert.equal(p.totals.opened, 4, "Kit's own totals, read live");
  assert.equal(p.inKit, true);
  assert.deepEqual(p.tags.map(t => t.name), ["1 C Webinar Missed (India)"]);
  assert.equal(p.opens[0].clicked, true);
  assert.deepEqual((await kitPerson(["nobody@x.com"], { fetchImpl: fakeKit() })), { inKit: false });
});

// Sai 21 Dec "we need like whats app": People as chats - newest activity first, filters add up, one person's emails
test("RULE Kit People chats: newest first, filters, one person's opened emails (Sai 21 Dec)", async () => {
  const { kitChats, kitChat, CHAT_FILTERS } = await import("../server/kit.js");
  const all = await kitChats({ limit: 500 });
  assert.ok(all.total > 0 && all.rows.length === all.total);
  const ats = all.rows.map(r => r.last?.at || "");
  assert.deepEqual(ats, [...ats].sort().reverse(), "newest activity on top");
  const n = async f => (await kitChats({ filter: f, limit: 500 })).total;
  assert.equal(await n("opened") + await n("clicked") + await n("none"), all.total, "opened (no click) + clicked + never opened = everyone (Sai 21 Dec)");
  assert.ok((await kitChats({ filter: "clicked", limit: 500 })).rows.every(r => r.clicks > 0));
  assert.ok(CHAT_FILTERS.none({ state: "active", opens: 0 }) && CHAT_FILTERS.none({ state: "cancelled", opens: 0 }) && !CHAT_FILTERS.none({ state: "active", opens: 2 }), "never opened = no open, whatever the state");
  const a = (await kitChats({ query: "A@X.COM".toLowerCase() })).rows.find(r => r.email === "a@x.com");
  assert.ok(a && a.clicks >= 1, "search by email");
  const c = await kitChat(a.id, { fetchImpl: fakeKit() });
  assert.equal(c.email, "a@x.com");
  assert.ok(c.opens.length >= 1 && c.opens.some(o => o.clicked), "their opened / clicked emails");
  assert.equal(await kitChat(987654321, { fetchImpl: fakeKit() }), null);
  const html = (await import("node:fs")).readFileSync(new URL("../public/index.html", import.meta.url), "utf8");
  assert.ok(html.includes('const KIT_TABS = [["overview", "Overview"], ["people", "People"]') && html.includes('<div class="wa-grid kit-chat-grid'), "the WhatsApp layout; Overview first like every page (Sai 23 Dec)");
});

test("subjects are shown without Kit's placeholders", async () => {
  const { plainSubject } = await import("../server/kit.js");
  assert.equal(plainSubject("Hi {{ subscriber.first_name }},🎵 Your Flute Masterclass Starts Tomorrow!"), "Hi (name),🎵 Your Flute Masterclass Starts Tomorrow!");
  assert.equal(plainSubject("{{ x }} Join  now"), "… Join now");
});

test("emails sent to a person: their tags on the day it went out; a segment email is 'can't tell' (Sai 21 Dec)", async () => {
  const { reachedOn } = await import("../server/kit.js");
  const links = [{ tag_id: 1, tagged_at: "2026-12-17T10:59:00Z" }, { tag_id: 9, tagged_at: "2026-12-01T00:00:00Z" }];
  const at = d => new Date(d).getTime();
  const lead = [{ all: [{ type: "tag", ids: [1, 3] }], none: [{ type: "tag", ids: [4] }] }];
  assert.equal(reachedOn(lead, links, at("2026-12-19T12:30:00Z")), true, "has one of the tags, not the excluded one");
  assert.equal(reachedOn(lead, links, at("2026-12-16T12:30:00Z")), false, "the tag came after the email");
  assert.equal(reachedOn([{ all: [{ type: "tag", ids: [1] }], none: [{ type: "tag", ids: [9] }] }], links, at("2026-12-19T00:00:00Z")), false, "excluded tag");
  assert.equal(reachedOn([{ all: [{ type: "segment", ids: [5] }] }], links, at("2026-12-19T00:00:00Z")), null);
  assert.equal(reachedOn([], links, at("2026-12-19T00:00:00Z")), null);
});

test("an email audience in separate parts (include / leave out) must all agree; leave-out only = can't tell (21 Dec audit)", async () => {
  const { reachedOn } = await import("../server/kit.js");
  const links = [{ tag_id: 2, tagged_at: "2026-11-12T07:34:52Z" }], at = d => new Date(d).getTime();
  const split = [{ all: [{ type: "tag", ids: [1, 3] }] }, { none: [{ type: "tag", ids: [4] }] }];
  assert.equal(reachedOn(split, links, at("2026-10-25T03:30:00Z")), false, "a leave-out part alone never matches (Rajesh: 49 shown, Kit said 19)");
  assert.equal(reachedOn([{ none: [{ type: "tag", ids: [4] }] }], links, at("2026-11-20T00:00:00Z")), null);
  assert.equal(reachedOn([{ all: [{ type: "tag", ids: [2] }] }, { none: [{ type: "tag", ids: [4] }] }], links, at("2026-11-20T00:00:00Z")), true);
});

test("'joined Kit before a date' in an email audience is read from the person's Kit join date (21 Dec audit)", async () => {
  const { reachedOn } = await import("../server/kit.js");
  const f = [{ all: [{ type: "tag", ids: [1] }] }, { any: [{ type: "date", date: "2026-12-20T03:30:00.000Z", comparison: "before", action_type: "subscribed" }] }];
  const links = [{ tag_id: 1, tagged_at: "2026-12-17T10:00:00Z" }], at = new Date("2026-12-20T05:30:00Z").getTime();
  assert.equal(reachedOn(f, links, at, "2026-12-17T10:00:00Z"), true, "joined before the date");
  assert.equal(reachedOn(f, links, at, "2026-12-20T04:00:00Z"), false, "joined after the date");
  assert.equal(reachedOn([{ all: [{ type: "tag", ids: [1] }] }, { any: [{ type: "date", comparison: "between" }] }], links, at, "2026-12-17T10:00:00Z"), null, "a kind we don't read");
});

test("RULE emails sent to a person come from Kit's own 'sent' search, saved per email by the Kit read - never a guess from tags (Sai 21 Dec)", async () => {
  const fs = await import("node:fs");
  const src = fs.readFileSync(new URL("../server/kit.js", import.meta.url), "utf8");
  assert.ok(src.includes('s.step = "sent";') && src.includes('kitSearchIds([{ type: "sent", any: [{ type: "broadcasts", ids: [Number(e.id)] }] }], opts)'), "the Kit read has a 'sent' step");
  assert.ok(src.includes("AND sent_at IS NULL ORDER BY send_at DESC") && src.includes("UPDATE kit_emails SET sent_at = now() WHERE id = $1"), "each email read once and marked, so a stopped read carries on");
  const kp = src.slice(src.indexOf("export async function kitPerson"));
  assert.ok(kp.includes("FROM kit_sent s JOIN kit_emails e") && !kp.includes("reachedOn("), "the person page reads the saved lists, not the tag guess");
  assert.ok(kp.includes("sent_at IS NULL") && kp.includes("pending,"), "emails not read yet are counted, not called 'automatic series'");
});

test("RULE opens and clicks are read daily for an email's first week and once more at 30 days (late opens, Sai 21 Dec)", async () => {
  const fs = await import("node:fs");
  const src = fs.readFileSync(new URL("../server/kit.js", import.meta.url), "utf8");
  assert.ok(src.includes("people_at < send_at + interval '8 days'") && src.includes("OR (people_at < send_at + interval '30 days' AND now() >= send_at + interval '30 days')"));
});
