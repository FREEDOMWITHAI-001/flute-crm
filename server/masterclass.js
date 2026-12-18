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

export const CUTOFF_MIN = 45;
export const PAID_DAYS = 7;
export const SEGMENTS = [
  ["missed", "Missed"],
  ["left", "Left before 45 min"],
  ["stayed_unpaid", "Stayed 45+ min, not paid"],
  ["stayed_paid", "Stayed 45+ min, paid"],
  ["late_unpaid", "Joined after 45 min, not paid"],
  ["late_paid", "Joined after 45 min, paid"]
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
  return Math.abs(fixed - zs) > 90 * 60_000 ? zs : fixed;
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

/** Where a person sits by the clock: missed / left / stayed / late. */
export function clockSegment(intervals, cutoff) {
  const c = +cutoff;
  if (!intervals.length) return "missed";
  if (intervals.some(([s, e]) => s <= c && e > c)) return "stayed";
  return intervals[0][0] >= c ? "late" : "left";
}

/** Paid state from Silver purchase dates ("YYYY-MM-DD"): already (before the class day) / paid (day … day+7) / none. */
export function paidState(dates, classDay) {
  const last = addDays(classDay, PAID_DAYS);
  if (dates.some(d => d < classDay)) return { state: "already", on: dates.filter(d => d < classDay).sort()[0] };
  const inWindow = dates.filter(d => d >= classDay && d <= last).sort();
  return inWindow.length ? { state: "paid", on: inWindow[0] } : { state: "none", on: null };
}

/** Buyers index: email and phone → purchase dates. learners = CRM customers; sales = imported Lead Sheet sales. */
export function buildBuyerIndex(learners, sales = []) {
  const byEmail = new Map(), byPhone = new Map();
  const add = (map, k, d) => { if (k && d) { if (!map.has(k)) map.set(k, new Set()); map.get(k).add(d); } };
  for (const l of learners) {
    if (l.status === "refunded") continue;
    const d = l.paymentDate || l.payment_date;
    add(byEmail, fixEmailTypos(l.email), d);
    add(byPhone, phoneKey(l.phone), d);
  }
  for (const s of sales) {
    if (!(Number(s.amount) > 0)) continue; // ₹0 = a free coupon, not a sale
    add(byEmail, fixEmailTypos(s.email), s.paid_on);
    add(byPhone, phoneKey(s.phone), s.paid_on);
  }
  return { byEmail, byPhone };
}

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
  // Not people: the hosts, and Zoom's own simulive "Presenter" logins (…@zoom.us) — audit 18 Dec
  participants.forEach((r, i) => { const e = normEmail(r.email); if (!skipEmails.has(e) && !/@zoom\.us$/.test(e)) recs.push({ r, ks: keysOf(r, i, "j"), reg: false }); });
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
export function sourceOf(p, day, leadIx) {
  const rows = [];
  for (const e of p.emails) rows.push(...(leadIx.byEmail.get(e) || []));
  for (const ph of p.phones) rows.push(...(leadIx.byPhone.get(ph) || []));
  if (!rows.length) return { source: "Not in Lead Sheet", platform: "Not in Lead Sheet", placement: "Not in Lead Sheet", adId: null };
  const l = rows.find(r => tagDay(r.webinar_tag) === day) || rows[rows.length - 1];
  const src = String(l.lead_source || "").trim();
  return { source: src ? src.replace(/\b\w/g, c => c.toUpperCase()).replace(/-(\w)/g, (_, c) => "-" + c.toUpperCase()) : "No source given",
    platform: words(l.platform) || "Not given", placement: words(l.placement) || "Not given", adId: l.ad_id || null };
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
export function dayReport(sessions, buyers, { skipEmails, leadIx = { byEmail: new Map(), byPhone: new Map() }, cameElsewhere = null } = {}) {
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
    const runs = ss.map(s => { const iv = mergeIntervals(p.rows.filter(r => r._s === s.i)); return { s, iv, clock: clockSegment(iv, s.cutoff) }; }).filter(x => x.iv.length);
    runs.sort((a, b) => CLOCK_RANK[b.clock] - CLOCK_RANK[a.clock]);
    const top = runs[0];
    const dates = new Set();
    for (const e of p.emails) for (const d of buyers.byEmail.get(e) || []) dates.add(d);
    for (const ph of p.phones) for (const d of buyers.byPhone.get(ph) || []) dates.add(d);
    const paid = paidState([...dates], day);
    const clock = top ? top.clock : "missed";
    if (clock === "missed" && !p.registered) return null;
    const segment = paid.state === "already" ? "already"
      : clock === "stayed" || clock === "late" ? `${clock}_${paid.state === "paid" ? "paid" : "unpaid"}` : clock;
    const iv = mergeIntervals(runs.flatMap(x => x.iv.map(([s, e]) => ({ join: new Date(s).toISOString(), leave: new Date(e).toISOString() }))));
    const keys = [...[...p.emails].map(e => `e:${e}`), ...[...p.phones].map(ph => `p:${ph}`)];
    return {
      name: p.name, email: [...p.emails][0] || "", phone: p.phone || "", registered: p.registered,
      firstJoin: iv.length ? new Date(iv[0][0]).toISOString() : null,
      lastLeave: iv.length ? new Date(iv[iv.length - 1][1]).toISOString() : null,
      minutes: minutesOf(iv), joined: iv.length > 0, clock, paid: paid.state, paidOn: paid.on, segment,
      cameLater: !iv.length && !!cameElsewhere && keys.some(k => cameElsewhere.has(k)),
      ...sourceOf(p, day, leadIx), iv, keys
    };
  }).filter(Boolean);
  const joined = people.filter(p => p.joined);
  const seg = Object.fromEntries(SEGMENTS.map(([k]) => [k, 0]));
  for (const p of people) if (seg[p.segment] != null) seg[p.segment]++;
  const count = f => people.filter(f).length;
  // By source: registered, came, stayed 45+, bought (Kundan's plan: "every split by source")
  // ...and the same by platform (Meta / Google) and placement (Reels, Feed, WhatsApp Status…)
  const by = { source: {}, platform: {}, placement: {} };
  for (const p of people) for (const dim of Object.keys(by)) {
    const b = (by[dim][p[dim]] ||= { registered: 0, joined: 0, stayed: 0, paid: 0 });
    if (p.registered) b.registered++;
    if (p.joined) b.joined++;
    if (p.clock === "stayed") b.stayed++;
    if (p.paid === "paid") b.paid++;
  }
  const bySource = by.source;
  const curve = roomCurve(joined, main.start);
  return {
    row: {
      key: `${main.kind}:${day}`, market: main.kind, day,
      sessions: ss.map(s => ({ uuid: s.w.uuid, topic: s.w.topic, start: s.start.toISOString(), cutoff: s.cutoff.toISOString(), error: s.w.error || null })),
      start: main.start.toISOString(), cutoff: main.cutoff.toISOString(),
      registered: count(p => p.registered),
      joined: joined.length,
      missed: count(p => p.registered && !p.joined),
      missedCameLater: count(p => p.cameLater),
      joinedNotRegistered: count(p => p.joined && !p.registered),
      late: count(p => p.clock === "late"), left: count(p => p.clock === "left"), stayed: count(p => p.clock === "stayed"),
      stayedPaid: count(p => p.clock === "stayed" && p.paid === "paid"),
      avgMin: joined.length ? Math.round(joined.reduce((a, p) => a + p.minutes, 0) / joined.length) : 0,
      peak: Math.max(0, ...curve.inRoom),
      segments: seg,
      paid: count(p => p.paid === "paid"),
      already: count(p => p.paid === "already"),
      bySource, by
    },
    curve,
    people
  };
}

