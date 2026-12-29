// GoSurila (the practice app) — READ-ONLY. Its read-only API key (GOSURILA_API_KEY) can only read; this file only
// ever sends GET requests and nothing is written to GoSurila. A summary of the last read is saved in our own database
// (one row in gosurila_cache) so every server shows it at once; a slow or broken GoSurila never slows the CRM.
// Sai, 9 Dec: who has not activated GoSurila, not watched any video, not done any evaluation; and the app's funnel.
import { normEmail } from "./match.js";
import { istDate, todayIst } from "./time.js";

const BASE = () => (process.env.GOSURILA_URL || "https://gosurila.com/api/readonly").replace(/\/+$/, "");
const REFRESH_MIN = () => Math.max(15, Number(process.env.GOSURILA_REFRESH_MINUTES) || 120);

// Only the fields we use; everything else (scores detail, audio, tokens) is dropped on arrival
const TABLES = {
  users: { limit: 1000, fields: ["_id", "email", "name", "role", "is_guest", "is_active", "activated_at", "created_at"] },
  watched_videos: { limit: 1000, fields: ["_id", "student_id", "step_id", "watched_at"] },
  // Evaluations (checked 9 Dec). NOT the "sessions" table: each of its rows carries the full note-by-note scoring
  // (500 rows = 94 MB, deep pages fail with HTTP 500), so reading it would take ~15 GB and strain GoSurila.
  // Instead: xp_ledger "attempt" rows (one per scored recording, every one has a score; from 16 Aug) and
  // analysis_jobs (recordings scored on GoSurila's server; from 22 Jul). Same attempt_id in both, counted once.
  xp_ledger: { limit: 1000, fields: ["_id", "student_id", "attempt_id", "reason", "score", "exercise_id", "created_at"] },
  analysis_jobs: { limit: 1000, fields: ["_id", "student_id", "attempt_id", "status", "exercise_id", "display_name", "created_at"] },
  // Analytics (Sai, 9 Dec: "we need so many analytics"): the course list (video and exercise names, 196 rows) and
  // each person's minutes in the app per day (engagement_daily, ~19k small rows)
  uploads: { limit: 200, fields: ["_id", "kind", "type", "week", "level", "steps", "display_name", "exercise_id", "module_order", "drill_order"] },
  engagement_daily: { limit: 1000, fields: ["_id", "user_id", "day", "engaged_min", "app_opens"] }
};

/** Names for the analytics: every video (step) in course order, and every exercise. */
export function buildCatalog(uploads = [], jobs = []) {
  const lv = l => { const m = String(l || "").match(/(\d+)\D+(\d+)/); return m ? Number(m[1]) * 1000 + Number(m[2]) : 0; };
  const sorted = [...uploads].sort((a, b) => lv(a.level) - lv(b.level) || (a.week ?? 0) - (b.week ?? 0) || (a.module_order ?? 0) - (b.module_order ?? 0) || (a.drill_order ?? 0) - (b.drill_order ?? 0));
  const steps = [], seen = new Set(), exercises = new Map();
  for (const u of sorted) {
    for (const st of Array.isArray(u.steps) ? u.steps : []) {
      const id = st && typeof st === "object" ? st.id : st;
      if (!id || seen.has(id)) continue;
      seen.add(id);
      steps.push({ id: String(id), name: (st && st.name) || u.display_name || String(id), module: u.display_name || "" });
    }
    if (u.exercise_id && u.display_name) exercises.set(u.exercise_id, u.display_name);
  }
  for (const j of jobs) if (j.exercise_id && j.display_name && !exercises.has(j.exercise_id)) exercises.set(j.exercise_id, j.display_name);
  return { steps, exercises: [...exercises].map(([id, name]) => ({ id, name })) };
}

/** Scored recordings from both tables, one row per attempt: [{ key, student_id, created_at, score }]. */
export function evaluationsOf(xpRows, jobRows) {
  const out = [];
  for (const x of xpRows) if (x.reason === "attempt" && x.score != null) out.push({ key: x.attempt_id || x._id, student_id: x.student_id, created_at: x.created_at, score: x.score, ex: x.exercise_id || null });
  for (const j of jobRows) if (!j.status || j.status === "done") out.push({ key: j.attempt_id || j._id, student_id: j.student_id, created_at: j.created_at, score: null, ex: j.exercise_id || null });
  return out;
}

export const gosurilaConfigured = () => !!process.env.GOSURILA_API_KEY;

const sleep = ms => new Promise(r => setTimeout(r, ms));

