// READ-ONLY. Ads money (ROAS) audit, 23 Dec (Sai: "make sure correct", "prove every number"): Meta and Google spend summed
// with plain SQL for each masterclass window, each buyer's money taken here from the sales sheet / Razorpay / Cashfree, the
// channel from where they signed up; then compared with what the page shows (roasReport) for All, Meta and Google.
//   PGLITE_DIR=data/pg-copy node scripts/roas-audit.mjs   (laptop copy; change the date range at the top for other periods)
import { initDb, q } from "../server/db.js";
import { fixEmailTypos, phoneKey } from "../server/match.js";
import { roasReport } from "../server/payments.js";
await initDb({ readOnly: true });
const add = (d, n) => new Date(Date.parse(d + "T00:00:00Z") + n * 864e5).toISOString().slice(0, 10);
const rows = await q(`SELECT key, row->>'day' AS day FROM mc_report WHERE key <> '_meta'`);
const allKeys = rows.map(r => r.key);
const cls = rows.filter(r => r.day >= "2026-11-23" && r.day <= "2026-12-23").map(r => r.key);
const acc = await q(`SELECT account_id, market, currency FROM mc_meta_accounts`);
console.log("Meta accounts:", acc.map(a => `${a.market}/${a.currency}`).join(", "));
const groupDays = m => [...new Set(rows.filter(r => (m === "intl" ? r.key.startsWith("intl:") : !r.key.startsWith("intl:"))).map(r => r.day))].sort();
const sales = await q(`SELECT email, phone, paid_on::text AS d, amount::float AS amount, upper(coalesce(currency,'INR')) AS cur, product FROM mc_sales`);
const pays = await q(`SELECT gateway, email, phone, (paid_at AT TIME ZONE 'Asia/Kolkata')::date::text AS d, amount::float AS amount, upper(coalesce(currency,'INR')) cur, status, description, notes, amount_refunded::float AS refunded FROM pay_payments WHERE status IN ('captured','SUCCESS','success','PAID')`);
const keyOf = (e, p) => [fixEmailTypos(e) && "e:" + fixEmailTypos(e), phoneKey(p) && "p:" + phoneKey(p)].filter(Boolean);
const rate = c => (c === "USD" ? 85 : c === "EUR" ? 90 : 1);
const chOf = s => (s === "Facebook / Instagram ads" ? "meta" : s === "YouTube / Google ads" ? "google" : "other");
const out = [];
for (const m of ["india", "intl"]) {
  const days = groupDays(m);
  for (const day of [...new Set(cls.filter(k => (m === "intl") === k.startsWith("intl:")).map(k => k.split(":")[1]))].sort()) {
    const prev = days[days.indexOf(day) - 1];
    const meta = Number((await q(`SELECT coalesce(sum(d.spend),0)::float s FROM mc_meta_daily d JOIN mc_meta_accounts a USING (account_id) WHERE a.market = $1 AND d.day > $2 AND d.day <= $3`, [m, prev, day]))[0].s);
    const google = Number((await q(`SELECT coalesce(sum(spend),0)::float s FROM mc_google_daily WHERE market = $1 AND day > $2 AND day <= $3`, [m, prev, day]))[0].s);
    const keys = m === "intl" ? [`intl:${day}`] : [`india:${day}`, `repeat:${day}`];
    const ppl = await q(`SELECT p.v->'ids' ids, p.v->>'source' src FROM mc_report r, jsonb_array_elements(r.people) p(v) WHERE r.key = ANY($1::text[]) AND p.v->>'paid' = 'paid'`, [keys]);
    // one person once (11 am and 8 pm can both hold them)
    const seen = new Set(), buyers = [];
    for (const p of ppl) { const ids = typeof p.ids === "string" ? JSON.parse(p.ids) : p.ids; if (ids.some(i => seen.has(i))) continue; ids.forEach(i => seen.add(i)); buyers.push({ ids, ch: chOf(p.src) }); }
    for (const b of buyers) b.money = null;
    (globalThis.ALLB ||= []).push(...buyers.map(b => ({ ...b, g: `${m}:${day}`, rawSrc: ppl.filter(p => (typeof p.ids === "string" ? JSON.parse(p.ids) : p.ids).some(i => b.ids.includes(i))).map(p => p.src) })));
    const T = { all: { b: 0, r: 0, none: 0 }, meta: { b: 0, r: 0, none: 0 }, google: { b: 0, r: 0, none: 0 }, other: { b: 0, r: 0, none: 0 } };
    for (const b of buyers) {
      const ids = new Set(b.ids), inWin = d => d >= day && d <= add(day, 7);
      const sr = sales.filter(s => inWin(s.d) && s.amount > 0 && keyOf(s.email, s.phone).some(k => ids.has(k)) && (/silver/i.test(s.product || "") || !/flute|diamond|gold|platinum/i.test(s.product || "")));
      let money = sr.length ? Math.max(...sr.map(s => s.amount * rate(s.cur))) : 0;
      if (!money) { const pr = pays.filter(p => inWin(p.d) && p.cur === "INR" && p.amount >= 1000 && keyOf(p.email, p.phone).some(k => ids.has(k)) && !/flute|diamond|gold|platinum/i.test(`${p.description || ""} ${JSON.stringify(p.notes || {})}`)); money = pr.length ? Math.max(...pr.map(p => p.amount - (p.refunded || 0))) : 0; }
      b.money = money; const gb = globalThis.ALLB.find(x => x.g === `${m}:${day}` && x.ids === b.ids); if (gb) gb.money = money;
      for (const c of ["all", b.ch]) { T[c].b++; T[c].r += money; if (!money) T[c].none++; }
    }
    out.push({ g: `${m}:${day}`, meta, google, T });
  }
}
const app = {}; for (const src of ["all", "meta", "google"]) app[src] = await roasReport(cls, allKeys, { src });
const f = n => Math.round(n).toLocaleString("en-IN");
let ok = 0, bad = 0;
const cmp = (label, mine, page, tol = 1) => { const good = Math.abs(mine - page) <= tol; good ? ok++ : bad++; return `${label} ${f(mine)}${good ? " =" : " ≠ page " + f(page)}`; };
for (const o of out) {
  const ga = app.all.groups.find(x => x.key === o.g), gm = app.meta.groups.find(x => x.key === o.g), gg = app.google.groups.find(x => x.key === o.g);
  console.log(`\n${o.g}  (ads ${ga.from} – ${ga.to})`);
  console.log("  " + [cmp("Meta spend", o.meta, ga.metaSpend), cmp("Google spend", o.google, ga.googleSpend || 0)].join(" · "));
  console.log("  All:    " + [cmp("buyers", o.T.all.b, ga.buyers, 0), cmp("sales ₹", o.T.all.r, ga.revenue)].join(" · ") + ` · ROAS ${(o.T.all.r / (o.meta + o.google)).toFixed(2)} (page ${ga.roas?.toFixed(2)})`);
  console.log("  Meta:   " + [cmp("buyers", o.T.meta.b, gm.buyers, 0), cmp("sales ₹", o.T.meta.r, gm.revenue)].join(" · ") + ` · ROAS ${(o.T.meta.r / o.meta).toFixed(2)} (page ${gm.roas?.toFixed(2)})`);
  console.log("  Google: " + [cmp("buyers", o.T.google.b, gg.buyers, 0), cmp("sales ₹", o.T.google.r, gg.revenue)].join(" · ") + ` · ROAS ${o.google ? (o.T.google.r / o.google).toFixed(2) : "unknown (no Google spend)"} (page ${gg.roas == null ? "unknown" : gg.roas.toFixed(2)})`);
  console.log(`  Other (organic, Zoom only, WhatsApp…): buyers ${o.T.other.b}, sales ₹${f(o.T.other.r)} - only in All`);
  console.log(`  check: Meta + Google + other = All? buyers ${o.T.meta.b + o.T.google.b + o.T.other.b === o.T.all.b ? "yes" : "NO"}, sales ${Math.abs(o.T.meta.r + o.T.google.r + o.T.other.r - o.T.all.r) < 1 ? "yes" : "NO"}`);
}
const S = k => out.reduce((a, o) => a + o.T[k].r, 0), Bn = k => out.reduce((a, o) => a + o.T[k].b, 0), MS = out.reduce((a, o) => a + o.meta, 0), GS = out.reduce((a, o) => a + o.google, 0);
console.log(`\nLAST 30 DAYS card`);
console.log("  All:    " + [cmp("spent", MS + GS, app.all.total.spend), cmp("sales ₹", S("all"), app.all.total.revenue), cmp("buyers", Bn("all"), app.all.total.buyers, 0)].join(" · ") + ` · ₹${(S("all") / (MS + GS)).toFixed(2)} back per ₹1`);
console.log("  Meta:   " + [cmp("spent", MS, app.meta.total.spend), cmp("sales ₹", S("meta"), app.meta.total.revenue), cmp("buyers", Bn("meta"), app.meta.total.buyers, 0)].join(" · ") + ` · ₹${(S("meta") / MS).toFixed(2)}`);
console.log("  Google: " + [cmp("spent", GS, app.google.total.spend), cmp("sales ₹", S("google"), app.google.total.revenue), cmp("buyers", Bn("google"), app.google.total.buyers, 0)].join(" · ") + ` · ₹${(S("google") / GS).toFixed(2)}`);
console.log(`\n${ok} match, ${bad} differ`);

