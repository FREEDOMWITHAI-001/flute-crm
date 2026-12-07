import { test } from "node:test";
import assert from "node:assert/strict";
import {
  buildBatchModel, buildJourney, batchCalendar, teachingWeekOf, batchStatus, unionIntervals,
  sessionType, weekOf, phase1Attendees, activeLearners, DEFAULT_RULES
} from "../server/model.js";

// ---------- fixtures ----------
// 6 Dec 2026 is a Sunday. Learning P1 at 19:00 IST = 13:30Z, practice P1 at 19:30 IST = 14:00Z,
// learning P2 at 21:00 IST = 15:30Z.
const START = "2026-12-06";
const BATCH = { id: 7, name: "Test batch", startDate: START };
const addDays = (d, n) => new Date(Date.parse(d + "T00:00:00Z") + n * 864e5).toISOString().slice(0, 10);
const sunDate = w => addDays(START, (w - 1) * 7);
const T = (date, hhmm, plus = 0) => new Date(Date.parse(`${date}T${hhmm}:00Z`) + plus * 60000).toISOString();

const M = {
  lp1: { id: 10, slot: "learning_p1", zoomAccount: "zoom1", meetingId: "111", startTime: "19:00", durationMin: 90 },
  pp1: { id: 11, slot: "practice_p1", zoomAccount: "zoom1", meetingId: "222", startTime: "19:30", durationMin: 60 },
  lp2: { id: 12, slot: "learning_p2", zoomAccount: "zoom2", meetingId: "333", startTime: "21:00", durationMin: 90 },
  pp2: { id: 13, slot: "practice_p2", zoomAccount: "zoom2", meetingId: "444", startTime: "21:30", durationMin: 60 }
};
const NAMES = { 1: "Asha Rao", 2: "Bala Iyer", 3: "Chitra Nair", 4: "Dev Kumar", 5: "Esha Paul", 6: "Farah Khan", 7: "Gita Menon", 8: "Hari Shah" };
const learner = (id, extra = {}) => ({ id, name: NAMES[id], email: `l${id}@t.in`, phone: `+91 98200 0000${id}`, country: "India", status: "paid", ...extra });
const LEARNERS = [1, 2, 4, 5, 6, 7, 8].map(id => learner(id)).concat([learner(3, { phone: "+1 415 555 0103", country: "USA" })]);

// Instances
const sunInst = (w, len = 90, extra = {}) => ({ uuid: `sun${w}`, batchMeetingId: 10, startTime: T(sunDate(w), "13:30"), endTime: T(sunDate(w), "13:30", len), ...extra });
const p2Inst = (w, len = 90) => ({ uuid: `p2sun${w}`, batchMeetingId: 12, startTime: T(sunDate(w), "15:30"), endTime: T(sunDate(w), "15:30", len) });
const tueInst = (w, len = 60) => ({ uuid: `tue${w}`, batchMeetingId: 11, startTime: T(addDays(sunDate(w), 2), "14:00"), endTime: T(addDays(sunDate(w), 2), "14:00", len) });

// Rows: learner n present from +from to +to minutes after the instance's start
const row = (uuid, n, joinTime, leaveTime, extra = {}) => ({ instanceUuid: uuid, name: NAMES[n] || `Person ${n}`, email: `l${n}@t.in`, joinTime, leaveTime, ...extra });
const onSun = (w, n, from, to, extra) => row(`sun${w}`, n, T(sunDate(w), "13:30", from), T(sunDate(w), "13:30", to), extra);
const onP2 = (w, n, from, to) => row(`p2sun${w}`, n, T(sunDate(w), "15:30", from), T(sunDate(w), "15:30", to));
const onTue = (w, n, from, to) => row(`tue${w}`, n, T(addDays(sunDate(w), 2), "14:00", from), T(addDays(sunDate(w), 2), "14:00", to));
const reg = (meetingId, n, extra = {}) => ({ meetingId, registrantId: `r${meetingId}-${n}`, email: `l${n}@t.in`, firstName: NAMES[n] || "X", lastName: "", phone: "", ...extra });

function model(opts = {}) {
  return buildBatchModel({
    batch: BATCH, meetings: [M.lp1, M.pp1, M.lp2], instances: [], rows: [], registrants: [], learners: LEARNERS,
    links: new Map(), dnc: new Set(), rules: { attendedMinMinutes: 20 }, today: "2027-01-30", ...opts
  });
}
const sessionOn = (m, date, slot = "learning_p1") => m.sessions.find(s => s.date === date && s.slot === slot);
const detailOn = (m, date, slot = "learning_p1") => m.sessionDetail.get(sessionOn(m, date, slot).id);
const partOf = (m, date, n, slot) => detailOn(m, date, slot).participants.find(p => p.learnerId === n);
const rowOf = (m, id) => m.learners.find(l => l.id === id);

// ---------- session duration ----------
test("a room left open with nobody in it is capped at scheduled length + 90 minutes", () => {
  const m = model({ instances: [{ uuid: "sun1", batchMeetingId: 10, startTime: T(sunDate(1), "13:30"), endTime: T(sunDate(2), "05:00") }] });
  const s = sessionOn(m, sunDate(1));
  assert.equal(s.status, "Synced");
  assert.equal(s.durationMin, 180);
  assert.equal(s.endCapped, true);
});

test("a room left open ends when the last person left, if that is before the limit", () => {
  const m = model({
    instances: [{ uuid: "sun1", batchMeetingId: 10, startTime: T(sunDate(1), "13:30"), endTime: T(sunDate(2), "05:00") }],
    rows: [onSun(1, 1, 0, 100), onSun(1, 2, 5, 120)]
  });
  const s = sessionOn(m, sunDate(1));
  assert.equal(s.durationMin, 120);
  assert.equal(s.endCapped, true);
});

