// Harsh's CEO site (27 Dec snapshot of his team's sheets and screenshots) against our numbers for the same days. READ ONLY.
// Prints one line per number: Harsh | ours | difference. Run (no server running, laptop copy):
//   DATABASE_URL= PGLITE_DIR=data/pg-copy GOSURILA_API_KEY= node --env-file=.env scripts/ceo-compare.mjs [part]
// part: money | masterclass | hackathon | gosurila (default: all; one part at a time uses less memory)
import { initDb, q, q1 } from "../server/db.js";
import * as ceo from "../server/ceo.js";

await initDb();
const part = process.argv[2] || "all", want = p => part === "all" || part === p;
const rows = [];
const fmt = v => (v == null ? "—" : typeof v === "number" ? (Math.abs(v) < 20 && !Number.isInteger(v) ? v.toFixed(2) : Math.round(v).toLocaleString("en-IN")) : String(v));
const cmp = (area, item, harsh, ours, note = "") => {
  let verdict = "";
  if (harsh == null || ours == null) verdict = harsh == null && ours == null ? "both —" : "one side —";
  else { const d = Math.abs(ours - harsh), rel = harsh ? d / Math.abs(harsh) : d; verdict = (Math.abs(harsh) < 20 ? d < 0.006 : d < 0.5) ? "MATCH" : rel <= 0.02 ? "close (≤2%)" : `DIFFERS ${ours > harsh ? "+" : "−"}${(rel * 100).toFixed(1)}%`; }
  rows.push({ area, item, harsh, ours, verdict, note });
  console.log(`${area.padEnd(12)} ${item.padEnd(46)} ${fmt(harsh).padStart(14)} ${fmt(ours).padStart(14)}  ${verdict}${note ? "  · " + note : ""}`);
};
console.log(`${"area".padEnd(12)} ${"number".padEnd(46)} ${"Harsh".padStart(14)} ${"ours".padStart(14)}  verdict`);

