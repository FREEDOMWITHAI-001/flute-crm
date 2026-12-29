// Endpoint coverage beyond api.test.js: role access per route, users, rules, batches & meetings,
// calls, activities, the lead journey, profiles, review queue, do-not-contact, sync and input safety.
// Real HTTP server + in-memory Postgres (PGlite). No network: Zoom/TagMango have no credentials here.
import { hidePhones } from "../server/privacy.js";
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { initDb, q, q1, insertMany, db } from "../server/db.js";
import { ensureFirstAdmin } from "../server/auth.js";
import { createApp } from "../server/index.js";
import { invalidate } from "../server/store.js";
import { todayIst, addDays, weekday } from "../server/time.js";

let server, base, admin = "", viewer = "", team = "";
const ids = {};

async function call(method, path, body, { asCookie = admin, raw } = {}) {
  const res = await fetch(base + path, {
    method,
    headers: { "Content-Type": "application/json", ...(asCookie ? { Cookie: asCookie } : {}) },
    body: raw !== undefined ? raw : body ? JSON.stringify(body) : undefined
  });
  const json = await res.json().catch(() => null);
  return { status: res.status, json, headers: res.headers };
}

async function loginAs(email, password) {
  const r = await call("POST", "/api/auth/login", { email, password }, { asCookie: "" });
  assert.equal(r.status, 200, JSON.stringify(r.json));
  return r.headers.get("set-cookie").split(";")[0];
}

/** Run each [method, path, body] as one cookie; return the ones whose status differs from `want`. */
async function mismatches(routes, cookie, want) {
  const out = [];
  for (const [method, path, body] of routes) {
    const r = await call(method, path, body, { asCookie: cookie });
    if (r.status !== want) out.push(`${method} ${path} -> ${r.status}`);
  }
  return out;
}

const team_ = async () => (await call("GET", "/api/settings")).json.team;
const userId = async email => (await team_()).find(u => u.email === email)?.id;
const lists = async () => (await call("GET", `/api/batches/${ids.batch}/lists`)).json;
const journeyOf = async (id, cookie = admin) => call("GET", `/api/learners/${id}/journey`, null, { asCookie: cookie });
const setRules = rules => call("PUT", "/api/settings/rules", { rules });

// A recent, already-started batch so week 1 is in the past and synced
const today = todayIst();
const lastSunday = addDays(today, -weekday(today));
const START = addDays(lastSunday, -14);
const FAR = "2030-01-06"; // a Sunday, used for batch CRUD tests
const iso = (date, hhmm) => new Date(`${date}T${hhmm}:00+05:30`).toISOString();

before(async () => {
  process.env.ZOOM_1_LABEL = "connect@daveharsh.com";
  process.env.TAGMANGO_WEBHOOK_SECRET = "s3cret-value";
  delete process.env.CRON_SECRET;
  delete process.env.TAGMANGO_API_KEY;
  delete process.env.TAGMANGO_PULL_URL;
  await initDb({ dataDir: ":memory:" });
  await ensureFirstAdmin({ ADMIN_EMAIL: "harsh@example.com", ADMIN_PASSWORD: "admin-pass-1", ADMIN_NAME: "Harsh Dave" });
  server = createApp().listen(0);
  await new Promise(r => server.once("listening", r));
  base = `http://127.0.0.1:${server.address().port}`;
  admin = await loginAs("harsh@example.com", "admin-pass-1");

  assert.equal((await call("POST", "/api/users", { name: "Vera Viewer", email: "viewer@example.com", role: "Viewer", password: "viewer-pass" })).status, 200);
  assert.equal((await call("POST", "/api/users", { name: "Tara Team", email: "team@example.com", role: "Team member", password: "team-pass-1" })).status, 200);
  viewer = await loginAs("viewer@example.com", "viewer-pass");
  team = await loginAs("team@example.com", "team-pass-1");

  const csv = [
    "Customer Name,Email,Phone,Country,Payment Date,Status",
    `Asha Rao,asha@example.com,+91 9820000001,India,${addDays(START, -5)},Completed`,
    `Bala Iyer,bala@example.com,9820000002,India,${addDays(START, -4)},Completed`,
    `Chitra Nair,chitra@example.com,+1 415 555 0103,USA,${addDays(START, -4)},Refunded`,
    `Deepa Shah,deepa@example.com,9820000004,India,${addDays(START, -3)},Completed`,
    `Eshan Kapoor,eshan@example.com,9820000005,India,${addDays(START, -3)},Completed`
  ].join("\n");
  assert.equal((await call("POST", "/api/learners/import", { csv })).status, 200);
  for (const l of await q(`SELECT id, email FROM learners`)) ids[l.email.split("@")[0]] = l.id;

  const b = await call("POST", "/api/batches", { startDate: START, name: "Test batch" });
  assert.equal(b.status, 200, JSON.stringify(b.json));
  ids.batch = b.json.id;
  const m = await call("POST", `/api/batches/${ids.batch}/meetings`, { slot: "learning_p1", zoomAccount: "zoom1", ref: "842 9104 3312", startTime: "19:00", durationMin: 90 });
  assert.equal(m.status, 200, JSON.stringify(m.json));
  ids.meeting = m.json.id;

  await q(`INSERT INTO zoom_instances (uuid, batch_meeting_id, meeting_id, zoom_account, start_time, end_time, report_synced_at)
           VALUES ('w1', $1, '84291043312', 'zoom1', $2, $3, now())`, [ids.meeting, iso(START, "19:00"), iso(START, "20:30")]);
  await insertMany(db(), "zoom_participants", ["instance_uuid", "name", "email", "registrant_id", "join_time", "leave_time"], [
    ["w1", "Asha Rao", "asha@example.com", null, iso(START, "19:00"), iso(START, "20:30")],
    ["w1", "Bala phone", "", "rB", iso(START, "19:00"), iso(START, "19:30")],
    ["w1", "Mystery Guest", "", null, iso(START, "19:05"), iso(START, "20:05")]
  ]);
  await q(`INSERT INTO zoom_registrants (meeting_id, registrant_id, email, first_name, phone, create_time) VALUES
           ('84291043312', 'rA', 'asha@example.com', 'Asha', '', $1),
           ('84291043312', 'rB', 'b.other@gmail.com', 'Bala', '+919820000002', $1),
           ('84291043312', 'rD', 'deepa@example.com', 'Deepa', '', $1)`, [iso(addDays(START, -2), "10:00")]);
  invalidate();
  ids.session = `${ids.batch}-learning_p1-${START}`;
});

after(async () => {
  server?.close();
  await db().close();
});

// ---------------------------------------------------------------- Role access