const A = globalThis.ALLB, groups2 = [];
for (const b of A) { const hit = groups2.find(v => b.ids.some(i => v.ids.includes(i))); if (hit) { hit.gs.push(b.g); hit.ids = [...new Set([...hit.ids, ...b.ids])]; hit.moneys.push(b.money); } else groups2.push({ ids: [...b.ids], gs: [b.g], moneys: [b.money] }); }
const multi = groups2.filter(v => v.gs.length > 1);
console.log(`unique buyers ${groups2.length}; in 2+ masterclass rows: ${multi.length} people, extra money ₹${f(multi.reduce((a, v) => a + v.moneys.slice(1).reduce((x, y) => x + y, 0), 0))}`);
const kinds = {}; for (const v of multi) { const k = v.gs.map(g => g.split(":")[0]).sort().join(" + "); kinds[k] = (kinds[k] || 0) + 1; } console.log("which rows:", kinds);
for (const v of multi.slice(0, 4)) console.log("  e.g.", v.ids[0], v.gs.join(" & "), "₹", v.moneys.join(" / "));
for (const b of A.filter(b => new Set(b.rawSrc.map(chOf)).size > 1)) console.log("  mixed source:", b.g, b.ids[0], b.rawSrc.join(" | "), "-> my check put them under", b.ch);

