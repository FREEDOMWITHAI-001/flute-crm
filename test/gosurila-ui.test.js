// The GoSurila page's People filters (Sai, 9 Dec: "add filters"), run straight from public/index.html
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";

const html = fs.readFileSync(new URL("../public/index.html", import.meta.url), "utf8");
const start = html.indexOf("    const GS_PF = [");
const end = html.indexOf("    /** The list the table and the CSV show");
const { GS_PF, gsSorter } = new Function(`${html.slice(start, end)}; return { GS_PF, gsSorter };`)();
const F = Object.fromEntries(GS_PF.map(([k, , , t]) => [k, t]));

const P = [
  { name: "A", phase: "Phase 1", stage: "done", daysSince: 0, weeksAttended: 2, videos: 30, evals: 12, bestScore: 92 },
  { name: "B", phase: "Phase 2", stage: "no_eval", daysSince: 5, weeksAttended: 1, videos: 4, evals: 0, bestScore: null },
  { name: "C", phase: "Phase 1", stage: "not_activated", daysSince: null, weeksAttended: 0, videos: 0, evals: 0, bestScore: null },
  { name: "D", phase: "Phase 1", stage: "no_video", daysSince: 12, weeksAttended: 1, videos: 0, evals: 0, bestScore: null },
  { name: "E", phase: "Phase 2", stage: "done", daysSince: 45, weeksAttended: 0, videos: 8, evals: 3, bestScore: 60 },
  { name: "F", phase: "Phase 1", stage: "done", daysSince: 2, weeksAttended: 1, videos: 1, evals: 1, bestScore: 30 }
];
const names = (k, v) => P.filter(p => F[k](p, v)).map(p => p.name).join("");

test("GoSurila filters: flute, where they are, last used", () => {
  assert.equal(names("flute", "Phase 1"), "ACDF");
  assert.equal(names("flute", "Phase 2"), "BE");
  assert.equal(names("stage", "done"), "AEF");
  assert.equal(names("last", "0"), "A");
  assert.equal(names("last", "7"), "ABF", "last 7 days = today and the 6 days before");
  assert.equal(names("last", "30"), "D", "8–30 days ago");
  assert.equal(names("last", "old"), "E");
  assert.equal(names("last", "never"), "C");
});

test("GoSurila filters: Zoom classes, videos, recordings, best score", () => {
  assert.equal(names("came", "yes"), "ABDF");
  assert.equal(names("came", "no"), "CE");
  assert.equal(names("videos", "0"), "CD");
  assert.equal(names("videos", "1"), "BF");
  assert.equal(names("videos", "6"), "E");
  assert.equal(names("videos", "21"), "A");
  assert.equal(names("recs", "0"), "BCD");
  assert.equal(names("recs", "1"), "EF");
  assert.equal(names("recs", "11"), "A");
  assert.equal(names("score", "85"), "A");
  assert.equal(names("score", "50"), "E");
  assert.equal(names("score", "low"), "F");
  assert.equal(names("score", "none"), "BCD");
});

test("GoSurila filters: every option of every filter puts each person in exactly one group", () => {
  for (const [k, , opts, t] of GS_PF) {
    if (!opts) continue;
    // "Today" is also inside "Last 7 days" on purpose; the other "Last used" options split everyone exactly once
    const values = opts.map(o => o[0]).filter(v => v && !(k === "last" && v === "0"));
    for (const p of P) {
      const hits = values.filter(v => t(p, v));
      if (k === "last" || k === "came" || k === "videos" || k === "recs" || k === "score" || k === "flute") assert.equal(hits.length, 1, `${k} for ${p.name}: ${hits}`);
    }
  }
});

test("GoSurila sort: most recent, longest unused (never last), most videos, best score", () => {
  const order = k => [...P].sort(gsSorter(k)).map(p => p.name).join("");
  assert.equal(order("recent"), "AFBDEC", "never used goes last");
  assert.equal(order("stale"), "CEDBFA");
  assert.equal(order("videos"), "AEBFCD", "most videos first; a tie keeps its order");
  assert.equal(order("score")[0], "A");
});

// Sai 19 Dec ("if they done we have to show in respective filter"): the groups at the top of People to help are one step
// each - every paid learner is in exactly one of them, so they add up to Everyone
test("GoSurila groups: each person in exactly one step group", () => {
  const s = html.indexOf("    function gsFilterOf(id, d) {");
  const e = html.indexOf("    // One flute's data;");
  const { gsFilterOf, GS_CHIPS } = new Function("fmtShortDay", "GS_WEEKDAYS", "gsWeekdayMon", `${html.slice(s, e)}; return { gsFilterOf, GS_CHIPS };`)(x => x, [], () => 0);
  const steps = GS_CHIPS.filter(id => id !== "all");
  assert.deepEqual(steps, ["not_activated", "no_video", "no_eval", "evaluated"]);
  const people = [
    { activated: false, videos: 0, evals: 0 }, { activated: true, videos: 0, evals: 0 },
    { activated: true, videos: 5, evals: 0 }, { activated: true, videos: 9, evals: 2 }
  ];
  people.forEach((p, i) => assert.deepEqual(steps.filter(id => gsFilterOf(id)[1](p)), [steps[i]]));
});
