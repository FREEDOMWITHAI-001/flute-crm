// Payment gateways, READ ONLY (Sai 22 Dec: "connect the payment platform so that we can showcase ROAS in the masterclass
// section"). Razorpay and Cashfree take the money for people who pay outside TagMango: the sales sheet lists them with a
// RAZOR / DIRECT coupon at Rs 0 (so the 21 Dec Silver-buyer rule leaves them out of Bought). The gateways give the real
// amount. Nothing is ever created or changed there: Razorpay is read with GET; Cashfree's reconciliation list is a POST
// that only searches (Cashfree has no GET that lists every payment).
import { q, db } from "./db.js";
import { fixEmailTypos, phoneKey } from "./match.js";
import { addDays, istDate } from "./time.js";
import { adWindows, ensureMetaTables } from "./meta.js";
import { PAID_DAYS, channelOf } from "./masterclass.js";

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
        order_id: p.order_id || null, description: p.description || "", notes });
    }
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
        else if (x.event_type === "REFUND" && x.event_status === "SUCCESS" && x.cf_payment_id) refunds.push(String(x.cf_payment_id));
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
    for (const p of rows) await t.query(`INSERT INTO pay_payments (gateway, payment_id, paid_at, amount, currency, email, phone, status, order_id, description, notes, synced_at)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,now()) ON CONFLICT (gateway, payment_id) DO UPDATE SET paid_at = $3, amount = $4, currency = $5, email = $6, phone = $7,
      status = $8, order_id = $9, description = $10, notes = $11, synced_at = now()`,
      [p.gateway, p.payment_id, p.paid_at, p.amount, p.currency, p.email, p.phone, p.status, p.order_id, p.description, JSON.stringify(p.notes || {})]);
  });
}

/**
 * Read both gateways into pay_payments: from 3 days before the last read (late captures / refunds) to today; the first
 * time from PAY_SINCE. A gateway without keys is skipped ("not connected").
 */
