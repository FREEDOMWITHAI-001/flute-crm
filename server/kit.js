// Kit (email, kit.com) - READ-ONLY (Sai 19 Dec: "check everything, match everything, don't change any for now").
// Only GET requests, plus Kit's subscriber search (a POST that reads and changes nothing). Nothing is tagged, sent or
// edited in Kit. What we read is saved in our own tables (kit_*), so pages never wait on Kit.
// What we get: every person and their tags (with the date each tag was added), every one-off email (broadcast) with its
// numbers, and who opened / who clicked each email sent since KIT_SINCE. Replies never reach Kit (they go to the sender's
// inbox), and for the automatic series Kit gives only each person's totals (read live on the person page).
// Meeting 17 Dec (Harsh): tags in the CRM and in Kit "so that the right emails are fired", and "did they open my mail?".
import { q, q1, db, insertMany } from "./db.js";
import { normEmail, phoneKey } from "./match.js";

const BASE = "https://api.kit.com";
export const KIT_SINCE = () => process.env.KIT_SINCE || "2026-09-19"; // first masterclass we have from Zoom
export const kitConfigured = () => !!process.env.KIT_API_KEY;
const GAP_MS = 550; // Kit allows 120 requests a minute for an API key
const DAY = 86_400_000;

// The tags Kit uses for the masterclass journey (Pabbly adds them; Kit's automations act on them)
export const KIT_TAGS = {
  india: { lead: "1 A Webinar Lead (India)", came: "1 B Webinar attendee (India)", missed: "1 C Webinar Missed (India)", paid: "1 D Paid Customers (India)" },
  intl: { lead: "2 A Webinar Lead (International)", came: "2 B Webinar Attendee (International)", missed: "2 C Webinar Missed (International)", paid: "2 D Paid International" }
};
// "Hi {{ subscriber.first_name }}, …" → "Hi (name), …" for showing a subject
export const plainSubject = s => String(s || "").replace(/\{\{\s*subscriber\.first_name\s*\}\}/g, "(name)").replace(/\{\{[^}]*\}\}/g, "…").replace(/\s+/g, " ").trim();
export const tagKey = name => String(name || "").trim().replace(/\s+/g, " ").toLowerCase();

// ---------------------------------------------------------------- reading Kit
const sleep = ms => new Promise(r => setTimeout(r, ms));
let lastCall = 0;
export async function kitFetch(path, { method = "GET", body = null, fetchImpl = fetch, deadline = null, gap = GAP_MS } = {}) {
  let last = null;
  for (let i = 0; i < 6; i++) {
    if (deadline && Date.now() > deadline) throw Object.assign(new Error("Kit read ran out of time; it carries on next time"), { timeUp: true });
    const wait = lastCall + gap - Date.now();
    if (wait > 0) await sleep(wait);
    lastCall = Date.now();
    try {
      const r = await fetchImpl(BASE + path, {
        method, headers: { "X-Kit-Api-Key": process.env.KIT_API_KEY, Accept: "application/json", ...(body ? { "Content-Type": "application/json" } : {}) },
        body: body ? JSON.stringify(body) : undefined, signal: AbortSignal.timeout(60_000)
      });
      if (r.status === 401 || r.status === 403) throw Object.assign(new Error(`Kit refused the key (HTTP ${r.status})`), { fatal: true });
      if (r.ok) return await r.json();
      last = new Error(`Kit HTTP ${r.status} on ${path.split("?")[0]}`);
      if (r.status < 429 || (r.status > 429 && r.status < 500)) throw Object.assign(last, { fatal: true });
    } catch (e) {
      if (e.fatal || e.timeUp) throw e;
      last = e;
    }
    await sleep(gap ? 3000 * (i + 1) : 0);
  }
  throw last || new Error("Kit did not answer");
}
/** Every page of a Kit list (cursor pages). */
async function kitAll(path, key, opts) {
  const out = [];
  let after = null;
  for (;;) {
    const sep = path.includes("?") ? "&" : "?";
    const j = await kitFetch(`${path}${sep}per_page=1000${after ? `&after=${encodeURIComponent(after)}` : ""}`, opts);
    out.push(...(j[key] || []));
    if (!j.pagination?.has_next_page) return out;
    after = j.pagination.end_cursor;
  }
}
/** Kit's subscriber search (reads only): every subscriber id matching the conditions. */
async function kitSearchIds(conditions, opts) {
  const ids = [];
  let after = null;
  for (;;) {
    const j = await kitFetch("/v4/subscribers/filter", { ...opts, method: "POST", body: { all: conditions, per_page: 1000, ...(after ? { after } : {}) } });
    ids.push(...(j.subscribers || []).map(s => s.id));
    if (!j.pagination?.has_next_page) return ids;
    after = j.pagination.end_cursor;
  }
}
async function kitSearchCount(conditions, opts) {
  const j = await kitFetch("/v4/subscribers/filter", { ...opts, method: "POST", body: { all: conditions, per_page: 1, include_total_count: true } });
  return j.pagination?.total_count ?? null;
}

// ---------------------------------------------------------------- saving
const istDay = ms => new Date(ms + 330 * 60_000).toISOString().slice(0, 10);
async function stepState(key) { return q1(`SELECT key, done_at, error, info FROM kit_state WHERE key = $1`, [key]); }
async function setStep(key, { error = null, info = null, done = true } = {}) {
  await q(`INSERT INTO kit_state (key, done_at, error, info) VALUES ($1, ${done ? "now()" : "NULL"}, $2, $3)
           ON CONFLICT (key) DO UPDATE SET done_at = ${done ? "now()" : "kit_state.done_at"}, error = $2, info = coalesce($3, kit_state.info)`,
    [key, error, info ? JSON.stringify(info) : null]);
}
const fresh = (row, hours) => row?.done_at && !row.error && Date.now() - new Date(row.done_at).getTime() < hours * 3600_000;

