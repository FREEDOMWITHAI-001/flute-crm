// Masterclass analytics (meeting 17 Dec: Harsh, Kundan, Priya, Sai; built 18 Dec on Sai's ok).
// Every free masterclass on Zoom: who registered, who came, how long they stayed, and who paid for Silver after it.
// READ-ONLY on Zoom. Rules (each has a test in test/business-rules.test.js):
//  - The class starts at a fixed time by type (India 11:00, Repeat 8 pm, International 8:30 pm IST), not when Zoom opened
//    the doors (Zoom's start moves between 10:45 and 11:00). The cutoff is start + 45 min (Sai 17 Dec: 45, not 60).
//  - One person = one row: several devices and rejoins merge; minutes are counted once (never the peak).
//  - Segments by the clock: Missed (registered, never came); Left before 45 min (came before the cutoff, gone by it);
//    Stayed 45+ min (in the class at the cutoff); Joined after 45 min (first came after it). The last two split paid / not.
//  - Paid = bought Silver on the masterclass day or up to 7 days after. Bought before = "Already a customer", kept out of
//    the segments. Refunded never counts. Matching is by email (typos fixed) and phone only: these are leads, most are
//    not customers, so a look-alike name must never turn a lead into a buyer.
import { q, db, insertMany } from "./db.js";
import { ZoomClient, loadZoomAccounts } from "./zoom.js";
import { normEmail, fixEmailTypos, phoneKey, normName } from "./match.js";
import { parseCsv } from "./tagmango.js";
import { istDate, istInstant, addDays } from "./time.js";
import { adsFor } from "./meta.js";
import { isSilverPayment } from "./payments.js";

export const CUTOFF_MIN = 45;
// The class timeline (Harsh, 17 Dec: "10:45 doors open, 11:00 my webinar starts, 11 to 12 I deliver, 12:05 I start
// pitching, around 12:10 payment collection starts"). The same recording runs at 8 pm and for International, so the
// same minutes after the start. Pointer 1 (19 Dec): "left before the pitch" next to "left before 45 min".
export const DOORS_MIN = 15, PITCH_MIN = 65, PAY_MIN = 70;
/** heard = in the room at the pitch minute; before = came, but not in the room at the pitch and came before it; after = first came after it. */
export function pitchState(intervals, start) {
  if (!intervals.length) return null;
  const at = +start + PITCH_MIN * 60_000;
  if (bridgeGaps(intervals).some(([a, z]) => a <= at && z > at)) return "heard";
  return intervals[0][0] >= at ? "after" : "before";
}
export const PAID_DAYS = 7;
// Harsh's groups, in his words (meeting 17 Dec). Kundan 19 Dec: "Attended < 45 min" is split like the others into
// did not pay / paid ("where are the people who left before 45 minutes and paid?")
export const SEGMENTS = [
  ["missed", "Missed"],
  // Sai 19 Dec: missed India 11 am but came to the 8 pm Retarget the same day = not missed, its own group
  ["came8pm", "Missed 11 am, came at 8 pm"],
  ["left_unpaid", "Attended < 45 min, did not pay"],
  ["left_paid", "Attended < 45 min, paid"],
  ["stayed_unpaid", "Attended 45+ min, did not pay"],
  ["stayed_paid", "Attended 45+ min, paid"],
  ["late_unpaid", "Joined late (after 45 min), did not pay"],
  ["late_paid", "Joined late (after 45 min), paid"]
];

/** Which masterclass a Zoom webinar is, from its name. null = not a masterclass (tests, hackathon sessions). */
export function classifyWebinar(topic) {
  const t = String(topic || "").trim();
  if (/flute masterclass with harsh dave/i.test(t)) {
    const m = t.match(/(\d{1,2})(?::(\d{2}))?\s*(am|pm)\s*$/i);
    if (!m) return null;
    const h = (Number(m[1]) % 12) + (/pm/i.test(m[3]) ? 12 : 0);
    return { kind: h >= 17 ? "repeat" : "india", startMin: h * 60 + Number(m[2] || 0) };
  }
  if (/3 principles to play/i.test(t)) return { kind: "intl", startMin: 20 * 60 + 30 };
  return null;
}

/**
 * When the class itself starts: the fixed time on the day Zoom ran it (India time). A run more than 90 minutes away
 * from that time was a one-off slot (3 Oct International at 3:30 pm): it starts when Zoom started.
 */
export function classStart(info, zoomStart) {
  const zs = new Date(zoomStart);
  if (!info || info.startMin == null) return zs;
  const day = istDate(zs);
  const hh = String(Math.floor(info.startMin / 60)).padStart(2, "0"), mm = String(info.startMin % 60).padStart(2, "0");
  const fixed = istInstant(day, `${hh}:${mm}`);
  const gap = Math.abs(fixed - zs);
  if (gap > 90 * 60_000) return zs;
  // Moved slot (26 Dec International: Zoom opened 13:45 UTC, not 14:45): Zoom's start is the doors, as on every
  // other Saturday (14:45 doors -> 15:00 class), so the class starts DOORS_MIN after Zoom opened.
  if (gap > 30 * 60_000) return new Date(zs.getTime() + DOORS_MIN * 60_000);
  return fixed;
}

/** Join/leave rows of one person → their time in the class, overlaps merged (two devices count once). */
export function mergeIntervals(rows) {
  const iv = rows
    .map(r => [Date.parse(r.join_time ?? r.join), Date.parse(r.leave_time ?? r.leave)])
    .filter(([s, e]) => Number.isFinite(s) && Number.isFinite(e) && e > s)
    .sort((a, b) => a[0] - b[0]);
  const out = [];
  for (const [s, e] of iv) {
    const last = out[out.length - 1];
    if (last && s <= last[1]) last[1] = Math.max(last[1], e);
    else out.push([s, e]);
  }
  return out;
}

export const minutesOf = intervals => Math.round(intervals.reduce((a, [s, e]) => a + (e - s), 0) / 60_000);

/**
 * Sai 19 Dec ("attended < 45 min, why 110 min?"): Zoom drops people for a minute or two and they come straight back;
 * a drop of up to GAP_MIN minutes counts as still in the class (for the 45-minute mark and the pitch). Minutes stay the
 * real time in the room.
 */
export const GAP_MIN = 10;
export function bridgeGaps(intervals, gapMin = GAP_MIN) {
  const out = [];
  for (const [s, e] of intervals) { const l = out[out.length - 1]; if (l && s - l[1] <= gapMin * 60_000) l[1] = Math.max(l[1], e); else out.push([s, e]); }
  return out;
}
/** Minutes in the room after the class started (the waiting before the start, doors at start - 15, not counted). */
export const classMinutes = (intervals, start) => Math.round(intervals.reduce((a, [s, e]) => a + Math.max(0, e - Math.max(s, +start)), 0) / 60_000);
/**
 * Where a person sits (Sai 19 Dec, "minutes after class start"): late = first came after the 45-minute mark; stayed =
 * came before it and was in the room 45+ minutes after the class started; left = came before it, under 45 minutes.
 */
export function clockSegment(intervals, cutoff, start = +cutoff - CUTOFF_MIN * 60_000) {
  if (!intervals.length) return "missed";
  if (intervals[0][0] >= +cutoff) return "late";
  return classMinutes(intervals, start) >= CUTOFF_MIN ? "stayed" : "left";
}

/** Paid state from Silver purchase dates ("YYYY-MM-DD"): already (before the class day) / paid (day … day+7) / none. */
export function paidState(dates, classDay) {
  const last = addDays(classDay, PAID_DAYS);
  if (dates.some(d => d < classDay)) return { state: "already", on: dates.filter(d => d < classDay).sort()[0] };
  const inWindow = dates.filter(d => d >= classDay && d <= last).sort();
  return inWindow.length ? { state: "paid", on: inWindow[0] } : { state: "none", on: null };
}

/** Silver on TagMango: "Flute Foundation - Silver", "… Silver 0211", "… International (Silver)". Flutes, Diamond and the
 *  free masterclass sign-up that TagMango also lists are not Silver (21 Dec audit). */
export const isSilverProduct = product => /silver/i.test(String(product || ""));
/** 2nd audit 22 Dec: the sales sheet writes a Cashfree payer as "Free coupon" Rs 0 with a one-off code like 153A7C21-…
 *  (33 of 33 India ones had a captured Cashfree Silver payment). So a Rs 0 row is paid outside TagMango when paid on
 *  Razorpay / Direct OR its coupon is such a one-off code; it is a real free coupon only otherwise (MAGICFAM, TECHNOFUNDA…). */
export const isOneOffCoupon = c => /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(String(c || "").trim());
export const paidOutsideRow = s => !(Number(s.amount) > 0) && (/razorpay|direct/i.test(String(s.paid_via || "")) || isOneOffCoupon(s.coupon));
export const freeCouponRow = s => !(Number(s.amount) > 0) && !paidOutsideRow(s);
/** Does this TagMango product list hold something sold on its own besides Silver (a flute, Diamond …)? What comes with
 *  Silver (FFC, the Hackathon, 6 Stages, the introduction) is not one. */
