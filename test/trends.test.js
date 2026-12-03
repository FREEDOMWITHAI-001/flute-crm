// Harsh's dashboard (3 Dec): raw attendance trend per hackathon and the weekly movement (stayed / new / came back / lost).
import { test } from "node:test";
import assert from "node:assert/strict";
import { buildTrends, flutePeriod, movementPeople } from "../server/trends.js";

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

test("trends: came = joined at all (any minutes), paid or not; weekly movement adds up", () => {
  const m = model(1, "2026-10-11", [
    { a: 90, b: 5, c: 1 },        // W1: 3 joined (b and c count even with few minutes)
    { a: 80, d: 60 },             // W2: a stayed, d new, b and c lost
    { a: 70, b: 40, d: 0 },       // W3: a, d stayed (0 min still joined), b came back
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
