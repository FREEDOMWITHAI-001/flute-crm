import { test } from "node:test";
import assert from "node:assert/strict";
import { buildBatchModel, unionIntervals, sessionType, phase1Attendees, activeLearners, batchCalendar, teachingWeekOf } from "../server/model.js";
import { resolveIdentity, buildLearnerIndex, suggestLearners, normPhone, regionFor } from "../server/match.js";

// 6 Dec 2026 is a Sunday. Learning P1 at 19:00 IST = 13:30Z; practice at 19:30 IST = 14:00Z.
const at = (date, hhmmZ) => `${date}T${hhmmZ}:00Z`;
const batch = { id: 1, name: "Batch starting 6 Dec 2026", startDate: "2026-12-06" };
const meetings = [
  { id: 10, slot: "learning_p1", zoomAccount: "zoom1", meetingId: "111", startTime: "19:00", durationMin: 90 },
  { id: 11, slot: "practice_p1", zoomAccount: "zoom1", meetingId: "222", startTime: "19:30", durationMin: 60 },
  { id: 12, slot: "learning_p2", zoomAccount: "zoom2", meetingId: "333", startTime: "21:00", durationMin: 90 }
];
const learners = [
  { id: 1, name: "Asha Rao", email: "asha@example.com", phone: "+91 98200 00001", country: "India", status: "paid" },
  { id: 2, name: "Bala Iyer", email: "bala@example.com", phone: "98200 00002", country: "India", status: "paid" },
  { id: 3, name: "Chitra Nair", email: "chitra@example.com", phone: "+1 415 555 0103", country: "USA", status: "paid" },
  { id: 4, name: "Dev Kumar", email: "dev@example.com", phone: "+91 98200 00004", country: "India", status: "paid" },
  { id: 5, name: "Esha Paul", email: "esha@example.com", phone: "+91 98200 00005", country: "India", status: "refunded" },
  { id: 6, name: "Farah Khan", email: "farah@example.com", phone: "+91 98200 00006", country: "India", status: "paid" }
];
const instances = [
  { uuid: "w1sun", batchMeetingId: 10, startTime: at("2026-12-06", "13:30"), endTime: at("2026-12-06", "15:00") },
  { uuid: "w1tue", batchMeetingId: 11, startTime: at("2026-12-08", "14:00"), endTime: at("2026-12-08", "15:00") },
  { uuid: "w2sun", batchMeetingId: 10, startTime: at("2026-12-13", "13:30"), endTime: at("2026-12-13", "15:00") },
  { uuid: "w3sun", batchMeetingId: 10, startTime: at("2026-12-20", "13:30"), endTime: at("2026-12-20", "15:00") },
  { uuid: "p2w1", batchMeetingId: 12, startTime: at("2026-12-06", "15:30"), endTime: at("2026-12-06", "17:00") },
  { uuid: "old", batchMeetingId: 10, startTime: at("2026-11-29", "13:30"), endTime: at("2026-11-29", "15:00") } // before the batch
];
const row = (uuid, name, email, from, to, registrantId) => ({ instanceUuid: uuid, name, email, registrantId, joinTime: from, leaveTime: to });
const rows = [
  // Week 1 Sunday: Asha full, Bala via registrant phone (no email in Zoom), Chitra 10 min only, Esha (refunded) full
  row("w1sun", "Asha Rao", "asha@example.com", at("2026-12-06", "13:30"), at("2026-12-06", "14:00")),
  row("w1sun", "Asha iPad", "asha@example.com", at("2026-12-06", "13:50"), at("2026-12-06", "14:40")), // second device overlaps
  row("w1sun", "Bala", "", at("2026-12-06", "13:45"), at("2026-12-06", "15:00"), "regB"),
  row("w1sun", "Chitra", "chitra@example.com", at("2026-12-06", "13:30"), at("2026-12-06", "13:40")),
  row("w1sun", "Esha", "esha@example.com", at("2026-12-06", "13:30"), at("2026-12-06", "15:00")),
  row("w1sun", "Ravi's iPhone", "", at("2026-12-06", "13:35"), at("2026-12-06", "14:30")),
  row("w1sun", "Host Mentor", "mentor@fg.com", at("2026-12-06", "13:25"), at("2026-12-06", "15:00")),
  // Tuesday practice
  row("w1tue", "Asha Rao", "asha@example.com", at("2026-12-08", "14:00"), at("2026-12-08", "14:45")),
  // Week 2 Sunday: Asha, Dev (first time → late joiner), Ravi again
  row("w2sun", "Asha Rao", "asha@example.com", at("2026-12-13", "13:30"), at("2026-12-13", "15:00")),
  row("w2sun", "Dev K", "dev@example.com", at("2026-12-13", "13:30"), at("2026-12-13", "14:30")),
  row("w2sun", "Ravi's iPhone", "", at("2026-12-13", "13:30"), at("2026-12-13", "14:00")),
  // Week 3 Sunday: Asha only
  row("w3sun", "Asha Rao", "asha@example.com", at("2026-12-20", "13:30"), at("2026-12-20", "15:00")),
  // Phase 2 week 1 (= week 8): Farah
  row("p2w1", "Farah", "farah@example.com", at("2026-12-06", "15:30"), at("2026-12-06", "17:00")),
  // Outside the batch window: must be ignored
  row("old", "Asha Rao", "asha@example.com", at("2026-11-29", "13:30"), at("2026-11-29", "15:00"))
];
const registrants = [
  { meetingId: "111", registrantId: "regA", email: "asha@example.com", firstName: "Asha", lastName: "Rao", phone: "" },
  { meetingId: "111", registrantId: "regB", email: "bala.other@gmail.com", firstName: "Bala", lastName: "", phone: "+91 98200 00002" },
  { meetingId: "111", registrantId: "regC", email: "chitra@example.com", firstName: "Chitra", lastName: "Nair", phone: "" },
  { meetingId: "111", registrantId: "regD", email: "dev@example.com", firstName: "Dev", lastName: "", phone: "" },
  { meetingId: "111", registrantId: "regG", email: "ghost@example.com", firstName: "Ghost", lastName: "", phone: "" },
  { meetingId: "333", registrantId: "regF", email: "farah@example.com", firstName: "Farah", lastName: "", phone: "" }
];
const links = new Map([["email:mentor@fg.com", { decision: "not_learner" }]]);

