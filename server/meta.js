// Meta ads, READ ONLY (Sai 19 Dec: "pull directly from Meta; for the others use the sheets"). Meta gives the money -
// spend, impressions, clicks and its own lead / purchase counts per ad per day. WHO signed up still comes from the sign-up
// sheets (each row carries the ad ID), who came from Zoom, who bought from the sales sheet: Meta never sees the people
// (the ads send them to the website, no Instant Forms - checked 19 Dec). Only GET requests are ever sent to Meta.
import { q, db, insertMany } from "./db.js";

const V = "v23.0";
export const META_SINCE = "2026-09-01"; // the masterclasses we hold start 27 Sep
export const metaConfigured = (env = process.env) => !!(env.META_ACCESS_TOKEN && env.META_AD_ACCOUNTS);
const accountsOf = (env = process.env) => String(env.META_AD_ACCOUNTS || "").split(",").map(s => s.trim()).filter(Boolean).map(a => (a.startsWith("act_") ? a : `act_${a}`));

let ready = null;
/** The two tables, made on first use (not a numbered migration, so it never clashes with other branches' migrations). */
export function ensureMetaTables() {
  ready ||= (async () => {
    await q(`CREATE TABLE IF NOT EXISTS mc_meta_daily (
      day DATE NOT NULL, account_id TEXT NOT NULL, ad_id TEXT NOT NULL, ad_name TEXT, adset_id TEXT, adset_name TEXT,
      campaign_id TEXT, campaign_name TEXT, spend NUMERIC NOT NULL DEFAULT 0, impressions BIGINT NOT NULL DEFAULT 0,
      clicks BIGINT NOT NULL DEFAULT 0, lpv INTEGER NOT NULL DEFAULT 0, leads INTEGER NOT NULL DEFAULT 0, purchases INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY (day, ad_id))`);
    await q(`CREATE INDEX IF NOT EXISTS mc_meta_daily_account ON mc_meta_daily(account_id, day)`);
    await q(`CREATE TABLE IF NOT EXISTS mc_meta_accounts (
      account_id TEXT PRIMARY KEY, name TEXT, currency TEXT, timezone TEXT, market TEXT, synced_at TIMESTAMPTZ, synced_to DATE, error TEXT)`);
    // Each ad's creative (Data container, 21 Dec): what the person saw - video or picture, headline, text, picture link
    await q(`CREATE TABLE IF NOT EXISTS mc_meta_ads (
      ad_id TEXT PRIMARY KEY, ad_name TEXT, kind TEXT, title TEXT, body TEXT, thumbnail_url TEXT, link_url TEXT, error TEXT, synced_at TIMESTAMPTZ)`);
    await q(`ALTER TABLE mc_meta_ads ENABLE ROW LEVEL SECURITY`).catch(() => {});
    await q(`ALTER TABLE mc_meta_daily ENABLE ROW LEVEL SECURITY`).catch(() => {});
    await q(`ALTER TABLE mc_meta_accounts ENABLE ROW LEVEL SECURITY`).catch(() => {});
  })().catch(e => { ready = null; throw e; });
  return ready;
}

/** One GET to the Graph API (the token never leaves the server, never in a log). */
async function graph(pathOrUrl, params = {}, env = process.env, fetchImpl = fetch) {
  const u = new URL(pathOrUrl.startsWith("http") ? pathOrUrl : `https://graph.facebook.com/${V}/${pathOrUrl}`);
  if (!pathOrUrl.startsWith("http")) for (const [k, v] of Object.entries(params)) u.searchParams.set(k, v);
  u.searchParams.set("access_token", env.META_ACCESS_TOKEN);
  const r = await fetchImpl(u, { method: "GET", signal: AbortSignal.timeout(60_000) });
  const j = await r.json().catch(() => ({}));
  if (j.error) throw new Error(`Meta: ${j.error.message || "error"} (${j.error.code || r.status})`);
  return j;
}
/** Every page of a list answer. */
async function graphAll(path, params, env, fetchImpl) {
  const out = [];
  let j = await graph(path, params, env, fetchImpl);
  for (let i = 0; i < 200; i++) { out.push(...(j.data || [])); if (!j.paging?.next) break; j = await graph(j.paging.next, {}, env, fetchImpl); }
  return out;
}
const act = (a, type) => Number(((a || []).find(x => x.action_type === type) || {}).value || 0);
const addDays = (d, n) => new Date(Date.parse(d + "T00:00:00Z") + n * 864e5).toISOString().slice(0, 10);
const todayIst = () => new Date(Date.now() + 330 * 60000).toISOString().slice(0, 10);