async function getPage(table, limit, offset, fetchImpl, retryWait = 2000, deadline = null) {
  let last = null;
  for (let i = 0; i < 5; i++) {
    if (deadline && Date.now() > deadline) throw Object.assign(new Error("GoSurila read took longer than 4 minutes; stopped and will try again later"), { fatal: true });
    try {
      const wait = deadline ? Math.max(1000, Math.min(60000, deadline - Date.now())) : 60000;
      const r = await fetchImpl(`${BASE()}/tables/${table}?limit=${limit}&offset=${offset}`, {
        method: "GET", headers: { "X-API-Key": process.env.GOSURILA_API_KEY }, signal: AbortSignal.timeout(wait)
      });
      if (r.status === 401 || r.status === 403) throw Object.assign(new Error(`GoSurila refused the key (HTTP ${r.status})`), { fatal: true });
      if (r.ok) {
        const j = await r.json();
        if (!j || !j.data || !Array.isArray(j.data.rows)) throw new Error("GoSurila sent an unexpected reply");
        return j.data;
      }
      last = new Error(`HTTP ${r.status}`);
    } catch (e) {
      if (e.fatal) throw e;
      last = e;
    }
    if (retryWait) await sleep(retryWait * (i + 1));
  }
  throw new Error(`GoSurila ${table} (rows from ${offset}): ${last?.message || "no reply"}`);
}

/** Every row of one table, a page at a time (one request at a time, so GoSurila is never flooded). */
export async function fetchTable(table, { fetchImpl = fetch, pause = 200, retryWait = 2000, deadline = null } = {}) {
  const { limit, fields } = TABLES[table];
  const pick = r => Object.fromEntries(fields.map(k => [k, r[k] ?? null]));
  const first = await getPage(table, limit, 0, fetchImpl, retryWait, deadline);
  const rows = first.rows.map(pick);
  // Newest first: rows added while we page push older rows down, so the last page is read until it comes back short
  // (audit 9 Dec: stopping at the first page's total could miss the oldest rows). Repeats are removed by _id later.
  let full = first.rows.length === limit;
  for (let o = limit; full && o < first.total + 50 * limit; o += limit) {
    const page = (await getPage(table, limit, o, fetchImpl, retryWait, deadline)).rows;
    rows.push(...page.map(pick));
    full = page.length === limit;
    if (pause && full) await sleep(pause);
  }
  // Rows can be added while we page (newest first), so a page boundary may repeat a row; never fewer than the total
  if (rows.length < first.total) throw new Error(`GoSurila ${table}: got ${rows.length} of ${first.total} rows`);
  return { total: first.total, rows };
}

/**
 * One record per GoSurila student: activated or not, how many videos watched, how many evaluations done.
 * users / watched / evals = raw rows (see TABLES). Guests and staff (role other than student) are left out.
 */