const protectedReads = () => [
  ["GET", "/api/auth/me"], ["GET", "/api/bootstrap"],
  ["GET", `/api/batches/${ids.batch}/overview`], ["GET", `/api/batches/${ids.batch}/journey`],
  ["GET", `/api/batches/${ids.batch}/sessions`], ["GET", `/api/sessions/${ids.session}`],
  ["GET", `/api/batches/${ids.batch}/learners`], ["GET", "/api/learners/search?q=asha"], ["GET", `/api/learners/${ids.asha}`],
  ["GET", `/api/batches/${ids.batch}/lists`], ["GET", "/api/calls/options"], ["GET", `/api/learners/${ids.asha}/calls`],
  ["GET", "/api/activity/options"], ["GET", `/api/learners/${ids.asha}/journey`],
  ["GET", `/api/batches/${ids.batch}/review`], ["GET", "/api/sync"], ["GET", "/api/settings"]
];
const adminWrites = () => [
  ["POST", "/api/review/resolve", {}], ["POST", "/api/sync/run", { source: "zoom" }], ["PUT", "/api/settings/rules", { rules: {} }],
  ["POST", "/api/batches", {}], ["PUT", `/api/batches/${ids.batch}`, {}], ["DELETE", "/api/batches/999999"],
  ["POST", `/api/batches/${ids.batch}/meetings`, {}], ["PUT", "/api/meetings/999999", {}], ["DELETE", "/api/meetings/999999"],
  ["POST", "/api/users", {}], ["PUT", "/api/users/999999", {}], ["DELETE", "/api/users/999999"],
  ["POST", "/api/dnc", {}], ["DELETE", "/api/dnc/email%3Anobody%40x.com"],
  ["POST", "/api/learners/import", {}], ["POST", "/api/tagmango/register-webhooks", {}]
];

test("signed-out requests get 401 on every protected route, reads and writes alike", async () => {
  const routes = [...protectedReads(), ...adminWrites(), ["POST", "/api/calls", {}], ["POST", "/api/activities", {}]];
  assert.deepEqual(await mismatches(routes, "", 401), []);
  assert.deepEqual(await mismatches(routes, "fg_session=not-a-real-token", 401), [], "a forged cookie is the same as none");
});

test("Admin gets 200 on every read route", async () => {
  assert.deepEqual(await mismatches(protectedReads(), admin, 200), []);
});

test("Viewer can read only the overview, batch journey, bootstrap and their own identity", async () => {
  const allowed = new Set(["/api/auth/me", "/api/bootstrap", `/api/batches/${ids.batch}/overview`, `/api/batches/${ids.batch}/journey`]);
  const reads = protectedReads();
  assert.deepEqual(await mismatches(reads.filter(([, p]) => allowed.has(p)), viewer, 200), []);
  assert.deepEqual(await mismatches(reads.filter(([, p]) => !allowed.has(p)), viewer, 403), []);
});

test("Team member can read lists, calls, activity options and learner journeys, nothing admin-only", async () => {
  const allowed = new Set(["/api/auth/me", "/api/bootstrap", `/api/batches/${ids.batch}/lists`, "/api/calls/options",
    `/api/learners/${ids.asha}/calls`, "/api/activity/options", `/api/learners/${ids.asha}/journey`]);
  const reads = protectedReads();
  assert.deepEqual(await mismatches(reads.filter(([, p]) => allowed.has(p)), team, 200), []);
  assert.deepEqual(await mismatches(reads.filter(([, p]) => !allowed.has(p)), team, 403), []);
});

test("Viewer and Team member get 403 on every admin-only write", async () => {
  assert.deepEqual(await mismatches(adminWrites(), viewer, 403), []);
  assert.deepEqual(await mismatches(adminWrites(), team, 403), []);
});

test("Viewer cannot log calls or activities; Team member can", async () => {
  assert.equal((await call("POST", "/api/calls", { learnerId: ids.eshan, outcome: "No answer" }, { asCookie: viewer })).status, 403);
  assert.equal((await call("POST", "/api/activities", { learnerId: ids.eshan, channel: "whatsapp", action: "Sent a message" }, { asCookie: viewer })).status, 403);
  assert.equal((await call("POST", "/api/activities", { learnerId: ids.eshan, channel: "whatsapp", action: "Sent a message" }, { asCookie: team })).status, 200);
});

test("bootstrap extra hides alerts from Team members and the unmatched count from non-admins", async () => {
  const a = (await call("GET", "/api/bootstrap/extra")).json;
  const v = (await call("GET", "/api/bootstrap/extra", null, { asCookie: viewer })).json;
  const t = (await call("GET", "/api/bootstrap/extra", null, { asCookie: team })).json;
  assert.ok(a.unmatchedCount >= 1, "admin sees the Mystery Guest");
  assert.equal(v.unmatchedCount, 0);
  assert.equal(t.unmatchedCount, 0);
  assert.deepEqual(t.alerts, []);
  assert.ok(v.alerts.length > 0, "viewer still sees alerts");
  assert.equal((await call("GET", "/api/bootstrap", null, { asCookie: team })).json.user.role, "Team member");
  assert.equal((await call("GET", "/api/bootstrap/extra", null, { asCookie: "" })).status, 401);
});

test("bootstrap is the fast first screen: user, batches, rules and sync sources, with no heavy numbers", async () => {
  const b = (await call("GET", "/api/bootstrap")).json;
  assert.deepEqual(Object.keys(b).sort(), ["batches", "callLists", "defaultBatchId", "defaultRules", "meta", "pageList", "rules", "sync", "unmatchedCount", "user"]);
  assert.deepEqual(b.sync.alerts, []);
  assert.equal(b.unmatchedCount, 0);
  assert.ok(b.batches.length >= 1 && b.batches.every(x => x.startDate && x.endDate && x.status));
});

test("auth/me returns the public user with initials and no password hash", async () => {
  const r = await call("GET", "/api/auth/me");
  assert.equal(r.status, 200);
  assert.deepEqual(Object.keys(r.json.user).sort(), ["email", "id", "initials", "name", "role"]);
  assert.equal(r.json.user.initials, "HD");
  assert.equal(r.json.user.role, "Admin");
});

test("logout ends the session: the same cookie is 401 afterwards", async () => {
  const c = await loginAs("viewer@example.com", "viewer-pass");
  assert.equal((await call("GET", "/api/auth/me", null, { asCookie: c })).status, 200);
  assert.equal((await call("POST", "/api/auth/logout", null, { asCookie: c })).status, 200);
  assert.equal((await call("GET", "/api/auth/me", null, { asCookie: c })).status, 401);
});

test("login is case-insensitive on email and rejects an empty body with 401", async () => {
  assert.equal((await call("POST", "/api/auth/login", { email: "  HARSH@Example.com ", password: "admin-pass-1" }, { asCookie: "" })).status, 200);
  assert.equal((await call("POST", "/api/auth/login", {}, { asCookie: "" })).status, 401);
});

test("an unknown /api path is a JSON 404, not the HTML app", async () => {
  const r = await call("GET", "/api/does-not-exist");
  assert.equal(r.status, 404);
  assert.equal(r.json.error, "Not found");
});

// ---------------------------------------------------------------- Users

test("creating a user stores a lowercased email and lists them in the team", async () => {
  const r = await call("POST", "/api/users", { name: "New Person", email: "  New.Person@Example.COM ", role: "Viewer", password: "longenough" });
  assert.equal(r.status, 200);
  const u = (await team_()).find(x => x.id === r.json.id);
  assert.deepEqual([u.email, u.role, u.active], ["new.person@example.com", "Viewer", true]);
  assert.equal(u.password_hash, undefined, "no hashes in the team list");
  await loginAs("new.person@example.com", "longenough");
});

