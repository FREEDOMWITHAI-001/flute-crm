// Side Flute (Phase 2) of a batch = the previous batch's Straight Flute (Phase 1) group continuing.
// Someone at the Side sessions who wasn't in that group can't be matched: they're listed apart, never counted in a flute.
import { test } from "node:test";
import assert from "node:assert/strict";
import { buildBatchModel, buildJourney, buildSideJourney } from "../server/model.js";

const A = { id: 1, name: "A", startDate: "2026-12-06" };
const B = { id: 2, name: "B", startDate: "2027-01-24" };
const addDays = (d, n) => new Date(Date.parse(d + "T00:00:00Z") + n * 864e5).toISOString().slice(0, 10);
const sunday = (batch, w) => addDays(batch.startDate, (w - 1) * 7);
const at = (date, hhmm) => `${date}T${hhmm}:00Z`;
const meetingsA = [{ id: 10, slot: "learning_p1", zoomAccount: "zoom1", meetingId: "A1", startTime: "19:00", durationMin: 90 }];
const meetingsB = [
  { id: 20, slot: "learning_p1", zoomAccount: "zoom1", meetingId: "B1", startTime: "19:00", durationMin: 90 },
  { id: 21, slot: "learning_p2", zoomAccount: "zoom1", meetingId: "B3", startTime: "21:00", durationMin: 90 }
];
const learners = [
  { id: 1, name: "Continuing Chitra", email: "c1@x.in", phone: "+91 98200 00001", status: "paid", paymentDate: "2026-11-20" },
  { id: 3, name: "Restart Ravi", email: "c3@x.in", phone: "+91 98200 00003", status: "paid", paymentDate: "2026-11-22" }, // A's Straight, restarts Straight in B
  { id: 2, name: "Stopped Sunil", email: "c2@x.in", phone: "+91 98200 00002", status: "paid", paymentDate: "2026-11-21" },
  { id: 8, name: "New Neha", email: "c8@x.in", phone: "+91 98200 00008", status: "paid", paymentDate: "2027-01-10" },   // B's new learner, joined the Side link
  { id: 9, name: "Old Omkar", email: "c9@x.in", phone: "+91 98200 00009", status: "paid", paymentDate: "2026-05-01" },  // older batch, repeating
  { id: 7, name: "Straight Sita", email: "c7@x.in", phone: "+91 98200 00007", status: "paid", paymentDate: "2027-01-12" }
];
const plan = {
  "c1@x.in": { a: [1, 2, 3, 4, 5, 6, 7], b2: [1, 2, 3] },
  "c2@x.in": { a: [1, 2, 3, 4, 5, 6, 7], b2: [] },
  "c3@x.in": { a: [1, 2], b1: [1, 2, 3] },
  "c8@x.in": { b2: [1, 2] },
  "c9@x.in": { b2: [1, 2, 3] },
  "c7@x.in": { b1: [1, 2, 3] }
};
function models(prevCheck = true) {
  const instA = [], instB = [], rowsA = [], rowsB = [];
  for (let w = 1; w <= 7; w++) {
    instA.push({ uuid: `A-${w}`, batchMeetingId: 10, startTime: at(sunday(A, w), "13:30"), endTime: at(sunday(A, w), "15:00") });
    if (w <= 3) {
      instB.push({ uuid: `B1-${w}`, batchMeetingId: 20, startTime: at(sunday(B, w), "13:30"), endTime: at(sunday(B, w), "15:00") });
      instB.push({ uuid: `B2-${w}`, batchMeetingId: 21, startTime: at(sunday(B, w), "15:30"), endTime: at(sunday(B, w), "17:00") });
    }
  }
  for (const [email, p] of Object.entries(plan)) {
    const name = learners.find(l => l.email === email).name;
    for (const w of p.a || []) rowsA.push({ instanceUuid: `A-${w}`, name, email, joinTime: at(sunday(A, w), "13:30"), leaveTime: at(sunday(A, w), "15:00") });
    for (const w of p.b1 || []) rowsB.push({ instanceUuid: `B1-${w}`, name, email, joinTime: at(sunday(B, w), "13:30"), leaveTime: at(sunday(B, w), "15:00") });
    for (const w of p.b2 || []) rowsB.push({ instanceUuid: `B2-${w}`, name, email, joinTime: at(sunday(B, w), "15:30"), leaveTime: at(sunday(B, w), "17:00") });
  }
  const base = { links: new Map(), dnc: new Set(), learners, registrants: [], rules: { attendedMinMinutes: 20 }, today: "2027-02-12" };
  const a = buildBatchModel({ ...base, batch: A, meetings: meetingsA, instances: instA, rows: rowsA, prevBatchPhase1People: new Set() });
  const prevP1 = prevCheck ? new Set(a.learners.filter(l => l.phase === "Phase 1").map(l => `learner:${l.id}`)) : null;
  const b = buildBatchModel({ ...base, batch: B, meetings: meetingsB, instances: instB, rows: rowsB, prevBatchPhase1People: prevP1 });
  return { a, b };
}
const names = (rows, phase) => rows.filter(l => l.phase === phase).map(l => l.name).sort();

