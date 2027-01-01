// Harsh's dashboard (3 Dec): raw attendance trend per hackathon and the weekly movement (stayed / new / came back / lost).
import { test } from "node:test";
import assert from "node:assert/strict";
import { buildTrends, flutePeriod, movementPeople, weeklyHealth, engagement, engagementList, weekOneRisk, weekOneRiskPeople } from "../server/trends.js";

// A tiny batch model: weeks of Sunday learning, people by key with minutes and region
function model(id, startDate, weeks, phase = "Phase 1", type = "Sunday Learning") {
  const sessions = [], sessionDetail = new Map();
  weeks.forEach((people, i) => {
    if (people == null) return;
    const sid = `${id}-${phase}-${i + 1}`;
    sessions.push({ id: sid, phase, week: i + 1, type, status: "Synced" });
    sessionDetail.set(sid, { participants: Object.entries(people).map(([k, v]) => ({ personKey: k, totalMinutes: v.m ?? v, region: v.r || "India", learnerId: v.l ?? null, zoomName: k })) });
  });
  return { batch: { id, startDate, shortName: startDate }, sessions, sessionDetail, learners: [] };
}

test("trends: came = 1+ minute (Harsh's rule), paid or not; under 1 minute is left out; weekly movement adds up", () => {
  const m = model(1, "2026-10-11", [
    { a: 90, b: 5, c: 1 },        // W1: 3 joined (b and c count even with few minutes)
    { a: 80, d: 60 },             // W2: a stayed, d new, b and c lost
    { a: 70, b: 40, d: 1, e: 0 }, // W3: a, d stayed (1 min counts), b came back, e (0 min) is left out
    null                          // W4 not held
  ]);
  const w = flutePeriod(m, "Phase 1", "learning", "All");
  assert.deepEqual(w.slice(0, 3).map(x => [x.came, x.retained, x.firstTime, x.returning, x.lost]), [
    [3, null, 3, null, null],
    [2, 1, 1, 0, 2],
    [3, 2, 0, 1, 0]
  ]);
  assert.equal(w[3], null);
  assert.equal(w[0].avgMinutes, 32); // (90+5+1)/3
  for (const x of w.filter(Boolean).slice(1)) assert.equal(x.retained + x.firstTime + x.returning, x.came);
});

test("trends: one row per hackathon; Side rows are the group one batch earlier", () => {
  const a = model(1, "2026-08-23", [{ a: 90 }, { a: 90 }]);
  const b = model(2, "2026-10-11", [{ x: 90, y: 90 }, { x: 90 }]);
  const bSide = model(2, "2026-10-11", [{ a: 90 }], "Phase 2");
  b.sessions.push(...bSide.sessions); for (const [k, v] of bSide.sessionDetail) b.sessionDetail.set(k, v);
  const st = buildTrends([b, a], { flute: "straight" });
  assert.deepEqual(st.rows.map(r => [r.label, r.weeks[0].came, r.weeks[1].came]), [["2026-08-23", 1, 1], ["2026-10-11", 2, 1]]);
  const sd = buildTrends([a, b], { flute: "side" });
  assert.deepEqual(sd.rows.map(r => [r.label, r.ranIn, r.weeks[0].came]), [["2026-08-23", "2026-10-11", 1]]);
  assert.equal(sd.weekOffset, 7);
});

test("trends: region filter and the people behind a number (most engaged last week first)", () => {
  const m = model(1, "2026-10-11", [
    { a: { m: 30, r: "India", l: 7 }, b: { m: 90, r: "Overseas" }, c: { m: 60, r: "India" } },
    { c: { m: 60, r: "India" } }
  ]);
  assert.deepEqual(flutePeriod(m, "Phase 1", "learning", "India").slice(0, 2).map(x => x.came), [2, 1]);
  assert.deepEqual(flutePeriod(m, "Phase 1", "learning", "Overseas").slice(0, 2).map(x => x.came), [1, 0]);
  const lost = movementPeople(m, { week: 2, bucket: "lost" }, new Map([[7, { id: 7, name: "Asha", phone: "+91 98200 00007" }]]));
  assert.deepEqual(lost.map(x => [x.name, x.minutesBefore, x.paid]), [["b", 90, false], ["Asha", 30, true]]);
  assert.equal(lost[1].phone, "+91 98200 00007");
  assert.deepEqual(movementPeople(m, { week: 2, bucket: "retained" }).map(x => x.name), ["c"]);
});