test("a normal 90-minute session is not capped", () => {
  const s = sessionOn(model({ instances: [sunInst(1)], rows: [onSun(1, 1, 0, 90)] }), sunDate(1));
  assert.equal(s.durationMin, 90);
  assert.equal(s.endCapped, false);
});

test("a session running long but within scheduled + 90 keeps its real end", () => {
  const s = sessionOn(model({ instances: [sunInst(1, 175)], rows: [onSun(1, 1, 0, 60)] }), sunDate(1));
  assert.equal(s.durationMin, 175);
  assert.equal(s.endCapped, false);
});

test("a session Zoom gave no end time for lasts until the last participant left", () => {
  const s = sessionOn(model({ instances: [sunInst(1, 0, { endTime: null })], rows: [onSun(1, 1, 0, 60), onSun(1, 2, 0, 75)] }), sunDate(1));
  assert.equal(s.status, "Synced");
  assert.equal(s.durationMin, 75);
});

test("staff host logins neither count as joined nor stretch a session with no end time", () => {
  const host = row("sun1", 99, T(sunDate(1), "13:30", -10), T(sunDate(1), "13:30", 150), { email: "connect@daveharsh.com", name: "Harsh Dave" });
  const s = sessionOn(model({ instances: [sunInst(1, 0, { endTime: null })], rows: [onSun(1, 1, 0, 75), host] }), sunDate(1));
  assert.equal(s.durationMin, 75);
  assert.equal(s.joined, 1);
});

test("a Zoom instance with no end time and no participant rows yet is 'Awaiting data', not synced", () => {
  const s = sessionOn(model({ instances: [sunInst(1, 0, { endTime: null })] }), sunDate(1));
  assert.equal(s.status, "Awaiting data");
  assert.equal(s.joined, null);
  assert.equal(s.attended, null);
});

test("a 2-minute host test start later the same day does not move the session's start or end", () => {
  const micro = { uuid: "micro", batchMeetingId: 10, startTime: T(sunDate(1), "17:00"), endTime: T(sunDate(1), "17:02") };
  const s = sessionOn(model({ instances: [sunInst(1), micro], rows: [onSun(1, 1, 0, 90)] }), sunDate(1));
  assert.equal(s.startTime, "19:00");
  assert.equal(s.durationMin, 90);
});

test("two Zoom instances on one day merge into one session spanning both", () => {
  const a = { uuid: "a", batchMeetingId: 10, startTime: T(sunDate(1), "13:30"), endTime: T(sunDate(1), "13:30", 40) };
  const b = { uuid: "b", batchMeetingId: 10, startTime: T(sunDate(1), "13:30", 50), endTime: T(sunDate(1), "13:30", 90) };
  const r = [
    row("a", 1, T(sunDate(1), "13:30", 0), T(sunDate(1), "13:30", 40)),
    row("b", 1, T(sunDate(1), "13:30", 50), T(sunDate(1), "13:30", 90))
  ];
  const m = model({ instances: [b, a], rows: r }); // order of instances doesn't matter
  const sundays = m.sessions.filter(s => s.date === sunDate(1) && s.slot === "learning_p1");
  assert.equal(sundays.length, 1);
  assert.equal(sundays[0].durationMin, 90);
  assert.equal(sundays[0].startTime, "19:00");
  const asha = partOf(m, sunDate(1), 1);
  assert.equal(asha.totalMinutes, 80);
  assert.equal(asha.rejoins, 1);
  assert.equal(asha.segments.length, 2);
});

test("a session's date is the IST calendar day (00:30 IST Sunday is Sunday, though it is Saturday in UTC)", () => {
  const inst = { uuid: "late", batchMeetingId: 10, startTime: "2026-12-05T19:00:00Z", endTime: "2026-12-05T20:30:00Z" };
  const s = sessionOn(model({ instances: [inst], rows: [row("late", 1, "2026-12-05T19:00:00Z", "2026-12-05T20:00:00Z")] }), "2026-12-06");
  assert.equal(s.type, "Sunday Learning");
  assert.equal(s.week, 1);
  assert.equal(s.startTime, "00:30");
});

// ---------- shared links ----------
test("Phase 1 and Phase 2 Sundays on one Zoom link are flagged as shared, listing only 'Sunday Learning'", () => {
  const lp2 = { ...M.lp2, meetingId: "111" };
  const m = model({ meetings: [M.lp1, M.pp1, lp2], instances: [sunInst(1), p2Inst(1)], rows: [onSun(1, 1, 0, 90), onP2(1, 6, 0, 90)] });
  assert.deepEqual(sessionOn(m, sunDate(1)).sharedLinkTypes, ["Sunday Learning"]);
  assert.deepEqual(sessionOn(m, sunDate(1), "learning_p2").sharedLinkTypes, ["Sunday Learning"]);
});

test("a link shared with a slot that never synced is not flagged as shared", () => {
  const pp1 = { ...M.pp1, meetingId: "111" };
  const m = model({ meetings: [M.lp1, pp1], instances: [sunInst(1)], rows: [onSun(1, 1, 0, 90)] });
  assert.equal(sessionOn(m, sunDate(1)).sharedLinkTypes, null);
});

// ---------- attendance minutes ----------
test("joining before the room opened and staying after it ended counts only the session length", () => {
  const p = partOf(model({ instances: [sunInst(1)], rows: [onSun(1, 1, -15, 120)] }), sunDate(1), 1);
  assert.equal(p.totalMinutes, 90);
  assert.equal(p.firstJoinOffset, 0);
  assert.equal(p.late, false);
});

