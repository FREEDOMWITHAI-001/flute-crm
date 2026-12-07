// Paid learners: TagMango order/refund webhooks, CSV imports of past buyers,
// and an optional pull endpoint (TagMango does not document a "list orders" API).
import { q, q1 } from "./db.js";
import { normEmail, normPhone, phoneKey } from "./match.js";

const TAGMANGO_API = "https://api-prod-new.tagmango.com";
export const WEBHOOK_EVENTS = ["order.created.completed", "order.refund.initiated"];

// ---------- Field extraction (payload shapes vary, so look for fields by name) ----------
function leaves(obj, prefix = "", out = []) {
  if (obj == null) return out;
  if (typeof obj !== "object") { out.push([prefix, obj]); return out; }
  if (Array.isArray(obj)) { obj.slice(0, 5).forEach((v, i) => leaves(v, `${prefix}[${i}]`, out)); return out; }
  for (const [k, v] of Object.entries(obj)) leaves(v, prefix ? `${prefix}.${k}` : k, out);
  return out;
}

const lastKey = path => path.split(".").pop().replace(/\[\d+\]$/, "").toLowerCase();
const pick = (pairs, test, valid = v => v !== "" && v != null) => {
  for (const [path, v] of pairs) if (test(lastKey(path), path) && valid(v)) return v;
  return null;
};

/** Pull learner fields out of any TagMango-ish object or CSV row object. */
export function extractLearner(record) {
  const pairs = leaves(record);
  const email = pick(pairs, k => /e-?mail/.test(k), v => !!normEmail(v));
  const phone = pick(pairs, k => /(phone|mobile|contact|whatsapp)/.test(k) && !/code$/.test(k), v => normPhone(v).length >= 8);
  const dialCode = pick(pairs, k => /(dial|country)_?code$/.test(k));
  let name = pick(pairs, k => /^(name|full_?name|fullname|customer_?name|user_?name|fan_?name|buyer_?name|student_?name)$/.test(k), v => typeof v === "string");
  if (!name) {
    const first = pick(pairs, k => /^first_?name$/.test(k));
    const last = pick(pairs, k => /^last_?name$/.test(k));
    name = [first, last].filter(Boolean).join(" ") || null;
  }
  const country = pick(pairs, k => /^country(_?name)?$/.test(k), v => typeof v === "string" && v.length > 1);
  const date = pick(pairs, k => /(paid|payment|order|purchase|created|transaction).*(at|date|time|on)$|^date$/.test(k), v => !Number.isNaN(Date.parse(v)));
  const product = pick(pairs, k => /^(mango|mango_?name|product|product_?name|course|course_?name|title|plan)$/.test(k), v => typeof v === "string");
  const status = pick(pairs, k => /^(status|payment_?status|order_?status)$/.test(k), v => typeof v === "string");
  const orderId = pick(pairs, k => /^(order_?id|orderid|_id|id|transaction_?id|payment_?id)$/.test(k));

  let fullPhone = phone ? String(phone) : "";
  if (fullPhone && dialCode && !String(fullPhone).startsWith("+") && String(fullPhone).replace(/\D/g, "").length === 10 && String(dialCode).replace(/\D/g, "") !== "91") {
    fullPhone = `+${String(dialCode).replace(/\D/g, "")}${fullPhone}`;
  }
  return {
    email: normEmail(email),
    phone: fullPhone ? (normPhone(fullPhone) ? "+" + normPhone(fullPhone) : fullPhone) : "",
    name: name ? String(name).trim() : "",
    country: country ? String(country).trim() : "",
    paymentDate: date ? new Date(date).toISOString().slice(0, 10) : null,
    product: product ? String(product) : "",
    status: status ? String(status) : "",
    orderId: orderId != null ? String(orderId) : ""
  };
}

/** A record whose payment never went through (failed, cancelled, pending…) is not a paid learner. Refunds are handled separately. */
export function isUnpaid(fields) {
  const st = String(fields.status || "");
  return !/refund/i.test(st) && /fail|cancel|declin|pending|initiat|abandon/i.test(st);
}

export function isRefund(eventName, fields) {
  return /refund/i.test(eventName || "") || /refund/i.test(fields.status || "");
}

