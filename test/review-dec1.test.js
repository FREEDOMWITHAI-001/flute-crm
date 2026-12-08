// Review of 1 Dec 2026: every call list, one retention rule, repeat students, the Side group, call answers,
// call stats, exports, roles and security headers — end to end over HTTP with a hand-made two-batch dataset
// where each learner has one known attendance pattern, so every expected number can be worked out by hand.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { initDb, q, insertMany, db } from "../server/db.js";
import { ensureFirstAdmin } from "../server/auth.js";
import { createApp } from "../server/index.js";
import { invalidate } from "../server/store.js";
import { DEFAULT_RULES } from "../server/model.js";
import { todayIst, addDays, weekday } from "../server/time.js";

let server, base, admin = "", viewer = "", team = "";
const ids = {};
const today = todayIst();
const lastSunday = addDays(today, -weekday(today));
const B = addDays(lastSunday, -28); // this batch: 5 Sundays have run (B … lastSunday)
const A = addDays(B, -49); // previous batch: 7 Sundays, ended the day before B
const iso = (date, hhmm, plus = 0) => new Date(new Date(`${date}T${hhmm}:00+05:30`).getTime() + plus * 60000).toISOString();

async function call(method, path, body, { asCookie = admin } = {}) {
  const res = await fetch(base + path, { method, headers: { "Content-Type": "application/json", ...(asCookie ? { Cookie: asCookie } : {}) }, body: body ? JSON.stringify(body) : undefined });
  return { status: res.status, json: await res.json().catch(() => null), headers: res.headers };
}
async function loginAs(email, password) {
  const r = await call("POST", "/api/auth/login", { email, password }, { asCookie: "" });
  assert.equal(r.status, 200);
  return r.headers.get("set-cookie").split(";")[0];
}

// Minutes per Sunday (week 1..n); 0 = missed. Each learner one pattern.
const STRAIGHT = { // this batch, Straight Flute (Phase 1)
  js: [30, 30, 30, 30, 0], // came until last week, missed the latest -> Just slipped
  sl: [30, 30, 30, 0, 0], // 3 weeks then 2 missed -> Slipping
  ed: [30, 0, 0, 0, 0], // 1 week then stopped -> Early drop
  pa: [0, 0, 0, 0, 30], // paid after the start, came once -> Paid after start
  st: [90, 90, 90, 90, 90], // regular, still coming -> Steady and strong
  ok: [30, 30, 0, 30, 90], // coming, not regular, stayed to the end of the latest class -> no list
  rp: [30, 30, 30, 30, 90], // came to the previous batch's Straight too -> Repeat, no list
  dn: [30, 30, 30, 30, 0] // like Just slipped, but do-not-contact -> never on a list
};
const SIDE = { // this batch, Side Flute (Phase 2): weeks 8–12 so far
  fl: [30, 30, 30, 30, 0], // regular, missed week 12 -> Missed last week
  sx: [30, 0, 0, 0, 0], // came week 8 only -> Early drop
  un: [30, 30, 30, 30, 30] // never in the previous batch's Straight -> not placed, not counted
};
const PREV_STRAIGHT = { fl: [60, 60, 60, 60, 60, 60, 60], sx: [60, 60, 0, 0, 0, 0, 60], rp: [60, 0, 0, 0, 0, 0, 0] };

