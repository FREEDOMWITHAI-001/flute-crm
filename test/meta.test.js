// Meta ads (Sai 19 Dec: "pull directly from Meta", "every thing test must match numbers"). A pretend Meta answers here:
// the real one is never called. Meta is only ever asked with GET; spend per ad per day is saved as Meta gives it.
import { test } from "node:test";
import assert from "node:assert/strict";
import { initDb, q } from "../server/db.js";
import * as meta from "../server/meta.js";

await initDb({ url: "", dataDir: ":memory:" });

// pretend Meta: two accounts, one ad each, two days (one answer page split in two, like Meta's paging)
const DAYS = {
  act_1: [
    { date_start: "2026-12-12", ad_id: "120240381247450095", ad_name: "A", adset_id: "s1", adset_name: "S1", campaign_id: "c1", campaign_name: "Harsh | SALE | X", spend: "1000.50", impressions: "5000", clicks: "100", actions: [{ action_type: "lead", value: "20" }, { action_type: "landing_page_view", value: "60" }, { action_type: "purchase", value: "2" }] },
    { date_start: "2026-12-13", ad_id: "120240381247450095", ad_name: "A", adset_id: "s1", adset_name: "S1", campaign_id: "c1", campaign_name: "Harsh | SALE | X", spend: "499.50", impressions: "2500", clicks: "50", actions: [{ action_type: "lead", value: "10" }] }
  ],
  act_2: [{ date_start: "2026-12-12", ad_id: "900", ad_name: "I", adset_id: "s9", adset_name: "S9", campaign_id: "c9", campaign_name: "SJ | SALE | Europe", spend: "300", impressions: "900", clicks: "30", actions: [] }]
};
const calls = [];
const fakeFetch = async (url, opts) => {
  calls.push({ method: opts.method, path: url.pathname });
  const p = url.pathname.split("/").slice(2);
  if (p.length === 1) return { status: 200, json: async () => ({ id: p[0], name: p[0] === "act_2" ? "Flutefingers International" : "Flutefingers", currency: "INR", timezone_name: "Asia/Calcutta" }) };
  const rows = DAYS[p[0]] || [], range = JSON.parse(url.searchParams.get("time_range"));
  const inRange = rows.filter(r => r.date_start >= range.since && r.date_start <= range.until);
  if (url.searchParams.get("after") === "p2") return { status: 200, json: async () => ({ data: inRange.slice(1) }) };
  return { status: 200, json: async () => ({ data: inRange.slice(0, 1), paging: inRange.length > 1 ? { next: `${url.origin}${url.pathname}?after=p2&time_range=${encodeURIComponent(JSON.stringify(range))}` } : undefined }) };
};
const env = { META_ACCESS_TOKEN: "test-token", META_AD_ACCOUNTS: "act_1,2" };

test("RULE Meta: read with GET only; spend, clicks, page views, leads, purchases saved per ad per day as Meta gives them (Sai 19 Dec)", async () => {
  const r = await meta.syncMeta({ env, fetchImpl: fakeFetch, since: "2026-12-10", until: "2026-12-13" });
  assert.deepEqual(r.accounts.map(a => [a.account, a.rows]), [["act_1", 2], ["act_2", 1]], "the second page is read too");
  assert.ok(calls.every(c => c.method === "GET"), "never anything but GET");
  const rows = await q(`SELECT day::text, account_id, ad_id, spend::float, impressions::int, clicks::int, lpv, leads, purchases FROM mc_meta_daily ORDER BY account_id, day`);
  assert.deepEqual(rows.map(x => [x.day, x.account_id, x.spend, x.clicks, x.lpv, x.leads, x.purchases]),
    [["2026-12-12", "act_1", 1000.5, 100, 60, 20, 2], ["2026-12-13", "act_1", 499.5, 50, 0, 10, 0], ["2026-12-12", "act_2", 300, 30, 0, 0, 0]]);
  const accts = await q(`SELECT account_id, market FROM mc_meta_accounts ORDER BY 1`);
  assert.deepEqual(accts.map(a => a.market), ["india", "intl"], "the International account runs International; the others India");
  // reading again replaces those days (no doubles)
  await meta.syncMeta({ env, fetchImpl: fakeFetch, since: "2026-12-10", until: "2026-12-13" });
  assert.equal((await q(`SELECT sum(spend)::float s FROM mc_meta_daily`))[0].s, 1800);
});

