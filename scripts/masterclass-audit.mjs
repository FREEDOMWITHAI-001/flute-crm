// READ-ONLY. Masterclass audit (Sai 19 Dec: "make sure every number we are showing is correct and audit that").
// 1. Recounts every masterclass from the RAW rows (mc_registrants, mc_participants, learners, mc_sales) with its own
//    simple code - not the app's: one person = same email or same phone; came = any time in the room; the 45-minute
//    mark = the fixed class start + 45; paid = Silver (amount > 0, not refunded) on the class day or within 7 days;
//    already = bought before the class day. Then compares with the saved numbers the page shows (mc_report).
// 2. Checks the sums that must always hold (came + missed = registered, the groups add up, sources add up, each
//    saved list has as many people as its number).
// 3. The "Next" registrations and the "buyers tied" line.
//   node --env-file=.env scripts/masterclass-audit.mjs            (live: DATABASE_URL)
//   PGLITE_DIR=data/pg-copy node scripts/masterclass-audit.mjs    (laptop copy)
import { initDb, q } from "../server/db.js";
// only the cleaning of an email / phone is shared with the app (gmial.com -> gmail.com, +91 / 0 prefixes)
import { fixEmailTypos, phoneKey } from "../server/match.js";

await initDb({ readOnly: true });
let pass = 0, fail = 0;
const fails = [];
function check(name, ok, detail = "") {
  if (ok) pass++; else { fail++; fails.push(`${name}  ${detail}`); }
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  ${detail}` : ""}`);
}
const eq = (name, raw, shown) => check(name, raw === shown, `raw ${raw} · page ${shown}`);

// ---------- raw rows
const em = s => fixEmailTypos(s) || "";
const ph = s => phoneKey(s) || "";
const ist = d => new Date(+new Date(d) + 330 * 60000).toISOString().slice(0, 10);
const addDays = (day, n) => new Date(Date.parse(day + "T00:00:00Z") + n * 864e5).toISOString().slice(0, 10);
const webinars = await q(`SELECT uuid, webinar_id, topic, host_email, start_time FROM mc_webinars ORDER BY start_time`);
const regs = await q(`SELECT webinar_id, name, email, phone FROM mc_registrants`);
const parts = await q(`SELECT uuid, name, email, join_time, leave_time FROM mc_participants`);
// Buyers, written here in SQL (23 Dec, with the 21 + 22 Dec rules): a Silver purchase = a TagMango learner, not refunded, whose
// product says Silver (or has no product name), or a sales-sheet row with an amount. A sales-sheet row of Rs 0 that is not paid
// on Razorpay / Direct and whose coupon is not a one-off code (8-4-4-4-12) is a real free coupon: a TagMango Silver within 3 days
// of it (same email or phone) was given free - not a purchase, but that person owns Silver ("already" at later masterclasses).
const UUID = "^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$";
const free = await q(`SELECT email, phone, paid_on FROM mc_sales WHERE coalesce(amount, 0) <= 0 AND paid_on IS NOT NULL
  AND coalesce(paid_via, '') !~* '(razorpay|direct)' AND coalesce(trim(coupon), '') !~* '${UUID}'`);
const silverAll = await q(`SELECT email, phone, product, payment_date, to_char(payment_date, 'YYYY-MM-DD') AS day FROM learners
  WHERE coalesce(status, '') <> 'refunded' AND payment_date IS NOT NULL AND (coalesce(product, '') = '' OR product ~* 'silver')`);
// 29 Dec (Ganesh's fix): TagMango keeps one date per person, their first purchase of anything. When the learner's products
// hold something sold on its own besides Silver (a flute, Diamond ...), their Silver rows in the sales sheet give the dates
// instead (free-coupon rows = owned, the rest = bought); with no sheet row the TagMango date stays.
const keysOf = r => [em(r.email) && "e:" + em(r.email), ph(r.phone) && "p:" + ph(r.phone)].filter(Boolean);
const holdsOther = p => String(p || "").split(" · ").some(t => t.trim() && !/silver|upto ffc|hackathon|6 stages|introduction to flute masterclass/i.test(t));
const sheetAll = await q(`SELECT email, phone, to_char(paid_on, 'YYYY-MM-DD') AS day, coalesce(amount, 0)::float AS amount, coalesce(paid_via, '') AS via, coalesce(trim(coupon), '') AS coupon FROM mc_sales WHERE paid_on IS NOT NULL`);
const sheetBy = new Map(); for (const s of sheetAll) for (const k of keysOf(s)) (sheetBy.get(k) || sheetBy.set(k, []).get(k)).push(s);
const sheetOf = l => [...new Set(keysOf(l).flatMap(k => sheetBy.get(k) || []))];
const useSheet = l => holdsOther(l.product) && sheetOf(l).length > 0;
const freeRow = s => s.amount <= 0 && !/(razorpay|direct)/i.test(s.via) && !new RegExp(UUID, "i").test(s.coupon);
const silver = silverAll.filter(l => !useSheet(l));
const freeKeys = new Map();
for (const f of free) for (const k of [em(f.email) && "e:" + em(f.email), ph(f.phone) && "p:" + ph(f.phone)].filter(Boolean)) (freeKeys.get(k) || freeKeys.set(k, []).get(k)).push(+new Date(f.paid_on));
const isFree = l => [em(l.email) && "e:" + em(l.email), ph(l.phone) && "p:" + ph(l.phone)].filter(Boolean)
  .some(k => (freeKeys.get(k) || []).some(t => Math.abs(t - +new Date(l.payment_date)) <= 3 * 864e5));