before(async () => {
  process.env.ZOOM_1_LABEL = "connect@daveharsh.com";
  delete process.env.TAGMANGO_API_KEY;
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

  const names = [...new Set([...Object.keys(STRAIGHT), "ns", ...Object.keys(SIDE), ...Object.keys(PREV_STRAIGHT)])];
  const csv = ["Customer Name,Email,Phone,Country,Payment Date,Status",
    ...names.map((n, i) => `${n.toUpperCase()} Learner,${n}@example.com,98200000${String(i).padStart(2, "0")},India,${n === "pa" ? addDays(B, 10) : addDays(A, -3)},Completed`)].join("\n");
  assert.equal((await call("POST", "/api/learners/import", { csv })).status, 200);
  for (const l of await q(`SELECT id, email FROM learners`)) ids[l.email.split("@")[0]] = l.id;
  await call("POST", "/api/dnc", { values: "dn@example.com" });

  const mk = async (start, slot, ref) => {
    const bId = ids[start] || (ids[start] = (await call("POST", "/api/batches", { startDate: start })).json.id);
    return (await call("POST", `/api/batches/${bId}/meetings`, { slot, zoomAccount: "zoom1", ref, startTime: "19:00", durationMin: 90 })).json.id;
  };
  const mA = await mk(A, "learning_p1", "811 0000 0001");
  const mB1 = await mk(B, "learning_p1", "811 0000 0002");
  const mB2 = await mk(B, "learning_p2", "811 0000 0003");
  ids.batchA = ids[A]; ids.batchB = ids[B];

  const rows = [];
  const add = async (meeting, start, weeks, pattern) => {
    for (let w = 0; w < weeks; w++) {
      const date = addDays(start, 7 * w), uuid = `${meeting}-${w}`;
      await q(`INSERT INTO zoom_instances (uuid, batch_meeting_id, meeting_id, zoom_account, start_time, end_time, report_synced_at) VALUES ($1, $2, 'x', 'zoom1', $3, $4, now())`,
        [uuid, meeting, iso(date, "19:00"), iso(date, "20:30")]);
      for (const [n, mins] of Object.entries(pattern)) if (mins[w]) rows.push([uuid, `${n.toUpperCase()} Learner`, `${n}@example.com`, null, iso(date, "19:00"), iso(date, "19:00", mins[w])]);
    }
  };
  await add(mA, A, 7, PREV_STRAIGHT);
  await add(mB1, B, 5, STRAIGHT);
  await add(mB2, B, 5, SIDE);
  await insertMany(db(), "zoom_participants", ["instance_uuid", "name", "email", "registrant_id", "join_time", "leave_time"], rows);
  // "ns" paid and registered for this batch's Straight link but never came
  await q(`INSERT INTO zoom_registrants (meeting_id, registrant_id, email, first_name, phone, create_time) VALUES ('81100000002', 'r-ns', 'ns@example.com', 'NS', '', now())`);
  invalidate();
});

after(async () => { server?.close(); await db().close(); });

const listsB = async (cookie = admin) => (await call("GET", `/api/batches/${ids.batchB}/lists`, null, { asCookie: cookie })).json;
const groupOf = (lists, who) => Object.entries(lists.callLists).find(([, arr]) => arr.some(r => r.id === ids[who]))?.[0] || null;

test("every learner lands on the one call list their pattern says, or none", async () => {
  const l = await listsB();
  const expected = { js: "just_slipped", sl: "slipping", ed: "early_drop", ns: "never_started", pa: "paid_after_start", st: "steady", ok: null, rp: null, dn: null, fl: "just_slipped", sx: "early_drop", un: null };
  for (const [who, want] of Object.entries(expected)) assert.equal(groupOf(l, who), want, who);
  const all = Object.values(l.callLists).flat();
  assert.equal(new Set(all.map(r => `${r.id}|${r.phase}`)).size, all.length, "nobody is on two lists");
  assert.ok(all.every(r => r.callWhy), "every row says why it is there");
  assert.match(l.callLists.just_slipped[0].callWhy, /Came 4 of 5 weeks.*Missed the latest week \(week 5\)/);
  const flRow = Object.values(l.callLists).flat().find(r => r.id === ids.fl);
  assert.match(flRow.callWhy, /week 1[2-4]/, "Side weeks are numbered 8–14");
});

test("repeat students: came to an earlier batch's Straight Flute", async () => {
  const rows = (await call("GET", `/api/batches/${ids.batchB}/learners`)).json.learners;
  const by = w => rows.find(r => r.id === ids[w]);
  assert.equal(by("rp").type, "Repeat");
  assert.equal(by("rp").repeatOf, A);
  assert.equal(by("js").type, "New");
  assert.equal(by("pa").paidAfterStart, true);
  assert.equal(by("js").paidAfterStart, false);
});

test("one retention rule: Overview card = Retention page, for both flutes", async () => {
  const ov = (await call("GET", `/api/batches/${ids.batchB}/overview`)).json;
  const p1 = ov.batch.phaseSummary.All.p1, p2 = ov.batch.phaseSummary.All.p2;
  // Straight week 1: js sl ed st ok rp dn = 7; week 5: st ok rp pa = 4, of whom week-1 starters st ok rp = 3
  assert.equal(p1.w1AnyAttended, 7);
  assert.equal(p1.anyWeek, 5);
  assert.equal(p1.retainedNow, 3);
  const j = (await call("GET", `/api/batches/${ids.batchB}/journey`)).json;
  assert.equal(j.funnel.startedW1, p1.w1AnyAttended);
  // Side (fl, sx; "un" is not placed): week 8 both came; week 12 neither
  assert.equal(p2.paid, 2);
  assert.equal(p2.w1AnyAttended, 2);
  assert.equal(p2.retainedNow, 0);
  const sj = (await call("GET", `/api/batches/${ids.batchB}/journey?flute=side`)).json;
  assert.equal(sj.funnel.startedSide, p2.w1AnyAttended);
  assert.equal(sj.funnel.latestSideRetained, p2.retainedNow);
  assert.equal(sj.funnel.latestSideAttended, 0);
  // Paid, never came = no 20+ min session: only "ns"
  assert.equal(p1.neverCame, 1);
  assert.deepEqual(ov.simple.neverCame.filter(x => x.phase === "Phase 1").length, 1);
  // The person at Side sessions who was not in the previous Straight group is counted nowhere, but shown
  assert.equal(ov.simple.sideUnplaced, 1);
  assert.equal(p1.repeat, 1);
});

