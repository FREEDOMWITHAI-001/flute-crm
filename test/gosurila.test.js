import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { fetchTable, summarize, stageOf, appFunnel, learnersInGosurila, evaluationsOf, gosurilaReport, refreshGosurila, gosurilaNow, packSummary, unpackSummary, buildCatalog, gsAnalytics, _test } from "../server/gosurila.js";

// A stand-in for the one gosurila_cache row in our database (tests never touch a real database)
function memStore() {
  const row = { data: null, at: null, refreshing_since: null, error: null }, calls = { claim: 0, save: 0, load: 0 };
  return { row, calls,
    async load() { calls.load++; return row.data ? { ...row } : null; },
    async meta() { return { at: row.at, refreshing_since: row.refreshing_since, error: row.error }; },
    async claim() { calls.claim++; if (row.refreshing_since && Date.now() - Date.parse(row.refreshing_since) < 8 * 60000) return false; row.refreshing_since = new Date().toISOString(); return true; }, // a future time (after a failure) also blocks
    async save(d) { calls.save++; row.data = JSON.parse(JSON.stringify(d)); row.at = new Date().toISOString(); row.refreshing_since = null; row.error = null; },
    async fail(e) { row.refreshing_since = new Date(Date.now() + 22 * 60000).toISOString(); row.error = String(e); } };
}
const freshCache = store => Object.assign(_test.cache, { data: null, at: null, format: null, error: null, loading: null, othersRefreshing: false, store });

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

test("GoSurila: one email with two accounts = one person, activity added together", () => {
  const { byEmail, students } = summarize({
    users: [U("old", "Same@X.in", { is_active: true }), U("new", "same@x.in ", { is_active: false })],
    watched: [{ _id: "w", student_id: "old", watched_at: "2026-12-01T00:00:00Z" }],
    evals: [{ key: "e", student_id: "new", created_at: "2026-12-03T00:00:00Z", score: 55 }] // recording sent from the other account
  });
  const p = byEmail.get("same@x.in");
  assert.equal(students.length, 2, "the app-wide numbers still count accounts");
  assert.equal(p.accounts, 2);
  assert.equal(p.activated, true);
  assert.equal(p.videos, 1);
  assert.equal(p.evals, 1, "the evaluation on the second account is not lost");
  assert.equal(stageOf(p), "done");
});