test("a row whose leave time is before its join time adds no minutes", () => {
  const p = partOf(model({ instances: [sunInst(1)], rows: [onSun(1, 1, 50, 40), onSun(1, 1, 0, 30)] }), sunDate(1), 1);
  assert.equal(p.totalMinutes, 30);
  assert.equal(p.segments.length, 1);
});

test("leaving and rejoining counts both stretches and not the gap", () => {
  const p = partOf(model({ instances: [sunInst(1)], rows: [onSun(1, 1, 0, 30), onSun(1, 1, 45, 90)] }), sunDate(1), 1);
  assert.equal(p.totalMinutes, 75);
  assert.equal(p.rejoins, 1);
  assert.deepEqual(p.segments, [{ startMin: 0, endMin: 30 }, { startMin: 45, endMin: 90 }]);
});

test("three overlapping devices of one learner are counted once", () => {
  const p = partOf(model({ instances: [sunInst(1)], rows: [onSun(1, 1, 0, 60), onSun(1, 1, 10, 50), onSun(1, 1, 30, 90)] }), sunDate(1), 1);
  assert.equal(p.totalMinutes, 90);
  assert.equal(p.rejoins, 2);
});

test("unionIntervals bridges gaps of half a minute or less, keeps longer gaps, sorts input and drops empty intervals", () => {
  assert.deepEqual(unionIntervals([[0, 10], [10.4, 20]]), [[0, 20]]);
  assert.deepEqual(unionIntervals([[0, 10], [10.6, 20]]), [[0, 10], [10.6, 20]]);
  assert.deepEqual(unionIntervals([[40, 50], [0, 10], [5, 20]]), [[0, 20], [40, 50]]);
  assert.deepEqual(unionIntervals([[5, 5], [3, 1]]), []);
  assert.deepEqual(unionIntervals([]), []);
});

test("unionIntervals does not modify the intervals it is given", () => {
  const input = [[0, 30], [20, 70]];
  unionIntervals(input);
  assert.deepEqual(input, [[0, 30], [20, 70]]);
});

test("late flag: joining 10 minutes after class start is on time, 11 minutes is late", () => {
  const m = model({ instances: [sunInst(1)], rows: [onSun(1, 1, 10, 90), onSun(1, 2, 11, 90)] });
  assert.equal(partOf(m, sunDate(1), 1).late, false);
  assert.equal(partOf(m, sunDate(1), 2).late, true);
  assert.equal(partOf(m, sunDate(1), 2).minutesAfterClassStart, 11);
  assert.equal(sessionOn(m, sunDate(1)).pctLate, 50);
});

test("a custom lateThresholdMinutes of 5 makes a 10-minute arrival late", () => {
  const m = model({ instances: [sunInst(1)], rows: [onSun(1, 1, 10, 90)], rules: { lateThresholdMinutes: 5 } });
  assert.equal(partOf(m, sunDate(1), 1).late, true);
});

test("left-early flag: leaving 15 minutes before the end is fine, 16 minutes is early", () => {
  const m = model({ instances: [sunInst(1)], rows: [onSun(1, 1, 0, 75), onSun(1, 2, 0, 74)] });
  assert.equal(partOf(m, sunDate(1), 1).leftEarly, false);
  assert.equal(partOf(m, sunDate(1), 2).leftEarly, true);
  assert.equal(sessionOn(m, sunDate(1)).pctLeftEarly, 50);
});

test("a custom leftEarlyMinutes of 30 forgives leaving 20 minutes early", () => {
  const m = model({ instances: [sunInst(1)], rows: [onSun(1, 1, 0, 70)], rules: { leftEarlyMinutes: 30 } });
  assert.equal(partOf(m, sunDate(1), 1).leftEarly, false);
});

test("raising attendedMinMinutes to 30 turns a 25-minute stay into not attended", () => {
  const r = [onSun(1, 1, 0, 25), onSun(1, 2, 0, 90)];
  assert.equal(sessionOn(model({ instances: [sunInst(1)], rows: r }), sunDate(1)).attended, 2);
  assert.equal(sessionOn(model({ instances: [sunInst(1)], rows: r, rules: { attendedMinMinutes: 30 } }), sunDate(1)).attended, 1);
});

test("refunded and unmatched attendees are not counted as paid attendance", () => {
  const ls = LEARNERS.map(l => (l.id === 5 ? { ...l, status: "refunded" } : l));
  const stranger = row("sun1", 0, T(sunDate(1), "13:30"), T(sunDate(1), "13:30", 90), { name: "Zoom Guest", email: "nobody@x.com" });
  const m = model({ learners: ls, instances: [sunInst(1)], rows: [onSun(1, 1, 0, 90), onSun(1, 5, 0, 90), stranger] });
  const s = sessionOn(m, sunDate(1));
  assert.equal(s.attended, 3);
  assert.equal(s.paidAttended, 1);
  assert.equal(s.unmatchedAttended, 1);
  assert.equal(rowOf(m, 5).status, "refunded");
  assert.equal(m.batch.phaseSummary.All.p1.paid, 1);
  assert.equal(m.batch.phaseSummary.All.p1.refunded, 1);
});

// ---------- statuses ----------
const fiveSundays = [1, 2, 3, 4, 5].map(w => sunInst(w));

test("attending week 1 then missing the next 4 Sundays is 'inactive' and dropped off, not at risk", () => {
  const l = rowOf(model({ instances: fiveSundays, rows: [onSun(1, 1, 0, 90)] }), 1);
  assert.equal(l.missedStreak, 4);
  assert.equal(l.status, "inactive");
  assert.equal(l.droppedOff, true);
  assert.equal(l.isMissedTwice, false);
});

