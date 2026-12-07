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
    // Review 2 Dec: Sun / Tue / Thu each ≤ came, and together they cover everyone who came
    check(`${t}: Sun, Tue, Thu each ≤ came ≤ Sun + Tue + Thu`, [w.sun, w.tue, w.thu].every(v => v <= w.attended) && w.attended <= w.sun + w.tue + w.thu, `${w.sun}/${w.tue}/${w.thu} vs ${w.attended}`);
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
    // Kundan, 3 Dec: Side paid = that whole Straight paid group, minus those who restarted Straight here (counted once)
    const side = new Set(sj.learners.map(l => l.id));
    const straightNow = new Set(m.learners.filter(l => l.phase === "Phase 1").map(l => l.id));
    check(`${tag} Side: each of the previous Straight paid group is in Side or restarted Straight, never both`,
      pj.learners.every(l => side.has(l.id) !== straightNow.has(l.id)), `${pj.learners.filter(l => side.has(l.id) === straightNow.has(l.id)).length} off`);
    check(`${tag} Side paid = previous Straight paid − restarted Straight`, p2.paid === pj.learners.length - p2.restartedStraight && p2.paid === sj.learners.length,
      `${p2.paid} vs ${pj.learners.length} − ${p2.restartedStraight}, journey ${sj.learners.length}`);
  }
  const inFlute = new Set(m.learners.map(l => l.id));
  check(`${tag} Not-matched people are in neither flute`, (m.sideUnmatched || []).every(x => !inFlute.has(x.id)));
  // The work-queue lists never share a person (All leads = their sum)
  { const ids = [lists.missedTwice, lists.droppedOff, lists.lateJoiners].flatMap(a => a.map(r => r.id));
    check(`${tag} Call list, Dropped off and Late joiners never share a person`, new Set(ids).size === ids.length, `${ids.length} rows, ${new Set(ids).size} people`); }

  // Review 2 Dec: the graphs' 100% (paid) is the same number on the Overview and the Retention page
  if (p1 && p1.paid) check(`${tag} Straight: Retention page paid (100%) = Overview paid`, j.learners.length === p1.paid, `${j.learners.length} vs ${p1.paid}`);
  if (p1) check(`${tag} Straight: Overview graph weeks (any session) = Retention page bars`, p1.weeklyAnyAttended.every((v, i) => v == null || v === j.weeklyAttended[i]), `${JSON.stringify(p1.weeklyAnyAttended)} vs ${JSON.stringify(j.weeklyAttended.slice(0, 7))}`);
  // Similar-email links (80%+): each one points at a real learner
  { const fl = await store.fuzzyLinks(b.id);
    check(`${tag} Similar-email links: all 80%+ and linked to a learner`, fl.every(f => f.similarity >= 0.8 && f.learnerId != null && f.learnerEmail), `${fl.length} links`);
    const ne = fl.filter(f => f.via === "name_email");
    check(`${tag} Name + email links: name 80%+ and email 80%+ the same (Sai, 7 Dec)`, ne.every(f => f.nameSimilarity >= 0.8 && f.similarity >= 0.8), `${ne.length} links`);
    console.log(`      ${tag} similar-email links: ${fl.length - ne.length}, name + email links: ${ne.length}`); }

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

  // ---- Review 1 Dec: one number per idea, the same on every screen ----
  // The 7 call lists: one list per learner, never refunded / do-not-contact / moved
  { const cl = lists.callLists || {};
    const keys = Object.values(cl).flatMap(a => a.map(r => `${r.id}|${r.phase}`));
    check(`${tag} Call lists: each learner on one list only`, new Set(keys).size === keys.length, `${keys.length} rows, ${new Set(keys).size} people`);
    check(`${tag} Call lists: nobody refunded, do-not-contact or moved`, !Object.values(cl).flat().some(r => r.status === "refunded" || r.doNotContact || r.status === "moved"));
    check(`${tag} Call lists: every row says why it is there`, Object.values(cl).flat().every(r => r.callWhy && r.callGroup));
    // Today's calls (headline) = menu badge = Call list tab: all three count lists 1–5 from the same data
    const today = ["just_slipped", "slipping", "dropped_class", "early_drop", "never_started"];
    const head = today.reduce((t, k) => t + (ov.simple.callLists[k] || []).length, 0), tab = today.reduce((t, k) => t + (cl[k] || []).length, 0);
    check(`${tag} Today's calls: Overview headline = Call list badge`, head === tab, `${head} vs ${tab}`); }
  for (const [k, ph, s, jf] of [["Straight", "Phase 1", p1, j.funnel], ["Side", "Phase 2", p2, sj.funnel]]) {
    if (!s || !s.paid) continue;
    // Retention: Overview card = Retention page (week-1 starters, still coming in the latest week, any session)
    if (k === "Straight") {
      check(`${tag} Straight retention: Overview week-1 starters = Retention page`, s.w1AnyAttended === jf.startedW1, `${s.w1AnyAttended} vs ${jf.startedW1}`);
      if (s.anyWeek === 7) check(`${tag} Straight retention: Overview still coming = Retention page week 7`, s.retainedNow === jf.reachedW7, `${s.retainedNow} vs ${jf.reachedW7}`);
    } else {
      check(`${tag} Side retention: Overview week-8 starters = Retention page`, s.w1AnyAttended === jf.startedSide, `${s.w1AnyAttended} vs ${jf.startedSide}`);
      if (s.anyWeek) check(`${tag} Side retention: Overview still coming = Retention page`, s.retainedNow === jf.latestSideRetained, `${s.retainedNow} vs ${jf.latestSideRetained}`);
      if (s.finished != null) check(`${tag} Side finished: Overview = Retention page week 14`, s.finished === jf.reachedW14, `${s.finished} vs ${jf.reachedW14}`);
    }
    // Paid, never came: the Overview card = the tile list = recount (no 20+ min session in the stage)
    const recount = m.learners.filter(l => l.phase === ph && l.status !== "refunded" && l.heldWeeks > 0 && l.weeksAttended === 0 && l.status !== "moved").length;
    check(`${tag} ${k} paid never came: card = recount`, s.neverCame === recount, `${s.neverCame} vs ${recount}`);
    check(`${tag} ${k} paid never came: tile = card`, ov.simple.neverCame.filter(x => x.phase === ph).length === s.neverCame);
    // ...and every one of them is on "Paid, never started" or "Paid after start" unless do-not-contact
    const zero = m.learners.filter(l => l.phase === ph && l.status !== "refunded" && !l.doNotContact && l.heldWeeks > 0 && l.weeksAttended === 0 && l.status !== "moved").length;
    const onLists = [...(lists.callLists.never_started || []), ...(lists.callLists.paid_after_start || []), ...(lists.callLists.dropped_class || [])].filter(r => r.phase === ph && r.weeksAttended === 0).length;
    check(`${tag} ${k} paid never came: all on the never-started / paid-after-start lists`, zero === onLists, `${zero} vs ${onLists}`);
  }
  // Journey funnel uses the same week-1 number as the Straight card
  if (ov.funnels?.straight && p1) check(`${tag} Funnel: Straight week 1 = Straight card`, ov.funnels.straight.w1 === p1.w1AnyAttended);
  if (ov.funnels?.side && p2 && p2.paid) check(`${tag} Funnel: joined Side = Side card week 8`, ov.funnels.side.joinedSide === p2.w1AnyAttended);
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