// the card: each person once per market (India, International), like the Bought tile
let cardB = 0, cardR = 0;
for (const mk of ["india", "intl"]) { const gsx = []; for (const b of A.filter(b => b.g.startsWith(mk))) { const hit = gsx.find(v => b.ids.some(i => v.ids.includes(i))); if (hit) { hit.ids = [...new Set([...hit.ids, ...b.ids])]; } else gsx.push({ ids: [...b.ids], money: b.money }); } cardB += gsx.length; cardR += gsx.reduce((a, v) => a + v.money, 0); }
console.log(`card, each person once per market: buyers ${cardB} (page ${app.all.total.buyers}) · sales ₹${f(cardR)} (page ₹${f(app.all.total.revenue)})`);
const d5 = A.filter(b => b.g === "intl:2026-12-05" && b.money > 20000); for (const b of d5) console.log("  intl 5 Dec, my check found ₹" + f(b.money) + " for", b.ids[0]);

// how the page's Bought tile counts: paidWho = each paid person's FIRST key, unique
{ const keys = cls; const pr = await q(`SELECT r.key, p.v->'keys' ks, p.v->'ids' ids FROM mc_report r, jsonb_array_elements(r.people) p(v) WHERE r.key = ANY($1::text[]) AND p.v->>'paid' = 'paid'`, [keys]);
  const P = v => (typeof v === "string" ? JSON.parse(v) : v) || [];
  const first = new Set(pr.map(x => P(x.ks)[0] || P(x.ids)[0]));
  const comp = []; for (const x of pr) { const ids = [...P(x.ks), ...P(x.ids)]; const hit = comp.filter(c => ids.some(i => c.has(i))); if (hit.length) { const c0 = hit[0]; for (const c of hit.slice(1)) { c.forEach(i => c0.add(i)); comp.splice(comp.indexOf(c), 1); } ids.forEach(i => c0.add(i)); } else comp.push(new Set(ids)); }
  console.log(`Bought tile rule (first key unique): ${first.size} · same people joined by any email or phone: ${comp.length}`);
  const dup = comp.filter(c => [...first].filter(k => c.has(k)).length > 1); for (const c of dup.slice(0, 6)) console.log("  counted twice:", [...first].filter(k => c.has(k)).join("  and  ")); }

