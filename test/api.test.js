// End-to-end: real HTTP server + in-memory Postgres, seeded the way a Zoom sync and a CSV import would.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { initDb, q, q1, insertMany, db } from "../server/db.js";
import { ensureFirstAdmin } from "../server/auth.js";
import { createApp } from "../server/index.js";
import { invalidate } from "../server/store.js";

let server, base, cookie = "";

async function call(method, path, body, { asCookie = cookie } = {}) {
  const res = await fetch(base + path, {
    method,
    headers: { "Content-Type": "application/json", ...(asCookie ? { Cookie: asCookie } : {}) },
    body: body ? JSON.stringify(body) : undefined
  });
  const json = await res.json().catch(() => null);
  return { status: res.status, json, headers: res.headers };
}

async function loginAs(email, password) {
  const r = await call("POST", "/api/auth/login", { email, password }, { asCookie: "" });
  assert.equal(r.status, 200, JSON.stringify(r.json));
  return r.headers.get("set-cookie").split(";")[0];
}

before(async () => {
  process.env.ZOOM_1_LABEL = "connect@daveharsh.com";
  process.env.TAGMANGO_WEBHOOK_SECRET = "s3cret-value";
  process.env.PUBLIC_URL = "https://crm.example.com";
  await initDb({ dataDir: ":memory:" });
  await ensureFirstAdmin({ ADMIN_EMAIL: "harsh@example.com", ADMIN_PASSWORD: "admin-pass-1", ADMIN_NAME: "Harsh" });
  server = createApp().listen(0);
  await new Promise(r => server.once("listening", r));
  base = `http://127.0.0.1:${server.address().port}`;
  cookie = await loginAs("harsh@example.com", "admin-pass-1");
});

after(async () => {
  server?.close();
  await db().close();
});

test("auth: unauthenticated is 401, wrong password is 401", async () => {
  assert.equal((await call("GET", "/api/bootstrap", null, { asCookie: "" })).status, 401);
  assert.equal((await call("POST", "/api/auth/login", { email: "harsh@example.com", password: "nope" }, { asCookie: "" })).status, 401);
});

test("empty system: bootstrap works with no batches", async () => {
  const r = await call("GET", "/api/bootstrap");
  assert.equal(r.status, 200);
  assert.equal(r.json.defaultBatchId, null);
  assert.deepEqual(r.json.batches, []);
  // Alerts come a moment later, from /api/bootstrap/extra
  const x = await call("GET", "/api/bootstrap/extra");
  assert.equal(x.status, 200);
  assert.ok(x.json.alerts.some(a => a.id === "no-learners"));
});