/** Insert or update one learner. Returns { id, inserted } or null when there's nothing to key on. */
export async function upsertLearner(fields, { platform = "TagMango", refunded = false, raw = null } = {}) {
  const sourceKey = fields.email ? `email:${fields.email}` : (phoneKey(fields.phone) ? `phone:${phoneKey(fields.phone)}` : null);
  if (!sourceKey) return null;
  const row = await q1(
    `INSERT INTO learners (source_key, name, email, phone, country, payment_date, platform, product, status, raw, updated_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, now())
     ON CONFLICT (source_key) DO UPDATE SET
       name = COALESCE(NULLIF(EXCLUDED.name, ''), learners.name),
       email = COALESCE(NULLIF(EXCLUDED.email, ''), learners.email),
       phone = COALESCE(NULLIF(EXCLUDED.phone, ''), learners.phone),
       country = COALESCE(NULLIF(EXCLUDED.country, ''), learners.country),
       payment_date = LEAST(learners.payment_date, EXCLUDED.payment_date),
       platform = COALESCE(learners.platform, EXCLUDED.platform),
       product = COALESCE(NULLIF(EXCLUDED.product, ''), learners.product),
       status = CASE WHEN $11 THEN 'refunded' ELSE learners.status END,
       raw = COALESCE(EXCLUDED.raw, learners.raw),
       updated_at = now()
     RETURNING id, (xmax = 0) AS inserted`,
    [sourceKey, fields.name || "", fields.email || "", fields.phone || "", fields.country || "", fields.paymentDate,
     platform, fields.product || "", refunded ? "refunded" : "paid", raw ? JSON.stringify(raw) : null, refunded]
  );
  return row;
}

// ---------- Webhook ----------
export async function handleWebhook(payload) {
  const eventName = payload?.event || payload?.type || payload?.eventName || payload?.trigger || "";
  const fields = extractLearner(payload?.data ?? payload);
  const ev = await q1(`INSERT INTO tagmango_events (event, payload) VALUES ($1, $2) RETURNING id`, [eventName, JSON.stringify(payload)]);
  if (/failed|initiated$/i.test(eventName) && !/refund/i.test(eventName)) {
    return { stored: ev.id, learner: null, ignored: "not a completed payment" };
  }
  const res = await upsertLearner(fields, { refunded: isRefund(eventName, fields), raw: payload });
  if (!res) await q(`UPDATE tagmango_events SET error = $2 WHERE id = $1`, [ev.id, "No email or phone in payload"]);
  else await q(`UPDATE tagmango_events SET learner_id = $2 WHERE id = $1`, [ev.id, res.id]);
  return { stored: ev.id, learner: res?.id ?? null };
}

export async function registerWebhooks({ apiKey = process.env.TAGMANGO_API_KEY, hookUrl, fetchImpl = fetch } = {}) {
  if (!apiKey) throw new Error("TAGMANGO_API_KEY is not set");
  if (!hookUrl) throw new Error("PUBLIC_URL is not set, so TagMango has no address to send events to");
  const results = [];
  for (const event of WEBHOOK_EVENTS) {
    const res = await fetchImpl(`${TAGMANGO_API}/api/v1/integration/webhook/webhook`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-api-key": apiKey },
      body: JSON.stringify({ hookUrl, event, ...(process.env.TAGMANGO_MANGO_ID ? { mango: process.env.TAGMANGO_MANGO_ID } : {}) })
    });
    const body = await res.json().catch(() => ({}));
    results.push({ event, ok: res.ok && body.success !== false, message: body.message || res.statusText });
  }
  return results;
}

// ---------- Subscribers API (read-only: "This POST performs a read and is safe to retry") ----------
const TM_EXTERNAL = `${TAGMANGO_API}/api/v1/external`;
const PAGE_SIZE = 100; // the API rejects larger pages
const sleep = ms => new Promise(r => setTimeout(r, ms));