function build(extra = {}) {
  return buildBatchModel({
    batch, meetings, instances, rows, registrants, learners, links, dnc: new Set(["email:bala@example.com"]),
    rules: { attendedMinMinutes: 20 }, today: "2026-12-21", ...extra
  });
}

test("unionIntervals merges overlapping devices and rejoins", () => {
  assert.deepEqual(unionIntervals([[0, 30], [20, 70], [80, 90]]), [[0, 70], [80, 90]]);
  assert.deepEqual(unionIntervals([[10, 5]]), []);
});

test("session types follow the slot and the IST weekday", () => {
  assert.equal(sessionType("learning_p1", "2026-12-06"), "Sunday Learning");
  assert.equal(sessionType("practice_p1", "2026-12-08"), "Tuesday Practice");
  assert.equal(sessionType("practice_p2", "2026-12-10"), "Thursday Q&A");
  assert.equal(sessionType("practice_p2", "2026-12-09"), "Extra Practice");
});

test("phone normalisation and region", () => {
  assert.equal(normPhone("098200 00002"), "919820000002");
  assert.equal(normPhone("+1 (415) 555-0103"), "14155550103");
  assert.equal(regionFor({ phone: "9820000002" }), "India");
  assert.equal(regionFor({ phone: "+44 7700 900412" }), "Overseas");
  assert.equal(regionFor({ country: "India" }), "India");
});

