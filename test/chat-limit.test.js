// The chat costs several OpenAI calls per question, so each person is limited per minute.
import { test } from "node:test";
import assert from "node:assert/strict";
import { chatAllowed, chatLimit, resetChatLimits, CHAT_PER_MINUTE, CHAT_PER_HOUR } from "../server/ai-routes.js";

test("chat limit: up to CHAT_PER_MINUTE questions a minute per person, then a pause", () => {
  resetChatLimits();
  const t0 = 1_000_000;
  for (let i = 0; i < CHAT_PER_MINUTE; i++) assert.equal(chatAllowed(7, t0 + i), true);
  assert.equal(chatAllowed(7, t0 + 100), false);
  assert.equal(chatAllowed(8, t0 + 100), true); // someone else is not affected
  assert.equal(chatAllowed(7, t0 + 61_000), true); // a minute later it frees up
});


test("chat limit (2 Dec): at most CHAT_PER_HOUR questions an hour per person", () => {
  resetChatLimits();
  const t0 = 5_000_000;
  for (let i = 0; i < CHAT_PER_HOUR; i++) assert.equal(chatLimit(9, t0 + i * 90_000), null); // one every 90 seconds
  assert.equal(chatLimit(9, t0 + CHAT_PER_HOUR * 90_000), "hour");
  assert.equal(chatLimit(9, t0 + 3_600_000 + 1), null); // the oldest one has left the hour
  resetChatLimits();
});