export const holdsOtherProduct = product => String(product || "").split(" · ").some(t => t.trim() && !/silver|upto ffc|hackathon|6 stages|introduction to flute masterclass/i.test(t));
/** Buyers index: email and phone → purchase dates. learners = CRM customers; sales = imported Lead Sheet sales. */
export function buildBuyerIndex(learners, sales = []) {
  const byEmail = new Map(), byPhone = new Map();
  const add = (map, k, d) => { if (k && d) { if (!map.has(k)) map.set(k, new Set()); map.get(k).add(d); } };
  // 22 Dec audit: a TagMango "Silver" learner whose sales-sheet row that week is a free coupon (Rs 0, not paid on Razorpay /
  // Direct) got Silver free - not a buyer (10 International people in the last 30 days were counted)
  // (2nd audit: a one-off coupon code = paid on Cashfree, not free; a free Silver still means they own it - "already" later)
  const freeE = new Map(), freeP = new Map(), ownE = new Map(), ownP = new Map();
  for (const s of sales) if (s.paid_via !== undefined && freeCouponRow(s)) { add(freeE, fixEmailTypos(s.email), s.paid_on); add(freeP, phoneKey(s.phone), s.paid_on); }
  const near3 = (set, d) => !!set && [...set].some(x => Math.abs(Date.parse(x) - Date.parse(d)) <= 3 * 864e5);
  // 29 Dec: TagMango gives one date per person, their first purchase of anything. A flute in November and Silver in December
  // looked like Silver since November, so a new buyer counted as "already a customer" (32-47 people per India class). When
  // the person also holds another product, the dates of their Silver rows in the sales sheet count instead (many buy the
  // flute only 1-3 days before Silver). No row in the sheet: the TagMango date stays.
  const rowsE = new Map(), rowsP = new Map();
  const addRow = (map, k, s) => { if (k && s.paid_on) { if (!map.has(k)) map.set(k, []); map.get(k).push(s); } };
  for (const s of sales) { addRow(rowsE, fixEmailTypos(s.email), s); addRow(rowsP, phoneKey(s.phone), s); }
  for (const l of learners) {
    if (l.status === "refunded") continue;
    if (l.product && !isSilverProduct(l.product)) continue; // a flute, Diamond or a free sign-up is not a Silver purchase (no product name: kept)
    const d = l.paymentDate || l.payment_date;
    // the sheet rows first when the person also holds another product (29 Dec audit: a flute bought on 25 Sep and Silver free on
    // 27 Sep was "owned since 25 Sep", the TagMango date, so "already a customer" at the 27 Sep class; the sheet says 27 Sep)
    const mine = d && holdsOtherProduct(l.product) ? [...(rowsE.get(fixEmailTypos(l.email)) || []), ...(rowsP.get(phoneKey(l.phone)) || [])] : [];
    if (!mine.length && d && (near3(freeE.get(fixEmailTypos(l.email)), d) || near3(freeP.get(phoneKey(l.phone)), d))) { add(ownE, fixEmailTypos(l.email), d); add(ownP, phoneKey(l.phone), d); continue; }
    if (mine.length) {
      for (const s of mine) {
        const free = freeCouponRow(s);
        add(free ? ownE : byEmail, fixEmailTypos(l.email), s.paid_on);
        add(free ? ownP : byPhone, phoneKey(l.phone), s.paid_on);
      }
      continue;
    }
    add(byEmail, fixEmailTypos(l.email), d);
    add(byPhone, phoneKey(l.phone), d);
  }
  for (const s of sales) {
    if (!(Number(s.amount) > 0)) continue; // ₹0 = a free coupon, not a sale
    add(byEmail, fixEmailTypos(s.email), s.paid_on);
    add(byPhone, phoneKey(s.phone), s.paid_on);
  }
  return { byEmail, byPhone, ownE, ownP };
}

/** How many different people are in a list of key sets ("e:a@x.in", "p:98…"): sets sharing any key are one person.
 *  A plain string (saved before 23 Dec) is a set of one key. */
export function countPeople(keySets) {
  const parent = new Map(), find = k => { while (parent.get(k) !== k) { parent.set(k, parent.get(parent.get(k))); k = parent.get(k); } return k; };
  for (const ks0 of keySets) { const ks = Array.isArray(ks0) ? ks0 : [ks0]; for (const k of ks) if (!parent.has(k)) parent.set(k, k); for (const k of ks.slice(1)) { const a = find(ks[0]), b = find(k); if (a !== b) parent.set(b, a); } }
  return new Set([...parent.keys()].map(find)).size;
}

/** A Zoom join row from a note-taker / recorder bot, by its display name (laptop data 23 Dec: 110 rows, 63 names, all
 *  "…'s Notetaker (Otter.ai)" or "Fireflies.ai Notetaker …"). Whole words only, so "Potter" or "Bottu" stay people. */
export const isNoteBot = name => /\b(notetaker|note[ -]taker|otter(\.ai)?|fireflies(\.ai)?|read\.ai|tl;?dv|fathom|meetgeek|bot|recorder|circleback|avoma|krisp|bluedot)\b/i.test(String(name || ""));

/** Registrants + join rows of one masterclass → one entry per person (same email or same phone = same person). */
export function groupPeople(registrants, participants, { skipEmails = new Set() } = {}) {
  const parent = new Map();
  const find = k => { while (parent.get(k) !== k) { parent.set(k, parent.get(parent.get(k))); k = parent.get(k); } return k; };
  const union = (a, b) => { parent.has(a) || parent.set(a, a); parent.has(b) || parent.set(b, b); const ra = find(a), rb = find(b); if (ra !== rb) parent.set(rb, ra); };
  const keysOf = (r, i, kind) => {
    const e = fixEmailTypos(r.email), p = phoneKey(r.phone);
    const ks = [];
    if (e) ks.push(`e:${e}`);
    if (p) ks.push(`p:${p}`);
    if (!ks.length) ks.push(`${kind}:${normName(r.name) || "unknown"}:${i}`);
    return ks;
  };
  const recs = [];
  registrants.forEach((r, i) => recs.push({ r, ks: keysOf(r, i, "r"), reg: true }));
  // Not people: the hosts, Zoom's own simulive "Presenter" logins (…@zoom.us) — audit 18 Dec — and note-taker bots
  // (Otter, Fireflies, Read.ai…; they join with the person's email, so their time is not that person's time)
  participants.forEach((r, i) => { const e = normEmail(r.email); if (!skipEmails.has(e) && !/@zoom\.us$/.test(e) && !isNoteBot(r.name)) recs.push({ r, ks: keysOf(r, i, "j"), reg: false }); });
  for (const { ks } of recs) { union(ks[0], ks[0]); for (const k of ks.slice(1)) union(ks[0], k); }
  const people = new Map();
  for (const { r, ks, reg } of recs) {
    const root = find(ks[0]);
    if (!people.has(root)) people.set(root, { name: "", emails: new Set(), phones: new Set(), registered: false, rows: [] });
    const p = people.get(root);
    if (reg) { p.registered = true; if (r.name) p.name = r.name; } else { p.rows.push(r); if (!p.name && r.name) p.name = r.name; }
    const e = fixEmailTypos(r.email), ph = phoneKey(r.phone);
    if (e) p.emails.add(e);
    if (ph) p.phones.add(ph);
    if (r.phone && !p.phone) p.phone = r.phone;
  }
  return [...people.values()];
}

/** The three masterclass types (Sai 18 Dec): India 11 am, Retarget India 8 pm (same Sunday, for people who missed), International. */
export const MARKETS = [["india", "India 11 am"], ["repeat", "Retarget India 8 pm"], ["intl", "International"]];
const CLOCK_RANK = { stayed: 3, late: 2, left: 1 };

/** Lead Sheet rows by email and phone, to say where a person came from (ad source). */
export function buildLeadIndex(leads) {
  const byEmail = new Map(), byPhone = new Map();
  const add = (map, k, l) => { if (k) { if (!map.has(k)) map.set(k, []); map.get(k).push(l); } };
  for (const l of leads) { add(byEmail, fixEmailTypos(l.email), l); add(byPhone, phoneKey(l.phone), l); }
  return { byEmail, byPhone };
}
/** "13December2026-FW" → "2026-12-13" */
export function tagDay(tag) {
  const m = String(tag || "").match(/^(\d{1,2})([A-Za-z]+)(\d{4})/);
  const mo = m && ["january", "february", "march", "april", "may", "june", "july", "august", "september", "october", "november", "december"].indexOf(m[2].toLowerCase());
  return m && mo >= 0 ? `${m[3]}-${String(mo + 1).padStart(2, "0")}-${m[1].padStart(2, "0")}` : null;
}
const words = v => String(v || "").trim().replace(/_/g, " ").replace(/\s+/g, " ").replace(/\b\w/g, c => c.toUpperCase());
/** The person's sign-up for this masterclass (its tag) or, failing that, their latest sign-up; its source in plain words. */
export const ZOOM_ONLY = "Zoom only (no sign-up form)";
export function sourceOf(p, day, leadIx, kind = "india") {
  const rows = new Set();
  for (const e of p.emails) for (const r of leadIx.byEmail.get(e) || []) rows.add(r);
  for (const ph of p.phones) for (const r of leadIx.byPhone.get(ph) || []) rows.add(r);
  // In none of the five sign-up sheets: they registered straight on Zoom (mostly the 8 pm Retarget) — audit 18 Dec
  if (!rows.size) return { source: ZOOM_ONLY, sourceDetail: null, platform: ZOOM_ONLY, placement: ZOOM_ONLY, sheet: "In no sheet", adId: null };
  const l = pickLead([...rows], day, kind);
  return {
    source: sourceGroup(l), sourceDetail: [l.lead_source, l.placement].filter(Boolean).join(" · ") || null,
    platform: words(l.platform) || "Not given", placement: words(l.placement) || "Not given", sheet: l.sheet, adId: l.ad_id || null
  };
}

