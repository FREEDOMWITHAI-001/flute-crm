// Harsh's list, 29 Dec: webinar data by itself, year to date, phone numbers for Admins only, pages per person,
// and the four Hackathon / GoSurila groups. In-memory database, made-up people.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { initDb, q } from "../server/db.js";
import { ensureFirstAdmin } from "../server/auth.js";
import { createApp, dailyDue, failedParts } from "../server/index.js";
import * as ceo from "../server/ceo.js";
import { hidePhones, HIDDEN_PHONE } from "../server/privacy.js";
import { pagesFor } from "../server/access.js";
import { useGroup, usedAppSince, learnersInGosurila } from "../server/gosurila.js";
import { sheetDate, buildBuyerIndex, paidState, holdsOtherProduct } from "../server/masterclass.js";
import { runTool } from "../server/chat.js";

let server, base, admin, team, viewer, teamId, batchId;
const PHONE = "+919876543210", DIGITS = "9876543210";
async function call(method, path, body, cookie = admin) {
  const r = await fetch(base + path, { method, headers: { "Content-Type": "application/json", Cookie: cookie }, body: body ? JSON.stringify(body) : undefined });
  const text = await r.text();
  return { status: r.status, text, json: (() => { try { return JSON.parse(text); } catch { return null; } })() };
}
const loginAs = async (email, password) => (await fetch(base + "/api/auth/login", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ email, password }) })).headers.get("set-cookie").split(";")[0];
const give = pages => call("PUT", `/api/access/${teamId}`, { pages });

before(async () => {
  delete process.env.GOSURILA_API_KEY; delete process.env.CRON_SECRET;
  await initDb({ dataDir: ":memory:" });
  await ensureFirstAdmin({ ADMIN_EMAIL: "a@example.com", ADMIN_PASSWORD: "admin-pass-1", ADMIN_NAME: "Admin One" });
  server = createApp().listen(0);
  await new Promise(r => server.once("listening", r));
  base = `http://127.0.0.1:${server.address().port}`;
  admin = await loginAs("a@example.com", "admin-pass-1");
  await call("POST", "/api/users", { name: "Tara", email: "t@example.com", role: "Team member", password: "team-pass-1" });
  await call("POST", "/api/users", { name: "Vera", email: "v@example.com", role: "Viewer", password: "viewer-pass" });
  team = await loginAs("t@example.com", "team-pass-1"); viewer = await loginAs("v@example.com", "viewer-pass");
  teamId = (await q(`SELECT id FROM users WHERE email = 't@example.com'`))[0].id;
  batchId = (await q(`INSERT INTO batches (name, start_date) VALUES ('Dec', current_date - 9) RETURNING id`))[0].id;
  await q(`INSERT INTO learners (source_key, name, email, phone, status, payment_date, product) VALUES ('t1', 'Asha', 'asha@x.in', $1, 'paid', current_date - 12, 'Silver')`, [PHONE]);
  await q(`INSERT INTO mc_leads (source_key, sheet, name, email, phone, signed_up_day) VALUES ('l1', 'Test', 'Asha', 'asha@x.in', $1, current_date - 20)`, [PHONE]);
  await q(`INSERT INTO wa_threads (phone, name) VALUES ('919876543210', NULL)`);
});
after(() => server.close());

test("hidePhones: every phone field at any depth, dates and other numbers untouched, the original not changed", () => {
  const at = new Date(), src = { phone: PHONE, a: [{ mobile: 9876543210, name: "+91 98765 43210", at, minutes: 98765 }], phoneOk: true, name: "2026-12-20", x: { phone: "" } };
  const out = hidePhones(src);
  assert.deepEqual(out, { phone: HIDDEN_PHONE, a: [{ mobile: HIDDEN_PHONE, name: "Number hidden", at, minutes: 98765 }], phoneOk: true, name: "2026-12-20", x: { phone: "" } });
  assert.equal(src.phone, PHONE);
  assert.doesNotMatch(HIDDEN_PHONE, /\d/);
  const keys = hidePhones([["p:9876543210", "e:a@x.in"], ["p:9876543210"], ["p:9876543211"], ["p:plain"]]); // keys that only count people
  assert.equal(keys[0][0], keys[1][0], "the same person still matches"); assert.notEqual(keys[0][0], keys[2][0]);
  assert.ok(!JSON.stringify(keys).includes("98765") && !JSON.stringify(keys).includes("a@x.in"));
});

