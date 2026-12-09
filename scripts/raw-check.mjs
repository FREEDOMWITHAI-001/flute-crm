// READ-ONLY. Recounts the Overview Dashboard from the RAW Zoom rows in the database, with none of the app's own
// logic (no batch model, no identity matching, no calendar code): one person = one email (else one Zoom name),
// "came" = 1+ minute in the class (Harsh's rule), week n = the n-th Sunday the class ran. Then compares with what
// the dashboard shows.   node --env-file=.env scripts/raw-check.mjs
import { initDb, q } from "../server/db.js";
import * as store from "../server/store.js";

await initDb({ readOnly: true });
const SLOT = { straight: { learning: "learning_p1", practice: "practice_p1" }, side: { learning: "learning_p2", practice: "practice_p2" } };
const rows = await q(`
  SELECT m.batch_id AS batch, m.slot, to_char(i.start_time AT TIME ZONE 'Asia/Kolkata', 'YYYY-MM-DD') AS day,
         extract(isodow FROM i.start_time AT TIME ZONE 'Asia/Kolkata')::int AS dow,
         extract(epoch FROM (i.end_time - i.start_time)) / 60 AS inst_min,
         lower(coalesce(nullif(trim(p.email), ''), 'name:' || lower(trim(p.name)))) AS who,
         p.email, p.join_time AS j, p.leave_time AS l
    FROM zoom_participants p
    JOIN zoom_instances i ON i.uuid = p.instance_uuid
    JOIN batch_meetings m ON m.id = i.batch_meeting_id`);
const batches = (await store.listBatches()).sort((a, b) => a.startDate.localeCompare(b.startDate));
const STAFF = /@daveharsh\.com$/i;

// Minutes per person per class day (raw intervals merged, so two devices at once count once)
function people(batch, slot, dayFilter) {
  const by = new Map();
  for (const r of rows) {
    if (r.batch !== batch || r.slot !== slot || !dayFilter(r) || STAFF.test(r.email || "")) continue;
    const key = `${r.day}|${r.who}`;
    if (!by.has(key)) by.set(key, []);
    by.get(key).push([new Date(r.j).getTime(), new Date(r.l).getTime()]);
  }
  const out = new Map(); // day -> Map(who -> minutes)
  for (const [key, iv] of by) {
    const [day, who] = key.split("|");
    iv.sort((a, b) => a[0] - b[0]);
    let total = 0, [s, e] = iv[0];
    for (const [a, b] of iv.slice(1)) { if (a <= e) e = Math.max(e, b); else { total += e - s; [s, e] = [a, b]; } }
    total += e - s;
    if (!out.has(day)) out.set(day, new Map());
    out.get(day).set(who, Math.floor(total / 60000));
  }
  return out;
}
const sundays = (b, flute) => {
  const days = people(b.id, SLOT[flute].learning, r => r.dow === 7 && r.inst_min >= 3);
  return [...days.keys()].filter(d => d >= b.startDate).sort().slice(0, 7).map(d => {
    const came = [...days.get(d)].filter(([, m]) => m >= 1);
    const set = new Set(came.map(([w]) => w));
    // Average minutes per person who came (Harsh, 9 Dec: "avg X min each" under the count)
    set.avgMinutes = came.length ? Math.round(came.reduce((t, [, m]) => t + m, 0) / came.length) : null;
    return set;
  });
};

let pass = 0, fail = 0;
const line = (label, raw, shown) => {
  const diff = shown == null ? null : shown - raw;
  const okish = diff != null && Math.abs(diff) <= Math.max(3, Math.round(raw * 0.03));
  okish ? pass++ : fail++;
  return `${label.padEnd(34)} raw ${String(raw).padStart(5)}  dashboard ${String(shown ?? "–").padStart(5)}  ${diff == null ? "" : (diff >= 0 ? "+" : "") + diff}${okish ? "" : "  <-- CHECK"}`;
};
for (const flute of ["straight", "side"]) {
  const t = await store.trends({ flute, type: "learning", region: "All" });
  for (const b of batches) {
    const weeks = sundays(b, flute);
    if (!weeks.length) continue;
    const row = t.rows.find(r => r.batchId === b.id);
    console.log(`\n${flute === "side" ? "Side" : "Straight"} Flute · ${b.startDate} · Sunday learning (came = 1+ min)`);
    let prev = null;
    weeks.forEach((set, i) => {
      const w = row && row.weeks[i];
      console.log(line(`  W${i + 1 + (flute === "side" ? 7 : 0)} came`, set.size, w ? w.came : null));
      console.log(line(`  W${i + 1 + (flute === "side" ? 7 : 0)} avg min each`, set.avgMinutes, w ? w.avgMinutes : null));
      if (prev) {
        const stayed = [...set].filter(k => prev.has(k)).length;
        console.log(line(`  W${i + 1 + (flute === "side" ? 7 : 0)} lost (came last week, not now)`, prev.size - stayed, w ? w.lost : null));
      }
      prev = set;
    });
  }
}
console.log(`\n${pass + fail} numbers compared · ${pass} within 3% of the raw count · ${fail} to check`);
console.log("Small gaps are expected: the dashboard merges one person who joins with two emails or names; this raw count does not.");
process.exit(0);
