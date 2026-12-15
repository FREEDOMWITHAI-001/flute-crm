// WhatsApp nudges (plan item 1, 2 Dec): the missed-Sunday AiSensy message to call list 1. End to end over HTTP
// with a fake AiSensy, so nothing real is sent: who is ready, who is left out, one nudge per Sunday, roles.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { initDb, q, insertMany, db } from "../server/db.js";
import { ensureFirstAdmin } from "../server/auth.js";
import { createApp } from "../server/index.js";
import { invalidate } from "../server/store.js";
import { AISENSY_URL, waNumber, firstName, planNudges, fillMessage, nudgeParams, nudgeSunday, DEFAULT_NUDGE, segmentSettings, NUDGE_LISTS, SEGMENT_STATUS, checkSendAt, testNumber } from "../server/nudge.js";
import { runDueNudges } from "../server/index.js";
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
  ok: { mins: [70, 70, 70, 70, 70], phone: "9820000006" } // still coming: not on list 1, on list 7 (coming every week)
};

before(async () => {
  process.env.ZOOM_1_LABEL = "connect@daveharsh.com";
  delete process.env.TAGMANGO_API_KEY;
  delete process.env.AISENSY_API_KEY;
  process.env.WHATSAPP_LIVE = "1"; // these tests check real sends (to a fake AiSensy); test mode has its own tests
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
    ...Object.entries(PEOPLE).map(([n, p]) => `${n[0].toUpperCase() + n.slice(1)} Learner,${n}@example.com,${p.phone},India,${addDays(B, -3)},Completed`)].join("\n");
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
    for (const [n, p] of Object.entries(PEOPLE)) if (p.mins[w]) rows.push([uuid, `${n[0].toUpperCase() + n.slice(1)} Learner`, `${n}@example.com`, null, iso(date, "19:00"), iso(date, "19:00", p.mins[w])]);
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
  const params = nudgeParams({ name: "ravi kumar", phase: "Phase 2", link: "https://x.example/j" }, segmentSettings(DEFAULT_NUDGE, "dropped_class"));
  assert.deepEqual(params, ["Ravi", "Side Flute", "left the class early", "https://x.example/j"]);
  assert.equal(fillMessage(DEFAULT_NUDGE.message, params), "Hi Ravi, a reminder from Flute Gandharvas about your Side Flute class. We noticed you left the class early. Here is the recording: https://x.example/j");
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

test("nudges: settings are admin-only and checked (https link, a message)", async () => {
  assert.equal((await call("PUT", "/api/settings/nudge", { linkStraight: "https://zoom.example/j/1" }, { asCookie: team })).status, 403);
  assert.equal((await call("PUT", "/api/settings/nudge", { linkStraight: "http://zoom.example/j/1" })).status, 400);
  assert.equal((await call("PUT", "/api/settings/nudge", { message: "  " })).status, 400);
  assert.equal((await call("GET", "/api/settings")).json.nudge.campaignName, "Hackathon_reminder", "11 Dec: the campaign is Hackathon_reminder until changed");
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
  const ana = p.ready.find(r => r.id === ids.ana);
  assert.deepEqual(ana.params, ["Ana", "Straight Flute", "missed last Sunday's class", "https://zoom.example/j/1"], "the 4 variables per person");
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
    { apiKey: "test-key", campaignName: "missed_sunday", templateParams: ["Ana", "Straight Flute", "missed last Sunday's class", "https://zoom.example/j/1"] });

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


// ---- WhatsApp by list: 11 Dec (Sai) one campaign for every list, the variables change with the list ----

test("nudges by list: one campaign for every list (Sai, 11 Dec); {{3}} and {{4}} come from the list", () => {
  assert.deepEqual(NUDGE_LISTS, ["just_slipped", "slipping", "never_started", "came_before", "dropped_class", "early_drop", "paid_after_start", "steady"]);
  for (const k of NUDGE_LISTS) assert.ok(SEGMENT_STATUS[k], `${k} has suggested words for {{3}}`);
  const s = { ...DEFAULT_NUDGE, campaignName: "Hackathon_reminder", segments: { came_before: { campaignName: "came_before_tpl", status: "were with us last time", link: "https://rec.example/1" } } };
  assert.equal(segmentSettings(s, "slipping").campaignName, "Hackathon_reminder", "no own campaign = the shared one");
  assert.equal(segmentSettings(s, "slipping").status, SEGMENT_STATUS.slipping);
  const cb = segmentSettings(s, "came_before");
  assert.deepEqual([cb.campaignName, cb.status, cb.link], ["Hackathon_reminder", "were with us last time", "https://rec.example/1"], "an old per-list campaign is ignored");
  // The list's own link wins over the flute's class link
  const { ready } = planNudges([{ id: 1, name: "A", phone: "9820000001", phase: "Phase 2" }], { settings: { ...cb, linkSide: "" } });
  assert.equal(ready[0].link, "https://rec.example/1");
});

test("nudges by list: saving a list's words, link and campaign (admin only, https links)", async () => {
  process.env.AISENSY_API_KEY = "test-key";
  assert.equal((await call("PUT", "/api/settings/nudge", { segments: { steady: { status: "x", link: "http://no" } } })).status, 400);
  assert.equal((await call("PUT", "/api/settings/nudge", { segments: { steady: { status: "came every Sunday" } } }, { asCookie: team })).status, 403, "Admin only");
  assert.equal((await call("PUT", "/api/settings/nudge", { segments: { steady: { status: "came every Sunday", link: "https://showcase.example", campaignName: "" } } })).status, 200);
  const st = (await call("GET", "/api/settings")).json.nudge;
  assert.deepEqual([st.bySegment.steady.status, st.bySegment.steady.link], ["came every Sunday", "https://showcase.example/"]);
  assert.equal(st.campaignName, "missed_sunday", "the shared campaign is unchanged");
  const pv = (await call("GET", `/api/batches/${ids.batch}/nudges/preview?list=steady`, null, { asCookie: team })).json;
  assert.equal(pv.connected, true, "the shared campaign is used");
  assert.equal(pv.campaignName, "missed_sunday");
  const okRow = pv.ready.find(r => r.id === ids.ok);
  assert.deepEqual(okRow.params, ["Ok", "Straight Flute", "came every Sunday", "https://showcase.example/"]);
});

// ---- Test mode (WHATSAPP_TEST_TO) and scheduling, 11 Dec ----

test("test mode: every message goes to the test number only, nothing is logged on learners, at most 5 at once", async () => {
  process.env.AISENSY_API_KEY = "test-key";
  process.env.WHATSAPP_TEST_TO = "7993499776";
  try {
    const pv = (await call("GET", `/api/batches/${ids.batch}/nudges/preview?list=steady`, null, { asCookie: team })).json;
    assert.equal(pv.testTo, "917993499776");
    const before = sent.length;
    const r = await call("POST", `/api/batches/${ids.batch}/nudges/send`, { list: "steady", learnerIds: [ids.ok] }, { asCookie: team });
    assert.equal(r.status, 200, JSON.stringify(r.json));
    assert.equal(r.json.sent, 1);
    assert.equal(sent.length, before + 1);
    assert.equal(sent.at(-1).destination, "917993499776", "not the learner's own number");
    assert.deepEqual(sent.at(-1).templateParams, ["Ok", "Straight Flute", "came every Sunday", "https://showcase.example/"], "with the learner's details");
    assert.equal((await q(`SELECT 1 FROM nudges WHERE learner_id = $1`, [ids.ok])).length, 0, "not logged: the learner can still get the real one");
    // The admin test goes to the test number too, whatever is typed
    assert.equal((await call("POST", "/api/nudges/test", { phone: "9820000099" })).json.to, "917993499776");
    assert.equal(sent.at(-1).destination, "917993499776");
  } finally { delete process.env.WHATSAPP_TEST_TO; process.env.WHATSAPP_LIVE = "1"; }
});

test("schedule: a send time must be 1 minute to 30 days ahead", () => {
  const now = new Date("2026-12-11T10:00:00Z");
  assert.throws(() => checkSendAt("", now), /Pick a date/);
  assert.throws(() => checkSendAt("2026-12-11T10:00:30Z", now), /at least a minute/);
  assert.throws(() => checkSendAt("2027-01-20T10:00:00Z", now), /30 days/);
  assert.equal(checkSendAt("2026-12-11T12:00:00Z", now).toISOString(), "2026-12-11T12:00:00.000Z");
});

test("schedule: the ticked people get it when it is due (checked again then); cancel stops it; test schedules stay test", async () => {
  process.env.AISENSY_API_KEY = "test-key";
  const at = new Date(Date.now() + 5 * 60000).toISOString();
  assert.equal((await call("POST", `/api/batches/${ids.batch}/nudges/schedule`, { list: "steady", learnerIds: [ids.ok], sendAt: at }, { asCookie: viewer })).status, 403);
  const a = await call("POST", `/api/batches/${ids.batch}/nudges/schedule`, { list: "steady", learnerIds: [ids.ok, ids.ana], sendAt: at }, { asCookie: team });
  assert.equal(a.status, 200, JSON.stringify(a.json));
  assert.deepEqual(a.json.schedule.learnerIds, [ids.ok], "only people on the list are kept");
  const b = await call("POST", `/api/batches/${ids.batch}/nudges/schedule`, { list: "steady", learnerIds: [ids.ok], sendAt: at }, { asCookie: team });
  assert.equal((await call("DELETE", `/api/nudges/schedules/${b.json.schedule.id}`, null, { asCookie: team })).status, 200);
  assert.equal((await call("DELETE", `/api/nudges/schedules/${b.json.schedule.id}`, null, { asCookie: team })).status, 409, "already cancelled");

  const before = sent.length;
  assert.deepEqual(await runDueNudges(), [], "not due yet");
  await q(`UPDATE nudge_schedules SET send_at = now() - interval '1 minute'`);
  // A test server never runs a real schedule
  process.env.WHATSAPP_TEST_TO = "7993499776";
  assert.deepEqual(await runDueNudges(), []);
  delete process.env.WHATSAPP_TEST_TO;
  const ran = await runDueNudges();
  assert.equal(ran.length, 1, "the cancelled one is not sent");
  assert.equal(ran[0].sent, 1);
  assert.equal(sent.length, before + 1);
  assert.equal(sent.at(-1).destination, "919820000006");
  const row = (await q(`SELECT by_name FROM nudges WHERE learner_id = $1 ORDER BY id DESC LIMIT 1`, [ids.ok]))[0];
  assert.equal(row.by_name, "Tara Team (scheduled)");
  assert.deepEqual(await runDueNudges(), [], "a schedule runs once");
  const list = (await call("GET", `/api/batches/${ids.batch}/nudges/schedules`, null, { asCookie: team })).json.schedules;
  assert.deepEqual(list.map(s => s.status).sort(), ["cancelled", "done"]);
});

test("test mode is the default: without WHATSAPP_LIVE=1 every message goes to 7993499776 only (Sai, 11 Dec)", () => {
  assert.equal(testNumber({}), "917993499776");
  assert.equal(testNumber({ WHATSAPP_TEST_TO: "9820000099" }), "919820000099");
  assert.equal(testNumber({ WHATSAPP_LIVE: "1" }), null, "live only when asked for");
  assert.equal(testNumber({ WHATSAPP_LIVE: "1", WHATSAPP_TEST_TO: "7993499776" }), "917993499776");
});

test("one person from their page: their list is picked for them; another category can be picked; schedule keeps them (11 Dec)", async () => {
  process.env.AISENSY_API_KEY = "test-key";
  process.env.WHATSAPP_TEST_TO = "7993499776";
  try {
    await q(`DELETE FROM nudges WHERE learner_id = $1`, [ids.ok]); // got the real one in the schedule test above
    // ok is on list 7 (coming every week): found for them, only them
    const p = (await call("GET", `/api/batches/${ids.batch}/nudges/preview?learnerId=${ids.ok}&phase=Phase%201`, null, { asCookie: team })).json;
    assert.equal(p.list, "steady");
    assert.deepEqual(p.onLists, ["steady"]);
    assert.deepEqual(p.ready.map(r => r.id), [ids.ok]);
    // Another category: ok is not on "Left class early", but gets its words
    const p2 = (await call("GET", `/api/batches/${ids.batch}/nudges/preview?learnerId=${ids.ok}&phase=Phase%201&list=dropped_class`, null, { asCookie: team })).json;
    assert.equal(p2.ready[0].params[2], SEGMENT_STATUS.dropped_class);
    const before = sent.length;
    const r = await call("POST", `/api/batches/${ids.batch}/nudges/send`, { list: "dropped_class", learnerIds: [ids.ok], one: { id: ids.ok, phase: "Phase 1" } }, { asCookie: team });
    assert.equal(r.status, 200, JSON.stringify(r.json));
    assert.equal(sent.length, before + 1);
    assert.equal(sent.at(-1).destination, "917993499776");
    // Do-not-contact is still never messaged
    const dev = (await call("GET", `/api/batches/${ids.batch}/nudges/preview?learnerId=${ids.dev}&phase=Phase%201`, null, { asCookie: team })).json;
    assert.deepEqual([dev.ready.length, dev.skipped.doNotContact], [0, 1]);
    // Scheduled for one person off the list: it still goes out
    const s = await call("POST", `/api/batches/${ids.batch}/nudges/schedule`, { list: "dropped_class", learnerIds: [ids.ok], one: { id: ids.ok, phase: "Phase 1" }, sendAt: new Date(Date.now() + 5 * 60000).toISOString() }, { asCookie: team });
    assert.equal(s.status, 200, JSON.stringify(s.json));
    assert.equal(s.json.schedule.onePhase, "Phase 1");
    await q(`UPDATE nudge_schedules SET send_at = now() - interval '1 minute' WHERE id = $1`, [s.json.schedule.id]);
    const ran = await runDueNudges();
    assert.deepEqual(ran.map(x => x.sent), [1]);
    assert.equal(sent.at(-1).templateParams[2], SEGMENT_STATUS.dropped_class);
  } finally { delete process.env.WHATSAPP_TEST_TO; }
});

test("each list types its own {{2}} phase (empty = their flute), {{3}} and {{4}} recording link (Sai, 11 Dec)", () => {
  const s = { ...DEFAULT_NUDGE, segments: { never_started: { phase: "Phase 1", status: "have not joined yet", link: "https://rec.example/p1" } } };
  const st = segmentSettings(s, "never_started");
  assert.deepEqual(nudgeParams({ name: "asha k", phase: "Phase 2", link: st.link }, st), ["Asha", "Phase 1", "have not joined yet", "https://rec.example/p1"]);
  assert.equal(nudgeParams({ name: "asha", phase: "Phase 2", link: "x" }, segmentSettings(s, "slipping"))[1], "Side Flute", "no phase typed = their flute");
  assert.match(DEFAULT_NUDGE.message, /recording: \{\{4\}\}/);
});

test("the recording link can be changed for one send (Sai, 11 Dec); a bad link is refused; a schedule keeps it", async () => {
  process.env.AISENSY_API_KEY = "test-key";
  process.env.WHATSAPP_TEST_TO = "7993499776";
  try {
    const one = { id: ids.ok, phase: "Phase 1" };
    const pv = (await call("GET", `/api/batches/${ids.batch}/nudges/preview?learnerId=${ids.ok}&phase=Phase%201&list=steady&link=${encodeURIComponent("https://rec.example/new")}`, null, { asCookie: team })).json;
    assert.equal(pv.ready[0].params[3], "https://rec.example/new");
    assert.equal((await call("GET", `/api/batches/${ids.batch}/nudges/preview?learnerId=${ids.ok}&list=steady&link=http://x`, null, { asCookie: team })).status, 400);
    const r = await call("POST", `/api/batches/${ids.batch}/nudges/send`, { list: "steady", learnerIds: [ids.ok], one, link: "https://rec.example/new" }, { asCookie: team });
    assert.equal(r.status, 200, JSON.stringify(r.json));
    assert.equal(sent.at(-1).templateParams[3], "https://rec.example/new");
    assert.equal((await call("GET", "/api/settings")).json.nudge.bySegment.steady.link, "https://showcase.example/", "Setup keeps its own link");
    const s = await call("POST", `/api/batches/${ids.batch}/nudges/schedule`, { list: "steady", learnerIds: [ids.ok], one, link: "https://rec.example/later", sendAt: new Date(Date.now() + 5 * 60000).toISOString() }, { asCookie: team });
    assert.equal(s.json.schedule.link, "https://rec.example/later");
    await q(`UPDATE nudge_schedules SET send_at = now() - interval '1 minute' WHERE id = $1`, [s.json.schedule.id]);
    assert.deepEqual((await runDueNudges()).map(x => x.sent), [1]);
    assert.equal(sent.at(-1).templateParams[3], "https://rec.example/later");
  } finally { delete process.env.WHATSAPP_TEST_TO; }
});

test("first name skips titles and initials, and splits joined names (Sai, 11 Dec: 'Hi Dr' is not a name)", () => {
  assert.equal(firstName("Dr Salil Trivedi"), "Salil");
  assert.equal(firstName("Dr. Salil Trivedi"), "Salil");
  assert.equal(firstName("Mrs. K. Lakshmi"), "K Lakshmi", "only an initial and one name: kept together");
  assert.equal(firstName("Dr K V Reddy"), "Dr Reddy");
  assert.equal(firstName("R P Singh"), "R P Singh");
  assert.equal(firstName("KS MURTHY"), "K S Murthy");
  assert.equal(firstName("NS Sunil Kumar"), "Sunil");
  assert.equal(firstName("Col Vias Gulati"), "Vias");
  assert.equal(firstName("Om Bajpai"), "Om");
  assert.equal(firstName("OM PRAKASH"), "Om");
  assert.equal(firstName("Shri Ramesh"), "Ramesh");
  assert.equal(firstName("K Ramesh"), "K Ramesh");
  assert.equal(firstName("RaasiMorla"), "Raasi");
  assert.equal(firstName("SandeepSawant"), "Sandeep");
  assert.equal(firstName("RAJ SHREE Rajagopalan"), "Raj");
  assert.equal(firstName("bharathishav"), "Bharathishav");
  assert.equal(firstName("Dr"), "there");
  assert.equal(firstName("McDonald Smith"), "Mcdonald", "a short first part is not split");
});

test("RULE each category's test message uses that category's words, and a sample link until a recording is saved (Sai, 15 Dec)", async () => {
  const { TEST_LINK } = await import("../server/nudge.js");
  for (const list of NUDGE_LISTS) {
    const r = await call("POST", "/api/nudges/test", { phone: "+91 98200 00099", list });
    assert.equal(r.status, 200, list);
    assert.equal(r.json.list, list);
    const p = sent.at(-1).templateParams;
    const s = segmentSettings(await (await import("../server/nudge.js")).getNudgeSettings(), list);
    assert.equal(p[2], s.status || SEGMENT_STATUS[list], `${list}: {{3}} is that list's words`);
    assert.equal(p[3], s.link || s.linkStraight || s.linkSide || TEST_LINK, `${list}: {{4}} is the saved link, or the sample`);
  }
  // Every {{3}} reads as one sentence after "We noticed you"
  for (const [k, v] of Object.entries(SEGMENT_STATUS)) assert.match(`We noticed you ${v}.`, /^We noticed you (missed|have|left|stopped|joined) [^.]+\.$/, k);
});

test("RULE the CRM's own page is refused as a recording link (Sai, 15 Dec: a test carried flute-crm.vercel.app/#/lists)", async () => {
  const { cleanUrl } = await import("../server/nudge.js");
  const was = process.env.PUBLIC_URL;
  process.env.PUBLIC_URL = "https://crm.example.com";
  for (const bad of ["https://flute-crm.vercel.app/#/lists", "https://flute-crm-1t43nbkrmn.agent37.app/", "https://crm.example.com/#/lists"]) {
    assert.throws(() => cleanUrl(bad), /not a recording/, bad);
  }
  assert.equal(cleanUrl("https://youtu.be/abc123"), "https://youtu.be/abc123");
  assert.equal(cleanUrl("https://drive.google.com/file/d/x/view"), "https://drive.google.com/file/d/x/view");
  if (was === undefined) delete process.env.PUBLIC_URL; else process.env.PUBLIC_URL = was;
  const r = await call("PUT", "/api/settings/nudge", { linkStraight: "https://flute-crm.vercel.app/#/lists" });
  assert.equal(r.status, 400);
});

test("RULE one person's WhatsApp says plainly why it can't go, and a missing link is a step, not a block (Sai, 15 Dec)", async () => {
  const fs = await import("node:fs");
  const html = fs.readFileSync(new URL("../public/index.html", import.meta.url), "utf8");
  assert.doesNotMatch(html, /They can't get it right now \(see above\)/);
  assert.match(html, /sk\.noLink && !job\.link \? \["info", "Paste the recording link above and press Use this link, then you can send\."\]/);
  assert.match(html, /sk\.alreadySent \? \["error", "They already got this message for this Sunday/);
  assert.match(html, /const skippedLines = job\.one \? \[\] : \[/);
});
