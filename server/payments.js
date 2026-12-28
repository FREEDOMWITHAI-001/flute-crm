// Payment gateways, READ ONLY (Sai 22 Dec: "connect the payment platform so that we can showcase ROAS in the masterclass
// section"). Razorpay and Cashfree take the money for people who pay outside TagMango: the sales sheet lists them with a
// RAZOR / DIRECT coupon at Rs 0 (so the 21 Dec Silver-buyer rule leaves them out of Bought). The gateways give the real
// amount. Nothing is ever created or changed there: Razorpay is read with GET; Cashfree's reconciliation list is a POST
// that only searches (Cashfree has no GET that lists every payment).
import { q, db } from "./db.js";
import { fixEmailTypos, phoneKey } from "./match.js";
import { addDays, istDate } from "./time.js";
import { adWindows, ensureMetaTables } from "./meta.js";
import { PAID_DAYS, channelOf, paidOutsideRow } from "./masterclass.js";
import { googleSpendOf, googleSpendStatus } from "./googlespend.js";

export const PAY_SINCE = "2026-09-01"; // the masterclasses we hold start 27 Sep
// Sales in dollars / euros (International) are turned into rupees at one fixed rate each (Sai 22 Dec: 85 for now; his
// question on the rate is open). Shown in the note next to ROAS.
export const USD_INR = 85, EUR_INR = 90;
export const toInr = (amount, currency) => { const n = Number(amount); if (!Number.isFinite(n)) return null; const c = String(currency || "INR").toUpperCase();
  return c === "INR" ? n : c === "USD" ? n * USD_INR : c === "EUR" ? n * EUR_INR : null; };

export const razorpayConfigured = (env = process.env) => !!(env.RAZORPAY_KEY_ID && env.RAZORPAY_KEY_SECRET);
export const cashfreeConfigured = (env = process.env) => !!(env.CASHFREE_APP_ID && env.CASHFREE_SECRET_KEY);
export const paymentsConfigured = (env = process.env) => razorpayConfigured(env) || cashfreeConfigured(env);

let ready = null;
/** The two tables, made on first use (like Meta's: not a numbered migration). */
export function ensurePayTables() {
  ready ||= (async () => {
    await q(`CREATE TABLE IF NOT EXISTS pay_payments (
      gateway TEXT NOT NULL, payment_id TEXT NOT NULL, paid_at TIMESTAMPTZ, amount NUMERIC, currency TEXT, email TEXT, phone TEXT,
      status TEXT, order_id TEXT, description TEXT, notes JSONB, synced_at TIMESTAMPTZ, PRIMARY KEY (gateway, payment_id))`);
    await q(`CREATE INDEX IF NOT EXISTS pay_payments_email ON pay_payments(lower(email))`);
    await q(`CREATE TABLE IF NOT EXISTS pay_state (gateway TEXT PRIMARY KEY, synced_at TIMESTAMPTZ, synced_to DATE, rows INTEGER, error TEXT)`);
    // Refunds (audit 22 Dec): a refund made weeks after the payment is outside the payments' 3-day re-read, so refunds are
    // read on their own (dated by when the refund was made) and kept here; a part refund lowers the money, a full one ends it
    await q(`ALTER TABLE pay_payments ADD COLUMN IF NOT EXISTS amount_refunded NUMERIC NOT NULL DEFAULT 0`);
    await q(`CREATE TABLE IF NOT EXISTS pay_refunds (gateway TEXT NOT NULL, refund_id TEXT NOT NULL, payment_id TEXT NOT NULL, amount NUMERIC,
      created_at TIMESTAMPTZ, synced_at TIMESTAMPTZ, PRIMARY KEY (gateway, refund_id))`);
    await q(`ALTER TABLE pay_refunds ENABLE ROW LEVEL SECURITY`).catch(() => {});
    await q(`ALTER TABLE pay_payments ENABLE ROW LEVEL SECURITY`).catch(() => {});
    await q(`ALTER TABLE pay_state ENABLE ROW LEVEL SECURITY`).catch(() => {});
  })().catch(e => { ready = null; throw e; });
  return ready;
}

const istMidnight = d => Date.parse(`${d}T00:00:00+05:30`);

