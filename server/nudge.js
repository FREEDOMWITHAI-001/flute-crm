// WhatsApp nudges (plan item 1, 2 Dec): a gentle "we missed you Sunday, here's this week's link" message to
// call list 1 (Missed last week), sent through an approved AiSensy template when a team member presses Send.
// Nothing is sent automatically. Do-not-contact is never messaged, and nobody gets two nudges for the same Sunday.
import { q, q1 } from "./db.js";
import { normEmail, phoneKey } from "./match.js";
import { addDays, weekday } from "./time.js";

// Audit 7 Dec: "WhatsApp by segment". Every call list can get its own approved AiSensy template; a list can be
// sent only once its template name is set in Setup (list 1 keeps the first template). Still never automatic.
export const NUDGE_LISTS = ["just_slipped", "slipping", "never_started", "came_before", "dropped_class", "early_drop", "paid_after_start", "steady"];
// Suggested words per list (the real words are the approved AiSensy template; {{1}} = first name, {{2}} = class link)
export const SEGMENT_MESSAGES = {
  slipping: "Hi {{1}}, you came to so many flute classes and we miss you! 🎵 Pick up again this week, the recording and practice session will help you catch up: {{2}}",
  never_started: "Hi {{1}}, welcome to the Flute Hackathon! 🎵 We have not seen you in a class yet. Here is your class link: {{2}} Reply here if anything is stopping you.",
  came_before: "Hi {{1}}, you joined our flute classes last time and we would love to have you back. 🎵 This batch's class link: {{2}}",
  dropped_class: "Hi {{1}}, we saw you had to leave the class early. Here is the link for the next class: {{2}} The recording covers the part you missed. 🎵",
  early_drop: "Hi {{1}}, it is not too late to get back to the flute! 🎵 Join this week's class: {{2}}",
  paid_after_start: "Hi {{1}}, thank you for joining! 🎵 Your batch starts fresh from week 1. Your class link: {{2}}",
  steady: "Hi {{1}}, you have come every week, well done! 🎵 You are invited to the Diamond Showcase. Details: {{2}}"
};
export const AISENSY_URL = "https://backend.aisensy.com/campaign/t1/api/v2";
// What the team sees as the message; the real words live in the AiSensy template ({{1}} = first name, {{2}} = link)
export const DEFAULT_NUDGE = {
  campaignName: "",
  linkStraight: "",
  linkSide: "",
  message: "Hi {{1}}, we missed you in Sunday's flute class! 🎵 Here is this week's class link: {{2}} See you this Sunday."
};

export async function getNudgeSettings() {
  const row = await q1(`SELECT value FROM settings WHERE key = 'whatsapp_nudge'`);
  const s = { ...DEFAULT_NUDGE, ...(row?.value || {}) };
  s.segments = { ...(s.segments || {}) };
  return s;
}

/** The settings one list sends with: its own template and words; list 1 uses the first template. */
export function segmentSettings(s, list) {
  if (list === "just_slipped") return s;
  const seg = (s.segments || {})[list] || {};
  return { ...s, campaignName: seg.campaignName || "", message: seg.message || SEGMENT_MESSAGES[list] || s.message };
}

const cleanUrl = v => {
  const s = String(v ?? "").trim();
  if (!s) return "";
  let u;
  try { u = new URL(s); } catch { throw Object.assign(new Error("Class link must be a full https:// link"), { status: 400 }); }
  if (u.protocol !== "https:") throw Object.assign(new Error("Class link must start with https://"), { status: 400 });
  return u.toString().slice(0, 500);
};

export async function saveNudgeSettings(body = {}) {
  const cur = await getNudgeSettings();
  const next = { ...cur };
  if (body.campaignName !== undefined) next.campaignName = String(body.campaignName || "").trim().slice(0, 120);
  if (body.linkStraight !== undefined) next.linkStraight = cleanUrl(body.linkStraight);
  if (body.linkSide !== undefined) next.linkSide = cleanUrl(body.linkSide);
  if (body.message !== undefined) {
    const m = String(body.message || "").trim().slice(0, 1000);
    if (!m.includes("{{2}}")) throw Object.assign(new Error("The message must contain {{2}} where the class link goes"), { status: 400 });
    next.message = m;
  }
  if (body.segments && typeof body.segments === "object") {
    next.segments = { ...(cur.segments || {}) };
    for (const [k, v] of Object.entries(body.segments)) {
      if (!NUDGE_LISTS.includes(k) || k === "just_slipped" || !v || typeof v !== "object") continue;
      const m = String(v.message ?? "").trim().slice(0, 1000);
      if (m && !m.includes("{{2}}")) throw Object.assign(new Error("Each message must contain {{2}} where the link goes"), { status: 400 });
      next.segments[k] = { campaignName: String(v.campaignName || "").trim().slice(0, 120), message: m };
    }
  }
  await q(`INSERT INTO settings (key, value) VALUES ('whatsapp_nudge', $1) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`, [JSON.stringify(next)]);
  return next;
}

/** Connected = an AiSensy key on the server and a template (campaign) name in Setup. */
export const nudgeStatus = (s, env = process.env) => ({
  keySet: !!env.AISENSY_API_KEY,
  connected: !!env.AISENSY_API_KEY && !!s.campaignName
});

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

export const firstName = name => {
  const w = String(name || "").trim().split(/\s+/)[0] || "";
  return w ? w[0].toUpperCase() + w.slice(1).toLowerCase() : "there";
};

/** The Sunday a nudge is about: the latest Sunday on or before today (IST date). One nudge per learner per Sunday. */
export const nudgeSunday = today => addDays(today, -weekday(today));

export const fillMessage = (text, name, link) => String(text).replaceAll("{{1}}", firstName(name)).replaceAll("{{2}}", link || "");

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
    const link = r.phase === "Phase 2" ? settings.linkSide : settings.linkStraight;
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

/** Send to every ready person (5 at a time) and record each result. Returns counts and the failures. */
export async function sendNudges(ready, { batchId, callList, sunday, settings, user, apiKey, fetchImpl = fetch }) {
  const out = { sent: 0, failed: 0, failures: [] };
  const one = async p => {
    // Reserve first: the unique index (learner, Sunday) on sending/sent rows means that if two people press
    // Send at once, only one of them messages this learner
    const row = await q1(
      `INSERT INTO nudges (learner_id, batch_id, phase, call_list, for_sunday, phone, link, campaign, status, by_id, by_name)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, 'sending', $9, $10)
       ON CONFLICT DO NOTHING RETURNING id`,
      [p.id, batchId, p.phase || null, callList, sunday, p.to, p.link, settings.campaignName, user.id, user.name || user.email]);
    if (!row) return;
    const r = await sendAisensy({ apiKey, campaignName: settings.campaignName, to: p.to, name: p.name, params: [firstName(p.name), p.link], fetchImpl });
    await q(`UPDATE nudges SET status = $2, error = $3, provider_ref = $4, sent_at = now() WHERE id = $1`,
      [row.id, r.ok ? "sent" : "failed", r.ok ? null : r.error, r.ref || null]);
    if (r.ok) out.sent++;
    else { out.failed++; out.failures.push({ id: p.id, name: p.name, error: r.error }); }
  };
  for (let i = 0; i < ready.length; i += 5) await Promise.all(ready.slice(i, i + 5).map(one));
  return out;
}