/** Which tags / segments an email was meant for, in words: "1 C Webinar Missed (India), not 1 D Paid…". */
export function audienceOf(filter, tagNames = new Map(), segNames = new Map()) {
  const name = c => (c.type === "segment" ? (c.ids || []).map(id => segNames.get(Number(id)) || `segment ${id}`) : c.type === "tag" ? (c.ids || []).map(id => tagNames.get(Number(id)) || `tag ${id}`) : []);
  const parts = [];
  let everyone = false;
  for (const block of Array.isArray(filter) ? filter : []) {
    for (const [mode, conds] of Object.entries(block || {})) {
      for (const c of Array.isArray(conds) ? conds : []) {
        if (c.type === "all_subscribers") everyone = true;
        const n = name(c);
        if (!n.length) continue;
        parts.push(mode === "none" ? `not ${n.join(" / ")}` : mode === "any" ? n.join(" or ") : n.join(" + "));
      }
    }
  }
  return [everyone ? "Everyone" : "", ...parts].filter(Boolean).join(", ") || "Everyone";
}

/** Did an email's audience take in this person on that day? links = their [{tag_id, tagged_at}] (tags and segments).
 *  One condition = any of its ids; "all" = every condition, "any" = one of them, "none" = none of them. A tag counts
 *  only if it was added before the email went out. We don't keep who is in a segment, so an email sent to a segment
 *  is null (can't tell), never a guess. */
export function reachedOn(filter, links, at, subscribedAt = null) {
  const has = new Set(links.filter(l => !l.tagged_at || new Date(l.tagged_at).getTime() <= at).map(l => Number(l.tag_id)));
  // "joined Kit before / after a date" (the masterclass reminders use it): compared with the day they joined Kit
  const sub = subscribedAt ? new Date(subscribedAt).getTime() : null;
  const dateHit = c => { const d = Date.parse(c.date); return sub == null || !Number.isFinite(d) ? null : c.comparison === "before" ? sub < d : c.comparison === "after" ? sub > d : null; };
  const readable = c => c.type === "tag" || c.type === "all_subscribers" || (c.type === "date" && c.action_type === "subscribed" && ["before", "after"].includes(c.comparison));
  const hit = c => c.type === "all_subscribers" || (c.type === "tag" && (c.ids || []).some(id => has.has(Number(id)))) || (c.type === "date" && dateHit(c) === true);
  const blocks = Array.isArray(filter) ? filter : [];
  if (!blocks.length) return null; // no audience saved: can't tell
  if (blocks.some(b => Object.values(b || {}).some(cs => Array.isArray(cs) && cs.some(c => c.type === "segment")))) return null;
  // Kit keeps "all", "any" and "none" as separate parts of one audience: every part must agree (21 Dec: a "none"-only part
  // on its own matched nearly every email - Rajesh showed 49 sent where Kit says 19)
  const of = mode => blocks.flatMap(b => (b && Array.isArray(b[mode]) ? b[mode] : []));
  const all = of("all"), any = of("any"), none = of("none");
  if (!all.length && !any.length) return null; // only "leave out" tags: who it went to isn't in the audience we keep
  const conds = all.concat(any, none);
  if (conds.some(c => !readable(c))) return null; // a condition we don't read
  if (sub == null && conds.some(c => c.type === "date") && links.length) return null; // no join date for this person
  return all.every(hit) && (!any.length || any.some(hit)) && !none.some(hit);
}

/** Audit (Sai 21 Dec "match everything correctly and audit"): for each one-off email, the people we saved as sent
 *  against Kit's own recipient count, anyone who opened but is not on the sent list, and sent people we don't have. */
export async function reachAudit({ since = KIT_SINCE(), limit = 40 } = {}) {
  return (await q(`SELECT e.id, e.subject, e.send_at, e.recipients, e.sent_at,
      (SELECT count(*) FROM kit_sent s WHERE s.email_id = e.id) AS saved,
      (SELECT count(*) FROM kit_opens o WHERE o.email_id = e.id AND EXISTS (SELECT 1 FROM kit_people p WHERE p.id = o.person_id) AND NOT EXISTS (SELECT 1 FROM kit_sent s WHERE s.email_id = o.email_id AND s.person_id = o.person_id)) AS opened_not_sent,
      (SELECT count(*) FROM kit_sent s WHERE s.email_id = e.id AND NOT EXISTS (SELECT 1 FROM kit_people p WHERE p.id = s.person_id)) AS unknown_people
    FROM kit_emails e WHERE e.status = 'completed' AND e.send_at >= $1 ORDER BY e.send_at DESC LIMIT $2`, [since, limit]))
    .map(e => ({ id: Number(e.id), subject: plainSubject(e.subject), at: new Date(e.send_at).toISOString(), kit: e.recipients, read: !!e.sent_at,
      saved: Number(e.saved), openedNotSent: Number(e.opened_not_sent), unknownPeople: Number(e.unknown_people) }));
}

let syncing = null;
export const kitSyncing = () => syncing && { startedAt: syncing.startedAt, step: syncing.step };
/**
 * Read Kit into our tables. Each step is saved on its own, so a run that stops (time limit) carries on next time:
 * tags → people → who has which tag → emails and their numbers → who opened / clicked each email (oldest first).
 */