test("creating a user rejects a bad email, a missing name and an unknown role", async () => {
  for (const body of [
    { name: "X", email: "not-an-email", role: "Viewer", password: "longenough" },
    { name: "", email: "x1@example.com", role: "Viewer", password: "longenough" },
    { name: "X", email: "x2@example.com", role: "Owner", password: "longenough" },
    { name: "X", email: "x3@example.com", password: "longenough" }
  ]) {
    const r = await call("POST", "/api/users", body);
    assert.equal(r.status, 400, JSON.stringify(body));
  }
});

test("creating a user with an email already taken (any case) is 400", async () => {
  const r = await call("POST", "/api/users", { name: "Dup", email: "VIEWER@example.com", role: "Viewer", password: "longenough" });
  assert.equal(r.status, 400);
  assert.match(r.json.error, /already exists/);
});

test("passwords need at least 8 characters: 7 is rejected, 8 is accepted", async () => {
  assert.equal((await call("POST", "/api/users", { name: "Seven", email: "seven@example.com", role: "Viewer", password: "1234567" })).status, 400);
  assert.equal((await call("POST", "/api/users", { name: "Eight", email: "eight@example.com", role: "Viewer", password: "12345678" })).status, 200);
});

test("changing a user's role changes what they can open on their next request", async () => {
  await call("POST", "/api/users", { name: "Role Swap", email: "swap@example.com", role: "Team member", password: "swap-pass-1" });
  const c = await loginAs("swap@example.com", "swap-pass-1");
  const id = await userId("swap@example.com");
  assert.equal((await call("GET", `/api/batches/${ids.batch}/lists`, null, { asCookie: c })).status, 200);
  assert.equal((await call("PUT", `/api/users/${id}`, { role: "Viewer", name: "Role Swapped" })).status, 200);
  assert.equal((await call("GET", `/api/batches/${ids.batch}/lists`, null, { asCookie: c })).status, 403);
  assert.equal((await call("GET", `/api/batches/${ids.batch}/overview`, null, { asCookie: c })).status, 200);
  const u = (await team_()).find(x => x.id === id);
  assert.deepEqual([u.role, u.name], ["Viewer", "Role Swapped"]);
});

test("updating a user rejects an unknown role and a short password", async () => {
  const id = await userId("swap@example.com");
  assert.equal((await call("PUT", `/api/users/${id}`, { role: "Superuser" })).status, 400);
  assert.equal((await call("PUT", `/api/users/${id}`, { password: "short" })).status, 400);
  assert.equal((await call("PUT", `/api/users/${id}`, { password: "" })).status, 400);
});

test("an admin cannot demote or deactivate themselves", async () => {
  const me = (await call("GET", "/api/auth/me")).json.user.id;
  assert.equal((await call("PUT", `/api/users/${me}`, { role: "Viewer" })).status, 400);
  assert.equal((await call("PUT", `/api/users/${me}`, { active: false })).status, 400);
  assert.equal((await call("PUT", `/api/users/${me}`, { role: "Admin", name: "Harsh Dave" })).status, 200, "keeping Admin is fine");
  assert.equal((await call("GET", "/api/settings")).status, 200, "still admin");
});

test("deactivating a user signs them out and blocks login; reactivating lets them back in", async () => {
  await call("POST", "/api/users", { name: "Paused", email: "paused@example.com", role: "Viewer", password: "paused-pass" });
  const c = await loginAs("paused@example.com", "paused-pass");
  const id = await userId("paused@example.com");
  assert.equal((await call("PUT", `/api/users/${id}`, { active: false })).status, 200);
  assert.equal((await call("GET", "/api/auth/me", null, { asCookie: c })).status, 401);
  assert.equal((await call("POST", "/api/auth/login", { email: "paused@example.com", password: "paused-pass" }, { asCookie: "" })).status, 401);
  assert.equal((await call("PUT", `/api/users/${id}`, { active: true })).status, 200);
  await loginAs("paused@example.com", "paused-pass");
});

test("resetting a password signs the user out and only the new password works", async () => {
  await call("POST", "/api/users", { name: "Reset Me", email: "reset@example.com", role: "Viewer", password: "old-password" });
  const c = await loginAs("reset@example.com", "old-password");
  const id = await userId("reset@example.com");
  assert.equal((await call("PUT", `/api/users/${id}`, { password: "new-password" })).status, 200);
  assert.equal((await call("GET", "/api/auth/me", null, { asCookie: c })).status, 401);
  assert.equal((await call("POST", "/api/auth/login", { email: "reset@example.com", password: "old-password" }, { asCookie: "" })).status, 401);
  await loginAs("reset@example.com", "new-password");
});

test("deleting a user removes them from the team and kills their session", async () => {
  await call("POST", "/api/users", { name: "Leaving", email: "leaving@example.com", role: "Team member", password: "leaving-pass" });
  const c = await loginAs("leaving@example.com", "leaving-pass");
  // A call they logged survives their deletion (caller_id goes to null, the name stays)
  assert.equal((await call("POST", "/api/calls", { learnerId: ids.eshan, outcome: "No answer" }, { asCookie: c })).status, 200);
  const id = await userId("leaving@example.com");
  assert.equal((await call("DELETE", `/api/users/${id}`)).status, 200);
  assert.equal(await userId("leaving@example.com"), undefined);
  assert.equal((await call("GET", "/api/auth/me", null, { asCookie: c })).status, 401);
  const calls = (await call("GET", `/api/learners/${ids.eshan}/calls`)).json.calls;
  assert.ok(calls.some(x => x.callerName === "Leaving"));
});

test("an admin cannot delete themselves", async () => {
  const me = (await call("GET", "/api/auth/me")).json.user.id;
  const r = await call("DELETE", `/api/users/${me}`);
  assert.equal(r.status, 400);
  assert.match(r.json.error, /delete yourself/);
  assert.ok(await userId("harsh@example.com"));
});

// ---------------------------------------------------------------- Rules

test("rules start at the defaults and are the same in bootstrap and settings", async () => {
  const s = (await call("GET", "/api/settings")).json.rules;
  const b = (await call("GET", "/api/bootstrap")).json.rules;
  assert.deepEqual(s, b);
  assert.equal(s.attendedMinMinutes, 1);
  assert.deepEqual(s.regularSessionTypes, ["Sunday Learning"]);
});

test("rules reject negative, over-600, non-numeric and null numbers and save nothing", async () => {
  const before = (await call("GET", "/api/settings")).json.rules;
  for (const v of [-1, 601, "abc", {}, "1e9"]) {
    const r = await setRules({ attendedMinMinutes: 25, lateThresholdMinutes: v });
    assert.equal(r.status, 400, `lateThresholdMinutes=${JSON.stringify(v)}`);
    assert.match(r.json.error, /lateThresholdMinutes/);
  }
  assert.deepEqual((await call("GET", "/api/settings")).json.rules, before, "a rejected save changes nothing");
});

test("rules round numbers, accept numeric strings, ignore unknown keys and keep other rules", async () => {
  const r = await setRules({ lateThresholdMinutes: "12.6", madeUpRule: 5, regularSessionTypes: ["Sunday Learning", 7] });
  assert.equal(r.status, 200);
  assert.equal(r.json.rules.lateThresholdMinutes, 13);
  assert.equal(r.json.rules.madeUpRule, undefined);
  assert.deepEqual(r.json.rules.regularSessionTypes, ["Sunday Learning", "7"]);
  assert.equal(r.json.rules.attendedMinMinutes, 1, "untouched rule kept");
  await setRules({ lateThresholdMinutes: 10, regularSessionTypes: ["Sunday Learning"] });
});