test("identity resolution: email, then registrant phone, manual link, exclusion", () => {
  const index = buildLearnerIndex(learners);
  assert.equal(resolveIdentity({ name: "x", email: "ASHA@example.com" }, index, new Map()).learnerId, 1);
  assert.equal(resolveIdentity({ name: "Bala", email: "", phone: "+91 98200 00002" }, index, new Map()).via, "phone");
  const manual = new Map([["name:ravi s iphone", { decision: "match", learnerId: 6 }]]);
  assert.equal(resolveIdentity({ name: "Ravi's iPhone" }, index, manual).learnerId, 6);
  assert.equal(resolveIdentity({ name: "Host", email: "mentor@fg.com" }, index, links).excluded, true);
});

test("sessions: week labels, expected sessions, out-of-window instances ignored", () => {
  const m = build();
  const sun1 = m.sessions.find(s => s.id === "1-learning_p1-2026-12-06");
  assert.equal(sun1.status, "Synced");
  assert.equal(sun1.week, 1);
  assert.equal(sun1.startTime, "19:00");
  assert.equal(sun1.durationMin, 90);
  assert.equal(m.sessions.some(s => s.date === "2026-11-29"), false);
  const p2 = m.sessions.find(s => s.id === "1-learning_p2-2026-12-06");
  assert.equal(p2.weekLabel, 8);
  const future = m.sessions.find(s => s.id === "1-learning_p1-2027-01-03");
  assert.equal(future.status, "Upcoming");
  const thu = m.sessions.find(s => s.id === "1-practice_p1-2026-12-10");
  assert.equal(thu.status, "Awaiting data");
  assert.equal(thu.type, "Thursday Q&A");
});

test("session metrics: union of devices, 20-minute rule, excluded host, registrants", () => {
  const d = build().sessionDetail.get("1-learning_p1-2026-12-06");
  const asha = d.participants.find(p => p.learnerId === 1);
  assert.equal(asha.totalMinutes, 70); // 0–30 and 20–70 overlap → 70 min, not 80
  assert.equal(asha.rejoins, 1);
  assert.equal(d.participants.some(p => p.zoomEmail === "mentor@fg.com"), false);
  assert.equal(d.joined, 5); // Asha, Bala, Chitra, Esha, Ravi
  assert.equal(d.attended, 4); // Chitra only 10 min
  assert.equal(d.registered, 5); // ghost registered too
  assert.equal(d.participants.find(p => p.learnerId === 2).firstJoinOffset, 15);
  assert.equal(d.pctLate, 20); // Bala joined at +15 of 5 joined
  assert.equal(d.peakConcurrent, 4); // Chitra leaves at +10 before Bala arrives at +15
});

test("learner statuses: active, late joiner, refunded, inactive, missed twice", () => {
  const m = build();
  const byId = id => m.learners.find(l => l.id === id && l.phase === "Phase 1");
  assert.equal(byId(1).status, "active");
  assert.equal(byId(1).weeksAttended, 3);
  assert.equal(byId(1).isRegular, true); // 70, 90, 90 minutes
  assert.equal(byId(4).status, "late_joiner");
  assert.equal(byId(4).firstAttendedWeek, 2);
  assert.equal(byId(5).status, "refunded");
  assert.equal(byId(3).status, "inactive"); // registered, only 10 min once
  assert.equal(byId(2).isMissedTwice, true); // attended week 1, missed weeks 2 and 3
  assert.equal(byId(2).status, "at_risk");
  assert.equal(byId(2).doNotContact, true);
  assert.equal(m.learners.find(l => l.id === 6).phase, "Phase 2");
  assert.equal(m.learners.find(l => l.id === 6).weeks[0].label, 8);
});

test("a short week-1 visit is not a late joiner, even if 20+ minutes only comes in week 2", () => {
  // Chitra: 10 min in week 1 (already in the data), then a full week 2
  const extra = [row("w2sun", "Chitra", "chitra@example.com", at("2026-12-13", "13:30"), at("2026-12-13", "14:30"))];
  const m = build({ rows: [...rows, ...extra] });
  const chitra = m.learners.find(l => l.id === 3 && l.phase === "Phase 1");
  assert.equal(chitra.firstJoinedWeek, 1);
  assert.equal(chitra.firstAttendedWeek, 2);
  assert.notEqual(chitra.status, "late_joiner");
});

