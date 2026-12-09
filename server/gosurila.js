// GoSurila (the practice app) — READ-ONLY. Its read-only API key (GOSURILA_API_KEY) can only read; this file only
// ever sends GET requests. Nothing is written to GoSurila and nothing is stored in our database: the data is kept in
// memory and refreshed in the background, so a slow or broken GoSurila never slows the CRM.
// Sai, 9 Dec: who has not activated GoSurila, not watched any video, not done any evaluation; and the app's funnel.
import { normEmail } from "./match.js";
import { istDate, todayIst } from "./time.js";

const BASE = () => (process.env.GOSURILA_URL || "https://gosurila.com/api/readonly").replace(/\/+$/, "");
const REFRESH_MIN = () => Math.max(15, Number(process.env.GOSURILA_REFRESH_MINUTES) || 120);

// Only the fields we use; everything else (scores detail, audio, tokens) is dropped on arrival
const TABLES = {
  users: { limit: 1000, fields: ["_id", "email", "name", "role", "is_guest", "is_active", "activated_at", "created_at"] },
  watched_videos: { limit: 1000, fields: ["_id", "student_id", "watched_at"] },
  // Evaluations (checked 9 Dec). NOT the "sessions" table: each of its rows carries the full note-by-note scoring
  // (500 rows = 94 MB, deep pages fail with HTTP 500), so reading it would take ~15 GB and strain GoSurila.
  // Instead: xp_ledger "attempt" rows (one per scored recording, every one has a score; from 16 Aug) and
  // analysis_jobs (recordings scored on GoSurila's server; from 22 Jul). Same attempt_id in both, counted once.
  xp_ledger: { limit: 1000, fields: ["_id", "student_id", "attempt_id", "reason", "score", "created_at"] },
  analysis_jobs: { limit: 1000, fields: ["_id", "student_id", "attempt_id", "status", "created_at"] }
};

/** Scored recordings from both tables, one row per attempt: [{ key, student_id, created_at, score }]. */
export function evaluationsOf(xpRows, jobRows) {
  const out = [];
  for (const x of xpRows) if (x.reason === "attempt" && x.score != null) out.push({ key: x.attempt_id || x._id, student_id: x.student_id, created_at: x.created_at, score: x.score });
  for (const j of jobRows) if (!j.status || j.status === "done") out.push({ key: j.attempt_id || j._id, student_id: j.student_id, created_at: j.created_at, score: null });
  return out;
}

export const gosurilaConfigured = () => !!process.env.GOSURILA_API_KEY;

const sleep = ms => new Promise(r => setTimeout(r, ms));