test("raising attendedMinMinutes drops a 30-minute attendee from week-1 attendance and the journey", async () => {
  const w1 = async () => (await call("GET", `/api/batches/${ids.batch}/overview`)).json.batch.phaseSummary.All.p1.w1Attended;
  assert.equal(await w1(), 2, "Asha 90 min + Bala 30 min");
  const came = async () => (await journeyOf(ids.bala)).json.items.find(x => x.kind === "session").came;
  assert.equal(await came(), true);
  assert.equal((await setRules({ attendedMinMinutes: 45 })).status, 200);
  assert.equal(await w1(), 1);
  assert.equal(await came(), false, "Bala joined but did not count as came");
  assert.equal((await journeyOf(ids.bala)).json.counts.sessions, 0);
  await setRules({ attendedMinMinutes: 20 });
  assert.equal(await w1(), 2);
});

test("rules: a body without rules is a no-op that returns the current rules", async () => {
  const r = await call("PUT", "/api/settings/rules", {});
  assert.equal(r.status, 200);
  assert.equal(r.json.rules.attendedMinMinutes, 20);
});

test("rules sent as a string instead of an object are rejected with 400", async () => {
  assert.equal((await call("PUT", "/api/settings/rules", { rules: "attendedMinMinutes=5" })).status, 400);
});

// ---------------------------------------------------------------- Batches

test("a new batch keeps its name and shows in settings and bootstrap with an end date", async () => {
  const r = await call("POST", "/api/batches", { startDate: FAR, name: "Far batch" });
  assert.equal(r.status, 200);
  ids.far = r.json.id;
  const s = (await call("GET", "/api/settings")).json.batches.find(b => b.id === ids.far);
  assert.deepEqual([s.name, s.startDate, s.breakWeeks, s.meetings], ["Far batch", FAR, [], []]);
  const b = (await call("GET", "/api/bootstrap")).json.batches.find(x => x.id === ids.far);
  assert.equal(b.name, "Far batch");
  assert.equal(b.endDate, addDays(FAR, 6 * 7 + 6), "7 teaching Sundays, ends the Saturday after the 7th");
});

test("creating a batch rejects a weekday, a bad format, a missing date and a duplicate start", async () => {
  for (const startDate of ["2030-01-07", "06/01/2030", "", undefined, FAR]) {
    assert.equal((await call("POST", "/api/batches", { startDate })).status, 400, String(startDate));
  }
});

test("break weeks: saved sorted and de-duplicated, and they push the batch end date out", async () => {
  const breaks = [addDays(FAR, 21), addDays(FAR, 14), addDays(FAR, 14)];
  assert.equal((await call("PUT", `/api/batches/${ids.far}`, { breakWeeks: breaks, name: "Far batch (renamed)" })).status, 200);
  const s = (await call("GET", "/api/settings")).json.batches.find(b => b.id === ids.far);
  assert.deepEqual(s.breakWeeks, [addDays(FAR, 14), addDays(FAR, 21)]);
  assert.equal(s.name, "Far batch (renamed)");
  const b = (await call("GET", "/api/bootstrap")).json.batches.find(x => x.id === ids.far);
  assert.equal(b.endDate, addDays(FAR, 8 * 7 + 6), "two breaks = two extra weeks");
  assert.equal((await call("PUT", `/api/batches/${ids.far}`, { breakWeeks: [] })).status, 200);
  assert.deepEqual((await call("GET", "/api/settings")).json.batches.find(x => x.id === ids.far).breakWeeks, []);
});

test("break weeks reject a non-list, a non-Sunday and more than four", async () => {
  assert.equal((await call("PUT", `/api/batches/${ids.far}`, { breakWeeks: addDays(FAR, 7) })).status, 400);
  assert.equal((await call("PUT", `/api/batches/${ids.far}`, { breakWeeks: [addDays(FAR, 8)] })).status, 400);
  const five = [1, 2, 3, 4, 5].map(n => addDays(FAR, 7 * n));
  const r = await call("PUT", `/api/batches/${ids.far}`, { breakWeeks: five });
  assert.equal(r.status, 400);
  assert.match(r.json.error, /At most 4/);
});

test("moving a batch start date must land on a Sunday", async () => {
  assert.equal((await call("PUT", `/api/batches/${ids.far}`, { startDate: "2030-01-08" })).status, 400);
  assert.equal((await call("PUT", `/api/batches/${ids.far}`, { startDate: "2030-01-13" })).status, 200);
  assert.equal((await call("GET", "/api/settings")).json.batches.find(b => b.id === ids.far).startDate, "2030-01-13");
});

test("moving a batch onto another batch's start date is a 400, not a server error", async () => {
  assert.equal((await call("PUT", `/api/batches/${ids.far}`, { startDate: START })).status, 400);
});

test("every batch read returns 404 for a batch that does not exist", async () => {
  const routes = ["overview", "journey", "sessions", "learners", "lists", "review"].map(p => ["GET", `/api/batches/999999/${p}`]);
  assert.deepEqual(await mismatches(routes, admin, 404), []);
});

test("deleting a batch removes it and its meetings; its overview is then 404", async () => {
  const r = await call("POST", "/api/batches", { startDate: "2031-01-05" });
  const m = await call("POST", `/api/batches/${r.json.id}/meetings`, { slot: "practice_p1", zoomAccount: "zoom1", ref: "111 222 333" });
  assert.equal(m.status, 200);
  assert.equal((await call("DELETE", `/api/batches/${r.json.id}`)).status, 200);
  assert.equal((await call("GET", `/api/batches/${r.json.id}/overview`)).status, 404);
  const s = (await call("GET", "/api/settings")).json;
  assert.ok(!s.batches.some(b => b.id === r.json.id));
  assert.equal(await q1(`SELECT id FROM batch_meetings WHERE id = $1`, [m.json.id]), null);
});

// ---------------------------------------------------------------- Meetings

test("a meeting from a /j/ join link stores the numeric ID, start time and duration", async () => {
  const r = await call("POST", `/api/batches/${ids.far}/meetings`, { slot: "practice_p1", zoomAccount: "zoom1", ref: "https://us02web.zoom.us/j/81234567890?pwd=abc", startTime: "19:30", durationMin: "60" });
  assert.equal(r.status, 200, JSON.stringify(r.json));
  ids.farMeeting = r.json.id;
  const m = (await call("GET", "/api/settings")).json.batches.find(b => b.id === ids.far).meetings.find(x => x.id === r.json.id);
  assert.deepEqual([m.slot, m.meetingId, m.registrationUrl, m.startTime, m.durationMin], ["practice_p1", "81234567890", null, "19:30", 60]);
});

