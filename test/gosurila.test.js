import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { fetchTable, summarize, stageOf, appFunnel, learnersInGosurila, evaluationsOf } from "../server/gosurila.js";

const U = (id, email, extra = {}) => ({ _id: id, email, name: id, role: "student", is_guest: null, is_active: false, activated_at: null, created_at: "2026-11-20T00:00:00Z", ...extra });

test("GoSurila: activated = is_active (activated_at is blank for people who used the app before 25 Nov)", () => {
  const { students } = summarize({
    users: [U("a", "a@x.in", { is_active: true }), U("b", "b@x.in", { is_active: true, activated_at: "2026-12-01T00:00:00Z" }), U("c", "c@x.in")],
    watched: [{ _id: "w1", student_id: "a", watched_at: "2026-09-01T00:00:00Z" }], evals: []
  });
  const by = Object.fromEntries(students.map(s => [s.id, s]));
  assert.equal(by.a.activated, true, "watched videos in September with activated_at blank: still activated");
  assert.equal(by.b.activated, true);
  assert.equal(by.c.activated, false);
});

test("GoSurila: guests and non-students are left out; videos and evaluations are counted once each", () => {
  const { students } = summarize({
    users: [U("a", "a@x.in", { is_active: true }), U("g", null, { is_guest: true }), U("t", "t@x.in", { role: "guru" })],
    watched: [{ _id: "w1", student_id: "a", watched_at: "2026-12-01T00:00:00Z" }, { _id: "w1", student_id: "a", watched_at: "2026-12-01T00:00:00Z" }, { _id: "w2", student_id: "a", watched_at: "2026-12-03T00:00:00Z" }, { _id: "w3", student_id: "zz", watched_at: "2026-12-03T00:00:00Z" }],
    evals: [{ key: "e1", student_id: "a", created_at: "2026-12-04T00:00:00Z", score: 70 }, { key: "e1", student_id: "a", created_at: "2026-12-04T00:00:00Z", score: 70 }, { key: "e2", student_id: "a", created_at: "2026-12-05T00:00:00Z", score: 82 }]
  });
  assert.deepEqual(students.map(s => s.id), ["a"]);
  const a = students[0];
  assert.equal(a.videos, 2, "a row repeated on two pages counts once");
  assert.equal(a.evals, 2);
  assert.equal(a.bestScore, 82);
  assert.equal(a.firstVideoAt, "2026-12-01T00:00:00Z");
  assert.equal(a.lastEvalAt, "2026-12-05T00:00:00Z");
});

test("GoSurila: one email with two accounts keeps the account that went furthest", () => {
  const { byEmail } = summarize({
    users: [U("old", "Same@X.in"), U("new", "same@x.in ", { is_active: true })],
    watched: [{ _id: "w", student_id: "new", watched_at: "2026-12-01T00:00:00Z" }], evals: []
  });
  assert.equal(byEmail.get("same@x.in").id, "new");
});

test("GoSurila: where a person is = the first step not done yet", () => {
  assert.equal(stageOf(null), "no_account");
  assert.equal(stageOf({ activated: false, videos: 3, evals: 1 }), "not_activated");
  assert.equal(stageOf({ activated: true, videos: 0, evals: 0 }), "no_video");
  assert.equal(stageOf({ activated: true, videos: 2, evals: 0 }), "no_eval");
  assert.equal(stageOf({ activated: true, videos: 2, evals: 1 }), "done");
});

test("GoSurila: paid learners matched by email; the three lists overlap and add up", () => {
  const { students, byEmail } = summarize({
    users: [U("a", "a@x.in", { is_active: true }), U("b", "b@x.in", { is_active: true }), U("c", "c@x.in")],
    watched: [{ _id: "w", student_id: "a", watched_at: "2026-12-01T00:00:00Z" }],
    evals: [{ key: "e", student_id: "a", created_at: "2026-12-02T00:00:00Z", score: 60 }]
  });
  const rows = [
    { id: 1, name: "A", email: " A@x.in", phone: "1", phase: "Phase 1", weeksAttended: 1, heldWeeks: 1 },
    { id: 2, name: "B", email: "b@x.in", phone: "2", phase: "Phase 1", weeksAttended: 0, heldWeeks: 1 },
    { id: 3, name: "C", email: "c@x.in", phone: "3", phase: "Phase 1", weeksAttended: 1, heldWeeks: 1 },
    { id: 4, name: "D", email: "d@x.in", phone: "4", phase: "Phase 1", weeksAttended: 0, heldWeeks: 1 }
  ];
  const r = learnersInGosurila(rows, byEmail);
  assert.deepEqual(r.counts, {
    paid: 4, hasAccount: 3, activated: 2, watched: 1, evaluated: 1,
    notActivated: 2, noVideo: 3, noEval: 3,
    byStage: { no_account: 1, not_activated: 1, no_video: 1, no_eval: 0, done: 1 }
  });
  assert.deepEqual(r.people.map(p => p.stage), ["done", "no_video", "not_activated", "no_account"]);
  const sumStages = Object.values(r.counts.byStage).reduce((t, n) => t + n, 0);
  assert.equal(sumStages, r.counts.paid, "every paid learner is in exactly one stage");
  const f = appFunnel(students);
  assert.equal(f.students, 3);
  assert.equal(f.activated + f.notActivated, f.students);
});