/** One Zoom run on its own (kept for the rule tests). */
export function masterclassReport(w, registrants, participants, buyers, opts = {}) {
  return dayReport([{ w, regs: registrants, parts: participants }], buyers, opts);
}

/** A person as the page gets them (their join times stay on the server). */
export const publicPerson = ({ iv, keys, ...p }) => p;

// ---------------------------------------------------------------- Report (cached until the next sync or import)
let cache = null;
export const invalidateMasterclass = () => { cache = null; };

async function loadAll() {
  const webinars = await q(`SELECT uuid, webinar_id, zoom_account, host_email, topic, kind, start_time, end_time, error FROM mc_webinars ORDER BY start_time DESC`);
  const regs = await q(`SELECT webinar_id, name, email, phone FROM mc_registrants`);
  const parts = await q(`SELECT uuid, name, email, join_time, leave_time FROM mc_participants`);
  const learners = await q(`SELECT email, phone, to_char(payment_date, 'YYYY-MM-DD') AS "paymentDate", status FROM learners`);
  const sales = await q(`SELECT email, phone, to_char(paid_on, 'YYYY-MM-DD') AS paid_on, amount FROM mc_sales`);
  const leads = await q(`SELECT email, phone, lead_source, platform, placement, ad_id, webinar_tag FROM mc_leads`);
  const counts = (await q(`SELECT (SELECT count(*) FROM mc_sales) AS sales, (SELECT count(*) FROM mc_leads) AS leads, (SELECT max(synced_at) FROM mc_webinars) AS synced,
    (SELECT min(to_date(split_part(signed_up_at, ' ', 1), 'DD/MM/YYYY')) FROM mc_leads WHERE signed_up_at ~ '^\\d{1,2}/\\d{1,2}/\\d{4}') AS leads_from`))[0];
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
  // Retarget first, so India 11 am can say who missed it but came at 8 pm
  const byKey = new Map();
  const order = [...days.keys()].sort((a, b) => (a.startsWith("repeat:") ? 0 : 1) - (b.startsWith("repeat:") ? 0 : 1));
  for (const key of order) {
    let cameElsewhere = null;
    if (key.startsWith("india:")) {
      const rt = byKey.get(`repeat:${key.slice(6)}`);
      if (rt) cameElsewhere = new Set(rt.people.filter(p => p.joined).flatMap(p => p.keys));
    }
    byKey.set(key, dayReport(days.get(key), buyers, { skipEmails, leadIx, cameElsewhere }));
  }
  const rows = [...byKey.values()].map(x => x.row).sort((a, b) => b.start.localeCompare(a.start));
  return { at: Date.now(), byKey, rows, salesRows: Number(counts.sales), leadRows: Number(counts.leads), leadsFrom: counts.leads_from || null, syncedAt: counts.synced };
}

