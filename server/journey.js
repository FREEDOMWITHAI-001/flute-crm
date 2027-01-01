// One person's journeys (moved out of index.js on 21 Dec so the assistant reads the same thing as the pages):
// a learner's Hackathon timeline (GET /api/learners/:id/journey) and one person from start to end (GET /api/person).
// Read-only.
import { q } from "./db.js";
import * as store from "./store.js";
import { CALL_LISTS } from "./model.js";
import { normEmail, phoneKey } from "./match.js";
import { gosurilaNow, exerciseTitle } from "./gosurila.js";
import * as mc from "./masterclass.js";
import * as kit from "./kit.js";

/** A learner's Hackathon timeline, newest first: calls, marks, nudges, life events and sessions, with counts. */
export async function learnerJourney(id) {
  const calls = await q(`SELECT id, outcome, reason, follow_up::text AS "followUp", note, caller_name AS "by", called_at AS "at" FROM call_logs WHERE learner_id = $1`, [id]);
  const acts = await q(`SELECT id, channel, action, note, by_name AS "by", created_at AS "at" FROM activity_logs WHERE learner_id = $1`, [id]);
  const nudges = await q(`SELECT status, error, link, call_list AS "callList", for_sunday::text AS "forSunday", by_name AS "by", coalesce(sent_at, created_at) AS "at" FROM nudges WHERE learner_id = $1 AND status <> 'sending'`, [id]);
  // Which list's message it was (8 Dec: every call list can send its own template)
  const nudgeTitle = x => (!x.callList || x.callList === "just_slipped" ? "WhatsApp: nudge sent (missed Sunday)" : `WhatsApp sent (${CALL_LISTS.find(l => l.key === x.callList)?.label || x.callList})`);
  const sessions = await store.learnerSessions(id);
  const life = await store.learnerLifeEvents(id);
  const cnt = (ch, a) => acts.filter(x => x.channel === ch && (!a || x.action === a)).length;
  const counts = {
    calls: calls.length,
    whatsapp: cnt("whatsapp") + nudges.filter(n => n.status === "sent").length,
    emailsSent: cnt("email", "Sent an email"), emailsOpened: cnt("email", "They opened it"), emailsClicked: cnt("email", "They clicked a link"), emailsReplied: cnt("email", "They replied"),
    meetings: cnt("meeting"), notes: cnt("note"),
    sessions: sessions.filter(s => s.came).length,
    missedSundays: life.filter(x => x.kind === "missed").length,
    registrations: life.filter(x => x.kind === "registered").length
  };
  const items = [
    ...calls.map(x => ({ kind: "call", at: new Date(x.at).toISOString(), title: `Call: ${x.outcome}`, detail: [x.reason, x.followUp ? `follow up ${x.followUp}` : null].filter(Boolean).join(" · "), note: x.note, by: x.by })),
    ...acts.map(x => ({ kind: x.channel, at: new Date(x.at).toISOString(), title: x.channel === "note" ? "Note" : `${{ whatsapp: "WhatsApp", email: "Email", meeting: "Meeting" }[x.channel]}: ${x.action}`, note: x.note, by: x.by })),
    ...nudges.map(x => ({ kind: "whatsapp", at: new Date(x.at).toISOString(), title: x.status === "sent" ? nudgeTitle(x) : "WhatsApp: nudge failed", detail: x.status === "sent" ? `for Sunday ${x.forSunday} · ${x.link}` : x.error, by: x.by })),
    ...life,
    ...sessions.map(s => ({ kind: "session", at: new Date(`${s.date}T${/^\d{1,2}:\d{2}$/.test(s.startTime || "") ? s.startTime.padStart(5, "0") : "00:00"}:00+05:30`).toISOString(), title: `${s.came ? "Came to" : "Joined"} ${s.type}, week ${s.week}`, detail: `${s.minutes} min · ${s.batch} batch`, came: s.came }))
  ].sort((a, b) => b.at.localeCompare(a.at));
  return { counts, items };
}

/**
 * The person journey's order: oldest first by the real time (Kundan 22 Dec: a TagMango payment showed after the day's
 * later lines). The times come written in different ways (UTC "Z", "+05:30", a day at 23:59), so they are compared as
 * times, not as text. A purchase known only by its date (no time) sorts just after that day's masterclass line (IST day),
 * or at the end of the day when there was no masterclass that day. Same time: the order they came in.
 */
