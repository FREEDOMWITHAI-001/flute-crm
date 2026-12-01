// AI assistant: OpenAI chat completions with tool calling over the CRM's own numbers.
// Tools run on the server with the signed-in user's role; the role decides which tools exist AND which
// may run (checked again at execution time). The API key never leaves the server and is never logged.
import { q, q1 } from "./db.js";
import * as store from "./store.js";
import { WEEKS } from "./model.js";
import { STRAIGHT_IDXS, SIDE_IDXS, countWeeks, retentionWeeks } from "./overlap.js";
import { CHAT_HELP, helpFor } from "./chat-help.js";

// OPENAI_BASE_URL is only for local testing against a stand-in server; production leaves it unset
export const OPENAI_URL = `${(process.env.OPENAI_BASE_URL || "https://api.openai.com/v1").replace(/\/$/, "")}/chat/completions`;
export const DEFAULT_MODEL = "gpt-4.1-mini";
export const MAX_MESSAGES = 12;
export const MAX_CHARS = 2000;
export const MAX_TOOL_ROUNDS = 5;
const TIMEOUT_MS = 30_000;
const RESULT_CHARS = 8000;

export const NO_KEY_MESSAGE = "AI not connected yet. Ask an admin to add the OpenAI key.";
const BUSY_MESSAGE = "The AI assistant couldn't answer just now. Please try again in a minute.";
const SLOW_MESSAGE = "The AI assistant took too long to answer. Please try again.";

// Tests (and only tests) swap the HTTP client; the real one is the global fetch.
let fetchOverride = null;
export function setChatFetch(fn) { fetchOverride = fn || null; }

const fail = (status, message) => Object.assign(new Error(message), { status, expose: true });

// ---------------------------------------------------------------- Roles

const ALL_TOOLS = ["list_batches", "batch_overview", "list_counts", "week_query", "retention_detail", "find_learner", "learner_details", "session_summary", "app_help"];
export const ROLE_TOOLS = {
  "Admin": ALL_TOOLS,
  "Viewer": ["list_batches", "batch_overview", "list_counts", "week_query", "retention_detail", "session_summary", "app_help"],
  "Team member": ["list_counts", "find_learner", "learner_details", "app_help"]
};
export const toolsForRole = role => ROLE_TOOLS[role] || ["app_help"];

const PII_KEYS = new Set(["names", "email", "phone", "people", "matches", "learnerIds", "zoomName", "zoomEmail", "callerName", "by", "note", "lastEvents", "batchHistory"]);
/** Deep copy without personal fields (Viewer results). A "name" goes too when it sits next to an email or phone (a person, not a batch). */
export function stripPii(v) {
  if (Array.isArray(v)) return v.map(stripPii);
  if (v && typeof v === "object") {
    const person = "email" in v || "phone" in v;
    return Object.fromEntries(Object.entries(v).filter(([k]) => !PII_KEYS.has(k) && !(person && k === "name")).map(([k, x]) => [k, stripPii(x)]));
  }
  return v;
}

// ---------------------------------------------------------------- Shared helpers

const FLUTES = {
  straight: { label: "Straight Flute (weeks 1–7)", phase: "Phase 1", key: "p1", idxs: STRAIGHT_IDXS },
  side: { label: "Side Flute (weeks 8–14; weeks 1–7 were their Straight Flute)", phase: "Phase 2", key: "p2", idxs: [...STRAIGHT_IDXS, ...SIDE_IDXS] }
};
const fluteOf = (v, { optional = false } = {}) => {
  const s = String(v ?? "").toLowerCase();
  if (!s) return optional ? null : "straight";
  if (s.startsWith("straight") || s === "phase 1" || s === "p1" || s === "1") return "straight";
  if (s.startsWith("side") || s === "phase 2" || s === "p2" || s === "2") return "side";
  throw fail(400, `Unknown flute "${v}" (use straight or side)`);
};

