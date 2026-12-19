// READ-ONLY Meta audit (Sai 19 Dec: "every thing test must match numbers"). Asks Meta again, separately, for its own
// totals and compares them with what the CRM saved and shows:
//  1. each account, each day: spend, impressions, clicks, landing page views, leads, purchases = Meta's account totals
//  2. each campaign over the last 30 days = Meta's campaign totals
//  3. the people in the Meta ads box = a separate count from the saved people; campaigns add up to the totals
//  4. every Meta ad ID in the sign-up sheets is an ad we hold (exact, or the one ad with the same first 15 digits)
// Only GET requests to Meta.  node --env-file=.env scripts/meta-audit.mjs    (laptop copy: PGLITE_DIR=data/pg-copy, DATABASE_URL=)
import { initDb, q } from "../server/db.js";
import * as meta from "../server/meta.js";
import * as mc from "../server/masterclass.js";

await initDb({ readOnly: true });
let pass = 0, fail = 0; const fails = [];
const check = (name, ok, detail = "") => { if (ok) pass++; else { fail++; fails.push(`${name}  ${detail}`); } if (!ok || process.env.VERBOSE) console.log(`${ok ? "PASS" : "FAIL"}  ${name}  ${detail}`); };
const T = process.env.META_ACCESS_TOKEN, V = "v23.0";
const get = async (p, qq = {}) => { const u = new URL(p.startsWith("http") ? p : `https://graph.facebook.com/${V}/${p}`); if (!p.startsWith("http")) for (const [k, v] of Object.entries(qq)) u.searchParams.set(k, v); u.searchParams.set("access_token", T); const j = await (await fetch(u)).json(); if (j.error) throw new Error(j.error.message); return j; };
const all = async (p, qq) => { const out = []; let j = await get(p, qq); for (let i = 0; i < 100; i++) { out.push(...(j.data || [])); if (!j.paging?.next) break; j = await get(j.paging.next); } return out; };
const act = (a, t) => Number(((a || []).find(x => x.action_type === t) || {}).value || 0);
const near = (a, b) => Math.abs(Number(a) - Number(b)) < 0.005;

