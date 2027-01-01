// Loads rows from Postgres and builds (and caches) the analytics model per batch.
// Any change (sync, review decision, settings, import) calls refresh(): new numbers are built in the background.
import { AsyncLocalStorage } from "node:async_hooks";
import { q, q1 } from "./db.js";
import { buildBatchModel, phase1Attendees, activeLearners, DEFAULT_RULES, WEEKS, batchCalendar, batchStatus, buildJourney, buildSideJourney, FLUTE_NAME, CALL_LISTS, weekCame } from "./model.js";
import { suggestLearners, nameEmailCandidates, sameFirstName, regionFor, normEmail, phoneKey, fixEmailTypos } from "./match.js";
import { todayIst, addDays, fmtShortDate } from "./time.js";
import { loadZoomAccounts } from "./zoom.js";
import { isStaff, isStaffEmail, autoStaffReason } from "./staff.js";
import { buildTrends, movementPeople, weeklyHealth, engagement, engagementList, weekOneRisk, weekOneRiskPeople, sideOrigin } from "./trends.js";

// Everything built from the data lives in one "copy" (gen). Pages read the live copy. After the hourly sync, a new
// copy is built on the side while pages keep answering from the old one, then it takes over (Sai, 15 Dec: "after
// login it is still taking too much time to load data"; the sync used to throw the copy away, so whoever came next
// waited ~20 s for a rebuild, 24 times a day). The same at midnight, when statuses change with the date.
const newGen = () => ({ cache: new Map(), common: null, lite: null });
let live = newGen();
const building = new AsyncLocalStorage(); // the copy being built, for everything that runs inside refresh()
const G = () => building.getStore() || live;
let epoch = 0, refreshing = null, queued = null;

/** Drop the copy now: the next page waits for a full rebuild (tests; pages use refresh). */
export function invalidate() {
  epoch++;
  live = newGen();
}

/**
 * Build a new copy in the background and swap it in when it's ready; until then pages use the old one.
 * Resolves once a copy that includes every change made before the call is live. A build already running may have
 * read the data before this change, so calls meanwhile share one more build after it (Sai, 15 Dec: someone working
 * Check names used to throw everyone's numbers away with each click). If invalidate() runs meanwhile, the new copy
 * is thrown away.
 */
export function refresh() {
  if (refreshing) {
    if (!queued) { let done; queued = new Promise(r => { done = r; }); queued.done = done; }
    return queued;
  }
  const startEpoch = epoch;
  const next = newGen();
  refreshing = building.run(next, warmAll)
    .then(() => { if (epoch === startEpoch) live = next; }, e => console.error("Background rebuild failed (pages keep the old copy):", e.message))
    .finally(() => {
      refreshing = null;
      if (queued) { const after = queued; queued = null; refresh().then(after.done); }
    });
  return refreshing;
}

/** The live copy is from an earlier day (statuses depend on the date): build today's in the background. */
export function refreshIfNewDay() {
  const c = live.common;
  if (c && c.today !== todayIst()) refresh();
}

// Let waiting requests in. The database here (PGlite) answers without ever letting other work run in between, so a
// whole rebuild used to hold every page for ~8 s; with a pause between steps the longest hold is one step (~1.5 s).
const breathe = () => new Promise(r => setImmediate(r));

/** What the Dashboard opens with: the current batch, its 'names to check' count and the trend graph. */
async function warmAll() {
  const id = await defaultBatchId();
  if (!id) return;
  await overview(id);
  await breathe();
  await reviewCount(id);
  await breathe();
  await trends({ flute: "straight", type: "learning", region: "All" });
}

/**
 * Batches + rules only (two tiny queries). The first screen needs just this, so the app opens fast;
 * the 30k+ learner rows are loaded later by loadCommon, when a page needs the numbers.
 */
async function loadLite() {
  const g = G();
  if (g.lite && g.lite.today === todayIst()) return g.lite;
  const [rules, batches] = await Promise.all([
    getRules(),
    q(`SELECT id, name, to_char(start_date, 'YYYY-MM-DD') AS "startDate", break_weeks AS "breakWeeksJson" FROM batches ORDER BY start_date`)
  ]);
  for (const b of batches) {
    try { b.breakWeeks = JSON.parse(b.breakWeeksJson || "[]"); } catch { b.breakWeeks = []; }
    delete b.breakWeeksJson;
  }
  g.lite = { rules, batches, today: todayIst() };
  return g.lite;
}

/** Start building the current batch in the background, so the first page's numbers are ready sooner. */
export function warmUp() {
  defaultBatchId().then(id => (id ? overview(id) : null)).catch(() => { /* a page will retry */ });
}

export async function getRules() {
  const row = await q1(`SELECT value FROM settings WHERE key = 'rules'`);
  return { ...DEFAULT_RULES, ...(row?.value || {}) };
}

export async function saveRules(rules) {
  const clean = {};
  for (const [k, def] of Object.entries(DEFAULT_RULES)) {
    if (!(k in rules)) continue;
    if (Array.isArray(def)) clean[k] = (Array.isArray(rules[k]) ? rules[k] : []).map(String);
    else {
      const n = Number(rules[k]);
      if (!Number.isFinite(n) || n < 0 || n > 600) throw Object.assign(new Error(`Invalid value for ${k}`), { status: 400 });
      clean[k] = Math.round(n);
    }
  }
  const merged = { ...(await getRules()), ...clean };
  await q(`INSERT INTO settings (key, value) VALUES ('rules', $1) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`, [JSON.stringify(merged)]);
  return merged;
}

async function loadCommon() {
  const g = G();
  // Statuses depend on the date: an earlier day's copy keeps answering while today's is built (refresh)
  if (g.common && g.common.today !== todayIst()) { if (g === live) refresh(); return g.common; }
  if (g.common) return g.common;
  await breathe();
  const [allLearners, linkRows, dncRows, rules, batches, staffOverrides] = await Promise.all([
    q(`SELECT id, name, email, phone, country, to_char(payment_date, 'YYYY-MM-DD') AS "paymentDate", platform, status FROM learners`),
    q(`SELECT identity_key, decision, learner_id, decided_at FROM identity_links`),
    q(`SELECT key FROM dnc`),
    getRules(),
    q(`SELECT id, name, to_char(start_date, 'YYYY-MM-DD') AS "startDate", break_weeks AS "breakWeeksJson" FROM batches ORDER BY start_date`),
    getStaffOverrides()
  ]);
  await breathe();
  // Staff and test buyers are not learners: left out of every count, list and match (audit 7 Dec)
  for (const l of allLearners) l.staff = isStaff(l, staffOverrides);
  const learners = allLearners.filter(l => !l.staff);
  const staffEmails = new Set(allLearners.filter(l => l.staff && l.email).map(l => normEmail(l.email)));
  const links = new Map(linkRows.map(r => [r.identity_key, { decision: r.decision, learnerId: r.learner_id, decidedAt: r.decided_at }]));
  for (const b of batches) {
    try { b.breakWeeks = JSON.parse(b.breakWeeksJson || "[]"); } catch { b.breakWeeks = []; }
    delete b.breakWeeksJson;
  }
  let syncErrors = new Map();
  try {
    const sync = await import("./sync.js");
    if (sync.lastErrorsByAccount) syncErrors = await sync.lastErrorsByAccount();
  } catch { /* sync module not ready yet */ }
  g.common = { learners, allLearners, staffEmails, staffOverrides, links, dnc: new Set(dncRows.map(r => r.key)), rules, batches, syncErrors, today: todayIst() };
  return g.common;
}