test("journey funnel: the Side group's weeks 1–7 come from the previous batch, week 7 → week 8 measured", async () => {
  const f = (await call("GET", `/api/batches/${ids.batchB}/overview`)).json.funnels;
  assert.equal(f.side.cohort, A);
  assert.equal(f.side.w1, 3); // fl sx rp came in A week 1
  assert.equal(f.side.w7, 2); // fl sx came in A week 7
  assert.equal(f.side.joinedSide, 2);
  assert.deepEqual(f.side.w7ToW8, { of: 2, came: 2 });
  assert.equal(f.straight.w1, 7);
  assert.equal(f.straight.joinedSide, null, "this batch's Straight group reaches Side next batch");
});

test("Today's calls in the overview = lists 1–5 in the Call list (badge and headline match)", async () => {
  const ov = (await call("GET", `/api/batches/${ids.batchB}/overview`)).json;
  const l = await listsB();
  for (const k of ["just_slipped", "slipping", "dropped_class", "early_drop", "never_started", "paid_after_start", "steady"]) {
    assert.equal(ov.simple.callLists[k].length, l.callLists[k].length, k);
  }
});

test("call log: new answers are saved and counted; bad answers and 'will rejoin' without a date are refused", async () => {
  const bad1 = await call("POST", "/api/calls", { learnerId: ids.js, batchId: ids.batchB, phase: "Phase 1", outcome: "Reached – call back later", nextLevel: "Maybe" }, { asCookie: team });
  assert.equal(bad1.status, 400);
  const bad2 = await call("POST", "/api/calls", { learnerId: ids.js, outcome: "Reached – will rejoin" }, { asCookie: team });
  assert.equal(bad2.status, 400);
  assert.match(bad2.json.error, /follow-up date/);
  const bad3 = await call("POST", "/api/calls", { learnerId: ids.js, outcome: "No answer", reason: "Because" }, { asCookie: team });
  assert.equal(bad3.status, 400);
  const ok = await call("POST", "/api/calls", { learnerId: ids.js, batchId: ids.batchB, phase: "Phase 1", outcome: "Reached – will rejoin", reason: "Did not get the link", followUp: addDays(today, 3), wantsRepeat: "No", nextLevel: "Interested", callList: "just_slipped" }, { asCookie: team });
  assert.equal(ok.status, 200);
  await call("POST", "/api/calls", { learnerId: ids.fl, batchId: ids.batchB, phase: "Phase 2", outcome: "Reached – call back later", reason: "Money / price", nextLevel: "Not now", callList: "just_slipped" }, { asCookie: team });
  const row = (await q(`SELECT wants_repeat, next_level, call_list FROM call_logs WHERE learner_id = $1`, [ids.js]))[0];
  assert.deepEqual(row, { wants_repeat: "No", next_level: "Interested", call_list: "just_slipped" });
  const cs = (await call("GET", `/api/batches/${ids.batchB}/call-stats`, null, { asCookie: team })).json;
  assert.equal(cs.thisWeek.made, 2);
  assert.equal(cs.thisWeek.reached, 2);
  assert.equal(cs.thisWeek.willRejoin, 1);
  assert.equal(cs.nextLevel.p1.interested, 1);
  assert.equal(cs.nextLevel.p2.notNow, 1);
  assert.equal(cs.nextLevel.p1.bought, null, "not known from TagMango yet: never guessed");
  assert.deepEqual(cs.topReasons.map(r => r.reason).sort(), ["Did not get the link", "Money / price"]);
  const opts = (await call("GET", "/api/calls/options", null, { asCookie: team })).json;
  assert.ok(opts.reasons.includes("Watching recordings instead") && opts.nextLevel.includes("Interested") && opts.lists.length === 8);
});

