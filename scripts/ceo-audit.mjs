// CEO pages audit (Sai 28 Dec: "after audit numbers with raw data"). READ ONLY. Works out the CEO numbers again from the
// raw tables with its own SQL (not ceo.js), compares them with what the CEO functions return, checks every list against its
// box, and compares the months with the numbers on Harsh's own site (27 Dec snapshot of his team's sheet).
// Run: DATABASE_URL= PGLITE_DIR=data/pg-copy GOSURILA_API_KEY= node --env-file=.env scripts/ceo-audit.mjs [today]
import { initDb, q } from "../server/db.js";
import * as ceo from "../server/ceo.js";

await initDb();
const today = process.argv[2] || new Date(Date.now() + 330 * 60000).toISOString().slice(0, 10);
let pass = 0, fail = 0;
const ok = (name, a, b, tol = 0.5) => {
  const same = a == null || b == null ? a === b : Math.abs(Number(a) - Number(b)) <= tol;
  same ? pass++ : fail++;
  console.log(`${same ? "PASS" : "FAIL"}  ${name}: ${a} vs ${b}`);
};
const num = r => Number(Object.values(r[0] || {})[0] ?? 0);
const yesterday = new Date(Date.parse(today + "T00:00:00Z") - 864e5).toISOString().slice(0, 10);
const m1 = yesterday.slice(0, 7) + "-01";

// 1. Overview money, own SQL
const ov = await ceo.ceoOverview({ today });
for (const mk of ["india", "intl"]) {
  const meta = num(await q(`SELECT coalesce(sum(d.spend), 0)::float FROM mc_meta_daily d JOIN mc_meta_accounts a USING (account_id) WHERE a.market = $1 AND d.day BETWEEN $2 AND $3`, [mk, m1, ov.upTo]));
  const google = num(await q(`SELECT coalesce(sum(spend), 0)::float FROM mc_google_daily WHERE market = $1 AND day BETWEEN $2 AND $3`, [mk, m1, ov.upTo]));
  const leads = num(await q(`SELECT coalesce(sum(coalesce(fb_leads, 0) + coalesce(yt_leads, 0)), 0)::int FROM mc_daily_stats WHERE market = $1 AND day BETWEEN $2 AND $3`, [mk, m1, ov.upTo]));
  ok(`${mk} spend ${m1}..${ov.upTo}`, ov.markets[mk].mtd.spend, meta + google, 1);
  ok(`${mk} leads`, ov.markets[mk].mtd.leads, leads, 0);
  ok(`${mk} CPL`, ov.markets[mk].mtd.cpl, (meta + google) / leads, 0.01);
}
ok("blended spend = India + International", ov.spend.mtd.spend, ov.markets.india.mtd.spend + ov.markets.intl.mtd.spend, 1);
ok("blended leads", ov.spend.mtd.leads, ov.markets.india.mtd.leads + ov.markets.intl.mtd.leads, 0);