export async function getStaffOverrides() {
  const row = await q1(`SELECT value FROM settings WHERE key = 'staff'`);
  try { return row ? (typeof row.value === "string" ? JSON.parse(row.value) : row.value) || {} : {}; } catch { return {}; }
}
/** Admin: mark (true), unmark (false) or reset to the automatic rule (null) one learner as staff or test. */
export async function setStaff(learnerId, value) {
  const o = await getStaffOverrides();
  if (value === null) delete o[String(learnerId)]; else o[String(learnerId)] = !!value;
  await q(`INSERT INTO settings (key, value) VALUES ('staff', $1) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`, [JSON.stringify(o)]);
  return o;
}
/** Ids of everyone counted as staff or test now (Customers hides them by default), with why. */
export async function staffPeople() {
  const c = await loadCommon();
  return c.allLearners.filter(l => l.staff).map(l => ({ id: l.id, name: l.name, email: l.email, phone: l.phone, paymentDate: l.paymentDate,
    reason: typeof c.staffOverrides[String(l.id)] === "boolean" ? "marked by an Admin" : autoStaffReason(l) }));
}

export async function listBatches() {
  return (await loadLite()).batches;
}

// A batch's Zoom rows are read once and shared by its shallow and full model (Kundan, 14 Dec: the Dashboard
// fetched the same 20k+ rows twice per batch). The four reads go out together, not one after another.
function loadBatchInputs(batch) {
  const key = `inputs:${batch.id}`;
  const cache = G().cache;
  if (cache.has(key)) return cache.get(key);
  const promise = (async () => {
    await breathe();
    const [meetings, instances, rows, registrants] = await Promise.all([
      q(`SELECT id, slot, zoom_account AS "zoomAccount", meeting_id AS "meetingId", start_time AS "startTime", duration_min AS "durationMin", host_email AS "hostEmail"
           FROM batch_meetings WHERE batch_id = $1`, [batch.id]),
      q(`SELECT i.uuid, i.batch_meeting_id AS "batchMeetingId", i.start_time AS "startTime", i.end_time AS "endTime"
           FROM zoom_instances i JOIN batch_meetings m ON m.id = i.batch_meeting_id WHERE m.batch_id = $1`, [batch.id]),
      q(`SELECT p.instance_uuid AS "instanceUuid", p.name, p.email, p.registrant_id AS "registrantId",
                p.join_time AS "joinTime", p.leave_time AS "leaveTime"
           FROM zoom_participants p
           JOIN zoom_instances i ON i.uuid = p.instance_uuid
           JOIN batch_meetings m ON m.id = i.batch_meeting_id
          WHERE m.batch_id = $1`, [batch.id]),
      q(`SELECT meeting_id AS "meetingId", registrant_id AS "registrantId", email, first_name AS "firstName",
                last_name AS "lastName", phone FROM zoom_registrants
          WHERE meeting_id IN (SELECT meeting_id FROM batch_meetings WHERE batch_id = $1 AND meeting_id <> '')`, [batch.id])
    ]);
    return { meetings, instances, rows, registrants };
  })();
  cache.set(key, promise);
  promise.catch(() => cache.delete(key));
  return promise;
}

async function modelFor(batchId, { shallow = false } = {}) {
  const key = `${batchId}:${shallow ? "shallow" : "full"}`;
  const cache = G().cache;
  if (cache.has(key)) return cache.get(key);
  const promise = (async () => {
    const c = await loadCommon();
    const batch = c.batches.find(b => b.id === Number(batchId));
    if (!batch) return null;
    let nextBatchPhase1People = new Set();
    let prevBatchPhase1People = null; // shallow models don't check Side Flute (their Straight group doesn't depend on it)
    if (!shallow) {
      const next = c.batches.find(b => b.startDate > batch.startDate);
      if (next) {
        const nm = await modelFor(next.id, { shallow: true });
        if (nm) nextBatchPhase1People = phase1Attendees(nm);
      }
      // Side Flute = the previous batch's Straight group continuing. No previous batch in the CRM = nobody can be matched.
      prevBatchPhase1People = new Set();
      const prev = [...c.batches].reverse().find(b => b.startDate < batch.startDate);
      if (prev) {
        const full = cache.get(`${prev.id}:full`)?.ready; // same Straight group, reuse if already built
        const pm = full || await modelFor(prev.id, { shallow: true });
        if (pm) for (const l of pm.learners) if (l.phase === "Phase 1") prevBatchPhase1People.add(`learner:${l.id}`);
      }
    }
    // Repeat students: came (20+ min) to the Straight Flute of an earlier batch. Latest earlier batch wins.
    const earlierStraightCame = new Map();
    if (!shallow) {
      for (const b of c.batches.filter(x => x.startDate < batch.startDate)) {
        const pm = cache.get(`${b.id}:full`)?.ready || await modelFor(b.id, { shallow: true });
        if (pm) for (const l of pm.learners) if (l.phase === "Phase 1" && l.weeksAttended > 0) earlierStraightCame.set(l.id, b.startDate);
      }
    }
    const inputs = await loadBatchInputs(batch);
    await breathe();
    return buildBatchModel({ batch, ...inputs, learners: c.learners, links: c.links, dnc: c.dnc, rules: c.rules, today: c.today, nextBatchPhase1People, prevBatchPhase1People, earlierStraightCame, syncErrors: c.syncErrors });
  })();
  promise.then(m => { promise.ready = m; }, () => {});
  cache.set(key, promise);
  promise.catch(() => cache.delete(key));
  return promise;
}

export const getBatchModel = batchId => modelFor(batchId);

