// Audit 7 Dec + Kundan's 6–7 Dec messages: one test per change. Made-up people only (example.com).
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { buildBatchModel, DEFAULT_RULES, CALL_LISTS } from "../server/model.js";
import { weeklyHealth, weekOneRisk, sideOrigin, engagement } from "../server/trends.js";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const html = fs.readFileSync(path.join(ROOT, "public", "index.html"), "utf8");
const script = html.match(/<script>([\s\S]*)<\/script>\s*<\/body>/)[1];

// ---------- A small 6 Dec batch: week 1 Sunday ran, Tuesday has not ----------
const at = (date, hhmmZ, s = "00") => `${date}T${hhmmZ}:${s}Z`;
const batch = { id: 1, name: "Batch starting 6 Dec 2026", startDate: "2026-12-06" };
const meetings = [
  { id: 10, slot: "learning_p1", zoomAccount: "zoom1", meetingId: "111", startTime: "19:00", durationMin: 120 },
  { id: 11, slot: "practice_p1", zoomAccount: "zoom1", meetingId: "222", startTime: "19:30", durationMin: 60 }
];
const learners = [
  { id: 1, name: "Anu Full", email: "anu@example.com", phone: "+91 90000 00001", country: "India", status: "paid", paymentDate: "2026-11-20" },
  { id: 2, name: "Babu Short", email: "babu@example.com", phone: "+91 90000 00002", country: "India", status: "paid", paymentDate: "2026-11-20" },
  { id: 3, name: "Chandu Blink", email: "chandu@example.com", phone: "+91 90000 00003", country: "India", status: "paid", paymentDate: "2026-11-20" },
  { id: 4, name: "Divya Never", email: "divya@example.com", phone: "+91 90000 00004", country: "India", status: "paid", paymentDate: "2026-11-20" }
];
const instances = [{ uuid: "w1sun", batchMeetingId: 10, startTime: at("2026-12-06", "13:30"), endTime: at("2026-12-06", "15:30") }];
const row = (name, email, from, to) => ({ instanceUuid: "w1sun", name, email, joinTime: from, leaveTime: to });
const rows = [
  row("Anu Full", "anu@example.com", at("2026-12-06", "13:30"), at("2026-12-06", "15:30")),       // 120 min
  row("Babu Short", "babu@example.com", at("2026-12-06", "13:30"), at("2026-12-06", "13:35")),    // 5 min, left 115 min early
  row("Chandu Blink", "chandu@example.com", at("2026-12-06", "13:30"), at("2026-12-06", "13:30", "40")) // 40 seconds
];
const registrants = learners.map((l, i) => ({ meetingId: "111", registrantId: `r${i}`, email: l.email, firstName: l.name, lastName: "", phone: "" }));
const build = (rules = {}) => buildBatchModel({ batch, meetings, instances, rows, registrants, learners, links: new Map(), dnc: new Set(), rules, today: "2026-12-07" });

test("came = 1+ minute by default (Harsh's rule, audit CRITICAL 1–2)", () => {
  assert.equal(DEFAULT_RULES.attendedMinMinutes, 1);
  const m = build();
  const r = id => m.learners.find(l => l.id === id);
  assert.equal(r(1).weeksAttended, 1, "120 min came");
  assert.equal(r(2).weeksAttended, 1, "5 min came (it was 'never came' under the old 20-min rule)");
  assert.equal(r(3).weeksAttended, 0, "40 seconds is under a minute: not came");
  assert.equal(r(4).weeksAttended, 0);
});

test("the old 20-minute rule still works when an admin sets it in Setup", () => {
  const m = build({ attendedMinMinutes: 20 });
  assert.equal(m.learners.find(l => l.id === 2).weeksAttended, 0);
});

test("session 'joined' = people with 1+ minute; joinedAny keeps the under-a-minute visits (one number with the dashboard)", () => {
  const s = build().sessions.find(x => x.type === "Sunday Learning" && x.status === "Synced");
  assert.equal(s.joined, 2);
  assert.equal(s.joinedAny, 3);
});

test("a class that has not run yet is null minutes, not 0 (learner page showed '0m' for Tuesday before Tuesday)", () => {
  const w = build().learners.find(l => l.id === 1).weeks[0];
  assert.equal(w.sun, 120);
  assert.equal(w.tue, null);
  assert.equal(w.thu, null);
});

