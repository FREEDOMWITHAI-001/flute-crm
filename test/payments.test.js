// Payment gateways + ROAS (Sai 22 Dec: "connect the payment platform so that we can showcase ROAS in the masterclass
// section"). A pretend Razorpay and Cashfree answer here: the real ones are never called. Razorpay is only asked with GET;
// Cashfree only with its reconciliation search (POST /pg/recon), never anything that creates or changes.
import { test } from "node:test";
import assert from "node:assert/strict";
import { initDb, q } from "../server/db.js";
import * as pay from "../server/payments.js";

await initDb({ url: "", dataDir: ":memory:" });

const rzpItems = [
  { id: "pay_1", status: "captured", amount: 699900, amount_refunded: 0, currency: "INR", email: "a@x.com", contact: "+919800000001", created_at: Date.parse("2026-12-13T08:00:00Z") / 1000, notes: { email: "a@x.com" }, description: "", order_id: "o1" },
  { id: "pay_2", status: "failed", amount: 699900, currency: "INR", email: "b@x.com", contact: "", created_at: Date.parse("2026-12-13T09:00:00Z") / 1000, notes: [] },
  { id: "pay_3", status: "captured", amount: 99900, amount_refunded: 0, currency: "INR", email: "c@x.com", contact: "", created_at: Date.parse("2026-12-14T09:00:00Z") / 1000, notes: { package: "christmas_tunes" }, description: "Christmas Tunes" },
  { id: "pay_4", status: "refunded", amount: 699900, amount_refunded: 699900, currency: "INR", email: "d@x.com", contact: "", created_at: Date.parse("2026-12-14T10:00:00Z") / 1000, notes: {} }
];
const calls = [];
const fakeFetch = async (url, opts) => {
  calls.push({ method: opts.method, host: url.host, path: url.pathname, body: opts.body ? JSON.parse(opts.body) : null });
  if (url.host === "api.razorpay.com" && url.pathname === "/v1/refunds") {
    // refunds are read on their own, dated by when the refund was made: a part refund of pay_1 and, weeks later, all of pay_p2
    return { status: 200, json: async () => ({ entity: "collection", items: [
      { id: "rfnd_1", payment_id: "pay_1", amount: 100000, status: "processed", created_at: Date.parse("2026-12-15T08:00:00Z") / 1000 },
      { id: "rfnd_2", payment_id: "pay_p2", amount: 699900, status: "processed", created_at: Date.parse("2026-12-19T08:00:00Z") / 1000 },
      { id: "rfnd_3", payment_id: "pay_1", amount: 500000, status: "failed", created_at: Date.parse("2026-12-16T08:00:00Z") / 1000 }] }) };
  }
  if (url.host === "api.razorpay.com") {
    const skip = Number(url.searchParams.get("skip")), count = Number(url.searchParams.get("count"));
    // 100 a page: pretend there are 102 by repeating the first 2 on page 2 under new ids
    const all = [...rzpItems, ...Array.from({ length: 98 }, (_, i) => ({ ...rzpItems[1], id: `pay_f${i}` })), { ...rzpItems[0], id: "pay_p2", email: "e@x.com", contact: "" }, { ...rzpItems[1], id: "pay_f99" }];
    return { status: 200, json: async () => ({ entity: "collection", count: Math.min(count, all.length - skip), items: all.slice(skip, skip + count) }) };
  }
  if (url.host === "api.cashfree.com") {
    const b = JSON.parse(opts.body);
    if (b.filters.start_date.startsWith("2026-12-01") && !b.pagination.cursor) return { status: 200, json: async () => ({ cursor: "c2", data: [
      { event_type: "PAYMENT", event_status: "SUCCESS", cf_payment_id: "cf1", event_amount: 6999, event_currency: "INR", customer_email: "f@x.com", customer_phone: "9800000006", event_time: "2026-12-13T12:00:00+05:30", order_id: "co1" },
      { event_type: "PAYMENT", event_status: "FAILED", cf_payment_id: "cf2", event_amount: 6999, event_currency: "INR", customer_email: "g@x.com", event_time: "2026-12-13T12:00:00+05:30" }] }) };
    if (b.pagination.cursor === "c2") return { status: 200, json: async () => ({ cursor: null, data: [
      { event_type: "PAYMENT", event_status: "SUCCESS", cf_payment_id: "cf3", event_amount: 6999, event_currency: "INR", customer_email: "h@x.com", customer_phone: "", event_time: "2026-12-14T12:00:00+05:30" },
      { event_type: "REFUND", event_status: "SUCCESS", cf_payment_id: "cf3", event_amount: 6999 },
      { event_type: "SETTLEMENT", event_status: "PAID", event_amount: 13998 }] }) };
    return { status: 200, json: async () => ({ cursor: null, data: [] }) };
  }
  throw new Error("unexpected call " + url);
};
const env = { RAZORPAY_KEY_ID: "rzp_test", RAZORPAY_KEY_SECRET: "s", CASHFREE_APP_ID: "cf", CASHFREE_SECRET_KEY: "s" };

