// TagMango: payload parsing, webhook handling, subscriber sync, optional pull, CSV import.
// In-memory Postgres (PGlite); every network call goes to a fake fetch.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { initDb, db, q, q1 } from "../server/db.js";
import {
  extractLearner, isRefund, upsertLearner, handleWebhook, registerWebhooks, subscriberToLearner,
  syncSubscribers, pullLearners, parseCsv, importCsv, WEBHOOK_EVENTS, subscriptionsToLearners
} from "../server/tagmango.js";
import { createApp } from "../server/index.js";

const json = (body, status = 200, statusText = "") =>
  new Response(JSON.stringify(body), { status, statusText, headers: { "content-type": "application/json" } });

/** Fake fetch that records calls and answers with handler(call, index). */
function fakeFetch(handler) {
  const calls = [];
  const fn = async (url, opts = {}) => {
    const call = { url: String(url), opts, body: opts.body ? JSON.parse(opts.body) : null };
    calls.push(call);
    return handler(call, calls.length - 1);
  };
  return { fn, calls };
}

const learnerByEmail = email => q1(`SELECT * FROM learners WHERE email = $1`, [email]);
const countWhere = (sql, params) => q1(`SELECT count(*)::int AS n FROM learners WHERE ${sql}`, params).then(r => r.n);

/** n subscriber rows with unique fake emails under a prefix. */
const subscribers = (prefix, n, extra = {}) => Array.from({ length: n }, (_, i) => ({
  id: `${prefix}-${i}`,
  customer: { _id: `${prefix}-c${i}`, name: `Learner ${i}`, email: `${prefix}${i}@example.com`, country: "India" },
  status: "active",
  createdAt: "2026-11-01T05:00:00Z",
  mangoes: [{ title: "Flute Hackathon" }],
  ...extra
}));

let server;
before(async () => {
  await initDb({ url: "", dataDir: ":memory:" });
});

after(async () => {
  server?.close();
  await db().close();
});

// ---------- extractLearner ----------

test("extractLearner reads name, email, phone, country, date, product, status and order id from a nested order", () => {
  const f = extractLearner({
    _id: "ord_test_1",
    customer: { name: "  Asha Test ", email: " ASHA.Test@Example.COM ", phone: "98200 00001", country: "India" },
    orderedAt: "2026-11-02T10:00:00Z",
    mango: { title: "Flute Hackathon" },
    status: "completed"
  });
  assert.deepEqual(f, {
    email: "asha.test@example.com", phone: "+919820000001", name: "Asha Test", country: "India",
    paymentDate: "2026-11-02", product: "Flute Hackathon", status: "completed", orderId: "ord_test_1"
  });
});

test("extractLearner joins first_name and last_name when there is no single name field", () => {
  assert.equal(extractLearner({ first_name: "Bala", last_name: "Tester", email: "bala@example.com" }).name, "Bala Tester");
  assert.equal(extractLearner({ firstName: "Only", email: "only@example.com" }).name, "Only");
});

test("extractLearner prefixes a non-Indian dial code onto a 10-digit phone, but not +91", () => {
  assert.equal(extractLearner({ phone: "4155550103", dialCode: "+1" }).phone, "+14155550103");
  assert.equal(extractLearner({ phone: "9820000001", country_code: "+91" }).phone, "+919820000001");
  assert.equal(extractLearner({ phone: "+447700900123", dialCode: "+1" }).phone, "+447700900123");
});

test("extractLearner returns empty fields (never throws) for an empty or field-less payload", () => {
  const empty = { email: "", phone: "", name: "", country: "", paymentDate: null, product: "", status: "", orderId: "" };
  assert.deepEqual(extractLearner({}), empty);
  assert.deepEqual(extractLearner(null), empty);
  assert.deepEqual(extractLearner({ foo: "bar", nested: { x: 1 } }), empty);
});

test("extractLearner ignores an invalid email, a too-short phone and an unparseable date", () => {
  const f = extractLearner({ email: "not-an-email", phone: "12345", payment_date: "soon", name: "X" });
  assert.equal(f.email, "");
  assert.equal(f.phone, "");
  assert.equal(f.paymentDate, null);
  assert.equal(f.name, "X");
});

