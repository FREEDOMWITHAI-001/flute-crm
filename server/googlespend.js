// Google / YouTube ads spend, READ ONLY (Sai 22 Dec: ROAS "all" = all Silver sales ÷ (Meta + Google spend), with Meta
// only and Google only filters; "every number must be correct"). We have no Google Ads API access: Suyash's sheet
// "FluteFingers <> Suyash" keeps Google's spend day by day, read with the same read-only sign-in as the lead sheets.
//   "GA Sheet" = India Google spend, one row a day from June 1 2024 (Date like "June 1" - NO year, Account ID 3905713386)
//   "GA-int"   = International Google spend, one row a day from September 21 2026 (same account ID)
// Is GA-int already inside GA Sheet (same account ID)? No - checked 22 Dec against Suyash's own monthly totals:
// "Daily Stats" YT Spends = GA Sheet to the paisa every month (Sep 2026 23,30,162.08, Oct 24,63,234.36, Nov 29,00,267.13,
// Dec so far 24,43,148.27), while GA Sheet + GA-int would be 23,50,522.64 for Sep; "Daily Stats - International"
// GA Spends = GA-int (Sep 20,360.56, Oct / Nov 0). So India = GA Sheet as it is, International = GA-int.
// Daily Stats is only a cross-check (each read compares the month totals and says when they differ), never the spend.
import { q, db, insertMany } from "./db.js";
import { googleLogin, SheetsClient } from "./sheets.js";
import { istDate } from "./time.js";

export const GOOGLE_SPEND_SHEET = "1vtKO2SUQwG559pKBTIb8Je41E-n9ll-qjRDpdr6nfTw";
// first: the tab's first row (the year is not written in the sheet; it is worked out from here, row by row).
// check: Suyash's monthly totals tab and its column, to cross-check each month.
export const GOOGLE_SPEND_TABS = [
  { tab: "GA Sheet", market: "india", first: "2024-06-01", check: { tab: "Daily Stats", col: "YT Spends" } },
  { tab: "GA-int", market: "intl", first: "2026-09-21", check: { tab: "Daily Stats - International", col: "GA Spends" } }
];

let ready = null;
export function ensureGoogleTables() {
  ready ||= (async () => {
    await q(`CREATE TABLE IF NOT EXISTS mc_google_daily (day DATE NOT NULL, market TEXT NOT NULL, spend NUMERIC NOT NULL DEFAULT 0,
      impressions BIGINT NOT NULL DEFAULT 0, clicks BIGINT NOT NULL DEFAULT 0, source_tab TEXT, synced_at TIMESTAMPTZ, PRIMARY KEY (day, market))`);
    await q(`CREATE TABLE IF NOT EXISTS mc_google_state (tab TEXT PRIMARY KEY, market TEXT, synced_at TIMESTAMPTZ, read_at TIMESTAMPTZ,
      first_day DATE, last_day DATE, rows INTEGER, error TEXT, check_note TEXT)`);
    // CEO page (Harsh 28 Dec): leads per day per platform, as Suyash's "Daily Stats" tabs count them (his month numbers)
    await q(`CREATE TABLE IF NOT EXISTS mc_daily_stats (day DATE NOT NULL, market TEXT NOT NULL, fb_spend NUMERIC, fb_leads INTEGER,
      yt_spend NUMERIC, yt_leads INTEGER, synced_at TIMESTAMPTZ, PRIMARY KEY (day, market))`);
    await q(`CREATE TABLE IF NOT EXISTS mc_daily_stats_state (tab TEXT PRIMARY KEY, market TEXT, read_at TIMESTAMPTZ, first_day DATE, last_day DATE,
      rows INTEGER, error TEXT, check_note TEXT)`);
    await q(`ALTER TABLE mc_google_daily ENABLE ROW LEVEL SECURITY`).catch(() => {});
    await q(`ALTER TABLE mc_google_state ENABLE ROW LEVEL SECURITY`).catch(() => {});
    await q(`ALTER TABLE mc_daily_stats ENABLE ROW LEVEL SECURITY`).catch(() => {});
    await q(`ALTER TABLE mc_daily_stats_state ENABLE ROW LEVEL SECURITY`).catch(() => {});
  })().catch(e => { ready = null; throw e; });
  return ready;
}

