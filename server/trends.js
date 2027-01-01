// Harsh's dashboard (meeting 3 Dec): the raw attendance trend of every hackathon, side by side.
// "Came" = 1+ minute in that Zoom class, paid or not (Harsh's rule, CEO dashboard plan + insights, 3 Dec): the pure
// trend, before any matching. Visits under 1 minute are left out of every number and list; minutes are separate.
// % = of the group's first week. Straight and Side are separate groups and are never mixed.
import { WEEKS } from "./model.js";

export const ATTENDED_MIN = 1;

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
      if (p.totalMinutes < ATTENDED_MIN) continue;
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
    // Kundan review 1 Jan F01: the Overview table showed joined ÷ week 1 while the Retention tab showed paid ÷ paid,
    // so one week read 55% on one screen and 56% / 74% on the next. Each row also carries the Retention tab's own
    // numbers (paid learners who came to any class that week, the rule minutes; ÷ the group's paid learners), so the
    // Overview can print both, each under its own name.
    const ps = m.batch?.phaseSummary?.[region]?.[flute === "side" ? "p2" : "p1"] || null;
    rows.push({
      paid: ps ? ps.paid : null,
      paidCame: ps ? (ps.weeklyAnyAttended || []).slice(0, WEEKS) : null,
      batchId: m.batch.id,
      groupStart: group ? group.startDate : null,
      label: group ? group.shortName || group.startDate : `Before ${m.batch.shortName}`,
      ranIn: m.batch.shortName,
      weeks
    });
  });
  return { flute, type, region, weekOffset: flute === "side" ? WEEKS : 0, rows };
}

const PHASE_OF = { straight: "Phase 1", side: "Phase 2" };

/**
 * Weekly hackathon health (Harsh's overview): for each flute, the latest week of Learning, Practice and Q&A
 * against week 1 and the week before, plus how many Learning people also came to Practice / Q&A that week.
 */
export function weeklyHealth(m, region = "All", { opened = null } = {}) {
  const out = { region };
  for (const [flute, phase] of Object.entries(PHASE_OF)) {
    const held = m.sessions.filter(s => s.phase === phase && s.status === "Synced");
    if (!held.length) { out[flute] = null; continue; }
    const week = Math.max(...held.map(s => s.week));
    const weeksOf = key => [1, 2, 3, 4, 5, 6, 7].filter(w => heldWeek(m, phase, w, TREND_TYPES[key]));
    const keysOf = (key, w) => new Set([...weekPeople(m, phase, w, TREND_TYPES[key])].filter(([, x]) => inRegion(region, x)).map(([k]) => k));
    const cards = {};
    for (const key of ["learning", "practice", "qa"]) {
      // Each class type shows its own latest week that ran (Thursday may not have run yet this week), never a blank
      const ran = weeksOf(key);
      if (!ran.length) { cards[key] = { week: null, came: null, firstWeek: null, base: null, prev: null }; continue; }
      const w = ran[ran.length - 1];
      // How many of the people who joined are this flute's own paid learners (the number the other pages count)
      const roster = new Set((m.learners || []).filter(l => l.phase === phase && l.status !== "refunded").map(l => l.id));
      const joined = [...weekPeople(m, phase, w, TREND_TYPES[key])].filter(([, x]) => inRegion(region, x));
      const paid = joined.filter(([, x]) => roster.has(x.p.learnerId)).length;
      // Minutes per person who joined (Harsh, 9 Dec: engagement per viewer as small text under the count)
      const avgMinutes = joined.length ? Math.round(joined.reduce((t, [, x]) => t + x.minutes, 0) / joined.length) : null;
      // Kundan, 9 Dec: next to how many joined the class, how many of them have opened GoSurila (signed in at least once)
      const gosurila = opened ? joined.filter(([, x]) => opened(x.p)).length : null;
      cards[key] = {
        week: w, came: keysOf(key, w).size, paid, avgMinutes, gosurila, firstWeek: ran[0], base: keysOf(key, ran[0]).size,
        prev: ran.includes(w - 1) ? keysOf(key, w - 1).size : null,
        // Harsh 28 Dec "week 2 actual return": of the people at its first week, how many came again in the second week
        back2: ran.includes(ran[0] + 1) ? (() => { const a = keysOf(key, ran[0]), b = keysOf(key, ran[0] + 1); return { of: a.size, came: [...a].filter(k => b.has(k)).length }; })() : null
      };
    }
    // Of the people at class A in a week, how many also came to class B that week: the latest week both ran
    const conv = (a, b) => {
      const both = weeksOf(a).filter(w => weeksOf(b).includes(w));
      if (!both.length) return null;
      const w = both[both.length - 1], A = keysOf(a, w), B = keysOf(b, w);
      return A.size ? { week: w, of: A.size, both: [...A].filter(k => B.has(k)).length } : null;
    };
    out[flute] = { week, cards, conversion: { learningToPractice: conv("learning", "practice"), practiceToQa: conv("practice", "qa"), learningToQa: conv("learning", "qa") } };
  }
  return out;
}