/** The batch's sessions with joined / paid / % recounted for one region (India, Overseas); All = as built. */
export function sessionsForRegion(m, region) {
  if (!["India", "Overseas"].includes(region)) return m.sessions;
  const rules = m.rules;
  const roster = { "Phase 1": new Set(), "Phase 2": new Set() };
  for (const l of m.learners) if (l.status !== "refunded" && l.region === region) roster[l.phase]?.add(l.id);
  const k = { "Phase 1": "p1", "Phase 2": "p2" };
  return m.sessions.map(s => {
    const d = m.sessionDetail.get(s.id);
    if (!d || s.joined == null) return { ...s, cohort: m.batch.phaseSummary[region]?.[k[s.phase]]?.paid ?? s.cohort };
    const inR = d.participants.filter(p => p.region === region);
    const paid = inR.filter(p => p.totalMinutes >= rules.attendedMinMinutes && roster[s.phase].has(p.learnerId)).length;
    const joined = inR.filter(p => p.totalMinutes >= 1).length;
    const unmatched = inR.filter(p => p.learnerId == null && p.totalMinutes >= rules.attendedMinMinutes).length;
    return { ...s, region, joined, joinedAny: inR.length, attended: paid, paidAttended: paid, unmatchedAttended: unmatched,
      otherPhaseAttended: Math.max(0, joined - paid - unmatched), cohort: m.batch.phaseSummary[region]?.[k[s.phase]]?.paid ?? null };
  });
}
/** The batch model only if it's already built (never waits); otherwise starts building it and returns null. */
export function readyBatchModel(batchId) {
  const p = G().cache.get(`${Number(batchId)}:full`);
  if (p) return p.ready || null;
  modelFor(Number(batchId)).catch(() => {});
  return null;
}

export async function defaultBatchId() {
  const c = await loadLite();
  if (!c.batches.length) return null;
  const today = c.today;
  const active = [...c.batches].reverse().find(b => b.startDate <= today && today <= batchCalendar(b).lastDay);
  if (active) return active.id;
  const started = [...c.batches].reverse().find(b => b.startDate <= today);
  return (started || c.batches[0]).id;
}

// The batch picker only needs dates/status, so don't build every batch's full model (that took ~13 s cold with 4 batches)
export async function batchSummaries() {
  const c = await loadLite();
  const counts = new Map((await q(
    `SELECT bm.batch_id AS "batchId", count(DISTINCT bm.id)::int AS meetings, count(zi.uuid)::int AS instances
       FROM batch_meetings bm LEFT JOIN zoom_instances zi ON zi.batch_meeting_id = bm.id GROUP BY bm.batch_id`)).map(r => [r.batchId, r]));
  return c.batches.map(b => {
    const cal = batchCalendar(b);
    const status = batchStatus(b, c.today);
    return {
      id: b.id, name: b.name || `Batch starting ${fmtShortDate(b.startDate)}`, shortName: fmtShortDate(b.startDate),
      startDate: b.startDate, endDate: cal.lastDay, breakWeeks: cal.breaks, status, totalWeeks: WEEKS,
      hasData: (counts.get(b.id)?.instances || 0) > 0, meetingsConfigured: counts.get(b.id)?.meetings || 0
    };
  });
}

export async function overview(batchId) {
  const m = await modelFor(batchId);
  if (!m) return null;
  const c = await loadCommon();
  const prev = [...c.batches].reverse().find(b => b.startDate < m.batch.startDate);
  let prevBatch = null;
  // Journey funnel per group (paid → week 1 → week 4 → week 7 → joined Side (week 8) → finished Side (week 14)).
  // The Straight group of this batch has only its first 7 weeks so far; the Side group's weeks 1–7 are in the previous batch.
  const came = (row, w) => weekCame(row?.weeks?.[w - 1], c.rules);
  const stageOne = s => ({ paid: s.paid, w1: s.w1AnyAttended, w4: s.weeklyAnyAttended[3], w7: s.weeklyAnyAttended[6] });
  const funnels = {
    straight: { cohort: m.batch.startDate, ...stageOne(m.batch.phaseSummary.All.p1), joinedSide: null, finishedSide: null }
  };
  if (prev) {
    const pm = await modelFor(prev.id);
    const sideRow = new Map(m.learners.filter(r => r.phase === "Phase 2" && r.status !== "refunded").map(r => [r.id, r]));
    const prevStraight = pm.learners.filter(r => r.phase === "Phase 1" && r.status !== "refunded");
    const cameW7 = prevStraight.filter(r => came(r, 7));
    funnels.side = {
      cohort: prev.startDate, ...stageOne(pm.batch.phaseSummary.All.p1),
      joinedSide: m.batch.phaseSummary.All.p2.w1AnyAttended,
      // Stage 1 → Stage 2, the first real sale: of the people who came in week 7, how many came in week 8
      w7ToW8: { of: cameW7.length, came: cameW7.filter(r => came(sideRow.get(r.id), 1)).length },
      finishedSide: m.batch.phaseSummary.All.p2.finished,
      sideWeekNow: m.batch.phaseSummary.All.p2.anyWeek ? m.batch.phaseSummary.All.p2.anyWeek + WEEKS : null,
      sideNow: m.batch.phaseSummary.All.p2.anyWeek ? m.batch.phaseSummary.All.p2.weeklyAnyAttended[m.batch.phaseSummary.All.p2.anyWeek - 1] : null
    };
    const curve = s => (s.w1Attended && s.weeklyRetainedFromW1 ? s.weeklyRetainedFromW1.map(v => (v == null ? null : Math.round((v / s.w1Attended) * 100))) : null);
    const p1 = curve(pm.batch.phaseSummary.All.p1), p2 = curve(pm.batch.phaseSummary.All.p2);
    // Review 2 Dec: the Overview graph is "% of paid learners who came that week (any session)"
    const paidCurve = s => (s.paid ? s.weeklyAnyAttended.map(v => (v == null ? null : Math.round((v / s.paid) * 100))) : null);
    if (p1 || p2) prevBatch = { shortName: pm.batch.shortName, curve: { p1, p2 }, paidCurve: { p1: paidCurve(pm.batch.phaseSummary.All.p1), p2: paidCurve(pm.batch.phaseSummary.All.p2) } };
  }
  // Small lists carry only phase/region so the page can apply its Phase and Region filters to the counts
  const pr = r => ({ phase: r.phase, region: r.region });
  const live = m.learners.filter(r => r.status !== "refunded" && !r.doNotContact);
  const synced = m.sessions.filter(s => s.status === "Synced");
  const sundays = synced.filter(s => s.type === "Sunday Learning");
  const sundayDates = [...new Set(sundays.map(s => s.date))].sort();
  const latestSun = sundayDates[sundayDates.length - 1] || null;
  const prevSun = sundayDates[sundayDates.length - 2] || null;

  // Came back after a call: called between the last two Sundays, then came (20+ min) on the latest one
  let calledBack = [];
  if (latestSun && prevSun) {
    const called = await q(
      `SELECT DISTINCT learner_id AS id FROM call_logs
        WHERE batch_id = $1 AND (called_at AT TIME ZONE 'Asia/Kolkata')::date >= $2::date AND (called_at AT TIME ZONE 'Asia/Kolkata')::date < $3::date`,
      [batchId, prevSun, latestSun]);
    const cameIds = new Set();
    for (const s of sundays.filter(x => x.date === latestSun)) {
      for (const p of m.sessionDetail.get(s.id)?.participants || []) {
        if (p.learnerId != null && p.totalMinutes >= c.rules.attendedMinMinutes) cameIds.add(p.learnerId);
      }
    }
    const byId = new Map(live.map(r => [r.id, r]));
    calledBack = called.map(x => byId.get(x.id)).filter(Boolean).map(r => ({ ...pr(r), came: cameIds.has(r.id) }));
  }

  const upcoming = m.sessions.filter(s => s.status === "Upcoming").sort((a, b) => a.date.localeCompare(b.date) || String(a.scheduledTime || "").localeCompare(String(b.scheduledTime || "")));
  const sessionCard = s => s && ({
    id: s.id, date: s.date, day: s.day, type: s.type, phase: s.phase, week: s.week, weekLabel: s.weekLabel,
    time: s.startTime || s.scheduledTime || null, came: s.paidAttended ?? s.attended ?? null, avgMinutes: s.avgMinutes ?? null, cohort: s.cohort ?? null
  });
  const simple = {
    callList: m.lists.missedTwice.map(pr),
    // Today's calls: each call list's people (phase + region only), so the page can count them per view
    callLists: Object.fromEntries(CALL_LISTS.map(l => [l.key, (m.lists.callLists[l.key] || []).map(pr)])),
    unmatchedCount: await reviewCount(batchId),
    sideUnplaced: m.sideUnmatched.filter(x => !x.refunded).length,
    // Paid, never came: no session of 20+ min in this stage so far (same rule as the "Paid, never came" list)
    neverCame: m.learners.filter(r => r.status !== "refunded" && r.heldWeeks > 0 && r.weeksAttended === 0 && r.status !== "moved").map(pr),
    regular: live.filter(r => r.isRegular).map(pr),
    calledBack,
    latestSunday: latestSun,
    lastSessions: synced.slice(-6).reverse().map(sessionCard),
    nextSessions: upcoming.slice(0, 4).map(sessionCard)
  };
  return { batch: m.batch, prevBatch, alerts: await alerts(batchId), simple, funnels };
}

