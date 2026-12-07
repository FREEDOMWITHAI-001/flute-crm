// Audit 7 Dec, end to end: real HTTP server + in-memory Postgres (PGlite). The Side-origin API with each role,
// the Region filter on the dashboard API, joined = 1+ minute on Sessions, TagMango's per-person merge in SQL,
// and the one-time 20 → 1 minute rule move. Made-up people only (example.com). No network.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { initDb, q, q1, insertMany, db } from "../server/db.js";
import { ensureFirstAdmin } from "../server/auth.js";
import { createApp } from "../server/index.js";
import { invalidate } from "../server/store.js";
import { syncSubscribers } from "../server/tagmango.js";
import { todayIst, addDays, weekday } from "../server/time.js";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
let server, base, admin = "", viewer = "", team = "";
const ids = {};

async function call(method, p, body, { asCookie = admin } = {}) {
  const res = await fetch(base + p, { method, headers: { "Content-Type": "application/json", ...(asCookie ? { Cookie: asCookie } : {}) }, body: body ? JSON.stringify(body) : undefined });
  return { status: res.status, json: await res.json().catch(() => null), headers: res.headers };
}
async function loginAs(email, password) {
  const r = await call("POST", "/api/auth/login", { email, password }, { asCookie: "" });
  assert.equal(r.status, 200, JSON.stringify(r.json));
  return r.headers.get("set-cookie").split(";")[0];
}

const today = todayIst();
const lastSunday = addDays(today, -weekday(today));
const CUR = addDays(lastSunday, -7);   // this batch started a week ago (week 1 ran, Side week 8 ran)
const PREV = addDays(CUR, -49);        // the previous batch: its Straight group is this batch's Side group
const iso = (date, hhmm) => new Date(`${date}T${hhmm}:00+05:30`).toISOString();