export function syncKit(opts = {}) {
  if (!kitConfigured()) return Promise.resolve({ configured: false });
  if (syncing) return syncing.promise;
  const s = { startedAt: new Date().toISOString(), step: "starting" };
  s.promise = runSync(s, opts).finally(() => { syncing = null; });
  syncing = s;
  return s.promise;
}
async function runSync(s, { deadline = null, force = false, fetchImpl = fetch, gap = GAP_MS, now = Date.now(), log = () => {} } = {}) {
  const opts = { deadline, fetchImpl, gap };
  const out = { configured: true, steps: {} };
  const step = async (key, hours, fn) => {
    s.step = key;
    if (!force && fresh(await stepState(key), hours)) { out.steps[key] = "fresh"; return; }
    try { const info = await fn(); await setStep(key, { info }); out.steps[key] = info || "done"; log(`kit ${key} done`); }
    catch (e) {
      out.steps[key] = { error: e.message };
      if (!e.timeUp) await setStep(key, { error: e.message, done: false });
      throw e;
    }
  };
  try {
    await step("tags", 20, async () => {
      const [tags, segs] = await Promise.all([kitAll("/v4/tags", "tags", opts), kitAll("/v4/segments", "segments", opts)]);
      await db().tx(async t => {
        await t.query(`DELETE FROM kit_tags`);
        await insertMany(t, "kit_tags", ["id", "name", "kind", "created_at"], [...tags.map(x => [x.id, String(x.name).trim(), "tag", x.created_at]), ...segs.map(x => [x.id, String(x.name).trim(), "segment", x.created_at])]);
      });
      return { tags: tags.length, segments: segs.length };
    });
    await step("people", 20, async () => {
      const subs = [];
      for (const st of ["active", "cancelled", "bounced", "complained", "inactive"]) subs.push(...(await kitAll(`/v4/subscribers?status=${st}`, "subscribers", opts)));
      // One row per person: someone whose state changes while Kit is read can come back in two lists (the later wins)
      const one = new Map(subs.map(x => [x.id, x]));
      const rows = [...one.values()].map(x => [x.id, normEmail(x.email_address) || String(x.email_address || "").toLowerCase(), x.first_name || null, x.state, x.created_at, x.fields?.phone || null]);
      await db().tx(async t => { await t.query(`DELETE FROM kit_people`); await insertMany(t, "kit_people", ["id", "email", "first_name", "state", "created_at", "phone"], rows); });
      return { people: rows.length };
    });
    await step("people_tags", 20, async () => {
      const tags = await q(`SELECT id FROM kit_tags WHERE kind = 'tag'`);
      const links = new Map();
      for (const t of tags) for (const x of await kitAll(`/v4/tags/${t.id}/subscribers?status=all`, "subscribers", opts)) links.set(`${x.id}:${t.id}`, [x.id, t.id, x.tagged_at || null]);
      const rows = [...links.values()];
      await db().tx(async t => { await t.query(`DELETE FROM kit_people_tags`); await insertMany(t, "kit_people_tags", ["person_id", "tag_id", "tagged_at"], rows, 1000); });
      return { links: rows.length };
    });
    await step("emails", 6, async () => {
      const [list, stats] = await Promise.all([kitAll("/v4/broadcasts", "broadcasts", opts), kitAll("/v4/broadcasts/stats", "broadcasts", opts)]);
      const st = new Map(stats.map(x => [x.id, x.stats || {}]));
      const rows = list.map(b => { const x = st.get(b.id) || {};
        return [b.id, String(b.subject || "").trim(), b.send_at || b.published_at || null, x.status || b.status || null, JSON.stringify(b.subscriber_filter || []),
          x.recipients ?? null, x.emails_opened ?? null, x.total_clicks ?? null, x.unsubscribes ?? null, x.open_rate ?? null, x.click_rate ?? null, b.email_address || null]; });
      await db().tx(async t => {
        const keep = await t.query(`SELECT id, people_at FROM kit_emails`);
        const was = new Map(keep.rows.map(r => [Number(r.id), r.people_at]));
        await t.query(`DELETE FROM kit_emails`);
        await insertMany(t, "kit_emails", ["id", "subject", "send_at", "status", "audience", "recipients", "opened", "clicks", "unsubscribes", "open_rate", "click_rate", "from_email", "people_at"],
          rows.map(r => [...r, was.get(Number(r[0])) || null]));
      });
      // Account-wide footprints (Kit's own counts): opened anything in 7 days, clicked in 30, no open in 90 (cold)
      const d = n => istDay(now - n * DAY);
      const info = { emails: rows.length };
      info.opened7 = await kitSearchCount([{ type: "opens", after: d(7) }], opts);
      info.clicked30 = await kitSearchCount([{ type: "clicks", after: d(30) }], opts);
      info.cold90 = await kitSearchCount([{ type: "opens", after: d(90), count_less_than: 1 }, { type: "subscriber_state", states: ["active"] }], opts);
      return info;
    });
    // Who opened / clicked: each email sent since KIT_SINCE once, again daily for its first 7 days, and once more at 30 days
    s.step = "opens";
    const due = await q(`SELECT id, send_at FROM kit_emails WHERE status = 'completed' AND send_at >= $1
      AND (people_at IS NULL OR (people_at < now() - interval '20 hours' AND people_at < send_at + interval '8 days')
        OR (people_at < send_at + interval '30 days' AND now() >= send_at + interval '30 days')) ORDER BY send_at`, [KIT_SINCE()]);
    let done = 0;
    for (const e of due) {
      const by = c => [{ type: c, any: [{ type: "broadcasts", ids: [Number(e.id)] }] }];
      const opened = await kitSearchIds(by("opens"), opts), clicked = new Set(await kitSearchIds(by("clicks"), opts));
      const ids = [...new Set([...opened, ...clicked])];
      await db().tx(async t => {
        await t.query(`DELETE FROM kit_opens WHERE email_id = $1`, [e.id]);
        await insertMany(t, "kit_opens", ["email_id", "person_id", "clicked"], ids.map(id => [e.id, id, clicked.has(id)]), 1000);
        await t.query(`UPDATE kit_emails SET people_at = now() WHERE id = $1`, [e.id]);
      });
      done++;
    }
    out.steps.opens = { emails: done, left: 0 };
    await setStep("opens", { info: { emails: done } });
    // Who each email was sent to (Kit's subscriber search, "sent"): once per email, an hour after it went out
    s.step = "sent";
    const toRead = await q(`SELECT id FROM kit_emails WHERE status = 'completed' AND send_at >= $1 AND send_at < now() - interval '1 hour'
      AND sent_at IS NULL ORDER BY send_at DESC`, [KIT_SINCE()]);
    let sentDone = 0;
    for (const e of toRead) {
      const ids = await kitSearchIds([{ type: "sent", any: [{ type: "broadcasts", ids: [Number(e.id)] }] }], opts);
      await db().tx(async t => {
        await t.query(`DELETE FROM kit_sent WHERE email_id = $1`, [e.id]);
        await insertMany(t, "kit_sent", ["email_id", "person_id"], [...new Set(ids)].map(id => [e.id, id]), 1000);
        await t.query(`UPDATE kit_emails SET sent_at = now() WHERE id = $1`, [e.id]);
      });
      sentDone++;
    }
    out.steps.sent = { emails: sentDone };
    await setStep("sent", { info: { emails: sentDone } });
    out.done = true;
  } catch (e) {
    out.error = e.timeUp ? null : e.message;
    out.carriesOn = !!e.timeUp;
  }
  invalidateKit();
  return out;
}