/** One subscriber row → learner fields. A person holds one row with all their products. */
export function subscriberToLearner(row) {
  const c = row.customer || {};
  let phone = c.phone ? String(c.phone).trim() : "";
  if (phone && !phone.startsWith("+") && row.dialCode) phone = `${row.dialCode}${phone}`;
  const orderDates = (row.orders || []).map(o => o.orderedAt).filter(Boolean).sort();
  const paid = orderDates[0] || row.subscribedAt || row.createdAt || null;
  return {
    email: normEmail(c.email),
    phone: normPhone(phone) ? "+" + normPhone(phone) : phone,
    name: c.name ? String(c.name).trim() : "",
    country: c.country || "",
    paymentDate: paid ? new Date(paid).toISOString().slice(0, 10) : null,
    product: (row.mangoes || []).map(m => m.title).filter(Boolean).join(" · ").slice(0, 500),
    // "revoked" = access taken away (refunds, removals); expired members still paid at some point
    refunded: row.status === "revoked",
    externalId: c._id || row.id
  };
}

async function tmPost(path, body, { apiKey, host, fetchImpl }) {
  for (let attempt = 0; ; attempt++) {
    const res = await fetchImpl(`${TM_EXTERNAL}${path}`, {
      method: "POST",
      headers: { Authorization: `Bearer ${apiKey}`, "x-whitelabel-host": host, "x-timezone-offset": "330", "Content-Type": "application/json" },
      body: JSON.stringify(body)
    });
    if (res.status === 429 && attempt < 6) { await sleep(11_000); continue; } // "try after 10 seconds"
    if (res.status >= 500 && attempt < 3) { await sleep(2000 * (attempt + 1)); continue; }
    const json = await res.json().catch(() => ({}));
    if (!res.ok || json.success === false) throw new Error(`TagMango ${res.status}: ${json.message || res.statusText}`);
    return json.result ?? json;
  }
}

/**
 * TagMango, 7 Dec: on 10 Oct 2026 ~22,000 existing members were added to a free product (Flute Expression Mastery
 * Introduction, ₹0, lifetime). One row per member is built from the LATEST subscription, so for them the date,
 * orders and status all came from that ₹0 entry. With groupBy "subscription" every product is its own row: the free
 * product's rows are left out and the person's paid subscriptions give the real payment date. ₹0 alone is NOT free:
 * hackathon seats are often given with a 100% coupon, so only the named free products are skipped.
 */
export const FREE_PRODUCTS = [/flute expression mastery introduction/i];
const isFreeProduct = title => FREE_PRODUCTS.some(re => re.test(String(title || "")));
const titlesOf = row => [...(row.mangoes || []), ...(row.mango ? [row.mango] : [])].map(m => m && m.title).filter(Boolean);

/** Subscription rows (groupBy "subscription") → one learner per person, from their paid products only. */
export function subscriptionsToLearners(rows) {
  const byPerson = new Map();
  for (const row of rows || []) {
    const c = row.customer || {};
    const key = c._id || normEmail(c.email) || (row.customer && row.customer.phone) || row.id;
    if (!key) continue;
    if (!byPerson.has(key)) byPerson.set(key, []);
    byPerson.get(key).push(row);
  }
  const out = [];
  for (const subs of byPerson.values()) {
    const paidSubs = subs.filter(r => !titlesOf(r).some(isFreeProduct));
    if (!paidSubs.length) continue; // only the free product: not a paid learner
    const base = subscriberToLearner(paidSubs[0]);
    const dates = paidSubs.flatMap(r => {
      const orders = (r.orders || []).filter(o => !/fail|cancel|pending|initiat/i.test(o.status || "")).map(o => o.orderedAt).filter(Boolean);
      return orders.length ? orders : [r.subscribedAt || r.createdAt].filter(Boolean);
    }).sort();
    out.push({
      ...base,
      paymentDate: dates[0] ? new Date(dates[0]).toISOString().slice(0, 10) : null,
      product: [...new Set(paidSubs.flatMap(titlesOf))].join(" · ").slice(0, 500),
      // Refunded only when every paid product they hold here was revoked
      refunded: paidSubs.every(r => r.status === "revoked")
    });
  }
  return out;
}

/**
 * Upsert a batch of learners in one statement. keepPaid: a partial view (the recent-subscribers window) never turns
 * a paid learner into refunded, because their other products may simply not be in that window.
 */