async function resolveBatch(batchId) {
  const batches = await store.listBatches();
  const id = batchId == null || batchId === "" ? await store.defaultBatchId() : Number(batchId);
  const batch = batches.find(b => b.id === id);
  if (!batch) throw fail(404, batchId == null ? "No batches set up yet" : `Batch ${batchId} not found (use list_batches)`);
  return { batch, batches };
}
const batchLabel = b => b.name || `Batch starting ${b.startDate}`;

async function attendedDefinition() {
  const r = await store.getRules();
  const types = r.attendedSessionTypes || [];
  return `Attended = ${r.attendedMinMinutes}+ minutes in a session that week (${types.length === 3 ? "any session: Sunday, Tuesday or Thursday" : types.join(" / ") || "Sunday Learning"}). Weeks not held yet are ignored.`;
}

/**
 * Week-by-week detail for a batch and flute. Straight = the Phase 1 group of this batch (weeks 1–7 of its
 * journey). Side = the people in Phase 2 of this batch, all 14 weeks: 1–7 from their Straight Flute in the
 * previous batch, 8–14 from this batch (store.sideJourney). Returns null when the batch doesn't exist.
 */
export async function retentionDetail(batchId, flute = "straight") {
  const batches = await store.listBatches();
  const batch = batches.find(b => b.id === Number(batchId));
  if (!batch) return null;
  const f = FLUTES[flute];
  const base = { batchId: batch.id, batchName: batchLabel(batch), flute, fluteLabel: f.label, definition: await attendedDefinition() };
  if (flute === "side") {
    const j = await store.sideJourney(batch.id);
    const weeks = retentionWeeks(j.learners, f.idxs).map(({ idx, ...w }) => ({ week: idx + 1, ...w }));
    const prev = [...batches].reverse().find(b => b.startDate < batch.startDate);
    return {
      ...base,
      cohort: { batchId: batch.id, name: batchLabel(batch), startDate: prev ? prev.startDate : null, straightBatchId: prev ? prev.id : null },
      learners: j.learners.length,
      weeks,
      ...(j.learners.length ? {} : { note: "Nobody is in Side Flute in this batch." })
    };
  }
  const j = await store.journey(batch.id);
  const weeks = retentionWeeks(j.learners, f.idxs).map(({ idx, ...w }) => ({ week: idx + 1, ...w }));
  return {
    ...base,
    cohort: { batchId: batch.id, name: batchLabel(batch), startDate: batch.startDate },
    learners: j.learners.length,
    weeks
  };
}

async function journeyFor(batch, batches, flute) {
  if (flute === "side") return { cohortBatch: batch, learners: (await store.sideJourney(batch.id)).learners };
  return { cohortBatch: batch, learners: (await store.journey(batch.id)).learners };
}

// ---------------------------------------------------------------- Tools

const P = (props, required = []) => ({ type: "object", properties: props, required, additionalProperties: false });
const batchProp = { type: "integer", description: "Batch id from list_batches. Leave out for the current (default) batch." };
const fluteProp = { type: "string", enum: ["straight", "side"], description: "straight = Straight Flute, the group that started in this batch (weeks 1–7); side = Side Flute, the group that started one batch earlier (weeks 8–14, plus their Straight weeks 1–7 from the previous batch)." };

