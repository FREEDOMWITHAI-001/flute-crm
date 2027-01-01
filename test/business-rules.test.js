// BUSINESS RULES: what Kundan, Harsh and Sai decided. Each test names who decided it and when.
// These tests stand apart from the feature tests on purpose: a revert, merge or rewrite that quietly changes
// one of these rules must fail HERE. Change a rule only when the team decides it, and update the test with
// the new decision and its date. (7 Dec: the 3 Dec Side Flute rule was undone together with its own tests,
// and nothing failed. This file exists so that can't happen again.)
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { buildBatchModel, DEFAULT_RULES } from "../server/model.js";
import { FREE_PRODUCTS } from "../server/tagmango.js";
import { weeklyHealth } from "../server/trends.js";
import { summarize as gsSummarize, learnersInGosurila } from "../server/gosurila.js";
import { nameEmailMatch, buildLearnerIndex, resolveIdentity, suggestLearners } from "../server/match.js";
import { ZoomClient } from "../server/zoom.js";
import net from "node:net";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const html = fs.readFileSync(path.join(ROOT, "public", "index.html"), "utf8");

// Two batches: A (earlier) and B (now). In B, Side Flute = A's Straight group continuing.
const A = { id: 1, name: "A", startDate: "2026-10-11" };
const B = { id: 2, name: "B", startDate: "2026-12-06" };
const addDays = (d, n) => new Date(Date.parse(d + "T00:00:00Z") + n * 864e5).toISOString().slice(0, 10);
const sunday = (batch, w) => addDays(batch.startDate, (w - 1) * 7);
const at = (date, hhmm) => `${date}T${hhmm}:00Z`;
const learners = [
  { id: 1, name: "Came To Side", email: "r1@x.in", status: "paid", paymentDate: "2026-10-01" },      // A Straight → came to B Side
  { id: 2, name: "Never Came To Side", email: "r2@x.in", status: "paid", paymentDate: "2026-10-02" }, // A Straight → nothing in B
  { id: 3, name: "Restarted Straight", email: "r3@x.in", status: "paid", paymentDate: "2026-10-03" }, // A Straight → B Straight again
  { id: 4, name: "Refunded In A", email: "r4@x.in", status: "refunded", paymentDate: "2026-10-04" },  // A Straight, refunded
  { id: 5, name: "New In B", email: "r5@x.in", status: "paid", paymentDate: "2026-12-01" },           // B Straight only
  { id: 6, name: "One Minute", email: "r6@x.in", status: "paid", paymentDate: "2026-12-02" }          // B Straight, stayed 1 min
];
// minutes per Sunday: a = A Straight, b1 = B Straight, b2 = B Side
const plan = {
  "r1@x.in": { a: [1, 2, 3, 4, 5, 6, 7], b2: [1] },
  "r2@x.in": { a: [1, 2, 3, 4, 5, 6, 7] },
  "r3@x.in": { a: [1, 2], b1: [1] },
  "r4@x.in": { a: [1] },
  "r5@x.in": { b1: [1] },
  "r6@x.in": { b1: [1], oneMinute: true }
};
function build(rules = {}) {
  const meetingsA = [{ id: 10, slot: "learning_p1", zoomAccount: "z", meetingId: "A1", startTime: "19:00", durationMin: 90 }];
  const meetingsB = [
    { id: 20, slot: "learning_p1", zoomAccount: "z", meetingId: "B1", startTime: "19:00", durationMin: 90 },
    { id: 21, slot: "learning_p2", zoomAccount: "z", meetingId: "B2", startTime: "21:00", durationMin: 90 }
  ];
  const instA = [], instB = [], rowsA = [], rowsB = [];
  for (let w = 1; w <= 7; w++) instA.push({ uuid: `A-${w}`, batchMeetingId: 10, startTime: at(sunday(A, w), "13:30"), endTime: at(sunday(A, w), "15:00") });
  instB.push({ uuid: "B1-1", batchMeetingId: 20, startTime: at(sunday(B, 1), "13:30"), endTime: at(sunday(B, 1), "15:00") });
  instB.push({ uuid: "B2-1", batchMeetingId: 21, startTime: at(sunday(B, 1), "15:30"), endTime: at(sunday(B, 1), "17:00") });
  for (const [email, p] of Object.entries(plan)) {
    const name = learners.find(l => l.email === email).name;
    const leave = p.oneMinute ? "13:31" : "15:00";
    for (const w of p.a || []) rowsA.push({ instanceUuid: `A-${w}`, name, email, joinTime: at(sunday(A, w), "13:30"), leaveTime: at(sunday(A, w), "15:00") });
    for (const w of p.b1 || []) rowsB.push({ instanceUuid: `B1-${w}`, name, email, joinTime: at(sunday(B, w), "13:30"), leaveTime: at(sunday(B, w), leave) });
    for (const w of p.b2 || []) rowsB.push({ instanceUuid: `B2-${w}`, name, email, joinTime: at(sunday(B, w), "15:30"), leaveTime: at(sunday(B, w), "17:00") });
  }
  const base = { links: new Map(), dnc: new Set(), learners, registrants: [], rules: { ...DEFAULT_RULES, ...rules }, today: "2026-12-07" };
  const a = buildBatchModel({ ...base, batch: A, meetings: meetingsA, instances: instA, rows: rowsA, prevBatchPhase1People: new Set() });
  const prevP1 = new Set(a.learners.filter(l => l.phase === "Phase 1").map(l => `learner:${l.id}`));
  const bInput = { ...base, batch: B, meetings: meetingsB, instances: instB, rows: rowsB, prevBatchPhase1People: prevP1 };
  const b = buildBatchModel(bInput);
  b.__input = bInput;
  return { a, b };
}
const inFlute = (m, phase) => m.learners.filter(l => l.phase === phase && l.status !== "refunded").map(l => l.id).sort();

// ---- Came (attended) ----

test("RULE came = 1+ minute in a class (Harsh, 3 Dec; audit 7 Dec: one rule on every screen)", () => {
  assert.equal(DEFAULT_RULES.attendedMinMinutes, 1);
  const { b } = build();
  const oneMin = b.learners.find(l => l.id === 6);
  assert.equal(oneMin.weeksAttended, 1, "1 minute in the class counts as came");
});

// ---- Side Flute paid (Kundan, 3 Dec; restored 7 Dec after it was reverted) ----

test("RULE Side Flute paid = the previous batch's WHOLE Straight paid group (Kundan, 3 Dec)", () => {
  const { b } = build();
  // 1 came to Side, 2 never came to Side: BOTH are Side paid. 3 restarted Straight (Straight only). 4 refunded.
  assert.deepEqual(inFlute(b, "Phase 2"), [1, 2]);
  assert.equal(b.batch.phaseSummary.All.p2.paid, 2);
});

test("RULE Side paid is NOT only the people who came to a Side class (the 238 bug, 7 Dec)", () => {
  const { b } = build();
  const cameToSide = b.learners.filter(l => l.phase === "Phase 2" && l.weeksAttended > 0).length;
  assert.equal(cameToSide, 1);
  assert.ok(b.batch.phaseSummary.All.p2.paid > cameToSide, "Side paid must include those who have not come to Side yet");
});

test("RULE someone who restarts Straight is counted in Straight only, never in both flutes (3 Dec)", () => {
  const { b } = build();
  assert.ok(inFlute(b, "Phase 1").includes(3));
  assert.ok(!inFlute(b, "Phase 2").includes(3));
  assert.equal(b.batch.phaseSummary.All.p2.restartedStraight, 1);
  const ids = b.learners.map(l => l.id);
  assert.equal(new Set(ids).size, ids.length, "nobody appears twice in a batch");
});

test("RULE Side paid = previous Straight paid − restarted Straight (the sum must add up)", () => {
  const { a, b } = build();
  const prevStraightPaid = a.batch.phaseSummary.All.p1.paid;
  const s = b.batch.phaseSummary.All.p2;
  assert.equal(s.paid, prevStraightPaid - s.restartedStraight);
});

test("RULE refunded people are never counted as paid", () => {
  const { a, b } = build();
  assert.ok(!inFlute(a, "Phase 1").includes(4));
  assert.ok(!inFlute(b, "Phase 2").includes(4));
});