const sheetPeople = silverAll.filter(useSheet);
const owns = [...silver.filter(isFree), ...sheetPeople.flatMap(l => sheetOf(l).filter(freeRow).map(s => ({ ...l, day: s.day })))];
const buys = [
  ...silver.filter(l => !isFree(l)),
  ...sheetPeople.flatMap(l => sheetOf(l).filter(s => !freeRow(s) && s.amount <= 0).map(s => ({ ...l, day: s.day }))), // Rs 0 paid on Razorpay / Direct = bought
  ...(await q(`SELECT email, phone, to_char(paid_on, 'YYYY-MM-DD') AS day FROM mc_sales WHERE amount > 0 AND paid_on IS NOT NULL`))
];
// one masterclass at a time (all the saved people lists in one answer drop the live connection)
const saved = new Map();
for (const { key } of await q(`SELECT key FROM mc_report WHERE key <> '_meta' ORDER BY key`)) {
  const r = (await q(`SELECT row, people FROM mc_report WHERE key = $1`, [key]))[0];
  saved.set(key, { row: typeof r.row === "string" ? JSON.parse(r.row) : r.row, people: typeof r.people === "string" ? JSON.parse(r.people) : r.people });
}
const meta = (await q(`SELECT row FROM mc_report WHERE key = '_meta'`))[0];
console.log(`saved numbers built ${meta ? (typeof meta.row === "string" ? JSON.parse(meta.row) : meta.row).builtAt : "never"} · ${saved.size} masterclasses\n`);

const buyBy = new Map(); // "e:x" / "p:x" -> [days]
for (const b of buys) for (const k of [em(b.email) && "e:" + em(b.email), ph(b.phone) && "p:" + ph(b.phone)]) if (k) (buyBy.get(k) || buyBy.set(k, []).get(k)).push(b.day);
const ownBy = new Map(); // free Silver owners: "e:x" / "p:x" -> [days]
for (const b of owns) for (const k of [em(b.email) && "e:" + em(b.email), ph(b.phone) && "p:" + ph(b.phone)]) if (k) (ownBy.get(k) || ownBy.set(k, []).get(k)).push(b.day);

// which masterclass a webinar is (by its name, as the hosts name them), and the class start in India time
function kindOf(topic) {
  const t = String(topic || "");
  if (/3 principles to play/i.test(t)) return { kind: "intl", hhmm: "20:30" };
  const m = /flute masterclass with harsh dave/i.test(t) && t.match(/(\d{1,2})(?::(\d{2}))?\s*(am|pm)\s*$/i);
  if (!m) return null;
  const h = (Number(m[1]) % 12) + (/pm/i.test(m[3]) ? 12 : 0);
  return { kind: h >= 17 ? "repeat" : "india", hhmm: `${String(h).padStart(2, "0")}:${m[2] || "00"}` };
}
const groups = new Map(); // key -> { webinarIds, uuids, start }
const regSeen = new Set();
for (const w of webinars) {
  const k = kindOf(w.topic); if (!k) continue;
  const day = ist(w.start_time);
  let start = new Date(`${day}T${k.hhmm}:00+05:30`);
  const gapMs = Math.abs(start - new Date(w.start_time));
  if (gapMs > 90 * 60000) start = new Date(w.start_time); // a one-off slot
  else if (gapMs > 30 * 60000) start = new Date(new Date(w.start_time).getTime() + 15 * 60000); // a moved slot (26 Dec Intl): Zoom opened = doors, class 15 min later
  const key = `${k.kind}:${ist(start)}`;
  const g = groups.get(key) || groups.set(key, { ids: [], uuids: [], start, hosts: new Set(), runStart: new Map() }).get(key);
  g.runStart.set(w.uuid, start); // each Zoom run has its own 45-minute mark (15 Nov ran 11 am and 1 pm)
  if (!regSeen.has(w.webinar_id)) { g.ids.push(w.webinar_id); regSeen.add(w.webinar_id); }
  g.uuids.push(w.uuid); g.start = g.start < start ? g.start : start;
  if (w.host_email) g.hosts.add(em(w.host_email));
}
const allHosts = new Set([...groups.values()].flatMap(g => [...g.hosts]));
const regByW = new Map(), partByU = new Map();
for (const r of regs) (regByW.get(r.webinar_id) || regByW.set(r.webinar_id, []).get(r.webinar_id)).push(r);
for (const p of parts) (partByU.get(p.uuid) || partByU.set(p.uuid, []).get(p.uuid)).push(p);