test("phone numbers: an Admin sees them, a Team member and a Viewer never do", async () => {
  const paths = [`/api/batches/${batchId}/lists`, "/api/person?email=asha@x.in", "/api/wa/threads", "/api/wa/threads/1", `/api/batches/${batchId}/typo-emails`];
  let seen = 0;
  assert.ok((await call("GET", "/api/learners/search?q=asha")).text.includes(DIGITS), "the Admin's search still has it");
  for (const p of paths) {
    const a = await call("GET", p), t = await call("GET", p, null, team), v = await call("GET", p, null, viewer);
    assert.equal(t.status, 200, p);
    if (a.text.includes(DIGITS)) seen++;
    assert.ok(!t.text.includes(DIGITS), `${p} shows a Team member a number`);
    assert.ok(!v.text.includes(DIGITS), p);
  }
  assert.ok(seen >= 2, `the Admin still sees numbers (${seen})`);
  const r = await runTool("person_journey", { email: "asha@x.in" }, { id: teamId, role: "Team member" });
  assert.ok(!JSON.stringify(r).includes(DIGITS));
});

test("pages per person: a Team member given only GoSurila opens that and nothing else", async () => {
  assert.deepEqual(pagesFor({ id: 5, role: "Team member" }, {}), ["lists", "whatsapp"]);
  assert.deepEqual(pagesFor({ id: 5, role: "Team member" }, { 5: ["learners", "overview", "ceo-diamond"] }), ["ceo-diamond"]);
  assert.equal((await call("GET", `/api/batches/${batchId}/gosurila`, null, team)).status, 403, "not given yet");
  assert.equal((await call("GET", "/api/ceo/settings", null, team)).status, 403);
  await give(["gosurila"]);
  assert.equal((await call("GET", `/api/batches/${batchId}/gosurila`, null, team)).status, 200);
  assert.deepEqual((await call("GET", "/api/bootstrap", null, team)).json.user.pages, ["gosurila"]);
  for (const p of [`/api/batches/${batchId}/lists`, `/api/BATCHES/${batchId}/Lists`, `/api/batches/${batchId}/nudges/preview?list=slipping`, "/api/wa/threads", "/api/person?email=asha@x.in", "/api/learners/1/calls",
    "/api/ceo/overview", "/api/ceo/diamond", "/api/ceo/settings", "/api/masterclass", "/api/kit", "/api/ceo/people?kind=seed&seg=none", "/api/customers", "/api/access"])
    assert.equal((await call("GET", p, null, team)).status, 403, p);
  assert.ok((await runTool("find_learner", { query: "asha" }, { id: teamId, role: "Team member" })).error);
  await give(["ceo-diamond"]);
  assert.equal((await call("GET", "/api/ceo/diamond", null, team)).status, 200);
  assert.equal((await call("GET", "/api/ceo/people?kind=seed&seg=none", null, team)).status, 200);
  assert.equal((await call("GET", "/api/ceo/people?kind=opp&seg=ge60", null, team)).status, 403);
  assert.equal((await call("GET", "/api/ceo/people?kind=seed&seg=none", null, viewer)).status, 403, "a Viewer sees no names");
  await give(null);
  assert.equal((await call("GET", `/api/batches/${batchId}/lists`, null, team)).status, 200);
});