const MONTHS = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];
const num = s => { const t = String(s ?? "").replace(/[^\d.-]/g, ""); if (t === "" || t === "-") return 0; const n = Number(t); return Number.isFinite(n) ? n : NaN; };
const nextDay = d => new Date(Date.parse(d + "T00:00:00Z") + 864e5).toISOString().slice(0, 10);
const realDate = (y, m, d) => { const s = `${y}-${String(m).padStart(2, "0")}-${String(d).padStart(2, "0")}`, t = new Date(s + "T00:00:00Z");
  return !isNaN(t) && t.toISOString().slice(0, 10) === s ? s : null; };

/**
 * One spend tab (first row = header) → [{ day, spend, impressions, clicks }]. The date has no year ("June 1"): the first
 * row must be spec.first, then the year goes up each time the month goes back (December → January). Every row must be
 * the day after the one before (no gap, no repeat, no going back) - otherwise the whole tab is refused, so a wrong year
 * can never slip in. Rows after today are dropped when they are empty (₹0) and refused when they have spend.
 */
export function parseSpendTab(rows, spec, today = istDate(new Date())) {
  if (!rows || rows.length < 2) throw new Error(`${spec.tab}: no rows`);
  const head = rows[0].map(h => String(h || "").trim().toLowerCase());
  const col = name => { const i = head.indexOf(name); if (i < 0) throw new Error(`${spec.tab}: no "${name}" column`); return i; };
  const cDate = col("date"), cSpend = col("spends"), cImp = head.indexOf("impressions"), cClick = head.indexOf("click");
  const out = [];
  let year = Number(spec.first.slice(0, 4)), prevMonth = null, prev = null;
  for (const [i, r] of rows.slice(1).entries()) {
    const label = String(r[cDate] || "").trim();
    if (!label && r.every(x => String(x || "").trim() === "")) continue; // an empty line
    const m = label.match(/^([A-Za-z]+)\s+(\d{1,2})$/), mo = m ? MONTHS.indexOf(m[1].slice(0, 3).toLowerCase()) : -1;
    if (mo < 0) throw new Error(`${spec.tab}: row ${i + 2} has the date "${label}", not like "June 1"`);
    if (prevMonth != null && mo < prevMonth) year++;
    prevMonth = mo;
    const day = realDate(year, mo + 1, Number(m[2]));
    if (!day) throw new Error(`${spec.tab}: row ${i + 2} "${label}" is not a real date in ${year}`);
    if (!prev && day !== spec.first) throw new Error(`${spec.tab}: the first row is ${label}, expected ${spec.first} (the year is worked out from the first row)`);
    if (prev && day !== nextDay(prev)) throw new Error(`${spec.tab}: row ${i + 2} "${label}" (${day}) does not follow ${prev}: a missing or repeated day`);
    prev = day;
    const spend = num(r[cSpend]), impressions = cImp >= 0 ? num(r[cImp]) : 0, clicks = cClick >= 0 ? num(r[cClick]) : 0;
    if (![spend, impressions, clicks].every(Number.isFinite)) throw new Error(`${spec.tab}: row ${i + 2} (${day}) has a spend that is not a number`);
    if (day > today) { if (spend > 0) throw new Error(`${spec.tab}: ${day} is after today but has ₹${spend} spend`); continue; }
    out.push({ day, spend, impressions: Math.round(impressions), clicks: Math.round(clicks) });
  }
  if (!out.length) throw new Error(`${spec.tab}: no days`);
  return out;
}

/**
 * The cross-check: each month's total of the daily rows against Suyash's monthly totals tab (rows like "November 2026",
 * column spec.check.col). Returns the months that differ by more than ₹1 (an empty list = all agree).
 */
export function monthCheck(days, statsRows, colName) {
  const head = (statsRows[0] || []).map(h => String(h || "").trim().toLowerCase()), c = head.indexOf(String(colName).toLowerCase());
  if (c < 0) return { checked: 0, differ: [], note: `no "${colName}" column` };
  const mine = new Map();
  for (const d of days) mine.set(d.day.slice(0, 7), (mine.get(d.day.slice(0, 7)) || 0) + d.spend);
  let checked = 0;
  const differ = [];
  for (const r of statsRows.slice(1)) {
    const m = String(r[0] || "").trim().match(/^([A-Za-z]+)\s+(\d{4})$/), mo = m ? MONTHS.indexOf(m[1].slice(0, 3).toLowerCase()) : -1;
    if (mo < 0) continue;
    const key = `${m[2]}-${String(mo + 1).padStart(2, "0")}`;
    if (!mine.has(key)) continue;
    const theirs = num(r[c]), ours = Math.round(mine.get(key) * 100) / 100;
    checked++;
    if (Math.abs(theirs - ours) > 1) differ.push({ month: key, sheet: theirs, days: ours });
  }
  return { checked, differ };
}