test("extractLearner skips an invalid email field and uses a later valid one", () => {
  assert.equal(extractLearner({ email: "n/a", buyer: { email: "real@example.com" } }).email, "real@example.com");
});

test("isRefund is true for a refund event name or a refund status, false for a normal completed order", () => {
  assert.equal(isRefund("order.refund.initiated", { status: "" }), true);
  assert.equal(isRefund("", { status: "Refunded" }), true);
  assert.equal(isRefund(undefined, {}), false);
  assert.equal(isRefund("order.created.completed", { status: "completed" }), false);
});

// ---------- upsertLearner ----------

test("upsertLearner returns null and saves nothing when there is neither email nor phone", async () => {
  const before = await countWhere("true");
  assert.equal(await upsertLearner({ name: "Nobody", email: "", phone: "" }), null);
  assert.equal(await countWhere("true"), before);
});

test("upsertLearner inserts once, then updates the same row; re-import is idempotent", async () => {
  const f = { email: "idem@example.com", name: "Idem", phone: "", country: "India", paymentDate: "2026-11-05", product: "Hackathon" };
  const a = await upsertLearner(f);
  const b = await upsertLearner(f);
  assert.equal(a.inserted, true);
  assert.equal(b.inserted, false);
  assert.equal(a.id, b.id);
  assert.equal(await countWhere("email = $1", ["idem@example.com"]), 1);
  const row = await learnerByEmail("idem@example.com");
  assert.equal(row.status, "paid");
  assert.equal(row.platform, "TagMango");
});

test("upsertLearner keeps existing values when the new record has blanks, and keeps the earliest payment date", async () => {
  await upsertLearner({ email: "merge@example.com", name: "Merge Me", phone: "+919820000011", country: "India", paymentDate: "2026-11-05", product: "Hackathon" });
  await upsertLearner({ email: "merge@example.com", name: "", phone: "", country: "", paymentDate: "2026-11-01", product: "" });
  await upsertLearner({ email: "merge@example.com", name: "", phone: "", country: "", paymentDate: "2026-11-10", product: "" });
  await upsertLearner({ email: "merge@example.com", paymentDate: null });
  const r = await learnerByEmail("merge@example.com");
  assert.deepEqual([r.name, r.phone, r.country, r.product, r.payment_date], ["Merge Me", "+919820000011", "India", "Hackathon", "2026-11-01"]);
});

test("upsertLearner keeps the platform of the first import", async () => {
  await upsertLearner({ email: "plat@example.com" }, { platform: "CSV" });
  await upsertLearner({ email: "plat@example.com" }, { platform: "TagMango" });
  assert.equal((await learnerByEmail("plat@example.com")).platform, "CSV");
});

test("a refund marks an existing paid learner refunded, and a later paid record does not undo it", async () => {
  await upsertLearner({ email: "refund@example.com" });
  await upsertLearner({ email: "refund@example.com" }, { refunded: true });
  assert.equal((await learnerByEmail("refund@example.com")).status, "refunded");
  await upsertLearner({ email: "refund@example.com" });
  assert.equal((await learnerByEmail("refund@example.com")).status, "refunded");
});

test("phone-only learners are keyed on the last 10 digits, so different spellings of one number are one learner", async () => {
  const a = await upsertLearner({ phone: "+91 98200 00022", name: "Phone Only" });
  const b = await upsertLearner({ phone: "09820000022" });
  const c = await upsertLearner({ phone: "919820000022" });
  assert.equal(a.inserted, true);
  assert.equal(b.id, a.id);
  assert.equal(c.id, a.id);
  assert.equal((await q1(`SELECT source_key FROM learners WHERE id = $1`, [a.id])).source_key, "phone:9820000022");
});

// ---------- Webhook ----------

test("a completed-order webhook creates a paid learner and links the stored event to it", async () => {
  const out = await handleWebhook({
    event: "order.created.completed",
    data: { orderId: "ord_wh_1", customer: { name: "Web Hook", email: "webhook@example.com", phone: "9820000033" }, createdAt: "2026-11-03T08:00:00Z" }
  });
  const l = await learnerByEmail("webhook@example.com");
  assert.equal(out.learner, l.id);
  assert.equal(l.status, "paid");
  assert.equal(l.payment_date, "2026-11-03");
  const ev = await q1(`SELECT event, learner_id, error, payload FROM tagmango_events WHERE id = $1`, [out.stored]);
  assert.equal(ev.event, "order.created.completed");
  assert.equal(ev.learner_id, l.id);
  assert.equal(ev.error, null);
  assert.equal(ev.payload.data.orderId, "ord_wh_1");
});

