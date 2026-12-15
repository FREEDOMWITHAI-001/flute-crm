// WhatsApp nudges (plan item 1, 2 Dec): a gentle "we missed you Sunday, here's this week's link" message to
// the call lists, sent through an approved AiSensy template when a team member presses Send (or at a time they pick).
// Nothing is sent automatically. Do-not-contact is never messaged, and nobody gets two nudges for the same Sunday.
import { q, q1 } from "./db.js";
import { normEmail, phoneKey } from "./match.js";
import { addDays, weekday } from "./time.js";

// Audit 7 Dec: "WhatsApp by segment". 11 Dec (Sai): one AiSensy campaign, "Hackathon_reminder", for every list; what
// changes per list (category) is the data in its 4 variables. Still never automatic: someone ticks people and presses
// Send, or picks a time for a scheduled send.
export const NUDGE_LISTS = ["just_slipped", "slipping", "never_started", "came_before", "dropped_class", "early_drop", "paid_after_start", "steady"];
// {{3}} per category: what we noticed about them, in a few words
export const SEGMENT_STATUS = {
  just_slipped: "missed last Sunday's class",
  slipping: "have missed the last few classes",
  never_started: "have not joined a class yet",
  came_before: "have not joined a class in this batch yet",
  dropped_class: "left the class early",
  early_drop: "stopped coming after the first one or two weeks",
  paid_after_start: "joined after this batch started, so you can start fresh from week 1 in the next batch",
  steady: "have come every week, well done"
};
export const FLUTE_NAMES = { "Phase 1": "Straight Flute", "Phase 2": "Side Flute" };
export const AISENSY_URL = "https://backend.aisensy.com/campaign/t1/api/v2";
// What the team sees as the message; the real words live in the AiSensy template.
// {{1}} = first name (automatic), {{2}} = phase (per list; empty = their flute), {{3}} = what we noticed (per list),
// {{4}} = the recording link (per list, or the flute's recording link). 11 Dec (Sai): {{2}}, {{3}} and {{4}} are typed per list.
export const DEFAULT_NUDGE = {
  campaignName: "Hackathon_reminder",
  linkStraight: "",
  linkSide: "",
  message: "Hi {{1}}, a reminder from Flute Gandharvas about your {{2}} class. We noticed you {{3}}. Here is the recording: {{4}}"
};

export async function getNudgeSettings() {
  const row = await q1(`SELECT value FROM settings WHERE key = 'whatsapp_nudge'`);
  const s = { ...DEFAULT_NUDGE, ...(row?.value || {}) };
  if (!s.campaignName) s.campaignName = DEFAULT_NUDGE.campaignName;
  s.segments = { ...(s.segments || {}) };
  return s;
}

/** The settings one list sends with: the one campaign for every list (Sai, 11 Dec), and the list's {{2}}, {{3}} and {{4}}. */
export function segmentSettings(s, list) {
  const seg = (s.segments || {})[list] || {};
  return { ...s, campaignName: s.campaignName || "", phase: seg.phase || "", status: seg.status || SEGMENT_STATUS[list] || "", link: seg.link || "" };
}
// The CRM's own pages are not a recording (Sai, 15 Dec: a test message carried flute-crm.vercel.app/#/lists)
const isCrmLink = u => {
  if (/(^|\.)flute-crm[^.]*\./i.test(u.hostname)) return true;
  try { return !!process.env.PUBLIC_URL && new URL(process.env.PUBLIC_URL).hostname === u.hostname; } catch { return false; }
};
export const cleanUrl = v => {
  const s = String(v ?? "").trim();
  if (!s) return "";
  let u;
  try { u = new URL(s); } catch { throw Object.assign(new Error("Links must be a full https:// link"), { status: 400 }); }
  if (u.protocol !== "https:") throw Object.assign(new Error("Links must start with https://"), { status: 400 });
  if (isCrmLink(u)) throw Object.assign(new Error("That is a page of this CRM, not a recording. Paste the class recording link (YouTube, Drive…)"), { status: 400 });
  return u.toString().slice(0, 500);
};
/** {{4}} in a test before any recording link is saved (Sai, 15 Dec: the link is added later, when sending). */
export const TEST_LINK = "https://example.com/recording-link";

