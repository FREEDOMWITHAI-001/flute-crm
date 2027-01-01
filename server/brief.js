// Implementation brief (Kundan review 1 Jan F35, Harsh's fifteenth section; F25 "is this live?"): when each source was
// last read, from the state every sync already saves. READ ONLY: nothing is fetched from outside and nothing is written
// (no "CREATE TABLE IF NOT EXISTS" either: a table that is not there yet means "never read", not an error).
import { q, q1 } from "./db.js";
import { syncSources } from "./store.js";
import { ceoSettings } from "./ceo.js";
import { metaConfigured } from "./meta.js";
import { sheetsConfigured } from "./sheets.js";
import { razorpayConfigured, cashfreeConfigured } from "./payments.js";
import { gosurilaConfigured } from "./gosurila.js";
import { dispatchConfigured } from "./dispatch.js";
import { kitConfigured } from "./kit.js";
import { configured as waConfigured } from "./whatsapp.js";

/** The lead sheet tabs the masterclass job reads every hour (index.js masterclassJob); the others were read once. */
export const HOURLY_SHEET_KEYS = ["lead-indian", "lead-intl", "suy-intl", "lead-l1", "lead-l1-intl", "lead-l1-free"];
/** F25: a source older than this shows a red dot ("more than a day stale"). */
export const STALE_HOURS = 24;
const iso = v => (v ? new Date(v).toISOString() : null);
const short = e => (e ? String(e).slice(0, 160) : null);

/**
 * One source's freshness: { at, hours, stale }. at = ISO time of the last good read (null = never read); hours = how old
 * it is (1 decimal); stale = older than staleHours, or never read. Pure (tested).
 */
export function freshness(at, now = Date.now(), staleHours = STALE_HOURS) {
  const t = Date.parse(at || "");
  if (!Number.isFinite(t)) return { at: null, hours: null, stale: true };
  const hours = Math.max(0, Math.round(((now - t) / 3600_000) * 10) / 10);
  return { at: new Date(t).toISOString(), hours, stale: hours > staleHours };
}

const tryQ = (sql, args) => q(sql, args).catch(() => []);
const tryQ1 = (sql, args) => q1(sql, args).catch(() => null);
const parse = v => (typeof v === "string" ? JSON.parse(v) : v);

/**
 * Every source the CRM reads, with its last good read and last error (Kundan review F35 "data & source map ... and when
 * it last ran"). Each part is read from its own state table; a missing table or row = never read.
 */