/** People in the room each minute, from 15 min before the start (doors) to the last person leaving (max 3 h). */
export function roomCurve(people, start) {
  const from = +start - 15 * 60_000;
  const last = Math.min(Math.max(+start, ...people.flatMap(p => p.iv.map(x => x[1]))), +start + 180 * 60_000);
  const n = Math.max(0, Math.ceil((last - from) / 60_000));
  const diff = new Array(n + 2).fill(0);
  for (const p of people) for (const [s, e] of p.iv) {
    const a = Math.max(0, Math.ceil((s - from) / 60_000)), b = Math.min(n, Math.floor((e - from) / 60_000));
    if (b >= a) { diff[a]++; diff[b + 1]--; }
  }
  const out = [];
  let cur = 0;
  for (let i = 0; i <= n; i++) { cur += diff[i]; out.push(cur); }
  return { from: new Date(from).toISOString(), inRoom: out };
}

/**
 * One masterclass (one type, one day; two Zoom runs of the same type that day count as one) → counts and the people.
 * cameElsewhere: email/phone keys of people who came to the Retarget that evening (for India: "missed, came at 8 pm").
 */
export function dayReport(sessions, buyers, { skipEmails, leadIx = { byEmail: new Map(), byPhone: new Map() }, cameElsewhere = null, signups = null } = {}) {
  const ss = sessions.map((s, i) => {
    const info = classifyWebinar(s.w.topic) || { kind: s.w.kind, startMin: null };
    const start = classStart(info, s.w.start_time);
    return { ...s, i, kind: info.kind, start, cutoff: new Date(+start + CUTOFF_MIN * 60_000) };
  }).sort((a, b) => a.start - b.start);
  const main = ss[0];
  const day = istDate(main.start);
  const regs = ss.flatMap(s => s.regs || []);
  const parts = ss.flatMap(s => (s.parts || []).map(p => ({ ...p, _s: s.i })));
  const people = groupPeople(regs, parts, { skipEmails }).map(p => {
    // Each run with its own 45-minute mark; the best place by the clock counts
    const runs = ss.map(s => { const iv = mergeIntervals(p.rows.filter(r => r._s === s.i)); return { s, iv, clock: clockSegment(iv, s.cutoff, s.start) }; }).filter(x => x.iv.length);
    runs.sort((a, b) => CLOCK_RANK[b.clock] - CLOCK_RANK[a.clock]);
    const top = runs[0];
    const dates = new Set();
    for (const e of p.emails) for (const d of buyers.byEmail.get(e) || []) dates.add(d);
    for (const ph of p.phones) for (const d of buyers.byPhone.get(ph) || []) dates.add(d);
    let paid = paidState([...dates], day);
    // got Silver free before this class: they own it, so "already" (not a prospect again) - 2nd audit 22 Dec
    if (paid.state === "none" && buyers.ownE) { const own = [...[...p.emails].flatMap(e => [...(buyers.ownE.get(e) || [])]), ...[...p.phones].flatMap(ph => [...(buyers.ownP.get(ph) || [])])].filter(d => d < day).sort();
      if (own.length) paid = { state: "already", on: own[0] }; }
    const clock = top ? top.clock : "missed";
    if (clock === "missed" && !p.registered) return null;
    const keys = [...[...p.emails].map(e => `e:${e}`), ...[...p.phones].map(ph => `p:${ph}`)];
    const at8 = clock === "missed" && !!cameElsewhere && keys.some(k => cameElsewhere.has(k));
    const segment = paid.state === "already" ? "already"
      : clock === "missed" ? (at8 ? "came8pm" : "missed") : `${clock}_${paid.state === "paid" ? "paid" : "unpaid"}`;
    const iv = mergeIntervals(runs.flatMap(x => x.iv.map(([s, e]) => ({ join: new Date(s).toISOString(), leave: new Date(e).toISOString() }))));
    return {
      name: p.name, email: [...p.emails][0] || "", phone: p.phone || "", registered: p.registered,
      firstJoin: iv.length ? new Date(iv[0][0]).toISOString() : null,
      lastLeave: iv.length ? new Date(iv[iv.length - 1][1]).toISOString() : null,
      // minutes in the class after it started (Sai 19 Dec: the waiting before the start is not counted)
      // (a day with two runs, 15 Nov 11 am + 1 pm: each run's minutes from its own start, like its group)
      minutes: runs.reduce((a, x) => a + classMinutes(x.iv, x.s.start), 0), joined: iv.length > 0, clock, paid: paid.state, paidOn: paid.on, segment,
      pitch: top ? pitchState(top.iv, top.s.start) : null,
      cameLater: !iv.length && !!cameElsewhere && keys.some(k => cameElsewhere.has(k)),
      // Sai 19 Dec "came but minutes not showing": how long they stayed at the 8 pm (cameElsewhere: key -> minutes)
      laterMin: !iv.length && cameElsewhere instanceof Map ? (ms => ms.length ? Math.max(...ms) : null)(keys.map(k => cameElsewhere.get(k)).filter(v => v != null)) : null,
      nextReg: signups ? nextSignup(signups, keys, day, main.kind) : null,
      ...sourceOf(p, day, leadIx, main.kind), iv, keys
    };
  }).filter(Boolean);
  const joined = people.filter(p => p.joined);
  const seg = Object.fromEntries(SEGMENTS.map(([k]) => [k, 0]));
  for (const p of people) if (seg[p.segment] != null) seg[p.segment]++;
  const count = f => people.filter(f).length;
  // By source: registered, came, stayed 45+, bought (Kundan's plan: "every split by source")
  // ...and the same by platform (Meta / Google) and placement (Reels, Feed, WhatsApp Status…)
  const by = { source: {}, platform: {}, placement: {}, sheet: {} };
  // the same people as the big numbers and the groups: people who had already bought are left out (Sai 18 Dec)
  for (const p of people.filter(x => x.paid !== "already")) for (const dim of Object.keys(by)) {
    const b = (by[dim][p[dim]] ||= { registered: 0, joined: 0, missed: 0, came8pm: 0, stayed: 0, paid: 0, paidWho: [] });
    if (p.registered) b.registered++;
    if (p.segment === "came8pm") b.came8pm++; // review 21 Dec (pointer 35): its own column, so "Came" equals the Came tile
    if (p.registered && !p.joined && p.segment !== "came8pm") b.missed++; // Kundan 19 Dec: of those who missed, where did they come from (came at 8 pm = not missed, Sai 19 Dec)
    if (p.joined) b.joined++;
    if (p.clock === "stayed") b.stayed++;
    if (p.paid === "paid") { b.paid++; if (p.keys && p.keys.length) b.paidWho.push(p.keys); } // 23 Dec: so a period counts each buyer once
  }
  const bySource = by.source;
  const curve = roomCurve(joined, main.start);
  return {
    row: {
      key: `${main.kind}:${day}`, market: main.kind, day,
      sessions: ss.map(s => ({ uuid: s.w.uuid, topic: s.w.topic, start: s.start.toISOString(), cutoff: s.cutoff.toISOString(), error: s.w.error || null })),
      start: main.start.toISOString(), cutoff: main.cutoff.toISOString(),
      doors: new Date(+main.start - DOORS_MIN * 60_000).toISOString(), pitch: new Date(+main.start + PITCH_MIN * 60_000).toISOString(), payOpen: new Date(+main.start + PAY_MIN * 60_000).toISOString(),
      registered: count(p => p.registered),
      joined: joined.length,
      missed: count(p => p.registered && !p.joined),
      // the same people as the six groups (already customers left out): the page's big numbers use these
      ncRegistered: count(p => p.registered && p.paid !== "already"), ncJoined: count(p => p.joined && p.paid !== "already"),
      missedCameLater: count(p => p.cameLater),
      missedNextReg: count(p => p.registered && !p.joined && p.nextReg),
      joinedNotRegistered: count(p => p.joined && !p.registered),
      late: count(p => p.clock === "late"), left: count(p => p.clock === "left"), stayed: count(p => p.clock === "stayed"),
      stayedPaid: count(p => p.clock === "stayed" && p.paid === "paid"),
      leftBeforePitch: count(p => p.pitch === "before" && p.paid === "none"),
      avgMin: joined.length ? Math.round(joined.reduce((a, p) => a + p.minutes, 0) / joined.length) : 0,
      peak: Math.max(0, ...curve.inRoom),
      segments: seg,
      paid: count(p => p.paid === "paid"),
      // 21 Dec audit: a buyer is credited to every masterclass in the 7 days before buying, so a period's total must
      // count people, not masterclasses: who bought here - every email / phone key of each buyer (23 Dec: with only the
      // first key, one person with two emails tied by a phone counted twice: 1,351 instead of 1,339 in the last 30 days)
      paidWho: people.filter(p => p.paid === "paid").map(p => p.keys).filter(k => k && k.length),
      already: count(p => p.paid === "already"),
      bySource, by,
      // Every number again, per source channel, so the page's Source filter (paid ads / organic / Zoom only) changes all of them
      bySrc: Object.fromEntries(SRC_CHANNELS.map(ch => [ch, countsOf(people.filter(p => channelOf(p.source) === ch))]))
    },
    curve,
    people
  };
}

/**
 * The person's next sign-up after this masterclass: a later masterclass (any type), or for India 11 am the 8 pm Retarget
 * the same day. Sai 18 Dec: never call someone 'not joined' without checking they already signed up for the next one.
 */
export function nextSignup(signups, keys, day, kind) {
  let best = null;
  for (const k of keys) for (const s of signups.get(k) || []) {
    const later = s.day > day || (s.day === day && kind === "india" && s.kind === "repeat");
    if (later && (!best || s.day < best.day)) best = s;
  }
  return best ? { day: best.day, kind: best.kind } : null;
}