export async function saveNudgeSettings(body = {}) {
  const cur = await getNudgeSettings();
  const next = { ...cur };
  if (body.campaignName !== undefined) next.campaignName = String(body.campaignName || "").trim().slice(0, 120);
  if (body.linkStraight !== undefined) next.linkStraight = cleanUrl(body.linkStraight);
  if (body.linkSide !== undefined) next.linkSide = cleanUrl(body.linkSide);
  if (body.message !== undefined) {
    const m = String(body.message || "").trim().slice(0, 1000);
    if (!m) throw Object.assign(new Error("Type the message as it is in the AiSensy template"), { status: 400 });
    next.message = m;
  }
  if (body.segments && typeof body.segments === "object") {
    next.segments = { ...(cur.segments || {}) };
    for (const [k, v] of Object.entries(body.segments)) {
      if (!NUDGE_LISTS.includes(k) || !v || typeof v !== "object") continue;
      next.segments[k] = {
        phase: String(v.phase ?? "").trim().slice(0, 100),
        status: String(v.status ?? "").trim().slice(0, 300),
        link: cleanUrl(v.link)
      };
    }
  }
  await q(`INSERT INTO settings (key, value) VALUES ('whatsapp_nudge', $1) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`, [JSON.stringify(next)]);
  return next;
}

/**
 * Connected = an AiSensy key on the server and a campaign name. Test mode: every message goes to one number instead
 * of the learner, and nothing is logged against learners. 11 Dec (Sai: "test with only 7993499776, don't send to
 * anyone"): test mode is the default; only WHATSAPP_LIVE=1 on the server sends to learners.
 */
export const DEFAULT_TEST_TO = "7993499776";
export const nudgeStatus = (s, env = process.env) => ({
  keySet: !!env.AISENSY_API_KEY,
  connected: !!env.AISENSY_API_KEY && !!s.campaignName,
  testTo: testNumber(env)
});
export const testNumber = (env = process.env) =>
  env.WHATSAPP_LIVE === "1" ? (env.WHATSAPP_TEST_TO ? waNumber(env.WHATSAPP_TEST_TO) : null) : waNumber(env.WHATSAPP_TEST_TO || DEFAULT_TEST_TO);
// In test mode a send is kept small: it all lands on one phone
export const TEST_MAX = 5;

/** WhatsApp number as AiSensy wants it: country code + number, digits only. Indian 10-digit mobiles get 91. */
export function waNumber(phone) {
  let d = String(phone || "").replace(/\D/g, "");
  if (d.startsWith("00")) d = d.slice(2);
  if (d.length === 11 && d.startsWith("0")) d = d.slice(1);
  if (d.length === 10 && /^[6-9]/.test(d)) d = "91" + d;
  if (d.length < 11 || d.length > 15) return null;
  if (d.startsWith("91") && !/^91[6-9]\d{9}$/.test(d)) return null;
  return d;
}

// 11 Dec (Sai: "Hi Dr" is not a name): titles and initials are skipped ("Dr Salil Trivedi" → Salil, "NS Sunil Kumar"
// → Sunil), a joined name gives its first part ("RaasiMorla" → Raasi). Only initials and a surname stay as they are
// ("R P Singh", "K S Murthy"), with Dr/Prof/Capt/Col kept in front ("Dr K V Reddy" → Dr Reddy).
const TITLES = new Set(["dr", "mr", "mrs", "ms", "miss", "mx", "prof", "shri", "sri", "smt", "kum", "er", "ca", "adv", "capt", "col", "sir", "madam"]);
const HONOURS = { dr: "Dr", prof: "Prof", capt: "Capt", col: "Col" };
const cap = w => w[0].toUpperCase() + w.slice(1).toLowerCase();
const REAL_TWO = new Set(["OM"]); // two capital letters that are a name, not initials
const isInitials = w => w.length === 1 || (w.length === 2 && /^[A-Z]+$/.test(w) && !REAL_TWO.has(w));
export const firstName = name => {
  let words = String(name || "").trim().split(/[\s.,]+/).filter(Boolean);
  let honour = "";
  while (words.length && TITLES.has(words[0].toLowerCase())) honour = honour || HONOURS[words.shift().toLowerCase()] || "";
  const initials = [];
  while (words.length > 1 && isInitials(words[0])) initials.push(...words.shift().toUpperCase().split(""));
  if (!words.length) return "there";
  if (initials.length && words.length === 1) return honour ? `${honour} ${cap(words[0])}` : [...initials, cap(words[0])].join(" ");
  let w = words[0];
  const joined = w.match(/^([A-Z][a-z]{2,})[A-Z][a-z]/);
  if (joined) w = joined[1];
  return cap(w);
};