test("moved: a late joiner who shows up in the next batch's phase 1", () => {
  const m = build({ nextBatchPhase1People: new Set(["learner:4"]) });
  assert.equal(m.learners.find(l => l.id === 4).status, "moved");
});

test("phase summary: weekly counts, new vs returning, regions, rates", () => {
  const p1 = build().batch.phaseSummary.All.p1;
  // Counts are paid learners only (not refunded Esha, not unmatched Ravi / the host); unmatched reported separately
  assert.deepEqual(p1.weeklySundayAttended, [2, 2, 1, null, null, null, null]);
  assert.deepEqual(p1.weeklySundayUnmatched.slice(0, 3), [1, 1, 0]);
  assert.deepEqual(p1.weeklyNewVsReturning.map(w => [w.newCount, w.returningCount]), [[2, 0], [1, 1], [0, 1]]);
  assert.equal(p1.w1Attended, 2);
  assert.equal(p1.denominator, p1.paid); // one denominator: paid learners in the phase
  assert.equal(p1.currentWeek, 3);
  assert.equal(p1.registered, 5);
  assert.equal(p1.sessionTypeRates.sunday[0], Math.round((2 / p1.paid) * 100));
  assert.ok(p1.sessionTypeRates.sunday.every(v => v == null || v <= 100));
  assert.equal(p1.lateJoiners, 1);
  const overseas = build().batch.phaseSummary.Overseas.p1;
  assert.deepEqual(overseas.weeklySundayAttended.slice(0, 3), [0, 0, 0]); // Chitra (US) never reached 20 min
  assert.equal(build().batch.phaseSummary.All.p2.weekOffset, 7);
});

test("lists: missed twice, diamond, not paid, DNC exclusion", () => {
  const { lists } = build();
  assert.deepEqual(lists.missedTwice.map(r => r.id), []); // Bala is the only one and is do-not-contact
  assert.equal(lists.dncExcludedCount, 1);
  assert.deepEqual(lists.diamondShowcase.map(r => r.id), [1]);
  assert.deepEqual(lists.lateJoiners.map(r => r.id), [4]);
  assert.equal(lists.notPaid.length, 1);
  assert.equal(lists.notPaid[0].zoomName, "Ravi's iPhone");
  assert.equal(lists.notPaid[0].sessionsSeen, 2);
});

test("helpers: phase1 attendees and active learners", () => {
  const m = build();
  assert.ok(phase1Attendees(m).has("learner:1"));
  assert.ok(!phase1Attendees(m).has("learner:3"));
  const active = activeLearners([m], { today: "2026-12-21", rules: { activeWindowDays: 7 } });
  assert.deepEqual(active.map(r => r.id).sort(), [1]); // only Asha attended in the last 7 days
});

test("review suggestions rank the closest name first", () => {
  const s = suggestLearners({ name: "Asha (Mobile)", email: "" }, learners);
  assert.equal(s[0].learnerId, 1);
  assert.equal(suggestLearners({ name: "Guest 23", email: "" }, learners).length, 0);
});

test("review suggestions: a name alone stays at 70 or below, email evidence ranks higher, same-name ties are flagged", () => {
  const ls = [
    { id: 11, name: "Tushar More", email: "tm.music@x.com", phone: "" },
    { id: 12, name: "Tushar More", email: "tushar.more88@y.com", phone: "" },
    { id: 13, name: "Tushar Patil", email: "", phone: "" }
  ];
  const byName = suggestLearners({ name: "Tushar More", email: "" }, ls);
  assert.ok(byName.every(x => x.confidence <= 70));
  assert.equal(byName[0].sameName, 2);
  assert.match(byName[0].reason, /2 learners have this name/);
  const withEmail = suggestLearners({ name: "Tushar More", email: "tushar.more88@gmail.com" }, ls);
  assert.equal(withEmail[0].learnerId, 12);
  assert.ok(withEmail[0].confidence > 90);
  assert.ok(!withEmail[0].sameName);
});