// 2. Months against Harsh's site (Sep-Nov are full months: they must match his sheet; spend uses Meta's own numbers, so
//    Facebook can differ from his sheet by a little - shown, and checked against Suyash's FB column instead)
const HARSH = { // from his site's Marketing & spends table, 27 Dec
  "2026-09": { india: { fbLeads: 2664, ytLeads: 9175, yt: 2330162, fbSheet: 710497 }, intl: { fbLeads: 884, fbSheet: 772222, yt: 20361 } },
  "2026-10": { india: { fbLeads: 7142, ytLeads: 10228, yt: 2463234, fbSheet: 1312542 }, intl: { fbLeads: 1199, fbSheet: 942875, yt: 0 } },
  "2026-11": { india: { fbLeads: 5394, ytLeads: 8909, yt: 2900267, fbSheet: 1480180 }, intl: { fbLeads: 1398, fbSheet: 1334540, yt: 0 } }
};
const mkt = await ceo.ceoMarketing({ today, months: 6 });
for (const [m, h] of Object.entries(HARSH)) {
  const row = mkt.months.find(x => x.month === m);
  if (!row) { console.log(`SKIP  ${m} not in the table`); continue; }
  ok(`${m} India FB leads (Harsh)`, row.india.fbLeads, h.india.fbLeads, 0);
  ok(`${m} India YT leads (Harsh)`, row.india.ytLeads, h.india.ytLeads, 0);
  ok(`${m} India Google spend (Harsh)`, row.india.google, h.india.yt, 1);
  ok(`${m} India FB spend, Suyash's column (Harsh)`, row.india.sheetFb, h.india.fbSheet, 1);
  ok(`${m} Intl FB leads (Harsh)`, row.intl.fbLeads, h.intl.fbLeads, 0);
  ok(`${m} Intl FB spend, Suyash's column (Harsh)`, row.intl.sheetFb, h.intl.fbSheet, 1);
  ok(`${m} Intl Google spend (Harsh)`, row.intl.google, h.intl.yt, 1);
  console.log(`      ${m} Meta's own Facebook spend: India ${Math.round(row.india.meta)} (${((row.india.meta / h.india.fbSheet - 1) * 100).toFixed(2)}% vs sheet), Intl ${Math.round(row.intl.meta)} (${((row.intl.meta / h.intl.fbSheet - 1) * 100).toFixed(2)}%)`);
}

// 3. Latest masterclass of each market: the saved row against its own people, and its week of ads by own SQL
for (const mk of ["india", "intl"]) {
  const v = (await ceo.ceoMasterclass({ market: mk })).view;
  if (!v) continue;
  const p = (await q(`SELECT count(*) FILTER (WHERE (x->>'joined')::boolean) AS came, count(*) FILTER (WHERE x->>'paid' = 'paid') AS paid,
      count(*) FILTER (WHERE x->>'pitch' = 'heard') AS heard FROM mc_report r, jsonb_array_elements(r.people) x WHERE r.key = $1`, [v.key]))[0];
  ok(`${v.key} came = people who joined`, v.came, Number(p.came), 0);
  ok(`${v.key} paid = people who bought`, v.paid, Number(p.paid), 0);
  ok(`${v.key} heard the pitch`, v.heard, Number(p.heard), 0);
  const meta = num(await q(`SELECT coalesce(sum(d.spend), 0)::float FROM mc_meta_daily d JOIN mc_meta_accounts a USING (account_id) WHERE a.market = $1 AND d.day BETWEEN $2 AND $3`, [mk, v.window.from, v.window.to]));
  const google = num(await q(`SELECT coalesce(sum(spend), 0)::float FROM mc_google_daily WHERE market = $1 AND day BETWEEN $2 AND $3`, [mk, v.window.from, v.window.to]));
  ok(`${v.key} ads ${v.window.from}..${v.window.to}`, v.spend, meta + google, 1);
  ok(`${v.key} ROAS = paid × value ÷ ads`, v.roas, (v.paid * v.value) / (meta + google), 0.0001);
  const srcSum = v.sources.reduce((a, s) => a + s.paid, 0);
  console.log(`      ${v.key}: sources add up to ${srcSum} paid of ${v.paid} (a person with sign-ups in two places counts once in the total)`);
}

