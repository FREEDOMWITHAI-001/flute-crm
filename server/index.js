import express from "express";
import path from "node:path";
import crypto from "node:crypto";
import { fileURLToPath } from "node:url";
import { initDb, q, q1 } from "./db.js";
import { login, logout, loadUser, requireRole, publicUser, ensureFirstAdmin, hashPassword } from "./auth.js";
import * as store from "./store.js";
import { loadZoomAccounts, parseMeetingRef } from "./zoom.js";
import { syncZoom } from "./sync.js";
import { handleWebhook, importCsv, registerWebhooks, pullLearners, syncSubscribers } from "./tagmango.js";
import { normEmail, phoneKey } from "./match.js";
import { weekday } from "./time.js";
import { SLOTS, CALL_LISTS, DEFAULT_RULES } from "./model.js";
import { aiRoutes } from "./ai-routes.js";
import * as nudge from "./nudge.js";
import { gosurilaNow, gosurilaReport, GS_STAGES, gosurilaConfigured, gosurilaAnalytics, exerciseTitle } from "./gosurila.js";
import * as wa from "./whatsapp.js";
import * as mc from "./masterclass.js";
import * as sheets from "./sheets.js";
import * as meta from "./meta.js";
import * as pay from "./payments.js";
import * as gspend from "./googlespend.js";
import * as kit from "./kit.js";
import * as kitSend from "./kitSend.js";
import * as dc from "./datacheck.js";
import { learnerJourney, personTimeline } from "./journey.js";
import { listCustomers, REGION_SQL_EXPR } from "./customers.js";
import * as ceo from "./ceo.js";
import * as dispatch from "./dispatch.js";
import { briefSources, HOURLY_SHEET_KEYS } from "./brief.js";
import { PAGES, ROLE_PAGES, GRANT_PAGES, teamPages, pagesFor, pageAccess, savePageAccess, requirePage } from "./access.js";
import { phonePrivacy } from "./privacy.js";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const ADMIN = requireRole("Admin");
const WA_TEAM = requireRole("Admin", "Team member");

// Content-Security-Policy: scripts only from here and the pinned Chart.js on jsDelivr; fonts from Google Fonts.
// 'unsafe-inline' stays until the inline onclick handlers are moved out of public/index.html.
export const CSP = "default-src 'self'; script-src 'self' 'unsafe-inline' https://cdn.jsdelivr.net; style-src 'self' 'unsafe-inline' https://fonts.googleapis.com; font-src 'self' https://fonts.gstatic.com; img-src 'self' data: blob: https://*.fbcdn.net; connect-src 'self'; object-src 'none'; base-uri 'self'; form-action 'self'; frame-ancestors 'none'";

// ---------- Call log choices: fixed lists, so answers can be counted ----------
export const CALL_OUTCOMES = ["Reached – will rejoin", "Reached – call back later", "Reached – not continuing", "No answer", "Wrong or invalid number", "Asked not to be called"];
export const CALL_REASONS = [
  "Busy / schedule clash", "Health or personal", "Zoom / technical trouble", "Did not get the link", "Finds it too hard", "Lost interest",
  "Joins with another email", "Watching recordings instead", "Finished or no longer needs it", "Money / price", "Wants a different time or teacher",
  "Wants to repeat the next batch", "Interested in the next level", "Other"
];
export const WANTS_REPEAT = ["Yes", "No"];
export const NEXT_LEVEL = ["Interested", "Not now", "Not interested"];

// Wrap async handlers so thrown errors reach the error middleware.
const h = fn => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);
const bad = (msg, status = 400) => Object.assign(new Error(msg), { status });
// A database id from a path or body: a positive whole number, or null (never NaN sent to Postgres)
const idOf = v => (/^\d{1,15}$/.test(String(v ?? "").trim()) && Number(v) > 0 ? Number(v) : null);
const realDate = d => /^\d{4}-\d{2}-\d{2}$/.test(d) && new Date(d + "T00:00:00Z").toISOString().slice(0, 10) === d;

export { REGION_SQL_EXPR };

export function webhookUrl() {
  const base = (process.env.PUBLIC_URL || "").replace(/\/$/, "");
  return base && process.env.TAGMANGO_WEBHOOK_SECRET ? `${base}/api/webhooks/tagmango?secret=${process.env.TAGMANGO_WEBHOOK_SECRET}` : null;
}

// ---------- Sync orchestration ----------
let syncing = false;
// Lease in the DB so two serverless instances (cron + "Sync now") never sync at once.
const LOCK_MINUTES = 6;
async function acquireSyncLock() {
  const row = await q1(
    `INSERT INTO settings (key, value) VALUES ('sync_lock', $1)
     ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value
       WHERE (settings.value->>'until')::timestamptz < now()
     RETURNING key`,
    [JSON.stringify({ until: new Date(Date.now() + LOCK_MINUTES * 60_000).toISOString() })]);
  return !!row;
}
const releaseSyncLock = () => q(`DELETE FROM settings WHERE key = 'sync_lock'`);

const saveSetting = (key, value) =>
  q(`INSERT INTO settings (key, value) VALUES ($1, $2) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`, [key, JSON.stringify(value)]);

/**
 * opts.scheduled  — from cron: also runs (or continues) the daily full TagMango refresh
 * opts.deadline   — epoch ms; the full refresh pauses there and resumes on the next scheduled run
 */
export async function runSync(source = "all", opts = {}) {
  if (syncing || !(await acquireSyncLock())) return { skipped: true, reason: "A sync is already running" };
  syncing = true;
  const results = {};
  try {
    if (source === "all" || source === "zoom") {
      results.zoom = await syncZoom({ accounts: loadZoomAccounts() });
    }
    if ((source === "all" || source === "tagmango") && process.env.TAGMANGO_API_KEY && process.env.TAGMANGO_HOST) {
      // Every sync pulls recent subscribers (seconds). The full refresh (~13 min, catches refunds/revocations)
      // runs once a day from the scheduled sync only, in deadline-sized chunks that resume via a saved cursor.
      const last = await q1(`SELECT value FROM settings WHERE key = 'tagmango_last_full'`);
      const cursor = (await q1(`SELECT value FROM settings WHERE key = 'tagmango_full_cursor'`))?.value;
      const due = !last || Date.now() - new Date(last.value.at).getTime() > 20 * 3600_000;
      const full = opts.fullTagMango || (opts.scheduled && (due || !!cursor));
      const run = await q1(`INSERT INTO sync_runs (source) VALUES ('TagMango') RETURNING id`);
      try {
        const recent = await syncSubscribers({ full: false });
        let note = `Recent subscribers: ${recent.fetched.toLocaleString("en-US")} rows · ${recent.saved.toLocaleString("en-US")} learners saved`;
        let saved = recent.saved;
        const r = { recent };
        if (full) {
          const startPage = cursor?.page || 1;
          const f = await syncSubscribers({ full: true, startPage, deadline: opts.deadline ?? Infinity });
          r.full = f;
          saved += f.saved;
          const soFar = (startPage > 1 ? cursor.saved || 0 : 0) + f.saved;
          if (f.done) {
            await saveSetting("tagmango_last_full", { at: new Date().toISOString(), saved: soFar });
            await q(`DELETE FROM settings WHERE key = 'tagmango_full_cursor'`);
            note += ` · Full refresh finished (${soFar.toLocaleString("en-US")} learners)`;
          } else {
            await saveSetting("tagmango_full_cursor", { page: f.nextPage, saved: soFar, startedAt: cursor?.startedAt || new Date().toISOString() });
            note += ` · Full refresh in progress: page ${f.nextPage - 1}${f.total ? ` of ${Math.ceil(f.total / 100)}` : ""}, continues next sync`;
          }
        }
        await q(`UPDATE sync_runs SET finished_at = now(), status = 'Synced', records = $2, note = $3 WHERE id = $1`, [run.id, saved, note]);
        results.tagmango = r;
      } catch (e) {
        await q(`UPDATE sync_runs SET finished_at = now(), status = 'Sync failed', error = $2 WHERE id = $1`, [run.id, e.message]);
        results.tagmango = { error: e.message };
      }
    } else if ((source === "all" || source === "tagmango") && process.env.TAGMANGO_PULL_URL) {
      const r = await pullLearners();
      results.tagmango = r;
    } else if (source === "tagmango") {
      results.tagmango = { skipped: true, reason: "TAGMANGO_API_KEY / TAGMANGO_HOST not set; use Import CSV instead." };
    }
    return results;
  } finally {
    syncing = false;
    await releaseSyncLock().catch(() => {});
    // New numbers are built in the background while pages keep the old ones (Sai, 15 Dec); "Sync now" waits for them
    opts.rebuilt = store.refresh();
  }
}

// Someone changed something (Sai, 15 Dec): everyone else keeps the current numbers while new ones are built in the
// background; that person's own next pages wait for the new ones, so they see their change.
const waitingFor = new Map();
function rebuildFor(req, rebuilt = store.refresh()) {
  const id = req.user?.id;
  if (id != null) {
    waitingFor.set(id, rebuilt);
    rebuilt.finally(() => { if (waitingFor.get(id) === rebuilt) waitingFor.delete(id); });
  }
  return rebuilt;
}