test("RULE payments: no keys = not connected, nothing is called (Sai 22 Dec, keys env-gated)", async () => {
  assert.deepEqual(await pay.syncPayments({ env: {}, fetchImpl: () => { throw new Error("called"); } }), { configured: false });
  const st = await pay.paymentsStatus({});
  assert.deepEqual(st.map(g => [g.id, g.connected]), [["razorpay", false], ["cashfree", false]]);
});

test("RULE payments: Razorpay read with GET only, every page; Cashfree only its reconciliation search; captured kept, refunds marked", async () => {
  const r = await pay.syncPayments({ env, fetchImpl: fakeFetch, since: "2026-12-01", until: "2026-12-20" });
  assert.deepEqual(r.gateways.map(g => [g.gateway, g.read]), [["razorpay", 4], ["cashfree", 2]], "failed / created payments are not money");
  assert.ok(calls.filter(c => c.host === "api.razorpay.com").every(c => c.method === "GET"), "Razorpay: GET only");
  assert.equal(calls.filter(c => c.host === "api.razorpay.com" && c.path === "/v1/payments").length, 2, "the second page is read too");
  assert.equal(calls.filter(c => c.host === "api.razorpay.com" && c.path === "/v1/refunds").length, 1, "refunds read on their own (audit 22 Dec)");
  assert.ok(calls.filter(c => c.host === "api.cashfree.com").every(c => c.method === "POST" && c.path === "/pg/recon"), "Cashfree: only the reconciliation search");
  assert.ok(calls.filter(c => c.host === "api.cashfree.com").every(c => (Date.parse(c.body.filters.end_date) - Date.parse(c.body.filters.start_date)) / 864e5 < 31), "30 days a request at most");
  const rows = await q(`SELECT gateway, payment_id, amount::float, status, email, amount_refunded::float AS refunded FROM pay_payments ORDER BY gateway, payment_id`);
  assert.deepEqual(rows.map(x => [x.payment_id, x.amount, x.status, x.refunded]), [["cf1", 6999, "captured", 0], ["cf3", 6999, "refunded", 6999], ["pay_1", 6999, "captured", 1000], ["pay_3", 999, "captured", 0], ["pay_4", 6999, "refunded", 6999], ["pay_p2", 6999, "refunded", 6999]],
    "paise turned into rupees; a part refund lowers the money (failed refunds don't), a refund made later than the payments' re-read still ends pay_p2");
  assert.equal(pay.netAmount({ amount: 6999, amount_refunded: 1000 }), 5999);
  // reading again replaces (no doubles)
  await pay.syncPayments({ env, fetchImpl: fakeFetch, since: "2026-12-01", until: "2026-12-20" });
  assert.equal(Number((await q(`SELECT count(*)::int n FROM pay_payments`))[0].n), 6);
  // a refund read again is not counted twice
  assert.equal(Number((await q(`SELECT amount_refunded::float AS r FROM pay_payments WHERE payment_id = 'pay_1'`))[0].r), 1000);
  const st = await pay.paymentsStatus(env);
  assert.deepEqual(st.map(g => [g.id, g.connected, g.rows, g.syncedTo]), [["razorpay", true, 4, "2026-12-20"], ["cashfree", true, 2, "2026-12-20"]]);
});