/**
 * The weekly call strip and the next-level view.
 * thisWeek = calls since the latest synced Sunday (for the coming Sunday).
 * lastWeek = calls between the two latest Sundays, and how many of those people came (20+ min) on the latest Sunday.
 * nextLevel = per flute: finished the stage (came in its last week), and the callers' next-level answers.
 */
export async function callStats(batchId) {
  const m = await modelFor(batchId);
  if (!m) return null;
  const c = await loadCommon();
  const sundays = [...new Set(m.sessions.filter(s => s.status === "Synced" && s.type === "Sunday Learning").map(s => s.date))].sort();
  const latest = sundays[sundays.length - 1] || null, before = sundays[sundays.length - 2] || null;
  const istDay = `(called_at AT TIME ZONE 'Asia/Kolkata')::date`;
  let rows = [];
  try {
    rows = await q(`SELECT learner_id AS "learnerId", phase, outcome, reason, next_level AS "nextLevel", wants_repeat AS "wantsRepeat", ${istDay}::text AS day
                      FROM call_logs WHERE batch_id = $1`, [batchId]);
  } catch {
    // Database not migrated yet (read-only check against an older schema): same numbers without the new answers
    rows = (await q(`SELECT learner_id AS "learnerId", phase, outcome, reason, ${istDay}::text AS day FROM call_logs WHERE batch_id = $1`, [batchId]));
  }
  const cameLatest = new Set();
  for (const s of m.sessions.filter(x => x.status === "Synced" && x.type === "Sunday Learning" && x.date === latest)) {
    for (const p of m.sessionDetail.get(s.id)?.participants || []) if (p.learnerId != null && p.totalMinutes >= c.rules.attendedMinMinutes) cameLatest.add(p.learnerId);
  }
  const reached = r => r.outcome.startsWith("Reached");
  const summarize = list => ({
    made: list.length,
    people: new Set(list.map(r => r.learnerId)).size,
    reached: list.filter(reached).length,
    willRejoin: list.filter(r => r.outcome === "Reached – will rejoin").length
  });
  const thisWeek = rows.filter(r => latest && r.day > latest);
  const lastWeek = rows.filter(r => latest && before && r.day > before && r.day <= latest);
  const lastPeople = [...new Set(lastWeek.map(r => r.learnerId))];
  const reasons = new Map();
  for (const r of [...thisWeek, ...lastWeek]) if (r.reason) reasons.set(r.reason, (reasons.get(r.reason) || 0) + 1);
  // The latest answer per learner counts for next level
  const latestAnswer = new Map();
  for (const r of rows) if (r.nextLevel) latestAnswer.set(`${r.learnerId}|${r.phase}`, r.nextLevel);
  const nextLevel = {};
  for (const [key, phase] of [["p1", "Phase 1"], ["p2", "Phase 2"]]) {
    const s = m.batch.phaseSummary.All[key];
    const answers = [...latestAnswer].filter(([k]) => k.endsWith(`|${phase}`)).map(([, v]) => v);
    nextLevel[key] = {
      flute: FLUTE_NAME[phase], paid: s.paid, finished: s.finished, lastWeek: s.anyWeek ? s.anyWeek + s.weekOffset : null,
      interested: answers.filter(a => a === "Interested").length, notNow: answers.filter(a => a === "Not now").length,
      notInterested: answers.filter(a => a === "Not interested").length,
      bought: null // TagMango gives only each buyer's latest product name, so "bought the next level" isn't known yet
    };
  }
  return {
    latestSunday: latest, sundayBefore: before,
    thisWeek: summarize(thisWeek),
    lastWeek: { ...summarize(lastWeek), cameOnSunday: lastPeople.filter(id => cameLatest.has(id)).length },
    topReasons: [...reasons].sort((a, b) => b[1] - a[1]).slice(0, 3).map(([reason, n]) => ({ reason, n })),
    nextLevel
  };
}

/** 14-week journey of the group that started in this batch (weeks 8–14 from the next batch's Phase 2). */
export async function journey(batchId, region = "All") {
  const c = await loadCommon();
  const batch = c.batches.find(b => b.id === Number(batchId));
  if (!batch) return null;
  const next = c.batches.find(b => b.startDate > batch.startDate);
  const cur = await modelFor(batch.id);
  const nm = next ? await modelFor(next.id) : null;
  return buildJourney(cur, nm, c.rules, region);
}

/** Side Flute of a batch: its Phase 2 people, weeks 1–7 from the previous batch, 8–14 from this one. */
export async function sideJourney(batchId, region = "All") {
  const c = await loadCommon();
  const batch = c.batches.find(b => b.id === Number(batchId));
  if (!batch) return null;
  const prev = [...c.batches].reverse().find(b => b.startDate < batch.startDate);
  const cur = await modelFor(batch.id);
  const pm = prev ? await modelFor(prev.id) : null;
  return buildSideJourney(pm, cur, c.rules, region);
}

/** Harsh's dashboard: the raw attendance trend of every hackathon for one flute, class type and region. */
export async function trends(opts) {
  const c = await loadCommon();
  const models = [];
  for (const b of c.batches) if (b.startDate <= c.today) models.push(await modelFor(b.id));
  return buildTrends(models, opts);
}