test("late is measured from the scheduled class time; a host test-start doesn't shift the session", () => {
  // Class at 19:00 IST (13:30Z). Host test-starts 18:30 for 1 minute, then opens the room at 18:45 (13:15Z).
  const inst = [
    { uuid: "test", batchMeetingId: 10, startTime: at("2026-12-06", "13:00"), endTime: at("2026-12-06", "13:01") },
    { uuid: "real", batchMeetingId: 10, startTime: at("2026-12-06", "13:15"), endTime: at("2026-12-06", "15:00") }
  ];
  const r = [
    row("real", "Asha Rao", "asha@example.com", at("2026-12-06", "13:35"), at("2026-12-06", "15:00")), // 5 min after class start
    row("real", "Dev K", "dev@example.com", at("2026-12-06", "14:00"), at("2026-12-06", "15:00"))      // 30 min after class start
  ];
  const m = build({ instances: inst, rows: r, rules: { lateThresholdMinutes: 20 } });
  const s = m.sessions.find(x => x.date === "2026-12-06" && x.slot === "learning_p1");
  assert.equal(s.startTime, "18:45");           // the 1-minute test start is ignored
  assert.equal(s.classStartOffset, 15);         // class starts 15 min after the room opened
  const d = m.sessionDetail.get(s.id).participants;
  assert.equal(d.find(p => p.zoomEmail === "asha@example.com").late, false);
  assert.equal(d.find(p => p.zoomEmail === "dev@example.com").late, true);
  assert.equal(s.pctLate, 50);
});

test("a room left open after class doesn't stretch the session (Thursday Q&A 'ending' 15 hours later)", () => {
  // Thu 10 Dec Q&A: room opens 13:55Z, class done ~15:00Z, but Zoom says the meeting ended 05:45Z next day
  const inst = [{ uuid: "qa", batchMeetingId: 11, startTime: at("2026-12-10", "13:55"), endTime: at("2026-12-11", "05:45") }];
  const r = [
    row("qa", "Asha Rao", "asha@example.com", at("2026-12-10", "14:00"), at("2026-12-10", "15:00")),
    row("qa", "Dev K", "dev@example.com", at("2026-12-10", "14:05"), at("2026-12-10", "15:10"))
  ];
  const m = build({ instances: inst, rows: r });
  const s = m.sessions.find(x => x.date === "2026-12-10" && x.slot === "practice_p1");
  assert.equal(s.durationMin, 75);  // ends when the last person left (15:10), not 15 hours later
  assert.equal(s.endCapped, true);
  // someone who never leaves the open room is counted only up to scheduled length + 90 min
  const m2 = build({ instances: inst, rows: [row("qa", "Asha Rao", "asha@example.com", at("2026-12-10", "14:00"), at("2026-12-11", "05:40"))] });
  const s2 = m2.sessions.find(x => x.date === "2026-12-10" && x.slot === "practice_p1");
  assert.ok(s2.durationMin <= 180);
  assert.ok(m2.sessionDetail.get(s2.id).participants[0].totalMinutes <= 180);
});

test("one Zoom link used for Sunday and Tue/Thu classes is flagged as shared; separate links are not", () => {
  const own = build().sessions.find(x => x.joined != null && x.slot === "practice_p1");
  assert.equal(own.sharedLinkTypes, null);
  const sharedMeetings = meetings.map(m => m.slot === "practice_p1" ? { ...m, meetingId: meetings.find(x => x.slot === "learning_p1").meetingId } : m);
  const m = build({ meetings: sharedMeetings });
  const tue = m.sessions.find(x => x.joined != null && x.type === "Tuesday Practice" && x.phase === "Phase 1");
  assert.ok(tue.sharedLinkTypes.includes("Sunday Learning") && tue.sharedLinkTypes.includes("Tuesday Practice"));
  assert.deepEqual(m.sessionDetail.get(tue.id).sharedLinkTypes, tue.sharedLinkTypes);
});