export async function masterclassData() {
  if (!cache) cache = loadAll().catch(e => { cache = null; throw e; });
  return cache;
}

/** Who was in the room at one minute of a masterclass. */
export function inRoomAt(day, atIso) {
  const t = Date.parse(atIso);
  return day.people.filter(p => p.iv.some(([s, e]) => s <= t && e > t));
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
            if (pulledAny) {
              try {
                const regs = await client.paginate(`/webinars/${encodeURIComponent(w.id)}/registrants`, { status: "approved" }, "registrants");
                await db().tx(async t => {
                  await t.query(`DELETE FROM mc_registrants WHERE webinar_id = $1`, [String(w.id)]);
                  await insertMany(t, "mc_registrants", ["webinar_id", "registrant_id", "name", "email", "phone", "country", "create_time"],
                    regs.map(r => [String(w.id), String(r.id), [r.first_name, r.last_name].filter(Boolean).join(" ") || null, r.email || null, r.phone || null, r.country || null, r.create_time || null]));
                });
              } catch (e) { out.errors.push(`${w.topic} registrants: ${e.message}`); }
            }
          }
        }
      }
    } catch (e) { out.errors.push(e.message); }
    invalidateMasterclass();
    return out;
  })().finally(() => { syncing = null; });
  return state.promise;
}

// ---------------------------------------------------------------- Lead Sheet import (CSV of one tab)
const keyOf = h => String(h || "").trim().toLowerCase().replace(/[^a-z0-9]+/g, "_").replace(/^_|_$/g, "");