test("a registered paid learner who never joined a held session is 'inactive' with last attended 'Never'", () => {
  const m = model({ instances: fiveSundays, rows: [onSun(1, 1, 0, 90)], registrants: [reg("111", 2)] });
  const l = rowOf(m, 2);
  assert.equal(l.status, "inactive");
  assert.equal(l.lastAttended, "Never");
  assert.equal(l.weeksAttended, 0);
  assert.equal(l.isMissedTwice, false); // never attended → not on the call list
  assert.equal(l.droppedOff, false);
});

test("a registered learner is 'active' while no session of their phase has been held yet", () => {
  const l = rowOf(model({ today: "2026-12-01", registrants: [reg("111", 2)] }), 2);
  assert.equal(l.status, "active");
  assert.equal(l.heldWeeks, 0);
  assert.ok(l.weeks.every(w => w.status === "upcoming"));
});

test("a paid learner who neither registered nor joined does not appear in the learner rows", () => {
  const m = model({ instances: fiveSundays, rows: [onSun(1, 1, 0, 90)] });
  assert.equal(rowOf(m, 8), undefined);
});

test("regular: three Sundays in a row at exactly 60 minutes counts", () => {
  const l = rowOf(model({ instances: fiveSundays.slice(0, 3), rows: [1, 2, 3].map(w => onSun(w, 1, 0, 60)) }), 1);
  assert.equal(l.bestRegularRun, 3);
  assert.equal(l.isRegular, true);
});

test("regular: one 59-minute Sunday breaks the streak", () => {
  const mins = [60, 59, 60, 60];
  const l = rowOf(model({ instances: fiveSundays.slice(0, 4), rows: mins.map((x, i) => onSun(i + 1, 1, 0, x)) }), 1);
  assert.equal(l.bestRegularRun, 2);
  assert.equal(l.isRegular, false);
});

test("regular: a Sunday with no Zoom data does not break the streak", () => {
  const inst = [sunInst(1), sunInst(2), sunInst(4)];
  const l = rowOf(model({ instances: inst, rows: [1, 2, 4].map(w => onSun(w, 1, 0, 90)) }), 1);
  assert.equal(l.isRegular, true);
  assert.equal(l.weeks[2].status, "upcoming"); // week 3 had nothing held
});

test("a learner can be regular and later at risk: best run is kept, missed streak counts from the end", () => {
  const l = rowOf(model({ instances: fiveSundays, rows: [1, 2, 3].map(w => onSun(w, 1, 0, 90)) }), 1);
  assert.equal(l.isRegular, true);
  assert.equal(l.status, "at_risk");
  assert.equal(l.isMissedTwice, true);
  assert.equal(l.currentStreak, 0);
});

// ---------- phase membership ----------
const twoPhases = (rows, extra = {}) => model({ instances: [sunInst(1), sunInst(2), p2Inst(1), p2Inst(2), tueInst(1)], rows, ...extra });

test("phase: most Sunday minutes decides, even when total minutes are higher in the other phase", () => {
  const m = twoPhases([onSun(1, 1, 0, 30), onTue(1, 1, 0, 60), onP2(1, 1, 0, 45)]);
  assert.deepEqual(m.learners.filter(l => l.id === 1).map(l => l.phase), ["Phase 2"]);
});

test("phase: a Sunday-minutes tie is broken by total minutes", () => {
  const m = twoPhases([onSun(1, 1, 0, 60), onTue(1, 1, 0, 30), onP2(1, 1, 0, 60)]);
  assert.equal(rowOf(m, 1).phase, "Phase 1");
});

test("phase: a full minutes tie goes to the one phase the learner registered for", () => {
  const m = twoPhases([onSun(1, 1, 0, 60), onP2(1, 1, 0, 60)], { registrants: [reg("333", 1)] });
  assert.equal(rowOf(m, 1).phase, "Phase 2");
});

test("phase: a full tie with no registration goes to the phase of the most recent session", () => {
  const m = twoPhases([onSun(1, 1, 0, 60), onP2(2, 1, 0, 60)]);
  assert.equal(rowOf(m, 1).phase, "Phase 2");
});

test("phase: registered for Phase 2 only and never came puts the learner on the Phase 2 roster", () => {
  const m = twoPhases([], { registrants: [reg("333", 4)] });
  assert.deepEqual(m.learners.filter(l => l.id === 4).map(l => l.phase), ["Phase 2"]);
  assert.equal(m.batch.phaseSummary.All.p2.paid, 1);
  assert.equal(m.batch.phaseSummary.All.p2.registered, 1);
});

test("phase 2 learners' last attended label uses weeks 8–14", () => {
  const l = rowOf(twoPhases([onP2(2, 6, 0, 90)]), 6);
  assert.equal(l.phase, "Phase 2");
  assert.match(l.lastAttended, /^Week 9 · /);
});

// ---------- phase summary ----------
test("India and Overseas paid counts and Sunday attendance add up to All", () => {
  const m = model({ instances: [sunInst(1)], rows: [onSun(1, 1, 0, 90), onSun(1, 2, 0, 90), onSun(1, 3, 0, 90)] });
  const ps = m.batch.phaseSummary;
  assert.equal(ps.India.p1.paid, 2);
  assert.equal(ps.Overseas.p1.paid, 1);
  assert.equal(ps.India.p1.paid + ps.Overseas.p1.paid, ps.All.p1.paid);
  assert.equal(ps.India.p1.weeklySundayAttended[0] + ps.Overseas.p1.weeklySundayAttended[0], ps.All.p1.weeklySundayAttended[0]);
  assert.equal(ps.Overseas.p1.sessionTypeRates.sunday[0], 100);
});