/**
 * Suyash's "Daily Stats" tab (and "Daily Stats - International"): first the month totals ("June 2024"), then one row a
 * day ("1 June", no year). The days' year comes from the first month row (the days start in that month), then goes up
 * each time the month goes back; every day must follow the one before (a gap or repeat refuses the tab, like the spend
 * tabs). Columns by name: FB Spends / FB Leads and YT (India) or GA (International) Spends / Leads. Days after today are
 * dropped. A blank cell is null (not 0). Returns { days: [{ day, fbSpend, fbLeads, ytSpend, ytLeads }], months }.
 */
export function parseStatsTab(rows, tab, today = istDate(new Date())) {
  if (!rows || rows.length < 3) throw new Error(`${tab}: no rows`);
  const head = rows[0].map(h => String(h || "").trim().toLowerCase());
  const col = (...names) => { for (const n of names) { const i = head.indexOf(n); if (i >= 0) return i; } throw new Error(`${tab}: no "${names[0]}" column`); };
  const c = { fbSpend: col("fb spends"), fbLeads: col("fb leads"), ytSpend: col("yt spends", "ga spends"), ytLeads: col("yt leads", "ga leads") };
  const cell = (r, i) => { const t = String(r[i] ?? "").trim(); if (!t) return null; const n = num(t); return Number.isFinite(n) ? n : NaN; };
  const months = [], days = [];
  let year = null, prevMonth = null, prev = null;
  for (const [i, r] of rows.slice(1).entries()) {
    const label = String(r[0] || "").trim();
    if (!label) continue;
    const mm = label.match(/^([A-Za-z]+)\s+(\d{4})$/), dm = label.match(/^(\d{1,2})\s+([A-Za-z]+)$/);
    if (mm && !days.length) {
      const mo = MONTHS.indexOf(mm[1].slice(0, 3).toLowerCase());
      if (mo < 0) throw new Error(`${tab}: row ${i + 2} "${label}" is not a month`);
      months.push({ month: `${mm[2]}-${String(mo + 1).padStart(2, "0")}`, fbLeads: cell(r, c.fbLeads), ytLeads: cell(r, c.ytLeads) });
      continue;
    }
    if (!dm) throw new Error(`${tab}: row ${i + 2} has "${label}", not like "1 June"`);
    const mo = MONTHS.indexOf(dm[2].slice(0, 3).toLowerCase());
    if (mo < 0) throw new Error(`${tab}: row ${i + 2} "${label}" has no month`);
    if (year == null) {
      if (!months.length) throw new Error(`${tab}: no month rows before the days, so the year is unknown`);
      year = Number(months[0].month.slice(0, 4));
      if (mo + 1 !== Number(months[0].month.slice(5))) throw new Error(`${tab}: the days start in ${dm[2]}, the first month row is ${months[0].month}`);
    } else if (mo < prevMonth) year++;
    prevMonth = mo;
    const day = realDate(year, mo + 1, Number(dm[1]));
    if (!day) throw new Error(`${tab}: row ${i + 2} "${label}" is not a real date in ${year}`);
    if (prev && day !== nextDay(prev)) throw new Error(`${tab}: row ${i + 2} "${label}" (${day}) does not follow ${prev}: a missing or repeated day`);
    prev = day;
    if (day > today) continue;
    const v = { day, fbSpend: cell(r, c.fbSpend), fbLeads: cell(r, c.fbLeads), ytSpend: cell(r, c.ytSpend), ytLeads: cell(r, c.ytLeads) };
    if ([v.fbSpend, v.fbLeads, v.ytSpend, v.ytLeads].some(x => Number.isNaN(x))) throw new Error(`${tab}: row ${i + 2} (${day}) has a number that is not a number`);
    days.push(v);
  }
  if (!days.length) throw new Error(`${tab}: no days`);
  return { days, months };
}