export function personOrder(items) {
  const ms = x => { const t = Date.parse(x.at); return Number.isFinite(t) ? t : 0; };
  const istDay = t => new Date(t + 330 * 60_000).toISOString().slice(0, 10);
  const mcAt = new Map(); // IST day -> the last masterclass line of that day
  for (const x of items) if (x.key && (x.kind === "masterclass" || x.kind === "missed")) { const t = ms(x), d = istDay(t); if (!(mcAt.get(d) >= t)) mcAt.set(d, t); } // a masterclass line has its key (a missed Hackathon Sunday has none)
  const key = x => {
    const t = ms(x);
    if (!((x.kind === "paid" || x.kind === "free") && (x.dateOnly || /T00:00:00/.test(String(x.at))))) return t;
    const d = istDay(t);
    return mcAt.has(d) ? mcAt.get(d) + 1 : Date.parse(`${d}T23:59:00+05:30`);
  };
  return items.map((x, i) => [key(x), i, x]).sort((a, b) => a[0] - b[0] || a[1] - b[1]).map(r => r[2]);
}

/**
 * One person from start to end, oldest first (Sai 18 Dec): masterclass sign-ups, masterclasses, purchases, the Hackathon
 * journey when the same email/phone is a learner, Kit, GoSurila and WhatsApp. null when neither an email nor a phone is given.
 */