{ const firstMoney = []; for (const b of A) { const hit = firstMoney.find(v => b.ids.some(i => v.ids.includes(i))); if (hit) hit.ids = [...new Set([...hit.ids, ...b.ids])]; else firstMoney.push({ ids: [...b.ids], money: b.money, g: b.g }); }
  const tot = firstMoney.reduce((a, v) => a + v.money, 0);
  console.log(`ALL, each person once (their first masterclass in the period): ${firstMoney.length} buyers · ₹${f(tot)} · minus the ₹27,737 payment not at a Silver price = ₹${f(tot - 27737)} (page ₹${f(app.all.total.revenue)})`); }

for (const ch of ["meta", "google"]) { const L = []; for (const b of A.filter(b => b.rawSrc.some(x => chOf(x) === ch))) { const hit = L.find(v => b.ids.some(i => v.ids.includes(i))); if (hit) hit.ids = [...new Set([...hit.ids, ...b.ids])]; else L.push({ ids: [...b.ids], money: b.money }); }
  const tot = L.reduce((a, v) => a + v.money, 0) - (ch === "meta" ? 27737 : 0);
  console.log(`${ch.toUpperCase()}, each person once: ${L.length} buyers (page ${app[ch].total.buyers}) · ₹${f(tot)} (page ₹${f(app[ch].total.revenue)}) · ₹${(tot / (ch === "meta" ? MS : GS)).toFixed(2)} back per ₹1 (page ${app[ch].total.roas.toFixed(2)})`); }

// 23 Dec rule: each sale counts once, for the LATEST masterclass the buyer was in before buying - recount each row that way
{ const groupsOrder = [...new Set(A.map(b => b.g))].sort((x, y) => x.split(":")[1].localeCompare(y.split(":")[1]));
  const persons = []; for (const b of A) { const hit = persons.find(v => b.ids.some(i => v.ids.includes(i))); if (hit) { hit.ids = [...new Set([...hit.ids, ...b.ids])]; hit.rows.push(b); } else persons.push({ ids: [...b.ids], rows: [b] }); }
  const per = new Map();
  for (const v of persons) { const lastRow = v.rows.sort((x, y) => groupsOrder.indexOf(x.g) - groupsOrder.indexOf(y.g))[v.rows.length - 1];
    const money = lastRow.money - (/sudhir\.chande2022/.test(lastRow.ids.join(" ")) ? 27737 : 0);
    const t = per.get(lastRow.g) || { b: 0, r: 0 }; t.b++; t.r += money; per.set(lastRow.g, t); }
  let good = 0, badN = 0;
  for (const g of app.all.groups.filter(x => x.spend > 0)) { const t = per.get(g.key) || { b: 0, r: 0 }; const okRow = t.b === g.buyers && Math.abs(t.r - g.revenue) < 1; okRow ? good++ : badN++;
    console.log(`  each sale once · ${g.key}: buyers ${t.b} (page ${g.buyers}) · came in ₹${f(t.r)} (page ₹${f(g.revenue)}) ${okRow ? "=" : "DIFFERENT"}`); }
  console.log(`each sale once, row by row: ${good} match, ${badN} differ`); }
process.exit(0);