export const TOOL_DEFS = {
  list_batches: { description: "List all batches (id, name, start/end date, status) and which one is the current default.", parameters: P({}) },
  batch_overview: { description: "Overview numbers for a batch, per flute (never added together): paid learners, came in week 1, retention (of week-1 starters, any session, still coming in the latest week) plus the Sunday-only line, today's calls per call list, paid never came, finished, repeat students, came back after a call, last/next sessions.", parameters: P({ batchId: batchProp, flute: fluteProp }) },
  list_counts: { description: "Sizes of the 7 call lists (1 Missed last week, 2 Stopped after 3+ weeks, 3 Side: missed near the end, 4 Stopped after 1–2 weeks, 5 Paid, never came, 6 Paid late: move to next batch, 7 Coming every week), plus Diamond showcase, attended but not paid, active only, do-not-contact, follow-ups due.", parameters: P({ batchId: batchProp, flute: fluteProp }) },
  week_query: {
    description: "Count people by weeks attended (any session, 20+ min). mode all = came every listed week (\"week 2 and 5\"); any = unique people who came to at least one; none = came to none; new = first-timers in those weeks; exactly = came to exactly those weeks and no other.",
    parameters: P({ batchId: batchProp, flute: fluteProp, weeks: { type: "array", items: { type: "integer" }, description: "Week numbers. straight: 1–7. side: 1–14 (1–7 = their Straight weeks in the previous batch, 8–14 = Side weeks). If a user says 'side flute week 2' they usually mean the 2nd Side week = 9." }, mode: { type: "string", enum: ["all", "any", "none", "new", "exactly"] } }, ["flute", "weeks", "mode"])
  },
  retention_detail: { description: "Week by week for a flute: attended, new this week, returning, total unique so far, came every week so far, and overlap combinations like W1+W3.", parameters: P({ batchId: batchProp, flute: fluteProp }, ["flute"]) },
  find_learner: { description: "Find learners by name, email or phone (max 5).", parameters: P({ query: { type: "string" } }, ["query"]) },
  learner_details: { description: "One learner: profile, batch, flute, status, weeks attended, minutes per week, calls and marks summary, last 10 journey events.", parameters: P({ learnerId: { type: "integer" } }, ["learnerId"]) },
  session_summary: { description: "Sessions of a batch with attendance (paid learners 20+ min), average minutes, late / left early. Filter by date (YYYY-MM-DD) and/or type (sunday, tuesday, thursday).", parameters: P({ batchId: batchProp, date: { type: "string" }, type: { type: "string" } }) },
  app_help: { description: "How the app works: pages, tabs, groups, rules and roles. Topic e.g. overview, call list, retention, setup, rules, log call, roles.", parameters: P({ topic: { type: "string" } }) }
};