test("RULE Silver on a gateway = Rs 6,999 / 4,999 / 7,999 or a package that says Silver (Rs 1,000+); other products never (22 Dec real data)", () => {
  const p = (amount, x = {}) => ({ status: "captured", currency: "INR", amount, description: "", notes: {}, ...x });
  assert.equal(pay.isSilverPayment(p(6999)), true);
  assert.equal(pay.isSilverPayment(p(6999, { description: "QRv2 Payment" })), true);
  assert.equal(pay.isSilverPayment(p(3499, { description: "Foundation", notes: { package: "silver" } })), true, "a Silver package at another price");
  assert.equal(pay.isSilverPayment(p(999, { description: "Christmas Tunes", notes: { package: "christmas_tunes" } })), false);
  assert.equal(pay.isSilverPayment(p(24999, { description: "All Levels Recording + Evaluations", notes: { package: "all_access" } })), false);
  assert.equal(pay.isSilverPayment(p(1, { description: "Silver", notes: { package: "foundation_access" } })), false, "a Rs 1 test");
  assert.equal(pay.isSilverPayment(p(100, { description: "Order payment" })), false, "a flute order");
  assert.equal(pay.isSilverPayment(p(6999, { status: "refunded" })), false, "refunded never counts");
  assert.equal(pay.isSilverPayment(p(2366, { currency: "USD" })), false);
});

test("RULE gateway vs sales sheet: a RAZOR / DIRECT Rs 0 row gets the payment's amount; a payment with no sheet row near it is a worklist only", () => {
  const sales = [
    { source_key: "s1", email: "A@x.com", phone: "", paid_on: "2026-12-14", amount: 0, currency: "INR", paid_via: "Razorpay" }, // RAZOR coupon
    { source_key: "s2", email: "b@x.com", phone: "", paid_on: "2026-12-13", amount: 6999, currency: "INR", paid_via: "TagMango" },
    { source_key: "s3", email: "", phone: "+91 98000 00003", paid_on: "2026-12-13", amount: 0, currency: "INR", paid_via: "Free coupon" },
    { source_key: "s4", email: "late@x.com", phone: "", paid_on: "2026-12-25", amount: 0, currency: "INR", paid_via: "Direct" },
    { source_key: "s5", email: "far@x.com", phone: "", paid_on: "2026-12-28", amount: 0, currency: "INR", paid_via: "Direct" }
  ];
  const g = (id, email, phone, at, amount = 6999) => ({ gateway: "razorpay", payment_id: id, email, phone, paid_at: at, amount, currency: "INR", status: "captured", description: "", notes: {} });
  const r = pay.matchPayments([
    g("p1", "a@x.com", "", "2026-12-13T08:00:00Z"), // fills s1 (1 day apart)
    g("p2", "b@x.com", "", "2026-12-13T08:00:00Z"), // checks s2 (has its own amount)
    g("p3", "", "9800000003", "2026-12-13T08:00:00Z"), // a free coupon row is not "paid outside TagMango": matched only
    g("p4", "late@x.com", "", "2026-12-13T08:00:00Z"), // its Rs 0 Direct row 12 days later: the second pass (up to 14 days) takes it, "sheet entry late"
    g("p5", "new@x.com", "", "2026-12-13T08:00:00Z"), // nowhere in the sheet
    g("p6", "a@x.com", "", "2026-12-13T09:00:00Z", 999), // not Silver: ignored
    g("p7", "far@x.com", "", "2026-12-13T08:00:00Z"), // its Rs 0 row 15 days later: too far, a worklist
    { ...g("p8", "disc@x.com", "", "2026-12-13T08:00:00Z", 3499), notes: { package: "silver" } } // Silver at an unusual price: counted, listed to confirm
  ], sales);
  assert.equal(r.silver, 7);
  assert.deepEqual([...r.fills.keys()].sort(), ["s1", "s4"]);
  assert.deepEqual([...r.late], ["s4"], "audit 22 Dec: 2 real payments had their Rs 0 Direct row 9 and 11 days later");
  assert.equal(r.matched, 4);
  assert.deepEqual(r.notInSheet.map(x => [x.payment_id, x.elsewhere]).sort(), [["p5", false], ["p7", true], ["p8", false]]);
  assert.deepEqual(r.unusual.map(x => [x.payment_id, x.amount, x.what]), [["p8", 3499, "silver"]]);
});