test("a refund webhook turns the learner refunded", async () => {
  await handleWebhook({ event: "order.created.completed", data: { email: "whrefund@example.com" } });
  await handleWebhook({ event: "order.refund.initiated", data: { email: "whrefund@example.com" } });
  assert.equal((await learnerByEmail("whrefund@example.com")).status, "refunded");
});

test("failed or merely initiated payments are stored but create no learner", async () => {
  for (const event of ["order.created.failed", "order.payment.initiated"]) {
    const out = await handleWebhook({ event, data: { email: `ignored-${event}@example.com` } });
    assert.equal(out.learner, null);
    assert.equal(out.ignored, "not a completed payment");
    assert.ok(await q1(`SELECT 1 FROM tagmango_events WHERE id = $1`, [out.stored]));
    assert.equal(await learnerByEmail(`ignored-${event}@example.com`), null);
  }
});

test("a webhook with no email or phone records an error on the event and no learner", async () => {
  const out = await handleWebhook({ event: "order.created.completed", data: { name: "Ghost Buyer" } });
  assert.equal(out.learner, null);
  assert.equal((await q1(`SELECT error FROM tagmango_events WHERE id = $1`, [out.stored])).error, "No email or phone in payload");
});

test("the webhook also accepts an un-wrapped payload with the event name under 'type'", async () => {
  const out = await handleWebhook({ type: "order.created.completed", email: "flat@example.com", name: "Flat Payload" });
  assert.equal((await learnerByEmail("flat@example.com")).name, "Flat Payload");
  assert.equal((await q1(`SELECT event FROM tagmango_events WHERE id = $1`, [out.stored])).event, "order.created.completed");
});

test("the same webhook delivered twice keeps one learner but logs both events", async () => {
  const payload = { event: "order.created.completed", data: { email: "twice@example.com" } };
  const a = await handleWebhook(payload);
  const b = await handleWebhook(payload);
  assert.equal(a.learner, b.learner);
  assert.notEqual(a.stored, b.stored);
  assert.equal(await countWhere("email = $1", ["twice@example.com"]), 1);
});

test("the webhook HTTP route rejects a missing or wrong secret and accepts the right one", async () => {
  const prev = process.env.TAGMANGO_WEBHOOK_SECRET;
  process.env.TAGMANGO_WEBHOOK_SECRET = "fake-hook-secret";
  try {
    server = createApp().listen(0);
    await new Promise(r => server.once("listening", r));
    const base = `http://127.0.0.1:${server.address().port}/api/webhooks/tagmango`;
    const post = qs => fetch(base + qs, {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ event: "order.created.completed", data: { email: "route@example.com" } })
    });
    assert.equal((await post("")).status, 401);
    assert.equal((await post("?secret=wrong")).status, 401);
    assert.equal((await post("?secret=fake-hook-secreX")).status, 401);
    assert.equal(await learnerByEmail("route@example.com"), null);
    const ok = await post("?secret=fake-hook-secret");
    assert.equal(ok.status, 200);
    assert.equal((await ok.json()).ok, true);
    assert.ok(await learnerByEmail("route@example.com"));
  } finally {
    if (prev === undefined) delete process.env.TAGMANGO_WEBHOOK_SECRET; else process.env.TAGMANGO_WEBHOOK_SECRET = prev;
  }
});

// ---------- registerWebhooks ----------

test("registerWebhooks refuses to run without an API key or a hook URL", async () => {
  const { fn, calls } = fakeFetch(() => json({}));
  await assert.rejects(registerWebhooks({ apiKey: "", hookUrl: "https://crm.example.com/h", fetchImpl: fn }), /TAGMANGO_API_KEY/);
  await assert.rejects(registerWebhooks({ apiKey: "fake-key", hookUrl: "", fetchImpl: fn }), /PUBLIC_URL/);
  assert.equal(calls.length, 0);
});

