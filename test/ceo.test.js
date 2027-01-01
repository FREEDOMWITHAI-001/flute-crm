// CEO command center (Harsh, Google Meet 28 Dec 2026): every rule of the overview, marketing, masterclass, Diamond,
// opportunity, simulator, ads and access pages, on a small made-up database (in memory).
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { initDb, q, db, insertMany } from "../server/db.js";
import { ensureFirstAdmin } from "../server/auth.js";
import { createApp } from "../server/index.js";
import { ensureMetaTables } from "../server/meta.js";
import { ensureGoogleTables } from "../server/googlespend.js";
import * as ceo from "../server/ceo.js";
import { pagesFor, ROLE_PAGES, PAGE_KEYS } from "../server/access.js";

const HTML = fs.readFileSync(new URL("../public/index.html", import.meta.url), "utf8");
let server, base, admin = "", viewer = "", team = "";
async function call(method, path, body, cookie = admin) {
  const r = await fetch(base + path, { method, headers: { "Content-Type": "application/json", ...(cookie ? { Cookie: cookie } : {}) }, body: body ? JSON.stringify(body) : undefined });
  return { status: r.status, json: await r.json().catch(() => null) };
}
const loginAs = async (email, password) => {
  const r = await fetch(base + "/api/auth/login", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ email, password }) });
  return r.headers.get("set-cookie").split(";")[0];
};
const close = (a, b, eps = 1e-6) => assert.ok(Math.abs(a - b) < eps, `${a} vs ${b}`);

// One India masterclass (Sunday 20 Dec 2026, 11:00 IST) with its 8 pm repeat, one International (Saturday 19 Dec)
const START = Date.parse("2026-12-20T05:30:00Z"), PAY = START + 70 * 60_000, M = n => START + n * 60_000;
const person = (o) => ({ name: o.id, email: `${o.id}@x.in`, phone: "", ids: [`e:${o.id}@x.in`, ...(o.more || [])], joined: o.min > 0, minutes: o.min, paid: o.paid || "none",
  pitch: o.pitch ?? (o.min > 0 ? (o.iv && o.iv.some(([a, b]) => a <= M(65) && b > M(65)) ? "heard" : "before") : null), iv: o.iv || [], source: o.src || "Facebook / Instagram ads", adId: o.ad || "" });
const INDIA_PEOPLE = [
  person({ id: "a", min: 120, iv: [[M(-5), M(115)]], paid: "paid", ad: "ad1" }),   // stayed to payments, bought
  person({ id: "b", min: 70, iv: [[M(0), M(70)]] }),                                // 60+ min, gone at payments (70 = PAY), not bought
  person({ id: "c", min: 50, iv: [[M(0), M(50)]] }),                                // 45+ min, left before the pitch
  person({ id: "d", min: 10, iv: [[M(0), M(10)]], src: "YouTube / Google ads" }),
  person({ id: "e", min: 0 }),                                                       // registered, never came
  person({ id: "f", min: 95, iv: [[M(0), M(95)]], paid: "already" }),               // already a customer: not "did not buy"
  person({ id: "g", min: 0, src: "YouTube / Google ads", paid: "paid", ad: "" })    // bought without coming
];
const row = (key, market, day, extra = {}) => ({ key, market, day, start: new Date(START).toISOString(), pitch: new Date(M(65)).toISOString(), payOpen: new Date(PAY).toISOString(),
  registered: 7, joined: 5, missed: 2, paid: 2, already: 1, avgMin: 69, peak: 5,
  bySrc: { fb: { registered: 5, joined: 4, missed: 1, paid: 1 }, yt: { registered: 2, joined: 1, missed: 1, paid: 1 }, organic: { registered: 0, joined: 0, missed: 0, paid: 0 } }, ...extra });

