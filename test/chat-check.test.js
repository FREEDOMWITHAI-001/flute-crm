import { test } from "node:test";
import assert from "node:assert/strict";
import { numbersIn, checkNumbers, plainSummary } from "../server/chat-check.js";
import { stepDetail, tidyReply } from "../server/chat.js";

const tool = obj => [JSON.stringify(obj)];

test("numbersIn: commas (also Indian 1,25,000), decimals and percentages", () => {
  assert.deepEqual(numbersIn("1,112 came, Rs 1,25,000, 27% and 3.5").map(n => [n.value, n.pct]), [[1112, false], [125000, false], [27, true], [3.5, false]]);
});

test("checkNumbers: numbers from the data pass; invented ones don't", () => {
  const src = { tools: tool({ attended: 768, paid: 970, newThisWeek: 142 }), other: [] };
  assert.equal(checkNumbers("768 came in week 2, 142 of them new.", src).ok, true);
  const bad = checkNumbers("812 came in week 2.", src);
  assert.equal(bad.ok, false);
  assert.deepEqual(bad.unknown, ["812"]);
});

test("checkNumbers: a % of two numbers, a sum, a difference and a fraction are allowed", () => {
  const src = { tools: tool({ a: 768, b: 970, c: 626, share: 0.27 }), other: [] };
  assert.equal(checkNumbers("79% of paid came (768 of 970).", src).ok, true); // 768 / 970 = 79%
  assert.equal(checkNumbers("That is 142 fewer than 768.", src).ok, true); // 768 − 626
  assert.equal(checkNumbers("1,394 in all.", src).ok, true); // 768 + 626
  assert.equal(checkNumbers("27% are new.", src).ok, true);
  assert.equal(checkNumbers("83% came.", src).ok, false);
});

test("checkNumbers: week numbers, the question's numbers, dates, times, links and phones seen in the data are not claims", () => {
  const src = { tools: tool({ date: "2026-11-01", phone: "+91 98765 43210", id: 4512 }), other: ["How many came in weeks 2 and 5 of the 11 Oct batch?"] };
  assert.equal(checkNumbers("Week 2 and week 5. Sun 1 Nov at 7:00 PM. Open #/learner/4512. Call 98765 43210. Batch of 11 Oct.", src).ok, true);
  assert.equal(checkNumbers("Call 99999 11111.", src).ok, false);
});

test("plainSummary: top-level numbers and short words of each look-up, max 8 lines", () => {
  const lines = plainSummary([{ label: "Counted people by weeks attended", result: { mode: "all", count: 2, outOf: 4, learnerIds: [1, 2] } }, { label: "X", result: { error: "Not allowed" } }]);
  assert.deepEqual(lines, ["Counted people by weeks attended: mode all, count 2, out of 4", "X: Not allowed"]);
});

test("stepDetail and tidyReply", () => {
  assert.equal(stepDetail({ batchId: 3, flute: "side", weeks: [8, 9], mode: "new" }), "batch 3 · Side Flute · weeks 8, 9 · first-timers");
  assert.equal(stepDetail({ query: "asha@example.com" }), ""); // search text is never repeated
  assert.equal(tidyReply("A \u2014 B"), "A, B");
});