test("call lists: 3a = Paid, never came, 3b = Came before, 4 = Left class early (audit LOGIC 7; 3a/3b split 8 Dec); every row says why in plain words", () => {
  assert.deepEqual(CALL_LISTS.slice(2, 5).map(l => [l.key, l.label]), [["never_started", "Paid, never came"], ["came_before", "Came before, skipped this batch"], ["dropped_class", "Left class early"]]);
  const L = build().lists.callLists;
  const why = id => [...L.never_started, ...L.dropped_class].find(r => r.id === id)?.callWhy;
  assert.equal(why(4), "Paid, has not joined a class yet.");
  assert.equal(why(3), "Paid, has not joined a class yet.", "40 seconds = no completed minute");
  assert.match(why(2), /^Left Sunday Learning .* min before the end\. Stayed 5 min/);
  assert.ok(!L.never_started.some(r => r.id === 2), "the 5-minute person is not 'never came' any more");
});

test("'joined for N min only' names the real minutes when the rule is above 1 minute", () => {
  const L = build({ attendedMinMinutes: 20 }).lists.callLists;
  assert.equal(L.never_started.find(r => r.id === 2).callWhy, "Paid, joined for 5 min only (under 20 min does not count as came).");
});

// ---------- Dashboard (trends.js) ----------
function tiny(weeks, { phase = "Phase 1", type = "Sunday Learning", learners: ls = [] } = {}) {
  const sessions = [], sessionDetail = new Map();
  weeks.forEach((people, i) => {
    if (!people) return;
    const sid = `${phase}-${type}-${i + 1}`;
    sessions.push({ id: sid, phase, week: i + 1, type, status: "Synced" });
    sessionDetail.set(sid, { participants: Object.entries(people).map(([k, v]) => ({ personKey: k, totalMinutes: v.m, region: v.r || "India", learnerId: v.l ?? null, zoomName: k })) });
  });
  return { batch: { id: 9, startDate: "2026-12-06", shortName: "6 Dec 2026" }, sessions, sessionDetail, learners: ls };
}

test("Region filter changes the top cards (audit CRITICAL 3): India + Overseas = All when everyone has a region", () => {
  const m = tiny([{ a: { m: 60 }, b: { m: 60, r: "Overseas" }, c: { m: 60 } }]);
  const [all, ind, ov] = ["All", "India", "Overseas"].map(r => weeklyHealth(m, r).straight.cards.learning.came);
  assert.deepEqual([all, ind, ov], [3, 2, 1]);
});

test("health card says how many who joined are the flute's own paid learners (refunded left out)", () => {
  const m = tiny([{ a: { m: 60, l: 1 }, b: { m: 60, l: 2 }, c: { m: 60 } }], {
    learners: [{ id: 1, phase: "Phase 1", status: "active" }, { id: 2, phase: "Phase 1", status: "refunded" }]
  });
  const c = weeklyHealth(m).straight.cards.learning;
  assert.equal(c.came, 3);
  assert.equal(c.paid, 1);
});

test("at-risk card knows whether Tuesday/Thursday ran (audit LOGIC 5: 'skipped Tue and Thu' was impossible on day 1)", () => {
  const sun = tiny([{ a: { m: 30 }, b: { m: 90 } }]);
  assert.equal(weekOneRisk(sun).practiceHeld, false);
  assert.equal(weekOneRisk(sun).flagged, 1);
  const tue = tiny([{ a: { m: 30 } }], { type: "Tuesday Practice" });
  sun.sessions.push(...tue.sessions); for (const [k, v] of tue.sessionDetail) sun.sessionDetail.set(k, v);
  assert.equal(weekOneRisk(sun).practiceHeld, true);
  assert.equal(weekOneRisk(sun).flagged, 0, "came to Tuesday: not at risk");
});

test("engagement after one class: everyone is 'core' by arithmetic, so the page must not claim it (no fake 100%)", () => {
  const e = engagement(tiny([{ a: { m: 60 }, b: { m: 60 } }]));
  assert.equal(e.held, 1);
  assert.match(script, /e\.held < 2 \? "levels mean something after the 2nd class"/);
  assert.match(script, /\$\{e\.held > 1 \? `<em>\$\{dashPct\(l\.count, e\.total\)\}%<\/em>` : ""\}/);
});

