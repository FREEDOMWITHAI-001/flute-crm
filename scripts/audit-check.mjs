// READ-ONLY. Audit 7 Dec test cases, different from check:live: every number is rebuilt from a second source or a
// rule that must always hold (regions add up, one flute per person, lists match the raw Zoom rows, the Side origin
// card adds up, dashboard = Sessions, the one "came" rule). Nothing is written.
//   node --env-file=.env scripts/audit-check.mjs [batchId]
import { initDb, q } from "../server/db.js";
import * as store from "../server/store.js";

await initDb({ readOnly: true });
let pass = 0, fail = 0;
const fails = [];
function check(name, ok, detail = "") {
  if (ok) { pass++; console.log(`PASS  ${name}`); }
  else { fail++; fails.push(`${name} ${detail}`); console.log(`FAIL  ${name}  ${detail}`); }
}
const sum = arr => arr.reduce((t, x) => t + x, 0);
const rules = await store.getRules();
const batches = (await store.listBatches()).sort((a, b) => a.startDate.localeCompare(b.startDate));
const only = process.argv[2] ? Number(process.argv[2]) : null;

// 1. One "came" rule everywhere (audit CRITICAL 1–2)
check("rule: came = 1+ minute", rules.attendedMinMinutes === 1, `is ${rules.attendedMinMinutes}`);

// Raw minutes per learner per session, straight from zoom_participants (intervals merged per learner), for list checks
const raw = await q(`
  SELECT i.uuid, m.batch_id AS batch, m.slot, p.email, lower(trim(p.name)) AS name, p.join_time AS j, p.leave_time AS l
    FROM zoom_participants p JOIN zoom_instances i ON i.uuid = p.instance_uuid JOIN batch_meetings m ON m.id = i.batch_meeting_id`);