// Meta still moves today, yesterday and the day before (spend keeps running, late impressions land): those 3 days are
// listed, not judged; the daily read takes them again. Every older day must match to the paisa.
const settledTo = d => new Date(Date.parse(d) - 3 * 864e5).toISOString().slice(0, 10);
const accts = await q(`SELECT account_id, name, synced_to::text AS to FROM mc_meta_accounts WHERE error IS NULL ORDER BY name`);
check("accounts read", accts.length >= 1, `${accts.length}`);
// 1. per account per day
for (const a of accts) {
  const theirs = await all(`${a.account_id}/insights`, { level: "account", time_increment: 1, time_range: JSON.stringify({ since: meta.META_SINCE, until: a.to }), fields: "spend,impressions,clicks,actions", limit: 500 });
  const ours = new Map((await q(`SELECT day::text d, sum(spend)::float s, sum(impressions)::float i, sum(clicks)::float c, sum(lpv)::int l, sum(leads)::int ld, sum(purchases)::int p FROM mc_meta_daily WHERE account_id = $1 GROUP BY 1`, [a.account_id])).map(r => [r.d, r]));
  let days = 0, bad = 0; const first = [];
  const moving = [];
  for (const x of theirs) {
    if (x.date_start > settledTo(a.to)) { const o = ours.get(x.date_start) || { s: 0 }; moving.push(`${x.date_start} Meta ₹${x.spend} · CRM ₹${o.s}`); continue; }
    const o = ours.get(x.date_start) || { s: 0, i: 0, c: 0, l: 0, ld: 0, p: 0 };
    const ok = near(o.s, x.spend) && o.i === Number(x.impressions) && o.c === Number(x.clicks) && o.l === act(x.actions, "landing_page_view") && o.ld === act(x.actions, "lead") && o.p === act(x.actions, "purchase");
    days++; if (!ok) { bad++; if (first.length < 3) first.push(`${x.date_start}: Meta ₹${x.spend}/${x.impressions}/${x.clicks}/${act(x.actions, "lead")} · CRM ₹${o.s}/${o.i}/${o.c}/${o.ld}`); }
  }
  const extra = [...ours.keys()].filter(d => d <= settledTo(a.to) && !theirs.some(x => x.date_start === d) && ours.get(d).s > 0);
  check(`${a.name}: every settled day ${meta.META_SINCE} – ${settledTo(a.to)} = Meta (spend, impressions, clicks, page views, leads, purchases)`, !bad && !extra.length, `${days} days, ${bad} differ${extra.length ? `, ${extra.length} extra` : ""} ${first.join(" | ")}`);
  const sumT = theirs.filter(x => x.date_start <= settledTo(a.to)).reduce((t, x) => t + Number(x.spend), 0), sumO = [...ours].filter(([d]) => d <= settledTo(a.to)).reduce((t, [, r]) => t + r.s, 0);
  if (moving.length) console.log(`INFO  ${a.name}: still changing in Meta (taken again by the daily read): ${moving.join(" | ")}`);
  check(`${a.name}: total spend of settled days = Meta`, Math.abs(sumT - sumO) < 0.05, `Meta ₹${sumT.toFixed(2)} · CRM ₹${sumO.toFixed(2)}`);
}
// 2. per campaign, last 30 days before the newest full day
const to = settledTo(accts.map(a => a.to).sort()[0]), from = new Date(Date.parse(to) - 29 * 864e5).toISOString().slice(0, 10);
for (const a of accts) {
  const theirs = await all(`${a.account_id}/insights`, { level: "campaign", time_range: JSON.stringify({ since: from, until: to }), fields: "campaign_id,campaign_name,spend,clicks,actions", limit: 500 });
  const ours = new Map((await q(`SELECT campaign_id, sum(spend)::float s, sum(clicks)::float c, sum(leads)::int l FROM mc_meta_daily WHERE account_id = $1 AND day BETWEEN $2 AND $3 GROUP BY 1`, [a.account_id, from, to])).map(r => [r.campaign_id, r]));
  const bad = theirs.filter(x => { const o = ours.get(x.campaign_id) || { s: 0, c: 0, l: 0 }; return !near(o.s, x.spend) || o.c !== Number(x.clicks) || o.l !== act(x.actions, "lead"); });
  check(`${a.name}: ${theirs.length} campaigns ${from} – ${to} = Meta (spend, clicks, leads)`, !bad.length, bad.slice(0, 3).map(x => `${x.campaign_name}: Meta ₹${x.spend}, CRM ₹${(ours.get(x.campaign_id) || {}).s}`).join(" | "));
}
// 3. the box: people = a separate count; campaigns add up
const sum = await mc.reportSummary(), allKeys = sum.rows.map(r => r.key);
for (const keys of [sum.rows.filter(r => r.day >= from).map(r => r.key), ["india:2026-12-13"], ["intl:2026-12-12"], ["repeat:2026-12-13", "india:2026-12-13"]]) {
  // one masterclass at a time (many people lists in one answer drop the live connection)
  const days = []; for (const k of keys.filter(k => !k.startsWith("repeat:"))) days.push(...await mc.reportPeople([k]));
  const pk = new Map(days.map(d => [d.key, d.people]));
  const r = await meta.adsReport(keys, allKeys, pk);
  const ppl = days.flatMap(d => d.people).filter(p => p.registered && p.paid !== "already" && p.platform === "Meta");
  const label = keys.length > 3 ? `last 30 days (${keys.length} masterclasses)` : keys.join(" + ");
  check(`${label}: signed up = saved people with a Meta ad`, r.total.signups === ppl.length, `box ${r.total.signups} · people ${ppl.length}`);
  check(`${label}: came = joined or came at 8 pm`, r.total.came === ppl.filter(p => p.joined || p.segment === "came8pm").length);
  check(`${label}: bought = paid`, r.total.bought === ppl.filter(p => p.paid === "paid").length);
  const cs = k => r.campaigns.reduce((t, c) => t + c[k], 0);
  check(`${label}: campaigns add up (spend, clicks, leads)`, near(cs("spend"), r.total.spend) && cs("clicks") === r.total.clicks && cs("leads") === r.total.leads);
  check(`${label}: campaigns' people + not in these campaigns = signed up`, cs("signups") + r.total.unmatched === r.total.signups, `${cs("signups")} + ${r.total.unmatched} vs ${r.total.signups}`);
  // each campaign row of the box = Meta's own campaign total over exactly the box's dates (asked again, per market)
  const metaCamp = new Map();
  for (const rg of r.ranges) for (const a of accts.filter(x => (/international/i.test(x.name) ? "intl" : "india") === rg.market)) {
    for (const x of await all(`${a.account_id}/insights`, { level: "campaign", time_range: JSON.stringify({ since: rg.from, until: rg.to }), fields: "campaign_id,spend,clicks,actions", limit: 500 })) {
      const c = metaCamp.get(x.campaign_id) || { s: 0, c: 0, l: 0 }; c.s += Number(x.spend); c.c += Number(x.clicks); c.l += act(x.actions, "lead"); metaCamp.set(x.campaign_id, c);
    }
  }
  const settledAll = r.ranges.every(rg => rg.to <= to);
  const off = r.campaigns.filter(c => { const m = metaCamp.get(c.campaign_id) || { s: 0, c: 0, l: 0 }; return !near(m.s, c.spend) || m.c !== c.clicks || m.l !== c.leads; });
  check(`${label}: each of ${r.campaigns.length} campaigns = Meta over the same dates (${r.ranges.map(x => `${x.market} ${x.from}–${x.to}`).join(", ")})${settledAll ? "" : " [has unsettled days]"}`, !off.length,
    off.slice(0, 3).map(c => `${c.campaign_name}: box ₹${c.spend} · Meta ₹${(metaCamp.get(c.campaign_id) || {}).s}`).join(" | "));
  const want = (await q(`SELECT sum(d.spend)::float s FROM mc_meta_daily d JOIN mc_meta_accounts a ON a.account_id = d.account_id WHERE ${r.ranges.map((x, i) => `(a.market = $${i * 3 + 1} AND d.day BETWEEN $${i * 3 + 2} AND $${i * 3 + 3})`).join(" OR ")}`, r.ranges.flatMap(x => [x.market, x.from, x.to])))[0].s;
  check(`${label}: spent = the saved days of its weeks`, near(want, r.total.spend), `₹${r.total.spend}`);
}
// 4. sheet ad IDs
const ads = (await q(`SELECT DISTINCT ad_id FROM mc_meta_daily`)).map(r => r.ad_id), m = meta.adMatcher(ads);
const ids0 = await q(`SELECT ad_id, count(*)::int n FROM mc_leads WHERE platform = 'Meta' AND ad_id <> '' AND signed_up_day >= $1 GROUP BY 1`, [meta.META_SINCE]);
const ids = ids0.filter(x => /^\d+$/.test(x.ad_id)), noId = ids0.filter(x => !/^\d+$/.test(x.ad_id));
if (noId.length) console.log(`INFO  ${noId.reduce((t, x) => t + x.n, 0)} sign-ups carry no ad ID in the sheet (${noId.map(x => x.ad_id).join(", ")}: the ad link's ID was never filled in)`);
const miss = ids.filter(x => !m(x.ad_id));
check(`every Meta ad ID in the sheets since ${meta.META_SINCE} is an ad we hold`, !miss.length, `${ids.length - miss.length} of ${ids.length} ids; ${miss.reduce((t, x) => t + x.n, 0)} sign-ups on unknown ads ${miss.slice(0, 3).map(x => x.ad_id).join(", ")}`);
console.log(`\n${pass} passed, ${fail} failed`);
if (fails.length) console.log("FAILED:\n" + fails.join("\n"));
process.exit(0);