/** International = the account named International; every other account runs the India masterclasses (11 am + 8 pm). */
export const marketOfAccount = name => (/international/i.test(name || "") ? "intl" : "india");

/**
 * Read spend per ad per day from Meta into mc_meta_daily. From the day after the last read minus 3 (Meta still moves the
 * last days a little) to today; the first time from META_SINCE. 30 days per request (Meta refuses bigger answers).
 */
export async function syncMeta({ env = process.env, fetchImpl = fetch, since = null, until = null, log = () => {} } = {}) {
  if (!metaConfigured(env)) return { configured: false };
  await ensureMetaTables();
  const out = [];
  for (const id of accountsOf(env)) {
    try {
      const info = await graph(id, { fields: "name,currency,timezone_name" }, env, fetchImpl);
      const prev = (await q(`SELECT synced_to::text AS d FROM mc_meta_accounts WHERE account_id = $1`, [id]))[0];
      let from = since || (prev?.d ? addDays(prev.d, -3) : META_SINCE);
      const to = until || todayIst();
      let rows = 0;
      for (; from <= to; from = addDays(from, 30)) {
        const end = [addDays(from, 29), to].sort()[0];
        const data = await graphAll(`${id}/insights`, { level: "ad", time_increment: 1, time_range: JSON.stringify({ since: from, until: end }), limit: 500,
          fields: "ad_id,ad_name,adset_id,adset_name,campaign_id,campaign_name,spend,impressions,clicks,actions" }, env, fetchImpl);
        await db().tx(async t => {
          await t.query(`DELETE FROM mc_meta_daily WHERE account_id = $1 AND day BETWEEN $2 AND $3`, [id, from, end]);
          await insertMany(t, "mc_meta_daily", ["day", "account_id", "ad_id", "ad_name", "adset_id", "adset_name", "campaign_id", "campaign_name", "spend", "impressions", "clicks", "lpv", "leads", "purchases"],
            data.map(x => [x.date_start, id, x.ad_id, x.ad_name || "", x.adset_id || "", x.adset_name || "", x.campaign_id || "", x.campaign_name || "",
              Number(x.spend || 0), Number(x.impressions || 0), Number(x.clicks || 0), act(x.actions, "landing_page_view"), act(x.actions, "lead"), act(x.actions, "purchase")]));
        });
        rows += data.length;
        log(`${info.name}: ${from} - ${end}: ${data.length} ad-days`);
      }
      await q(`INSERT INTO mc_meta_accounts (account_id, name, currency, timezone, market, synced_at, synced_to, error) VALUES ($1,$2,$3,$4,$5,now(),$6,NULL)
        ON CONFLICT (account_id) DO UPDATE SET name = $2, currency = $3, timezone = $4, market = $5, synced_at = now(), synced_to = $6, error = NULL`,
        [id, info.name, info.currency, info.timezone_name, marketOfAccount(info.name), to]);
      out.push({ account: id, name: info.name, rows });
    } catch (e) {
      await q(`INSERT INTO mc_meta_accounts (account_id, error, synced_at) VALUES ($1, $2, now()) ON CONFLICT (account_id) DO UPDATE SET error = $2, synced_at = now()`, [id, e.message]).catch(() => {});
      out.push({ account: id, error: e.message });
    }
  }
  return { configured: true, accounts: out };
}

/** What one ad showed, from Meta's creative: plain headline / text, whichever way the ad was built. */
export function creativeOf(ad) {
  const c = (ad && ad.creative) || {}, oss = c.object_story_spec || {}, ld = oss.link_data || {}, vd = oss.video_data || {}, af = c.asset_feed_spec || {};
  const first = list => ((list || []).find(x => x && x.text) || {}).text || "";
  const link = ld.link || (vd.call_to_action && vd.call_to_action.value && vd.call_to_action.value.link) || first((af.link_urls || []).map(x => ({ text: x.website_url })));
  return { kind: String(c.object_type || "").toLowerCase() || null, title: c.title || ld.name || vd.title || first(af.titles) || null,
    body: c.body || ld.message || vd.message || first(af.bodies) || null, thumbnail_url: c.thumbnail_url || c.image_url || vd.image_url || null, link_url: link || null };
}