test("no double counting: one phase per person, and a no-email second device merges into its owner", () => {
  const extra = [
    // Asha (Phase 1) also sits in the Phase 2 Sunday for 30 min — she must stay Phase 1 only
    row("p2w1", "Asha Rao", "asha@example.com", at("2026-12-06", "15:30"), at("2026-12-06", "16:00")),
    // Asha's tablet joins week 1 with no email under the same full name — same person, not a new one
    row("w1sun", "Asha Rao", "", at("2026-12-06", "13:40"), at("2026-12-06", "14:50"))
  ];
  const m = build({ rows: [...rows, ...extra] });
  const asha = m.learners.filter(l => l.id === 1);
  assert.deepEqual(asha.map(l => l.phase), ["Phase 1"]);                       // never in both phases
  const p1 = m.batch.phaseSummary.All.p1, p2 = m.batch.phaseSummary.All.p2;
  const ids = ph => new Set(m.learners.filter(l => l.phase === ph && l.status !== "refunded").map(l => l.id));
  assert.equal([...ids("Phase 1")].filter(id => ids("Phase 2").has(id)).length, 0);
  assert.equal(p1.paid + p2.paid, new Set([...ids("Phase 1"), ...ids("Phase 2")]).size); // "All" total = unique people
  const w1 = m.sessions.find(s => s.date === "2026-12-06" && s.slot === "learning_p1");
  const people = m.sessionDetail.get(w1.id).participants;
  assert.equal(people.filter(p => p.learnerId === 1).length, 1);               // tablet merged into Asha
  assert.equal(people.filter(p => /asha/i.test(p.zoomName) && p.learnerId == null).length, 0);
  const p2w1 = m.sessions.find(s => s.date === "2026-12-06" && s.slot === "learning_p2");
  assert.equal(p2w1.otherPhaseAttended, 1);                                    // Asha shows as a visitor there
});

test("retention = week-1 learners still attending; never above 100% even when late joiners arrive", () => {
  const p1 = build().batch.phaseSummary.All.p1;
  // W1: Asha, Bala · W2: Asha, Dev (late joiner) · W3: Asha → 2 of 2, 1 of 2, 1 of 2 still coming
  assert.deepEqual(p1.weeklyRetainedFromW1.slice(0, 3), [2, 1, 1]);
  for (const v of p1.weeklyRetainedFromW1) assert.ok(v == null || v <= p1.w1Attended);
});

test("20-minute rule is exact: 19m 40s is not attended, 20m 00s is", () => {
  const r = [
    row("w1sun", "Asha Rao", "asha@example.com", "2026-12-06T13:30:00Z", "2026-12-06T13:49:40Z"), // 19m 40s
    row("w1sun", "Dev K", "dev@example.com", "2026-12-06T13:30:00Z", "2026-12-06T13:50:00Z")       // 20m 00s
  ];
  const m = build({ rows: r, rules: { attendedMinMinutes: 20 } });
  const s = m.sessions.find(x => x.date === "2026-12-06" && x.slot === "learning_p1");
  const d = m.sessionDetail.get(s.id).participants;
  assert.equal(d.find(p => p.zoomEmail === "asha@example.com").totalMinutes, 19);
  assert.equal(d.find(p => p.zoomEmail === "dev@example.com").totalMinutes, 20);
  assert.equal(s.attended, 1);
});