const IMPL = {
  async list_batches() {
    const def = await store.defaultBatchId();
    const rows = await store.batchSummaries();
    return { defaultBatchId: def, batches: rows.slice(-12).map(b => ({ id: b.id, name: b.name, startDate: b.startDate, endDate: b.endDate, status: b.status, hasData: b.hasData, isDefault: b.id === def })) };
  },

  async batch_overview({ batchId, flute }) {
    const { batch } = await resolveBatch(batchId);
    const ov = await store.overview(batch.id);
    const f = fluteOf(flute, { optional: true });
    const rules = await store.getRules();
    const phaseBlock = key => {
      const s = ov.batch.phaseSummary.All[key];
      const ph = key === "p1" ? "Phase 1" : "Phase 2";
      const n = arr => arr.filter(x => x.phase === ph).length;
      return {
        flute: key === "p1" ? FLUTES.straight.label : FLUTES.side.label,
        paidLearners: s.paid, refunded: s.refunded, paidAfterStart: s.paidAfterStart, repeatStudents: s.repeat,
        cameInFirstWeekAnySession: s.w1AnyAttended,
        retention: s.w1AnyAttended && s.anyWeek ? { stillComing: s.retainedNow, ofWeek1Starters: s.w1AnyAttended, pct: Math.round((s.retainedNow / s.w1AnyAttended) * 100), latestWeek: s.anyWeek + s.weekOffset } : null,
        finishedCameInLastWeek: s.finished,
        week1SundayAttended: s.w1Synced ? s.w1Attended : null,
        currentWeek: s.currentWeek ? s.currentWeek + s.weekOffset : null, currentWeekSundayAttended: s.currentWeekAttended,
        sundayByWeek: s.weeklySundayAttended.map((v, i) => v == null ? null : { week: i + 1 + s.weekOffset, attended: v, ofWeek1Starters: s.weeklyRetainedFromW1[i] }).filter(Boolean),
        avgMinutes: s.avgMinutes, stayed60PlusPct: s.stayed60Pct,
        todaysCalls: Object.fromEntries(Object.entries(ov.simple.callLists || {}).map(([k, arr]) => [k, n(arr)])),
        neverCame: n(ov.simple.neverCame), regular: n(ov.simple.regular),
        calledBack: { called: n(ov.simple.calledBack), cameBack: ov.simple.calledBack.filter(x => x.phase === ph && x.came).length }
      };
    };
    const card = s => s && { date: s.date, type: s.type, flute: s.phase === "Phase 2" ? "side" : "straight", week: s.weekLabel, came: s.came, avgMinutes: s.avgMinutes };
    return {
      batch: { id: ov.batch.id, name: ov.batch.name, startDate: ov.batch.startDate, endDate: ov.batch.endDate, status: ov.batch.status },
      definition: `Retention = of the paid learners who came in the flute's first week (any session, ${rules.attendedMinMinutes}+ min), how many came in the latest week. sundayByWeek is the Sunday-only line: "ofWeek1Starters" = of the week-1 Sunday attendees, how many came that Sunday. Paid never came = no session of ${rules.attendedMinMinutes}+ min in the flute so far.`,
      ...(f ? { [f]: phaseBlock(FLUTES[f].key) } : { straight: phaseBlock("p1"), side: phaseBlock("p2") }),
      unmatchedZoomPeople: ov.simple.unmatchedCount,
      latestSunday: ov.simple.latestSunday,
      lastSessions: ov.simple.lastSessions.slice(0, 4).map(card),
      nextSessions: ov.simple.nextSessions.slice(0, 2).map(card),
      alerts: ov.alerts.map(a => a.title),
      page: "Overview"
    };
  },

  async list_counts({ batchId, flute }) {
    const { batch } = await resolveBatch(batchId);
    const l = await store.lists(batch.id);
    const f = fluteOf(flute, { optional: true });
    const pick = arr => (arr || []).filter(r => !f || r.phase === FLUTES[f].phase).length;
    const today = await store.today();
    const due = await q1(
      `SELECT count(*)::int AS n FROM (
         SELECT DISTINCT ON (learner_id) follow_up, outcome, (called_at AT TIME ZONE 'Asia/Kolkata')::date = $1::date AS today
           FROM call_logs ORDER BY learner_id, called_at DESC) c
        WHERE c.follow_up IS NOT NULL AND c.follow_up <= $1::date AND NOT c.today AND c.outcome <> 'Asked not to be called'`, [today]);
    return {
      batch: { id: batch.id, name: batchLabel(batch) },
      flute: f ? FLUTES[f].label : "both flutes",
      groups: {
        "1. Missed last week": pick(l.callLists?.just_slipped),
        "2. Stopped after 3+ weeks": pick(l.callLists?.slipping),
        "3. Side: missed near the end (weeks 12–14)": pick(l.callLists?.finish_line),
        "4. Stopped after 1–2 weeks": pick(l.callLists?.early_drop),
        "5. Paid, never came": pick(l.callLists?.never_started),
        "6. Paid late: move to next batch": pick(l.callLists?.paid_after_start),
        "7. Coming every week (Showcase, next level)": pick(l.callLists?.steady),
        "Attended but not paid": pick(l.notPaid),
        "Diamond Showcase": pick(l.diamondShowcase),
        "Active only (all batches, last 14 days)": pick(l.activeOnly),
        "Do-not-contact": pick(l.doNotContact)
      },
      followUpsDueToday: due?.n ?? 0,
      page: "Call list (groups on the left)"
    };
  },

  async week_query({ batchId, flute, weeks, mode }, { role }) {
    const { batch, batches } = await resolveBatch(batchId);
    const fl = fluteOf(flute);
    const list = (Array.isArray(weeks) ? weeks : [weeks]).map(Number).filter(Number.isInteger);
    if (!list.length) throw fail(400, "Give at least one week number");
    const note = fl === "side" ? "Side Flute weeks 1–7 are these people's Straight Flute weeks in the previous batch; weeks 8–14 are their Side Flute weeks in this batch." : null;
    const labels = list;
    const range = fl === "straight" ? [1, WEEKS] : [1, 2 * WEEKS];
    const bad = labels.filter(w => w < range[0] || w > range[1]);
    if (bad.length) throw fail(400, `${FLUTES[fl].label} has weeks ${range[0]}–${range[1]}; week ${bad.join(", ")} is outside it`);
    const { cohortBatch, learners } = await journeyFor(batch, batches, fl);
    const r = countWeeks(learners, labels.map(w => w - 1), mode || "all", { scope: FLUTES[fl].idxs });
    const byId = new Map(learners.map(l => [l.id, l]));
    const out = {
      batch: { id: batch.id, name: batchLabel(batch) },
      group: fl === "side" ? `Side Flute people in ${batchLabel(cohortBatch)}` : `Straight Flute group that started in ${batchLabel(cohortBatch)}`,
      flute: FLUTES[fl].label,
      mode: r.mode, weeksCounted: r.weeks, weeksNotHeldYet: r.ignored,
      count: r.count, outOf: r.outOf,
      definition: await attendedDefinition(),
      page: "Retention",
      ...(note ? { note } : {})
    };
    if (role === "Admin" && r.count) out.people = r.learnerIds.slice(0, 10).map(id => byId.get(id)?.name).filter(Boolean);
    return out;
  },

  async retention_detail({ batchId, flute }) {
    const { batch } = await resolveBatch(batchId);
    const d = await retentionDetail(batch.id, fluteOf(flute));
    return { ...d, page: "Retention" };
  },

  async find_learner({ query }, { role } = {}) {
    const s = String(query || "").trim();
    if (s.length < 2) throw fail(400, "Type at least 2 letters of a name, email or phone");
    const term = `%${s.replace(/[\\%_]/g, c => "\\" + c)}%`;
    const digits = s.replace(/\D/g, "");
    const rows = await q(
      `SELECT id, name, email, phone, status FROM learners
        WHERE name ILIKE $1 OR email ILIKE $1 OR phone ILIKE $1 OR ($2 <> '' AND regexp_replace(coalesce(phone, ''), '\\D', '', 'g') LIKE '%' || $2 || '%')
        ORDER BY name LIMIT 5`, [term, digits.length >= 6 ? digits : ""]);
    if (role === "Team member") {
      const ok = await teamVisibleIds();
      const mine = rows.filter(r => ok.has(Number(r.id)));
      return { matches: mine, note: mine.length < rows.length ? "Only people on your call lists are shown." : undefined };
    }
    return { matches: rows, note: rows.length === 5 ? "Showing the first 5; ask for a fuller name, email or phone to narrow it." : undefined };
  },

  async learner_details({ learnerId }, { role } = {}) {
    const id = Number(learnerId);
    if (!Number.isInteger(id) || id <= 0) throw fail(400, "Give a learner id from find_learner");
    if (role === "Team member" && !(await teamVisibleIds()).has(id)) throw fail(403, "That learner isn't on your call lists");
    const p = await store.learnerProfile(id, NaN);
    if (!p) throw fail(404, "Learner not found");
    const batches = await store.listBatches();
    const shown = batches.find(b => b.id === p.shownBatchId);
    const [calls, acts, life, sessions] = await Promise.all([
      q(`SELECT outcome, reason, follow_up::text AS "followUp", note, caller_name AS "by", called_at AS "at" FROM call_logs WHERE learner_id = $1 ORDER BY called_at DESC`, [id]),
      q(`SELECT channel, action, note, by_name AS "by", created_at AS "at" FROM activity_logs WHERE learner_id = $1 ORDER BY created_at DESC`, [id]),
      store.learnerLifeEvents(id),
      store.learnerSessions(id)
    ]);
    const events = [
      ...calls.map(c => ({ at: new Date(c.at).toISOString(), what: `Call: ${c.outcome}`, detail: [c.reason, c.followUp ? `follow up ${c.followUp}` : null, c.note].filter(Boolean).join(" · ") })),
      ...acts.map(a => ({ at: new Date(a.at).toISOString(), what: `${a.channel}: ${a.action}`, detail: a.note || "" })),
      ...life.map(x => ({ at: x.at, what: x.title, detail: x.detail || "" })),
      ...sessions.map(s => ({ at: `${s.date}T12:00:00.000Z`, what: `${s.came ? "Came to" : "Joined"} ${s.type}, week ${s.week}`, detail: `${s.minutes} min · ${s.batch} batch` }))
    ].sort((a, b) => b.at.localeCompare(a.at)).slice(0, 10).map(e => ({ ...e, at: e.at.slice(0, 10) }));
    const byChannel = acts.reduce((o, a) => ((o[a.channel] = (o[a.channel] || 0) + 1), o), {});
    return {
      id: p.id, name: p.name, email: p.email, phone: p.phone, country: p.country, region: p.region,
      paymentDate: p.paymentDate, refunded: p.status === "refunded", doNotContact: p.doNotContact,
      batch: shown ? { id: shown.id, name: batchLabel(shown) } : null,
      flute: p.phase === "Phase 1" ? FLUTES.straight.label : p.phase === "Phase 2" ? FLUTES.side.label : "not in a batch",
      status: p.status, weeksAttended: p.weeksAttended, weeksHeld: p.heldWeeks, currentStreak: p.currentStreak,
      lastAttended: p.lastAttended, totalMinutes: p.totalMinutes, missedSundaysInARow: p.missedStreak ?? null,
      minutesByWeek: (p.weeks || []).map(w => ({ week: w.label ?? w.week, status: w.status, sun: w.sun, tue: w.tue, thu: w.thu })),
      batchHistory: (p.batchHistory || []).slice(-6),
      calls: { total: calls.length, last: calls.slice(0, 3).map(c => ({ at: new Date(c.at).toISOString().slice(0, 10), outcome: c.outcome, reason: c.reason, followUp: c.followUp })) },
      marks: byChannel,
      lastEvents: events,
      page: "Customers → search and click the learner (Team members: Call list → click the person)"
    };
  },

  async session_summary({ batchId, date, type }) {
    const { batch } = await resolveBatch(batchId);
    const m = await store.getBatchModel(batch.id);
    const t = String(type || "").toLowerCase();
    let rows = m.sessions.filter(s => (!date || s.date === date) && (!t || s.type.toLowerCase().includes(t.replace(/s$/, "").split(" ")[0])));
    let picked;
    if (date || t) picked = rows.slice(-10);
    else {
      const synced = rows.filter(s => s.status === "Synced").slice(-6);
      const next = rows.filter(s => s.status === "Upcoming").slice(0, 2);
      picked = [...synced, ...next];
    }
    return {
      batch: { id: batch.id, name: batchLabel(batch) },
      matched: rows.length,
      definition: `"paidCame" = paid learners of that flute who stayed ${m.rules.attendedMinMinutes}+ minutes.`,
      sessions: picked.map(s => ({
        date: s.date, day: s.day, type: s.type, flute: s.phase === "Phase 2" ? "side" : "straight", week: s.weekLabel, status: s.status,
        paidCame: s.paidAttended ?? null, paidLearnersInFlute: s.cohort ?? null, otherFluteCame: s.otherPhaseAttended ?? null,
        unmatchedCame: s.unmatchedAttended, joined: s.joined, avgMinutes: s.avgMinutes, pctLate: s.pctLate, pctLeftEarly: s.pctLeftEarly
      })),
      page: "Sessions"
    };
  },

  async app_help({ topic }) {
    return { help: helpFor(topic) };
  }
};