// ---------------------------------------------------------------- reading what we saved
let memo = null; // { at, data } - the tag check and the masterclass link are worked out once, until the next sync
export const invalidateKit = () => { memo = null; };

async function loadAll() {
  if (memo && Date.now() - memo.at < 10 * 60_000) return memo.data;
  const [people, tags, links, emails, mcs, sales, learners] = await Promise.all([
    q(`SELECT id, email, first_name, state, created_at, phone FROM kit_people`),
    q(`SELECT id, name, kind FROM kit_tags`),
    q(`SELECT person_id, tag_id, tagged_at FROM kit_people_tags`),
    q(`SELECT id, subject, send_at, status, audience, recipients, opened, clicks, unsubscribes, open_rate, click_rate, people_at FROM kit_emails`),
    q(`SELECT r.key, r.row->>'day' AS day, p.v->>'email' AS email, p.v->>'phone' AS phone, p.v->>'name' AS name, p.v->>'clock' AS clock, p.v->'ids' AS ids
       FROM mc_report r, jsonb_array_elements(r.people) AS p(v) WHERE r.key <> '_meta'`),
    q(`SELECT lower(trim(email)) AS email, phone, name, paid_on::text AS day, sheet FROM mc_sales WHERE coalesce(email, '') <> ''`),
    q(`SELECT DISTINCT lower(trim(email)) AS email FROM learners WHERE coalesce(email, '') <> '' AND status = 'paid'`)
  ]);
  const tagName = new Map(tags.filter(t => t.kind === "tag").map(t => [Number(t.id), t.name]));
  const byId = new Map(people.map(p => [Number(p.id), { ...p, id: Number(p.id), tags: new Map() }]));
  for (const l of links) { const p = byId.get(Number(l.person_id)); const n = tagName.get(Number(l.tag_id)); if (p && n) p.tags.set(tagKey(n), { name: n, at: l.tagged_at ? new Date(l.tagged_at).toISOString() : null }); }
  const byEmail = new Map();
  for (const p of byId.values()) if (p.email) byEmail.set(p.email, p);
  const data = { byId, byEmail, tagName, tags, emails, mcs, sales, learners: new Set(learners.map(x => x.email)) };
  memo = { at: Date.now(), data };
  return data;
}

/** The class start for a masterclass key (India 11:00, Retarget 8 pm, International 8:30 pm IST). */
export const classStartOf = key => { const [kind, day] = String(key).split(":"); return new Date(`${day}T${kind === "repeat" ? "20:00" : kind === "intl" ? "20:30" : "11:00"}:00+05:30`).getTime(); };

/**
 * Where Kit's masterclass tags disagree with what really happened (Zoom, the sales sheet, TagMango).
 * mcPeople: [{ key, day, email, name, phone, clock }], buyers: Map email -> { day, intl }, tmEmails: Set, kit: Map email -> { state, tags: Map(tagKey -> {name, at}) }
 * Each person is judged on their LAST masterclass (Pabbly retags at every class).
 */