export async function personTimeline({ email = "", phone = "" } = {}) {
  email = String(email || "").trim(); phone = String(phone || "").trim();
  const person = await mc.personJourney({ email, phone });
  if (!person) return null;
  const ids = [...new Set([...person.ids, normEmail(email) && "e:" + normEmail(email), phoneKey(phone) && "p:" + phoneKey(phone)].filter(Boolean))];
  const ems = ids.filter(k => k.startsWith("e:")).map(k => k.slice(2)), phs = ids.filter(k => k.startsWith("p:")).map(k => k.slice(2));
  const learners = await q(`SELECT id, name FROM learners
    WHERE lower(trim(coalesce(email, ''))) = ANY($1::text[]) OR right(regexp_replace(coalesce(phone, ''), '\\D', '', 'g'), 10) = ANY($2::text[]) ORDER BY id`, [ems.length ? ems : ["-"], phs.length ? phs : ["-"]]);
  const hack = [];
  for (const l of learners) hack.push(...(await learnerJourney(l.id)).items.map(x => ({ ...x, learnerId: l.id })));
  // One purchase, one line: the sales sheet row and the TagMango payment of the same day are the same purchase
  const istDay = at => new Date(new Date(at).getTime() + 330 * 60_000).toISOString().slice(0, 10);
  const sales = person.items.filter(x => x.sale);
  // 22 Dec audit: only the same product (a Silver sheet row never merges into a flute purchase), and a sheet row paid on
  // Razorpay / Direct (Rs 0 in the sheet, the money from the gateway) keeps its own title - it was shown as "Paid on TagMango"
  const silverish = t => /silver|foundation/i.test(String(t || ""));
  for (const x of hack.filter(x => x.kind === "paid")) {
    const same = sales.find(s => !s.merged && istDay(s.at) === istDay(x.at) && silverish(s.product) === silverish(`${x.title} ${x.detail}`));
    if (!same) continue;
    if (same.outside) { x.title = same.title; x.detail = [same.detail, x.detail ? `TagMango: ${x.detail}` : ""].filter(Boolean).join(" · "); }
    else x.detail = [x.detail, same.detail].filter(Boolean).join(" · ");
    same.merged = true;
  }
  // 2nd audit 22 Dec: a TagMango "paid" line with a free-coupon sheet row within 3 days is the free Silver (not a purchase):
  // one "Got Silver free (coupon)" line, not "Bought" next to "free"; and the same free row twice (sheet duplicates) shows once
  const frees = person.items.filter(x => x.kind === "free");
  for (const x of hack.filter(x => x.kind === "paid" && silverish(`${x.title} ${x.detail}`))) {
    const fr = frees.find(f => !f.merged && Math.abs(Date.parse(istDay(f.at)) - Date.parse(istDay(x.at))) <= 3 * 864e5);
    if (!fr) continue;
    Object.assign(x, { kind: "free", tag: "Free", title: fr.title, detail: [fr.detail, x.detail ? `TagMango: ${x.detail}` : ""].filter(Boolean).join(" · ") });
    fr.merged = true;
  }
  const seenFree = new Set();
  for (const f of frees) { const k = `${istDay(f.at)}|${f.title}|${f.detail}`; if (seenFree.has(k)) f.merged = true; else seenFree.add(k); }
  // Kit (email): tags added and emails opened / clicked, on the same timeline (read from our saved copy)
  const kitP = await kit.kitPerson(ems).catch(() => null);
  const kitItems = kitP && kitP.inKit ? [
    ...kitP.tags.filter(t => t.at).map(t => ({ kind: "tag", at: t.at, title: `Kit tag added: ${t.name}` })),
    // Sai 21 Dec "all journeys must be better": the email's id (to open it as sent), subject and what they did with it
    ...kitP.opens.filter(o => o.at).map(o => ({ kind: "mail", at: o.at, mailId: o.id, subject: o.subject, mail: o.clicked ? "clicked" : "opened", title: `${o.clicked ? "Opened and clicked" : "Opened"} the email "${o.subject}"` })),
    ...(kitP.sent || []).map(o => ({ kind: "mail", at: o.at, mailId: o.id, subject: o.subject, mail: "sent", title: `Sent the email "${o.subject}"`, detail: "not opened" }))
  ] : [];
  // GoSurila (Data container, 21 Dec): account made, videos watched (one line a day), each evaluation with its score
  const g = await gosurilaNow().catch(() => null);
  const gsP = g && g.data && g.data.byEmail ? ems.map(e => g.data.byEmail.get(e)).find(Boolean) : null;
  const gsItems = [];
  let gosurila = null;
  if (gsP) {
    const cat = g.data.catalog || { steps: [], exercises: [] }, iso = m => new Date(m * 60000).toISOString();
    gosurila = { activated: !!gsP.activated, videos: gsP.videos || 0, evals: gsP.evals || 0, bestScore: gsP.bestScore ?? null,
      firstVideoAt: gsP.firstVideoAt || null, lastVideoAt: gsP.lastVideoAt || null, lastEvalAt: gsP.lastEvalAt || null, since: gsP.createdAt || null,
      activeDays: (gsP.a || []).length };
    if (gsP.createdAt) gsItems.push({ kind: "app", at: new Date(gsP.createdAt).toISOString(), title: "Made a GoSurila account" });
    const days = new Map();
    for (const [si, m] of gsP.v || []) { const at = iso(m), d = istDay(at); (days.get(d) || days.set(d, []).get(d)).push({ at, name: (cat.steps[si] || {}).name || "a video" }); }
    for (const vs of days.values()) {
      const names = [...new Set(vs.map(v => v.name))];
      gsItems.push({ kind: "app", at: vs[0].at, title: names.length === 1 ? `Watched "${names[0]}" on GoSurila` : `Watched ${names.length} GoSurila videos`, detail: names.length > 1 ? names.slice(0, 6).join(" · ") + (names.length > 6 ? " …" : "") : "" });
    }
    for (const [ei, sc, m] of gsP.e || []) gsItems.push({ kind: "app", at: iso(m), title: `GoSurila evaluation: ${exerciseTitle((cat.exercises[ei] || {}).name) || "an exercise"}` /* F16: no upload file names */, detail: sc != null ? `score ${sc}` : "" });
  }
  // WhatsApp (Data container, 21 Dec): every message with this number, ours with sent / delivered / read (from AiSensy)
  const wa = phs.length ? await q(`SELECT m.dir, m.kind, m.body, m.template_name AS template, m.status, m.fail_reason AS fail, m.sent_by_name AS "byName", m.created_at AS at
    FROM wa_messages m JOIN wa_threads t ON t.id = m.thread_id WHERE right(regexp_replace(t.phone, '\\D', '', 'g'), 10) = ANY($1::text[]) ORDER BY m.created_at`, [phs]).catch(() => []) : [];
  const WA_ST = { sent: "sent", delivered: "delivered", read: "read", failed: "failed" };
  const waItems = wa.map(m => ({ kind: "whatsapp", at: new Date(m.at).toISOString(),
    title: m.dir === "in" ? `WhatsApp from them: ${String(m.body || "").slice(0, 90)}` : `WhatsApp ${WA_ST[m.status] || "sent"}: ${String(m.template || m.body || "").slice(0, 90)}`,
    detail: [m.dir === "out" && m.byName ? `by ${m.byName}` : "", m.status === "failed" && m.fail ? m.fail : ""].filter(Boolean).join(" · ") }));
  // Diamond showcases (Sai 29 Dec "any lead I open, I need the journey"): registered and came, with minutes
  let showItems = [];
  try {
    const { ceoSettings } = await import("./ceo.js");
    const re = new RegExp((await ceoSettings()).showcasePattern, "i");
    const webs = (await q(`SELECT uuid, webinar_id, topic, start_time FROM mc_webinars`)).filter(w => re.test(w.topic || ""));
    if (webs.length && ems.length) {
      const regs = await q(`SELECT webinar_id, min(create_time) AS at FROM mc_registrants WHERE webinar_id = ANY($1::text[]) AND lower(trim(email)) = ANY($2::text[]) GROUP BY 1`, [webs.map(w => w.webinar_id), ems]).catch(() => []);
      const parts = await q(`SELECT uuid, join_time, leave_time FROM mc_participants WHERE uuid = ANY($1::text[]) AND lower(trim(email)) = ANY($2::text[])`, [webs.map(w => w.uuid), ems]);
      for (const r of regs) { const w = webs.find(x => x.webinar_id === r.webinar_id); showItems.push({ kind: "showcase", tag: "Showcase", at: new Date(r.at || w.start_time).toISOString(), title: `Registered for the Diamond showcase "${w.topic}"` }); }
      const byRun = new Map();
      for (const p of parts) { const m = Math.max(0, (Date.parse(p.leave_time) - Date.parse(p.join_time)) / 60000); byRun.set(p.uuid, (byRun.get(p.uuid) || 0) + m); }
      for (const [uuid, m] of byRun) { if (m < 1) continue; const w = webs.find(x => x.uuid === uuid); showItems.push({ kind: "showcase", tag: "Showcase", at: new Date(w.start_time).toISOString(), title: `Came to the Diamond showcase "${w.topic}"`, detail: `${Math.round(m)} min` }); }
    }
  } catch { showItems = []; }
  // Flute dispatch (Sai 29 Dec "the journey anywhere we click on a person"): each flute order from the FWAI CRM copy -
  // ordered, shipped (vendor, courier, tracking), delivered / returned / refunded
  const fluteItems = [];
  const orders = await q(`SELECT stage, flute_type, vendor, courier, tracking, order_date::text AS order_date, ship_date::text AS ship_date, delivery_date::text AS delivery_date, created_at
    FROM dispatch_orders WHERE lower(trim(coalesce(email, ''))) = ANY($1::text[]) OR right(regexp_replace(coalesce(phone, ''), '\\D', '', 'g'), 10) = ANY($2::text[])`,
    [ems.length ? ems : ["-"], phs.length ? phs : ["-"]]).catch(() => []);
  const dayAt = (d, hm) => `${d}T${hm}:00+05:30`;
  for (const o of orders) {
    const flute = o.flute_type || "a flute";
    const ordered = o.order_date || (o.created_at ? istDay(o.created_at) : null);
    if (ordered) fluteItems.push({ kind: "flute", tag: "Flute", at: dayAt(ordered, "00:01"), dateOnly: true, title: `Flute order: ${flute}`, detail: `now: ${o.stage || "no stage"}` });
    if (o.ship_date) fluteItems.push({ kind: "flute", tag: "Flute", at: dayAt(o.ship_date, "00:02"), dateOnly: true, title: `Flute shipped: ${flute}`,
      detail: [o.vendor ? `vendor ${o.vendor}` : "", o.courier, o.tracking ? `tracking ${o.tracking}` : ""].filter(Boolean).join(" · ") });
    if (o.delivery_date && o.stage === "Delivered") fluteItems.push({ kind: "flute", tag: "Flute", at: dayAt(o.delivery_date, "00:03"), dateOnly: true, title: `Flute delivered: ${flute}`,
      detail: o.ship_date ? (n => `${n} day${n === 1 ? "" : "s"} after shipping`)(Math.round((Date.parse(o.delivery_date) - Date.parse(o.ship_date)) / 864e5)) : "" });
  }
  const items = personOrder([...person.items.filter(x => !x.merged), ...hack, ...kitItems, ...gsItems, ...waItems, ...showItems, ...fluteItems]);
  return { name: person.name || learners[0]?.name || "", email: person.email || email, phone: person.phone || phone, learners, counts: person.counts, items, kit: kitP, gosurila };
}