test("RULE Side people who never came are on 'Paid, never came' with a Side sentence (3 Dec)", () => {
  const { b } = build();
  const p = b.learners.find(l => l.id === 2);
  assert.equal(p.callGroup, "never_started");
  assert.match(p.callWhy, /last batch's Straight Flute/);
});

// ---- Call lists (audit 7 Dec, LOGIC 7) ----

test("RULE call list order: 1 Missed last week, 2 Stopped after 3+, 3a Paid never came, 3b Came before, 4 Left class early (audit 7 Dec, split 8 Dec)", () => {
  const order = [...html.matchAll(/\{ key: "(\w+)", n: "?(\w+)"?, label: "([^"]+)"/g)].map(m => `${m[2]} ${m[1]} ${m[3]}`);
  assert.deepEqual(order.slice(0, 5), [
    "1 just_slipped Missed last week",
    "2 slipping Stopped after 3+ weeks",
    "3a never_started Paid, never came",
    "3b came_before Came before, skipped this batch",
    "4 dropped_class Left class early"
  ]);
  assert.match(html, /const PRIORITY_CALL_KEYS = \["just_slipped", "slipping", "never_started", "came_before", "dropped_class"\]/);
});

// ---- Audit 7 Dec (evening PDF), fixed 8 Dec ----

test("RULE 'Paid, never came' is two lists: 3a never came to any class, 3b came to Straight in an earlier batch (audit 7 Dec)", () => {
  const { a, b } = build();
  const earlierStraightCame = new Map(a.learners.filter(l => l.phase === "Phase 1" && l.weeksAttended > 0).map(l => [l.id, A.startDate]));
  const b2 = buildBatchModel({ ...b.__input, earlierStraightCame });
  const p = b2.learners.find(l => l.id === 2); // came 7 weeks of A's Straight, nothing in B
  assert.equal(p.callGroup, "came_before");
  assert.match(p.callWhy, /Came to Straight Flute in the 11 Oct 2026 batch\. Not in a Side Flute class yet\./);
  assert.ok(b2.lists.callLists.came_before.some(r => r.id === 2));
  assert.ok(!b2.lists.callLists.never_started.some(r => r.id === 2), "never in both lists");
});

test("RULE lists 3a and 3b put the newest payment first (audit 7 Dec)", () => {
  const ppl = [{ id: 1, name: "Old", email: "o@x.in", status: "paid", paymentDate: "2026-11-01" }, { id: 2, name: "New", email: "n@x.in", status: "paid", paymentDate: "2026-12-04" }, { id: 3, name: "Came", email: "c@x.in", status: "paid", paymentDate: "2026-11-20" }];
  const m = buildBatchModel({ batch: B, links: new Map(), dnc: new Set(), learners: ppl, rules: DEFAULT_RULES, today: "2026-12-07",
    meetings: [{ id: 20, slot: "learning_p1", zoomAccount: "z", meetingId: "B1", startTime: "19:00", durationMin: 90 }],
    instances: [{ uuid: "B1-1", batchMeetingId: 20, startTime: at(sunday(B, 1), "13:30"), endTime: at(sunday(B, 1), "15:00") }],
    rows: [{ instanceUuid: "B1-1", name: "Came", email: "c@x.in", joinTime: at(sunday(B, 1), "13:30"), leaveTime: at(sunday(B, 1), "15:00") }],
    registrants: [{ meetingId: "B1", registrantId: "r1", email: "o@x.in" }, { meetingId: "B1", registrantId: "r2", email: "n@x.in" }, { meetingId: "B1", registrantId: "r3", email: "c@x.in" }] });
  assert.deepEqual(m.lists.callLists.never_started.map(r => r.name), ["New", "Old"]);
});

test("RULE staff and test buyers are not learners: team email domains and test names, an Admin can override (audit 7 Dec)", async () => {
  const { isStaff, autoStaffReason } = await import("../server/staff.js");
  assert.ok(isStaff({ id: 1, name: "Ganesh kadali", email: "ganesh.kadali@freedomwithai.com" }));
  assert.ok(isStaff({ id: 2, name: "HarshTEst", email: "connect@daveharsh.com" }));
  assert.ok(isStaff({ id: 3, name: "Aniltest0211", email: "aniltest0211@gmail.com" }));
  assert.ok(!isStaff({ id: 4, name: "Vinod Kumar Vij", email: "playthecontest@gmail.com" }), "'contest' in an email is not a test buyer");
  assert.ok(!isStaff({ id: 1, name: "Ganesh kadali", email: "ganesh.kadali@freedomwithai.com" }, { 1: false }), "an Admin can say not staff");
  assert.ok(isStaff({ id: 5, name: "Real Person", email: "real@gmail.com" }, { 5: true }), "an Admin can mark anyone");
  assert.equal(autoStaffReason({ name: "Asha", email: "asha@gmail.com" }), null);
});

test("RULE the At-risk card follows the Region filter (audit 7 Dec: India still showed the all-region number)", async () => {
  const { weekOneRisk } = await import("../server/trends.js");
  const { b } = build();
  const all = weekOneRisk(b, "straight", "All"), india = weekOneRisk(b, "straight", "India");
  assert.ok(all.came > 0 && all.flagged > 0, "the fixture has someone at risk");
  assert.equal(india.came, 0, "nobody in the fixture is in India");
  assert.equal(india.flagged, 0);
  assert.match(html, /week1-risk\?region=\$\{encodeURIComponent\(state\.region\)\}/);
  assert.match(html, /week1-risk-people\?region=/);
});

test("RULE an upcoming Tue/Thu with far fewer registrations than Sunday is flagged in red (audit 7 Dec: '8 registered')", () => {
  const regs = [];
  for (let i = 0; i < 40; i++) regs.push({ meetingId: "B1", registrantId: `s${i}`, email: `s${i}@x.in` });
  for (let i = 0; i < 3; i++) regs.push({ meetingId: "BP", registrantId: `p${i}`, email: `s${i}@x.in` });
  const m = buildBatchModel({ batch: B, links: new Map(), dnc: new Set(), learners: [], rules: DEFAULT_RULES, today: "2026-12-07",
    meetings: [{ id: 20, slot: "learning_p1", zoomAccount: "z", meetingId: "B1", startTime: "19:00", durationMin: 90 },
      { id: 22, slot: "practice_p1", zoomAccount: "z", meetingId: "BP", startTime: "19:30", durationMin: 90 }],
    instances: [], rows: [], registrants: regs });
  const tue = m.sessions.find(s => s.type === "Tuesday Practice" && s.status === "Upcoming");
  assert.equal(tue.registered, 3);
  assert.equal(tue.sundayRegistered, 40);
  assert.equal(tue.regLow, true);
  assert.match(html, /function upcomingRegNote\(s\)/);
});

test("RULE calls a day per caller is a rule (default 40) and lists are split between the active team members (audit 7 Dec)", () => {
  assert.equal(DEFAULT_RULES.dailyCallTarget, 40);
  assert.match(html, /return callers\[Math\.abs\(Number\(learnerId\)\) % callers\.length\]/);
  assert.match(html, /done today/);
});

test("RULE the Assistant's chat belongs to one login (audit 7 Dec: 'Hi Saikiran!' for another user)", () => {
  assert.match(html, /if \(chat\.owner !== me\) \{ chat\.msgs = \[\]; chat\.owner = me; \}/);
});

test("RULE a payment date points to a batch: the first batch starting on or after it (audit 7 Dec: Side people in no batch)", async () => {
  const { batchByPayment } = await import("../server/store.js");
  const bs = [{ startDate: "2026-07-05" }, { startDate: "2026-08-23" }, { startDate: "2026-10-11" }, { startDate: "2026-12-06" }];
  assert.equal(batchByPayment(bs, "2026-08-20"), "23 Aug 2026 batch");
  assert.equal(batchByPayment(bs, "2026-12-07"), "6 Dec 2026 batch");
  assert.match(batchByPayment(bs, "2024-11-09"), /before the CRM's first batch/);
});

// ---- TagMango (their note, 7 Dec) ----

test("RULE the free 'Flute Expression Mastery Introduction' product never makes someone paid (7 Dec)", () => {
  assert.ok(FREE_PRODUCTS.some(re => re.test("Flute Expression Mastery Introduction")));
});

// ---- Screens ----

test("RULE no 100% in a flute's first week anywhere (Kundan / audit 7 Dec)", () => {
  assert.match(html, /c\.week != null && c\.week !== c\.firstWeek \? dashPct/);
});

test("RULE each class box shows the average minutes per person who joined, as small text under the count (Harsh, 9 Dec)", () => {
  const { b } = build();
  // B Straight week 1: 90 + 90 + 1 minutes (1 min still counts as came) = 181 / 3 = 60
  const c = weeklyHealth(b).straight.cards.learning;
  assert.equal(c.came, 3);
  assert.equal(c.avgMinutes, 60);
  assert.match(html, /<span class="k-m"[^>]*>avg \$\{fmtNum\(c\.avgMinutes\)\} min each<\/span>/);
  // The week-by-week minutes chart stays, at the bottom of the Dashboard (after the region card)
  assert.ok(html.indexOf('dashSection("dash-minutes"') > html.indexOf("html += dashRegionHtml(off);"));
});

test("RULE a class's average minutes = total minutes ÷ the people who joined (1+ min), never the peak or under-1-minute visits (Sai, 9 Dec)", () => {
  const { b } = build();
  const inp = b.__input;
  // A 30-second visit: shows in Zoom, but did not join the class
  const rows = [...inp.rows, { instanceUuid: "B1-1", name: "Quick Visit", email: "qv@x.in", joinTime: at(sunday(B, 1), "13:40"), leaveTime: `${sunday(B, 1)}T13:40:30Z` }];
  const m = buildBatchModel({ ...inp, rows });
  const s = m.sessions.find(x => x.slot === "learning_p1");
  assert.equal(s.joinedAny, 4);
  assert.equal(s.joined, 3);
  assert.equal(s.avgMinutes, 60, "(90 + 90 + 1) ÷ 3 joined, not ÷ 4 in Zoom");
  // Both flutes together: total minutes ÷ total people, not the average of the two averages
  assert.match(html, /Math\.round\(sum\("minutesSum"\) \/ sum\("minutesN"\)\)/);
  // The session page never puts the average under a "Peak" label
  assert.doesNotMatch(html, /Avg Minutes · Peak/);
  assert.match(html, /each of the \$\{fmtNum\(s\.joined\)\} who joined/);
});

test("RULE GoSurila: activated = signed in (is_active), matched to paid learners by email; only GET, only Admins see names (Sai, 9 Dec)", () => {
  const users = [
    { _id: "a", email: "r3@x.in", role: "student", is_active: true, activated_at: null },   // used the app before activated_at existed
    { _id: "b", email: "r5@x.in", role: "student", is_active: false, activated_at: null }  // account made from TagMango, never signed in
  ];
  const { byEmail } = gsSummarize({ users, watched: [{ _id: "w", student_id: "a", watched_at: "2026-09-01T00:00:00Z" }], evals: [] });
  const { b } = build();
  const r = learnersInGosurila(b.learners.filter(l => l.phase === "Phase 1" && l.status !== "refunded"), byEmail);
  const by = Object.fromEntries(r.people.map(p => [p.learnerId, p.stage]));
  assert.equal(by[3], "no_eval", "activated + watched, no evaluation");
  assert.equal(by[5], "not_activated");
  assert.equal(by[6], "no_account");
  const server = fs.readFileSync(path.join(ROOT, "server", "index.js"), "utf8");
  assert.match(server, /const withPeople = req\.user\.role !== "Viewer";/);
});

test("RULE a share that is not everyone never shows as 100% (Sai, 9 Dec: 1,317 of 1,322 showed 100%)", () => {
  const line = html.match(/const gsPct = .+/)[0];
  const gsPct = new Function(`${line}; return gsPct;`)();
  assert.equal(gsPct(1317, 1322), "99%");
  assert.equal(gsPct(1322, 1322), "100%");
  assert.equal(gsPct(1, 400), "<1%");
  assert.equal(gsPct(0, 400), "0%");
  assert.equal(gsPct(1104, 1952), "57%");
});

test("RULE a class box shows how many of its joiners opened GoSurila, matched by paid email or Zoom email (Kundan, 9 Dec)", () => {
  const { b } = build();
  // B Straight week 1 joiners: r3, r5, r6 (r6 stayed 1 minute: still joined). r3 and r6 signed in to GoSurila.
  const signedIn = new Set(["r3@x.in", "r6@x.in"]);
  const emailOf = new Map(b.learners.map(l => [l.id, l.email]));
  const opened = p => signedIn.has(String((p.learnerId != null && emailOf.get(p.learnerId)) || p.zoomEmail || "").toLowerCase());
  const c = weeklyHealth(b, "All", { opened }).straight.cards.learning;
  assert.equal(c.came, 3);
  assert.equal(c.gosurila, 2);
  assert.equal(weeklyHealth(b).straight.cards.learning.gosurila, null, "no GoSurila data = no line");
  assert.match(html, /\$\{fmtNum\(c\.gosurila\)\} on GoSurila/, "shorter so it fits one line (Sai 21 Dec); the hover still says opened GoSurila");
});

test("RULE each flute card shows its total paid (Sai, 7 Dec)", () => {
  assert.match(html, /class="dash-paid"/);
  // Kundan review 1 Jan F08: the same total, except a Side group the CRM has no paid list for (not a false 0)
  assert.ok(html.includes("const paidTotal = !unmapped && psR && psR[pk] ? psR[pk].paid : null;"));
});

test("RULE Customers never calls Straight + Side together 'paid' for this batch (Sai, 7 Dec)", () => {
  assert.match(html, /<span class="bc-l">Learners in this batch<\/span>/);
  assert.match(html, /<span class="bc-l">Straight Flute<\/span><b>\$\{fmtNum\(paidP1\)\}<\/b><small>paid for this batch<\/small>/);
  assert.match(html, /<span class="bc-l">Side Flute<\/span><b>\$\{fmtNum\(paidP2\)\}<\/b><small>paid in \$\{/);
  assert.doesNotMatch(html, /Paid learners<\/dt><dd>\$\{fmtNum\(paidRows\.length\)\}/);
});

test("RULE Straight and Side are never added into one percentage (30 Nov review)", () => {
  assert.doesNotMatch(html, /p1\.paid \+ [^;]*p2\.paid[^;]*%/);
});

test("RULE phones: one navigation (bottom bar), list picker sheet, no cut-off chips (Sai's photos, 7 Dec)", () => {
  // The Hackathon tab strip stays hidden on phones; only the GoSurila page's own tabs show (not in the bottom bar, 9 Dec)
  assert.match(html, /@media \(max-width: 820px\) \{\s*\.hub-tabs:not\(\.gs-tabs\) \{ display: none !important; \}/);
  assert.match(html, /class="lsheet" id="lw-sheet"/);
  assert.match(html, /\.lw-views \{ display: none !important; \}/);
});

// ---- Check names (Sai, 7 Dec: "if it matches 80% auto approve, we don't need to show them there") ----

const NL = [
  { id: 1, name: "Sunita Murty", email: "sunitamurty911@example.com", phone: "+91 94487 00001" },
  { id: 2, name: "Sunita Murty", email: "dr.sunitamurty@example.com", phone: "+91 94487 00001" },   // same person, 2nd account
  { id: 3, name: "Tushar Morey", email: "tushar78_morey@example.com", phone: "+91 99207 00002" },
  { id: 4, name: "tushar morey", email: "tusharmorey10@example.com", phone: "+91 99675 00003" },    // a different Tushar Morey
  { id: 5, name: "Sagar Suryavanshi", email: "sagarsuryavanshi408@example.com", phone: "+91 78714 00004" },
  { id: 6, name: "Meena Iyerr", email: "meenaiyer.music@example.com", phone: "+91 90000 00005" }
];

test("RULE name 80%+ and email 80%+ with the same first name = linked automatically, not in Check names (Sai, 7 Dec)", () => {
  const r = nameEmailMatch({ name: "Meena Iyer", email: "meenaiyer.musik@example.com" }, NL);
  assert.equal(r && r.learner.id, 6);
});

test("RULE the same person with two accounts (same phone) is linked to the best account automatically (7 Dec)", () => {
  const r = nameEmailMatch({ name: "Sunita Murty", email: "sunitamurty@example.com" }, NL);
  assert.equal(r && r.learner.id, 1);
});

test("RULE two different people who fit equally well stay in Check names for a person (7 Dec)", () => {
  assert.equal(nameEmailMatch({ name: "tushar morey", email: "metusharmorey@example.com" }, NL), null);
});

test("RULE 80%+ name and email is approved even when the first names differ (Sai, 7 Dec, asked twice)", () => {
  const r = nameEmailMatch({ name: "Tapan Suryavanshi", email: "tapan.suryavanshi@example.com" }, NL);
  assert.equal(r && r.learner.id, 5);
});

test("RULE Side paid = the previous batch's group only; other paying people in the Side class are shown, not added (Sai, 7 Dec)", () => {
  assert.match(html, /function sideAlsoHtml\(\)/);
  assert.match(html, /\$\{key === "side" \? sideAlsoHtml\(\) : ""\}/);
});

test("RULE 'where they came from' names the old batch and the payment date of each person (Sai, 7 Dec)", () => {
  assert.match(html, /<th>Did Straight Flute in batch<\/th>/);
  assert.match(html, /<th>Paid on \(TagMango\)<\/th>/);
  assert.match(html, /from older batches\$\{Object\.keys\(o\.olderGroups/);
});

test("RULE opening the app always starts on the Overview; links to one learner/session stay (Sai, 7 Dec, asked twice)", () => {
  const src = html.match(/const HOME_AFTER_MS = [^;]+;\s*const startsHome = (\([^)]*\) => \{[\s\S]*?\n    \});/);
  assert.ok(src, "startsHome not found");
  const startsHome = new Function(`const HOME_AFTER_MS = 30 * 60 * 1000; return ${src[1].replace(/;\s*$/, "")}`)();
  const now = 1_000_000_000_000, old = now - 2 * 3600e3, recent = now - 5 * 60e3;
  assert.equal(startsHome("#/sessions", recent, now, true), true, "opening the app on Sessions = Overview, even right after using it");
  assert.equal(startsHome("#/lists", 0, now, true), true);
  assert.equal(startsHome("#/learner/12", old, now, true), false, "a link to one learner = stay");
  assert.equal(startsHome("#/overview", old, now, true), true, "a tab left on Hackathon opens on the Morning overview (Sai 1 Jan)");
  assert.equal(startsHome("#/sessions", recent, now, false), false, "back to an open tab after 5 min = stay");
  assert.equal(startsHome("#/sessions", old, now, false), true, "back to an open tab after 2 hours = Overview");
  // Sai 18 Dec: the separate modules stay where they are (a refresh on Masterclass threw him to the Hackathon Overview)
  for (const m of ["#/masterclass", "#/gosurila", "#/whatsapp", "#/learners"]) {
    assert.equal(startsHome(m, 0, now, true), false, `${m} opens where it points`);
    assert.equal(startsHome(m, old, now, false), false, `${m} after 2 hours stays`);
  }
  assert.match(html, /if \(startsHome\(location\.hash, Number\(safeGet\("fg_last_seen"\)\) \|\| 0, Date\.now\(\), true\)\)/);
});

test("RULE phones: the ☰ menu only, no bottom bar (7 Dec no bar; 8 Dec bar back; Sai 1 Jan 'why we need home calls retention in down, we dont need those')", () => {
  assert.match(html, /<button class="ab-menu" onclick="toggleMobileMenu\(true\)"/);
  assert.doesNotMatch(html, /\$\{renderTabbar\(visibleNav, screen, unmatched\)/);
});

test("RULE Side week lists show where each person came from and their Straight weeks 1–7, not a fake 0 'last week' (Sai, 7 Dec)", () => {
  assert.match(html, /<th>Came from<\/th><th>Straight weeks 1–7<\/th>\$\{first \? "" : `<th class="num">Min\. last week<\/th>`\}/);
});

test("RULE every name in a dashboard people list opens that learner (Sai, 7 Dec)", () => {
  // Sai 29 Dec: the same journey as the Masterclass tab - by email / phone, the learner profile only when neither is known
  assert.match(html, /const whoHref = \(x, learnerId\) => \(isAdmin\(\) && personHash\(x\.email, x\.phone\)\) \|\| \(learnerId != null \? `#\/learner\//);
  assert.match(html, /const dashName = x => .*href="\$\{whoHref\(x, x\.learnerId\)\}"/);
  const trends = fs.readFileSync(path.join(ROOT, "server", "trends.js"), "utf8");
  assert.equal((trends.match(/learnerId: x\.p\.learnerId \?\? null/g) || []).length, 3, "every people list sends the learner id");
});

test("RULE flute picked on the Hackathon page, side by side like GoSurila; the menu lists the pages once (Sai 29 Dec)", () => {
  assert.ok(html.includes('<div class="gs-top"><div class="gs-seg" role="group" aria-label="Flute">${FLUTES.map(f =>'), "Both / Straight / Side on the page");
  assert.ok(!html.includes('class="flute-kids'), "no flutes in the side menu");
  assert.ok(html.includes('return `<div class="nt-pages">${pages.map(t =>'), "phone menu: the pages once");
});

test("RULE phones hide explanation text and extra controls until the eye is tapped (Sai, 7 Dec)", () => {
  assert.match(html, /body:not\(\.notes-on\) \.card-subtitle/);
  assert.match(html, /onclick="notesPop\(\)"/); // 23 Dec: the eye opens a popup; it can also show the notes on the page
  assert.match(html, /onclick="infoPopClose\(\); toggleNotes\(\)"/);
  assert.match(html, /\.sess-tools:not\(\.open\) \.segmented, \.sess-tools:not\(\.open\) \.sess-chips \{ display: none; \}/);
  assert.match(html, /@media \(min-width: 761px\) \{ \.sess-filter-btn \{ display: none !important; \} \}/);
});

test("RULE plain words on screen: no 'Solid / Okay / Slipping' (Sai, 7 Dec: simple words everywhere)", () => {
  assert.match(html, /word: "Comes regularly"/);
  assert.match(html, /word: "Comes sometimes"/);
  assert.match(html, /word: "Rarely comes"/);
  assert.doesNotMatch(html, /word: "Slipping"/);
});

test("RULE no 'repeat' tag: plain 'Doing again · <batch>' (Sai, 7 Dec)", () => {
  assert.match(html, /const againTag = from =>/);
  assert.doesNotMatch(html, /<span class="tag-soft"[^>]*>repeat<\/span>/);
});

test("RULE a Check names score of 80%+ clearly ahead of the next learner is approved; an exact tie stays (Sai, 7 Dec)", () => {
  const L = [
    { id: 11, name: "Navin Kumar", email: "navinkumar.99@example.com", phone: "+91 90000 00011" },
    { id: 12, name: "Navin Kumar", email: "nk.music@example.com", phone: "+91 90000 00012" },
    { id: 13, name: "Devesh Singh", email: "deveshsingh@example.com", phone: "+91 90000 00013" },
    { id: 14, name: "Devesh Singh", email: "singh.devesh@example.com", phone: "+91 90000 00014" }
  ];
  const idx = buildLearnerIndex(L), links = new Map();
  const won = resolveIdentity({ name: "Navin Kumar", email: "navinkumar.in@example.org" }, idx, links);
  assert.equal(won.learnerId, 11, "name 100% + email letters 80%+, the other Navin Kumar far behind");
  assert.equal(resolveIdentity({ name: "Devesh Singh", email: "devesh.singh.flute@example.org" }, idx, links).learnerId, null);
});

test("RULE Check names shows 80%+ only when the email really is 80%+ the same; a shared surname is not a match (7 Dec)", () => {
  const L = [{ id: 21, name: "Devesh Singh", email: "devenpsingh@example.com" }, { id: 22, name: "Devesh Singh", email: "hdsingh92@example.com" }];
  const s = suggestLearners({ name: "Devesh Singh", email: "devesh.s.singh05@example.com" }, L);
  assert.ok(s.length && s.every(x => x.confidence < 80), s.map(x => x.confidence).join("/"));
  assert.equal(resolveIdentity({ name: "Devesh Singh", email: "devesh.s.singh05@example.com" }, buildLearnerIndex(L), new Map()).learnerId, null);
});

test("RULE phones: the Side week list is cards with minutes, where they came from and Straight weeks (Sai, 7 Dec)", () => {
  assert.match(html, /<div class="pp-list" role="list">/);
  assert.match(html, /<span class="pp-weeks">\$\{dots\(o\)\} Straight weeks<\/span>/);
});

test("RULE someone who never came shows 'Not come yet', never 'Rarely comes' (Sai, 7 Dec)", () => {
  assert.match(html, /if \(weeks === 0 \|\| \(weeks == null && n === 0\)\) return \{ key: "None", word: "Not come yet"/);
  assert.match(html, /regularityChip\(l\.regularityScore, l\.weeksAttended(, l\.heldWeeks)?\)/);
});

test("RULE the email-typo count is this batch's paid learners (and region), and the chip opens who they are (Sai, 7 Dec)", () => {
  const store = fs.readFileSync(path.join(ROOT, "server", "store.js"), "utf8");
  assert.match(store, /function typoLearners\(m, region\) \{\s*return m\.learners\.filter\(/);
  assert.match(store, /const typoEmails = typoLearners\(m, region\)\.length;/);
  assert.ok(html.includes('dh.typoEmails && canDashPeople() ? "pickDashTypo()"')); // Sai 21 Dec: the separate typo button is gone; the need-attention box opens them
});

test("RULE 'Paid, never came' says it right for someone doing it again: they came in their earlier batch (Sai, 7 Dec)", () => {
  const model = fs.readFileSync(path.join(ROOT, "server", "model.js"), "utf8");
  assert.match(model, /r\.repeatOf \? `Came last batch \(\$\{fmtShortDate\(r\.repeatOf\)/);
  assert.doesNotMatch(model, /"Paid, never joined a class on Zoom\."/);
});

test("RULE no '100 Comes regularly' after one week: it says 'First week' (Sai, 7 Dec)", () => {
  assert.match(html, /if \(held != null && held <= 1\) return \{ key: "First", word: "First week"/);
  assert.match(html, /regularityChip\(l\.regularityScore, l\.weeksAttended, l\.heldWeeks\)/);
});

test("RULE the 'Paid, never came' list says it once: no 'Doing again' tag, no 'Not come yet' chip, no 'last came Never' (Sai, 7 Dec)", () => {
  assert.equal((html.match(/false \/\* Sai, 7 Dec: no "Doing again" tag on call lists, nobody asked \*\/ \?/g) || []).length, 2, "no tag on call-list rows (table and phone)");
  // 8 Dec: the same for both halves of the old list (3a never came, 3b came before)
  assert.match(html, /\$\{\["never_started", "came_before"\]\.includes\(activeTab\.id\) \? "" : regularityChip\(/);
  assert.match(html, /\$\{\["never_started", "came_before"\]\.includes\(activeTab\.id\) \? \(l\.paymentDate \? ` · paid/);
});


// ---- 8 Dec, "fix everything" from the audit PDF ----

test("RULE Overview starts with Today: left before 45 min, paid not seen (3a + 3b), names to check with the owner, Start calling (audit 7 Dec U2)", () => {
  // Sai, 8 Dec: the data status chips (Zoom, TagMango, names to check, email typos, Sync, PDF) sit on top, then Today, then the flutes
  assert.ok(html.includes("el.innerHTML = html + dashHeadHtml(boot) + dashTodayHtml(boot, res.data, viewToggle) + dashboardHtml(meta, boot, res.data);"));
  assert.match(html, /tile\(n\("never_started"\) \+ n\("came_before"\), "paid, not in a class yet"/, "review 21 Dec: plain words for the same people");
  assert.match(html, /own && own\.name \? `Owner: /);
});

test("RULE a Brief view for Harsh: 3 numbers, 3 things to do, 1 chart (audit 7 Dec)", () => {
  assert.match(html, /onclick="setOverviewBrief\(\)"/);
  assert.match(html, /\.filter\(Boolean\)\.slice\(0, 3\);/);
  assert.match(html, /<h2>This week in 60 seconds<\/h2>/);
});

test("RULE Simple view is plain sentences per flute, Side counts its own group only (audit 7 Dec U5)", () => {
  assert.match(html, /paid learners came \(\$\{fmtPct\(c, x\.paid\)\}\)\$\{side \? ", this flute's own group only" : ""\}\./);
  assert.match(html, /<h3>To do today<\/h3>/);
});

test("RULE Diamond: a table with a box to pick who to invite; before anyone qualifies, the people on track (audit 7 Dec U6)", () => {
  const { b } = build({ regularMinMinutes: 60, regularStreakWeeks: 3 });
  assert.ok(Array.isArray(b.lists.diamondOnTrack));
  for (const r of b.lists.diamondOnTrack) assert.ok(!r.isRegular && r.regularRunNow === r.regularHeld && r.regularRunNow > 0);
  assert.match(html, /onchange="diamondPick\(/);
  assert.match(html, /t\.onTrack \? 0 : t\.totalBeforeLimit/, "on-track people are not counted as Showcase");
});

test("RULE Check names shows Zoom and learner side by side, and 'Confirm all 90%+' only for one clear learner (audit 7 Dec item 8)", () => {
  assert.match(html, /<span class="rv-k">Zoom<\/span>/);
  assert.match(html, /<span class="rv-k">Learner<\/span>/);
  assert.match(html, /if \(!top \|\| \(top\.confidence \|\| 0\) < 90 \|\| top\.sameName\) return null;/);
  assert.match(html, /if \(sg\[1\] && \(sg\[1\]\.confidence \|\| 0\) >= top\.confidence - 10\) return null;/);
});

test("RULE WhatsApp by list: every call list has its own Send, nothing automatic (audit 7 Dec)", () => {
  assert.match(html, /const NUDGE_LIST_KEYS = \["just_slipped", "slipping", "never_started", "came_before", "dropped_class", "early_drop", "paid_after_start", "steady"\];/);
  assert.match(html, /WhatsApp \$\{fmtNum\(tabCount\(activeTab\)\)\} · \$\{esc\(activeTab\.label\)\}<\/button>/, "review 21 Dec: the button says how many and which list");
});

test("RULE screen text follows the sync interval, never a fixed 'hourly' (8 Dec: agent37 syncs every 30 min)", () => {
  assert.doesNotMatch(html, /hourly/i);
  assert.match(html, /function syncEvery\(boot\)/);
  assert.match(html, /the automatic sync does this \$\{syncEvery\(boot\)\.every\}/);
  assert.match(html, /up to \$\{syncEvery\(boot\)\.span\}/);
});

test("RULE Diamond Showcase = 3+ Sunday Learning sessions in a row, 60+ min each (audit 7 Dec p.4; Sai, 8 Dec: go with it)", () => {
  assert.equal(DEFAULT_RULES.regularStreakWeeks, 3);
  assert.equal(DEFAULT_RULES.regularMinMinutes, 60);
});

test("RULE Setup › Messages opens the WhatsApp card, no locked 'Coming soon' chip (QA 8 Dec)", () => {
  assert.doesNotMatch(html, /Coming soon\. Calls first, messages next\./);
  assert.match(html, /onclick="openWhatsAppSetup\(\)"/);
  assert.match(html, /function openWhatsAppSetup\(\)/);
  assert.match(html, /<section class="card" id="whatsapp">/);
});

test("RULE the Overview PDF prints the whole page, not one cut-off screen (QA 8 Dec: 1 page → 3)", () => {
  const print = html.slice(html.indexOf("@media print {"), html.indexOf("@media print {") + 1200);
  assert.match(print, /html, body, \.app-shell, \.main-column, \.content-area \{ height: auto !important; min-height: 0 !important; overflow: visible !important; \}/);
  assert.match(print, /\.tabbar/);
});

// ---- 14 Dec (Harsh's voice notes + Kundan: dashboard slow, "all three" wrong, no download) ----
import { weekStats as wsAll3, countWeeks as cwAll3, STRAIGHT_IDXS as SI14 } from "../server/overlap.js";
const mk14 = (id, d) => ({ id, status: "active", weeks: [{ label: 1, status: d ? "attended" : "missed", d }, ...Array.from({ length: 6 }, (_, i) => ({ label: i + 2, status: "upcoming", d: "" }))] });
const g14 = [mk14(1, "STH"), mk14(2, "ST"), mk14(3, "H"), mk14(4, ""), mk14(5, "SHT")];

test("RULE 'came to all three classes' = Sunday AND Tuesday AND Thursday the same week, never 'came to any' (Harsh, 12 Dec: bot said 1,806)", () => {
  assert.equal(wsAll3(g14, SI14)[0].allThree, 2);
  assert.equal(wsAll3(g14, SI14)[0].attended, 4);
  const all3 = cwAll3(g14, [0], "all", { classes: ["sun", "tue", "thu"] });
  assert.equal(all3.count, 2);
  assert.deepEqual(all3.learnerIds, [1, 5]);
  assert.equal(cwAll3(g14, [0], "all").count, 4, "no classes = any session, as before");
  assert.equal(cwAll3(g14, [0], "all", { classes: ["thu"] }).count, 3);
  assert.equal(cwAll3(g14, [0], "all", { classes: ["sun", "thu"], classMode: "any" }).count, 4);
});

test("RULE the assistant is told what 'all three' means and the week_query tool can count it", () => {
  const chat = fs.readFileSync(path.join(ROOT, "server", "chat.js"), "utf8");
  assert.match(chat, /classes: \{ type: "array", items: \{ type: "string", enum: \["sun", "tue", "thu"\] \}/);
  assert.match(chat, /All three days.{0,60}all three sessions.{0,160}classes \[sun, tue, thu\] and classMode all/);
  assert.match(chat, /Never give a number under a label it was not counted for/);
});

test("RULE the Dashboard never waits on the likely-match search to show a count (Kundan, 14 Dec: 204 s cold)", () => {
  const store = fs.readFileSync(path.join(ROOT, "server", "store.js"), "utf8");
  assert.doesNotMatch(store, /\(await reviewItems\([^)]*\)\)\.length/, "counts use reviewCount, not the full likely-match list");
  assert.match(store, /export async function reviewCount\(/);
  assert.match(store, /const key = `inputs:\$\{batch\.id\}`/, "a batch's Zoom rows are read once and shared");
});

test("RULE the minute-by-minute graph says which class it is: Learning / Practice / Q&A tabs, never a blend (Harsh, 12 Dec)", () => {
  assert.match(html, /aria-label="Which class"/);
  assert.match(html, /setDashConcType\(t\) \{ state\.dashConcType = t; state\.dashConcId = null; render\(\); \}/);
  assert.doesNotMatch(html, /any: "Sunday Learning" \}/, "All sessions no longer silently shows Sunday");
});

test("RULE the assistant has a mic (speak instead of type), hidden where the browser can't do it (Harsh, 12 Dec)", () => {
  assert.match(html, /\$\{SpeechRec \? `<button class="btn btn-primary chat-mic"/);
  assert.match(html, /rec\.lang = "en-IN"/);
});

test("RULE the Dashboard's people list downloads for Excel, everyone not just the first 300, Admin only (Kundan, 14 Dec)", () => {
  assert.match(html, /onclick="downloadDashPeople\(\)"/);
  assert.match(html, /downloadDashPeople\(\) \{[\s\S]{0,1400}exportCSV\(/);
});

test("RULE the Sessions page minute graph shows the number on hover anywhere, like the Dashboard graph (Sai, 17 Dec)", () => {
  assert.match(html, /state\.charts\.sessionCurve = new Chart\([\s\S]{0,1600}interaction: \{ mode: "index", intersect: false \}/);
});

test("RULE a dropped connection while logging in to Zoom is retried, not a failed sync (agent37 'fetch failed', 17 Dec)", async () => {
  let calls = 0;
  const fetchImpl = async () => {
    if (++calls < 3) throw new TypeError("fetch failed");
    return { ok: true, text: async () => JSON.stringify({ access_token: "t", expires_in: 3600 }) };
  };
  const z = new ZoomClient({ accountId: "a", clientId: "c", clientSecret: "s", fetchImpl, sleepImpl: async () => {} });
  assert.equal(await z.token(), "t");
  assert.equal(calls, 3);
  assert.ok(net.getDefaultAutoSelectFamilyAttemptTimeout() >= 2000, "a 270 ms connection to Zoom must not be cut off at 250 ms");
});


test("RULE Customers keeps the plain layout: search on top, one row of filters with small gaps, no tiles (Sai, 17 Dec)", () => {
  assert.ok(!html.includes("cust-tiles") && !html.includes("cf-group"), "no tiles, no grouped filters");
  assert.match(html, /\.cust-filters \{ display: flex; flex-wrap: wrap; gap: 8px 8px;/);
});

// ---------------------------------------------------------------- Masterclass (meeting 17 Dec; Sai's ok 18 Dec)
import * as mcx from "../server/masterclass.js";
const mcWeb = (topic, start, uuid = "u1") => ({ uuid, webinar_id: "w1", topic, kind: mcx.classifyWebinar(topic)?.kind, start_time: start });
const mcRun = (w, regs, parts, learners = [], sales = []) => mcx.masterclassReport(w, regs, parts, mcx.buildBuyerIndex(learners, sales));
const india13 = mcWeb("Flute Masterclass with Harsh Dave - Sunday 13th Dec, 11 am", "2026-12-13T05:15:00Z"); // Zoom doors 10:45

test("RULE masterclass types come from the Zoom name; tests are not masterclasses (Sai, 18 Dec)", () => {
  assert.deepEqual(mcx.classifyWebinar("Flute Masterclass with Harsh Dave - Sunday 13th Dec, 11 am"), { kind: "india", startMin: 660 });
  assert.equal(mcx.classifyWebinar("Flute Masterclass with Harsh Dave - Sunday 13th Dec, 8 pm").kind, "repeat");
  assert.equal(mcx.classifyWebinar("Flute Masterclass with Harsh Dave - Sunday 15th Nov, 1 pm").kind, "india");
  assert.equal(mcx.classifyWebinar("Flute Masterclass : 3 Principles to Play beautiful Melodies on Flute").kind, "intl");
  assert.equal(mcx.classifyWebinar("The Flute Command Journey - Master Rhythm, Expression & Performance"), null, "Diamond Showcase is not a masterclass (Sai 18 Dec)");
  for (const t of ["My Webinar", "test1", "Anil test - 23", "trial run", "Side Flute Sessions"]) assert.equal(mcx.classifyWebinar(t), null, t);
});

test("RULE the 45-minute cutoff counts from the fixed class time (11:00), not Zoom's door time (Sai 17-18 Dec)", () => {
  const { row } = mcRun(india13, [], []);
  assert.equal(row.start, "2026-12-13T05:30:00.000Z"); // 11:00 IST although Zoom opened at 10:45
  assert.equal(row.cutoff, "2026-12-13T06:15:00.000Z"); // 11:45 IST
  assert.equal(mcx.CUTOFF_MIN, 45);
  const intl = mcRun(mcWeb("Flute Masterclass : 3 Principles to Play beautiful Melodies on Flute", "2026-12-12T14:45:00Z"), [], []).row;
  assert.equal(intl.start, "2026-12-12T15:00:00.000Z"); // 8:30 pm IST
});

test("RULE masterclass segments go by the clock at the 45-minute mark; one person = one row (Harsh 17 Dec, Sai 18 Dec)", () => {
  const regs = [
    { name: "Missed", email: "m@x.in" },
    { name: "Left", email: "l@x.in" },
    { name: "Stayed", email: "s@x.in", phone: "9876500001" },
    { name: "Late", email: "late@x.in" }
  ];
  const parts = [
    { email: "l@x.in", join_time: "2026-12-13T05:20:00Z", leave_time: "2026-12-13T06:00:00Z" },       // gone by 11:45
    { email: "l@x.in", join_time: "2026-12-13T06:40:00Z", leave_time: "2026-12-13T07:00:00Z" },       // back after: 30 + 20 = 50 min after the start = stayed (Sai 19 Dec)
    { email: "s@x.in", join_time: "2026-12-13T05:20:00Z", leave_time: "2026-12-13T07:20:00Z" },       // phone…
    { email: "s.other@x.in", join_time: "2026-12-13T05:25:00Z", leave_time: "2026-12-13T07:00:00Z" }, // …a 2nd device
    { email: "late@x.in", join_time: "2026-12-13T06:30:00Z", leave_time: "2026-12-13T07:20:00Z" }
  ];
  const { row, people } = mcRun(india13, regs, parts);
  // Kundan 19 Dec: "Attended < 45 min" is split into did not pay / paid like the other groups
  assert.deepEqual(row.segments, { missed: 1, came8pm: 0, left_unpaid: 0, left_paid: 0, stayed_unpaid: 3, stayed_paid: 0, late_unpaid: 1, late_paid: 0 });
  assert.equal(row.registered, 4);
  assert.equal(row.joinedNotRegistered, 1, "a second email not on the list is its own person unless email or phone ties it");
  // Overlapping devices count once
  assert.equal(mcx.minutesOf(mcx.mergeIntervals([parts[2], { join_time: "2026-12-13T05:25:00Z", leave_time: "2026-12-13T07:00:00Z" }])), 120);
  assert.equal(people.find(p => p.name === "Left").minutes, 50, "minutes after the 11:00 start (10:50-11:00 waiting not counted)");
});

test("RULE masterclass paid = bought Silver on the day or within 7 days; before = Already a customer; refunds never (Sai 18 Dec)", () => {
  const regs = [{ name: "A", email: "a@x.in" }, { name: "B", email: "b@x.in" }, { name: "C", email: "c@x.in" }, { name: "D", email: "d@x.in" }, { name: "E", email: "e@x.in", phone: "+91 98765 00005" }];
  const parts = ["a", "b", "c", "d", "e"].map(k => ({ email: `${k}@x.in`, join_time: "2026-12-13T05:20:00Z", leave_time: "2026-12-13T07:20:00Z" }));
  const learners = [
    { email: "a@x.in", paymentDate: "2026-12-13", status: "paid" },     // same day → paid
    { email: "b@x.in", paymentDate: "2026-12-21", status: "paid" },     // day 8 → not this masterclass
    { email: "c@x.in", paymentDate: "2026-11-01", status: "paid" },     // before → already a customer
    { email: "d@x.in", paymentDate: "2026-12-14", status: "refunded" }, // refunded → not paid
    { email: "other@x.in", phone: "9876500005", paymentDate: "2026-12-20", status: "paid" } // E paid with another email, same phone
  ];
  const { row } = mcRun(india13, regs, parts, learners, [{ email: "zero@x.in", amount: 0, paid_on: "2026-12-13" }]);
  assert.equal(row.paid, 2);
  assert.equal(row.already, 1);
  assert.deepEqual(row.segments, { missed: 0, came8pm: 0, left_unpaid: 0, left_paid: 0, stayed_unpaid: 2, stayed_paid: 2, late_unpaid: 0, late_paid: 0 }, "already customers are kept out of the segments");
  assert.equal(mcx.PAID_DAYS, 7);
});

test("RULE masterclass matching never uses names: a lead with a buyer's name stays a lead (18 Dec)", () => {
  const { row } = mcRun(india13, [{ name: "Ravi Kumar", email: "ravi.lead@x.in" }], [{ name: "Ravi Kumar", email: "ravi.lead@x.in", join_time: "2026-12-13T05:20:00Z", leave_time: "2026-12-13T07:20:00Z" }],
    [{ name: "Ravi Kumar", email: "ravi.buyer@x.in", paymentDate: "2026-12-13", status: "paid" }]);
  assert.equal(row.paid, 0);
});

test("RULE Retarget India 8 pm is its own type with its own 45-min mark; India shows who missed 11 am but came at 8 pm (Sai 18 Dec)", () => {
  const morning = { w: india13, regs: [{ name: "M", email: "m@x.in" }, { name: "R", email: "r@x.in" }, { name: "No", email: "n@x.in" }],
    parts: [{ email: "m@x.in", join_time: "2026-12-13T05:30:00Z", leave_time: "2026-12-13T07:00:00Z" }] };
  const rt = { w: mcWeb("Flute Masterclass with Harsh Dave - Sunday 13th Dec, 8 pm", "2026-12-13T14:15:00Z", "u2"), regs: [{ name: "R", email: "r@x.in" }],
    parts: [{ email: "r@x.in", join_time: "2026-12-13T14:30:00Z", leave_time: "2026-12-13T16:00:00Z" }] };
  const R = mcx.dayReport([rt], mcx.buildBuyerIndex([]));
  assert.equal(R.row.key, "repeat:2026-12-13");
  assert.equal(R.row.cutoff, "2026-12-13T15:15:00.000Z", "8:45 pm");
  assert.equal(R.people[0].clock, "stayed");
  const cameElsewhere = new Set(R.people.filter(p => p.joined).flatMap(p => p.keys));
  const I = mcx.dayReport([morning], mcx.buildBuyerIndex([]), { cameElsewhere });
  assert.deepEqual([I.row.key, I.row.registered, I.row.joined, I.row.missed, I.row.missedCameLater], ["india:2026-12-13", 3, 1, 2, 1]);
  assert.equal(I.people.find(p => p.name === "R").cameLater, true);
});

test("RULE masterclass room curve: people in the room each minute, devices counted once (Sessions tab, 18 Dec)", () => {
  const { curve, row } = mcRun(india13, [], [
    { email: "a@x.in", join_time: "2026-12-13T05:30:00Z", leave_time: "2026-12-13T05:40:00Z" },
    { email: "a@x.in", join_time: "2026-12-13T05:35:00Z", leave_time: "2026-12-13T05:45:00Z" }, // 2nd device
    { email: "b@x.in", join_time: "2026-12-13T05:33:00Z", leave_time: "2026-12-13T05:36:00Z" }
  ]);
  assert.equal(curve.from, "2026-12-13T05:15:00.000Z", "from the doors, 15 min before");
  assert.equal(curve.inRoom[15], 1); // 11:00
  assert.equal(curve.inRoom[18], 2); // 11:03
  assert.equal(row.peak, 2);
});

test("RULE masterclass source = the person's sign-up for THAT masterclass in any of the lead sheets; none = Zoom only (audit 18 Dec)", () => {
  const leadIx = mcx.buildLeadIndex([
    { sheet: "Free webinar · Mastersheet", email: "a@x.in", lead_source: "Facebook-English", webinar_day: "2026-12-06" },
    { sheet: "Lead Sheet · Indian Leads", email: "a@x.in", lead_source: "Youtube-English", platform: "Google", placement: "youtube", webinar_day: "2026-12-13" },
    { sheet: "Free webinar · Mastersheet", email: "c@x.in", lead_source: "Organic", webinar_day: "2026-11-01" }
  ]);
  const { row, people } = mcx.dayReport([{ w: india13, regs: [{ name: "A", email: "a@x.in" }, { name: "B", email: "b@x.in" }, { name: "C", email: "c@x.in" }], parts: [] }], mcx.buildBuyerIndex([]), { leadIx });
  const A = people.find(p => p.name === "A");
  assert.equal(A.source, "YouTube / Google ads", "the sign-up for 13 Dec, not the one for 6 Dec");
  assert.equal(A.sheet, "Lead Sheet · Indian Leads");
  assert.equal(people.find(p => p.name === "B").source, mcx.ZOOM_ONLY, "in no sheet = registered straight on Zoom, never 'Not in Lead Sheet'");
  assert.equal(people.find(p => p.name === "C").source, "Organic", "no sign-up for that date: the latest one before it");
  assert.equal(row.bySource["YouTube / Google ads"].registered, 1);
  assert.equal(mcx.tagDay("22November2026-FW"), "2026-11-22");
});

test("RULE source names: Organic on its own; Facebook/Instagram and YouTube/Google ads grouped; International from placement (Sai 18 Dec)", () => {
  assert.equal(mcx.sourceGroup({ lead_source: "Organic" }), "Organic");
  assert.equal(mcx.sourceGroup({ lead_source: "Facebook-English" }), "Facebook / Instagram ads");
  assert.equal(mcx.sourceGroup({ lead_source: "Youtube-English" }), "YouTube / Google ads");
  assert.equal(mcx.sourceGroup({ lead_source: "International", platform: "Meta", placement: "Instagram_Reels" }), "Facebook / Instagram ads");
  assert.equal(mcx.sourceGroup({ placement: "youtube", platform: "Google" }), "YouTube / Google ads");
  assert.equal(mcx.sourceGroup({}), "Not given");
});

test("RULE sheet dates: day first, but month first where the sheet writes it so (Mastersheet 04/28/2024, Suyash webinar 3/28/2026) (audit 18 Dec)", () => {
  assert.equal(mcx.sheetDate("20/11/2026"), "2026-11-20");
  assert.equal(mcx.sheetDate("04/28/2024 1:53 PM"), "2024-04-28");
  assert.equal(mcx.sheetDate("3/28/2026 10:30 PM", { monthFirst: true }), "2026-03-28");
  const spec = mcx.tabByKey("suy-intl");
  const l = mcx.leadRow(spec, { registration_date_ist: "23/03/2026 12:23 AM", webinar_date: "3/28/2026 10:30 PM", email: "k@x.in", landing_page: "FB-UAE", source: "Instagram_Reels" }, 0);
  assert.equal(l.webinar_day, "2026-03-28");
  assert.equal(l.signed_up_day, "2026-03-23");
  assert.equal(l.placement, "Instagram_Reels", "Suyash's International 'Source' column is the placement");
  const m = mcx.leadRow(mcx.tabByKey("free-master"), { date: "", source: "Youtube-English", webinar_date: "13th September at 11:00 AM", webinar_tag: "13September2026-FW", email: "y@x.in" }, 1);
  assert.equal(m.webinar_day, "2026-09-13");
});

test("RULE the five sign-up tabs and three sales tabs are the ones read; Registrations, Old Database and Hindi are not (audit 18 Dec)", () => {
  assert.deepEqual(mcx.SHEET_TABS.filter(t => t.kind === "leads").map(t => t.key), ["lead-indian", "lead-intl", "suy-intl", "suy-ga", "suy-fb", "free-master"]);
  assert.deepEqual(mcx.SHEET_TABS.filter(t => t.kind === "sales").map(t => t.key), ["lead-l1", "lead-l1-intl", "lead-l1-free"]);
  assert.ok(!mcx.SHEET_TABS.some(t => /Registrations|Old Database|Hindi/.test(t.tab)));
});

test("RULE Masterclass page: 3 types, tabs Overview / Lists / Sessions / Sources, last 30 days first, no Diamond Showcase (Sai + Kundan's plan, 18 Dec)", () => {
  assert.match(html, /"Admin": \[[^\]]*"masterclass"/);
  assert.match(html, /"Viewer": \[[^\]]*"masterclass"/);
  assert.ok(html.includes('state.mc ||= { type: "all", period: "30", tab: "overview"'));
  assert.ok(html.includes('["india", "India 11 am"], ["repeat", "Retarget India 8 pm"], ["intl", "International"]'));
  for (const t of ['["overview", "Overview"]', '["lists", "Lists"]', '["sessions", "Sessions"]', '["sources", "Sources"]']) assert.ok(html.includes(t), t);
  assert.ok(html.includes("Month on month") && html.includes("Week by week") && html.includes("People in the room, minute by minute"));
  assert.deepEqual(mcx.MARKETS.map(m => m[0]), ["india", "repeat", "intl"]);
  assert.ok(!html.includes('["webinars", "Webinars"'), "Webinars is no longer 'coming soon'");
});

test("RULE masterclass: Zoom's simulive 'Presenter' logins (@zoom.us) are not attendees (audit, 18 Dec)", () => {
  const { row } = mcRun(india13, [], [
    { name: "Presenter", email: "rsgw.simulive123@zoom.us", join_time: "2026-12-13T05:15:00Z", leave_time: "2026-12-13T07:20:00Z" },
    { name: "Real", email: "real@x.in", join_time: "2026-12-13T05:20:00Z", leave_time: "2026-12-13T07:20:00Z" }
  ]);
  assert.equal(row.joined, 1);
});

test("RULE masterclass: note-taker bots (Otter, Fireflies…) are not attendees and their time is not the person's (23 Dec)", () => {
  const { row, people } = mcRun(india13, [], [
    // the bot joins with the person's email and stays to the end; the person left after 30 min
    { name: "Deepak's Notetaker (Otter.ai)", email: "deepak@x.in", join_time: "2026-12-13T05:30:00Z", leave_time: "2026-12-13T07:30:00Z" },
    { name: "Deepak", email: "deepak@x.in", join_time: "2026-12-13T05:30:00Z", leave_time: "2026-12-13T06:00:00Z" },
    // only a bot came for this one
    { name: "Fireflies.ai Notetaker Omesh", email: "omesh@x.in", join_time: "2026-12-13T05:30:00Z", leave_time: "2026-12-13T07:30:00Z" },
    { name: "Harry Potter", email: "potter@x.in", join_time: "2026-12-13T05:30:00Z", leave_time: "2026-12-13T07:30:00Z" }
  ]);
  assert.equal(row.joined, 2);
  assert.equal(people.find(p => p.email === "deepak@x.in").minutes, 30);
  assert.ok(!people.some(p => p.email === "omesh@x.in"));
  for (const n of ["Bubbles Notetaker", "Kshitij Pawar's Notetaker", "tl;dv recorder", "Read.ai meeting notes"]) assert.ok(mcx.isNoteBot(n), n);
  for (const n of ["Harry Potter", "Bottu Ravi", "Sai Kiran", "Abbot Kumar", ""]) assert.ok(!mcx.isNoteBot(n), n);
});

test("RULE a buyer is one person across all their emails and phones: two emails tied by a phone count once (23 Dec: 1,351 -> 1,339)", () => {
  assert.equal(mcx.countPeople([["e:a@x.in", "p:9800000001"], ["e:a2@x.in", "p:9800000001"], ["e:b@x.in"]]), 2);
  assert.equal(mcx.countPeople(["e:a@x.in", "e:a@x.in", ["e:a@x.in", "p:1"]]), 1, "a key saved before 23 Dec (a plain string) still counts");
  const src = html.slice(html.indexOf("function mcCountPeople("), html.indexOf("function mcDelta("));
  const f = new Function(`${src}; return mcCountPeople;`)();
  assert.equal(f([["e:a@x.in", "p:9800000001"], ["e:a2@x.in", "p:9800000001"], ["e:b@x.in"]]), 2, "the page counts the same way");
});

test("RULE journey: a sign-up shows the time the sheet wrote, in India time (Sai 23 Dec: A S Rao's 17 Dec 4:29 PM showed only the date)", () => {
  assert.equal(mcx.signupInstant("17/12/2026 04:29 PM", "2026-12-17"), "2026-12-17T10:59:00.000Z");
  assert.equal(mcx.signupInstant("1/12/2026 1:05 AM", "2026-12-01"), "2026-11-30T19:35:00.000Z", "just after midnight India time is still 1 Dec");
  assert.equal(mcx.signupInstant("2026-09-12T06:34:08.773Z", "2026-09-12"), "2026-09-12T06:34:08.773Z", "the forms write UTC");
  assert.equal(mcx.signupInstant("08-05-2024 13:08", "2024-05-08"), "2024-05-08T07:38:00.000Z");
  assert.equal(mcx.signupInstant("17/12/2026 04:29 PM", "2026-12-18"), null, "a time on another day than the sign-up day is not trusted");
  assert.equal(mcx.signupInstant("", null), null);
});

test("RULE same number on every page (Sai 23 Dec): Sources' Bought counts each buyer once (latest class's source); the 8 pm list leaves out earlier buyers like its box", () => {
  const mcSrc = fs.readFileSync(path.join(ROOT, "server", "masterclass.js"), "utf8");
  assert.ok(mcSrc.includes('if (p.paid === "paid") { b.paid++; if (p.keys && p.keys.length) b.paidWho.push(p.keys); }'), "who bought, per source, is saved");
  assert.ok(html.includes("so the Bought column adds up to the Bought Silver number."));
  assert.ok(html.includes('cameLater: ["Missed 11 am, came at 8 pm", p => p.cameLater && p.paid !== "already"'));
  assert.ok(html.includes('class="mc-d mc-d-none" aria-hidden="true">&nbsp;</small>'), "every top box has the same three lines");
});

test("RULE masterclass page (Sai 23 Dec): Ads money comes after the people numbers; Lists has a minutes-in-the-class filter", () => {
  const html = fs.readFileSync(new URL("../public/index.html", import.meta.url), "utf8");
  const ov = html.slice(html.indexOf("function mcOverviewHtml"), html.indexOf("// Ads money (Sai 22 Dec"));
  assert.ok(ov.indexOf("Of the ${fmtNum(T.came)} who came") < ov.indexOf("mcRoasHtml(P)"), "Ads money after the two 'Of the…' cards");
  assert.ok(ov.indexOf("mcRoasHtml(P)") < ov.indexOf("${mcEachHtml(P)}"));
  // minutes from / to, both optional, only people who came match (the same minutes as the list and the 60+ Excel)
  const src = html.slice(html.indexOf("const mcMinOn ="), html.indexOf("const mcListOf ="));
  const fn = new Function(`${src}; return { mcMinOn, mcMinOk, mcMinLabel };`)();
  const came = m => ({ joined: true, minutes: m }), missed = { joined: false, minutes: 0 };
  assert.ok(fn.mcMinOk(missed, {}));
  assert.ok(fn.mcMinOk(came(60), { minFrom: 60 }) && !fn.mcMinOk(came(59), { minFrom: 60 }) && !fn.mcMinOk(missed, { minFrom: 0 }));
  assert.ok(fn.mcMinOk(came(30), { minFrom: 10, minTo: 30 }) && !fn.mcMinOk(came(31), { minFrom: 10, minTo: 30 }));
  assert.equal(fn.mcMinLabel({ minFrom: 60 }), "60+ min");
  assert.equal(fn.mcMinLabel({ minFrom: 10, minTo: 30 }), "10–30 min");
  assert.ok(html.includes('inp("mc-tmin-a"') && html.includes('[["ge", "≥ at least"], ["le", "≤ at most"], ["between", "between"]]') && html.includes('mcMinApply()') && html.includes("mcMinOk(p, st)"));
});

test("RULE Suyash International (from 20 Aug 2026): placement comes from the link; a country code in 'Source' is not a source (audit 18 Dec)", () => {
  const l = mcx.leadRow(mcx.tabByKey("suy-intl"), { registration_date_ist: "20/11/2026 09:51 PM", email: "b@x.in", phone: "9715550000",
    landing_page: "https://meet.flutegandharvas.com/int?utm_source=Facebook_Mobile_Reels&utm_campaign=528515&utm_content=528813", source: "971" }, 5);
  assert.equal(l.placement, "Facebook_Mobile_Reels");
  assert.equal(l.campaign_id, "528515");
  assert.equal(l.landing_page, "https://meet.flutegandharvas.com/int");
  assert.equal(mcx.sourceGroup(l), "Facebook / Instagram ads");
});

test("RULE two sign-ups for the same masterclass: the FIRST one counts, whatever order the database returns (audit 18 Dec: live ≠ laptop)", () => {
  const a = { source_key: "free-master:100", sheet: "Free webinar · Mastersheet", email: "t@x.in", lead_source: "Facebook-English", webinar_day: "2026-11-15" };
  const b = { source_key: "free-master:900", sheet: "Free webinar · Mastersheet", email: "t@x.in", lead_source: "Youtube-English", placement: "youtube", webinar_day: "2026-11-15" };
  assert.equal(mcx.pickLead([a, b], "2026-11-15", "india"), a);
  assert.equal(mcx.pickLead([b, a], "2026-11-15", "india"), a);
  const lead = { ...a, sheet: "Lead Sheet · Indian Leads", source_key: "lead-indian:5000" };
  assert.equal(mcx.pickLead([b, a, lead], "2026-11-15", "india"), lead, "a more trusted sheet still wins");
});

test("RULE Masterclass: overall numbers via 'All time' (period + on the big numbers); the six groups in one row of small cards; big numbers = the same people as the groups; Lists picks a group from one dropdown (Sai 18 Dec)", () => {
  // Kundan 19 Dec added "Last 7 days" before it and "Your own dates…" at the end
  assert.ok(html.includes('[["7", "Last 7 days"], ["30", "Last 30 days"], ["all", "All time"]'));
  assert.ok(html.includes('<span>Your own dates</span>') && html.includes("mcCustomDates()"), "own dates (Kundan 19 Dec), now inside the period menu (review 21 Dec)");
  // Sai 19 Dec ("old cards only but better", then "six small cards in one row"): five cards, All time on one line, six group cards
  assert.ok(html.includes('class="mc-foot mc-alltime">All time: '));
  assert.ok(html.includes('<div class="mc-gcards mc-six">') && !html.includes("mcListAll("), "groups as six cards in one row, no all-time sub-lines");
  assert.ok(html.includes('${tile("missed", "Missed", T.missed,'), "the Missed card = the Missed group (same people)");
  assert.ok(html.includes('left6: ["Left before 45 min (not yet customers)"') && html.includes('late6: ["Joined after 45 min (not yet customers)"'), "each group card's total opens its people");
  assert.ok(html.includes('<span>Group</span><select') && !html.includes("function mcGroupBoxes("), "Lists: one Group dropdown, no boxes");
});

// Sai 18 Dec 'show leads better' on phones: each lead is one short card (name + status, class + source, contact)
test("RULE masterclass Lists on phones: each lead a short card, the table cells hidden", () => {
  assert.ok(html.includes("function mcPhoneCard(p, chip)"), "phone card builder");
  assert.ok(html.includes("${mcPhoneCard(p, true)}${personLink(p, esc(p.name"), "status chip before the name, the name opens the journey");
  assert.ok(/tr\.mc-prow td:not\(\.mc-pname\) \{ display: none; \}/.test(html), "other cells hidden on phones");
  assert.ok(html.includes(".mc-pc { display: none; }"), "card hidden on desktop");
});

// Sai 18 Dec: "if I open a lead from any page we need his journey from start to end" - any name opens #/person/…, oldest first
test("RULE person journey: names open #/person, the page lists oldest first, matched by email/phone only", () => {
  assert.ok(html.includes('else if (screen === "person") renderPerson(contentEl, ctx);'), "person page routed");
  assert.ok(/"Admin": \[[^\]]*"person"/.test(html), "Admin can open it");
  assert.ok(html.includes('${personLink(p, esc(p.name || "–"))}'), "masterclass names link to it");
  assert.ok(html.includes("Whole journey, start to end"), "learner page links to it");
  const server = fs.readFileSync(path.join(ROOT, "server", "journey.js"), "utf8"); // the /api/person build lives in journey.js since 21 Dec
  assert.ok(server.includes("personOrder([...person.items.filter(x => !x.merged), ...hack, ...kitItems, ...gsItems, ...waItems, ...showItems, ...fluteItems])"), "oldest first (Kit email lines too, 19 Dec; GoSurila and WhatsApp 21 Dec; compared as times 22 Dec; Diamond showcases and flute orders 29 Dec)");
  const mcSrc = fs.readFileSync(path.join(ROOT, "server", "masterclass.js"), "utf8");
  const pj = mcSrc.slice(mcSrc.indexOf("async function personJourneyOnce"), mcSrc.indexOf("/** One masterclass minute by minute"));
  assert.ok(!/normName|name\s*=\s*\$/.test(pj), "never matched by name");
});
// Kundan 19 Dec: "where are the people who joined on time, left before 45 minutes, and paid?" - their own group
test("RULE masterclass: left before the 45-minute mark and bought Silver = 'Attended < 45 min, paid' (Kundan 19 Dec)", () => {
  const regs = [{ name: "LeftPaid", email: "lp@x.in" }, { name: "LeftUnpaid", email: "lu@x.in" }];
  const parts = ["lp", "lu"].map(k => ({ email: `${k}@x.in`, join_time: "2026-12-13T05:20:00Z", leave_time: "2026-12-13T06:00:00Z" }));
  const { row, people } = mcRun(india13, regs, parts, [{ email: "lp@x.in", paymentDate: "2026-12-13", status: "paid" }]);
  assert.equal(people.find(p => p.name === "LeftPaid").segment, "left_paid");
  assert.equal(people.find(p => p.name === "LeftUnpaid").segment, "left_unpaid");
  assert.equal(row.segments.left_paid + row.segments.left_unpaid, row.left, "together they are everyone who left early");
  assert.ok(html.includes('left_paid: ["Attended < 45 min, paid"'), "the page names the group");
});

// Kundan 19 Dec: "who came immediately, who came in retargeting, who came in later weeks" - a missed person who came to a
// later masterclass (any type, a later day) is marked with that masterclass; the 8 pm Retarget the same day is not "later"
test("RULE masterclass: missed, came in a later week = the first later masterclass they joined (Kundan 19 Dec)", () => {
  const person = (email, joined, extra = {}) => ({ keys: [`e:${email}`], joined, paid: "none", source: "Organic", ...extra });
  const byKey = new Map([
    ["india:2026-12-06", { row: {}, people: [person("a@x.in", false), person("b@x.in", false, { cameLater: true }), person("c@x.in", false), person("d@x.in", false, { paid: "already" })] }],
    ["repeat:2026-12-06", { row: {}, people: [person("b@x.in", true)] }],
    ["intl:2026-12-12", { row: {}, people: [person("a@x.in", true)] }],
    ["india:2026-12-13", { row: {}, people: [person("a@x.in", true), person("d@x.in", true)] }]
  ]);
  mcx.markCameAfter(byKey);
  const p6 = byKey.get("india:2026-12-06").people;
  assert.deepEqual([p6[0].cameAfter.day, p6[0].cameAfter.kind], ["2026-12-12", "intl"], "the first later one");
  assert.equal(p6[1].cameAfter, null, "came at 8 pm the same day: Retarget, not 'later'");
  assert.equal(p6[2].cameAfter, null, "never came back");
  assert.equal(byKey.get("india:2026-12-06").row.missedCameAfter, 1, "already customers are left out of the count, like the big numbers");
});

// Pointer 1 (19 Dec) + Harsh 17 Dec timeline: doors 10:45, start 11:00, pitch 12:05, payments 12:10 (start + 65 / + 70)
test("RULE masterclass pitch line: heard = in the room at start + 65 min; left before it = the retarget list", () => {
  const start = new Date("2026-12-13T05:30:00Z"), m = n => +start + n * 60_000;
  assert.equal(mcx.PITCH_MIN, 65); assert.equal(mcx.PAY_MIN, 70); assert.equal(mcx.DOORS_MIN, 15);
  assert.equal(mcx.pitchState([[m(-10), m(120)]], start), "heard");
  assert.equal(mcx.pitchState([[m(0), m(50)]], start), "before", "stayed past 45 min, gone before the pitch");
  assert.equal(mcx.pitchState([[m(0), m(30)], [m(80), m(100)]], start), "before", "back after the pitch started: missed it");
  assert.equal(mcx.pitchState([[m(70), m(100)]], start), "after");
  assert.equal(mcx.pitchState([], start), null);
  const { row } = mcRun(india13, [{ name: "A", email: "a@x.in" }], [{ email: "a@x.in", join_time: "2026-12-13T05:30:00Z", leave_time: "2026-12-13T06:20:00Z" }]);
  assert.equal(row.pitch, "2026-12-13T06:35:00.000Z", "12:05 IST");
  assert.equal(row.leftBeforePitch, 1);
});

// Pointer 6 (19 Dec): buyers tied to a masterclass by email or phone, on or before the purchase; the rest are a worklist
test("RULE masterclass buyers: tied = in a masterclass on or before buying (email or phone); one row per buyer", () => {
  const people = [{ day: "2026-12-06", email: "a@x.in", phone: "" }, { day: "2026-12-13", email: "", phone: "98765 00002" }, { day: "2026-12-20", email: "late@x.in" }];
  const sales = [
    { email: "A@x.in", day: "2026-12-06", amount: 499 }, { email: "a@x.in", day: "2026-12-07", amount: 499 }, // same buyer twice
    { email: "other@x.in", phone: "+91 9876500002", day: "2026-12-13", amount: 499 }, // tied by phone
    { email: "late@x.in", day: "2026-12-14", amount: 499 }, // masterclass only after buying
    { email: "nobody@x.in", day: "2026-12-14", amount: 499 }
  ];
  const r = mcx.matchBuyers(sales, people);
  assert.deepEqual([r.buyers, r.matched, r.unmatched.length], [4, 2, 2]);
  assert.equal(r.unmatched.find(x => x.email === "late@x.in").inLaterOnly, true);
});

// Kundan 19 Dec "in the overview too, I want individual dates here - like Sunday 13th": the Session filter shows one
// masterclass; its change arrows compare it with the one before of the SAME type (not the 8 pm the same day)
test("RULE masterclass Session filter: one masterclass, compared with the one before of the same type (Kundan 19 Dec)", () => {
  const src = html.slice(html.indexOf("function mcOneSession"), html.indexOf("function mcSum("));
  const mcDay = d => d, MC_TYPE_SHORT = { india: "India 11 am", repeat: "Retarget 8 pm", intl: "International" };
  const mcOneSession = new Function("mcDay", "MC_TYPE_SHORT", src + "; return mcOneSession;")(mcDay, MC_TYPE_SHORT);
  const rows = [
    { key: "india:2026-12-13", market: "india", day: "2026-12-13", start: "2026-12-13T05:30:00Z" },
    { key: "repeat:2026-12-13", market: "repeat", day: "2026-12-13", start: "2026-12-13T14:30:00Z" },
    { key: "india:2026-12-06", market: "india", day: "2026-12-06", start: "2026-12-06T05:30:00Z" },
    { key: "intl:2026-12-12", market: "intl", day: "2026-12-12", start: "2026-12-12T15:00:00Z" }
  ];
  const P = mcOneSession(rows, "india:2026-12-13");
  assert.deepEqual(P.cur.map(x => x.key), ["india:2026-12-13"]);
  assert.deepEqual(P.prev.map(x => x.key), ["india:2026-12-06"], "the India 11 am before, not the 8 pm or International");
  assert.deepEqual(mcOneSession(rows, "intl:2026-12-12").prev, [], "first of its type: nothing to compare");
  assert.ok(html.includes("onclick=\"mcOnePick('${x.key}')\"") && html.includes("mcType(k) { Object.assign(mcState(), { type: k, one: \"\""), "picking a type or a period clears the session");
});

// Sai 19 Dec "if I change percent and people why bars changing, just numbers right": Each masterclass bars are always
// the share of each group; % / People only changes the numbers written inside
test("RULE masterclass Each masterclass: % and People draw the same bars, only the labels change (Sai 19 Dec)", () => {
  // Sai 21 Dec "change to normal but make it better": one bar per masterclass; the bar is the share in both views
  const src = html.slice(html.indexOf("function mcDrawOverview(d, P, all)"), html.indexOf('plugins: [{ id: "mcInside"'));
  assert.ok(src.includes("const val = (x, g) => Math.round(((seg1(x)[g] || 0) / tot(x)) * 1000) / 10;"), "bar length = share, in both views");
  assert.ok(!/max: pct/.test(src), "the axis is 0-100% in both views");
});

// Sai 19 Dec "came but minutes not showing": a person who missed 11 am and came at 8 pm carries their 8 pm minutes
// (laterMin), one who came in a later week carries that masterclass's minutes; under a minute reads <1, not 0
test("RULE masterclass: minutes for 'came at 8 pm' and 'came in a later week' (Sai 19 Dec)", () => {
  const morning = { w: india13, regs: [{ name: "R", email: "r@x.in" }, { name: "Z", email: "z@x.in" }, { name: "No", email: "n@x.in" }], parts: [] };
  const rt = { w: mcWeb("Flute Masterclass with Harsh Dave - Sunday 13th Dec, 8 pm", "2026-12-13T14:15:00Z", "u2"), regs: [{ name: "R", email: "r@x.in" }, { name: "Z", email: "z@x.in" }],
    parts: [{ email: "r@x.in", join_time: "2026-12-13T14:30:00Z", leave_time: "2026-12-13T15:22:00Z" }, { email: "z@x.in", join_time: "2026-12-13T14:30:00Z", leave_time: "2026-12-13T14:30:20Z" }] };
  const R = mcx.dayReport([rt], mcx.buildBuyerIndex([]));
  const cameElsewhere = new Map(R.people.filter(p => p.joined).flatMap(p => p.keys.map(k => [k, p.minutes])));
  const I = mcx.dayReport([morning], mcx.buildBuyerIndex([]), { cameElsewhere });
  const by = n => I.people.find(p => p.name === n);
  assert.deepEqual([by("R").cameLater, by("R").laterMin], [true, 52]);
  assert.deepEqual([by("Z").cameLater, by("Z").laterMin], [true, 0], "20 seconds = 0 min, still shown (<1)");
  assert.equal(by("No").laterMin, null);
  const byKey = new Map([["india:2026-12-06", { row: {}, people: [{ keys: ["e:a@x.in"], joined: false, paid: "none" }] }],
    ["india:2026-12-13", { row: {}, people: [{ keys: ["e:a@x.in"], joined: true, minutes: 41, paid: "none" }] }]]);
  mcx.markCameAfter(byKey);
  assert.deepEqual(byKey.get("india:2026-12-06").people[0].cameAfter, { day: "2026-12-13", kind: "india", minutes: 41 });
  assert.ok(html.includes('const mcMin = n => (n === 0 ? "<1" : fmtNum(n));'));
});

// Audit 19 Dec: 'tied' counts buyers who signed up for OR came to a masterclass before buying (live: 1,037 of 1,064;
// only 923 came), so the line must not say "a masterclass they were in"
test("RULE masterclass buyers line says 'signed up for or came to' (audit 19 Dec)", () => {
  assert.ok(html.includes("signed up for or came to a masterclass before buying (same email or phone)"));
  assert.ok(!html.includes("are tied to a masterclass they were in"));
});

// Sai 19 Dec "in missed persons why we have came at persons": missed India 11 am but came to the 8 pm Retarget the same day
// = their own group (came8pm), never in Missed; the Missed list holds only people who did not come that day
test("RULE masterclass: came at 8 pm instead is its own group, not Missed (Sai 19 Dec)", () => {
  const morning = { w: india13, regs: [{ name: "R", email: "r@x.in" }, { name: "No", email: "n@x.in" }], parts: [] };
  const rt = { w: mcWeb("Flute Masterclass with Harsh Dave - Sunday 13th Dec, 8 pm", "2026-12-13T14:15:00Z", "u2"), regs: [{ name: "R", email: "r@x.in" }],
    parts: [{ email: "r@x.in", join_time: "2026-12-13T14:30:00Z", leave_time: "2026-12-13T15:30:00Z" }] };
  const R = mcx.dayReport([rt], mcx.buildBuyerIndex([]));
  const I = mcx.dayReport([morning], mcx.buildBuyerIndex([]), { cameElsewhere: new Map(R.people.filter(p => p.joined).flatMap(p => p.keys.map(k => [k, p.minutes]))) });
  assert.equal(I.people.find(p => p.name === "R").segment, "came8pm");
  assert.equal(I.people.find(p => p.name === "No").segment, "missed");
  assert.deepEqual([I.row.segments.missed, I.row.segments.came8pm, I.row.missed], [1, 1, 2], "Sessions' 'did not come to this class' still counts both");
  assert.equal(I.row.by.source[I.people[0].source].missed, 1, "by source: came at 8 pm is not missed");
  assert.ok(html.includes('came8pm: ["Came at 8 pm instead (missed 11 am)", p => p.segment === "came8pm"'));
});

// Sai 19 Dec "in attended less than 45 min why minutes are 110 min" -> "minutes after class start": joined after the
// 45-minute mark = late; else 45+ minutes in the room after the class started = stayed; else left. Waiting before the
// start is not counted; a Zoom drop does not matter (the minutes are added up); the pitch allows a 10-minute drop
test("RULE masterclass: attended 45+ min = 45+ minutes after class start; minutes = after the start (Sai 19 Dec)", () => {
  const start = new Date("2026-12-13T05:30:00Z"), cut = new Date(+start + 45 * 60_000), m = n => +start + n * 60_000;
  assert.equal(mcx.clockSegment([[m(-7), m(43)], [m(47), m(112)]], cut, start), "stayed", "aditya49: a 4-minute drop at 11:45");
  assert.equal(mcx.clockSegment([[m(-15), m(33)]], cut, start), "left", "Prashant 10:45-11:33: 47 min in Zoom, 33 after the start");
  assert.equal(mcx.clockSegment([[m(-4), m(30)], [m(55), m(80)]], cut, start), "stayed", "away 25 min, but 55 min in the class in all");
  assert.equal(mcx.clockSegment([[m(10), m(40)]], cut, start), "left");
  assert.equal(mcx.clockSegment([[m(46), m(120)]], cut, start), "late", "first came after 11:45");
  assert.equal(mcx.clockSegment([], cut, start), "missed");
  assert.equal(mcx.classMinutes([[m(-15), m(33)]], start), 33);
  assert.equal(mcx.classMinutes([[m(-7), m(43)], [m(47), m(112)]], start), 108);
  assert.equal(mcx.pitchState([[m(0), m(63)], [m(67), m(100)]], start), "heard", "a drop over the pitch minute");
});

// Sai 19 Dec "how many registered, how many joined the same session, the next session and the retarget": the registered
// split four ways that add up (same session + 8 pm Retarget + a later session + none = registered); the freshness line
// is behind the eye, shown only while a Zoom read runs; the Meta box is on Sources
test("RULE masterclass: registered = same session + 8 pm + later session + none; status behind the eye (Sai 19 Dec)", () => {
  assert.ok(html.includes("same = Math.max(0, T.reg - T.missed - c8), never = Math.max(0, T.missed - later)"));
  assert.ok(html.includes('regCame: ["Registered and joined the same session", p => p.registered && p.joined && p.paid !== "already"'));
  assert.ok(html.includes('neverCame: ["Registered, did not join any", p => p.segment === "missed" && !p.cameAfter'));
  assert.ok(html.includes('${d.syncing ? `<div class="mc-status">${status}</div>` : ""}'), "status only while a Zoom read runs");
  assert.ok(html.includes('sources: (d, P) => (isAdmin() ? mcAdsHtml(P) : "") + mcSourcesHtml(d, P)'), "Meta ads on Sources");
  assert.ok(!html.includes("<p>Every free masterclass on Zoom"), "no sentence under the title");
});

// Sai 19 Dec "this page is not even understandable": the person page is a one-line story, then each step as
// date | tag | plain sentence; the same form filled for the same masterclass in two sheets is one line; filters only
// for kinds the person has, no counts on them
test("RULE person journey: story line, one tag per step, plain titles, same form in two sheets = one line (Sai 19 Dec)", () => {
  const mcSrc = fs.readFileSync(path.join(ROOT, "server", "masterclass.js"), "utf8");
  const pj = mcSrc.slice(mcSrc.indexOf("async function personJourneyOnce"), mcSrc.indexOf("/** One masterclass minute by minute"));
  assert.ok(pj.includes("const forms = new Map();") && pj.includes("if (!f.sheets.includes(l.sheet)) f.sheets.push(l.sheet); continue;"), "one line per form + masterclass");
  assert.ok(pj.includes('tag: "Signed up"') && pj.includes('tag: x.joined ? "Came" : "Did not come"') && pj.includes('tag: free ? "Free" : "Bought"'));
  assert.ok(pj.includes("came to the 8 pm Retarget the same day instead"), "missed 11 am but came at 8 pm says so");
  assert.ok(pj.includes("counts: { signups: forms.size"), "sign-ups counted once per form");
  // Sai 21 Dec "all journeys must be better": the one-line story became four number boxes (signed up, came, bought, emails)
  assert.ok(html.includes('<div class="pj-stats">${stats}</div>') && html.includes('stat("Signed up"') && html.includes('stat("Bought"') && html.includes("const shownPF = Object.entries(PF).filter("), "number boxes + only the filters the person has");
  assert.ok(!/\(\$\{fmtNum\(kinds \?/.test(html), "no counts on the filters");
});

// Sai 19 Dec "for this table give eye icon to close and on": the Meta campaign table opens and closes with an eye in the
// box header; closed at first (the summary cards stay)
test("RULE Meta box: the campaign table is behind an eye, closed at first (Sai 19 Dec)", () => {
  assert.ok(html.includes('onclick="mcState().adsOpen = !mcState().adsOpen; render()"'));
  assert.ok(html.includes('${st.adsOpen ? `<div class="table-wrap"><table class="data-table mc-ads-t">'));
  assert.ok(html.includes("campaigns · tap the eye to see each one"));
});

// Sai 19 Dec: "dont change any for now" - Kit is read only. The CRM never tags, sends or edits anything in Kit: the only
// non-GET call is Kit's subscriber search (it reads). If a write is ever added, this rule must be changed on purpose.
test("RULE Kit is read only: GET requests and the subscriber search, nothing else", () => {
  const src = fs.readFileSync(path.join(ROOT, "server", "kit.js"), "utf8");
  assert.ok(src.includes('method = "GET"'), "GET unless said otherwise");
  const methods = [...src.matchAll(/method:\s*"([A-Z]+)"/g)].map(m => m[1]);
  assert.deepEqual([...new Set(methods)], ["POST"], "no PUT / PATCH / DELETE anywhere");
  const posts = [...src.matchAll(/kitFetch\(("[^"]+"|`[^`]+`)[^)]*method:\s*"POST"/g)].map(m => m[1]);
  assert.deepEqual([...new Set(posts)], ['"/v4/subscribers/filter"'], "the only POST is the search");
  assert.ok(!/\/v4\/(tags\/[^"`]*\/subscribers"?\s*,\s*\{[^}]*POST|broadcasts"?\s*,\s*\{[^}]*POST|bulk)/.test(src), "no tagging, no sending, no bulk");
});

// Sai 21 Dec "hackathon tab not opening": the Hackathon link in the left menu opens the Hackathon page from every other
// page (Kit, Masterclass, WhatsApp, a person, Customers); on GoSurila a Straight / Side pick only switches GoSurila
test("RULE menu: Hackathon opens from every other page (Sai 21 Dec)", () => {
  const src = html.slice(html.indexOf("      setFlute(p, ev) {"), html.indexOf("      changeRegion(r) {"));
  assert.ok(src.includes('const stay = screen === "gosurila" && p !== "All";'));
  assert.ok(src.includes('if (screen === "soon" || (OWN_SCREENS.includes(screen) && !stay)) navigate("#/overview"); else render();'));
  for (const s of ["kit", "masterclass", "whatsapp", "person", "learners"]) assert.ok(html.includes(`"${s}"`) && /const OWN_SCREENS = \[\.\.\.CUSTOMER_SCREENS, [^\]]*\]/.test(html));
});

// Sai 21 Dec "in kit email can we show sent templates?": each one-off email as Kit sent it, in a locked frame - its own
// page with no scripts or forms, framed only by this site, and a sandboxed iframe (links open in a new tab)
test("RULE Kit email preview: locked page in a sandboxed frame (Sai 21 Dec)", () => {
  const idx = fs.readFileSync(path.join(ROOT, "server", "index.js"), "utf8");
  const route = idx.slice(idx.indexOf('app.get("/api/kit/emails/:id/preview"'), idx.indexOf("// People as chats (Sai 21 Dec"));
  assert.ok(route.includes(`"Content-Security-Policy": "default-src 'none';`) && route.includes("form-action 'none'") && route.includes("frame-ancestors 'self'"));
  assert.ok(!/script-src/.test(route), "no scripts in the email page");
  assert.ok(html.includes('sandbox="allow-popups allow-popups-to-escape-sandbox"'), "the frame can't run scripts or reach the CRM");
});
test("RULE Kit email preview carries its no-scripts rule inside the page too (agent37 proxy replaces headers)", () => {
  const idx = fs.readFileSync(path.join(ROOT, "server", "index.js"), "utf8");
  assert.ok(idx.includes(`<meta http-equiv="Content-Security-Policy" content="default-src 'none';`));
});

// Data container (build plan project 1, 21 Dec): the Meta ad's creative is read whichever way the ad was built
test("RULE Meta creative: headline / text / picture from a plain, video or dynamic ad (Data container 21 Dec)", async () => {
  const { creativeOf } = await import("../server/meta.js");
  assert.deepEqual(creativeOf({ creative: { object_type: "VIDEO", object_story_spec: { video_data: { title: "Learn Bansuri", message: "13 weeks", image_url: "https://x.fbcdn.net/a.jpg" } } } }),
    { kind: "video", title: "Learn Bansuri", body: "13 weeks", thumbnail_url: "https://x.fbcdn.net/a.jpg", link_url: null });
  const dyn = creativeOf({ creative: { object_type: "SHARE", thumbnail_url: "https://t", asset_feed_spec: { titles: [{ text: "Free Webinar" }], bodies: [{ text: "Play flute" }], link_urls: [{ website_url: "https://daveharsh.com" }] } } });
  assert.deepEqual([dyn.title, dyn.body, dyn.link_url], ["Free Webinar", "Play flute", "https://daveharsh.com"]);
  assert.equal(creativeOf({}).title, null);
});

// Data container: each tool's people tied to the rest; a Meta ad ID is 14+ digits (12-digit IDs are Google Ads)
test("RULE data check: tied by email or phone; Meta check counts only Meta-length ad IDs (Data container 21 Dec)", async () => {
  const { _test } = await import("../server/datacheck.js");
  const keys = r => [r.e ? "e:" + r.e : null, r.p ? "p:" + r.p : null].filter(Boolean);
  const S = { keys, meta: [{ ad_id: "120240381247450095" }],
    leads: [{ e: "a@x.in", ad_id: "120240381247450100", recent: true }, { e: "b@x.in", ad_id: "828097284139", recent: true }, { e: "c@x.in", ad_id: "999999999999999999", recent: true }],
    sales: [{ e: "a@x.in" }, { p: "9876500001" }], learners: [], kit: [], mcPeople: [], wa: [{ p: "9876500002", learner_id: null }], gosurilaByEmail: null,
    sets: { signup: new Set(["e:a@x.in"]), zoomMc: new Set(), sale: new Set(), tagmango: new Set(), kit: new Set(), whatsapp: new Set(), gosurila: new Set() } };
  const c = Object.fromEntries(_test.checks(S).map(([k, , rows, ok]) => [k, rows.map(ok)]));
  assert.deepEqual(c.meta, [true, false], "the 15-digit match counts, the Google 12-digit ID is left out, an unknown Meta ID is not tied");
  assert.deepEqual(c.sales, [true, false], "a buyer seen in a sign-up is tied; a phone nobody else has is not");
  assert.deepEqual(c.whatsapp, [false]);
  assert.deepEqual(c.gosurila, [], "no GoSurila copy: nothing counted");
});

// Data container: an unmatched Zoom name should be fixed within 24 hours of the class
test("RULE Zoom names waiting more than 24 hours raise a red alert (Data container 21 Dec)", () => {
  const src = fs.readFileSync(path.join(ROOT, "server", "store.js"), "utf8");
  assert.ok(src.includes('reviewVisible(m, c).filter(u => u.lastSeen && u.lastSeen < addDays(c.today, -1))') && src.includes('id: "unmatched-24h", severity: "red"'));
});

test("RULE send email: one panel everywhere - write new or start from a Kit email, a test to me, then the list (Sai 21 Dec)", () => {
  assert.ok(html.includes("window.openEmailSend = (o) =>"));
  assert.ok(html.includes('[["write", "Write new"], ["kit", "Start from a Kit email"]]'));
  assert.ok(html.includes("Send a test to me") && html.includes('onclick="emSendList()"') && html.includes("Yes, send to ${toWord(n)}"), "the list needs a second Yes click");
  assert.ok(html.includes("everyone: false,") && html.includes("Everyone in this list"), "nobody is picked unless ticked; everyone is a choice (Sai 21 Dec)");
  assert.ok(html.includes('["send", "Send"]'), "Kit has a Send tab");
  assert.ok(html.includes('sandbox="" title="Preview"'), "the preview never runs scripts");
});

test("RULE send email from every list: tick one or many, or the whole filtered list; and from a person's page (Sai 21 Dec)", () => {
  for (const k of ['emSendBtn("mc", "mcEmailSend()")', 'emSendBtn("cl-" + activeTab.id, "listEmailSend()")', 'emSendBtn("cust", "custEmailSend()")', 'emSendBtn("gs", "gsEmailSend()")', 'emSendBtn("kit", "kitEmailSend()")', 'onclick="pjEmailSend(this)"'])
    assert.ok(html.includes(k), k);
  assert.ok(html.includes('class="em-tick"') && html.includes("Nothing ticked = the whole list as filtered on screen."));
  assert.ok(html.includes("all: { learnerIds: listEmailRows.ids }") && html.includes("all: { learnerIds: gsEmailList.ids }"), "call-list and GoSurila sends go by learner id (callers can use them)");
});

// Sai 21 Dec: "if they ask to reply draft it will also give so they can copy"
test("RULE the assistant's drafts show as a box with Copy, and 'Use in Send email' for Admins and Team members (Sai 21 Dec)", () => {
  const src = html.slice(html.indexOf("    function chatFormat(t) {"), html.indexOf("    const SpeechRec =")) +
    html.slice(html.indexOf("    // Copy the draft; if the browser"), html.indexOf("    async function chatAskServer() {"));
  const escSrc = html.slice(html.indexOf("    function esc(str) {"), html.indexOf("}", html.indexOf('.replace(/"/g, "&quot;")')) + 1);
  const run = (role, text) => {
    const chat = { drafts: [] }, win = {}, toasts = [];
    const state = { user: { role } };
    win.openEmailSend = o => { state.em = { label: o.label, people: o.people, subject: "", text: "Hi {name},\n\n" }; };
    win.emPaint = () => { state.painted = true; };
    const f = new Function("chat", "state", "window", "showToast", "navigator", `${escSrc}\n${src}\nreturn chatFormat;`);
    const chatFormat = f(chat, state, win, t => toasts.push(t), {});
    return { out: chatFormat(text), chat, win, state };
  };
  const text = "Here is the email:\n```draft\nSubject: Your class link\n\nHi {name}, <b>see you</b> on Sunday.\n```\nShall I shorten it?";
  const a = run("Admin", text);
  assert.match(a.out, /<div class="chat-draft"><pre id="chat-draft-0">Subject: Your class link\n\nHi \{name\}, &lt;b&gt;see you&lt;\/b&gt; on Sunday\.<\/pre>/, "the draft is escaped, line breaks kept");
  assert.match(a.out, /onclick="chatDraftCopy\(0\)">Copy<\/button>/);
  assert.match(a.out, /onclick="chatDraftEmail\(0\)">Use in Send email<\/button>/);
  assert.match(a.out, /<p>Here is the email:<\/p>.*<p>Shall I shorten it\?<\/p>/s);
  a.win.chatDraftEmail(0);
  assert.deepEqual([a.state.em.label, a.state.em.people, a.state.em.subject, a.state.em.text, a.state.painted], ["From the assistant", [], "Your class link", "Hi {name}, <b>see you</b> on Sunday.\n", true]);
  assert.match(run("Team member", text).out, /Use in Send email/);
  const v = run("Viewer", text).out;
  assert.match(v, /Copy<\/button>/);
  assert.doesNotMatch(v, /Use in Send email/, "Viewers can't send email");
  // no subject line: the whole draft is the email
  const b = run("Admin", "```draft\nHi {name}, call me back.\n```");
  b.win.chatDraftEmail(0);
  assert.deepEqual([b.state.em.subject, b.state.em.text], ["", "Hi {name}, call me back.\n"]);
  assert.ok(html.includes("chat.drafts = []; // filled by chatFormat"), "the Copy buttons point at this render's drafts");
});

test("RULE send email to one person: no picking step, their name on the buttons; a number only for more (Sai 21 Dec)", () => {
  assert.ok(html.includes("const solo = em.rows.length === 1 && !em.all && one;"));
  assert.ok(html.includes('const toWord = k => (oneName && k === 1 ? esc(oneName) : `${fmtNum(k)} ${k === 1 ? "person" : "people"}`);'));
  assert.ok(html.includes("Yes, send to ${toWord(n)}") && html.includes("`Send to ${toWord(n)}`"));
});

test("RULE long lists go page by page, not endless scrolling (Sai 21 Dec); By platform / placement / sheet are gone", () => {
  for (const k of ['pager("mcl"', 'pager("mcroom"', 'pager("mcsess"', 'pager("gsp"', 'pager("kitc"', 'pager("kitp"']) assert.ok(html.includes(k), k);
  assert.ok(!html.includes('onclick="mcMore()">Show more') && !html.includes('onclick="gsMore()">Show more') && !html.includes('onclick="kitPeopleMore()">Show more'));
  assert.ok(html.includes('const MC_DIMS = [["source", "Source"]];'));
});

test("RULE 21 Dec numbers audit: Bought counts each buyer once over a period; arrows say last week; the at-risk label says what it counts", () => {
  const mcSrc = fs.readFileSync(path.join(ROOT, "server", "masterclass.js"), "utf8");
  assert.ok(mcSrc.includes('paidWho: people.filter(p => p.paid === "paid").map(p => p.keys).filter(k => k && k.length),'), "who bought is saved per masterclass (every key)");
  assert.ok(html.includes("t.paidPeople = mcCountPeople(rows.flatMap(r => r.paidWho));") && html.includes("paid: x.paidPeople ?? x.paid });"), "the tile counts people once");
  assert.ok(html.includes("= people up or down against last week") && !html.includes("= people up or down against week 1"));
  assert.ok(html.includes('rk.practiceHeld ? ", skipped Tue and Thu" : ""'));
});

test("RULE Meta ads: the 8 pm Retarget alone shows a note, not India's spend next to 0 sign-ups (21 Dec audit)", () => {
  assert.ok(html.includes('if (keys.length && keys.every(k => k.startsWith("repeat:"))) return') && html.includes("The 8 pm Retarget has no ads of its own"));
});

test("RULE one Silver-buyer rule everywhere: a Lead Sheet sale above Rs 0, or a TagMango Silver purchase; flutes, Diamond, free sign-ups and Rs 0 coupons are not (21 Dec audit)", async () => {
  const { isSilverProduct, buildBuyerIndex } = await import("../server/masterclass.js");
  for (const p of ["Flute Foundation - Silver 0211", "Upto FFC · Flute Foundation - International (Silver)", "December Hackathon · Flute Foundation - Silver"]) assert.ok(isSilverProduct(p), p);
  for (const p of ["Straight Flute A Scale Premium Bamboo Flute", "Family Member Diamond Lifetime Free Access", "Learn to Play Flute - Free 90 Minutes Masterclass Now", ""]) assert.ok(!isSilverProduct(p), p);
  const ix = buildBuyerIndex([{ email: "flute@x.com", paymentDate: "2026-12-10", status: "paid", product: "Straight Flute A Scale Premium Bamboo Flute" },
    { email: "silver@x.com", paymentDate: "2026-12-10", status: "paid", product: "Flute Foundation - Silver 0211" }], [{ email: "free@x.com", paid_on: "2026-12-10", amount: 0 }]);
  assert.ok(ix.byEmail.has("silver@x.com") && !ix.byEmail.has("flute@x.com") && !ix.byEmail.has("free@x.com"));
  const mcSrc = fs.readFileSync(path.join(ROOT, "server", "masterclass.js"), "utf8");
  assert.ok(mcSrc.includes(".filter(l => !l.product || isSilverProduct(l.product)).map(l => ({ source_key: l.source_key, sheet: \"TagMango\""), "the buyers line uses the same buyers");
  assert.ok(mcSrc.includes('items.push({ kind: free ? "free" : "paid"'), "a Rs 0 coupon shows as free on the journey, not Bought");
});

test("RULE Bought Silver: the big number is people (each buyer once), the % is sign-ups that bought ÷ sign-ups (like with like, 21 Dec audit)", () => {
  assert.ok(html.includes('tile("paid", "Bought Silver", T.paid, `${mcPct(t.paid, T.reg)} of sign-ups bought`'));
});

test("RULE Masterclass: no Coming up line, and the Meta ads box is hidden for now (Sai 21 Dec)", () => {
  assert.ok(!html.includes("        ${mcUpcomingHtml(d)}\n") && html.includes("Sai 21 Dec: the Coming up line is taken off"));
  // 22 Dec: only the Ads & ROAS tab shows the campaigns (force); the Sources tab still calls it without, so stays hidden
  assert.ok(html.includes("const SHOW_META_ADS = false;") && html.includes("if (!SHOW_META_ADS && !force) return \"\";") && html.includes("(isAdmin() ? mcAdsHtml(P) : \"\") + mcSourcesHtml(d, P)"));
});

// Kundan 22 Dec "items are not in time order" (rahul.mld30: the TagMango payment, a date with no time, sat after the day's
// later lines): the journey is oldest first by the real time, whatever way the time is written; a purchase with only a
// date sorts just after that day's masterclass line, or at the end of the day (IST) when there was none; ties keep their order
test("RULE person journey order: real time, mixed formats; a date-only purchase right after that day's masterclass (Kundan 22 Dec)", async () => {
  const { personOrder } = await import("../server/journey.js");
  const items = [
    { kind: "signup", dateOnly: true, at: "2026-12-11T00:00:00+05:30", t: "signup" },
    { kind: "mail", at: "2026-12-13T05:15:00.000Z", t: "mail" },
    { kind: "masterclass", key: "india:2026-12-13", at: "2026-12-13T05:31:09.000Z", t: "came" },
    { kind: "app", at: "2026-12-13T12:44:53.228Z", t: "gosurila" },
    { kind: "missed", at: "2026-12-13T13:30:00.000Z", t: "hack-missed" }, // a missed Hackathon Sunday is not a masterclass line
    { kind: "free", dateOnly: true, at: "2026-12-13T23:59:00+05:30", t: "coupon" },
    { kind: "session", at: "2026-12-13T15:29:00.000Z", t: "sunday" },
    { kind: "paid", dateOnly: true, at: "2026-12-12T18:31:00.000Z", t: "paid" }, // 13 Dec 00:01 IST, date only
    { kind: "whatsapp", at: "2026-12-13T19:30:00.000Z", t: "wa-14dec-1am" }, // 14 Dec 01:00 IST
    { kind: "paid", dateOnly: true, at: "2026-12-15T00:00:00+05:30", t: "paid-no-class" },
    { kind: "session", at: "2026-12-15T15:29:00.000Z", t: "tue" },
    { kind: "tag", at: "2026-12-10T20:00:00.000Z", t: "tag-11dec-1:30am" }, // 11 Dec 01:30 IST: after the 11 Dec sign-up (00:00 IST)
    { kind: "mail", at: "2026-12-20T03:30:00.000Z", t: "tie-a" }, { kind: "tag", at: "2026-12-20T03:30:00Z", t: "tie-b" }
  ];
  assert.deepEqual(personOrder(items).map(x => x.t), ["signup", "tag-11dec-1:30am", "mail", "came", "coupon", "paid", "gosurila", "hack-missed", "sunday", "wa-14dec-1am", "tue", "paid-no-class", "tie-a", "tie-b"]);
});

// Kundan 22 Dec "See the email shows an error": the person page (Admin, Team member) may open the email; when Kit can't give
// it, the frame shows a short page in plain words with the saved subject and sent date - not a raw JSON error, not cached
test("RULE Kit email preview: same people as the person page; a plain-words page when Kit can't give it (Kundan 22 Dec)", async () => {
  const { kitPreviewWhy, kitPreviewProblemPage } = await import("../server/kit.js");
  assert.equal(kitPreviewWhy(new Error("Kit refused the key (HTTP 401)")), "Kit did not accept our key.");
  assert.equal(kitPreviewWhy(new Error("Kit HTTP 404 on /v4/broadcasts/9")), "Kit does not have this email any more.");
  assert.equal(kitPreviewWhy(new Error("fetch failed")), "Kit could not be reached.");
  const p = kitPreviewProblemPage({ why: "Kit did not accept our key.", subject: "Hi (name), <b>join</b>", sentAt: "2026-12-13T05:30:00.000Z", name: "Rahul" });
  assert.ok(p.includes("This email can't be shown right now:</b> Kit did not accept our key."));
  assert.ok(p.includes("The subject was: <b>Hi Rahul, &lt;b&gt;join&lt;/b&gt;</b>"), "subject from our copy, with their name, escaped");
  assert.ok(/Sent 13 Dec 2026, 11:00\s?am/i.test(p), "sent date in IST");
  assert.ok(!/<script/i.test(p));
  const idx = fs.readFileSync(path.join(ROOT, "server", "index.js"), "utf8");
  const route = idx.slice(idx.indexOf('app.get("/api/kit/emails/:id/preview"'), idx.indexOf("// People as chats (Sai 21 Dec"));
  assert.ok(route.includes('requireRole("Admin", "Viewer", "Team member")'), "Team member (person page) can see it too");
  assert.ok(/\/api\/person", requireRole\("Admin", "Team member"\)/.test(idx), "the person page's roles");
  assert.ok(!route.includes("throw bad("), "never a JSON error inside the frame");
  assert.ok(route.includes("kit.kitPreviewProblemPage({") && route.includes('"no-store"') && route.includes("SELECT subject, send_at FROM kit_emails WHERE id = $1"), "saved subject, error page not cached");
});

// Kundan 22 Dec "See the class does nothing": it goes to Masterclass › Sessions with that class, even when the masterclass
// list loads after; and it is not shown to someone who can't open Masterclass
test("RULE See the class: opens Masterclass Sessions on that class; hidden without Masterclass access (Kundan 22 Dec)", () => {
  assert.ok(html.includes('mcOpenSession(key) { const st = mcState(); Object.assign(st, { tab: "sessions", sess: key, at: null, q: "", limit: 100, pendSess: key });'));
  assert.ok(html.includes('if (getRoute().screen !== "masterclass") navigate("#/masterclass"); else render();'), "goes to the Masterclass page");
  assert.ok(html.includes("if (st.pendSess) mcFixSess(d, st);"), "type / period fixed once the masterclasses arrive");
  assert.ok(html.includes('x.key && x.kind !== "upcoming" && canMc ?') && html.includes('canMc = allowedScreens().includes("masterclass")'));
  const at = html.indexOf("    function mcFixSess(d, st) {"), src = html.slice(at, html.indexOf("\n    }", at) + 6);
  const mcFixSess = new Function("mcPeriod", "mcRowsOf", src + "; return mcFixSess;")(
    (rows, period) => ({ cur: rows.filter(r => period === "all" || r.day.startsWith(period)) }), (d, type) => d.rows.filter(r => type === "all" || r.market === type));
  const d = { rows: [{ key: "india:2026-10-18", market: "india", day: "2026-10-18" }, { key: "intl:2026-12-12", market: "intl", day: "2026-12-12" }] };
  const st = { type: "intl", period: "2026-12", one: "intl:2026-12-12", pendSess: "india:2026-10-18" };
  mcFixSess(d, st);
  assert.deepEqual(st, { type: "india", period: "2026-10", one: "", pendSess: null });
});

// Kundan 22 Dec "the important events should be big, the reminders small ... grouped like an email logo with the number of
// emails, if they click on it, it can expand": Kit emails / tags fold into one line when back to back; the Emails tab doesn't fold
test("RULE journey look: Kit emails and tags are small and fold into one tap-to-open line (Kundan 22 Dec)", () => {
  const src = html.slice(html.indexOf("    // ---- journey folding"), html.indexOf("    // ---- end journey folding"));
  const { pjEntries, pjGroupLine, pjMinor } = new Function(`${src}; return { pjEntries, pjGroupLine, pjMinor };`)();
  const m = (mail, at) => ({ kind: "mail", mail, at }), t = at => ({ kind: "tag", at }), main = (kind, at) => ({ kind, at });
  const items = [main("signup", "1"), t("2"), main("masterclass", "3"), m("sent", "4"), m("opened", "5"), m("clicked", "6"), t("7"), m("sent", "8"), main("paid", "9")];
  const e = pjEntries(items);
  assert.deepEqual(e.map(x => (x.group ? `G${x.group.length}` : x.item.kind)), ["signup", "tag", "masterclass", "G5", "paid"], "a single small line stays a line; back-to-back ones (any days) fold");
  assert.equal(pjGroupLine(e[3].group), "4 emails · 2 opened · 1 tag");
  assert.equal(pjGroupLine([t("1"), t("2")]), "2 Kit tags");
  assert.equal(pjEntries(items, false).length, items.length, "Emails tab: every email on its own line");
  assert.ok(pjMinor({ kind: "mail" }) && pjMinor({ kind: "tag" }) && !["signup", "masterclass", "missed", "paid", "free", "refund", "batch", "session", "registered", "app", "call", "whatsapp", "meeting", "note", "dnc", "upcoming"].some(k => pjMinor({ kind: k })));
  assert.ok(html.includes('pjEntries(items, pf !== "kit")') && html.includes('iconSvg("mail", 14)') && html.includes("state.pjGroups"));
  assert.ok(html.includes(".pj-row:not(.pj-minor) .pj-body .pj-title { font-size: 15px; font-weight: 700; }"), "main events bold and bigger");
  assert.ok(html.includes(".pj-minor .pj-body .pj-title { font-size: 12.5px; font-weight: 400; color: var(--text-muted); }"), "small grey lines");
});

// 22 Dec (Razorpay + Cashfree read): the sheet's Rs 0 RAZOR / DIRECT rows are real sales paid outside TagMango - the journey
// says "Bought Silver (paid on Razorpay)" with the gateway amount, not "Got Silver free (coupon)"
test("RULE journey: a Rs 0 Razorpay / Direct sheet row is a purchase with the gateway amount, not a free coupon (22 Dec)", () => {
  const mcSrc = fs.readFileSync(path.join(ROOT, "server", "masterclass.js"), "utf8");
  const pj = mcSrc.slice(mcSrc.indexOf("async function personJourneyOnce"), mcSrc.indexOf("/** One masterclass minute by minute"));
  assert.ok(pj.includes("coupon, paid_via FROM mc_sales"), "paid_via is read");
  assert.ok(pj.includes("FROM pay_payments") && pj.includes(".catch(() => [])"), "gateway payments read, no table = none");
  assert.ok(pj.includes("const outside = paidOutsideRow(b), free = !outside &&"), "Rs 0 + Razorpay/Direct/one-off coupon is not free");
  assert.ok(pj.includes("(paid on ${g ?") && pj.includes('"amount not found"'), "title names the gateway; amount never guessed");
});

// 22 Dec audit: a TagMango Silver learner whose sheet row that week is a free coupon (Rs 0, not Razorpay / Direct) got it
// free - not a buyer; a Rs 0 RAZOR / DIRECT row is a real sale paid outside TagMango and keeps the TagMango purchase
test("RULE Silver buyer: a TagMango purchase with a free-coupon sheet row within 3 days is not a buyer (22 Dec audit)", async () => {
  const { buildBuyerIndex } = await import("../server/masterclass.js");
  const L = (email, d) => ({ email, paymentDate: d, status: "paid", product: "Flute Foundation - Silver" });
  const ix = buildBuyerIndex([L("free@x.in", "2026-12-06"), L("razor@x.in", "2026-12-06"), L("old@x.in", "2026-12-06"), L("plain@x.in", "2026-12-06")], [
    { email: "free@x.in", paid_on: "2026-12-07", amount: 0, paid_via: "TagMango" },
    { email: "razor@x.in", paid_on: "2026-12-06", amount: 0, paid_via: "Razorpay" },
    { email: "old@x.in", paid_on: "2026-11-20", amount: 0, paid_via: "" }]);
  assert.ok(!ix.byEmail.has("free@x.in"), "free coupon the same week: not bought");
  assert.ok(ix.byEmail.has("razor@x.in"), "Rs 0 Razorpay row: paid outside TagMango, still a buyer");
  assert.ok(ix.byEmail.has("old@x.in"), "a free row weeks earlier doesn't cancel a later purchase");
  assert.ok(ix.byEmail.has("plain@x.in"));
});
// 22 Dec audit: the journey merged a Rs 0 RAZOR / DIRECT sheet row into the TagMango line ("Paid on TagMango · coupon RAZOR")
test("RULE journey: a Razorpay / Direct sale keeps its own title when merged with TagMango; only the same product merges (22 Dec)", () => {
  const src = fs.readFileSync(path.join(ROOT, "server", "journey.js"), "utf8");
  assert.ok(src.includes("silverish(s.product) === silverish(") && src.includes("if (same.outside) { x.title = same.title;"));
  const mcSrc = fs.readFileSync(path.join(ROOT, "server", "masterclass.js"), "utf8");
  assert.ok(mcSrc.includes(".filter(isSilverPayment)).catch(() => [])") && mcSrc.includes("<= 3 * 864e5)"), "journey uses the ROAS Silver rule and 3 days");
});
// 22 Dec audit: an email subject showed "Hi (name)," when Kit had no first name - the person's own first name is used
test("RULE journey: email subjects use the person's first name when Kit has none (22 Dec audit)", () => {
  assert.ok(html.includes('const fn = String(kp.firstName || "").trim() || titleCase(String(d.name || "").trim()'), "falls back to the person's name");
});

// 2nd audit 22 Dec: the sheet writes a Cashfree payer as "Free coupon" Rs 0 with a one-off code (153A7C21-…); 33 of 33 had a
// Cashfree payment. Those are buyers; a named free coupon (MAGICFAM…) is free; a free Silver before a class = "already"
test("RULE Silver buyer: a one-off coupon code is a Cashfree sale, a named free coupon is free and still owns Silver (2nd audit 22 Dec)", async () => {
  const { buildBuyerIndex, isOneOffCoupon, paidOutsideRow, freeCouponRow } = await import("../server/masterclass.js");
  assert.ok(isOneOffCoupon("153A7C21-1B2C-4D5E-8F90-ABCDEF123456") && !isOneOffCoupon("MAGICFAM") && !isOneOffCoupon(""));
  const cf = { amount: 0, paid_via: "Free coupon", coupon: "153a7c21-1b2c-4d5e-8f90-abcdef123456" };
  assert.ok(paidOutsideRow(cf) && !freeCouponRow(cf));
  assert.ok(freeCouponRow({ amount: 0, paid_via: "Free coupon", coupon: "MAGICFAM" }) && !freeCouponRow({ amount: 0, paid_via: "Razorpay", coupon: "RAZOR" }));
  const L = (email, d) => ({ email, paymentDate: d, status: "paid", product: "Flute Foundation - Silver" });
  const ix = buildBuyerIndex([L("cf@x.in", "2026-12-20"), L("magic@x.in", "2026-11-20")], [
    { email: "cf@x.in", paid_on: "2026-12-20", amount: 0, paid_via: "Free coupon", coupon: cf.coupon },
    { email: "magic@x.in", paid_on: "2026-11-20", amount: 0, paid_via: "Free coupon", coupon: "MAGICFAM" }]);
  assert.ok(ix.byEmail.has("cf@x.in"), "Cashfree one-off coupon: a buyer");
  assert.ok(!ix.byEmail.has("magic@x.in") && ix.ownE.has("magic@x.in"), "named free coupon: not bought, but owns Silver");
  const src = fs.readFileSync(path.join(ROOT, "server", "masterclass.js"), "utf8");
  assert.ok(src.includes('if (own.length) paid = { state: "already", on: own[0] }'), "owning free Silver before a class = already");
  const pay = fs.readFileSync(path.join(ROOT, "server", "payments.js"), "utf8");
  assert.ok(pay.includes("export const paidOutsideTagMango = s => paidOutsideRow(s);") && pay.includes("paid_via, coupon FROM mc_sales"), "gateways fill one-off coupon rows");
  assert.ok(pay.includes("addDays(a.to, -90) : PAY_SINCE)"), "refunds: from the start until saved, then 90 days back each read");
  assert.ok(pay.includes("moneyOf({ keys, peopleByKey, sales, payments: pays, src })"), "a Meta / Google view counts its own buyers");
  const j = fs.readFileSync(path.join(ROOT, "server", "journey.js"), "utf8");
  assert.ok(j.includes('Object.assign(x, { kind: "free", tag: "Free", title: fr.title') && j.includes("seenFree"), "journey: free Silver is one free line, no duplicates");
});

// Sai 22 Dec "check mobile view as well, it is not good, check every page and fix" + "card and all simple" for Ads money
test("RULE phone view: no sideways page scroll, nothing under the bottom bar, compact tiles, simple Ads money card (22 Dec)", () => {
  assert.ok(html.includes("Phone pass (Sai 22 Dec"), "one phone block, last in the stylesheet");
  assert.ok(html.includes(".content-area { padding-bottom: calc(96px + env(safe-area-inset-bottom)) !important; }"), "room for the bottom bar");
  assert.ok(html.includes(".dash-head-r { width: calc(100% + 12px) !important; margin-right: -12px !important;") && html.includes(".hub-tabs.gs-tabs { margin: 0 -12px !important; }"), "strips bleed 12 px, not 16 (was a 4 px sideways scroll)");
  assert.ok(html.includes(".mc-tiles:not(.mc-roas-3) { grid-template-columns: repeat(2, minmax(0, 1fr)) !important;"), "Masterclass numbers two per row on a phone");
  assert.ok(html.includes(".pj-stats { grid-auto-flow: row !important; grid-template-columns: repeat(2, minmax(0, 1fr)) !important;"), "person page numbers 2 x 2");
  assert.ok(html.includes(".mc-sess-wrap { grid-template-columns: minmax(0, 1fr) !important; }"), "Sessions no longer 1,254 px wide");
  assert.ok(html.includes(".fb-row { flex-wrap: wrap !important; overflow: visible !important;"), "period + Filters visible, menu not clipped");
  assert.ok(html.includes(".jr-axis.n14 small { display: none; }"), "W1 -> W14 retention axis readable");
  assert.ok(html.includes(".gs-flute .gs-table tr.gs-row { display: flex;"), "GoSurila people as cards");
  assert.ok(html.includes(".mc-cms th:nth-child(4), .mc-cms td:nth-child(4)") && html.includes(".mc-src-t th:nth-child(4), .mc-src-t td:nth-child(4) { display: none; }"), "source tables fit without a swipe");
  // Ads money: short filter labels (full names on hover), the same number tiles as Overview, the link in the note line
  assert.ok(html.includes('const short = { all: "All", meta: "Meta", google: "Google", organic: "Organic" };') && html.includes('title="${esc(l)}" onclick="mcState().roasF'));
  assert.ok(html.includes('const row = (label, val, hover) => `<div class="gs-tile mc-tile mc-click" role="button"'), "Ads money numbers are tiles, and open each weekend (29 Dec)");
  assert.ok(html.includes('<div class="gs-tiles mc-tiles mc-roas-3 mc-roas-4">') && html.includes("Sales minus ad spend"), "spent, came in, sales minus ad spend, buyers (Sai 23 Dec)");
  assert.ok(html.includes("so the rows add up to the card."), "each sale once (23 Dec)");
  assert.ok(html.includes('tabs.filter(x => x.check && !x.error).map(x => `<small class="muted">${esc(x.tab)}: ${esc(x.check)}</small>`)'), "Setup shows the Google sheet cross-check");
});

// 28 Dec: International 26 Dec ran an hour early (Zoom opened 7:15 pm IST, not 8:15 pm); the 90-minute rule kept 8:30 pm
test("RULE masterclass start: Zoom 30-90 min off the fixed time = moved slot, class starts 15 min after Zoom opened", () => {
  const intl = { kind: "intl", startMin: 20 * 60 + 30 };
  const iso = (z, s) => mcx.classStart(intl, s).toISOString();
  assert.equal(iso(intl, "2026-12-19T14:45:00Z"), "2026-12-19T15:00:00.000Z", "normal Saturday: doors 8:15, class 8:30 pm");
  assert.equal(iso(intl, "2026-12-26T13:45:00Z"), "2026-12-26T14:00:00.000Z", "26 Dec: Zoom 7:15 pm -> class 7:30 pm");
  assert.equal(iso(intl, "2026-10-03T10:00:00Z"), "2026-10-03T10:00:00.000Z", "one-off slot far away (3 Oct): Zoom's start");
  assert.equal(mcx.classStart({ kind: "india", startMin: 11 * 60 }, "2026-12-21T05:20:00Z").toISOString(), "2026-12-21T05:30:00.000Z", "India 10:50 open: still 11:00");
});

test("RULE every number opens what is behind it (Sai 29 Dec): people for counts, the rows for money; one journey for every name", async () => {
  const ceo = await import("../server/ceo.js");
  // the By source table's Registered and Missed open people, like Came and Paid
  const p = { registered: true, joined: false, paid: "none" };
  assert.equal(ceo.MC_SEGS.registered(p), true);
  assert.equal(ceo.MC_SEGS.missed(p), true);
  assert.equal(ceo.MC_SEGS.came(p), false);
  // money opens its rows: spend and leads per day, each masterclass's ROAS, a masterclass's ad week
  for (const k of ["days", "roas", "mc"]) assert.ok(html.includes(`cOpenAttr("break", "${k}"`), `a number opens the ${k} rows`);
  await assert.rejects(ceo.ceoBreakdown({ kind: "nope" }), /Unknown breakdown/);
  // showcases: registered / came / came and not Diamond yet open their people
  for (const seg of ["registered", "came", "notdiamond"]) assert.ok(html.includes(`"show", "${seg}"`) || html.includes(`cOpenAttr("show", seg`), seg);
  // the Hackathon numbers on the CEO pages open the same people page as the Hackathon card
  assert.match(html, /window\.ceoHackPeople = \(batchId, flute, week\) =>/);
  // names open the person journey (as on Masterclass)
  assert.ok(html.includes('c === "name" ? `<td class="cl-name">${personLink(p,'), "the name opens the journey");
  assert.ok(html.includes(`class="cl-row" onclick="if (!event.target.closest('a')) { const h = personHash(`), "the whole row opens the journey");
  assert.ok(html.includes('placeholder="Search name, email or phone"'), "every people list has a search and filters (Sai 29 Dec)");
});

test("RULE GoSurila Analytics like Harsh's panel (29 Dec): yesterday vs last week, 5-star completion per module, where students are", async () => {
  const { gosurilaAnalytics } = await import("../server/gosurila.js");
  const dn = d => Math.round(Date.parse(d + "T00:00:00Z") / 864e5), min = iso => Math.round(Date.parse(iso) / 60000);
  const catalog = { steps: [{ id: "s1", name: "Intro", level: "Foundation Level 1" }], exercises: [{ id: "e1", name: "Alankar", level: "Foundation Level 1" }, { id: "e2", name: "Long notes Sa", level: "Foundation Level 2" }],
    modules: [{ name: "Alankar", level: "Foundation Level 1", ex: "e1", steps: [] }, { name: "Long notes Sa", level: "Foundation Level 2", ex: "e2", steps: [] }] };
  const byEmail = new Map([
    ["a@x.com", { a: [[dn("2026-12-28"), 30, 2]], e: [[0, 60, min("2026-12-28T05:00:00Z")], [0, 100, min("2026-12-28T05:10:00Z")], [1, 40, min("2026-12-28T06:00:00Z")]], v: [] }],
    ["b@x.com", { a: [[dn("2026-12-28"), 10, 1], [dn("2026-12-25"), 20, 1]], e: [[0, 50, min("2026-12-25T05:00:00Z")]], v: [[0, min("2026-12-20T05:00:00Z")]] }]
  ]);
  const a = gosurilaAnalytics(byEmail, catalog, { today: "2026-12-29" });
  const row = k => a.rows.find(x => x.key === k);
  assert.equal(a.yesterday, "2026-12-28");
  assert.equal(row("active").yesterday, 2);
  assert.equal(row("session").yesterday, 40 / 3); // 40 minutes over 3 app opens
  assert.equal(row("perDay").yesterday, 20);
  assert.equal(row("evals").yesterday, 3);
  assert.equal(row("long").yesterday, 1);
  assert.equal(row("practice").yesterday, null, "not in GoSurila's read-only tables: shown as —, never 0");
  assert.equal(row("active").avgWeek, 1 / 7); // one active day (25 Dec) in the 7 days before
  // Alankar: 2 tried, 1 reached 5 stars on the 2nd take; Long notes: 1 tried, none
  assert.deepEqual(a.modules.map(m => [m.name, m.tried, m.done, Math.round(m.pct)]), [["Alankar", 2, 1, 50], ["Long notes Sa", 1, 0, 0]]);
  assert.equal(a.modules[1].drop, -50);
  assert.equal(a.exercises.find(x => x.name === "Alankar").median, 2);
  // where students are: a's latest take is Long notes (Level 2); b's latest take is Alankar (Level 1)
  assert.deepEqual(a.levels, [{ level: "Foundation Level 1", students: 1 }, { level: "Foundation Level 2", students: 1 }]);
});

test("RULE Masterclass without duplicate tabs (Sai 29 Dec): One masterclass holds Latest + attention + 8 pm; Harsh's history is on All masterclasses", () => {
  assert.ok(html.includes('const a = ceoOk ? [["main", "One masterclass"], ...(adsMoney ? [] : [["roas", "30-day ROAS"]])]'), "no History / Attention / 8 pm repeat tabs");
  assert.ok(html.includes('body += `<h3 class="ceo-sec">Attention · ${cDay(v.day)}</h3>${ceoAttention(v, v.key)}`;'), "attention on the same page");
  assert.ok(html.includes('if (mk === "india") body += `<h3 class="ceo-sec">8 pm repeat'), "the 8 pm repeat on India days");
  assert.ok(html.includes('if (st.tab === "overview" && allowedScreens().includes("ceo")) html += (ceoS.list && ceoS.list.page === "@masterclass" ? ceoListHtml() : "") + ceoHistCard();'), "Harsh's every-masterclass report on All masterclasses, with its people lists");
});

test("RULE Flute dispatch from the FWAI CRM Flute Delivery pipeline (29 Dec): shipped by shipping date, delivered by delivery date, on the road = Shipped now", async () => {
  const { dispatchReport, orderRow, toDay } = await import("../server/dispatch.js");
  assert.equal(toDay("27/12/2026"), "2026-12-27");
  assert.equal(toDay("2026-12-20"), "2026-12-20");
  const stages = new Map([["s1", "Shipped"], ["s2", "Delivered"], ["s3", "Refunded"]]), fields = new Map([["c", "Country"], ["d", "Shipping Date"], ["e", "Delivery Date"], ["v", "Suggested Vendor"]]);
  const o = orderRow({ id: "1", pipelineStageId: "s2", customFields: [{ id: "c", fieldValueString: "USA" }, { id: "d", fieldValueDate: "2026-12-10" }, { id: "e", value: "2026-12-18" }, { id: "v", value: "Ravi" }] }, stages, fields);
  assert.deepEqual([o.stage, o.market, o.ship_date, o.delivery_date, o.vendor], ["Delivered", "intl", "2026-12-10", "2026-12-18", "Ravi"]);
  const rows = [
    { stage: "Delivered", market: "india", vendor: "A", ship_date: "2026-12-05", delivery_date: "2026-12-09" },
    { stage: "Shipped", market: "india", vendor: "A", ship_date: "2026-12-20", delivery_date: null },
    { stage: "Shipped", market: "intl", vendor: "B", ship_date: "2026-11-01", delivery_date: null },
    { stage: "Refunded", market: "india", vendor: "A", ship_date: null, delivery_date: null },
    { stage: "Delivered", market: "intl", vendor: "B", ship_date: "2026-11-20", delivery_date: "2026-12-02" }
  ];
  const r = dispatchReport(rows, { from: "2026-12-01", to: "2026-12-29", today: "2026-12-29" });
  assert.equal(r.shipped, 2); // 5 Dec and 20 Dec (the 1 Nov / 20 Nov ones shipped before the period)
  assert.equal(r.deliveredIndia, 1); assert.equal(r.deliveredIntl, 1);
  assert.equal(r.undelivered, 2);
  assert.deepEqual(r.aging.map(x => x.parcels), [0, 1, 0, 1]); // 9 days and 58 days on the road
  assert.equal(r.vendors.find(v => v.vendor === "A").medianDays, 4);
  assert.equal(dispatchReport(rows, { from: "2026-12-01", to: "2026-12-29", market: "intl", today: "2026-12-29" }).undelivered, 1);
});

test("RULE Flute dispatch (29 Dec check): a Combo is 2 flutes, no country = the phone decides, every number's list has exactly that many orders", async () => {
  const { dispatchReport, segTest, marketOf, unitsOf } = await import("../server/dispatch.js");
  assert.equal(unitsOf({ flute_type: "Combo (Straight & Side A Scale Flute)" }), 2);
  assert.equal(unitsOf({ flute_type: "A Scale Straight Flute" }), 1);
  assert.equal(marketOf("", "+919876543210"), "india");
  assert.equal(marketOf("", "+14155550100"), "intl");
  assert.equal(marketOf(" IN", "+14155550100"), "india"); // the Country field wins
  assert.equal(marketOf("US", "+919876543210"), "intl");
  const rows = [
    { stage: "Delivered", market: "india", vendor: "A", flute_type: "Combo (Straight & Side A Scale Flute)", ship_date: "2026-12-05", delivery_date: "2026-12-09" },
    { stage: "Shipped", market: "india", vendor: "A", flute_type: "A Scale Straight Flute", ship_date: "2026-12-20", delivery_date: null },
    { stage: "Returned", market: "intl", vendor: "", flute_type: "A Scale Side Flute", ship_date: "2026-12-10", delivery_date: null },
    { stage: "Delivered", market: "india", vendor: "A", flute_type: "A Scale Straight Flute", ship_date: "2026-11-01", delivery_date: null, stage_day: "2026-12-03" },
    { stage: "Refunded", market: "india", vendor: "", flute_type: "Combo (Straight & Side A Scale Flute)", ship_date: null, delivery_date: null }
  ];
  const opt = { from: "2026-12-01", to: "2026-12-29", today: "2026-12-29" };
  const r = dispatchReport(rows, opt);
  assert.equal(r.shipped, 4); // Combo 2 + straight 1 + returned side 1
  assert.equal(r.shippedParcels, 3); assert.equal(r.combos, 1);
  assert.equal(r.deliveredNoDate, 1); // moved to Delivered on 3 Dec with no delivery date: not a delivery, but named
  assert.equal(r.deliveredIndia, 1);
  const n = seg => rows.filter(segTest(seg, opt)).length;
  for (const v of r.vendors) {
    assert.equal(n(`vendor:${v.vendor}:shipped`), v.shipped); assert.equal(n(`vendor:${v.vendor}:sdel`), v.delivered);
    assert.equal(n(`vendor:${v.vendor}:sroad`), v.onRoad); assert.equal(n(`vendor:${v.vendor}:returned`), v.returned);
    assert.equal(n(`vendor:${v.vendor}:oldroad`), v.olderOnRoad);
    assert.equal(v.shipped, v.delivered + v.onRoad + v.returned, "a vendor row adds up (Sai 29 Dec: the numbers must make sense)");
  }
  for (const x of r.split) assert.equal(x.parcels, x.delivered + x.onRoad + x.returned, "a market row adds up");
  assert.equal(r.vendors.find(v => v.vendor === "Not set").returned, 1);
  for (const [st, c] of Object.entries(r.stages)) assert.equal(n("stage:" + st), c);
  r.aging.forEach((a, i) => assert.equal(n("age:" + i), a.parcels));
  assert.equal(n("shipped"), r.shippedParcels); assert.equal(n("onroad"), r.undelivered);
  assert.equal(segTest("nonsense", opt), null);
});

test("RULE GoSurila Analytics (29 Dec): every number opens exactly the students it counts", async () => {
  const { gosurilaAnalytics } = await import("../server/gosurila.js");
  const dayN = d => Math.round(Date.parse(d + "T00:00:00Z") / 864e5), t = d => dayN(d) * 1440 + 600; // 10:00 IST-ish minutes
  const catalog = { steps: [], exercises: [{ id: "x1", name: "Sa Re Ga", level: "foundation_l1" }, { id: "x2", name: "Long notes", level: "l0_level_2" }],
    modules: [{ name: "Module 1", level: "foundation_l1", ex: "x1" }, { name: "Module 2", level: "l0_level_2", ex: "x2" }] };
  const by = new Map([
    ["a@x.com", { a: [[dayN("2026-12-28"), 20, 2]], e: [[0, 60, t("2026-12-28")], [0, 100, t("2026-12-28") + 5]], v: [] }],
    ["b@x.com", { a: [[dayN("2026-12-25"), 10, 1]], e: [[1, 40, t("2026-12-25")], [1, 50, t("2026-12-25") + 1], [1, 60, t("2026-12-25") + 2], [1, 70, t("2026-12-25") + 3], [1, 80, t("2026-12-25") + 4]], v: [] }],
    ["c@x.com", { a: [[dayN("2026-12-28"), 5, 1]], e: [], v: [] }]
  ]);
  const opt = { today: "2026-12-29" };
  const r = gosurilaAnalytics(by, catalog, opt), n = seg => gosurilaAnalytics(by, catalog, { ...opt, seg }).length;
  assert.equal(n("day:y:active"), r.rows.find(x => x.key === "active").yesterday);
  assert.equal(n("day:y:long"), r.rows.find(x => x.key === "long").yesterday);
  for (const lv of r.levels) assert.equal(n("level:" + lv.level), lv.students);
  assert.equal(n("level:" + r.levels.map(l => l.level).join("|")), r.levels.reduce((s, l) => s + l.students, 0));
  for (const x of r.exercises) { assert.equal(n(`ex:${x.ei}:tried`), x.tried); assert.equal(n(`ex:${x.ei}:reached`), x.reached); assert.equal(n(`ex:${x.ei}:stuck`), x.stuck5); }
  for (const m of r.modules) { assert.equal(n(`mod:${m.ei}:tried`), m.tried); assert.equal(n(`mod:${m.ei}:done`), m.done); }
  for (const d of r.trend) assert.equal(n(`day:${d.day}:active`), d.active);
  assert.equal(n("all"), 3);
  assert.throws(() => gosurilaAnalytics(by, catalog, { ...opt, seg: "nope" }));
});

test("RULE GoSurila Analytics with picked dates (29 Dec): the To day vs the 7 days before it, lists = their numbers", async () => {
  const { gosurilaAnalytics } = await import("../server/gosurila.js");
  const dayN = d => Math.round(Date.parse(d + "T00:00:00Z") / 864e5), t = d => dayN(d) * 1440 + 600;
  const catalog = { steps: [], exercises: [{ id: "x1", name: "Sa Re Ga", level: "foundation_l1" }], modules: [] };
  const by = new Map([
    ["a@x.com", { a: [[dayN("2026-12-20"), 20, 2], [dayN("2026-12-28"), 5, 1]], e: [[0, 60, t("2026-12-20")]], v: [] }],
    ["b@x.com", { a: [[dayN("2026-12-18"), 10, 1], [dayN("2026-12-20"), 10, 1]], e: [[0, 40, t("2026-12-18")]], v: [] }],
    ["c@x.com", { a: [[dayN("2026-12-15"), 5, 1]], e: [], v: [] }]
  ]);
  const opt = { today: "2026-12-29", day: "2026-12-20" };
  const r = gosurilaAnalytics(by, catalog, opt), n = seg => gosurilaAnalytics(by, catalog, { ...opt, seg }).length;
  assert.equal(r.picked, true);
  assert.equal(r.yesterday, "2026-12-20");
  assert.deepEqual(r.week, { from: "2026-12-13", to: "2026-12-19" });
  const row = k => r.rows.find(x => x.key === k);
  assert.equal(row("active").yesterday, 2);          // a and b on 20 Dec
  assert.equal(n("day:y:active"), 2);
  assert.equal(n("day:y:evals"), row("evals").yesterday);
  assert.equal(n("week:active"), 2);                  // b on 18 Dec, c on 15 Dec (not a's 28 Dec)
  assert.equal(row("active").avgWeek, 2 / 7);
  assert.equal(r.trend.length, 30);
  assert.equal(r.trend.at(-1).day, "2026-12-20");
  assert.equal(r.trend[0].day, "2026-11-21");
  for (const d of r.trend) assert.equal(n(`day:${d.day}:active`), d.active);
  // no dates (or a bad day) = yesterday as before
  const d0 = gosurilaAnalytics(by, catalog, { today: "2026-12-29" }), bad = gosurilaAnalytics(by, catalog, { today: "2026-12-29", day: "nope" });
  assert.equal(d0.picked, false); assert.equal(d0.yesterday, "2026-12-28");
  assert.equal(bad.picked, false); assert.equal(bad.yesterday, "2026-12-28");
  assert.equal(d0.rows.find(x => x.key === "active").yesterday, 1);
});

test("RULE Masterclass date filter (29 Dec): the API and the pages pass From / To, only masterclasses inside the dates", async () => {
  const fs = await import("node:fs");
  const ceoSrc = fs.readFileSync(new URL("../server/ceo.js", import.meta.url), "utf8");
  const idx = fs.readFileSync(new URL("../server/index.js", import.meta.url), "utf8");
  const html = fs.readFileSync(new URL("../public/index.html", import.meta.url), "utf8");
  assert.match(ceoSrc, /ceoMasterclass\(\{ market = "india", key = null, from = null, to = null \}/);
  assert.match(ceoSrc, /!picked \|\| \(r\.day >= from && r\.day <= to\)/);
  assert.match(idx, /ceo\.ceoMasterclass\(\{[^\n]*from: picked \? from : null, to: picked \? to : null/);
  const fn = name => html.slice(html.indexOf(`function ${name}(`), html.indexOf("\n    }\n", html.indexOf(`function ${name}(`)));
  assert.match(fn("ceoMcPage"), /\/api\/ceo\/masterclass\?market=\$\{mk\}[^\n]*rangeQ\(\)/);
  assert.match(fn("ceoMcPage"), /cDates\("Latest"\)/);
  // Kundan review 1 Jan: Harsh's report on All masterclasses follows the page's one period (no second date bar)
  for (const f of ["ceoHistCard", "ceoHistDraw"]) assert.match(fn(f), /\/api\/ceo\/masterclass\?market=\$\{mk\}\$\{hq \? "&" \+ hq : ""\}/, f);
  assert.doesNotMatch(fn("ceoHistCard"), /cDates\(/);
  assert.match(fn("renderGosurila"), /rangeQ\(\)/);
  assert.match(fn("gsAnalyticsHtml"), /cDates\("Yesterday"\)/);
});

test("RULE date filter (Sai 29 Dec 'every page needs a date filter'): dates picked are compared with the same number of days just before", async () => {
  const { rangeWindows, monthWindows } = await import("../server/ceo.js");
  const w = rangeWindows("2026-11-01", "2026-11-30");
  assert.deepEqual([w.custom, w.days, w.mtd, w.same], [true, 30, { from: "2026-11-01", to: "2026-11-30" }, { from: "2026-10-02", to: "2026-10-31" }]);
  assert.deepEqual(rangeWindows("2026-12-28", "2026-12-28").same, { from: "2026-12-27", to: "2026-12-27" });
  assert.equal(monthWindows("2026-12-28").custom, undefined); // no dates picked: this month vs the same days of last month, as before
  const html = fs.readFileSync(path.join(ROOT, "public", "index.html"), "utf8");
  assert.ok(html.includes('getJSON("/api/ceo/overview" + (rq ? "?" + rq : ""))'), "the overview asks for the dates picked");
});

test("Marketing and Diamond take the date filter (Sai 29 Dec): months cut to the dates, showcases inside the dates", async () => {
  const { monthsInRange, showcasesInRange, addUp } = await import("../server/ceo.js");
  assert.deepEqual(monthsInRange("2026-10-15", "2026-12-10"), [
    { month: "2026-10", from: "2026-10-15", to: "2026-10-31", partial: true },
    { month: "2026-11", from: "2026-11-01", to: "2026-11-30", partial: false },
    { month: "2026-12", from: "2026-12-01", to: "2026-12-10", partial: true }
  ]);
  assert.deepEqual(monthsInRange("2026-11-01", "2026-11-30"), [{ month: "2026-11", from: "2026-11-01", to: "2026-11-30", partial: false }]);
  assert.deepEqual(monthsInRange("2026-12-20", "2027-01-05").map(m => m.month), ["2026-12", "2027-01"]); // over the new year
  assert.deepEqual(monthsInRange("2026-12-10", "2026-12-01"), []);
  // the cut months add up to the whole dates (no day counted twice or missed)
  const rows = [];
  for (let i = 0; i < 70; i++) rows.push({ day: new Date(Date.UTC(2026, 9, 1) + i * 864e5).toISOString().slice(0, 10), market: "india", meta: 100, google: 10, fbLeads: 2, ytLeads: 1, sheetFb: null });
  const cut = monthsInRange("2026-10-15", "2026-12-08"), all = addUp(rows, "2026-10-15", "2026-12-08");
  assert.equal(cut.reduce((a, m) => a + addUp(rows, m.from, m.to).spend, 0), all.spend);
  assert.equal(cut.reduce((a, m) => a + addUp(rows, m.from, m.to).leads, 0), all.leads);
  const shows = [{ day: "2026-11-29" }, { day: "2026-12-13" }, { day: "2026-12-27" }];
  assert.deepEqual(showcasesInRange(shows, "2026-12-01", "2026-12-20").map(x => x.day), ["2026-12-13"]);
  assert.equal(showcasesInRange(shows, null, null).length, 3); // no dates: every showcase, as before
  assert.equal(showcasesInRange(shows, "2026-12-20", "2026-12-01").length, 3); // From after To: ignored
  const html = fs.readFileSync(path.join(ROOT, "public", "index.html"), "utf8");
  assert.ok(html.includes('getJSON(`/api/ceo/marketing?months=${ceoS.months}${rq ? "&" + rq : ""}`)'), "Marketing asks for the dates picked");
  assert.ok(html.includes("need(`ceo:diamond:${mk}:${rq}`"), "Diamond keeps a copy per dates");
});

test("RULE date filter part 2 (Sai 29 Dec): Email (Kit) counts the one-off emails sent in the dates (India day), Customers by payment date, Sessions by session day", async () => {
  const { kitDates, sentInDates, sendDay } = await import("../server/kit.js");
  assert.deepEqual(kitDates("2026-11-01", "2026-11-30"), { from: "2026-11-01", to: "2026-11-30" });
  assert.equal(kitDates("2026-11-30", "2026-11-01"), null); // From after To = no dates, the page as before
  assert.equal(kitDates("2026-11-01", ""), null);
  assert.equal(kitDates("nope", "2026-11-30"), null);
  assert.equal(sendDay("2026-11-30T19:00:00Z"), "2026-12-01"); // 00:30 on 1 Dec in India
  const R = kitDates("2026-11-01", "2026-11-30");
  assert.equal(sentInDates({ send_at: "2026-11-30T19:00:00Z" }, R), false);
  assert.equal(sentInDates({ send_at: "2026-10-31T19:00:00Z" }, R), true); // 1 Nov in India
  assert.equal(sentInDates({ send_at: null }, R), false);
  assert.equal(sentInDates({ send_at: null }, null), true); // no dates: nothing is dropped
  const html = fs.readFileSync(path.join(ROOT, "public", "index.html"), "utf8");
  assert.ok(html.includes('need(kitKey(), () => getJSON(kitUrl("/api/kit")))'), "Kit asks for the dates picked");
  assert.ok(html.includes("${custDatesHtml(c)}"), "Customers shows the paid dates on the page, not only behind Filters");
  assert.ok(html.includes("const pass = s => passNoDates(s) && inDates(s);"), "Sessions keeps only the sessions inside the dates");
  const idx = fs.readFileSync(path.join(ROOT, "server", "index.js"), "utf8");
  assert.ok(idx.includes("kit.kitSummary({ from: req.query.from, to: req.query.to })"));
});

test("RULE Flute dispatch opens with no dates picked (29 Dec: a replace made the date setting read itself and the page went blank)", () => {
  const html = fs.readFileSync(path.join(ROOT, "public", "index.html"), "utf8");
  assert.ok(html.includes('dx = R ? { from: R.from, to: R.to } : { days: per };'), "no dates = the last 30 days");
  assert.ok(!html.includes("{ ...dx };"), "never reads itself");
});

test("RULE spend check (Harsh 27 Dec 'if something is broken in the spends I should know quickly')", async () => {
  const { spendChecks } = await import("../server/ceo.js");
  const day = n => new Date(Date.parse("2026-12-28T00:00:00Z") + n * 864e5).toISOString().slice(0, 10);
  const rows = [];
  for (let i = -12; i <= 0; i++) {
    rows.push({ day: day(i), market: "india", meta: 100000, google: 100000, fbLeads: 300, ytLeads: 300 });
    rows.push({ day: day(i), market: "intl", meta: 50000, google: 0, fbLeads: 70, ytLeads: 0 });
  }
  const cover = { meta: { india: { last: day(0) }, intl: { last: day(0) } }, google: { india: { last: day(0) }, intl: { last: day(0) } }, stats: { india: { last: day(0) }, intl: { last: day(0) } }, statsState: [] };
  assert.deepEqual(spendChecks(rows, cover, "2026-12-29").alerts, [], "a normal week: nothing to look at");
  const bad = rows.map(r => ({ ...r }));
  bad.find(r => r.market === "india" && r.day === day(0)).google = 0;                 // Google not spent
  bad.find(r => r.market === "intl" && r.day === day(-1)).fbLeads = null;             // leads missing in the sheet
  Object.assign(bad.find(r => r.market === "india" && r.day === day(-2)), { meta: 20000, google: 20000 }); // spend fell
  const kinds = spendChecks(bad, cover, "2026-12-29").alerts.map(x => x.kind).sort();
  assert.ok(kinds.includes("google0") && kinds.includes("noleads") && kinds.includes("drop"), kinds.join(","));
  // a source that stopped is named, and the days checked go back to the last day every source has
  const st = spendChecks(rows, { ...cover, meta: { ...cover.meta, intl: { last: day(-3) } } }, "2026-12-29");
  assert.ok(st.alerts.some(x => x.kind === "stale" && x.text.includes("International")));
  assert.equal(st.days[1], day(-4), "the stopped day itself was read mid-day (a half day), so the check ends the day before");
});

test("RULE spend check (Sai 1 Jan 'why are you showing this'): one line when every source stops on the same day; a half-read last day never says 'spend fell'", async () => {
  const { spendChecks } = await import("../server/ceo.js");
  const day = n => new Date(Date.parse("2026-12-29T00:00:00Z") + n * 864e5).toISOString().slice(0, 10);
  const rows = [];
  for (let i = -12; i <= 0; i++) rows.push({ day: day(i), market: "india", meta: 200000, google: 30000, fbLeads: 500, ytLeads: 100 });
  rows.find(r => r.day === day(0)).meta = 70000; // 29 Dec read at midday: a half day
  const at = { india: { last: day(0) }, intl: { last: day(0) } };
  const r = spendChecks(rows, { meta: at, google: at, stats: at, statsState: [] }, "2027-01-01");
  const stale = r.alerts.filter(x => x.kind === "stale");
  assert.equal(stale.length, 1, "one line for one cause");
  assert.match(stale[0].text, /No new spend or leads since 2026-12-29 \(2 days behind\)/);
  assert.ok(!r.alerts.some(x => x.kind === "drop"), "the half day is not compared");
  assert.equal(r.days[1], day(-1));
  // sources stopping on different days are still named one by one
  const mixed = spendChecks(rows, { meta: at, google: { india: { last: day(-1) }, intl: { last: day(-1) } }, stats: at, statsState: [] }, "2027-01-01");
  assert.ok(mixed.alerts.filter(x => x.kind === "stale").length > 1);
});

test("RULE GoSurila average score (Harsh's Guru panel): the day's scored takes, a take with no score left out", async () => {
  const { gosurilaAnalytics } = await import("../server/gosurila.js");
  const dayN = d => Math.round(Date.parse(d + "T00:00:00Z") / 864e5), t = d => dayN(d) * 1440 + 600;
  const by = new Map([["a@x.com", { a: [], v: [], e: [[0, 60, t("2026-12-28")], [0, 80, t("2026-12-28")], [0, null, t("2026-12-28")]] }]]);
  const r = gosurilaAnalytics(by, { steps: [], exercises: [{ id: "x", name: "Sa", level: "foundation_l1" }], modules: [] }, { today: "2026-12-29" });
  assert.equal(r.rows.find(x => x.key === "score").yesterday, 70);
});

test("RULE spend check names a source that was never read (29 Dec: live had no Daily Stats rows and said 'up to date')", async () => {
  const { spendChecks } = await import("../server/ceo.js");
  const rows = [{ day: "2026-12-28", market: "india", meta: 100000, google: 100000, fbLeads: null, ytLeads: null }];
  const cover = { meta: { india: { last: "2026-12-28" } }, google: { india: { last: "2026-12-28" } }, stats: {}, statsState: [] };
  const a = spendChecks(rows, cover, "2026-12-29").alerts;
  assert.ok(a.some(x => x.kind === "unread" && /Daily Stats/.test(x.text)), JSON.stringify(a));
});

test("RULE every hour: sheets, Meta, payments, Google spend and Daily Stats leads read again (Sai 29 Dec)", async () => {
  const src = fs.readFileSync(path.join(ROOT, "server", "index.js"), "utf8");
  assert.ok(src.includes(".then(() => masterclassHourly())"), "the hourly tick runs it after the daily job");
  assert.ok(src.includes("const out = await masterclassJob({ full: false });"), "the job without ad pictures and Kit");
  assert.ok(src.includes("dispatch.syncIfOlder(55)"), "dispatch every hour too");
  const { hourlyDue } = await import("../server/index.js").catch(() => ({}));
  if (hourlyDue) { const t = Date.parse("2026-12-29T10:00:00Z"); assert.equal(hourlyDue(null, t), true); assert.equal(hourlyDue("2026-12-29T09:30:00Z", t), false); assert.equal(hourlyDue("2026-12-29T09:00:00Z", t), true); }
});

// ---------- Kundan review 1 Jan (Hackathon): F01, F04, F05, F08, F14, F24, F28 ----------
const reviewTiny = (weeks, { phase = "Phase 1", ps = null } = {}) => {
  const sessions = [], sessionDetail = new Map();
  weeks.forEach((people, i) => {
    if (!people) return;
    const sid = `${phase}-${i + 1}`;
    sessions.push({ id: sid, phase, week: i + 1, type: "Sunday Learning", status: "Synced" });
    sessionDetail.set(sid, { participants: Object.entries(people).map(([k, v]) => ({ personKey: k, totalMinutes: v.m, region: v.r || "India", learnerId: v.l ?? null, zoomName: k })) });
  });
  return { batch: { id: 7, startDate: "2026-12-06", shortName: "6 Dec 2026", phaseSummary: ps }, sessions, sessionDetail, learners: [] };
};

test("RULE F01 (Kundan review 1 Jan): the Overview Retention rows carry the Retention tab's numbers, paid who came ÷ the group's paid, per region", async () => {
  const { buildTrends } = await import("../server/trends.js");
  const ps = { All: { p1: { paid: 10, weeklyAnyAttended: [8, 6, null, null, null, null, null] } }, Overseas: { p1: { paid: 3, weeklyAnyAttended: [2, 1, null, null, null, null, null] } } };
  const m = reviewTiny([{ a: { m: 5 }, b: { m: 5 }, c: { m: 5, r: "Overseas" } }, { a: { m: 5 } }], { ps });
  const all = buildTrends([m], { region: "All" }).rows[0], os = buildTrends([m], { region: "Overseas" }).rows[0];
  assert.equal(all.paid, 10); assert.deepEqual(all.paidCame.slice(0, 2), [8, 6]);
  assert.equal(os.paid, 3); assert.deepEqual(os.paidCame.slice(0, 2), [2, 1]);
  assert.equal(all.weeks[0].came, 3, "the joined numbers stay as they were (Harsh's raw trend)");
  assert.equal(buildTrends([reviewTiny([{ a: { m: 5 } }])]).rows[0].paid, null, "no paid group: no made-up 0");
  // both screens name their denominator, and the Overview defaults to the Retention tab's one
  assert.ok(html.includes(`const dashBase = () => (state.dash.base === "joined" ? "joined" : "paid");`));
  assert.ok(html.includes("Retention = paid learners who came ${minRule()}+ min to any class that week ÷ the group's paid learners"));
  assert.ok(html.includes(`<p class="dash-def"><b>Retention = paid learners who came \${esc(boot.rules.attendedMinMinutes)}+ min to any class that week ÷ the \${fmtNum(paidN)} paid learners`));
});

test("RULE F05 (Kundan review 1 Jan): no attendance % above 100: a week bigger than week 1 says how many more", () => {
  const src = html.match(/const pctText = \(n, base, first = "W1"\) => \{[\s\S]*?\n    \};/)[0];
  const pctText = new Function("dashPct", "fmtNum", `${src}; return pctText;`)((n, b) => (n == null || !b ? null : Math.round((n / b) * 100)), n => String(n));
  assert.equal(pctText(36, 32), "+4 vs W1");
  assert.equal(pctText(12, 8, "W8"), "+4 vs W8");
  assert.equal(pctText(32, 32), "100%");
  assert.equal(pctText(782, 1749), "45%");
  assert.ok(!/\$\{p\}%<\/em>/.test(html), "the flute cards print pctText, not a raw %");
});

test("RULE F04 (Kundan review 1 Jan): the room chart, its people and the Side group bars follow the Region filter", async () => {
  const src = html.match(/function sessionForRegion\(s, region = state.region\) \{[\s\S]*?\n    \}/)[0];
  const sessionForRegion = new Function("state", `${src}; return sessionForRegion;`)({ region: "All" });
  const s = { joined: 3, attendanceOverTime: [{ minute: 0, count: 2 }, { minute: 5, count: 3 }], participants: [
    { region: "India", totalMinutes: 10, segments: [{ startMin: 0, endMin: 10 }] },
    { region: "Overseas", totalMinutes: 10, segments: [{ startMin: 0, endMin: 10 }] },
    { region: "Overseas", totalMinutes: 5, segments: [{ startMin: 5, endMin: 10 }] }] };
  assert.equal(sessionForRegion(s, "All"), s, "All = the server's own curve");
  const os = sessionForRegion(s, "Overseas");
  assert.deepEqual(os.attendanceOverTime.map(p => p.count), [1, 2]);
  assert.equal(os.joined, 2);
  assert.equal(sessionForRegion(s, "India").joined, 1);
  assert.ok(html.includes("+ `&region=${encodeURIComponent(region)}`; // F04: same people as the chart"));
  const store = fs.readFileSync(path.join(ROOT, "server", "store.js"), "utf8");
  assert.ok(store.includes(`(region !== "All" && p.region !== region)) return false;`), "room people by region");
  const { sideOrigin } = await import("../server/trends.js");
  const prev = new Map([[1, { region: "Overseas", weeksAttended: 7, weeks: [] }], [2, { region: "India", weeksAttended: 7, weeks: [] }], [3, { region: "India", weeksAttended: 7, weeks: [] }]]);
  const m = reviewTiny([{ a: { m: 5, l: 1, r: "Overseas" }, b: { m: 5, l: 2 } }], { phase: "Phase 2" });
  const ctx = { prevStraight: prev, olderStraight: new Map(), curStraight: new Set(), prevLabel: "x" };
  assert.equal(sideOrigin(m, ctx, { region: "Overseas" }).groupBands.all, 1, "was 3: Overseas people over the whole group");
  assert.equal(sideOrigin(m, ctx, { region: "All" }).groupBands.all, 3);
  // what cannot follow the filter says so on screen
  assert.ok(html.includes("· all regions, the Region filter does not apply here"));
});

test("RULE F08 (Kundan review 1 Jan): a Completed batch gets a close-out, no Start calling, WhatsApp or Log call; '0 paid' only when real", () => {
  assert.ok(html.includes(`if (batch.status === "Completed") return closeOutHtml(boot, ov, batch, viewToggle);`));
  assert.ok(html.includes("const queue = closed ? [] : buildCallQueue(lists);"));
  assert.ok(html.includes("NUDGE_LIST_KEYS.includes(activeTab.id) && !closed ?"));
  assert.ok(html.includes(`openCallQueue() { if (batchClosed(store.data.get("bootstrap"))) {`));
  assert.ok(html.includes(`showToast("This batch has finished: WhatsApp is off for it"); return; }`));
  assert.ok(html.includes(`\${closed ? "" : \`<button class="btn btn-sm btn-primary" onclick="event.stopPropagation(); openCallDialog(`));
  assert.ok(html.includes(`psAll.All[pk].paid === 0 && Object.values(h.cards).some(c => c.came)`), "Side with no paid group in the CRM is not '0 paid'");
});

test("RULE F14 (Kundan review 1 Jan): each Today count says as of when and which batch, and opens its list", () => {
  assert.ok(html.includes(`<em class="td-asof">\${basis(allRegions)}\${go ? " ›" : ""}</em>`));
  assert.ok(html.includes(`as of \${esc(asOf)} · \` : ""}\${esc(batch.shortName || "")} batch`));
  assert.ok(html.includes(`"openWhatsAppStatus()", "live")`), "WhatsApp is the CRM's own schedule now, not the Zoom sync date");
});

test("RULE F24 (Kundan review 1 Jan): call list filters by caller (Mine) and last outcome; says what is missing", () => {
  assert.ok(html.includes(`caller: "All", outcome: "All" }, // caller + outcome: Kundan review 1 Jan F24`));
  assert.ok(html.includes(`if (lf.caller === "Mine" ? !(who && state.user && who.id === state.user.id)`));
  assert.ok(html.includes("Nobody is assigned yet: there are no caller accounts."));
  assert.ok(html.includes("No calls logged yet. Log call saves who called, when and the outcome"));
});

test("RULE F28 (Kundan review 1 Jan): Sessions say Scheduled and registered on Zoom, and define 'others' inline", () => {
  assert.ok(html.includes(`const sessLabel = st => (st === "Upcoming" ? "Scheduled" : st);`));
  assert.ok(html.includes("return `${fmtNum(s.registered)} registered on Zoom`;"));
  assert.ok(html.includes("not paid for this flute` : \"\"].filter(Boolean)"));
  assert.ok(html.includes("<b>others</b> = not matched or not paid for this flute")); // Sai 1 Jan: one short line
});

test("RULE Flute dispatch cards vs Shipment split (Kundan review 1 Jan F03): a delivery card = shipped in the dates + shipped before, each list matches its number", async () => {
  const { dispatchReport, segTest } = await import("../server/dispatch.js");
  const rows = [
    { stage: "Delivered", market: "india", vendor: "A", ship_date: "2026-12-05", delivery_date: "2026-12-09" }, // in both
    { stage: "Delivered", market: "india", vendor: "A", ship_date: "2026-11-28", delivery_date: "2026-12-02" }, // card only: shipped before
    { stage: "Delivered", market: "intl", vendor: "B", ship_date: "2026-11-25", delivery_date: "2026-12-04" }, // card only
    { stage: "Delivered", market: "india", vendor: "A", ship_date: "2026-12-10", delivery_date: null, stage_day: "2026-12-12" }, // split only (no date)
    { stage: "Shipped", market: "india", vendor: "A", ship_date: "2026-12-20", delivery_date: null },
    { stage: "Refunded", market: "india", vendor: "", ship_date: null, delivery_date: null },
    { stage: "Returned", market: "intl", vendor: "B", ship_date: "2026-12-11", delivery_date: null }
  ];
  const opt = { from: "2026-12-01", to: "2026-12-29", today: "2026-12-29" };
  const r = dispatchReport(rows, opt);
  assert.equal(r.deliveredIndia, 2); assert.equal(r.deliveredIntl, 1);
  assert.deepEqual(r.deliveredShippedBefore, { india: 1, intl: 1 });
  const n = (seg, mk) => rows.filter(x => !mk || x.market === mk).filter(segTest(seg, opt)).length;
  for (const mk of ["india", "intl"]) {
    assert.equal(n("dship", mk) + n("dbefore", mk), mk === "india" ? r.deliveredIndia : r.deliveredIntl, "card = shipped in the dates + shipped before");
    assert.equal(n("dbefore", mk), r.deliveredShippedBefore[mk]);
  }
  // the split's Delivered counts by shipping date: 2 India (one with no delivery date typed), which the card does not hold
  assert.equal(r.split.find(x => x.market === "india").delivered, 2);
  assert.equal(r.deliveredNoDate, 1);
  // F22: a group's total on "Every stage now" opens all its stages' orders
  assert.equal(n("stages:Refunded|Returned"), r.stages.Refunded + r.stages.Returned);
  assert.equal(n("stages:Shipped"), r.undelivered);
  assert.ok(html.includes('o("stages:" + rows.join("|")'), "the group total is a button that opens its orders");
  assert.ok(html.includes('class="ceo-warn disp-nodate"'), "orders moved to Delivered with no date are a visible warning, not a footnote");
  assert.ok(html.includes("By shipping date · Shipped = Delivered + On the road + Returned"), "the split says its basis");
  assert.ok(html.includes("by delivery date · ${cN(before[m] || 0)} shipped earlier"), "the cards say theirs (Sai 1 Jan: short)");
});

test("RULE Customers name missing (Kundan review 1 Jan F10): a phone number, an email or an address (comma + pin code) is not a name", async () => {
  const { nameMissing } = await import("../server/customers.js");
  for (const s of ["98452 07716", "+91 98452-07716", "kshyamsundar123@gmail.com", "13, Konark Empress, Dr. ‘E’ Moses Road, Worli Naka,Mumbai -400018", "E 1, Nilharsh Apartment, Vasna Ahmedabad, 380007", "", "   "])
    assert.equal(nameMissing(s), true, s);
  for (const s of ["A D Thirumoorthy", "Sridhar Vanaparthi Bangalore  560024", "Mohan12345", "RR1010", "Dr. Javed Ahmad,,, C/O J.J. Dental Clinic", "Ashok Anand Koppula, 39-10-1/2, flat no: 108"])
    assert.equal(nameMissing(s), false, s);
  assert.ok(html.includes('<span class="cust-noname">Name missing</span><small class="cust-raw"'), "shown as Name missing with the text small under it");
  assert.ok(html.includes("setCust('name','missing')"), "the count opens them");
});

test("RULE Customers open and calls (Kundan review 1 Jan F23): a row opens the person's side panel; no call = —, never 0", () => {
  assert.ok(html.includes(`onclick="custOpen(this.dataset.hash)"`), "row and phone card open the side panel");
  assert.ok(!html.includes(`data-hash="\${esc(whoHref(r, r.id))}" onclick="navigate(this.dataset.hash)"`), "not a jump to another page");
  assert.ok(html.includes(`'<span class="muted" title="No calls logged">—</span>'`));
  assert.ok(!html.includes(`: '<span class="muted">0</span>'}</td>`));
});

test("RULE Admins always see every page (Kundan review 1 Jan F21): a list saved for an Admin is not used; Team members keep theirs", async () => {
  const { pagesFor, PAGE_KEYS } = await import("../server/access.js");
  assert.deepEqual(pagesFor({ id: 1, role: "Admin" }, { 1: ["gosurila"] }), PAGE_KEYS);
  assert.deepEqual(pagesFor({ id: 5, role: "Team member" }, { 5: ["gosurila"] }), ["gosurila"]);
  assert.ok(html.includes("Sees every page: Admins always see everything"));
});

test("RULE Check names (Kundan review 1 Jan F19 + F20): no one-tap Confirm under 60% alike, the reason shown; both unmatched counts say what they count", () => {
  assert.ok(html.includes("const RV_CONFIRM_MIN = 60;"));
  assert.ok(html.includes("const rvCanConfirm = sg => !!sg.likely || (Number(sg.confidence) || 0) >= RV_CONFIRM_MIN;"));
  assert.ok(html.includes('${rvCanConfirm(sg) ? `<button class="btn btn-primary btn-sm"'), "the green Confirm only for a strong match");
  assert.ok(html.includes("why suggested: ${esc(rvWhy(sg, item))}"));
  assert.ok(html.includes('Data and sync shows those as "waiting more than 24 hours"'));
  const src = fs.readFileSync(path.join(ROOT, "server", "store.js"), "utf8");
  assert.ok(src.includes("of the ${unmatched} names in Check names (it lists every open one, whenever seen)"));
});

test("RULE Admin numbers (Kundan review 1 Jan F29): ₹ inside the money boxes, units in labels, showcase names as chips saved with | between", () => {
  assert.ok(html.includes('const rs = (id, val) => `<span class="ceo-rs"><i aria-hidden="true">₹</i>'));
  assert.ok(html.includes("Active Silver: minutes in a session (min)") && html.includes("(% of the batch)"));
  assert.ok(html.includes('value: w.join("|")'), "saved in the same shape the server reads");
  assert.ok(!html.includes('inp("cs-show", v.showcasePattern, "text")'), "no raw pipe text box");
});

test("RULE wide tables on a laptop (Kundan review 1 Jan F12): the container scrolls with the first column pinned and the edge faded", () => {
  assert.ok(html.includes(".table-wrap.can-scroll > table:not(:has(thead th:first-child input)) > * > tr > :first-child { position: sticky; left: 0;"));
  assert.ok(/@media \(min-width: 761px\) \{\s*\.table-wrap\.can-scroll \{ scrollbar-width: auto;/.test(html));
});