test("GoSurila: reads every page with GET only, keeps only the fields we use, retries a failed page", async () => {
  process.env.GOSURILA_API_KEY = "gsr_ro_test";
  const calls = [];
  let failOnce = true;
  const all = Array.from({ length: 2300 }, (_, i) => ({ _id: `u${i}`, email: `u${i}@x.in`, role: "student", is_active: i % 2 === 0, hashed_password: "[hidden]", secret_field: "no" }));
  const fakeFetch = async (url, opts) => {
    calls.push({ url, method: opts.method, key: opts.headers["X-API-Key"] });
    const u = new URL(url);
    const offset = Number(u.searchParams.get("offset")), limit = Number(u.searchParams.get("limit"));
    if (offset === 1000 && failOnce) { failOnce = false; return { ok: false, status: 502 }; }
    return { ok: true, status: 200, json: async () => ({ success: true, data: { table: "users", total: all.length, limit, offset, rows: all.slice(offset, offset + limit) } }) };
  };
  const t = await fetchTable("users", { fetchImpl: fakeFetch, pause: 0, retryWait: 0 });
  assert.equal(t.rows.length, 2300);
  assert.ok(calls.every(c => c.method === "GET"), "never anything but GET");
  assert.ok(calls.every(c => c.key === "gsr_ro_test"));
  assert.ok(calls.every(c => c.url.startsWith("https://gosurila.com/api/readonly/tables/users?")));
  assert.equal(calls.filter(c => c.url.includes("offset=1000")).length, 2, "the failed page was asked again");
  assert.equal(t.rows[0].hashed_password, undefined, "fields we don't use are dropped");
  assert.equal(t.rows[0].secret_field, undefined);
});

test("GoSurila: a refused key stops at once (no retry loop)", async () => {
  process.env.GOSURILA_API_KEY = "bad";
  let n = 0;
  const fakeFetch = async () => { n++; return { ok: false, status: 401 }; };
  await assert.rejects(fetchTable("users", { fetchImpl: fakeFetch, pause: 0, retryWait: 0 }), /refused the key/);
  assert.equal(n, 1);
});

test("GoSurila: the connector never writes (no POST/PUT/PATCH/DELETE) and stores nothing in our database", () => {
  const src = fs.readFileSync(new URL("../server/gosurila.js", import.meta.url), "utf8");
  assert.doesNotMatch(src, /method:\s*"(POST|PUT|PATCH|DELETE)"/);
  assert.doesNotMatch(src, /from "\.\/db\.js"/);
});

test("GoSurila: an evaluation = a scored recording from xp_ledger or analysis_jobs, one per attempt (not the 94 MB-a-page sessions table)", () => {
  const xp = [
    { _id: "x1", student_id: "a", attempt_id: "t1", reason: "attempt", score: 80, created_at: "2026-11-01T00:00:00Z" },
    { _id: "x2", student_id: "a", attempt_id: "t1", reason: "bonus", score: null, created_at: "2026-11-01T00:00:00Z" }, // XP bonus, not a recording
    { _id: "x3", student_id: "b", attempt_id: "t3", reason: "attempt", score: 40, created_at: "2026-11-02T00:00:00Z" }   // scored without a server job
  ];
  const jobs = [
    { _id: "j1", student_id: "a", attempt_id: "t1", status: "done", created_at: "2026-11-01T00:00:00Z" },               // same attempt as x1
    { _id: "j2", student_id: "c", attempt_id: "t2", status: "done", created_at: "2026-07-25T00:00:00Z" }                // July: before xp_ledger began
  ];
  const { students } = summarize({ users: [U("a", "a@x.in", { is_active: true }), U("b", "b@x.in", { is_active: true }), U("c", "c@x.in", { is_active: true })], watched: [], evals: evaluationsOf(xp, jobs) });
  const by = Object.fromEntries(students.map(s => [s.id, s.evals]));
  assert.deepEqual(by, { a: 1, b: 1, c: 1 });
  const src = fs.readFileSync(new URL("../server/gosurila.js", import.meta.url), "utf8");
  assert.doesNotMatch(src, /fetchTable\("sessions"/, "never page through the heavy sessions table");
});

test("GoSurila graphs: came-to-class split and day-by-day first video / first evaluation add up", () => {
  const { byEmail } = summarize({
    users: [U("a", "a@x.in", { is_active: true }), U("b", "b@x.in", { is_active: true }), U("c", "c@x.in")],
    watched: [{ _id: "w1", student_id: "a", watched_at: "2026-12-02T10:00:00Z" }, { _id: "w2", student_id: "b", watched_at: "2026-12-08T10:00:00Z" }],
    evals: [{ key: "e1", student_id: "a", created_at: "2026-12-05T10:00:00Z", score: 70 }]
  });
  const rows = [
    { id: 1, name: "A", email: "a@x.in", weeksAttended: 1 },
    { id: 2, name: "B", email: "b@x.in", weeksAttended: 0 },
    { id: 3, name: "C", email: "c@x.in", weeksAttended: 1 }
  ];
  const r = learnersInGosurila(rows, byEmail, { today: "2026-12-09", days: 10 });
  assert.deepEqual(r.cameSplit, { came: { n: 2, activated: 1, watched: 1, evaluated: 1 }, notCame: { n: 1, activated: 1, watched: 1, evaluated: 0 } });
  assert.equal(r.daily.length, 10);
  assert.deepEqual(r.daily[0], { day: "2026-11-30", firstVideo: 0, firstEval: 0 });
  assert.deepEqual(r.daily.find(x => x.day === "2026-12-05"), { day: "2026-12-05", firstVideo: 1, firstEval: 1 });
  assert.deepEqual(r.daily[9], { day: "2026-12-09", firstVideo: r.counts.watched, firstEval: r.counts.evaluated }, "the last day equals today's totals");
});