test("Sunday attendance averages and 60-minute share use only attendees of the phase", () => {
  const m = model({ instances: [sunInst(1)], rows: [onSun(1, 1, 0, 90), onSun(1, 2, 0, 30)] });
  const p1 = m.batch.phaseSummary.All.p1;
  assert.equal(p1.avgMinutes, 60);
  assert.equal(p1.stayed60Pct, 50);
  assert.deepEqual(p1.funnelByWeek[1], { cohort: 2, registered: 0, joined: 2, attended20: 2, stayed60: 1, unmatchedAttended: 0 });
});

// A paid learner with no phone/country who registered with an Indian phone is India in both the sessions and
// the paid cohort, so India's Sunday rate can't go above 100%
test("region percentages stay at or below 100% when the learner has no phone but the registrant does", () => {
  const ls = [learner(1), { id: 20, name: "Nophone One", email: "n20@t.in", phone: "", status: "paid" }, { id: 21, name: "Nophone Two", email: "n21@t.in", phone: "", status: "paid" }];
  const regs = [20, 21].map(n => ({ meetingId: "111", registrantId: `r${n}`, email: `n${n}@t.in`, firstName: "N", lastName: String(n), phone: `+91 98200 100${n}` }));
  const r = [onSun(1, 1, 0, 90), ...[20, 21].map(n => row("sun1", n, T(sunDate(1), "13:30"), T(sunDate(1), "13:30", 90), { email: `n${n}@t.in`, name: `Nophone ${n}`, registrantId: `r${n}` }))];
  const india = model({ learners: ls, registrants: regs, instances: [sunInst(1)], rows: r }).batch.phaseSummary.India.p1;
  assert.ok(india.sessionTypeRates.sunday[0] <= 100, `India Sunday rate ${india.sessionTypeRates.sunday[0]}%`);
  assert.ok(india.weeklySundayAttended[0] <= india.paid);
});

test("an empty batch (no meetings, no Zoom data, no learners) builds with zeros and nothing synced", () => {
  const m = model({ meetings: [], learners: [] });
  assert.equal(m.sessions.length, 0);
  assert.equal(m.learners.length, 0);
  assert.equal(m.batch.hasData, false);
  assert.equal(m.batch.meetingsConfigured, 0);
  const p1 = m.batch.phaseSummary.All.p1;
  assert.equal(p1.configured, false);
  assert.equal(p1.paid, 0);
  assert.equal(p1.currentWeek, 0);
  assert.equal(p1.firstSyncedWeek, null);
  assert.equal(p1.w1Synced, false);
  assert.deepEqual(p1.weeklySundayAttended, [null, null, null, null, null, null, null]);
  assert.deepEqual(m.lists.missedTwice, []);
});

test("an upcoming batch lists every expected session as 'Upcoming' (7 Sundays, 14 Tue/Thu per phase)", () => {
  const m = model({ meetings: [M.lp1, M.pp1, M.lp2, M.pp2], today: "2026-12-01" });
  assert.equal(m.batch.status, "Upcoming");
  assert.equal(m.batch.calendarWeek, 0);
  assert.ok(m.sessions.every(s => s.status === "Upcoming" && s.joined === null));
  const count = slot => m.sessions.filter(s => s.slot === slot).length;
  assert.deepEqual([count("learning_p1"), count("practice_p1"), count("learning_p2"), count("practice_p2")], [7, 14, 7, 14]);
  const upcoming = sessionOn(m, sunDate(1));
  assert.equal(upcoming.startTime, "19:00"); // scheduled time shown before data exists
  assert.equal(upcoming.durationMin, 90);
});

test("Phase 2 is 'not configured' when the batch has no Phase 2 meetings", () => {
  const ps = model({ meetings: [M.lp1, M.pp1] }).batch.phaseSummary.All;
  assert.equal(ps.p1.configured, true);
  assert.equal(ps.p2.configured, false);
});

test("batch calendar week: 7 once completed; inBreakWeek only during the break", () => {
  assert.equal(model({ today: "2027-02-15" }).batch.calendarWeek, 7);
  const b = { ...BATCH, breakWeeks: ["2026-12-20"] };
  const inBreak = model({ batch: b, today: "2026-12-23" }).batch;
  assert.equal(inBreak.inBreakWeek, true);
  assert.equal(inBreak.calendarWeek, 2);
  assert.equal(model({ batch: b, today: "2026-12-28" }).batch.inBreakWeek, false);
});

// ---------- expected-but-missing sessions ----------
test("missing sessions before a slot's first Zoom data are 'Not in Zoom'; after it they are 'Awaiting data'", () => {
  const m = model({ instances: [sunInst(2)], rows: [onSun(2, 1, 0, 90)], today: "2026-12-21" });
  assert.equal(sessionOn(m, sunDate(1)).status, "Not in Zoom");
  assert.equal(sessionOn(m, sunDate(3)).status, "Awaiting data");
  assert.equal(sessionOn(m, sunDate(4)).status, "Upcoming");
});

test("a missing session dated today is 'Awaiting data'; tomorrow's is 'Upcoming'", () => {
  const m = model({ today: "2026-12-08" });
  assert.equal(sessionOn(m, "2026-12-08", "practice_p1").status, "Awaiting data");
  assert.equal(sessionOn(m, "2026-12-10", "practice_p1").status, "Upcoming");
});

test("a Zoom account that failed to sync marks its missing sessions 'Sync failed' with the message", () => {
  const m = model({ today: "2026-12-21", syncErrors: new Map([["zoom1", "token expired"]]) });
  const s = sessionOn(m, sunDate(1));
  assert.equal(s.status, "Sync failed");
  assert.equal(s.syncError, "token expired");
  assert.equal(sessionOn(m, sunDate(1), "learning_p2").status, "Awaiting data"); // other account unaffected
});