// ---------------------------------------------------------------- Razorpay: GET /v1/payments, 100 a page
/** Every captured (or later refunded) payment from..to (IST days). Failed / created ones are not money and are skipped. */
export async function fetchRazorpay({ from, to, env = process.env, fetchImpl = fetch }) {
  const auth = "Basic " + Buffer.from(`${env.RAZORPAY_KEY_ID}:${env.RAZORPAY_KEY_SECRET}`).toString("base64");
  const fromS = Math.floor(istMidnight(from) / 1000), toS = Math.floor(istMidnight(addDays(to, 1)) / 1000) - 1;
  const out = [];
  for (let skip = 0; skip < 200_000; skip += 100) {
    const u = new URL("https://api.razorpay.com/v1/payments");
    for (const [k, v] of Object.entries({ from: fromS, to: toS, count: 100, skip })) u.searchParams.set(k, v);
    const r = await fetchImpl(u, { method: "GET", headers: { authorization: auth }, signal: AbortSignal.timeout(60_000) });
    const j = await r.json().catch(() => ({}));
    if (j.error || r.status >= 400) throw new Error(`Razorpay: ${(j.error && j.error.description) || "error"} (${r.status})`);
    const items = j.items || [];
    for (const p of items) {
      if (p.status !== "captured" && p.status !== "refunded") continue;
      const refunded = p.status === "refunded" || Number(p.amount_refunded || 0) >= Number(p.amount || 0) && Number(p.amount_refunded || 0) > 0;
      const notes = p.notes && typeof p.notes === "object" && !Array.isArray(p.notes) ? p.notes : {};
      out.push({ gateway: "razorpay", payment_id: p.id, paid_at: new Date(Number(p.created_at) * 1000).toISOString(), amount: Number(p.amount || 0) / 100,
        currency: p.currency || "INR", email: p.email || notes.email || "", phone: p.contact || notes.phone || "", status: refunded ? "refunded" : "captured",
        order_id: p.order_id || null, description: p.description || "", notes, amount_refunded: Number(p.amount_refunded || 0) / 100 });
    }
    if (items.length < 100) break;
  }
  return out;
}

/** Every Razorpay refund made from..to (IST days, by when the refund was made), GET /v1/refunds, 100 a page. Failed ones skipped. */
export async function fetchRazorpayRefunds({ from, to, env = process.env, fetchImpl = fetch }) {
  const auth = "Basic " + Buffer.from(`${env.RAZORPAY_KEY_ID}:${env.RAZORPAY_KEY_SECRET}`).toString("base64");
  const fromS = Math.floor(istMidnight(from) / 1000), toS = Math.floor(istMidnight(addDays(to, 1)) / 1000) - 1;
  const out = [];
  for (let skip = 0; skip < 200_000; skip += 100) {
    const u = new URL("https://api.razorpay.com/v1/refunds");
    for (const [k, v] of Object.entries({ from: fromS, to: toS, count: 100, skip })) u.searchParams.set(k, v);
    const r = await fetchImpl(u, { method: "GET", headers: { authorization: auth }, signal: AbortSignal.timeout(60_000) });
    const j = await r.json().catch(() => ({}));
    if (j.error || r.status >= 400) throw new Error(`Razorpay refunds: ${(j.error && j.error.description) || "error"} (${r.status})`);
    const items = j.items || [];
    for (const x of items) if (x.payment_id && x.status !== "failed") out.push({ gateway: "razorpay", refund_id: x.id, payment_id: x.payment_id, amount: Number(x.amount || 0) / 100, created_at: new Date(Number(x.created_at) * 1000).toISOString() });
    if (items.length < 100) break;
  }
  return out;
}

// ---------------------------------------------------------------- Cashfree: PG reconciliation (POST /pg/recon, search only)
// Cashfree (API version 2023-08-01) has no list-all-payments GET: GET /pg/orders/{id}/payments needs an order ID first.
// Its "PG reconciliation" list gives every payment, refund and settlement in a date range (at most 30 days a request),
// with the customer's email and phone. A search, nothing is created or changed.
const CF_VERSION = "2023-08-01";
export async function fetchCashfree({ from, to, env = process.env, fetchImpl = fetch }) {
  const base = /^sandbox$/i.test(env.CASHFREE_ENV || "") ? "https://sandbox.cashfree.com" : "https://api.cashfree.com";
  const headers = { "x-client-id": env.CASHFREE_APP_ID, "x-client-secret": env.CASHFREE_SECRET_KEY, "x-api-version": CF_VERSION, "content-type": "application/json" };
  const pays = [], refunds = [];
  for (let s = from; s <= to; s = addDays(s, 30)) {
    const e = [addDays(s, 29), to].sort()[0];
    let cursor = null;
    for (let page = 0; page < 500; page++) {
      const body = { pagination: { limit: 100, ...(cursor ? { cursor } : {}) }, filters: { start_date: `${s}T00:00:00+05:30`, end_date: `${e}T23:59:59+05:30` } };
      const r = await fetchImpl(new URL(`${base}/pg/recon`), { method: "POST", headers, body: JSON.stringify(body), signal: AbortSignal.timeout(60_000) });
      const j = await r.json().catch(() => ({}));
      if (r.status >= 400) throw new Error(`Cashfree: ${j.message || "error"} (${r.status})`);
      for (const x of j.data || []) {
        if (x.event_type === "PAYMENT" && x.event_status === "SUCCESS") pays.push({ gateway: "cashfree", payment_id: String(x.cf_payment_id || x.event_id), paid_at: x.event_time ? new Date(x.event_time).toISOString() : null,
          amount: Number(x.event_amount || 0), currency: x.event_currency || "INR", email: x.customer_email || "", phone: x.customer_phone || "", status: "captured",
          order_id: x.order_id || null, description: x.remarks || "", notes: { payment_group: x.payment_group || null, name: x.customer_name || null } });
        else if (x.event_type === "REFUND" && x.event_status === "SUCCESS" && x.cf_payment_id) refunds.push({ gateway: "cashfree", refund_id: String(x.event_id || x.cf_refund_id || `${x.cf_payment_id}:${x.event_time}`),
          payment_id: String(x.cf_payment_id), amount: Number(x.event_amount || 0), created_at: x.event_time ? new Date(x.event_time).toISOString() : null });
      }
      cursor = j.cursor || null;
      if (!cursor || !(j.data || []).length) break;
    }
  }
  return { pays, refunds };
}

