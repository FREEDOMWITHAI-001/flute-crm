// Side Flute view (buildSideJourney): this batch's Phase 2 people with all 14 weeks —
// weeks 1–7 from their Straight Flute in the previous batch, weeks 8–14 from this batch.
import { test } from "node:test";
import assert from "node:assert/strict";
import { buildSideJourney } from "../server/model.js";

const wk = (week, sun, status = "attended") => ({ week, sun, tue: 0, thu: 0, status });
const weeks = (mins, upcomingFrom = 99) => mins.map((m, i) => (i + 1 >= upcomingFrom ? wk(i + 1, null, "upcoming") : wk(i + 1, m, m >= 20 ? "attended" : m > 0 ? "partial" : "missed")));
const person = (id, name, phase, ws, extra = {}) => ({ id, name, email: `${id}@x.com`, phone: "", region: "India", doNotContact: false, phase, status: "active", weeks: ws, ...extra });
const batch = (id, startDate, endDate, status = "Active") => ({ id, name: `B${id}`, startDate, endDate, status, breakWeeks: [] });

const prev = {
  batch: batch(1, "2026-08-23", "2026-10-10", "Completed"),
  learners: [
    person(10, "Did Straight", "Phase 1", weeks([60, 60, 60, 60, 60, 60, 60])),
    person(11, "Skipped Straight", "Phase 1", weeks([0, 0, 5, 0, 0, 0, 0])),
    person(12, "Stopped after Straight", "Phase 1", weeks([60, 60, 0, 0, 0, 0, 0]))
  ]
};
const cur = {
  batch: batch(2, "2026-10-11", "2026-12-05"),
  learners: [
    person(10, "Did Straight", "Phase 2", weeks([60, 60, 0, 30, 0, 0, 0], 6)),
    person(11, "Skipped Straight", "Phase 2", weeks([45, 0, 0, 0, 0, 0, 0], 6)),
    person(13, "Joined at Side", "Phase 2", weeks([30, 30, 30, 0, 0, 0, 0], 6)),
    person(14, "Refunded", "Phase 2", weeks([60, 60, 60, 60, 60, 0, 0], 6), { status: "refunded" }),
    person(20, "Straight now", "Phase 1", weeks([60, 60, 60, 60, 60, 0, 0], 6))
  ]
};
const j = buildSideJourney(prev, cur, { attendedMinMinutes: 20 });
const byId = id => j.learners.find(l => l.id === id);

test("side: only this batch's Phase 2 people, refunded left out", () => {
  assert.deepEqual(j.learners.map(l => l.id).sort(), [10, 11, 13]);
  assert.equal(j.funnel.learners, 3);
});

test("side: every person has 14 weeks; weeks 1–7 come from the previous batch, 8–14 from this one", () => {
  for (const l of j.learners) assert.equal(l.weeks.length, 14);
  assert.deepEqual(byId(10).weeks.slice(0, 7).map(w => w.status), Array(7).fill("attended"));
  assert.deepEqual(byId(10).weeks.slice(7, 12).map(w => w.status), ["attended", "attended", "missed", "attended", "missed"]);
  assert.deepEqual(byId(10).weeks.map(w => w.label), Array.from({ length: 14 }, (_, i) => i + 1));
  assert.ok(byId(10).weeks.slice(12).every(w => w.status === "upcoming"));
});

test("side: someone who wasn't in the previous batch has weeks 1–7 as 'none' (not in that group)", () => {
  assert.deepEqual(byId(13).weeks.slice(0, 7).map(w => w.status), Array(7).fill("none"));
  assert.equal(byId(13).weeksHeld, 5); // only the 5 held Side weeks count as held for them
});

test("side: stage says whether they did the Straight weeks first", () => {
  assert.equal(byId(10).stage, "Came to Straight weeks");
  assert.equal(byId(11).stage, "Missed Straight weeks"); // in the group, but never 20+ min
  assert.equal(byId(13).stage, "New at Side Flute");
  assert.deepEqual(j.stages, { "Came to Straight weeks": 1, "Missed Straight weeks": 1, "New at Side Flute": 1 });
  assert.equal(j.funnel.cameToStraight, 1);
});

test("side: a 5-minute week is partial, not attended", () => {
  assert.equal(byId(11).weeks[2].status, "partial");
});

test("side: weekly counts per week, null where nothing was held yet", () => {
  assert.deepEqual(j.weeklyAttended.slice(0, 7), [1, 1, 1, 1, 1, 1, 1]);
  assert.deepEqual(j.weeklyAttended.slice(7, 12), [3, 2, 1, 1, 0]);
  assert.deepEqual(j.weeklyAttended.slice(12), [null, null]);
  assert.equal(j.funnel.startedSide, 3); // came in week 8
  assert.equal(j.funnel.latestSideWeek, 12);
  assert.equal(j.funnel.latestSideAttended, 0);
});

test("side: week dates are the previous batch's 7 Sundays, then this batch's 7", () => {
  assert.equal(j.weekDates.length, 14);
  assert.equal(j.weekDates[0], "2026-08-23");
  assert.equal(j.weekDates[7], "2026-10-11");
  assert.equal(j.cohort.prevBatchId, 1);
  assert.equal(j.cohort.batchId, 2);
});

test("side: with no previous batch, weeks 1–7 are 'none' for everyone and dates are blank", () => {
  const solo = buildSideJourney(null, cur, { attendedMinMinutes: 20 });
  assert.equal(solo.learners.length, 3);
  assert.ok(solo.learners.every(l => l.weeks.slice(0, 7).every(w => w.status === "none")));
  assert.ok(solo.learners.every(l => l.stage === "New at Side Flute"));
  assert.deepEqual(solo.weeklyAttended.slice(0, 7), Array(7).fill(null));
  assert.equal(solo.weekDates[0], null);
});

test("side: custom rules (only Sunday counts, 45-minute minimum) change who attended", () => {
  const strict = buildSideJourney(prev, cur, { attendedMinMinutes: 45, attendedSessionTypes: ["Sunday Learning"] });
  const s13 = strict.learners.find(l => l.id === 13);
  assert.equal(s13.weeks[7].status, "partial"); // 30 min < 45
  assert.equal(strict.learners.find(l => l.id === 11).weeks[7].status, "attended"); // 45 min
});
