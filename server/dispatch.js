// Flute dispatch (Sai 29 Dec, Harsh's "Flute dispatch & vendor tracking" page). READ ONLY on FWAI CRM (GoHighLevel):
// the "Flute Delivery" pipeline the vendor dashboard works in (stages Awaiting Address, Confirm Orders, Vendor Verified,
// Shipped, Delivered, Returned, Refunded ...). Each order's shipping date, delivery date, tracking ID, courier, suggested
// vendor, country and flute type are copied into dispatch_orders once a day (and when an Admin taps Sync); this file only
// sends GET requests. One order = one flute unit (the pipeline has one opportunity per flute).
import { q, q1, db, insertMany } from "./db.js";
import { addDays, istDate } from "./time.js";

const BASE = "https://services.leadconnectorhq.com";
export const dispatchConfigured = () => !!(process.env.DISPATCH_GHL_API_KEY && process.env.DISPATCH_GHL_LOCATION_ID && process.env.DISPATCH_GHL_PIPELINE_ID);
const headers = () => ({ Authorization: `Bearer ${process.env.DISPATCH_GHL_API_KEY}`, Version: "2021-07-28", Accept: "application/json" });

let ready = null;
export function ensureDispatchTables() {
  ready ||= (async () => {
    await q(`CREATE TABLE IF NOT EXISTS dispatch_orders (id TEXT PRIMARY KEY, stage TEXT, market TEXT, country TEXT, flute_type TEXT, vendor TEXT,
      courier TEXT, tracking TEXT, order_date DATE, ship_date DATE, delivery_date DATE, created_at TIMESTAMPTZ, stage_changed_at TIMESTAMPTZ,
      name TEXT, email TEXT, phone TEXT, city TEXT, state TEXT, synced_at TIMESTAMPTZ)`);
    await q(`CREATE TABLE IF NOT EXISTS dispatch_state (id INTEGER PRIMARY KEY, synced_at TIMESTAMPTZ, rows INTEGER, error TEXT)`);
    await q(`ALTER TABLE dispatch_orders ENABLE ROW LEVEL SECURITY`).catch(() => {});
    await q(`ALTER TABLE dispatch_state ENABLE ROW LEVEL SECURITY`).catch(() => {});
  })().catch(e => { ready = null; throw e; });
  return ready;
}

async function get(path, fetchImpl = fetch) {
  for (let i = 0; i < 4; i++) {
    const r = await fetchImpl(BASE + path, { method: "GET", headers: headers(), signal: AbortSignal.timeout(30000) });
    if (r.status === 429 || r.status >= 500) { await new Promise(res => setTimeout(res, 1500 * (i + 1))); continue; }
    if (!r.ok) throw new Error(`FWAI CRM said ${r.status}`);
    return r.json();
  }
  throw new Error("FWAI CRM did not answer");
}

/** A custom field's value whatever shape GoHighLevel sends it in; dates as YYYY-MM-DD (IST). */
const fieldVal = f => f?.fieldValueString ?? f?.fieldValueDate ?? f?.fieldValue ?? f?.value ?? null;
export function toDay(v) {
  if (v == null || v === "") return null;
  if (typeof v === "number" || /^\d{10,13}$/.test(String(v))) { const n = Number(v); return istDate(new Date(n < 1e12 ? n * 1000 : n)); }
  const s = String(v).trim();
  if (/^\d{4}-\d{2}-\d{2}/.test(s)) return s.length > 10 ? istDate(new Date(s)) : s;
  const m = s.match(/^(\d{1,2})[/-](\d{1,2})[/-](\d{4})$/); // 27/12/2026 (day first, as the team types it)
  if (m) return `${m[3]}-${m[2].padStart(2, "0")}-${m[1].padStart(2, "0")}`;
  const t = Date.parse(s);
  return Number.isFinite(t) ? istDate(new Date(t)) : null;
}

/** One opportunity -> one row (exported for the tests). */
export function orderRow(o, stageName, fieldName) {
  const cf = {};
  for (const f of o.customFields || []) { const n = fieldName.get(f.id); if (n) cf[n] = fieldVal(f); }
  const country = String(cf["Country"] || o.contact?.country || "").trim();
  return {
    id: o.id, stage: stageName.get(o.pipelineStageId) || "", country,
    market: !country || /^(india|in|bharat)$/i.test(country) ? "india" : "intl",
    flute_type: cf["Flute Type"] || "", vendor: cf["Suggested Vendor"] || "", courier: cf["Shipping Company"] || "", tracking: cf["Tracking ID"] || "",
    order_date: toDay(cf["Order Date"]) || toDay(o.createdAt), ship_date: toDay(cf["Shipping Date"]), delivery_date: toDay(cf["Delivery Date"]),
    created_at: o.createdAt || null, stage_changed_at: o.lastStageChangeAt || null,
    name: o.contact?.name || o.name || "", email: o.contact?.email || "", phone: o.contact?.phone || "", city: cf["City"] || "", state: cf["State"] || ""
  };
}