test("registerWebhooks registers each event with the API key and reports per-event success or failure", async () => {
  const prev = process.env.TAGMANGO_MANGO_ID;
  process.env.TAGMANGO_MANGO_ID = "fake-mango";
  try {
    const { fn, calls } = fakeFetch((_c, i) => i === 0 ? json({ success: true, message: "Created" }) : json({ success: false, message: "Already exists" }));
    const out = await registerWebhooks({ apiKey: "fake-key", hookUrl: "https://crm.example.com/h", fetchImpl: fn });
    assert.deepEqual(out, [
      { event: WEBHOOK_EVENTS[0], ok: true, message: "Created" },
      { event: WEBHOOK_EVENTS[1], ok: false, message: "Already exists" }
    ]);
    assert.equal(calls[0].opts.method, "POST");
    assert.equal(calls[0].opts.headers["x-api-key"], "fake-key");
    assert.deepEqual(calls[0].body, { hookUrl: "https://crm.example.com/h", event: WEBHOOK_EVENTS[0], mango: "fake-mango" });
  } finally {
    if (prev === undefined) delete process.env.TAGMANGO_MANGO_ID; else process.env.TAGMANGO_MANGO_ID = prev;
  }
});

test("registerWebhooks treats a non-JSON error response as a failure with the HTTP status text", async () => {
  const { fn } = fakeFetch(() => new Response("<html>oops</html>", { status: 502, statusText: "Bad Gateway" }));
  const out = await registerWebhooks({ apiKey: "fake-key", hookUrl: "https://crm.example.com/h", fetchImpl: fn });
  assert.deepEqual(out.map(r => [r.ok, r.message]), [[false, "Bad Gateway"], [false, "Bad Gateway"]]);
});

// ---------- Subscribers API ----------

test("subscriberToLearner maps a subscriber row: dial code, earliest order date, products joined, active = paid", () => {
  const f = subscriberToLearner({
    id: "row1", dialCode: "+1",
    customer: { _id: "cust1", name: " Chitra Test ", email: "CHITRA@Example.com", phone: "4155550103", country: "USA" },
    orders: [{ orderedAt: "2026-11-03T05:00:00Z" }, { orderedAt: "2026-10-20T05:00:00Z" }, {}],
    mangoes: [{ title: "Hackathon" }, { title: "" }, { title: "Masterclass" }],
    status: "active", subscribedAt: "2026-12-01T00:00:00Z"
  });
  assert.deepEqual(f, {
    email: "chitra@example.com", phone: "+14155550103", name: "Chitra Test", country: "USA",
    paymentDate: "2026-10-20", product: "Hackathon · Masterclass", refunded: false, externalId: "cust1"
  });
});

test("subscriberToLearner: revoked = refunded, expired still paid, and the date falls back to subscribedAt", () => {
  const revoked = subscriberToLearner({ id: "r2", status: "revoked", customer: { email: "r@example.com" }, subscribedAt: "2026-09-09T10:00:00Z" });
  assert.equal(revoked.refunded, true);
  assert.equal(revoked.paymentDate, "2026-09-09");
  assert.equal(revoked.externalId, "r2");
  assert.equal(subscriberToLearner({ status: "expired", customer: {} }).refunded, false);
  const bare = subscriberToLearner({});
  assert.deepEqual([bare.email, bare.phone, bare.name, bare.paymentDate, bare.product], ["", "", "", null, ""]);
});

test("syncSubscribers is skipped (no network) when the API key or host is missing", async () => {
  const { fn, calls } = fakeFetch(() => json({}));
  assert.equal((await syncSubscribers({ apiKey: "", host: "fake.example.com", fetchImpl: fn })).skipped, true);
  assert.equal((await syncSubscribers({ apiKey: "fake-key", host: "", fetchImpl: fn })).skipped, true);
  assert.equal(calls.length, 0);
});