// ---------- Kundan, 6 Dec: where the Side week-8 people came from, and their 7 Straight weeks ----------
test("side origin: every joiner sorted into one origin, the Side group split by Straight weeks, sums add up", () => {
  const m = tiny([{ s7: { m: 90, l: 1 }, s3: { m: 90, l: 2 }, s0: { m: 50, l: 3 }, old: { m: 60, l: 4 }, newS: { m: 30, l: 5 }, none: { m: 20, l: 6 }, z: { m: 15 }, blink: { m: 0, l: 7 } }], { phase: "Phase 2" });
  const ctx = {
    prevLabel: "11 Oct 2026",
    prevStraight: new Map([[1, { weeksAttended: 7, heldWeeks: 7, weeks: [1, 1, 1, 1, 1, 1, 1] }], [2, { weeksAttended: 3, heldWeeks: 7, weeks: [1, 1, 1, 0, 0, 0, 0] }],
      [3, { weeksAttended: 0, heldWeeks: 7, weeks: [0, 0, 0, 0, 0, 0, 0] }], [8, { weeksAttended: 6, heldWeeks: 7, weeks: [1, 1, 1, 1, 1, 1, 0] }]]),
    olderStraight: new Map([[4, "23 Aug 2026"]]),
    curStraight: new Set([5, 2])
  };
  const o = sideOrigin(m, ctx, {}, new Map([[1, { name: "Side Seven", phone: "+910000000001" }]]));
  assert.equal(o.weekLabel, 8);
  assert.equal(o.total, 7, "under 1 minute is left out");
  assert.deepEqual(o.origins, { side: 3, older: 1, newStraight: 1, otherPaid: 1, unmatched: 1 });
  assert.deepEqual(o.bands, { all: 1, most: 0, half: 1, few: 0, none: 1 });
  assert.deepEqual(o.groupBands, { all: 1, most: 1, half: 1, few: 0, none: 1 }, "whole previous group, also who did not come");
  assert.equal(o.restartedStraight, 1, "in the Side group and restarted Straight this batch");
  assert.deepEqual(o.olderGroups, { "23 Aug 2026": 1 });
  const seven = o.people.find(p => p.learnerId === 1);
  assert.deepEqual([seven.name, seven.straightWeeks, seven.straightPattern.join("")], ["Side Seven", 7, "1111111"]);
  assert.equal(o.people[0].origin, "side", "Side group listed first");
});

test("side origin: no Side class yet = null; counts-only call (no names) has no people", () => {
  assert.equal(sideOrigin(tiny([]), { prevStraight: new Map(), olderStraight: new Map(), curStraight: new Set() }), null);
  const o = sideOrigin(tiny([{ a: { m: 30 } }], { phase: "Phase 2" }), { prevStraight: new Map(), olderStraight: new Map(), curStraight: new Set() });
  assert.equal(o.people, undefined);
});