test("a meeting rejects an unknown slot, an unknown Zoom account, a non-Zoom link and a bad start time", async () => {
  const ok = { slot: "practice_p2", zoomAccount: "zoom1", ref: "123 456 789" };
  for (const [patch, re] of [
    [{ slot: "evening" }, /slot/], [{ zoomAccount: "zoom9" }, /zoomAccount/], [{ ref: "https://meet.google.com/abc" }, /Zoom/],
    [{ ref: "" }, /Zoom/], [{ ref: "https://zoom.us/profile" }, /Zoom/], [{ startTime: "7pm" }, /HH:MM/]
  ]) {
    const r = await call("POST", `/api/batches/${ids.far}/meetings`, { ...ok, ...patch });
    assert.equal(r.status, 400, JSON.stringify(patch));
    assert.match(r.json.error, re);
  }
});

test("editing a meeting changes only the fields sent and still validates them", async () => {
  assert.equal((await call("PUT", `/api/meetings/${ids.farMeeting}`, { ref: "https://zoom.us/meeting/register/AbCdEf123" })).status, 200);
  let m = (await call("GET", "/api/settings")).json.batches.find(b => b.id === ids.far).meetings.find(x => x.id === ids.farMeeting);
  assert.deepEqual([m.slot, m.meetingId, m.startTime], ["practice_p1", null, "19:30"], "slot and time kept, old meeting id cleared");
  assert.ok(m.registrationUrl.includes("/meeting/register/"));
  assert.equal((await call("PUT", `/api/meetings/${ids.farMeeting}`, { slot: "nope" })).status, 400);
  assert.equal((await call("PUT", `/api/meetings/${ids.farMeeting}`, { startTime: "" })).status, 200, "clearing the time is allowed");
  m = (await call("GET", "/api/settings")).json.batches.find(b => b.id === ids.far).meetings.find(x => x.id === ids.farMeeting);
  assert.equal(m.startTime, null);
  assert.equal((await call("PUT", `/api/meetings/${ids.farMeeting}`, {})).status, 200, "an empty edit is a no-op");
});

test("deleting a meeting removes it from settings", async () => {
  assert.equal((await call("DELETE", `/api/meetings/${ids.farMeeting}`)).status, 200);
  const s = (await call("GET", "/api/settings")).json.batches.find(b => b.id === ids.far);
  assert.deepEqual(s.meetings, []);
});

test("adding a meeting to a batch that does not exist is a 404, not a server error", async () => {
  const r = await call("POST", "/api/batches/999999/meetings", { slot: "learning_p1", zoomAccount: "zoom1", ref: "123 456 789" });
  assert.ok([400, 404].includes(r.status), `got ${r.status}`);
});

test("a non-numeric meeting duration is a 400, not a server error", async () => {
  const r = await call("POST", `/api/batches/${ids.far}/meetings`, { slot: "learning_p2", zoomAccount: "zoom1", ref: "555 666 777", durationMin: "ninety" });
  assert.equal(r.status, 400);
});

// ---------------------------------------------------------------- Calls

test("call options list every outcome and reason", async () => {
  const r = (await call("GET", "/api/calls/options", null, { asCookie: team })).json;
  assert.equal(r.outcomes.length, 6);
  assert.ok(r.outcomes.includes("Asked not to be called"));
  assert.ok(r.reasons.includes("Lost interest"));
});

test("a logged call keeps outcome, reason, follow-up, note, batch, phase and the caller's name", async () => {
  const r = await call("POST", "/api/calls", { learnerId: ids.deepa, batchId: ids.batch, phase: "Phase 1", outcome: "Reached – call back later", reason: "Busy / schedule clash", followUp: addDays(today, 3), note: "after 6pm" }, { asCookie: team });
  assert.equal(r.status, 200);
  const c = (await call("GET", `/api/learners/${ids.deepa}/calls`, null, { asCookie: team })).json.calls[0];
  assert.equal(c.id, r.json.id);
  assert.deepEqual([c.outcome, c.reason, c.followUp, c.note, c.batchId, c.phase, c.callerName],
    ["Reached – call back later", "Busy / schedule clash", addDays(today, 3), "after 6pm", ids.batch, "Phase 1", "Tara Team"]);
});

test("a learner's calls come back newest first", async () => {
  await q(`INSERT INTO call_logs (learner_id, outcome, called_at) VALUES ($1, 'No answer', now() - interval '2 days')`, [ids.deepa]);
  await call("POST", "/api/calls", { learnerId: ids.deepa, outcome: "No answer" });
  const calls = (await call("GET", `/api/learners/${ids.deepa}/calls`)).json.calls;
  assert.ok(calls.length >= 3);
  const times = calls.map(c => c.calledAt);
  assert.deepEqual(times, [...times].sort().reverse());
});

test("logging a call rejects an unknown outcome, unknown reason and badly formatted follow-up", async () => {
  for (const body of [
    { learnerId: ids.deepa, outcome: "Maybe" },
    { learnerId: ids.deepa, outcome: "No answer", reason: "Aliens" },
    { learnerId: ids.deepa, outcome: "No answer", followUp: "next week" },
    { learnerId: ids.deepa, outcome: "No answer", followUp: "03/12/2026" }
  ]) assert.equal((await call("POST", "/api/calls", body)).status, 400, JSON.stringify(body));
  assert.equal((await call("POST", "/api/calls", { learnerId: 999999, outcome: "No answer" })).status, 404);
});

test("a call note longer than 1000 characters is cut to 1000, not rejected", async () => {
  const r = await call("POST", "/api/calls", { learnerId: ids.eshan, outcome: "No answer", note: "x".repeat(5000) });
  assert.equal(r.status, 200);
  const row = await q1(`SELECT note FROM call_logs WHERE id = $1`, [r.json.id]);
  assert.equal(row.note.length, 1000);
});

test("a follow-up date that matches YYYY-MM-DD but is not a real day is a 400", async () => {
  assert.equal((await call("POST", "/api/calls", { learnerId: ids.eshan, outcome: "No answer", followUp: "2026-02-30" })).status, 400);
});

test("lists: latest call per learner with calledToday and callCount; a call today takes them off follow-ups due", async () => {
  await q(`INSERT INTO call_logs (learner_id, outcome, follow_up, called_at) VALUES ($1, 'Reached – call back later', $2, now() - interval '4 days')`, [ids.bala, addDays(today, -1)]);
  let l = await lists();
  assert.equal(l.today, today);
  assert.equal(l.calls[ids.bala].calledToday, false);
  assert.ok(l.followUpsDue.some(f => f.id === ids.bala && f.followUp === addDays(today, -1)), "overdue follow-up shows");
  assert.ok(!l.followUpsDue.some(f => f.id === ids.deepa), "a future follow-up is not due yet");
  const n = l.calls[ids.bala].callCount;
  // "Will rejoin" without a follow-up date is refused: there would be nothing to check on Sunday
  assert.equal((await call("POST", "/api/calls", { learnerId: ids.bala, outcome: "Reached – will rejoin" }, { asCookie: team })).status, 400);
  await call("POST", "/api/calls", { learnerId: ids.bala, outcome: "Reached – will rejoin", followUp: addDays(today, 3) }, { asCookie: team });
  l = await lists();
  assert.equal(l.calls[ids.bala].calledToday, true);
  assert.equal(l.calls[ids.bala].callCount, n + 1);
  assert.equal(l.calls[ids.bala].outcome, "Reached – will rejoin");
  assert.ok(!l.followUpsDue.some(f => f.id === ids.bala));
});