test("RULE ROAS money = the Bought Silver people only, each once; sheet amount first, else the gateway; no amount = counted apart, never guessed (Sai 22 Dec)", () => {
  const peopleByKey = new Map([
    ["india:2026-12-13", [
      { ids: ["e:a@x.com"], paid: "paid", source: "Facebook / Instagram ads" }, // sheet Rs 6,999
      { ids: ["e:r@x.com", "p:9800000002"], paid: "paid", source: "Organic" }, // RAZOR Rs 0 row + Razorpay 6,999
      { ids: ["e:t@x.com"], paid: "paid", source: "Facebook / Instagram ads" }, // TagMango only: no amount
      { ids: ["e:n@x.com"], paid: "none", source: "Organic" }, // did not buy
      { ids: ["e:old@x.com"], paid: "already", source: "Organic" }]], // bought before: never here
    ["repeat:2026-12-13", [{ ids: ["e:a@x.com"], paid: "paid", source: "Facebook / Instagram ads" }]], // same person at 8 pm: once
    ["intl:2026-12-12", [{ ids: ["e:u@x.com"], paid: "paid", source: "Facebook / Instagram ads" }]] // $299
  ]);
  const sales = [
    { source_key: "1", email: "a@x.com", phone: "", paid_on: "2026-12-13", amount: 6999, currency: "INR", paid_via: "TagMango" },
    { source_key: "1b", email: "a@x.com", phone: "", paid_on: "2026-12-30", amount: 6999, currency: "INR", paid_via: "TagMango" }, // after the 7 days
    { source_key: "2", email: "r@x.com", phone: "", paid_on: "2026-12-14", amount: 0, currency: "INR", paid_via: "Razorpay" },
    { source_key: "3", email: "u@x.com", phone: "", paid_on: "2026-12-13", amount: 299, currency: "USD", paid_via: "TagMango" },
    { source_key: "4", email: "n@x.com", phone: "", paid_on: "2026-12-14", amount: 0, currency: "INR", paid_via: "Free coupon" }
  ];
  const payments = [{ gateway: "razorpay", payment_id: "x", email: "", phone: "+919800000002", paid_at: "2026-12-14T05:00:00Z", amount: 6999, currency: "INR", status: "captured", description: "", notes: {} }];
  const m = pay.moneyOf({ keys: [...peopleByKey.keys()], peopleByKey, sales, payments });
  const five = ({ buyers, revenue, noAmount, extraPeople, extraRevenue }) => ({ buyers, revenue, noAmount, extraPeople, extraRevenue });
  assert.deepEqual(five(m.total), { buyers: 4, revenue: 6999 + 6999 + 299 * pay.USD_INR, noAmount: 1, extraPeople: 0, extraRevenue: 0 });
  assert.deepEqual(five(m.byMarket.india), { buyers: 3, revenue: 13998, noAmount: 1, extraPeople: 0, extraRevenue: 0 }, "India 11 am + its 8 pm Retarget together");
  // Sai 22 Dec: each buyer under the ads they came from, so all = meta + google + other to the rupee
  assert.deepEqual(Object.fromEntries(Object.entries(m.total.ch).map(([k, v]) => [k, [v.buyers, v.revenue]])), { meta: [3, 6999 + 25415], google: [0, 0], other: [1, 6999] });
  for (const k of ["buyers", "revenue", "noAmount"]) assert.equal(pay.AD_CHANNELS.reduce((a, c) => a + m.total.ch[c][k], 0), m.total[k], `${k} adds up`);
  assert.deepEqual(m.groups.map(g => [g.key, g.buyers, g.revenue]).sort(), [["india:2026-12-13", 3, 13998], ["intl:2026-12-12", 1, 25415]]);
  const fb = pay.moneyOf({ keys: [...peopleByKey.keys()], peopleByKey, sales, payments, src: "fb" });
  assert.deepEqual([fb.total.buyers, fb.total.revenue, fb.total.noAmount], [3, 6999 + 25415, 1], "Facebook / Instagram buyers only (the older fb = meta)");
  // a gateway refund lowers the money of the buyer it filled
  const part = pay.moneyOf({ keys: [...peopleByKey.keys()], peopleByKey, sales, payments: payments.map(p => ({ ...p, amount_refunded: 1999 })) });
  assert.equal(part.total.revenue, m.total.revenue - 1999);
  assert.equal(pay.toInr(10, "EUR"), 10 * pay.EUR_INR);
  assert.equal(pay.groupOf("repeat:2026-12-13"), "india:2026-12-13");
});

