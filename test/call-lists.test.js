import { test } from "node:test";
import assert from "node:assert/strict";
import { callGroupFor, weekCame, DEFAULT_RULES, CALL_LISTS } from "../server/model.js";

const row = o => ({ phase: "Phase 1", weeksAttended: 3, attendedLastWeek: true, attendedWeekBefore: true, bestWeekStreak: 3, paidAfterStart: false, isRegular: false, ...o });

test("call lists: eight lists in calling order (3 split into 3a / 3b on 8 Dec), each with when to call and what to ask", () => {
  assert.deepEqual(CALL_LISTS.map(l => l.key), ["just_slipped", "slipping", "never_started", "came_before", "dropped_class", "early_drop", "paid_after_start", "steady"]);
  for (const l of CALL_LISTS) assert.ok(l.label && l.when && l.ask, l.key);
});

test("call lists: one list per learner, by the rules in the 1 Dec review", () => {
  // Came the week before, missed the latest week
  assert.equal(callGroupFor(row({ attendedLastWeek: false, attendedWeekBefore: true, weeksAttended: 1 })), "just_slipped");
  // Came 3+ weeks, missed the last 2
  assert.equal(callGroupFor(row({ attendedLastWeek: false, attendedWeekBefore: false, weeksAttended: 4 })), "slipping");
  // Came 1–2 weeks, then missed 2+
  assert.equal(callGroupFor(row({ attendedLastWeek: false, attendedWeekBefore: false, weeksAttended: 2 })), "early_drop");
  // Never came 20+ min
  assert.equal(callGroupFor(row({ weeksAttended: 0, attendedLastWeek: false, attendedWeekBefore: false })), "never_started");
  // Paid after the start with 0–1 weeks: move to the next batch (wins over "never started")
  assert.equal(callGroupFor(row({ weeksAttended: 0, attendedLastWeek: false, paidAfterStart: true })), "paid_after_start");
  assert.equal(callGroupFor(row({ weeksAttended: 2, attendedLastWeek: false, attendedWeekBefore: false, paidAfterStart: true })), "early_drop");
  // Regular and still coming: the Showcase / next-level list
  assert.equal(callGroupFor(row({ isRegular: true })), "steady");
  // Coming fine and not regular: no call
  assert.equal(callGroupFor(row({})), null);
});

test("call lists (2 Dec): list 3 = dropped off from a class in the latest week; paid late and never came are decided first", () => {
  const left = { type: "Sunday Learning", date: "2026-12-20", week: 3, leftAt: "19:45", minutesBeforeEnd: 45, stayedMinutes: 45 };
  assert.equal(callGroupFor(row({ leftClassEarly: left })), "dropped_class", "a regular who left in the middle");
  assert.equal(callGroupFor(row({ leftClassEarly: left, attendedLastWeek: false, attendedWeekBefore: true })), "dropped_class", "left before 20 min: still dropped off");
  assert.equal(callGroupFor(row({ leftClassEarly: left, weeksAttended: 0, attendedLastWeek: false })), "never_started");
  assert.equal(callGroupFor(row({ leftClassEarly: left, weeksAttended: 0, attendedLastWeek: false, paidAfterStart: true })), "paid_after_start");
  // the Side weeks 12–14 rule is gone: a Side learner who missed is on the usual lists
  assert.equal(callGroupFor(row({ phase: "Phase 2", attendedLastWeek: false, attendedWeekBefore: true, bestWeekStreak: 4, weeksAttended: 5 }), { sideWeekNow: 6 }), "just_slipped");
});

test("weekCame: the rule's minutes in any counted session, never for upcoming or not-in-group weeks", () => {
  assert.equal(DEFAULT_RULES.attendedMinMinutes, 1, "came = 1+ minute (audit 7 Dec)");
  const r = { ...DEFAULT_RULES, attendedMinMinutes: 20 };
  assert.equal(weekCame({ status: "missed", sun: 0, tue: 25, thu: 0 }, r), true);
  assert.equal(weekCame({ status: "partial", sun: 19, tue: 0, thu: 0 }, r), false);
  assert.equal(weekCame({ status: "upcoming", sun: null }, r), false);
  assert.equal(weekCame({ status: "none", sun: 90 }, r), false);
  assert.equal(weekCame({ status: "attended", sun: 25, tue: 0, thu: 0 }, { ...r, attendedSessionTypes: ["Tuesday Practice"] }), false);
});
