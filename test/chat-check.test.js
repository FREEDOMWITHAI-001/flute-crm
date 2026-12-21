import { test } from "node:test";
import assert from "node:assert/strict";
import { numbersIn, checkNumbers, plainSummary, splitDrafts, checkDraftNumbers, checkReply } from "../server/chat-check.js";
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

// Drafts (Sai 21 Dec "if they ask to reply draft it will also give so they can copy")
test("RULE drafts: the text between ```draft and ``` is split out (an unclosed block runs to the end)", () => {
  const { outside, drafts } = splitDrafts("Here it is:\n```draft\nHi {name}, see you Sunday.\n```\nAnd a second:\n```draft\nSubject: Hello\n\nHi {name}");
  assert.deepEqual(drafts, ["Hi {name}, see you Sunday.\n", "Subject: Hello\n\nHi {name}"]);
  assert.doesNotMatch(outside, /see you Sunday|Subject/);
  assert.match(outside, /Here it is:.*And a second:/s);
});

test("RULE drafts: a number inside a draft must be in the data, the user's words or an earlier answer; worked-out numbers and week numbers are not enough", () => {
  const src = { tools: tool({ came: 768, paid: 970 }), user: ["draft a reply: class on Sunday at 7 pm, fee 4999"], earlier: ["142 missed last week."] };
  assert.equal(checkDraftNumbers("Hi {name}, 768 of you came. Class is Sunday 7 pm, fee 4999. 142 missed.", src).ok, true);
  assert.equal(checkDraftNumbers("Join at [time] on [date]: [link]", src).ok, true);
  assert.deepEqual(checkDraftNumbers("Hi {name}, 79% came, see you on 28 Dec in week 3.", src).unknown, ["79%", "28", "3"]);
  // outside a draft the usual rules still allow a worked-out % and week numbers
  assert.equal(checkReply("79% came in week 3.", { tools: src.tools, other: [], user: src.user }).ok, true);
  const r = checkReply("79% came.\n```draft\nHi {name}, 79% came. Pay Rs 2,999 here.\n```", { tools: src.tools, other: [], user: src.user });
  assert.deepEqual(r.unknown, ["79%", "2,999"]);
  // the user's own numbers inside a draft never hold the answer back
  assert.equal(checkReply("Draft:\n```draft\nHi {name}, fee 4999, Sunday 7 pm.\n```", { tools: [], other: [], user: src.user }).ok, true);
});