async function upsertLearnerBatch(list, { keepPaid = false } = {}) {
  const rows = [];
  const seen = new Set();
  for (const f of list) {
    const key = f.email ? `email:${f.email}` : (phoneKey(f.phone) ? `phone:${phoneKey(f.phone)}` : null);
    if (!key || seen.has(key)) continue;
    seen.add(key);
    rows.push([key, f.name || "", f.email || "", f.phone || "", f.country || "", f.paymentDate, "TagMango", f.product || "", f.refunded ? "refunded" : "paid"]);
  }
  if (!rows.length) return 0;
  const params = [];
  const values = rows.map(r => `(${r.map(v => { params.push(v); return `$${params.length}`; }).join(",")}, now())`);
  await q(
    `INSERT INTO learners (source_key, name, email, phone, country, payment_date, platform, product, status, updated_at)
     VALUES ${values.join(",")}
     ON CONFLICT (source_key) DO UPDATE SET
       name = COALESCE(NULLIF(EXCLUDED.name, ''), learners.name),
       email = COALESCE(NULLIF(EXCLUDED.email, ''), learners.email),
       phone = COALESCE(NULLIF(EXCLUDED.phone, ''), learners.phone),
       country = COALESCE(NULLIF(EXCLUDED.country, ''), learners.country),
       payment_date = LEAST(learners.payment_date, EXCLUDED.payment_date),
       product = left(CASE
         WHEN coalesce(learners.product, '') = '' OR learners.product ~* 'flute expression mastery introduction' THEN EXCLUDED.product
         WHEN EXCLUDED.product = '' OR position(EXCLUDED.product in learners.product) > 0 THEN learners.product
         ELSE learners.product || ' · ' || EXCLUDED.product END, 500),
       status = ${keepPaid ? "CASE WHEN learners.status = 'paid' THEN 'paid' ELSE EXCLUDED.status END" : "EXCLUDED.status"},
       updated_at = now()`, params);
  return rows.length;
}

/**
 * Pull subscribers from TagMango into learners.
 * full: every subscriber (≈350 pages). Otherwise only people who subscribed in the last `sinceDays`.
 */
export async function syncSubscribers({ full = false, sinceDays = 3, apiKey = process.env.TAGMANGO_API_KEY, host = process.env.TAGMANGO_HOST,
  fetchImpl = fetch, now = new Date(), maxPages = 2000, startPage = 1, deadline = Infinity } = {}) {
  if (!apiKey || !host) return { skipped: true, reason: "TAGMANGO_API_KEY or TAGMANGO_HOST not set" };
  // One row per subscription (TagMango, 7 Dec), so the free 10 Oct product can't hide the real paid date
  const body = { status: "all", groupBy: "subscription", limit: PAGE_SIZE };
  if (!full) {
    body.subscribedAfter = new Date(now.getTime() - sinceDays * 86_400_000).toISOString();
    body.subscribedBefore = now.toISOString();
  }
  // A person's products can sit on different pages, so the full refresh collects every row first and decides per
  // person at the end (refunded only when ALL their paid products are revoked). The recent window saves per page
  // and never turns paid into refunded. Stops early at `deadline` (serverless) and reports nextPage to resume.
  let page = startPage, fetched = 0, saved = 0, total = null;
  const collected = [];
  // A refresh split into pieces (Vercel's 5-minute limit) only ever sees part of a person's products, so it never
  // turns paid into refunded; only a refresh that runs from page 1 to the end in one go decides refunds.
  const flush = async ({ whole }) => {
    const people = subscriptionsToLearners(collected.splice(0));
    for (let i = 0; i < people.length; i += 500) saved += await upsertLearnerBatch(people.slice(i, i + 500), { keepPaid: !whole });
  };
  for (; page <= maxPages; page++) {
    if (page > startPage && Date.now() > deadline) { if (full) await flush({ whole: false }); return { full, fetched, saved, total, pages: page - startPage, done: false, nextPage: page }; }
    const result = await tmPost("/subscribers", { ...body, page }, { apiKey, host, fetchImpl });
    const data = result.data || [];
    if (typeof result.total === "number") total = result.total;
    if (!data.length) break;
    fetched += data.length;
    if (full) collected.push(...data.map(r => ({ id: r.id, customer: r.customer, dialCode: r.dialCode, status: r.status, mangoes: r.mangoes, mango: r.mango, subscribedAt: r.subscribedAt, createdAt: r.createdAt, orders: r.orders })));
    else saved += await upsertLearnerBatch(subscriptionsToLearners(data), { keepPaid: true });
    if (data.length < PAGE_SIZE) break;
  }
  if (full) await flush({ whole: startPage === 1 && page <= maxPages });
  // Stopped at maxPages with more to fetch: say so, and where to resume
  if (page > maxPages) return { full, fetched, saved, total, pages: page - startPage, done: false, nextPage: page };
  return { full, fetched, saved, total, pages: page - startPage + 1, done: true };
}