/** The Sunday a nudge is about: the latest Sunday on or before today (IST date). One nudge per learner per Sunday. */
export const nudgeSunday = today => addDays(today, -weekday(today));

/** The 4 template variables for one person: [first name, flute, what we noticed (per list), link]. */
export const nudgeParams = (p, settings) => [firstName(p.name), settings.phase || FLUTE_NAMES[p.phase] || "flute", settings.status || "", p.link || ""];
export const fillMessage = (text, params) => params.reduce((t, v, i) => t.replaceAll(`{{${i + 1}}}`, v), String(text));

/**
 * Who on a list can be nudged now, and why the others are left out.
 * rows: call-list rows ({ id, name, email, phone, phase }); sentIds: learners already nudged for this Sunday.
 */
export function planNudges(rows, { settings, sentIds = new Set(), dncKeys = new Set() }) {
  const ready = [], skipped = { doNotContact: 0, noPhone: 0, alreadySent: 0, noLink: 0 };
  for (const r of rows) {
    const keys = [normEmail(r.email) && `email:${normEmail(r.email)}`, phoneKey(r.phone) && `phone:${phoneKey(r.phone)}`].filter(Boolean);
    if (r.doNotContact || keys.some(k => dncKeys.has(k))) { skipped.doNotContact++; continue; }
    if (sentIds.has(Number(r.id))) { skipped.alreadySent++; continue; }
    const to = waNumber(r.phone);
    if (!to) { skipped.noPhone++; continue; }
    const link = settings.link || (r.phase === "Phase 2" ? settings.linkSide : settings.linkStraight);
    if (!link) { skipped.noLink++; continue; }
    ready.push({ id: Number(r.id), name: r.name || "", phone: r.phone || "", to, phase: r.phase, link });
  }
  return { ready, skipped };
}

/** One template message through the AiSensy campaign API. Returns { ok, ref, error }. */
export async function sendAisensy({ apiKey, campaignName, to, name, params, fetchImpl = fetch }) {
  try {
    const res = await fetchImpl(AISENSY_URL, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ apiKey, campaignName, destination: to, userName: String(name || "Learner").slice(0, 60), templateParams: params, source: "flute-crm" }),
      signal: AbortSignal.timeout(15000)
    });
    const text = await res.text();
    let body = null;
    try { body = JSON.parse(text); } catch { /* not JSON */ }
    const failed = !res.ok || body?.success === false || body?.success === "false";
    if (failed) return { ok: false, error: String(body?.message || body?.errorMessage || text || `HTTP ${res.status}`).slice(0, 300) };
    return { ok: true, ref: String(body?.submitted_message_id || body?.messageId || body?.id || "").slice(0, 120) || null };
  } catch (e) {
    return { ok: false, error: String(e?.name === "TimeoutError" ? "AiSensy did not answer in 15 seconds" : e?.message || e).slice(0, 300) };
  }
}

export async function dncKeySet() {
  return new Set((await q(`SELECT key FROM dnc`)).map(r => r.key));
}

export async function sentThisSunday(sunday) {
  return new Set((await q(`SELECT DISTINCT learner_id FROM nudges WHERE for_sunday = $1 AND status IN ('sending', 'sent')`, [sunday])).map(r => Number(r.learner_id)));
}

/**
 * Send to every ready person (5 at a time) and record each result. Returns counts and the failures.
 * testTo: test mode, each person's message goes to this number and nothing is written against the learner.
 */