export async function briefSources(now = Date.now()) {
  const [zoomTm, mcRun, sheetRows, metaRows, google, stats, payRows, gs, disp, kitRow, waRow, jobs, settings] = await Promise.all([
    syncSources().catch(() => []),
    tryQ1(`SELECT max(synced_at) AS at FROM mc_webinars WHERE error IS NULL`),
    tryQ(`SELECT key, label, rows, synced_at, error FROM mc_sheet_state ORDER BY label`),
    tryQ(`SELECT account_id, name, market, synced_at, synced_to::text AS synced_to, error FROM mc_meta_accounts ORDER BY name`),
    tryQ(`SELECT tab, market, synced_at, last_day::text AS last_day, error FROM mc_google_state ORDER BY tab`),
    tryQ(`SELECT tab, market, read_at, last_day::text AS last_day, error FROM mc_daily_stats_state ORDER BY tab`),
    tryQ(`SELECT gateway, synced_at, error FROM pay_state`),
    tryQ1(`SELECT at, error FROM gosurila_cache WHERE id = 1`),
    tryQ1(`SELECT synced_at, rows, error FROM dispatch_state WHERE id = 1`),
    tryQ(`SELECT key, done_at, error FROM kit_state`),
    tryQ1(`SELECT max(received_at) AS at FROM wa_webhook_events`),
    tryQ(`SELECT key, value FROM settings WHERE key IN ('masterclass_hourly', 'masterclass_daily', 'ceo_autopull', 'tagmango_last_full')`),
    ceoSettings().catch(() => null)
  ]);
  const job = k => { const r = jobs.find(x => x.key === k); const v = r ? parse(r.value) : null; return v ? { ...freshness(v.at, now), failed: v.failed || [] } : freshness(null, now); };
  const zoom = zoomTm.filter(s => s.id !== "tagmango").map(s => ({ name: s.name, connected: s.connected, status: s.status, ...freshness(s.lastSyncIso, now), error: short(s.errorMsg) }));
  const tm = zoomTm.find(s => s.id === "tagmango");
  const pays = new Map(payRows.map(r => [r.gateway, r]));
  // Kit reads in parts (one kit_state row each): the newest part is the last read, any part's error is shown
  const kitAt = kitRow.map(r => iso(r.done_at)).filter(Boolean).sort().at(-1) || null, kitErr = kitRow.filter(r => r.error).map(r => `${r.key}: ${r.error}`).join("; ");
  // Meta: an account that failed still gets synced_at, so the good read is the newest account without an error
  const metaGood = metaRows.filter(r => r.market && !r.error).map(r => iso(r.synced_at)).sort().at(-1) || null;
  return {
    now: new Date(now).toISOString(), staleHours: STALE_HOURS,
    jobs: { everyHour: job("masterclass_hourly"), daily: job("masterclass_daily"), afterClass: job("ceo_autopull"), tagmangoFull: job("tagmango_last_full") },
    // the settings the definitions name (Admin & permissions can change them), so the page always says the current values
    settings: settings ? { valuePerSale: settings.valuePerSale, showcasePattern: settings.showcasePattern, seedMinMinutes: settings.seedMinMinutes,
      seedDays: settings.seedDays, classMinutes: settings.classMinutes, creativeSet: !!settings.creativeUrl } : null,
    sources: {
      zoom,
      tagmango: tm ? { connected: tm.connected, ...freshness(tm.lastSyncIso, now), error: short(tm.errorMsg) } : { connected: false, ...freshness(null, now), error: null },
      masterclassZoom: { connected: zoom.some(z => z.connected), ...freshness(iso(mcRun?.at), now) },
      leadSheets: { connected: sheetsConfigured(), tabs: sheetRows.map(r => ({ name: r.label || r.key, rows: r.rows, byJob: HOURLY_SHEET_KEYS.includes(r.key), ...freshness(iso(r.synced_at), now), error: short(r.error) })) },
      meta: { connected: metaConfigured(), ...freshness(metaGood, now), accounts: metaRows.filter(r => r.market || r.error).map(r => ({ name: r.name || r.account_id, market: r.market, upTo: r.synced_to, error: short(r.error) })) },
      googleSpend: { connected: sheetsConfigured(), tabs: google.map(r => ({ name: r.tab, market: r.market, upTo: r.last_day, ...freshness(iso(r.synced_at), now), error: short(r.error) })) },
      dailyStats: { connected: sheetsConfigured(), tabs: stats.map(r => ({ name: r.tab, market: r.market, upTo: r.last_day, ...freshness(iso(r.read_at), now), error: short(r.error) })) },
      razorpay: { connected: razorpayConfigured(), ...freshness(iso(pays.get("razorpay")?.synced_at), now), error: short(pays.get("razorpay")?.error) },
      cashfree: { connected: cashfreeConfigured(), ...freshness(iso(pays.get("cashfree")?.synced_at), now), error: short(pays.get("cashfree")?.error) },
      gosurila: { connected: gosurilaConfigured(), ...freshness(iso(gs?.at), now), error: short(gs?.error) },
      dispatch: { connected: dispatchConfigured(), rows: disp?.rows ?? null, ...freshness(iso(disp?.synced_at), now), error: short(disp?.error) },
      kit: { connected: kitConfigured(), ...freshness(kitAt, now), error: short(kitErr) },
      whatsapp: { connected: waConfigured(), ...freshness(iso(waRow?.at), now) }
    }
  };
}