let syncing = null;
/** Copy the pipeline (read only). */
export function syncDispatch({ fetchImpl = fetch } = {}) {
  if (!dispatchConfigured()) return Promise.resolve({ skipped: "not connected" });
  syncing ||= (async () => {
    await ensureDispatchTables();
    const loc = process.env.DISPATCH_GHL_LOCATION_ID, pid = process.env.DISPATCH_GHL_PIPELINE_ID;
    try {
      const pl = await get(`/opportunities/pipelines?locationId=${loc}`, fetchImpl);
      const p = (pl.pipelines || []).find(x => x.id === pid);
      const stageName = new Map((p?.stages || []).map(s => [s.id, s.name]));
      const cfs = await get(`/locations/${loc}/customFields?model=opportunity`, fetchImpl);
      const fieldName = new Map((cfs.customFields || []).map(f => [f.id, f.name]));
      const rows = [];
      // page numbers stop at 100 (10,000 orders; 13,217 on 29 Dec): follow the cursor GoHighLevel sends (startAfter / startAfterId)
      let cursor = "";
      for (let i = 0; i < 400; i++) {
        const r = await get(`/opportunities/search?location_id=${loc}&pipeline_id=${pid}&limit=100${cursor}`, fetchImpl);
        const o = r.opportunities || [];
        rows.push(...o.map(x => orderRow(x, stageName, fieldName)));
        const m = r.meta || {};
        if (o.length < 100 || m.startAfter == null || m.startAfterId == null) break;
        cursor = `&startAfter=${encodeURIComponent(m.startAfter)}&startAfterId=${encodeURIComponent(m.startAfterId)}`;
      }
      const at = new Date().toISOString();
      const cols = ["id", "stage", "market", "country", "flute_type", "vendor", "courier", "tracking", "order_date", "ship_date", "delivery_date", "created_at", "stage_changed_at", "name", "email", "phone", "city", "state", "synced_at"];
      const seen = new Set(), uniq = rows.filter(x => x.id && !seen.has(x.id) && seen.add(x.id));
      await db().tx(async t => {
        await t.query(`DELETE FROM dispatch_orders`);
        await insertMany(t, "dispatch_orders", cols, uniq.map(x => cols.map(c => (c === "synced_at" ? at : x[c] ?? null))));
      });
      await q(`INSERT INTO dispatch_state (id, synced_at, rows, error) VALUES (1, $1, $2, NULL) ON CONFLICT (id) DO UPDATE SET synced_at = $1, rows = $2, error = NULL`, [at, uniq.length]);
      return { rows: uniq.length };
    } catch (e) {
      await q(`INSERT INTO dispatch_state (id, error) VALUES (1, $1) ON CONFLICT (id) DO UPDATE SET error = $1`, [String(e.message || e).slice(0, 300)]).catch(() => {});
      throw e;
    }
  })().finally(() => { syncing = null; });
  return syncing;
}

/** Sync when the last good copy is older than this many minutes (the hourly tick calls it). */
export async function syncIfOlder(minutes = 180) {
  await ensureDispatchTables();
  const st = await q1(`SELECT synced_at FROM dispatch_state WHERE id = 1`);
  if (st?.synced_at && Date.now() - Date.parse(st.synced_at) < minutes * 60000) return { fresh: true };
  return syncDispatch();
}

const SHIPPED = new Set(["Shipped", "Delivered", "Returned"]); // stages that mean the flute left the vendor
/**
 * Harsh's dispatch page for a period (from..to by date) and market: flutes shipped (ship date in the period), India and
 * International deliveries (delivery date in the period), undelivered parcels now (stage Shipped), the split, transit
 * aging of what is still on the road, and each vendor's numbers. Plain functions over the rows (tested).
 */