/**
 * Engagement levels (Harsh's "cohort engagement"): share of the flute's held sessions each person joined.
 * Core 75–100%, Engaged 50–74%, Active 25–49%, Light below 25%.
 */
export const ENGAGEMENT_LEVELS = [["core", 75], ["engaged", 50], ["active", 25], ["light", 0]];
function engagementPeople(m, flute, region = "All") {
  const phase = PHASE_OF[flute] || "Phase 1";
  const held = m.sessions.filter(s => s.phase === phase && s.status === "Synced");
  const people = new Map();
  for (const s of held) {
    const kind = s.type === "Sunday Learning" ? "learn" : s.type === "Tuesday Practice" ? "pract" : "qa";
    for (const p of m.sessionDetail.get(s.id)?.participants || []) {
      if (p.totalMinutes < ATTENDED_MIN || !inRegion(region, { region: p.region || "Unknown" })) continue;
      let x = people.get(p.personKey);
      if (!x) people.set(p.personKey, (x = { p, region: p.region || "Unknown", sessions: 0, learn: 0, pract: 0, qa: 0, share: 0, minutes: 0 }));
      x.sessions++; x[kind]++; x.minutes += p.totalMinutes;
      x.share += s.durationMin ? Math.min(1, p.totalMinutes / s.durationMin) : 0;
    }
  }
  for (const x of people.values()) {
    x.consumption = held.length ? Math.round((x.sessions / held.length) * 100) : 0;
    x.level = ENGAGEMENT_LEVELS.find(([, min]) => x.consumption >= min)[0];
  }
  return { held: held.length, people };
}
export function engagement(m, flute = "straight", region = "All") {
  const { held, people } = engagementPeople(m, flute, region);
  const all = [...people.values()];
  const avg = (arr, f) => (arr.length ? Math.round((arr.reduce((t, x) => t + f(x), 0) / arr.length) * 10) / 10 : null);
  const levels = ENGAGEMENT_LEVELS.map(([key]) => {
    const g = all.filter(x => x.level === key);
    return { key, count: g.length, avgSessions: avg(g, x => x.sessions), avgConsumption: avg(g, x => x.consumption),
      avgEngagement: avg(g, x => (x.sessions ? (x.share / x.sessions) * 100 : 0)), learn: avg(g, x => x.learn), pract: avg(g, x => x.pract), qa: avg(g, x => x.qa) };
  });
  const bySessions = Array.from({ length: held }, (_, i) => all.filter(x => x.sessions === i + 1).length);
  return { flute, held, total: all.length, levels, bySessions };
}

/** People of one engagement level, or with exactly `sessions` sessions joined, most sessions first. */
export function engagementList(m, { flute = "straight", level = null, sessions = null, region = "All" }, learnerById = new Map()) {
  const { people } = engagementPeople(m, flute, region);
  return [...people.values()]
    .filter(x => (level ? x.level === level : true) && (sessions ? x.sessions === sessions : true))
    .map(x => {
      const l = x.p.learnerId != null ? learnerById.get(x.p.learnerId) : null;
      return { name: l?.name || x.p.learnerName || x.p.zoomName || "Unknown", phone: l?.phone || "", email: l?.email || x.p.zoomEmail || "",
        paid: x.p.learnerId != null, learnerId: x.p.learnerId ?? null, region: x.region, sessions: x.sessions, consumption: x.consumption, minutes: x.minutes };
    })
    .sort((a, b) => b.sessions - a.sessions || b.minutes - a.minutes || String(a.name).localeCompare(String(b.name)));
}

/**
 * At risk after week 1 (insights 3 Dec): came to the week-1 Sunday class, stayed under 45 minutes and came to
 * neither Tuesday nor Thursday that week. In the 5 Jul, 23 Aug and 11 Oct batches 82–88% of them did not come to
 * the week-2 Sunday (against 43–52% of everyone). Straight Flute, where the week-2 cliff is.
 */
