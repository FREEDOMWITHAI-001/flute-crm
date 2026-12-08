// WhatsApp nudges (plan item 1, 2 Dec): the missed-Sunday AiSensy message to call list 1. End to end over HTTP
// with a fake AiSensy, so nothing real is sent: who is ready, who is left out, one nudge per Sunday, roles.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { initDb, q, insertMany, db } from "../server/db.js";
import { ensureFirstAdmin } from "../server/auth.js";
import { createApp } from "../server/index.js";
import { invalidate } from "../server/store.js";
import { AISENSY_URL, waNumber, firstName, planNudges, fillMessage, nudgeSunday, DEFAULT_NUDGE, segmentSettings, NUDGE_LISTS, SEGMENT_MESSAGES } from "../server/nudge.js";
import { todayIst, addDays, weekday } from "../server/time.js";

let server, base, admin = "", viewer = "", team = "";
const ids = {};
const today = todayIst();
const lastSunday = addDays(today, -weekday(today));
const B = addDays(lastSunday, -28); // 5 Sundays have run
const iso = (date, hhmm, plus = 0) => new Date(new Date(`${date}T${hhmm}:00+05:30`).getTime() + plus * 60000).toISOString();

// Fake AiSensy: every request is recorded; a destination in failTo gets an error back
const realFetch = globalThis.fetch;
const sent = [];
const failTo = new Set();
globalThis.fetch = async (url, init) => {
  if (url !== AISENSY_URL) return realFetch(url, init);
  const body = JSON.parse(init.body);
  sent.push(body);
  if (failTo.has(body.destination)) return new Response(JSON.stringify({ success: false, message: "Template not approved" }), { status: 400 });
  return new Response(JSON.stringify({ success: "true", submitted_message_id: `msg-${sent.length}` }), { status: 200 });
};

async function call(method, path, body, { asCookie = admin } = {}) {
  const res = await realFetch(base + path, { method, headers: { "Content-Type": "application/json", ...(asCookie ? { Cookie: asCookie } : {}) }, body: body ? JSON.stringify(body) : undefined });
  return { status: res.status, json: await res.json().catch(() => null) };
}
async function loginAs(email, password) {
  const res = await realFetch(base + "/api/auth/login", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ email, password }) });
  assert.equal(res.status, 200);
  return res.headers.get("set-cookie").split(";")[0];
}

// Minutes per Sunday, weeks 1..5. All "missed the latest week after coming the week before" = call list 1,
// except "ok" who is still coming.
const PEOPLE = {
  ana: { mins: [30, 30, 30, 30, 0], phone: "9820000001" }, // ready
  bea: { mins: [30, 30, 0, 30, 0], phone: "+91 98200 00002" }, // ready (formatted number)
  cal: { mins: [30, 30, 30, 30, 0], phone: "12345" }, // no valid WhatsApp number
  dev: { mins: [30, 30, 30, 30, 0], phone: "9820000004" }, // do-not-contact
  eve: { mins: [30, 30, 30, 30, 0], phone: "9820000005" }, // AiSensy refuses her number
  ok: { mins: [30, 30, 30, 30, 30], phone: "9820000006" } // still coming: not on list 1
};

