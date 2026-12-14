import { test } from "node:test";
import assert from "node:assert/strict";
import { weekStats, combos, countWeeks, heldIdxs, retentionWeeks, STRAIGHT_IDXS, SIDE_IDXS } from "../server/overlap.js";

// Journey-shaped learners: 14 weeks, labels 1..14. `came` = week numbers attended, `partial` = came under 20 min.
// Weeks after `heldUpTo` are "upcoming" for everyone.
function person(id, came, { heldUpTo = 14, partial = [], status } = {}) {
  return {
    id, name: `P${id}`, ...(status ? { status } : {}),
    weeks: Array.from({ length: 14 }, (_, i) => {
      const w = i + 1;
      return { label: w, status: w > heldUpTo ? "upcoming" : came.includes(w) ? "attended" : partial.includes(w) ? "partial" : "missed" };
    })
  };
}

// Weeks 1–3 held. A: 1,2,3 · B: 1,3 · C: 2,3 · D: 1 · E: never (partial in 2) · F: 3 only
const group = (heldUpTo = 3) => [
  person(1, [1, 2, 3], { heldUpTo }),
  person(2, [1, 3], { heldUpTo }),
  person(3, [2, 3], { heldUpTo }),
  person(4, [1], { heldUpTo }),
  person(5, [], { heldUpTo, partial: [2] }),
  person(6, [3], { heldUpTo })
];

test("heldIdxs: only weeks someone has a non-upcoming entry for", () => {
  assert.deepEqual(heldIdxs(group(), STRAIGHT_IDXS), [0, 1, 2]);
  assert.deepEqual(heldIdxs(group(), SIDE_IDXS), []);
  assert.deepEqual(heldIdxs([], STRAIGHT_IDXS), []);
});

test("weekStats: attended, new, returning, cumulative unique, all so far", () => {
  const s = weekStats(group(), STRAIGHT_IDXS);
  assert.equal(s.length, 7);
  const core = w => { const { sun, tue, thu, allThree, ...rest } = w; return rest; };
  assert.deepEqual(core(s[0]), { idx: 0, label: "W1", held: true, attended: 3, newThisWeek: 3, returning: 0, cumulativeUnique: 3, allSoFar: 3 });
  assert.deepEqual(core(s[1]), { idx: 1, label: "W2", held: true, attended: 2, newThisWeek: 1, returning: 1, cumulativeUnique: 4, allSoFar: 1 });
  assert.deepEqual(core(s[2]), { idx: 2, label: "W3", held: true, attended: 4, newThisWeek: 1, returning: 3, cumulativeUnique: 5, allSoFar: 1 });
});

test("weekStats: sun / tue / thu count who came to each class (review 2 Dec); two classes count in both", () => {
  const mk = (id, d) => ({ id, status: "active", weeks: [{ label: 1, status: d ? "attended" : "missed", d }, ...Array.from({ length: 6 }, (_, i) => ({ label: i + 2, status: "upcoming", d: "" }))] });
  const s = weekStats([mk(1, "S"), mk(2, "ST"), mk(3, "H"), mk(4, "")], STRAIGHT_IDXS);
  assert.deepEqual([s[0].sun, s[0].tue, s[0].thu, s[0].attended], [2, 1, 1, 3]);
  assert.equal(s[1].sun, null);
});

test("weekStats: upcoming weeks are not held and have null numbers", () => {
  const s = weekStats(group(), STRAIGHT_IDXS);
  for (const w of s.slice(3)) {
    assert.equal(w.held, false);
    assert.equal(w.attended, null);
    assert.equal(w.newThisWeek, null);
    assert.equal(w.cumulativeUnique, null);
    assert.equal(w.allSoFar, null);
  }
  assert.equal(s[3].label, "W4");
});

test("weekStats: partial (under 20 min) is not attended", () => {
  const s = weekStats([person(1, [], { heldUpTo: 2, partial: [1, 2] })], STRAIGHT_IDXS);
  assert.equal(s[0].attended, 0);
  assert.equal(s[1].cumulativeUnique, 0);
});