before(async () => {
  delete process.env.CRON_SECRET;
  delete process.env.GOSURILA_API_KEY;
  await initDb({ dataDir: ":memory:" });
  await ensureMetaTables();
  await ensureGoogleTables();
  await ensureFirstAdmin({ ADMIN_EMAIL: "harsh@example.com", ADMIN_PASSWORD: "admin-pass-1", ADMIN_NAME: "Harsh Dave" });
  server = createApp().listen(0);
  await new Promise(r => server.once("listening", r));
  base = `http://127.0.0.1:${server.address().port}`;
  admin = await loginAs("harsh@example.com", "admin-pass-1");
  await call("POST", "/api/users", { name: "Vera Viewer", email: "viewer@example.com", role: "Viewer", password: "viewer-pass" });
  await call("POST", "/api/users", { name: "Tara Team", email: "team@example.com", role: "Team member", password: "team-pass-1" });
  viewer = await loginAs("viewer@example.com", "viewer-pass");
  team = await loginAs("team@example.com", "team-pass-1");
  // Meta: India account + International account; Google sheet days; Daily Stats leads
  await q(`INSERT INTO mc_meta_accounts (account_id, name, market, synced_to) VALUES ('act_in', 'Flutefingers Digital LLP', 'india', '2026-12-28'), ('act_int', 'Flutefingers International', 'intl', '2026-12-28')`);
  const metaRows = [], gRows = [], sRows = [];
  for (let d = Date.parse("2026-11-01"); d <= Date.parse("2026-12-28"); d += 864e5) {
    const day = new Date(d).toISOString().slice(0, 10);
    metaRows.push([day, "act_in", "ad1", "Ad one", "set1", "Set one", "cmp1", "Campaign one", 1000, 10000, 100, 0, 4, 0]);
    metaRows.push([day, "act_int", "ad2", "Ad two", "set2", "Set two", "cmp2", "Campaign two", 500, 2000, 20, 0, 1, 0]);
    gRows.push([day, "india", 2000, 0, 0, "GA Sheet", new Date().toISOString()]);
    gRows.push([day, "intl", 0, 0, 0, "GA-int", new Date().toISOString()]);
    sRows.push([day, "india", 990, 5, 2000, 10, new Date().toISOString()]);
    sRows.push([day, "intl", 495, 1, 0, 0, new Date().toISOString()]);
  }
  await insertMany(db(), "mc_meta_daily", ["day", "account_id", "ad_id", "ad_name", "adset_id", "adset_name", "campaign_id", "campaign_name", "spend", "impressions", "clicks", "lpv", "leads", "purchases"], metaRows);
  await insertMany(db(), "mc_google_daily", ["day", "market", "spend", "impressions", "clicks", "source_tab", "synced_at"], gRows);
  await q(`INSERT INTO mc_google_state (tab, market, last_day, first_day) VALUES ('GA Sheet', 'india', '2026-12-28', '2024-06-01'), ('GA-int', 'intl', '2026-12-28', '2026-09-21')`);
  await insertMany(db(), "mc_daily_stats", ["day", "market", "fb_spend", "fb_leads", "yt_spend", "yt_leads", "synced_at"], sRows);
  await q(`INSERT INTO mc_daily_stats_state (tab, market, read_at, first_day, last_day, rows) VALUES ('Daily Stats', 'india', now(), '2026-11-01', '2026-12-28', 58), ('Daily Stats - International', 'intl', now(), '2026-11-01', '2026-12-28', 58)`);
  // the saved masterclass report (what rebuildReport writes)
  const put = (key, r, people, curve = { from: new Date(M(-15)).toISOString(), inRoom: [1, 2, 3] }) => q(`INSERT INTO mc_report (key, row, people, curve, built_at) VALUES ($1, $2, $3, $4, now())`, [key, JSON.stringify(r), JSON.stringify(people), JSON.stringify(curve)]);
  await put("_meta", { builtAt: new Date().toISOString() }, []);
  await put("india:2026-12-20", row("india:2026-12-20", "india", "2026-12-20"), INDIA_PEOPLE);
  await put("repeat:2026-12-20", row("repeat:2026-12-20", "repeat", "2026-12-20", { registered: 3, joined: 2, missed: 1, paid: 1, already: 0, bySrc: { fb: { registered: 3, joined: 2, missed: 1, paid: 1 } } }),
    [person({ id: "e", min: 40, iv: [[M(500), M(540)]], paid: "paid" }), person({ id: "h", min: 30, iv: [[M(500), M(530)]] }), person({ id: "i", min: 0 })]);
  await put("intl:2026-12-19", { ...row("intl:2026-12-19", "intl", "2026-12-19"), start: "2026-12-19T15:00:00.000Z" }, [person({ id: "a", min: 80, iv: [[M(0), M(80)]], more: ["p:9999999999"] }), person({ id: "z", min: 5, iv: [[M(0), M(5)]], more: ["p:9999999999"] })]);
});
after(async () => { server?.close(); await db().close(); });