test("full flow: import learners, create batch + meetings, Zoom data, analytics, review, lists", async () => {
  // Learners from a TagMango CSV export
  const csv = [
    "Customer Name,Email,Phone,Country,Payment Date,Status",
    "Asha Rao,asha@example.com,+91 9820000001,India,2026-12-01,Completed",
    "Bala Iyer,bala@example.com,9820000002,India,2026-12-02,Completed",
    "\"Nair, Chitra\",chitra@example.com,+1 415 555 0103,USA,2026-12-02,Refunded",
    "No Contact,,,India,2026-12-02,Completed"
  ].join("\n");
  const imp = await call("POST", "/api/learners/import", { csv });
  assert.equal(imp.status, 200);
  assert.deepEqual([imp.json.inserted, imp.json.updated, imp.json.skipped], [3, 0, 1]);

  // Batch must start on a Sunday
  assert.equal((await call("POST", "/api/batches", { startDate: "2026-12-07" })).status, 400);
  const b = await call("POST", "/api/batches", { startDate: "2026-12-06" });
  assert.equal(b.status, 200);
  const batchId = b.json.id;

  const m1 = await call("POST", `/api/batches/${batchId}/meetings`, { slot: "learning_p1", zoomAccount: "zoom1", ref: "842 9104 3312" });
  assert.equal(m1.status, 200, JSON.stringify(m1.json));
  const m2 = await call("POST", `/api/batches/${batchId}/meetings`, { slot: "learning_p2", zoomAccount: "zoom1", ref: "https://zoom.us/meeting/register/HqQytNqgSw6O8VmVLPKLOA" });
  assert.equal(m2.status, 200);
  assert.equal((await call("POST", `/api/batches/${batchId}/meetings`, { slot: "nope", zoomAccount: "zoom1", ref: "123" })).status, 400);
  const settings = await call("GET", "/api/settings");
  const mtgs = settings.json.batches[0].meetings;
  assert.equal(mtgs.find(m => m.slot === "learning_p1").meetingId, "84291043312");
  assert.ok(mtgs.find(m => m.slot === "learning_p2").registrationUrl.includes("/register/"));
  assert.ok(settings.json.tagmango.webhookUrl.includes("secret=s3cret-value"));

  // What a Zoom sync writes
  await q(`INSERT INTO zoom_instances (uuid, batch_meeting_id, meeting_id, zoom_account, start_time, end_time, report_synced_at)
           VALUES ('w1', $1, '84291043312', 'zoom1', '2026-12-06T13:30:00Z', '2026-12-06T15:00:00Z', now())`, [m1.json.id]);
  await insertMany(db(), "zoom_participants", ["instance_uuid", "name", "email", "registrant_id", "join_time", "leave_time"], [
    ["w1", "Asha Rao", "asha@example.com", null, "2026-12-06T13:30:00Z", "2026-12-06T15:00:00Z"],
    ["w1", "Bala phone", "", "rB", "2026-12-06T13:31:00Z", "2026-12-06T14:40:00Z"],
    ["w1", "Ravi's iPhone", "", null, "2026-12-06T13:35:00Z", "2026-12-06T14:30:00Z"]
  ]);
  await q(`INSERT INTO zoom_registrants (meeting_id, registrant_id, email, first_name, phone) VALUES
           ('84291043312', 'rA', 'asha@example.com', 'Asha', ''), ('84291043312', 'rB', 'b.other@example.com', 'Bala', '+919820000002')`);
  invalidate();

  const boot = await call("GET", "/api/bootstrap");
  assert.equal(boot.json.defaultBatchId, batchId);
  assert.equal((await call("GET", "/api/bootstrap/extra")).json.unmatchedCount, 1);

  const ov = await call("GET", `/api/batches/${batchId}/overview`);
  assert.equal(ov.status, 200);
  const p1 = ov.json.batch.phaseSummary.All.p1;
  assert.equal(p1.w1Attended, 2); // paid learners only
  assert.equal(p1.weeklySundayUnmatched[0], 1); // Ravi, reported separately
  assert.equal(p1.registered, 2);
  assert.equal(p1.paid, 2);
  assert.equal(ov.json.batch.phaseSummary.India.p1.w1Attended, 2); // Ravi has no region

  const ses = await call("GET", `/api/batches/${batchId}/sessions`);
  const sun = ses.json.sessions.find(s => s.date === "2026-12-06" && s.slot === "learning_p1");
  assert.equal(sun.status, "Synced");
  const det = await call("GET", `/api/sessions/${encodeURIComponent(sun.id)}`);
  assert.equal(det.json.participants.length, 3);
  assert.equal(det.json.zoomAccountLabel, "connect@daveharsh.com");

  const ln = await call("GET", `/api/batches/${batchId}/learners`);
  assert.deepEqual(ln.json.learners.map(l => l.name).sort(), ["Asha Rao", "Bala Iyer"]);
  assert.equal(ln.json.learners.find(l => l.name === "Bala Iyer").matchMethod, "phone");

  // Review queue → match Ravi to Asha? No: mark him "not a learner", then he disappears from counts
  const rv = await call("GET", `/api/batches/${batchId}/review`);
  assert.equal(rv.json.items.length, 1);
  const item = rv.json.items[0];
  assert.equal(item.zoomName, "Ravi's iPhone");
  const search = await call("GET", "/api/learners/search?q=asha");
  assert.equal(search.json.results[0].name, "Asha Rao");
  assert.equal((await call("POST", "/api/review/resolve", { identityKey: item.id, action: "match", learnerId: search.json.results[0].id })).status, 200);
  const ov2 = await call("GET", `/api/batches/${batchId}/overview`);
  assert.equal(ov2.json.batch.phaseSummary.All.p1.w1Attended, 2); // Ravi's minutes now count as Asha's
  assert.equal((await call("GET", `/api/batches/${batchId}/review`)).json.items.length, 0);

  const prof = await call("GET", `/api/learners/${search.json.results[0].id}?batchId=${batchId}`);
  assert.equal(prof.status, 200);
  assert.ok(prof.json.linkedZoomNames.some(z => z.zoomName === "Ravi's iPhone"));
  assert.equal(prof.json.inBatch, true);

  // Do-not-contact + lists
  assert.equal((await call("POST", "/api/dnc", { values: "bala@example.com\n+91 98200 00009\nnot-valid" })).json.added, 2);
  const lists = await call("GET", `/api/batches/${batchId}/lists`);
  assert.equal(lists.json.dncExcludedCount, 1);
  assert.deepEqual(lists.json.doNotContact.map(r => r.name), ["Bala Iyer"]);

  // Call logging: validated, shown on the call list, never touches attendance; "asked not to be called" → DNC
  const ashaId = search.json.results[0].id;
  assert.equal((await call("POST", "/api/calls", { learnerId: ashaId, outcome: "Made up" })).status, 400);
  assert.equal((await call("POST", "/api/calls", { learnerId: ashaId, batchId, phase: "Phase 1", outcome: "No answer", followUp: "2026-12-09" })).status, 200);
  const withCall = await call("GET", `/api/batches/${batchId}/lists`);
  assert.equal(withCall.json.calls[ashaId].outcome, "No answer");
  assert.equal(withCall.json.calls[ashaId].followUp, "2026-12-09");
  assert.equal(withCall.json.calls[ashaId].calledToday, true);
  assert.deepEqual(withCall.json.followUpsDue, []); // a call made today clears the queue
  // A call from an earlier day whose follow-up date has arrived shows up as due
  const other = await q1(`SELECT id, name FROM learners WHERE id <> $1 AND status = 'paid' ORDER BY id LIMIT 1`, [ashaId]);
  await q(`INSERT INTO call_logs (learner_id, outcome, follow_up, note, called_at) VALUES ($1, 'Reached – call back later', $2, 'call after 6pm', now() - interval '3 days')`, [other.id, withCall.json.today]);
  const due = await call("GET", `/api/batches/${batchId}/lists`);
  assert.deepEqual(due.json.followUpsDue.map(f => [f.id, f.followUp]), [[other.id, withCall.json.today]]);
  assert.equal(due.json.calls[other.id].note, "call after 6pm");
  // Lead journey: hand-marked touches are validated, counted and merged with calls and sessions
  assert.equal((await call("POST", "/api/activities", { learnerId: ashaId, channel: "fax", action: "x" })).status, 400);
  assert.equal((await call("POST", "/api/activities", { learnerId: ashaId, channel: "email", action: "Made up" })).status, 400);
  assert.equal((await call("POST", "/api/activities", { learnerId: ashaId, channel: "note", action: "Note", note: "  " })).status, 400);
  assert.equal((await call("POST", "/api/activities", { learnerId: ashaId, batchId, channel: "whatsapp", action: "They replied", note: "Will join Sunday" })).status, 200);
  for (let i = 0; i < 2; i++) assert.equal((await call("POST", "/api/activities", { learnerId: ashaId, channel: "email", action: "They opened it" })).status, 200);
  const jr = await call("GET", `/api/learners/${ashaId}/journey`);
  assert.equal(jr.status, 200);
  assert.equal(jr.json.counts.whatsapp, 1);
  assert.equal(jr.json.counts.emailsOpened, 2);
  assert.equal(jr.json.counts.calls, 1);
  assert.ok(jr.json.counts.sessions >= 1, "Asha came to at least one session");
  assert.ok(jr.json.items.some(x => x.kind === "call") && jr.json.items.some(x => x.kind === "whatsapp") && jr.json.items.some(x => x.kind === "session"));
  assert.deepEqual(jr.json.items.map(x => x.at), [...jr.json.items.map(x => x.at)].sort().reverse(), "newest first");
  // the journey runs from payment to today: paid, registered for Zoom, joined the batch
  assert.ok(jr.json.items.some(x => x.kind === "paid"), "paid event");
  assert.ok(jr.json.items.some(x => x.kind === "registered"), "Zoom registration event");
  assert.ok(jr.json.items.some(x => x.kind === "batch" && /Joined the/.test(x.title)), "batch event");
  assert.equal(jr.json.counts.registrations, jr.json.items.filter(x => x.kind === "registered").length);
  const before = (await call("GET", `/api/batches/${batchId}/overview`)).json.batch.phaseSummary.All.p1.w1Attended;
  assert.equal((await call("POST", "/api/calls", { learnerId: ashaId, batchId, outcome: "Asked not to be called" })).status, 200);
  assert.equal((await call("GET", `/api/learners/${ashaId}/calls`)).json.calls.length, 2);
  const after = await call("GET", `/api/batches/${batchId}/lists`);
  assert.ok(after.json.doNotContact.some(r => r.name === "Asha Rao"));
  assert.equal((await call("GET", `/api/batches/${batchId}/overview`)).json.batch.phaseSummary.All.p1.w1Attended, before);

  // Rules
  const rules = await call("PUT", "/api/settings/rules", { rules: { attendedMinMinutes: 80 } });
  assert.equal(rules.json.rules.attendedMinMinutes, 80);
  assert.equal((await call("PUT", "/api/settings/rules", { rules: { attendedMinMinutes: "abc" } })).status, 400);
  const ov3 = await call("GET", `/api/batches/${batchId}/overview`);
  assert.equal(ov3.json.batch.phaseSummary.All.p1.w1Attended, 1); // only Asha stayed 80+ min
  // Simple view numbers ride along with the overview
  assert.ok(Array.isArray(ov3.json.simple.callList));
  assert.equal(typeof ov3.json.simple.unmatchedCount, "number");
  // Overview extras: never came, regulars, came back after a call, last and next sessions
  for (const k of ["neverCame", "regular", "calledBack", "lastSessions", "nextSessions"]) assert.ok(Array.isArray(ov3.json.simple[k]), k);
  const lastS = ov3.json.simple.lastSessions[0];
  if (lastS) assert.ok(lastS.id && lastS.date && lastS.type, "a session card has id, date and type");
  // the "never came" people have no session of 20+ min in this stage (one rule with the "Paid, never started" list)
  const lrn = (await call("GET", `/api/batches/${batchId}/learners`)).json.learners;
  const neverCameN = lrn.filter(r => r.status !== "refunded" && r.heldWeeks > 0 && r.weeksAttended === 0 && r.status !== "moved").length;
  assert.equal(ov3.json.simple.neverCame.length, neverCameN);
  // Alert thresholds are rules: raising the unmatched minimum hides the review alert
  const hasUnmatchedAlert = async () => (await call("GET", `/api/batches/${batchId}/overview`)).json.alerts.some(a => a.id === "unmatched");
  if (ov3.json.simple.unmatchedCount) {
    assert.equal(await hasUnmatchedAlert(), true);
    assert.equal((await call("PUT", "/api/settings/rules", { rules: { alertUnmatchedMin: ov3.json.simple.unmatchedCount + 1 } })).status, 200);
    assert.equal(await hasUnmatchedAlert(), false);
    await call("PUT", "/api/settings/rules", { rules: { alertUnmatchedMin: 1 } });
  }
});