test("RULE ROAS: one sale counts for ONE masterclass, the latest the buyer was in before buying, so the rows add up to the total (Sai 23 Dec)", () => {
  // signed up for 6 Dec and 13 Dec, bought on 13 Dec: inside both 7-day windows, but one sale of Rs 6,999
  const peopleByKey = new Map([
    ["india:2026-12-06", [{ ids: ["e:a@x.com"], paid: "paid", source: "Facebook / Instagram ads" }, { ids: ["e:b@x.com"], paid: "paid", source: "Organic" }]],
    ["india:2026-12-13", [{ ids: ["e:a@x.com", "p:9800000001"], paid: "paid", source: "Facebook / Instagram ads" }]]
  ]);
  const sales = [
    { source_key: "1", email: "a@x.com", phone: "", paid_on: "2026-12-13", amount: 6999, currency: "INR", paid_via: "TagMango" },
    { source_key: "2", email: "b@x.com", phone: "", paid_on: "2026-12-08", amount: 6999, currency: "INR", paid_via: "TagMango" }
  ];
  const m = pay.moneyOf({ keys: [...peopleByKey.keys()], peopleByKey, sales, payments: [] });
  assert.deepEqual(m.groups.map(g => [g.key, g.buyers, g.revenue]).sort(), [["india:2026-12-06", 1, 6999], ["india:2026-12-13", 1, 6999]], "a@ counts on 13 Dec only");
  assert.equal(m.groups.reduce((s, g) => s + g.revenue, 0), m.total.revenue, "the rows add up to the total");
  assert.equal(m.groups.reduce((s, g) => s + g.buyers, 0), m.total.buyers);
  assert.equal(m.byMarket.india.revenue + m.byMarket.intl.revenue, m.total.revenue, "the markets add up to the total");
});

test("RULE ROAS: a person the sheet shows at Rs 0 (RAZOR) who is not in Bought is shown apart, not added to Bought's money", () => {
  const peopleByKey = new Map([["india:2026-12-13", [{ ids: ["e:z@x.com"], paid: "none", source: "Organic" }]]]);
  const sales = [{ source_key: "z", email: "z@x.com", phone: "", paid_on: "2026-12-15", amount: 0, currency: "INR", paid_via: "Razorpay" }];
  const payments = [{ gateway: "razorpay", payment_id: "zz", email: "z@x.com", phone: "", paid_at: "2026-12-15T05:00:00Z", amount: 6999, currency: "INR", status: "captured", description: "", notes: {} }];
  const m = pay.moneyOf({ keys: ["india:2026-12-13"], peopleByKey, sales, payments });
  assert.deepEqual([m.total.buyers, m.total.revenue, m.total.noAmount, m.total.extraPeople, m.total.extraRevenue], [0, 0, 0, 1, 6999]);
  // without the gateway payment the Rs 0 row is nothing
  assert.deepEqual(pay.moneyOf({ keys: ["india:2026-12-13"], peopleByKey, sales, payments: [] }).total.extraPeople, 0);
});