// Overview Dashboard (Harsh, 3 Dec): every number recounted straight from the Zoom sessions
const TYPES = { learning: ["Sunday Learning"], practice: ["Tuesday Practice"], qa: ["Thursday Q&A"], any: ["Sunday Learning", "Tuesday Practice", "Thursday Q&A"] };
for (const flute of ["straight", "side"]) {
  const phase = flute === "side" ? "Phase 2" : "Phase 1";
  for (const type of Object.keys(TYPES)) {
    const all = await store.trends({ flute, type, region: "All" });
    const india = await store.trends({ flute, type, region: "India" }), over = await store.trends({ flute, type, region: "Overseas" });
    for (const row of all.rows) {
      const m = await store.getBatchModel(row.batchId);
      const tag = `[Dashboard ${flute} ${type} · ${row.label}]`;
      let prev = null;
      for (const w of row.weeks) {
        if (!w) { prev = null; continue; }
        const keys = new Set();
        for (const s of m.sessions.filter(s => s.phase === phase && s.week === w.week && s.status === "Synced" && TYPES[type].includes(s.type)))
          for (const p of m.sessionDetail.get(s.id).participants) if (p.totalMinutes >= 1) keys.add(p.personKey);
        check(`${tag} W${w.week}: joined = recount from the Zoom sessions`, w.came === keys.size, `${w.came} vs ${keys.size}`);
        if (w.retained != null) {
          check(`${tag} W${w.week}: stayed + new + came back = joined`, w.retained + w.firstTime + w.returning === w.came, `${w.retained}+${w.firstTime}+${w.returning} vs ${w.came}`);
          check(`${tag} W${w.week}: lost = last week − stayed`, prev && w.lost === prev.came - w.retained, `${w.lost} vs ${prev && prev.came}−${w.retained}`);
        }
        const reg = r => (r.rows.find(x => x.batchId === row.batchId)?.weeks[w.week - 1]?.came) || 0;
        check(`${tag} W${w.week}: India + Overseas ≤ all`, reg(india) + reg(over) <= w.came, `${reg(india)}+${reg(over)} vs ${w.came}`);
        prev = w;
      }
    }
  }
}
for (const b of batches) {
  const h = await store.health(b.id);
  const tag = `[Dashboard ${b.startDate}]`;
  for (const flute of ["straight", "side"]) {
    const f = h[flute];
    if (!f) continue;
    for (const type of ["learning", "practice", "qa"]) {
      const c = f.cards[type];
      if (c.week == null) continue;
      const row = (await store.trends({ flute, type, region: "All" })).rows.find(r => r.batchId === b.id);
      check(`${tag} ${flute} ${type} card = its week in the trend`, row && row.weeks[c.week - 1]?.came === c.came && row.weeks[c.firstWeek - 1]?.came === c.base, `${c.came}/${c.base}`);
    }
    for (const [k, x] of Object.entries(f.conversion)) if (x) check(`${tag} ${flute} ${k}: both ≤ of`, x.both <= x.of, `${x.both}/${x.of}`);
    const e = await store.engagementOf(b.id, flute);
    check(`${tag} ${flute} engagement: levels add up to everyone`, e.levels.reduce((t, l) => t + l.count, 0) === e.total && e.bySessions.reduce((t, n) => t + n, 0) === e.total, `${e.total}`);
  }
  const risk = (await store.weekOneRiskOf(b.id)).risk;
  if (risk) {
    const people = await store.weekOneRiskPeopleOf(b.id);
    check(`${tag} at risk after week 1: list = card, within week 1`, people.length === risk.flagged && risk.flagged <= risk.came && people.every(p => p.minutes < 45), `${people.length} vs ${risk.flagged}`);
    if (risk.week2Held) check(`${tag} at risk after week 1: "did not come in week 2" = the list's No's`, people.filter(p => p.cameWeek2 === false).length === risk.flaggedLost, `${risk.flaggedLost}`);
  }
}