// ---------------------------------------------------------------- pure rules
test("CEO periods: this month so far vs the same days of last month, and the whole last month", () => {
  assert.deepEqual(ceo.monthWindows("2026-12-27"), { month: "2026-12", mtd: { from: "2026-12-01", to: "2026-12-27" }, same: { from: "2026-11-01", to: "2026-11-27" }, prevFull: { from: "2026-11-01", to: "2026-11-30" }, prevMonth: "2026-11" });
  assert.deepEqual(ceo.monthWindows("2026-03-31").same, { from: "2026-02-01", to: "2026-02-28" }, "31 March compares with all of February");
  assert.deepEqual(ceo.monthWindows("2028-03-30").same, { from: "2028-02-01", to: "2028-02-29" }, "leap year");
  assert.equal(ceo.monthWindows("2027-01-05").prevMonth, "2026-12", "January looks back at last year's December");
  assert.equal(ceo.lastDayOf("2026-11"), "2026-11-30"); assert.equal(ceo.lastDayOf("2026-02"), "2026-02-28"); assert.equal(ceo.prevMonth("2026-01"), "2025-12");
});
test("CEO CPL = total spend ÷ total leads (never an average of CPLs); a source not read is null, never 0", () => {
  const rows = [{ day: "2026-12-01", market: "india", meta: 100, google: 300, fbLeads: 1, ytLeads: 3 }, { day: "2026-12-02", market: "intl", meta: 900, google: null, fbLeads: 1, ytLeads: null }];
  const t = ceo.addUp(rows, "2026-12-01", "2026-12-31");
  assert.equal(t.spend, 1300); assert.equal(t.leads, 5); assert.equal(t.cpl, 260, "1300 ÷ 5, not the mean of 100, 100, 900");
  assert.equal(ceo.addUp(rows, "2026-12-01", "2026-12-31", "intl").google, null, "no Google day for International: unknown");
  assert.equal(ceo.addUp(rows, "2026-12-01", "2026-12-31", "india").fbCpl, 100);
  const none = ceo.addUp([], "2026-12-01", "2026-12-31");
  assert.deepEqual([none.spend, none.leads, none.cpl], [null, null, null]);
  assert.equal(ceo.addUp([{ day: "2026-12-01", market: "india", meta: 50, google: 0, fbLeads: 0, ytLeads: 0 }], "2026-12-01", "2026-12-01").cpl, null, "0 leads: no CPL (not infinity)");
});
test("CEO change %: null when the earlier number is unknown or 0", () => {
  assert.equal(ceo.change(150, 100), 50); assert.equal(ceo.change(50, 100), -50);
  assert.equal(ceo.change(5, 0), null); assert.equal(ceo.change(null, 4), null); assert.equal(ceo.pctOf(1, 0), null);
});
test("CEO simulator: leads = spend ÷ CPL → came → buyers → sales; each lever alone reaches the target exactly", () => {
  const base = { spend: 1045033, cpl: 801, showPct: 33, paidPct: 17, value: 18445, extra: 0, other: 0, target: 1.5 };
  const o = ceo.simulate(base);
  close(o.leads, 1045033 / 801); close(o.attendees, o.leads * 0.33); close(o.buyers, o.attendees * 0.17); close(o.revenue, o.buyers * 18445); close(o.roas, o.revenue / 1045033);
  close(o.need.revenue, 1.5 * 1045033);
  close(ceo.simulate({ ...base, cpl: o.need.maxCpl }).roas, 1.5, 1e-9);
  close(ceo.simulate({ ...base, paidPct: o.need.paidPct }).roas, 1.5, 1e-9);
  close(ceo.simulate({ ...base, showPct: o.need.showPct }).roas, 1.5, 1e-9);
  assert.equal(ceo.simulate({ ...base, extra: 2e6 }).need.maxCpl, null, "the extra sales alone reach the target: any CPL");
  assert.equal(ceo.simulate({ ...base, spend: 0 }).roas, null, "no spend: no ROAS");
  close(ceo.simulate({ ...base, other: 1000 }).afterOther, o.net - 1000);
  close(ceo.simulate({ ...base, spend: 2 * 1045033 }).roas, o.roas, 1e-9); // more spend, same rates: same ROAS (Harsh's site says so too)
});
test("CEO simulator: the page's formula is the server's formula (same answers)", () => {
  const src = HTML.replace(/\r\n/g, "\n").match(/function ceoSimulate\(([\s\S]*?)\n    }\n/);
  assert.ok(src, "ceoSimulate is on the page");
  const pageSim = new Function(`return function ceoSimulate(${src[1]}\n}`)();
  for (const x of [{ spend: 1738828, cpl: 357, showPct: 37.6, paidPct: 16.9, value: 5169, extra: 0, other: 0, target: 1.5 }, { spend: 5e5, cpl: 0, showPct: 40, paidPct: 10, value: 5169, target: 2 },
    { spend: 9e5, cpl: 400, showPct: 0, paidPct: 0, value: 5169, extra: 3e6, target: 1 }, { spend: 1e6, cpl: 300, showPct: 35, paidPct: 15, value: 5169, extra: 1e5, other: 5e4, target: 0 }])
    assert.deepEqual(pageSim(x), ceo.simulate(x));
});
test("CEO after-the-webinar pull: once a masterclass is over (start + class length), not before, not twice within 45 min, not after 12 h, not if pulled", () => {
  const up = [{ webinar_id: 11, kind: "india", start_time: "2026-12-27T05:30:00Z" }];
  const at = iso => Date.parse(iso);
  assert.equal(ceo.masterclassDue(up, new Set(), null, at("2026-12-27T07:59:00Z"), 150), null, "2 h 29 min after the start: still running");
  assert.equal(ceo.masterclassDue(up, new Set(), null, at("2026-12-27T08:00:00Z"), 150)?.webinar_id, 11, "150 min after the start");
  assert.equal(ceo.masterclassDue(up, new Set(["11"]), null, at("2026-12-27T09:00:00Z"), 150), null, "already pulled");
  assert.equal(ceo.masterclassDue(up, new Set(), "2026-12-27T08:30:00Z", at("2026-12-27T09:00:00Z"), 150), null, "pulled 30 min ago: wait");
  assert.equal(ceo.masterclassDue(up, new Set(), "2026-12-27T08:00:00Z", at("2026-12-27T09:00:00Z"), 150)?.webinar_id, 11, "an hour later: try again (Zoom may be late)");
  assert.equal(ceo.masterclassDue(up, new Set(), null, at("2026-12-27T20:01:00Z"), 150), null, "12 h after: the nightly job takes it");
});
test("CEO masterclass view: sales value = paid × value per sale; ROAS = that ÷ the week's ads; cost per sign-up = ads ÷ registered", () => {
  const v = ceo.webinarView(row("india:2026-12-20", "india", "2026-12-20"), { meta: 1000, google: 3000, from: "2026-12-14", to: "2026-12-20" }, 5169, { came: 5, heard: 2, offer: 1, left45: 1, nobuy60: 1, bands: [] }, 4);
  assert.equal(v.revenue, 2 * 5169); close(v.roas, (2 * 5169) / 4000); assert.equal(v.cpl, 4000 / 7); assert.equal(v.cac, 2000); assert.equal(v.net, 2 * 5169 - 4000);
  assert.equal(v.pitchPct, 40, "2 of the 5 who came"); assert.equal(v.offerPct, 50, "1 of the 2 at the pitch"); close(v.whatsappPct, 400 / 7);
  const fb = v.sources.find(s => s.ch === "fb"), yt = v.sources.find(s => s.ch === "yt");
  assert.equal(fb.spend, 1000); assert.equal(fb.revenue, 5169); assert.equal(fb.cpl, 200); assert.equal(yt.spend, 3000); close(yt.roas, 5169 / 3000);
  assert.equal(v.sources.find(s => s.ch === "organic"), undefined, "a source with nobody is left out (Facebook and YouTube always shown)");
  const nog = ceo.webinarView(row("india:2026-12-20", "india", "2026-12-20"), { meta: 1000, google: null }, 5169);
  assert.equal(nog.googleMissing, true); assert.equal(nog.sources.find(s => s.ch === "yt").spend, null, "Google not read: unknown, not ₹0");
  assert.equal(ceo.webinarView(row("x:2026-12-20", "india", "2026-12-20"), null, null).roas, null, "no value per sale: no ROAS");
});
test("CEO settings: plain-words errors; only known settings; value per sale stays a number", () => {
  assert.deepEqual(ceo.cleanSetting("valuePerSale", { india: "5169", intl: "" }), { india: 5169 });
  assert.throws(() => ceo.cleanSetting("valuePerSale", { intl: -1 }), /number from 0/);
  assert.throws(() => ceo.cleanSetting("showcasePattern", "("), /separated by/);
  assert.throws(() => ceo.cleanSetting("creativeUrl", "javascript:alert(1)"), /https/);
  assert.equal(ceo.cleanSetting("creativeUrl", ""), "");
  assert.throws(() => ceo.cleanSetting("seedDays", 3), /at least 7/);
  assert.throws(() => ceo.cleanSetting("anything", 1), /Unknown setting/);
  assert.deepEqual(ceo.CEO_DEFAULTS.valuePerSale, { india: 5169, intl: 18445 }, "Harsh 28 Dec (India) and his site's International value");
});
test("CEO GoSurila box: active yesterday vs the 7 days before, evaluations yesterday, active this month vs the same days last month", () => {
  const dn = d => Math.round(Date.parse(d + "T00:00:00Z") / 864e5), minOf = iso => Math.round(Date.parse(iso) / 60000);
  const by = new Map([
    ["a@x", { a: [[dn("2026-12-27"), 30], [dn("2026-12-20"), 10], [dn("2026-11-10"), 5]], e: [[0, 90, minOf("2026-12-27T10:00:00Z")], [0, 80, minOf("2026-12-26T20:00:00Z")]] }], // 26 Dec 20:00 UTC = 27 Dec IST
    ["b@x", { a: [[dn("2026-12-27"), 20], [dn("2026-12-26"), 5]], e: [] }],
    ["c@x", { a: [[dn("2026-11-02"), 5]], e: [] }]
  ]);
  const g = ceo.gosurilaDays(by, "2026-12-28");
  assert.equal(g.day, "2026-12-27"); assert.equal(g.active, 2); assert.equal(g.evals, 2, "both evaluations fall on 27 Dec, India time");
  close(g.activeAvg7, 2 / 7, 1e-9, "20 Dec and 26 Dec in the 7 days before");
  assert.equal(g.mau, 2); assert.equal(g.mauPrev, 2, "a (10 Nov) and c (2 Nov) in 1–27 Nov"); assert.equal(g.minutesPerActive, 25);
  assert.equal(g.stale, false);
  // a copy saved on 27 Dec holds 26 Dec as its last full day: the box shows 26 Dec, not a false "0 active yesterday"
  const old = ceo.gosurilaDays(by, "2026-12-28", "2026-12-27");
  assert.equal(old.day, "2026-12-26"); assert.equal(old.stale, true); assert.equal(old.active, 1, "b on 26 Dec");
  assert.equal(ceo.gosurilaDays(by, "2026-12-28", "2026-12-28").day, "2026-12-27", "saved today: yesterday is complete");
});

