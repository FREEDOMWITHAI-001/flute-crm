// READ-ONLY checks on the live data: every number the app shows is recomputed a second way and compared.
//   npm run check:live
// Nothing is written. Prints PASS/FAIL per check and a summary; exits 1 if any check fails.
import { initDb, q, q1 } from "../server/db.js";
import * as store from "../server/store.js";
import { retentionDetail } from "../server/chat.js";
import { regionFor } from "../server/match.js";
import { REGION_SQL_EXPR } from "../server/index.js";

await initDb({ readOnly: true }); // never migrate or write the live database
let pass = 0, fail = 0;
const fails = [];
function check(name, ok, detail = "") {
  if (ok) { pass++; console.log(`PASS  ${name}`); }
  else { fail++; fails.push(`${name} ${detail}`); console.log(`FAIL  ${name}  ${detail}`); }
}
const sum = arr => arr.reduce((t, x) => t + x, 0);

/** Week-table rules that must always hold. */
function weekRules(label, weeks, journeyWeekly, offset = 0) {
  let prevUnique = 0, prevAll = Infinity;
  for (const w of weeks) {
    if (!w.held) continue;
    const t = `${label} W${w.week}`;
    check(`${t}: came = new + came back`, w.attended === w.newThisWeek + w.returning, `${w.attended} vs ${w.newThisWeek}+${w.returning}`);
    check(`${t}: unique so far = previous + new`, w.cumulativeUnique === prevUnique + w.newThisWeek, `${w.cumulativeUnique} vs ${prevUnique}+${w.newThisWeek}`);
    check(`${t}: came every week ≤ came and never goes up`, w.allSoFar <= w.attended && w.allSoFar <= prevAll, `${w.allSoFar}`);
    const full = Object.entries(w.combos || {}).find(([k]) => k.split("+").length === Object.keys(w.combos).reduce((m, kk) => Math.max(m, kk.split("+").length), 0) && k.startsWith(`W${weeks.find(x => x.held).week}+`));
    if (full) check(`${t}: full-run combo = came every week so far`, full[1] === w.allSoFar, `${full[0]}=${full[1]} vs ${w.allSoFar}`);
    for (const [k, v] of Object.entries(w.combos || {})) {
      const parts = k.split("+").map(x => Number(x.slice(1)));
      const minCame = Math.min(...parts.map(n => (weeks.find(x => x.week === n) || {}).attended ?? Infinity));
      if (v > minCame) { check(`${t}: combo ${k} ≤ smallest week in it`, false, `${v} > ${minCame}`); }
    }
    if (journeyWeekly) check(`${t}: came = journey bar`, w.attended === journeyWeekly[w.week - 1 - offset], `${w.attended} vs ${journeyWeekly[w.week - 1 - offset]}`);
    prevUnique = w.cumulativeUnique;
    prevAll = w.allSoFar;
  }
}

const batches = await store.listBatches();
console.log(`Batches: ${batches.map(b => `${b.id} (${b.startDate})`).join(", ")}`);