test("weekStats: new + returning = attended, cumulative never falls, allSoFar never rises", () => {
  const ls = [person(1, [1, 2, 3, 4, 5, 6, 7]), person(2, [2, 4, 6]), person(3, [7]), person(4, [1, 7]), person(5, [3, 4, 5])];
  const s = weekStats(ls, STRAIGHT_IDXS);
  let cum = 0, all = Infinity;
  for (const w of s) {
    assert.equal(w.newThisWeek + w.returning, w.attended);
    assert.ok(w.cumulativeUnique >= cum);
    assert.ok(w.allSoFar <= all);
    cum = w.cumulativeUnique; all = w.allSoFar;
  }
  assert.equal(s[6].cumulativeUnique, 5);
  assert.equal(s[6].allSoFar, 1);
  assert.equal(s[6].newThisWeek, 1); // P3 first came in week 7
});

test("weekStats: side flute weeks 8–14 use their own run (new = first side week attended)", () => {
  const ls = [person(1, [1, 2, 8, 9, 10], { heldUpTo: 10 }), person(2, [1, 8, 10], { heldUpTo: 10 }), person(3, [1, 2, 3], { heldUpTo: 10 })];
  const s = weekStats(ls, SIDE_IDXS);
  assert.deepEqual(s.slice(0, 3).map(w => [w.label, w.attended, w.newThisWeek, w.returning, w.cumulativeUnique, w.allSoFar]), [
    ["W8", 2, 2, 0, 2, 2],
    ["W9", 1, 0, 1, 2, 1],
    ["W10", 2, 0, 2, 2, 1]
  ]);
  assert.equal(s[3].held, false);
});

test("weekStats: a gap week nobody has data for is skipped by allSoFar", () => {
  // Week 2 never synced for anyone (all upcoming), weeks 1 and 3 held
  const ls = [person(1, [1, 3]), person(2, [1])].map(p => ({ ...p, weeks: p.weeks.map(w => (w.label === 2 || w.label > 3 ? { ...w, status: "upcoming" } : w)) }));
  const s = weekStats(ls, STRAIGHT_IDXS);
  assert.equal(s[1].held, false);
  assert.equal(s[2].allSoFar, 1);
  assert.equal(s[2].returning, 1);
});

test("weekStats: refunded rows are left out", () => {
  const ls = [...group(), person(9, [1, 2, 3], { heldUpTo: 3, status: "refunded" })];
  assert.deepEqual(weekStats(ls, STRAIGHT_IDXS), weekStats(group(), STRAIGHT_IDXS));
  assert.equal(countWeeks(ls, [0], "all").count, 3);
});

test("combos: target week 3 gives every 2+ combination of weeks 1–3", () => {
  const c = combos(group(), STRAIGHT_IDXS, 2);
  assert.deepEqual(c, { "W1+W2": 1, "W1+W3": 2, "W2+W3": 2, "W1+W2+W3": 1 });
});

test("combos: default target is the last held week; week 1 alone has no combos", () => {
  assert.deepEqual(combos(group(), STRAIGHT_IDXS), combos(group(), STRAIGHT_IDXS, 2));
  assert.deepEqual(combos(group(), STRAIGHT_IDXS, 0), {});
  assert.deepEqual(combos(group(), STRAIGHT_IDXS, 1), { "W1+W2": 1 });
});

test("combos: an upcoming target week gives {}", () => {
  assert.deepEqual(combos(group(), STRAIGHT_IDXS, 5), {});
  assert.deepEqual(combos([], STRAIGHT_IDXS), {});
});

test("combos: bounded window of 4 weeks plus the full run", () => {
  const ls = [person(1, [1, 2, 3, 4, 5, 6, 7]), person(2, [4, 5, 6, 7]), person(3, [1, 6, 7])];
  const c = combos(ls, STRAIGHT_IDXS, 6);
  // window W4..W7: C(4,2)+C(4,3)+C(4,4) = 11 combos, + the full run W1..W7
  assert.equal(Object.keys(c).length, 12);
  assert.equal(c["W6+W7"], 3);
  assert.equal(c["W4+W5+W6+W7"], 2);
  assert.equal(c["W1+W2+W3+W4+W5+W6+W7"], 1);
  assert.ok(!("W3+W7" in c));
  // keys go from 2-week to longer combos
  const sizes = Object.keys(c).map(k => k.split("+").length);
  assert.deepEqual(sizes, [...sizes].sort((a, b) => a - b));
});

test("combos: the full run is not repeated when it is inside the window", () => {
  const c = combos(group(), STRAIGHT_IDXS, 2);
  assert.equal(Object.keys(c).filter(k => k === "W1+W2+W3").length, 1);
});