test("a learning session on a Wednesday is 'Extra Learning' and doesn't count as a held Sunday", () => {
  const wed = { uuid: "wed", batchMeetingId: 10, startTime: T("2026-12-09", "13:30"), endTime: T("2026-12-09", "13:30", 90) };
  const m = model({ instances: [wed], rows: [row("wed", 1, T("2026-12-09", "13:30"), T("2026-12-09", "13:30", 90))] });
  const s = sessionOn(m, "2026-12-09");
  assert.equal(s.type, "Extra Learning");
  assert.equal(s.status, "Synced");
  assert.equal(m.batch.phaseSummary.All.p1.weeklySundayAttended[0], null);
  assert.equal(m.batch.hasData, true);
});

test("a Sunday held in a break week counts as a make-up for the previous teaching week", () => {
  const b = { ...BATCH, breakWeeks: ["2026-12-20"] };
  const makeup = { uuid: "mk", batchMeetingId: 10, startTime: T("2026-12-20", "13:30"), endTime: T("2026-12-20", "13:30", 90) };
  const m = model({ batch: b, instances: [sunInst(1), makeup], rows: [onSun(1, 1, 0, 90), row("mk", 1, T("2026-12-20", "13:30"), T("2026-12-20", "13:30", 90))], today: "2026-12-23" });
  assert.equal(sessionOn(m, "2026-12-20").week, 2);
  const l = rowOf(m, 1);
  assert.equal(l.weeks[1].sun, 90);
  assert.equal(l.weeksAttended, 2);
  // the regular 13 Dec week-2 Sunday is no longer expected because week 2 was held on 20 Dec
  assert.equal(sessionOn(m, "2026-12-13"), undefined);
});

// ---------- custom rules ----------
test("custom rule: counting only Sundays drops a practice-only week from weeks attended", () => {
  const r = [onSun(1, 1, 0, 90), onTue(2, 1, 0, 60)];
  const inst = [sunInst(1), sunInst(2), tueInst(2)];
  assert.equal(rowOf(model({ instances: inst, rows: r }), 1).weeksAttended, 2);
  assert.equal(rowOf(model({ instances: inst, rows: r, rules: { attendedSessionTypes: ["Sunday Learning"] } }), 1).weeksAttended, 1);
});

test("custom rule: missedTwiceCount 1 puts someone on the call list after a single missed Sunday", () => {
  const r = [onSun(1, 1, 0, 90), onSun(2, 1, 0, 90)];
  const inst = fiveSundays.slice(0, 3);
  assert.equal(rowOf(model({ instances: inst, rows: r }), 1).status, "active");
  const l = rowOf(model({ instances: inst, rows: r, rules: { missedTwiceCount: 1 } }), 1);
  assert.equal(l.status, "at_risk");
  assert.equal(l.isMissedTwice, true);
});

test("custom rule: regularStreakWeeks 2 makes two good Sundays enough", () => {
  const args = { instances: fiveSundays.slice(0, 2), rows: [onSun(1, 1, 0, 90), onSun(2, 1, 0, 90)] };
  assert.equal(rowOf(model(args), 1).isRegular, false);
  assert.equal(rowOf(model({ ...args, rules: { regularStreakWeeks: 2 } }), 1).isRegular, true);
});

test("custom rule: regularMinMinutes 45 makes 50-minute Sundays count towards regular", () => {
  const args = { instances: fiveSundays.slice(0, 3), rows: [1, 2, 3].map(w => onSun(w, 1, 0, 50)) };
  assert.equal(rowOf(model(args), 1).isRegular, false);
  assert.equal(rowOf(model({ ...args, rules: { regularMinMinutes: 45 } }), 1).isRegular, true);
});

test("the model returns the merged rules: defaults plus overrides", () => {
  const m = model({ rules: { attendedMinMinutes: 30 } });
  assert.equal(m.rules.attendedMinMinutes, 30);
  assert.equal(m.rules.lateThresholdMinutes, DEFAULT_RULES.lateThresholdMinutes);
});

// ---------- helpers ----------
test("phase1Attendees uses the model's own attended threshold and ignores Phase 2", () => {
  const args = { instances: [sunInst(1), p2Inst(1)], rows: [onSun(1, 1, 0, 25), onSun(1, 2, 0, 90), onP2(1, 6, 0, 90)] };
  assert.deepEqual([...phase1Attendees(model(args))].sort(), ["learner:1", "learner:2"]);
  assert.deepEqual([...phase1Attendees(model({ ...args, rules: { attendedMinMinutes: 30 } }))], ["learner:2"]);
});

test("activeLearners: window boundary is inclusive, do-not-contact and refunded are left out", () => {
  const ls = LEARNERS.map(l => (l.id === 4 ? { ...l, status: "refunded" } : l));
  const m = model({
    learners: ls, instances: [sunInst(1), sunInst(2)], dnc: new Set(["phone:9820000002"]),
    rows: [onSun(1, 1, 0, 90), onSun(2, 2, 0, 90), onSun(2, 4, 0, 90), onSun(2, 6, 0, 90)]
  });
  // today 20 Dec, 7-day window → since 13 Dec (week 2 Sunday, inclusive)
  assert.deepEqual(activeLearners([m], { today: "2026-12-20", rules: { activeWindowDays: 7 } }).map(r => r.id), [6]);
  assert.deepEqual(activeLearners([m], { today: "2026-12-21", rules: { activeWindowDays: 7 } }).map(r => r.id), []);
});