// ---------- The page (index.html) ----------
test("ui: no '100%' for a flute's first week on the health cards, retention table or funnel base (Kundan, 7 Dec)", () => {
  assert.match(script, /const p = c\.week != null && c\.week !== c\.firstWeek \? dashPct\(c\.came, c\.base\) : null;/);
  assert.match(script, /show !== "num" && w\.week !== 1 \?/);
  assert.match(script, /st\.label === "Paid learners in this phase" \? `<strong>\$\{fmtNum\(st\.val\)\}<\/strong>`/);
  assert.match(script, /if \(held\.length === 1\) return/, "India vs Overseas: no 100% kept after one week");
  assert.match(script, /s\.anyWeek > 1 \? Math\.round\(\(s\.retainedNow/, "Simple and Detailed: no green 100% in week 1 (audit LOGIC 6)");
});

test("ui: the Overview stays numbers-first: no added explanation sentences on the cards (user, 7 Dec)", () => {
  assert.doesNotMatch(script, /<p class="dash-recon">Learning W/);
  assert.doesNotMatch(script, /Learning → Practice → Q&A shows after the first Tuesday/);
  assert.doesNotMatch(script, /Everyone who joined the Side learning class \(1\+ min\)\. The Side group is/);
});

test("ui: Side origin card and its people page (rows and bands open the people, Viewers see counts only)", () => {
  assert.match(script, /function dashOriginHtml\(\)/);
  assert.match(script, /if \(state\.phase !== "Phase 1"\) html \+= dashOriginHtml\(\);/, "lower down the dashboard (user, 7 Dec)");
  assert.match(script, /if \(kind === "o"\) \{/);
  assert.match(script, /const go = \(origin, band\) => \(people \? `onclick="pickDashOrigin/);
});

test("ui: Region dropdown and chart chips are one filter; the flute in the menu scopes the cards (audit CRITICAL 3–4)", () => {
  assert.match(script, /state\.dash\.region = state\.region;/);
  assert.match(script, /if \(key === "region"\) state\.region = val;/);
  assert.match(script, /const showS = state\.phase !== "Phase 2", showD = state\.phase !== "Phase 1";/);
});

test("ui: phones reach every page (tab strip + More menu) and the header no longer sticks (phone test MAJOR 1)", () => {
  assert.match(html, /\.hub-tabs \{ display: flex; flex-wrap: wrap;/); // 29 Dec: the tabs wrap on phones (Sai: no sideways swipe)
  assert.match(script, /<div class="nav-pages" role="group" aria-label="Hackathon pages"/); // 29 Dec: the flute is picked on the page, the menu lists the pages once
  assert.match(html, /\.page-top \{ gap: 8px; position: relative;/);
});

test("ui: Call list tab opens the first list with people; a named list opens as asked (phone test MAJOR 2)", () => {
  assert.match(script, /openListTab\(id\) \{ state\.listsTabChosen = !!id; state\.listsTab = id \|\| "just_slipped";/);
  assert.match(script, /const firstFull = callTabs\.find\(t => t\.rows\.length\);/);
  assert.match(script, /starts week \$\{fillsLater\(t\)\}/, "review 21 Dec: a list not measured yet says when it starts, with no 0");
  assert.match(script, /go: "openListTab\('diamond'\)"/, "Showcase invites still opens its own list");
});

test("ui: call list table fits laptops (Kundan's alignment screenshot): columns fold under the name, reason wraps", () => {
  assert.match(html, /\.lists-table \.data-table tbody td\.name-cell \{ white-space: normal;/);
  assert.match(html, /@media \(max-width: 1700px\) \{\s*\.lists-table \.pv-hide, \.lists-table \.col-reg \{ display: none; \}/);
  assert.match(html, /@media \(max-width: 1999px\) \{ \.lists-table \.col-mid, \.lists-table \.col-lo \{ display: none; \} \}/);
  assert.match(html, /\.lw-views > \* \{ flex-shrink: 0; \}/, "Start calling is never squashed");
  assert.match(script, /<div class="nc-meta">/);
});

test("ui: Setup › Check names cards fit a phone; 'Not a learner' is away from Skip (phone test MAJOR 3)", () => {
  // 21 Dec UI audit: two wider cards a row on a laptop (names and emails no longer cut); one on a phone
  assert.match(html, /grid-template-columns: repeat\(auto-fill, minmax\(min\(560px, 100%\), 1fr\)\);/);
  assert.match(script, /justify-content:space-between;align-items:center;flex-wrap:wrap;">\s*<button class="btn btn-sm" \$\{busy \? "disabled" : ""\} onclick="resolveReview\(\$\{idx\}, 'not_learner'\)">/);
  assert.match(script, /item\.sessionsSeen === 1 \? "session" : "sessions"/);
});

test("ui: Sessions on a phone: weeks that ran + the next, the rest folded, filters folded (Kundan: 2nd session hidden)", () => {
  assert.match(script, /const keep = state\.sessAllWeeks \? weeks\.length : Math\.max\(1, ranIdx \+ 2\);/);
  assert.match(script, /toggleSessFilters\(\) \{/);
  assert.match(script, /<div class="sess-num">\$\{fmtNum\(s\.joined\)\} <span>joined<\/span><\/div>/, "same headline as the dashboard (1,749)");
  assert.match(script, /<div class="sess-paid">\$\{fmtNum\(paidN\)\} paid/);
});

test("ui: learner page has no stray '·' lines and a Call button on phones (user, 7 Dec)", () => {
  assert.doesNotMatch(script, /<span>·<\/span>/);
  assert.match(html, /\.lp-contact > span:not\(:last-child\)::after \{ content: "·";/);
  assert.match(script, /class="btn btn-primary lp-call" href="tel:/);
});

test("ui: search results close on an outside click and on a page change (audit TECH 21)", () => {
  assert.match(script, /if \(state\.gsearch\.q && !e\.target\.closest\("\.ab-search"\)\)/);
  assert.match(script, /state\.gsearch\.q = ""; state\.gsearch\.results = \[\]; state\.gsearch\.loading = false;/);
});

test("ui: 'Sync Zoom now' next to the freshness chips for Admins (audit TECH 24)", () => {
  assert.match(script, /onclick="runSync\('zoom'\)" title="Pull the latest Zoom reports now/);
});

test("ui: every sentence that names the came rule reads it from Setup (no hard-coded '20+ min' left)", () => {
  assert.doesNotMatch(script, /came 20\+ min|20\+ minutes\)|\(20\+ min\)/);
  assert.match(script, /const minRule = \(\) =>/);
});

test("server: the page itself is never served from cache, so a deploy shows at once", () => {
  const idx = fs.readFileSync(path.join(ROOT, "server", "index.js"), "utf8");
  assert.match(idx, /if \(file\.endsWith\("\.html"\)\) res\.set\("Cache-Control", "no-cache"\)/);
});

test("db: one-time move of the stored 20-minute rule to 1 minute; any other admin value is kept", () => {
  const db = fs.readFileSync(path.join(ROOT, "server", "db.js"), "utf8");
  assert.match(db, /UPDATE settings SET value = jsonb_set\(value, '\{attendedMinMinutes\}', '1'::jsonb\)\s*WHERE key = 'rules' AND value->>'attendedMinMinutes' = '20'/);
});

// ---------- More edge cases ----------
import { subscriptionsToLearners, FREE_PRODUCTS } from "../server/tagmango.js";

test("tagmango rows: single 'mango' object, no customer _id (keyed by email), expired still paid, pending orders ignored", () => {
  const rows = [
    { id: "a", customer: { email: "Edge@Example.com", name: " Edge Case " }, status: "expired", mango: { title: "Silver Membership" },
      orders: [{ orderedAt: "2025-01-01T00:00:00Z", status: "pending" }, { orderedAt: "2025-02-02T00:00:00Z", status: "completed" }] },
    { id: "b", customer: { email: "edge@example.com" }, status: "active", mangoes: [{ title: "Silver Membership" }, { title: "December Hackathon" }], orders: [] , subscribedAt: "2026-12-01T00:00:00Z" }
  ];
  const out = subscriptionsToLearners(rows);
  assert.equal(out.length, 1, "one person, two rows");
  assert.equal(out[0].email, "edge@example.com");
  assert.equal(out[0].name, "Edge Case");
  assert.equal(out[0].paymentDate, "2025-02-02", "pending order skipped");
  assert.equal(out[0].product, "Silver Membership · December Hackathon", "no duplicate product names");
  assert.equal(out[0].refunded, false, "expired is not refunded");
});

test("tagmango rows: product text is capped at 500 characters; only the named free product is free", () => {
  const titles = Array.from({ length: 60 }, (_, i) => ({ title: `Product number ${i} with a long name` }));
  const [l] = subscriptionsToLearners([{ id: "x", customer: { _id: "x", email: "long@example.com" }, status: "active", mangoes: titles, orders: [] }]);
  assert.ok(l.product.length <= 500);
  assert.ok(FREE_PRODUCTS.some(re => re.test("Flute Expression Mastery Introduction")));
  assert.ok(!FREE_PRODUCTS.some(re => re.test("Flute Expression Mastery - Diamond")), "the paid Diamond product is not the free one");
  assert.deepEqual(subscriptionsToLearners([]), []);
  assert.deepEqual(subscriptionsToLearners(null), []);
});

test("side origin bands: 7 = all, 5 and 6 = most, 3 and 4 = half, 1 and 2 = few, 0 = none", () => {
  const people = {}, prev = new Map();
  [7, 6, 5, 4, 3, 2, 1, 0].forEach((w, i) => { people[`p${i}`] = { m: 30, l: i + 1 }; prev.set(i + 1, { weeksAttended: w, heldWeeks: 7, weeks: [] }); });
  const o = sideOrigin(tiny([people], { phase: "Phase 2" }), { prevStraight: prev, olderStraight: new Map(), curStraight: new Set(), prevLabel: "x" });
  assert.deepEqual(o.bands, { all: 1, most: 2, half: 2, few: 2, none: 1 });
});

test("side origin picks the asked week, else the latest that ran; region filter applies", () => {
  const m = tiny([{ a: { m: 30, l: 1 } }, { a: { m: 30, l: 1 }, b: { m: 30, l: 2, r: "Overseas" } }], { phase: "Phase 2" });
  const ctx = { prevStraight: new Map(), olderStraight: new Map(), curStraight: new Set(), prevLabel: null };
  assert.equal(sideOrigin(m, ctx).week, 2);
  assert.equal(sideOrigin(m, ctx).weekLabel, 9);
  assert.equal(sideOrigin(m, ctx, { week: 1 }).total, 1);
  assert.equal(sideOrigin(m, ctx, { week: 5 }).week, 2, "a week that did not run falls back to the latest");
  assert.equal(sideOrigin(m, ctx, { region: "Overseas" }).total, 1);
  assert.equal(sideOrigin(m, ctx, { region: "India" }).total, 1);
});

test("health: people with no known region count in All but in neither India nor Overseas", () => {
  const m = tiny([{ a: { m: 60, r: "Unknown" }, b: { m: 60 } }]);
  assert.equal(weeklyHealth(m, "All").straight.cards.learning.came, 2);
  assert.equal(weeklyHealth(m, "India").straight.cards.learning.came, 1);
  assert.equal(weeklyHealth(m, "Overseas").straight.cards.learning.came, 0);
});

test("engagement by region: levels count only that region's people", () => {
  const m = tiny([{ a: { m: 60 }, b: { m: 60, r: "Overseas" } }, { a: { m: 60 } }]);
  assert.equal(engagement(m, "straight", "All").total, 2);
  assert.equal(engagement(m, "straight", "Overseas").total, 1);
  assert.equal(engagement(m, "straight", "Overseas").levels.find(l => l.key === "engaged").count, 1, "1 of 2 classes = 50%");
});

test("rows of the 7 call lists never include refunded learners, even with the 1-minute rule", () => {
  const refunded = learners.map(l => (l.id === 2 ? { ...l, status: "refunded" } : l));
  const m = buildBatchModel({ batch, meetings, instances, rows, registrants, learners: refunded, links: new Map(), dnc: new Set(), rules: {}, today: "2026-12-07" });
  assert.ok(!Object.values(m.lists.callLists).flat().some(r => r.id === 2));
});

test("do-not-contact learners are never on a call list", () => {
  const m = buildBatchModel({ batch, meetings, instances, rows, registrants, learners, links: new Map(), dnc: new Set(["email:divya@example.com"]), rules: {}, today: "2026-12-07" });
  assert.ok(!Object.values(m.lists.callLists).flat().some(r => r.id === 4));
});

test("left class early: someone who stayed to the last 30 minutes is not on list 4", () => {
  const late = [...rows.slice(0, 1), row("Babu Short", "babu@example.com", at("2026-12-06", "13:30"), at("2026-12-06", "15:05"))];
  const m = buildBatchModel({ batch, meetings, instances, rows: late, registrants, learners, links: new Map(), dnc: new Set(), rules: {}, today: "2026-12-07" });
  assert.ok(!m.lists.callLists.dropped_class.some(r => r.id === 2), "left 25 min before the end (rule: 30)");
});

test("ui: Side origin card = two bar lists in one hue; % per Straight-weeks group with 'N of M'; bars share one track width", () => {
  assert.match(script, /Came, by Straight weeks/);
  assert.match(script, /<b>\$\{dashPct\(o\.bands\[b\], o\.groupBands\[b\]\) \?\? 0\}%<\/b> · \$\{fmtNum\(o\.bands\[b\]\)\} of \$\{fmtNum\(o\.groupBands\[b\]\)\}/);
  assert.match(html, /grid-template-columns: minmax\(120px, 36%\) minmax\(40px, 1fr\) 132px;/, "fixed value column: every bar track is the same length");
  assert.match(script, /\.sort\(\(a, b\) => o\.origins\[b\] - o\.origins\[a\]\)/, "largest group first");
  assert.ok(!script.includes('dashRiskHtml() : ""') && !script.includes("const risk = dashRiskHtml()"), "Sai 21 Dec: the at-risk card is gone (the Today box opens who to call)");
  const top = script.slice(script.indexOf("function dashHealthHtml("), script.indexOf("function dashMovementHtml("));
  assert.doesNotMatch(top, /dashOriginHtml\(\)/, "the Side origin section is not at the top any more");
});

test("ui: Retention, Side Flute: 'still coming' needs a week after week 8 (no 223 · 100% in Side's first week)", () => {
  assert.match(script, /step\(`Still coming in week \$\{f\.latestSideWeek > 8 \? f\.latestSideWeek : "14"\}`, f\.latestSideRetained, f\.latestSideWeek > 8,/);
});

test("ui: tapping a health card (Learning 1,749) opens the people who joined; a 'Not held' card is not a button target", () => {
  assert.match(script, /openDashCard\(flute, type, week\) \{ state\.dash = \{ \.\.\.state\.dash, flute, type \}; showDashPick\(\{ batchId: state\.batchId, week, bucket: "came" \}\); \},/);
  assert.match(script, /const open = c\.came == null \? "disabled" : canDashPeople\(\) \? `onclick="openDashCard/);
});