// ---------------------------------------------------------------- money: overview + marketing
if (want("money")) {
  // Which days was Harsh's "Dec MTD"? The day where India's Daily Stats leads add up to his 18,144
  const days = await q(`SELECT day::text AS day, market, fb_leads, yt_leads, fb_spend::float AS fbs, yt_spend::float AS yts FROM mc_daily_stats WHERE day >= '2026-12-01' ORDER BY day`);
  let cum = 0, end = null;
  for (const d of days.filter(x => x.market === "india")) { cum += (d.fb_leads || 0) + (d.yt_leads || 0); if (cum === 18144) { end = d.day; break; } }
  console.log(`\nHarsh's December = 1 Dec to ${end || "(no day adds up to 18,144)"} (India Daily Stats leads add up to 18,144 there)\n`);
  const upTo = end || "2026-12-26";
  const { rows: money } = await ceo.dailyMoney("2026-09-01", upTo);
  const S = (mk, from, to) => ceo.addUp(money, from, to, mk);
  const dec = { all: S(null, "2026-12-01", upTo), india: S("india", "2026-12-01", upTo), intl: S("intl", "2026-12-01", upTo) };
  const sheetSpend = x => (x.sheetFb ?? 0) + (x.google ?? 0); // Harsh's sheet: its FB column + YT / GA (= our Google)
  cmp("overview", "Dec ad spend (Suyash's sheet way)", 9437791, sheetSpend(dec.all));
  cmp("overview", "Dec ad spend (ours: Meta's own FB)", 9437791, dec.all.spend, "we use Meta's API for Facebook");
  cmp("overview", "Dec leads", 22392, dec.all.leads);
  cmp("overview", "Blended CPL (sheet way)", 421, sheetSpend(dec.all) / dec.all.leads);
  cmp("overview", "Blended CPL (ours)", 421, dec.all.cpl);
  const nov = { all: S(null, "2026-11-01", "2026-11-30"), india: S("india", "2026-11-01", "2026-11-30"), intl: S("intl", "2026-11-01", "2026-11-30") };
  cmp("overview", "Full Nov spend (sheet way)", 5714987, sheetSpend(nov.all));
  cmp("overview", "Full Nov leads", 15701, nov.all.leads);
  cmp("overview", "Nov CPL (sheet way)", 364, sheetSpend(nov.all) / nov.all.leads);
  cmp("overview", "India Dec spend (sheet way)", 6353342, sheetSpend(dec.india));
  cmp("overview", "India Dec leads", 18144, dec.india.leads);
  cmp("overview", "India Dec CPL (sheet way)", 350, sheetSpend(dec.india) / dec.india.leads);
  cmp("overview", "Intl Dec spend (sheet way)", 3084449, sheetSpend(dec.intl));
  cmp("overview", "Intl Dec leads", 4248, dec.intl.leads);
  cmp("overview", "Intl Dec CPL (sheet way)", 726, sheetSpend(dec.intl) / dec.intl.leads);
  // Marketing table, every month and platform
  const H = {
    "2026-09": { all: [3833242, 12723, 301], india: { cpl: 257, fb: [710497, 2664], yt: [2330162, 9175] }, intl: { cpl: 897, fb: [772222, 884], yt: [20361, 0] } },
    "2026-10": { all: [4718651, 18569, 254], india: { cpl: 217, fb: [1312542, 7142], yt: [2463234, 10228] }, intl: { cpl: 786, fb: [942875, 1199], yt: [0, 0] } },
    "2026-11": { all: [5714987, 15701, 364], india: { cpl: 306, fb: [1480180, 5394], yt: [2900267, 8909] }, intl: { cpl: 955, fb: [1334540, 1398], yt: [0, 0] } },
    "dec": { all: [9437791, 22392, 421], india: { cpl: 350, fb: [3318554, 10545], yt: [3034788, 7599] }, intl: { cpl: 726, fb: [3075983, 4248], yt: [8466, 0] } }
  };
  for (const [m, h] of Object.entries(H)) {
    const from = m === "dec" ? "2026-12-01" : `${m}-01`, to = m === "dec" ? upTo : ceo.lastDayOf(m), label = m === "dec" ? "Dec MTD" : m;
    const o = S(null, from, to), i = S("india", from, to), x = S("intl", from, to);
    cmp("marketing", `${label} spend (sheet way)`, h.all[0], sheetSpend(o));
    cmp("marketing", `${label} leads`, h.all[1], o.leads);
    cmp("marketing", `${label} CPL (sheet way)`, h.all[2], sheetSpend(o) / o.leads);
    cmp("marketing", `${label} India CPL (sheet way)`, h.india.cpl, sheetSpend(i) / i.leads);
    cmp("marketing", `${label} Intl CPL (sheet way)`, h.intl.cpl, sheetSpend(x) / x.leads);
    cmp("marketing", `${label} India FB spend (sheet col)`, h.india.fb[0], i.sheetFb);
    cmp("marketing", `${label} India FB spend (Meta API)`, h.india.fb[0], i.meta);
    cmp("marketing", `${label} India FB leads`, h.india.fb[1], i.fbLeads);
    cmp("marketing", `${label} India YT spend`, h.india.yt[0], i.google);
    cmp("marketing", `${label} India YT leads`, h.india.yt[1], i.ytLeads);
    cmp("marketing", `${label} Intl FB spend (sheet col)`, h.intl.fb[0], x.sheetFb);
    cmp("marketing", `${label} Intl FB spend (Meta API)`, h.intl.fb[0], x.meta);
    cmp("marketing", `${label} Intl FB leads`, h.intl.fb[1], x.fbLeads);
    cmp("marketing", `${label} Intl Google spend`, h.intl.yt[0], x.google);
  }
  // 30-day ROAS: Harsh's site took it from our CRM's Ads money card; his snapshot was before the 27 Dec class
  for (const today of ["2026-12-26", "2026-12-27"]) {
    const ov = await ceo.ceoOverview({ today });
    cmp("30-day ROAS", `all, as of ${today}`, 1.44, ov.roas30?.roas);
    cmp("30-day ROAS", `all sales ₹, as of ${today}`, 14581507, ov.roas30?.revenue);
    cmp("30-day ROAS", `all ads ₹, as of ${today}`, 10114283, ov.roas30?.spend);
    cmp("30-day ROAS", `India, as of ${today}`, 1.16, ov.markets.india.roas30?.roas);
    cmp("30-day ROAS", `India sales ₹, as of ${today}`, 7651744, ov.markets.india.roas30?.revenue);
    cmp("30-day ROAS", `India ads ₹, as of ${today}`, 6582835, ov.markets.india.roas30?.spend);
    cmp("30-day ROAS", `Intl, as of ${today}`, 1.96, ov.markets.intl.roas30?.roas);
    cmp("30-day ROAS", `Intl sales ₹, as of ${today}`, 6929763, ov.markets.intl.roas30?.revenue);
  }
}

