// Google / YouTube ads spend from Suyash's sheet + ROAS All / Meta / Google (Sai 22 Dec: "show all by default, and filters
// so we can see Meta only and Google only"; "every number must be correct"). A pretend Google answers here: the real sheet
// is never called, and only GET reads of the sheet are ever sent.
import { test } from "node:test";
import assert from "node:assert/strict";
import { initDb, q } from "../server/db.js";
import * as gs from "../server/googlespend.js";
import * as pay from "../server/payments.js";

await initDb({ url: "", dataDir: ":memory:" });

const HEAD = ["Date", "Account ID", "Spends", "Impressions", "CPM", "CTR", "Click", "Conversions"];
const spec = { tab: "GA Sheet", market: "india", first: "2025-12-30" };
const row = (d, spend, imp = 10, clicks = 1) => [d, "3905713386", String(spend), String(imp), "1", "1", String(clicks), "0"];

test("RULE Google spend tab: no year in the date - worked out from the first row, +1 when the month goes back (Dec → Jan)", () => {
  const out = gs.parseSpendTab([HEAD, row("December 30", 100), row("December 31", "₹1,234.50"), row("January 1", 50, 7, 2), row("January 2", 0)], spec, "2026-01-02");
  assert.deepEqual(out.map(x => [x.day, x.spend]), [["2025-12-30", 100], ["2025-12-31", 1234.5], ["2026-01-01", 50], ["2026-01-02", 0]]);
  assert.deepEqual([out[2].impressions, out[2].clicks], [7, 2]);
});

test("RULE Google spend tab: a gap, a repeated day, a day going back, a wrong first row or a day that doesn't exist refuses the whole tab", () => {
  const bad = rows => assert.throws(() => gs.parseSpendTab([HEAD, ...rows], spec, "2026-03-31"));
  bad([row("December 30", 1), row("January 1", 1)]); // Dec 31 missing: the year could be wrong after it
  bad([row("December 30", 1), row("December 30", 1)]); // repeated
  bad([row("December 30", 1), row("December 31", 1), row("December 29", 1)]); // going back
  bad([row("December 31", 1)]); // the first row is not the one we know
  assert.throws(() => gs.parseSpendTab([HEAD, row("February 28", 1), row("February 29", 1)], { ...spec, first: "2026-02-28" }, "2026-03-31"), /not a real date in 2026/);
  bad([row("Dec 30th", 1)]); // not like "June 1"
  assert.throws(() => gs.parseSpendTab([["Day", "Spends"], row("December 30", 1)], spec, "2026-03-31"), /no "date" column/);
});

test("RULE Google spend tab: rows after today are dropped when empty (₹0) and refused when they have spend; the last day kept ≤ today", () => {
  const out = gs.parseSpendTab([HEAD, row("December 30", 5), row("December 31", 0), row("January 1", 0)], spec, "2025-12-30");
  assert.deepEqual(out.map(x => x.day), ["2025-12-30"]);
  assert.throws(() => gs.parseSpendTab([HEAD, row("December 30", 5), row("December 31", 9)], spec, "2025-12-30"), /after today/);
});

test("RULE the cross-check: each month's days add up to Suyash's monthly total (Daily Stats YT Spends); a month that differs is named", () => {
  const days = [{ day: "2026-10-31", spend: 100.5 }, { day: "2026-11-01", spend: 200 }, { day: "2026-11-02", spend: 0.25 }];
  const stats = [["", "FB Spends", "FB Leads", "FB CPL", "YT Spends"], ["October 2026", "₹9", "1", "", "₹100.50"], ["November 2026", "", "", "", "₹200.25"], ["1 November", "", "", "", "₹200.00"]];
  assert.deepEqual(gs.monthCheck(days, stats, "YT Spends"), { checked: 2, differ: [] });
  const off = gs.monthCheck(days, [stats[0], ["November 2026", "", "", "", "₹2,900,267.13"]], "YT Spends");
  assert.deepEqual(off.differ.map(x => x.month), ["2026-11"]);
  assert.equal(gs.monthCheck(days, stats, "GA Spends").note, 'no "GA Spends" column');
});