// ---------- Optional pull (only if Ganesh's TagMango access exposes a list endpoint) ----------
export async function pullLearners({ url = process.env.TAGMANGO_PULL_URL, apiKey = process.env.TAGMANGO_API_KEY, fetchImpl = fetch } = {}) {
  if (!url) return { skipped: true, reason: "TAGMANGO_PULL_URL not set" };
  const res = await fetchImpl(url, { headers: { "x-api-key": apiKey || "", Accept: "application/json" } });
  if (!res.ok) throw new Error(`TagMango ${res.status}: ${(await res.text()).slice(0, 200)}`);
  const body = await res.json();
  const list = Array.isArray(body) ? body : (body.result?.data || body.data || body.result || body.orders || []);
  let inserted = 0, updated = 0, skipped = 0;
  for (const rec of Array.isArray(list) ? list : []) {
    const f = extractLearner(rec);
    if (isUnpaid(f)) { skipped++; continue; }
    const r = await upsertLearner(f, { refunded: isRefund("", f), raw: rec });
    if (!r) skipped++; else if (r.inserted) inserted++; else updated++;
  }
  return { inserted, updated, skipped };
}

// ---------- CSV import ----------
export function parseCsv(text) {
  const rows = [];
  let row = [], field = "", quoted = false;
  const s = String(text || "").replace(/^﻿/, "");
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (quoted) {
      if (c === '"' && s[i + 1] === '"') { field += '"'; i++; }
      else if (c === '"') quoted = false;
      else field += c;
    } else if (c === '"') quoted = true;
    else if (c === ",") { row.push(field); field = ""; }
    else if (c === "\n" || c === "\r") {
      if (c === "\r" && s[i + 1] === "\n") i++;
      row.push(field); field = "";
      if (row.some(v => v.trim() !== "")) rows.push(row);
      row = [];
    } else field += c;
  }
  row.push(field);
  if (row.some(v => v.trim() !== "")) rows.push(row);
  return rows;
}

export async function importCsv(csvText, { platform = "TagMango" } = {}) {
  const rows = parseCsv(csvText);
  if (rows.length < 2) return { inserted: 0, updated: 0, skipped: 0, errors: ["The file has no data rows"] };
  const headers = rows[0].map(h => h.trim().toLowerCase().replace(/[^a-z0-9]+/g, "_").replace(/^_|_$/g, ""));
  let inserted = 0, updated = 0, skipped = 0;
  const errors = [];
  for (let i = 1; i < rows.length; i++) {
    const obj = Object.fromEntries(headers.map((h, j) => [h || `col${j}`, (rows[i][j] ?? "").trim()]));
    const f = extractLearner(obj);
    if (isUnpaid(f)) { skipped++; if (errors.length < 20) errors.push(`Row ${i + 1}: payment ${f.status.toLowerCase()}, not imported`); continue; }
    try {
      const r = await upsertLearner(f, { platform, refunded: isRefund("", f), raw: obj });
      if (!r) { skipped++; if (errors.length < 20) errors.push(`Row ${i + 1}: no email or phone`); }
      else if (r.inserted) inserted++; else updated++;
    } catch (e) {
      skipped++;
      if (errors.length < 20) errors.push(`Row ${i + 1}: ${e.message}`);
    }
  }
  return { inserted, updated, skipped, errors };
}