async function getPage(table, limit, offset, fetchImpl, retryWait = 2000) {
  let last = null;
  for (let i = 0; i < 5; i++) {
    try {
      const r = await fetchImpl(`${BASE()}/tables/${table}?limit=${limit}&offset=${offset}`, {
        method: "GET", headers: { "X-API-Key": process.env.GOSURILA_API_KEY }, signal: AbortSignal.timeout(60000)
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
export async function fetchTable(table, { fetchImpl = fetch, pause = 200, retryWait = 2000 } = {}) {
  const { limit, fields } = TABLES[table];
  const pick = r => Object.fromEntries(fields.map(k => [k, r[k] ?? null]));
  const first = await getPage(table, limit, 0, fetchImpl, retryWait);
  const rows = first.rows.map(pick);
  for (let o = limit; o < first.total; o += limit) {
    rows.push(...(await getPage(table, limit, o, fetchImpl, retryWait)).rows.map(pick));
    if (pause) await sleep(pause);
  }
  // Rows can be added while we page (newest first), so a page boundary may repeat a row; never fewer than the total
  if (rows.length < first.total) throw new Error(`GoSurila ${table}: got ${rows.length} of ${first.total} rows`);
  return { total: first.total, rows };
}

/**
 * One record per GoSurila student: activated or not, how many videos watched, how many evaluations done.
 * users / watched / evals = raw rows (see TABLES). Guests and staff (role other than student) are left out.
 */
export function summarize({ users, watched, evals }) {
  const byId = new Map();
  for (const u of users) {
    if (u.is_guest || (u.role && u.role !== "student")) continue;
    byId.set(u._id, {
      id: u._id, email: normEmail(u.email), name: u.name || "", createdAt: u.created_at || null,
      // Activated = is_active. GoSurila's activated_at only exists from 25 Nov 2026 (867 people watched videos with it
      // blank); checked 9 Dec: all 23,988 is_active=false accounts show no use at all (no video, onboarding, verified
      // email or email-code sign-in), and every video watcher is is_active=true.
      activated: u.is_active === true, activatedAt: u.activated_at || null,
      videos: 0, firstVideoAt: null, lastVideoAt: null, evals: 0, firstEvalAt: null, lastEvalAt: null, bestScore: null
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
    if (e.created_at && (!s.firstEvalAt || e.created_at < s.firstEvalAt)) s.firstEvalAt = e.created_at;
    if (e.created_at && (!s.lastEvalAt || e.created_at > s.lastEvalAt)) s.lastEvalAt = e.created_at;
    if (typeof e.score === "number" && (s.bestScore == null || e.score > s.bestScore)) s.bestScore = e.score;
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
      bestScore: cur.bestScore == null ? s.bestScore : s.bestScore == null ? cur.bestScore : Math.max(cur.bestScore, s.bestScore)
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
export function learnersInGosurila(rows, byEmail, { today = todayIst(), days = 28 } = {}) {
  const people = rows.map(r => {
    const s = byEmail.get(normEmail(r.email)) || null;
    return {
      learnerId: r.id, name: r.name, email: r.email, phone: r.phone, region: r.region, phase: r.phase,
      weeksAttended: r.weeksAttended, heldWeeks: r.heldWeeks,
      stage: stageOf(s), hasAccount: !!s, activated: !!s?.activated, joinedAppAt: s?.createdAt || null,
      videos: s?.videos || 0, evals: s?.evals || 0, lastVideoAt: s?.lastVideoAt || null, lastEvalAt: s?.lastEvalAt || null,
      firstVideoAt: s?.firstVideoAt || null, firstEvalAt: s?.firstEvalAt || null,
      bestScore: s?.bestScore ?? null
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
      byStage: Object.fromEntries(GS_STAGES.map(([k]) => [k, n(p => p.stage === k)]))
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
 * What the GoSurila page shows for one batch: each flute's paid learners (refunded left out, Region filter applied)
 * matched to GoSurila. Names and phones only when withPeople (Admins); everyone else gets counts and graphs.
 */
export function gosurilaReport(model, byEmail, { region = "All", withPeople = false, today } = {}) {
  const out = {};
  for (const [key, phase] of [["straight", "Phase 1"], ["side", "Phase 2"]]) {
    const rows = model.learners.filter(l => l.phase === phase && l.status !== "refunded" && (region === "All" || l.region === region));
    const r = learnersInGosurila(rows, byEmail, today ? { today } : {});
    out[key] = withPeople ? r : { counts: r.counts, cameSplit: r.cameSplit, daily: r.daily };
  }
  return out;
}

// ---------- In-memory copy, refreshed in the background ----------
const cache = { data: null, at: null, loading: null, error: null, startedAt: null };

/** Start a refresh if none is running; returns the running promise. */
export function refreshGosurila({ fetchImpl = fetch, log = console, pause, retryWait } = {}) {
  if (!gosurilaConfigured()) return Promise.resolve(null);
  if (cache.loading) return cache.loading;
  cache.startedAt = new Date().toISOString();
  cache.loading = (async () => {
    try {
      const users = await fetchTable("users", { fetchImpl, pause, retryWait });
      const watched = await fetchTable("watched_videos", { fetchImpl, pause, retryWait });
      const xp = await fetchTable("xp_ledger", { fetchImpl, pause, retryWait });
      const jobs = await fetchTable("analysis_jobs", { fetchImpl, pause, retryWait });
      const evals = evaluationsOf(xp.rows, jobs.rows);
      const sum = summarize({ users: users.rows, watched: watched.rows, evals });
      cache.data = { ...sum, funnel: appFunnel(sum.students), rowCounts: { users: users.total, watched: watched.total, evals: new Set(evals.map(e => e.key)).size } };
      cache.at = new Date().toISOString();
      cache.error = null;
      return cache.data;
    } catch (e) {
      cache.error = e.message || String(e);
      log.warn?.(`[gosurila] ${cache.error}`);
      return cache.data;
    } finally {
      cache.loading = null;
    }
  })();
  // On Vercel the function may be paused once the reply is sent: ask it to keep this read running (up to its 300 s)
  try { globalThis[Symbol.for("@vercel/request-context")]?.get?.()?.waitUntil?.(cache.loading); } catch { /* not on Vercel */ }
  return cache.loading;
}

/** What we have now (never waits for GoSurila); starts a refresh when the copy is missing or old. */
export function gosurilaNow({ force = false } = {}) {
  const old = !cache.at || Date.now() - Date.parse(cache.at) > REFRESH_MIN() * 60000;
  if (gosurilaConfigured() && (force || old) && !cache.loading) refreshGosurila();
  return {
    configured: gosurilaConfigured(), data: cache.data, at: cache.at, loading: !!cache.loading,
    startedAt: cache.loading ? cache.startedAt : null, error: cache.error, refreshMinutes: REFRESH_MIN()
  };
}

export const _test = { cache, TABLES };