/** Learner ids a Team member can see: everyone on the current batch's lists (what their Call list page shows). */
async function teamVisibleIds() {
  const l = await store.lists(await store.defaultBatchId());
  const ids = new Set();
  for (const k of ["missedTwice", "droppedOff", "lateJoiners", "diamondShowcase", "activeOnly", "doNotContact"]) for (const r of l[k] || []) if (r.id != null) ids.add(Number(r.id));
  for (const arr of Object.values(l.callLists || {})) for (const r of arr) if (r.id != null) ids.add(Number(r.id));
  return ids;
}

/** Run one tool for a user. Role is checked here, whatever the model asked for. Never throws. */
export async function runTool(name, args, user) {
  const role = user?.role;
  if (!Object.hasOwn(IMPL, name) || !toolsForRole(role).includes(name)) return { error: "not allowed for your role" };
  try {
    const out = await IMPL[name](args && typeof args === "object" ? args : {}, { role, user });
    return role === "Admin" || role === "Team member" ? out : stripPii(out);
  } catch (e) {
    return { error: e.expose || (e.status && e.status < 500) ? e.message : "Couldn't get that data right now" };
  }
}

// ---------------------------------------------------------------- Prompt & loop

export async function systemPrompt(user, context = {}) {
  const role = user?.role || "Viewer";
  let batchLine = "";
  try {
    const id = await store.defaultBatchId();
    const b = (await store.listBatches()).find(x => x.id === id);
    if (b) batchLine = `The current (default) batch is id ${b.id}, "${batchLabel(b)}", started ${b.startDate}.`;
  } catch { /* no batches yet */ }
  const scope = {
    "Admin": "This user is an Admin and may see everything, including names and contact details.",
    "Viewer": "This user is a Viewer: give numbers only, never names, emails or phone numbers. They can open Overview and Retention.",
    "Team member": "This user is a Team member who works the call lists: help them find a learner and see that person's details, and give call-list group sizes. Do not give batch-wide analytics; for those, say an Admin can help."
  }[role] || "";
  return [
    "You are the Flute Gandharvas CRM assistant, inside the Hackathon attendance app (Zoom attendance + TagMango paid learners).",
    "Write in plain, simple English. Keep answers short: a sentence or two, or a few bullets.",
    "Always use the tools for any number. Never invent or guess numbers, names or dates. If a tool returns an error or no data, say so plainly.",
    "When you give a number, say which batch and which flute it is for and the definition used: attended = 20+ minutes; retention = of the week-1 starters (any session), still coming in the latest week, with the Sunday-only line as a second number; Straight Flute = weeks 1–7, Side Flute = weeks 8–14. Never add Straight and Side into one percentage.",
    "Name the page (and tab or group) where the user can see it, e.g. \"Overview\", \"Call list → Dropped off\", \"Retention\", \"Setup → Check names\".",
    viewingLine(context),
    "If the user doesn't name a batch, use the current batch and say so. If a tool says \"not allowed for your role\", tell the user their role can't see that.",
    `Today is ${await store.today().catch(() => "unknown")}. ${batchLine}`,
    `User: ${user?.name || user?.email || "unknown"}, role ${role}. ${scope}`,
    "",
    "HELP (how the app works):",
    CHAT_HELP
  ].join("\n");
}