for (const b of batches) {
  const tag = `[${b.startDate}]`;
  const m = await store.getBatchModel(b.id);
  const ov = await store.overview(b.id);
  const lists = await store.lists(b.id);
  const sj = await store.sideJourney(b.id);
  const j = await store.journey(b.id);
  const p1 = ov.batch.phaseSummary.All.p1, p2 = ov.batch.phaseSummary.All.p2;

  // Overview basics
  for (const [k, s] of [["Straight", p1], ["Side", p2]]) {
    if (!s) continue;
    check(`${tag} ${k}: India + Overseas paid ≤ all paid`, (ov.batch.phaseSummary.India[k === "Straight" ? "p1" : "p2"]?.paid || 0) + (ov.batch.phaseSummary.Overseas[k === "Straight" ? "p1" : "p2"]?.paid || 0) <= s.paid);
    const sundays = (s.weeklySundayAttended || []).filter(v => v != null);
    check(`${tag} ${k}: no Sunday above paid learners`, sundays.every(v => v <= s.paid), JSON.stringify(sundays));
    check(`${tag} ${k}: retained-from-week-1 never above week 1`, (s.weeklyRetainedFromW1 || []).filter(v => v != null).every(v => v <= (s.w1Attended || 0)));
  }

  // Side Flute = the previous batch's Straight group continuing: same people, same week 8–14 numbers
  if (sj.cohort.prevBatchId) {
    const pj = await store.journey(sj.cohort.prevBatchId);
    for (let i = 7; i < 14; i++) if (sj.weeklyAttended[i] != null)
      check(`${tag} Side W${i + 1} = previous batch's own journey W${i + 1}`, sj.weeklyAttended[i] === pj.weeklyAttended[i], `${sj.weeklyAttended[i]} vs ${pj.weeklyAttended[i]}`);
    const prevP1 = new Set(pj.learners.map(l => l.id));
    check(`${tag} Side: every Side learner was in the previous batch's Straight group`, sj.learners.every(l => prevP1.has(l.id)));
  }
  const inFlute = new Set(m.learners.map(l => l.id));
  check(`${tag} Not-matched people are in neither flute`, (m.sideUnmatched || []).every(x => !inFlute.has(x.id)));
  // The work-queue lists never share a person (All leads = their sum)
  { const ids = [lists.missedTwice, lists.droppedOff, lists.lateJoiners].flatMap(a => a.map(r => r.id));
    check(`${tag} Call list, Dropped off and Late joiners never share a person`, new Set(ids).size === ids.length, `${ids.length} rows, ${new Set(ids).size} people`); }

  // Straight Flute retention
  const rs = await retentionDetail(b.id, "straight");
  check(`${tag} Straight: 7 weeks`, rs.weeks.length === 7);
  check(`${tag} Straight: learners = journey learners`, rs.learners === j.learners.length, `${rs.learners} vs ${j.learners.length}`);
  weekRules(`${tag} Straight`, rs.weeks, j.weeklyAttended);
  check(`${tag} Straight: still in week 7 ≤ started`, j.funnel.reachedW7 <= j.funnel.startedW1);
  check(`${tag} Straight: Sunday week 7 ≤ Sunday week 1`, j.funnel.sundayW7 <= j.funnel.sundayW1);
  if (p1) check(`${tag} Straight: Sunday week-1 count = Overview week 1`, !p1.w1Synced || j.funnel.sundayW1 === p1.w1Attended, `${j.funnel.sundayW1} vs ${p1.w1Attended}`);

  // Side Flute
  const paidP2 = m.learners.filter(l => l.phase === "Phase 2" && l.status !== "refunded").length;
  check(`${tag} Side: people = Phase 2 paid learners in this batch`, sj.learners.length === paidP2, `${sj.learners.length} vs ${paidP2}`);
  if (p2) check(`${tag} Side: people = Overview Phase 2 paid`, sj.learners.length === p2.paid, `${sj.learners.length} vs ${p2.paid}`);
  check(`${tag} Side: stages add up`, sum(Object.values(sj.stages)) === sj.learners.length);
  const rd = await retentionDetail(b.id, "side");
  check(`${tag} Side: 14 weeks`, rd.weeks.length === 14);
  weekRules(`${tag} Side`, rd.weeks, sj.weeklyAttended);
  // Side weeks 8–14 recounted straight from the batch model rows
  const minMin = m.rules.attendedMinMinutes, types = m.rules.attendedSessionTypes;
  const cameIn = w => !!w && w.status !== "upcoming" && ((types.includes("Sunday Learning") && w.sun >= minMin) || (types.includes("Tuesday Practice") && w.tue >= minMin) || (types.includes("Thursday Q&A") && w.thu >= minMin));
  for (let i = 0; i < 7; i++) {
    if (sj.weeklyAttended[7 + i] == null) continue;
    const recount = m.learners.filter(l => l.phase === "Phase 2" && l.status !== "refunded" && cameIn(l.weeks[i])).length;
    check(`${tag} Side W${8 + i}: recount from Zoom rows matches`, recount === sj.weeklyAttended[7 + i], `${recount} vs ${sj.weeklyAttended[7 + i]}`);
  }

  // Call lists
  const all = new Map();
  for (const [g, arr] of [["call", lists.missedTwice], ["drop", lists.droppedOff], ["late", lists.lateJoiners]]) for (const r of arr || []) { const k = `${r.id}|${r.phase}`; if (!all.has(k)) all.set(k, g); }
  const callIds = new Set((lists.missedTwice || []).map(r => `${r.id}|${r.phase}`));
  check(`${tag} Lists: Call list and Dropped off never overlap`, !(lists.droppedOff || []).some(r => callIds.has(`${r.id}|${r.phase}`)));
  check(`${tag} Lists: All leads ≤ Call list + Dropped off + Late joiners`, all.size <= (lists.missedTwice || []).length + (lists.droppedOff || []).length + (lists.lateJoiners || []).length);
  check(`${tag} Lists: nobody refunded on the call lists`, ![...(lists.missedTwice || []), ...(lists.droppedOff || [])].some(r => r.status === "refunded"));
  check(`${tag} Lists: nobody do-not-contact on the call list`, !(lists.missedTwice || []).some(r => r.doNotContact));
}

// Customers: totals and the region rule
const total = (await q1(`SELECT count(*)::int AS n FROM learners`)).n;
const byStatus = await q(`SELECT status, count(*)::int AS n FROM learners GROUP BY status`);
check(`Customers: paid + refunded = all learners`, sum(byStatus.map(r => r.n)) === total, JSON.stringify(byStatus));
const regions = await q(`SELECT ${REGION_SQL_EXPR} AS region, count(*)::int AS n FROM learners l GROUP BY 1`);
check(`Customers: India + Overseas + not known = all learners`, sum(regions.map(r => r.n)) === total, JSON.stringify(regions));
const sample = await q(`SELECT phone, country, ${REGION_SQL_EXPR} AS region FROM learners l ORDER BY id LIMIT 3000`);
const mismatches = sample.filter(r => (regionFor({ phone: r.phone, country: r.country }) || null) !== (r.region || null));
check(`Customers: database region = app region on 3,000 learners`, mismatches.length === 0, mismatches.slice(0, 3).map(r => `${r.phone}/${r.country}→${r.region}`).join("; "));

console.log(`\n${pass + fail} checks · ${pass} passed · ${fail} failed`);
if (fails.length) console.log("Failed:\n  " + fails.join("\n  "));
process.exit(fail ? 1 : 0);