export function summarize({ users, watched, evals, activity = [] }) {
  const byId = new Map();
  for (const u of users) {
    if (u.is_guest || (u.role && u.role !== "student")) continue;
    byId.set(u._id, {
      id: u._id, email: normEmail(u.email), name: u.name || "", createdAt: u.created_at || null,
      // Activated = is_active. GoSurila's activated_at only exists from 25 Nov 2026 (867 people watched videos with it
      // blank); checked 9 Dec: all 23,988 is_active=false accounts show no use at all (no video, onboarding, verified
      // email or email-code sign-in), and every video watcher is is_active=true.
      activated: u.is_active === true, activatedAt: u.activated_at || null,
      videos: 0, firstVideoAt: null, lastVideoAt: null, evals: 0, firstEvalAt: null, lastEvalAt: null, bestScore: null,
      vids: [], evs: [], act: [] // events for the analytics: [step, time], [exercise, score, time], [day, minutes]
    });
  }
  const seenVideo = new Set();
  for (const w of watched) {
    const s = byId.get(w.student_id);
    if (!s) continue;
    const k = w._id || `${w.student_id}|${w.watched_at}`;
    if (seenVideo.has(k)) continue; // a row repeated across two pages
    seenVideo.add(k);
    s.videos++;
    if (w.watched_at) s.vids.push([w.step_id ?? null, w.watched_at]);
    if (w.watched_at && (!s.firstVideoAt || w.watched_at < s.firstVideoAt)) s.firstVideoAt = w.watched_at;
    if (w.watched_at && (!s.lastVideoAt || w.watched_at > s.lastVideoAt)) s.lastVideoAt = w.watched_at;
  }
  const seenEval = new Set();
  for (const e of evals) {
    const s = byId.get(e.student_id);
    if (!s) continue;
    const k = e.key || `${e.student_id}|${e.created_at}`; // the same attempt in both tables counts once
    if (seenEval.has(k)) continue;
    seenEval.add(k);
    s.evals++;
    if (e.created_at) s.evs.push([e.ex ?? null, typeof e.score === "number" ? e.score : null, e.created_at]);
    if (e.created_at && (!s.firstEvalAt || e.created_at < s.firstEvalAt)) s.firstEvalAt = e.created_at;
    if (e.created_at && (!s.lastEvalAt || e.created_at > s.lastEvalAt)) s.lastEvalAt = e.created_at;
    if (typeof e.score === "number" && (s.bestScore == null || e.score > s.bestScore)) s.bestScore = e.score;
  }
  const seenAct = new Set();
  for (const a of activity) {
    const s = byId.get(a.user_id);
    if (!s || !a.day || !((a.engaged_min || 0) > 0 || (a.app_opens || 0) > 0)) continue;
    const k = a._id || `${a.user_id}|${a.day}`;
    if (seenAct.has(k)) continue;
    seenAct.add(k);
    s.act.push([String(a.day).slice(0, 10), Math.round((a.engaged_min || 0) * 10) / 10]);
  }
  // One email can have more than one account (e.g. videos on one, recordings on the other): one person, so their
  // activity is added together — activated if any account is, videos and evaluations summed, earliest/latest dates kept
  const byEmail = new Map();
  const min = (a, b) => (!a ? b : !b ? a : a < b ? a : b), max = (a, b) => (!a ? b : !b ? a : a > b ? a : b);
  for (const s of byId.values()) {
    if (!s.email) continue;
    const cur = byEmail.get(s.email);
    if (!cur) { byEmail.set(s.email, { ...s, accounts: 1 }); continue; }
    byEmail.set(s.email, {
      ...cur, accounts: cur.accounts + 1, activated: cur.activated || s.activated, activatedAt: min(cur.activatedAt, s.activatedAt),
      createdAt: min(cur.createdAt, s.createdAt), videos: cur.videos + s.videos, evals: cur.evals + s.evals,
      firstVideoAt: min(cur.firstVideoAt, s.firstVideoAt), lastVideoAt: max(cur.lastVideoAt, s.lastVideoAt),
      firstEvalAt: min(cur.firstEvalAt, s.firstEvalAt), lastEvalAt: max(cur.lastEvalAt, s.lastEvalAt),
      bestScore: cur.bestScore == null ? s.bestScore : s.bestScore == null ? cur.bestScore : Math.max(cur.bestScore, s.bestScore),
      vids: [...cur.vids, ...s.vids], evs: [...cur.evs, ...s.evs], act: [...cur.act, ...s.act]
    });
  }
  return { students: [...byId.values()], byEmail };
}

/** Where a person is in the app: the first step they have not done yet. */
export const GS_STAGES = [
  ["no_account", "No GoSurila account"],
  ["not_activated", "Account not activated"],
  ["no_video", "Activated, no video yet"],
  ["no_eval", "Watched, no evaluation yet"],
  ["done", "Did an evaluation"]
];
export function stageOf(s) {
  if (!s) return "no_account";
  if (!s.activated) return "not_activated";
  // Kundan's review 21 Dec (pointer 28): someone who did an evaluation is "Did an evaluation" even with no video watched,
  // so the four groups add up to the paid learners (29 people were in "no video yet" and in "did an evaluation")
  if (s.evals) return "done";
  if (!s.videos) return "no_video";
  if (!s.evals) return "no_eval";
  return "done";
}

/** The app as a whole: students → activated → watched a video → did an evaluation. */
export function appFunnel(students) {
  const n = f => students.filter(f).length;
  return {
    students: students.length,
    activated: n(s => s.activated),
    watched: n(s => s.videos > 0),
    evaluated: n(s => s.evals > 0),
    // The three lists Sai asked for, over everyone (they overlap: not activated usually means no video too)
    notActivated: n(s => !s.activated),
    noVideo: n(s => !s.videos),
    noEval: n(s => !s.evals),
    byStage: Object.fromEntries(GS_STAGES.slice(1).map(([k]) => [k, n(s => stageOf(s) === k)]))
  };
}

/**
 * Our paid learners (rows from the batch model) matched to GoSurila by email.
 * → { counts, people: [{ learner fields…, stage, videos, evals, … }] }
 */