// pretend Google: the token endpoint and the sheet's values (GET only)
const tabs = {
  "GA Sheet": [HEAD, ...["2026-11-23", "2026-11-24", "2026-11-25", "2026-11-26", "2026-11-27", "2026-11-28", "2026-11-29", "2026-11-30", "2026-12-01", "2026-12-02", "2026-12-03", "2026-12-04", "2026-12-05", "2026-12-06"]
    .map((d, i) => row(new Date(d + "T00:00:00Z").toLocaleDateString("en-US", { month: "long", day: "numeric", timeZone: "UTC" }), 100 + i))],
  "GA-int": [HEAD, row("November 29", 0), row("November 30", 50), row("December 1", 0), row("December 2", 0), row("December 3", 0), row("December 4", 0), row("December 5", 0), row("December 6", 0)],
  "Daily Stats": [["", "FB Spends", "FB Leads", "FB CPL", "YT Spends"], ["November 2026", "", "", "", String(100 + 101 + 102 + 103 + 104 + 105 + 106 + 107)]],
  "Daily Stats - International": [["", "FB Spends", "FB Leads", "FB CPL", "GA Spends"], ["November 2026", "", "", "", "₹50.00"]]
};
let failTab = null;
const gCalls = [];
const fakeGoogle = async (url, opts = {}) => {
  const u = String(url);
  gCalls.push({ method: opts.method || "GET", u });
  if (u.startsWith("https://oauth2.googleapis.com/token")) return { ok: true, json: async () => ({ access_token: "t", expires_in: 3600 }) };
  const tab = decodeURIComponent(u.split("/values/")[1].split("?")[0]).split("!")[0].replace(/^'|'$/g, "");
  if (tab === failTab) return { ok: false, status: 500, json: async () => ({ error: { message: "boom" } }) };
  const from = Number(decodeURIComponent(u).match(/!A(\d+):/)[1]);
  return { ok: true, json: async () => ({ values: from === 1 ? tabs[tab] : [] }) };
};
const env = { GOOGLE_OAUTH_CLIENT_ID: "c", GOOGLE_OAUTH_CLIENT_SECRET: "s", GOOGLE_OAUTH_REFRESH_TOKEN: "r" };
const SPECS = [{ tab: "GA Sheet", market: "india", first: "2026-11-23", check: { tab: "Daily Stats", col: "YT Spends" } }, { tab: "GA-int", market: "intl", first: "2026-11-29", check: { tab: "Daily Stats - International", col: "GA Spends" } }];

test("RULE Google spend read: both tabs in full into mc_google_daily (India = GA Sheet, International = GA-int), only GETs to the sheet; a failed tab keeps its last good read", async () => {
  gs.GOOGLE_SPEND_TABS.splice(0, gs.GOOGLE_SPEND_TABS.length, ...SPECS); // the test's own first days
  assert.deepEqual(await gs.syncGoogleSpend({ env: {}, fetchImpl: () => { throw new Error("called"); } }), { configured: false });
  const r = await gs.syncGoogleSpend({ env, fetchImpl: fakeGoogle, today: "2026-12-06" });
  assert.deepEqual(r.tabs.map(t => [t.tab, t.market, t.days, t.from, t.to]), [["GA Sheet", "india", 14, "2026-11-23", "2026-12-06"], ["GA-int", "intl", 8, "2026-11-29", "2026-12-06"]]);
  assert.match(r.tabs[0].check, /1 months agree with Daily Stats/);
  assert.ok(gCalls.filter(c => c.u.includes("sheets.googleapis.com")).every(c => c.method === "GET"), "the sheet is only read");
  const sums = await q(`SELECT market, sum(spend)::float AS s, count(*)::int AS n FROM mc_google_daily GROUP BY 1 ORDER BY 1`);
  assert.deepEqual(sums.map(x => [x.market, x.s, x.n]), [["india", 14 * 100 + 91, 14], ["intl", 50, 8]]);
  // read again: replaced, not doubled
  await gs.syncGoogleSpend({ env, fetchImpl: fakeGoogle, today: "2026-12-06" });
  assert.equal(Number((await q(`SELECT count(*)::int AS n FROM mc_google_daily`))[0].n), 22);
  failTab = "GA-int";
  const r2 = await gs.syncGoogleSpend({ env, fetchImpl: fakeGoogle, today: "2026-12-06" });
  failTab = null;
  assert.match(r2.tabs[1].error, /boom/);
  const st = await gs.googleSpendStatus(env);
  assert.deepEqual(st.tabs.map(t => [t.tab, t.lastDay, !!t.error, !!t.syncedAt]), [["GA Sheet", "2026-12-06", false, true], ["GA-int", "2026-12-06", true, true]], "the last good read stays, with the error shown");
  assert.equal(Number((await q(`SELECT count(*)::int AS n FROM mc_google_daily WHERE market = 'intl'`))[0].n), 8);
});