/** Source channels for the page's filter (Sai 18 Dec: "filter like organic and ads"). */
export const SRC_CHANNELS = ["fb", "yt", "organic", "zoom", "other"];
export const channelOf = source => source === "Facebook / Instagram ads" ? "fb" : source === "YouTube / Google ads" ? "yt"
  : source === "Organic" ? "organic" : source === ZOOM_ONLY ? "zoom" : "other";
/** The numbers of one masterclass for a set of its people (the whole row uses the same rules). */
export function countsOf(people) {
  const c = f => people.filter(f).length;
  const segments = Object.fromEntries(SEGMENTS.map(([k]) => [k, c(p => p.segment === k)]));
  return {
    registered: c(p => p.registered), joined: c(p => p.joined), missed: c(p => p.registered && !p.joined),
    ncRegistered: c(p => p.registered && p.paid !== "already"), ncJoined: c(p => p.joined && p.paid !== "already"),
    missedCameLater: c(p => p.cameLater), missedNextReg: c(p => p.registered && !p.joined && p.nextReg),
    left: c(p => p.clock === "left"), stayed: c(p => p.clock === "stayed"), late: c(p => p.clock === "late"),
    stayedPaid: c(p => p.clock === "stayed" && p.paid === "paid"), paid: c(p => p.paid === "paid"), already: c(p => p.paid === "already"),
    leftBeforePitch: c(p => p.pitch === "before" && p.paid === "none"),
    minutes: people.filter(p => p.joined).reduce((a, p) => a + p.minutes, 0), segments,
    paidWho: people.filter(p => p.paid === "paid").map(p => p.keys).filter(k => k && k.length)
  };
}

/** One Zoom run on its own (kept for the rule tests). */
export function masterclassReport(w, registrants, participants, buyers, opts = {}) {
  return dayReport([{ w, regs: registrants, parts: participants }], buyers, opts);
}

/** A person as the page gets them (their join times stay on the server). */
// pk: every email / phone of the person, so a list can show each buyer once like the Buyers number (23 Dec; Admin-only lists)
export const publicPerson = ({ iv, keys, ids, ...p }) => ({ ...p, pk: ids || keys || [] });

// ---------------------------------------------------------------- Report: built once, saved, read per click (18 Dec)
// Building means reading every masterclass, registrant, join row, customer and sign-up (75 s from a laptop). On Vercel
// each click can land on a fresh server, so the clicked number never opened (Sai 18 Dec). Now it is built after a Zoom
// pull, a sheet read or the daily sync, saved in mc_report, and each request reads only what it shows.
let cache = null;
export const invalidateMasterclass = () => { cache = null; };

// Only the sign-ups of people who registered for or came to a masterclass (64k of 466k rows): email, or phone's last 10 digits
const LEADS_SQL = `WITH em AS (SELECT DISTINCT lower(trim(email)) e FROM mc_registrants WHERE email <> ''
                    UNION SELECT DISTINCT lower(trim(email)) FROM mc_participants WHERE email <> ''),
  ph AS (SELECT DISTINCT right(regexp_replace(phone, '\\D', '', 'g'), 10) p FROM mc_registrants WHERE phone <> '')
  SELECT source_key, sheet, email, phone, lead_source, platform, placement, ad_id, webinar_tag, landing_page,
    to_char(webinar_day, 'YYYY-MM-DD') AS webinar_day, to_char(signed_up_day, 'YYYY-MM-DD') AS signed_up_day
  FROM mc_leads l WHERE lower(trim(l.email)) IN (SELECT e FROM em)
    OR (l.phone <> '' AND right(regexp_replace(l.phone, '\\D', '', 'g'), 10) IN (SELECT p FROM ph))`;

async function loadAll() {
  const webinars = await q(`SELECT uuid, webinar_id, zoom_account, host_email, topic, kind, start_time, end_time, error FROM mc_webinars ORDER BY start_time DESC`);
  const regs = await q(`SELECT webinar_id, name, email, phone FROM mc_registrants`);
  const parts = await q(`SELECT uuid, name, email, join_time, leave_time FROM mc_participants`);
  const learners = await q(`SELECT email, phone, to_char(payment_date, 'YYYY-MM-DD') AS "paymentDate", status, product FROM learners`);
  const sales = await q(`SELECT email, phone, to_char(paid_on, 'YYYY-MM-DD') AS paid_on, amount, coalesce(paid_via, '') AS paid_via, coupon FROM mc_sales`);
  const leads = await q(LEADS_SQL);
  const counts = (await q(`SELECT (SELECT count(*) FROM mc_sales) AS sales, (SELECT count(*) FROM mc_leads) AS leads, (SELECT max(synced_at) FROM mc_webinars) AS synced`))[0];
  const sheets = await q(`SELECT key, label, rows, synced_at AS "syncedAt", error FROM mc_sheet_state ORDER BY label`);
  // Masterclasses not held yet, and who has registered for them on Zoom so far
  const upcoming = await q(`SELECT u.webinar_id, u.kind, u.topic, u.start_time, u.registrants, u.synced_at FROM mc_upcoming u
    WHERE u.start_time > now() - interval '6 hours' AND NOT EXISTS (SELECT 1 FROM mc_webinars w WHERE w.webinar_id = u.webinar_id) ORDER BY u.start_time`);
  const upcomingRegs = upcoming.length ? await q(`SELECT r.email, r.phone, u.kind, u.start_time FROM mc_registrants r JOIN mc_upcoming u ON u.webinar_id = r.webinar_id
    WHERE u.webinar_id = ANY($1::text[])`, [upcoming.map(u => u.webinar_id)]) : [];
  const buyers = buildBuyerIndex(learners, sales);
  const leadIx = buildLeadIndex(leads);
  const skipEmails = new Set(webinars.map(w => normEmail(w.host_email)).filter(Boolean));
  const regBy = new Map(), partBy = new Map();
  for (const r of regs) { if (!regBy.has(r.webinar_id)) regBy.set(r.webinar_id, []); regBy.get(r.webinar_id).push(r); }
  for (const p of parts) { if (!partBy.has(p.uuid)) partBy.set(p.uuid, []); partBy.get(p.uuid).push(p); }
  // A webinar ID that ran twice shares one registrant list: give it to the first run only
  const regUsed = new Set();
  const days = new Map();
  for (const w of [...webinars].reverse()) {
    const info = classifyWebinar(w.topic);
    if (!info) continue; // Diamond Showcase and tests are not masterclasses (Sai 18 Dec)
    const r = regUsed.has(w.webinar_id) ? [] : regBy.get(w.webinar_id) || [];
    regUsed.add(w.webinar_id);
    const key = `${info.kind}:${istDate(classStart(info, w.start_time))}`;
    if (!days.has(key)) days.set(key, []);
    days.get(key).push({ w, regs: r, parts: partBy.get(w.uuid) || [] });
  }
  // Every sign-up by email / phone: each masterclass's Zoom list, upcoming ones on Zoom, and the sheets' masterclass dates
  const signups = new Map();
  const addSignup = (r, day, kind) => { for (const k of [fixEmailTypos(r.email) && `e:${fixEmailTypos(r.email)}`, phoneKey(r.phone) && `p:${phoneKey(r.phone)}`]) if (k && day) { if (!signups.has(k)) signups.set(k, []); signups.get(k).push({ day, kind }); } };
  for (const [key, sessions] of days) { const [kind, day] = key.split(":"); for (const s of sessions) for (const r of s.regs) addSignup(r, day, kind); }
  for (const r of upcomingRegs) addSignup(r, istDate(r.start_time), r.kind);
  for (const l of leads) if (l.webinar_day) addSignup(l, l.webinar_day, /international|-fwi/i.test(`${l.sheet} ${l.webinar_tag}`) ? "intl" : "india");
  // Retarget first, so India 11 am can say who missed it but came at 8 pm
  const byKey = new Map();
  const order = [...days.keys()].sort((a, b) => (a.startsWith("repeat:") ? 0 : 1) - (b.startsWith("repeat:") ? 0 : 1));
  for (const key of order) {
    let cameElsewhere = null;
    if (key.startsWith("india:")) {
      const rt = byKey.get(`repeat:${key.slice(6)}`);
      if (rt) cameElsewhere = new Map(rt.people.filter(p => p.joined).flatMap(p => p.keys.map(k => [k, p.minutes])));
    }
    byKey.set(key, dayReport(days.get(key), buyers, { skipEmails, leadIx, cameElsewhere, signups }));
  }
  markCameAfter(byKey);
  const rows = [...byKey.values()].map(x => x.row).sort((a, b) => b.start.localeCompare(a.start));
  return { at: Date.now(), byKey, rows, salesRows: Number(counts.sales), leadRows: Number(counts.leads), syncedAt: counts.synced, sheets,
    upcoming: upcoming.map(u => ({ webinarId: u.webinar_id, kind: u.kind, topic: u.topic, start: new Date(u.start_time).toISOString(), day: istDate(u.start_time), registered: u.registrants, syncedAt: u.synced_at })) };
}

/**
 * Kundan 19 Dec: of those who registered, who came straight away, who came at the 8 pm Retarget the same day, and who
 * came to a LATER masterclass (any type, a later day). Each person who missed (and not at 8 pm) gets cameAfter =
 * { day, kind } of the first later masterclass they joined; each row counts them (not-yet-customers, like the big numbers).
 */