test("year to date: Meta where we have it, the sheet before that, per market and together", () => {
  const d = (day, market, o) => ({ day, market, meta: null, google: null, fbLeads: null, ytLeads: null, sheetFb: null, sheetYt: null, ...o });
  const rows = [d("2025-12-31", "india", { sheetFb: 999, fbLeads: 9 }), d("2026-01-01", "india", { sheetFb: 100, google: 50, fbLeads: 3, ytLeads: 2 }),
    d("2026-09-01", "india", { meta: 210, sheetFb: 200, google: 0, fbLeads: 5, ytLeads: 0 }), d("2026-03-23", "intl", { sheetFb: 40, sheetYt: 10, fbLeads: 1 }), d("2026-12-28", "india", { meta: 0, sheetFb: 77, google: 1, fbLeads: 1 })];
  const all = ceo.yearToDate(rows, "2026-12-27"), i = ceo.yearToDate(rows, "2026-12-27", "intl");
  assert.equal(all.spend, 100 + 50 + 210 + 40 + 10); assert.equal(all.leads, 11); assert.equal(all.cpl, 410 / 11);
  assert.equal(all.from, "2026-01-01"); assert.equal(all.sheetTo, "2026-03-23");
  assert.equal(i.spend, 50); assert.equal(i.leadsFrom, "2026-03-23");
  assert.equal(ceo.yearToDate(rows, "2027-01-01").spend, null, "a new year starts empty, not 0");
});

test("the overview answers with a year to date for all three", async () => {
  const r = await call("GET", "/api/ceo/overview?today=2026-12-29");
  assert.equal(r.status, 200);
  for (const y of [r.json.spend.ytd, r.json.markets.india.ytd, r.json.markets.intl.ytd]) assert.equal(y.from, "2026-01-01");
});

test("four groups: both / only app / only Hackathon / neither, the app counted from the batch start (India time)", () => {
  assert.deepEqual([useGroup(true, true), useGroup(false, true), useGroup(true, false), useGroup(false, false)], ["both", "app_only", "hackathon_only", "neither"]);
  const midnight = Date.parse("2026-12-06T00:00:00+05:30") / 60000, day = Date.parse("2026-12-06T00:00:00Z") / 864e5;
  assert.equal(usedAppSince({ v: [[0, midnight]], e: [], a: [] }, "2026-12-06"), true);
  assert.equal(usedAppSince({ v: [[0, midnight - 1]], e: [], a: [[day - 1, 5]] }, "2026-12-06"), false);
  assert.equal(usedAppSince({ a: [[day, 5]] }, "2026-12-06"), true);
  assert.equal(usedAppSince(null, "2026-12-06"), false);
  const by = new Map([["a@x.in", { a: [[day, 1]] }], ["b@x.in", { a: [[day, 1]] }]]);
  const row = (id, email, weeksAttended) => ({ id, email, name: email, weeksAttended });
  const c = learnersInGosurila([row(1, "a@x.in", 2), row(2, "b@x.in", 0), row(3, "c@x.in", 1), row(4, "d@x.in", 0)], by, { since: "2026-12-06" }).counts;
  assert.deepEqual(c.byUse, { both: 1, app_only: 1, hackathon_only: 1, neither: 1 });
});

test("webinar data by itself: a failed or empty pull is tried again, a good one is not", async () => {
  const start = new Date(Date.now() - 4 * 3600_000).toISOString();
  await q(`INSERT INTO mc_upcoming (webinar_id, kind, topic, start_time, registrants) VALUES ('w1', 'india', 'Masterclass', $1, 5)`, [start]);
  assert.equal((await ceo.masterclassDueNow())?.webinar_id, "w1", "never pulled");
  await q(`INSERT INTO mc_webinars (uuid, webinar_id, zoom_account, topic, kind, start_time, participants_count, error) VALUES ('u1', 'w1', 'zoom1', 'Masterclass', 'india', $1, 0, 'Zoom 429')`, [start]);
  assert.equal((await ceo.masterclassDueNow())?.webinar_id, "w1", "failed");
  await q(`UPDATE mc_webinars SET error = NULL`);
  assert.equal((await ceo.masterclassDueNow())?.webinar_id, "w1", "empty");
  await q(`UPDATE mc_webinars SET participants_count = 40`);
  assert.equal(await ceo.masterclassDueNow(), null, "pulled");
});

