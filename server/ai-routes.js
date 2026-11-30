// Routes for the AI assistant and the week-overlap detail the Retention page uses.
//   POST /api/chat                              any signed-in role
//   GET  /api/batches/:id/retention-detail      Admin, Viewer   (?flute=straight|side)
import express from "express";
import { requireRole } from "./auth.js";
import { runChat, retentionDetail } from "./chat.js";

const h = fn => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);

// Each question can cost several OpenAI calls, so each person gets at most CHAT_PER_MINUTE a minute
export const CHAT_PER_MINUTE = 20;
const recent = new Map(); // user id -> timestamps (ms) of the last minute
export function chatAllowed(userId, now = Date.now()) {
  const list = (recent.get(userId) || []).filter(t => now - t < 60_000);
  if (list.length >= CHAT_PER_MINUTE) { recent.set(userId, list); return false; }
  list.push(now);
  recent.set(userId, list);
  return true;
}
export const resetChatLimits = () => recent.clear();

export function aiRoutes() {
  const r = express.Router();

  r.get("/batches/:id/retention-detail", requireRole("Admin", "Viewer"), h(async (req, res) => {
    if (!/^\d{1,15}$/.test(req.params.id) || Number(req.params.id) <= 0) return res.status(404).json({ error: "Not found" });
    const flute = req.query.flute == null || req.query.flute === "" ? "straight" : String(req.query.flute).toLowerCase();
    if (!["straight", "side"].includes(flute)) return res.status(400).json({ error: "flute must be straight or side" });
    const out = await retentionDetail(Number(req.params.id), flute);
    if (!out) return res.status(404).json({ error: "Batch not found" });
    res.json(out);
  }));

  r.post("/chat", requireRole(), h(async (req, res) => {
    if (!chatAllowed(req.user.id)) return res.status(429).json({ error: "That's a lot of questions in a minute. Please wait a moment and ask again." });
    try {
      res.json(await runChat({ messages: req.body?.messages, user: req.user, context: req.body?.context || {} }));
    } catch (e) {
      if (e.expose) return res.status(e.status).json({ error: e.message });
      throw e;
    }
  }));

  return r;
}