/** One masterclass from raw rows: people merged by email or phone (simple union), their time, group, purchase. */
function recount(key) {
  const g = groups.get(key), day = key.split(":")[1];
  const RANK = { stayed: 3, late: 2, left: 1 };
  const par = new Map(); const find = x => { while (par.get(x) !== x) x = par.get(x); return x; };
  const link = ks => { for (const k of ks) if (!par.has(k)) par.set(k, k); for (const k of ks.slice(1)) { const a = find(ks[0]), b = find(k); if (a !== b) par.set(b, a); } };
  const recs = [];
  g.ids.flatMap(id => regByW.get(id) || []).forEach((r, i) => recs.push({ ks: [em(r.email) && "e:" + em(r.email), ph(r.phone) && "p:" + ph(r.phone)].filter(Boolean).concat([]).length ? [em(r.email) && "e:" + em(r.email), ph(r.phone) && "p:" + ph(r.phone)].filter(Boolean) : [`r${i}`], reg: true }));
  g.uuids.flatMap(u => (partByU.get(u) || []).map(p => ({ ...p, run: u }))).forEach((p, i) => {
    const e = em(p.email); if (allHosts.has(e) || /@zoom\.us$/.test(e)) return;
    // note-taker bots (23 Dec): a Zoom name with "Notetaker", "Otter.ai", "Fireflies.ai"... is not the person
    if (/notetaker|note taker|otter\.ai|fireflies\.ai|read\.ai|tl;dv|fathom|meetgeek|circleback|bluedot/i.test(p.name || "")) return;
    recs.push({ ks: e ? ["e:" + e] : [`n:${String(p.name || "").trim().toLowerCase()}:${i}`], reg: false, iv: [+new Date(p.join_time), +new Date(p.leave_time), p.run] });
  });
  for (const r of recs) link(r.ks);
  const ppl = new Map();
  for (const r of recs) { const root = find(r.ks[0]); const p = ppl.get(root) || ppl.set(root, { keys: new Set(), reg: false, iv: [] }).get(root); r.ks.forEach(k => p.keys.add(k)); if (r.reg) p.reg = true; if (r.iv && r.iv[1] > r.iv[0]) p.iv.push(r.iv); }
  const out = [];
  for (const p of ppl.values()) {
    const merge = xs => { const m = []; for (const [s, e] of [...xs].sort((a, b) => a[0] - b[0])) { const l = m[m.length - 1]; if (l && s <= l[1]) l[1] = Math.max(l[1], e); else m.push([s, e]); } return m; };
    const m = merge(p.iv);
    const came = m.length > 0;
    // best place by the clock over the Zoom runs, each with its own start
    const runs = [...new Set(p.iv.map(x => x[2]))].map(u => {
      // Sai 19 Dec: late = first came after the 45-minute mark; stayed = 45+ minutes in the room after the class started;
      // left = less. The pitch: in the room at start + 65, a Zoom drop of up to 10 minutes still counts as in the room
      const raw = merge(p.iv.filter(x => x[2] === u)), iv = []; for (const [s, e] of raw) { const l = iv[iv.length - 1]; if (l && s - l[1] <= 10 * 60000) l[1] = Math.max(l[1], e); else iv.push([s, e]); }
      const st = +g.runStart.get(u), cut = st + 45 * 60000, pitch = st + 65 * 60000;
      const after = raw.reduce((t, [s, e]) => t + Math.max(0, e - Math.max(s, st)), 0) / 60000;
      return { mins: Math.round(after), clock: raw[0][0] >= cut ? "late" : Math.round(after) >= 45 ? "stayed" : "left", before: !iv.some(([s, e]) => s <= pitch && e > pitch) && iv[0][0] < pitch };
    }).sort((a, b) => RANK[b.clock] - RANK[a.clock]);
    if (!came && !p.reg) continue;
    const days = [...p.keys].flatMap(k => buyBy.get(k) || []);
    let paid = days.some(d => d < day) ? "already" : days.some(d => d >= day && d <= addDays(day, 7)) ? "paid" : "none";
    if (paid === "none" && [...p.keys].some(k => (ownBy.get(k) || []).some(d => d < day))) paid = "already"; // got Silver free before

    const clock = !came ? "missed" : runs[0].clock;
    out.push({ keys: [...p.keys], reg: p.reg, came, clock, paid, minutes: runs.reduce((a, r) => a + r.mins, 0), // each run from its own start
      beforePitch: came && runs[0].before });
  }
  return out;
}

