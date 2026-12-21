// Data container check (build plan project 1, 21 Dec): is every person one record across the tools?
// (1) For each tool, how many of its people we can tie to the rest by email or phone (goal: 95%), with the ones we can't
// as a list. (2) "Done when 20 random people each show one complete timeline": 20 people picked at random, and which tools
// have them - open each and compare with the tool. Read-only: only our own saved copies are read.
import { q } from "./db.js";
import { normEmail } from "./match.js";
import { adMatcher } from "./meta.js";

const PH = col => `right(regexp_replace(coalesce(${col}, ''), '\\D', '', 'g'), 10)`;
const EM = col => `lower(trim(coalesce(${col}, '')))`;
// From when the tools overlap: the first masterclass in Zoom (19 Sep) - Meta spend, sign-ups and Kit opens are read from then
export const DC_SINCE = "2026-09-19";

/** Everyone each tool knows, as Sets of "e:<email>" / "p:<last 10 digits>" keys, plus the rows behind them. */
async function sources({ gosurilaByEmail = null } = {}) {
  const [leads, sales, learners, kit, mcPeople, wa, meta] = await Promise.all([
    q(`SELECT ${EM("email")} AS e, ${PH("phone")} AS p, name, ad_id, coalesce(signed_up_day, webinar_day)::text >= '${DC_SINCE}' AS recent FROM mc_leads`),
    q(`SELECT ${EM("email")} AS e, ${PH("phone")} AS p, name, paid_on::text AS day FROM mc_sales WHERE paid_on >= '${DC_SINCE}'`),
    q(`SELECT id, ${EM("email")} AS e, ${PH("phone")} AS p, name, payment_date >= '${DC_SINCE}' AS recent FROM learners WHERE status = 'paid'`),
    q(`SELECT ${EM("email")} AS e, ${PH("phone")} AS p, first_name AS name, state FROM kit_people`).catch(() => []),
    q(`SELECT ${EM("p.v->>'email'")} AS e, ${PH("p.v->>'phone'")} AS p, p.v->>'name' AS name, (p.v->>'joined')::boolean AS joined, (p.v->>'registered')::boolean AS registered
       FROM mc_report r, jsonb_array_elements(r.people) AS p(v) WHERE r.key <> '_meta'`).catch(() => []),
    q(`SELECT ${PH("phone")} AS p, learner_id FROM wa_threads`).catch(() => []),
    q(`SELECT DISTINCT ad_id FROM mc_meta_daily`).catch(() => [])
  ]);
  const keys = r => [r.e && r.e.includes("@") ? "e:" + normEmail(r.e) : null, r.p && r.p.length === 10 ? "p:" + r.p : null].filter(Boolean);
  const setOf = rows => { const s = new Set(); for (const r of rows) for (const k of keys(r)) s.add(k); return s; };
  return { leads, sales, learners, kit, mcPeople, wa, meta, keys, setOf, gosurilaByEmail,
    sets: { signup: setOf(leads), zoomMc: setOf(mcPeople.filter(x => x.joined)), sale: setOf(sales), tagmango: setOf(learners), kit: setOf(kit), whatsapp: new Set(wa.filter(x => x.p).map(x => "p:" + x.p)),
      gosurila: new Set([...(gosurilaByEmail ? gosurilaByEmail.keys() : [])].map(e => "e:" + normEmail(e))) } };
}