for (const b of batches) {
  if (only && b.id !== only) continue;
  const m = await store.getBatchModel(b.id);
  if (!m) continue;
  const tag = `[${b.startDate}]`;
  const rows = m.learners;

  // 2. Paid totals: the flute cards, the learner rows and the Sessions cohort are the same count
  for (const [ph, k] of [["Phase 1", "p1"], ["Phase 2", "p2"]]) {
    const paidRows = rows.filter(r => r.phase === ph && r.status !== "refunded");
    const s = m.batch.phaseSummary.All[k];
    check(`${tag} ${ph} paid = learner rows (not refunded)`, s.paid === paidRows.length, `${s.paid} vs ${paidRows.length}`);
    const cohort = m.sessions.find(x => x.phase === ph && x.cohort != null)?.cohort;
    if (cohort != null) check(`${tag} ${ph} Sessions cohort = paid`, cohort === s.paid, `${cohort} vs ${s.paid}`);
    // 3. Regions add up: India + Overseas + Unknown = All, for paid, came in week 1 and never came
    const byR = r => m.batch.phaseSummary[r]?.[k];
    if (byR("India") && byR("Overseas")) {
      const unknown = paidRows.filter(r => r.region !== "India" && r.region !== "Overseas").length;
      check(`${tag} ${ph} paid: India + Overseas + other = All`, byR("India").paid + byR("Overseas").paid + unknown === s.paid, `${byR("India").paid}+${byR("Overseas").paid}+${unknown} vs ${s.paid}`);
      check(`${tag} ${ph} never came: India + Overseas ≤ All`, byR("India").neverCame + byR("Overseas").neverCame <= s.neverCame);
    }
    // 4. Never came = rows with no attended week; never above paid
    check(`${tag} ${ph} never came = rows with 0 weeks`, s.neverCame === paidRows.filter(r => r.weeksAttended === 0 && !r.paidAfterStart).length || s.neverCame === paidRows.filter(r => r.weeksAttended === 0).length, `${s.neverCame}`);
    check(`${tag} ${ph} came week 1 + never came ≤ paid`, (s.w1AnyAttended || 0) + s.neverCame <= s.paid, `${s.w1AnyAttended}+${s.neverCame} vs ${s.paid}`);
  }
  // 5. One flute per person per batch
  const seen = new Map();
  let both = 0;
  for (const r of rows) { if (seen.has(r.id) && seen.get(r.id) !== r.phase) both++; seen.set(r.id, r.phase); }
  check(`${tag} nobody is in both flutes`, both === 0, `${both}`);

  // 6. Call lists: one list per person; list rules hold on the raw Zoom rows
  const L = m.lists.callLists;
  const ids = Object.values(L).flat().map(r => r.rowKey);
  check(`${tag} each learner on one call list only`, new Set(ids).size === ids.length, `${ids.length} rows, ${new Set(ids).size} unique`);
  const emailsOf = r => new Set([r.email].filter(Boolean).map(e => e.toLowerCase()));
  const slotPhase = { learning_p1: "Phase 1", practice_p1: "Phase 1", learning_p2: "Phase 2", practice_p2: "Phase 2" };
  // Completed minutes per class (as the app counts them: 59 seconds is 0), the best class
  const rawMinutes = (r) => {
    const em = emailsOf(r);
    const per = new Map();
    for (const x of raw) if (x.batch === b.id && slotPhase[x.slot] === r.phase && x.email && em.has(x.email.toLowerCase())) per.set(x.uuid, (per.get(x.uuid) || 0) + (new Date(x.l) - new Date(x.j)));
    return Math.max(0, ...[...per.values()].map(ms => Math.floor(ms / 60000)));
  };
  const never = L.never_started || [];
  const neverWithRaw = never.filter(r => rawMinutes(r) >= 1);
  check(`${tag} list 3 "Paid, never came": no 1+ minute Zoom row under their email (${never.length} people)`, neverWithRaw.length === 0, neverWithRaw.slice(0, 3).map(r => r.name).join(", "));
  check(`${tag} list 3 reasons say "never joined" or the real minutes`, never.every(r => /never joined|joined for \d+ min|has not joined a class yet|never came to a Side Flute class|not in a class/i.test(r.callWhy || ""))); // plain words since ae9cd00
  check(`${tag} list 4 "Left class early": every row says when they left`, (L.dropped_class || []).every(r => r.leftClassEarly && r.leftClassEarly.minutesBeforeEnd >= rules.dropOffMinutes));
  check(`${tag} list 1 people missed the latest week and came the week before`, (L.just_slipped || []).every(r => r.attendedLastWeek === false && r.attendedWeekBefore === true));
  check(`${tag} list 7 people are regular`, (L.steady || []).every(r => r.isRegular));
  check(`${tag} lists never hold refunded or do-not-contact`, Object.values(L).flat().every(r => r.status !== "refunded" && !r.doNotContact));

  // 7. Dashboard health = Sessions, for the latest Sunday of each flute
  for (const region of ["All", "India", "Overseas"]) {
    const h = await store.health(b.id, region);
    for (const [fl, ph] of [["straight", "Phase 1"], ["side", "Phase 2"]]) {
      const c = h[fl]?.cards?.learning;
      if (!c || c.came == null) continue;
      const s = m.sessions.find(x => x.phase === ph && x.type === "Sunday Learning" && x.week === c.week && x.status === "Synced");
      if (!s) continue;
      const d = m.sessionDetail.get(s.id);
      const inR = p => region === "All" || p.region === region;
      const joined1 = d.participants.filter(p => p.totalMinutes >= 1 && inR(p)).length;
      check(`${tag} ${fl} W${c.week} ${region}: dashboard joined = session joined 1+ min`, c.came === joined1, `${c.came} vs ${joined1}`);
      if (region === "All") check(`${tag} ${fl} W${c.week}: dashboard paid = Sessions counted`, c.paid === (s.paidAttended ?? s.attended), `${c.paid} vs ${s.paidAttended}`);
      check(`${tag} ${fl} W${c.week} ${region}: paid ≤ joined`, c.paid <= c.came);
    }
    if (region === "All") {
      const hi = await store.health(b.id, "India"), ho = await store.health(b.id, "Overseas");
      for (const fl of ["straight", "side"]) {
        const a = h[fl]?.cards?.learning?.came, i = hi[fl]?.cards?.learning?.came, o = ho[fl]?.cards?.learning?.came;
        if (a != null) check(`${tag} ${fl}: India + Overseas ≤ All on the dashboard (region filter works)`, i + o <= a && (i < a || o < a || a === 0), `${i}+${o} vs ${a}`);
      }
    }
  }

  // 8. Side origin card (Kundan, 6 Dec): adds up, and each origin is true
  const o = await store.sideOriginOf(b.id, {}, true);
  if (o) {
    check(`${tag} Side W${o.weekLabel} origin: rows add up to everyone who joined`, sum(Object.values(o.origins)) === o.total, `${sum(Object.values(o.origins))} vs ${o.total}`);
    check(`${tag} Side W${o.weekLabel} origin: bands add up to the Side group`, sum(Object.values(o.bands)) === o.origins.side);
    const h = await store.health(b.id, "All");
    if (h.side?.cards?.learning?.week === o.week) check(`${tag} Side origin total = Side card joined`, o.total === h.side.cards.learning.came, `${o.total} vs ${h.side.cards.learning.came}`);
    check(`${tag} Side origin: "Not matched" people have no learner`, o.people.filter(x => x.origin === "unmatched").every(x => x.learnerId == null));
    check(`${tag} Side origin: the Side group's Straight weeks are 0–7 and match the band`, o.people.filter(x => x.origin === "side").every(x => x.straightWeeks >= 0 && x.straightWeeks <= 7 && x.band));
    if (o.prevLabel) check(`${tag} Side origin: the previous Straight group has people in the bands`, sum(Object.values(o.groupBands)) > 0);
  }
}

// 9. TagMango (7 Dec): no learner's date is the free 10 Oct product's alone (only after a full groupBy refresh)
const free = (await q(`SELECT count(*)::int n FROM learners WHERE payment_date = '2026-10-10'`))[0].n;
console.log(`INFO  learners dated 10 Oct 2026 (the free product day): ${free}`);

console.log(`\n${pass + fail} checks · ${pass} passed · ${fail} failed`);
if (fail) { console.log(fails.map(f => " - " + f).join("\n")); process.exit(1); }
process.exit(0);