const keys = [...saved.keys()].filter(k => groups.has(k)).sort();
check("every saved masterclass is a masterclass in the raw Zoom rows", keys.length === saved.size, `${saved.size - keys.length} unknown`);
const rawByKey = new Map(keys.map(k => [k, recount(k)]));
const cameKeys = new Map(); // key -> Set of people keys who came (for the 8 pm and later-week checks)
for (const [k, ps] of rawByKey) cameKeys.set(k, new Set(ps.filter(p => p.came).flatMap(p => p.keys)));

for (const key of keys) {
  const { row, people } = saved.get(key), ps = rawByKey.get(key);
  const c = f => ps.filter(f).length, nc = p => p.paid !== "already";
  console.log(`\n-- ${key}`);
  if (process.env.AUDIT_WHO === key) { // AUDIT_WHO=<key>: print each person whose bought / already state differs from the page
    for (const p of ps) { const s = people.find(x => (x.ids || []).some(i => p.keys.includes(i))); if (s && (s.paid || "none") !== p.paid) console.log(`   WHO ${p.keys.join(" ")} raw ${p.paid} · page ${s.paid || "none"}`); }
  }
  // 1. raw recount vs the page
  eq(`${key} registered`, c(p => p.reg), row.registered);
  eq(`${key} came`, c(p => p.came), row.joined);
  eq(`${key} missed (all)`, c(p => p.reg && !p.came), row.missed);
  eq(`${key} registered, not yet customers (big number)`, c(p => p.reg && nc(p)), row.ncRegistered);
  eq(`${key} came, not yet customers (big number)`, c(p => p.came && nc(p)), row.ncJoined);
  eq(`${key} already customers`, c(p => p.paid === "already"), row.already);
  eq(`${key} bought Silver`, c(p => p.paid === "paid"), row.paid);
  // India: missed 11 am but came at the 8 pm Retarget the same day = its own group, not missed (Sai 19 Dec)
  const rt8 = key.startsWith("india:") ? cameKeys.get(`repeat:${key.slice(6)}`) || new Set() : new Set();
  const at8 = p => p.reg && !p.came && p.keys.some(k => rt8.has(k));
  for (const [seg, f] of [["missed", p => p.reg && !p.came && !at8(p)], ["came8pm", at8], ["left_unpaid", p => p.clock === "left" && p.paid === "none"], ["left_paid", p => p.clock === "left" && p.paid === "paid"],
    ["stayed_unpaid", p => p.clock === "stayed" && p.paid === "none"], ["stayed_paid", p => p.clock === "stayed" && p.paid === "paid"],
    ["late_unpaid", p => p.clock === "late" && p.paid === "none"], ["late_paid", p => p.clock === "late" && p.paid === "paid"]])
    eq(`${key} group ${seg}`, c(p => nc(p) && f(p)), row.segments[seg] || 0);
  const nj = ps.filter(p => p.came); // Sessions' "avg min each" = everyone who came (total minutes / people who joined)
  check(`${key} avg min each (±1)`, Math.abs(Math.round(nj.reduce((a, p) => a + p.minutes, 0) / (nj.length || 1)) - row.avgMin) <= 1, `raw ${Math.round(nj.reduce((a, p) => a + p.minutes, 0) / (nj.length || 1))} · page ${row.avgMin}`);
  eq(`${key} left before the pitch, did not buy`, c(p => p.beforePitch && p.paid === "none"), row.leftBeforePitch);
  if (key.startsWith("india:")) {
    const rt = cameKeys.get(`repeat:${key.slice(6)}`) || new Set();
    eq(`${key} missed 11 am, came at 8 pm`, c(p => p.reg && !p.came && p.keys.some(k => rt.has(k))), row.missedCameLater);
  }
  // later week: missed (not at 8 pm the same day), came to any masterclass on a later day; not yet customers
  const day = key.split(":")[1], rtSame = key.startsWith("india:") ? cameKeys.get(`repeat:${day}`) || new Set() : new Set();
  const laterKeys = new Set([...cameKeys].filter(([k]) => k.split(":")[1] > day).flatMap(([, s]) => [...s]));
  eq(`${key} missed, came in a later week`, c(p => p.reg && !p.came && nc(p) && !p.keys.some(k => rtSame.has(k)) && p.keys.some(k => laterKeys.has(k))), row.missedCameAfter);

  // 2. sums that must hold
  const segSum = Object.values(row.segments).reduce((a, b) => a + b, 0);
  check(`${key} came + missed = registered + walk-ins`, row.joined + row.missed === people.length - people.filter(p => !p.registered && !p.joined).length, `${row.joined} + ${row.missed} vs ${people.length} people`);
  check(`${key} 7 groups + already customers = everyone`, segSum + row.already === people.length, `${segSum} + ${row.already} vs ${people.length}`);
  check(`${key} each saved list = its number`, Object.entries(row.segments).every(([s, n]) => people.filter(p => p.segment === s).length === n));
  if (row.bySrc) for (const k of ["registered", "joined", "paid", "ncRegistered"]) {
    const s = Object.values(row.bySrc).reduce((a, x) => a + (x[k] || 0), 0);
    check(`${key} sources add up: ${k}`, s === row[k], `sources ${s} · total ${row[k]}`);
  }
  const bySource = Object.values((row.by || {}).source || {}).reduce((a, x) => a + (x.registered || 0), 0);
  if (row.by && row.by.source) check(`${key} 'where they came from' adds up to registered (not yet customers)`, bySource === row.ncRegistered || bySource === row.registered, `${bySource} vs ${row.ncRegistered}/${row.registered}`);
  const minsShown = people.filter(p => p.joined && (p.minutes == null)).length;
  check(`${key} everyone who came has minutes`, minsShown === 0, `${minsShown} without`);
  if (key.startsWith("india:")) check(`${key} everyone 'came at 8 pm' has 8 pm minutes`, people.filter(p => p.cameLater && p.laterMin == null).length === 0);
}

