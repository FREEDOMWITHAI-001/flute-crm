// Routes for the AI assistant and the week-overlap detail the Retention page uses.
//   POST /api/chat                              any signed-in role
//   GET  /api/batches/:id/retention-detail      Admin, Viewer   (?flute=straight|side)
import express from "express";
import { requireRole } from "./auth.js";
import { runChat, retentionDetail } from "./chat.js";
import { q } from "./db.js";

const h = fn => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);

// Each question can cost several OpenAI calls, so each person gets at most CHAT_PER_MINUTE a minute and
// CHAT_PER_HOUR an hour (Kundan's pack: 30 questions per person per hour)
export const CHAT_PER_MINUTE = 20;
export const CHAT_PER_HOUR = 30;
const recent = new Map(); // user id -> timestamps (ms) of the last hour
/** null when the question may go ahead (and it is counted), else "minute" or "hour". */
export function chatLimit(userId, now = Date.now()) {
  const list = (recent.get(userId) || []).filter(t => now - t < 3_600_000);
  recent.set(userId, list);
  if (list.filter(t => now - t < 60_000).length >= CHAT_PER_MINUTE) return "minute";
  if (list.length >= CHAT_PER_HOUR) return "hour";
  list.push(now);
  return null;
}
export const chatAllowed = (userId, now = Date.now()) => chatLimit(userId, now) === null;
export const resetChatLimits = () => recent.clear();

/** Audit: who asked what, which look-ups ran, whether the numbers checked out. Text is kept 30 days. Never blocks the answer. */
async function logChat(user, question, out) {
  try {
    await q(`DELETE FROM chat_logs WHERE at < now() - interval '30 days'`);
    await q(`INSERT INTO chat_logs (user_id, user_name, question, reply, tools, checked) VALUES ($1, $2, $3, $4, $5, $6)`,
      [user.id, user.name || user.email || null, String(question || "").slice(0, 2000), String(out.reply || "").slice(0, 4000), JSON.stringify(out.tools || []), out.checked !== false]);
  } catch (e) {
    console.error(`chat log failed: ${e.message}`);
  }
}

export function aiRoutes() {
  const r = express.Router();

  r.get("/batches/:id/retention-detail", requireRole("Admin", "Viewer"), h(async (req, res) => {
    if (!/^\d{1,15}$/.test(req.params.id) || Number(req.params.id) <= 0) return res.status(404).json({ error: "Not found" });
    const flute = req.query.flute == null || req.query.flute === "" ? "straight" : String(req.query.flute).toLowerCase();
    if (!["straight", "side"].includes(flute)) return res.status(400).json({ error: "flute must be straight or side" });
    const region = ["India", "Overseas"].includes(req.query.region) ? req.query.region : "All";
    const out = await retentionDetail(Number(req.params.id), flute, region);
    if (!out) return res.status(404).json({ error: "Batch not found" });
    res.json(out);
  }));

  r.post("/chat", requireRole(), h(async (req, res) => {
    const limit = chatLimit(req.user.id);
    if (limit === "minute") return res.status(429).json({ error: "That's a lot of questions in a minute. Please wait a moment and ask again." });
    if (limit === "hour") return res.status(429).json({ error: `That's ${CHAT_PER_HOUR} questions this hour, the most for one person. Please try again a little later.` });
    const question = [...(Array.isArray(req.body?.messages) ? req.body.messages : [])].reverse().find(m => m && m.role === "user")?.content;
    try {
      const out = await runChat({ messages: req.body?.messages, user: req.user, context: req.body?.context || {} });
      await logChat(req.user, question, out);
      res.json(out);
    } catch (e) {
      if (e.expose) return res.status(e.status).json({ error: e.message });
      throw e;
    }
  }));

  return r;
}