/**
 * Harsh's four groups (28 Dec): who uses both the Hackathon and the app, only one of them, or neither. Hackathon = came to
 * a Zoom class of this batch. App = opened GoSurila, watched or recorded since the batch started (the same weeks).
 */
export const useGroup = (hackathon, app) => (hackathon ? (app ? "both" : "hackathon_only") : app ? "app_only" : "neither");
export function usedAppSince(s, since = null) {
  if (!s) return false;
  const day = since ? Math.round(Date.parse(since + "T00:00:00Z") / 864e5) : -Infinity;
  const min = since ? day * 1440 - 330 : -Infinity; // the day starts at midnight in India
  // a copy just read from GoSurila still has its own dates; the saved copy has the compact events (v / e / a)
  if (!s.a && !s.v && !s.e) return [s.lastVideoAt, s.lastEvalAt].some(t => t && Date.parse(t) / 60000 >= min) || (s.act || []).some(x => !since || x[0] >= since);
  return (s.a || []).some(x => x[0] >= day) || (s.v || []).some(x => x[1] >= min) || (s.e || []).some(x => x[2] >= min);
}
export function learnersInGosurila(rows, byEmail, { today = todayIst(), days = 28, since = null } = {}) {
  const people = rows.map(r => {
    const s = byEmail.get(normEmail(r.email)) || null;
    return {
      learnerId: r.id, name: r.name, email: r.email, phone: r.phone, region: r.region, phase: r.phase,
      weeksAttended: r.weeksAttended, heldWeeks: r.heldWeeks,
      stage: stageOf(s), hasAccount: !!s, activated: !!s?.activated,
      videos: s?.videos || 0, evals: s?.evals || 0, lastVideoAt: s?.lastVideoAt || null, lastEvalAt: s?.lastEvalAt || null,
      firstVideoAt: s?.firstVideoAt || null, firstEvalAt: s?.firstEvalAt || null,
      v: s?.v || [], e: s?.e || [], a: s?.a || [],
      bestScore: s?.bestScore ?? null,
      use: useGroup(r.weeksAttended > 0, usedAppSince(s, since))
    };
  });
  const n = f => people.filter(f).length;
  return {
    counts: {
      paid: people.length,
      hasAccount: n(p => p.hasAccount),
      activated: n(p => p.activated),
      watched: n(p => p.videos > 0),
      evaluated: n(p => p.evals > 0),
      notActivated: n(p => !p.activated),
      noVideo: n(p => !p.videos),
      noEval: n(p => !p.evals),
      byStage: Object.fromEntries(GS_STAGES.map(([k]) => [k, n(p => p.stage === k)])),
      byUse: Object.fromEntries(["both", "app_only", "hackathon_only", "neither"].map(k => [k, n(p => p.use === k)]))
    },
    // Graph: people who came to a Zoom class this batch vs those who did not, and how far each got in the app
    cameSplit: Object.fromEntries([["came", p => p.weeksAttended > 0], ["notCame", p => !(p.weeksAttended > 0)]].map(([k, f]) => {
      const g = people.filter(f);
      return [k, { n: g.length, activated: g.filter(p => p.activated).length, watched: g.filter(p => p.videos > 0).length, evaluated: g.filter(p => p.evals > 0).length }];
    })),
    // Graph: day by day (India dates, like the rest of the app), how many had watched their first video / sent their
    // first evaluation by the end of that day.
    // No activation line: GoSurila has no reliable activation date before 25 Nov.
    daily: Array.from({ length: days }, (_, i) => {
      const day = new Date(Date.parse(today + "T00:00:00Z") - (days - 1 - i) * 864e5).toISOString().slice(0, 10);
      const by = k => people.filter(p => p[k] && istDate(p[k]) <= day).length;
      return { day, firstVideo: by("firstVideoAt"), firstEval: by("firstEvalAt") };
    }),
    people
  };
}

/**
 * Detailed analytics for one group of paid learners (Sai, 9 Dec): Videos, Evaluations, Activity, all in India time.
 * people = learnersInGosurila(...).people (each with compact events v/e/a from the saved copy). Adds to each person
 * what the People list and the click-filters need (last active, days watched, videos watched, …).
 */