test("RULE Google spend of a window: unknown (null) when not read that far; days before the tab's first row are ₹0", async () => {
  const m = await gs.googleSpendOf([{ g: "india:2026-11-29", market: "india", from: "2026-11-23", to: "2026-11-29" }, { g: "intl:2026-11-28", market: "intl", from: "2026-11-22", to: "2026-11-28" },
    { g: "india:2026-12-13", market: "india", from: "2026-12-07", to: "2026-12-13" }]);
  assert.equal(m.get("india:2026-11-29"), 100 + 101 + 102 + 103 + 104 + 105 + 106);
  assert.equal(m.get("intl:2026-11-28"), 0, "before GA-int starts: no International Google ads");
  assert.equal(m.get("india:2026-12-13"), null, "read only up to 6 Dec: not known, never ₹0");
});

test("RULE ads channel of a buyer: Facebook / Instagram ads = meta, YouTube / Google ads = google, the rest = other; the filter takes all / meta / google (fb = meta)", () => {
  assert.equal(pay.adChannelOf("Facebook / Instagram ads"), "meta");
  assert.equal(pay.adChannelOf("YouTube / Google ads"), "google");
  for (const s of ["Organic", "Zoom only (no sign-up form)", "WhatsApp", "EverWebinar", "Other", "Not given", null]) assert.equal(pay.adChannelOf(s), "other", s);
  assert.deepEqual(["all", "meta", "fb", "google", "yt", "x", undefined].map(pay.roasSrc), ["all", "meta", "meta", "google", "google", "all", "all"]);
});