async function save(rows) {
  if (!rows.length) return;
  await db().tx(async t => {
    for (const p of rows) await t.query(`INSERT INTO pay_payments (gateway, payment_id, paid_at, amount, currency, email, phone, status, order_id, description, notes, amount_refunded, synced_at)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,now()) ON CONFLICT (gateway, payment_id) DO UPDATE SET paid_at = $3, amount = $4, currency = $5, email = $6, phone = $7,
      status = CASE WHEN pay_payments.status = 'refunded' THEN 'refunded' ELSE $8 END, order_id = $9, description = $10, notes = $11,
      amount_refunded = GREATEST(pay_payments.amount_refunded, $12), synced_at = now()`,
      [p.gateway, p.payment_id, p.paid_at, p.amount, p.currency, p.email, p.phone, p.status, p.order_id, p.description, JSON.stringify(p.notes || {}), Number(p.amount_refunded || 0)]);
  });
}

/** Save refunds (each once, by its id); then each payment's refunded total, and a payment refunded in full is 'refunded'. */
async function saveRefunds(gateway, refunds) {
  await db().tx(async t => {
    for (const r of refunds) await t.query(`INSERT INTO pay_refunds (gateway, refund_id, payment_id, amount, created_at, synced_at) VALUES ($1,$2,$3,$4,$5,now())
      ON CONFLICT (gateway, refund_id) DO UPDATE SET payment_id = $3, amount = $4, created_at = $5, synced_at = now()`, [r.gateway, r.refund_id, r.payment_id, r.amount, r.created_at]);
    await t.query(`UPDATE pay_payments p SET amount_refunded = GREATEST(p.amount_refunded, r.total) FROM (SELECT payment_id, sum(amount) AS total FROM pay_refunds WHERE gateway = $1 GROUP BY 1) r
      WHERE p.gateway = $1 AND p.payment_id = r.payment_id`, [gateway]);
    await t.query(`UPDATE pay_payments SET status = 'refunded' WHERE gateway = $1 AND amount_refunded > 0 AND amount_refunded >= amount`, [gateway]);
  });
}
/** The money a payment kept: its amount less what was refunded. */
export const netAmount = p => Math.max(0, Number(p.amount || 0) - Number(p.amount_refunded || 0));

/**
 * Read both gateways into pay_payments: from 3 days before the last read (late captures / refunds) to today; the first
 * time from PAY_SINCE. A gateway without keys is skipped ("not connected").
 */
export async function syncPayments({ env = process.env, fetchImpl = fetch, since = null, until = null, log = () => {} } = {}) {
  if (!paymentsConfigured(env)) return { configured: false };
  await ensurePayTables();
  const out = [];
  // refunds have their own window (2nd audit 22 Dec: a database read before refunds were added never got the old ones): from
  // PAY_SINCE until a refund is saved, then the last 90 days every time (a refund can come weeks after the payment)
  const refundFrom = async (gw, a) => since || (Number((await q(`SELECT count(*)::int AS n FROM pay_refunds WHERE gateway = $1`, [gw]))[0].n) ? addDays(a.to, -90) : PAY_SINCE);
  const readRzp = async a => ({ pays: await fetchRazorpay(a), refunds: await fetchRazorpayRefunds({ ...a, from: await refundFrom("razorpay", a) }) });
  for (const [gw, ok, read] of [["razorpay", razorpayConfigured(env), readRzp], ["cashfree", cashfreeConfigured(env), fetchCashfree]]) {
    if (!ok) continue;
    try {
      const prev = (await q(`SELECT synced_to::text AS d FROM pay_state WHERE gateway = $1`, [gw]))[0];
      const from = since || (prev?.d ? addDays(prev.d, -3) : PAY_SINCE), to = until || istDate(new Date());
      const got = await read({ from, to, env, fetchImpl });
      const rows = got.pays;
      await save(rows);
      await saveRefunds(gw, got.refunds);
      const n = Number((await q(`SELECT count(*)::int AS n FROM pay_payments WHERE gateway = $1`, [gw]))[0].n);
      await q(`INSERT INTO pay_state (gateway, synced_at, synced_to, rows, error) VALUES ($1, now(), $2, $3, NULL)
        ON CONFLICT (gateway) DO UPDATE SET synced_at = now(), synced_to = $2, rows = $3, error = NULL`, [gw, to, n]);
      log(`${gw}: ${from} - ${to}: ${rows.length} payments`);
      out.push({ gateway: gw, read: rows.length, rows: n });
    } catch (e) {
      await q(`INSERT INTO pay_state (gateway, synced_at, error) VALUES ($1, now(), $2) ON CONFLICT (gateway) DO UPDATE SET synced_at = now(), error = $2`, [gw, e.message.slice(0, 300)]).catch(() => {});
      out.push({ gateway: gw, error: e.message });
    }
  }
  return { configured: true, gateways: out };
}

