// Pure week-overlap maths over journey learners (the `learners` array from buildJourney).
// Each learner has weeks[] (14 entries): status "attended" | "partial" | "missed" | "upcoming".
// Index 0..6 = Straight Flute / Phase 1 weeks 1–7, 7..13 = Side Flute / Phase 2 weeks 8–14.
// A week is "held" when at least one learner's entry for it is not "upcoming"; weeks that are not
// held yet are ignored everywhere (they never count as a miss, and never make "all" impossible).
// buildJourney already leaves refunded learners out; any row with status "refunded" is skipped here too.

export const STRAIGHT_IDXS = [0, 1, 2, 3, 4, 5, 6];
export const SIDE_IDXS = [7, 8, 9, 10, 11, 12, 13];

const live = learners => (learners || []).filter(l => l && l.status !== "refunded" && Array.isArray(l.weeks));
const came = (l, i) => l.weeks[i]?.status === "attended";
const cameWeek = came;
const onDay = (l, i, letter) => String(l.weeks[i]?.d || "").includes(letter);
const CLASS_LETTER = { sun: "S", sunday: "S", learning: "S", tue: "T", tuesday: "T", practice: "T", thu: "H", thursday: "H", qa: "H" };
const labelOf = (learners, i) => `W${learners.find(l => l.weeks[i]?.label != null)?.weeks[i].label ?? i + 1}`;

/** Indexes (in the given order) of the weeks that have been held. */
export function heldIdxs(learners, weekIdxs) {
  const ls = live(learners);
  // "none" = the person wasn't in that group (Side Flute weeks 1–7 for someone new), so it never makes a week "held"
  return (weekIdxs || []).filter(i => ls.some(l => l.weeks[i] && !["upcoming", "none"].includes(l.weeks[i].status)));
}

/**
 * Per week: attended, newThisWeek (first attended week within weekIdxs), returning (attended an earlier
 * week in weekIdxs too), cumulativeUnique (attended any held week up to and including this one) and
 * allSoFar (attended every held week from the first in weekIdxs to this one), and sun / tue / thu (came 20+ min to
 * that class, from weeks[i].d). Unheld weeks: held:false, numbers null.
 */
export function weekStats(learners, weekIdxs) {
  const ls = live(learners);
  const held = new Set(heldIdxs(ls, weekIdxs));
  const seen = new Set();
  const heldSoFar = [];
  return (weekIdxs || []).map(i => {
    const label = labelOf(ls, i);
    if (!held.has(i)) return { idx: i, label, held: false, attended: null, newThisWeek: null, returning: null, cumulativeUnique: null, allSoFar: null, sun: null, tue: null, thu: null };
    heldSoFar.push(i);
    const here = ls.filter(l => came(l, i));
    const newOnes = here.filter(l => !seen.has(l));
    here.forEach(l => seen.add(l));
    return {
      idx: i, label, held: true,
      attended: here.length,
      newThisWeek: newOnes.length,
      returning: here.length - newOnes.length,
      cumulativeUnique: seen.size,
      allSoFar: ls.filter(l => heldSoFar.every(j => came(l, j))).length,
      // Review 2 Dec: which class they came to (20+ min); someone at two classes counts in both
      sun: ls.filter(l => onDay(l, i, "S")).length,
      tue: ls.filter(l => onDay(l, i, "T")).length,
      thu: ls.filter(l => onDay(l, i, "H")).length,
      // Came to all three classes that week: Sunday Learning, Tuesday Practice and Thursday Q&A (Harsh, 12 Dec)
      allThree: ls.filter(l => ["S", "T", "H"].every(d => onDay(l, i, d))).length
    };
  });
}

/**
 * For a target week (default: the last held week in weekIdxs): people who attended ALL weeks of each
 * combination. Window = the target and up to 3 held weeks before it; every combination of 2+ weeks in
 * that window, plus the full run from the first held week to the target. Keys like "W1+W3".
 * Returns {} when the target week has not been held.
 */