const PASS_SCORE = 85; // GoSurila's own pass mark (its funnel_daily uses pass_score 85)
/** Whole-number percent that never shows 100 unless it is everyone, nor 0 unless it is nobody (Sai, 9 Dec). */
export const gsPctNum = (a, b) => (!b ? 0 : a === b ? 100 : Math.min(99, Math.max(a > 0 ? 1 : 0, Math.round((a / b) * 100))));
export function gsAnalytics(people, catalog = { steps: [], exercises: [] }, { today = todayIst(), days = 28 } = {}) {
  const istDayOfMin = t => new Date((t + 330) * 60000).toISOString().slice(0, 10);
  const dayOfNum = n => new Date(n * 864e5).toISOString().slice(0, 10);
  const todayNum = Math.round(Date.parse(today + "T00:00:00Z") / 864e5);
  const window = Array.from({ length: days }, (_, i) => dayOfNum(todayNum - (days - 1 - i)));
  const inWin = new Set(window);
  const stepName = i => catalog.steps[i]?.name || "Unknown video";
  const exName = i => catalog.exercises[i]?.name || "Unknown exercise";
  const vPerDay = new Map(window.map(d => [d, { views: 0, viewers: new Set() }]));
  const ePerDay = new Map(window.map(d => [d, { recs: 0, sum: 0, scored: 0 }]));
  const aPerDay = new Map(window.map(d => [d, { people: new Set(), minutes: 0 }]));
  const byStep = new Map(), stopAt = new Map(), byEx = new Map();
  const byHour = Array(24).fill(0), byWeekday = Array(7).fill(0); // Monday first
  let views = 0, viewers = 0, recs = 0, scored = 0, scoreSum = 0, passed = 0, evaluators = 0, minutes7 = 0;
  for (const p of people) {
    const vd = new Set(), st = new Set(), hr = new Set(), ed = new Set(), ex = new Set(), ad = new Set();
    let last = null, lastV = null;
    const seen = d => { if (!last || d > last) last = d; };
    for (const [si, t] of p.v) {
      const d = istDayOfMin(t), ist = new Date((t + 330) * 60000);
      views++; vd.add(d); st.add(si); seen(d);
      const h = ist.getUTCHours(); hr.add(h); byHour[h]++; byWeekday[(ist.getUTCDay() + 6) % 7]++;
      if (!lastV || t > lastV[1]) lastV = [si, t];
      const b = byStep.get(si) || byStep.set(si, { viewers: new Set(), views: 0 }).get(si);
      b.views++; b.viewers.add(p.learnerId);
      if (inWin.has(d)) { const x = vPerDay.get(d); x.views++; x.viewers.add(p.learnerId); aPerDay.get(d).people.add(p.learnerId); }
    }
    if (p.v.length) viewers++;
    for (const [ei, score, t] of p.e) {
      const d = istDayOfMin(t);
      recs++; ed.add(d); ex.add(ei); seen(d);
      const b = byEx.get(ei) || byEx.set(ei, { attempts: 0, people: new Set(), sum: 0, scored: 0, passed: 0 }).get(ei);
      b.attempts++; b.people.add(p.learnerId);
      if (score != null) { scored++; scoreSum += score; b.sum += score; b.scored++; if (score >= PASS_SCORE) { passed++; b.passed++; } }
      if (inWin.has(d)) { const x = ePerDay.get(d); x.recs++; if (score != null) { x.sum += score; x.scored++; } aPerDay.get(d).people.add(p.learnerId); }
    }
    if (p.e.length) evaluators++;
    let m7 = 0;
    for (const [n, m] of p.a) {
      const d = dayOfNum(n);
      seen(d); ad.add(d);
      const tenths = Math.round(m * 10); // minutes are kept to 0.1: add whole tenths so the total never depends on order
      if (inWin.has(d)) { const x = aPerDay.get(d); x.people.add(p.learnerId); x.minutes += tenths; }
      if (n > todayNum - 7) m7 += tenths;
    }
    minutes7 += m7;
    m7 /= 10;
    p.lastActive = last;
    p.daysSince = last ? todayNum - Math.round(Date.parse(last + "T00:00:00Z") / 864e5) : null;
    p.minutes7 = Math.round(m7);
    p.lastVideo = lastV ? stepName(lastV[0]) : null;
    if (lastV && p.daysSince >= 7) { const b = stopAt.get(lastV[0]) || stopAt.set(lastV[0], new Set()).get(lastV[0]); b.add(p.learnerId); }
    p.stopStep = lastV && p.daysSince >= 7 ? lastV[0] : null;
    // for the click-filters in the page
    Object.assign(p, { vd: [...vd], st: [...st], hr: [...hr], ed: [...ed], ex: [...ex], ad: [...ad].filter(d => inWin.has(d)) });
    delete p.v; delete p.e; delete p.a;
  }
  const active = d => people.filter(p => p.daysSince != null && p.daysSince <= d).length;
  const pct = gsPctNum;
  const exAll = [...byEx].map(([i, b]) => ({ ex: i, name: exName(i), attempts: b.attempts, people: b.people.size, avgScore: b.scored ? Math.round(b.sum / b.scored) : null, passRate: b.scored ? pct(b.passed, b.scored) : null }));
  return {
    days: window,
    summary: { active7: active(6), activeToday: active(0), neverActive: people.filter(p => p.lastActive == null).length, minutes7: Math.round(minutes7 / 10) },
    videos: {
      views, viewers, perViewer: viewers ? Math.round((views / viewers) * 10) / 10 : 0,
      perDay: window.map(d => ({ day: d, views: vPerDay.get(d).views, viewers: vPerDay.get(d).viewers.size })),
      top: [...byStep].map(([i, b]) => ({ step: i, name: stepName(i), module: catalog.steps[i]?.module || "", viewers: b.viewers.size, views: b.views }))
        .sort((a, b) => b.viewers - a.viewers || b.views - a.views).slice(0, 10),
      stopAt: [...stopAt].map(([i, s]) => ({ step: i, name: stepName(i), module: catalog.steps[i]?.module || "", people: s.size })).sort((a, b) => b.people - a.people).slice(0, 8),
      byHour, byWeekday
    },
    evaluations: {
      recordings: recs, evaluators, scored, avgScore: scored ? Math.round(scoreSum / scored) : null, passRate: pct(passed, scored), passScore: PASS_SCORE,
      perDay: window.map(d => { const x = ePerDay.get(d); return { day: d, recordings: x.recs, avgScore: x.scored ? Math.round(x.sum / x.scored) : null }; }),
      exercises: [...exAll].sort((a, b) => b.attempts - a.attempts).slice(0, 12),
      // Lowest pass rate among ALL exercises with 20+ recordings (audit 9 Dec: was only among the 12 most practised)
      hardest: exAll.filter(x => x.passRate != null && x.attempts >= 20).sort((a, b) => a.passRate - b.passRate || b.attempts - a.attempts).slice(0, 8)
    },
    activity: {
      perDay: window.map(d => ({ day: d, people: aPerDay.get(d).people.size, minutes: Math.round(aPerDay.get(d).minutes / 10) })),
      minutesPerActive7: active(6) ? Math.round(minutes7 / 10 / active(6)) : 0
    }
  };
}