test("roles: viewer sees overview only, team member sees lists only", async () => {
  assert.equal((await call("POST", "/api/users", { name: "View Only", email: "viewer@example.com", role: "Viewer", password: "viewer-pass" })).status, 200);
  assert.equal((await call("POST", "/api/users", { name: "Caller", email: "team@example.com", role: "Team member", password: "team-pass-1" })).status, 200);
  assert.equal((await call("POST", "/api/users", { name: "Short", email: "short@example.com", role: "Viewer", password: "123" })).status, 400);
  const viewer = await loginAs("viewer@example.com", "viewer-pass");
  const team = await loginAs("team@example.com", "team-pass-1");
  const batchId = (await call("GET", "/api/bootstrap")).json.defaultBatchId;

  assert.equal((await call("GET", `/api/batches/${batchId}/overview`, null, { asCookie: viewer })).status, 200);
  assert.equal((await call("GET", `/api/batches/${batchId}/learners`, null, { asCookie: viewer })).status, 403);
  assert.equal((await call("GET", "/api/settings", null, { asCookie: viewer })).status, 403);
  assert.equal((await call("GET", `/api/batches/${batchId}/lists`, null, { asCookie: team })).status, 200);
  assert.equal((await call("GET", `/api/batches/${batchId}/overview`, null, { asCookie: team })).status, 403);
  assert.equal((await call("POST", "/api/sync/run", { source: "zoom" }, { asCookie: team })).status, 403);
  assert.equal((await call("GET", "/api/bootstrap/extra", null, { asCookie: team })).json.unmatchedCount, 0);
});