test("syncSubscribers pages through results until a short page and saves every subscriber", async () => {
  const now = new Date("2026-11-30T00:00:00Z");
  const pages = { 1: subscribers("pg", 100), 2: subscribers("pgb", 30) };
  const { fn, calls } = fakeFetch(c => json({ success: true, result: { data: pages[c.body.page] || [], total: 130 } }));
  const out = await syncSubscribers({ apiKey: "fake-key", host: "fake.example.com", fetchImpl: fn, now });
  assert.deepEqual(out, { full: false, fetched: 130, saved: 130, total: 130, pages: 2, done: true });
  assert.equal(calls.length, 2);
  assert.match(calls[0].url, /\/api\/v1\/external\/subscribers$/);
  assert.equal(calls[0].opts.headers.Authorization, "Bearer fake-key");
  assert.equal(calls[0].opts.headers["x-whitelabel-host"], "fake.example.com");
  assert.deepEqual(calls[0].body, {
    status: "all", groupBy: "subscription", limit: 100, page: 1,
    subscribedAfter: "2026-11-27T00:00:00.000Z", subscribedBefore: "2026-11-30T00:00:00.000Z"
  });
  assert.equal(calls[1].body.page, 2);
  assert.equal(await countWhere("email LIKE 'pg%@example.com'"), 130);
});

test("a full syncSubscribers sends no date window and stops on an empty first page", async () => {
  const { fn, calls } = fakeFetch(() => json({ result: { data: [] } }));
  const out = await syncSubscribers({ full: true, apiKey: "fake-key", host: "fake.example.com", fetchImpl: fn });
  assert.deepEqual(out, { full: true, fetched: 0, saved: 0, total: null, pages: 1, done: true });
  assert.deepEqual(calls[0].body, { status: "all", groupBy: "subscription", limit: 100, page: 1 });
});

test("syncSubscribers counts a person listed twice in one page once", async () => {
  const [a] = subscribers("dupe", 1);
  const { fn } = fakeFetch(() => json({ result: { data: [a, { ...a, id: "other" }] } }));
  const out = await syncSubscribers({ apiKey: "fake-key", host: "fake.example.com", fetchImpl: fn });
  assert.equal(out.fetched, 2);
  assert.equal(out.saved, 1);
});

test("re-running syncSubscribers is idempotent and the API's status wins (revoked, then active again)", async () => {
  let status = "revoked";
  const { fn } = fakeFetch(() => json({ result: { data: subscribers("resync", 3, { status }) } }));
  const run = () => syncSubscribers({ apiKey: "fake-key", host: "fake.example.com", fetchImpl: fn });
  await run();
  assert.equal(await countWhere("email LIKE 'resync%' AND status = 'refunded'"), 3);
  status = "active";
  await run();
  await run();
  assert.equal(await countWhere("email LIKE 'resync%'"), 3);
  assert.equal(await countWhere("email LIKE 'resync%' AND status = 'paid'"), 3);
});

test("syncSubscribers stops at the deadline and reports the page to resume from", async () => {
  const { fn, calls } = fakeFetch(() => json({ result: { data: subscribers("dl", 100) } }));
  const out = await syncSubscribers({ apiKey: "fake-key", host: "fake.example.com", fetchImpl: fn, startPage: 5, deadline: Date.now() - 1 });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].body.page, 5);
  assert.deepEqual([out.done, out.nextPage, out.pages, out.fetched], [false, 6, 1, 100]);
});

test("syncSubscribers throws a readable error for a 4xx, a success:false body, or a non-JSON error", async () => {
  const cases = [
    [() => json({ message: "Invalid API key" }, 401), /TagMango 401: Invalid API key/],
    [() => json({ success: false, message: "Bad filter" }, 200), /TagMango 200: Bad filter/],
    [() => new Response("not json", { status: 403, statusText: "Forbidden" }), /TagMango 403: Forbidden/]
  ];
  for (const [handler, re] of cases) {
    const { fn, calls } = fakeFetch(handler);
    await assert.rejects(syncSubscribers({ apiKey: "fake-key", host: "fake.example.com", fetchImpl: fn }), re);
    assert.equal(calls.length, 1, "4xx is not retried");
  }
});

test("syncSubscribers retries once after a 5xx and then succeeds", async () => {
  const { fn, calls } = fakeFetch((_c, i) => i === 0 ? json({ message: "down" }, 503) : json({ result: { data: subscribers("retry", 2) } }));
  const out = await syncSubscribers({ apiKey: "fake-key", host: "fake.example.com", fetchImpl: fn });
  assert.equal(calls.length, 2);
  assert.equal(out.saved, 2);
});