test("RULE ROAS All = every buyer ÷ (Meta + Google); Meta = Meta-ad buyers ÷ Meta; Google = Google-ad buyers ÷ Google; ₹0 Google = unknown, never infinity", async () => {
  const { ensureMetaTables } = await import("../server/meta.js");
  await ensureMetaTables();
  await q(`INSERT INTO mc_meta_accounts (account_id, name, currency, market) VALUES ('act_i', 'Flutefingers', 'INR', 'india'), ('act_x', 'Flutefingers International', 'INR', 'intl')`);
  await q(`INSERT INTO mc_meta_daily (day, account_id, ad_id, spend) VALUES ('2026-11-25','act_i','a1',1000), ('2026-11-29','act_i','a1',1000), ('2026-11-28','act_x','x1',3000)`);
  const p = (email, paid, source) => ({ name: "", email, ids: [`e:${email}`], paid, source });
  await q(`INSERT INTO mc_report (key, row, people, curve, built_at) VALUES ('india:2026-11-29', '{}', $1, '{}', now()), ('repeat:2026-11-29', '{}', $2, '{}', now()), ('intl:2026-11-28', '{}', $3, '{}', now())`,
    [JSON.stringify([p("m@x.com", "paid", "Facebook / Instagram ads"), p("g@x.com", "paid", "YouTube / Google ads"), p("o@x.com", "paid", "Organic")]),
      JSON.stringify([p("g2@x.com", "paid", "YouTube / Google ads")]), JSON.stringify([p("im@x.com", "paid", "Facebook / Instagram ads")])]);
  await q(`INSERT INTO mc_sales (source_key, sheet, email, paid_on, amount, currency, paid_via) VALUES ('1','L1','m@x.com','2026-11-29',6999,'INR','TagMango'), ('2','L1','g@x.com','2026-11-30',4999,'INR','TagMango'),
    ('3','L1','o@x.com','2026-11-29',7999,'INR','TagMango'), ('4','L1','g2@x.com','2026-11-29',6999,'INR','TagMango'), ('5','L1','im@x.com','2026-11-28',100,'USD','TagMango')`);
  const all = ["india:2026-11-22", "india:2026-11-29", "repeat:2026-11-29", "intl:2026-11-21", "intl:2026-11-28"], keys = ["india:2026-11-29", "repeat:2026-11-29", "intl:2026-11-28"];
  const gSpend = 100 + 101 + 102 + 103 + 104 + 105 + 106; // GA Sheet 23-29 Nov
  const A = await pay.roasReport(keys, all, { src: "all" }), M = await pay.roasReport(keys, all, { src: "meta" }), G = await pay.roasReport(keys, all, { src: "google" });
  const ia = A.groups.find(g => g.key === "india:2026-11-29");
  assert.deepEqual([ia.metaSpend, ia.googleSpend, ia.spend, ia.googleMissing], [2000, gSpend, 2000 + gSpend, false]);
  assert.equal(ia.revenue, 6999 + 4999 + 7999 + 6999);
  assert.deepEqual([ia.byCh.meta.revenue, ia.byCh.google.revenue, ia.byCh.other.revenue], [6999, 4999 + 6999, 7999], "sales All = Meta + Google + other");
  assert.equal(ia.roas, ia.revenue / (2000 + gSpend));
  const im = M.groups.find(g => g.key === "india:2026-11-29"), ig = G.groups.find(g => g.key === "india:2026-11-29");
  assert.deepEqual([im.spend, im.revenue, im.buyers, im.roas], [2000, 6999, 1, 6999 / 2000]);
  assert.deepEqual([ig.spend, ig.revenue, ig.buyers, ig.roas], [gSpend, 11998, 2, 11998 / gSpend], "the 8 pm buyer from YouTube counts with India");
  // International: no Google spend (GA-int ₹0 in its window) → Google ROAS unknown and left out of the Google total
  const xg = G.groups.find(g => g.key === "intl:2026-11-28");
  assert.deepEqual([xg.googleSpend, xg.spend, xg.roas], [0, 0, null]);
  assert.deepEqual([G.total.masterclasses, G.total.noSpend, G.total.spend, G.total.revenue], [1, 1, gSpend, 11998]);
  assert.deepEqual([A.total.spend, A.total.metaSpend, A.total.googleSpend, A.total.revenue], [5000 + gSpend, 5000, gSpend, 26996 + 8500]);
  assert.equal(A.total.byCh.meta.revenue + A.total.byCh.google.revenue + A.total.byCh.other.revenue, A.total.revenue);
  assert.equal(A.total.googleMissing, 0);
  // Google read only up to 6 Dec: a later India window is "Google not read" - All shows Meta only there and says so
  await q(`INSERT INTO mc_meta_daily (day, account_id, ad_id, spend) VALUES ('2026-12-10','act_i','a1',500)`);
  const late = await pay.roasReport(["india:2026-12-13"], [...all, "india:2026-12-06", "india:2026-12-13"], { src: "all" });
  assert.deepEqual([late.groups[0].metaSpend, late.groups[0].googleSpend, late.groups[0].spend, late.groups[0].googleMissing, late.total.googleMissing], [500, null, 500, true, 1]);
});