export function markCameAfter(byKey) {
  const joinedOn = new Map(); // e:/p: key -> [{ day, kind }] of masterclasses they joined
  for (const [key, x] of byKey) {
    const [kind, day] = key.split(":");
    for (const p of x.people) if (p.joined) for (const k of p.keys) { if (!joinedOn.has(k)) joinedOn.set(k, []); joinedOn.get(k).push({ day, kind, minutes: p.minutes }); }
  }
  for (const list of joinedOn.values()) list.sort((a, b) => a.day.localeCompare(b.day));
  for (const [key, x] of byKey) {
    const day = key.split(":")[1];
    for (const p of x.people) {
      p.cameAfter = null;
      if (p.joined || p.cameLater) continue;
      const later = p.keys.flatMap(k => (joinedOn.get(k) || []).filter(j => j.day > day)).sort((a, b) => a.day.localeCompare(b.day))[0];
      if (later) p.cameAfter = later;
    }
    const n = ps => ps.filter(p => p.cameAfter && p.paid !== "already").length;
    x.row.missedCameAfter = n(x.people);
    if (x.row.bySrc) for (const ch of SRC_CHANNELS) if (x.row.bySrc[ch]) x.row.bySrc[ch].missedCameAfter = n(x.people.filter(p => channelOf(p.source) === ch));
  }
}

/** The whole report, worked out now (scripts, tests, and the rebuild below). */
export async function masterclassData() {
  if (!cache) cache = loadAll().catch(e => { cache = null; throw e; });
  return cache;
}

let rebuilding = null;
/** Work the report out and save it (one row per masterclass + one "_meta" row). */
export async function rebuildReport() {
  if (rebuilding) return rebuilding;
  rebuilding = (async () => {
    invalidateMasterclass();
    const d = await masterclassData();
    const meta = { syncedAt: d.syncedAt, salesRows: d.salesRows, leadRows: d.leadRows, sheets: d.sheets, upcoming: d.upcoming, builtAt: new Date().toISOString() };
    await db().tx(async t => {
      await t.query(`DELETE FROM mc_report`);
      await t.query(`INSERT INTO mc_report (key, row, people, curve, built_at) VALUES ('_meta', $1, '[]', '{}', now())`, [JSON.stringify(meta)]);
      for (const [key, x] of d.byKey) {
        const people = x.people.map(({ keys, ...p }) => ({ ...p, ids: keys })); // join times (iv) stay: Sessions asks who was in the room; ids = every email/phone (the person page finds them by any)
        await t.query(`INSERT INTO mc_report (key, row, people, curve, built_at) VALUES ($1, $2, $3, $4, now())`,
          [key, JSON.stringify(x.row), JSON.stringify(people), JSON.stringify(x.curve)]);
      }
    });
    return { masterclasses: d.byKey.size, builtAt: meta.builtAt };
  })().finally(() => { rebuilding = null; });
  return rebuilding;
}

/** What the page's summary needs: every masterclass's numbers (no people). Built and saved first if never saved. */
export async function reportSummary() {
  let rows = await q(`SELECT key, row, built_at FROM mc_report`);
  if (!rows.length) { await rebuildReport(); rows = await q(`SELECT key, row, built_at FROM mc_report`); }
  const parse = v => (typeof v === "string" ? JSON.parse(v) : v);
  const meta = parse(rows.find(r => r.key === "_meta")?.row || "{}");
  return { ...meta, rows: rows.filter(r => r.key !== "_meta").map(r => parse(r.row)).sort((a, b) => b.start.localeCompare(a.start)) };
}

/**
 * Pointer 6 (19 Dec): Silver buyers (the sales sheets) from..to, and how many we can tie to a masterclass they were in
 * (registered or came) on or before the purchase day, by email or phone. The rest are a worklist: bought, but we can't
 * see which masterclass brought them (another email/phone, a typo, or not from a masterclass).
 */
export function matchBuyers(sales, mcPeople) {
  const seen = new Map(); // e:/p: key -> earliest masterclass day
  for (const p of mcPeople) for (const k of [normEmail(p.email) && `e:${normEmail(p.email)}`, phoneKey(p.phone) && `p:${phoneKey(p.phone)}`, ...(p.ids || [])].filter(Boolean)) {
    if (!seen.has(k) || p.day < seen.get(k)) seen.set(k, p.day);
  }
  const one = new Map(); // one row per buyer (email, else phone)
  for (const b of sales) {
    const k = normEmail(b.email) ? `e:${normEmail(b.email)}` : phoneKey(b.phone) ? `p:${phoneKey(b.phone)}` : `o:${b.order_id || b.source_key}`;
    if (!one.has(k) || (b.day && b.day < one.get(k).day)) one.set(k, b);
  }
  const unmatched = [];
  let matched = 0;
  for (const b of one.values()) {
    const keys = [normEmail(b.email) && `e:${normEmail(b.email)}`, phoneKey(b.phone) && `p:${phoneKey(b.phone)}`].filter(Boolean);
    if (keys.some(k => seen.has(k) && seen.get(k) <= (b.day || "9999"))) matched++;
    else unmatched.push({ name: b.name || "", email: b.email || "", phone: b.phone || "", day: b.day || "", amount: b.amount, currency: b.currency || "", sheet: b.sheet || "", inLaterOnly: keys.some(k => seen.has(k)) });
  }
  return { buyers: one.size, matched, unmatched: unmatched.sort((a, b) => b.day.localeCompare(a.day)) };
}
export async function buyersMatch({ from = null, to = null } = {}) {
  const sales = await q(`SELECT source_key, sheet, order_id, name, email, phone, paid_on::text AS day, amount, currency FROM mc_sales
    WHERE coalesce(amount, 0) > 0 AND ($1::date IS NULL OR paid_on >= $1::date) AND ($2::date IS NULL OR paid_on <= $2::date)`, [from, to]);
  const tm = (await q(`SELECT source_key, name, email, phone, to_char(payment_date, 'YYYY-MM-DD') AS day, product FROM learners
    WHERE status = 'paid' AND ($1::date IS NULL OR payment_date >= $1::date) AND ($2::date IS NULL OR payment_date <= $2::date)`, [from, to]))
    .filter(l => !l.product || isSilverProduct(l.product)).map(l => ({ source_key: l.source_key, sheet: "TagMango", order_id: null, name: l.name, email: l.email, phone: l.phone, day: l.day, amount: null, currency: "" }));
  sales.push(...tm); // one row per buyer is kept by matchBuyers (earliest purchase)
  const people = await q(`SELECT r.row->>'day' AS day, p.v->>'email' AS email, p.v->>'phone' AS phone, p.v->'ids' AS ids
    FROM mc_report r, jsonb_array_elements(r.people) AS p(v) WHERE r.key <> '_meta'`);
  const parse = v => (typeof v === "string" ? JSON.parse(v) : v);
  return matchBuyers(sales, people.map(p => ({ ...p, ids: parse(p.ids) || [] })));
}

/** The people of some masterclasses (a clicked number shows exactly these). */
export async function reportPeople(keys) {
  const rows = await q(`SELECT key, row, people FROM mc_report WHERE key = ANY($1::text[])`, [keys]);
  const parse = v => (typeof v === "string" ? JSON.parse(v) : v);
  const byKey = new Map(rows.map(r => [r.key, r]));
  return keys.map(k => byKey.get(k)).filter(Boolean).map(r => { const row = parse(r.row); return { key: r.key, day: row.day, row, people: parse(r.people) }; });
}

// ---------------------------------------------------------------- One person, start to end (Sai 18 Dec)
// "If I open a lead from any page I need his journey from start to end": every sign-up form row, every masterclass
// (registered / came, minutes, group), every Silver purchase and the next masterclass they signed up for, oldest first.
// Matched by email or phone only (meeting 17 Dec: never by name). The Hackathon part comes from the learner journey.
const MARKET_NAME = Object.fromEntries(MARKETS);
const SEGMENT_NAME = Object.fromEntries(SEGMENTS);
// "Sun 14 Jun 2025" (year only when it is not this year)
const dayLabel = d => { const t = new Date(`${d}T12:00:00+05:30`); if (isNaN(t)) return d;
  const o = { timeZone: "Asia/Kolkata", weekday: "short", day: "numeric", month: "short" }; if (d.slice(0, 4) !== istDate(new Date()).slice(0, 4)) o.year = "numeric";
  return t.toLocaleDateString("en-GB", o).replace(",", ""); };
/** The time a sign-up sheet wrote (Sai 23 Dec: "17/12/2026 04:29 PM" showed only the date): "DD/MM/YYYY h:mm AM" or
 *  "DD-MM-YYYY HH:mm" are India time, "2026-09-12T06:34:08.773Z" is UTC. Only when it falls on the sign-up day; else null. */