export const RISK_SHORT_MINUTES = 45;
function weekOneRiskKeys(m, flute, region = "All") {
  const phase = PHASE_OF[flute] || "Phase 1";
  if (!heldWeek(m, phase, 1, TREND_TYPES.learning)) return null;
  // The Region filter scopes the card and its people (audit 7 Dec evening: India still showed the all-region 380 of 1,749)
  const sun = new Map([...weekPeople(m, phase, 1, TREND_TYPES.learning)].filter(([, x]) => inRegion(region, x)));
  const practice = weekPeople(m, phase, 1, ["Tuesday Practice", "Thursday Q&A"]);
  const flagged = [...sun].filter(([k, x]) => !practice.has(k) && x.minutes < RISK_SHORT_MINUTES);
  return { phase, sun, practice, flagged };
}
export function weekOneRisk(m, flute = "straight", region = "All") {
  const r = weekOneRiskKeys(m, flute, region);
  if (!r) return null;
  const out = {
    flute, region, came: r.sun.size, flagged: r.flagged.length,
    skippedPractice: [...r.sun.keys()].filter(k => !r.practice.has(k)).length,
    short: [...r.sun.values()].filter(x => x.minutes < RISK_SHORT_MINUTES).length,
    // Before Tuesday's class nobody can have skipped it: the card then says only "under 45 min on Sunday" (audit 7 Dec)
    practiceHeld: heldWeek(m, r.phase, 1, ["Tuesday Practice", "Thursday Q&A"]),
    week2Held: heldWeek(m, r.phase, 2, TREND_TYPES.learning), flaggedLost: null, othersLost: null
  };
  if (out.week2Held) {
    const w2 = weekPeople(m, r.phase, 2, TREND_TYPES.learning);
    const flaggedKeys = new Set(r.flagged.map(([k]) => k));
    out.flaggedLost = r.flagged.filter(([k]) => !w2.has(k)).length;
    const others = [...r.sun.keys()].filter(k => !flaggedKeys.has(k));
    out.others = others.length;
    out.othersLost = others.filter(k => !w2.has(k)).length;
  }
  return out;
}
export function weekOneRiskPeople(m, flute = "straight", learnerById = new Map(), region = "All") {
  const r = weekOneRiskKeys(m, flute, region);
  if (!r) return [];
  const w2 = heldWeek(m, r.phase, 2, TREND_TYPES.learning) ? weekPeople(m, r.phase, 2, TREND_TYPES.learning) : null;
  return r.flagged.map(([, x]) => {
    const l = x.p.learnerId != null ? learnerById.get(x.p.learnerId) : null;
    return { name: l?.name || x.p.learnerName || x.p.zoomName || "Unknown", phone: l?.phone || "", email: l?.email || x.p.zoomEmail || "",
      paid: x.p.learnerId != null, learnerId: x.p.learnerId ?? null, region: x.region, minutes: x.minutes, cameWeek2: w2 ? w2.has(x.p.personKey) : null };
  }).sort((a, b) => b.minutes - a.minutes || String(a.name).localeCompare(String(b.name)));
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
  else if (/^both-(practice|qa)$/.test(bucket)) { // Learning → Practice / → Q&A (29 Dec): of this class that week, also at the other class
    const other = pick(weekPeople(m, phase, week, TREND_TYPES[bucket.slice(5)]));
    keys = [...now.keys()].filter(k => other.has(k));
  }
  else keys = [];
  const weeksCame = new Map();
  for (let w = 1; w <= week; w++) for (const k of weekPeople(m, phase, w, types).keys()) weeksCame.set(k, (weeksCame.get(k) || 0) + 1);
  return keys.map(k => {
    const x = now.get(k) || before.get(k);
    const l = x.p.learnerId != null ? learnerById.get(x.p.learnerId) : null;
    return {
      name: l?.name || x.p.learnerName || x.p.zoomName || "Unknown",
      phone: l?.phone || "", email: l?.email || x.p.zoomEmail || "",
      paid: x.p.learnerId != null, learnerId: x.p.learnerId ?? null, region: x.region,
      minutesBefore: before.get(k)?.minutes ?? 0, minutesNow: now.get(k)?.minutes ?? 0,
      weeksCame: weeksCame.get(k) || 0
    };
  }).sort((a, b) => b.minutesBefore - a.minutesBefore || b.weeksCame - a.weeksCame || String(a.name).localeCompare(String(b.name)));
}

