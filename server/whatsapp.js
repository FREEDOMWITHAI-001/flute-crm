// WhatsApp inbox (Sai, 15 Dec; ported from the Sales Arena handover): one shared inbox for the Flute Gandharvas WhatsApp
// number. Messages people send us arrive by the AiSensy webhook; the team replies from the CRM. Every message keeps who
// sent it. Nothing is sent on its own: only what a person types or picks.
// AiSensy Project API (https://aisensy.stoplight.io/docs/project-api), keys AISENSY_PROJECT_ID + AISENSY_PROJECT_PWD;
// webhook secret AISENSY_WEBHOOK_SECRET. Not the campaign API key the call-list nudges use (nudge.js).
import crypto from "node:crypto";
import { q, q1 } from "./db.js";
import { normPhone, phoneKey, normEmail } from "./match.js";

export const API_BASE = "https://apis.aisensy.com/project-apis/v1/project/";
export const WINDOW_MS = 24 * 3600e3;
export const configured = (env = process.env) => !!(env.AISENSY_PROJECT_ID && env.AISENSY_PROJECT_PWD);

/** An error the page turns into a plain sentence: { error: code } with this status. */
export class WaError extends Error {
  constructor(code, status, detail) { super(code); this.waCode = code; this.status = status; if (detail) this.detail = detail; }
}

/** The number as WhatsApp wants it: digits with country code (10-digit Indian mobiles get 91), 11 to 15 digits, else "". */
export function waPhone(phone) {
  const d = normPhone(phone);
  return d.length >= 11 && d.length <= 15 ? d : "";
}

/** Free text only within 24 hours of their last message (WhatsApp's customer service window). */
export const windowOpen = (lastInAt, now = Date.now()) => !!lastInAt && now - new Date(lastInAt).getTime() < WINDOW_MS;
export const windowEnds = lastInAt => (lastInAt ? new Date(new Date(lastInAt).getTime() + WINDOW_MS).toISOString() : null);