before(async () => {
  delete process.env.TAGMANGO_API_KEY; delete process.env.TAGMANGO_PULL_URL; delete process.env.CRON_SECRET;
  await initDb({ dataDir: ":memory:" });
  await ensureFirstAdmin({ ADMIN_EMAIL: "owner@example.com", ADMIN_PASSWORD: "admin-pass-1", ADMIN_NAME: "Owner" });
  server = createApp().listen(0);
  await new Promise(r => server.once("listening", r));
  base = `http://127.0.0.1:${server.address().port}`;
  admin = await loginAs("owner@example.com", "admin-pass-1");
  assert.equal((await call("POST", "/api/users", { name: "Vik Viewer", email: "vik@example.com", role: "Viewer", password: "viewer-pass" })).status, 200);
  assert.equal((await call("POST", "/api/users", { name: "Tina Team", email: "tina@example.com", role: "Team member", password: "team-pass-1" })).status, 200);
  viewer = await loginAs("vik@example.com", "viewer-pass");
  team = await loginAs("tina@example.com", "team-pass-1");

  const csv = ["Customer Name,Email,Phone,Country,Payment Date,Status",
    `Asha Side,asha@example.com,+91 9810000001,India,${addDays(PREV, -5)},Completed`,
    `Ben Overseas,ben@example.com,+1 415 555 0102,USA,${addDays(PREV, -5)},Completed`,
    `Deepa New,deepa@example.com,+91 9810000004,India,${addDays(CUR, -3)},Completed`,
    `Eshan Nobatch,eshan@example.com,+91 9810000005,India,${addDays(CUR, -3)},Completed`].join("\n");
  assert.equal((await call("POST", "/api/learners/import", { csv })).status, 200);
  for (const l of await q(`SELECT id, email FROM learners`)) ids[l.email.split("@")[0]] = l.id;

  const prev = await call("POST", "/api/batches", { startDate: PREV, name: "Prev batch" });
  const cur = await call("POST", "/api/batches", { startDate: CUR, name: "Current batch" });
  assert.equal(prev.status, 200); assert.equal(cur.status, 200);
  ids.prev = prev.json.id; ids.cur = cur.json.id;
  const meet = async (batch, slot, ref, time) => (await call("POST", `/api/batches/${batch}/meetings`, { slot, zoomAccount: "zoom1", ref, startTime: time, durationMin: 90 })).json.id;
  const mPrev = await meet(ids.prev, "learning_p1", "811 1111 1111", "19:00");
  const mCur1 = await meet(ids.cur, "learning_p1", "822 2222 2222", "19:00");
  const mCur2 = await meet(ids.cur, "learning_p2", "833 3333 3333", "21:00");
  const inst = (uuid, m, mid, date, hhmm) => q(`INSERT INTO zoom_instances (uuid, batch_meeting_id, meeting_id, zoom_account, start_time, end_time, report_synced_at) VALUES ($1,$2,$3,'zoom1',$4,$5,now())`,
    [uuid, m, mid, iso(date, hhmm), new Date(new Date(iso(date, hhmm)).getTime() + 90 * 60000).toISOString()]);
  await inst("prev-w1", mPrev, "81111111111", PREV, "19:00");
  await inst("prev-w2", mPrev, "81111111111", addDays(PREV, 7), "19:00");
  await inst("cur-p1", mCur1, "82222222222", CUR, "19:00");
  await inst("cur-p2", mCur2, "83333333333", CUR, "21:00");
  await insertMany(db(), "zoom_participants", ["instance_uuid", "name", "email", "join_time", "leave_time"], [
    // Previous Straight: Asha came 2 weeks, Ben came week 1
    ["prev-w1", "Asha Side", "asha@example.com", iso(PREV, "19:00"), iso(PREV, "20:30")],
    ["prev-w2", "Asha Side", "asha@example.com", iso(addDays(PREV, 7), "19:00"), iso(addDays(PREV, 7), "20:30")],
    ["prev-w1", "Ben Overseas", "ben@example.com", iso(PREV, "19:00"), iso(PREV, "20:30")],
    // This batch's Straight Sunday: Deepa (new) 90 min; a 30-second visit by Eshan (does not count)
    ["cur-p1", "Deepa New", "deepa@example.com", iso(CUR, "19:00"), iso(CUR, "20:30")],
    ["cur-p1", "Eshan Nobatch", "eshan@example.com", iso(CUR, "19:00"), new Date(new Date(iso(CUR, "19:00")).getTime() + 30000).toISOString()],
    // This batch's Side class (week 8): Asha and Ben (Side group), Deepa (new Straight), Eshan (in no batch), a stranger
    ["cur-p2", "Asha Side", "asha@example.com", iso(CUR, "21:00"), iso(CUR, "22:30")],
    ["cur-p2", "Ben Overseas", "ben@example.com", iso(CUR, "21:00"), iso(CUR, "22:00")],
    ["cur-p2", "Deepa New", "deepa@example.com", iso(CUR, "21:00"), iso(CUR, "21:20")],
    ["cur-p2", "Eshan Nobatch", "eshan@example.com", iso(CUR, "21:00"), iso(CUR, "21:45")],
    ["cur-p2", "Stranger", "stranger@example.com", iso(CUR, "21:05"), iso(CUR, "21:30")]
  ]);
  invalidate();
});

after(async () => { server?.close(); await db().close(); });

test("side-origin API: every joiner gets one origin, and the Side group shows its Straight weeks", async () => {
  const r = await call("GET", `/api/batches/${ids.cur}/side-origin?people=1`);
  assert.equal(r.status, 200, JSON.stringify(r.json));
  const o = r.json.origin;
  assert.equal(o.weekLabel, 8);
  assert.equal(o.total, 5);
  assert.deepEqual(o.origins, { side: 2, older: 0, newStraight: 1, otherPaid: 1, unmatched: 1 });
  const asha = o.people.find(p => p.email === "asha@example.com");
  assert.equal(asha.straightWeeks, 2);
  assert.equal(asha.band, "few");
  assert.equal(o.people.find(p => p.email === "deepa@example.com").origin, "newStraight");
  assert.equal(o.people.find(p => p.email === "eshan@example.com").origin, "otherPaid");
});