/** Clean the client's messages: user/assistant text only, each capped, last 12 kept, must end with the user. */
export function cleanMessages(raw) {
  if (!Array.isArray(raw)) throw fail(400, "Send messages as a list");
  const msgs = raw
    .filter(m => m && (m.role === "user" || m.role === "assistant") && typeof m.content === "string")
    .map(m => ({ role: m.role, content: m.content.trim().slice(0, MAX_CHARS) }))
    .filter(m => m.content)
    .slice(-MAX_MESSAGES);
  if (!msgs.length || msgs[msgs.length - 1].role !== "user") throw fail(400, "Type a question first");
  return msgs;
}

async function callOpenAI({ fetchImpl, apiKey, model, messages, tools, timeoutMs }) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const body = { model, messages, temperature: 0.2 };
    if (tools?.length) { body.tools = tools; body.tool_choice = "auto"; }
    const res = await fetchImpl(OPENAI_URL, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${apiKey}` },
      body: JSON.stringify(body),
      signal: ctrl.signal
    });
    if (!res.ok) {
      console.error(`OpenAI request failed with HTTP ${res.status}`);
      throw fail(502, BUSY_MESSAGE);
    }
    const json = await res.json();
    const msg = json?.choices?.[0]?.message;
    if (!msg) throw fail(502, BUSY_MESSAGE);
    return msg;
  } catch (e) {
    if (e.expose) throw e;
    const slow = e.name === "AbortError" || e.name === "TimeoutError";
    console.error(`OpenAI request failed: ${slow ? "timeout" : e.name || "error"}`);
    throw fail(502, slow ? SLOW_MESSAGE : BUSY_MESSAGE);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * One chat turn. Returns { reply, tools: [names used] }.
 * Errors carry .status: 400 bad input, 503 no key, 502 OpenAI failed or timed out.
 */
// What the user is looking at right now (sent by the page); only trusted for ids and fixed words
function viewingLine(ctx = {}) {
  const bid = /^\d{1,9}$/.test(String(ctx.batchId ?? "")) ? Number(ctx.batchId) : null;
  const flute = { "Phase 1": "Straight Flute", "Phase 2": "Side Flute", All: "both flutes" }[ctx.flute] || null;
  const page = /^[a-z]{2,20}$/.test(String(ctx.page || "")) ? ctx.page : null;
  if (!bid && !flute && !page) return "";
  return `The user is looking at${bid ? ` batch id ${bid}` : ""}${flute ? `, ${flute}` : ""}${page ? `, page "${page}"` : ""}. Use that batch and flute when they don't say otherwise.`;
}