test("follow-ups due skip someone whose latest call was 'Asked not to be called'", async () => {
  const id = (await q1(`INSERT INTO learners (source_key, name, email, status) VALUES ('t:frank', 'Frank Dnc', 'frank@example.com', 'paid') RETURNING id`)).id;
  await q(`INSERT INTO call_logs (learner_id, outcome, follow_up, called_at) VALUES ($1, 'Asked not to be called', $2, now() - interval '3 days')`, [id, addDays(today, -1)]);
  invalidate();
  assert.ok(!(await lists()).followUpsDue.some(f => f.id === id));
});

// ---------------------------------------------------------------- Activities

test("activity options list the actions for whatsapp, email, meeting and note", async () => {
  const r = (await call("GET", "/api/activity/options", null, { asCookie: team })).json.actions;
  assert.deepEqual(Object.keys(r).sort(), ["email", "meeting", "note", "whatsapp"]);
  assert.deepEqual(r.note, ["Note"]);
});

test("every channel/action pair from the options can be logged and is counted on the journey", async () => {
  const actions = (await call("GET", "/api/activity/options")).json.actions;
  for (const [channel, list] of Object.entries(actions)) {
    for (const action of list) {
      const r = await call("POST", "/api/activities", { learnerId: ids.deepa, batchId: ids.batch, channel, action, note: channel === "note" ? "first lesson went well" : undefined });
      assert.equal(r.status, 200, `${channel}/${action}: ${JSON.stringify(r.json)}`);
    }
  }
  const c = (await journeyOf(ids.deepa)).json.counts;
  assert.deepEqual([c.whatsapp, c.emailsSent, c.emailsOpened, c.emailsClicked, c.emailsReplied, c.meetings, c.notes], [3, 1, 1, 1, 1, 2, 1]);
});

test("an activity rejects an unknown channel and an action from a different channel", async () => {
  assert.equal((await call("POST", "/api/activities", { learnerId: ids.deepa, channel: "sms", action: "Sent a message" })).status, 400);
  assert.equal((await call("POST", "/api/activities", { learnerId: ids.deepa, channel: "whatsapp", action: "Video call" })).status, 400);
  assert.equal((await call("POST", "/api/activities", { learnerId: ids.deepa, channel: "email" })).status, 400);
  assert.equal((await call("POST", "/api/activities", { learnerId: 999999, channel: "note", action: "Note", note: "hi" })).status, 404);
});

test("a note needs text; it is trimmed and capped at 1000 characters", async () => {
  assert.equal((await call("POST", "/api/activities", { learnerId: ids.eshan, channel: "note", action: "Note" })).status, 400);
  assert.equal((await call("POST", "/api/activities", { learnerId: ids.eshan, channel: "note", action: "Note", note: "   " })).status, 400);
  const r = await call("POST", "/api/activities", { learnerId: ids.eshan, channel: "note", action: "Note", note: "  " + "n".repeat(3000) + "  " });
  assert.equal(r.status, 200);
  const row = await q1(`SELECT note, by_name FROM activity_logs WHERE id = $1`, [r.json.id]);
  assert.equal(row.note.length, 1000);
  assert.ok(row.note.startsWith("n"));
  assert.equal(row.by_name, "Harsh Dave");
});

// ---------------------------------------------------------------- Learner journey

test("journey counts object has every counter, all numbers", async () => {
  const c = (await journeyOf(ids.eshan)).json.counts;
  assert.deepEqual(Object.keys(c).sort(), ["calls", "emailsClicked", "emailsOpened", "emailsReplied", "emailsSent", "meetings",
    "missedSundays", "notes", "registrations", "sessions", "whatsapp"].sort());
  for (const [k, v] of Object.entries(c)) assert.equal(typeof v, "number", k);
});

test("journey merges calls, activities, payment, Zoom registration, batch and session, newest first", async () => {
  const r = (await journeyOf(ids.asha, team)).json;
  const kinds = new Set(r.items.map(x => x.kind));
  await call("POST", "/api/calls", { learnerId: ids.asha, outcome: "No answer", reason: "Other", followUp: addDays(today, 2) });
  await call("POST", "/api/activities", { learnerId: ids.asha, channel: "meeting", action: "Video call", note: "checked posture" });
  const j = (await journeyOf(ids.asha, team)).json;
  for (const k of ["paid", "registered", "batch", "session"]) assert.ok(kinds.has(k), k);
  const callItem = j.items.find(x => x.kind === "call");
  assert.equal(callItem.title, "Call: No answer");
  assert.equal(callItem.detail, `Other · follow up ${addDays(today, 2)}`);
  const meet = j.items.find(x => x.kind === "meeting");
  assert.deepEqual([meet.title, meet.note], ["Meeting: Video call", "checked posture"]);
  const ses = j.items.find(x => x.kind === "session");
  assert.equal(ses.came, true);
  assert.match(ses.detail, /^90 min/);
  assert.equal(j.counts.sessions, 1);
  assert.equal(j.counts.registrations, 1);
  assert.equal(j.total, j.items.length);
  assert.deepEqual(j.items.map(x => x.at), [...j.items.map(x => x.at)].sort().reverse());
});

test("journey shows a refund for a refunded learner and a do-not-contact entry once added", async () => {
  const j = (await journeyOf(ids.chitra)).json;
  assert.ok(j.items.some(x => x.kind === "paid"));
  assert.ok(j.items.some(x => x.kind === "refund" && x.title === "Refunded"));
  assert.equal((await call("POST", "/api/dnc", { values: "chitra@example.com", note: "asked by email" })).status, 200);
  const d = (await journeyOf(ids.chitra)).json.items.find(x => x.kind === "dnc");
  assert.deepEqual([d.title, d.detail], ["Added to do-not-contact", "asked by email"]);
});

test("a registered learner who never came gets a batch event saying so and no sessions", async () => {
  const j = (await journeyOf(ids.deepa)).json;
  const b = j.items.find(x => x.kind === "batch");
  assert.ok(b, "Deepa is in the batch through her Zoom registration");
  assert.equal(b.detail, "never came to a session");
  assert.equal(j.counts.sessions, 0);
});

test("journey for an unknown learner is 404", async () => {
  const r = await journeyOf(999999);
  assert.equal(r.status, 404);
  assert.match(r.json.error, /Learner not found/);
});

// ---------------------------------------------------------------- Profile, search, lists

test("learner profile in a batch: inBatch, payment history, session timeline and linked Zoom names", async () => {
  const p = (await call("GET", `/api/learners/${ids.bala}?batchId=${ids.batch}`)).json;
  assert.equal(p.inBatch, true);
  assert.equal(p.shownBatchId, ids.batch);
  assert.equal(p.batchHistory[0].batch, "Payment");
  assert.equal(p.sessionTimelines.length, 1);
  assert.equal(p.sessionTimelines[0].minutes, 30);
  assert.ok(p.linkedZoomNames.some(z => z.zoomName === "Bala phone"));
});

test("learner profile for someone in no batch falls back to an inactive summary", async () => {
  const p = await call("GET", `/api/learners/${ids.eshan}`);
  assert.equal(p.status, 200);
  assert.deepEqual([p.json.inBatch, p.json.shownBatchId, p.json.status, p.json.phase], [false, null, "inactive", "—"]);
  assert.equal((await call("GET", "/api/learners/999999")).status, 404);
});