test("RULE Meta ad IDs: a sheet's ID rounded by Google Sheets (first 15 digits kept) is the one ad with those digits; never a guess", () => {
  const m = meta.adMatcher(["120240381247450095", "120248885467910410", "120248885467910420", "900"]);
  assert.equal(m("120240381247450095"), "120240381247450095", "exact");
  assert.equal(m("120240381247450100"), "120240381247450095", "rounded in the sheet");
  assert.equal(m("120248885467910400"), null, "two ads share those 15 digits: no guess");
  assert.equal(m("{{ad.id}}"), null, "the ad link's ID was never filled in");
  assert.equal(m("900"), "900");
});

test("RULE Meta spend per masterclass = the days after the previous one of the same market up to its own day", () => {
  assert.deepEqual(meta.adWindows(["2026-12-13", "2026-12-06"]), [{ day: "2026-12-06", from: "2026-11-30", to: "2026-12-06" }, { day: "2026-12-13", from: "2026-12-07", to: "2026-12-13" }]);
});

test("RULE Meta box: spend of the chosen weeks; its sign-ups are the same people as the Sources tab's Facebook / Instagram row (Sai 23 Dec)", async () => {
  const people = new Map([
    ["india:2026-12-13", [
      { registered: true, paid: "paid", platform: "Meta", source: "Facebook / Instagram ads", joined: true, adId: "120240381247450100" }, // rounded ID, came, bought
      { registered: true, paid: "none", platform: "Meta", source: "Facebook / Instagram ads", joined: false, segment: "came8pm", adId: "120240381247450095" }, // came at 8 pm
      { registered: true, paid: "none", platform: "Meta", source: "Facebook / Instagram ads", joined: false, segment: "missed", adId: "{{ad.id}}" }, // no ad ID
      { registered: true, paid: "already", platform: "Meta", source: "Facebook / Instagram ads", joined: true, adId: "120240381247450095" }, // already a customer: out
      { registered: true, paid: "none", platform: "Google", source: "YouTube / Google ads", joined: true, adId: "55" }, // YouTube: not Meta
      { registered: true, paid: "none", platform: "Meta", source: "Organic", joined: false, adId: "" } // "Meta" written but not from an ad: not counted, like Sources
    ]],
    // the 8 pm sign-ups from Facebook count, like the Sources tab (23 Dec)
    ["repeat:2026-12-13", [{ registered: true, paid: "none", platform: "Not given", source: "Facebook / Instagram ads", joined: true, adId: "" }]]
  ]);
  const all = ["india:2026-12-06", "india:2026-12-13", "repeat:2026-12-13", "intl:2026-12-12"];
  const r = await meta.adsReport(["india:2026-12-13", "repeat:2026-12-13"], all, people);
  assert.deepEqual(r.ranges, [{ market: "india", day: "2026-12-13", from: "2026-12-07", to: "2026-12-13" }], "the 8 pm shares the India week: once");
  assert.equal(r.total.spend, 1800 - 300, "India accounts only, 7-13 Dec (the International ad is not in it)");
  assert.deepEqual([r.total.clicks, r.total.lpv, r.total.leads, r.total.purchases], [150, 60, 30, 2]);
  assert.deepEqual([r.total.signups, r.total.came, r.total.bought, r.total.unmatched], [4, 3, 1, 2]);
  assert.deepEqual(r.campaigns.map(c => [c.campaign_id, c.spend, c.signups, c.came, c.bought]), [["c1", 1500, 2, 2, 1]]);
  const i = await meta.adsReport(["intl:2026-12-12"], all, new Map());
  assert.equal(i.total.spend, 300, "International = its own account");
});
