// CEO command center (Harsh, Google Meet 28 Dec 2026, and his reference site): the morning overview first, then one page
// per part of the business for the team. READ ONLY on every outside service; it reads what the other syncs saved.
//   Spend  = Meta (the Meta API, per ad account; the International account = International) + Google (Suyash's GA Sheet /
//            GA-int, the same as ROAS). Leads = Suyash's "Daily Stats" tabs (FB Leads / YT Leads per day), his own numbers.
//   CPL    = spend ÷ leads, added up first (never an average of CPLs). Blended = India + International together.
//   Webinar ROAS (Harsh) = Silver buyers × value per sale ÷ the webinar's ad spend. The value per sale is a setting:
//            India ₹5,169 (₹6,999 less tax and the free flute, Harsh 28 Dec), International ₹18,445 (his site's baseline).
//   30-day ROAS = the Ads money rule (real Silver money, each sale counted once, for the latest masterclass before it).
// Missing data is null on the page ("—"), never 0. IST dates throughout.
import { q, q1 } from "./db.js";
import { addDays, istDate } from "./time.js";
import { normEmail, phoneKey } from "./match.js";
import { ensureMetaTables } from "./meta.js";
import { ensureGoogleTables } from "./googlespend.js";
import { reportSummary, PAID_DAYS, channelOf } from "./masterclass.js";
import { roasReport, spendOf, groupOf } from "./payments.js";
import * as store from "./store.js";
import { gosurilaNow } from "./gosurila.js";
import { isStaffEmail } from "./model.js";

// ---------------------------------------------------------------- settings (Admin can change every one on the page)
export const CEO_DEFAULTS = {
  valuePerSale: { india: 5169, intl: 18445 }, // Harsh 28 Dec ("5169 ... separate number for International"); his site's Intl value
  showcasePattern: "diamond showcase|flute command journey", // Zoom webinar names that are Diamond showcases
  seedMinMinutes: 60, // Harsh: "minimum cut off ... 60 minutes ... at least one session"
  seedDays: 90,       // "last three months"
  seedBands: [[1, 5], [6, 10], [11, 15], [16, null]],
  hackathonGoalPct: 60, // "we want to grow it to 60% goal"
  classMinutes: 150,  // a masterclass with its doors and Q&A: how long after the start its Zoom data can be pulled
  creativeUrl: "",
  whatsapp: {},       // masterclass key -> people in the WhatsApp group (typed by the team)
  whatsappAt: {}      // masterclass key -> when that count was typed (Kundan review 1 Jan F07: "label it 'typed by team, 27 Dec'")
};
const SETTINGS_KEY = "ceo_settings";
const parse = v => (typeof v === "string" ? JSON.parse(v) : v);

export async function ceoSettings() {
  const row = await q1(`SELECT value FROM settings WHERE key = $1`, [SETTINGS_KEY]);
  const v = row ? parse(row.value) || {} : {};
  return { ...CEO_DEFAULTS, ...v, valuePerSale: { ...CEO_DEFAULTS.valuePerSale, ...(v.valuePerSale || {}) }, whatsapp: { ...(v.whatsapp || {}) }, whatsappAt: { ...(v.whatsappAt || {}) } };
}