export function createApp() {
  const app = express();
  app.disable("x-powered-by");
  // Same security headers as vercel.json (production serves the page from Vercel's static hosting)
  app.use((req, res, next) => {
    res.set({ "Content-Security-Policy": CSP, "X-Content-Type-Options": "nosniff", "Referrer-Policy": "same-origin", "X-Frame-Options": "DENY" });
    next();
  });
  // The AiSensy webhook is signed over its exact bytes, so that path keeps the raw body too
  app.use(express.json({ limit: "25mb", verify: (req, _res, buf) => { if (req.originalUrl.startsWith("/api/webhooks/aisensy")) req.rawBody = buf; } }));

  // Scheduled sync (Vercel Cron / Supabase pg_cron). Vercel functions stop at 300 s, so the
  // TagMango full refresh gets a deadline and resumes on the next call.
  app.all("/api/cron/sync", h(async (req, res) => {
    const secret = process.env.CRON_SECRET;
    const given = String(req.headers.authorization || "").replace(/^Bearer /, "");
    if (!secret || given.length !== secret.length || !crypto.timingSafeEqual(Buffer.from(given), Buffer.from(secret))) {
      return res.status(401).json({ error: "unauthorized" });
    }
    const whatsapp = await runDueNudges().catch(e => ({ error: e.message }));
    res.json({ results: await runSync("all", { scheduled: true, deadline: Date.now() + 200_000 }), whatsapp });
  }));

  // Masterclass, its own daily job (18 Dec) so the main sync keeps its 5 minutes: new runs from Zoom, the lead sheets that
  // grow (when Google is connected), then the numbers saved again so new purchases show. Read-only on Zoom and Google.
  app.all("/api/cron/masterclass", h(async (req, res) => {
    const secret = process.env.CRON_SECRET;
    const given = String(req.headers.authorization || "").replace(/^Bearer /, "");
    if (!secret || given.length !== secret.length || !crypto.timingSafeEqual(Buffer.from(given), Buffer.from(secret))) {
      return res.status(401).json({ error: "unauthorized" });
    }
    res.json(await masterclassDaily({ force: true }));
  }));

  // Harsh 28 Dec: "I want to have the data as soon as the webinar is over". Called every hour (cron, like /api/cron/sync):
  // does nothing unless a masterclass has just finished and is not pulled yet (ceo.masterclassDueNow); then the same job
  // without the ad pictures and Kit. Read only on Zoom, Google, Meta and the payment gateways.
  app.all("/api/cron/masterclass-after", h(async (req, res) => {
    const secret = process.env.CRON_SECRET;
    const given = String(req.headers.authorization || "").replace(/^Bearer /, "");
    if (!secret || given.length !== secret.length || !crypto.timingSafeEqual(Buffer.from(given), Buffer.from(secret))) {
      return res.status(401).json({ error: "unauthorized" });
    }
    res.json(await masterclassAfter());
  }));

  // Public: TagMango webhook (secret in the URL because TagMango doesn't sign requests)
  app.post("/api/webhooks/tagmango", h(async (req, res) => {
    const secret = process.env.TAGMANGO_WEBHOOK_SECRET;
    const given = String(req.query.secret || "");
    if (!secret || given.length !== secret.length || !crypto.timingSafeEqual(Buffer.from(given), Buffer.from(secret))) {
      return res.status(401).json({ error: "bad secret" });
    }
    const out = await handleWebhook(req.body);
    store.refresh(); // a new buyer shows once the new copy is built; pages keep answering meanwhile
    res.json({ ok: true, ...out });
  }));

  // Public: AiSensy WhatsApp webhook (messages people send us, echoes of our sends, delivery statuses). Signed with
  // HMAC-SHA256 of the raw body; no secret set = everything refused. A storage error answers 500 so AiSensy retries.
  app.post("/api/webhooks/aisensy", h(async (req, res) => {
    const raw = req.rawBody || Buffer.from("");
    if (raw.length > 300 * 1024) return res.status(413).json({ error: "too_large" });
    if (!wa.verifySignature(raw, req.headers["x-aisensy-signature"])) return res.status(401).json({ error: "bad signature" });
    const out = await wa.handleWebhookEvent(req.body, { projectId: String(req.headers["x-aisensy-project-id"] || "") });
    if (out.optOut) store.refresh(); // a new Do-not-contact number leaves the call lists
    res.json(out);
  }));

  app.use("/api", loadUser);
  app.use("/api", phonePrivacy); // phone numbers: Admins only, whatever the route
  app.use("/api", teamPages);
  app.use("/api", (req, _res, next) => {
    const rebuilt = req.user && waitingFor.get(req.user.id);
    if (rebuilt) rebuilt.then(() => next(), () => next()); else next();
  });
  // Batch, learner, meeting and user ids are numbers; anything else is "not found", not a server error
  // (session ids like "1-practice_p1-2026-12-10" are text and are left alone)
  app.param("id", (req, res, next, id) => {
    if (req.path.startsWith("/api/sessions/")) return next();
    if (idOf(id) == null) return res.status(404).json({ error: "Not found" });
    next();
  });
  app.post("/api/auth/login", h(login));
  app.post("/api/auth/logout", h(logout));
  app.get("/api/auth/me", requireRole(), (req, res) => res.json({ user: publicUser(req.user) }));

  // ---------- Read ----------
  // First screen: only small queries, so the app opens at once. Alerts and the unmatched count need the
  // full batch model, so they come from /api/bootstrap/extra a moment later.
  app.get("/api/bootstrap", requireRole(), h(async (req, res) => {
    const defaultBatchId = await store.defaultBatchId();
    store.warmUp(); // start building the current batch now, in the background
    const [lastSyncedIso, rules, batches, sources] = await Promise.all([store.lastSyncedIso(), store.getRules(), store.batchSummaries(), store.syncSources()]);
    res.json({
      user: { ...publicUser(req.user), pages: pagesFor(req.user, await pageAccess()) },
      pageList: PAGES,
      meta: { today: await store.today(), lastSyncedIso, goalRetentionPct: 60, baselineRetentionPct: 48 },
      rules,
      // The only copy of the rule defaults is on the server; "Reset defaults" uses these
      defaultRules: DEFAULT_RULES,
      callLists: CALL_LISTS,
      batches,
      defaultBatchId,
      sync: { sources, alerts: [] },
      unmatchedCount: 0
    });
  }));
  app.get("/api/bootstrap/extra", requireRole(), h(async (req, res) => {
    const isAdmin = req.user.role === "Admin";
    const defaultBatchId = await store.defaultBatchId();
    res.json({
      alerts: req.user.role === "Team member" ? [] : await store.alerts(defaultBatchId),
      unmatchedCount: isAdmin ? await store.unmatchedCount() : 0
    });
  }));

  const withBatch = fn => h(async (req, res) => {
    const model = await store.getBatchModel(Number(req.params.id));
    if (!model) return res.status(404).json({ error: "Batch not found" });
    return fn(req, res, model);
  });

  app.get("/api/batches/:id/overview", requireRole("Admin", "Viewer"), h(async (req, res) => {
    const out = await store.overview(Number(req.params.id));
    if (!out) return res.status(404).json({ error: "Batch not found" });
    res.json(out);
  }));
  // Harsh's dashboard (3 Dec): raw attendance trend of every hackathon (joined Zoom at all, paid or not)
  const trendOpts = qs => ({
    flute: qs.flute === "side" ? "side" : "straight",
    type: ["learning", "practice", "qa", "any"].includes(qs.type) ? qs.type : "learning",
    region: ["India", "Overseas"].includes(qs.region) ? qs.region : "All"
  });
  app.get("/api/trends", requireRole("Admin", "Viewer"), h(async (req, res) => res.json(await store.trends(trendOpts(req.query)))));
  // Who is behind a weekly-movement number (names and phones: for the callers)
  app.get("/api/batches/:id/trend-people", requireRole("Admin", "Team member"), h(async (req, res) => {
    const week = Number.parseInt(req.query.week, 10);
    const bucket = ["came", "retained", "firstTime", "returning", "lost", "both-practice", "both-qa"].includes(req.query.bucket) ? req.query.bucket : null;
    if (!(week >= 1 && week <= 7) || !bucket) return res.status(400).json({ error: "week 1–7 and bucket are required" });
    const people = await store.trendPeople(Number(req.params.id), { ...trendOpts(req.query), week, bucket });
    if (!people) return res.status(404).json({ error: "Batch not found" });
    res.json({ people });
  }));
  // GoSurila app (Sai, 9 Dec): our paid learners matched to their GoSurila account by email. READ-ONLY on GoSurila;
  // answers at once with the in-memory copy (refreshing in the background), names and phones for Admins only.
  app.get("/api/batches/:id/gosurila", requireRole("Admin", "Viewer", "Team member"), requirePage("gosurila"), withBatch(async (req, res, m) => {
    const g = await gosurilaNow({ force: req.query.refresh === "1" && req.user.role === "Admin" });
    const out = { configured: g.configured, at: g.at, loading: g.loading, startedAt: g.startedAt, error: g.error, refreshMinutes: g.refreshMinutes, stages: GS_STAGES };
    if (!g.data) return res.json(out);
    const region = ["India", "Overseas"].includes(req.query.region) ? req.query.region : "All";
    const withPeople = req.user.role !== "Viewer"; // Admins, and callers who were given this page (no phone numbers)
    out.app = g.data.funnel;
    out.rowCounts = g.data.rowCounts;
    out.flutes = gosurilaReport(m, g.data.byEmail, { region, withPeople, catalog: g.data.catalog });
    // Harsh's GoSurila Analytics (27 Dec): every GoSurila student, not only this batch
    // dates picked on the page (29 Dec): the To day vs the 7 days before it; else yesterday
    const isDay = v => /^\d{4}-\d{2}-\d{2}$/.test(String(v || "")), gsFrom = String(req.query.from || ""), gsTo = String(req.query.to || "");
    const gsDay = isDay(gsFrom) && isDay(gsTo) && gsFrom <= gsTo ? gsTo : null;
    out.analytics = gosurilaAnalytics(g.data.byEmail, g.data.catalog || {}, { copyDay: g.at ? new Date(Date.parse(g.at) + 330 * 60000).toISOString().slice(0, 10) : null, day: gsDay });
    // Names only (videos, exercises), for the labels of what a click opened
    out.catalog = { steps: (g.data.catalog?.steps || []).map(x => ({ name: x.name })), exercises: (g.data.catalog?.exercises || []).map(x => ({ name: exerciseTitle(x.name) })) }; // F16 (Kundan review 1 Jan): readable names, not upload file names
    res.json(out);
  }));

  // Masterclass analytics (meeting 17 Dec, built 18 Dec): one row per masterclass; names and phones for Admins only
  // Masterclass (18 Dec): the saved numbers (built after each Zoom pull / sheet read / daily sync), so a click is instant
  // CEO command center (Harsh 28 Dec): read only. Numbers for Admin + Viewer (each page by the person's page list);
  // names and phones behind a number for Admin only; settings and the WhatsApp joins typed by an Admin.
  const CEO_READ = requireRole("Admin", "Viewer", "Team member"); // Team members only with a page they were given
  const ceoDay = v => (/^\d{4}-\d{2}-\d{2}$/.test(String(v || "")) ? String(v) : undefined);
  const ceoMarket = v => (v === "india" || v === "intl" ? v : null);
  app.get("/api/ceo/overview", CEO_READ, requirePage("ceo"), h(async (req, res) => { res.json(await ceo.ceoOverview({ today: ceoDay(req.query.today), from: ceoDay(req.query.from) || null, to: ceoDay(req.query.to) || null })); }));
  app.get("/api/ceo/marketing", CEO_READ, requirePage("ceo-marketing"), h(async (req, res) => { res.json(await ceo.ceoMarketing({ today: ceoDay(req.query.today), months: req.query.months, from: ceoDay(req.query.from) || null, to: ceoDay(req.query.to) || null })); }));
  app.get("/api/ceo/masterclass", CEO_READ, requirePage("ceo-masterclass"), h(async (req, res) => {
    const from = ceoDay(req.query.from), to = ceoDay(req.query.to), picked = from && to && from <= to; // the page's From / To (29 Dec)
    res.json(await ceo.ceoMasterclass({ market: ceoMarket(req.query.market) || "india", key: req.query.key ? String(req.query.key) : null, from: picked ? from : null, to: picked ? to : null }));
  }));
  app.get("/api/ceo/diamond", CEO_READ, requirePage("ceo-diamond"), h(async (req, res) => { res.json(await ceo.ceoDiamond({ market: ceoMarket(req.query.market), today: ceoDay(req.query.today), from: ceoDay(req.query.from) || null, to: ceoDay(req.query.to) || null })); }));
  const oppRange = req => {
    const today = ceoDay(req.query.today) || new Date(Date.now() + 330 * 60000).toISOString().slice(0, 10);
    const days = Math.max(1, Math.min(400, Number(req.query.days) || 60));
    const from = ceoDay(req.query.from) || new Date(Date.parse(today + "T00:00:00Z") - (days - 1) * 864e5).toISOString().slice(0, 10);
    return { market: ceoMarket(req.query.market), from, to: ceoDay(req.query.to) || today };
  };
  app.get("/api/ceo/opportunities", CEO_READ, requirePage("ceo-opportunities"), h(async (req, res) => {
    const r = oppRange(req);
    const [counts, seed] = await Promise.all([ceo.opportunityCounts(r), ceo.diamondSeeding({ market: r.market, today: r.to })]);
    res.json({ ...r, counts, seeding: seed });
  }));
  // Flute dispatch (Sai 29 Dec): the FWAI CRM Flute Delivery pipeline, copied read only
  const dispRange = req => { const today = new Date(Date.now() + 330 * 60000).toISOString().slice(0, 10), days = [7, 30, 90].includes(Number(req.query.days)) ? Number(req.query.days) : 30;
    const from = ceoDay(req.query.from), to = ceoDay(req.query.to), picked = from && to && from <= to; // the page's From / To (29 Dec), else the last 7 / 30 / 90 days
    return { from: picked ? from : new Date(Date.parse(today) - (days - 1) * 864e5).toISOString().slice(0, 10), to: picked ? to : today, market: ["india", "intl"].includes(req.query.market) ? req.query.market : null }; };
  app.get("/api/ceo/dispatch", CEO_READ, requirePage("ceo-dispatch"), h(async (req, res) => { res.json(await dispatch.ceoDispatch(dispRange(req))); }));
  app.post("/api/ceo/dispatch/sync", ADMIN, h(async (req, res) => { res.json(await dispatch.syncDispatch()); }));
  app.get("/api/ceo/ads", CEO_READ, requirePage("ceo-ads"), h(async (req, res) => {
    const month = /^\d{4}-\d{2}$/.test(String(req.query.month || "")) ? String(req.query.month) : new Date(Date.now() + 330 * 60000).toISOString().slice(0, 7);
    const from = ceoDay(req.query.from), to = ceoDay(req.query.to), picked = from && to && from <= to; // the page's From / To (29 Dec), else the month
    res.json(await ceo.ceoAds({ from: picked ? from : `${month}-01`, to: picked ? to : ceo.lastDayOf(month), market: ceoMarket(req.query.market), level: String(req.query.level || "campaign"),
      account: req.query.account || null, campaign: req.query.campaign || null, adset: req.query.adset || null }));
  }));
  app.get("/api/ceo/settings", CEO_READ, requirePage("ceo*"), h(async (req, res) => { res.json(await ceo.ceoSettings()); }));
  // Kundan review 1 Jan F35 (Harsh's Implementation brief): when each source was last read, from the saved sync state (read only)
  app.get("/api/ceo/brief", CEO_READ, requirePage("ceo-brief"), h(async (req, res) => { res.json(await briefSources()); }));
  app.put("/api/ceo/settings", ADMIN, h(async (req, res) => {
    const { name, value } = req.body || {};
    res.json(await ceo.saveCeoSetting(String(name || ""), value));
  }));
  app.put("/api/ceo/whatsapp", ADMIN, h(async (req, res) => { res.json({ whatsapp: await ceo.saveWhatsapp(req.body?.key, req.body?.count) }); }));
  // The people behind a number (Admin, or a Team member who was given that page): a masterclass group, an opportunity
  // group or a Diamond seeding group. Phone numbers go to Admins only (privacy.js).
  const PEOPLE_PAGE = { opp: ["ceo-opportunities"], seed: ["ceo-diamond", "ceo-opportunities"], mc: ["ceo-masterclass"] };
  app.get("/api/ceo/people", requireRole("Admin", "Team member"), h(async (req, res) => {
    const kind = String(req.query.kind || ""), seg = String(req.query.seg || "");
    if (req.user.role !== "Admin") {
      const mine = pagesFor(req.user, await pageAccess());
      if (!(PEOPLE_PAGE[kind] || []).some(p => mine.includes(p))) return res.status(403).json({ error: "You don't have access to this page" });
    }
    let people = [];
    if (kind === "opp") {
      if (!ceo.oppTest[seg]) throw bad("Unknown group");
      people = (await ceo.opportunityPeople(oppRange(req))).filter(ceo.oppTest[seg]).sort((a, b) => b.minutes - a.minutes)
        .map(p => ({ name: p.name, email: p.email, phone: p.phone, minutes: p.minutes, source: p.source, classes: p.classes }));
    } else if (kind === "seed") {
      people = (await ceo.diamondSeeding({ market: ceoMarket(req.query.market), withPeople: true, band: req.query.band === "" || req.query.band == null ? null : Number(req.query.band),
        kind: seg === "showcase" || seg === "none" ? seg : null })).people;
    } else if (kind === "mc") {
      const ch = ["fb", "yt", "organic", "zoom", "other"].includes(req.query.ch) ? req.query.ch : null;
      people = await ceo.masterclassPeople(String(req.query.key || ""), seg, ch);
    } else if (kind === "disp") {
      people = await dispatch.dispatchPeople({ ...dispRange(req), seg });
    } else if (kind === "gsa") {
      // GoSurila Analytics (Sai 29 Dec): the students behind one number; GoSurila keeps no names, so name / phone from our records
      const g = await gosurilaNow();
      if (!g.data) throw bad("GoSurila is still loading");
      // day = the page's To date when dates are picked, so the list uses the same days as its number
      const ems = gosurilaAnalytics(g.data.byEmail, g.data.catalog || {}, { copyDay: g.at ? new Date(Date.parse(g.at) + 330 * 60000).toISOString().slice(0, 10) : null, seg, day: ceoDay(req.query.day) || null });
      const known = new Map();
      for (const r of await q(`SELECT lower(trim(email)) AS email, name, phone FROM learners WHERE lower(trim(email)) = ANY($1::text[])
        UNION ALL SELECT lower(trim(email)), name, phone FROM mc_leads WHERE lower(trim(email)) = ANY($1::text[])`, [ems]).catch(() => [])) if (!known.has(r.email) && (r.name || r.phone)) known.set(r.email, r);
      people = ems.map(e => { const p = g.data.byEmail.get(e) || {}, k = known.get(e) || {}; return { name: k.name || "", email: e, phone: k.phone || "", videos: p.videos || 0, takes: p.evals || 0 }; })
        .sort((a, b) => b.takes - a.takes || b.videos - a.videos);
    } else if (kind === "show") {
      people = await ceo.showcasePeople(String(req.query.uuid || ""), seg);
    } else throw bad("Unknown list");
    res.json({ people });
  }));
  // What is behind a money number (spend, leads, ROAS): its rows, not people (Sai 29 Dec)
  app.get("/api/ceo/breakdown", ADMIN, h(async (req, res) => {
    res.json(await ceo.ceoBreakdown({ kind: String(req.query.kind || ""), from: req.query.from ? String(req.query.from) : null, to: req.query.to ? String(req.query.to) : null,
      market: req.query.market ? String(req.query.market) : null, key: req.query.key ? String(req.query.key) : null }));
  }));
  // Per-person page access (Admin & permissions page)
  app.get("/api/access", ADMIN, h(async (req, res) => {
    const users = await q(`SELECT id, name, email, role, active FROM users ORDER BY name`);
    const access = await pageAccess();
    res.json({ pages: PAGES, rolePages: GRANT_PAGES, users: users.map(u => ({ ...u, own: Array.isArray(access[String(u.id)]) ? access[String(u.id)] : null, effective: pagesFor(u, access) })) });
  }));
  app.put("/api/access/:id", ADMIN, h(async (req, res) => {
    await savePageAccess(req.params.id, req.body?.pages ?? null);
    res.json({ ok: true });
  }));

  // Per-person page access (Harsh 28 Dec): the Masterclass and Kit data follow the person's page list too
  app.use("/api/masterclass", requirePage("masterclass"));
  app.use("/api/kit", requirePage("kit"));
  app.get("/api/masterclass", requireRole("Admin", "Viewer", "Team member"), h(async (req, res) => {
    const d = await mc.reportSummary();
    const s = mc.masterclassSyncing();
    // Pointer 5 (19 Dec): how fresh each source is, not one badge for the whole page
    const tm = await q1(`SELECT max(finished_at) AS at FROM sync_runs WHERE source = 'TagMango' AND finished_at IS NOT NULL AND error IS NULL`).catch(() => null);
    res.json({ tagmangoAt: tm?.at || null, rows: d.rows, markets: mc.MARKETS, segments: mc.SEGMENTS, cutoffMin: mc.CUTOFF_MIN, paidDays: mc.PAID_DAYS, builtAt: d.builtAt, upcoming: d.upcoming || [],
      syncedAt: d.syncedAt, salesRows: d.salesRows, leadRows: d.leadRows, sheets: d.sheets, sheetsConnected: sheets.sheetsConfigured(), syncing: s ? { startedAt: s.startedAt, done: s.done, found: s.found } : null });
  }));
  // People of several masterclasses at once (a period = the masterclasses in it), e.g. ?keys=india:2026-12-13,india:2026-12-06
  app.get("/api/masterclass/people", ADMIN, h(async (req, res) => {
    const keys = String(req.query.keys || "").split(",").filter(Boolean).slice(0, 60);
    const days = await mc.reportPeople(keys);
    if (!days.length) return res.status(404).json({ error: "Masterclass not found" });
    // the Meta ad each lead signed up from: its headline (the theme) and campaign (Data container, 21 Dec)
    const ads = await meta.adsFor(days.flatMap(x => x.people.map(p => p.adId))).catch(() => new Map());
    const adOf = id => { const a = ads.get(String(id || "").trim()); return a ? { title: a.title || "", name: a.ad_name || "", campaign: a.campaign || "", kind: a.kind || "", body: (a.body || "").slice(0, 200) } : undefined; };
    res.json({ days: days.map(x => ({ key: x.key, day: x.day, people: x.people.map(p => ({ ...mc.publicPerson(p), ad: adOf(p.adId) })) })) });
  }));
  // Pointer 6 (19 Dec): buyers tied to a masterclass, and the ones we can't tie (a worklist), Admins
  app.get("/api/masterclass/buyers", ADMIN, h(async (req, res) => {
    const d = v => (/^\d{4}-\d{2}-\d{2}$/.test(String(v || "")) ? String(v) : null);
    res.json(await mc.buyersMatch({ from: d(req.query.from), to: d(req.query.to) }));
  }));
  // One masterclass minute by minute (Sessions tab); ?at=<ISO minute> adds who was in the room then (Admins)
  app.get("/api/masterclass/session", requireRole("Admin", "Viewer", "Team member"), h(async (req, res) => {
    const out = await mc.reportSession(String(req.query.key || ""), req.query.at && req.user.role === "Admin" ? String(req.query.at) : null);
    if (!out) return res.status(404).json({ error: "Masterclass not found" });
    res.json(out);
  }));
  // Work the numbers out again now (after new purchases), Admin
  // Meta ads (Sai 19 Dec): read spend per ad per day from Meta (GET only), and the money for the chosen masterclasses
  app.post("/api/masterclass/meta-sync", ADMIN, h(async (req, res) => { res.json(await meta.syncMeta()); }));
  app.get("/api/masterclass/ads", ADMIN, h(async (req, res) => {
    const keys = String(req.query.keys || "").split(",").filter(Boolean).slice(0, 60);
    const all = (await mc.reportSummary()).rows.map(r => r.key);
    const days = await mc.reportPeople(keys.filter(k => !k.startsWith("repeat:")));
    res.json(await meta.adsReport(keys, all, new Map(days.map(d => [d.key, d.people]))));
  }));
  // ROAS (Sai 22 Dec "connect the payment platform so that we can showcase ROAS in the masterclass section"): ad spend
  // against the Silver money of the same masterclasses' buyers (sales sheet amounts; Razorpay / Cashfree for the RAZOR /
  // DIRECT rows the sheet shows at Rs 0). src (Sai 22 Dec): "all" = every buyer ÷ (Meta + Google spend, the default);
  // "meta" = buyers from Facebook / Instagram ads ÷ Meta spend ("fb" still accepted); "google" = YouTube / Google ÷ Google.
  app.get("/api/masterclass/roas", ADMIN, h(async (req, res) => {
    const keys = String(req.query.keys || "").split(",").filter(k => /^(india|repeat|intl):\d{4}-\d{2}-\d{2}$/.test(k)).slice(0, 120);
    const all = (await mc.reportSummary()).rows.map(r => r.key);
    res.json(await pay.roasReport(keys, all, { src: pay.roasSrc(req.query.src) }));
  }));
  // Google ads spend (Suyash's sheet, read only): its state, and read it now
  app.get("/api/masterclass/google-spend", ADMIN, h(async (req, res) => { res.json(await gspend.googleSpendStatus()); }));
  app.post("/api/masterclass/google-spend-sync", ADMIN, h(async (req, res) => {
    if (!sheets.sheetsConfigured()) return res.json({ configured: false });
    res.json(await gspend.syncGoogleSpend());
  }));
  // Payment gateways (read only): connected or not and last read; read now; Silver payments the sales sheet doesn't have
  app.get("/api/payments/status", ADMIN, h(async (req, res) => { res.json({ gateways: await pay.paymentsStatus() }); }));
  app.post("/api/payments/sync", ADMIN, h(async (req, res) => { res.json(await pay.syncPayments()); }));
  app.get("/api/payments/not-in-sheet", ADMIN, h(async (req, res) => {
    const from = /^\d{4}-\d{2}-\d{2}$/.test(String(req.query.from || "")) ? String(req.query.from) : pay.PAY_SINCE;
    res.json(await pay.paymentsNotInSheet({ from }));
  }));
  app.post("/api/masterclass/rebuild", ADMIN, h(async (req, res) => { res.json(await mc.rebuildReport()); }));
  // Read-only on Zoom; runs in the background (a first pull takes a few minutes) and the page polls
  app.post("/api/masterclass/sync", ADMIN, h(async (req, res) => {
    const already = !!mc.masterclassSyncing();
    // Vercel freezes a function once it has answered, so there the pull finishes before the answer (only new runs: small)
    // the Google ads spend is read with it (Sai 22 Dec, ROAS): small, read only
    const gs = () => (sheets.sheetsConfigured() ? gspend.syncGoogleSpend().catch(e => console.error("Google spend read failed:", e.message)) : null);
    if (process.env.VERCEL) { const [done] = await Promise.all([already ? null : mc.syncMasterclasses(), gs()]); return res.json({ started: false, done }); }
    if (!already) mc.syncMasterclasses().catch(e => console.error("Masterclass sync failed:", e.message));
    gs();
    res.json({ started: !already });
  }));
  // The lead sheets, read by the server itself (service account, read-only). Vercel: finish before answering.
  app.post("/api/masterclass/sheets-sync", ADMIN, h(async (req, res) => {
    if (!sheets.sheetsConfigured()) return res.json({ configured: false });
    if (process.env.VERCEL) return res.json(await sheets.syncSheets());
    sheets.syncSheets().catch(e => console.error("Sheets sync failed:", e.message));
    res.json({ configured: true, started: true });
  }));
  app.post("/api/masterclass/import", ADMIN, h(async (req, res) => {
    const { kind, sheet, csv } = req.body || {};
    if (!["sales", "leads"].includes(kind)) throw bad("kind must be sales or leads");
    if (!sheet || typeof sheet !== "string" || sheet.length > 80) throw bad("Give the tab name");
    if (!csv || typeof csv !== "string") throw bad("No CSV text");
    const r = await mc.importSheet(kind, sheet.trim(), csv);
    await mc.rebuildReport();
    res.json(r);
  }));

  app.get("/api/batches/:id/health", requireRole("Admin", "Viewer"), h(async (req, res) => {
    // GoSurila's saved copy (one quick read of our own database, never a wait for GoSurila); none → no GoSurila line
    const g = await gosurilaNow().catch(() => null);
    const out = await store.health(Number(req.params.id), trendOpts(req.query).region, { gosurila: g && g.data ? g.data.byEmail : null });
    if (!out) return res.status(404).json({ error: "Batch not found" });
    res.json(out);
  }));
  // Inside one class: who was in the room at a minute, or who left during a drop (names and phones: for the callers)
  app.get("/api/sessions/:id/room", requireRole("Admin", "Team member"), h(async (req, res) => {
    const n = k => (req.query[k] != null && /^\d+$/.test(String(req.query[k])) ? Number(req.query[k]) : null);
    const at = n("at"), from = n("from"), to = n("to");
    if (at == null && (from == null || to == null || to <= from)) return res.status(400).json({ error: "at, or from and to, are required" });
    // Kundan review 1 Jan F04: the room chart follows the Region filter, so its people do too
    const out = await store.roomPeople(req.params.id, { at, from, to, region: trendOpts(req.query).region });
    if (!out) return res.status(404).json({ error: "Session not found" });
    res.json(out);
  }));
  app.get("/api/batches/:id/week1-risk", requireRole("Admin", "Viewer"), h(async (req, res) => {
    const out = await store.weekOneRiskOf(Number(req.params.id), trendOpts(req.query).region);
    if (!out) return res.status(404).json({ error: "Batch not found" });
    res.json(out);
  }));
  app.get("/api/batches/:id/week1-risk-people", requireRole("Admin", "Team member"), h(async (req, res) => {
    const people = await store.weekOneRiskPeopleOf(Number(req.params.id), trendOpts(req.query).region);
    if (!people) return res.status(404).json({ error: "Batch not found" });
    res.json({ people });
  }));
  app.get("/api/batches/:id/typo-emails", requireRole("Admin", "Team member"), h(async (req, res) => {
    const people = await store.typoPeopleOf(Number(req.params.id), trendOpts(req.query).region);
    if (!people) return res.status(404).json({ error: "Batch not found" });
    res.json({ people });
  }));
  app.get("/api/batches/:id/engagement", requireRole("Admin", "Viewer"), h(async (req, res) => {
    const out = await store.engagementOf(Number(req.params.id), req.query.flute === "side" ? "side" : "straight", trendOpts(req.query).region);
    if (!out) return res.status(404).json({ error: "Batch not found" });
    res.json(out);
  }));
  // Where the people at a Side Flute class came from (Kundan, 6 Dec). Counts for Admin and Viewer; names and
  // phones only for the roles that call (Admin, Team member).
  app.get("/api/batches/:id/side-origin", requireRole("Admin", "Viewer", "Team member"), h(async (req, res) => {
    const week = Number.parseInt(req.query.week, 10);
    const withPeople = req.query.people === "1" && ["Admin", "Team member"].includes(req.user.role);
    if (req.query.people === "1" && !withPeople) return res.status(403).json({ error: "Your role can't see names" });
    if (req.query.people !== "1" && req.user.role === "Team member") return res.status(403).json({ error: "Not allowed" });
    const opts = { ...trendOpts(req.query), week: week >= 1 && week <= 7 ? week : null };
    const out = await store.sideOriginOf(Number(req.params.id), opts, withPeople);
    res.json({ origin: out });
  }));
  app.get("/api/batches/:id/engagement-people", requireRole("Admin", "Team member"), h(async (req, res) => {
    const level = ["core", "engaged", "active", "light"].includes(req.query.level) ? req.query.level : null;
    const sessions = Number.parseInt(req.query.sessions, 10) || null;
    if (!level && !sessions) return res.status(400).json({ error: "level or sessions is required" });
    const people = await store.engagementPeopleOf(Number(req.params.id), { flute: req.query.flute === "side" ? "side" : "straight", level, sessions, region: trendOpts(req.query).region });
    if (!people) return res.status(404).json({ error: "Batch not found" });
    res.json({ people });
  }));
  app.get("/api/batches/:id/sessions", ADMIN, withBatch((req, res, m) => res.json({ sessions: store.sessionsForRegion(m, req.query.region) })));
  app.get("/api/sessions/:id", ADMIN, h(async (req, res) => {
    const s = await store.sessionDetail(req.params.id);
    if (!s) return res.status(404).json({ error: "Session not found" });
    const label = loadZoomAccounts().find(a => a.key === s.zoomAccount)?.label || s.zoomAccount;
    res.json({ ...s, zoomAccountLabel: label });
  }));
  app.get("/api/batches/:id/learners", ADMIN, withBatch((req, res, m) => res.json({ learners: m.learners })));
  app.get("/api/learners/search", ADMIN, h(async (req, res) => {
    // % and _ are typed letters here, not wildcards (so "%%" doesn't list everyone)
    const term = `%${String(req.query.q || "").trim().replace(/[\\%_]/g, c => "\\" + c)}%`;
    if (term.length < 4) return res.json({ results: [] });
    const results = await q(
      `SELECT id, name, email, phone FROM learners
        WHERE name ILIKE $1 OR email ILIKE $1 OR phone ILIKE $1 ORDER BY name LIMIT 20`, [term]);
    res.json({ results });
  }));
  // Kundan's review 21 Dec (pointer 33): one search - paid learners, masterclass sign-ups and people in Kit, grouped
  app.get("/api/search", ADMIN, h(async (req, res) => {
    const raw = String(req.query.q || "").trim();
    const term = `%${raw.replace(/[\%_]/g, c => "\\" + c)}%`, digits = raw.replace(/\D/g, "");
    if (raw.length < 2) return res.json({ learners: [], signups: [], kit: [] });
    const ph = digits.length >= 5 ? `%${digits}%` : null;
    const [learners, signups, kitPeople] = await Promise.all([
      q(`SELECT id, name, email, phone FROM learners WHERE name ILIKE $1 OR email ILIKE $1 OR phone ILIKE $1 ${ph ? "OR regexp_replace(coalesce(phone, ''), '\\D', '', 'g') LIKE $2" : ""} ORDER BY name LIMIT 8`, ph ? [term, ph] : [term]),
      // first matches only, de-duplicated by email below (466k rows: no sort, no per-row phone clean-up)
      q(`SELECT name, lower(email) AS email, phone, coalesce(signed_up_day, webinar_day)::text AS day FROM mc_leads WHERE name ILIKE $1 OR email ILIKE $1 ${ph ? "OR phone LIKE $2" : ""} LIMIT 40`, ph ? [term, ph] : [term]).then(rs => { const seen = new Set(); return rs.filter(r => r.email && !seen.has(r.email) && seen.add(r.email)).slice(0, 8); }).catch(() => []),
      q(`SELECT first_name AS name, email, state FROM kit_people WHERE email ILIKE $1 OR first_name ILIKE $1 LIMIT 6`, [term]).catch(() => [])
    ]);
    res.json({ learners, signups, kit: kitPeople });
  }));
  // Customers: every paid (or refunded) TagMango learner, searchable, filterable and paged (customers.js)
  app.get("/api/customers", ADMIN, requirePage("learners"), h(async (req, res) => { res.json(await listCustomers(req.query)); }));
  // Mark / unmark a learner as staff or test (true / false), or back to the automatic rule (null). Admin only.
  app.post("/api/learners/:id/staff", ADMIN, h(async (req, res) => {
    const id = idOf(req.params.id);
    if (id == null || !(await q1(`SELECT id FROM learners WHERE id = $1`, [id]))) return res.status(404).json({ error: "Learner not found" });
    const v = req.body?.staff;
    if (!(v === true || v === false || v === null)) return res.status(400).json({ error: "staff must be true, false or null" });
    await store.setStaff(id, v);
    rebuildFor(req);
    res.json({ ok: true, staff: v });
  }));
  app.get("/api/staff", ADMIN, h(async (req, res) => res.json({ people: await store.staffPeople() })));
  app.get("/api/learners/:id", ADMIN, h(async (req, res) => {
    const p = await store.learnerProfile(Number(req.params.id), Number(req.query.batchId));
    if (!p) return res.status(404).json({ error: "Learner not found" });
    res.json(p);
  }));
  app.get("/api/batches/:id/journey", requireRole("Admin", "Viewer"), h(async (req, res) => {
    // ?flute=side: this batch's Side Flute people with all 14 weeks; default: the group that started here
    const region = ["India", "Overseas"].includes(req.query.region) ? req.query.region : "All";
    const out = req.query.flute === "side" ? await store.sideJourney(Number(req.params.id), region) : await store.journey(Number(req.params.id), region);
    if (!out) return res.status(404).json({ error: "Batch not found" });
    res.json(out);
  }));
  app.get("/api/batches/:id/lists", requireRole("Admin", "Team member"), h(async (req, res) => {
    const out = await store.lists(Number(req.params.id));
    if (!out) return res.status(404).json({ error: "Batch not found" });
    // Latest call per learner, so the call list shows who has already been called
    const today = await store.today();
    const calls = await q(
      `SELECT DISTINCT ON (learner_id) learner_id AS "learnerId", outcome, reason, follow_up::text AS "followUp", note,
              caller_name AS "callerName", caller_id AS "callerId", called_at AS "calledAt",
              (called_at AT TIME ZONE 'Asia/Kolkata')::date = $1::date AS "calledToday",
              count(*) OVER (PARTITION BY learner_id)::int AS "callCount",
              -- Two no-answers in 5 days: stop for that week. Three in total: send a message instead.
              count(*) FILTER (WHERE outcome = 'No answer' AND called_at > now() - interval '5 days') OVER (PARTITION BY learner_id)::int AS "noAnswer5d",
              count(*) FILTER (WHERE outcome = 'No answer') OVER (PARTITION BY learner_id)::int AS "noAnswerTotal"
         FROM call_logs ORDER BY learner_id, called_at DESC`, [today]);
    // Follow-ups due today or overdue (the latest call's date wins; a call made today clears it)
    const due = calls.filter(c => c.followUp && c.followUp <= today && !c.calledToday && c.outcome !== "Asked not to be called");
    const dueLearners = due.length ? await q(`SELECT id, name, phone, email FROM learners WHERE id = ANY($1)`, [due.map(c => c.learnerId)]) : [];
    const followUpsDue = dueLearners.map(l => ({ ...l, followUp: due.find(c => c.learnerId === l.id).followUp }))
      .sort((a, b) => a.followUp.localeCompare(b.followUp));
    // Latest WhatsApp nudge per learner, so callers see who already got the message
    const nudged = await q(
      `SELECT DISTINCT ON (learner_id) learner_id AS "learnerId", status, for_sunday::text AS "forSunday", coalesce(sent_at, created_at) AS "at"
         FROM nudges WHERE status <> 'sending' ORDER BY learner_id, created_at DESC`);
    // Callers (audit 7 Dec: 1,683 calls in one pile, no owner): the active team members. The page splits each list
    // between them by learner id, so everyone keeps the same people from day to day.
    const callers = await q(`SELECT id, name FROM users WHERE active AND role = 'Team member' ORDER BY id`);
    res.json({ ...out, today, followUpsDue, callers, calls: Object.fromEntries(calls.map(c => [c.learnerId, c])), nudges: Object.fromEntries(nudged.map(n => [n.learnerId, n])) });
  }));

  // ---------- Call outcomes (a person calls; the reason is logged; attendance is never rewritten) ----------
  app.get("/api/calls/options", requireRole("Admin", "Team member"), (req, res) => res.json({ outcomes: CALL_OUTCOMES, reasons: CALL_REASONS, wantsRepeat: WANTS_REPEAT, nextLevel: NEXT_LEVEL, lists: CALL_LISTS }));
  // This week's calls and last week's calls → who came back on Sunday, top reasons, next-level answers
  app.get("/api/batches/:id/call-stats", requireRole("Admin", "Team member"), h(async (req, res) => {
    const out = await store.callStats(Number(req.params.id));
    if (!out) return res.status(404).json({ error: "Batch not found" });
    res.json(out);
  }));
  app.get("/api/learners/:id/calls", requireRole("Admin", "Team member"), h(async (req, res) => {
    res.json({ calls: await q(
      `SELECT id, outcome, reason, follow_up::text AS "followUp", note, caller_name AS "callerName", called_at AS "calledAt", phase, batch_id AS "batchId"
         FROM call_logs WHERE learner_id = $1 ORDER BY called_at DESC`, [Number(req.params.id)]) });
  }));
  app.post("/api/calls", requireRole("Admin", "Team member"), h(async (req, res) => {
    const b = req.body || {};
    if (idOf(b.learnerId) == null) throw bad("Pick a learner");
    const learner = await q1(`SELECT id, email, phone FROM learners WHERE id = $1`, [idOf(b.learnerId)]);
    if (!learner) throw bad("Learner not found", 404);
    if (!CALL_OUTCOMES.includes(b.outcome)) throw bad("Pick an outcome");
    if (b.reason && !CALL_REASONS.includes(b.reason)) throw bad("Unknown reason");
    if (b.followUp && !realDate(String(b.followUp))) throw bad("Follow-up date must be a real date (YYYY-MM-DD)");
    // "Will rejoin" needs a date to check on, otherwise "came back after a call" can never be measured
    if (b.outcome === "Reached – will rejoin" && !b.followUp) throw bad("Set a follow-up date: the Sunday they said they will come");
    if (b.wantsRepeat && !WANTS_REPEAT.includes(b.wantsRepeat)) throw bad("Wants to repeat must be Yes or No");
    if (b.nextLevel && !NEXT_LEVEL.includes(b.nextLevel)) throw bad("Unknown next-level answer");
    const callList = CALL_LISTS.some(l => l.key === b.callList) ? b.callList : null;
    const row = await q1(
      `INSERT INTO call_logs (learner_id, batch_id, phase, caller_id, caller_name, outcome, reason, follow_up, note, wants_repeat, next_level, call_list)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12) RETURNING id`,
      [learner.id, idOf(b.batchId), b.phase || null, req.user.id, req.user.name || req.user.email,
       b.outcome, b.reason || null, b.followUp || null, String(b.note || "").slice(0, 1000) || null,
       b.wantsRepeat || null, b.nextLevel || null, callList]);
    // "Asked not to be called" goes straight onto the do-not-contact list
    if (b.outcome === "Asked not to be called") {
      for (const key of [normEmail(learner.email) && `email:${normEmail(learner.email)}`, phoneKey(learner.phone) && `phone:${phoneKey(learner.phone)}`].filter(Boolean)) {
        await q(`INSERT INTO dnc (key, note) VALUES ($1, $2) ON CONFLICT (key) DO NOTHING`, [key, `Asked on a call (${req.user.name || req.user.email})`]);
      }
      rebuildFor(req);
    }
    res.json({ id: row.id });
  }));
  // ---------- WhatsApp nudges (2 Dec): AiSensy template to the call lists, only when someone presses Send ----------
  app.get("/api/batches/:id/nudges/preview", requireRole("Admin", "Team member"), h(async (req, res) => {
    const batchId = idOf(req.params.id);
    if (batchId == null) throw bad("Batch not found", 404);
    // One person from their page: their list is found for them (the first call list they are on), or the one picked
    let list = String(req.query.list || ""), one = null, onLists = null;
    if (req.query.learnerId) {
      one = { id: req.query.learnerId, phase: String(req.query.phase || "") };
      const cl = (await store.lists(batchId))?.callLists || {};
      onLists = nudge.NUDGE_LISTS.filter(k => (cl[k] || []).some(r => Number(r.id) === idOf(one.id)));
      if (!list) list = onLists[0] || "just_slipped";
    }
    const { settings, sunday, plan } = await nudgePlan(batchId, list, one, req.query.link);
    // 11 Dec: every ready person with the 4 variables filled in, so the sender can tick people one by one
    res.json({
      ...nudge.nudgeStatus(settings), campaignName: settings.campaignName, forSunday: sunday, message: settings.message,
      ready: plan.ready.map(p => ({ id: p.id, name: p.name, phone: p.phone, phase: p.phase, params: nudge.nudgeParams(p, settings) })),
      skipped: plan.skipped, testMax: nudge.TEST_MAX, list, onLists
    });
  }));
  // The people the sender ticked (and still ready now): never more. In test mode, at most TEST_MAX.
  const pickReady = (plan, learnerIds) => {
    const wanted = new Set((Array.isArray(learnerIds) ? learnerIds : []).map(idOf).filter(Boolean));
    const ready = plan.ready.filter(p => wanted.has(p.id));
    if (!ready.length) throw bad("Nobody left to message: they were already sent one for this Sunday or are not on the list any more");
    if (nudge.testNumber() && ready.length > nudge.TEST_MAX) throw bad(`Test mode: tick at most ${nudge.TEST_MAX} people (every message goes to the test number)`);
    return { ready, wanted };
  };
  const NOT_CONNECTED = "WhatsApp is not connected yet: add the AiSensy key on the server and the campaign name in Setup";
  app.post("/api/batches/:id/nudges/send", requireRole("Admin", "Team member"), h(async (req, res) => {
    const batchId = idOf(req.params.id);
    if (batchId == null) throw bad("Batch not found", 404);
    const b = req.body || {};
    const { settings, sunday, plan } = await nudgePlan(batchId, String(b.list || ""), b.one || null, b.link);
    if (!nudge.nudgeStatus(settings).connected) throw bad(NOT_CONNECTED, 409);
    const { ready, wanted } = pickReady(plan, b.learnerIds);
    const testTo = nudge.testNumber();
    const out = await nudge.sendNudges(ready, { batchId, callList: b.list, sunday, settings, user: req.user, apiKey: process.env.AISENSY_API_KEY, testTo });
    res.json({ ...out, forSunday: sunday, notSent: wanted.size - ready.length, testTo });
  }));
  // Scheduled sends (11 Dec): the ticked people get it at the picked time (checked again then: do-not-contact, already sent)
  app.get("/api/batches/:id/nudges/schedules", requireRole("Admin", "Team member"), h(async (req, res) => {
    // Vercel has no timer running between requests: anything due goes out now (the claim stops double sends)
    await runDueNudges().catch(e => console.error("Scheduled WhatsApp failed:", e.message));
    // For the Dashboard tile (11 Dec): messages that went out for this Sunday in this batch
    const sunday = nudge.nudgeSunday(await store.today());
    const sent = await q1(`SELECT count(*)::int AS n FROM nudges WHERE batch_id = $1 AND for_sunday = $2 AND status = 'sent'`, [Number(req.params.id), sunday]);
    res.json({ schedules: await nudge.listSchedules(Number(req.params.id)), sentThisSunday: sent?.n || 0, forSunday: sunday, ...nudge.nudgeStatus(await nudge.getNudgeSettings()) });
  }));
  app.post("/api/batches/:id/nudges/schedule", requireRole("Admin", "Team member"), h(async (req, res) => {
    const batchId = idOf(req.params.id);
    if (batchId == null) throw bad("Batch not found", 404);
    const b = req.body || {};
    const sendAt = nudge.checkSendAt(b.sendAt);
    const { settings, plan } = await nudgePlan(batchId, String(b.list || ""), b.one || null, b.link);
    if (!nudge.nudgeStatus(settings).connected) throw bad(NOT_CONNECTED, 409);
    const { ready } = pickReady(plan, b.learnerIds);
    const row = await nudge.createSchedule({ batchId, list: b.list, learnerIds: ready.map(p => p.id), sendAt, testTo: nudge.testNumber(), user: req.user, onePhase: b.one ? (b.one.phase === "Phase 2" ? "Phase 2" : "Phase 1") : null, link: nudge.cleanUrl(b.link) || null });
    res.json({ schedule: row });
  }));
  app.delete("/api/nudges/schedules/:id", requireRole("Admin", "Team member"), h(async (req, res) => {
    if (!(await nudge.cancelSchedule(Number(req.params.id)))) throw bad("It already went out or was cancelled", 409);
    res.json({ ok: true });
  }));
  // One test message to a number the admin types (their own; in test mode always the test number), to check the template
  app.post("/api/nudges/test", ADMIN, h(async (req, res) => {
    // One list's message (Sai, 15 Dec: a test for each category); no recording link saved yet = a sample link
    const list = nudge.NUDGE_LISTS.includes(req.body?.list) ? req.body.list : "just_slipped";
    const settings = nudge.segmentSettings(await nudge.getNudgeSettings(), list);
    if (!nudge.nudgeStatus(settings).connected) throw bad("Add the AiSensy key and campaign name first", 409);
    const to = nudge.testNumber() || nudge.waNumber(req.body?.phone);
    if (!to) throw bad("Type a WhatsApp number with country code, e.g. +91 98xxxxxxxx");
    const link = settings.link || settings.linkStraight || settings.linkSide || nudge.TEST_LINK;
    const params = nudge.nudgeParams({ name: req.user.name || "Test", phase: "Phase 1", link }, settings);
    const r = await nudge.sendAisensy({ apiKey: process.env.AISENSY_API_KEY, campaignName: settings.campaignName, to, name: req.user.name || "Test", params });
    if (!r.ok) throw bad(`AiSensy said: ${r.error}`, 502);
    res.json({ ok: true, to, list, params });
  }));
  app.put("/api/settings/nudge", ADMIN, h(async (req, res) => {
    const settings = await nudge.saveNudgeSettings(req.body || {});
    res.json({ nudge: { ...settings, ...nudge.nudgeStatus(settings) } });
  }));

  // ---------- Lead journey: touches marked by hand + calls + Zoom sessions, with counts ----------
  const ACTIVITY_ACTIONS = {
    whatsapp: ["Sent a message", "They replied", "They wrote to us"],
    email: ["Sent an email", "They opened it", "They clicked a link", "They replied"],
    meeting: ["Met in person", "Video call"],
    note: ["Note"]
  };
  app.get("/api/activity/options", requireRole("Admin", "Team member"), (req, res) => res.json({ actions: ACTIVITY_ACTIONS }));
  app.post("/api/activities", requireRole("Admin", "Team member"), h(async (req, res) => {
    const b = req.body || {};
    if (idOf(b.learnerId) == null) throw bad("Pick a learner");
    const learner = await q1(`SELECT id FROM learners WHERE id = $1`, [idOf(b.learnerId)]);
    if (!learner) throw bad("Learner not found", 404);
    if (!ACTIVITY_ACTIONS[b.channel]) throw bad("Pick WhatsApp, email, meeting or note");
    if (!ACTIVITY_ACTIONS[b.channel].includes(b.action)) throw bad("Pick what happened");
    const note = String(b.note || "").trim().slice(0, 1000);
    if (b.channel === "note" && !note) throw bad("Write the note");
    const row = await q1(
      `INSERT INTO activity_logs (learner_id, batch_id, channel, action, note, by_id, by_name)
       VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING id`,
      [learner.id, idOf(b.batchId), b.channel, b.action, note || null, req.user.id, req.user.name || req.user.email]);
    res.json({ id: row.id });
  }));
  app.get("/api/learners/:id/journey", requireRole("Admin", "Team member"), h(async (req, res) => {
    const id = Number(req.params.id);
    const learner = await q1(`SELECT id FROM learners WHERE id = $1`, [id]);
    if (!learner) throw bad("Learner not found", 404);
    const { counts, items } = await learnerJourney(id);
    res.json({ counts, items: items.slice(0, 150), total: items.length });
  }));
  // Kit (email), read-only (Sai 19 Dec): numbers, every email, who opened / clicked, and where Kit's tags are wrong
  app.get("/api/kit", requireRole("Admin", "Viewer", "Team member"), h(async (req, res) => { res.json(await kit.kitSummary({ from: req.query.from, to: req.query.to })); })); // From / To (29 Dec): checked in kitDates, else as before
  app.get("/api/kit/emails", requireRole("Admin", "Viewer", "Team member"), h(async (req, res) => { res.json({ emails: await kit.kitEmails({ all: req.query.all === "1", from: req.query.from, to: req.query.to }) }); }));
  app.get("/api/kit/emails/:id/people", ADMIN, h(async (req, res) => {
    res.json({ people: await kit.kitEmailPeople(Number(req.params.id), req.query.kind === "clicked" ? "clicked" : "opened") });
  }));
  // One email as it was sent (Sai 21 Dec "show sent templates"): Kit's HTML as its own page inside a frame on the Kit page.
  // Its own strict rules: no scripts, no forms, images from https only, framed only by this site.
  app.get("/api/kit/emails/:id/preview", requireRole("Admin", "Viewer", "Team member"), h(async (req, res) => { // Kundan 22 Dec: whoever can open the person page (Admin, Team member) sees the email too
    const id = Number(req.params.id);
    // Sai 21 Dec "show correctly": the email as this person got it - their first name where Kit puts it (?name=)
    const raw = String(req.query.name || "").trim().slice(0, 60), nm = raw.replace(/[&<>"']/g, ch => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[ch]));
    const page = (body, cache) => {
      res.set({ "Content-Security-Policy": "default-src 'none'; img-src https: data:; style-src 'unsafe-inline' https:; font-src https: data:; base-uri 'none'; form-action 'none'; frame-ancestors 'self'", "X-Frame-Options": "SAMEORIGIN", "Cache-Control": cache });
      // the same rules again inside the page: agent37's public proxy replaces response headers (21 Dec)
      res.type("html").send(`<!doctype html><html><head><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src https: data:; style-src 'unsafe-inline' https:; font-src https: data:; base-uri 'none'; form-action 'none'"><base target="_blank"><style>body{margin:0;padding:18px;font:15px/1.55 -apple-system,Segoe UI,Roboto,Arial,sans-serif;color:#1f2937;background:#fff;word-wrap:break-word}img{max-width:100%;height:auto}.pre{color:#6b7280;font-size:13px;margin:0 0 14px;padding-bottom:10px;border-bottom:1px solid #e5e7eb}.why{margin:0 0 8px}.sent{color:#6b7280;font-size:13px;margin:4px 0 0}</style></head><body>${body}</body></html>`);
    };
    // Kundan 22 Dec "See the email shows an error": when Kit can't give it (key refused, Kit down, email gone) a short page in
    // plain words with the subject and sent date we saved, never a raw error; not cached, so it shows once Kit answers again
    let e0 = null, why = "";
    if (!kit.kitConfigured()) why = kit.kitPreviewWhy("not connected");
    else { try { e0 = await kit.kitEmailContent(id); if (!e0) why = kit.kitPreviewWhy("HTTP 404"); } catch (err) { why = kit.kitPreviewWhy(err); } }
    if (!e0) {
      const saved = Number.isFinite(id) ? await q1(`SELECT subject, send_at FROM kit_emails WHERE id = $1`, [id]).catch(() => null) : null;
      return page(kit.kitPreviewProblemPage({ why, subject: saved?.subject, sentAt: saved?.send_at ? new Date(saved.send_at).toISOString() : null, name: raw }), "no-store");
    }
    const e = nm ? { ...e0, html: e0.html.split("(name)").join(nm) } : e0;
    page(`${e.preview ? `<p class="pre">${e.preview.replace(/[<>&]/g, c => ({ "<": "&lt;", ">": "&gt;", "&": "&amp;" })[c])}</p>` : ""}${e.html}`, "private, max-age=3600");
  }));
  // People as chats (Sai 21 Dec "like whats app"): the list, and one person's emails + tags
  // Send email from the CRM through Kit (Sai 21 Dec). Admins: any list; callers ("Team member"): call-list learners only.
  const SENDERS = requireRole("Admin", "Team member");
  const sendBody = async (req) => {
    const b = req.body || {};
    if (req.user.role !== "Admin" && ((b.people || []).length || b.kitFilter)) throw bad("Callers can send to their call lists only", 403);
    // a Kit People filter (e.g. "never opened") is looked up here, so the page doesn't download every row
    const fromKit = b.kitFilter ? (await kit.kitChats({ filter: String(b.kitFilter), query: String(b.kitQuery || ""), limit: 200000 })).rows.map(r => ({ email: r.email, name: r.name })) : [];
    return { learnerIds: (b.learnerIds || []).map(Number).filter(Number.isFinite).slice(0, 50000), people: [...(b.people || []).slice(0, 100000), ...fromKit] };
  };
  app.post("/api/email/recipients", SENDERS, h(async (req, res) => {
    const r = await kitSend.resolveRecipients(await sendBody(req));
    res.json({ total: r.list.length, inKit: r.inKit, notInKit: r.notInKit, cantSend: r.cantSend, live: kitSend.sendLive(), me: req.user.email });
  }));
  app.post("/api/email/send", SENDERS, h(async (req, res) => {
    if (!kit.kitConfigured()) throw bad("Kit is not connected", 400);
    const b = req.body || {}, test = b.test !== false;
    const subject = String(b.subject || "").trim().slice(0, 200), html = b.html ? String(b.html) : kitSend.bodyHtml(b.text);
    if (!subject || !html) throw bad("Add a subject and the email text", 400);
    if (!test && !kitSend.sendLive()) throw bad("Live sending is off (test mode). Send a test to yourself, or ask to switch it on.", 409);
    const recipients = test ? await kitSend.resolveRecipients({ people: [{ email: req.user.email, name: req.user.name }] }) : await kitSend.resolveRecipients(await sendBody(req));
    if (!recipients.list.length) throw bad("No one with an email", 400);
    const label = (test ? "Test · " : "") + String(b.label || "List").slice(0, 80);
    res.json({ ...(await kitSend.startSend({ by: { email: req.user.email, name: req.user.name }, label, subject, html, recipients, test })), test });
  }));
  app.get("/api/email/sends", SENDERS, h(async (req, res) => { res.json({ sends: await kitSend.listSends(100), live: kitSend.sendLive() }); }));
  app.get("/api/email/sends/:id", SENDERS, h(async (req, res) => {
    const s = await kitSend.getSend(req.params.id);
    if (!s) throw bad("Not found", 404);
    res.json({ send: { ...s, html: undefined } });
  }));
  app.get("/api/email/templates", ADMIN, h(async (req, res) => {
    res.json({ emails: (await kit.kitEmails({ all: false })).filter(e => e.status === "completed").slice(0, 200).map(e => ({ id: e.id, subject: e.subject, sendAt: e.sendAt })) });
  }));
  app.get("/api/email/templates/:id", ADMIN, h(async (req, res) => {
    if (!kit.kitConfigured()) throw bad("Kit is not connected", 400);
    const b = (await kit.kitFetch(`/v4/broadcasts/${Number(req.params.id)}`, { gap: 0 })).broadcast;
    if (!b) throw bad("Email not found in Kit", 404);
    res.json({ subject: b.subject || "", html: b.content || "" });
  }));
  // audit (Sai 21 Dec): our "sent to" per email against Kit's own recipient count; reads our saved copy only
  app.get("/api/kit/reach-audit", ADMIN, h(async (req, res) => { res.json({ emails: await kit.reachAudit({ limit: Math.min(200, Number(req.query.limit) || 40) }) }); }));
  app.get("/api/kit/chats", ADMIN, h(async (req, res) => {
    res.json(await kit.kitChats({ query: String(req.query.q || ""), filter: String(req.query.f || "all"), offset: Math.max(0, Number(req.query.offset) || 0), limit: Math.min(200, Number(req.query.limit) || 60) }));
  }));
  app.get("/api/kit/chats/:id", ADMIN, h(async (req, res) => {
    const chat = await kit.kitChat(Number(req.params.id));
    if (!chat) throw bad("Not in Kit", 404);
    res.json(chat);
  }));
  app.get("/api/kit/check/:key", ADMIN, h(async (req, res) => {
    const people = await kit.kitCheckPeople(String(req.params.key));
    if (!people) throw bad("Unknown check", 404);
    res.json({ people });
  }));
  // Read Kit now (Admin). Only reads. Vercel: finish (or stop at 4 min and carry on next time) before answering.
  app.post("/api/kit/sync", ADMIN, h(async (req, res) => {
    if (!kit.kitConfigured()) return res.json({ configured: false });
    const force = req.body && req.body.force === true;
    if (process.env.VERCEL) return res.json(await kit.syncKit({ force, deadline: Date.now() + 240_000 }));
    if (!kit.kitSyncing()) kit.syncKit({ force }).catch(e => console.error("Kit sync failed:", e.message));
    res.json({ started: true });
  }));

  // One person from start to end, oldest first (Sai 18 Dec): masterclass sign-ups, masterclasses, purchases, and the
  // Hackathon journey when the same email/phone is a learner. Opened from any name (#/person/<email or phone>).
  // Built in journey.js (the assistant reads the same thing).
  app.get("/api/person", requireRole("Admin", "Team member"), h(async (req, res) => {
    const out = await personTimeline({ email: req.query.email, phone: req.query.phone });
    if (!out) throw bad("Give an email or a phone");
    res.json(out);
  }));

  app.get("/api/batches/:id/review", ADMIN, h(async (req, res) => {
    const items = await store.reviewItems(Number(req.params.id));
    if (!items) return res.status(404).json({ error: "Batch not found" });
    // Audit 7 Dec: the queue needs an owner, a due date and a "12 of 39 done" line
    const owner = (await q1(`SELECT value FROM settings WHERE key = 'review_owner'`))?.value || null;
    const today = await store.today();
    const doneToday = (await q1(`SELECT count(*)::int AS n FROM identity_links WHERE (decided_at AT TIME ZONE 'Asia/Kolkata')::date = $1::date`, [today])).n;
    res.json({ items, fuzzyLinks: await store.fuzzyLinks(Number(req.params.id)), owner: typeof owner === "string" ? JSON.parse(owner) : owner, doneToday });
  }));
  // Who clears Check names, and by when (Admin)
  app.put("/api/review-owner", ADMIN, h(async (req, res) => {
    const name = String(req.body?.name || "").trim().slice(0, 80), due = String(req.body?.due || "").trim();
    if (due && !realDate(due)) return res.status(400).json({ error: "due must be a date (YYYY-MM-DD)" });
    const value = name || due ? { name, due } : null;
    if (value) await q(`INSERT INTO settings (key, value) VALUES ('review_owner', $1) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`, [JSON.stringify(value)]);
    else await q(`DELETE FROM settings WHERE key = 'review_owner'`);
    res.json({ ok: true, owner: value });
  }));
  // Data container check (build plan project 1, 21 Dec): how many of each tool's people are one record; 20 at random
  const gsByEmail = async () => { const g = await gosurilaNow().catch(() => null); return g && g.data ? g.data.byEmail : null; };
  app.get("/api/datacheck", ADMIN, h(async (req, res) => { res.json(await dc.dataCheck({ gosurilaByEmail: await gsByEmail() })); }));
  app.get("/api/datacheck/random", ADMIN, h(async (req, res) => { res.json({ people: await dc.randomPeople(20, { gosurilaByEmail: await gsByEmail() }) }); }));
  app.get("/api/datacheck/:key", ADMIN, h(async (req, res) => {
    const people = await dc.unmatchedOf(String(req.params.key), { gosurilaByEmail: await gsByEmail() });
    if (!people) throw bad("Unknown check", 404);
    res.json({ people });
  }));
  app.get("/api/sync", ADMIN, h(async (req, res) => {
    res.json({ sources: await store.syncSources(), alerts: await store.alerts(await store.defaultBatchId()), logs: await store.syncLogs() });
  }));
  app.get("/api/settings", ADMIN, h(async (req, res) => {
    const batches = (await q(`SELECT id, name, to_char(start_date, 'YYYY-MM-DD') AS "startDate", break_weeks AS "breakWeeksJson" FROM batches ORDER BY start_date DESC`))
      .map(({ breakWeeksJson, ...b }) => { let breakWeeks = []; try { breakWeeks = JSON.parse(breakWeeksJson || "[]"); } catch { /* ignore */ } return { ...b, breakWeeks }; });
    const meetings = await q(
      `SELECT id, batch_id AS "batchId", slot, zoom_account AS "zoomAccount", meeting_id AS "meetingId",
              registration_url AS "registrationUrl", topic, start_time AS "startTime", duration_min AS "durationMin",
              resolve_error AS "resolveError" FROM batch_meetings ORDER BY id`);
    const summaries = new Map((await store.batchSummaries()).map(b => [b.id, b]));
    const tm = await q1(`SELECT count(*)::int AS n FROM learners`);
    const lastEvent = await q1(`SELECT max(received_at) AS t FROM tagmango_events`);
    res.json({
      rules: await store.getRules(),
      nudge: await (async () => {
        const s = await nudge.getNudgeSettings();
        // Per list (category): its own campaign if any, its {{3}} words (or the suggested words) and its {{4}} link
        const bySegment = Object.fromEntries(nudge.NUDGE_LISTS.map(k => {
          const own = s.segments[k] || {};
          return [k, { phase: own.phase || "", status: own.status || "", link: own.link || "", suggested: nudge.SEGMENT_STATUS[k] }];
        }));
        return { ...s, ...nudge.nudgeStatus(s), bySegment };
      })(),
      batches: batches.map(b => ({ ...b, status: summaries.get(b.id)?.status, meetings: meetings.filter(m => m.batchId === b.id) })),
      zoomAccounts: loadZoomAccounts().map(({ key, label, connected }) => ({ key, label, connected })),
      team: await q(`SELECT id, name, email, role, active FROM users ORDER BY id`),
      dnc: (await q(`SELECT key, note, added_at FROM dnc ORDER BY added_at DESC`)).map(r => ({ key: r.key, note: r.note || "", addedAt: new Date(r.added_at).toISOString() })),
      whatsapp: await (async () => {
        const base = (process.env.PUBLIC_URL || "").replace(/\/$/, "");
        const last = await q1(`SELECT max(received_at) AS t FROM wa_webhook_events`);
        return { configured: wa.configured(), webhookSecret: !!String(process.env.AISENSY_WEBHOOK_SECRET || "").trim(),
          webhookUrl: base ? `${base}/api/webhooks/aisensy` : null, lastEventIso: last?.t ? new Date(last.t).toISOString() : null };
      })(),
      tagmango: {
        webhookUrl: webhookUrl(), apiKeyConfigured: !!process.env.TAGMANGO_API_KEY, pullConfigured: !!process.env.TAGMANGO_PULL_URL,
        learnersCount: tm.n, lastEventIso: lastEvent?.t ? new Date(lastEvent.t).toISOString() : null
      }
    });
  }));

  // ---------- Write ----------
  // Export CSV and Copy numbers are Admin-only; every one is logged (who, what, how many rows, when)
  app.post("/api/exports", ADMIN, h(async (req, res) => {
    const b = req.body || {};
    const kind = ["csv", "copy_numbers"].includes(b.kind) ? b.kind : null;
    if (!kind) throw bad("kind must be csv or copy_numbers");
    await q(`INSERT INTO export_logs (user_id, user_name, kind, what, rows) VALUES ($1, $2, $3, $4, $5)`,
      [req.user.id, req.user.name || req.user.email, kind, String(b.what || "").slice(0, 200) || null, Number.isInteger(b.rows) ? b.rows : null]);
    res.json({ ok: true });
  }));
  app.get("/api/exports", ADMIN, h(async (req, res) => {
    res.json({ exports: await q(`SELECT id, user_name AS "userName", kind, what, rows, at FROM export_logs ORDER BY at DESC LIMIT 100`) });
  }));

  app.post("/api/review/resolve", ADMIN, h(async (req, res) => {
    const { identityKey, action, learnerId } = req.body || {};
    if (!identityKey || !["match", "not_learner", "skip", "no_fuzzy"].includes(action)) throw bad("identityKey and a valid action are required");
    if (action === "match" && (idOf(learnerId) == null || !(await q1(`SELECT id FROM learners WHERE id = $1`, [idOf(learnerId)])))) throw bad("Unknown learner");
    await q(
      `INSERT INTO identity_links (identity_key, decision, learner_id, decided_by, decided_at) VALUES ($1, $2, $3, $4, now())
       ON CONFLICT (identity_key) DO UPDATE SET decision = EXCLUDED.decision, learner_id = EXCLUDED.learner_id,
         decided_by = EXCLUDED.decided_by, decided_at = now()`,
      [identityKey, action, action === "match" ? Number(learnerId) : null, req.user.id]);
    rebuildFor(req);
    res.json({ ok: true });
  }));

  app.post("/api/sync/run", ADMIN, h(async (req, res) => {
    const source = ["zoom", "tagmango", "all"].includes(req.body?.source) ? req.body.source : "all";
    const opts = {};
    const results = await runSync(source, opts);
    if (opts.rebuilt) rebuildFor(req, opts.rebuilt);
    res.json({ results });
  }));

  app.put("/api/settings/rules", ADMIN, h(async (req, res) => {
    const rules = req.body?.rules;
    if (rules != null && (typeof rules !== "object" || Array.isArray(rules))) throw bad("rules must be an object of setting: value");
    const saved = await store.saveRules(rules || {});
    rebuildFor(req);
    res.json({ rules: saved });
  }));

  app.post("/api/batches", ADMIN, h(async (req, res) => {
    const startDate = String(req.body?.startDate || "");
    if (!/^\d{4}-\d{2}-\d{2}$/.test(startDate) || weekday(startDate) !== 0) throw bad("Start date must be a Sunday (YYYY-MM-DD)");
    if (await q1(`SELECT id FROM batches WHERE start_date = $1`, [startDate])) throw bad("A batch already starts on that date");
    const b = await q1(`INSERT INTO batches (name, start_date) VALUES ($1, $2) RETURNING id`, [req.body?.name || null, startDate]);
    rebuildFor(req);
    res.json({ id: b.id });
  }));
  app.put("/api/batches/:id", ADMIN, h(async (req, res) => {
    const { name, startDate, breakWeeks } = req.body || {};
    if (startDate && (!/^\d{4}-\d{2}-\d{2}$/.test(startDate) || weekday(startDate) !== 0)) throw bad("Start date must be a Sunday");
    let breaksJson = null;
    if (breakWeeks !== undefined) {
      if (!Array.isArray(breakWeeks)) throw bad("breakWeeks must be a list of Sundays");
      const clean = [...new Set(breakWeeks.map(String).map(s => s.trim()).filter(Boolean))].sort();
      for (const d of clean) if (!/^\d{4}-\d{2}-\d{2}$/.test(d) || weekday(d) !== 0) throw bad(`Break weeks are Sundays (YYYY-MM-DD); ${d} isn't`);
      if (clean.length > 4) throw bad("At most 4 break weeks per batch");
      breaksJson = JSON.stringify(clean);
    }
    if (startDate && await q1(`SELECT id FROM batches WHERE start_date = $1 AND id <> $2`, [startDate, Number(req.params.id)])) throw bad("A batch already starts on that date");
    await q(`UPDATE batches SET name = COALESCE($2, name), start_date = COALESCE($3::date, start_date), break_weeks = COALESCE($4, break_weeks) WHERE id = $1`,
      [Number(req.params.id), name ?? null, startDate || null, breaksJson]);
    rebuildFor(req);
    res.json({ ok: true });
  }));
  app.delete("/api/batches/:id", ADMIN, h(async (req, res) => {
    await q(`DELETE FROM batches WHERE id = $1`, [Number(req.params.id)]);
    rebuildFor(req);
    res.json({ ok: true });
  }));

  const meetingFields = (body, { partial = false } = {}) => {
    const accounts = loadZoomAccounts().map(a => a.key);
    const out = {};
    if (!partial || body.slot !== undefined) {
      if (!SLOTS[body.slot]) throw bad("slot must be learning_p1, learning_p2, practice_p1 or practice_p2");
      out.slot = body.slot;
    }
    if (!partial || body.zoomAccount !== undefined) {
      if (!accounts.includes(body.zoomAccount)) throw bad(`zoomAccount must be one of ${accounts.join(", ")}`);
      out.zoom_account = body.zoomAccount;
    }
    if (!partial || body.ref !== undefined) {
      const ref = parseMeetingRef(String(body.ref || ""));
      if (!ref) throw bad("Enter a numeric Zoom meeting ID or a Zoom meeting/registration link");
      out.meeting_id = ref.meetingId || null;
      out.registration_url = ref.registrationUrl || null;
      out.topic = null;
      out.resolve_error = null;
    }
    if (body.startTime !== undefined) {
      if (body.startTime && !/^\d{2}:\d{2}$/.test(body.startTime)) throw bad("startTime must be HH:MM");
      out.start_time = body.startTime || null;
    }
    if (body.durationMin !== undefined) {
      const n = body.durationMin === "" || body.durationMin == null ? null : Number(body.durationMin);
      if (n != null && (!Number.isFinite(n) || n <= 0 || n > 600)) throw bad("durationMin must be minutes between 1 and 600");
      out.duration_min = n == null ? null : Math.round(n);
    }
    return out;
  };
  app.post("/api/batches/:id/meetings", ADMIN, h(async (req, res) => {
    if (!(await q1(`SELECT id FROM batches WHERE id = $1`, [Number(req.params.id)]))) throw bad("Batch not found", 404);
    const f = meetingFields(req.body || {});
    const cols = ["batch_id", ...Object.keys(f)];
    const vals = [Number(req.params.id), ...Object.values(f)];
    const row = await q1(`INSERT INTO batch_meetings (${cols.join(",")}) VALUES (${vals.map((_, i) => `$${i + 1}`).join(",")}) RETURNING id`, vals);
    rebuildFor(req);
    res.json({ id: row.id });
  }));
  app.put("/api/meetings/:id", ADMIN, h(async (req, res) => {
    const f = meetingFields(req.body || {}, { partial: true });
    const keys = Object.keys(f);
    if (keys.length) {
      await q(`UPDATE batch_meetings SET ${keys.map((k, i) => `${k} = $${i + 2}`).join(", ")} WHERE id = $1`, [Number(req.params.id), ...Object.values(f)]);
    }
    rebuildFor(req);
    res.json({ ok: true });
  }));
  app.delete("/api/meetings/:id", ADMIN, h(async (req, res) => {
    await q(`DELETE FROM batch_meetings WHERE id = $1`, [Number(req.params.id)]);
    rebuildFor(req);
    res.json({ ok: true });
  }));

  const ROLES = ["Admin", "Team member", "Viewer"];
  app.post("/api/users", ADMIN, h(async (req, res) => {
    const { name, email, role, password } = req.body || {};
    const e = normEmail(email);
    if (!name || !e || !ROLES.includes(role)) throw bad("name, a valid email and a role are required");
    if (!password || String(password).length < 8) throw bad("Password must be at least 8 characters");
    if (await q1(`SELECT id FROM users WHERE email = $1`, [e])) throw bad("A user with that email already exists");
    const u = await q1(`INSERT INTO users (name, email, role, password_hash) VALUES ($1, $2, $3, $4) RETURNING id`, [name, e, role, await hashPassword(password)]);
    res.json({ id: u.id });
  }));
  app.put("/api/users/:id", ADMIN, h(async (req, res) => {
    const id = Number(req.params.id);
    const { name, role, active, password } = req.body || {};
    if (role && !ROLES.includes(role)) throw bad("Unknown role");
    if (id === req.user.id && (role && role !== "Admin" || active === false)) throw bad("You can't remove your own admin access");
    if (password !== undefined && String(password).length < 8) throw bad("Password must be at least 8 characters");
    await q(
      `UPDATE users SET name = COALESCE($2, name), role = COALESCE($3, role), active = COALESCE($4, active),
              password_hash = COALESCE($5, password_hash) WHERE id = $1`,
      [id, name ?? null, role ?? null, typeof active === "boolean" ? active : null, password ? await hashPassword(password) : null]);
    if (active === false || password) await q(`DELETE FROM auth_sessions WHERE user_id = $1`, [id]);
    res.json({ ok: true });
  }));
  app.delete("/api/users/:id", ADMIN, h(async (req, res) => {
    if (Number(req.params.id) === req.user.id) throw bad("You can't delete yourself");
    await q(`DELETE FROM users WHERE id = $1`, [Number(req.params.id)]);
    res.json({ ok: true });
  }));

  app.post("/api/dnc", ADMIN, h(async (req, res) => {
    let added = 0;
    for (const line of String(req.body?.values || "").split(/[\n,;]+/)) {
      const v = line.trim();
      if (!v) continue;
      const key = normEmail(v) ? `email:${normEmail(v)}` : (phoneKey(v).length >= 8 ? `phone:${phoneKey(v)}` : null);
      if (!key) continue;
      const r = await q(`INSERT INTO dnc (key, note) VALUES ($1, $2) ON CONFLICT (key) DO NOTHING RETURNING key`, [key, String(req.body?.note || "").slice(0, 1000) || null]);
      added += r.length;
    }
    rebuildFor(req);
    res.json({ added });
  }));
  app.delete("/api/dnc/:key", ADMIN, h(async (req, res) => {
    await q(`DELETE FROM dnc WHERE key = $1`, [req.params.key]);
    rebuildFor(req);
    res.json({ ok: true });
  }));

  app.post("/api/learners/import", ADMIN, h(async (req, res) => {
    if (!req.body?.csv) throw bad("csv is required");
    const out = await importCsv(req.body.csv, { platform: req.body.platform || "TagMango" });
    await q(`INSERT INTO sync_runs (source, finished_at, status, records, note) VALUES ('TagMango', now(), 'Synced', $1, $2)`,
      [out.inserted + out.updated, `CSV import: ${out.inserted} new · ${out.updated} updated · ${out.skipped} skipped`]);
    rebuildFor(req);
    res.json(out);
  }));
  app.post("/api/tagmango/register-webhooks", ADMIN, h(async (req, res) => {
    try {
      res.json({ results: await registerWebhooks({ hookUrl: webhookUrl() }) });
    } catch (e) {
      throw bad(e.message);
    }
  }));

  // ---------- WhatsApp inbox (Sai, 15 Dec; Sales Arena handover) ----------
  // One shared inbox for Admin + Team member. Sends only what a person typed or picked; the 24-hour window and
  // Do-not-contact are checked here, never only in the page.
  const waThread = async req => {
    const t = await wa.getThread(idOf(req.params.id));
    if (!t) throw bad("Chat not found", 404);
    return t;
  };
  // A WaError answers { error: code } (the page turns the code into a sentence); anything else goes to the error handler
  const waH = fn => h(async (req, res) => {
    try { await fn(req, res); } catch (e) {
      if (!(e instanceof wa.WaError)) throw e;
      res.status(e.status).json({ error: e.waCode, ...(e.detail ? { detail: e.detail } : {}) });
    }
  });
  const waTemplates = () => wa.templates().catch(() => []); // a provider hiccup never hides the chat
  app.get("/api/wa/threads", WA_TEAM, waH(async (req, res) => {
    await wa.relinkThreads();
    const filter = ["all", "waiting", "unread"].includes(req.query.filter) ? req.query.filter : "all";
    res.json({ configured: wa.configured(), ...(await wa.listThreads({ filter, search: String(req.query.q || "").slice(0, 100) })) });
  }));
  app.get("/api/wa/unread", WA_TEAM, waH(async (req, res) => {
    res.json({ count: (await q1(`SELECT count(*)::int AS n FROM wa_threads WHERE unread > 0 OR pending_since IS NOT NULL`)).n });
  }));
  app.get("/api/wa/stats", ADMIN, waH(async (req, res) => {
    const today = new Date(Date.now() + 5.5 * 3600e3).toISOString().slice(0, 10);
    const from = realDate(String(req.query.from || "")) ? req.query.from : today;
    const to = realDate(String(req.query.to || "")) ? req.query.to : today;
    res.json(await wa.stats(from, to));
  }));
  app.get("/api/wa/threads/:id", WA_TEAM, waH(async (req, res) => {
    const t = await waThread(req);
    res.json({
      configured: wa.configured(),
      thread: { id: t.id, name: t.name || t.phone, phone: t.phone, learnerId: t.learnerId, isLearner: !!t.learnerId,
        unread: t.unread, waiting: !!t.pendingSince, pendingSince: t.pendingSince },
      messages: await wa.messagesOf(t.id),
      open: wa.windowOpen(t.lastInAt), endsAt: wa.windowEnds(t.lastInAt),
      templates: wa.configured() ? await waTemplates() : [],
      blocked: await wa.blockReason(t)
    });
  }));
  app.post("/api/wa/threads/:id/read", WA_TEAM, waH(async (req, res) => {
    const t = await waThread(req);
    await q(`UPDATE wa_threads SET unread = 0 WHERE id = $1`, [t.id]);
    res.json({ ok: true });
  }));
  app.post("/api/wa/threads/:id/send", WA_TEAM, waH(async (req, res) => {
    const t = await waThread(req);
    if (String(req.body?.text || "").trim().length > 4000) throw bad("A message can be at most 4,000 letters");
    res.json({ ok: true, msg: await wa.sendText(t, req.user, req.body?.text) });
  }));
  app.post("/api/wa/threads/:id/template", WA_TEAM, waH(async (req, res) => {
    const t = await waThread(req);
    const params = Array.isArray(req.body?.params) ? req.body.params : [];
    if (params.some(p => String(p ?? "").length > 200)) throw bad("Each value can be at most 200 letters");
    res.json({ ok: true, msg: await wa.sendTemplate(t, req.user, req.body?.name, params) });
  }));
  app.post("/api/wa/start", WA_TEAM, waH(async (req, res) => {
    const id = idOf(req.body?.learnerId);
    const l = id == null ? null : await q1(`SELECT id, name, phone FROM learners WHERE id = $1`, [id]);
    if (!l) throw bad("Learner not found", 404);
    const phone = wa.waPhone(l.phone);
    if (!phone) throw new wa.WaError("no_phone", 400);
    const t = await wa.ensureThread(phone, { name: l.name });
    if (!t.learnerId) await q(`UPDATE wa_threads SET learner_id = $2, name = coalesce($3, name) WHERE id = $1`, [t.id, l.id, l.name || null]);
    res.json({ threadId: t.id });
  }));

  app.use("/api", aiRoutes()); // AI assistant + retention detail (server/ai-routes.js)
  app.use("/api", (req, res) => res.status(404).json({ error: "Not found" }));
  // The page itself is always re-checked, so a new deploy shows at once (images and the mascot can be cached)
  app.use(express.static(path.join(ROOT, "public"), { index: "index.html", setHeaders: (res, file) => { if (file.endsWith(".html")) res.set("Cache-Control", "no-cache"); } }));

  // eslint-disable-next-line no-unused-vars
  app.use((err, req, res, next) => {
    const status = err.status || 500;
    if (status >= 500) console.error(err);
    res.status(status).json({ error: status >= 500 ? "Something went wrong on the server" : err.message });
  });
  return app;
}

// What would go out now on one call list: who is ready, who is left out and why
// one = { id, phase }: one person from their own page (11 Dec). They get this list's words even when they are not on it.
// link: a recording link changed for this send only (11 Dec, Sai: "they can change links"); it wins over Setup's
async function nudgePlan(batchId, list, one = null, link = "") {
  if (!nudge.NUDGE_LISTS.includes(list)) throw bad("WhatsApp messages go to the call lists only");
  const lists = await store.lists(batchId);
  if (!lists) throw bad("Batch not found", 404);
  const settings = nudge.segmentSettings(await nudge.getNudgeSettings(), list);
  const own = nudge.cleanUrl(link);
  if (own) settings.link = own;
  const sunday = nudge.nudgeSunday(await store.today());
  // A send that never finished (server stopped mid-way) frees the learner again after 10 minutes
  await q(`UPDATE nudges SET status = 'failed', error = 'Stopped before AiSensy answered' WHERE status = 'sending' AND created_at < now() - interval '10 minutes'`);
  let rows = (lists.callLists || {})[list] || [];
  if (one) {
    const id = idOf(one.id);
    rows = rows.filter(r => Number(r.id) === id);
    if (!rows.length) {
      const l = id == null ? null : await q1(`SELECT id, name, email, phone FROM learners WHERE id = $1`, [id]);
      if (!l) throw bad("Learner not found", 404);
      rows = [{ ...l, phase: one.phase === "Phase 2" ? "Phase 2" : "Phase 1" }];
    }
  }
  const plan = nudge.planNudges(rows, { settings, sentIds: await nudge.sentThisSunday(sunday), dncKeys: await nudge.dncKeySet() });
  return { settings, sunday, plan };
}

/** Send the scheduled WhatsApp messages that are due. Each person is checked again now (do-not-contact, already sent). */
export async function runDueNudges() {
  const apiKey = process.env.AISENSY_API_KEY;
  if (!apiKey) return [];
  const testTo = nudge.testNumber();
  const out = [];
  for (const s of await nudge.claimDueSchedules(testTo)) {
    try {
      const one = s.onePhase ? { id: (s.learnerIds || [])[0], phase: s.onePhase } : null;
      const { settings, sunday, plan } = await nudgePlan(s.batchId, s.list, one, s.link || "");
      const wanted = new Set((s.learnerIds || []).map(Number));
      const ready = plan.ready.filter(p => wanted.has(p.id));
      const user = { id: null, name: `${s.by || "Team"} (scheduled)` };
      const r = ready.length ? await nudge.sendNudges(ready, { batchId: s.batchId, callList: s.list, sunday, settings, user, apiKey, testTo }) : { sent: 0, failed: 0, failures: [] };
      const result = { ...r, notSent: wanted.size - ready.length };
      await nudge.finishSchedule(s.id, "done", result);
      out.push({ id: s.id, ...result });
    } catch (e) {
      await nudge.finishSchedule(s.id, "failed", { error: String(e.message || e).slice(0, 300) });
      out.push({ id: s.id, error: e.message });
    }
  }
  return out;
}

// Scheduled WhatsApp: every running server checks once a minute (the claim makes sure only one sends each)
function scheduleNudges() {
  setInterval(() => runDueNudges().catch(e => console.error("Scheduled WhatsApp failed:", e.message)), 60_000);
}

/**
 * The masterclass job (18 Dec): new runs from Zoom, the lead sheets that grow, the numbers saved again, Meta, the payment
 * gateways, Google spend + Daily Stats leads. full = the nightly run, which also reads the ad pictures and Kit.
 */
async function masterclassJob({ full = false } = {}) {
  const started = Date.now();
  const zoom = await mc.syncMasterclasses().catch(e => ({ error: e.message }));
  const leadSheets = sheets.sheetsConfigured() ? await sheets.syncSheets({ only: HOURLY_SHEET_KEYS }).catch(e => ({ error: e.message })) : null;
  const numbers = await mc.rebuildReport().catch(e => ({ error: e.message }));
  const ads = meta.metaConfigured() ? await meta.syncMeta().catch(e => ({ error: e.message })) : null; // read-only on Meta
  // each ad's creative (what the person saw), new ads only; stops in time and carries on the next day
  const creatives = full && meta.metaConfigured() ? await meta.syncMetaCreatives({ deadline: started + 230_000 }).catch(e => ({ error: e.message })) : null;
  // Razorpay + Cashfree (Sai 22 Dec, ROAS): read only, from 3 days before the last read; the ROAS line reads them on each view
  const payments = pay.paymentsConfigured() ? await pay.syncPayments().catch(e => ({ error: e.message })) : null;
  // Google / YouTube ads spend from Suyash's sheet (Sai 22 Dec, ROAS all = Meta + Google), and his Daily Stats leads (CEO page)
  const googleSpend = sheets.sheetsConfigured() ? await gspend.syncGoogleSpend().catch(e => ({ error: e.message })) : null;
  // Kit last (read-only): whatever is left of the 5 minutes; a long first read carries on the next day
  const email = full && kit.kitConfigured() ? await kit.syncKit({ deadline: started + 270_000 }).catch(e => ({ error: e.message })) : null;
  // Flute dispatch (FWAI CRM, read only), once a day with the rest
  const disp = full && dispatch.dispatchConfigured() ? await dispatch.syncDispatch().catch(e => ({ error: e.message })) : null;
  return { zoom, leadSheets, numbers, ads, creatives, payments, googleSpend, kit: email, dispatch: disp };
}
// One masterclass job at a time in this server: the pull after a class and the daily one never overlap
let afterRunning = null;
const DAILY_KEY = "masterclass_daily", HOUR = 3600_000;
/** Is the daily job due: 20 hours after the last good one, or 1 hour after one where a source failed. Pure, tested. */
export function dailyDue(last, now = Date.now()) {
  const at = Date.parse(last?.at || "");
  return !Number.isFinite(at) || now - at >= (last.ok ? 20 : 1) * HOUR;
}
/** The sources that failed in one run of the job (a source that is not connected is not a failure). */
export function failedParts(r) {
  const bad = Object.entries(r || {}).filter(([, v]) => v && typeof v === "object" && (v.error || (Array.isArray(v.accounts) && v.accounts.some(a => a.error)))).map(([k]) => k);
  if (r?.zoom?.errors?.length && !bad.includes("zoom")) bad.push("zoom");
  return bad;
}
/**
 * The daily job (Zoom masterclasses and the coming ones, lead sheets, Meta, payments, Google spend, Kit). It was only
 * scheduled on Vercel; on our own server nothing ran it, so the coming classes were not known either and the pull after
 * a class had nothing to wait for. Now the server's own sync runs it once a day.
 */
async function masterclassDaily({ force = false } = {}) {
  if (afterRunning) return { running: true };
  if (!force) {
    const row = await q1(`SELECT value FROM settings WHERE key = $1`, [DAILY_KEY]);
    if (!dailyDue(row ? (typeof row.value === "string" ? JSON.parse(row.value) : row.value) : null)) return { due: false };
    if (afterRunning) return { running: true };
  }
  afterRunning = (async () => {
    const out = await masterclassJob({ full: true });
    const failed = failedParts(out);
    await saveSetting(DAILY_KEY, { at: new Date().toISOString(), ok: !failed.length, failed });
    return out;
  })().finally(() => { afterRunning = null; });
  return afterRunning;
}
/**
 * Every hour (Sai 29 Dec "integrate the sheets as well, every one hour sync for everything"): the masterclass job without the
 * slow parts (ad pictures, Kit; they refresh once a day): Zoom masterclass runs, the lead sheets, Meta, Razorpay / Cashfree,
 * Google spend and the Daily Stats leads, then the numbers again. Read only everywhere. Never two jobs at once.
 */
const HOURLY_KEY = "masterclass_hourly";
export const hourlyDue = (lastIso, now = Date.now()) => { const at = Date.parse(lastIso || ""); return !Number.isFinite(at) || now - at >= 55 * 60_000; };
async function masterclassHourly() {
  if (afterRunning) return { running: true };
  const row = await q1(`SELECT value FROM settings WHERE key = $1`, [HOURLY_KEY]);
  const last = row ? (typeof row.value === "string" ? JSON.parse(row.value) : row.value) : null;
  if (!hourlyDue(last?.at)) return { due: false };
  afterRunning = (async () => {
    const out = await masterclassJob({ full: false });
    await saveSetting(HOURLY_KEY, { at: new Date().toISOString(), failed: failedParts(out) });
    return out;
  })().finally(() => { afterRunning = null; });
  return afterRunning;
}
async function masterclassAfter() {
  if (afterRunning) return { running: true };
  const due = await ceo.masterclassDueNow();
  if (!due) return { due: false };
  if (afterRunning) return { running: true };
  afterRunning = (async () => {
    await ceo.markAutoPull({ webinarId: String(due.webinar_id), kind: due.kind, start: new Date(due.start_time).toISOString() });
    return { due: { webinarId: String(due.webinar_id), kind: due.kind }, ...(await masterclassJob({ full: false })) };
  })().finally(() => { afterRunning = null; });
  return afterRunning;
}

// The hourly sync in production is Supabase pg_cron calling /api/cron/sync. A server started on a laptop
// (npm start) used to sync too, so two laptops + pg_cron ran it three times an hour against the same
// database. Now a local server only syncs on its own when LOCAL_SYNC=1 is set (e.g. a laptop-only database).
function scheduleSync() {
  if (process.env.LOCAL_SYNC !== "1") return;
  const minutes = Number(process.env.SYNC_INTERVAL_MINUTES || 60);
  if (!minutes) return;
  const tick = async () => {
    globalThis.__fgNextSyncAt = Date.now() + minutes * 60_000;
    try { await runSync("all", { scheduled: true }); } catch (e) { console.error("Scheduled sync failed:", e.message); }
    // Kit (email), read-only: each part refreshes about once a day; the rest of the time this does nothing
    if (kit.kitConfigured()) kit.syncKit().catch(e => console.error("Kit sync failed:", e.message));
    // a masterclass that just finished: its numbers now, not the next morning (Harsh 28 Dec); then the once-a-day job (Ganesh 29 Dec: retries a failed source after an hour)
    masterclassAfter().catch(e => console.error("After-masterclass pull failed:", e.message))
      .then(() => masterclassDaily()).catch(e => console.error("Daily masterclass job failed:", e.message))
      .then(() => masterclassHourly()).catch(e => console.error("Hourly sheets / spend / payments read failed:", e.message));
    // GoSurila: a fresh copy every 2 hours even when nobody opens the page (read only)
    if (gosurilaConfigured()) gosurilaNow().catch(() => {});
    // Flute dispatch (Sai 29 Dec "add cron for this as well", then "every one hour"): every hour, read only
    if (dispatch.dispatchConfigured()) dispatch.syncIfOlder(55).catch(e => console.error("Dispatch sync failed:", e.message));
  };
  globalThis.__fgNextSyncAt = Date.now() + 60_000;
  setTimeout(() => { tick(); setInterval(tick, minutes * 60_000); }, 60_000);
}

async function main() {
  await initDb();
  await ensureFirstAdmin();
  const port = Number(process.env.PORT || 3000);
  createApp().listen(port, () => console.log(`Flute Gandharvas CRM on http://localhost:${port}`));
  store.warmUp();
  setInterval(store.refreshIfNewDay, 60_000); // midnight (India): today's statuses are built before anyone asks
  scheduleSync();
  scheduleNudges();
  // GoSurila: fetch a first copy a few seconds after start (read-only, in memory); later copies refresh on use
  if (gosurilaConfigured()) setTimeout(() => gosurilaNow().catch(() => {}), 5000);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch(e => { console.error(e); process.exit(1); });
}