/**
 * Where the people at a Side Flute class came from (Kundan, 6 Dec): the Side group is the previous batch's
 * Straight group, so each joiner is sorted into one origin, and that group is split by how many of their
 * 7 Straight weeks they came to. ctx: prevStraight Map(learnerId -> {weeksAttended, heldWeeks, weeks}),
 * olderStraight Map(learnerId -> short name of an older Straight group), curStraight Set(learnerId), prevLabel.
 */
export const SIDE_ORIGINS = ["side", "older", "newStraight", "otherPaid", "unmatched"];
export const STRAIGHT_BANDS = [["all", 7, 7], ["most", 5, 6], ["half", 3, 4], ["few", 1, 2], ["none", 0, 0]];
export function sideOrigin(m, ctx, { week = null, type = "learning", region = "All" } = {}, learnerById = null) {
  const types = TREND_TYPES[type] || TREND_TYPES.learning;
  const ran = [1, 2, 3, 4, 5, 6, 7].filter(w => heldWeek(m, "Phase 2", w, types));
  if (!ran.length) return null;
  const w = week && ran.includes(week) ? week : ran[ran.length - 1];
  const came = [...weekPeople(m, "Phase 2", w, types)].filter(([, x]) => inRegion(region, x));
  const bandOf = n => STRAIGHT_BANDS.find(([, lo, hi]) => n >= lo && n <= hi)[0];
  const people = came.map(([, x]) => {
    const id = x.p.learnerId;
    const prev = id != null ? ctx.prevStraight.get(id) : null;
    const origin = id == null ? "unmatched" : prev ? "side" : ctx.curStraight.has(id) ? "newStraight" : ctx.olderStraight.has(id) ? "older" : "otherPaid";
    const row = {
      origin, minutes: x.minutes, region: x.region,
      straightWeeks: prev ? prev.weeksAttended : null, straightPattern: prev ? prev.weeks : null, band: prev ? bandOf(prev.weeksAttended) : null,
      fromGroup: origin === "older" ? ctx.olderStraight.get(id) : origin === "side" ? ctx.prevLabel : null
    };
    if (learnerById) {
      const l = id != null ? learnerById.get(id) : null;
      Object.assign(row, { name: l?.name || x.p.learnerName || x.p.zoomName || "Unknown", phone: l?.phone || "", email: l?.email || x.p.zoomEmail || "", learnerId: id ?? null, paymentDate: l?.paymentDate || "" });
    }
    return row;
  });
  const count = f => people.filter(f).length;
  const olderGroups = {};
  for (const x of people) if (x.origin === "older") olderGroups[x.fromGroup] = (olderGroups[x.fromGroup] || 0) + 1;
  const group = [...ctx.prevStraight.values()];
  return {
    week: w, weekLabel: w + WEEKS, type, region, total: people.length, prevLabel: ctx.prevLabel, curLabel: m.batch.shortName,
    origins: Object.fromEntries(SIDE_ORIGINS.map(o => [o, count(x => x.origin === o)])),
    // Of the Side group at this class, how many restarted Straight Flute this batch (they are counted in Straight there)
    restartedStraight: came.filter(([, x]) => x.p.learnerId != null && ctx.prevStraight.has(x.p.learnerId) && ctx.curStraight.has(x.p.learnerId)).length,
    bands: Object.fromEntries(STRAIGHT_BANDS.map(([b]) => [b, count(x => x.band === b)])),
    // The whole Side group (paid in the previous Straight), per band: how many there are, to read "came" against
    // Kundan review 1 Jan F04: with Region = Overseas the bars read "7 of 242": Overseas people over the whole group.
    // The group follows the Region filter too (an entry with no region is counted only under All).
    groupBands: Object.fromEntries(STRAIGHT_BANDS.map(([b]) => [b, group.filter(r => inRegion(region, r) && bandOf(r.weeksAttended) === b).length])),
    olderGroups,
    people: learnerById ? people.sort((a, b) => SIDE_ORIGINS.indexOf(a.origin) - SIDE_ORIGINS.indexOf(b.origin) || (b.straightWeeks ?? -1) - (a.straightWeeks ?? -1) || b.minutes - a.minutes || String(a.name).localeCompare(String(b.name))) : undefined
  };
}