test("no-answer rule data: two no-answers in 5 days are counted per learner", async () => {
  for (let i = 0; i < 2; i++) await call("POST", "/api/calls", { learnerId: ids.sl, batchId: ids.batchB, phase: "Phase 1", outcome: "No answer" }, { asCookie: team });
  const c = (await listsB(team)).calls[ids.sl];
  assert.equal(c.noAnswer5d, 2);
  assert.equal(c.noAnswerTotal, 2);
});

test("roles: callers get the lists and call stats but cannot export; viewers get neither", async () => {
  assert.equal((await call("GET", `/api/batches/${ids.batchB}/lists`, null, { asCookie: team })).status, 200);
  assert.equal((await call("GET", `/api/batches/${ids.batchB}/call-stats`, null, { asCookie: team })).status, 200);
  assert.equal((await call("POST", "/api/exports", { kind: "csv", what: "x", rows: 3 }, { asCookie: team })).status, 403);
  assert.equal((await call("GET", "/api/exports", null, { asCookie: team })).status, 403);
  assert.equal((await call("GET", "/api/customers", null, { asCookie: team })).status, 403);
  assert.equal((await call("GET", `/api/batches/${ids.batchB}/lists`, null, { asCookie: viewer })).status, 403);
  assert.equal((await call("GET", `/api/batches/${ids.batchB}/call-stats`, null, { asCookie: viewer })).status, 403);
  assert.equal((await call("GET", `/api/batches/${ids.batchB}/overview`, null, { asCookie: viewer })).status, 200);
  assert.equal((await call("GET", `/api/batches/${ids.batchB}/call-stats`, null, { asCookie: "" })).status, 401);
});

test("exports: an admin export is logged with who, what and how many rows", async () => {
  assert.equal((await call("POST", "/api/exports", { kind: "pdf" })).status, 400);
  assert.equal((await call("POST", "/api/exports", { kind: "csv", what: "list-just_slipped-batch-2.csv", rows: 12 })).status, 200);
  assert.equal((await call("POST", "/api/exports", { kind: "copy_numbers", what: "list steady", rows: 3 })).status, 200);
  const ex = (await call("GET", "/api/exports")).json.exports;
  assert.equal(ex[0].kind, "copy_numbers");
  assert.deepEqual([ex[1].what, ex[1].rows, ex[1].userName], ["list-just_slipped-batch-2.csv", 12, "Harsh Dave"]);
});

test("customers: New or repeat filter and type column, separate from the flute filter", async () => {
  const rep = (await call("GET", `/api/customers?batchId=${ids.batchB}&type=Repeat`)).json;
  assert.deepEqual(rep.rows.map(r => r.id), [ids.rp]);
  assert.equal(rep.rows[0].batchType, "Repeat");
  const side = (await call("GET", `/api/customers?batchId=${ids.batchB}&inBatch=Phase%202`)).json;
  assert.deepEqual(side.rows.map(r => r.id).sort(), [ids.fl, ids.sx].sort());
  const newStraight = (await call("GET", `/api/customers?batchId=${ids.batchB}&inBatch=Phase%201&type=New&limit=200`)).json;
  assert.ok(!newStraight.rows.some(r => r.id === ids.rp) && newStraight.rows.some(r => r.id === ids.js));
});

test("alerts say which flute they are about; bootstrap carries the server's rule defaults", async () => {
  const ov = (await call("GET", `/api/batches/${ids.batchB}/overview`)).json;
  const dip = ov.alerts.find(a => a.id === "dip-p1");
  assert.ok(dip, "Straight week 4 → 5 dropped from 6 to 4 Sundays");
  assert.deepEqual(dip.phases, ["Phase 1"]);
  assert.match(dip.title, /^Straight Flute Sunday attendance down/);
  const boot = (await call("GET", "/api/bootstrap")).json;
  assert.deepEqual(boot.defaultRules, DEFAULT_RULES);
  assert.equal(boot.callLists.length, 8); // 3 split into 3a / 3b (audit 7 Dec)
});

test("security headers on the page and the API", async () => {
  for (const path of ["/", "/api/auth/me"]) {
    const r = await fetch(base + path);
    assert.match(r.headers.get("content-security-policy") || "", /script-src 'self' 'unsafe-inline' https:\/\/cdn\.jsdelivr\.net/, path);
    assert.equal(r.headers.get("x-content-type-options"), "nosniff");
    assert.equal(r.headers.get("x-frame-options"), "DENY");
  }
  const html = await (await fetch(base + "/")).text();
  assert.match(html, /chart\.js@4\.6\.2\/dist\/chart\.umd\.min\.js" integrity="sha384-/);
});