test("break weeks: 7 teaching Sundays skip the break, window stretches, make-up counts to the week before", () => {
  const cal = batchCalendar({ startDate: "2026-12-06", breakWeeks: ["2026-12-20"] });
  assert.deepEqual(cal.sundays, ["2026-12-06", "2026-12-13", "2026-12-27", "2027-01-03", "2027-01-10", "2027-01-17", "2027-01-24"]);
  assert.equal(cal.lastDay, "2027-01-30");
  assert.equal(teachingWeekOf(cal, "2026-12-22"), 2);   // Tue in the break week → make-up for week 2
  assert.equal(teachingWeekOf(cal, "2026-12-27"), 3);
  assert.equal(teachingWeekOf(cal, "2027-01-28"), 7);   // still inside the stretched window
  assert.equal(teachingWeekOf(cal, "2027-01-31"), null);

  const b = { ...batch, breakWeeks: ["2026-12-20"] };
  const inst = [
    ...instances,
    { uuid: "w3late", batchMeetingId: 10, startTime: at("2026-12-27", "13:30"), endTime: at("2026-12-27", "15:00") },
    { uuid: "makeup", batchMeetingId: 11, startTime: at("2026-12-22", "14:00"), endTime: at("2026-12-22", "15:00") }
  ];
  const m = build({ batch: b, instances: inst, today: "2026-12-28" });
  const s20 = m.sessions.find(s => s.date === "2026-12-20" && s.slot === "learning_p1");
  assert.equal(s20.week, 2); // the fixture's 20 Dec Sunday falls in the break → counted as a week-2 make-up
  const sun27 = m.sessions.find(s => s.date === "2026-12-27" && s.slot === "learning_p1");
  assert.equal(sun27.week, 3);
  const tue22 = m.sessions.find(s => s.date === "2026-12-22" && s.slot === "practice_p1");
  assert.equal(tue22.week, 2);
  // no phantom "missing" week-3 Sunday on the break date; 7 teaching weeks still exist
  assert.equal(new Set(m.sessions.filter(s => s.slot === "learning_p1").map(s => s.week)).size, 7);
  assert.equal(m.batch.endDate, "2027-01-30");
  assert.deepEqual(m.batch.breakWeeks, ["2026-12-20"]);
});

test("addClock: start time + minutes on the IST clock", async () => {
  const { addClock } = await import("../server/time.js");
  assert.equal(addClock("19:00", 75), "20:15");
  assert.equal(addClock("23:30", 45), "00:15");
  assert.equal(addClock(null, 10), null);
});

test("left the class early (review 2 Dec): left in the latest week and didn't rejoin; the last minutes and a rejoin don't count", () => {
  const more = [
    row("w3sun", "Dev K", "dev@example.com", at("2026-12-20", "13:30"), at("2026-12-20", "14:15")), // left 45 min in, 45 before the end
    row("w3sun", "Chitra", "chitra@example.com", at("2026-12-20", "13:30"), at("2026-12-20", "14:00")),
    row("w3sun", "Chitra", "chitra@example.com", at("2026-12-20", "14:20"), at("2026-12-20", "15:00")), // came back
    row("w3sun", "Farah", "farah@example.com", at("2026-12-20", "13:30"), at("2026-12-20", "14:50")) // Phase 2 person in a Phase 1 class: not her flute
  ];
  const m = build({ rows: [...rows, ...more], rules: { dropOffMinutes: 30 } });
  const byName = Object.fromEntries(m.learners.filter(r => r.phase === "Phase 1").map(r => [r.name, r]));
  const dev = byName["Dev Kumar"].leftClassEarly;
  assert.deepEqual({ ...dev }, { type: "Sunday Learning", date: "2026-12-20", week: 3, startTime: "19:00", leftAt: "19:45", endsAt: "20:30", stayedMinutes: 45, minutesBeforeEnd: 45, timesLeft: 1 });
  assert.equal(byName["Chitra Nair"].leftClassEarly, null, "rejoined and stayed to the end");
  assert.equal(byName["Asha Rao"].leftClassEarly, null, "stayed to the end");
  assert.deepEqual(m.lists.leftEarly.map(r => r.name), ["Dev Kumar"]);
  // Leaving later than dropOffMinutes before the end doesn't count (left 20 min early, the rule is 30)
  const late = build({ rows: [...rows, row("w3sun", "Dev K", "dev@example.com", at("2026-12-20", "13:30"), at("2026-12-20", "14:40"))], rules: { dropOffMinutes: 30 } });
  assert.equal(late.learners.find(r => r.name === "Dev Kumar" && r.phase === "Phase 1").leftClassEarly, null);
});