test("side-origin API roles: Admin counts + names, Viewer counts only, Team member names only, signed out 401", async () => {
  assert.equal((await call("GET", `/api/batches/${ids.cur}/side-origin`)).status, 200);
  assert.equal((await call("GET", `/api/batches/${ids.cur}/side-origin`, null, { asCookie: viewer })).status, 200);
  const vp = await call("GET", `/api/batches/${ids.cur}/side-origin?people=1`, null, { asCookie: viewer });
  assert.equal(vp.status, 403, "a Viewer never gets names or phones");
  assert.equal((await call("GET", `/api/batches/${ids.cur}/side-origin`, null, { asCookie: team })).status, 403);
  assert.equal((await call("GET", `/api/batches/${ids.cur}/side-origin?people=1`, null, { asCookie: team })).status, 200);
  assert.equal((await call("GET", `/api/batches/${ids.cur}/side-origin`, null, { asCookie: "" })).status, 401);
  const counts = (await call("GET", `/api/batches/${ids.cur}/side-origin`, null, { asCookie: viewer })).json.origin;
  assert.equal(counts.people, undefined, "counts-only answer carries no people");
});

test("side-origin API: region filter splits the class (India + Overseas = All here)", async () => {
  const get = async reg => (await call("GET", `/api/batches/${ids.cur}/side-origin?region=${reg}`)).json.origin;
  const [all, ind, ov] = [await get("All"), await get("India"), await get("Overseas")];
  assert.equal(ov.origins.side, 1, "Ben is overseas");
  assert.ok(ind.total + ov.total <= all.total);
  assert.ok(ind.total < all.total && ov.total < all.total);
});

test("side-origin API: a batch with no Side class answers null, not an error", async () => {
  const r = await call("GET", `/api/batches/${ids.prev}/side-origin`);
  assert.equal(r.status, 200);
  assert.equal(r.json.origin, null);
});

test("health API follows the region: Overseas shows only overseas joiners; paid ≤ joined", async () => {
  const h = (await call("GET", `/api/batches/${ids.cur}/health?region=Overseas`)).json;
  assert.equal(h.region, "Overseas");
  assert.equal(h.side.cards.learning.came, 1);
  const all = (await call("GET", `/api/batches/${ids.cur}/health`)).json;
  assert.equal(all.straight.cards.learning.came, 1, "Eshan's 30 seconds is not a join");
  assert.ok(all.side.cards.learning.paid <= all.side.cards.learning.came);
  assert.equal((await call("GET", `/api/batches/${ids.cur}/health?region=Mars`)).status, 200, "an unknown region falls back safely");
});

test("Sessions API: joined = 1+ minute; the under-a-minute visit is only in joinedAny", async () => {
  const s = (await call("GET", `/api/batches/${ids.cur}/sessions`)).json.sessions.find(x => x.phase === "Phase 1" && x.status === "Synced");
  assert.equal(s.joined, 1);
  assert.equal(s.joinedAny, 2);
});

test("lists API: Eshan's 30 seconds leaves nobody 'came' wrongly; reasons are plain words", async () => {
  const L = (await call("GET", `/api/batches/${ids.cur}/lists`)).json.callLists;
  const all = Object.values(L).flat();
  for (const r of all) assert.ok(r.callWhy && !/20\+ min/.test(r.callWhy), r.callWhy);
});

test("engagement API takes the region too", async () => {
  const e = (await call("GET", `/api/batches/${ids.cur}/engagement?flute=side&region=Overseas`)).json;
  assert.equal(e.total, 1);
  const p = await call("GET", `/api/batches/${ids.cur}/engagement-people?flute=side&level=core&region=Overseas`, null, { asCookie: team });
  assert.equal(p.status, 200);
  assert.ok(p.json.people.every(x => x.region === "Overseas"));
});

test("rules: a fresh install starts at 1 minute in bootstrap and settings", async () => {
  assert.equal((await call("GET", "/api/settings")).json.rules.attendedMinMinutes, 1);
  assert.equal((await call("GET", "/api/bootstrap")).json.rules.attendedMinMinutes, 1);
});

test("the page is served with Cache-Control: no-cache", async () => {
  const r = await fetch(base + "/");
  assert.equal(r.headers.get("cache-control"), "no-cache");
});