// Stopping at maxPages reports the pages really fetched, done: false, and where to resume
test("syncSubscribers reports the true page count and done:false when it stops at maxPages", async () => {
  const { fn, calls } = fakeFetch(() => json({ result: { data: subscribers("max", 100) } }));
  const out = await syncSubscribers({ apiKey: "fake-key", host: "fake.example.com", fetchImpl: fn, maxPages: 2 });
  assert.equal(calls.length, 2);
  assert.equal(out.pages, 2);
  assert.equal(out.done, false);
  assert.equal(out.nextPage, 3);
});

// ---------- Optional pull ----------

test("pullLearners is skipped without a pull URL", async () => {
  assert.deepEqual(await pullLearners({ url: "" }), { skipped: true, reason: "TAGMANGO_PULL_URL not set" });
});

test("pullLearners imports each list shape, counts inserted/updated/skipped, and is idempotent on re-run", async () => {
  const recs = [
    { email: "pull1@example.com", name: "Pull One", status: "completed" },
    { email: "pull2@example.com", name: "Pull Two", status: "Refunded" },
    { name: "No Contact" }
  ];
  for (const body of [recs, { result: { data: recs } }, { data: recs }, { orders: recs }]) {
    const { fn, calls } = fakeFetch(() => json(body));
    const out = await pullLearners({ url: "https://tm.example.com/list", apiKey: "fake-key", fetchImpl: fn });
    assert.equal(out.skipped, 1);
    assert.equal(out.inserted + out.updated, 2);
    assert.equal(calls[0].opts.headers["x-api-key"], "fake-key");
  }
  assert.equal(await countWhere("email IN ('pull1@example.com','pull2@example.com')"), 2);
  assert.equal((await learnerByEmail("pull2@example.com")).status, "refunded");
  const { fn } = fakeFetch(() => json(recs));
  assert.deepEqual(await pullLearners({ url: "https://tm.example.com/list", fetchImpl: fn }), { inserted: 0, updated: 2, skipped: 1 });
});

test("pullLearners throws with the status and body for a non-200, and rejects bad JSON", async () => {
  const bad = fakeFetch(() => new Response("Unauthorized: key revoked", { status: 401 }));
  await assert.rejects(pullLearners({ url: "https://tm.example.com/list", fetchImpl: bad.fn }), /TagMango 401: Unauthorized: key revoked/);
  const garbled = fakeFetch(() => new Response("{not json", { status: 200 }));
  await assert.rejects(pullLearners({ url: "https://tm.example.com/list", fetchImpl: garbled.fn }), SyntaxError);
});

test("pullLearners treats an unexpected body shape as an empty list", async () => {
  const { fn } = fakeFetch(() => json({ result: { something: "else" } }));
  assert.deepEqual(await pullLearners({ url: "https://tm.example.com/list", fetchImpl: fn }), { inserted: 0, updated: 0, skipped: 0 });
});

// ---------- CSV ----------

test("parseCsv handles quoted commas, escaped quotes, embedded newlines, CRLF, blank lines and a BOM", () => {
  const text = "﻿Name,Note\r\n\"Nair, Chitra\",\"said \"\"hi\"\"\"\r\n\r\n\"Line\nBreak\",x\n,\n";
  assert.deepEqual(parseCsv(text), [
    ["Name", "Note"],
    ["Nair, Chitra", 'said "hi"'],
    ["Line\nBreak", "x"]
  ]);
  assert.deepEqual(parseCsv(""), []);
  assert.deepEqual(parseCsv(null), []);
});

test("importCsv reports an error when the file has a header but no data rows", async () => {
  assert.deepEqual(await importCsv("Email,Name\n"), { inserted: 0, updated: 0, skipped: 0, errors: ["The file has no data rows"] });
});