test("weekly health: latest week vs week 1 and last week, and Learning → Practice", () => {
  const m = model(1, "2026-10-11", [{ a: 90, b: 90, c: 90 }, { a: 90, b: 90 }]);
  const pr = model(1, "2026-10-11", [{ a: 50 }, { a: 50, z: 50 }], "Phase 1", "Tuesday Practice");
  m.sessions.push(...pr.sessions); for (const [k, v] of pr.sessionDetail) m.sessionDetail.set(k + "p", v);
  m.sessions.filter(s => s.type === "Tuesday Practice").forEach(s => { s.id += "p"; });
  const h = weeklyHealth(m);
  assert.equal(h.side, null);
  assert.equal(h.straight.week, 2);
  assert.deepEqual(h.straight.cards.learning, { week: 2, came: 2, paid: 0, avgMinutes: 90, gosurila: null, firstWeek: 1, base: 3, prev: 3, back2: { of: 3, came: 2 } }); // week 2 actual return: a and b of the 3 (Harsh 28 Dec)
  assert.deepEqual(h.straight.cards.practice, { week: 2, came: 2, paid: 0, avgMinutes: 50, gosurila: null, firstWeek: 1, base: 1, prev: 1, back2: { of: 1, came: 1 } });
  assert.equal(h.straight.cards.qa.came, null);
  assert.deepEqual(h.straight.conversion.learningToPractice, { week: 2, of: 2, both: 1 }); // a did both, b only learning
  assert.equal(h.straight.conversion.learningToQa, null);
});

test("engagement levels: share of the flute's classes each person joined (core 75%+ … light below 25%)", () => {
  const m = model(1, "2026-10-11", [{ a: 90, b: 90, c: 90, d: 90 }, { a: 90, b: 90, c: 90 }, { a: 90, b: 90 }, { a: 90 }]);
  m.sessions.forEach(s => { s.durationMin = 90; });
  const e = engagement(m, "straight");
  assert.equal(e.held, 4);
  assert.equal(e.total, 4);
  assert.deepEqual(e.levels.map(l => [l.key, l.count]), [["core", 2], ["engaged", 1], ["active", 1], ["light", 0]]); // a 100%, b 75%, c 50%, d 25%
  assert.deepEqual(e.bySessions, [1, 1, 1, 1]);
  // Kundan review 1 Jan F35 (the panel is back): the four bands always add up to everyone counted, in every region
  for (const rg of ["All", "India", "Overseas"]) { const x = engagement(m, "straight", rg); assert.equal(x.levels.reduce((t, l) => t + l.count, 0), x.total, rg); }
  assert.equal(e.levels[0].avgEngagement, 100);
  assert.deepEqual(engagementList(m, { level: "core" }).map(x => [x.name, x.sessions, x.consumption]), [["a", 4, 100], ["b", 3, 75]]);
  assert.deepEqual(engagementList(m, { sessions: 1 }).map(x => x.name), ["d"]);
});

test("at risk after week 1: skipped Tue and Thu and under 45 min on Sunday; week 2 shows who was lost", () => {
  const m = model(1, "2026-12-06", [
    { a: 30, b: 30, c: 90, d: 20 },   // W1 Sunday
    { b: 90, c: 90 }                  // W2 Sunday: a and d lost
  ]);
  const pr = model(1, "2026-12-06", [{ b: 40 }], "Phase 1", "Tuesday Practice");
  for (const s of pr.sessions) { s.id += "p"; m.sessions.push(s); }
  for (const [k, v] of pr.sessionDetail) m.sessionDetail.set(k + "p", v);
  const r = weekOneRisk(m, "straight");
  assert.equal(r.came, 4);
  assert.equal(r.flagged, 2);          // a and d: short Sunday, no Tue/Thu (b came Tuesday, c stayed 90 min)
  assert.equal(r.flaggedLost, 2);
  assert.equal(r.othersLost, 0);
  assert.deepEqual(weekOneRiskPeople(m, "straight").map(x => [x.name, x.minutes, x.cameWeek2]), [["a", 30, false], ["d", 20, false]]);
});