export function tagCheck({ mcPeople, buyers, tmEmails = new Set(), kit }) {
  const T = Object.fromEntries(Object.entries(KIT_TAGS).map(([r, t]) => [r, Object.fromEntries(Object.entries(t).map(([k, n]) => [k, tagKey(n)]))]));
  const last = new Map();
  for (const p of mcPeople) {
    const e = normEmail(p.email);
    if (!e) continue;
    const came = !!p.clock && p.clock !== "missed";
    const x = last.get(e) || { anyCame: false, name: p.name, phone: p.phone };
    x.anyCame = x.anyCame || came;
    if (!x.key || p.day > x.day || (p.day === x.day && came)) Object.assign(x, { key: p.key, day: p.day, came, name: p.name || x.name, phone: p.phone || x.phone });
    last.set(e, x);
  }
  const out = Object.fromEntries(TAG_CHECKS.map(([k]) => [k, []]));
  const has = (k, tag) => k && k.tags.has(tag);
  const paidTag = k => has(k, T.india.paid) || has(k, T.intl.paid);
  const tagAt = (k, tag) => k?.tags.get(tag)?.at || null;
  const tagName = (k, tag) => k?.tags.get(tag)?.name || tag; // as written in Kit
  for (const [e, x] of last) {
    const k = kit.get(e), region = x.key.startsWith("intl") ? "intl" : "india", t = T[region];
    const row = { email: e, name: x.name || "", phone: x.phone || "", key: x.key, day: x.day, came: x.came };
    if (!k) { out.signed_up_not_in_kit.push(row); continue; }
    if (k.state !== "active") continue; // unsubscribed / bounced people get no emails anyway
    const bought = buyers.has(e) || paidTag(k);
    if (x.came && has(k, t.missed) && String(tagAt(k, t.missed)).slice(0, 10) >= x.day && !has(k, t.came)) out.came_but_missed.push({ ...row, tag: tagName(k, t.missed), tagAt: tagAt(k, t.missed) });
    else if (x.came && !has(k, t.came) && !bought) out.came_no_attendee.push(row);
    if (!x.anyCame && has(k, t.came)) out.never_came_attendee.push({ ...row, tag: tagName(k, t.came), tagAt: tagAt(k, t.came) });
    if (!x.came && !x.anyCame && !has(k, t.missed) && !has(k, t.came) && !bought) out.missed_no_tag.push(row); // an Attendee tag is listed above
  }
  for (const [e, b] of buyers) {
    const k = kit.get(e), row = { email: e, name: b.name || "", phone: b.phone || "", day: b.day };
    if (!k) { out.paid_not_in_kit.push(row); continue; }
    if (k.state !== "active") continue;
    if (!paidTag(k)) out.paid_no_tag.push(row);
    const m = [T.india.missed, T.intl.missed].find(tg => has(k, tg));
    if (m) out.paid_missed.push({ ...row, tag: tagName(k, m), tagAt: tagAt(k, m) });
  }
  for (const [e, k] of kit) if (k.state === "active" && has(k, T.india.paid) && !buyers.has(e) && !tmEmails.has(e)) out.kit_paid_not_ours.push({ email: e, name: k.first_name || "", tag: tagName(k, T.india.paid), tagAt: tagAt(k, T.india.paid) });
  // newest first: the latest masterclass (or purchase / tag) on top
  for (const k of Object.keys(out)) out[k].sort((a, b) => String(b.day || b.tagAt || "").localeCompare(String(a.day || a.tagAt || "")) || a.email.localeCompare(b.email));
  return out;
}
// [key, label, what it means for the emails people get]
export const TAG_CHECKS = [
  ["paid_missed", "Bought, but Kit still has 'Missed'", "They get the 'you missed the masterclass' emails. Kit's Paid (India) automation adds Missed and Lead back about 70 days after paying."],
  ["paid_no_tag", "Bought, no 'Paid' tag in Kit", "Kit still treats them as a lead and sends sales emails."],
  ["paid_not_in_kit", "Bought, not in Kit", "No customer emails reach them."],
  ["came_no_attendee", "Came to their last masterclass, no 'Attendee' tag", "They did not get the emails for people who came."],
  ["came_but_missed", "Came, but Kit tagged them 'Missed'", "Tagged Missed on or after the class they came to: they got 'you missed it'."],
  ["never_came_attendee", "Never came, but Kit says 'Attendee'", "Zoom has no join for them at any masterclass."],
  ["missed_no_tag", "Missed their masterclass, no 'Missed' tag", "They did not get the 'you missed it' emails."],
  ["signed_up_not_in_kit", "Signed up for a masterclass, not in Kit", "No emails at all (no reminder, no link)."],
  ["kit_paid_not_ours", "Kit says 'Paid', not in our sales sheet or TagMango", "Bought somewhere we don't read yet, or tagged by mistake."]
];

/**
 * Did opening the emails before a masterclass go with coming? For each masterclass: people in Kit, split by whether they
 * opened (clicked) any email sent in the 3 days before the class start, and how many of each came.
 */
export function emailEffect({ mcPeople, emails, opensByPerson, kit, hoursBefore = 72 }) {
  const sent = emails.filter(e => e.send_at && e.status === "completed").map(e => ({ id: Number(e.id), at: new Date(e.send_at).getTime(), subject: plainSubject(e.subject) }));
  const byKey = new Map();
  for (const p of mcPeople) (byKey.get(p.key) || byKey.set(p.key, []).get(p.key)).push(p);
  const rows = [];
  for (const [key, ps] of byKey) {
    const start = classStartOf(key), from = start - hoursBefore * 3600_000;
    const win = sent.filter(e => e.at >= from && e.at < start);
    if (!win.length) continue;
    const ids = new Set(win.map(e => e.id));
    const r = { key, day: key.split(":")[1], emails: win.length, subjects: win.map(e => e.subject), inKit: 0, opened: 0, openedCame: 0, clicked: 0, clickedCame: 0, notOpened: 0, notOpenedCame: 0 };
    for (const p of ps) {
      const k = kit.get(normEmail(p.email));
      if (!k) continue;
      r.inKit++;
      const came = !!p.clock && p.clock !== "missed";
      const mine = (opensByPerson.get(k.id) || []).filter(o => ids.has(o.email));
      if (mine.length) { r.opened++; if (came) r.openedCame++; if (mine.some(o => o.clicked)) { r.clicked++; if (came) r.clickedCame++; } }
      else { r.notOpened++; if (came) r.notOpenedCame++; }
    }
    rows.push(r);
  }
  return rows.sort((a, b) => b.key.split(":")[1].localeCompare(a.key.split(":")[1]) || a.key.localeCompare(b.key));
}