/** "20/11/2026", "2026-11-20", "11/20/2026 10:30 PM" → "YYYY-MM-DD" (day first unless that can't be). */
export function sheetDate(s) {
  const v = String(s || "").trim();
  let m = v.match(/^(\d{4})-(\d{1,2})-(\d{1,2})/);
  if (m) return `${m[1]}-${m[2].padStart(2, "0")}-${m[3].padStart(2, "0")}`;
  m = v.match(/^(\d{1,2})[/.-](\d{1,2})[/.-](\d{4})/);
  if (m) {
    let [d, mo] = [Number(m[1]), Number(m[2])];
    if (mo > 12 && d <= 12) [d, mo] = [mo, d];
    if (mo < 1 || mo > 12 || d < 1 || d > 31) return null;
    return `${m[3]}-${String(mo).padStart(2, "0")}-${String(d).padStart(2, "0")}`;
  }
  const t = Date.parse(v);
  return Number.isFinite(t) ? istDate(t) : null;
}

const pick = (row, ...names) => { for (const n of names) if (row[n] != null && String(row[n]).trim() !== "") return String(row[n]).trim(); return ""; };
const money = s => { const n = Number(String(s || "").replace(/[^\d.-]/g, "")); return Number.isFinite(n) ? n : null; };

/** Import one Lead Sheet tab. kind "sales" (L1 Sales tabs) or "leads" (Indian / International Leads). Re-import replaces the tab. */
export async function importSheet(kind, sheet, csvText) {
  const rows = parseCsv(csvText);
  if (rows.length < 2) return { rows: 0, skipped: 0, error: "The file has no data rows" };
  const head = rows[0].map(keyOf);
  const objs = rows.slice(1).map(r => Object.fromEntries(head.map((h, i) => [h, r[i]])));
  let skipped = 0;
  const out = [];
  objs.forEach((o, i) => {
    const email = normEmail(pick(o, "email", "email_address", "customer_email"));
    const phone = pick(o, "phone", "phone_number", "mobile", "contact");
    const name = pick(o, "name", "customer_name", "full_name") || [pick(o, "first_name"), pick(o, "last_name")].filter(Boolean).join(" ");
    if (!email && !phoneKey(phone)) { skipped++; return; }
    if (kind === "sales") {
      const order = pick(o, "order_id", "orderid", "payment_id", "transaction_id");
      out.push([`${sheet}:${order || i}`, sheet, order || null, name || null, email || null, phone || null,
        sheetDate(pick(o, "date", "payment_date", "order_date", "created_at", "paid_on")), money(pick(o, "amount", "amount_paid", "price")),
        pick(o, "currency") || null, pick(o, "coupon", "coupon_code") || null, pick(o, "paid_via", "payment_gateway", "gateway") || null, pick(o, "product", "product_name") || null]);
    } else {
      out.push([`${sheet}:${i}`, sheet, [pick(o, "date"), pick(o, "time")].filter(Boolean).join(" ") || null, name || null, email || null, phone || null,
        pick(o, "lead_source", "source") || null, pick(o, "platform") || null, pick(o, "campaign_id", "campaign") || null, pick(o, "ad_set_id", "adset_id", "adset") || null,
        pick(o, "ad_id", "ad") || null, pick(o, "placement") || null, pick(o, "webinar_tag") || null, pick(o, "country") || null]);
    }
  });
  const table = kind === "sales" ? "mc_sales" : "mc_leads";
  const cols = kind === "sales"
    ? ["source_key", "sheet", "order_id", "name", "email", "phone", "paid_on", "amount", "currency", "coupon", "paid_via", "product"]
    : ["source_key", "sheet", "signed_up_at", "name", "email", "phone", "lead_source", "platform", "campaign_id", "adset_id", "ad_id", "placement", "webinar_tag", "country"];
  // The same order ID twice in a tab: keep the last one
  const unique = [...new Map(out.map(r => [r[0], r])).values()];
  await db().tx(async t => {
    await t.query(`DELETE FROM ${table} WHERE sheet = $1`, [sheet]);
    await insertMany(t, table, cols, unique);
  });
  invalidateMasterclass();
  return { rows: unique.length, skipped, columns: head.filter(Boolean) };
}