before(async () => {
  process.env.ZOOM_1_LABEL = "connect@daveharsh.com";
  delete process.env.TAGMANGO_API_KEY;
  delete process.env.AISENSY_API_KEY;
  await initDb({ dataDir: ":memory:" });
  await ensureFirstAdmin({ ADMIN_EMAIL: "harsh@example.com", ADMIN_PASSWORD: "admin-pass-1", ADMIN_NAME: "Harsh Dave" });
  server = createApp().listen(0);
  await new Promise(r => server.once("listening", r));
  base = `http://127.0.0.1:${server.address().port}`;
  admin = await loginAs("harsh@example.com", "admin-pass-1");
  await call("POST", "/api/users", { name: "Vera Viewer", email: "viewer@example.com", role: "Viewer", password: "viewer-pass" });
  await call("POST", "/api/users", { name: "Tara Team", email: "team@example.com", role: "Team member", password: "team-pass-1" });
  viewer = await loginAs("viewer@example.com", "viewer-pass");
  team = await loginAs("team@example.com", "team-pass-1");

  const csv = ["Customer Name,Email,Phone,Country,Payment Date,Status",
    ...Object.entries(PEOPLE).map(([n, p]) => `${n.toUpperCase()} Learner,${n}@example.com,${p.phone},India,${addDays(B, -3)},Completed`)].join("\n");
  assert.equal((await call("POST", "/api/learners/import", { csv })).status, 200);
  for (const l of await q(`SELECT id, email FROM learners`)) ids[l.email.split("@")[0]] = l.id;
  await call("POST", "/api/dnc", { values: "dev@example.com" });

  ids.batch = (await call("POST", "/api/batches", { startDate: B })).json.id;
  const meeting = (await call("POST", `/api/batches/${ids.batch}/meetings`, { slot: "learning_p1", zoomAccount: "zoom1", ref: "811 0000 0009", startTime: "19:00", durationMin: 90 })).json.id;
  const rows = [];
  for (let w = 0; w < 5; w++) {
    const date = addDays(B, 7 * w), uuid = `${meeting}-${w}`;
    await q(`INSERT INTO zoom_instances (uuid, batch_meeting_id, meeting_id, zoom_account, start_time, end_time, report_synced_at) VALUES ($1, $2, 'x', 'zoom1', $3, $4, now())`,
      [uuid, meeting, iso(date, "19:00"), iso(date, "20:30")]);
    for (const [n, p] of Object.entries(PEOPLE)) if (p.mins[w]) rows.push([uuid, `${n.toUpperCase()} Learner`, `${n}@example.com`, null, iso(date, "19:00"), iso(date, "19:00", p.mins[w])]);
  }
  await insertMany(db(), "zoom_participants", ["instance_uuid", "name", "email", "registrant_id", "join_time", "leave_time"], rows);
  invalidate();
});

after(async () => { server?.close(); await db().close(); globalThis.fetch = realFetch; delete process.env.AISENSY_API_KEY; });

const preview = (cookie = team) => call("GET", `/api/batches/${ids.batch}/nudges/preview?list=just_slipped`, null, { asCookie: cookie });
const send = (learnerIds, cookie = team) => call("POST", `/api/batches/${ids.batch}/nudges/send`, { list: "just_slipped", learnerIds }, { asCookie: cookie });

test("nudge helpers: WhatsApp number, first name, message, the Sunday it is for", () => {
  assert.equal(waNumber("9820000001"), "919820000001");
  assert.equal(waNumber("+91 98200 00002"), "919820000002");
  assert.equal(waNumber("09820000003"), "919820000003");
  assert.equal(waNumber("0091 9820000003"), "919820000003");
  assert.equal(waNumber("+1 415 555 0100"), "14155550100", "overseas numbers keep their country code");
  assert.equal(waNumber("12345"), null);
  assert.equal(waNumber("+91 1234567890"), null, "an Indian number must be a mobile");
  assert.equal(waNumber(""), null);
  assert.equal(firstName("PRIYA sharma"), "Priya");
  assert.equal(firstName(""), "there");
  assert.equal(fillMessage(DEFAULT_NUDGE.message, "ravi kumar", "https://x.example/j"), "Hi Ravi, we missed you in Sunday's flute class! 🎵 Here is this week's class link: https://x.example/j See you this Sunday.");
  assert.equal(nudgeSunday("2026-12-02"), "2026-11-29", "a Wednesday's nudge is about the Sunday before");
  assert.equal(nudgeSunday("2026-11-29"), "2026-11-29");
});

test("planNudges: do-not-contact, no number, already sent and no link are left out, with counts", () => {
  const settings = { ...DEFAULT_NUDGE, linkStraight: "https://s.example", linkSide: "" };
  const rows = [
    { id: 1, name: "A", phone: "9820000001", phase: "Phase 1" },
    { id: 2, name: "B", phone: "9820000002", phase: "Phase 2" }, // Side link missing
    { id: 3, name: "C", phone: "", phase: "Phase 1" },
    { id: 4, name: "D", phone: "9820000004", phase: "Phase 1", email: "d@example.com" },
    { id: 5, name: "E", phone: "9820000005", phase: "Phase 1" }
  ];
  const { ready, skipped } = planNudges(rows, { settings, sentIds: new Set([5]), dncKeys: new Set(["email:d@example.com"]) });
  assert.deepEqual(ready.map(r => [r.id, r.to, r.link]), [[1, "919820000001", "https://s.example"]]);
  assert.deepEqual(skipped, { doNotContact: 1, noPhone: 1, alreadySent: 1, noLink: 1 });
});