// ---------------------------------------------------------------- page access
test("ACCESS an Admin's list chooses a person's pages, a Team member can be given more than the call lists; unknown pages refused", async () => {
  assert.deepEqual(pagesFor({ id: 5, role: "Team member" }, {}), ["lists", "whatsapp"]);
  assert.deepEqual(pagesFor({ id: 5, role: "Team member" }, { 5: ["lists", "ceo"] }), ["ceo", "lists"], "a Team member can be given a page (29 Dec)");
  assert.deepEqual(pagesFor({ id: 5, role: "Team member" }, { 5: ["lists", "learners"] }), ["lists"], "never the Customers directory");
  assert.deepEqual(pagesFor({ id: 2, role: "Viewer" }, { 2: ["gosurila"] }), ["gosurila"]);
  assert.ok(ROLE_PAGES.Admin.length === PAGE_KEYS.length);
  const users = (await call("GET", "/api/access")).json.users, vid = users.find(u => u.role === "Viewer").id;
  assert.equal((await call("PUT", `/api/access/${vid}`, { pages: ["nope"] })).status, 400);
  assert.equal((await call("PUT", `/api/access/${vid}`, { pages: ["gosurila"] }, viewer)).status, 403, "only an Admin changes access");
  assert.equal((await call("PUT", `/api/access/${vid}`, { pages: ["ceo", "gosurila"] })).status, 200);
  assert.equal((await call("GET", "/api/ceo/overview", null, viewer)).status, 200);
  assert.equal((await call("GET", "/api/ceo/marketing", null, viewer)).status, 403, "Marketing taken away: the server refuses, not only the menu");
  assert.equal((await call("GET", "/api/masterclass", null, viewer)).status, 403, "the team Masterclass page too");
  const boot = (await call("GET", "/api/bootstrap", null, viewer)).json;
  assert.deepEqual(boot.user.pages, ["ceo", "gosurila"]);
  assert.equal((await call("PUT", `/api/access/${vid}`, { pages: null })).status, 200, "back to the role's pages");
  assert.equal((await call("GET", "/api/ceo/marketing", null, viewer)).status, 200);
});
test("ACCESS CEO numbers: Admin and Viewer; names behind them, settings and WhatsApp joins: Admin only; Team members none", async () => {
  for (const p of ["/api/ceo/overview", "/api/ceo/marketing", "/api/ceo/masterclass", "/api/ceo/diamond", "/api/ceo/opportunities", "/api/ceo/ads"]) {
    assert.equal((await call("GET", p, null, team)).status, 403, p);
    assert.equal((await call("GET", p, null, "")).status, 401, p);
  }
  assert.equal((await call("GET", "/api/ceo/people?kind=opp&seg=ge60", null, viewer)).status, 403);
  assert.equal((await call("PUT", "/api/ceo/settings", { name: "valuePerSale", value: { india: 1 } }, viewer)).status, 403);
  assert.equal((await call("PUT", "/api/ceo/whatsapp", { key: "india:2026-12-20", count: 5 }, viewer)).status, 403);
  assert.equal((await call("GET", "/api/ceo/people?kind=bogus", null)).status, 400);
});