test("RULE the page: Setup lists the Google Ads spend sheet; the eye note says where each spend comes from", async () => {
  const html = (await import("node:fs")).readFileSync(new URL("../public/index.html", import.meta.url), "utf8");
  // 23 Dec: short and simple, in a popup
  assert.match(html, /<b>Spent<\/b> = Meta ads \(from Meta\) \+ Google \/ YouTube ads \(from Suyash's sheet\)/);
  assert.match(html, /getJSON\("\/api\/masterclass\/google-spend"\)/);
  const src = (await import("node:fs")).readFileSync(new URL("../server/index.js", import.meta.url), "utf8");
  assert.match(src, /const googleSpend = sheets\.sheetsConfigured\(\) \? await gspend\.syncGoogleSpend\(\)/, "the nightly job reads it");
  assert.match(src, /pay\.roasReport\(keys, all, \{ src: pay\.roasSrc\(req\.query\.src\) \}\)/);
});

// CEO page (Harsh 28 Dec): leads per day per platform from Suyash's Daily Stats (his month numbers: Intl Sep 884, Oct 1,199)
const SH = ["", "FB Spends", "FB Leads", "FB CPL", "YT Spends", "YT Leads"];
const SI = ["", "FB Spends", "FB Leads", "FB CPL", "GA Spends", "GA Leads"];
test("RULE Daily Stats: month rows first, then days; the year comes from the first month row and goes up at January", () => {
  const out = gs.parseStatsTab([SH, ["December 2025", "", "3"], ["January 2026", "", "4"], ["30 December", "₹1,000.50", "1", "", "₹200", "2"], ["31 December", "₹0", "2", "", "", "0"], ["1 January", "₹10", "4", "", "₹5", "1"]], "Daily Stats", "2026-01-01");
  assert.deepEqual(out.days.map(d => d.day), ["2025-12-30", "2025-12-31", "2026-01-01"]);
  assert.deepEqual(out.days[0], { day: "2025-12-30", fbSpend: 1000.5, fbLeads: 1, ytSpend: 200, ytLeads: 2 });
  assert.equal(out.days[1].ytSpend, null, "a blank cell is unknown, never 0");
  assert.deepEqual(out.months.map(m => m.month), ["2025-12", "2026-01"]);
  const intl = gs.parseStatsTab([SI, ["March 2026", "", "1"], ["23 March", "1", "1", "", "0", "0"]], "Daily Stats - International", "2026-03-31");
  assert.deepEqual(intl.days[0], { day: "2026-03-23", fbSpend: 1, fbLeads: 1, ytSpend: 0, ytLeads: 0 }, "International reads the GA columns");
});
test("RULE Daily Stats: a gap, a repeat, a start in another month, no month rows or a bad number refuse the tab; days after today are dropped", () => {
  const t = (rows, today = "2026-12-31") => gs.parseStatsTab([SH, ["December 2026"], ...rows], "Daily Stats", today);
  assert.throws(() => t([["1 December"], ["3 December"]]), /does not follow/);
  assert.throws(() => t([["1 December"], ["1 December"]]), /does not follow/);
  assert.throws(() => t([["5 November"]]), /first month row/);
  assert.throws(() => gs.parseStatsTab([SH, ["1 December"], ["2 December"]], "Daily Stats", "2026-12-31"), /year is unknown/);
  assert.throws(() => t([["1 December", "1-2", "1"]]), /not a number/);
  assert.throws(() => gs.parseStatsTab([["", "FB Spends"], ["December 2026"], ["1 December"]], "Daily Stats", "2026-12-31"), /no "fb leads" column/);
  assert.deepEqual(t([["1 December", "1", "1"], ["2 December", "0", "0"]], "2026-12-01").days.map(d => d.day), ["2026-12-01"]);
});
test("RULE Daily Stats check: each month's day leads add up to its month row; a month that differs is named", () => {
  const p = gs.parseStatsTab([SH, ["November 2026", "", "3", "", "", "5"], ["30 November", "", "3", "", "", "5"], ["1 December", "", "9", "", "", "1"]], "Daily Stats", "2026-12-01");
  assert.deepEqual(gs.statsMonthCheck(p), { checked: 1, differ: [] });
  p.months[0].fbLeads = 4;
  assert.deepEqual(gs.statsMonthCheck(p).differ, [{ month: "2026-11", sheet: [4, 5], days: [3, 5] }]);
});