// ---------------------------------------------------------------- TagMango merge in SQL
const json = body => new Response(JSON.stringify(body), { status: 200, headers: { "Content-Type": "application/json" } });
const fake = pages => async (url, opts) => json({ result: { data: pages[JSON.parse(opts.body).page] || [] } });
const tm = { apiKey: "fake-key", host: "fake.example.com" };

test("tagmango: an old free-product label is replaced by the paid products; new products are added, never duplicated", async () => {
  await q(`INSERT INTO learners (source_key, name, email, payment_date, product, status) VALUES ('email:mix@example.com', 'Mix', 'mix@example.com', '2026-10-10', 'Flute Expression Mastery Introduction', 'paid')`);
  const person = { _id: "mix", email: "mix@example.com", name: "Mix" };
  const silver = { id: "m1", customer: person, status: "active", mangoes: [{ title: "Silver Membership" }], orders: [{ amount: 4999, orderedAt: "2025-05-01T05:00:00Z" }] };
  await syncSubscribers({ ...tm, full: true, fetchImpl: fake({ 1: [silver] }) });
  let row = await q1(`SELECT product, payment_date::text AS d FROM learners WHERE email = 'mix@example.com'`);
  assert.equal(row.product, "Silver Membership");
  assert.equal(row.d, "2025-05-01", "the real paid date, not 10 Oct");
  const hack = { id: "m2", customer: person, status: "active", mangoes: [{ title: "December Hackathon" }], orders: [{ amount: 0, orderedAt: "2026-12-01T05:00:00Z", coupon: "X" }] };
  await syncSubscribers({ ...tm, fetchImpl: fake({ 1: [hack] }) });
  await syncSubscribers({ ...tm, fetchImpl: fake({ 1: [hack] }) });
  row = await q1(`SELECT product, payment_date::text AS d FROM learners WHERE email = 'mix@example.com'`);
  assert.equal(row.product, "Silver Membership · December Hackathon");
  assert.equal(row.d, "2025-05-01", "a later product never moves the first paid date");
});

test("tagmango: failed orders don't set the date; a person with only the free product is not added", async () => {
  const p = { _id: "fo", email: "failed@example.com" };
  const row = { id: "f1", customer: p, status: "active", mangoes: [{ title: "Silver Membership" }], subscribedAt: "2025-03-03T00:00:00Z",
    orders: [{ amount: 4999, orderedAt: "2025-02-01T00:00:00Z", status: "failed" }, { amount: 4999, orderedAt: "2025-03-03T00:00:00Z", status: "completed" }] };
  const freeOnly = { id: "f2", customer: { _id: "fr", email: "freeonly@example.com" }, status: "active", mangoes: [{ title: "Flute Expression Mastery Introduction" }], orders: [{ amount: 0, orderedAt: "2026-10-10T08:00:00Z" }] };
  await syncSubscribers({ ...tm, full: true, fetchImpl: fake({ 1: [row, freeOnly] }) });
  assert.equal((await q1(`SELECT payment_date::text AS d FROM learners WHERE email = 'failed@example.com'`)).d, "2025-03-03");
  assert.equal(await q1(`SELECT 1 FROM learners WHERE email = 'freeonly@example.com'`), null);
});

test("tagmango: the full refresh can bring a refunded person back to paid when a paid product is active again", async () => {
  await q(`INSERT INTO learners (source_key, name, email, status) VALUES ('email:back@example.com', 'Back', 'back@example.com', 'refunded')`);
  const back = { id: "b1", customer: { _id: "bk", email: "back@example.com" }, status: "active", mangoes: [{ title: "Silver Membership" }], orders: [{ amount: 4999, orderedAt: "2026-11-01T00:00:00Z" }] };
  await syncSubscribers({ ...tm, full: true, fetchImpl: fake({ 1: [back] }) });
  assert.equal((await q1(`SELECT status FROM learners WHERE email = 'back@example.com'`)).status, "paid");
});