test("activeLearners lists a learner once across batches", () => {
  const m1 = model({ instances: [sunInst(1)], rows: [onSun(1, 1, 0, 90)] });
  const m2 = model({ instances: [sunInst(2)], rows: [onSun(2, 1, 0, 90)] });
  const out = activeLearners([m1, m2], { today: "2026-12-14" });
  assert.equal(out.length, 1);
  assert.equal(out[0].lastAttendedDate, sunDate(2));
});

test("sessionType: learning off-Sunday is 'Extra Learning'; practice off Tue/Thu is 'Extra Practice'", () => {
  assert.equal(sessionType("learning_p2", "2026-12-08"), "Extra Learning");
  assert.equal(sessionType("learning_p2", "2026-12-06"), "Sunday Learning");
  assert.equal(sessionType("practice_p1", "2026-12-06"), "Extra Practice");
  assert.equal(sessionType("practice_p1", "2026-12-10"), "Thursday Q&A");
});

// ---------- calendar boundaries ----------
test("teachingWeekOf: null the day before start, 1 on start and its Saturday, 7 on the last day, null after", () => {
  const cal = batchCalendar(BATCH);
  assert.equal(teachingWeekOf(cal, "2026-12-05"), null);
  assert.equal(teachingWeekOf(cal, "2026-12-06"), 1);
  assert.equal(teachingWeekOf(cal, "2026-12-12"), 1);
  assert.equal(teachingWeekOf(cal, "2026-12-13"), 2);
  assert.equal(teachingWeekOf(cal, "2027-01-23"), 7);
  assert.equal(teachingWeekOf(cal, "2027-01-24"), null);
});

test("batchStatus: Upcoming the day before start, Active on start and last day, Completed the day after", () => {
  assert.equal(batchStatus(BATCH, "2026-12-05"), "Upcoming");
  assert.equal(batchStatus(BATCH, "2026-12-06"), "Active");
  assert.equal(batchStatus(BATCH, "2027-01-23"), "Active");
  assert.equal(batchStatus(BATCH, "2027-01-24"), "Completed");
  const withBreak = { ...BATCH, breakWeeks: ["2026-12-27"] };
  assert.equal(batchStatus(withBreak, "2027-01-24"), "Active"); // a break stretches the window
  assert.equal(batchStatus(withBreak, "2027-01-31"), "Completed");
});

test("batchCalendar ignores a break Sunday that falls after the 7 teaching weeks", () => {
  const cal = batchCalendar({ startDate: START, breakWeeks: ["2027-02-28"] });
  assert.deepEqual(cal.breaks, []);
  assert.equal(cal.lastDay, "2027-01-23");
});

test("weekOf counts calendar weeks from the start date (breaks not skipped)", () => {
  assert.equal(weekOf(START, "2026-12-12"), 1);
  assert.equal(weekOf(START, "2026-12-13"), 2);
  assert.equal(weekOf(START, "2027-01-23"), 7);
});

// ---------- buildJourney (plain model objects) ----------
const wk = (week, sun, tue = 0, thu = 0) => ({ week, sun, tue, thu, status: sun >= 20 ? "attended" : sun > 0 ? "partial" : "missed" });
const upcomingWk = week => ({ week, sun: null, tue: null, thu: null, status: "upcoming" });
// spec: array of 7 entries: number = Sunday minutes, [sun, tue] = Sunday + Tuesday minutes, null = not held
const weeksOf = spec => spec.map((v, i) => (v == null ? upcomingWk(i + 1) : Array.isArray(v) ? wk(i + 1, v[0], v[1]) : wk(i + 1, v)));
const jRow = (id, phase, spec, extra = {}) => ({ id, name: NAMES[id], email: `l${id}@t.in`, phone: "", region: "India", doNotContact: false, phase, status: "active", weeks: weeksOf(spec), ...extra });
const jModel = (id, startDate, status, learners, breakWeeks = []) => ({ batch: { id, name: `B${id}`, startDate, endDate: batchCalendar({ startDate, breakWeeks }).lastDay, status, breakWeeks }, learners });
const FULL = [90, 90, 90, 90, 90, 90, 90];

test("journey: Sunday-only funnel counts week-1 Sunday attendees and, of those, week-7 Sunday attendees", () => {
  const cur = jModel(1, START, "Completed", [
    jRow(1, "Phase 1", FULL),                          // W1 and W7 Sunday
    jRow(2, "Phase 1", [90, 90, 0, 0, 0, 0, 0]),       // W1 only
    jRow(3, "Phase 1", [0, 90, 90, 90, 90, 90, 90]),   // W7 but not W1 → not in sundayW7
    jRow(4, "Phase 1", [[0, 60], 90, 90, 90, 90, 90, 90]) // W1 practice only
  ]);
  const f = buildJourney(cur, null).funnel;
  assert.equal(f.sundayW1, 2);
  assert.equal(f.sundayW7, 1);
  assert.ok(f.sundayW7 <= f.sundayW1);
});

test("journey: a practice-only week 1 starts the any-session funnel but not the Sunday-only one", () => {
  const cur = jModel(1, START, "Completed", [jRow(4, "Phase 1", [[0, 60], 90, 90, 90, 90, 90, 90])]);
  const j = buildJourney(cur, null);
  assert.equal(j.learners[0].startedW1, true);
  assert.equal(j.learners[0].sunW1, false);
  assert.equal(j.funnel.startedW1, 1);
  assert.equal(j.funnel.sundayW1, 0);
});

test("journey: with Sunday-only rules a practice-only week 1 is 'partial' and the learner becomes a late starter", () => {
  const cur = jModel(1, START, "Completed", [jRow(4, "Phase 1", [[0, 60], 90, 90, 90, 90, 90, 90])]);
  const j = buildJourney(cur, null, { attendedSessionTypes: ["Sunday Learning"] });
  assert.equal(j.learners[0].startedW1, false);
  assert.equal(j.learners[0].lateStart, true);
  assert.equal(j.learners[0].weeks[0].status, "partial");
});