/**
 * What the GoSurila page shows for one batch: each flute's paid learners (refunded left out, Region filter applied)
 * matched to GoSurila. Names and phones only when withPeople (Admins); everyone else gets counts and graphs.
 */
export function gosurilaReport(model, byEmail, { region = "All", withPeople = false, today, catalog } = {}) {
  const out = {};
  const opt = { ...(today ? { today } : {}), since: model.batch?.startDate || null };
  const rowsOf = phase => model.learners.filter(l => l.phase === phase && l.status !== "refunded" && (region === "All" || l.region === region));
  // "both" = Straight and Side together (a learner is in one flute per batch, so nobody is counted twice)
  for (const [key, phases] of [["straight", ["Phase 1"]], ["side", ["Phase 2"]], ["both", ["Phase 1", "Phase 2"]]]) {
    const r = learnersInGosurila(phases.flatMap(rowsOf), byEmail, opt);
    r.analytics = gsAnalytics(r.people, catalog, opt);
    // People go out once (in straight / side; the page joins them for "both"); the old day-by-day series is unused
    out[key] = { counts: r.counts, cameSplit: r.cameSplit, analytics: r.analytics, ...(withPeople && key !== "both" ? { people: r.people } : {}) };
  }
  return out;
}

// ---------- Saved copy (Sai, 9 Dec: "taking so much time every time") ----------
// Every Vercel instance used to start empty and re-read GoSurila (~4 min). Now the summary of the last read is kept in
// our own database (one row, gosurila_cache): any instance shows it at once, and when it is older than REFRESH_MIN one
// instance (a lock in the same row) refreshes it in the background while everyone keeps seeing the saved numbers.
// Nothing is ever written to GoSurila.