// A typo = one the CRM fixes (gmial.com, gmail.cpm …) or a misspelled Gmail it can't fix (gmai.lcom, gmai.cim)
const isTypoEmail = e => fixEmailTypos(e) !== e || /@(gmai|gmial|gmil|gmsil|gmqil|gmal|gamil|gnail|gmaill|g\.mail)\./.test(e);
/** This batch's paid learners (both flutes, the region) whose TagMango email has a typo (Sai, 7 Dec: was all 35k customers). */
function typoLearners(m, region) {
  return m.learners.filter(l => l.status !== "refunded" && (region === "All" || l.region === region) && normEmail(l.email) && isTypoEmail(normEmail(l.email)));
}
export async function typoPeopleOf(batchId, region = "All") {
  const m = await modelFor(batchId);
  if (!m) return null;
  return typoLearners(m, region).map(l => ({ learnerId: l.id, name: l.name, phone: l.phone || "", email: l.email, fixed: fixEmailTypos(normEmail(l.email)) !== normEmail(l.email) ? fixEmailTypos(normEmail(l.email)) : "", phase: l.phase, paid: true }))
    .sort((a, b) => String(a.name).localeCompare(String(b.name)));
}

export async function health(batchId, region = "All", { gosurila = null } = {}) {
  const m = await modelFor(batchId);
  if (!m) return null;
  // Trust strip: this batch's paid learners whose email has a typo (gmial.com, gmail.cpm …) — these break matching
  const typoEmails = typoLearners(m, region).length;
  // Names to check = the same queue (and number) as Setup › Check names
  // Who clears Check names (Setup), for the Overview "Today" strip
  const ownerRow = await q1(`SELECT value FROM settings WHERE key = 'review_owner'`);
  const reviewOwner = ownerRow ? (typeof ownerRow.value === "string" ? JSON.parse(ownerRow.value) : ownerRow.value) : null;
  // GoSurila (Kundan, 9 Dec): a joiner "opened GoSurila" = their paid email (or Zoom email) has a signed-in GoSurila account
  let opened = null;
  if (gosurila) {
    const emailOf = new Map(m.learners.map(l => [l.id, l.email]));
    const on = e => !!(e && gosurila.get(normEmail(e))?.activated);
    // Paid email or the email they used on Zoom (audit 9 Dec: a learner who signed in with their Zoom email counted as not)
    opened = p => on(p.learnerId != null ? emailOf.get(p.learnerId) : null) || on(p.zoomEmail);
  }
  return { ...weeklyHealth(m, region, { opened }), gosurilaOn: !!gosurila, dataHealth: { typoEmails, unmatched: await reviewCount(batchId), reviewOwner } };
}
export async function weekOneRiskOf(batchId, region = "All") {
  const m = await modelFor(batchId);
  return m ? { risk: weekOneRisk(m, "straight", region) } : null;
}
export async function weekOneRiskPeopleOf(batchId, region = "All") {
  const m = await modelFor(batchId);
  if (!m) return null;
  const c = await loadCommon();
  return weekOneRiskPeople(m, "straight", new Map(c.learners.map(l => [l.id, l])), region);
}
export async function engagementOf(batchId, flute, region = "All") {
  const m = await modelFor(batchId);
  return m ? engagement(m, flute, region) : null;
}

/** Where the people at a Side Flute class came from, and how they did in their Straight weeks (Kundan, 6 Dec). */
export async function sideOriginOf(batchId, opts = {}, withPeople = false) {
  const m = await modelFor(batchId);
  if (!m) return null;
  const c = await loadCommon();
  const earlier = c.batches.filter(b => b.startDate < m.batch.startDate).sort((a, b) => a.startDate.localeCompare(b.startDate));
  const prevB = earlier[earlier.length - 1] || null;
  const straightOf = async b => (G().cache.get(`${b.id}:full`)?.ready || await modelFor(b.id, { shallow: true }))?.learners.filter(l => l.phase === "Phase 1") || [];
  const prevStraight = new Map();
  if (prevB) for (const l of await straightOf(prevB)) {
    prevStraight.set(l.id, { region: l.region, weeksAttended: l.weeksAttended, heldWeeks: l.heldWeeks, weeks: l.weeks.map(w => (w.status === "upcoming" ? null : weekCame(w, c.rules) ? 1 : 0)) });
  }
  const olderStraight = new Map(); // learnerId -> the latest older Straight group they were paid in
  for (const b of earlier.slice(0, -1)) for (const l of await straightOf(b)) olderStraight.set(l.id, fmtShortDate(b.startDate));
  const curStraight = new Set(m.learners.filter(l => l.phase === "Phase 1").map(l => l.id));
  const out = sideOrigin(m, { prevStraight, olderStraight, curStraight, prevLabel: prevB ? fmtShortDate(prevB.startDate) : null }, opts,
    withPeople ? new Map(c.learners.map(l => [l.id, l])) : null);
  // "Paid, in no batch" (audit 7 Dec): name the batch their payment date points to, so each one can be placed
  if (out?.people) for (const x of out.people) if (x.origin === "otherPaid") x.boughtFor = batchByPayment(c.batches, x.paymentDate);
  return out;
}
/** The batch a payment date belongs to: the first batch starting on or after it (paid after the last start = that batch, late). */
export function batchByPayment(batches, paymentDate) {
  if (!paymentDate) return null;
  const sorted = [...batches].sort((a, b) => a.startDate.localeCompare(b.startDate));
  if (!sorted.length) return null;
  if (paymentDate < addDays(sorted[0].startDate, -120)) return `before the CRM's first batch (${fmtShortDate(sorted[0].startDate)})`;
  const b = sorted.find(x => x.startDate >= paymentDate) || sorted[sorted.length - 1];
  return `${fmtShortDate(b.startDate)} batch`;
}
export async function engagementPeopleOf(batchId, opts) {
  const m = await modelFor(batchId);
  if (!m) return null;
  const c = await loadCommon();
  return engagementList(m, opts, new Map(c.learners.map(l => [l.id, l])));
}

/** The people behind one weekly-movement number of a batch. */
export async function trendPeople(batchId, opts) {
  const m = await modelFor(batchId);
  if (!m) return null;
  const c = await loadCommon();
  return movementPeople(m, opts, new Map(c.learners.map(l => [l.id, l])));
}

/**
 * Inside one class (dashboard): who was in the room at minute `at`, or who left between `from` and `to` and did not
 * come back. Minutes are counted from when the room opened, the same as the minute-by-minute chart.
 */