export function combos(learners, weekIdxs, targetIdx) {
  const ls = live(learners);
  const held = heldIdxs(ls, weekIdxs);
  const target = targetIdx ?? held[held.length - 1];
  const pos = held.indexOf(target);
  if (target == null || pos < 0) return {};
  const window = held.slice(Math.max(0, pos - 3), pos + 1);
  const out = {};
  const key = idxs => idxs.map(i => labelOf(ls, i)).join("+");
  const count = idxs => ls.filter(l => idxs.every(i => came(l, i))).length;
  const subsets = [];
  for (let mask = 1; mask < 1 << window.length; mask++) {
    const s = window.filter((_, b) => mask & (1 << b));
    if (s.length >= 2) subsets.push(s);
  }
  subsets.sort((a, b) => a.length - b.length || a.join(",").localeCompare(b.join(","), undefined, { numeric: true }));
  for (const s of subsets) out[key(s)] = count(s);
  const run = held.slice(0, pos + 1);
  if (run.length >= 2 && !(key(run) in out)) out[key(run)] = count(run);
  return out;
}

/**
 * Count people over a set of weeks. Weeks not held yet are ignored (listed in `ignored`).
 *   all     — attended every listed held week ("week 2 and 5")
 *   any     — attended at least one listed held week (unique people)
 *   none    — attended none of the listed held weeks (but are in the group)
 *   new     — attended a listed week and no week in `scope` before the earliest listed week (first-timers)
 *   exactly — attended every listed held week and no other held week in `scope`
 * opts.scope: the week indexes that make up the group's run (default: all 14), used by new / exactly.
 * opts.classes: ["sun", "tue", "thu"] = a week only counts when the person came to every one of those classes
 * that week ("all three classes" = all of them); opts.classMode "any" = at least one of them.
 * Returns { mode, weeks:[labels counted], ignored:[labels not held], count, outOf, learnerIds }.
 */
export function countWeeks(learners, weekIdxs, mode = "all", opts = {}) {
  const ls = live(learners);
  const letters = [...new Set((opts.classes || []).map(c => CLASS_LETTER[String(c).toLowerCase()]).filter(Boolean))];
  const came = !letters.length ? cameWeek
    : opts.classMode === "any" ? (l, i) => letters.some(d => onDay(l, i, d)) : (l, i) => letters.every(d => onDay(l, i, d));
  const listed = [...new Set(weekIdxs || [])];
  const held = new Set(heldIdxs(ls, listed));
  const use = listed.filter(i => held.has(i)).sort((a, b) => a - b);
  const ignored = listed.filter(i => !held.has(i));
  const scope = heldIdxs(ls, opts.scope || Array.from({ length: Math.max(0, ...ls.map(l => l.weeks.length)) }, (_, i) => i));
  let test;
  if (!use.length) test = () => false;
  else if (mode === "all") test = l => use.every(i => came(l, i));
  else if (mode === "any") test = l => use.some(i => came(l, i));
  else if (mode === "none") test = l => !use.some(i => came(l, i));
  else if (mode === "new") test = l => use.some(i => came(l, i)) && !scope.some(i => i < use[0] && came(l, i));
  else if (mode === "exactly") test = l => use.every(i => came(l, i)) && !scope.some(i => !use.includes(i) && came(l, i));
  else throw Object.assign(new Error(`Unknown mode "${mode}" (use all, any, none, new or exactly)`), { status: 400 });
  const hits = ls.filter(test);
  return {
    mode,
    weeks: use.map(i => labelOf(ls, i)),
    ignored: ignored.map(i => labelOf(ls, i)),
    count: hits.length,
    outOf: ls.length,
    learnerIds: hits.map(l => l.id)
  };
}

/** The retention-detail payload for one group of journey learners over weekIdxs. */
export function retentionWeeks(learners, weekIdxs) {
  const ls = live(learners);
  return weekStats(ls, weekIdxs).map(w => ({ ...w, combos: w.held ? combos(ls, weekIdxs, w.idx) : {} }));
}