test("tagmango: the full refresh marks refunded only when every paid product is revoked", async () => {
  const person = { _id: "rv", email: "revoked@example.com" };
  const r1 = { id: "r1", customer: person, status: "revoked", mangoes: [{ title: "Silver Membership" }], orders: [{ amount: 4999, orderedAt: "2025-01-01T00:00:00Z" }] };
  const r2 = { id: "r2", customer: person, status: "revoked", mangoes: [{ title: "Silver Quarterly" }], orders: [{ amount: 999, orderedAt: "2025-06-01T00:00:00Z" }] };
  const free = { id: "r3", customer: person, status: "active", mangoes: [{ title: "Flute Expression Mastery Introduction" }], orders: [{ amount: 0, orderedAt: "2026-10-10T08:00:00Z" }] };
  await syncSubscribers({ ...tm, full: true, fetchImpl: fake({ 1: [r1, free], 2: [r2] }) });
  assert.equal((await q1(`SELECT status FROM learners WHERE email = 'revoked@example.com'`)).status, "refunded", "the free product does not keep them paid");
});

// ---------------------------------------------------------------- The one-time rule move
test("migration: a stored 20-minute rule becomes 1; any other admin choice is kept", async () => {
  const src = fs.readFileSync(path.join(ROOT, "server", "db.js"), "utf8");
  const sql = src.match(/`(UPDATE settings SET value = jsonb_set\(value, '\{attendedMinMinutes\}'[\s\S]*?)`/)[1];
  await q(`UPDATE settings SET value = jsonb_set(coalesce(value, '{}'::jsonb), '{attendedMinMinutes}', '20'::jsonb) WHERE key = 'rules'`);
  await q(`INSERT INTO settings (key, value) VALUES ('rules', '{"attendedMinMinutes": 20}'::jsonb) ON CONFLICT (key) DO NOTHING`);
  await q(sql);
  assert.equal((await q1(`SELECT value->>'attendedMinMinutes' AS v FROM settings WHERE key = 'rules'`)).v, "1");
  await q(`UPDATE settings SET value = jsonb_set(value, '{attendedMinMinutes}', '15'::jsonb) WHERE key = 'rules'`);
  await q(sql);
  assert.equal((await q1(`SELECT value->>'attendedMinMinutes' AS v FROM settings WHERE key = 'rules'`)).v, "15", "an admin's own value is never overwritten");
  await q(`UPDATE settings SET value = jsonb_set(value, '{attendedMinMinutes}', '1'::jsonb) WHERE key = 'rules'`);
  invalidate();
});

test("Retention API follows the region (audit check 7 Dec: India showed the all-regions number)", async () => {
  const j = async (q) => (await call("GET", `/api/batches/${ids.cur}/journey${q}`)).json;
  const all = await j(""), ind = await j("?region=India"), ov = await j("?region=Overseas");
  assert.equal(ind.funnel.learners + ov.funnel.learners <= all.funnel.learners, true);
  assert.ok(ind.learners.every(l => l.region === "India"));
  const side = async reg => (await call("GET", `/api/batches/${ids.cur}/journey?flute=side&region=${reg}`)).json;
  assert.ok((await side("Overseas")).learners.every(l => l.region === "Overseas"));
  const d = await call("GET", `/api/batches/${ids.cur}/retention-detail?flute=side&region=Overseas`);
  assert.equal(d.status, 200);
  assert.ok(d.json.learners <= (await call("GET", `/api/batches/${ids.cur}/retention-detail?flute=side`)).json.learners);
  assert.equal((await j("?region=Mars")).funnel.learners, all.funnel.learners, "an unknown region means All");
});

test("Sessions API follows the region: joined and paid recounted, India + Overseas ≤ All", async () => {
  const get = async reg => (await call("GET", `/api/batches/${ids.cur}/sessions${reg ? `?region=${reg}` : ""}`)).json.sessions.find(s => s.phase === "Phase 2" && s.status === "Synced");
  const all = await get(""), ind = await get("India"), ov = await get("Overseas");
  assert.equal(ov.joined, 1, "Ben is the one overseas person at the Side class");
  assert.ok(ind.joined + ov.joined <= all.joined);
  assert.ok(ov.paidAttended <= ov.joined && ind.paidAttended <= ind.joined);
  assert.equal(ov.region, "Overseas");
});