// [key, what is checked, the tool's rows, test "tied to the rest"]
function checks(S) {
  const matchAd = adMatcher(S.meta.map(a => a.ad_id));
  const tied = (r, ...sets) => S.keys(r).some(k => sets.some(set => set.has(k)));
  const others = S.sets;
  return [
    ["meta", "Sign-ups since 19 Sep from a Meta ad, ad found in Meta", S.leads.filter(l => l.recent && /^\d{14,}$/.test(String(l.ad_id || "").trim())), l => !!matchAd(l.ad_id)],
    ["zoom", "Masterclass attendees (Zoom) who filled a sign-up form", S.mcPeople.filter(x => x.joined), x => x.registered || tied(x, others.signup)],
    ["sales", "Silver buyers since 19 Sep seen in a sign-up or a masterclass", S.sales, x => tied(x, others.signup, others.zoomMc)],
    ["tagmango", "Hackathon learners who paid since 19 Sep, in the sales sheet, a sign-up or Kit", S.learners.filter(x => x.recent), x => tied(x, others.sale, others.signup, others.kit)],
    ["kit", "People in Kit who signed up, came, bought or are learners", S.kit.filter(x => x.state === "active"), x => tied(x, others.signup, others.zoomMc, others.sale, others.tagmango)],
    ["gosurila", "Hackathon learners who paid since 19 Sep with a GoSurila account", S.gosurilaByEmail ? S.learners.filter(x => x.recent) : [], x => tied(x, others.gosurila)],
    ["whatsapp", "WhatsApp chats linked to a learner", S.wa, x => x.learner_id != null]
  ];
}

const one = rows => { const seen = new Set(), out = []; for (const r of rows) { const k = (r.e && r.e.includes("@") ? r.e : "") || r.p || ""; if (!k || seen.has(k)) continue; seen.add(k); out.push(r); } return out; };

/** Per tool: people, tied, % and up to 20 not tied (the full list comes from unmatchedOf). */
export async function dataCheck(opts = {}) {
  const S = await sources(opts);
  return {
    at: new Date().toISOString(),
    checks: checks(S).map(([key, label, rows, ok]) => {
      const people = one(rows), bad = people.filter(r => !ok(r));
      return { key, label, people: people.length, tied: people.length - bad.length, pct: people.length ? Math.round(((people.length - bad.length) / people.length) * 1000) / 10 : null };
    })
  };
}

/** The people one check could not tie, for a worklist (newest last as they come; at most 2,000). */
export async function unmatchedOf(key, opts = {}) {
  const S = await sources(opts);
  const c = checks(S).find(([k]) => k === key);
  if (!c) return null;
  return one(c[2]).filter(r => !c[3](r)).slice(0, 2000).map(r => ({ name: r.name || "", email: r.e || "", phone: r.p || "", adId: r.ad_id || undefined, day: r.day || undefined }));
}

/** 20 people at random (from anyone any tool knows), and which tools have them. */
export async function randomPeople(n = 20, opts = {}) {
  const S = await sources(opts);
  // people since the tools overlap (the old free-webinar list is 400k+ sign-ups that no other tool has)
  const pool = one([...S.leads.filter(l => l.recent), ...S.sales, ...S.learners.filter(l => l.recent), ...S.mcPeople]).filter(r => r.e && r.e.includes("@"));
  const pick = [];
  const used = new Set();
  while (pick.length < Math.min(n, pool.length)) { const i = Math.floor(Math.random() * pool.length); if (!used.has(i)) { used.add(i); pick.push(pool[i]); } }
  const matchAd = adMatcher(S.meta.map(a => a.ad_id));
  // the person's other email / phone, as the tools tie them together (a sign-up row carries both): key -> keys
  const near = new Map(), adKeys = new Set();
  for (const rows of [S.leads, S.sales, S.learners, S.mcPeople]) for (const x of rows) {
    const ks = S.keys(x);
    for (const k of ks) { const set = near.get(k) || near.set(k, new Set()).get(k); ks.forEach(o => set.add(o)); }
    if (rows === S.leads && matchAd(x.ad_id)) ks.forEach(k => adKeys.add(k));
  }
  return pick.map(r => {
    const allKeys = new Set(S.keys(r));
    for (const k of [...allKeys]) for (const o of near.get(k) || []) allKeys.add(o);
    const hasAny = set => [...allKeys].some(k => set.has(k));
    const ad = hasAny(adKeys);
    return { name: r.name || "", email: r.e, phone: [...allKeys].find(k => k.startsWith("p:"))?.slice(2) || "",
      tools: { signup: hasAny(S.sets.signup), metaAd: ad, zoom: hasAny(S.sets.zoomMc), sale: hasAny(S.sets.sale), tagmango: hasAny(S.sets.tagmango), kit: hasAny(S.sets.kit), gosurila: hasAny(S.sets.gosurila), whatsapp: hasAny(S.sets.whatsapp) } };
  });
}
export const _test = { checks, one };