test("RULE ROAS report: Meta spend of each masterclass's window ÷ its Silver money; India and its 8 pm Retarget share the India ads", async () => {
  const { ensureMetaTables } = await import("../server/meta.js");
  await ensureMetaTables();
  await q(`INSERT INTO mc_meta_accounts (account_id, name, currency, market) VALUES ('act_i', 'Flutefingers', 'INR', 'india'), ('act_x', 'Flutefingers International', 'INR', 'intl')`);
  await q(`INSERT INTO mc_meta_daily (day, account_id, ad_id, spend) VALUES ('2026-12-07','act_i','a1',1000), ('2026-12-13','act_i','a1',1000), ('2026-12-06','act_i','a1',500),
    ('2026-12-12','act_x','x1',2000), ('2026-12-13','act_x','x1',9999)`);
  const person = (email, paid) => ({ name: "", email, ids: [`e:${email}`], paid, source: "Organic" });
  await q(`INSERT INTO mc_report (key, row, people, curve, built_at) VALUES ('india:2026-12-13', '{}', $1, '{}', now()), ('repeat:2026-12-13', '{}', $2, '{}', now()), ('intl:2026-12-12', '{}', $3, '{}', now())`,
    [JSON.stringify([person("pay1@x.com", "paid"), person("no@x.com", "none")]), JSON.stringify([person("pay2@x.com", "paid")]), JSON.stringify([person("i@x.com", "paid")])]);
  await q(`INSERT INTO mc_sales (source_key, sheet, email, paid_on, amount, currency, paid_via) VALUES ('r1','L1','pay1@x.com','2026-12-13',6999,'INR','TagMango'), ('r2','L1','pay2@x.com','2026-12-13',4999,'INR','TagMango'), ('r3','L1','i@x.com','2026-12-12',299,'USD','TagMango')`);
  const all = ["india:2026-12-06", "india:2026-12-13", "repeat:2026-12-13", "intl:2026-12-05", "intl:2026-12-12"];
  const r = await pay.roasReport(["india:2026-12-13", "repeat:2026-12-13", "intl:2026-12-12"], all);
  const g = Object.fromEntries(r.groups.map(x => [x.key, x]));
  assert.deepEqual([g["india:2026-12-13"].from, g["india:2026-12-13"].to, g["india:2026-12-13"].spend], ["2026-12-07", "2026-12-13", 2000], "the days after the previous India masterclass up to its own day");
  assert.equal(g["india:2026-12-13"].revenue, 11998);
  assert.equal(g["india:2026-12-13"].roas, 11998 / 2000, "not rounded on the server (audit 22 Dec: rounded twice showed 2.1545 as 2.1×)");
  assert.deepEqual([g["intl:2026-12-12"].spend, g["intl:2026-12-12"].revenue, g["intl:2026-12-12"].roas], [2000, 25415, 25415 / 2000], "International against its own account; $ at USD_INR");
  assert.deepEqual([r.total.spend, r.total.revenue, r.total.roas], [4000, 37413, 37413 / 4000]);
  assert.equal(r.total.googleMissing, 2, "no Google spend read: the page says so (Meta only), never silently");
  // the Masterclass box on "Retarget India 8 pm" alone: ROAS still takes 11 am + 8 pm together (audit 22 Dec: 0.3×)
  const rp = await pay.roasReport(["repeat:2026-12-13"], all);
  assert.deepEqual([rp.paired, rp.groups.length, rp.groups[0].revenue, rp.groups[0].roas], [true, 1, 11998, 11998 / 2000]);
  const ri = await pay.roasReport(["india:2026-12-13"], all);
  assert.deepEqual([ri.paired, ri.groups[0].buyers], [true, 2]);
  assert.equal(r.groups.length, 2, "the Retarget is not a masterclass of its own here");
  // a masterclass with no Meta spend read for its window: ROAS unknown, left out of the totals (never guessed)
  const r2 = await pay.roasReport(["india:2026-12-13", "repeat:2026-12-13", "intl:2026-12-12", "intl:2026-12-05"], all);
  assert.equal(r2.groups.find(x => x.key === "intl:2026-12-05").roas, null);
  assert.deepEqual([r2.total.spend, r2.total.revenue, r2.total.noSpend, r2.total.masterclasses], [4000, 37413, 1, 2]);
});