export function signupInstant(raw, day) {
  const s = String(raw || "").trim();
  let t = null;
  if (/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/.test(s)) t = new Date(s);
  else { const m = s.match(/^(\d{1,2})[\/-](\d{1,2})[\/-](\d{2}|\d{4})\s+(\d{1,2}):(\d{2})(?::(\d{2}))?\s*(AM|PM)?$/i);
    if (m) { let h = Number(m[4]); if (m[7]) h = (h % 12) + (/pm/i.test(m[7]) ? 12 : 0);
      const y = m[3].length === 2 ? `20${m[3]}` : m[3];
      t = new Date(`${y}-${m[2].padStart(2, "0")}-${m[1].padStart(2, "0")}T${String(h).padStart(2, "0")}:${m[5]}:${m[6] || "00"}+05:30`); } }
  if (!t || isNaN(t) || (day && istDate(t) !== day)) return null;
  return t.toISOString();
}
export async function personJourney({ email = "", phone = "" } = {}) {
  const ems = [normEmail(email)].filter(Boolean), phs = [phoneKey(phone)].filter(Boolean);
  if (!ems.length && !phs.length) return null;
  // Opened by one email or phone: every other email/phone of the same person (from Zoom, a form or a sale) finds the
  // rest too - someone who registered with one email and came at 8 pm with another is one journey. Two rounds at most.
  let out = await personJourneyOnce(ems, phs);
  const more = out.ids.filter(k => !ems.includes(k.slice(2)) && !phs.includes(k.slice(2)));
  if (more.length) out = await personJourneyOnce([...ems, ...more.filter(k => k.startsWith("e:")).map(k => k.slice(2))], [...phs, ...more.filter(k => k.startsWith("p:")).map(k => k.slice(2))]);
  return out;
}
async function personJourneyOnce(ems, phs) {
  const PH = col => `right(regexp_replace(coalesce(${col}, ''), '\\D', '', 'g'), 10)`;
  const match = (em, ph) => `(lower(trim(coalesce(${em}, ''))) = ANY($1::text[]) OR ${PH(ph)} = ANY($2::text[]))`;
  const args = [ems.length ? ems : ["-"], phs.length ? phs : ["-"], [...ems.map(e => "e:" + e), ...phs.map(x => "p:" + x)]];
  const [mcs, leads, sales, gw, upcoming] = await Promise.all([
    q(`SELECT r.key, r.row->>'day' AS day, p.v AS person FROM mc_report r, jsonb_array_elements(r.people) AS p(v)
       WHERE r.key <> '_meta' AND (${match("p.v->>'email'", "p.v->>'phone'")} OR jsonb_exists_any(coalesce(p.v->'ids', '[]'::jsonb), $3::text[]))`, args),
    q(`SELECT sheet, signed_up_at, signed_up_day::text AS day, webinar_day::text AS webinar, name, email, phone, lead_source, platform, placement, landing_page, ad_id
       FROM mc_leads WHERE ${match("email", "phone")}`, args.slice(0, 2)),
    q(`SELECT sheet, order_id, name, email, phone, paid_on::text AS day, amount, currency, product, coupon, paid_via FROM mc_sales WHERE ${match("email", "phone")}`, args.slice(0, 2)),
    // 22 Dec: the Razorpay / Cashfree payment behind a RAZOR / DIRECT row the sheet shows at Rs 0 (no table yet = none)
    q(`SELECT gateway, paid_at, amount::float AS amount, currency, status, description, notes FROM pay_payments WHERE ${match("email", "phone")}`, args.slice(0, 2))
      .then(rs => rs.map(p => ({ ...p, notes: typeof p.notes === "string" ? JSON.parse(p.notes) : p.notes || {} })).filter(isSilverPayment)).catch(() => []), // the same Silver rule as ROAS (22 Dec audit)
    q(`SELECT u.kind, u.start_time, r.name, r.email, r.phone, r.create_time FROM mc_registrants r JOIN mc_upcoming u ON u.webinar_id = r.webinar_id
       WHERE ${match("r.email", "r.phone")}`, args.slice(0, 2))
  ]);
  const parse = v => (typeof v === "string" ? JSON.parse(v) : v);
  const items = [];
  // Sai 19 Dec "this page is not even understandable": plain sentences, one tag per line (Signed up / Came / Did not
  // come / Bought / Next), the sheet names behind hover. The same form filled for the same masterclass in two sheets is one line.
  const plain = s => String(s || "").replace(/[_-]+/g, " ").replace(/\s+/g, " ").trim();
  const forms = new Map();
  for (const l of leads) {
    const k = `${l.day || ""}|${l.webinar || ""}`, f = forms.get(k);
    if (f) { if (!f.sheets.includes(l.sheet)) f.sheets.push(l.sheet); continue; }
    forms.set(k, { l, sheets: [l.sheet] });
  }
  // The Meta ad behind each sign-up (Data container, 21 Dec): campaign, ad and what it showed (headline = the theme)
  const ads = await adsFor(leads.map(l => l.ad_id)).catch(() => new Map());
  for (const { l, sheets } of forms.values()) {
    const src = sourceGroup(l), how = plain(l.placement || l.platform);
    // the same form in two sheets: whichever row carries a known ad ID
    const ad = leads.filter(x => x.day === l.day && x.webinar === l.webinar).map(x => ads.get(String(x.ad_id || "").trim())).find(Boolean);
    const at = signupInstant(l.signed_up_at, l.day);
    // signed up with another email (found by the phone): say which, so a different name on the form is not a surprise
    const as = l.email && ems.length && normEmail(l.email) !== ems[0] ? `as ${[l.name && String(l.name).trim(), l.email].filter(Boolean).join(" · ")}` : "";
    items.push({ kind: "signup", tag: "Signed up", at: at || `${l.day || l.webinar || "1970-01-01"}T00:00:00+05:30`, dateOnly: !at,
      title: l.webinar ? `Filled the sign-up form for the ${dayLabel(l.webinar)} masterclass` : "Filled the sign-up form",
      detail: [src === "Not given" ? "" : `From ${src}`, how && how.toLowerCase() !== src.toLowerCase() ? how : "", as].filter(Boolean).join(" · "),
      where: `Sign-up sheet: ${sheets.join(", ")}${l.lead_source ? ` · source written as "${l.lead_source}"` : ""}`,
      ad: ad ? { id: ad.adId, name: ad.ad_name || "", campaign: ad.campaign || "", adset: ad.adset || "", account: ad.account || "", kind: ad.kind || "", title: ad.title || "", body: ad.body || "", thumb: ad.thumbnail_url || "" }
        : l.ad_id ? { id: String(l.ad_id), unknown: true } : null });
  }
  const PITCH = { heard: "heard the pitch", before: "left before the pitch", after: "joined after the pitch" };
  for (const m of mcs) {
    const x = parse(m.person), market = MARKET_NAME[m.key.split(":")[0]] || "Masterclass";
    const start = x.firstJoin || `${m.day}T${m.key.startsWith("repeat") ? "20:00" : m.key.startsWith("intl") ? "20:30" : "11:00"}:00+05:30`;
    items.push({ kind: x.joined ? "masterclass" : "missed", tag: x.joined ? "Came" : "Did not come", at: new Date(start).toISOString(), key: m.key,
      title: x.joined ? `Came to the ${market} masterclass, stayed ${x.minutes} min` : `Did not come to the ${market} masterclass`,
      detail: x.joined
        ? [SEGMENT_NAME[x.segment] ? `Group: ${SEGMENT_NAME[x.segment]}` : "", PITCH[x.pitch] || "", x.source ? `signed up from ${x.source}` : ""].filter(Boolean).join(" · ")
        : [x.cameLater ? "came to the 8 pm Retarget the same day instead" : x.cameAfter ? `came on ${dayLabel(x.cameAfter.day)} instead` : "", x.source ? `signed up from ${x.source}` : ""].filter(Boolean).join(" · ") });
  }
  // Sai 21 Dec: a "next" masterclass that has already started is not next any more (its came / did not come line says it)
  for (const u of upcoming.filter(u => Date.parse(u.start_time) > Date.now() - 3 * 3600_000)) items.push({ kind: "upcoming", tag: "Next", at: new Date(u.start_time).toISOString(),
    title: `Signed up for the next ${MARKET_NAME[u.kind] || ""} masterclass`.replace("  ", " "), detail: "not held yet" });
  // 22 Dec (Razorpay + Cashfree read): a Rs 0 row paid on Razorpay / Direct (coupon RAZOR / DIRECT) is a real sale paid outside
  // TagMango, not a free coupon; its amount comes from the gateway payment within 3 days when we have it
  const usedGw = new Set();
  for (const b of sales) { const outside = paidOutsideRow(b), free = !outside && b.amount != null && !(Number(b.amount) > 0); // a Rs 0 coupon is not a purchase (21 Dec audit)
    const g = outside ? gw.find(p => !usedGw.has(p) && b.day && Math.abs(Date.parse(istDate(p.paid_at)) - Date.parse(b.day)) <= 3 * 864e5) : null; if (g) usedGw.add(g);
    items.push({ kind: free ? "free" : "paid", tag: free ? "Free" : "Bought", at: `${b.day || "1970-01-01"}T23:59:00+05:30`, dateOnly: true, sale: !free, outside, product: b.product || "Silver",
    title: free ? `Got ${b.product || "Silver"} free (coupon)` : outside ? `Bought ${b.product || "Silver"} (paid on ${g ? (g.gateway === "cashfree" ? "Cashfree" : "Razorpay") : isOneOffCoupon(b.coupon) ? "Cashfree" : /direct/i.test(b.paid_via) ? "a direct payment" : "Razorpay"})` : `Bought ${b.product || "Silver"}`,
    detail: [outside ? (g ? `${g.currency || "INR"} ${Number(g.amount).toLocaleString("en-IN")}` : "amount not found") : b.amount != null ? `${b.currency || ""} ${Number(b.amount).toLocaleString("en-IN")}`.trim() : "", b.coupon ? `coupon ${b.coupon}` : ""].filter(Boolean).join(" · "),
    where: [b.order_id ? `order ${b.order_id}` : "", b.sheet ? `from ${b.sheet}` : ""].filter(Boolean).join(" · ") }); }
  const all = [...mcs.map(m => parse(m.person)), ...leads, ...sales, ...upcoming];
  const pick = f => all.map(f).find(v => v && String(v).trim()) || "";
  const ids = new Set(mcs.flatMap(m => parse(m.person).ids || []));
  for (const x of [...leads, ...sales, ...upcoming]) { if (normEmail(x.email)) ids.add("e:" + normEmail(x.email)); if (phoneKey(x.phone)) ids.add("p:" + phoneKey(x.phone)); }
  return { ids: [...ids], name: pick(x => x.name), email: ems[0] || normEmail(pick(x => x.email)), phone: pick(x => phoneKey(x.phone) ? x.phone : "") || phs[0] || "",
    counts: { signups: forms.size, masterclasses: mcs.length, came: mcs.filter(m => parse(m.person).joined).length, bought: sales.length }, items };
}