test("combos: side flute labels W8..W14", () => {
  const ls = [person(1, [8, 9, 10], { heldUpTo: 10 }), person(2, [8, 10], { heldUpTo: 10 })];
  assert.deepEqual(combos(ls, SIDE_IDXS), { "W8+W9": 1, "W8+W10": 2, "W9+W10": 1, "W8+W9+W10": 1 });
});

test("countWeeks all: attended every listed week (\"week 2 and 3\")", () => {
  const r = countWeeks(group(), [1, 2], "all");
  assert.equal(r.count, 2); // P1, P3
  assert.deepEqual(r.learnerIds.sort(), [1, 3]);
  assert.deepEqual(r.weeks, ["W2", "W3"]);
  assert.deepEqual(r.ignored, []);
  assert.equal(r.outOf, 6);
});

test("countWeeks any: unique people in week 2 or 3", () => {
  const r = countWeeks(group(), [1, 2], "any");
  assert.equal(r.count, 4);
  assert.deepEqual(r.learnerIds.sort(), [1, 2, 3, 6]);
});

test("countWeeks none / new / exactly", () => {
  assert.deepEqual(countWeeks(group(), [1, 2], "none").learnerIds.sort(), [4, 5]);
  // new in week 2 or 3 = came then, never in week 1: P3, P6
  assert.deepEqual(countWeeks(group(), [1, 2], "new", { scope: STRAIGHT_IDXS }).learnerIds.sort(), [3, 6]);
  // exactly weeks 1 and 3 and nothing else: P2
  assert.deepEqual(countWeeks(group(), [0, 2], "exactly", { scope: STRAIGHT_IDXS }).learnerIds, [2]);
  assert.deepEqual(countWeeks(group(), [0], "exactly", { scope: STRAIGHT_IDXS }).learnerIds, [4]);
});

test("countWeeks: upcoming weeks are ignored, not counted as misses", () => {
  const r = countWeeks(group(), [1, 4], "all"); // week 5 hasn't happened
  assert.deepEqual(r.weeks, ["W2"]);
  assert.deepEqual(r.ignored, ["W5"]);
  assert.equal(r.count, 2);
  const onlyFuture = countWeeks(group(), [5, 6], "all");
  assert.equal(onlyFuture.count, 0);
  assert.deepEqual(onlyFuture.ignored, ["W6", "W7"]);
  assert.equal(countWeeks(group(), [5], "none").count, 0);
});

test("countWeeks: duplicates are counted once; order doesn't matter", () => {
  assert.deepEqual(countWeeks(group(), [2, 0, 2], "all"), countWeeks(group(), [0, 2], "all"));
});

test("countWeeks: unknown mode throws a 400", () => {
  assert.throws(() => countWeeks(group(), [0], "most"), e => e.status === 400);
});

test("countWeeks: new respects scope so side-flute first-timers ignore Straight Flute weeks", () => {
  const ls = [person(1, [1, 2, 9], { heldUpTo: 10 }), person(2, [8, 9], { heldUpTo: 10 })];
  assert.deepEqual(countWeeks(ls, [8], "new", { scope: SIDE_IDXS }).learnerIds, [1]);
  // Without a scope the whole 14 weeks count, so P1 is not new
  assert.deepEqual(countWeeks(ls, [8], "new").learnerIds, []);
});

test("retentionWeeks: stats plus combos for held weeks only", () => {
  const r = retentionWeeks(group(), STRAIGHT_IDXS);
  assert.equal(r.length, 7);
  assert.deepEqual(r[2].combos, { "W1+W2": 1, "W1+W3": 2, "W2+W3": 2, "W1+W2+W3": 1 });
  assert.equal(r[2].attended, 4);
  assert.deepEqual(r[0].combos, {});
  assert.deepEqual(r[4].combos, {});
});

test("heldIdxs: 'none' (not in that group) never makes a week held", () => {
  const ls = [
    { id: 1, status: "active", weeks: [{ label: 1, status: "none" }, { label: 2, status: "attended" }] },
    { id: 2, status: "active", weeks: [{ label: 1, status: "none" }, { label: 2, status: "missed" }] }
  ];
  assert.deepEqual(heldIdxs(ls, [0, 1]), [1]);
});