/** Summary → small JSON (people with no activity are just an email). */
const toMin = iso => Math.round(Date.parse(iso) / 60000);
const toDayNum = d => Math.round(Date.parse(String(d).slice(0, 10) + "T00:00:00Z") / 864e5);
export function packSummary(byEmail, catalog = { steps: [], exercises: [] }) {
  const steps = catalog.steps.map(x => ({ ...x })), exercises = catalog.exercises.map(x => ({ ...x }));
  const si = new Map(steps.map((x, i) => [x.id, i])), ei = new Map(exercises.map((x, i) => [x.id, i]));
  const stepIdx = id => { if (id == null) return -1; if (!si.has(id)) { si.set(id, steps.length); steps.push({ id: String(id), name: "Video " + id, module: "" }); } return si.get(id); };
  const exIdx = id => { if (id == null) return -1; if (!ei.has(id)) { ei.set(id, exercises.length); exercises.push({ id, name: String(id) }); } return ei.get(id); };
  const active = [], quiet = [];
  for (const [email, s] of byEmail) {
    if (!s.activated && !s.videos && !s.evals && !(s.act || []).length) { quiet.push(email); continue; }
    active.push([email, s.activated ? 1 : 0, s.videos, s.evals, s.firstVideoAt, s.lastVideoAt, s.firstEvalAt, s.lastEvalAt, s.createdAt, s.accounts || 1, s.bestScore ?? null,
      (s.vids || []).map(([st, t]) => [stepIdx(st), toMin(t)]),
      (s.evs || []).map(([ex, sc, t]) => [exIdx(ex), sc, toMin(t)]),
      (s.act || []).map(([d, m]) => [toDayNum(d), m])]);
  }
  return { v: 2, active, quiet, catalog: { steps, exercises } };
}
export function unpackSummary(p) {
  const byEmail = new Map();
  for (const e of p.quiet || []) byEmail.set(e, { email: e, activated: false, videos: 0, evals: 0, firstVideoAt: null, lastVideoAt: null, firstEvalAt: null, lastEvalAt: null, createdAt: null, accounts: 1, bestScore: null });
  for (const [email, a, videos, evals, firstVideoAt, lastVideoAt, firstEvalAt, lastEvalAt, createdAt, accounts, bestScore, v, e, act] of p.active || [])
    byEmail.set(email, { email, activated: !!a, videos, evals, firstVideoAt, lastVideoAt, firstEvalAt, lastEvalAt, createdAt, accounts, bestScore, v: v || [], e: e || [], a: act || [] });
  return byEmail;
}

// The one database row. LOCK_MIN: a refresh that died (e.g. Vercel stopped it) frees the lock after this long.
const LOCK_MIN = 8;
const FAIL_WAIT_MIN = 30; // after a failed read, the next try waits this long (audit 9 Dec)
const SAVED_FORMAT = 2; // packSummary's v: 2 = with the analytics events and the catalog
const dbStore = {
  async load() {
    const { q1 } = await import("./db.js");
    return q1(`SELECT data, at, refreshing_since, error FROM gosurila_cache WHERE id = 1`);
  },
  async meta() {
    const { q1 } = await import("./db.js");
    return q1(`SELECT at, refreshing_since, error FROM gosurila_cache WHERE id = 1`);
  },
  // true = this instance may refresh now (nobody else is, or their refresh died)
  async claim() {
    const { q, q1 } = await import("./db.js");
    await q(`INSERT INTO gosurila_cache (id) VALUES (1) ON CONFLICT (id) DO NOTHING`);
    const row = await q1(`UPDATE gosurila_cache SET refreshing_since = now()
      WHERE id = 1 AND (refreshing_since IS NULL OR refreshing_since < now() - interval '${LOCK_MIN} minutes') RETURNING id`);
    return !!row;
  },
  async save(data) {
    const { q } = await import("./db.js");
    await q(`UPDATE gosurila_cache SET data = $1, at = now(), refreshing_since = NULL, error = NULL WHERE id = 1`, [JSON.stringify(data)]);
  },
  async fail(error) {
    const { q } = await import("./db.js");
    // The lock is set 22 min ahead, so with LOCK_MIN (8) nobody reads GoSurila again for 30 minutes after a failure
    await q(`UPDATE gosurila_cache SET refreshing_since = now() + interval '${FAIL_WAIT_MIN - LOCK_MIN} minutes', error = $1 WHERE id = 1`, [String(error).slice(0, 500)]);
  }
};