// ---------------------------------------------------------------- masterclass
if (want("masterclass")) {
  const ind = await ceo.ceoMasterclass({ market: "india", key: "india:2026-12-20" }), v = ind.view;
  cmp("mc 20 Dec", "Registered", 4864, v.registered); cmp("mc 20 Dec", "Missed", 3034, v.missed); cmp("mc 20 Dec", "Came", 1830, v.came);
  cmp("mc 20 Dec", "Paid (team report)", 309, v.paid, "ours = registered + bought Silver in 7 days, customers before left out");
  cmp("mc 20 Dec", "Paid (history sheet)", 313, v.paid);
  cmp("mc 20 Dec", "Show-up %", 38, v.showPct); cmp("mc 20 Dec", "Paid % of came", 17, v.paidPct);
  cmp("mc 20 Dec", "Stayed to the pitch", 1201, v.heard); cmp("mc 20 Dec", "Pitch %", 65, v.pitchPct);
  cmp("mc 20 Dec", "At the offer (payments open)", 1169, v.offer);
  cmp("mc 20 Dec", "Ad spend", 1738828, v.spend, `our window ${v.window?.from}..${v.window?.to}`);
  const src = ch => v.sources.find(s => s.ch === ch) || {};
  cmp("mc 20 Dec", "Facebook registered", 2720, src("fb").registered); cmp("mc 20 Dec", "Facebook came", 991, src("fb").came); cmp("mc 20 Dec", "Facebook paid", 167, src("fb").paid);
  cmp("mc 20 Dec", "Facebook spend", 902753, src("fb").spend);
  cmp("mc 20 Dec", "YouTube registered", 1987, src("yt").registered); cmp("mc 20 Dec", "YouTube came", 735, src("yt").came); cmp("mc 20 Dec", "YouTube paid", 125, src("yt").paid);
  cmp("mc 20 Dec", "YouTube spend", 836075, src("yt").spend);
  cmp("mc 20 Dec", "Organic registered", 157, src("organic").registered); cmp("mc 20 Dec", "Organic paid", 17, src("organic").paid);
  cmp("mc 20 Dec", "Webinar ROAS", 0.92, v.roas); cmp("mc 20 Dec", "Cost per sign-up (CPL)", 357, v.cpl); cmp("mc 20 Dec", "Cost per buyer", 5627, v.cac);
  // history table
  const HIST = { "2026-11-01": [3462, 269, 1197, 773, 689, 195], "2026-11-22": [3668, 240, 1466, 875, 857, 203], "2026-11-29": [5009, 256, 1882, null, null, 299],
    "2026-12-06": [5095, 331, 2020, 1291, 1259, 328], "2026-12-13": [5011, 351, 1872, 1272, 1226, 340], "2026-12-20": [4921, 353, 1838, 1201, 1169, 313] };
  for (const [day, [reg, cpl, att, pitch, offer, paid]] of Object.entries(HIST)) {
    const h = ind.history.find(x => x.day === day);
    if (!h) { console.log(`history     ${day} not in our masterclasses`); continue; }
    const d = day.slice(5);
    cmp("history", `${d} registered`, reg, h.registered); cmp("history", `${d} cost per sign-up`, cpl, h.cpl); cmp("history", `${d} came`, att, h.came);
    cmp("history", `${d} at pitch`, pitch, h.heard); cmp("history", `${d} at offer`, offer, h.offer); cmp("history", `${d} paid`, paid, h.paid);
  }
  const it = (await ceo.ceoMasterclass({ market: "intl", key: "intl:2026-12-19" })).view;
  if (it) {
    cmp("mc 19 Dec Intl", "Came", 434, it.came); cmp("mc 19 Dec Intl", "Paid", 74, it.paid); cmp("mc 19 Dec Intl", "Show-up %", 33, it.showPct);
    cmp("mc 19 Dec Intl", "Paid % of came", 17, it.paidPct); cmp("mc 19 Dec Intl", "Ad spend", 1045033, it.spend); cmp("mc 19 Dec Intl", "Cost per sign-up", 801, it.cpl);
    cmp("mc 19 Dec Intl", "Webinar ROAS", 1.31, it.roas);
  }
  const r13 = (await ceo.ceoMasterclass({ market: "india", key: "india:2026-12-13" })).repeat;
  if (r13) { cmp("repeat 13 Dec", "Registered", 376, r13.registered); cmp("repeat 13 Dec", "Came", 311, r13.came); cmp("repeat 13 Dec", "Bought", 41, r13.paid);
    cmp("repeat 13 Dec", "Avg minutes", 48, r13.avgMin); cmp("repeat 13 Dec", "Came 45+ min", 153, (r13.bands || []).slice(3).reduce((a, b) => a + b[1], 0)); }
}