/** One masterclass minute by minute; with at = who was in the room at that minute. */
export async function reportSession(key, atIso) {
  const r = (await q(`SELECT row, curve, people FROM mc_report WHERE key = $1`, [key]))[0];
  if (!r) return null;
  const parse = v => (typeof v === "string" ? JSON.parse(v) : v);
  const out = { row: parse(r.row), curve: parse(r.curve) };
  if (atIso) out.inRoom = inRoomAt({ people: parse(r.people) }, atIso).map(publicPerson);
  return out;
}

/** Who was in the room at one minute of a masterclass. */
export function inRoomAt(day, atIso) {
  const t = Date.parse(atIso);
  return day.people.filter(p => (p.iv || []).some(([s, e]) => s <= t && e > t));
}

// ---------------------------------------------------------------- Zoom sync (read-only on Zoom)
let syncing = null;
export const masterclassSyncing = () => syncing;

/** Pull every masterclass from each Zoom account. A run already saved a day after it ended is not pulled again. */
export async function syncMasterclasses({ env = process.env, now = Date.now(), log = () => {} } = {}) {
  if (syncing) return syncing.promise;
  const state = { startedAt: new Date(now).toISOString(), done: 0, found: 0 };
  syncing = state;
  state.promise = (async () => {
    const out = { webinars: 0, pulled: 0, errors: [] };
    try {
      const saved = new Map((await q(`SELECT uuid, end_time, synced_at FROM mc_webinars`)).map(r => [r.uuid, r]));
      for (const acc of loadZoomAccounts(env).filter(a => a.connected)) {
        const client = new ZoomClient(acc);
        for (const u of await client.listUsers()) {
          const list = await client.paginate(`/users/${encodeURIComponent(u.id)}/webinars`, {}, "webinars");
          for (const w of list) {
            const info = classifyWebinar(w.topic);
            if (!info) continue;
            const inst = (await client.get(`/past_webinars/${encodeURIComponent(w.id)}/instances`).catch(() => ({}))).webinars || [];
            let pulledAny = false;
            for (const i of inst) {
              out.webinars++; state.found = out.webinars;
              const s = saved.get(i.uuid);
              if (s && s.synced_at && s.end_time && Date.parse(s.synced_at) > Date.parse(s.end_time) + 86_400_000) continue;
              let parts = [], err = null, end = null;
              try {
                parts = await client.listWebinarReportParticipants(i.uuid);
                end = parts.reduce((m, p) => (p.leave_time && p.leave_time > m ? p.leave_time : m), "") || null;
              } catch (e) { err = e.message; out.errors.push(`${w.topic}: ${e.message}`); }
              await db().tx(async t => {
                await t.query(`INSERT INTO mc_webinars (uuid, webinar_id, zoom_account, host_email, topic, kind, start_time, end_time, participants_count, synced_at, error)
                  VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,now(),$10)
                  ON CONFLICT (uuid) DO UPDATE SET topic = $5, kind = $6, start_time = $7, end_time = $8, participants_count = $9, synced_at = now(), error = $10`,
                [i.uuid, String(w.id), acc.key, u.email || null, w.topic, info.kind, i.start_time, end, parts.length, err]);
                if (!err) {
                  await t.query(`DELETE FROM mc_participants WHERE uuid = $1`, [i.uuid]);
                  await insertMany(t, "mc_participants", ["uuid", "name", "email", "join_time", "leave_time"],
                    parts.map(p => [i.uuid, p.name || null, p.user_email || null, p.join_time || null, p.leave_time || null]));
                }
              });
              pulledAny = true; out.pulled++; state.done = out.pulled;
              log(`${w.topic} ${i.start_time}: ${parts.length} join rows`);
            }
            // Not held yet (Sai 18 Dec: "check if they registered for the next one before saying not joined"): keep its
            // registrants as they come in, so a person who missed one but signed up for the next is never told they missed
            const upcoming = !inst.length && w.start_time && Date.parse(w.start_time) > now - 6 * 3600_000;
            if (pulledAny || upcoming) {
              try {
                const regs = await client.paginate(`/webinars/${encodeURIComponent(w.id)}/registrants`, { status: "approved" }, "registrants");
                await db().tx(async t => {
                  await t.query(`DELETE FROM mc_registrants WHERE webinar_id = $1`, [String(w.id)]);
                  await insertMany(t, "mc_registrants", ["webinar_id", "registrant_id", "name", "email", "phone", "country", "create_time"],
                    regs.map(r => [String(w.id), String(r.id), [r.first_name, r.last_name].filter(Boolean).join(" ") || null, r.email || null, r.phone || null, r.country || null, r.create_time || null]));
                  if (upcoming) await t.query(`INSERT INTO mc_upcoming (webinar_id, kind, topic, start_time, registrants, synced_at) VALUES ($1,$2,$3,$4,$5,now())
                    ON CONFLICT (webinar_id) DO UPDATE SET kind = $2, topic = $3, start_time = $4, registrants = $5, synced_at = now()`,
                    [String(w.id), info.kind, w.topic, w.start_time, regs.length]);
                });
                if (upcoming) out.upcoming = (out.upcoming || 0) + 1;
              } catch (e) { out.errors.push(`${w.topic} registrants: ${e.message}`); }
            }
          }
        }
      }
    } catch (e) { out.errors.push(e.message); }
    // Save the numbers once now, so every click reads them instead of working them out again
    if (out.pulled || out.upcoming) await rebuildReport().catch(e => out.errors.push(`saving the numbers: ${e.message}`));
    return out;
  })().finally(() => { syncing = null; });
  return state.promise;
}

// ---------------------------------------------------------------- The lead and sales sheets (audit 18 Dec, Sai: "check all 3 lists")
// Five tabs hold masterclass sign-ups; together they have 98.4% of everyone who registered or came (19 Sep – 13 Dec).
// Suyash's Registrations, Old Database and Hindi add almost nobody (0, 5, 1 people) and are not read. The L1 Sales tabs
// are buyers (all already in the CRM; read so a Razorpay / Direct sale is never missed). rank: 1 = trusted first.
export const SHEET_TABS = [
  { key: "lead-indian", sheetId: "12yqYbxDQxaL69_q36fJmIE9IT9V_QzXJdJQ1577Rg_U", tab: "Indian Leads", label: "Lead Sheet · Indian Leads", kind: "leads", rank: 1 },
  { key: "lead-intl", sheetId: "12yqYbxDQxaL69_q36fJmIE9IT9V_QzXJdJQ1577Rg_U", tab: "International Leads", label: "Lead Sheet · International Leads", kind: "leads", rank: 1 },
  { key: "suy-intl", sheetId: "1vtKO2SUQwG559pKBTIb8Je41E-n9ll-qjRDpdr6nfTw", tab: "Leads - International", label: "Suyash · Leads - International", kind: "leads", rank: 2, webinarMonthFirst: true, sourceIsPlacement: true },
  { key: "suy-ga", sheetId: "1vtKO2SUQwG559pKBTIb8Je41E-n9ll-qjRDpdr6nfTw", tab: "GA", label: "Suyash · Google form", kind: "leads", rank: 3, platform: "Google" },
  { key: "suy-fb", sheetId: "1vtKO2SUQwG559pKBTIb8Je41E-n9ll-qjRDpdr6nfTw", tab: "FB", label: "Suyash · Facebook form", kind: "leads", rank: 3, platform: "Meta" },
  { key: "free-master", sheetId: "1efZGz4Q3Vt2i3oNV_D5V0cXxkGlg1BaKt8GfJyv_C6k", tab: "Mastersheet", label: "Free webinar · Mastersheet", kind: "leads", rank: 4 },
  { key: "lead-l1", sheetId: "12yqYbxDQxaL69_q36fJmIE9IT9V_QzXJdJQ1577Rg_U", tab: "L1 Sales", label: "Lead Sheet · L1 Sales", kind: "sales" },
  { key: "lead-l1-intl", sheetId: "12yqYbxDQxaL69_q36fJmIE9IT9V_QzXJdJQ1577Rg_U", tab: "L1 Sales - International", label: "Lead Sheet · L1 Sales - International", kind: "sales" },
  { key: "lead-l1-free", sheetId: "12yqYbxDQxaL69_q36fJmIE9IT9V_QzXJdJQ1577Rg_U", tab: "L1 Sales - Free", label: "Lead Sheet · L1 Sales - Free", kind: "sales" }
];
export const tabByKey = k => SHEET_TABS.find(t => t.key === k || t.label === k || t.tab === k);
const RANK = Object.fromEntries(SHEET_TABS.map(t => [t.label, t.rank || 9]));

const keyOf = h => String(h || "").trim().toLowerCase().replace(/[^a-z0-9]+/g, "_").replace(/^_|_$/g, "");
const ymd = (y, mo, d) => (mo >= 1 && mo <= 12 && d >= 1 && d <= 31 ? `${y}-${String(mo).padStart(2, "0")}-${String(d).padStart(2, "0")}` : null);