test("TagMango webhook: secret required, order creates learner, refund marks refunded", async () => {
  const hook = (body, secret = "s3cret-value") => call("POST", `/api/webhooks/tagmango?secret=${secret}`, body, { asCookie: "" });
  assert.equal((await hook({ event: "order.created.completed" }, "wrong")).status, 401);
  const r = await hook({ event: "order.created.completed", data: { fan: { name: "Gita Menon", email: "Gita@Example.com", phone: "9800000077", country: "India" }, createdAt: "2026-12-03T10:00:00Z", mango: { title: "Flute Hackathon" } } });
  assert.equal(r.status, 200);
  assert.ok(r.json.learner);
  const l = await q1(`SELECT * FROM learners WHERE email = 'gita@example.com'`);
  assert.equal(l.name, "Gita Menon");
  assert.equal(l.status, "paid");
  await hook({ event: "order.refund.initiated", data: { fan: { email: "gita@example.com" } } });
  assert.equal((await q1(`SELECT status FROM learners WHERE email = 'gita@example.com'`)).status, "refunded");
});

test("sync run with no Zoom credentials skips cleanly", async () => {
  const r = await call("POST", "/api/sync/run", { source: "zoom" });
  assert.equal(r.status, 200);
  const sync = await call("GET", "/api/sync");
  assert.equal(sync.json.sources.find(s => s.id === "zoom1").status, "Not connected");
});