async function opensIndex(emailIds = null) {
  const rows = await q(`SELECT email_id, person_id, clicked FROM kit_opens ${emailIds ? "WHERE email_id = ANY($1::bigint[])" : ""}`, emailIds ? [emailIds] : []);
  const m = new Map();
  for (const r of rows) (m.get(Number(r.person_id)) || m.set(Number(r.person_id), []).get(Number(r.person_id))).push({ email: Number(r.email_id), clicked: !!r.clicked });
  return m;
}
const mcPeopleOf = d => d.mcs.map(m => ({ key: m.key, day: m.day, email: m.email, phone: m.phone, name: m.name, clock: m.clock }));
function buyersOf(d) {
  const b = new Map();
  for (const s of d.sales) { const e = normEmail(s.email); if (!e) continue; const x = b.get(e); if (!x || (s.day && s.day < x.day)) b.set(e, { day: s.day, name: s.name, phone: s.phone, intl: /international/i.test(s.sheet || "") }); }
  return b;
}

/** The Kit page: numbers, sync state, and how many people each tag check finds. */
/**
 * The page's From / To (Sai 29 Dec "in every page we need a date filter"): both real YYYY-MM-DD days and From <= To,
 * else null (= no dates picked, the page stays as it was). An email is in the dates when its send day in India is.
 */