export async function syncPayments({ env = process.env, fetchImpl = fetch, since = null, until = null, log = () => {} } = {}) {
  if (!paymentsConfigured(env)) return { configured: false };
  await ensurePayTables();
  const out = [];
  for (const [gw, ok, read] of [["razorpay", razorpayConfigured(env), fetchRazorpay], ["cashfree", cashfreeConfigured(env), fetchCashfree]]) {
    if (!ok) continue;
    try {
      const prev = (await q(`SELECT synced_to::text AS d FROM pay_state WHERE gateway = $1`, [gw]))[0];
      const from = since || (prev?.d ? addDays(prev.d, -3) : PAY_SINCE), to = until || istDate(new Date());
      const got = await read({ from, to, env, fetchImpl });
      const rows = Array.isArray(got) ? got : got.pays;
      await save(rows);
      if (!Array.isArray(got) && got.refunds.length) await q(`UPDATE pay_payments SET status = 'refunded' WHERE gateway = 'cashfree' AND payment_id = ANY($1::text[])`, [got.refunds]);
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
export const paidOutsideTagMango = s => !(Number(s.amount) > 0) && /razorpay|direct/i.test(String(s.paid_via || ""));
export const MATCH_DAYS = 3;

/**
 * Gateway Silver payments against the sales sheet, by email or phone, the sheet day within 3 days of the payment.
 * A Rs 0 RAZOR / DIRECT row gets the payment's amount (fills); a row with its own amount is only checked (matched).
 * A Silver payment with no sheet row near it is a worklist (notInSheet) - never turned into a buyer by itself (Sai 22 Dec:
 * the sheet stays the list of buyers; with no real data checked by hand yet, a payment alone could be a test or a refund).
 */
export function matchPayments(payments, sales) {
  const byId = new Map();
  for (const s of sales) for (const k of idsOf(s.email, s.phone)) { if (!byId.has(k)) byId.set(k, []); byId.get(k).push(s); }
  const fills = new Map(), used = new Set(), notInSheet = [];
  let matched = 0;
  const near = (a, b) => a && b && Math.abs(Date.parse(a) - Date.parse(b)) <= MATCH_DAYS * 864e5;
  const silver = payments.filter(isSilverPayment).sort((a, b) => String(a.paid_at).localeCompare(String(b.paid_at)));
  for (const p of silver) {
    const d = payDay(p), rows = [...new Set(idsOf(p.email, p.phone).flatMap(k => byId.get(k) || []))].filter(s => near(s.paid_on, d) && !used.has(s.source_key));
    const zero = rows.filter(paidOutsideTagMango).sort((a, b) => Math.abs(Date.parse(a.paid_on) - Date.parse(d)) - Math.abs(Date.parse(b.paid_on) - Date.parse(d)))[0];
    if (zero) { used.add(zero.source_key); fills.set(zero.source_key, p); matched++; continue; }
    if (rows.length) { matched++; continue; }
    const anyRow = idsOf(p.email, p.phone).some(k => byId.has(k));
    const n = p.notes || {}, name = String(n.full_name || n.name || [n.first_name, n.last_name].filter(Boolean).join(" ") || "").trim();
    notInSheet.push({ gateway: p.gateway, payment_id: p.payment_id, name, day: d, amount: Number(p.amount), currency: p.currency || "INR", email: p.email || "", phone: p.phone || "", elsewhere: anyRow });
  }
  return { silver: silver.length, matched, fills, notInSheet: notInSheet.sort((a, b) => b.day.localeCompare(a.day)) };
}

/** A masterclass and its India 8 pm Retarget (same day) are one group: the Retarget has no ads of its own. */
export const groupOf = key => { const [m, d] = key.split(":"); return `${m === "intl" ? "intl" : "india"}:${d}`; };

/**
 * The money of the Silver buyers of some masterclasses (Sai 22 Dec, ROAS). The buyers are exactly the ones counted as
 * Bought (paid = "paid": a sale above Rs 0 or a TagMango Silver purchase, day 0-7 after the class). Each buyer's money:
 * their first sheet sale above Rs 0 in those 7 days (dollars / euros at USD_INR / EUR_INR), else a gateway Silver payment
 * in those 7 days; else counted in noAmount (a TagMango purchase with no amount anywhere - never guessed).
 * Apart: "paid outside TagMango" - people the sheet shows at Rs 0 (RAZOR / DIRECT) whose gateway payment was found; not
 * in Bought (the 21 Dec rule), shown next to it. A buyer counts once per group and once over the whole period.
 * peopleByKey: key -> [{ ids, paid, paidOn, source }].
 */
export function moneyOf({ keys, peopleByKey, sales, payments = [], src = "all" }) {
  const { fills } = matchPayments(payments, sales);
  const sheetBy = new Map(), gwBy = new Map();
  const add = (map, ks, x) => { for (const k of ks) { if (!map.has(k)) map.set(k, []); map.get(k).push(x); } };
  for (const s of sales) {
    const own = Number(s.amount) > 0 ? toInr(s.amount, s.currency) : null, fill = fills.get(s.source_key);
    if (own != null) add(sheetBy, idsOf(s.email, s.phone), { day: s.paid_on, inr: own, outside: false });
    else if (fill) add(sheetBy, idsOf(s.email, s.phone), { day: s.paid_on, inr: toInr(fill.amount, fill.currency), outside: true });
  }
  for (const p of payments.filter(isSilverPayment)) add(gwBy, idsOf(p.email, p.phone), { day: payDay(p), inr: toInr(p.amount, p.currency) });
  const firstIn = (map, ids, from, to, f = () => true) => ids.flatMap(k => map.get(k) || []).filter(x => x.day >= from && x.day <= to && f(x)).sort((a, b) => a.day.localeCompare(b.day))[0] || null;
  const empty = () => ({ buyers: 0, revenue: 0, noAmount: 0, extraPeople: 0, extraRevenue: 0 });
  const groups = new Map(), total = empty(), byMarket = { india: empty(), intl: empty() }, seenAll = new Set(), seenMk = { india: new Set(), intl: new Set() };
  const sorted = [...keys].sort((a, b) => a.split(":")[1].localeCompare(b.split(":")[1]) || (a.startsWith("repeat:") ? 1 : 0) - (b.startsWith("repeat:") ? 1 : 0));
  for (const key of sorted) {
    const g = groupOf(key), day = key.split(":")[1], last = addDays(day, PAID_DAYS), market = g.split(":")[0];
    if (!groups.has(g)) groups.set(g, { key: g, market, day, seen: new Set(), ...empty() });
    const G = groups.get(g);
    for (const p of peopleByKey.get(key) || []) {
      if (src !== "all" && channelOf(p.source) !== src) continue;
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
      // once each, by the same key as the Bought Silver tile (paidWho = the first email / phone), so the buyers match it
      const who = ids[0] || `?${key}:${(G.anon = (G.anon || 0) + 1)}`;
      for (const [T, seen] of [[G, G.seen], [total, seenAll], [byMarket[market], seenMk[market]]]) {
        if (seen.has(who)) continue;
        seen.add(who);
        if (kind === "buyer") { T.buyers++; if (inr == null) T.noAmount++; else T.revenue += inr; } else { T.extraPeople++; T.extraRevenue += inr; }
      }
    }
  }
  return { total, byMarket, groups: [...groups.values()].map(({ seen, anon, ...g }) => g) };
}

/** Meta spend of each group's window (the days after the previous masterclass of the same market up to its day). */
async function spendOf(groupKeys, allKeys) {
  await ensureMetaTables();
  const wins = { india: adWindows(allKeys.filter(k => !k.startsWith("intl:")).map(k => k.split(":")[1])), intl: adWindows(allKeys.filter(k => k.startsWith("intl:")).map(k => k.split(":")[1])) };
  const out = new Map();
  const ranges = groupKeys.map(g => { const [m, d] = g.split(":"), w = wins[m].find(x => x.day === d); return w ? { g, market: m, ...w } : null; }).filter(Boolean);
  if (!ranges.length) return out;
  const rows = await q(`SELECT a.market, d.day::text AS day, sum(d.spend)::float AS spend FROM mc_meta_daily d JOIN mc_meta_accounts a ON a.account_id = d.account_id
    WHERE d.day BETWEEN $1 AND $2 AND a.market IS NOT NULL GROUP BY 1, 2`, [ranges.map(r => r.from).sort()[0], ranges.map(r => r.to).sort().slice(-1)[0]]);
  for (const r of ranges) out.set(r.g, { from: r.from, to: r.to, spend: rows.filter(x => x.market === r.market && x.day >= r.from && x.day <= r.to).reduce((a, x) => a + x.spend, 0) });
  return out;
}

/**
 * ROAS for the masterclasses on screen (Sai 22 Dec): Meta spend ÷ the Silver money of their buyers, per masterclass
 * (India 11 am + its 8 pm Retarget together, against the India ads; International against its own account) and for the
 * whole period. Read only.
 */
export async function roasReport(keys, allKeys, { src = "all" } = {}) {
  await ensurePayTables();
  await ensureMetaTables();
  const metaOn = Number((await q(`SELECT count(*)::int AS n FROM mc_meta_accounts WHERE market IS NOT NULL`))[0].n) > 0;
  const people = await q(`SELECT r.key, p.v->'ids' AS ids, p.v->>'paid' AS paid, p.v->>'source' AS source
    FROM mc_report r, jsonb_array_elements(r.people) AS p(v) WHERE r.key = ANY($1::text[]) AND p.v->>'paid' IN ('paid', 'none')`, [keys]);
  const parse = v => (typeof v === "string" ? JSON.parse(v) : v);
  const peopleByKey = new Map();
  for (const p of people) { if (!peopleByKey.has(p.key)) peopleByKey.set(p.key, []); peopleByKey.get(p.key).push({ ids: parse(p.ids) || [], paid: p.paid, source: p.source }); }
  const days = keys.map(k => k.split(":")[1]).sort(), from = days[0] ? addDays(days[0], -400) : PAY_SINCE;
  const sales = await q(`SELECT source_key, email, phone, paid_on::text AS paid_on, amount::float AS amount, currency, paid_via FROM mc_sales WHERE paid_on >= $1`, [from]);
  const payments = await q(`SELECT gateway, payment_id, paid_at, amount::float AS amount, currency, email, phone, status, description, notes FROM pay_payments`);
  const pays = payments.map(p => ({ ...p, notes: parse(p.notes) || {} }));
  const spend = metaOn ? await spendOf([...new Set(keys.map(groupOf))], allKeys) : new Map();
  // A masterclass with no Meta spend read for its window has an unknown ROAS: it is left out of the totals (never a
  // sales-only number divided by someone else's spend), and the page says how many were left out
  const withSpend = keys.filter(k => (spend.get(groupOf(k)) || {}).spend > 0);
  const m = moneyOf({ keys, peopleByKey, sales, payments: pays, src }), mt = moneyOf({ keys: withSpend, peopleByKey, sales, payments: pays, src });
  const ratio = (a, b) => (b > 0 ? Math.round((a / b) * 100) / 100 : null);
  const groups = [...new Set(keys.map(groupOf))].map(g => { const x = m.groups.find(y => y.key === g) || { key: g, market: g.split(":")[0], day: g.split(":")[1], buyers: 0, revenue: 0, noAmount: 0, extraPeople: 0, extraRevenue: 0 };
    const s = spend.get(g) || { spend: 0, from: null, to: null };
    // sales still coming in: the 7 days after this masterclass are not over yet
    return { ...x, ...s, open: addDays(x.day, PAID_DAYS) >= istDate(new Date()), roas: ratio(x.revenue, s.spend), roasWith: ratio(x.revenue + x.extraRevenue, s.spend) }; });
  const sum = (mk = null) => { const gs = groups.filter(g => !mk || g.market === mk), known = gs.filter(g => g.spend > 0), t = mk ? mt.byMarket[mk] : mt.total, sp = known.reduce((a, g) => a + g.spend, 0);
    return { ...t, spend: sp, masterclasses: known.length, noSpend: gs.length - known.length, open: known.filter(g => g.open).map(g => g.key), roas: ratio(t.revenue, sp), roasWith: ratio(t.revenue + t.extraRevenue, sp) }; };
  const gw = await paymentsStatus();
  return { metaConnected: metaOn, gateways: gw, usdInr: USD_INR, eurInr: EUR_INR, paidDays: PAID_DAYS, src,
    total: sum(), byMarket: { india: sum("india"), intl: sum("intl") }, groups };
}

/** Gateway Silver payments with no sales-sheet row near them (a worklist for the sales team), from..to. */
export async function paymentsNotInSheet({ from = PAY_SINCE } = {}) {
  await ensurePayTables();
  const parse = v => (typeof v === "string" ? JSON.parse(v) : v);
  const payments = (await q(`SELECT gateway, payment_id, paid_at, amount::float AS amount, currency, email, phone, status, description, notes FROM pay_payments WHERE paid_at >= $1::date - 1`, [from]))
    .map(p => ({ ...p, notes: parse(p.notes) || {} }));
  const sales = await q(`SELECT source_key, email, phone, paid_on::text AS paid_on, amount::float AS amount, currency, paid_via FROM mc_sales WHERE paid_on >= $1::date - 10`, [from]);
  const r = matchPayments(payments.filter(p => payDay(p) >= from), sales);
  return { silver: r.silver, matched: r.matched, filled: r.fills.size, notInSheet: r.notInSheet };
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