/** Check one change from the page; returns the cleaned value or throws a plain-words error. */
export function cleanSetting(name, value) {
  const bad = m => Object.assign(new Error(m), { status: 400 });
  const pos = (x, what, max = 1e7) => { const n = Number(x); if (!Number.isFinite(n) || n < 0 || n > max) throw bad(`${what} must be a number from 0 to ${max}`); return Math.round(n * 100) / 100; };
  switch (name) {
    case "valuePerSale": {
      const out = {};
      for (const m of ["india", "intl"]) if (value?.[m] != null && value[m] !== "") out[m] = pos(value[m], `Value per sale (${m === "intl" ? "International" : "India"})`, 1e6);
      return out;
    }
    case "showcasePattern": {
      const s = String(value || "").trim();
      if (!s || s.length > 200) throw bad("Showcase names: 1 to 200 characters");
      try { new RegExp(s, "i"); } catch { throw bad("Showcase names: use words separated by |"); }
      return s;
    }
    case "seedMinMinutes": return pos(value, "Minutes", 600);
    case "seedDays": { const n = pos(value, "Days", 730); if (n < 7) throw bad("Days: at least 7"); return Math.round(n); }
    case "hackathonGoalPct": return pos(value, "Goal", 100);
    case "classMinutes": { const n = pos(value, "Class length", 600); if (n < 30) throw bad("Class length: at least 30 minutes"); return Math.round(n); }
    case "creativeUrl": {
      const s = String(value || "").trim();
      if (s && !/^https:\/\/[^\s"'<>]+$/i.test(s)) throw bad("Ad Studio link must start with https://");
      return s;
    }
    default: throw bad(`Unknown setting ${name}`);
  }
}

export async function saveCeoSetting(name, value) {
  const cur = await ceoSettings();
  const clean = cleanSetting(name, value);
  const next = { ...cur, [name]: name === "valuePerSale" ? { ...cur.valuePerSale, ...clean } : clean };
  await saveAll(next);
  return next;
}
/** WhatsApp group joins for one masterclass (Harsh: "manual input", the team counts the group). null clears it. */
export async function saveWhatsapp(key, count) {
  if (!/^(india|repeat|intl):\d{4}-\d{2}-\d{2}$/.test(String(key))) throw Object.assign(new Error("Unknown masterclass"), { status: 400 });
  const cur = await ceoSettings();
  if (count == null || count === "") { delete cur.whatsapp[key]; delete cur.whatsappAt[key]; }
  else {
    const n = Number(count);
    if (!Number.isInteger(n) || n < 0 || n > 1e6) throw Object.assign(new Error("WhatsApp joins must be a whole number"), { status: 400 });
    cur.whatsapp[key] = n;
    cur.whatsappAt[key] = new Date().toISOString(); // the page says "typed by the team, <day>" (F07)
  }
  await saveAll(cur);
  return cur.whatsapp;
}
async function saveAll(s) {
  await q(`INSERT INTO settings (key, value) VALUES ($1, $2) ON CONFLICT (key) DO UPDATE SET value = $2`, [SETTINGS_KEY, JSON.stringify(s)]);
}

// ---------------------------------------------------------------- small pure helpers (tested)
const ratio = (a, b) => (a != null && b > 0 ? a / b : null);
export const pctOf = (a, b) => (a != null && b > 0 ? (a / b) * 100 : null);
/** Change in % from b to a (null when b is unknown or 0). */
export const change = (a, b) => (a != null && b > 0 ? ((a - b) / b) * 100 : null);
/** Last day of a month "YYYY-MM". */
export function lastDayOf(month) {
  const [y, m] = month.split("-").map(Number);
  return new Date(Date.UTC(y, m, 0)).toISOString().slice(0, 10);
}
export const prevMonth = month => { const [y, m] = month.split("-").map(Number); return m === 1 ? `${y - 1}-12` : `${y}-${String(m - 1).padStart(2, "0")}`; };

/**
 * The periods of the overview. upTo = the last day counted (the morning view counts up to yesterday, the last full day).
 * mtd = 1st of upTo's month .. upTo; same = the same days of last month (1st .. same day number, or its last day);
 * prevFull = all of last month.
 */
export function monthWindows(upTo) {
  const month = upTo.slice(0, 7), pm = prevMonth(month), pmLast = lastDayOf(pm);
  const sameTo = `${pm}-${upTo.slice(8)}` > pmLast ? pmLast : `${pm}-${upTo.slice(8)}`;
  return { month, mtd: { from: `${month}-01`, to: upTo }, same: { from: `${pm}-01`, to: sameTo }, prevFull: { from: `${pm}-01`, to: pmLast }, prevMonth: pm };
}

/** Dates picked on a page (Sai 29 Dec "every page needs a date filter"): those days, compared with the same number of days just before. */
export function rangeWindows(from, to) {
  const len = Math.round((Date.parse(to) - Date.parse(from)) / 864e5) + 1;
  const same = { from: addDays(from, -len), to: addDays(from, -1) };
  return { custom: true, days: len, month: from.slice(0, 7), mtd: { from, to }, same, prevFull: same, prevMonth: same.from.slice(0, 7) };
}

/**
 * The months that overlap from..to, the first and last cut to the dates (Marketing with dates picked):
 * [{ month: "YYYY-MM", from, to, partial }], partial = not the whole month. Empty when from > to.
 */
export function monthsInRange(from, to) {
  const out = [];
  if (!from || !to || from > to) return out;
  for (let m = from.slice(0, 7); m <= to.slice(0, 7); ) {
    const a = `${m}-01` < from ? from : `${m}-01`, b = lastDayOf(m) > to ? to : lastDayOf(m);
    out.push({ month: m, from: a, to: b, partial: a !== `${m}-01` || b !== lastDayOf(m) });
    const [y, mo] = m.split("-").map(Number);
    m = mo === 12 ? `${y + 1}-01` : `${y}-${String(mo + 1).padStart(2, "0")}`;
  }
  return out;
}

/**
 * Add up daily rows { day, market, meta, google, fbLeads, ytLeads, sheetFb } from..to (market null = both).
 * Spend parts stay null when no day had that source; leads null when no Daily Stats day was there.
 */
export function addUp(rows, from, to, market = null) {
  const t = { meta: null, google: null, fbLeads: null, ytLeads: null, sheetFb: null, days: 0 };
  const add = (k, v) => { if (v != null) t[k] = (t[k] || 0) + v; };
  for (const r of rows) {
    if (r.day < from || r.day > to || (market && r.market !== market)) continue;
    add("meta", r.meta); add("google", r.google); add("fbLeads", r.fbLeads); add("ytLeads", r.ytLeads); add("sheetFb", r.sheetFb);
  }
  const spend = t.meta == null && t.google == null ? null : (t.meta || 0) + (t.google || 0);
  const leads = t.fbLeads == null && t.ytLeads == null ? null : (t.fbLeads || 0) + (t.ytLeads || 0);
  return { from, to, meta: t.meta, google: t.google, spend, fbLeads: t.fbLeads, ytLeads: t.ytLeads, leads, sheetFb: t.sheetFb,
    cpl: ratio(spend, leads), fbCpl: ratio(t.meta, t.fbLeads), ytCpl: ratio(t.google, t.ytLeads) };
}

/**
 * Year to date (Harsh 28 Dec): 1 January of upTo's year .. upTo. Our Meta copy starts on 1 Sep 2026 and the International
 * Google one on 21 Sep, so an earlier day uses the spend Suyash wrote for it in Daily Stats (checked 29 Dec: his Facebook
 * spend is within 0.5% of Meta's own total in every month of 2026). sheetTo = the last day that used the sheet for Facebook; leadsFrom =
 * the first day with leads (International starts on 23 Mar 2026).
 */
export function yearToDate(rows, upTo, market = null) {
  const from = `${upTo.slice(0, 4)}-01-01`;
  const mine = rows.filter(r => r.day >= from && r.day <= upTo && (!market || r.market === market));
  const sheet = mine.filter(r => r.meta == null && r.sheetFb != null).map(r => r.day).sort();
  const led = mine.filter(r => r.fbLeads != null || r.ytLeads != null).map(r => r.day).sort();
  return { ...addUp(mine.map(r => ({ ...r, meta: r.meta ?? r.sheetFb, google: r.google ?? r.sheetYt ?? null })), from, upTo),
    sheetTo: sheet.at(-1) || null, leadsFrom: led[0] || null };
}

/** The ROAS simulator (Harsh's site): leads = spend ÷ CPL → attendees → buyers → revenue; and what each lever must be for the target. */
export function simulate({ spend, cpl, showPct, paidPct, value, extra = 0, other = 0, target = null }) {
  const n = x => (Number.isFinite(Number(x)) ? Number(x) : 0);
  spend = n(spend); cpl = n(cpl); showPct = n(showPct); paidPct = n(paidPct); value = n(value); extra = n(extra); other = n(other);
  const leads = cpl > 0 ? spend / cpl : 0, attendees = leads * showPct / 100, buyers = attendees * paidPct / 100;
  const revenue = buyers * value + extra, roas = spend > 0 ? revenue / spend : null;
  const out = { leads, attendees, buyers, revenue, roas, cac: buyers > 0 ? spend / buyers : null, net: revenue - spend, afterOther: revenue - spend - other, need: null };
  const tg = Number(target);
  if (tg > 0 && spend > 0) {
    const want = tg * spend, fromSales = want - extra; // money the sales must bring
    const perLead = showPct / 100 * paidPct / 100 * value; // money one lead brings
    out.need = {
      revenue: want,
      maxCpl: fromSales <= 0 ? null : perLead > 0 ? spend * perLead / fromSales : null, // CPL at which the leads bring fromSales
      paidPct: fromSales <= 0 ? 0 : leads * showPct / 100 * value > 0 ? fromSales / (leads * showPct / 100 * value) * 100 : null,
      showPct: fromSales <= 0 ? 0 : leads * paidPct / 100 * value > 0 ? fromSales / (leads * paidPct / 100 * value) * 100 : null
    };
  }
  return out;
}

/**
 * Should the masterclass numbers be pulled now (Harsh: "data as soon as the webinar is over", within the hour)? Yes when a
 * masterclass Zoom listed as upcoming has started more than classMinutes ago (so it is over), not more than 12 hours ago,
 * is not pulled yet (not in mc_webinars with people in it: a failed or empty pull is tried again), and the last
 * automatic pull is at least 45 minutes old.
 */
export function masterclassDue(upcoming, pulledIds, lastRunIso, now = Date.now(), classMinutes = CEO_DEFAULTS.classMinutes) {
  if (lastRunIso && now - Date.parse(lastRunIso) < 45 * 60_000) return null;
  return upcoming.find(u => {
    const over = Date.parse(u.start_time) + classMinutes * 60_000;
    return now >= over && now - over <= 12 * 3600_000 && !pulledIds.has(String(u.webinar_id));
  }) || null;
}
export async function masterclassDueNow(now = Date.now()) {
  const s = await ceoSettings();
  const upcoming = await q(`SELECT webinar_id, kind, start_time FROM mc_upcoming WHERE start_time > now() - interval '1 day'`).catch(() => []);
  if (!upcoming.length) return null;
  const pulled = new Set((await q(`SELECT webinar_id FROM mc_webinars WHERE webinar_id = ANY($1::text[]) AND error IS NULL AND participants_count > 0`, [upcoming.map(u => String(u.webinar_id))])).map(r => String(r.webinar_id)));
  const last = await q1(`SELECT value FROM settings WHERE key = 'ceo_autopull'`);
  return masterclassDue(upcoming, pulled, last ? parse(last.value)?.at : null, now, s.classMinutes);
}
export async function markAutoPull(info) {
  await q(`INSERT INTO settings (key, value) VALUES ('ceo_autopull', $1) ON CONFLICT (key) DO UPDATE SET value = $1`, [JSON.stringify({ at: new Date().toISOString(), ...info })]);
}

// ---------------------------------------------------------------- spend + leads per day
/** Each day's Meta spend, Google spend and Daily Stats leads per market, from..to; and how far each source goes. */
export async function dailyMoney(from, to) {
  await ensureMetaTables();
  await ensureGoogleTables();
  const [meta, google, stats, cover] = await Promise.all([
    q(`SELECT a.market, d.day::text AS day, sum(d.spend)::float AS v FROM mc_meta_daily d JOIN mc_meta_accounts a ON a.account_id = d.account_id
       WHERE a.market IS NOT NULL AND d.day BETWEEN $1 AND $2 GROUP BY 1, 2`, [from, to]),
    q(`SELECT market, day::text AS day, spend::float AS v FROM mc_google_daily WHERE day BETWEEN $1 AND $2`, [from, to]),
    q(`SELECT market, day::text AS day, fb_leads AS fb, yt_leads AS yt, fb_spend::float AS fbs, yt_spend::float AS yts FROM mc_daily_stats WHERE day BETWEEN $1 AND $2`, [from, to]),
    coverage()
  ]);
  const by = new Map();
  const at = (m, d) => { const k = `${m}|${d}`; if (!by.has(k)) by.set(k, { day: d, market: m, meta: null, google: null, fbLeads: null, ytLeads: null, sheetFb: null, sheetYt: null }); return by.get(k); };
  for (const r of meta) at(r.market, r.day).meta = r.v;
  for (const r of google) at(r.market, r.day).google = r.v;
  for (const r of stats) { const x = at(r.market, r.day); x.fbLeads = r.fb; x.ytLeads = r.yt; x.sheetFb = r.fbs; x.sheetYt = r.yts; }
  // a day inside a source's read range with no row is ₹0 / 0 leads for it (e.g. no Meta ad ran), not unknown
  for (const x of by.values()) {
    if (x.meta == null && cover.meta[x.market] && x.day >= cover.meta[x.market].first && x.day <= cover.meta[x.market].last) x.meta = 0;
    if (x.google == null && cover.google[x.market] && x.day >= cover.google[x.market].first && x.day <= cover.google[x.market].last) x.google = 0;
  }
  return { rows: [...by.values()], cover };
}

/**
 * What is behind a money number (Sai 29 Dec "every number opens what is behind it"; money is not people, so it opens its
 * rows): days = spend and leads per day for from..to (market null = both); roas = each masterclass in the period with its
 * ads, sales and buyers (the same rows the 30-day ROAS adds up); mc = the days of one masterclass's ad week.
 */
export async function ceoBreakdown({ kind, from, to, market = null, key = null, today = istDate(new Date()) }) {
  const mk = market === "india" || market === "intl" ? market : null;
  const dayRows = async (a, b) => {
    const { rows } = await dailyMoney(a, b);
    const by = new Map();
    for (const r of rows) {
      if (mk && r.market !== mk) continue;
      const x = by.get(r.day) || { day: r.day, meta: null, google: null, fbLeads: null, ytLeads: null };
      const add = (k, v) => { if (v != null) x[k] = (x[k] || 0) + v; };
      add("meta", r.meta); add("google", r.google); add("fbLeads", r.fbLeads); add("ytLeads", r.ytLeads);
      by.set(r.day, x);
    }
    return [...by.values()].sort((p, q2) => q2.day.localeCompare(p.day)).map(x => {
      const spend = x.meta == null && x.google == null ? null : (x.meta || 0) + (x.google || 0);
      const leads = x.fbLeads == null && x.ytLeads == null ? null : (x.fbLeads || 0) + (x.ytLeads || 0);
      return { day: x.day, meta: x.meta, google: x.google, spend, fbLeads: x.fbLeads, ytLeads: x.ytLeads, leads, cpl: ratio(spend, leads) };
    });
  };
  const DAY_COLS = [["day", "Day", "day"], ["meta", "Meta", "rs"], ["google", "Google", "rs"], ["spend", "Spend", "rs"], ["fbLeads", "Facebook leads", "n"], ["ytLeads", "YouTube leads", "n"], ["leads", "Leads", "n"], ["cpl", "Cost per lead", "rs"]];
  if (kind === "days") {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(from || "") || !/^\d{4}-\d{2}-\d{2}$/.test(to || "")) throw Object.assign(new Error("from and to are needed"), { status: 400 });
    return { columns: DAY_COLS, rows: await dayRows(from, to), from, to, market: mk };
  }
  if (kind === "mc") {
    const { rows } = await mcRows();
    const row = rows.find(r => r.key === key);
    if (!row) throw Object.assign(new Error("Masterclass not found"), { status: 404 });
    const sp = (await windowsSpend([groupOf(key)], rows.map(r => r.key))).get(groupOf(key));
    if (!sp?.from) return { columns: DAY_COLS, rows: [], from: row.day, to: row.day, market: row.market === "intl" ? "intl" : "india" };
    const m0 = row.market === "intl" ? "intl" : "india";
    const { rows: money } = await dailyMoney(sp.from, sp.to);
    const days = money.filter(r => r.market === m0).sort((a, b) => b.day.localeCompare(a.day)).map(x => {
      const spend = x.meta == null && x.google == null ? null : (x.meta || 0) + (x.google || 0), leads = x.fbLeads == null && x.ytLeads == null ? null : (x.fbLeads || 0) + (x.ytLeads || 0);
      return { day: x.day, meta: x.meta, google: x.google, spend, fbLeads: x.fbLeads, ytLeads: x.ytLeads, leads, cpl: ratio(spend, leads) };
    });
    return { columns: DAY_COLS, rows: days, from: sp.from, to: sp.to, market: m0 };
  }
  if (kind === "roas") {
    const { rows } = await mcRows();
    const a = from || addDays(today, -29), b = to || today;
    const keys = rows.filter(r => r.day >= a && r.day <= b).map(r => r.key);
    if (!keys.length) return { columns: [], rows: [], from: a, to: b, market: mk };
    const rep = await roasReport(keys, rows.map(r => r.key), { src: "all" });
    const out = rep.groups.filter(g => !mk || g.market === mk).sort((x, y) => y.day.localeCompare(x.day))
      .map(g => ({ day: g.day, market: g.market === "intl" ? "International" : "India", spend: g.spend || null, revenue: g.revenue, buyers: g.buyers, priced: g.buyers - (g.noAmount || 0), roas: g.roas, open: g.open ? "still selling" : "" })); // F30: buyers with an amount beside the ROAS
    return { columns: [["day", "Masterclass", "day"], ["market", "Market", "t"], ["spend", "Ads (its week)", "rs"], ["revenue", "Silver money", "rs"], ["buyers", "Buyers", "n"], ["priced", "With an amount", "n"], ["roas", "ROAS (real money)", "x"], ["open", "", "t"]], rows: out, from: a, to: b, market: mk };
  }
  throw Object.assign(new Error("Unknown breakdown"), { status: 400 });
}

/** First and last day each source holds, per market (null = never read). */
export async function coverage() {
  await ensureMetaTables(); // a brand-new database has neither yet: the overview answered 500
  await ensureGoogleTables();
  const [m, g, s] = await Promise.all([
    q(`SELECT a.market, min(d.day)::text AS first, max(d.day)::text AS last FROM mc_meta_daily d JOIN mc_meta_accounts a ON a.account_id = d.account_id WHERE a.market IS NOT NULL GROUP BY 1`),
    q(`SELECT market, first_day::text AS first, last_day::text AS last FROM mc_google_state WHERE last_day IS NOT NULL`),
    q(`SELECT market, first_day::text AS first, last_day::text AS last, read_at, error, check_note FROM mc_daily_stats_state`).catch(() => [])
  ]);
  const map = rows => Object.fromEntries(rows.filter(r => r.last).map(r => [r.market, { first: r.first, last: r.last }]));
  // Meta's last day = its last synced day (an account can have no ads on the last days)
  const metaTo = await q(`SELECT market, max(synced_to)::text AS last FROM mc_meta_accounts WHERE market IS NOT NULL AND error IS NULL GROUP BY 1`).catch(() => []);
  const meta = map(m);
  for (const r of metaTo) if (meta[r.market] && r.last && r.last > meta[r.market].last) meta[r.market].last = r.last;
  return { meta, google: map(g), stats: map(s), statsState: s };
}
/**
 * Spend check (Harsh 27 Dec: "if something is broken in the spends I should know quickly"). For India and International,
 * the last 3 full days against the usual day (the 7 days before each): a source that stopped (Meta, Google, the Daily
 * Stats leads more than a day behind, or a read error), no spend, Meta or Google at Rs 0 when they usually spend, spend
 * under half or over double, spend with no leads, cost per lead over 1.6 times the usual. Pure (tested).
 */
export function spendChecks(rows, cover, today) {
  const yday = addDays(today, -1), alerts = [];
  const NAME = { meta: "Meta (Facebook) spend", google: "Google spend", stats: "The Daily Stats leads sheet" }, MK = { india: "India", intl: "International" };
  const stale = [];
  for (const src of ["meta", "google", "stats"]) for (const mk of ["india", "intl"]) {
    const c = cover[src]?.[mk];
    if (!c) continue;
    const behind = Math.round((Date.parse(yday) - Date.parse(c.last)) / 864e5);
    if (behind >= 2) stale.push({ kind: "stale", market: mk, day: c.last, behind, text: `${NAME[src]} for ${MK[mk]} stops at ${c.last} (${behind} days behind)` });
  }
  // Sai 1 Jan "why are you showing this": six "stops at 29 Dec" lines for one cause (nothing read since that day) are one line
  if (stale.length > 1 && stale.every(x => x.day === stale[0].day)) alerts.push({ kind: "stale", market: null, day: null, text: `No new spend or leads since ${stale[0].day} (${stale[0].behind} days behind): Meta, Google and the Daily Stats sheet were last read then` });
  else alerts.push(...stale.map(({ behind, ...x }) => x));
  // a source never read at all for a market that spends (29 Dec, first live run: no Daily Stats rows, the check said "up to date")
  for (const mk of ["india", "intl"]) {
    const spends = rows.some(r => r.market === mk && ((r.meta || 0) + (r.google || 0)) > 0);
    if (spends && !cover.stats?.[mk]) alerts.push({ kind: "unread", market: mk, day: null, text: `Leads for ${MK[mk]}: the Daily Stats sheet has not been read yet, so leads and cost per lead show —` });
    if (spends && !cover.meta?.[mk]) alerts.push({ kind: "unread", market: mk, day: null, text: `Meta (Facebook) spend for ${MK[mk]} has not been read yet` });
  }
  for (const s of cover.statsState || []) if (s.error) alerts.push({ kind: "error", market: s.market || s.tab, day: null, text: `The Daily Stats sheet could not be read: ${String(s.error).slice(0, 120)}` });
  const ends = [yday, ...["meta", "google", "stats"].flatMap(k => ["india", "intl"].map(m => cover[k]?.[m]?.last).filter(Boolean))].sort();
  // A last day before yesterday was read while it was still running (a half day), so it is not compared (Sai 1 Jan: "spend
  // fell to Rs 1,04,110 on 29 Dec" was 29 Dec read at midday)
  const last = ends[0] < yday ? addDays(ends[0], -1) : ends[0];
  const days = [addDays(last, -2), addDays(last, -1), last];
  const tot = r => (r.meta == null && r.google == null ? null : (r.meta || 0) + (r.google || 0)), leads = r => (r.fbLeads == null && r.ytLeads == null ? null : (r.fbLeads || 0) + (r.ytLeads || 0));
  const fmt = n => "₹" + Math.round(n).toLocaleString("en-IN");
  for (const mk of ["india", "intl"]) {
    const R = new Map(rows.filter(r => r.market === mk).map(r => [r.day, r]));
    for (const d of days) {
      const r = R.get(d) || { meta: null, google: null, fbLeads: null, ytLeads: null };
      const before = [...Array(7)].map((_, i) => R.get(addDays(d, -(i + 1)))).filter(Boolean);
      const avg = f => { const v = before.map(f).filter(x => x != null); return v.length >= 3 ? v.reduce((a, b) => a + b, 0) / v.length : null; };
      const aS = avg(tot), aM = avg(x => x.meta), aG = avg(x => x.google), aC = avg(x => { const s = tot(x), l = leads(x); return s && l ? s / l : null; });
      const s = tot(r), l = leads(r), at = { market: mk, day: d };
      if (aS != null && aS > 20000 && !s) { alerts.push({ ...at, kind: "nospend", text: `${MK[mk]}: no ad spend on ${d} (usually ${fmt(aS)} a day)` }); continue; }
      if (aM != null && aM > 10000 && !r.meta) alerts.push({ ...at, kind: "meta0", text: `${MK[mk]}: Meta spend ₹0 on ${d} (usually ${fmt(aM)})` });
      if (aG != null && aG > 10000 && !r.google) alerts.push({ ...at, kind: "google0", text: `${MK[mk]}: Google spend ₹0 on ${d} (usually ${fmt(aG)})` });
      if (aS != null && s != null && s > 0 && s < aS * 0.5) alerts.push({ ...at, kind: "drop", text: `${MK[mk]}: spend fell to ${fmt(s)} on ${d} (usually ${fmt(aS)})` });
      if (aS != null && s != null && s > aS * 2) alerts.push({ ...at, kind: "jump", text: `${MK[mk]}: spend jumped to ${fmt(s)} on ${d} (usually ${fmt(aS)})` });
      if (s > 0 && !l && (cover.stats?.[mk]?.last || "") >= d) alerts.push({ ...at, kind: "noleads", text: `${MK[mk]}: ${fmt(s)} spent on ${d} but no leads in the Daily Stats sheet` });
      if (aC != null && s && l && s / l > aC * 1.6) alerts.push({ ...at, kind: "cpl", text: `${MK[mk]}: cost per lead ${fmt(s / l)} on ${d} (usually ${fmt(aC)})` });
    }
  }
  return { days: [days[0], last], alerts };
}

const lastFull = (cover, today) => {
  // the morning view counts up to yesterday, or the last day every source has, whichever is earlier
  const ends = ["meta", "google", "stats"].flatMap(k => ["india", "intl"].map(m => cover[k][m]?.last).filter(Boolean));
  const y = addDays(today, -1);
  return ends.length ? [y, ...ends].sort()[0] : y;
};

// ---------------------------------------------------------------- masterclass rows
async function mcRows() {
  const s = await reportSummary();
  return { rows: s.rows, builtAt: s.builtAt, syncedAt: s.syncedAt, upcoming: s.upcoming || [] };
}
/** The latest masterclass of a market that has started (key "india:..." / "intl:..."). */
export function latestKey(rows, market, nowIso = new Date().toISOString()) {
  return rows.filter(r => r.market === market && r.start <= nowIso).sort((a, b) => b.start.localeCompare(a.start))[0]?.key || null;
}

/**
 * Per masterclass, from its saved people: heard the pitch, in the room when payments opened (the offer), stayed 45+ min
 * but left before the pitch, 60+ min and did not buy, and the minutes bands. Already customers count in "came" only.
 */
export async function attentionOf(keys) {
  if (!keys.length) return new Map();
  const rows = await q(`SELECT r.key, r.row->>'payOpen' AS pay,
      count(*) FILTER (WHERE (p.v->>'joined')::boolean) AS came,
      count(*) FILTER (WHERE p.v->>'pitch' = 'heard') AS heard,
      count(*) FILTER (WHERE (p.v->>'joined')::boolean AND (p.v->>'minutes')::int >= 45 AND coalesce(p.v->>'pitch', '') <> 'heard') AS left45,
      count(*) FILTER (WHERE (p.v->>'joined')::boolean AND (p.v->>'minutes')::int >= 60 AND p.v->>'paid' NOT IN ('paid', 'already')) AS nobuy60,
      count(*) FILTER (WHERE (p.v->>'joined')::boolean AND EXISTS (SELECT 1 FROM jsonb_array_elements(p.v->'iv') x
        WHERE (x->>0)::float <= extract(epoch FROM (r.row->>'payOpen')::timestamptz) * 1000 AND (x->>1)::float > extract(epoch FROM (r.row->>'payOpen')::timestamptz) * 1000)) AS offer,
      count(*) FILTER (WHERE (p.v->>'joined')::boolean AND (p.v->>'minutes')::int < 15) AS b0,
      count(*) FILTER (WHERE (p.v->>'joined')::boolean AND (p.v->>'minutes')::int BETWEEN 15 AND 29) AS b15,
      count(*) FILTER (WHERE (p.v->>'joined')::boolean AND (p.v->>'minutes')::int BETWEEN 30 AND 44) AS b30,
      count(*) FILTER (WHERE (p.v->>'joined')::boolean AND (p.v->>'minutes')::int BETWEEN 45 AND 59) AS b45,
      count(*) FILTER (WHERE (p.v->>'joined')::boolean AND (p.v->>'minutes')::int BETWEEN 60 AND 89) AS b60,
      count(*) FILTER (WHERE (p.v->>'joined')::boolean AND (p.v->>'minutes')::int >= 90) AS b90
    FROM mc_report r, jsonb_array_elements(r.people) AS p(v) WHERE r.key = ANY($1::text[]) GROUP BY r.key, r.row->>'payOpen'`, [keys]);
  const num = x => Number(x) || 0;
  return new Map(rows.map(r => [r.key, { came: num(r.came), heard: num(r.heard), offer: r.pay ? num(r.offer) : null, left45: num(r.left45), nobuy60: num(r.nobuy60),
    bands: [["Under 15 min", num(r.b0)], ["15–29 min", num(r.b15)], ["30–44 min", num(r.b30)], ["45–59 min", num(r.b45)], ["60–89 min", num(r.b60)], ["90+ min", num(r.b90)]] }]));
}

/** The people behind one attention number of a masterclass (the same tests as attentionOf). */
export const MC_SEGS = {
  registered: p => p.registered, missed: p => p.registered && !p.joined, // the By source table's Registered / Missed (29 Dec)
  // Kundan review 1 Jan F07 "registered -> came + missed + walk-ins as a visible row": registered who came, and walk-ins
  // (came through the link, not on the Zoom registration list), so registered = regCame + missed and came = regCame + walkIn
  regCame: p => p.registered && p.joined, walkIn: p => !p.registered && p.joined,
  came: p => p.joined, heard: p => p.pitch === "heard",
  left45: p => p.joined && p.minutes >= 45 && p.pitch !== "heard",
  nobuy60: p => p.joined && p.minutes >= 60 && p.paid !== "paid" && p.paid !== "already",
  paid: p => p.paid === "paid"
};
export const MC_BANDS = [[0, 14], [15, 29], [30, 44], [45, 59], [60, 89], [90, null]];
export async function masterclassPeople(key, seg, ch = null) {
  const r = await q1(`SELECT row, people FROM mc_report WHERE key = $1`, [key]);
  if (!r) return [];
  const row = parse(r.row), ppl = (parse(r.people) || []).filter(p => !ch || channelOf(p.source) === ch); // ch = one row of By source
  let test = MC_SEGS[seg];
  if (seg === "offer") { const t = Date.parse(row.payOpen); test = p => p.joined && (p.iv || []).some(([a, b]) => a <= t && b > t); }
  const bm = /^band(\d)$/.exec(seg);
  if (bm && MC_BANDS[bm[1]]) { const [a, b] = MC_BANDS[bm[1]]; test = p => p.joined && p.minutes >= a && (b == null || p.minutes <= b); }
  if (!test) throw Object.assign(new Error("Unknown group"), { status: 400 });
  return ppl.filter(test).sort((a, b) => (b.minutes || 0) - (a.minutes || 0))
    .map(p => ({ name: p.name, email: p.email, phone: p.phone, minutes: p.minutes, source: p.source, paid: p.paid }));
}

const SRC_ROWS =[["fb", "Facebook / Instagram"], ["yt", "YouTube / Google"], ["organic", "Organic"], ["zoom", "Zoom only"], ["other", "Other"]];
/**
 * One masterclass the way Harsh's team report shows it: per source registered / missed / came / paid, the value of the
 * sales (buyers × value per sale), the ads of its window (Facebook = Meta, YouTube = Google), ROAS, cost per sign-up.
 * spend: { meta, google } of the market's window (India 11 am + its 8 pm share it, so the 8 pm row has none of its own).
 */
export function webinarView(row, spend, value, att = null, whatsapp = null, whatsappAt = null) {
  const sp = { fb: spend?.meta ?? null, yt: spend?.google ?? null };
  const src = SRC_ROWS.map(([ch, label]) => {
    const b = row.bySrc?.[ch] || {};
    const reg = b.registered || 0, came = b.joined || 0, paid = b.paid || 0, s = sp[ch] ?? (ch === "fb" || ch === "yt" ? null : 0), rev = value != null ? paid * value : null;
    return { ch, label, registered: reg, missed: b.missed || 0, came, paid, showPct: pctOf(came, reg), paidPct: pctOf(paid, came), revenue: rev,
      spend: ch === "fb" || ch === "yt" ? s : null, roas: (ch === "fb" || ch === "yt") ? ratio(rev, s) : null, cpl: (ch === "fb" || ch === "yt") ? ratio(s, reg) : null };
  }).filter(r => r.registered || r.came || r.paid || r.ch === "fb" || r.ch === "yt");
  const total = spend ? (spend.meta || 0) + (spend.google || 0) : null, revenue = value != null ? (row.paid || 0) * value : null;
  return {
    key: row.key, day: row.day, market: row.market, start: row.start, pitchAt: row.pitch, payOpen: row.payOpen,
    registered: row.registered, came: row.joined, missed: row.missed, paid: row.paid, already: row.already, avgMin: row.avgMin, peak: row.peak,
    showPct: pctOf(row.joined, row.registered), paidPct: pctOf(row.paid, row.joined), leadToPaidPct: pctOf(row.paid, row.registered),
    heard: att?.heard ?? null, pitchPct: att ? pctOf(att.heard, row.joined) : null, offer: att?.offer ?? null, offerPct: att && att.offer != null ? pctOf(att.offer, att.heard) : null,
    left45: att?.left45 ?? null, nobuy60: att?.nobuy60 ?? null, bands: att?.bands || null,
    whatsapp, whatsappAt: whatsapp == null ? null : whatsappAt || null, whatsappPct: pctOf(whatsapp, row.registered),
    // F07: the row that makes the funnel add up - registered = came (of them) + missed; came = that + walk-ins
    regCame: (row.registered || 0) - (row.missed || 0), walkIns: Math.max(0, (row.joined || 0) - ((row.registered || 0) - (row.missed || 0))),
    spend: total, metaSpend: spend?.meta ?? null, googleSpend: spend?.google ?? null, googleMissing: !!spend && spend.google == null, window: spend ? { from: spend.from, to: spend.to } : null,
    value, revenue, roas: ratio(revenue, total), cpl: ratio(total, row.registered), costPerCame: ratio(total, row.joined), cac: ratio(total, row.paid),
    net: revenue != null && total != null ? revenue - total : null, sources: src
  };
}

async function windowsSpend(groupKeys, allKeys) {
  const metaOn = Number((await q(`SELECT count(*)::int AS n FROM mc_meta_accounts WHERE market IS NOT NULL`))[0].n) > 0;
  return spendOf(groupKeys, allKeys, metaOn);
}

/** Masterclass page: the latest (or chosen) masterclass of a market, its 8 pm repeat, and the history table. */
export async function ceoMasterclass({ market = "india", key = null, from = null, to = null } = {}) {
  const s = await ceoSettings(), { rows, builtAt } = await mcRows();
  market = market === "intl" ? "intl" : "india";
  // dates picked (29 Dec): only the masterclasses held inside them; the default one = the latest up to the To day
  const picked = !!(from && to && from <= to);
  const mine = rows.filter(r => r.market === market && (!picked || (r.day >= from && r.day <= to))).sort((a, b) => b.start.localeCompare(a.start));
  const main = (key && mine.find(r => r.key === key)) || mine.find(r => r.start <= new Date().toISOString()) || null;
  const allKeys = rows.map(r => r.key);
  const groups = [...new Set(mine.map(r => groupOf(r.key)))];
  const spend = await windowsSpend(groups, allKeys);
  const att = await attentionOf([...mine.map(r => r.key), ...(market === "india" ? mine.map(r => `repeat:${r.day}`) : [])]);
  const value = s.valuePerSale[market] ?? null;
  const repeatOf = day => rows.find(r => r.key === `repeat:${day}`) || null;
  const history = mine.map(r => {
    const v = webinarView(r, spend.get(groupOf(r.key)), value, att.get(r.key), s.whatsapp[r.key] ?? null, s.whatsappAt[r.key]);
    const rp = market === "india" ? repeatOf(r.day) : null;
    return { ...v, sources: undefined, repeat: rp ? { key: rp.key, registered: rp.registered, came: rp.joined, paid: rp.paid } : null };
  });
  let view = null, repeat = null;
  if (main) {
    view = webinarView(main, spend.get(groupOf(main.key)), value, att.get(main.key), s.whatsapp[main.key] ?? null, s.whatsappAt[main.key]);
    view.curve = await curveOf(main.key);
    const rp = market === "india" ? repeatOf(main.day) : null;
    if (rp) {
      const ra = att.get(rp.key);
      // the 8 pm repeat has no ads of its own: its sales are added to the same day's spend (Harsh: "revised ROAS")
      repeat = { ...webinarView(rp, null, value, ra, s.whatsapp[rp.key] ?? null, s.whatsappAt[rp.key]), spend: null, roas: null, cpl: null, costPerCame: null, cac: null, net: null };
      repeat.curve = await curveOf(rp.key);
      repeat.revisedRoas = ratio(((main.paid || 0) + (rp.paid || 0)) * (value || 0), view.spend);
    }
  }
  return { market, value, builtAt, view, repeat, history, keys: mine.map(r => ({ key: r.key, day: r.day })), range: picked ? { from, to } : null };
}
async function curveOf(key) {
  const r = await q1(`SELECT curve FROM mc_report WHERE key = $1`, [key]);
  return r ? parse(r.curve) : null;
}

// ---------------------------------------------------------------- morning overview
export async function ceoOverview({ today = istDate(new Date()), from = null, to = null } = {}) {
  const s = await ceoSettings();
  const cover0 = await coverage();
  const full0 = lastFull(cover0, today), custom = !!(from && to && from <= to);
  // dates picked: up to the To day, but not past the last full day of spend (a later To day has no spend yet)
  const upTo = custom ? (to < full0 ? to : from > full0 ? to : full0) : full0, w = custom ? rangeWindows(from, upTo) : monthWindows(upTo);
  const { rows: money, cover } = await dailyMoney([w.same.from, w.prevFull.from, `${upTo.slice(0, 4)}-01-01`].sort()[0], upTo); // + year to date (Ganesh 29 Dec)
  const part = (win, mk = null) => addUp(money, win.from, win.to, mk);
  const block = mk => ({ mtd: part(w.mtd, mk), same: part(w.same, mk), prevFull: part(w.prevFull, mk), ytd: yearToDate(money, upTo, mk) });
  const overall = block(null), india = block("india"), intl = block("intl");

  // 30-day ROAS: the Ads money rule over the masterclasses of the last 30 days
  const { rows } = await mcRows();
  // the masterclasses of the dates picked, else of the last 30 days
  const from30 = custom ? from : addDays(today, -29), to30 = custom ? to : today;
  const keys30 = rows.filter(r => r.day >= from30 && r.day <= to30).map(r => r.key);
  let roas30 = null;
  try { roas30 = keys30.length ? await roasReport(keys30, rows.map(r => r.key), { src: "all" }) : null; } catch (e) { roas30 = { error: e.message }; }
  // noAmount (Kundan review 1 Jan F30): buyers with no amount anywhere are in buyers but not in revenue, so the page shows
  // "N of M buyers with an amount" beside the ROAS
  const r30 = T => (T ? { spend: T.spend, revenue: T.revenue, roas: T.roas, buyers: T.buyers, noAmount: T.noAmount || 0, masterclasses: T.masterclasses, open: T.open, noSpend: T.noSpend } : null);

  const latest = {};
  for (const mk of ["india", "intl"]) {
    const k = latestKey(rows, mk, custom && to < today ? new Date(Date.parse(to + "T23:59:59+05:30")).toISOString() : undefined); // the latest up to the To day
    if (!k) { latest[mk] = null; continue; }
    const row = rows.find(r => r.key === k);
    const sp = (await windowsSpend([groupOf(k)], rows.map(r => r.key))).get(groupOf(k));
    const att = (await attentionOf([k])).get(k);
    const v = webinarView(row, sp, s.valuePerSale[mk] ?? null, att, s.whatsapp[k] ?? null);
    latest[mk] = { key: k, day: v.day, came: v.came, paid: v.paid, registered: v.registered, showPct: v.showPct, paidPct: v.paidPct, pitchPct: v.pitchPct, roas: v.roas,
      spend: v.spend, revenue: v.revenue, window: v.window, open: addDays(v.day, PAID_DAYS) >= today };
  }

  const [hackathon, gosurila, diamond, opps] = await Promise.all([
    hackathonBox(s).catch(e => ({ error: e.message })),
    gosurilaBox(today).catch(e => ({ error: e.message })),
    diamondBox(s, today).catch(e => ({ error: e.message })),
    opportunityCounts({ market: null, from: custom ? from : addDays(today, -59), to: custom ? to : today }).catch(e => ({ error: e.message }))
  ]);
  return {
    today, upTo, windows: w, cover,
    spend: overall, markets: { india: { ...india, roas30: r30(roas30?.byMarket?.india), latest: latest.india }, intl: { ...intl, roas30: r30(roas30?.byMarket?.intl), latest: latest.intl } },
    roas30: r30(roas30?.total), roas30Error: roas30?.error || null,
    roasWindow: { from: from30, to: to30 },
    spendCheck: await (async () => { try { const t = full0; const { rows: r } = await dailyMoney(addDays(t, -12), addDays(today, -1)); return spendChecks(r, cover0, today); } catch (e) { return { error: e.message, alerts: [] }; } })(),
    hackathon, gosurila, diamond: { ...diamond, unpaid60: opps?.ge60unpaid ?? null, unpaidWindow: { from: custom ? from : addDays(today, -59), to: custom ? to : today } },
    valuePerSale: s.valuePerSale
  };
}

/** Marketing & spends: each month's spend / leads / CPL, per market and per platform, and the daily CPL line. */
export async function ceoMarketing({ today = istDate(new Date()), months = 6, from = null, to = null } = {}) {
  const cover0 = await coverage();
  const full0 = lastFull(cover0, today), custom = !!(from && to && from <= to);
  // dates picked: up to the To day, but not past the last full day of spend (same rule as the Morning overview)
  const upTo = custom ? (to < full0 ? to : from > full0 ? to : full0) : full0;
  let cuts;
  if (custom) cuts = monthsInRange(from, upTo);
  else {
    const n = Math.max(1, Math.min(24, Number(months) || 6));
    const list = [upTo.slice(0, 7)];
    while (list.length < n) list.unshift(prevMonth(list[0]));
    cuts = list.map(m => ({ month: m, from: `${m}-01`, to: m === upTo.slice(0, 7) ? upTo : lastDayOf(m) }));
  }
  const start = cuts[0].from;
  const { rows: money, cover } = await dailyMoney(start, upTo);
  const metaFirst = ["india", "intl"].map(m => cover.meta[m]?.first).filter(Boolean).sort()[0] || null;
  // a period that starts before Meta was read has an unknown Facebook spend (never a too-small total)
  const block = (a, b) => {
    const metaKnown = metaFirst && metaFirst <= a;
    const fix = x => (metaKnown ? x : { ...x, meta: null, spend: null, cpl: null, fbCpl: null });
    return { overall: fix(addUp(money, a, b)), india: fix(addUp(money, a, b, "india")), intl: fix(addUp(money, a, b, "intl")) };
  };
  const monthsOut = cuts.map(c => ({ month: c.month, partial: c.from !== `${c.month}-01` || c.to !== lastDayOf(c.month), from: c.from, to: c.to, ...block(c.from, c.to) }));
  // daily CPL line (7-day running) per market, for the graph
  const days = [];
  for (let d = start; d <= upTo; d = addDays(d, 1)) days.push(d);
  // a 7-day window that starts before Meta was read has an unknown spend: no point (never a Google-only CPL)
  const roll = mk => days.map(d => { if (!metaFirst || addDays(d, -6) < metaFirst) return null; const a = addUp(money, addDays(d, -6), d, mk); return a.cpl == null ? null : Math.round(a.cpl); });
  return { upTo, months: monthsOut, cover, statsState: cover.statsState,
    range: custom ? { from, to: upTo, asked: to, ...block(from, upTo) } : null, line: { days, india: roll("india"), intl: roll("intl"), overall: roll(null) } };
}

// ---------------------------------------------------------------- Hackathon + GoSurila boxes
async function hackathonBox(s) {
  const batches = await store.listBatches();
  const curId = await store.defaultBatchId();
  if (curId == null) return null;
  const cur = batches.find(b => b.id === curId);
  const h = await store.health(curId, "All");
  const card =(fl, key, off = 0) => { const c = h?.[fl]?.cards?.[key]; return c && c.week ? { week: c.week + off, came: c.came, base: c.base, firstWeek: c.firstWeek + off, pct: pctOf(c.came, c.base), avgMinutes: c.avgMinutes } : null; };
  const flute = (fl, off) => h?.[fl] ? { week: h[fl].week + off, learning: card(fl, "learning", off), riyaz: card(fl, "practice", off), sur: card(fl, "qa", off) } : null;
  const straight = flute("straight", 0), side = flute("side", 7);
  // the same people as the W3 card (everyone who joined the Sunday class, matched to a learner or not)
  const b2 = h?.straight?.cards?.learning?.back2;
  const w2 = b2 ? { came: b2.came, of: b2.of, pct: pctOf(b2.came, b2.of) } : null;
  // the last Straight group that finished its 7 weeks: its week 7 Sunday class against its week 1, counted the same way
  let lastW7 = null;
  for (const b of [...batches].reverse()) {
    if (b.startDate >= (cur?.startDate || "9999")) continue;
    const ph = await store.health(b.id, "All"), c = ph?.straight?.cards?.learning;
    if (c && c.week === 7 && c.base) { lastW7 = { batch: b.name, batchId: b.id, w7: c.came, w1: c.base, pct: pctOf(c.came, c.base), goal: s.hackathonGoalPct }; break; }
  }
  const sum = k => [straight?.[k]?.came, side?.[k]?.came].filter(x => x != null);
  const tot = k => (sum(k).length ? sum(k).reduce((a, b) => a + b, 0) : null);
  // Harsh: "is the retention better in international markets, within India how is the behaviour?" - the same learning
  // cards with the Region filter (India / Overseas, by phone), so each side is counted exactly like the Hackathon page
  const byRegion = {};
  for (const rg of ["India", "Overseas"]) {
    const hr = await store.health(curId, rg).catch(() => null);
    const rc = (fl, off) => { const c = hr?.[fl]?.cards?.learning; return c && c.week ? { week: c.week + off, came: c.came, base: c.base, firstWeek: c.firstWeek + off, pct: pctOf(c.came, c.base) } : null; };
    byRegion[rg === "India" ? "india" : "intl"] = { straight: rc("straight", 0), side: rc("side", 7) };
  }
  return { batch: cur?.name || null, batchId: curId, straight, side, w2, lastW7, byRegion, totals: { learning: tot("learning"), riyaz: tot("riyaz"), sur: tot("sur") } };
}

/**
 * GoSurila (from the saved copy; never waits for GoSurila): active learners yesterday against the 7 days before, the
 * evaluations done yesterday, learners active this month so far against the same days last month, minutes per active
 * learner yesterday. Active on a day = GoSurila's daily activity row for them (app opened or minutes > 0).
 */
export function gosurilaDays(byEmail, today, copyDay = null) {
  const dayNum = d => Math.round(Date.parse(d + "T00:00:00Z") / 864e5);
  // the last full day the copy holds: yesterday, or the day before the copy was saved when it is older (never a false 0)
  const y = copyDay && addDays(copyDay, -1) < addDays(today, -1) ? addDays(copyDay, -1) : addDays(today, -1), yN = dayNum(y);
  const mFrom = dayNum(`${y.slice(0, 7)}-01`), w = monthWindows(y), pFrom = dayNum(w.same.from), pTo = dayNum(w.same.to);
  const dau = new Map(), mins = new Map(), evals = new Map(), mau = new Set(), pmau = new Set();
  const istDayOfMin = t => Math.floor((t + 330) / 1440);
  for (const [email, p] of byEmail) {
    for (const [d, mn] of p.a || []) {
      dau.set(d, (dau.get(d) || 0) + 1); mins.set(d, (mins.get(d) || 0) + (mn || 0));
      if (d >= mFrom && d <= yN) mau.add(email);
      if (d >= pFrom && d <= pTo) pmau.add(email);
    }
    for (const e of p.e || []) { const d = istDayOfMin(e[2]); evals.set(d, (evals.get(d) || 0) + 1); }
  }
  const avg7 = map => { let t = 0; for (let d = yN - 7; d < yN; d++) t += map.get(d) || 0; return t / 7; };
  const active = dau.get(yN) || 0;
  return {
    day: y, active, activeAvg7: avg7(dau), activeChange: change(active, avg7(dau)),
    evals: evals.get(yN) || 0, evalsAvg7: avg7(evals), evalsChange: change(evals.get(yN) || 0, avg7(evals)),
    mau: mau.size, mauPrev: pmau.size, mauChange: change(mau.size, pmau.size), mauFrom: `${y.slice(0, 7)}-01`, mauPrevWindow: w.same,
    minutesPerActive: active ? (mins.get(yN) || 0) / active : null,
    hasActivity: dau.size > 0, stale: y !== addDays(today, -1)
  };
}
async function gosurilaBox(today) {
  const g = await gosurilaNow();
  if (!g.configured) return { configured: false };
  if (!g.data) return { configured: true, loading: g.loading, at: null };
  return { configured: true, at: g.at, ...gosurilaDays(g.data.byEmail, today, istDate(g.at)) };
}

// ---------------------------------------------------------------- Diamond
async function diamondMembers() {
  const rows = await q(`SELECT email, phone FROM learners WHERE status = 'paid' AND product ILIKE '%diamond%'`);
  const ids = new Set();
  for (const r of rows) { const e = normEmail(r.email), p = phoneKey(r.phone); if (e) ids.add(`e:${e}`); if (p) ids.add(`p:${p}`); }
  return ids;
}
/** Each Diamond showcase on Zoom (names matched by the showcase setting): registered and came (Diamond bought: not known yet). */
export async function showcases(pattern) {
  const re = new RegExp(pattern, "i");
  const webs = (await q(`SELECT uuid, webinar_id, topic, start_time FROM mc_webinars ORDER BY start_time`)).filter(w => re.test(w.topic || ""));
  if (!webs.length) return [];
  const regs = await q(`SELECT webinar_id, email, phone FROM mc_registrants WHERE webinar_id = ANY($1::text[])`, [webs.map(w => w.webinar_id)]);
  const parts = await q(`SELECT uuid, name, email, join_time, leave_time FROM mc_participants WHERE uuid = ANY($1::text[])`, [webs.map(w => w.uuid)]);
  const regInfo = new Map(); // email -> { name, phone } from the registrations, for the people lists
  for (const r of await q(`SELECT email, name, phone FROM mc_registrants WHERE webinar_id = ANY($1::text[])`, [webs.map(w => w.webinar_id)])) { const e = normEmail(r.email); if (e && !regInfo.has(e)) regInfo.set(e, { name: r.name, phone: r.phone }); }
  // one showcase = one webinar on one day (13 Dec ran twice under one ID: the people of both runs, its registrants once)
  const runs = new Map();
  for (const w of webs) { const k = `${w.webinar_id}|${istDate(w.start_time)}`; if (!runs.has(k)) runs.set(k, { ...w, uuids: [] }); runs.get(k).uuids.push(w.uuid); }
  const usedReg = new Set();
  return [...runs.values()].map(w => {
    const day = istDate(w.start_time);
    const reg = usedReg.has(w.webinar_id) ? [] : regs.filter(r => r.webinar_id === w.webinar_id);
    usedReg.add(w.webinar_id);
    const mins = new Map(), names = new Map();
    for (const p of parts.filter(x => w.uuids.includes(x.uuid))) { const e = normEmail(p.email); if (!e || isStaffEmail(e)) continue; /* our own hosts never count */ mins.set(e, (mins.get(e) || 0) + Math.max(0, (Date.parse(p.leave_time) - Date.parse(p.join_time)) / 60000)); if (p.name && !names.has(e)) names.set(e, p.name); }
    const came = new Set([...mins].filter(([, m]) => m >= 1).map(([e]) => e));
    const regSet = new Set(reg.map(r => normEmail(r.email)).filter(e => e && !isStaffEmail(e)));
    const person = e => ({ name: regInfo.get(e)?.name || names.get(e) || "", email: e, phone: regInfo.get(e)?.phone || "", minutes: Math.round(mins.get(e) || 0) });
    const lists = { registered: () => [...regSet].map(person), came: () => [...came].map(person), missed: () => [...regSet].filter(e => !came.has(e)).map(person) };
    // Diamond bought: unknown (null), never 0. A TagMango learner row lists all their products with ONE date, their first
    // payment (checked 28 Dec), the payment gateways show no Diamond payments, and the sales sheets are Silver only, so
    // there is no dated Diamond purchase to tie to a showcase yet (Harsh takes deposits).
    return { uuid: w.uuid, topic: w.topic, day, registered: regSet.size || null, came: came.size, bought: null, showPct: pctOf(came.size, regSet.size), paidPct: null, attendees: came, lists };
  });
}

/**
 * Who to invite to Diamond (Harsh 28 Dec): Silver learners active in the Hackathon in the last seedDays days (at least one
 * session where they stayed seedMinMinutes+), not Diamond already; banded by how many such sessions they had (1–5,
 * 6–10, 11–15, 16+), and whether they ever came to a Diamond showcase. Per market (India / International by phone).
 */
export async function diamondSeeding({ market = null, today = istDate(new Date()), withPeople = false, band = null, kind = null } = {}) {
  const s = await ceoSettings();
  const from = addDays(today, -(s.seedDays - 1));
  const batches = await store.listBatches();
  const diamond = await diamondMembers();
  const shows = await showcases(s.showcasePattern);
  const showEmails = new Set(shows.flatMap(x => [...x.attendees]));
  const people = new Map(); // person key -> { name, email, phone, region, sessions }
  for (const b of batches) {
    const m = await store.getBatchModel(b.id);
    if (!m) continue;
    const byId = new Map((m.learners || []).map(l => [l.id, l]));
    for (const sess of m.sessions || []) {
      if (sess.status !== "Synced" || sess.date < from || sess.date > today) continue;
      for (const p of m.sessionDetail.get(sess.id)?.participants || []) {
        if (p.learnerId == null || p.totalMinutes < s.seedMinMinutes) continue;
        const l = byId.get(p.learnerId);
        if (!l || l.status === "refunded") continue;
        const key = normEmail(l.email) ? `e:${normEmail(l.email)}` : phoneKey(l.phone) ? `p:${phoneKey(l.phone)}` : `id:${l.id}`;
        if (!people.has(key)) people.set(key, { name: l.name, email: l.email || "", phone: l.phone || "", region: l.region || p.region || "Unknown", sessions: new Set() });
        people.get(key).sessions.add(sess.id);
      }
    }
  }
  const isIntl = r => r && r !== "India" && r !== "Unknown";
  const rows = [...people.values()].filter(p => !diamond.has(`e:${normEmail(p.email)}`) && !(phoneKey(p.phone) && diamond.has(`p:${phoneKey(p.phone)}`)))
    .filter(p => !market || (market === "intl" ? isIntl(p.region) : !isIntl(p.region)))
    .map(p => ({ ...p, sessions: p.sessions.size, showcase: showEmails.has(normEmail(p.email)) }));
  const bands = s.seedBands.map(([a, b]) => {
    const inB = rows.filter(p => p.sessions >= a && (b == null || p.sessions <= b));
    return { from: a, to: b, active: inB.length, showcase: inB.filter(p => p.showcase).length, none: inB.filter(p => !p.showcase).length };
  });
  const out = { from, to: today, minMinutes: s.seedMinMinutes, days: s.seedDays, active: rows.length, showcase: rows.filter(p => p.showcase).length, none: rows.filter(p => !p.showcase).length, bands };
  if (withPeople) {
    const bd = band != null ? s.seedBands[Number(band)] : null;
    out.people = rows.filter(p => !bd || (p.sessions >= bd[0] && (bd[1] == null || p.sessions <= bd[1])))
      .filter(p => kind === "showcase" ? p.showcase : kind === "none" ? !p.showcase : true)
      .sort((a, b) => b.sessions - a.sessions || String(a.name).localeCompare(String(b.name)))
      .map(p => ({ name: p.name, email: p.email, phone: p.phone, region: p.region, sessions: p.sessions, showcase: p.showcase }));
  }
  return out;
}
async function diamondBox(s, today) {
  const shows = await showcases(s.showcasePattern);
  const last = shows.filter(x => x.day <= today).at(-1) || null;
  const seed = await diamondSeeding({ today }).catch(() => null);
  return { last: last ? { uuid: last.uuid, day: last.day, topic: last.topic, registered: last.registered, came: last.came, bought: last.bought, showPct: last.showPct, paidPct: last.paidPct } : null,
    activeNoShowcase: seed ? seed.none : null, active: seed ? seed.active : null };
}
/**
 * Came to a showcase but not Diamond yet (Harsh: "how many have joined our Diamond showcase but not yet paid"): the people
 * who came, minus TagMango's paid Diamond members (by email or phone). Needs no purchase dates, so it is known now.
 */
const notDiamond = (diamond, p) => !diamond.has(`e:${normEmail(p.email)}`) && !(phoneKey(p.phone) && diamond.has(`p:${phoneKey(p.phone)}`));
/** Showcases whose day is inside from..to (both needed and from <= to; otherwise all of them). */
export function showcasesInRange(list, from, to) {
  return from && to && from <= to ? list.filter(x => x.day >= from && x.day <= to) : list;
}
export async function ceoDiamond({ market = null, today = istDate(new Date()), from = null, to = null } = {}) {
  const s = await ceoSettings();
  const diamond = await diamondMembers();
  const custom = !!(from && to && from <= to);
  const shows = showcasesInRange(await showcases(s.showcasePattern), from, to).map(({ attendees, lists, ...x }) => ({ ...x, notDiamond: lists.came().filter(p => notDiamond(diamond, p)).length }));
  return { pattern: s.showcasePattern, showcases: shows, range: custom ? { from, to } : null, seeding: await diamondSeeding({ market, today }) };
}
/** The people behind one showcase number: registered, came, missed, or came and not Diamond yet. */
export async function showcasePeople(uuid, seg) {
  const s = await ceoSettings();
  const x = (await showcases(s.showcasePattern)).find(w => w.uuid === uuid);
  if (!x) return [];
  let ppl;
  if (seg === "notdiamond") { const diamond = await diamondMembers(); ppl = x.lists.came().filter(p => notDiamond(diamond, p)); }
  else if (x.lists[seg]) ppl = x.lists[seg]();
  else throw Object.assign(new Error("Unknown group"), { status: 400 });
  return ppl.sort((a, b) => b.minutes - a.minutes || String(a.name).localeCompare(String(b.name)));
}

// ---------------------------------------------------------------- opportunity pipeline
/**
 * Everyone who signed up for a masterclass from..to (market null = both; India includes its 8 pm), one person across
 * all their emails / phones: their most minutes in any one of those masterclasses, and whether they bought or already
 * had. ge60 / lt60 (came, under 60) / ge60unpaid (not a buyer, not already a customer) / missedAll (never came).
 */
export async function opportunityPeople({ market = null, from, to }) {
  const { rows } = await mcRows();
  const keys = rows.filter(r => r.day >= from && r.day <= to && (!market || (market === "intl" ? r.market === "intl" : r.market !== "intl"))).map(r => r.key);
  if (!keys.length) return [];
  const ppl = await q(`SELECT r.key, p.v->'ids' AS ids, p.v->>'name' AS name, p.v->>'email' AS email, p.v->>'phone' AS phone, (p.v->>'joined')::boolean AS joined,
      coalesce((p.v->>'minutes')::int, 0) AS minutes, p.v->>'paid' AS paid, p.v->>'source' AS source
    FROM mc_report r, jsonb_array_elements(r.people) AS p(v) WHERE r.key = ANY($1::text[])`, [keys]);
  const parent = new Map(), find = k => { while (parent.get(k) !== k) { parent.set(k, parent.get(parent.get(k))); k = parent.get(k); } return k; };
  const list = ppl.map(p => ({ ...p, ids: parse(p.ids) || [] }));
  for (const p of list) { for (const k of p.ids) if (!parent.has(k)) parent.set(k, k); for (const k of p.ids.slice(1)) { const a = find(p.ids[0]), b = find(k); if (a !== b) parent.set(b, a); } }
  const who = new Map();
  for (const [i, p] of list.entries()) {
    const k = p.ids.length ? find(p.ids[0]) : `?${i}`;
    const w = who.get(k) || { name: p.name, email: p.email, phone: p.phone, source: p.source, minutes: 0, came: false, bought: false, already: false, classes: 0 };
    w.classes++; w.came ||= !!p.joined; w.minutes = Math.max(w.minutes, p.minutes); w.bought ||= p.paid === "paid"; w.already ||= p.paid === "already";
    who.set(k, w);
  }
  return [...who.values()];
}
export const oppTest = {
  ge60: p => p.came && p.minutes >= 60, lt60: p => p.came && p.minutes < 60,
  ge60unpaid: p => p.came && p.minutes >= 60 && !p.bought && !p.already, missedAll: p => !p.came
};
export async function opportunityCounts(opts) {
  const ppl = await opportunityPeople(opts);
  return { people: ppl.length, ...Object.fromEntries(Object.entries(oppTest).map(([k, t]) => [k, ppl.filter(t).length])) };
}

// ---------------------------------------------------------------- advertising manager
const LEVELS = { account: ["account_id", "a.name"], campaign: ["campaign_id", "campaign_name"], adset: ["adset_id", "adset_name"], ad: ["ad_id", "ad_name"] };
/**
 * Meta ads by account → campaign → ad set → ad for a month (or from..to) and market: spend, impressions, clicks, Meta's
 * own leads count, CPL; and the Silver buyers who signed up from those ads (matched by ad ID in the lead sheets), so
 * ROAS = buyers × value per sale ÷ spend. Google has no API yet: one line of its daily total from Suyash's sheet.
 */
export async function ceoAds({ from, to, market = null, level = "campaign", account = null, campaign = null, adset = null } = {}) {
  await ensureMetaTables();
  const s = await ceoSettings();
  const lv = LEVELS[level] ? level : "campaign";
  const [idCol, nameCol] = LEVELS[lv];
  const where = [`d.day BETWEEN $1 AND $2`, `a.market IS NOT NULL`], args = [from, to];
  if (market) { args.push(market); where.push(`a.market = $${args.length}`); }
  if (account) { args.push(account); where.push(`d.account_id = $${args.length}`); }
  if (campaign) { args.push(campaign); where.push(`d.campaign_id = $${args.length}`); }
  if (adset) { args.push(adset); where.push(`d.adset_id = $${args.length}`); }
  const idExpr = lv === "account" ? "d.account_id" : `d.${idCol}`, nameExpr = lv === "account" ? "a.name" : `max(d.${nameCol})`;
  const rows = await q(`SELECT ${idExpr} AS id, ${nameExpr} AS name, max(a.market) AS market, sum(d.spend)::float AS spend, sum(d.impressions)::float AS impressions,
      sum(d.clicks)::float AS clicks, sum(d.leads)::int AS leads, array_agg(DISTINCT d.ad_id) AS ads
    FROM mc_meta_daily d JOIN mc_meta_accounts a ON a.account_id = d.account_id WHERE ${where.join(" AND ")} GROUP BY ${idExpr}${lv === "account" ? ", a.name" : ""} ORDER BY 4 DESC`, args);
  // buyers per ad: Silver buyers (each person once per ad) of the masterclasses held in the period or the week after it
  // (ads on the last days fill the next masterclass), with the ad ID their sign-up row carries in the lead sheets
  const buyers = await q(`SELECT p.v->>'adId' AS ad, r.row->>'market' AS market, count(DISTINCT p.v->'ids'->>0)::int AS n FROM mc_report r, jsonb_array_elements(r.people) AS p(v)
    WHERE r.key <> '_meta' AND (r.row->>'day') BETWEEN $1 AND $2 AND p.v->>'paid' = 'paid' AND coalesce(p.v->>'adId', '') <> '' GROUP BY 1, 2`, [from, addDays(to, PAID_DAYS)]);
  const byAd = new Map();
  for (const b of buyers) byAd.set(b.ad, (byAd.get(b.ad) || 0) + b.n);
  const out = rows.map(r => {
    const ads = (Array.isArray(r.ads) ? r.ads : parse(r.ads) || []);
    const n = ads.reduce((a, id) => a + (byAd.get(id) || 0), 0), value = s.valuePerSale[r.market] ?? null;
    return { id: r.id, name: r.name || r.id, market: r.market, spend: r.spend, impressions: r.impressions, clicks: r.clicks, leads: r.leads, cpl: ratio(r.spend, r.leads),
      ctr: pctOf(r.clicks, r.impressions), buyers: n, roas: value != null ? ratio(n * value, r.spend) : null };
  });
  const google = await q(`SELECT market, sum(spend)::float AS spend FROM mc_google_daily WHERE day BETWEEN $1 AND $2 ${market ? "AND market = $3" : ""} GROUP BY 1`, market ? [from, to, market] : [from, to]);
  const tot = out.reduce((t, r) => ({ spend: t.spend + r.spend, leads: t.leads + r.leads, buyers: t.buyers + r.buyers }), { spend: 0, leads: 0, buyers: 0 });
  const accounts = await q(`SELECT account_id AS id, name, market FROM mc_meta_accounts WHERE market IS NOT NULL ORDER BY name`);
  return { from, to, level: lv, market, rows: out, total: { ...tot, cpl: ratio(tot.spend, tot.leads) }, google, accounts };
}
export { channelOf };