export async function roomPeople(sessionId, { at = null, from = null, to = null, region = "All" }) {
  const s = await sessionDetail(sessionId);
  if (!s) return null;
  const c = await loadCommon();
  const byId = new Map(c.learners.map(l => [l.id, l]));
  const inRoom = (p, m) => p.segments.some(g => g.startMin <= m && m < g.endMin);
  const list = s.participants.filter(p => {
    if (!p.segments.length || (region !== "All" && p.region !== region)) return false;
    if (at != null) return inRoom(p, at);
    const leftAt = p.segments[p.segments.length - 1].endMin;
    return inRoom(p, from) && leftAt > from && leftAt <= to;
  });
  return {
    session: { id: s.id, date: s.date, type: s.type, startTime: s.startTime, week: s.week, phase: s.phase },
    people: list.map(p => {
      const l = p.learnerId != null ? byId.get(p.learnerId) : null;
      return { name: l?.name || p.learnerName || p.zoomName || "Unknown", phone: l?.phone || "", email: l?.email || p.zoomEmail || "", paid: p.learnerId != null, learnerId: p.learnerId ?? null,
        joinedMin: p.segments[0].startMin, leftMin: p.segments[p.segments.length - 1].endMin, minutes: p.totalMinutes };
    }).sort((a, b) => (at != null ? b.minutes - a.minutes : a.leftMin - b.leftMin) || String(a.name).localeCompare(String(b.name)))
  };
}

export async function sessionDetail(sessionId) {
  const batchId = Number(String(sessionId).split("-")[0]);
  const m = await modelFor(batchId);
  return m?.sessionDetail.get(sessionId) || null;
}

export async function lists(batchId) {
  const m = await modelFor(batchId);
  if (!m) return null;
  const c = await loadCommon();
  const since = addDays(c.today, -(c.rules.activeWindowDays + WEEKS * 7));
  const recent = [];
  for (const b of c.batches) if (b.startDate >= since && b.startDate <= c.today) recent.push(await modelFor(b.id));
  // Which weeks each session type actually ran, per phase (so a week with no Tuesday is not shown as a miss)
  const heldWeeks = {};
  for (const s of m.sessions) {
    if (s.status !== "Synced") continue;
    const k = s.type === "Sunday Learning" ? "sun" : s.type === "Tuesday Practice" ? "tue" : s.type === "Thursday Q&A" ? "thu" : null;
    if (!k) continue;
    const ph = (heldWeeks[s.phase] ||= { sun: [], tue: [], thu: [] });
    if (!ph[k].includes(s.week)) ph[k].push(s.week);
  }
  return { ...m.lists, activeOnly: activeLearners(recent, { today: c.today, rules: c.rules }), heldWeeks };
}

// Who is in the Check names queue: unmatched Zoom people, minus the team and anyone skipped since they were last seen
function reviewVisible(m, c) {
  return m.unmatched.filter(u => {
    if (u.zoomEmail && (isStaffEmail(u.zoomEmail) || c.staffEmails.has(normEmail(u.zoomEmail)))) return false; // the team, not a learner
    const link = c.links.get(u.id);
    return !(link && link.decision === "skip" && new Date(link.decidedAt).toISOString().slice(0, 10) >= u.lastSeen);
  });
}
/**
 * How many names are in the Check names queue. Same number as reviewItems().length, without the likely-match
 * search (every unmatched name against 35k learners), which took minutes cold and made the Dashboard wait (Kundan, 14 Dec).
 */
export async function reviewCount(batchId) {
  const m = await modelFor(batchId);
  if (!m) return 0;
  return reviewVisible(m, await loadCommon()).length;
}

export function reviewItems(batchId) {
  const key = `review:${batchId}`;
  const cache = G().cache;
  if (cache.has(key)) return cache.get(key);
  const promise = (async () => {
    const m = await modelFor(batchId);
    if (!m) return null;
    const c = await loadCommon();
    const visible = reviewVisible(m, c);
    // "Likely match" (Kundan, 2 Dec): name and email letters both 80%+ the same as a learner's, but not sure enough
    // to count on its own (two learners fit, or the name is only 80–89% the same). These come first, for one tap.
    // Each says why it wasn't linked on its own (Sai, 7 Dec: 80%+ is linked automatically, so a person asks why not)
    const items = visible.map(u => {
      const cands = nameEmailCandidates({ name: u.zoomName, email: u.zoomEmail }, c.learners);
      const fitting = cands.filter(x => sameFirstName(u.zoomName, x.learner.name)).length;
      const likely = cands.slice(0, 3).map(x => ({
        learnerId: x.learner.id, name: x.learner.name, email: x.learner.email || "", phone: x.learner.phone || "",
        confidence: Math.round(((x.nameSimilarity + x.emailSimilarity) / 2) * 100), likely: true,
        reason: `Likely match: name ${Math.round(x.nameSimilarity * 100)}% and email ${Math.round(x.emailSimilarity * 100)}% the same · `
          + (!sameFirstName(u.zoomName, x.learner.name) ? "first name is different, check it's the same person"
            : fitting > 1 ? `${fitting} different learners fit equally, check the phone or email` : "check it's the same person")
      }));
      return { ...u, likely };
    });
    items.sort((a, b) => (b.likely.length > 0) - (a.likely.length > 0));
    return items.map((u, i) => {
      const { likely, ...rest } = u;
      const more = i < 200 ? suggestLearners({ name: u.zoomName, email: u.zoomEmail }, c.learners) : [];
      return { ...rest, likelyMatch: likely.length > 0, suggestions: [...likely, ...more.filter(s => !likely.some(x => x.learnerId === s.learnerId))].slice(0, Math.max(3, likely.length)) };
    });
  })();
  cache.set(key, promise);
  promise.catch(() => cache.delete(key));
  return promise;
}

/** Zoom emails linked to a learner only because they are 80%+ the same (review 2 Dec), for an admin to check. */
export async function fuzzyLinks(batchId) {
  const m = await modelFor(batchId);
  return m ? m.fuzzyLinks || [] : [];
}

export async function unmatchedCount() {
  const id = await defaultBatchId();
  return id ? reviewCount(id) : 0;
}

/**
 * The learner's story from payment to today, for the lead journey: paid, refunded, Zoom registrations,
 * each batch they were in (started, late joiner, moved), every Sunday they missed, and do-not-contact.
 */