test("RULE the page: the Ads money line is on Overview for Admins; the Meta ads box stays hidden (Sai 21 Dec); Setup shows the gateways", async () => {
  const html = (await import("node:fs")).readFileSync(new URL("../public/index.html", import.meta.url), "utf8");
  assert.match(html, /const SHOW_META_ADS = false;/);
  assert.match(html, /\$\{isAdmin\(\) \? mcRoasHtml\(P\) : ""\}/);
  // Sai 22 Dec "it must make sense": the plain meaning big, ROAS small; three numbers; All · Meta · Google filter, no counts
  assert.match(html, /\$\{mcBack\(t\.roas\)\} back for every ₹1\$\{src === "all" \? " on ads" : ""\}<\/b><small>ROAS \$\{mcX\(t\.roas\)\}<\/small>/);
  assert.match(html, /ads cost more than the Silver sales/);
  assert.match(html, /row\("Spent on ads", mcRs\(t\.spend\)/);
  assert.match(html, /row\("Silver money came in", mcRs\(t\.revenue\)/);
  // 23 Dec (Sai "if we click on buyers do we get the list"): the Buyers box opens the people, each once
  // (Kundan review 1 Jan F09 / F30: the small line also says "same as Sources › Bought" and how many have an amount)
  assert.ok(html.includes('<span class="k-l">Buyers</span><b class="tabular">${fmtNum(t.buyers)}</b><small>') && /<span class="k-l">Buyers<\/span>[^\n]*tap for the list<\/small>/.test(html) && html.includes("onclick=\"${mcRoasBuyersGo("));
  assert.match(html, /const MC_ROAS_F = \[\["all", "All ads"\], \["meta", "Meta \(Facebook\/Instagram\)"\], \["google", "Google \(YouTube\)"\]\];/);
  assert.match(html, /Google spend not read — showing Meta only/);
  assert.match(html, /still selling \(7 days not over\)/);
  assert.match(html, /India 11 am \+ 8 pm together \(they share the ads\)/);
  assert.match(html, /counted once in the total/);
  // rounded once, on the page; two places since Kundan review 1 Jan F02 (1.5× here vs 1.49× on the Morning overview)
  assert.match(html, /const mcX = n => \(n == null \? "–" : `\$\{n\.toFixed\(2\)\}×`\);/, "rounded once, on the page");
  assert.match(html, /ROAS unknown: no ad spend has been read/);
  // the table: newest first, Type and Ad cost per buyer hidden on a phone; graph oldest → newest with a break-even line
  // 23 Dec (Sai "simple and clear"): spent, came in, profit / loss, buyers, Rs back per Rs 1
  // 23 Dec (Sai "this page should be more detailed"): ads ran, Meta, Google, spent, came in, sales minus ads, buyers, Rs per Rs 1, cost per buyer
  assert.ok(html.includes('<th>Date</th><th>Masterclass</th><th>Ads ran</th>${src === "all" ? `<th class="num">Meta</th><th class="num">Google</th>` : ""}<th class="num">Spent on ads</th><th class="num">Came in</th><th class="num">Sales minus ads</th><th class="num">Buyers</th><th class="num">₹ back per ₹1</th><th class="num">Ad cost per buyer</th>'));
  assert.match(html, /label: "break-even", data: gs\.map\(\(\) => 1\)/);
  assert.match(html, /const gs = mcRoasGroups\(a\)\.slice\(\)\.reverse\(\); \/\/ oldest → newest/);
  // the not-in-sheet list shows the gateway and payment ID; the unusual-price Silver is listed to confirm
  assert.match(html, /<th>Gateway<\/th><th>Payment ID<\/th>/);
  assert.match(html, /Silver at an unusual price \(counted; please confirm\)/);
  // 390 px: "Ads & ROAS" reads "ROAS" so the whole tab strip fits
  assert.match(html, /@media \(max-width: 480px\) \{ \.mc-tabs \.mc-tab-long \{ display: none; \}/);
  assert.match(html, /Google Ads spend \(sheet\)/);
  assert.match(html, /Not connected — add keys/);
  // Sai 22 Dec: its own tab, Admins only, no count on the label; the Overview card opens it; Sources keeps the old box hidden
  assert.match(html, /\["roas", "Ads money"\]\]\s*\.filter\(\(\[id\]\) => \(id !== "lists" && id !== "roas"\) \|\| isAdmin\(\)\)/); // one Masterclass tab row (Sai 29 Dec)
  assert.match(html, /onclick="mcTab\('roas'\)"/);
  // 23 Dec (Sai "why are you showing this"): the Razorpay / Cashfree check is under Settings > Data and sync; no Meta ads box on the tab
  assert.ok(html.includes('${isAdmin() ? mcPayCheckHtml() : ""}') && !html.includes("mcAdsHtml(P, true) + mcPayCheckHtml()"));
  assert.match(html, /sources: \(d, P\) => \(isAdmin\(\) \? mcAdsHtml\(P\) : ""\)/);
});
