'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const { maybeCompactCodingContext } = require('../coding-orchestrator');
const { CompactionService } = require('../coding/compaction-service');
const { estimateMessagesTokens } = require('../context/token-counter');

// Regression for the restart blind-spot: on the first turn after a Memda
// restart there is no real provider occupancy yet (lastTurnRawUsage is null),
// so the pre-turn compaction check falls back to a text estimate. That estimate
// only measured `messages` and missed the system prompt + tool schemas the
// provider also bills (~10-20k for a tool-rich coding agent) — enough to keep a
// genuinely-full session under the 150k gate and ship the whole thing. The
// estimate now folds in the tool schemas, so a no-usage turn still compacts.

function freshMessages() {
  return [
    { role: 'user', content: 'start the task' },
    { role: 'assistant', content: 'x'.repeat(460000) }, // ~138k est tokens — under the 150k gate
    { role: 'user', content: 'show me the file' },
  ];
}

test('no-usage pre-turn estimate counts tool schemas so a full session still compacts', async () => {
  const svc = new CompactionService({ contextWindow: 200000, threshold: 0.75 });

  // No tools, no provider usage: messages alone are under the compact gate.
  const m1 = freshMessages();
  const r1 = await maybeCompactCodingContext({
    messages: m1, compactionService: svc, systemPrompt: '', actualInputTokens: null, tools: [],
  });
  assert.equal(r1, null, 'messages alone stay under the gate');
  assert.equal(m1.length, 3, 'history untouched without the tool overhead');

  // Same history, but the real prompt also carries the tool-definition overhead
  // the message estimate cannot see. Folding it in crosses the gate.
  const bigTools = Array.from({ length: 40 }, (_, i) => ({
    name: `tool_${i}`,
    description: 'd'.repeat(2000),
    input_schema: { type: 'object', properties: {} },
  }));
  const m2 = freshMessages();
  const r2 = await maybeCompactCodingContext({
    messages: m2, compactionService: svc, systemPrompt: '', actualInputTokens: null, tools: bigTools,
    // This test exercises the pre-turn TOKEN ESTIMATE only (no transcript
    // checkpoint infrastructure is under test here), so it opts into the
    // headless/no-transcript path exactly as compaction-transaction.js's
    // COMPACTION_DURABILITY_REQUIRED guard instructs ("use
    // durability:'ephemeral' explicitly for headless operation").
    opts: { compactionDurability: 'ephemeral' },
  });
  assert.ok(r2 && r2.compacted, 'tool-schema overhead pushes the no-usage estimate over the gate');
  assert.ok(estimateMessagesTokens(m2) < 50000, 'history was compacted in place (tokens dropped)');
});