// ---------------------------------------------------------------- Implementation brief (Kundan review 1 Jan F35)
test("BRIEF Harsh's fifteenth section: in the CEO menu (last before Admin & permissions), Admin and Viewer open it, Team members and strangers don't", async () => {
  assert.ok(PAGE_KEYS.includes("ceo-brief") && ROLE_PAGES.Viewer.includes("ceo-brief") && !ROLE_PAGES["Team member"].includes("ceo-brief"));
  assert.match(HTML, /\{ id: "brief", page: "ceo-brief", label: "Implementation brief"/);
  assert.ok(HTML.indexOf('id: "brief", page: "ceo-brief"') < HTML.indexOf('id: "admin", page: null'), "before Admin & permissions");
  assert.match(HTML, /\["brief", "admin"\]\.map\(id => ceoNavItem/, "in the menu");
  assert.match(HTML, /brief: ceoBriefPage/, "#/ceo/brief opens the page");
  assert.ok(pagesFor({ id: 1, role: "Admin" }, {}).includes("ceo-brief"));
  const a = await call("GET", "/api/ceo/brief");
  assert.equal(a.status, 200);
  for (const k of ["zoom", "tagmango", "masterclassZoom", "leadSheets", "meta", "googleSpend", "dailyStats", "razorpay", "cashfree", "gosurila", "dispatch", "kit", "whatsapp"]) assert.ok(k in a.json.sources, k);
  assert.equal(a.json.staleHours, 24);
  assert.deepEqual(a.json.settings.valuePerSale, (await ceo.ceoSettings()).valuePerSale, "the definitions name the live value per sale");
  assert.ok(["everyHour", "daily", "afterClass"].every(k => k in a.json.jobs));
  assert.equal((await call("GET", "/api/ceo/brief", null, viewer)).status, 200);
  assert.equal((await call("GET", "/api/ceo/brief", null, team)).status, 403);
  assert.equal((await call("GET", "/api/ceo/brief", null, "")).status, 401);
});
test("BRIEF freshness: hours since the last good read, red (stale) after 24 hours or when never read; the hourly sheet list is the job's own", async () => {
  const { freshness, HOURLY_SHEET_KEYS } = await import("../server/brief.js");
  const now = Date.parse("2027-01-01T12:00:00Z");
  assert.deepEqual(freshness(null, now), { at: null, hours: null, stale: true });
  assert.deepEqual(freshness("bad", now), { at: null, hours: null, stale: true });
  assert.deepEqual(freshness("2027-01-01T11:15:00Z", now), { at: "2027-01-01T11:15:00.000Z", hours: 0.8, stale: false });
  assert.equal(freshness("2026-12-31T12:00:00Z", now).stale, false, "exactly a day: still fresh");
  assert.equal(freshness("2026-12-31T11:00:00Z", now).stale, true, "25 hours");
  assert.equal(freshness("2027-01-01T13:00:00Z", now).hours, 0, "a clock a bit ahead is never negative");
  const src = fs.readFileSync(new URL("../server/index.js", import.meta.url), "utf8");
  assert.match(src, /syncSheets\(\{ only: HOURLY_SHEET_KEYS \}\)/, "the page's 'hourly' marks follow the job");
  assert.ok(HOURLY_SHEET_KEYS.includes("lead-indian") && !HOURLY_SHEET_KEYS.includes("free-master"));
});

// ---------------------------------------------------------------- endpoints on the seeded data
test("CEO overview: this month's spend = Meta + Google, leads = Daily Stats, CPL = spend ÷ leads, per market and blended", async () => {
  const d = (await call("GET", "/api/ceo/overview?today=2026-12-28")).json;
  assert.equal(d.upTo, "2026-12-27", "up to yesterday, the last full day");
  // India: 27 days × (Meta 1000 + Google 2000); leads 27 × (5 + 10). International: 27 × 500, leads 27 × 1
  assert.equal(d.markets.india.mtd.spend, 27 * 3000); assert.equal(d.markets.india.mtd.leads, 27 * 15); assert.equal(d.markets.india.mtd.cpl, 200);
  assert.equal(d.markets.intl.mtd.spend, 27 * 500); assert.equal(d.markets.intl.mtd.cpl, 500);
  assert.equal(d.spend.mtd.spend, 27 * 3500); assert.equal(d.spend.mtd.leads, 27 * 16); close(d.spend.mtd.cpl, 3500 / 16);
  assert.equal(d.spend.same.spend, 27 * 3500, "1–27 Nov"); assert.equal(d.spend.prevFull.spend, 30 * 3500, "all of November");
  assert.equal(d.spend.mtd.sheetFb, 27 * 1485, "Suyash's FB spend kept for the check line");
  assert.equal(d.markets.india.latest.key, "india:2026-12-20"); assert.equal(d.markets.india.latest.paid, 2); close(d.markets.india.latest.pitchPct, 60, 1e-9);
  assert.equal(d.valuePerSale.india, 5169);
});
test("CEO marketing: a month table per market, the partial month says so, the CPL line has no point before Meta was read", async () => {
  const d = (await call("GET", "/api/ceo/marketing?today=2026-12-28&months=3")).json;
  assert.deepEqual(d.months.map(m => m.month), ["2026-10", "2026-11", "2026-12"]);
  const oct = d.months[0], nov = d.months[1], dec = d.months[2];
  assert.equal(oct.overall.spend, null, "October: Meta not read yet, so the spend is unknown (not Google alone)");
  assert.equal(nov.india.spend, 30 * 3000); assert.equal(nov.india.fbLeads, 150); assert.equal(nov.intl.ytLeads, 0);
  assert.equal(dec.partial, true); assert.equal(dec.to, "2026-12-27");
  assert.equal(d.line.days[0], "2026-10-01"); assert.equal(d.line.india[0], null);
  const i7 = d.line.days.indexOf("2026-11-07"); assert.equal(d.line.india[i7], 200, "first full 7 days of Meta"); assert.equal(d.line.india[i7 - 1], null);
});
test("CEO masterclass page: latest India class with its 8 pm repeat, attention numbers and the people behind them", async () => {
  const d = (await call("GET", "/api/ceo/masterclass?market=india")).json;
  const v = d.view;
  assert.equal(v.key, "india:2026-12-20");
  assert.deepEqual([v.came, v.heard, v.offer, v.left45, v.nobuy60], [5, 3, 2, 1, 1], "heard: a, b, f; at payments: a, f (b left that minute)");
  assert.deepEqual(v.bands.map(b => b[1]), [1, 0, 0, 1, 1, 2], "10 | – | – | 50 | 70 | 95, 120");
  assert.equal(v.window.from, "2026-12-14"); assert.equal(v.spend, 7 * 3000, "the week of India ads");
  assert.equal(d.repeat.paid, 1); close(d.repeat.revisedRoas, (3 * 5169) / (7 * 3000), 1e-9);
  assert.equal(d.repeat.spend, null, "the 8 pm has no ads of its own");
  const ppl = seg => call("GET", `/api/ceo/people?kind=mc&key=india:2026-12-20&seg=${seg}`).then(r => r.json.people.map(p => p.name).sort().join(","));
  assert.equal(await ppl("left45"), "c"); assert.equal(await ppl("nobuy60"), "b", "f is already a customer");
  assert.equal(await ppl("offer"), "a,f", "b left at the minute payments opened"); assert.equal(await ppl("heard"), "a,b,f");
  assert.equal(await ppl("band4"), "b"); assert.equal(await ppl("band5"), "a,f");
  assert.equal((await call("GET", "/api/ceo/people?kind=mc&key=india:2026-12-20&seg=bogus")).status, 400);
});
test("CEO WhatsApp joins: typed by an Admin, shown with % of registered; blank clears; a bad key or number is refused", async () => {
  assert.equal((await call("PUT", "/api/ceo/whatsapp", { key: "india:2026-12-20", count: 4 })).status, 200);
  let v = (await call("GET", "/api/ceo/masterclass?market=india")).json.view;
  assert.equal(v.whatsapp, 4); close(v.whatsappPct, 400 / 7);
  assert.equal((await call("PUT", "/api/ceo/whatsapp", { key: "india:2026-12-20", count: 1.5 })).status, 400);
  assert.equal((await call("PUT", "/api/ceo/whatsapp", { key: "drop table", count: 1 })).status, 400);
  assert.equal((await call("PUT", "/api/ceo/whatsapp", { key: "india:2026-12-20", count: null })).status, 200);
  v = (await call("GET", "/api/ceo/masterclass?market=india")).json.view;
  assert.equal(v.whatsapp, null, "cleared = unknown, not 0");
});
test("Kundan review 1 Jan F07: registered = came (of them) + missed; came = that + walk-ins; the lists add up; WhatsApp says when it was typed", async () => {
  const v0 = ceo.webinarView(row("india:2026-12-20", "india", "2026-12-20", { registered: 4980, missed: 3045, joined: 1939 }), null, 5169);
  assert.equal(v0.regCame, 1935); assert.equal(v0.walkIns, 4, "27 Dec India: 1,939 came = 1,935 registered + 4 walk-ins");
  assert.equal(v0.regCame + v0.missed, v0.registered); assert.equal(v0.regCame + v0.walkIns, v0.came);
  assert.equal(ceo.webinarView(row("x:2026-12-20", "india", "2026-12-20"), null, null).walkIns, 0, "7 registered, 2 missed, 5 came: no walk-ins");
  const n = seg => call("GET", `/api/ceo/people?kind=mc&key=india:2026-12-20&seg=${seg}`).then(r => r.json.people.length);
  const [reg, regCame, missed, came, walk] = await Promise.all(["registered", "regCame", "missed", "came", "walkIn"].map(n));
  assert.equal(regCame + missed, reg, "the people lists add up like the row"); assert.equal(regCame + walk, came);
  assert.equal((await call("PUT", "/api/ceo/whatsapp", { key: "india:2026-12-20", count: 40 })).status, 200);
  let v = (await call("GET", "/api/ceo/masterclass?market=india")).json.view;
  assert.match(String(v.whatsappAt), /^\d{4}-\d{2}-\d{2}T/, "the day it was typed is kept");
  await call("PUT", "/api/ceo/whatsapp", { key: "india:2026-12-20", count: null });
  v = (await call("GET", "/api/ceo/masterclass?market=india")).json.view;
  assert.equal(v.whatsappAt, null, "cleared: no typed day either");
});
test("Kundan review 1 Jan F02 / F30 / F31: every ROAS on the overview names its window, scope and basis; buyers with an amount beside it; a definitions panel", async () => {
  const d = (await call("GET", "/api/ceo/overview?today=2026-12-28")).json;
  assert.ok(d.roas30 == null || "noAmount" in d.roas30, "the 30-day ROAS carries noAmount");
  assert.ok(!d.markets.india.latest || "window" in d.markets.india.latest, "the latest class carries its ad week");
  const fn = name => HTML.slice(HTML.indexOf(`function ${name}(`), HTML.indexOf("\n    }\n", HTML.indexOf(`function ${name}(`)));
  const ov = fn("ceoOverviewPage");
  assert.match(ov, /cTile\(roasL, cX\(d\.roas30\?\.roas\), `\$\{roasW\} · India \+ International`/, "one primary ROAS with its window (Sai 1 Jan: short; the basis is in the How panel)");
  assert.match(ov, /\$\{roasL\} · \$\{esc\(label\)\} only/, "the market ROAS says India only / International only");
  assert.match(ov, /Latest class ROAS/); assert.match(ov, /one class\$\{l\.open/);
  assert.match(ov, /ceoHowHtml\(\[/, "the footnote is now a panel"); assert.doesNotMatch(ov, /<p class="ceo-note">Spend = Meta/);
  assert.match(fn("ceoMcPage"), /Class ROAS · \$\{cDay\(v\.day\)\}/); assert.match(fn("ceoMcPage"), /Day ROAS · \$\{cDay\(v\.day\)\} 11 am \+ 8 pm/);
  assert.match(fn("ceoSimOut"), /ROAS · what-if/);
  assert.match(fn("mcRoasHtml"), /roas-scope/); assert.match(fn("mcRoasHtml"), /same as Sources › Bought/);
  const priced = new Function(`${HTML.match(/const cN = [^\n]*\n/)[0]}${HTML.match(/const cPricedPct = [^\n]*\n/)[0]}${HTML.match(/const cPriced = [^\n]*\n/)[0]}; return { cPriced, cPricedPct };`)();
  assert.equal(priced.cPricedPct(1536, 47), 96, "1,489 of 1,536 = 96.9%: rounded down"); assert.equal(priced.cPricedPct(1536, 1), 99, "never 100% while one is missing");
  assert.equal(priced.cPriced(1536, 47), "1,489 of 1,536 buyers with an amount (96%)"); assert.equal(priced.cPriced(0, 0), "");
});
test("Kundan review 1 Jan: Harsh's report on All masterclasses follows the page's one period", () => {
  const src = HTML.replace(/\r\n/g, "\n").match(/function mcHistRange\(([\s\S]*?)\n    }\n/);
  const dAdd = (d, n) => new Date(Date.parse(d + "T00:00:00Z") + n * 864e5).toISOString().slice(0, 10);
  const f = new Function("dAdd", "istToday", "mcState", `return function mcHistRange(${src[1]}\n}`)(dAdd, () => "2027-01-01", () => ({ period: "30" }));
  assert.deepEqual(f("30", "2027-01-01"), { from: "2026-12-03", to: "2027-01-01" }, "the same 30 days as the Morning overview and Ads money");
  assert.deepEqual(f("7", "2027-01-01"), { from: "2026-12-26", to: "2027-01-01" });
  assert.equal(f("all", "2027-01-01"), null);
  assert.deepEqual(f("2026-12", "2027-01-01"), { from: "2026-12-01", to: "2026-12-31" }); assert.deepEqual(f("2026-02", "2027-01-01"), { from: "2026-02-01", to: "2026-02-28" });
  assert.deepEqual(f("custom:2026-11-01:2026-11-30", "2027-01-01"), { from: "2026-11-01", to: "2026-11-30" });
});
test("Kundan review 1 Jan F32 / F26: one money format (₹, Indian grouping, minus before ₹); simulator money boxes show ₹ inside; chart labels only the 3 biggest", () => {
  const mcRs = new Function(`${HTML.match(/const mcRs = [^\n]*\n/)[0]}; return mcRs;`)();
  assert.equal(mcRs(1508380), "₹15,08,380"); assert.equal(mcRs(-5000), "−₹5,000"); assert.equal(mcRs(null), "–");
  assert.match(HTML, /<i aria-hidden="true">₹<\/i><input type="text" inputmode="numeric" value="\$\{Math\.round\(x\[k\] \|\| 0\)\.toLocaleString\("en-IN"\)\}"/);
  assert.match(HTML, /callback: x => cRs\(x\)/, "the CPL axis uses Indian grouping");
  assert.match(HTML, /\.slice\(0, 3\);\n\s+for \(const i of order\)/, "only the three biggest bars are written on");
});
test("CEO opportunities: one person across emails / phones, their most minutes in any class; 60+ not bought leaves out buyers and customers", async () => {
  const d = (await call("GET", "/api/ceo/opportunities?today=2026-12-28&days=30")).json;
  // people: a (bought; also International by phone with z), b 70, c 50, d 10, e (never at 11 am, came 40 at 8 pm and bought), f already, g bought no show, h 30, i never
  assert.equal(d.counts.ge60unpaid, 1, "only b");
  assert.equal(d.counts.missedAll, 2, "g and i never came (e missed 11 am but came at 8 pm)");
  const names = seg => call("GET", `/api/ceo/people?kind=opp&seg=${seg}&today=2026-12-28&days=30`).then(r => r.json.people.map(p => p.name).sort().join(","));
  assert.equal(await names("ge60unpaid"), "b");
  assert.equal(await names("ge60"), "a,b,f", "a's 120 min; z is the same person as a (one phone) so not counted again");
  assert.equal(await names("lt60"), "c,d,e,h");
  assert.equal(await names("missedAll"), "g,i");
  const intl = (await call("GET", "/api/ceo/opportunities?today=2026-12-28&days=30&market=intl")).json;
  assert.equal(intl.counts.people, 1, "International alone: a and z are one person");
});
test("CEO ads manager: Meta by campaign with buyers by ad ID; Google one line from the sheet", async () => {
  const d = (await call("GET", "/api/ceo/ads?month=2026-12&level=campaign")).json;
  const c1 = d.rows.find(r => r.id === "cmp1");
  assert.equal(c1.spend, 28 * 1000); assert.equal(c1.leads, 28 * 4); assert.equal(c1.cpl, 250);
  assert.equal(c1.buyers, 1, "a signed up from ad1 and bought"); close(c1.roas, 5169 / 28000, 1e-9);
  assert.equal(d.google.find(g => g.market === "india").spend, 28 * 2000, "Google days up to the 28th");
  const acct = (await call("GET", "/api/ceo/ads?month=2026-12&level=account&market=intl")).json;
  assert.deepEqual(acct.rows.map(r => r.name), ["Flutefingers International"]);
});
test("CEO Diamond: bought is unknown (no dated Diamond payment anywhere), never a made-up 0", async () => {
  const d = (await call("GET", "/api/ceo/diamond")).json;
  assert.ok(Array.isArray(d.showcases));
  for (const s of d.showcases) { assert.equal(s.bought, null); assert.equal(s.paidPct, null); }
  assert.match(fs.readFileSync(new URL("../server/ceo.js", import.meta.url), "utf8"), /bought: null/);
});
test("CEO settings save through the API and change the numbers at once", async () => {
  assert.equal((await call("PUT", "/api/ceo/settings", { name: "valuePerSale", value: { india: 6000 } })).status, 200);
  const v = (await call("GET", "/api/ceo/masterclass?market=india")).json.view;
  assert.equal(v.revenue, 2 * 6000);
  assert.equal((await call("GET", "/api/ceo/settings")).json.valuePerSale.intl, 18445, "the other market keeps its value");
  await call("PUT", "/api/ceo/settings", { name: "valuePerSale", value: { india: 5169 } });
  assert.equal((await call("PUT", "/api/ceo/settings", { name: "seedDays", value: 2 })).status, 400);
});

// ---------------------------------------------------------------- the page
test("UI the morning overview is the first screen for Admin and Viewer; callers keep their call list", () => {
  assert.match(HTML, /"Admin": \["ceo", "overview"/);
  assert.match(HTML, /"Viewer": \["ceo", "overview"/);
  assert.match(HTML, /"Team member": \["lists", "whatsapp"\]/);
  assert.match(HTML, /if \(homePending\) \{/);
});
test("UI the Hackathon Engagement distribution panel is back (off since Harsh 28 Dec; Kundan review 1 Jan F35, Sai 1 Jan): four named bands that add up", () => {
  assert.match(HTML, /const SHOW_ENGAGEMENT = true;/);
  assert.match(HTML, /dashSection\("dash-eng", "Engagement distribution"/);
  assert.match(HTML, /Core 75–100%, Engaged 50–74%, Active 25–49%, Light under 25%/);
  assert.match(HTML, /onclick="pickDashLevel\('\$\{l\.key\}'\)"/, "each band opens its people");
  assert.match(HTML, /engH = SHOW_ENGAGEMENT \? dashEngagementHtml\(\) : ""/);
});
test("UI every CEO page is in the menu and routed; missing numbers show — (not 0)", () => {
  for (const id of ["marketing", "masterclass", "diamond", "opportunities", "simulator", "ads", "creative", "dispatch", "finance", "support", "admin"]) assert.match(HTML, new RegExp(`id: "${id}"`));
  assert.match(HTML, /const cRs = n => \(n == null \|\| !Number\.isFinite\(Number\(n\)\) \? "—"/);
  assert.match(HTML, /else if \(screen === "ceo"\) renderCeo\(contentEl, ctx\);/);
});