// A short message that is only a stop request (English, Hinglish, Hindi in Latin letters). Kept strict: a long chat is
// never a stop. Copied exactly from Sales Arena (_dnc.js).
const STOP = /^\s*(stop( all)?|unsubscribe|opt[ -]?out|remove me|do ?not (message|contact|call|text|whatsapp)( me)?|don'?t (message|contact|call|text) me|band kar(o|do)?|mat bhejo|msg band kar(o|do)?|message band kar(o|do)?)[\s.!]*$/i;
export const isStopText = t => { const s = String(t || "").trim(); return s.length > 0 && s.length <= 40 && STOP.test(s); };

/** The webhook is AiSensy's only if the HMAC-SHA256 (hex) of the raw body with our secret matches. The secret is trimmed. */
export function verifySignature(raw, sig, secret = process.env.AISENSY_WEBHOOK_SECRET) {
  const s = String(secret || "").trim();
  if (!s || !sig || !raw) return false;
  const want = crypto.createHmac("sha256", s).update(raw).digest("hex");
  const got = String(sig);
  return want.length === got.length && crypto.timingSafeEqual(Buffer.from(want), Buffer.from(got));
}

// ---------- AiSensy client ----------
async function call(method, path, body, env = process.env) {
  let res;
  try {
    res = await fetch(API_BASE + encodeURIComponent(env.AISENSY_PROJECT_ID) + path, {
      method,
      headers: { accept: "application/json", "content-type": "application/json", "X-AiSensy-Project-API-Pwd": env.AISENSY_PROJECT_PWD },
      body: body ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(15000)
    });
  } catch {
    throw new WaError("provider_error", 502);
  }
  const j = await res.json().catch(() => ({}));
  if (!res.ok) {
    const detail = res.status === 400 ? String((j.error && (j.error.message || j.error)) || j.message || "").slice(0, 200) : "";
    throw new WaError("provider_error", 502, detail || undefined);
  }
  return j;
}

const LANG = { english: "en", "english (us)": "en_US", "english (uk)": "en_GB", hindi: "hi", telugu: "te", tamil: "ta", kannada: "kn", malayalam: "ml", marathi: "mr", bengali: "bn", gujarati: "gu" };
let tplCache = null, tplAt = 0;
export const clearTemplateCache = () => { tplCache = null; tplAt = 0; };
/** Approved templates, newest first, cached 10 minutes. Setup leftovers ("Sample template", "testtemp") are hidden. */
export async function templates({ force = false } = {}) {
  if (!configured()) return [];
  if (!force && tplCache && Date.now() - tplAt < 10 * 60e3) return tplCache;
  const all = [];
  let after = "";
  for (let i = 0; i < 5; i++) {
    const page = await call("GET", `/wa_template/?limit=100${after ? "&after=" + encodeURIComponent(after) : ""}`);
    const list = Array.isArray(page) ? page : (page.template || page.data || page.templates || []);
    all.push(...list);
    if (list.length < 100) break;
    after = list[list.length - 1].id;
  }
  tplCache = all
    .filter(t => t.status === "APPROVED" && !/^(testtemp|sample[ _]?template)$/i.test(String(t.name || "").trim()))
    .map(t => ({
      name: t.name,
      text: String(t.text || "").split(" | [")[0],
      params: Number(t.total_parameters) || 0,
      language: LANG[String(t.language || "").toLowerCase()] || (/^[a-z]{2}(_[A-Z]{2})?$/.test(t.language || "") ? t.language : "en"),
      category: t.category || "",
      updated: t.updated_at || 0
    }))
    .sort((a, b) => (b.updated > a.updated ? 1 : b.updated < a.updated ? -1 : 0));
  tplAt = Date.now();
  return tplCache;
}

// ---------- Threads ----------
/** The learner with this phone: the last 10 digits match; two such learners → the one whose full number matches; still two → none. */
export async function learnerByPhone(phone) {
  const key = phoneKey(phone);
  if (key.length < 10) return null;
  const rows = (await q(`SELECT id, name, phone FROM learners WHERE phone IS NOT NULL AND regexp_replace(phone, '\\D', '', 'g') LIKE $1`, [`%${key}`]))
    .filter(l => phoneKey(l.phone) === key);
  if (rows.length <= 1) return rows[0] || null;
  const full = rows.filter(l => normPhone(l.phone) === normPhone(phone));
  return full.length === 1 ? full[0] : null;
}

const THREAD_COLS = `id, phone, learner_id AS "learnerId", name, last_at AS "lastAt", last_in_at AS "lastInAt", last_out_at AS "lastOutAt",
  pending_since AS "pendingSince", preview, last_dir AS "lastDir", unread`;
export const getThread = id => q1(`SELECT ${THREAD_COLS} FROM wa_threads WHERE id = $1`, [id]);
const threadByPhone = phone => q1(`SELECT ${THREAD_COLS} FROM wa_threads WHERE phone = $1`, [phone]);

/** The chat for this number, made if new and linked to a learner when the phone matches one. */
export async function ensureThread(phone, { name = "" } = {}) {
  const found = await threadByPhone(phone);
  if (found) return found;
  const l = await learnerByPhone(phone);
  await q(`INSERT INTO wa_threads (phone, learner_id, name) VALUES ($1, $2, $3) ON CONFLICT (phone) DO NOTHING`,
    [phone, l ? l.id : null, (l && l.name) || String(name || "").trim().slice(0, 120) || phone]);
  return threadByPhone(phone);
}

/** Chats that were not a learner yet: link them now if a learner with that phone has been added since. */
export async function relinkThreads(limit = 200) {
  const open = await q(`SELECT id, phone FROM wa_threads WHERE learner_id IS NULL ORDER BY last_at DESC NULLS LAST LIMIT ${Number(limit) || 200}`);
  for (const t of open) {
    const l = await learnerByPhone(t.phone);
    if (l) await q(`UPDATE wa_threads SET learner_id = $2, name = coalesce($3, name) WHERE id = $1 AND learner_id IS NULL`, [t.id, l.id, l.name || null]);
  }
}

/** One guard for every send: their phone, or their learner email, on Do-not-contact → nothing is sent. */
export async function blockReason(thread) {
  const keys = [`phone:${phoneKey(thread.phone)}`];
  if (thread.learnerId) {
    const l = await q1(`SELECT email, phone FROM learners WHERE id = $1`, [thread.learnerId]);
    if (l && normEmail(l.email)) keys.push(`email:${normEmail(l.email)}`);
    if (l && phoneKey(l.phone)) keys.push(`phone:${phoneKey(l.phone)}`);
  }
  const hit = await q1(`SELECT 1 AS x FROM dnc WHERE key = ANY($1::text[]) LIMIT 1`, [keys]);
  return hit ? "opted_out" : "";
}

/**
 * Store one message and keep the chat row in step. Repeats are ignored: the same provider id, or (for a webhook echo of
 * a send we stored ourselves) the same words sent in this chat in the last 3 minutes. Returns the stored row or null.
 */
export async function appendMessage(thread, m) {
  const at = m.at ? new Date(m.at) : new Date();
  if (m.providerId && (await q1(`SELECT 1 AS x FROM wa_messages WHERE provider_id = $1`, [m.providerId]))) return null;
  if (m.dir === "out" && m.echo && (await q1(
    `SELECT 1 AS x FROM wa_messages WHERE thread_id = $1 AND dir = 'out' AND body = $2 AND abs(extract(epoch FROM created_at - $3::timestamptz)) < 180`,
    [thread.id, m.body || "", at.toISOString()]))) return null;
  const row = await q1(
    `INSERT INTO wa_messages (thread_id, provider_id, dir, kind, body, template_name, media_type, media_url, status, fail_reason, sent_by, sent_by_name, created_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13)
     ON CONFLICT (provider_id) DO NOTHING
     RETURNING id, dir, kind, body, template_name AS "template", media_type AS "mediaType", media_url AS "mediaUrl", status,
               fail_reason AS "fail", sent_by AS "by", sent_by_name AS "byName", created_at AS "at"`,
    [thread.id, m.providerId || null, m.dir, m.kind, m.body || "", m.template || null, m.mediaType || null, m.mediaUrl || null,
      m.status || null, m.fail || null, m.by ?? null, m.byName || null, at.toISOString()]);
  if (!row) return null;
  const preview = String(m.body || (m.template ? "Template: " + m.template : "")).slice(0, 140);
  if (m.dir === "in") {
    await q(`UPDATE wa_threads SET unread = unread + 1, pending_since = coalesce(pending_since, $2), last_in_at = GREATEST(last_in_at, $2),
               preview = CASE WHEN last_at IS NULL OR last_at <= $2 THEN $3 ELSE preview END,
               last_dir = CASE WHEN last_at IS NULL OR last_at <= $2 THEN 'in' ELSE last_dir END, last_at = GREATEST(last_at, $2)
             WHERE id = $1`, [thread.id, at.toISOString(), preview]);
  } else {
    // A reply by a person (here, or in AiSensy's Live Chat) answers the waiting chat; a campaign message does not
    await q(`UPDATE wa_threads SET last_out_at = GREATEST(last_out_at, $2),
               pending_since = CASE WHEN $4::boolean THEN NULL ELSE pending_since END,
               preview = CASE WHEN last_at IS NULL OR last_at <= $2 THEN $3 ELSE preview END,
               last_dir = CASE WHEN last_at IS NULL OR last_at <= $2 THEN 'out' ELSE last_dir END, last_at = GREATEST(last_at, $2)
             WHERE id = $1`, [thread.id, at.toISOString(), preview, !!m.answers]);
  }
  return row;
}

// ---------- Sending (a person pressed Send) ----------
async function readyToSend(thread) {
  if (!configured()) throw new WaError("whatsapp_not_configured", 503);
  if (!waPhone(thread.phone)) throw new WaError("no_phone", 400);
  if (await blockReason(thread)) throw new WaError("opted_out", 403);
}

export async function sendText(thread, user, text) {
  const body = String(text || "").trim().slice(0, 4000);
  if (!body) throw new WaError("empty", 400);
  await readyToSend(thread);
  if (!windowOpen(thread.lastInAt)) throw new WaError("window_closed", 409);
  const j = await call("POST", "/messages", { to: waPhone(thread.phone), type: "text", recipient_type: "individual", text: { body } });
  return appendMessage(thread, { providerId: ((j.messages || [])[0] || {}).id || null, dir: "out", kind: "text", body, status: "sent",
    by: user.id, byName: user.name || user.email, answers: true });
}

export async function sendTemplate(thread, user, name, params) {
  await readyToSend(thread);
  const tpl = (await templates()).find(t => t.name === String(name || ""));
  if (!tpl) throw new WaError("template_not_approved", 400);
  const vals = Array.from({ length: tpl.params }, (_, i) => String((Array.isArray(params) ? params[i] : "") ?? "").trim().slice(0, 200) || " ");
  const j = await call("POST", "/messages", {
    to: waPhone(thread.phone), type: "template", recipient_type: "individual",
    template: { name: tpl.name, language: { policy: "deterministic", code: tpl.language },
      components: tpl.params ? [{ type: "body", parameters: vals.map(v => ({ type: "text", text: v })) }] : [] }
  });
  const body = tpl.text.replace(/\{\{(\d+)\}\}/g, (_, n) => vals[Number(n) - 1] ?? "");
  return appendMessage(thread, { providerId: ((j.messages || [])[0] || {}).id || null, dir: "out", kind: "template", template: tpl.name, body,
    status: "sent", by: user.id, byName: user.name || user.email, answers: true });
}

// ---------- Webhook (AiSensy → us) ----------
const MEDIA = { IMAGE: "Photo", VIDEO: "Video", AUDIO: "Voice note", VOICE: "Voice note", DOCUMENT: "File", FILE: "File", STICKER: "Sticker" };
/** Words for any message type: the text or caption, else a plain word for the media ("Photo", "Voice note"). */
export function textOf(m) {
  const c = m.message_content || {}, t = String(m.message_type || "").toUpperCase();
  const s = v => (typeof v === "string" ? v : v && typeof v === "object" ? (v.body || v.text || v.caption || "") : "");
  const words = s(c.text) || s(c.body) || (typeof c === "string" ? c : "") || c.caption || (c.template && c.template.name) || "";
  if (words) return String(words);
  const mk = Object.keys(MEDIA).find(k => t.includes(k));
  if (mk) return MEDIA[mk];
  if (t === "BUTTON" || t === "INTERACTIVE") return String((c.button && c.button.text) || "[button]");
  return t ? `[${t.toLowerCase()}]` : "";
}
const mediaUrlOf = c => { const u = c.url || c.link || (c.media && c.media.url) || ""; return /^https:\/\//i.test(String(u)) ? String(u).slice(0, 1000) : null; };
const profileNameOf = (n, m) => String(m.sender_name || m.userName || m.profile_name || (n.data && n.data.contact && (n.data.contact.name || n.data.contact.profile_name)) || "").trim();

// A replayed or late status must never move a message backwards (read → delivered)
const RANK = { sent: 1, delivered: 2, read: 3, failed: 3 };
let lastCleanup = 0;

/**
 * One webhook call, after the signature was checked. Returns the JSON to answer with (status 200).
 * Throws on a storage error, so the route answers 500 and AiSensy tries again.
 */
export async function handleWebhookEvent(n, { projectId = "" } = {}) {
  if (process.env.AISENSY_PROJECT_ID && projectId && projectId !== process.env.AISENSY_PROJECT_ID) return { ok: true, skipped: "other_project" };
  await q(`INSERT INTO wa_webhook_events (topic, payload) VALUES ($1, $2)`, [String(n && n.topic || "").slice(0, 80), JSON.stringify(n || {})]);
  if (Date.now() - lastCleanup > 3600e3) { lastCleanup = Date.now(); await q(`DELETE FROM wa_webhook_events WHERE received_at < now() - interval '30 days'`); }
  const m = n && n.data && n.data.message;
  if (!m) return { ok: true, skipped: "no_message" };
  const topic = String(n.topic || "");
  const sender = String(m.sender || "").toUpperCase();
  const inbound = topic === "message.sender.user" || sender === "USER";
  const providerId = String(m.messageId || m.id || "") || null;

  if (topic === "message.status.updated") {
    const st = String(m.status || "").toLowerCase();
    if (!providerId || !RANK[st]) return { ok: true };
    const x = await q1(`SELECT id, status FROM wa_messages WHERE provider_id = $1`, [providerId]);
    if (x && RANK[st] >= (RANK[x.status] || 0) && st !== x.status) {
      const fail = st === "failed" && m.failureResponse ? String(m.failureResponse.reason || m.failureResponse.code || "").slice(0, 120) : null;
      await q(`UPDATE wa_messages SET status = $2, fail_reason = coalesce($3, fail_reason) WHERE id = $1`, [x.id, st, fail]);
    }
    return { ok: true };
  }
  if (topic !== "message.created" && topic !== "message.sender.user") return { ok: true, skipped: topic || "no_topic" };
  // message.created repeats every message a person sends us; message.sender.user is the one kept for those
  if (topic === "message.created" && inbound) return { ok: true, skipped: "dup_of_sender_user" };

  const phone = waPhone(m.phone_number);
  if (!phone) return { ok: true, skipped: "no_phone" };
  const at = new Date(Number(m.sent_at) || Number(n.created_at) || Date.now());
  const body = textOf(m);

  if (inbound) {
    const thread = await ensureThread(phone, { name: profileNameOf(n, m) });
    const isText = /TEXT/i.test(m.message_type || "TEXT");
    const c = m.message_content || {};
    const row = await appendMessage(thread, { providerId, dir: "in", kind: isText ? "text" : "media", body, at,
      mediaType: isText ? null : String(m.message_type || "").toLowerCase().slice(0, 40), mediaUrl: isText ? null : mediaUrlOf(c) });
    if (row && isStopText(body)) {
      await q(`INSERT INTO dnc (key, note) VALUES ($1, $2) ON CONFLICT (key) DO NOTHING`, [`phone:${phoneKey(phone)}`, "Asked to stop on WhatsApp"]);
      if (thread.learnerId) {
        await q(`INSERT INTO activity_logs (learner_id, channel, action, note, by_name) VALUES ($1, 'whatsapp', 'They wrote to us', $2, 'WhatsApp')`,
          [thread.learnerId, "Asked to stop on WhatsApp: marked Do-not-contact"]);
      }
      return { ok: true, added: true, optOut: true };
    }
    return { ok: true, added: !!row };
  }
  // Our own number's messages sent elsewhere (AiSensy Live Chat, a campaign): only for chats that exist or a learner's number
  let thread = await threadByPhone(phone);
  if (!thread) {
    if (!(await learnerByPhone(phone))) return { ok: true, skipped: "outbound_not_learner" };
    thread = await ensureThread(phone);
  }
  const byName = sender === "AGENT" ? "AiSensy Live Chat" : m.campaign && m.campaign.name ? `Campaign: ${String(m.campaign.name).slice(0, 80)}` : "Flute Gandharvas WhatsApp";
  const row = await appendMessage(thread, { providerId, dir: "out", kind: m.is_HSM ? "template" : "text", body, at, echo: true,
    status: RANK[String(m.status || "").toLowerCase()] ? String(m.status).toLowerCase() : "sent", byName, answers: sender === "AGENT" });
  return { ok: true, added: !!row };
}

// ---------- Reading ----------
const MSG_COLS = `id, dir, kind, body, template_name AS "template", media_type AS "mediaType", media_url AS "mediaUrl", status,
  fail_reason AS "fail", sent_by_name AS "byName", created_at AS "at"`;
export const messagesOf = async threadId =>
  (await q(`SELECT ${MSG_COLS} FROM wa_messages WHERE thread_id = $1 ORDER BY created_at DESC, id DESC LIMIT 200`, [threadId])).reverse();

/** The inbox: waiting chats first (the longest wait first), then the newest. */
export async function listThreads({ filter = "all", search = "" } = {}) {
  const rows = (await q(`SELECT ${THREAD_COLS} FROM wa_threads WHERE last_at IS NOT NULL`)).map(t => ({
    id: t.id, name: t.name || t.phone, phone: t.phone, learnerId: t.learnerId, isLearner: !!t.learnerId,
    last: t.lastAt, preview: t.preview || "", dir: t.lastDir, unread: t.unread, waiting: !!t.pendingSince, pendingSince: t.pendingSince,
    open: windowOpen(t.lastInAt)
  }));
  const counts = { all: rows.length, waiting: rows.filter(r => r.waiting).length, unread: rows.filter(r => r.unread > 0).length };
  const term = String(search || "").trim().toLowerCase(), digits = term.replace(/\D/g, "");
  const shown = rows
    .filter(r => filter === "waiting" ? r.waiting : filter === "unread" ? r.unread > 0 : true)
    .filter(r => !term || String(r.name || "").toLowerCase().includes(term) || (digits.length >= 3 && r.phone.includes(digits)))
    .sort((a, b) => (b.waiting - a.waiting)
      || (a.waiting && b.waiting ? new Date(a.pendingSince) - new Date(b.pendingSince) : new Date(b.last) - new Date(a.last)));
  return { threads: shown, counts };
}

/** Admin: per team member, messages sent, templates, replies and the average reply time (IST days), and chats waiting now. */
export async function stats(from, to) {
  const rows = await q(
    `SELECT o.sent_by AS "id", max(o.sent_by_name) AS "name", count(*)::int AS sent,
            count(*) FILTER (WHERE o.kind = 'template')::int AS templates,
            count(r.first_in)::int AS replies,
            round(avg(extract(epoch FROM o.created_at - r.first_in) / 60))::int AS "avgReplyMins"
       FROM wa_messages o
       LEFT JOIN LATERAL (
         SELECT min(i.created_at) AS first_in FROM wa_messages i
          WHERE i.thread_id = o.thread_id AND i.dir = 'in' AND i.created_at < o.created_at
            AND i.created_at > coalesce((SELECT max(p.created_at) FROM wa_messages p
                                          WHERE p.thread_id = o.thread_id AND p.dir = 'out' AND p.sent_by IS NOT NULL AND p.created_at < o.created_at), '-infinity'::timestamptz)
       ) r ON true
      WHERE o.dir = 'out' AND o.sent_by IS NOT NULL
        AND (o.created_at AT TIME ZONE 'Asia/Kolkata')::date BETWEEN $1::date AND $2::date
      GROUP BY o.sent_by ORDER BY sent DESC`, [from, to]);
  const waiting = (await q1(`SELECT count(*)::int AS n FROM wa_threads WHERE pending_since IS NOT NULL`)).n;
  return { from, to, people: rows, waitingNow: waiting };
}