// 4. Every box = its list
const opp = await ceo.opportunityCounts({ market: null, from: new Date(Date.parse(today + "T00:00:00Z") - 59 * 864e5).toISOString().slice(0, 10), to: today });
const oppPeople = await ceo.opportunityPeople({ market: null, from: new Date(Date.parse(today + "T00:00:00Z") - 59 * 864e5).toISOString().slice(0, 10), to: today });
for (const k of Object.keys(ceo.oppTest)) ok(`opportunity box ${k} = its list`, opp[k], oppPeople.filter(ceo.oppTest[k]).length, 0);
ok("overview 60+ not bought = opportunity box (60 days)", ov.diamond.unpaid60, opp.ge60unpaid, 0);
// own count of 60+ not bought: union people by any id, independent loop
{
  const from = new Date(Date.parse(today + "T00:00:00Z") - 59 * 864e5).toISOString().slice(0, 10);
  const rows = await q(`SELECT x->'ids' AS ids, coalesce((x->>'minutes')::int, 0) AS m, (x->>'joined')::boolean AS j, x->>'paid' AS p FROM mc_report r, jsonb_array_elements(r.people) x
    WHERE r.key <> '_meta' AND r.row->>'day' BETWEEN $1 AND $2`, [from, today]);
  // people = connected groups of rows that share any email / phone (graph search, not the union-find ceo.js uses)
  const parsed = rows.map(r => ({ ids: (typeof r.ids === "string" ? JSON.parse(r.ids) : r.ids) || [], m: r.m, j: r.j, bought: r.p === "paid" || r.p === "already" }));
  const byId = new Map();
  parsed.forEach((r, i) => r.ids.forEach(id => { if (!byId.has(id)) byId.set(id, []); byId.get(id).push(i); }));
  const seen = new Array(parsed.length).fill(false), uniq = [];
  for (let i = 0; i < parsed.length; i++) {
    if (seen[i]) continue;
    const g = { m: 0, j: false, bought: false }, stack = [i]; seen[i] = true;
    while (stack.length) { const k = stack.pop(), r = parsed[k]; g.m = Math.max(g.m, r.m); g.j ||= r.j; g.bought ||= r.bought;
      for (const id of r.ids) for (const n of byId.get(id)) if (!seen[n]) { seen[n] = true; stack.push(n); } }
    uniq.push(g);
  }
  ok("60+ not bought, counted a second way", opp.ge60unpaid, uniq.filter(g => g.j && g.m >= 60 && !g.bought).length, 0);
}
const seed = await ceo.diamondSeeding({ today, withPeople: true });
ok("Diamond seeding: active = list", seed.active, seed.people.length, 0);
ok("Diamond seeding: bands add up to active", seed.bands.reduce((a, b) => a + b.active, 0), seed.active, 0);
ok("Diamond seeding: showcase + none = active", seed.showcase + seed.none, seed.active, 0);
for (const [i, b] of seed.bands.entries()) ok(`Diamond band ${i} never at a showcase = list`, b.none, (await ceo.diamondSeeding({ today, withPeople: true, band: i, kind: "none" })).people.length, 0);
const iv = (await ceo.ceoMasterclass({ market: "india" })).view;
for (const seg of ["left45", "nobuy60", "heard", "offer"]) ok(`${iv.key} ${seg} box = list`, iv[seg], (await ceo.masterclassPeople(iv.key, seg)).length, 0);
for (const [i, [, n]] of iv.bands.entries()) ok(`${iv.key} minutes band ${i} = list`, n, (await ceo.masterclassPeople(iv.key, "band" + i)).length, 0);

// 5. Hackathon box against Harsh's site (27 Dec)
const h = ov.hackathon;
if (h && !h.error) {
  ok("Straight W3 learning came (Harsh 956)", h.straight?.learning?.came, 956, 0);
  ok("Straight W1 base (Harsh 1,749)", h.straight?.learning?.base, 1749, 0);
  ok("Side W10 learning came (Harsh 343)", h.side?.learning?.came, 343, 0);
  ok("Last Straight W7 (Harsh 396)", h.lastW7?.w7, 396, 0);
  ok("Last Straight W1 (Harsh 1,148)", h.lastW7?.w1, 1148, 0);
  console.log(`      W2 actual return: ${h.w2?.came} of ${h.w2?.of} (Harsh 766 of 1,749)`);
}
console.log(`\n${pass} passed, ${fail} failed · rss ${Math.round(process.memoryUsage().rss / 1e6)} MB`);
process.exit(fail ? 1 : 0);