export async function learnerLifeEvents(learnerId) {
  const c = await loadCommon();
  const id = Number(learnerId);
  const learner = c.allLearners.find(l => l.id === id);
  if (!learner) return [];
  const ist = (date, time = "00:00") => new Date(`${date}T${time}:00+05:30`).toISOString();
  const out = [];
  const row = await q1(`SELECT status, product, updated_at FROM learners WHERE id = $1`, [id]);
  if (learner.paymentDate) out.push({ kind: "paid", dateOnly: true, at: ist(learner.paymentDate, "00:01"), title: `Paid on ${learner.platform || "TagMango"}`, detail: String(row?.product || "").split(" · ").slice(0, 2).join(" · ") });
  if (row?.status === "refunded") out.push({ kind: "refund", at: new Date(row.updated_at).toISOString(), title: "Refunded", dateOnly: true, detail: "Marked refunded in TagMango (date of the last update)" });

  // Zoom registrations, matched by email or phone; one event per Zoom link
  const email = normEmail(learner.email), pk = phoneKey(learner.phone);
  if (email || pk) {
    const regs = await q(
      `SELECT DISTINCT ON (r.meeting_id) r.meeting_id, r.create_time, bm.topic
         FROM zoom_registrants r LEFT JOIN batch_meetings bm ON bm.meeting_id = r.meeting_id
        WHERE ($1 <> '' AND lower(r.email) = $1) OR ($2 <> '' AND right(regexp_replace(coalesce(r.phone, ''), '\\D', '', 'g'), 10) = $2)
        ORDER BY r.meeting_id, r.create_time`,
      [email || "", pk ? String(pk).slice(-10) : ""]);
    for (const r of regs) {
      out.push({ kind: "registered", at: r.create_time ? new Date(r.create_time).toISOString() : ist(learner.paymentDate || c.today), title: "Registered for Zoom", detail: r.topic || `Meeting ${r.meeting_id}` });
    }
  }

  // Each batch they belong to: when it started for them, late joiner / moved, and every Sunday they missed
  for (const b of c.batches) {
    const m = await modelFor(b.id);
    const cal = batchCalendar(b);
    for (const r of m.learners.filter(x => x.id === id)) {
      const label = `${fmtShortDate(b.startDate)} batch, ${r.phase}`;
      out.push({ kind: "batch", dateOnly: true, at: ist(b.startDate, "00:02"), title: `Joined the ${label}`, detail: r.firstAttendedWeek == null ? "never came to a session" : `${r.weeksAttended} of ${r.heldWeeks} Sundays so far` });
      if (r.status === "late_joiner" || r.status === "moved") {
        out.push({ kind: "batch", dateOnly: true, at: ist(cal.sundays[(r.firstJoinedWeek || 1) - 1] || b.startDate, "00:03"), title: r.status === "moved" ? "Moved to the next batch" : `Late joiner: first came in week ${r.firstJoinedWeek}`, detail: "Should restart at week 1 of the next batch" });
      }
      for (const w of r.weeks || []) {
        if (w.status !== "missed") continue;
        const date = cal.sundays[w.week - 1];
        if (date) out.push({ kind: "missed", at: ist(date, "19:00"), title: `Missed Sunday, week ${r.phase === "Phase 2" ? w.week + WEEKS : w.week}`, detail: label });
      }
    }
  }

  // Do-not-contact
  const keys = [email && `email:${email}`, pk && `phone:${pk}`].filter(Boolean);
  if (keys.length) {
    for (const d of await q(`SELECT note, added_at FROM dnc WHERE key = ANY($1)`, [keys])) {
      out.push({ kind: "dnc", at: new Date(d.added_at).toISOString(), title: "Added to do-not-contact", detail: d.note || "" });
    }
  }
  return out;
}

/** Every session a learner joined, across all batches, newest first (for the lead journey). */
export async function learnerSessions(learnerId) {
  const c = await loadCommon();
  const out = [];
  for (const b of c.batches) {
    const m = await modelFor(b.id);
    for (const x of m.personSessions.get(`learner:${Number(learnerId)}`) || []) {
      if (!x.minutes) continue;
      out.push({ date: x.date, startTime: x.startTime, type: x.type, phase: x.phase, week: x.phase === "Phase 2" ? x.week + WEEKS : x.week, minutes: x.minutes, batch: fmtShortDate(b.startDate), came: x.minutes >= c.rules.attendedMinMinutes });
    }
  }
  return out.sort((a, b) => b.date.localeCompare(a.date) || String(b.startTime || "").localeCompare(String(a.startTime || "")));
}

export async function learnerProfile(learnerId, batchId) {
  const c = await loadCommon();
  const learner = c.allLearners.find(l => l.id === Number(learnerId));
  if (!learner) return null;
  const personKey = `learner:${learner.id}`;
  const appearances = [];
  const timelines = [];
  const linked = new Map();
  for (const b of c.batches) {
    const m = await modelFor(b.id);
    const rows = m.learners.filter(r => r.id === learner.id);
    rows.forEach(r => appearances.push({ batch: b, model: m, row: r }));
    for (const x of m.personSessions.get(personKey) || []) {
      timelines.push({
        sessionLabel: `Week ${x.phase === "Phase 2" ? x.week + WEEKS : x.week} · ${x.type} · ${x.phase}`,
        date: x.date, startTime: x.startTime, durationMin: x.durationMin, minutes: x.minutes, segments: x.segments
      });
    }
    const person = m.people.get(personKey);
    if (person) {
      for (const name of new Set(person.names)) {
        const k = `${name}|${person.emails[0] || ""}`;
        if (!linked.has(k)) linked.set(k, { zoomName: name, zoomEmail: person.emails[0] || "", via: person.via });
      }
    }
  }
  const chosen = appearances.find(a => a.batch.id === Number(batchId)) || appearances[appearances.length - 1] || null;
  const base = chosen?.row || {
    id: learner.id, name: learner.name, email: learner.email, phone: learner.phone, country: learner.country,
    region: regionFor(learner) || "Unknown", status: learner.status === "refunded" ? "refunded" : "inactive", phase: "—",
    doNotContact: false, paymentDate: learner.paymentDate || "", paymentPlatform: learner.platform || "TagMango",
    weeksAttended: 0, heldWeeks: 0, currentStreak: 0, totalMinutes: 0, regularityScore: 0, matchMethod: "none", weeks: [], lastAttended: "Never"
  };
  const batchHistory = appearances.map(({ batch, row }) => {
    let event;
    if (row.status === "refunded") event = `${row.phase}: refunded`;
    else if (row.firstAttendedWeek == null) event = `${row.phase}: registered, never attended`;
    else if (row.status === "late_joiner") event = `${row.phase}: first joined week ${row.firstJoinedWeek} · late joiner, should restart next batch`;
    else if (row.status === "moved") event = `${row.phase}: first joined week ${row.firstJoinedWeek} · moved to next batch`;
    else event = `${row.phase}: attended ${row.weeksAttended} of ${row.heldWeeks} weeks`;
    return { batch: fmtShortDate(batch.startDate), event, date: batch.startDate };
  });
  if (learner.paymentDate) batchHistory.unshift({ batch: "Payment", event: `Paid via ${learner.platform || "TagMango"}${learner.status === "refunded" ? " · refunded" : ""}`, date: learner.paymentDate });
  timelines.sort((a, b) => b.date.localeCompare(a.date) || b.startTime.localeCompare(a.startTime));
  return {
    ...base,
    inBatch: !!(chosen && chosen.batch.id === Number(batchId)),
    shownBatchId: chosen?.batch.id ?? null,
    sessionTimelines: timelines.slice(0, 8),
    batchHistory,
    linkedZoomNames: [...linked.values()],
    staff: !!learner.staff,
    staffReason: learner.staff ? (typeof c.staffOverrides[String(learner.id)] === "boolean" ? "marked by an Admin" : autoStaffReason(learner)) : null
  };
}