test("side match: only the previous batch's Straight group counts in Side Flute", () => {
  const { b } = models();
  // Kundan, 3 Dec: the whole earlier Straight group is in Side, also Sunil who never came to a Side session
  assert.deepEqual(names(b.learners, "Phase 2"), ["Continuing Chitra", "Stopped Sunil"]);
  const sunil = b.learners.find(l => l.id === 2);
  assert.equal(sunil.weeksAttended, 0);
  assert.equal(sunil.callGroup, "never_started");
  assert.equal(b.batch.phaseSummary.All.p2.paid, 2);
  assert.equal(b.batch.phaseSummary.All.p2.neverCame, 1);
  assert.deepEqual(b.sideUnmatched.map(x => x.name).sort(), ["New Neha", "Old Omkar"]);
  assert.equal(b.sideChecked, true);
});

test("side match: Straight Flute is unchanged; unmatched people are in neither flute", () => {
  const { b } = models();
  assert.deepEqual(names(b.learners, "Phase 1"), ["Restart Ravi", "Straight Sita"]);
  const ids = new Set(b.learners.map(l => l.id));
  assert.equal(ids.has(8), false);
  assert.equal(ids.has(9), false);
});

test("side match: unmatched rows carry real minutes and payment date", () => {
  const { b } = models();
  const omkar = b.sideUnmatched.find(x => x.id === 9);
  assert.equal(omkar.sideMinutes, 270);
  assert.equal(omkar.straightMinutes, 0);
  assert.equal(omkar.paymentDate, "2026-05-01");
});

test("side match: Side Flute week numbers agree with the previous batch's own 14-week journey", () => {
  const { a, b } = models();
  const side = buildSideJourney(a, b);
  const jr = buildJourney(a, b);
  for (let i = 7; i < 14; i++) assert.equal(side.weeklyAttended[i], jr.weeklyAttended[i], `W${i + 1}`);
  assert.deepEqual(side.unmatched.map(x => x.name).sort(), ["New Neha", "Old Omkar"]);
  assert.equal(side.checkedAgainst, "A");
});

test("side match: someone from the earlier Straight group who restarts Straight is counted once, in Straight", () => {
  const { b } = models();
  assert.deepEqual(b.learners.filter(l => l.id === 3).map(l => l.phase), ["Phase 1"]);
  assert.equal(b.batch.phaseSummary.All.p2.restartedStraight, 1);
  assert.equal(b.batch.phaseSummary.All.p1.restartedStraight, 0);
});

test("side match: an empty previous group (no earlier batch in the CRM) matches nobody", () => {
  const { a } = models();
  assert.equal(a.learners.filter(l => l.phase === "Phase 2").length, 0);
});

test("side match: without a previous-batch check (null) the old phase rule is kept", () => {
  const { b } = models(false);
  assert.deepEqual(names(b.learners, "Phase 2"), ["Continuing Chitra", "New Neha", "Old Omkar"]);
  assert.equal(b.sideChecked, false);
});