test("importCsv maps human headers, flags refunds, skips rows without contact, and updates on re-import", async () => {
  const csv = [
    "Customer Name,Email Address,Mobile Number,Country,Payment Date,Status",
    "Csv One,csv1@example.com,9820000101,India,2026-11-02,Completed",
    "Csv Two,csv2@example.com,,USA,2026-11-03,Refunded",
    "Csv Ghost,,,India,2026-11-03,Completed",
    "Csv Phone,,+91 98200 00103,India,2026-11-04,Completed"
  ].join("\n");
  const first = await importCsv(csv, { platform: "CSV import" });
  assert.deepEqual(first, { inserted: 3, updated: 0, skipped: 1, errors: ["Row 4: no email or phone"] });
  const one = await learnerByEmail("csv1@example.com");
  assert.deepEqual([one.name, one.phone, one.country, one.payment_date, one.platform, one.status],
    ["Csv One", "+919820000101", "India", "2026-11-02", "CSV import", "paid"]);
  assert.equal((await learnerByEmail("csv2@example.com")).status, "refunded");
  assert.equal(await countWhere("source_key = 'phone:9820000103'"), 1);

  const again = await importCsv(csv);
  assert.deepEqual([again.inserted, again.updated, again.skipped], [0, 3, 1]);
  assert.equal(await countWhere("name LIKE 'Csv %'"), 3);
});

test("CSV and pull imports skip failed, cancelled or pending payments; refunds still import as refunded", async () => {
  const csv = "Email,Name,Status\nfail1@example.com,Csvfail One,Failed\npend1@example.com,Csvfail Two,Pending\nok1@example.com,Csvfail Three,Completed\nref1@example.com,Csvfail Four,Refunded\n";
  const out = await importCsv(csv);
  assert.equal(out.skipped, 2);
  assert.ok(out.errors.some(e => /payment failed, not imported/.test(e)));
  assert.equal(await learnerByEmail("fail1@example.com"), null);
  assert.equal(await learnerByEmail("pend1@example.com"), null);
  assert.equal((await learnerByEmail("ok1@example.com")).status, "paid");
  assert.equal((await learnerByEmail("ref1@example.com")).status, "refunded");
  const { fn } = fakeFetch(() => json([{ email: "pullfail@example.com", name: "Pull Fail", status: "Cancelled" }]));
  const pulled = await pullLearners({ url: "https://fake.example.com/list", apiKey: "fake-key", fetchImpl: fn });
  assert.deepEqual([pulled.inserted, pulled.skipped], [0, 1]);
  assert.equal(await learnerByEmail("pullfail@example.com"), null);
});

// TagMango, 7 Dec: ~22,000 members got the free "Flute Expression Mastery Introduction" (₹0) on 10 Oct 2026, so one row
// per member showed that date. One row per subscription: skip the free product, keep the real paid date.
test("subscriptionsToLearners: the free 10 Oct product never sets the date, product or status", () => {
  const person = { _id: "p1", name: "Asha Example", email: "asha@example.com" };
  const rows = [
    { id: "s1", customer: person, status: "active", subscribedAt: "2026-10-10T08:06:00Z", mangoes: [{ title: "Flute Expression Mastery Introduction" }],
      orders: [{ amount: 0, orderedAt: "2026-10-10T08:06:00Z", status: "completed" }] },
    { id: "s2", customer: person, status: "active", subscribedAt: "2025-09-16T05:00:00Z", mangoes: [{ title: "Silver Membership" }],
      orders: [{ amount: 4999, orderedAt: "2025-09-16T05:00:00Z", status: "completed" }] }
  ];
  const [l] = subscriptionsToLearners(rows);
  assert.equal(l.paymentDate, "2025-09-16");
  assert.equal(l.product, "Silver Membership");
  assert.equal(l.refunded, false);
});
test("subscriptionsToLearners: only the free product = not a paid learner; a ₹0 coupon seat still counts; revoked everywhere = refunded", () => {
  const free = { id: "f", customer: { _id: "f1", email: "free@example.com" }, status: "active", mangoes: [{ title: "Flute Expression Mastery Introduction" }], orders: [{ amount: 0, orderedAt: "2026-10-10T08:06:00Z" }] };
  assert.deepEqual(subscriptionsToLearners([free]), []);
  const coupon = { id: "c", customer: { _id: "c1", email: "coupon@example.com" }, status: "active", mangoes: [{ title: "December Hackathon" }], orders: [{ amount: 0, orderedAt: "2026-12-07T05:55:38Z", status: "completed", coupon: "X" }] };
  assert.equal(subscriptionsToLearners([coupon])[0].paymentDate, "2026-12-07");
  const gone = { id: "g", customer: { _id: "g1", email: "gone@example.com" }, status: "revoked", mangoes: [{ title: "Silver Membership" }], subscribedAt: "2026-09-01T00:00:00Z" };
  assert.equal(subscriptionsToLearners([gone, { ...free, customer: gone.customer }])[0].refunded, true);
  assert.equal(subscriptionsToLearners([gone, { ...coupon, customer: gone.customer }])[0].refunded, false, "another paid product still active");
});