// Every dashboard number = the people behind it, and each one recounted a second, independent way
for (const b of batches) {
  const m = await store.getBatchModel(b.id);
  const tag = `[Dashboard people ${b.startDate}]`;
  for (const flute of ["straight", "side"]) {
    const phase = flute === "side" ? "Phase 2" : "Phase 1";
    const row = (await store.trends({ flute, type: "learning", region: "All" })).rows.find(r => r.batchId === b.id);
    if (row) for (const w of row.weeks) {
      if (!w) continue;
      for (const bucket of ["came", "retained", "firstTime", "returning", "lost"]) {
        const n = bucket === "came" ? w.came : w[bucket];
        if (n == null) continue;
        const ppl = await store.trendPeople(b.id, { flute, type: "learning", region: "All", week: w.week, bucket });
        check(`${tag} ${flute} W${w.week} ${bucket}: the list has exactly the number shown`, ppl.length === n, `${ppl.length} vs ${n}`);
      }
    }
    // Engagement: recount each person's classes straight from the sessions
    const e = await store.engagementOf(b.id, flute);
    const held = m.sessions.filter(s => s.phase === phase && s.status === "Synced");
    const per = new Map();
    for (const s of held) for (const p of m.sessionDetail.get(s.id).participants) if (p.totalMinutes >= 1) per.set(p.personKey, (per.get(p.personKey) || 0) + 1);
    const lvl = n => { const c = held.length ? Math.round((n / held.length) * 100) : 0; return c >= 75 ? "core" : c >= 50 ? "engaged" : c >= 25 ? "active" : "light"; };
    check(`${tag} ${flute} engagement: classes held and people = recount`, e.held === held.length && e.total === per.size, `${e.held}/${held.length}, ${e.total}/${per.size}`);
    for (const l of e.levels) {
      const recount = [...per.values()].filter(n => lvl(n) === l.key).length;
      check(`${tag} ${flute} engagement ${l.key}: card = recount`, l.count === recount, `${l.count} vs ${recount}`);
      if (l.count) check(`${tag} ${flute} engagement ${l.key}: the list has exactly the number shown`, (await store.engagementPeopleOf(b.id, { flute, level: l.key })).length === l.count);
    }
    // Learning → Practice etc.: recount the overlap straight from the sessions
    const h = (await store.health(b.id))[flute];
    if (h) for (const [k, x] of Object.entries(h.conversion)) {
      if (!x) continue;
      const [ta, tb] = { learningToPractice: ["Sunday Learning", "Tuesday Practice"], practiceToQa: ["Tuesday Practice", "Thursday Q&A"], learningToQa: ["Sunday Learning", "Thursday Q&A"] }[k];
      const keys = t => new Set(m.sessions.filter(s => s.phase === phase && s.week === x.week && s.status === "Synced" && s.type === t).flatMap(s => m.sessionDetail.get(s.id).participants.filter(p => p.totalMinutes >= 1).map(p => p.personKey)));
      const A = keys(ta), B = keys(tb);
      check(`${tag} ${flute} ${k} (W${x.week}) = recount`, x.of === A.size && x.both === [...A].filter(q => B.has(q)).length, `${x.both}/${x.of}`);
    }
  }
  // Inside one class: the room each minute = recount from every person's join/leave times
  for (const s of m.sessions.filter(s => s.status === "Synced" && s.type === "Sunday Learning")) {
    const d = await store.sessionDetail(s.id);
    const curve = d.attendanceOverTime || [];
    const bad = curve.filter(pt => pt.count !== d.participants.filter(p => p.segments.some(g => g.startMin <= pt.minute && pt.minute < g.endMin)).length);
    // Joined = 1+ minute (audit 7 Dec); joinedAny also counts visits under a minute
    check(`${tag} class ${s.date} ${s.phase}: people in the room each minute = recount, joined = people with 1+ min`,
      bad.length === 0 && d.joined === d.participants.filter(p => p.totalMinutes >= 1).length && d.joinedAny === d.participants.length, `${bad.length} minutes off · joined ${d.joined}`);
    // Click a minute: the list has exactly the number the chart shows; a drop: at least the people the line lost
    const peak = curve.reduce((b, pt) => (pt.count > b.count ? pt : b), curve[0] || { minute: 0, count: 0 });
    if (curve.length) {
      const room = await store.roomPeople(s.id, { at: peak.minute });
      check(`${tag} class ${s.date} ${s.phase}: "in the room" list at the peak = the chart`, room.people.length === peak.count, `${room.people.length} vs ${peak.count}`);
      const a = curve.find(pt => pt.minute === peak.minute + 15) ? peak : null;
      if (a) {
        const end = curve.find(pt => pt.minute === peak.minute + 15);
        const left = await store.roomPeople(s.id, { from: peak.minute, to: peak.minute + 15 });
        check(`${tag} class ${s.date} ${s.phase}: "left between" list ≥ the drop on the chart`, left.people.length >= peak.count - end.count, `${left.people.length} vs ${peak.count - end.count}`);
      }
    }
  }
  // Top strip: names to check = Setup's queue, email typos = recount in the database
  const dh = (await store.health(b.id)).dataHealth;
  check(`${tag} names to check = Setup › Check names`, dh.unmatched === (await store.reviewItems(b.id)).length, `${dh.unmatched}`);
}
{
  // Sai, 7 Dec: the chip counts THIS batch's paid learners (both flutes), not every TagMango customer
  const lastB = batches[batches.length - 1];
  const inBatch = new Set((await store.getBatchModel(lastB.id)).learners.map(l => Number(l.id)));
  const typos = (await q(`SELECT id, email FROM learners WHERE status <> 'refunded' AND email IS NOT NULL AND email <> ''`))
    .filter(r => inBatch.has(Number(r.id)))
    .filter(r => /@(gmai|gmial|gmil|gmsil|gmqil|gmal|gamil|gnail|gmaill|g\.mail)\.|@gmail\.(con|cpm|om|co|cm|comg)$|@(hotmsil|hitmail|hotmial|hotmil|hotmai)\.(com|con)$|@(yahoo|hotmail|outlook|rediffmail|icloud)\.(con|cpm|om|cm)$|\.(comm|coom|comn|xom|vom|comis|coms)$/i.test(String(r.email).trim().toLowerCase())).length;
  const shown = (await store.health(batches[batches.length - 1].id)).dataHealth.typoEmails;
  check(`[Dashboard] email typos = recount in the database (this batch)`, shown === typos, `${shown} vs ${typos}`);
}

console.log(`\n${pass + fail} checks · ${pass} passed · ${fail} failed`);
if (fails.length) console.log("Failed:\n  " + fails.join("\n  "));
process.exit(fail ? 1 : 0);