/**
 * Read the creative of every ad we have spend for and have not read yet (one GET per ad; a creative does not change).
 * deadline: stop in time (Vercel / the daily job); the rest is read next time.
 */
export async function syncMetaCreatives({ env = process.env, fetchImpl = fetch, deadline = null, log = () => {} } = {}) {
  if (!metaConfigured(env)) return { configured: false };
  await ensureMetaTables();
  const todo = await q(`SELECT d.ad_id, max(d.ad_name) AS ad_name FROM mc_meta_daily d LEFT JOIN mc_meta_ads a ON a.ad_id = d.ad_id
    WHERE a.ad_id IS NULL OR (a.error IS NOT NULL AND a.synced_at < now() - interval '1 day') GROUP BY d.ad_id ORDER BY max(d.day) DESC`);
  let read = 0, failed = 0;
  for (const t of todo) {
    if (deadline && Date.now() > deadline) break;
    try {
      const ad = await graph(t.ad_id, { fields: "name,creative{object_type,title,body,thumbnail_url,image_url,object_story_spec,asset_feed_spec}" }, env, fetchImpl);
      const c = creativeOf(ad);
      await q(`INSERT INTO mc_meta_ads (ad_id, ad_name, kind, title, body, thumbnail_url, link_url, error, synced_at) VALUES ($1,$2,$3,$4,$5,$6,$7,NULL,now())
        ON CONFLICT (ad_id) DO UPDATE SET ad_name = $2, kind = $3, title = $4, body = $5, thumbnail_url = $6, link_url = $7, error = NULL, synced_at = now()`,
        [t.ad_id, ad.name || t.ad_name || "", c.kind, c.title, c.body, c.thumbnail_url, c.link_url]);
      read++;
    } catch (e) {
      failed++;
      await q(`INSERT INTO mc_meta_ads (ad_id, ad_name, error, synced_at) VALUES ($1,$2,$3,now()) ON CONFLICT (ad_id) DO UPDATE SET error = $3, synced_at = now()`, [t.ad_id, t.ad_name || "", e.message.slice(0, 200)]);
    }
  }
  log(`Meta creatives: ${read} read, ${failed} failed, ${Math.max(0, todo.length - read - failed)} left`);
  return { read, failed, left: Math.max(0, todo.length - read - failed) };
}

/** The ad behind each sheet ad ID (exact or the 15-digit match), with its campaign and creative. */
export async function adsFor(rawIds) {
  const raws = [...new Set(rawIds.map(x => String(x || "").trim()).filter(Boolean))];
  if (!raws.length) return new Map();
  await ensureMetaTables();
  const all = await q(`SELECT d.ad_id, max(d.ad_name) AS ad_name, max(d.adset_name) AS adset, max(d.campaign_name) AS campaign, max(m.name) AS account
    FROM mc_meta_daily d LEFT JOIN mc_meta_accounts m ON m.account_id = d.account_id GROUP BY d.ad_id`);
  const match = adMatcher(all.map(a => a.ad_id)), info = new Map(all.map(a => [a.ad_id, a]));
  const ids = [...new Set(raws.map(match).filter(Boolean))];
  const cre = new Map((ids.length ? await q(`SELECT ad_id, kind, title, body, thumbnail_url, link_url FROM mc_meta_ads WHERE ad_id = ANY($1::text[])`, [ids]) : []).map(c => [c.ad_id, c]));
  const out = new Map();
  for (const r of raws) { const id = match(r); if (id) out.set(r, { adId: id, ...info.get(id), ...(cre.get(id) || {}) }); }
  return out;
}

/**
 * Sheets write a Meta ad ID as a number, so Google Sheets keeps only its first 15 digits (120240381247450095 becomes
 * 120240381247450100). Exact ID first, else the one Meta ad with the same first 15 digits (never a guess between two).
 */
export function adMatcher(adIds) {
  const exact = new Set(adIds), bySig = new Map();
  for (const id of adIds) { const k = String(id).slice(0, 15); bySig.set(k, bySig.has(k) && bySig.get(k) !== id ? null : id); }
  return raw => { const s = String(raw || "").trim(); if (!s) return null; if (exact.has(s)) return s; return /^\d{16,}$/.test(s) ? bySig.get(s.slice(0, 15)) || null : null; };
}

/**
 * Which days' spend belongs to which masterclass: the days after the previous masterclass of the same market up to and
 * including its own day (India = the Sunday 11 am, whose ads also fill the 8 pm Retarget; International = Saturday).
 * days: sorted class days of one market. Returns [{ day, from, to }].
 */