test("full sync decides refunds per person across pages; the recent window never turns paid into refunded", async () => {
  const person = { _id: "split1", name: "Split Example", email: "split@example.com" };
  const active = { id: "sa", customer: person, status: "active", mangoes: [{ title: "Silver Membership" }], orders: [{ amount: 4999, orderedAt: "2025-09-16T05:00:00Z" }] };
  const revoked = { id: "sr", customer: person, status: "revoked", mangoes: [{ title: "Silver Monthly" }], orders: [{ amount: 999, orderedAt: "2026-02-01T05:00:00Z" }] };
  const filler = n => subscribers(`fill${n}`, 99);
  const pages = { 1: [active, ...filler(1)], 2: [revoked] };
  const { fn } = fakeFetch(c => json({ result: { data: pages[c.body.page] || [] } }));
  await syncSubscribers({ full: true, apiKey: "fake-key", host: "fake.example.com", fetchImpl: fn });
  assert.equal((await q1(`SELECT status, payment_date::text AS d FROM learners WHERE email = 'split@example.com'`)).status, "paid", "Silver still active on another page");
  assert.equal((await q1(`SELECT payment_date::text AS d FROM learners WHERE email = 'split@example.com'`)).d, "2025-09-16");
  // The recent window sees only the revoked row: the person stays paid until the full refresh says otherwise
  const { fn: fn2 } = fakeFetch(() => json({ result: { data: [revoked] } }));
  await syncSubscribers({ apiKey: "fake-key", host: "fake.example.com", fetchImpl: fn2 });
  assert.equal((await q1(`SELECT status FROM learners WHERE email = 'split@example.com'`)).status, "paid");
});

test("a full refresh split into pieces (Vercel 5-minute limit) never turns paid into refunded; a whole run does", async () => {
  const person = { _id: "pc1", email: "pieces@example.com" };
  const gone = { id: "pc", customer: person, status: "revoked", mangoes: [{ title: "Silver Membership" }], orders: [{ amount: 4999, orderedAt: "2025-01-01T00:00:00Z" }] };
  await syncSubscribers({ full: true, apiKey: "fake-key", host: "fake.example.com", fetchImpl: fakeFetch(() => json({ result: { data: [] } })).fn }); // no-op
  await q(`INSERT INTO learners (source_key, name, email, status) VALUES ('email:pieces@example.com', 'Pieces', 'pieces@example.com', 'paid') ON CONFLICT DO NOTHING`);
  const pages = { 2: [gone] };
  // A later piece (resumed at page 2): sees only the revoked row -> stays paid
  await syncSubscribers({ full: true, startPage: 2, apiKey: "fake-key", host: "fake.example.com", fetchImpl: fakeFetch(c => json({ result: { data: pages[c.body.page] || [] } })).fn });
  assert.equal((await q1(`SELECT status FROM learners WHERE email = 'pieces@example.com'`)).status, "paid");
  // A piece stopped by the deadline: also never refunds
  const many = { 1: [gone, ...subscribers("pcf", 99)], 2: subscribers("pcg", 100) };
  const out = await syncSubscribers({ full: true, deadline: 0, apiKey: "fake-key", host: "fake.example.com", fetchImpl: fakeFetch(c => json({ result: { data: many[c.body.page] || [] } })).fn });
  assert.equal(out.done, false);
  assert.equal((await q1(`SELECT status FROM learners WHERE email = 'pieces@example.com'`)).status, "paid");
  // The whole run from page 1 to the end decides: every paid product revoked -> refunded
  await syncSubscribers({ full: true, apiKey: "fake-key", host: "fake.example.com", fetchImpl: fakeFetch(c => json({ result: { data: c.body.page === 1 ? [gone] : [] } })).fn });
  assert.equal((await q1(`SELECT status FROM learners WHERE email = 'pieces@example.com'`)).status, "refunded");
});
