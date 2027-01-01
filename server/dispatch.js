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

/** India or abroad: the Country field; with no country (1,328 orders on 29 Dec, mostly not shipped) the phone (+91 = India). */
export function marketOf(country, phone) {
  const c = String(country || "").trim();
  if (c) return /^(india|in|bharat)$/i.test(c) ? "india" : "intl";
  const p = String(phone || "").replace(/[^\d+]/g, "");
  return !p || p.startsWith("+91") || (!p.startsWith("+") && p.length === 10) ? "india" : "intl";
}

/** One opportunity -> one row (exported for the tests). */
export function orderRow(o, stageName, fieldName) {
  const cf = {};
  for (const f of o.customFields || []) { const n = fieldName.get(f.id); if (n) cf[n] = fieldVal(f); }
  const country = String(cf["Country"] || o.contact?.country || "").trim();
  return {
    id: o.id, stage: stageName.get(o.pipelineStageId) || "", country,
    market: marketOf(country, o.contact?.phone),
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
/** Flutes in one order: a Combo (straight + side) is 2 flutes, every other order 1 (Harsh: "units, not parcel count"). */
export const unitsOf = r => (/combo/i.test(String(r.flute_type || "")) ? 2 : 1);
const BANDS = [[0, 7], [8, 15], [16, 30], [31, null]];
const daysBetween = (a, b) => (a && b ? Math.round((Date.parse(b) - Date.parse(a)) / 864e5) : null);
/**
 * Which orders are behind each number (one rule for the page and for the list a number opens, so they always match):
 * shipped / delivered / onroad / returned / nodate / age:N / stage:<name> / vendor:<name>:<shipped|delivered|onroad|returned>.
 */
export function segTest(seg, { from, to, today }) {
  const inP = d => !!d && d >= from && d <= to;
  const T = {
    shipped: r => SHIPPED.has(r.stage) && inP(r.ship_date),
    delivered: r => r.stage === "Delivered" && inP(r.delivery_date),
    onroad: r => r.stage === "Shipped",
    returned: r => r.stage === "Returned" && inP(r.ship_date),
    // moved to Delivered with no delivery date typed: not in the deliveries (the date is unknown); the stage moved in the period
    nodate: r => r.stage === "Delivered" && !r.delivery_date && inP(r.stage_day),
    // Sai 29 Dec "the numbers do not make sense": what happened to the parcels SHIPPED in the dates (so a row adds up:
    // shipped = delivered + on the road + returned), and the older parcels still on the road (shipped outside the dates)
    sdel: r => r.stage === "Delivered" && inP(r.ship_date),
    sroad: r => r.stage === "Shipped" && inP(r.ship_date),
    oldroad: r => r.stage === "Shipped" && !inP(r.ship_date),
    // Kundan review 1 Jan F03 ("the cards say 1,692 delivered, the table 1,464"): the delivery cards count by DELIVERY date,
    // the Shipment split by SHIPPING date. A card = the ones also shipped in the dates (the split's) + the ones shipped before
    dship: r => r.stage === "Delivered" && inP(r.delivery_date) && inP(r.ship_date),
    dbefore: r => r.stage === "Delivered" && inP(r.delivery_date) && !inP(r.ship_date)
  };
  if (T[seg]) return T[seg];
  if (/^age:\d$/.test(seg)) {
    const [a, b] = BANDS[Number(seg.slice(4))] || [];
    if (a == null) return null;
    return r => { const d = daysBetween(r.ship_date, today); return r.stage === "Shipped" && d != null && d >= a && (b == null || d <= b); };
  }
  if (seg.startsWith("stage:")) { const st = seg.slice(6); return r => (r.stage || "") === st; }
  // Kundan review 1 Jan F22: a group's total on "Every stage now" (e.g. On the road, Stopped) opens its stages' orders
  if (seg.startsWith("stages:")) { const sts = new Set(seg.slice(7).split("|")); return r => sts.has(r.stage || ""); }
  const m = seg.match(/^vendor:(.*):(shipped|delivered|onroad|returned|sdel|sroad|oldroad)$/);
  if (m) { const t = T[m[2]]; return r => (r.vendor || "Not set") === m[1] && t(r); }
  return null;
}

/**
 * Harsh's dispatch page for a period (from..to by date) and market: flutes shipped (units; ship date in the period) and
 * their parcels, India and International deliveries (delivery date in the period), undelivered parcels now (stage
 * Shipped), the split, transit aging of what is still on the road, and each vendor's numbers. Plain functions (tested).
 */
export function dispatchReport(rows, { from, to, market = null, today = istDate(new Date()) } = {}) {
  const mk = market === "india" || market === "intl" ? market : null;
  const R = rows.filter(r => !mk || r.market === mk);
  const t = seg => segTest(seg, { from, to, today });
  const of = seg => R.filter(t(seg));
  const units = a => a.reduce((n, r) => n + unitsOf(r), 0);
  const shipped = of("shipped"), delivered = of("delivered"), onRoad = of("onroad");
  const split = ["india", "intl"].filter(m => !mk || m === mk).map(m => {
    const s = shipped.filter(r => r.market === m);
    const mm = a => a.filter(r => r.market === m).length;
    return { market: m, shipped: units(s), parcels: s.length, delivered: mm(of("sdel")), onRoad: mm(of("sroad")), returned: mm(of("returned")), olderOnRoad: mm(of("oldroad")) };
  });
  const aging = BANDS.map(([a, b], i) => ({ from: a, to: b, parcels: of("age:" + i).length }));
  const vendors = new Map();
  for (const r of R) {
    const v = r.vendor || "Not set";
    if (!vendors.has(v)) vendors.set(v, { vendor: v, shipped: 0, delivered: 0, onRoad: 0, returned: 0, olderOnRoad: 0, days: [] });
    const x = vendors.get(v);
    // the vendor row follows its parcels shipped in the dates: shipped = delivered + on the road + returned
    if (t("shipped")(r)) x.shipped++;
    if (t("sdel")(r)) { x.delivered++; const d = daysBetween(r.ship_date, r.delivery_date); if (d != null && d >= 0) x.days.push(d); }
    if (t("sroad")(r)) x.onRoad++;
    if (t("returned")(r)) x.returned++;
    if (t("oldroad")(r)) x.olderOnRoad++;
  }
  const med = a => { const s = [...a].sort((p, q2) => p - q2); return s.length ? s[Math.floor((s.length - 1) / 2)] : null; };
  const stages = {}; for (const r of R) stages[r.stage] = (stages[r.stage] || 0) + 1;
  return {
    from, to, market: mk, shipped: units(shipped), shippedParcels: shipped.length, combos: shipped.filter(r => unitsOf(r) === 2).length,
    deliveredIndia: delivered.filter(r => r.market === "india").length, deliveredIntl: delivered.filter(r => r.market === "intl").length,
    deliveredShippedBefore: { india: of("dbefore").filter(r => r.market === "india").length, intl: of("dbefore").filter(r => r.market === "intl").length },
    deliveredNoDate: of("nodate").length, undelivered: onRoad.length, split, aging, noShipDate: onRoad.filter(r => !r.ship_date).length,
    vendors: [...vendors.values()].filter(v => v.shipped || v.olderOnRoad).map(({ days: d, ...v }) => ({ ...v, medianDays: med(d) })).sort((a, b) => b.shipped - a.shipped),
    stages, deliveryDays: med(delivered.map(r => daysBetween(r.ship_date, r.delivery_date)).filter(d => d != null && d >= 0))
  };
}

const ROW_SQL = `SELECT id, stage, country, vendor, courier, tracking, flute_type, name, email, phone, city, ship_date::text AS ship_date, delivery_date::text AS delivery_date,
  order_date::text AS order_date, to_char(stage_changed_at AT TIME ZONE 'Asia/Kolkata', 'YYYY-MM-DD') AS stage_day FROM dispatch_orders`;

/** The page's numbers from the saved copy. */
export async function ceoDispatch({ from, to, market = null } = {}) {
  await ensureDispatchTables();
  const st = await q1(`SELECT synced_at, rows, error FROM dispatch_state WHERE id = 1`);
  const rows = (await q(ROW_SQL)).map(r => ({ ...r, market: marketOf(r.country, r.phone) }));
  return { connected: dispatchConfigured(), syncedAt: st?.synced_at || null, error: st?.error || null, total: rows.length, ...dispatchReport(rows, { from, to, market }) };
}

/** The orders behind a dispatch number (each name opens the person's journey). */
export async function dispatchPeople({ from, to, market = null, seg, today = istDate(new Date()) }) {
  await ensureDispatchTables();
  const test = segTest(String(seg || ""), { from, to, today });
  if (!test) throw Object.assign(new Error("Unknown group"), { status: 400 });
  const mk = market === "india" || market === "intl" ? market : null;
  const rows = (await q(ROW_SQL)).map(r => ({ ...r, market: marketOf(r.country, r.phone) }));
  return rows.filter(r => (!mk || r.market === mk) && test(r)).sort((a, b) => String(b.ship_date || b.order_date || "").localeCompare(String(a.ship_date || a.order_date || "")))
    .map(r => ({ name: r.name, email: r.email, phone: r.phone, flute: r.flute_type, flutes: unitsOf(r), stage: r.stage, vendor: r.vendor, courier: r.courier, tracking: r.tracking,
      ordered: r.order_date, shipped: r.ship_date, delivered: r.delivery_date, days: r.stage === "Shipped" || r.stage === "Delivered" ? daysBetween(r.ship_date, r.delivery_date || today) : null, city: r.city }));
}