export function dispatchReport(rows, { from, to, market = null, today = istDate(new Date()) } = {}) {
  const mk = market === "india" || market === "intl" ? market : null;
  const R = rows.filter(r => !mk || r.market === mk);
  const inP = d => d && d >= from && d <= to;
  const shipped = R.filter(r => SHIPPED.has(r.stage) && inP(r.ship_date));
  const delivered = R.filter(r => r.stage === "Delivered" && inP(r.delivery_date));
  const onRoad = R.filter(r => r.stage === "Shipped");
  const days = (a, b) => (a && b ? Math.round((Date.parse(b) - Date.parse(a)) / 864e5) : null);
  const split = ["india", "intl"].filter(m => !mk || m === mk).map(m => ({ market: m, shipped: shipped.filter(r => r.market === m).length, delivered: delivered.filter(r => r.market === m).length, outstanding: onRoad.filter(r => r.market === m).length }));
  const aging = [[0, 7], [8, 15], [16, 30], [31, null]].map(([a, b]) => { const x = onRoad.filter(r => { const d = days(r.ship_date, today); return d != null && d >= a && (b == null || d <= b); }); return { from: a, to: b, parcels: x.length }; });
  const noDate = onRoad.filter(r => !r.ship_date).length;
  const vendors = new Map();
  for (const r of R) {
    const v = r.vendor || "Not set";
    if (!vendors.has(v)) vendors.set(v, { vendor: v, shipped: 0, delivered: 0, onRoad: 0, returned: 0, days: [] });
    const x = vendors.get(v);
    if (SHIPPED.has(r.stage) && inP(r.ship_date)) x.shipped++;
    if (r.stage === "Delivered" && inP(r.delivery_date)) { x.delivered++; const d = days(r.ship_date, r.delivery_date); if (d != null && d >= 0) x.days.push(d); }
    if (r.stage === "Shipped") x.onRoad++;
    if (r.stage === "Returned" && inP(r.ship_date)) x.returned++;
  }
  const med = a => { const s = [...a].sort((p, q2) => p - q2); return s.length ? s[Math.floor((s.length - 1) / 2)] : null; };
  const stages = {}; for (const r of R) stages[r.stage] = (stages[r.stage] || 0) + 1;
  return {
    from, to, market: mk, shipped: shipped.length, deliveredIndia: delivered.filter(r => r.market === "india").length, deliveredIntl: delivered.filter(r => r.market === "intl").length,
    undelivered: onRoad.length, split, aging, noShipDate: noDate,
    vendors: [...vendors.values()].filter(v => v.shipped || v.delivered || v.onRoad).map(({ days: d, ...v }) => ({ ...v, medianDays: med(d) })).sort((a, b) => b.shipped - a.shipped),
    stages, deliveryDays: med(delivered.map(r => days(r.ship_date, r.delivery_date)).filter(d => d != null && d >= 0))
  };
}

/** The page's numbers from the saved copy. */
export async function ceoDispatch({ from, to, market = null } = {}) {
  await ensureDispatchTables();
  const st = await q1(`SELECT synced_at, rows, error FROM dispatch_state WHERE id = 1`);
  const rows = (await q(`SELECT id, stage, market, vendor, ship_date::text AS ship_date, delivery_date::text AS delivery_date FROM dispatch_orders`));
  return { connected: dispatchConfigured(), syncedAt: st?.synced_at || null, error: st?.error || null, total: rows.length, ...dispatchReport(rows, { from, to, market }) };
}

/** The people behind a dispatch number (Admins): seg shipped / delivered / onroad / age:N / vendor:<name>. */
export async function dispatchPeople({ from, to, market = null, seg, today = istDate(new Date()) }) {
  await ensureDispatchTables();
  const rows = await q(`SELECT id, stage, market, vendor, courier, tracking, flute_type, name, email, phone, city, ship_date::text AS ship_date, delivery_date::text AS delivery_date FROM dispatch_orders`);
  const mk = market === "india" || market === "intl" ? market : null;
  const inP = d => d && d >= from && d <= to;
  const days = (a, b) => (a && b ? Math.round((Date.parse(b) - Date.parse(a)) / 864e5) : null);
  const bands = [[0, 7], [8, 15], [16, 30], [31, null]];
  let test;
  if (seg === "shipped") test = r => SHIPPED.has(r.stage) && inP(r.ship_date);
  else if (seg === "delivered") test = r => r.stage === "Delivered" && inP(r.delivery_date);
  else if (seg === "onroad") test = r => r.stage === "Shipped";
  else if (/^age:\d$/.test(seg)) { const [a, b] = bands[Number(seg.slice(4))]; test = r => { const d = days(r.ship_date, today); return r.stage === "Shipped" && d != null && d >= a && (b == null || d <= b); }; }
  else if (seg.startsWith("vendor:")) { const v = seg.slice(7); test = r => (r.vendor || "Not set") === v && ((SHIPPED.has(r.stage) && inP(r.ship_date)) || r.stage === "Shipped"); }
  else throw Object.assign(new Error("Unknown group"), { status: 400 });
  return rows.filter(r => (!mk || r.market === mk) && test(r)).sort((a, b) => String(b.ship_date || "").localeCompare(String(a.ship_date || "")))
    .map(r => ({ name: r.name, email: r.email, phone: r.phone, stage: r.stage, vendor: r.vendor, courier: r.courier, tracking: r.tracking, shipped: r.ship_date, delivered: r.delivery_date, days: days(r.ship_date, r.delivery_date || today), city: r.city }));
}