// ---------------------------------------------------------------- Which gateway payment is Silver (22 Dec, real data)
// Razorpay also takes Christmas Tunes (Rs 999), All Levels Recording (Rs 24,999), small "Order payment"s (flutes) and
// Rs 1 tests. Of 744 payments read 1 Sep - 22 Dec, 709 were Rs 6,999 = Silver (the sales sheet's Silver prices: 6,999,
// 4,999, 7,999). Rule: captured (not refunded), in rupees, and either a Silver price with nothing naming another product,
// or a package / description that says Silver at Rs 1,000 or more. A package naming another product is never Silver.
export const SILVER_PRICES_INR = [4999, 6999, 7999];
const OTHER_PRODUCT = /christmas|tunes|recording|all.?access|all levels|flute \(|bamboo/i;
export function isSilverPayment(p) {
  if (!p || p.status !== "captured" || String(p.currency || "INR").toUpperCase() !== "INR") return false;
  const amt = Number(p.amount), pkg = String((p.notes && p.notes.package) || ""), text = `${p.description || ""} ${pkg}`;
  if (pkg && !/silver/i.test(pkg)) return false;
  if (OTHER_PRODUCT.test(text)) return false;
  if (/silver/i.test(text) && amt >= 1000) return true;
  return SILVER_PRICES_INR.includes(amt);
}

const idsOf = (email, phone) => [fixEmailTypos(email) && `e:${fixEmailTypos(email)}`, phoneKey(phone) && `p:${phoneKey(phone)}`].filter(Boolean);
const payDay = p => (p.paid_at ? istDate(p.paid_at) : p.day || null);
// The sales sheet lists people who paid on Razorpay / Cashfree (outside TagMango) with a RAZOR / DIRECT coupon at Rs 0
export const paidOutsideTagMango = s => paidOutsideRow(s); // Razorpay / Direct, or a one-off (Cashfree) coupon code - 2nd audit 22 Dec
export const MATCH_DAYS = 3, LATE_DAYS = 14;

/**
 * Gateway Silver payments against the sales sheet, by email or phone, the sheet day within 3 days of the payment.
 * A Rs 0 RAZOR / DIRECT row gets the payment's amount (fills); a row with its own amount is only checked (matched).
 * Then a second pass (audit 22 Dec: 2 of the 12 left over had a Rs 0 Direct row 9 and 11 days later): a payment still
 * not found takes a Rs 0 RAZOR / DIRECT row of the same person up to 14 days away ("sheet entry late", counted in late).
 * A Silver payment with no sheet row near it is a worklist (notInSheet) - never turned into a buyer by itself (Sai 22 Dec:
 * the sheet stays the list of buyers; with no real data checked by hand yet, a payment alone could be a test or a refund).
 * Money is what the payment kept after refunds (netAmount).
 */
export function matchPayments(payments, sales) {
  const byId = new Map();
  for (const s of sales) for (const k of idsOf(s.email, s.phone)) { if (!byId.has(k)) byId.set(k, []); byId.get(k).push(s); }
  const fills = new Map(), used = new Set(), notInSheet = [], left = [], late = new Set();
  let matched = 0;
  const within = days => (a, b) => a && b && Math.abs(Date.parse(a) - Date.parse(b)) <= days * 864e5;
  const rowsOf = p => [...new Set(idsOf(p.email, p.phone).flatMap(k => byId.get(k) || []))];
  const closest = (rows, d) => rows.filter(paidOutsideTagMango).sort((a, b) => Math.abs(Date.parse(a.paid_on) - Date.parse(d)) - Math.abs(Date.parse(b.paid_on) - Date.parse(d)))[0];
  const silver = payments.filter(isSilverPayment).sort((a, b) => String(a.paid_at).localeCompare(String(b.paid_at)));
  for (const p of silver) {
    const d = payDay(p), rows = rowsOf(p).filter(s => within(MATCH_DAYS)(s.paid_on, d) && !used.has(s.source_key));
    const zero = closest(rows, d);
    if (zero) { used.add(zero.source_key); fills.set(zero.source_key, p); matched++; continue; }
    if (rows.length) { matched++; continue; }
    left.push(p);
  }
  for (const p of left) {
    const d = payDay(p), zero = closest(rowsOf(p).filter(s => within(LATE_DAYS)(s.paid_on, d) && !used.has(s.source_key)), d);
    if (zero) { used.add(zero.source_key); fills.set(zero.source_key, p); late.add(zero.source_key); matched++; continue; }
    const anyRow = idsOf(p.email, p.phone).some(k => byId.has(k));
    const n = p.notes || {}, name = String(n.full_name || n.name || [n.first_name, n.last_name].filter(Boolean).join(" ") || "").trim();
    notInSheet.push({ gateway: p.gateway, payment_id: p.payment_id, name, day: d, amount: netAmount(p), currency: p.currency || "INR", email: p.email || "", phone: p.phone || "", elsewhere: anyRow });
  }
  // A Silver package at a price that is not a Silver price (e.g. Rs 3,499, likely a discount): counted, listed for Sai to confirm
  const unusual = silver.filter(p => !SILVER_PRICES_INR.includes(Number(p.amount))).map(p => ({ gateway: p.gateway, payment_id: p.payment_id, day: payDay(p), amount: Number(p.amount),
    email: p.email || "", phone: p.phone || "", what: String((p.notes && p.notes.package) || p.description || "") }));
  return { silver: silver.length, matched, fills, late, notInSheet: notInSheet.sort((a, b) => b.day.localeCompare(a.day)), unusual };
}

/** A masterclass and its India 8 pm Retarget (same day) are one group: the Retarget has no ads of its own. */
export const groupOf = key => { const [m, d] = key.split(":"); return `${m === "intl" ? "intl" : "india"}:${d}`; };

/**
 * Which ads a buyer came from, for ROAS (Sai 22 Dec: All, Meta only, Google only). From the sign-up's source (the same
 * words as the page's Source filter): Facebook / Instagram ads = meta; YouTube / Google ads = google; everything else
 * (Organic, Zoom only, WhatsApp, EverWebinar, Other, Not given) = other. Real data 22 Dec: of the Bought Silver people
 * 1,614 YouTube / Google, 1,573 Facebook / Instagram, 47 Zoom only, 111 Organic, 2 Other.
 */
export const AD_CHANNELS = ["meta", "google", "other"];
export const adChannelOf = source => ({ fb: "meta", yt: "google" })[channelOf(source)] || "other";
/** The ROAS filter: all (default), meta or google; the older "fb" still means meta. */
export const roasSrc = s => ({ meta: "meta", fb: "meta", google: "google", yt: "google" })[String(s || "")] || "all";

/**
 * The money of the Silver buyers of some masterclasses (Sai 22 Dec, ROAS). The buyers are exactly the ones counted as
 * Bought (paid = "paid": a sale above Rs 0 or a TagMango Silver purchase, day 0-7 after the class). Each buyer's money:
 * their first sheet sale above Rs 0 in those 7 days (dollars / euros at USD_INR / EUR_INR), else a gateway Silver payment
 * in those 7 days; else counted in noAmount (a TagMango purchase with no amount anywhere - never guessed).
 * Apart: "paid outside TagMango" - people the sheet shows at Rs 0 (RAZOR / DIRECT) whose gateway payment was found; not
 * in Bought (the 21 Dec rule), shown next to it. A buyer counts once per group and once over the whole period.
 * Each counted buyer is also put under the ads they came from (ch.meta / ch.google / ch.other, adChannelOf), so
 * all = meta + google + other to the rupee (Sai 22 Dec). src: "meta" / "google" = only those people.
 * peopleByKey: key -> [{ ids, paid, paidOn, source }].
 */
export function moneyOf({ keys, peopleByKey, sales, payments = [], src = "all" }) {
  src = roasSrc(src);
  const { fills } = matchPayments(payments, sales);
  const sheetBy = new Map(), gwBy = new Map();
  const add = (map, ks, x) => { for (const k of ks) { if (!map.has(k)) map.set(k, []); map.get(k).push(x); } };
  for (const s of sales) {
    const own = Number(s.amount) > 0 ? toInr(s.amount, s.currency) : null, fill = fills.get(s.source_key);
    if (own != null) add(sheetBy, idsOf(s.email, s.phone), { day: s.paid_on, inr: own, outside: false });
    else if (fill) add(sheetBy, idsOf(s.email, s.phone), { day: s.paid_on, inr: toInr(netAmount(fill), fill.currency), outside: true });
  }
  // A buyer with no sheet amount takes ANY gateway Silver payment of theirs in the 7 days after the class - looser than the
  // 3-day sheet match on purpose (audit 22 Dec: sheet rows lag the payment; India 20 Dec would drop 1.93 to 1.66 without it).
  // Only for people already counted in Bought Silver, so it never adds a buyer.
  for (const p of payments.filter(isSilverPayment)) add(gwBy, idsOf(p.email, p.phone), { day: payDay(p), inr: toInr(netAmount(p), p.currency) });
  const firstIn = (map, ids, from, to, f = () => true) => ids.flatMap(k => map.get(k) || []).filter(x => x.day >= from && x.day <= to && f(x)).sort((a, b) => a.day.localeCompare(b.day))[0] || null;
  const zero = () => ({ buyers: 0, revenue: 0, noAmount: 0, extraPeople: 0, extraRevenue: 0 });
  const empty = () => ({ ...zero(), ch: Object.fromEntries(AD_CHANNELS.map(c => [c, zero()])) });
  const groups = new Map(), total = empty(), byMarket = { india: empty(), intl: empty() }, seenAll = new Set(), seenMk = { india: new Set(), intl: new Set() };
  const sorted = [...keys].sort((a, b) => a.split(":")[1].localeCompare(b.split(":")[1]) || (a.startsWith("repeat:") ? 1 : 0) - (b.startsWith("repeat:") ? 1 : 0));
  // one person = every email / phone they used in these masterclasses (23 Dec: by the first key only, 12 people with two
  // emails tied by a phone were counted twice in the last 30 days)
  const parent = new Map(), find = k => { while (parent.get(k) !== k) { parent.set(k, parent.get(parent.get(k))); k = parent.get(k); } return k; };
  for (const key of sorted) for (const p of peopleByKey.get(key) || []) { const ids = p.ids || []; for (const k of ids) if (!parent.has(k)) parent.set(k, k); for (const k of ids.slice(1)) { const a = find(ids[0]), b = find(k); if (a !== b) parent.set(b, a); } }
  // Sai 23 Dec "check the money properly": a buyer inside two masterclasses' 7-day windows was credited to both, so the
  // masterclass rows added up to more than the card (Rs 47.2L vs 37.6L). Each sale now goes to ONE masterclass: the latest
  // one they were in before buying. The rows, the markets and the card then add up to the same rupee.
  const latest = new Map();
  for (const key of sorted) for (const p of peopleByKey.get(key) || []) {
    if (p.paid !== "paid" || (src !== "all" && adChannelOf(p.source) !== src) || !(p.ids || []).length) continue;
    latest.set(find(p.ids[0]), groupOf(key)); // sorted oldest first, so the last one written is the latest
  }
  for (const key of sorted) {
    const g = groupOf(key), day = key.split(":")[1], last = addDays(day, PAID_DAYS), market = g.split(":")[0];
    if (!groups.has(g)) groups.set(g, { key: g, market, day, seen: new Set(), ...empty() });
    const G = groups.get(g);
    for (const p of peopleByKey.get(key) || []) {
      const ch = adChannelOf(p.source);
      if (src !== "all" && ch !== src) continue;
      const ids = p.ids || [];
      let kind = null, inr = null;
      if (p.paid === "paid") {
        kind = "buyer";
        const s = firstIn(sheetBy, ids, day, last, x => !x.outside) || firstIn(gwBy, ids, day, last);
        inr = s ? s.inr : null;
      } else if (p.paid === "none") {
        if (firstIn(sheetBy, ids, "0000-00-00", addDays(day, -1), x => x.outside)) continue; // paid outside TagMango before: already a customer
        const s = firstIn(sheetBy, ids, day, last, x => x.outside);
        if (!s) continue;
        kind = "extra"; inr = s.inr;
      } else continue;
      // once each, the same person as the Bought Silver tile (every email / phone of the person), so the buyers match it
      const who = ids.length ? find(ids[0]) : `?${key}:${(G.anon = (G.anon || 0) + 1)}`;
      if (kind === "buyer" && latest.has(who) && latest.get(who) !== g) continue; // their sale belongs to a later masterclass
      for (const [T, seen] of [[G, G.seen], [total, seenAll], [byMarket[market], seenMk[market]]]) {
        if (seen.has(who)) continue;
        seen.add(who);
        for (const X of [T, T.ch[ch]]) { if (kind === "buyer") { X.buyers++; if (inr == null) X.noAmount++; else X.revenue += inr; } else { X.extraPeople++; X.extraRevenue += inr; } }
      }
    }
  }
  return { total, byMarket, groups: [...groups.values()].map(({ seen, anon, ...g }) => g) };
}

/**
 * Meta and Google spend of each group's window (the days after the previous masterclass of the same market up to its
 * day; India 11 am + its 8 pm Retarget share the India ads). meta: from Meta itself (mc_meta_daily); google: from
 * Suyash's sheet (mc_google_daily), null when that window's Google spend has not been read.
 */
export async function spendOf(groupKeys, allKeys, metaOn) {
  await ensureMetaTables();
  const wins = { india: adWindows(allKeys.filter(k => !k.startsWith("intl:")).map(k => k.split(":")[1])), intl: adWindows(allKeys.filter(k => k.startsWith("intl:")).map(k => k.split(":")[1])) };
  const out = new Map();
  const ranges = groupKeys.map(g => { const [m, d] = g.split(":"), w = wins[m].find(x => x.day === d); return w ? { g, market: m, ...w } : null; }).filter(Boolean);
  if (!ranges.length) return out;
  const rows = metaOn ? await q(`SELECT a.market, d.day::text AS day, sum(d.spend)::float AS spend FROM mc_meta_daily d JOIN mc_meta_accounts a ON a.account_id = d.account_id
    WHERE d.day BETWEEN $1 AND $2 AND a.market IS NOT NULL GROUP BY 1, 2`, [ranges.map(r => r.from).sort()[0], ranges.map(r => r.to).sort().slice(-1)[0]]) : [];
  const google = await googleSpendOf(ranges);
  for (const r of ranges) out.set(r.g, { from: r.from, to: r.to, meta: rows.filter(x => x.market === r.market && x.day >= r.from && x.day <= r.to).reduce((a, x) => a + x.spend, 0), google: google.get(r.g) ?? null });
  return out;
}

/**
 * The spend a ROAS filter divides by (Sai 22 Dec): all = Meta + Google; meta = Meta; google = Google. A window whose
 * Google spend was not read adds ₹0 to "all" and is flagged (the page says "Google spend not read - showing Meta only"),
 * and has no Google spend at all (ROAS unknown, never infinity).
 */
export const viewSpend = (s, src) => (!s ? 0 : src === "meta" ? s.meta || 0 : src === "google" ? s.google || 0 : (s.meta || 0) + (s.google || 0));

/**
 * ROAS for the masterclasses on screen (Sai 22 Dec): Silver money of their buyers ÷ ad spend of their windows, per
 * masterclass (India 11 am + its 8 pm Retarget together, against the India ads; International against its own) and for
 * the whole period. src (the filter): all = every buyer ÷ (Meta + Google); meta = buyers from Facebook / Instagram ads ÷
 * Meta; google = buyers from YouTube / Google ads ÷ Google. Every view's sales come from one count (so in "all" the
 * Meta + Google + other split adds up to the total). Read only.
 */
export async function roasReport(keys, allKeys, { src = "all" } = {}) {
  src = roasSrc(src);
  // India 11 am and its same-day 8 pm Retarget share one set of ads, so ROAS always takes both (audit 22 Dec: with the
  // Masterclass box on "Retarget India 8 pm" only the 8 pm buyers were divided by all the India spend: 0.3×)
  const asked = keys, have = new Set(allKeys);
  keys = [...new Set(keys.flatMap(k => { const [m, d] = k.split(":"); return m === "intl" ? [k] : [`india:${d}`, `repeat:${d}`].filter(x => x === k || have.has(x)); }))];
  const paired = keys.length > asked.length;
  await ensurePayTables();
  await ensureMetaTables();
  const metaOn = Number((await q(`SELECT count(*)::int AS n FROM mc_meta_accounts WHERE market IS NOT NULL`))[0].n) > 0;
  const people = await q(`SELECT r.key, p.v->'ids' AS ids, p.v->>'paid' AS paid, p.v->>'source' AS source
    FROM mc_report r, jsonb_array_elements(r.people) AS p(v) WHERE r.key = ANY($1::text[]) AND p.v->>'paid' IN ('paid', 'none')`, [keys]);
  const parse = v => (typeof v === "string" ? JSON.parse(v) : v);
  const peopleByKey = new Map();
  for (const p of people) { if (!peopleByKey.has(p.key)) peopleByKey.set(p.key, []); peopleByKey.get(p.key).push({ ids: parse(p.ids) || [], paid: p.paid, source: p.source }); }
  const days = keys.map(k => k.split(":")[1]).sort(), from = days[0] ? addDays(days[0], -400) : PAY_SINCE;
  const sales = await q(`SELECT source_key, email, phone, paid_on::text AS paid_on, amount::float AS amount, currency, paid_via, coupon FROM mc_sales WHERE paid_on >= $1`, [from]);
  const payments = await q(`SELECT gateway, payment_id, paid_at, amount::float AS amount, currency, email, phone, status, description, notes, amount_refunded::float AS amount_refunded FROM pay_payments`);
  const pays = payments.map(p => ({ ...p, notes: parse(p.notes) || {} }));
  const spend = await spendOf([...new Set(keys.map(groupOf))], allKeys, metaOn);
  // A masterclass with no spend read for its window (in this view) has an unknown ROAS: it is left out of the totals
  // (never a sales-only number divided by someone else's spend), and the page says how many were left out
  const withSpend = keys.filter(k => viewSpend(spend.get(groupOf(k)), src) > 0);
  // a Meta / Google view counts its own buyers once each, like the Bought tile with that source picked (2nd audit: 810 vs 812)
  const m = moneyOf({ keys, peopleByKey, sales, payments: pays, src }), mt = moneyOf({ keys: withSpend, peopleByKey, sales, payments: pays, src });
  const view = T => { const v = src === "all" ? T : T.ch[src]; return { buyers: v.buyers, revenue: v.revenue, noAmount: v.noAmount, extraPeople: v.extraPeople, extraRevenue: v.extraRevenue,
    byCh: Object.fromEntries(AD_CHANNELS.map(c => [c, { buyers: T.ch[c].buyers, revenue: T.ch[c].revenue, noAmount: T.ch[c].noAmount }])) }; };
  // not rounded here (audit 22 Dec: rounded to 2 places here and again to 1 on the page, 2.1545 showed 2.1×): the page rounds once
  const ratio = (a, b) => (b > 0 ? a / b : null);
  const blank = { buyers: 0, revenue: 0, noAmount: 0, extraPeople: 0, extraRevenue: 0, ch: Object.fromEntries(AD_CHANNELS.map(c => [c, { buyers: 0, revenue: 0, noAmount: 0, extraPeople: 0, extraRevenue: 0 }])) };
  const today = istDate(new Date());
  const groups = [...new Set(keys.map(groupOf))].map(g => {
    const x = m.groups.find(y => y.key === g) || { key: g, market: g.split(":")[0], day: g.split(":")[1], ...blank };
    const s = spend.get(g) || { from: null, to: null, meta: 0, google: null }, sp = viewSpend(s, src), v = view(x);
    // sales still coming in: the 7 days after this masterclass are not over yet
    return { key: g, market: x.market, day: x.day, ...v, from: s.from, to: s.to, metaSpend: s.meta, googleSpend: s.google, googleMissing: src !== "meta" && s.google == null,
      spend: sp, open: addDays(x.day, PAID_DAYS) >= today, roas: ratio(v.revenue, sp), roasWith: ratio(v.revenue + v.extraRevenue, sp) };
  });
  const sum = (mk = null) => { const gs = groups.filter(g => !mk || g.market === mk), known = gs.filter(g => g.spend > 0), t = view(mk ? mt.byMarket[mk] : mt.total), sp = known.reduce((a, g) => a + g.spend, 0);
    return { ...t, spend: sp, metaSpend: known.reduce((a, g) => a + (g.metaSpend || 0), 0), googleSpend: known.reduce((a, g) => a + (g.googleSpend || 0), 0),
      googleMissing: known.filter(g => g.googleMissing).length, masterclasses: known.length, noSpend: gs.length - known.length, open: known.filter(g => g.open).map(g => g.key),
      roas: ratio(t.revenue, sp), roasWith: ratio(t.revenue + t.extraRevenue, sp) }; };
  const [gw, google] = await Promise.all([paymentsStatus(), googleSpendStatus()]);
  const metaRead = metaOn ? (await q(`SELECT max(synced_at) AS at FROM mc_meta_accounts WHERE market IS NOT NULL AND error IS NULL`))[0].at : null;
  return { metaConnected: metaOn, metaReadAt: metaRead || null, google, gateways: gw, usdInr: USD_INR, eurInr: EUR_INR, paidDays: PAID_DAYS, src, paired,
    total: sum(), byMarket: { india: sum("india"), intl: sum("intl") }, groups };
}

/** Gateway Silver payments with no sales-sheet row near them (a worklist for the sales team), from..to. */
export async function paymentsNotInSheet({ from = PAY_SINCE } = {}) {
  await ensurePayTables();
  const parse = v => (typeof v === "string" ? JSON.parse(v) : v);
  const payments = (await q(`SELECT gateway, payment_id, paid_at, amount::float AS amount, currency, email, phone, status, description, notes, amount_refunded::float AS amount_refunded FROM pay_payments WHERE paid_at >= $1::date - 1`, [from]))
    .map(p => ({ ...p, notes: parse(p.notes) || {} }));
  const sales = await q(`SELECT source_key, email, phone, paid_on::text AS paid_on, amount::float AS amount, currency, paid_via, coupon FROM mc_sales WHERE paid_on >= $1::date - 10`, [from]);
  const r = matchPayments(payments.filter(p => payDay(p) >= from), sales);
  return { silver: r.silver, matched: r.matched, filled: r.fills.size, late: r.late.size, notInSheet: r.notInSheet, unusual: r.unusual };
}

/** For the Setup page: each gateway, connected or not, when last read, how many payments. */
export async function paymentsStatus(env = process.env) {
  await ensurePayTables();
  const st = new Map((await q(`SELECT gateway, synced_at, synced_to::text AS synced_to, rows, error FROM pay_state`)).map(r => [r.gateway, r]));
  return [["razorpay", "Razorpay", razorpayConfigured(env)], ["cashfree", "Cashfree", cashfreeConfigured(env)]].map(([id, name, connected]) => {
    const s = st.get(id) || {};
    return { id, name, connected, syncedAt: s.synced_at || null, syncedTo: s.synced_to || null, rows: s.rows || 0, error: s.error || null };
  });
}