// ---------- Sync status & alerts ----------
export async function syncSources() {
  const accounts = loadZoomAccounts();
  const runs = await q(
    `SELECT DISTINCT ON (source) source, status, started_at, finished_at, records, note, error
       FROM sync_runs ORDER BY source, started_at DESC`);
  const bySource = new Map(runs.map(r => [r.source, r]));
  const interval = Number(process.env.SYNC_INTERVAL_MINUTES || 60);
  const nextRun = globalThis.__fgNextSyncAt ? new Date(globalThis.__fgNextSyncAt).toISOString() : null;
  const sources = accounts.map(a => {
    const r = bySource.get(a.label);
    return {
      id: a.key, name: a.label, account: a.label, type: "Zoom meetings, participants & registrants", connected: a.connected,
      status: !a.connected ? "Not connected" : r ? (r.status === "running" ? "Running" : r.status) : "Never synced",
      lastSyncIso: r?.finished_at ? new Date(r.finished_at).toISOString() : null,
      recordsPulled: r?.records ?? 0, nextRunIso: a.connected ? nextRun : null, errorMsg: r?.error || "",
      intervalMinutes: interval
    };
  });
  const tm = await q1(`SELECT count(*)::int AS n, max(updated_at) AS last FROM learners`);
  const lastEvent = await q1(`SELECT max(received_at) AS last FROM tagmango_events`);
  const tmRun = bySource.get("TagMango");
  sources.push({
    id: "tagmango", name: "TagMango", account: `${Number(tm.n).toLocaleString("en-US")} paid learners`, type: process.env.TAGMANGO_API_KEY && process.env.TAGMANGO_HOST ? "Subscribers API (recent on every sync, full refresh daily)" : "Order & refund webhooks · CSV import",
    connected: !!(process.env.TAGMANGO_API_KEY && process.env.TAGMANGO_HOST) || tm.n > 0,
    status: tmRun?.status || (tm.n > 0 ? "Synced" : "Never synced"),
    lastSyncIso: (lastEvent?.last || tm.last) ? new Date(lastEvent?.last || tm.last).toISOString() : null,
    recordsPulled: tm.n, nextRunIso: null, errorMsg: tmRun?.error || ""
  });
  return sources;
}

export async function alerts(batchId) {
  const out = [];
  const sources = await syncSources();
  const c = await loadCommon();
  const usedAccounts = new Set((await q(`SELECT DISTINCT zoom_account FROM batch_meetings`)).map(r => r.zoom_account));
  for (const s of sources) {
    if (s.id === "tagmango") continue;
    if (s.status === "Sync failed") out.push({ id: `sync-${s.id}`, severity: "red", title: `${s.name} sync failed`, detail: s.errorMsg || "See the sync log.", actionLabel: "Open Sync", actionHash: "#/sync" });
    else if (!s.connected && usedAccounts.has(s.id)) out.push({ id: `conn-${s.id}`, severity: "amber", title: `${s.name} is not connected`, detail: "Add its Zoom Server-to-Server OAuth credentials so its sessions can be pulled.", actionLabel: "Open Sync", actionHash: "#/sync" });
  }
  if (!c.learners.length) out.push({ id: "no-learners", severity: "amber", title: "No paid learners loaded yet", detail: "Import the TagMango buyers CSV or connect the TagMango webhook, otherwise nobody can be matched.", actionLabel: "Open Sync", actionHash: "#/sync" });
  if (batchId) {
    const m = await modelFor(batchId);
    if (m) {
      const stale = m.sessions.filter(s => s.status === "Awaiting data" && s.date < addDays(c.today, -c.rules.alertStaleDays));
      if (stale.length) out.push({ id: "stale", severity: "amber", title: `${stale.length} past session${stale.length > 1 ? "s have" : " has"} no Zoom data yet`, detail: `Oldest: ${stale[0].type} on ${fmtShortDate(stale[0].date)} (${FLUTE_NAME[stale[0].phase]}). Check the meeting ID in Settings or run a sync.`, actionLabel: "Open Sessions", actionHash: "#/sessions", phases: [...new Set(stale.map(s => s.phase))] });
      // An alert says which flute it is about, so the Straight / Side views only show their own
      for (const [key, phase] of [["p1", "Phase 1"], ["p2", "Phase 2"]]) {
        const label = FLUTE_NAME[phase];
        const w = m.batch.phaseSummary.All[key].weeklySundayAttended;
        const held = w.map((v, i) => [v, i]).filter(([v]) => v != null);
        if (held.length >= 2) {
          const [[a, ia], [b, ib]] = held.slice(-2);
          if (a > 0 && b < a * (1 - c.rules.alertDipPct / 100)) {
            const off = key === "p2" ? WEEKS : 0;
            out.push({ id: `dip-${key}`, severity: "amber", title: `${label} Sunday attendance down ${Math.round((1 - b / a) * 100)}%`, detail: `Week ${ib + 1 + off}: ${b} attended vs ${a} in week ${ia + 1 + off}.`, actionLabel: "Open Sessions", actionHash: "#/sessions", phases: [phase] });
          }
        }
      }
      const unmatched = await reviewCount(batchId);
      // Data container (21 Dec): an unmatched Zoom name should be fixed within 24 hours of the class it was seen in
      const overdue = reviewVisible(m, c).filter(u => u.lastSeen && u.lastSeen < addDays(c.today, -1)).length;
      // Kundan review 1 Jan F20: Check names shows all of them (196) and this only the old ones (72); each says which
      if (overdue) out.push({ id: "unmatched-24h", severity: "red", title: `${overdue} Zoom name${overdue > 1 ? "s" : ""} waiting more than 24 hours to be matched`, detail: `Last seen in a class before yesterday and still not linked to a learner: ${overdue} of the ${unmatched} names in Check names (it lists every open one, whenever seen). Fix them there.`, actionLabel: "Open Check names", actionHash: "#/review" });
      if (!overdue && unmatched && unmatched >= c.rules.alertUnmatchedMin) out.push({ id: "unmatched", severity: "amber", title: `${unmatched} Zoom participant${unmatched > 1 ? "s" : ""} not matched to a paid learner`, detail: "Confirm matches by hand in the review queue; confirmed matches are remembered.", actionLabel: "Review Queue", actionHash: "#/review" });
    }
  }
  return out;
}

export async function syncLogs(limit = 50) {
  const rows = await q(`SELECT id, source, status, started_at, finished_at, records, note, error FROM sync_runs ORDER BY started_at DESC LIMIT $1`, [limit]);
  return rows.map(r => ({
    id: r.id, time: new Date(r.started_at).toISOString(), source: r.source, status: r.status, records: r.records,
    durationSec: r.finished_at ? Math.round((new Date(r.finished_at) - new Date(r.started_at)) / 100) / 10 : null,
    note: r.note || "", error: r.error || ""
  }));
}

export async function lastSyncedIso() {
  const r = await q1(`SELECT max(finished_at) AS t FROM sync_runs WHERE status IN ('Synced','Partial')`);
  return r?.t ? new Date(r.t).toISOString() : null;
}

export async function today() {
  return todayIst();
}
