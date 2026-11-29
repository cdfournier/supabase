import assert from "node:assert/strict";
import test from "node:test";

import {
  latestCompletedOperatorExchange,
  shouldHoldForOperatorExchange
} from "../lib/room-refresh-chat-policy.ts";

const completedAt = Date.parse("2026-11-29T18:00:00Z");
const reply = { role: "assistant", turn_id: "turn-1", position: 20, created_at: new Date(completedAt).toISOString() };
const prompt = { ...reply, role: "user", position: 19 };
const exchange = latestCompletedOperatorExchange([reply, prompt]);

test("a completed Operator exchange starts a hold inside the chat window", () => {
  assert.deepEqual(exchange, { position: 20, completedAt });
  assert.equal(shouldHoldForOperatorExchange(exchange, -1, completedAt + 300_000), true);
  assert.equal(shouldHoldForOperatorExchange(exchange, -1, completedAt + 300_001), false);
  assert.equal(shouldHoldForOperatorExchange(exchange, -1, completedAt + 300_001, 10), true);
});

test("a prompt alone or a reply to another turn cannot start a hold", () => {
  assert.equal(latestCompletedOperatorExchange([prompt]), null);
  assert.equal(latestCompletedOperatorExchange([reply, { ...prompt, turn_id: "turn-2" }]), null);
});

test("Resume Housekeeping ignores prior turns while allowing a new exchange to hold housekeeping again", () => {
  assert.equal(shouldHoldForOperatorExchange(exchange, 20, completedAt), false);
  assert.equal(shouldHoldForOperatorExchange(exchange, 19, completedAt), true);
});