export function kitDates(from, to) {
  const ok = v => /^\d{4}-\d{2}-\d{2}$/.test(String(v || "")) && !Number.isNaN(Date.parse(v + "T00:00:00Z"));
  return ok(from) && ok(to) && String(from) <= String(to) ? { from: String(from), to: String(to) } : null;
}
export const sendDay = at => (at ? new Date(new Date(at).getTime() + 330 * 60000).toISOString().slice(0, 10) : null);
export const sentInDates = (e, range) => !range || (!!e.send_at && sendDay(e.send_at) >= range.from && sendDay(e.send_at) <= range.to);
export async function kitSummary({ from = null, to = null } = {}) {
  const state = Object.fromEntries((await q(`SELECT key, done_at, error, info FROM kit_state`)).map(r => [r.key, r]));
  if (!state.people) return { configured: kitConfigured(), synced: false, syncing: kitSyncing(), state };
  const d = await loadAll();
  const counts = { people: d.byId.size };
  for (const p of d.byId.values()) counts[p.state] = (counts[p.state] || 0) + 1;
  const since = KIT_SINCE(), range = kitDates(from, to);
  // dates picked: only the one-off emails sent in those days (still since KIT_SINCE, the days we read who opened); else as before
  const allRecent = d.emails.filter(e => e.status === "completed" && e.send_at && new Date(e.send_at).toISOString().slice(0, 10) >= since);
  const recent = allRecent.filter(e => sentInDates(e, range));
  const sum = k => recent.reduce((a, e) => a + (Number(e[k]) || 0), 0);
  const tagCount = new Map();
  for (const p of d.byId.values()) for (const t of p.tags.values()) tagCount.set(t.name, (tagCount.get(t.name) || 0) + 1);
  const check = tagCheck({ mcPeople: mcPeopleOf(d), buyers: buyersOf(d), tmEmails: d.learners, kit: d.byEmail });
  // opened-then-came: every email before each masterclass as before; with dates picked, only the masterclasses on those days
  const ops = await opensIndex(allRecent.map(e => Number(e.id)));
  const effect = emailEffect({ mcPeople: mcPeopleOf(d), emails: allRecent, opensByPerson: ops, kit: d.byEmail })
    .filter(x => !range || (String(x.key).split(":")[1] >= range.from && String(x.key).split(":")[1] <= range.to));
  return {
    configured: kitConfigured(), synced: true, syncing: kitSyncing(), since, range, state,
    counts, footprints: state.emails?.info || {},
    emails: { sent: recent.length, recipients: sum("recipients"), opened: sum("opened"), clicks: sum("clicks"), unsubscribes: sum("unsubscribes"), withPeople: recent.filter(e => e.people_at).length },
    tags: [...tagCount].map(([name, n]) => ({ name, n })).sort((a, b) => b.n - a.n),
    checks: TAG_CHECKS.map(([key, label, help]) => ({ key, label, help, n: check[key].length })),
    effect
  };
}
export async function kitCheckPeople(key) {
  if (!TAG_CHECKS.some(([k]) => k === key)) return null;
  const d = await loadAll();
  return tagCheck({ mcPeople: mcPeopleOf(d), buyers: buyersOf(d), tmEmails: d.learners, kit: d.byEmail })[key];
}
/** Every email (newest first) with its numbers and who it was meant for. */
export async function kitEmails({ all = false, from = null, to = null } = {}) {
  const d = await loadAll();
  const tagNames = new Map(d.tags.filter(t => t.kind === "tag").map(t => [Number(t.id), t.name])), segNames = new Map(d.tags.filter(t => t.kind === "segment").map(t => [Number(t.id), t.name]));
  const since = KIT_SINCE(), range = kitDates(from, to);
  return d.emails.filter(e => (all || (e.send_at && new Date(e.send_at).toISOString().slice(0, 10) >= since)) && sentInDates(e, range))
    .sort((a, b) => (b.send_at ? new Date(b.send_at).getTime() : 0) - (a.send_at ? new Date(a.send_at).getTime() : 0))
    .map(e => ({ id: Number(e.id), subject: plainSubject(e.subject), sendAt: e.send_at ? new Date(e.send_at).toISOString() : null, status: e.status,
      audience: audienceOf(typeof e.audience === "string" ? JSON.parse(e.audience) : e.audience, tagNames, segNames),
      recipients: e.recipients, opened: e.opened, clicks: e.clicks, unsubscribes: e.unsubscribes, openRate: e.open_rate, clickRate: e.click_rate, people: !!e.people_at }));
}
// What an email looked like (Sai 21 Dec "can we show sent templates?"): Kit's own copy of a one-off email, read with a GET
// when someone opens it and kept in memory (a sent email doesn't change). Kit's {{ subscriber.first_name }} reads "(name)".
const contentMemo = new Map();
export async function kitEmailContent(id, { fetchImpl = fetch } = {}) {
  if (contentMemo.has(id)) return contentMemo.get(id);
  const b = (await kitFetch(`/v4/broadcasts/${Number(id)}`, { gap: 0, fetchImpl })).broadcast;
  if (!b) return null;
  const html = String(b.content || "").replace(/\{\{\s*subscriber\.first_name[^}]*\}\}/g, "(name)").replace(/\{%[^%]*%\}/g, "").replace(/\{\{[^}]*\}\}/g, "");
  const out = { id: Number(b.id), subject: plainSubject(b.subject), preview: plainSubject(b.preview_text || ""), html };
  if (contentMemo.size > 300) contentMemo.clear();
  contentMemo.set(id, out);
  return out;
}
// Kundan 22 Dec "See the email shows an error": when Kit can't give us the email, the frame shows a short page in plain
// words (why, plus the subject and sent date from our saved copy) instead of a raw JSON error
export function kitPreviewWhy(err) {
  const m = String(err && err.message || err || "");
  if (/refused the key|HTTP 40[13]\b/.test(m)) return "Kit did not accept our key.";
  if (/HTTP 404/.test(m)) return "Kit does not have this email any more.";
  if (/not connected/i.test(m)) return "Kit is not connected here.";
  return "Kit could not be reached.";
}
export function kitPreviewProblemPage({ why, subject, sentAt, name } = {}) {
  const e = s => String(s ?? "").replace(/[&<>"']/g, ch => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[ch]));
  const subj = subject ? plainSubject(subject).split("(name)").join(name || "(name)") : "";
  const when = sentAt && !Number.isNaN(Date.parse(sentAt)) ? new Date(sentAt).toLocaleString("en-IN", { day: "numeric", month: "short", year: "numeric", hour: "numeric", minute: "2-digit", timeZone: "Asia/Kolkata" }) : "";
  return `<p class="why"><b>This email can't be shown right now:</b> ${e(why || "Kit could not be reached.")}</p>`
    + (subj ? `<p>The subject was: <b>${e(subj)}</b></p>` : "") + (when ? `<p class="sent">Sent ${e(when)}</p>` : "")
    + `<p class="sent">Try again later.</p>`;
}

/** Who opened (or clicked) one email, with whether we know them (masterclass, bought). */
export async function kitEmailPeople(id, kind = "opened") {
  const rows = await q(`SELECT p.email, p.first_name AS name, o.clicked FROM kit_opens o JOIN kit_people p ON p.id = o.person_id
    WHERE o.email_id = $1 ${kind === "clicked" ? "AND o.clicked" : ""} ORDER BY p.email`, [id]);
  return rows.map(r => ({ email: r.email, name: r.name || "", clicked: !!r.clicked }));
}

// People as chats (Sai 21 Dec "we need like whats app"): one row per person in Kit, the newest activity on top - the last
// email they opened / clicked (one-off emails since KIT_SINCE) or the last tag Kit added. Kit gives no open time, so an
// open is placed at the email's send time. Built once until the next Kit read, like loadAll.
let chatMemo = null;
async function chatIndex() {
  const d = await loadAll();
  if (chatMemo && chatMemo.of === d) return chatMemo.rows;
  const opens = await q(`SELECT o.person_id, o.clicked, e.subject, e.send_at FROM kit_opens o JOIN kit_emails e ON e.id = o.email_id`);
  const per = new Map();
  for (const o of opens) {
    const id = Number(o.person_id), at = o.send_at ? new Date(o.send_at).toISOString() : null;
    const x = per.get(id) || per.set(id, { opens: 0, clicks: 0, last: null }).get(id);
    x.opens++; if (o.clicked) x.clicks++;
    if (at && (!x.last || at > x.last.at)) x.last = { at, kind: o.clicked ? "clicked" : "opened", text: plainSubject(o.subject) };
  }
  const names = new Map();
  for (const m of d.mcs) { const e = normEmail(m.email); if (e && m.name && !names.has(e)) names.set(e, { name: m.name, phone: m.phone || "" }); }
  const rows = [];
  for (const p of d.byId.values()) {
    const x = per.get(p.id) || { opens: 0, clicks: 0, last: null };
    let last = x.last;
    for (const t of p.tags.values()) if (t.at && (!last || t.at > last.at)) last = { at: t.at, kind: "tag", text: t.name };
    if (!last && p.created_at) last = { at: new Date(p.created_at).toISOString(), kind: "joined", text: "Joined Kit" };
    const ours = names.get(p.email) || {};
    rows.push({ id: p.id, name: p.first_name || ours.name || "", email: p.email || "", phone: p.phone || ours.phone || "", state: p.state, opens: x.opens, clicks: x.clicks, last });
  }
  rows.sort((a, b) => String(b.last?.at || "").localeCompare(String(a.last?.at || "")) || a.id - b.id);
  chatMemo = { of: d, rows };
  return rows;
}
// Sai 21 Dec "check the numbers" and "in opened, why clicked people?": each person is in one of three -
// clicked, opened without a click, never opened (no open and no click) - so the three add up to everyone in Kit
export const CHAT_FILTERS = { all: () => true, clicked: r => r.clicks > 0, opened: r => r.opens > 0 && !(r.clicks > 0), none: r => !r.opens && !(r.clicks > 0), gone: r => r.state !== "active", cancelled: r => r.state === "cancelled", bounced: r => r.state === "bounced" };
/** The People list: search name / email / phone, a filter, a page at a time. */
export async function kitChats({ query = "", filter = "all", offset = 0, limit = 60 } = {}) {
  const rows = await chatIndex(), f = CHAT_FILTERS[filter] || CHAT_FILTERS.all;
  const qq = String(query).trim().toLowerCase(), digits = qq.replace(/\D/g, "");
  const hit = r => !qq || r.name.toLowerCase().includes(qq) || r.email.includes(qq) || (digits.length >= 4 && r.phone.replace(/\D/g, "").includes(digits));
  const list = rows.filter(r => f(r) && hit(r));
  // review 21 Dec (pointer 31): each filter chip shows how many it holds (for the same search)
  const counts = Object.fromEntries(Object.keys(CHAT_FILTERS).map(k => [k, 0]));
  for (const r of rows) if (hit(r)) for (const k in CHAT_FILTERS) if (CHAT_FILTERS[k](r)) counts[k]++;
  return { total: list.length, counts, rows: list.slice(offset, offset + limit) };
}
/** One person's chat: who they are, Kit's tags (dated) and the emails they opened / clicked, oldest first. */
export async function kitChat(id, opts) {
  const p = (await q(`SELECT id, email, first_name, state, created_at FROM kit_people WHERE id = $1`, [id]))[0];
  if (!p) return null;
  const row = (await chatIndex()).find(r => r.id === Number(id)) || {};
  const k = await kitPerson([p.email], opts);
  return { id: Number(p.id), name: row.name || p.first_name || "", firstName: p.first_name || "", email: p.email, phone: row.phone || "", state: p.state,
    since: p.created_at ? new Date(p.created_at).toISOString() : null, tags: k?.tags || [], opens: k?.opens || [], sent: k?.sent || [], pending: k?.pending || 0, totals: k?.totals || null };
}

/** One person on the person page: Kit state, tags with dates, emails opened / clicked; plus Kit's live totals. */
export async function kitPerson(emails, { fetchImpl = fetch } = {}) {
  const ems = [...new Set(emails.map(normEmail).filter(Boolean))];
  if (!ems.length) return null;
  const people = await q(`SELECT id, email, first_name, state, created_at FROM kit_people WHERE email = ANY($1::text[])`, [ems]);
  if (!people.length) return { inKit: false };
  const ids = people.map(p => Number(p.id));
  const [tags, opens] = await Promise.all([
    q(`SELECT t.name, pt.tagged_at FROM kit_people_tags pt JOIN kit_tags t ON t.id = pt.tag_id AND t.kind = 'tag' WHERE pt.person_id = ANY($1::bigint[]) ORDER BY pt.tagged_at`, [ids]),
    q(`SELECT e.id, e.subject, e.send_at, bool_or(o.clicked) AS clicked FROM kit_opens o JOIN kit_emails e ON e.id = o.email_id
       WHERE o.person_id = ANY($1::bigint[]) GROUP BY e.id, e.subject, e.send_at ORDER BY e.send_at`, [ids])
  ]);
  // Sai 21 Dec "no email on this page, why": besides who opened, the one-off emails Kit says it SENT them (kit_sent)
  const opened = new Set(opens.map(o => Number(o.id)));
  const sent = (await q(`SELECT DISTINCT e.id, e.subject, e.send_at FROM kit_sent s JOIN kit_emails e ON e.id = s.email_id
    WHERE s.person_id = ANY($1::bigint[]) ORDER BY e.send_at`, [ids])).filter(e => !opened.has(Number(e.id)));
  // one-off emails sent since they joined Kit whose "sent to" list we haven't read yet (the next Kit read fills them)
  const joined = people.map(p => p.created_at).filter(Boolean).map(d => new Date(d).toISOString()).sort()[0] || null;
  const pending = joined ? Number((await q1(`SELECT count(*) AS n FROM kit_emails WHERE status = 'completed' AND send_at >= $1 AND send_at >= $2 AND sent_at IS NULL`, [joined, KIT_SINCE()]))?.n || 0) : 0;
  let totals = null;
  if (kitConfigured()) {
    try { totals = (await kitFetch(`/v4/subscribers/${ids[0]}/stats`, { gap: 0, fetchImpl })).subscriber?.stats || null; } catch { totals = null; }
  }
  return {
    inKit: true, people: people.map(p => ({ email: p.email, state: p.state, since: p.created_at, firstName: p.first_name || "" })),
    tags: tags.map(t => ({ name: t.name, at: t.tagged_at ? new Date(t.tagged_at).toISOString() : null })),
    opens: opens.map(o => ({ id: Number(o.id), subject: plainSubject(o.subject), at: o.send_at ? new Date(o.send_at).toISOString() : null, clicked: !!o.clicked })),
    pending,
    sent: sent.map(e => ({ id: Number(e.id), subject: plainSubject(e.subject), at: new Date(e.send_at).toISOString() })),
    totals
  };
}

export const _test = { kitFetch, kitAll, kitSearchIds, runSync, loadAll };