test("nudges: settings are admin-only and checked (https link, {{2}} in the message)", async () => {
  assert.equal((await call("PUT", "/api/settings/nudge", { linkStraight: "https://zoom.example/j/1" }, { asCookie: team })).status, 403);
  assert.equal((await call("PUT", "/api/settings/nudge", { linkStraight: "http://zoom.example/j/1" })).status, 400);
  assert.equal((await call("PUT", "/api/settings/nudge", { message: "Hi {{1}}, come back" })).status, 400);
  const ok = await call("PUT", "/api/settings/nudge", { linkStraight: "https://zoom.example/j/1", campaignName: "missed_sunday" });
  assert.equal(ok.status, 200);
  assert.equal(ok.json.nudge.connected, false, "no AiSensy key on the server yet");
  const s = (await call("GET", "/api/settings")).json.nudge;
  assert.equal(s.linkStraight, "https://zoom.example/j/1");
  assert.equal(s.keySet, false);
});

test("nudges: preview shows who is ready and why others are left out; Viewer cannot see it", async () => {
  assert.equal((await preview(viewer)).status, 403);
  // 8 Dec (audit 7 Dec "WhatsApp by segment"): every call list can be previewed; anything else is refused
  assert.equal((await call("GET", `/api/batches/${ids.batch}/nudges/preview?list=diamond`, null, { asCookie: team })).status, 400, "call lists only");
  assert.equal((await call("GET", `/api/batches/${ids.batch}/nudges/preview?list=steady`, null, { asCookie: team })).status, 200);
  const p = (await preview()).json;
  assert.equal(p.connected, false);
  assert.deepEqual(p.ready.map(r => r.id).sort(), [ids.ana, ids.bea, ids.eve].sort(), "dev is do-not-contact (never on a list), cal has no valid number, ok is still coming");
  assert.equal(p.skipped.noPhone, 1);
  assert.equal(p.forSunday, lastSunday);
  assert.match(p.sample, /^Hi [A-Z][a-z]+, we missed you .*https:\/\/zoom\.example\/j\/1/);
});

test("nudges: nothing is sent while AiSensy is not connected", async () => {
  const r = await send([ids.ana]);
  assert.equal(r.status, 409);
  assert.equal(sent.length, 0);
});

test("nudges: Send messages only the confirmed people, once per Sunday, and records each result", async () => {
  process.env.AISENSY_API_KEY = "test-key";
  failTo.add("919820000005");
  assert.equal((await preview()).json.connected, true);
  // ok (not on the list) and dev (do-not-contact) are ignored even when asked for
  const r = await send([ids.ana, ids.bea, ids.eve, ids.ok, ids.dev]);
  assert.equal(r.status, 200, JSON.stringify(r.json));
  assert.equal(r.json.sent, 2);
  assert.equal(r.json.failed, 1);
  assert.equal(r.json.notSent, 2);
  assert.deepEqual(sent.map(b => b.destination).sort(), ["919820000001", "919820000002", "919820000005"]);
  const ana = sent.find(b => b.destination === "919820000001");
  assert.deepEqual({ apiKey: ana.apiKey, campaignName: ana.campaignName, templateParams: ana.templateParams },
    { apiKey: "test-key", campaignName: "missed_sunday", templateParams: ["Ana", "https://zoom.example/j/1"] });

  // Already sent this Sunday: a second press does not message them again; the failed one can be retried
  const p = (await preview()).json;
  assert.deepEqual(p.ready.map(r => r.id), [ids.eve]);
  assert.equal(p.skipped.alreadySent, 2);
  const again = await send([ids.ana, ids.bea]);
  assert.equal(again.status, 400);
  assert.equal(sent.length, 3);
  failTo.clear();
  assert.equal((await send([ids.eve])).json.sent, 1);
  assert.equal(sent.length, 4);

  // The list shows it in the Last call column, and the learner's page shows it in the journey
  const lists = (await call("GET", `/api/batches/${ids.batch}/lists`, null, { asCookie: team })).json;
  assert.equal(lists.nudges[ids.ana].status, "sent");
  assert.equal(lists.nudges[ids.eve].status, "sent", "the retry is the latest");
  const j = (await call("GET", `/api/learners/${ids.eve}/journey`, null, { asCookie: team })).json;
  assert.equal(j.counts.whatsapp, 1, "a failed try is not counted as a message");
  assert.deepEqual(j.items.filter(i => i.kind === "whatsapp").map(i => i.title), ["WhatsApp: nudge sent (missed Sunday)", "WhatsApp: nudge failed"]);
  const rows = await q(`SELECT status, by_name, for_sunday::text AS s, provider_ref FROM nudges WHERE learner_id = $1 ORDER BY id`, [ids.ana]);
  assert.equal(rows.length, 1);
  assert.deepEqual({ ...rows[0], provider_ref: rows[0].provider_ref?.startsWith("msg-") }, { status: "sent", by_name: "Tara Team", s: lastSunday, provider_ref: true });
});