export function adWindows(days) {
  const ds = [...new Set(days)].sort();
  return ds.map((d, i) => ({ day: d, from: i ? addDays(ds[i - 1], 1) : addDays(d, -6), to: d }));
}

/**
 * The ads money for some masterclasses (the page's period / session): spend in their windows per market and per campaign,
 * next to the real people from the sheets who signed up from those ads (registered, came - at 11 am or 8 pm -, bought).
 * keys: masterclass keys ("india:2026-12-13"); people: their saved people (with adId, platform, joined, segment, paid).
 */
export async function adsReport(keys, allKeys, peopleByKey) {
  await ensureMetaTables();
  // only the accounts on the list now (an account taken off, like GoSurila for now, does not show as "not readable")
  const listed = new Set(accountsOf());
  const accts = (await q(`SELECT account_id, name, currency, market, synced_at, synced_to::text AS synced_to, error FROM mc_meta_accounts ORDER BY name`)).filter(a => !listed.size || listed.has(a.account_id));
  if (!accts.length) return { connected: false };
  const marketOfKey = k => (k.startsWith("intl:") ? "intl" : "india");
  const wins = { india: adWindows(allKeys.filter(k => k.startsWith("india:")).map(k => k.split(":")[1])), intl: adWindows(allKeys.filter(k => k.startsWith("intl:")).map(k => k.split(":")[1])) };
  // the windows of the chosen masterclasses (a Retarget shares its India day's window: counted once)
  const chosen = new Map();
  for (const k of keys) { const m = marketOfKey(k), w = wins[m].find(x => x.day === k.split(":")[1]); if (w) chosen.set(`${m}:${w.day}`, { market: m, ...w }); }
  const ranges = [...chosen.values()];
  if (!ranges.length) return { connected: true, accounts: accts, ranges: [], total: null, campaigns: [] };
  const cond = ranges.map((r, i) => `(a.market = $${i * 3 + 1} AND d.day BETWEEN $${i * 3 + 2} AND $${i * 3 + 3})`).join(" OR ");
  const params = ranges.flatMap(r => [r.market, r.from, r.to]);
  const rows = await q(`SELECT a.market, d.campaign_id, max(d.campaign_name) AS campaign_name, max(a.name) AS account, sum(d.spend)::float AS spend,
      sum(d.impressions)::float AS impressions, sum(d.clicks)::float AS clicks, sum(d.lpv)::int AS lpv, sum(d.leads)::int AS leads, sum(d.purchases)::int AS purchases
    FROM mc_meta_daily d JOIN mc_meta_accounts a ON a.account_id = d.account_id WHERE ${cond} GROUP BY 1, 2`, params);
  // every ad we hold, to tie each sheet row's ad ID to its campaign
  const ads = await q(`SELECT DISTINCT ad_id, campaign_id FROM mc_meta_daily`);
  const match = adMatcher(ads.map(a => a.ad_id)), campOf = new Map(ads.map(a => [a.ad_id, a.campaign_id]));
  const camps = new Map(rows.map(r => [r.campaign_id, { ...r, signups: 0, came: 0, bought: 0 }]));
  const total = { spend: 0, impressions: 0, clicks: 0, lpv: 0, leads: 0, purchases: 0, signups: 0, came: 0, bought: 0, unmatched: 0 };
  for (const r of rows) for (const k of ["spend", "impressions", "clicks", "lpv", "leads", "purchases"]) total[k] += r[k];
  // Sai 23 Dec "sources and the spend: the leads must match": the same people as the Sources tab's "Facebook / Instagram
  // ads" row - every masterclass of the period (the 8 pm too), people who had not bought before, by the source group (a
  // row with no platform written but a Facebook / Instagram link counts; a "Meta" platform with another source does not)
  for (const k of keys) {
    for (const p of peopleByKey.get(k) || []) {
      if (!p.registered || p.paid === "already" || p.source !== "Facebook / Instagram ads") continue;
      const came = p.joined || p.segment === "came8pm", bought = p.paid === "paid";
      total.signups++; if (came) total.came++; if (bought) total.bought++;
      const ad = match(p.adId), c = ad && camps.get(campOf.get(ad));
      if (c) { c.signups++; if (came) c.came++; if (bought) c.bought++; } else total.unmatched++;
    }
  }
  return { connected: true, accounts: accts, ranges, total, campaigns: [...camps.values()].sort((a, b) => b.spend - a.spend) };
}