export async function sendNudges(ready, { batchId, callList, sunday, settings, user, apiKey, testTo = null, fetchImpl = fetch }) {
  const out = { sent: 0, failed: 0, failures: [] };
  const one = async p => {
    if (testTo) {
      const r = await sendAisensy({ apiKey, campaignName: settings.campaignName, to: testTo, name: p.name, params: nudgeParams(p, settings), fetchImpl });
      if (r.ok) out.sent++;
      else { out.failed++; out.failures.push({ id: p.id, name: p.name, error: r.error }); }
      return;
    }
    // Reserve first: the unique index (learner, Sunday) on sending/sent rows means that if two people press
    // Send at once, only one of them messages this learner
    const row = await q1(
      `INSERT INTO nudges (learner_id, batch_id, phase, call_list, for_sunday, phone, link, campaign, status, by_id, by_name)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, 'sending', $9, $10)
       ON CONFLICT DO NOTHING RETURNING id`,
      [p.id, batchId, p.phase || null, callList, sunday, p.to, p.link, settings.campaignName, user.id, user.name || user.email]);
    if (!row) return;
    const r = await sendAisensy({ apiKey, campaignName: settings.campaignName, to: p.to, name: p.name, params: nudgeParams(p, settings), fetchImpl });
    await q(`UPDATE nudges SET status = $2, error = $3, provider_ref = $4, sent_at = now() WHERE id = $1`,
      [row.id, r.ok ? "sent" : "failed", r.ok ? null : r.error, r.ref || null]);
    if (r.ok) out.sent++;
    else { out.failed++; out.failures.push({ id: p.id, name: p.name, error: r.error }); }
  };
  for (let i = 0; i < ready.length; i += 5) await Promise.all(ready.slice(i, i + 5).map(one));
  return out;
}

// ---------- Scheduled sends (11 Dec) ----------
const SCHED_COLS = `id, batch_id AS "batchId", call_list AS "list", learner_ids AS "learnerIds", send_at AS "sendAt", status,
  test_to AS "testTo", one_phase AS "onePhase", link, result, by_name AS "by", created_at AS "createdAt", ran_at AS "ranAt"`;

/** A send time must be at least a minute ahead and within 30 days. Returns the Date or throws a 400. */
export function checkSendAt(value, now = new Date()) {
  const t = new Date(String(value || ""));
  if (Number.isNaN(t.getTime())) throw Object.assign(new Error("Pick a date and time to send"), { status: 400 });
  if (t.getTime() < now.getTime() + 60_000) throw Object.assign(new Error("Pick a time at least a minute from now"), { status: 400 });
  if (t.getTime() > now.getTime() + 30 * 86400_000) throw Object.assign(new Error("Pick a time within the next 30 days"), { status: 400 });
  return t;
}

export async function createSchedule({ batchId, list, learnerIds, sendAt, testTo, user, onePhase = null, link = null }) {
  return q1(`INSERT INTO nudge_schedules (batch_id, call_list, learner_ids, send_at, status, test_to, by_id, by_name, one_phase, link)
             VALUES ($1, $2, $3, $4, 'waiting', $5, $6, $7, $8, $9) RETURNING ${SCHED_COLS}`,
    [batchId, list, JSON.stringify(learnerIds), sendAt.toISOString(), testTo || null, user.id, user.name || user.email, onePhase, link || null]);
}

/** Waiting ones first (soonest first), then the last 20 that ran or were cancelled. */
export async function listSchedules(batchId) {
  const waiting = await q(`SELECT ${SCHED_COLS} FROM nudge_schedules WHERE batch_id = $1 AND status IN ('waiting','sending') ORDER BY send_at`, [batchId]);
  const past = await q(`SELECT ${SCHED_COLS} FROM nudge_schedules WHERE batch_id = $1 AND status NOT IN ('waiting','sending') ORDER BY coalesce(ran_at, created_at) DESC LIMIT 20`, [batchId]);
  return [...waiting, ...past];
}

export async function cancelSchedule(id) {
  return q1(`UPDATE nudge_schedules SET status = 'cancelled', ran_at = now() WHERE id = $1 AND status = 'waiting' RETURNING id`, [id]);
}

/**
 * Take the schedules that are due, so only one server sends each (the UPDATE claims them in one go).
 * A test server (testTo set) takes only test schedules made for its number; a real server only real ones.
 */
export async function claimDueSchedules(testTo) {
  // One that never finished (server stopped mid-way) is shown as failed after 30 minutes, never re-sent on its own
  await q(`UPDATE nudge_schedules SET status = 'failed', result = '{"error":"Stopped before it finished"}', ran_at = now()
            WHERE status = 'sending' AND ran_at < now() - interval '30 minutes'`);
  return q(`UPDATE nudge_schedules SET status = 'sending', ran_at = now()
             WHERE status = 'waiting' AND send_at <= now() AND ${testTo ? "test_to = $1" : "test_to IS NULL"}
             RETURNING ${SCHED_COLS}`, testTo ? [testTo] : []);
}

export async function finishSchedule(id, status, result) {
  await q(`UPDATE nudge_schedules SET status = $2, result = $3, ran_at = now() WHERE id = $1`, [id, status, JSON.stringify(result)]);
}