/**
 * A sheet date → "YYYY-MM-DD". Day first ("20/11/2026") unless monthFirst, or unless the first number can't be a day
 * ("04/28/2024"). The sheets mix both, so the masterclass tag is always preferred over a date.
 */
export function sheetDate(s, { monthFirst = false } = {}) {
  const v = String(s || "").trim();
  let m = v.match(/^(\d{4})-(\d{1,2})-(\d{1,2})/);
  if (m) return ymd(m[1], Number(m[2]), Number(m[3]));
  m = v.match(/^(\d{1,2})[/.-](\d{1,2})[/.-](\d{4})/);
  if (m) {
    let a = Number(m[1]), b = Number(m[2]);
    if (monthFirst ? a > 12 && b <= 12 : b > 12 && a <= 12) [a, b] = [b, a];
    return monthFirst ? ymd(m[3], a, b) : ymd(m[3], b, a);
  }
  const t = Date.parse(v);
  // a bare number in the cell ("45698") parses as the year 45698 and made the database refuse the whole sheet: no date
  return Number.isFinite(t) && t > Date.UTC(2000, 0, 1) && t < Date.UTC(2100, 0, 1) ? istDate(t) : null;
}

/** Where a sign-up came from, in plain words (Sai: Organic shown on its own). */
export function sourceGroup({ lead_source, placement, platform, landing_page } = {}) {
  const t = [lead_source, placement, platform, landing_page].map(x => String(x || "").toLowerCase()).join(" ");
  if (/organic/.test(t)) return "Organic";
  if (/youtube|google|\bgads?\b|\byt\b/.test(t)) return "YouTube / Google ads";
  if (/facebook|instagram|\bfb\b|fb-|meta|reels|feed|stor(y|ies)|messenger|threads|audience_network|whatsapp_status/.test(t)) return "Facebook / Instagram ads";
  if (/everwebinar/.test(t)) return "EverWebinar";
  if (/whatsapp|\bwp\b|-wp/.test(t)) return "WhatsApp";
  return t.trim() ? "Other" : "Not given";
}

const pick = (row, ...names) => { for (const n of names) if (row[n] != null && String(row[n]).trim() !== "") return String(row[n]).trim(); return ""; };
const money = s => { const n = Number(String(s || "").replace(/[^\d.-]/g, "")); return Number.isFinite(n) ? n : null; };

/** "22nd November at 11:00 AM" (no year) → that date, in the year of the sign-up. */
function webinarWordsDay(words, signed) {
  const m = String(words || "").match(/(\d{1,2})(?:st|nd|rd|th)?\s+([A-Za-z]+)/);
  if (!m) return null;
  const mo = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"].indexOf(m[2].slice(0, 3).toLowerCase());
  const y = (String(words).match(/\b(20\d\d)\b/) || [])[1] || (sheetDate(signed) || "").slice(0, 4);
  return mo >= 0 && y ? ymd(y, mo + 1, Number(m[1])) : null;
}

/** One sheet row (keys already lower_snake) → an mc_leads row, or null without an email or a phone. */
export function leadRow(spec, o, i) {
  const email = normEmail(pick(o, "email", "email_address"));
  const phone = pick(o, "phone", "phone_number", "mobile");
  if (!email && !phoneKey(phone)) return null;
  const name = pick(o, "name", "full_name") || [pick(o, "first_name"), pick(o, "last_name")].filter(Boolean).join(" ");
  const tag = pick(o, "webinar_tag");
  const signedRaw = pick(o, "registration_date_ist", "date", "created");
  const wd = tagDay(tag) || (spec.webinarMonthFirst ? sheetDate(pick(o, "webinar_date"), { monthFirst: true }) : null) || webinarWordsDay(pick(o, "webinar_date", "webinar"), signedRaw);
  // From 20 Aug 2026 Suyash's International tab holds the whole link in "Landing Page" (utm_source = placement, campaign,
  // ad inside it) and the phone's country code in "Source" (audit 18 Dec): read the link, never a bare number as a source.
  const link = pick(o, "landing_page", "website_url");
  const utm = (() => { try { return /^https?:\/\//.test(link) ? new URL(link).searchParams : null; } catch { return null; } })();
  const fromLink = k => (utm && utm.get(k)) || "";
  const src = pick(o, "source"), srcIsCode = /^\+?\d{1,4}$/.test(src);
  const placement = (spec.sourceIsPlacement && !srcIsCode ? src : pick(o, "placement", "utm_source")) || fromLink("utm_source");
  const lead_source = spec.sourceIsPlacement || srcIsCode ? "" : pick(o, "lead_source", "source");
  const landing = link.replace(/\?.*$/, "");
  return {
    source_key: `${spec.key}:${i}`, sheet: spec.label, signed_up_at: [signedRaw, pick(o, "time")].filter(Boolean).join(" ") || null,
    signed_up_day: sheetDate(signedRaw), webinar_day: wd, name: name || null, email: email || null, phone: phone || null,
    lead_source: lead_source || null, platform: pick(o, "platform") || spec.platform || null,
    campaign_id: pick(o, "campaign_id", "campaign", "utm_campaign") || fromLink("utm_campaign") || null, adset_id: pick(o, "ad_set_id", "adset_id", "adset") || null,
    ad_id: pick(o, "ad_id", "ad", "utm_content") || fromLink("utm_content") || null, placement: placement || null, webinar_tag: tag || null,
    country: pick(o, "country") || null, landing_page: landing || null
  };
}

/**
 * Which sign-up explains this person at this masterclass: one for this masterclass's date (its tag / webinar date;
 * International ±1 day for time zones), else the latest one before it, else any. Ties: the more trusted sheet.
 */
export function pickLead(rows, day, kind) {
  if (!rows.length) return null;
  const near = r => r.webinar_day && (r.webinar_day === day || (kind === "intl" && Math.abs(Date.parse(r.webinar_day) - Date.parse(day)) <= 864e5));
  // Same answer every time (live = laptop, audit 18 Dec): more trusted sheet first, then the person's FIRST sign-up
  // (the earliest row: sheets are written top to bottom as people sign up), never whatever order the database returns.
  const rowNo = r => Number(String(r.source_key || "").split(":").pop()) || 0;
  const byRank = (a, b) => (RANK[a.sheet] || 9) - (RANK[b.sheet] || 9) || rowNo(a) - rowNo(b);
  const same = rows.filter(near).sort(byRank);
  if (same.length) return same[0];
  const when = r => r.webinar_day || r.signed_up_day || "";
  const before = rows.filter(r => when(r) && when(r) <= day).sort((a, b) => when(b).localeCompare(when(a)) || byRank(a, b));
  return before[0] || [...rows].sort(byRank)[0];
}

const LEAD_COLS = ["source_key", "sheet", "signed_up_at", "signed_up_day", "webinar_day", "name", "email", "phone", "lead_source", "platform", "campaign_id", "adset_id", "ad_id", "placement", "webinar_tag", "country", "landing_page"];
const SALE_COLS = ["source_key", "sheet", "order_id", "name", "email", "phone", "paid_on", "amount", "currency", "coupon", "paid_via", "product"];

/** Rows of one tab (arrays, first = header) → saved, replacing that tab's earlier copy. */
export async function importRows(specKey, rows) {
  const spec = tabByKey(specKey);
  if (!spec) throw new Error(`Unknown sheet tab: ${specKey}`);
  if (!rows || rows.length < 2) return { tab: spec.label, rows: 0, skipped: 0, error: "No data rows" };
  const head = rows[0].map(keyOf);
  let skipped = 0;
  const out = [];
  rows.slice(1).forEach((r, i) => {
    const o = Object.fromEntries(head.map((h, j) => [h, r[j]]));
    if (spec.kind === "sales") {
      const email = normEmail(pick(o, "email")), phone = pick(o, "phone");
      if (!email && !phoneKey(phone)) { skipped++; return; }
      const order = pick(o, "order_id");
      out.push([`${spec.key}:${order || i}`, spec.label, order || null, pick(o, "name") || null, email || null, phone || null,
        sheetDate(pick(o, "date")), money(pick(o, "amount")), pick(o, "currency") || null, pick(o, "coupon") || null, pick(o, "paid_via") || null, pick(o, "product") || null]);
    } else {
      const l = leadRow(spec, o, i);
      if (!l) { skipped++; return; }
      out.push(LEAD_COLS.map(c => l[c] ?? null));
    }
  });
  const table = spec.kind === "sales" ? "mc_sales" : "mc_leads";
  const unique = [...new Map(out.map(r => [r[0], r])).values()];
  await db().tx(async t => {
    await t.query(`DELETE FROM ${table} WHERE sheet = $1`, [spec.label]);
    await insertMany(t, table, spec.kind === "sales" ? SALE_COLS : LEAD_COLS, unique);
    await t.query(`INSERT INTO mc_sheet_state (key, label, rows, synced_at, error) VALUES ($1,$2,$3,now(),NULL)
      ON CONFLICT (key) DO UPDATE SET label = $2, rows = $3, synced_at = now(), error = NULL`, [spec.key, spec.label, unique.length]);
  });
  invalidateMasterclass();
  return { tab: spec.label, rows: unique.length, skipped };
}

/** A CSV of one tab (Admin upload, or the laptop script). */
export async function importSheet(_kind, sheet, csvText) {
  return importRows(sheet, parseCsv(String(csvText || "").replace(/^d=/, "")));
}