test("GoSurila: where a person is = the first step not done yet", () => {
  assert.equal(stageOf(null), "no_account");
  assert.equal(stageOf({ activated: false, videos: 3, evals: 1 }), "not_activated");
  assert.equal(stageOf({ activated: true, videos: 0, evals: 0 }), "no_video");
  assert.equal(stageOf({ activated: true, videos: 0, evals: 2 }), "done", "an evaluation without a video: one group, the groups add up (review 21 Dec)");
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
    byStage: { no_account: 1, not_activated: 1, no_video: 1, no_eval: 0, done: 1 },
    byUse: { both: 1, app_only: 0, hackathon_only: 1, neither: 2 }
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

test("GoSurila: the connector never writes to GoSurila (GET only) and in our database touches only its own gosurila_cache row", () => {
  const src = fs.readFileSync(new URL("../server/gosurila.js", import.meta.url), "utf8");
  assert.doesNotMatch(src, /method:\s*"(POST|PUT|PATCH|DELETE)"/);
  const tables = [...src.matchAll(/(?:FROM|INTO|UPDATE)\s+(\w+)/g)].map(m => m[1]);
  assert.ok(tables.length > 0);
  assert.deepEqual([...new Set(tables)], ["gosurila_cache"]);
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

// ---------- Edge cases (Sai, 9 Dec: "test with different test cases") ----------

const ok = body => ({ ok: true, status: 200, json: async () => body });
// A fake GoSurila: tables = { name: rows[] }
function fakeGs(tables, { failTable = null, onCall = () => {} } = {}) {
  return async url => {
    const u = new URL(url), t = u.pathname.split("/").pop();
    onCall(t, u);
    if (failTable === t) return { ok: false, status: 503 };
    const rows = tables[t] || [], offset = Number(u.searchParams.get("offset")), limit = Number(u.searchParams.get("limit"));
    return ok({ success: true, data: { table: t, total: rows.length, limit, offset, rows: rows.slice(offset, offset + limit) } });
  };
}

test("GoSurila edge: email matching ignores case and spaces; a learner without a usable email has no account", () => {
  const { byEmail } = summarize({ users: [U("a", "  Ravi.K@Gmail.COM ", { is_active: true })], watched: [], evals: [] });
  const r = learnersInGosurila([
    { id: 1, name: "Ravi", email: "ravi.k@gmail.com", weeksAttended: 0 },
    { id: 2, name: "Ravi again", email: "RAVI.K@GMAIL.COM  ", weeksAttended: 0 },
    { id: 3, name: "No email", email: "", weeksAttended: 0 },
    { id: 4, name: "Broken email", email: "not an email", weeksAttended: 0 }
  ], byEmail);
  assert.deepEqual(r.people.map(p => p.stage), ["no_video", "no_video", "no_account", "no_account"]);
});

test("GoSurila edge: a learner whose email belongs to a guest or staff account counts as no account", () => {
  const { byEmail } = summarize({ users: [U("g", "g@x.in", { is_guest: true, is_active: true }), U("t", "t@x.in", { role: "guru", is_active: true })], watched: [], evals: [] });
  const r = learnersInGosurila([{ id: 1, email: "g@x.in" }, { id: 2, email: "t@x.in" }], byEmail);
  assert.equal(r.counts.byStage.no_account, 2);
});

test("GoSurila edge: videos and evaluations of deleted accounts (not in users) are ignored", () => {
  const { students } = summarize({ users: [U("a", "a@x.in", { is_active: true })], watched: [{ _id: "w", student_id: "gone", watched_at: "2026-12-01T00:00:00Z" }], evals: [{ key: "e", student_id: "gone", created_at: "2026-12-01T00:00:00Z" }] });
  assert.equal(students[0].videos + students[0].evals, 0);
  assert.equal(appFunnel(students).watched, 0);
});

test("GoSurila edge: an evaluation without a video still counts as evaluated (stage = did an evaluation, review 21 Dec)", () => {
  const { byEmail } = summarize({ users: [U("a", "a@x.in", { is_active: true })], watched: [], evals: [{ key: "e", student_id: "a", created_at: "2026-12-01T00:00:00Z", score: 0 }] });
  const r = learnersInGosurila([{ id: 1, email: "a@x.in", weeksAttended: 1 }], byEmail);
  assert.equal(r.people[0].stage, "done", "one group per person, so the groups add up to the paid learners (pointer 28)");
  assert.equal(r.counts.evaluated, 1, "a score of 0 is still a scored recording");
  assert.equal(r.counts.noEval, 0);
});

test("GoSurila edge: XP bonuses, challenge rewards, unscored attempts and unfinished server jobs are not evaluations", () => {
  const ev = evaluationsOf(
    [{ _id: "1", student_id: "a", reason: "bonus", score: null }, { _id: "2", student_id: "a", reason: "long_note_challenge", score: 90 }, { _id: "3", student_id: "a", reason: "attempt", score: null }],
    [{ _id: "4", student_id: "a", status: "failed" }, { _id: "5", student_id: "a", status: "queued" }]
  );
  assert.equal(ev.length, 0);
});

test("GoSurila edge: the day-by-day graph uses India dates (1:15 am IST on the 5th counts on the 5th)", () => {
  const { byEmail } = summarize({ users: [U("a", "a@x.in", { is_active: true })], watched: [{ _id: "w", student_id: "a", watched_at: "2026-12-04T19:45:00Z" }], evals: [] });
  const r = learnersInGosurila([{ id: 1, email: "a@x.in" }], byEmail, { today: "2026-12-06", days: 3 });
  assert.deepEqual(r.daily.map(x => [x.day, x.firstVideo]), [["2026-12-04", 0], ["2026-12-05", 1], ["2026-12-06", 1]]);
});

test("GoSurila edge: refunded learners are left out, the Region filter applies, Straight and Side stay apart, only Admins get names", () => {
  const { byEmail } = summarize({ users: [U("a", "a@x.in", { is_active: true }), U("b", "b@x.in")], watched: [], evals: [] });
  const model = { learners: [
    { id: 1, name: "A", email: "a@x.in", phone: "9111", phase: "Phase 1", status: "active", region: "India", weeksAttended: 1 },
    { id: 2, name: "B", email: "b@x.in", phone: "9222", phase: "Phase 1", status: "refunded", region: "India", weeksAttended: 0 },
    { id: 3, name: "C", email: "c@x.in", phone: "9333", phase: "Phase 1", status: "never_attended", region: "Overseas", weeksAttended: 0 },
    { id: 4, name: "D", email: "b@x.in", phone: "9444", phase: "Phase 2", status: "active", region: "India", weeksAttended: 0 }
  ] };
  const all = gosurilaReport(model, byEmail, { withPeople: true, today: "2026-12-09" });
  assert.equal(all.straight.counts.paid, 2, "refunded B is not counted");
  assert.equal(all.side.counts.paid, 1);
  assert.equal(gosurilaReport(model, byEmail, { region: "India" }).straight.counts.paid, 1);
  assert.equal(gosurilaReport(model, byEmail, { region: "Overseas" }).straight.counts.paid, 1);
  const viewer = gosurilaReport(model, byEmail, { withPeople: false, today: "2026-12-09" });
  assert.equal(/9111|9333|9444|a@x\.in/.test(JSON.stringify(viewer)), false, "no phones or emails for Viewers");
  assert.equal(viewer.straight.people, undefined);
  assert.ok(viewer.straight.cameSplit && viewer.straight.analytics, "Viewers still get the graphs");
  assert.equal(all.both.people, undefined, "each person is sent once (the page joins Straight + Side for Both)");
});

test("GoSurila edge: lists, stages and graphs always add up to the paid number (300 mixed people)", () => {
  const users = [], watched = [], evals = [], rows = [];
  for (let i = 0; i < 300; i++) {
    users.push(U(`u${i}`, `p${i}@x.in`, { is_active: i % 3 !== 0 }));
    if (i % 4 === 0) watched.push({ _id: `w${i}`, student_id: `u${i}`, watched_at: `2026-11-${String(1 + (i % 28)).padStart(2, "0")}T10:00:00Z` });
    if (i % 7 === 0) evals.push({ key: `e${i}`, student_id: `u${i}`, created_at: `2026-12-0${1 + (i % 8)}T10:00:00Z`, score: 50 });
    rows.push({ id: i, email: i % 50 === 0 ? `missing${i}@x.in` : `p${i}@x.in`, weeksAttended: i % 2 });
  }
  const { byEmail } = summarize({ users, watched, evals });
  const r = learnersInGosurila(rows, byEmail, { today: "2026-12-09", days: 40 });
  const c = r.counts;
  assert.equal(Object.values(c.byStage).reduce((t, n) => t + n, 0), c.paid);
  assert.equal(c.activated + c.notActivated, c.paid);
  assert.equal(c.watched + c.noVideo, c.paid);
  assert.equal(c.evaluated + c.noEval, c.paid);
  assert.equal(r.cameSplit.came.n + r.cameSplit.notCame.n, c.paid);
  assert.equal(r.cameSplit.came.activated + r.cameSplit.notCame.activated, c.activated);
  assert.equal(r.daily.at(-1).firstVideo, c.watched, "the graph ends at today's total");
  assert.equal(r.daily.at(-1).firstEval, c.evaluated);
  for (let i = 1; i < r.daily.length; i++) assert.ok(r.daily[i].firstVideo >= r.daily[i - 1].firstVideo, "a running total never goes down");
});

test("GoSurila edge: rows arriving while paging (a row repeated on two pages) are counted once", async () => {
  process.env.GOSURILA_API_KEY = "gsr_ro_test";
  let call = 0;
  const base = Array.from({ length: 1500 }, (_, i) => ({ _id: `w${i}`, student_id: "a", watched_at: "2026-12-01T00:00:00Z" }));
  const fresh = ["n1", "n2", "n3"].map(id => ({ _id: id, student_id: "a", watched_at: "2026-12-09T00:00:00Z" }));
  const fetchImpl = async url => {
    const u = new URL(url), offset = Number(u.searchParams.get("offset")), limit = Number(u.searchParams.get("limit"));
    const rows = call++ === 0 ? base : fresh.concat(base); // 3 new rows land on top after page 1
    return ok({ success: true, data: { total: rows.length, limit, offset, rows: rows.slice(offset, offset + limit) } });
  };
  const t = await fetchTable("watched_videos", { fetchImpl, pause: 0, retryWait: 0 });
  const { students } = summarize({ users: [U("a", "a@x.in", { is_active: true })], watched: t.rows, evals: [] });
  assert.equal(students[0].videos, 1500, "the 3 repeated rows are not counted twice");
});

test("GoSurila edge: fewer rows than GoSurila says it has = an error, never a silent undercount", async () => {
  process.env.GOSURILA_API_KEY = "gsr_ro_test";
  const fetchImpl = async url => { const offset = Number(new URL(url).searchParams.get("offset")); return ok({ success: true, data: { total: 1500, rows: offset === 0 ? Array.from({ length: 1000 }, (_, i) => ({ _id: `${i}` })) : [] } }); };
  await assert.rejects(fetchTable("users", { fetchImpl, pause: 0, retryWait: 0 }), /got 1000 of 1500/);
});

test("GoSurila edge: an unexpected reply is tried 5 times, then reported", async () => {
  process.env.GOSURILA_API_KEY = "gsr_ro_test";
  let n = 0;
  const fetchImpl = async () => { n++; return ok({ success: false, message: "maintenance" }); };
  await assert.rejects(fetchTable("users", { fetchImpl, pause: 0, retryWait: 0 }), /unexpected reply/);
  assert.equal(n, 5);
});

test("GoSurila edge: GoSurila down during a refresh = the earlier copy stays, its time is not moved, the error shows", async () => {
  process.env.GOSURILA_API_KEY = "gsr_ro_test";
  const store = memStore(); freshCache(store);
  const tables = { users: [U("a", "a@x.in", { is_active: true })], watched_videos: [], xp_ledger: [], analysis_jobs: [] };
  const good = await refreshGosurila({ fetchImpl: fakeGs(tables), pause: 0, retryWait: 0, log: {} });
  assert.equal(good.funnel.activated, 1);
  const at = _test.cache.at;
  const after = await refreshGosurila({ fetchImpl: fakeGs(tables, { failTable: "xp_ledger" }), pause: 0, retryWait: 0, log: {} });
  assert.equal(after.funnel.activated, 1, "earlier copy kept");
  assert.equal(_test.cache.at, at);
  assert.match(_test.cache.error, /xp_ledger/);
  assert.ok(Date.parse(store.row.refreshing_since) > Date.now() + 20 * 60000, "after a failure nobody reads GoSurila for 30 minutes");
  assert.match(store.row.error, /xp_ledger/);
  store.row.refreshing_since = new Date(Date.now() - 31 * 60000).toISOString(); // 30 minutes later
  await refreshGosurila({ fetchImpl: fakeGs(tables), pause: 0, retryWait: 0, log: {} });
  assert.equal(_test.cache.error, null, "the next good refresh clears the error");
});

test("GoSurila edge: two refreshes at the same time = one read of GoSurila, not two", async () => {
  process.env.GOSURILA_API_KEY = "gsr_ro_test";
  let reads = 0;
  freshCache(memStore());
  const f = fakeGs({ users: [U("a", "a@x.in")], watched_videos: [], xp_ledger: [], analysis_jobs: [] }, { onCall: () => reads++ });
  const [x, y] = await Promise.all([refreshGosurila({ fetchImpl: f, pause: 0, retryWait: 0, log: {} }), refreshGosurila({ fetchImpl: f, pause: 0, retryWait: 0, log: {} })]);
  assert.equal(x, y);
  assert.equal(reads, 6, "one page per table (6 tables), once");
});

test("GoSurila edge: no key = not connected and nothing is fetched", async () => {
  const keep = process.env.GOSURILA_API_KEY;
  delete process.env.GOSURILA_API_KEY;
  assert.equal(await refreshGosurila({ fetchImpl: async () => { throw new Error("must not fetch"); } }), null);
  assert.equal((await gosurilaNow()).configured, false);
  process.env.GOSURILA_API_KEY = keep;
});

// ---------- Saved copy (Sai, 9 Dec: "taking so much time every time") ----------

test("GoSurila saved copy: packing and unpacking gives exactly the same people and numbers", () => {
  const users = [U("a", "a@x.in", { is_active: true }), U("b", "b@x.in", { is_active: true }), U("c", "c@x.in"), U("d", "d@x.in"), U("d2", "D@x.in ", { is_active: true })];
  const { byEmail } = summarize({ users, watched: [{ _id: "w", student_id: "a", watched_at: "2026-12-01T10:00:00Z" }], evals: [{ key: "e", student_id: "a", created_at: "2026-12-02T10:00:00Z", score: 77 }] });
  const back = unpackSummary(JSON.parse(JSON.stringify(packSummary(byEmail))));
  const rows = ["a", "b", "c", "d", "z"].map((x, i) => ({ id: i, email: `${x}@x.in`, weeksAttended: i % 2 }));
  const strip = r => ({ ...r, people: r.people.map(({ v, e, a, ...p }) => p) }); // the saved copy also carries each person's events
  assert.deepEqual(strip(learnersInGosurila(rows, back, { today: "2026-12-09", days: 5 })), strip(learnersInGosurila(rows, byEmail, { today: "2026-12-09", days: 5 })));
  assert.equal(back.get("d@x.in").accounts, 2);
  assert.ok(JSON.stringify(packSummary(byEmail)).length < 600, "people with no activity are stored as just their email");
});

test("GoSurila saved copy: a fresh server shows the saved numbers at once, without reading GoSurila", async () => {
  process.env.GOSURILA_API_KEY = "gsr_ro_test";
  const store = memStore(); freshCache(store);
  const tables = { users: [U("a", "a@x.in", { is_active: true })], watched_videos: [], xp_ledger: [], analysis_jobs: [] };
  await refreshGosurila({ fetchImpl: fakeGs(tables), pause: 0, retryWait: 0, log: {} });
  // another server starting cold: empty memory, same database row
  freshCache(store);
  const now = await gosurilaNow({ fetchImpl: async () => { throw new Error("must not read GoSurila"); } });
  assert.equal(now.data.funnel.activated, 1);
  assert.equal(now.loading, false, "no waiting");
  assert.equal(store.calls.load, 1);
});

test("GoSurila saved copy: while one server refreshes, the others keep showing the saved copy and do not read GoSurila too", async () => {
  process.env.GOSURILA_API_KEY = "gsr_ro_test";
  const store = memStore(); freshCache(store);
  await refreshGosurila({ fetchImpl: fakeGs({ users: [U("a", "a@x.in", { is_active: true })], watched_videos: [], xp_ledger: [], analysis_jobs: [] }), pause: 0, retryWait: 0, log: {} });
  store.row.at = new Date(Date.now() - 5 * 3600e3).toISOString(); // saved copy is 5 hours old
  store.row.refreshing_since = new Date().toISOString();           // and another server is refreshing it right now
  freshCache(store);
  let reads = 0;
  const r = await refreshGosurila({ fetchImpl: async () => { reads++; throw new Error("no"); }, pause: 0, retryWait: 0, log: {} });
  assert.equal(reads, 0, "the lock is taken: this server does not read GoSurila");
  assert.equal(r, null);
  const now = await gosurilaNow();
  assert.equal(now.loading, true, "the page says a fresh copy is on its way");
  assert.equal(now.data.funnel.activated, 1, "and shows the saved numbers meanwhile");
});

test("GoSurila saved copy: a refresh that died frees its lock after 8 minutes", async () => {
  process.env.GOSURILA_API_KEY = "gsr_ro_test";
  const store = memStore(); freshCache(store);
  store.row.refreshing_since = new Date(Date.now() - 9 * 60000).toISOString();
  await refreshGosurila({ fetchImpl: fakeGs({ users: [U("a", "a@x.in")], watched_videos: [], xp_ledger: [], analysis_jobs: [] }), pause: 0, retryWait: 0, log: {} });
  assert.equal(store.calls.save, 1);
  assert.equal(store.row.refreshing_since, null);
});

test("GoSurila: the tables are read side by side, still one page at a time per table", async () => {
  process.env.GOSURILA_API_KEY = "gsr_ro_test";
  freshCache(memStore());
  let open = 0, most = 0;
  const big = n => Array.from({ length: n }, (_, i) => ({ _id: `${i}`, student_id: "a", email: `${i}@x.in`, role: "student" }));
  const base = fakeGs({ users: big(2500), watched_videos: big(2500), xp_ledger: big(2500), analysis_jobs: big(2500), uploads: [], engagement_daily: big(2500) });
  const fetchImpl = async url => { open++; most = Math.max(most, open); await new Promise(r => setTimeout(r, 5)); try { return await base(url); } finally { open--; } };
  await refreshGosurila({ fetchImpl, pause: 0, retryWait: 0, log: {} });
  assert.equal(most, 6, "never more than one request per table at the same time (6 tables)");
});

// ---------- Detailed analytics (Sai, 9 Dec: "we need so many analytics… when they watched") ----------

function analyticsFixture() {
  const uploads = [
    { kind: "main", type: "module", level: "l1_level_2", module_order: 1, display_name: "Basics", steps: [{ id: "v2", name: "Second video" }] },
    { kind: "main", type: "module", level: "l1_level_1", module_order: 1, display_name: "Welcome", steps: [{ id: "v1", name: "Welcome video" }], exercise_id: "ex1" }
  ];
  const catalog = buildCatalog(uploads, [{ exercise_id: "ex2", display_name: "Hard tune" }]);
  const users = [U("a", "a@x.in", { is_active: true }), U("b", "b@x.in", { is_active: true }), U("c", "c@x.in")];
  const watched = [
    { _id: "w1", student_id: "a", step_id: "v1", watched_at: "2026-12-08T14:00:00Z" }, // 19:30 IST, Tuesday 8 Dec
    { _id: "w2", student_id: "a", step_id: "v2", watched_at: "2026-12-08T19:00:00Z" }, // 00:30 IST Wednesday 9 Dec
    { _id: "w3", student_id: "b", step_id: "v1", watched_at: "2026-11-20T04:30:00Z" }  // 10:00 IST Friday 20 Nov (then stopped)
  ];
  const evals = [
    { key: "t1", student_id: "a", ex: "ex2", score: 90, created_at: "2026-12-08T15:00:00Z" },
    { key: "t2", student_id: "a", ex: "ex2", score: 40, created_at: "2026-12-08T15:10:00Z" },
    { key: "t3", student_id: "b", ex: "ex1", score: null, created_at: "2026-11-20T05:00:00Z" } // scored on the server, no score kept
  ];
  const activity = [{ _id: "d1", user_id: "a", day: "2026-12-08", engaged_min: 25, app_opens: 2 }, { _id: "d2", user_id: "b", day: "2026-11-20", engaged_min: 0, app_opens: 0 }];
  const sum = summarize({ users, watched, evals, activity });
  const packed = JSON.parse(JSON.stringify(packSummary(sum.byEmail, catalog)));
  return { byEmail: unpackSummary(packed), catalog: packed.catalog, rows: [{ id: 1, email: "a@x.in", weeksAttended: 1 }, { id: 2, email: "b@x.in", weeksAttended: 0 }, { id: 3, email: "c@x.in", weeksAttended: 0 }] };
}

test("GoSurila analytics: course order, video and exercise names", () => {
  const { catalog } = analyticsFixture();
  assert.deepEqual(catalog.steps.map(x => x.name), ["Welcome video", "Second video"], "level 1 before level 2");
  assert.deepEqual(catalog.exercises.map(x => x.name), ["Welcome", "Hard tune"]);
});

test("GoSurila analytics: videos by day, hour and weekday in India time; most watched; where people stop", () => {
  const { byEmail, catalog, rows } = analyticsFixture();
  const r = learnersInGosurila(rows, byEmail, { today: "2026-12-09" });
  const a = gsAnalytics(r.people, catalog, { today: "2026-12-09", days: 28 });
  assert.equal(a.videos.views, 3);
  assert.equal(a.videos.viewers, 2);
  assert.deepEqual(a.videos.perDay.slice(-2).map(x => [x.day, x.views]), [["2026-12-08", 1], ["2026-12-09", 1]], "00:30 IST counts on the 9th");
  assert.equal(a.videos.byHour[19], 1);
  assert.equal(a.videos.byHour[0], 1);
  assert.equal(a.videos.byHour[10], 1);
  assert.deepEqual(a.videos.byWeekday, [0, 1, 1, 0, 1, 0, 0], "Monday first: Tue, Wed, Fri");
  assert.deepEqual(a.videos.top.map(x => [x.name, x.viewers]), [["Welcome video", 2], ["Second video", 1]]);
  assert.deepEqual(a.videos.stopAt.map(x => [x.name, x.people]), [["Welcome video", 1]], "b stopped after the welcome video 19 days ago; a is still active");
});

test("GoSurila analytics: evaluations — recordings, average score, pass rate (85+), per exercise", () => {
  const { byEmail, catalog, rows } = analyticsFixture();
  const r = learnersInGosurila(rows, byEmail, { today: "2026-12-09" });
  const e = gsAnalytics(r.people, catalog, { today: "2026-12-09" }).evaluations;
  assert.equal(e.recordings, 3);
  assert.equal(e.evaluators, 2);
  assert.equal(e.scored, 2, "a server-scored recording without a kept score is counted but not averaged");
  assert.equal(e.avgScore, 65);
  assert.equal(e.passRate, 50);
  const hard = e.exercises.find(x => x.name === "Hard tune");
  assert.deepEqual([hard.attempts, hard.people, hard.avgScore, hard.passRate], [2, 1, 65, 50]);
});

test("GoSurila analytics: activity — active in the last 7 days, last active, minutes; a day with no use is not activity", () => {
  const { byEmail, catalog, rows } = analyticsFixture();
  const r = learnersInGosurila(rows, byEmail, { today: "2026-12-09" });
  const a = gsAnalytics(r.people, catalog, { today: "2026-12-09" });
  assert.equal(a.summary.active7, 1);
  assert.equal(a.summary.activeToday, 1);
  assert.equal(a.summary.neverActive, 1);
  assert.equal(a.summary.minutes7, 25);
  const by = Object.fromEntries(r.people.map(p => [p.learnerId, p]));
  assert.deepEqual([by[1].lastActive, by[1].daysSince, by[1].lastVideo], ["2026-12-09", 0, "Second video"]);
  assert.deepEqual([by[2].lastActive, by[2].daysSince], ["2026-11-20", 19]);
  assert.equal(by[3].lastActive, null);
  assert.deepEqual(a.activity.perDay.find(x => x.day === "2026-12-08"), { day: "2026-12-08", people: 1, minutes: 25 });
  assert.equal(by[1].v, undefined, "raw events are not sent to the page");
});

test("GoSurila analytics: 'both' = Straight + Side, and Viewers get analytics without names", () => {
  const { byEmail, catalog } = analyticsFixture();
  const model = { learners: [
    { id: 1, name: "A", email: "a@x.in", phone: "9111", phase: "Phase 1", status: "active", region: "India", weeksAttended: 1 },
    { id: 2, name: "B", email: "b@x.in", phone: "9222", phase: "Phase 2", status: "active", region: "India", weeksAttended: 0 }
  ] };
  const r = gosurilaReport(model, byEmail, { withPeople: false, catalog, today: "2026-12-09" });
  assert.equal(r.both.counts.paid, r.straight.counts.paid + r.side.counts.paid);
  assert.equal(r.both.analytics.videos.views, r.straight.analytics.videos.views + r.side.analytics.videos.views);
  assert.equal(/9111|9222|a@x\.in/.test(JSON.stringify(r)), false);
});

test("GoSurila saved copy: a copy saved by the older version (no analytics) is refreshed at once, and its numbers show meanwhile", async () => {
  process.env.GOSURILA_API_KEY = "gsr_ro_test";
  const store = memStore(); freshCache(store);
  const { byEmail } = summarize({ users: [U("a", "a@x.in", { is_active: true })], watched: [], evals: [] });
  const oldSummary = { v: 1, active: [["a@x.in", 1, 0, 0, null, null, null, null, null, 1, null]], quiet: [] };
  store.row.data = { summary: oldSummary, funnel: { activated: 1 }, rowCounts: {} };
  store.row.at = new Date(Date.now() - 10 * 60000).toISOString(); // only 10 minutes old
  let refreshed = 0;
  store.claim = async () => { refreshed++; return false; };      // count the refresh attempt, let "someone else" do it
  const now = await gosurilaNow();
  assert.equal(now.data.funnel.activated, 1, "the old copy's numbers show meanwhile");
  assert.equal(byEmail.get("a@x.in").activated, now.data.byEmail.get("a@x.in").activated);
  await _test.cache.loading;
  assert.equal(refreshed, 1, "an old-format copy is refreshed at once even though it is only 10 minutes old");
});

// ---------- Audit 9 Dec ----------

test("GoSurila audit: after a failed read, opening the page does not start another read for 30 minutes (no hammering)", async () => {
  process.env.GOSURILA_API_KEY = "gsr_ro_test";
  const store = memStore(); freshCache(store);
  let reads = 0;
  await refreshGosurila({ fetchImpl: async () => { reads++; return { ok: false, status: 401 }; }, pause: 0, retryWait: 0, log: {} });
  const after = reads;
  for (let i = 0; i < 5; i++) { await gosurilaNow(); await _test.cache.loading; }
  assert.equal(reads, after, "five page opens, no new reads");
  const now = await gosurilaNow();
  assert.match(now.error, /refused the key/);
  assert.equal(now.loading, false, "the page does not pretend a fresh copy is on its way");
});

test("GoSurila audit: a stale error is cleared once any server has refreshed fine", async () => {
  process.env.GOSURILA_API_KEY = "gsr_ro_test";
  const store = memStore(); freshCache(store);
  _test.cache.error = "old failure on this server";
  store.row.data = { summary: { v: 2, active: [], quiet: [], catalog: { steps: [], exercises: [] } }, funnel: {}, rowCounts: {} };
  store.row.at = new Date().toISOString();
  const now = await gosurilaNow();
  assert.equal(now.error, null);
});

test("GoSurila audit: rows added on top while paging do not push the oldest rows out of the read", async () => {
  process.env.GOSURILA_API_KEY = "gsr_ro_test";
  const base = Array.from({ length: 2000 }, (_, i) => ({ _id: `old${i}` }));
  let call = 0;
  const fetchImpl = async url => {
    const u = new URL(url), offset = Number(u.searchParams.get("offset")), limit = Number(u.searchParams.get("limit"));
    const rows = call++ === 0 ? base : Array.from({ length: 5 }, (_, i) => ({ _id: `new${i}` })).concat(base); // 5 sign-ups after page 1
    return { ok: true, status: 200, json: async () => ({ data: { total: rows.length, rows: rows.slice(offset, offset + limit) } }) };
  };
  const t = await fetchTable("users", { fetchImpl, pause: 0, retryWait: 0 });
  const ids = new Set(t.rows.map(r => r._id));
  assert.ok(base.every(r => ids.has(r._id)), "every old row was read, including the last 5");
});

test("GoSurila audit: a read stops cleanly at its deadline instead of being cut off by Vercel", async () => {
  process.env.GOSURILA_API_KEY = "gsr_ro_test";
  await assert.rejects(fetchTable("users", { fetchImpl: async () => { throw new Error("never called"); }, pause: 0, retryWait: 0, deadline: Date.now() - 1 }), /longer than 4 minutes/);
});

test("GoSurila audit: hardest exercises come from every exercise with 20+ recordings, not only the most practised", () => {
  const catalog = { steps: [], exercises: Array.from({ length: 20 }, (_, i) => ({ id: `x${i}`, name: `Ex ${i}` })) };
  const e = [];
  for (let i = 0; i < 13; i++) for (let k = 0; k < 50; k++) e.push([i, 90, 29000000 + k]); // 13 popular, easy exercises
  for (let k = 0; k < 25; k++) e.push([15, 10, 29000000 + k]);                            // a rarer, very hard one
  const a = gsAnalytics([{ learnerId: 1, v: [], e, a: [] }], catalog, { today: "2026-12-09" });
  assert.equal(a.evaluations.exercises.length, 12);
  assert.ok(!a.evaluations.exercises.some(x => x.name === "Ex 15"));
  assert.equal(a.evaluations.hardest[0].name, "Ex 15");
  assert.equal(a.evaluations.hardest[0].passRate, 0);
});