test("the daily job: once a day, an hour later when a source failed", () => {
  const now = Date.now(), ago = h => new Date(now - h * 3600_000).toISOString();
  assert.equal(dailyDue(null, now), true);
  assert.equal(dailyDue({ at: ago(19), ok: true }, now), false);
  assert.equal(dailyDue({ at: ago(21), ok: true }, now), true);
  assert.equal(dailyDue({ at: ago(0.5), ok: false }, now), false);
  assert.equal(dailyDue({ at: ago(1.1), ok: false }, now), true);
  assert.deepEqual(failedParts({ zoom: { errors: ["x"] }, ads: { accounts: [{ error: "e" }] }, payments: { error: "p" }, kit: null, googleSpend: { rows: 2 } }).sort(), ["ads", "payments", "zoom"]);
  assert.deepEqual(failedParts({ zoom: { errors: [] }, ads: null }), []);
});

test("a bare number in a sheet's date cell is no date, not the year 45698", () => {
  assert.equal(sheetDate("45698"), null);
  assert.equal(sheetDate("20/11/2026"), "2026-11-20");
  assert.equal(sheetDate("Nov 20, 2026 10:00"), "2026-11-20");
});

test("Silver buyer: an earlier flute doesn't make a new Silver buyer an old customer (29 Dec)", () => {
  const FLUTE = "Straight Flute A Scale Premium Bamboo Flute · Upto FFC · Flute Foundation - Silver 0211", ONLY = "December Hackathon · Upto FFC · Flute Foundation - Silver 0211";
  assert.ok(holdsOtherProduct(FLUTE) && !holdsOtherProduct(ONLY) && !holdsOtherProduct(""));
  const L = (email, product, d = "2026-11-01") => ({ email: `${email}@x.in`, product, paymentDate: d, status: "paid" });
  const R = (email, paid_on, o = {}) => ({ email: `${email}@x.in`, paid_on, amount: 6999, paid_via: "TagMango", coupon: "", ...o });
  const ix = buildBuyerIndex([L("new", FLUTE), L("razor", FLUTE), L("free", FLUTE), L("old", FLUTE), L("near", FLUTE), L("nosheet", FLUTE), L("only", ONLY), L("days", FLUTE, "2026-12-19")], [
    R("days", "2026-12-20"),
    R("new", "2026-12-21"), R("razor", "2026-12-21", { amount: 0, paid_via: "Razorpay", coupon: "RAZOR" }), R("free", "2026-12-21", { amount: 0, coupon: "MAGICFAM" }),
    R("old", "2025-05-01"), R("old", "2026-12-21"), R("near", "2026-11-02"), R("near", "2026-12-21"), R("only", "2026-12-21")]);
  const st = e => paidState([...(ix.byEmail.get(`${e}@x.in`) || [])], "2026-12-20").state;
  assert.deepEqual(["new", "razor", "free", "old", "near", "nosheet", "only", "days"].map(st), ["paid", "paid", "none", "already", "already", "already", "already", "paid"]);
  assert.ok(ix.ownE.has("free@x.in"), "a free Silver is owned, not bought");
});

test("Silver buyer: a flute buyer who got Silver free on the class day was not a customer at that class (29 Dec audit)", async () => {
  const { buildBuyerIndex, paidState } = await import("../server/masterclass.js");
  const P = "Professional Side Flute - A Scale Bamboo Flute · Upto FFC · Flute Foundation - Silver 0211";
  const ix = buildBuyerIndex([{ email: "a@x.in", product: P, paymentDate: "2026-09-25", status: "paid" }], [{ email: "a@x.in", paid_on: "2026-09-27", amount: 0, paid_via: "Free coupon", coupon: "CBH" }]);
  assert.equal(paidState([...(ix.byEmail.get("a@x.in") || [])], "2026-09-27").state, "none");
  assert.deepEqual([...(ix.ownE.get("a@x.in") || [])], ["2026-09-27"], "owned from the sheet's day, not TagMango's flute day");
});