/** Each full month's FB / YT leads added up from the days against the tab's own month rows (an empty list = all agree). */
export function statsMonthCheck({ days, months }) {
  const sum = new Map();
  for (const d of days) { const m = d.day.slice(0, 7), s = sum.get(m) || { fb: 0, yt: 0 }; s.fb += d.fbLeads || 0; s.yt += d.ytLeads || 0; sum.set(m, s); }
  const differ = [];
  let checked = 0;
  for (const m of months) {
    const s = sum.get(m.month);
    if (!s) continue;
    checked++;
    if ((m.fbLeads != null && m.fbLeads !== s.fb) || (m.ytLeads != null && m.ytLeads !== s.yt)) differ.push({ month: m.month, sheet: [m.fbLeads, m.ytLeads], days: [s.fb, s.yt] });
  }
  return { checked, differ };
}
export const STATS_TABS = GOOGLE_SPEND_TABS.map(s => ({ tab: s.check.tab, market: s.market }));

/** Save one Daily Stats tab's days (the market's rows replaced), or its error (the last good read stays). */
async function saveStats(spec, rows, today) {
  try {
    const parsed = parseStatsTab(rows, spec.tab, today), ck = statsMonthCheck(parsed);
    const note = ck.differ.length ? `leads differ from the month rows for ${ck.differ.map(x => `${x.month} (sheet FB ${x.sheet[0]} / YT ${x.sheet[1]}, days ${x.days[0]} / ${x.days[1]})`).join(", ")}` : `${ck.checked} months of leads agree with the month rows`;
    await db().tx(async t => {
      await t.query(`DELETE FROM mc_daily_stats WHERE market = $1`, [spec.market]);
      await insertMany(t, "mc_daily_stats", ["day", "market", "fb_spend", "fb_leads", "yt_spend", "yt_leads", "synced_at"],
        parsed.days.map(d => [d.day, spec.market, d.fbSpend, d.fbLeads, d.ytSpend, d.ytLeads, new Date().toISOString()]));
      await t.query(`INSERT INTO mc_daily_stats_state (tab, market, read_at, first_day, last_day, rows, error, check_note) VALUES ($1,$2,now(),$3,$4,$5,NULL,$6)
        ON CONFLICT (tab) DO UPDATE SET market = $2, read_at = now(), first_day = $3, last_day = $4, rows = $5, error = NULL, check_note = $6`,
        [spec.tab, spec.market, parsed.days[0].day, parsed.days.at(-1).day, parsed.days.length, note]);
    });
    return { tab: spec.tab, days: parsed.days.length, to: parsed.days.at(-1).day, check: note };
  } catch (e) {
    await q(`INSERT INTO mc_daily_stats_state (tab, market, read_at, error) VALUES ($1,$2,now(),$3) ON CONFLICT (tab) DO UPDATE SET read_at = now(), error = $3`,
      [spec.tab, spec.market, String(e.message).slice(0, 300)]).catch(() => {});
    return { tab: spec.tab, error: e.message };
  }
}

let running = null;
/**
 * Read both tabs again in full (small: ~1,000 rows) and replace that market's days. A tab that fails (or is refused)
 * keeps its last good read and says why on the page. Read only.
 */