test("review 2 Dec: a Zoom email 80%+ like a paid learner's is linked, listed for review, and can be undone", async () => {
  const csv = ["Customer Name,Email,Phone,Country,Payment Date,Status", "Kiran Patelkar,patelkarkiran@example.com,9800000077,India,2027-01-01,Completed"].join("\n");
  assert.equal((await call("POST", "/api/learners/import", { csv })).status, 200);
  const b = await call("POST", "/api/batches", { startDate: "2027-01-03" });
  assert.equal(b.status, 200);
  const m = await call("POST", `/api/batches/${b.json.id}/meetings`, { slot: "learning_p1", zoomAccount: "zoom1", ref: "811 2222 3333" });
  assert.equal(m.status, 200, JSON.stringify(m.json));
  await q(`INSERT INTO zoom_instances (uuid, batch_meeting_id, meeting_id, zoom_account, start_time, end_time, report_synced_at)
           VALUES ('fz1', $1, '81122223333', 'zoom1', '2027-01-03T13:30:00Z', '2027-01-03T15:00:00Z', now())`, [m.json.id]);
  await insertMany(db(), "zoom_participants", ["instance_uuid", "name", "email", "registrant_id", "join_time", "leave_time"], [
    ["fz1", "Samsung SM-A556E", "patelkar.kiran@example.org", null, "2027-01-03T13:30:00Z", "2027-01-03T15:00:00Z"]
  ]);
  invalidate();

  const rv = await call("GET", `/api/batches/${b.json.id}/review`);
  assert.equal(rv.status, 200);
  assert.equal(rv.json.items.length, 0); // linked, so nothing to review
  assert.equal(rv.json.fuzzyLinks.length, 1);
  const f = rv.json.fuzzyLinks[0];
  assert.equal(f.zoomEmail, "patelkar.kiran@example.org");
  assert.equal(f.learnerName, "Kiran Patelkar");
  assert.equal(f.similarity, 1);
  const ln = await call("GET", `/api/batches/${b.json.id}/learners`);
  assert.equal(ln.json.learners.find(l => l.name === "Kiran Patelkar").matchMethod, "email_fuzzy");

  // "Not this person": the link is dropped (needs the migration's new decision) and they are back in the queue
  assert.equal((await call("POST", "/api/review/resolve", { identityKey: f.id, action: "no_fuzzy" })).status, 200);
  const rv2 = await call("GET", `/api/batches/${b.json.id}/review`);
  assert.equal(rv2.json.fuzzyLinks.length, 0);
  assert.equal(rv2.json.items.length, 1);
  assert.equal(rv2.json.items[0].zoomEmail, "patelkar.kiran@example.org");
});