// ---------------------------------------------------------------- hackathon
if (want("hackathon")) {
  const store = await import("../server/store.js");
  const id = await store.defaultBatchId(), h = await store.health(id, "All");
  const c = (fl, k) => h?.[fl]?.cards?.[k] || {};
  const pct = (a, b) => (b ? (a / b) * 100 : null);
  for (const [fl, label] of [["straight", "Straight"], ["side", "Side"]]) for (const [k, name] of [["learning", "Learning"], ["practice", "Riyaz"], ["qa", "Sur"]]) {
    const x = c(fl, k), off = fl === "side" ? 7 : 0;
    const H = { straight: { learning: [956, 55, 89], practice: [674, 78, 67], qa: [519, 86, 63] }, side: { learning: [343, 71, 97], practice: [230, 84, 62], qa: [228, 91, 74] } }[fl][k];
    cmp("hackathon", `${label} ${name} came (our latest W${x.week + off})`, H[0], x.came); cmp("hackathon", `${label} ${name} % of phase start`, H[1], pct(x.came, x.base)); cmp("hackathon", `${label} ${name} avg min`, H[2], x.avgMinutes);
  }
  cmp("hackathon", "Straight W2 return", 766, c("straight", "learning").back2?.came); cmp("hackathon", "of W1", 1749, c("straight", "learning").back2?.of);
  // the week Harsh's Riyaz / Sur numbers belong to: every week of the current Straight group
  for (const type of ["practice", "qa"]) {
    const t = await store.trends({ flute: "straight", type, region: "All" }), row = t.rows.find(r => r.batchId === id);
    console.log(`            Straight ${type} by week (ours): ${(row?.weeks || []).map((w, i) => w ? `W${i + 1} ${w.came}` : null).filter(Boolean).join(", ")}`);
  }
  const lt = await store.trends({ flute: "straight", type: "learning", region: "All" });
  const COH = { "2026-07-05": [1226, 942, 851, 784, 704, 653, 579], "2026-08-23": [1154, 854, 652, 599, 648, 557, 494], "2026-10-11": [1148, 773, 682, 626, 513, 480, 396], "2026-12-06": [1749, 969, 956] };
  for (const [start, weeks] of Object.entries(COH)) {
    const row = lt.rows.find(r => r.groupStart === start);
    weeks.forEach((n, i) => cmp("cohort", `${start} W${i + 1}`, n, row?.weeks?.[i]?.came ?? null));
  }
}

// ---------------------------------------------------------------- gosurila (our saved copy is older than Harsh's snapshot)
if (want("gosurila")) {
  const { unpackSummary } = await import("../server/gosurila.js");
  const r = await q1(`SELECT data, at FROM gosurila_cache WHERE id = 1`);
  if (r?.data) {
    const p = typeof r.data === "string" ? JSON.parse(r.data) : r.data, by = unpackSummary(p.summary), copy = new Date(Date.parse(r.at) + 330 * 60000).toISOString().slice(0, 10);
    const g = ceo.gosurilaDays(by, "2026-12-28", copy);
    console.log(`\nGoSurila: our saved copy is from ${copy}, so ours is ${g.day} and Harsh's is 26 Dec (and 1–27 Dec for the month)`);
    cmp("gosurila", `active learners on the day`, 695, g.active, `ours ${g.day}`); cmp("gosurila", "evaluations on the day", 2897, g.evals, `ours ${g.day}`);
    cmp("gosurila", "active this month so far", 3746, g.mau, `ours 1–${g.day.slice(8)} Dec`); cmp("gosurila", "minutes per active learner", 52, g.minutesPerActive);
    cmp("gosurila", "month change % (active)", 111, g.mauChange);
    cmp("gosurila", "people in the copy (students)", 28625, by.size, "Harsh: Silver 26,561 + Diamond 1,344 + Trial 720");
  } else console.log("GoSurila: no saved copy");
}

const n = k => rows.filter(r => r.verdict.startsWith(k)).length;
console.log(`\n${rows.length} numbers: ${n("MATCH")} match, ${n("close")} within 2%, ${n("DIFFERS")} differ, ${rows.filter(r => r.verdict.includes("—")).length} with a blank · rss ${Math.round(process.memoryUsage().rss / 1e6)} MB`);
process.exit(0);