// 3a. Next: registered so far (Zoom's own count when read) vs the registrant rows we hold
console.log("\n-- Next masterclasses");
for (const u of await q(`SELECT u.webinar_id, u.kind, u.start_time, u.registrants, (SELECT count(*) FROM mc_registrants r WHERE r.webinar_id = u.webinar_id) AS rows FROM mc_upcoming u WHERE u.start_time > now() - interval '6 hours' ORDER BY u.start_time`))
  check(`next ${u.kind} ${ist(u.start_time)} registered so far = registrant rows`, Number(u.rows) === Number(u.registrants), `Zoom says ${u.registrants} · rows ${u.rows}`);

// 3b. buyers tied (last 30 days window like the page): a buyer is tied when the same email/phone came to a masterclass on or before the purchase
console.log("\n-- Buyers tied (21 Nov - 20 Dec)");
const sales = await q(`SELECT email, phone, to_char(paid_on, 'YYYY-MM-DD') AS day FROM mc_sales WHERE amount > 0 AND paid_on BETWEEN '2026-11-21' AND '2026-12-20'`);
const firstCame = new Map();
for (const [k, ps] of rawByKey) for (const p of ps) if (p.came) for (const x of p.keys) { const d = k.split(":")[1]; if (!firstCame.has(x) || d < firstCame.get(x)) firstCame.set(x, d); }
const buyer = new Map();
for (const s of sales) { const ks = [em(s.email) && "e:" + em(s.email), ph(s.phone) && "p:" + ph(s.phone)].filter(Boolean); const id = ks[0] || Math.random(); const b = buyer.get(id) || buyer.set(id, { ks: new Set(), day: s.day }).get(id); ks.forEach(k => b.ks.add(k)); if (s.day < b.day) b.day = s.day; }
const tied = [...buyer.values()].filter(b => [...b.ks].some(k => firstCame.has(k) && firstCame.get(k) <= b.day)).length;
console.log(`raw: ${tied} of ${buyer.size} buyers tied (page compares with its own count; small gaps = email typo fixes)`);

console.log(`\n${pass} passed, ${fail} failed`);
if (fails.length) console.log("\nFAILED:\n" + fails.join("\n"));
process.exit(0);