test("journey: a custom attendedMinMinutes also changes the Sunday-only funnel", () => {
  const cur = jModel(1, START, "Completed", [jRow(1, "Phase 1", [45, 90, 90, 90, 90, 90, 45])]);
  assert.equal(buildJourney(cur, null).funnel.sundayW7, 1);
  const f = buildJourney(cur, null, { attendedMinMinutes: 60 }).funnel;
  assert.equal(f.sundayW1, 0);
  assert.equal(f.sundayW7, 0);
});

test("journey: with no next batch, weeks 8–14 dates are estimated and flagged as planned, skipping cur's break", () => {
  const cur = jModel(1, START, "Active", [jRow(1, "Phase 1", [90, 90, null, null, null, null, null])], ["2026-12-20"]);
  const j = buildJourney(cur, null);
  assert.equal(j.weekDatesPlanned, true);
  assert.equal(j.weekDates.length, 14);
  assert.equal(j.weekDates[2], "2026-12-27"); // week 3 after the 20 Dec break
  assert.equal(j.weekDates[7], "2027-01-31"); // Sunday after the stretched last day (30 Jan)
  assert.equal(j.weekDates[13], "2027-03-14");
  assert.equal(j.cohort.phase2Status, "Not set up");
  assert.equal(j.cohort.nextBatchId, null);
});

test("journey: refunded and Phase 2 learners of the current batch are not in the group", () => {
  const cur = jModel(1, START, "Completed", [
    jRow(1, "Phase 1", FULL), jRow(2, "Phase 1", FULL, { status: "refunded" }), jRow(3, "Phase 2", FULL)
  ]);
  assert.deepEqual(buildJourney(cur, null).learners.map(l => l.id), [1]);
});

test("journey: Phase 1 finished with no next batch (or one not yet started) is 'Finished Straight Flute'", () => {
  const cur = jModel(1, START, "Completed", [jRow(1, "Phase 1", FULL)]);
  assert.equal(buildJourney(cur, null).learners[0].stage, "Finished Straight Flute");
  const next = jModel(2, "2027-01-24", "Upcoming", []);
  assert.equal(buildJourney(cur, next).learners[0].stage, "Finished Straight Flute");
  const started = jModel(2, "2027-01-24", "Active", []);
  assert.equal(buildJourney(cur, started).learners[0].stage, "Did not continue");
});

test("journey: stage counts always add up to the number of learners", () => {
  const cur = jModel(1, START, "Completed", [
    jRow(1, "Phase 1", FULL), jRow(2, "Phase 1", [90, 0, 0, 0, 0, 0, 0]), jRow(3, "Phase 1", [0, 0, 90, 90, 90, 90, 90]), jRow(4, "Phase 1", [0, 0, 0, 0, 0, 0, 0])
  ]);
  const next = jModel(2, "2027-01-24", "Completed", [jRow(1, "Phase 2", FULL), jRow(3, "Phase 2", [90, 90, 0, 0, 0, 0, 0]), jRow(2, "Phase 1", FULL)]);
  const j = buildJourney(cur, next);
  assert.equal(Object.values(j.stages).reduce((t, n) => t + n, 0), j.learners.length);
  assert.deepEqual(j.stages, { Completed: 1, "Restarted next batch": 1, "Stopped in Side Flute": 1, "Did not continue": 1 });
});

test("journey: learners are sorted by weeks attended, then by name", () => {
  const cur = jModel(1, START, "Completed", [
    jRow(2, "Phase 1", [90, 0, 0, 0, 0, 0, 0]), jRow(3, "Phase 1", FULL), jRow(1, "Phase 1", [90, 0, 0, 0, 0, 0, 0])
  ]);
  assert.deepEqual(buildJourney(cur, null).learners.map(l => l.id), [3, 1, 2]);
});

test("journey: weekly attended is null for weeks nobody has had held yet", () => {
  const cur = jModel(1, START, "Active", [jRow(1, "Phase 1", [90, 10, null, null, null, null, null]), jRow(2, "Phase 1", [0, 90, null, null, null, null, null])]);
  const j = buildJourney(cur, null, { attendedMinMinutes: 20 });
  assert.deepEqual(j.weeklyAttended.slice(0, 3), [1, 1, null]);
  assert.equal(j.learners.find(l => l.id === 1).weeks[1].status, "partial");
  assert.equal(j.learners.find(l => l.id === 2).weeks[0].status, "missed");
  assert.ok(j.weeklyAttended.slice(7).every(v => v === null));
});

test("journey from real models: the week-1 and week-7 Sunday funnel matches the Phase 1 summary", () => {
  const inst = [1, 2, 3, 4, 5, 6, 7].map(w => sunInst(w)).concat([tueInst(1)]);
  const r = [
    ...[1, 2, 3, 4, 5, 6, 7].map(w => onSun(w, 1, 0, 90)),
    onSun(1, 2, 0, 90),
    onTue(1, 4, 0, 60), onSun(7, 4, 0, 90)
  ];
  const m = model({ instances: inst, rows: r, today: "2027-01-30" });
  const j = buildJourney(m, null);
  assert.equal(j.funnel.sundayW1, m.batch.phaseSummary.All.p1.w1Attended);
  assert.equal(j.funnel.sundayW1, 2);
  assert.equal(j.funnel.sundayW7, m.batch.phaseSummary.All.p1.weeklyRetainedFromW1[6]);
  assert.equal(j.funnel.startedW1, 3); // Dev's Tuesday counts for the any-session funnel
});