export async function runChat({ messages, user, context = {}, apiKey = process.env.OPENAI_API_KEY, model = process.env.OPENAI_MODEL || DEFAULT_MODEL, fetchImpl, timeoutMs = TIMEOUT_MS }) {
  if (!apiKey) throw fail(503, NO_KEY_MESSAGE);
  const doFetch = fetchImpl || fetchOverride || globalThis.fetch;
  const history = cleanMessages(messages);
  const allowed = toolsForRole(user?.role);
  const tools = allowed.map(name => ({ type: "function", function: { name, description: TOOL_DEFS[name].description, parameters: TOOL_DEFS[name].parameters } }));
  const convo = [{ role: "system", content: await systemPrompt(user, context) }, ...history];
  const used = [];
  for (let round = 0; round <= MAX_TOOL_ROUNDS; round++) {
    const last = round === MAX_TOOL_ROUNDS;
    const msg = await callOpenAI({ fetchImpl: doFetch, apiKey, model, messages: convo, tools: last ? null : tools, timeoutMs });
    const calls = Array.isArray(msg.tool_calls) ? msg.tool_calls : [];
    if (!calls.length || last) {
      const reply = String(msg.content || "").trim() || "Sorry, I couldn't find an answer to that.";
      return { reply, tools: [...new Set(used)] };
    }
    convo.push({ role: "assistant", content: msg.content ?? null, tool_calls: calls });
    for (const c of calls) {
      const name = c?.function?.name;
      let args = {};
      let result;
      try { args = JSON.parse(c?.function?.arguments || "{}"); } catch { result = { error: "The tool arguments were not valid JSON" }; }
      if (!result) result = await runTool(name, args, user);
      if (name && toolsForRole(user?.role).includes(name) && Object.hasOwn(IMPL, name)) used.push(name);
      let text = JSON.stringify(result ?? null);
      if (text.length > RESULT_CHARS) text = text.slice(0, RESULT_CHARS) + "…(cut)";
      convo.push({ role: "tool", tool_call_id: c?.id, content: text });
    }
  }
  // Unreachable: the last round always returns
  return { reply: "Sorry, I couldn't find an answer to that.", tools: [...new Set(used)] };
}
