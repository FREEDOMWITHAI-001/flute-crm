// Harsh's dashboard (meeting 3 Dec): the raw attendance trend of every hackathon, side by side.
// "Came" = joined that class on Zoom at all (any minutes), paid or not — the pure trend, before any matching.
// % = of the group's first week. Straight and Side are separate groups and are never mixed.
import { WEEKS } from "./model.js";

export const TREND_TYPES = {
  learning: ["Sunday Learning"],
  practice: ["Tuesday Practice"],
  qa: ["Thursday Q&A"],
  any: ["Sunday Learning", "Tuesday Practice", "Thursday Q&A"]
};
export const TREND_REGIONS = ["All", "India", "Overseas"];

/** personKey -> { minutes, region, p } for one week of one flute, for the given class types (best class counts). */
function weekPeople(m, phase, week, types) {
  const out = new Map();
  for (const s of m.sessions) {
    if (s.phase !== phase || s.week !== week || s.status !== "Synced" || !types.includes(s.type)) continue;
    for (const p of m.sessionDetail.get(s.id)?.participants || []) {
      const cur = out.get(p.personKey);
      // Minutes: all classes of the week added up (Sunday + Tuesday + Thursday for "any class")
      if (cur) cur.minutes += p.totalMinutes;
      else out.set(p.personKey, { minutes: p.totalMinutes, region: p.region || "Unknown", p });
    }
  }
  return out;
}
const heldWeek = (m, phase, week, types) => m.sessions.some(s => s.phase === phase && s.week === week && s.status === "Synced" && types.includes(s.type));
const inRegion = (region, x) => region === "All" || x.region === region;

/** Every week of one flute in one batch, for one class type and region: came, avg minutes, and the weekly movement. */
export function flutePeriod(m, phase, typeKey, region) {
  const types = TREND_TYPES[typeKey] || TREND_TYPES.learning;
  const weeks = [];
  const seen = new Set();
  let prev = null;
  for (let w = 1; w <= WEEKS; w++) {
    if (!heldWeek(m, phase, w, types)) { weeks.push(null); prev = null; continue; }
    const all = weekPeople(m, phase, w, types);
    const came = new Map([...all].filter(([, x]) => inRegion(region, x)));
    const keys = new Set(came.keys());
    const mins = [...came.values()].map(x => x.minutes);
    const row = {
      week: w, came: keys.size,
      avgMinutes: mins.length ? Math.round(mins.reduce((t, x) => t + x, 0) / mins.length) : null,
      retained: null, firstTime: 0, returning: null, lost: null
    };
    for (const k of keys) if (!seen.has(k)) row.firstTime++;
    if (prev) {
      row.retained = [...keys].filter(k => prev.has(k)).length;
      row.returning = row.came - row.retained - row.firstTime;
      row.lost = prev.size - row.retained;
    }
    keys.forEach(k => seen.add(k));
    prev = keys;
    weeks.push(row);
  }
  return weeks;
}

/**
 * The trend table: one row per group (hackathon) for the chosen flute. Straight rows come from each batch's
 * Phase 1; a Side row is the group one batch earlier, from the next batch's Phase 2 (its weeks 8–14).
 */
export function buildTrends(models, { flute = "straight", type = "learning", region = "All" } = {}) {
  const sorted = [...models].filter(Boolean).sort((a, b) => a.batch.startDate.localeCompare(b.batch.startDate));
  const phase = flute === "side" ? "Phase 2" : "Phase 1";
  const rows = [];
  sorted.forEach((m, i) => {
    const weeks = flutePeriod(m, phase, type, region);
    if (!weeks.some(Boolean)) return;
    const group = flute === "side" ? (i > 0 ? sorted[i - 1].batch : null) : m.batch;
    rows.push({
      batchId: m.batch.id,
      groupStart: group ? group.startDate : null,
      label: group ? group.shortName || group.startDate : `Before ${m.batch.shortName}`,
      ranIn: m.batch.shortName,
      weeks
    });
  });
  return { flute, type, region, weekOffset: flute === "side" ? WEEKS : 0, rows };
}

/** The people behind one movement number (click-through), most engaged last week first. */
export function movementPeople(m, { flute = "straight", type = "learning", region = "All", week, bucket }, learnerById = new Map(m.learners.map(l => [l.id, l]))) {
  const phase = flute === "side" ? "Phase 2" : "Phase 1";
  const types = TREND_TYPES[type] || TREND_TYPES.learning;
  const pick = map => new Map([...map].filter(([, x]) => inRegion(region, x)));
  const now = pick(weekPeople(m, phase, week, types));
  const before = week > 1 && heldWeek(m, phase, week - 1, types) ? pick(weekPeople(m, phase, week - 1, types)) : new Map();
  const earlier = new Set();
  for (let w = 1; w < week; w++) for (const k of weekPeople(m, phase, w, types).keys()) earlier.add(k);
  let keys;
  if (bucket === "came") keys = [...now.keys()];
  else if (bucket === "retained") keys = [...now.keys()].filter(k => before.has(k));
  else if (bucket === "firstTime") keys = [...now.keys()].filter(k => !earlier.has(k));
  else if (bucket === "returning") keys = [...now.keys()].filter(k => !before.has(k) && earlier.has(k));
  else if (bucket === "lost") keys = [...before.keys()].filter(k => !now.has(k));
  else keys = [];
  const weeksCame = new Map();
  for (let w = 1; w <= week; w++) for (const k of weekPeople(m, phase, w, types).keys()) weeksCame.set(k, (weeksCame.get(k) || 0) + 1);
  return keys.map(k => {
    const x = now.get(k) || before.get(k);
    const l = x.p.learnerId != null ? learnerById.get(x.p.learnerId) : null;
    return {
      name: l?.name || x.p.learnerName || x.p.zoomName || "Unknown",
      phone: l?.phone || "", email: l?.email || x.p.zoomEmail || "",
      paid: x.p.learnerId != null, region: x.region,
      minutesBefore: before.get(k)?.minutes ?? 0, minutesNow: now.get(k)?.minutes ?? 0,
      weeksCame: weeksCame.get(k) || 0
    };
  }).sort((a, b) => b.minutesBefore - a.minutesBefore || b.weeksCame - a.weeksCame || String(a.name).localeCompare(String(b.name)));
}
