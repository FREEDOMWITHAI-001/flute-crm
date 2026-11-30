// The chat costs several OpenAI calls per question, so each person is limited per minute.
import { test } from "node:test";
import assert from "node:assert/strict";
import { chatAllowed, resetChatLimits, CHAT_PER_MINUTE } from "../server/ai-routes.js";

test("chat limit: up to CHAT_PER_MINUTE questions a minute per person, then a pause", () => {
  resetChatLimits();
  const t0 = 1_000_000;
  for (let i = 0; i < CHAT_PER_MINUTE; i++) assert.equal(chatAllowed(7, t0 + i), true);
  assert.equal(chatAllowed(7, t0 + 100), false);
  assert.equal(chatAllowed(8, t0 + 100), true); // someone else is not affected
  assert.equal(chatAllowed(7, t0 + 61_000), true); // a minute later it frees up
});