export async function syncGoogleSpend({ env = process.env, fetchImpl = fetch, today = istDate(new Date()), log = () => {} } = {}) {
  if (running) return running;
  const sa = googleLogin(env);
  if (!sa) return { configured: false };
  running = (async () => {
    await ensureGoogleTables();
    const client = new SheetsClient(sa, fetchImpl), out = [], stats = new Map();
    for (const spec of GOOGLE_SPEND_TABS) {
      try {
        const days = parseSpendTab(await client.tabRows(GOOGLE_SPEND_SHEET, spec.tab), spec, today);
        let note = null;
        try {
          if (!stats.has(spec.check.tab)) stats.set(spec.check.tab, await client.tabRows(GOOGLE_SPEND_SHEET, spec.check.tab));
          const ck = monthCheck(days, stats.get(spec.check.tab), spec.check.col);
          note = ck.note ? `${spec.check.tab}: ${ck.note}` : ck.differ.length ? `${spec.check.tab} differs for ${ck.differ.map(x => `${x.month} (sheet ₹${x.sheet}, days ₹${x.days})`).join(", ")}` : `${ck.checked} months agree with ${spec.check.tab}`;
        } catch (e) { note = `${spec.check.tab} not checked: ${e.message}`; }
        await db().tx(async t => {
          await t.query(`DELETE FROM mc_google_daily WHERE market = $1`, [spec.market]);
          await insertMany(t, "mc_google_daily", ["day", "market", "spend", "impressions", "clicks", "source_tab", "synced_at"],
            days.map(d => [d.day, spec.market, d.spend, d.impressions, d.clicks, spec.tab, new Date().toISOString()]));
          await t.query(`INSERT INTO mc_google_state (tab, market, synced_at, read_at, first_day, last_day, rows, error, check_note) VALUES ($1,$2,now(),now(),$3,$4,$5,NULL,$6)
            ON CONFLICT (tab) DO UPDATE SET market = $2, synced_at = now(), read_at = now(), first_day = $3, last_day = $4, rows = $5, error = NULL, check_note = $6`,
            [spec.tab, spec.market, days[0].day, days.at(-1).day, days.length, note]);
        });
        log(`${spec.tab}: ${days.length} days, ${days[0].day} - ${days.at(-1).day}; ${note}`);
        out.push({ tab: spec.tab, market: spec.market, days: days.length, from: days[0].day, to: days.at(-1).day, check: note });
      } catch (e) {
        await q(`INSERT INTO mc_google_state (tab, market, read_at, error) VALUES ($1,$2,now(),$3) ON CONFLICT (tab) DO UPDATE SET read_at = now(), error = $3`,
          [spec.tab, spec.market, String(e.message).slice(0, 300)]).catch(() => {});
        out.push({ tab: spec.tab, market: spec.market, error: e.message });
      }
    }
    // The same Daily Stats rows (already read for the check above) give the leads per day (CEO page, 28 Dec)
    const leads = [];
    for (const spec of STATS_TABS) {
      let rows = stats.get(spec.tab);
      if (!rows) try { rows = await client.tabRows(GOOGLE_SPEND_SHEET, spec.tab); } catch (e) { leads.push(await saveStats(spec, null, today).then(() => ({ tab: spec.tab, error: e.message }))); continue; }
      leads.push(await saveStats(spec, rows, today));
    }
    return { configured: true, tabs: out, leads };
  })().finally(() => { running = null; });
  return running;
}

/** For the page: each tab, its last good read (synced_at), the days it holds, the last error and the cross-check. */
export async function googleSpendStatus(env = process.env) {
  await ensureGoogleTables();
  const st = new Map((await q(`SELECT tab, market, synced_at, read_at, first_day::text AS first_day, last_day::text AS last_day, rows, error, check_note FROM mc_google_state`)).map(r => [r.tab, r]));
  return { connected: !!googleLogin(env), tabs: GOOGLE_SPEND_TABS.map(s => { const r = st.get(s.tab) || {};
    return { tab: s.tab, market: s.market, syncedAt: r.synced_at || null, readAt: r.read_at || null, firstDay: r.first_day || null, lastDay: r.last_day || null, rows: r.rows || 0, error: r.error || null, check: r.check_note || null }; }) };
}

/**
 * Google spend of some windows (Sai 22 Dec). ranges: [{ g, market, from, to }] → Map g → spend, or null when it is not
 * known: the market's tab was never read, or its last good read stops before the window ends. Days before the tab's
 * first row are ₹0 (the tab starts when that market's Google ads started; Suyash's monthly totals show ₹0 before).
 */
export async function googleSpendOf(ranges) {
  await ensureGoogleTables();
  const out = new Map();
  if (!ranges.length) return out;
  const st = new Map((await q(`SELECT market, first_day::text AS first_day, last_day::text AS last_day FROM mc_google_state WHERE last_day IS NOT NULL`)).map(r => [r.market, r]));
  const rows = await q(`SELECT market, day::text AS day, spend::float AS spend FROM mc_google_daily WHERE day BETWEEN $1 AND $2`,
    [ranges.map(r => r.from).sort()[0], ranges.map(r => r.to).sort().slice(-1)[0]]);
  for (const r of ranges) {
    const s = st.get(r.market);
    out.set(r.g, !s || r.to > s.last_day ? null : rows.filter(x => x.market === r.market && x.day >= r.from && x.day <= r.to).reduce((a, x) => a + x.spend, 0));
  }
  return out;
}