test("learner search: needs 2+ characters, matches name, email or phone, and caps at 20", async () => {
  const s = async term => (await call("GET", `/api/learners/search?q=${encodeURIComponent(term)}`)).json.results;
  assert.deepEqual(await s("a"), []);
  assert.deepEqual(await s("  "), []);
  assert.deepEqual((await s("deepa@")).map(r => r.name), ["Deepa Shah"]);
  assert.deepEqual((await s("9820000005")).map(r => r.name), ["Eshan Kapoor"]);
  assert.deepEqual((await s("NAIR")).map(r => r.name), ["Chitra Nair"]);
  assert.deepEqual(Object.keys((await s("asha"))[0]).sort(), ["email", "id", "name", "phone"]);
  await insertMany(db(), "learners", ["source_key", "name", "email"], Array.from({ length: 25 }, (_, i) => [`bulk:${i}`, `Bulk Learner ${i}`, `bulk${i}@example.com`]));
  assert.equal((await s("Bulk")).length, 20);
});

test("batch learners list carries per-learner attendance fields", async () => {
  const l = (await call("GET", `/api/batches/${ids.batch}/learners`)).json.learners;
  const asha = l.find(x => x.id === ids.asha);
  for (const k of ["name", "email", "phone", "status", "phase", "region", "weeksAttended", "totalMinutes", "matchMethod", "doNotContact"]) assert.ok(k in asha, k);
  assert.equal(asha.phase, "Phase 1");
  assert.equal(l.find(x => x.id === ids.bala).matchMethod, "phone");
  assert.ok(l.some(x => x.id === ids.deepa), "registered-only learner is in the batch");
  assert.ok(!l.some(x => x.id === ids.eshan), "not registered, never came: not in the batch");
});

test("batch lists endpoint returns the call-list fields plus today, follow-ups and calls", async () => {
  const l = await lists();
  for (const k of ["today", "followUpsDue", "calls", "doNotContact", "dncExcludedCount", "activeOnly", "heldWeeks", "missedTwice"]) assert.ok(k in l, k);
  assert.deepEqual(l.heldWeeks["Phase 1"].sun, [1]);
});

// ---------------------------------------------------------------- Review queue

test("review queue: the unmatched guest has suggestions; a bad action, no key or an unknown learner is 400", async () => {
  const items = (await call("GET", `/api/batches/${ids.batch}/review`)).json.items;
  const g = items.find(i => i.zoomName === "Mystery Guest");
  assert.ok(g && g.id && Array.isArray(g.suggestions));
  ids.guestKey = g.id;
  assert.equal((await call("POST", "/api/review/resolve", { identityKey: g.id, action: "merge" })).status, 400);
  assert.equal((await call("POST", "/api/review/resolve", { action: "skip" })).status, 400);
  assert.equal((await call("POST", "/api/review/resolve", { identityKey: g.id, action: "match", learnerId: 999999 })).status, 400);
});

test("review: 'match' with no learner id is a 400, not a server error", async () => {
  assert.equal((await call("POST", "/api/review/resolve", { identityKey: ids.guestKey, action: "match" })).status, 400);
});

test("review: 'not a learner' removes the guest from the queue and the count; re-deciding as a match counts their minutes", async () => {
  const count = async () => (await call("GET", "/api/bootstrap/extra")).json.unmatchedCount;
  const n = await count();
  assert.equal((await call("POST", "/api/review/resolve", { identityKey: ids.guestKey, action: "not_learner" })).status, 200);
  assert.ok(!(await call("GET", `/api/batches/${ids.batch}/review`)).json.items.some(i => i.id === ids.guestKey));
  assert.equal(await count(), n - 1);
  // Change of mind: the decision is overwritten, Eshan now has the guest's 60 minutes
  assert.equal((await call("POST", "/api/review/resolve", { identityKey: ids.guestKey, action: "match", learnerId: ids.eshan })).status, 200);
  const p = (await call("GET", `/api/learners/${ids.eshan}?batchId=${ids.batch}`)).json;
  assert.equal(p.inBatch, true);
  assert.ok(p.linkedZoomNames.some(z => z.zoomName === "Mystery Guest"));
  assert.equal((await journeyOf(ids.eshan)).json.counts.sessions, 1);
});

test("review: 'skip' hides an item until it is seen again", async () => {
  await q(`INSERT INTO zoom_participants (instance_uuid, name, email, join_time, leave_time) VALUES ('w1', 'Somebody Else', '', $1, $2)`, [iso(START, "19:10"), iso(START, "19:50")]);
  invalidate();
  const item = (await call("GET", `/api/batches/${ids.batch}/review`)).json.items.find(i => i.zoomName === "Somebody Else");
  assert.ok(item);
  assert.equal((await call("POST", "/api/review/resolve", { identityKey: item.id, action: "skip" })).status, 200);
  assert.ok(!(await call("GET", `/api/batches/${ids.batch}/review`)).json.items.some(i => i.id === item.id));
});

// ---------------------------------------------------------------- Do-not-contact

test("DNC: emails and phones added once each, junk skipped, listed in settings with the note", async () => {
  const r = await call("POST", "/api/dnc", { values: "Dnc.One@Example.com; +44 20 7946 0958, 123\n\ndnc.one@example.com", note: "bulk list" });
  assert.equal(r.json.added, 2);
  const dnc = (await call("GET", "/api/settings")).json.dnc;
  const e = dnc.find(d => d.key === "email:dnc.one@example.com");
  assert.equal(e.note, "bulk list");
  assert.ok(dnc.some(d => d.key.startsWith("phone:")));
  assert.equal((await call("POST", "/api/dnc", { values: "dnc.one@example.com" })).json.added, 0, "already there");
  assert.equal((await call("POST", "/api/dnc", {})).json.added, 0, "empty body adds nothing");
});

test("DNC: a learner on the list is flagged in the batch and drops off when removed", async () => {
  await call("POST", "/api/dnc", { values: "deepa@example.com" });
  const flagged = async () => (await call("GET", `/api/batches/${ids.batch}/learners`)).json.learners.find(x => x.id === ids.deepa).doNotContact;
  assert.equal(await flagged(), true);
  assert.ok((await lists()).doNotContact.some(r => r.id === ids.deepa || r.name === "Deepa Shah"));
  assert.equal((await call("DELETE", `/api/dnc/${encodeURIComponent("email:deepa@example.com")}`)).status, 200);
  assert.equal(await flagged(), false);
  assert.ok(!(await call("GET", "/api/settings")).json.dnc.some(d => d.key === "email:deepa@example.com"));
  assert.equal((await call("DELETE", `/api/dnc/${encodeURIComponent("email:never@there.com")}`)).status, 200, "removing a missing key is harmless");
});

test("'Asked not to be called' puts both the email and the phone on the DNC list", async () => {
  await call("POST", "/api/calls", { learnerId: ids.eshan, outcome: "Asked not to be called" }, { asCookie: team });
  const keys = (await call("GET", "/api/settings")).json.dnc.filter(d => /eshan|9820000005/.test(d.key));
  assert.equal(keys.length, 2);
  assert.ok(keys.every(k => k.note.includes("Tara Team")));
});

// ---------------------------------------------------------------- Sync, alerts, sessions, overview