test("nudges: a test message is admin-only and goes to the typed number", async () => {
  assert.equal((await call("POST", "/api/nudges/test", { phone: "9820000099" }, { asCookie: team })).status, 403);
  assert.equal((await call("POST", "/api/nudges/test", { phone: "123" })).status, 400);
  const before = sent.length;
  assert.equal((await call("POST", "/api/nudges/test", { phone: "+91 98200 00099" })).status, 200);
  assert.equal(sent.length, before + 1);
  assert.equal(sent.at(-1).destination, "919820000099");
  assert.equal(await q(`SELECT 1 FROM nudges WHERE phone = '919820000099'`).then(r => r.length), 0, "a test is not logged against a learner");
});


// ---- WhatsApp by list (audit 7 Dec, built 8 Dec) ----

test("nudges by list: each call list has its own template and words; list 1 keeps the first template", () => {
  assert.deepEqual(NUDGE_LISTS, ["just_slipped", "slipping", "never_started", "came_before", "dropped_class", "early_drop", "paid_after_start", "steady"]);
  for (const k of NUDGE_LISTS.slice(1)) assert.match(SEGMENT_MESSAGES[k], /\{\{1\}\}.*\{\{2\}\}/s, `${k} suggested words have the name and the link`);
  const s = { ...DEFAULT_NUDGE, campaignName: "missed_sunday", segments: { came_before: { campaignName: "came_before_tpl", message: "Hi {{1}}, back? {{2}}" } } };
  assert.equal(segmentSettings(s, "just_slipped").campaignName, "missed_sunday");
  assert.deepEqual([segmentSettings(s, "came_before").campaignName, segmentSettings(s, "came_before").message], ["came_before_tpl", "Hi {{1}}, back? {{2}}"]);
  // A list with no template of its own can never send with list 1's template
  assert.equal(segmentSettings(s, "slipping").campaignName, "");
  assert.equal(segmentSettings(s, "slipping").message, SEGMENT_MESSAGES.slipping);
});

test("nudges by list: a list without its own template is not connected and sends nothing; saving checks {{2}}", async () => {
  process.env.AISENSY_API_KEY = "test-key";
  const before = sent.length;
  const pv = (await call("GET", `/api/batches/${ids.batch}/nudges/preview?list=steady`, null, { asCookie: team })).json;
  assert.equal(pv.connected, false, "list 1's template is not borrowed");
  const r = await call("POST", `/api/batches/${ids.batch}/nudges/send`, { list: "steady", learnerIds: [ids.ok] }, { asCookie: team });
  assert.equal(r.status, 409);
  assert.equal(sent.length, before, "nothing went to AiSensy");
  assert.equal((await call("PUT", "/api/settings/nudge", { segments: { steady: { campaignName: "showcase", message: "no link here" } } })).status, 400);
  assert.equal((await call("PUT", "/api/settings/nudge", { segments: { steady: { campaignName: "showcase", message: "" } } }, { asCookie: team })).status, 403, "Admin only");
  assert.equal((await call("PUT", "/api/settings/nudge", { segments: { steady: { campaignName: "showcase", message: "" } } })).status, 200);
  const st = (await call("GET", "/api/settings")).json.nudge;
  assert.equal(st.bySegment.steady.connected, true);
  assert.equal(st.bySegment.slipping.connected, false);
  assert.equal(st.campaignName, "missed_sunday", "list 1's template is unchanged");
  const pv2 = (await call("GET", `/api/batches/${ids.batch}/nudges/preview?list=steady`, null, { asCookie: team })).json;
  assert.equal(pv2.connected, true);
  assert.equal(pv2.campaignName, "showcase");
});