const cache = { data: null, at: null, format: null, loading: null, error: null, startedAt: null, othersRefreshing: false, store: dbStore };
const asIso = v => (v == null ? null : v instanceof Date ? v.toISOString() : new Date(v).toISOString());
function useSaved(row) {
  if (!row || !row.data) return false;
  const p = typeof row.data === "string" ? JSON.parse(row.data) : row.data;
  cache.data = { byEmail: unpackSummary(p.summary), catalog: p.summary.catalog || { steps: [], exercises: [] }, funnel: p.funnel, rowCounts: p.rowCounts };
  cache.at = asIso(row.at);
  cache.format = Number(p.summary?.v) || 1;
  return true;
}

/** Read GoSurila (the 4 tables side by side, one page at a time each), save the summary, free the lock. */
export function refreshGosurila({ fetchImpl = fetch, log = console, pause, retryWait, claimed = false } = {}) {
  if (!gosurilaConfigured()) return Promise.resolve(null);
  if (cache.loading) return cache.loading;
  cache.startedAt = new Date().toISOString();
  cache.loading = (async () => {
    try {
      if (!claimed && !(await cache.store.claim())) { cache.othersRefreshing = true; return cache.data; }
      const opt = { fetchImpl, pause, retryWait, deadline: Date.now() + 240000 };
      const [users, watched, xp, jobs, uploads, activity] = await Promise.all(["users", "watched_videos", "xp_ledger", "analysis_jobs", "uploads", "engagement_daily"].map(t => fetchTable(t, opt)));
      const evals = evaluationsOf(xp.rows, jobs.rows);
      const sum = summarize({ users: users.rows, watched: watched.rows, evals, activity: activity.rows });
      const catalog = buildCatalog(uploads.rows, jobs.rows);
      const funnel = appFunnel(sum.students), rowCounts = { users: users.total, watched: watched.total, evals: new Set(evals.map(e => e.key)).size };
      // Through the same pack/unpack as every other instance, so all show exactly the same numbers
      const saved = { summary: packSummary(sum.byEmail, catalog), funnel, rowCounts };
      await cache.store.save(saved);
      cache.data = { byEmail: unpackSummary(saved.summary), catalog: saved.summary.catalog, funnel, rowCounts };
      cache.format = saved.summary.v;
      cache.at = new Date().toISOString();
      cache.error = null;
      cache.othersRefreshing = false;
      return cache.data;
    } catch (e) {
      cache.error = e.message || String(e);
      log.warn?.(`[gosurila] ${cache.error}`);
      try { await cache.store.fail(cache.error); } catch { /* the lock frees itself after LOCK_MIN */ }
      return cache.data;
    } finally {
      cache.loading = null;
    }
  })();
  // On Vercel the function may be paused once the reply is sent: ask it to keep this read running (up to its 300 s)
  try { globalThis[Symbol.for("@vercel/request-context")]?.get?.()?.waitUntil?.(cache.loading); } catch { /* not on Vercel */ }
  return cache.loading;
}

/**
 * What to show now. Waits only for our own database (well under a second), never for GoSurila: loads the saved copy
 * when this instance has none or another instance saved a newer one, and starts a background refresh when it is old.
 */
export async function gosurilaNow({ force = false } = {}) {
  const base = () => ({
    configured: gosurilaConfigured(), data: cache.data, at: cache.at, error: cache.error, refreshMinutes: REFRESH_MIN(),
    loading: !!cache.loading || cache.othersRefreshing, startedAt: cache.loading ? cache.startedAt : null
  });
  if (!gosurilaConfigured()) return base();
  try {
    const m = await cache.store.meta();
    const savedAt = asIso(m?.at);
    if (savedAt && (!cache.at || savedAt > cache.at)) useSaved(await cache.store.load());
    const since = m?.refreshing_since ? Date.parse(asIso(m.refreshing_since)) : null;
    cache.locked = since != null && Date.now() - since < LOCK_MIN * 60000; // a refresh is running, or a failure's wait
    cache.othersRefreshing = cache.locked && since <= Date.now();
    // The saved row's error is the truth: cleared once any server refreshed fine (audit 9 Dec: a stale error stuck)
    if (!cache.loading) cache.error = m?.error || null;
  } catch (e) {
    cache.error = `Couldn't read the saved GoSurila copy: ${e.message || e}`;
  }
  // A copy saved by an older version (no video/exercise names or events) is refreshed at once, not after 2 hours
  const old = !cache.at || (cache.format || 1) < SAVED_FORMAT || Date.now() - Date.parse(cache.at) > REFRESH_MIN() * 60000;
  if ((force || old) && !cache.loading && !cache.locked) refreshGosurila();
  return base();
}

export const _test = { cache, TABLES, dbStore };