test("sync page lists sources, alerts and logs; a CSV import writes a log line", async () => {
  const s = (await call("GET", "/api/sync")).json;
  assert.deepEqual(s.sources.map(x => x.id), ["zoom1", "tagmango"]);
  const log = s.logs.find(l => l.source === "TagMango" && /^CSV import/.test(l.note));
  assert.ok(log, "CSV import logged");
  assert.equal(log.status, "Synced");
  assert.equal(log.records, 5);
  assert.ok(s.alerts.some(a => a.id === "conn-zoom1"), "zoom1 is used by a batch but has no credentials");
});

test("sync run: TagMango without credentials is skipped with a reason; an unknown source runs all", async () => {
  const r = await call("POST", "/api/sync/run", { source: "tagmango" });
  assert.equal(r.status, 200);
  assert.equal(r.json.results.tagmango.skipped, true);
  assert.match(r.json.results.tagmango.reason, /TAGMANGO_API_KEY/);
  const all = await call("POST", "/api/sync/run", { source: "everything" });
  assert.equal(all.status, 200);
  assert.ok("zoom" in all.json.results);
});

test("cron sync is 401 without CRON_SECRET configured and with a wrong bearer token", async () => {
  assert.equal((await call("GET", "/api/cron/sync", null, { asCookie: "" })).status, 401);
  process.env.CRON_SECRET = "cron-secret-1";
  try {
    const r = await fetch(base + "/api/cron/sync", { headers: { Authorization: "Bearer wrong-secret" } });
    assert.equal(r.status, 401);
    assert.equal((await call("GET", "/api/cron/sync")).status, 401, "an admin cookie is not a cron secret");
  } finally {
    delete process.env.CRON_SECRET;
  }
});

test("session detail has participants with minutes and the Zoom label; an unknown session is 404", async () => {
  const d = (await call("GET", `/api/sessions/${ids.session}`)).json;
  assert.equal(d.zoomAccountLabel, "connect@daveharsh.com");
  const asha = d.participants.find(p => p.learnerId === ids.asha);
  assert.equal(asha.totalMinutes, 90);
  assert.equal((await call("GET", `/api/sessions/${ids.batch}-learning_p1-1999-01-03`)).status, 404);
  assert.equal((await call("GET", "/api/sessions/garbage")).status, 404);
});

test("batch sessions list includes the synced week-1 Sunday", async () => {
  const s = (await call("GET", `/api/batches/${ids.batch}/sessions`)).json.sessions.find(x => x.id === ids.session);
  assert.deepEqual([s.status, s.week, s.type], ["Synced", 1, "Sunday Learning"]);
});

test("batch journey (14 weeks) is the same for Admin and Viewer, but the Viewer gets no phone numbers (29 Dec)", async () => {
  const a = await call("GET", `/api/batches/${ids.batch}/journey`);
  const v = await call("GET", `/api/batches/${ids.batch}/journey`, null, { asCookie: viewer });
  assert.equal(a.status, 200);
  assert.deepEqual(hidePhones(a.json), v.json);
  assert.notDeepEqual(a.json, v.json);
  assert.equal(typeof a.json, "object");
});

test("overview 'simple' block: lists, latest Sunday and session cards", async () => {
  const s = (await call("GET", `/api/batches/${ids.batch}/overview`, null, { asCookie: viewer })).json.simple;
  for (const k of ["callList", "neverCame", "regular", "calledBack", "lastSessions", "nextSessions"]) assert.ok(Array.isArray(s[k]), k);
  assert.equal(typeof s.unmatchedCount, "number");
  assert.equal(s.latestSunday, START);
  const card = s.lastSessions.find(c => c.id === ids.session);
  assert.deepEqual([card.date, card.type, card.week], [START, "Sunday Learning", 1]);
  for (const x of [...s.callList, ...s.neverCame]) assert.deepEqual(Object.keys(x).sort(), ["phase", "region"], "no names leak to the viewer's overview");
});

// ---------------------------------------------------------------- Input safety

test("malformed JSON is a 400, not a 500", async () => {
  const r = await call("POST", "/api/calls", null, { raw: "{not json" });
  assert.equal(r.status, 400);
});

test("CSV import without a csv field is 400", async () => {
  assert.equal((await call("POST", "/api/learners/import", {})).status, 400);
  assert.equal((await call("POST", "/api/learners/import", { csv: "" })).status, 400);
});

test("non-numeric ids on read routes give 404, never 500", async () => {
  const routes = [
    ["GET", "/api/batches/abc/overview"], ["GET", "/api/batches/abc/journey"], ["GET", "/api/batches/abc/sessions"],
    ["GET", "/api/batches/abc/learners"], ["GET", "/api/batches/abc/lists"], ["GET", "/api/batches/abc/review"],
    ["GET", "/api/learners/abc"]
  ];
  assert.deepEqual(await mismatches(routes, admin, 404), []);
});

test("non-numeric or missing learner ids on calls/activities/journey are a 4xx, never 500", async () => {
  const bad = [];
  for (const [m, p, b] of [
    ["GET", "/api/learners/abc/calls"], ["GET", "/api/learners/abc/journey"],
    ["POST", "/api/calls", { outcome: "No answer" }], ["POST", "/api/calls", { learnerId: "abc", outcome: "No answer" }],
    ["POST", "/api/activities", { channel: "note", action: "Note", note: "x" }]
  ]) {
    const r = await call(m, p, b);
    if (r.status >= 500) bad.push(`${m} ${p} ${JSON.stringify(b || {})} -> ${r.status}`);
  }
  assert.deepEqual(bad, []);
});

test("non-numeric ids on admin writes are a 4xx, never 500", async () => {
  const bad = [];
  for (const [m, p, b] of [
    ["PUT", "/api/batches/abc", { name: "x" }], ["DELETE", "/api/batches/abc"],
    ["PUT", "/api/meetings/abc", { startTime: "10:00" }], ["DELETE", "/api/meetings/abc"],
    ["PUT", "/api/users/abc", { name: "x" }], ["DELETE", "/api/users/abc"]
  ]) {
    const r = await call(m, p, b);
    if (r.status >= 500) bad.push(`${m} ${p} -> ${r.status}`);
  }
  assert.deepEqual(bad, []);
});

test("writes against ids that do not exist are harmless 200s, not errors", async () => {
  assert.equal((await call("PUT", "/api/batches/999999", { name: "ghost" })).status, 200);
  assert.equal((await call("DELETE", "/api/meetings/999999")).status, 200);
  assert.equal((await call("PUT", "/api/users/999999", { name: "ghost" })).status, 200);
});

test("a huge DNC note and a long user name do not crash the server", async () => {
  assert.equal((await call("POST", "/api/dnc", { values: "bignote@example.com", note: "z".repeat(20000) })).status, 200);
  const r = await call("POST", "/api/users", { name: "N".repeat(5000), email: "longname@example.com", role: "Viewer", password: "longenough" });
  assert.ok(r.status < 500, `got ${r.status}`);
});

test("search treats % and _ as typed letters, not wildcards", async () => {
  const r = await call("GET", "/api/learners/search?q=" + encodeURIComponent("%%"));
  assert.equal(r.status, 200);
  assert.equal(r.json.results.length, 0);
});
