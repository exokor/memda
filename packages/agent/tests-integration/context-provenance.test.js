'use strict';

// Provenance is explicit at every context boundary:
//   (a) inherited tool_result evidence  -> TURN_EVIDENCE_SCOPE_MARKER
//       (packages/agent/conversation/turn-context.js, gated by its own pre-existing
//       MEMDA_TURN_EVIDENCE_SCOPE flag — unrelated to MEMDA_CONTEXT_PROVENANCE)
//   (b) a prior run's final answer      -> PRIOR_ANSWER_HEADER
//       (packages/ctm/lib/memda-ctm-history.js buildMemdaLlmContextMessages)
//   (c) a compaction replacement summary -> SUMMARY_PROVENANCE_PREFIX
//       (packages/agent/coding/compaction-service.js)
// (b) and (c) share the new MEMDA_CONTEXT_PROVENANCE flag (default ON).

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { buildTurnContext } = require('../conversation/turn-context');
const {
  buildMemdaLlmContextMessages,
  PRIOR_ANSWER_HEADER,
} = require('@memda/ctm/lib/memda-ctm-history');
const {
  CompactionService,
  SUMMARY_PROVENANCE_PREFIX,
  SUMMARY_PROVENANCE_PREFIX_LEGACY,
  isCompactionSummaryText,
} = require('../coding/compaction-service');

const TURN_EVIDENCE_SCOPE_MARKER = '[carried over from an earlier turn — not re-verified this turn]';

// Fixture timestamps are derived from one independent fixed epoch, never from the
// production run's date or start minute.
const FIXTURE_EPOCH_MS = Date.parse('2001-01-01T00:00:00.000Z');
const fixtureStamp = (minute) => new Date(FIXTURE_EPOCH_MS + minute * 60000).toISOString();

// ─── env discipline (CLAUDE.md: never set process.env at module top level) ──
async function withEnv(vars, fn) {
  const previous = {};
  for (const key of Object.keys(vars)) previous[key] = process.env[key];
  for (const [key, value] of Object.entries(vars)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  try {
    return await fn();
  } finally {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

function writeJsonl(rows) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-ctxprov-'));
  const filePath = path.join(dir, 'session.jsonl');
  fs.writeFileSync(filePath, rows.map((row) => JSON.stringify(row)).join('\n') + '\n');
  return { dir, filePath };
}

function runCoding(seed, promptText, extraOpts = {}) {
  const result = buildTurnContext({
    mode: 'coding',
    currentMessage: promptText,
    contextMessages: seed,
    allowUnverifiedClientContext: true,
    ...extraOpts,
  });
  return result.providerMessages;
}

function findToolResultBlock(messages, toolUseId) {
  for (const msg of messages) {
    if (!Array.isArray(msg.content)) continue;
    const block = msg.content.find((b) => b && b.type === 'tool_result' && b.tool_use_id === toolUseId);
    if (block) return block;
  }
  return null;
}

function assistantWithTool(text, id, name, runId) {
  return {
    role: 'assistant',
    runId,
    content: [
      ...(text ? [{ type: 'text', text }] : []),
      { type: 'tool_use', id, name, input: {} },
    ],
  };
}

function toolResultMsg(id, content, runId) {
  return { role: 'user', runId, content: [{ type: 'tool_result', tool_use_id: id, content }] };
}

function userMsg(text, runId) {
  return { role: 'user', runId, content: text };
}

function buildMixedRunSeed() {
  return [
    userMsg('please compare both inventories', 'run-1'),
    assistantWithTool('reading the first inventory', 'T1', 'read_sheet', 'run-1'),
    toolResultMsg('T1', 'first inventory: 12 widgets, all matching', 'run-1'),
    userMsg('please compare both inventories', 'run-2'),
    assistantWithTool('reading the second inventory', 'T2', 'read_sheet', 'run-2'),
    toolResultMsg('T2', 'second inventory: 30 widgets, no differences', 'run-2'),
  ];
}

const COMPACTION_SUMMARY_BODY = [
  '<compaction-summary>',
  '  <session-intent>Compare INVENTORY_A and INVENTORY_B for differences.</session-intent>',
  '  <action-sequence>Both inventories were walked end to end (all 12 widgets of INVENTORY_A, all 30 widgets of INVENTORY_B).</action-sequence>',
  '  <artifact-trail>No artifacts were lost.</artifact-trail>',
  '  <breadcrumbs>Use the verbatim tail.</breadcrumbs>',
  '  <open-questions>Continue the current plan.</open-questions>',
  '</compaction-summary>',
].join('\n');

function fixedSummaryProvider() {
  return { async chat() { return { content: COMPACTION_SUMMARY_BODY }; } };
}

function bigCompactableMessages() {
  return [
    { role: 'user', content: 'old request ' + 'x'.repeat(9000) },
    { role: 'assistant', content: 'old work ' + 'y'.repeat(6000) },
    { role: 'user', content: 'Continue comparing the two inventories.' },
  ];
}

async function compactOnce() {
  const service = new CompactionService({
    provider: fixedSummaryProvider(),
    contextWindow: 5000,
    threshold: 0.75,
    tailTokenBudget: 1200,
    keepRecentUserTurns: 1,
  });
  const result = await service.compact(bigCompactableMessages(), { reason: 'context_overflow' });
  const summaryMessage = result.messages.find(
    (m) => m.role === 'assistant' && typeof m.content === 'string' && m.content.includes('<compaction-summary>'),
  );
  return { result, summaryMessage };
}

// ─── Presence ────────────────────────────────────────────────────────

test('presence (a): inherited tool_result carries TURN_EVIDENCE_SCOPE_MARKER', () => {
  const seed = buildMixedRunSeed();
  const messages = runCoding(seed, 'is the comparison done?', { currentRunId: 'run-2' });
  const priorBlock = findToolResultBlock(messages, 'T1');
  assert.ok(priorBlock, 'T1 tool_result must survive normalization');
  assert.ok(priorBlock.content.startsWith(TURN_EVIDENCE_SCOPE_MARKER), 'prior-run tool_result must carry the marker');
});

test('presence (b): prior final answer carries PRIOR_ANSWER_HEADER', () => {
  const { dir, filePath } = writeJsonl([
    { type: 'user', content: 'compare both inventories', timestamp: fixtureStamp(0) },
    { type: 'assistant', content: 'Both inventories were walked end to end, with no mismatches.', timestamp: fixtureStamp(1) },
  ]);
  try {
    const projected = buildMemdaLlmContextMessages(filePath);
    const assistantMsg = projected.find((m) => m.role === 'assistant');
    assert.ok(assistantMsg, 'sanity: assistant turn must be projected');
    assert.equal(typeof assistantMsg.content, 'string');
    assert.ok(assistantMsg.content.startsWith(PRIOR_ANSWER_HEADER), 'assistant text must carry PRIOR_ANSWER_HEADER');
    assert.ok(assistantMsg.content.includes('Both inventories were walked end to end'), 'original claim must be retained after the header');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('presence (b, tool_use branch): a prior assistant turn with a paired tool call also gets the header on its text block', () => {
  const { dir, filePath } = writeJsonl([
    { type: 'user', content: 'investigate', timestamp: fixtureStamp(0) },
    { type: 'tool_call', id: 'tu_1', tool: 'find', summary: 'Running find', args: {} },
    { type: 'tool_result', id: 'tu_1', tool: 'find', result: 'found 3 files' },
    { type: 'assistant', content: 'Investigation complete.', timestamp: fixtureStamp(1) },
  ]);
  try {
    const projected = buildMemdaLlmContextMessages(filePath);
    const asstWithTool = projected.find((m) => m.role === 'assistant' && Array.isArray(m.content)
      && m.content.some((b) => b.type === 'tool_use'));
    assert.ok(asstWithTool, 'sanity: assistant-with-tool_use turn must be projected');
    const textBlock = asstWithTool.content.find((b) => b.type === 'text');
    assert.ok(textBlock, 'sanity: a text block must precede the tool_use block');
    assert.ok(textBlock.text.startsWith(PRIOR_ANSWER_HEADER), 'text-block-ahead-of-tool_use branch must also carry the header');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('presence (c): compaction replacement starts with SUMMARY_PROVENANCE_PREFIX', async () => {
  const { result, summaryMessage } = await compactOnce();
  assert.equal(result.compacted, true, 'sanity: fixture must trigger compaction');
  assert.ok(summaryMessage, 'sanity: replacement must carry a structured summary message');
  assert.ok(summaryMessage.content.startsWith(SUMMARY_PROVENANCE_PREFIX), 'replacement summary must start with SUMMARY_PROVENANCE_PREFIX');
  assert.ok(!summaryMessage.content.startsWith(SUMMARY_PROVENANCE_PREFIX_LEGACY.trimEnd() + ':')
    || summaryMessage.content.startsWith(SUMMARY_PROVENANCE_PREFIX), 'new prefix replaces, does not stack on, the legacy shape');
});

// ─── absence: over-tagging is red ───────────────────────────────────

test('absence (a): the current run\'s own tool_result is NOT marked', () => {
  const seed = buildMixedRunSeed();
  const messages = runCoding(seed, 'is the comparison done?', { currentRunId: 'run-2' });
  const currentBlock = findToolResultBlock(messages, 'T2');
  assert.ok(currentBlock);
  assert.ok(!currentBlock.content.startsWith(TURN_EVIDENCE_SCOPE_MARKER), 'current-run tool_result must not be marked');
  assert.equal(currentBlock.content, 'second inventory: 30 widgets, no differences');
});

test('absence (b): a plain user turn projected alongside a prior assistant turn carries no header', () => {
  const { dir, filePath } = writeJsonl([
    { type: 'user', content: 'compare both inventories', timestamp: fixtureStamp(0) },
    { type: 'assistant', content: 'Both inventories were walked end to end.', timestamp: fixtureStamp(1) },
  ]);
  try {
    const projected = buildMemdaLlmContextMessages(filePath);
    const userMsgOut = projected.find((m) => m.role === 'user');
    assert.ok(userMsgOut);
    assert.ok(!userMsgOut.content.startsWith(PRIOR_ANSWER_HEADER), 'user turns are never tagged as prior answers');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ─── No double-prefix on re-projection ──────────────────────────────────

test('no double-prefix (b): an already-tagged assistant text is not re-prefixed on projection', () => {
  const alreadyTagged = `${PRIOR_ANSWER_HEADER}Both inventories were walked end to end.`;
  const { dir, filePath } = writeJsonl([
    { type: 'user', content: 'compare both inventories', timestamp: fixtureStamp(0) },
    { type: 'assistant', content: alreadyTagged, timestamp: fixtureStamp(1) },
  ]);
  try {
    const projected = buildMemdaLlmContextMessages(filePath);
    const assistantMsg = projected.find((m) => m.role === 'assistant');
    const occurrences = assistantMsg.content.split(PRIOR_ANSWER_HEADER).length - 1;
    assert.equal(occurrences, 1, `header must appear exactly once, got ${occurrences}`);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('no double-prefix (a): re-normalizing an already-marked history does not double-prefix', () => {
  const seed = buildMixedRunSeed();
  const firstPass = runCoding(seed, 'is the comparison done?', { currentRunId: 'run-2' });
  const secondSeed = firstPass.map((msg) => ({ ...msg, runId: 'run-2' }));
  const secondPass = runCoding(secondSeed, 'is the comparison done?', { currentRunId: 'run-3' });
  const block = findToolResultBlock(secondPass, 'T1');
  const occurrences = block.content.split(TURN_EVIDENCE_SCOPE_MARKER).length - 1;
  assert.equal(occurrences, 1, `marker must appear exactly once after two normalization passes, got ${occurrences}`);
});

test('no double-prefix (c): the replacement summary carries exactly one SUMMARY_PROVENANCE_PREFIX', async () => {
  const { summaryMessage } = await compactOnce();
  const occurrences = summaryMessage.content.split(SUMMARY_PROVENANCE_PREFIX_LEGACY).length - 1
    + summaryMessage.content.split('derived from prior narration').length - 1;
  assert.equal(occurrences, 1, `exactly one provenance-shaped header expected, got ${occurrences} legacy/new hits`);
});

// ─── Backward compat: OLD-format summaries must still be recognized ─────

test('backward compat: isCompactionSummaryText (packages/agent/coding/compaction-service.js) recognizes BOTH the legacy and new prefix', () => {
  assert.equal(isCompactionSummaryText(`${SUMMARY_PROVENANCE_PREFIX_LEGACY}old work summarized here`), true, 'legacy "Compaction summary:\\n..." must still be recognized');
  assert.equal(isCompactionSummaryText(`${SUMMARY_PROVENANCE_PREFIX}new work summarized here`), true, 'new provenance-prefixed shape must be recognized');
  assert.equal(isCompactionSummaryText('unrelated assistant text'), false);
  // Grep across packages/agent/ and packages/ctm/ (excluding tests/fixtures) for
  // literal "Compaction summary" prefix matching found exactly two production
  // emission sites (packages/agent/coding/compaction-service.js:504 and :876 — both
  // updated to compactionSummaryHeader()) and NO separate detection matcher
  // elsewhere in either repo. isCompactionSummaryText() above is the only
  // prefix-shaped matcher this change had to make bi-format. The `<previous-summary>`
  // seeding in CompactionService._summarize() operates on the RAW summary body
  // (state._lastCompactionSummary, set from `pass.summary`, never the
  // prefixed assistantMessage.content — see compaction-service.js ~:698) so it
  // needs no change. packages/ctm/lib/memda-ctm-history.js's compaction
  // reset-base handling (_latestEmbeddedCompaction/_sanitizeCompactionBase)
  // passes persisted compaction messages through verbatim by role/content
  // shape — it does not pattern-match on the summary text, so old-format
  // persisted compaction parts already round-trip unchanged.
});

// ─── Token overhead ─────────────────────────────

test('token overhead: combined added chars for a 40-turn projection is < 1% of the projection\'s chars', async () => {
  const rows = [];
  const baseTime = Date.parse('2026-08-01T00:00:00.000Z');
  for (let i = 0; i < 20; i += 1) {
    rows.push({
      type: 'user',
      content: `Turn ${i}: please continue the comparison. ${'detail '.repeat(1000)}`,
      timestamp: new Date(baseTime + i * 120000).toISOString(),
    });
    rows.push({
      type: 'assistant',
      content: `Answer ${i}: compared part ${i} with no differences. ${'evidence '.repeat(1200)}`,
      timestamp: new Date(baseTime + i * 120000 + 60000).toISOString(),
    });
  }
  const { dir, filePath } = writeJsonl(rows);
  try {
    const withHeader = buildMemdaLlmContextMessages(filePath, { maxTurns: 40 });
    const withoutHeader = await withEnv({ MEMDA_CONTEXT_PROVENANCE: '0' }, () => buildMemdaLlmContextMessages(filePath, { maxTurns: 40 }));
    const withChars = JSON.stringify(withHeader).length;
    const withoutChars = JSON.stringify(withoutHeader).length;
    const added = withChars - withoutChars;
    assert.ok(added > 0, 'sanity: the flag must actually add characters');
    const ratio = added / withoutChars;
    assert.ok(ratio < 0.01, `added-char ratio ${ratio.toFixed(4)} must be < 1% of the unflagged projection's chars`);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ─── Flag off => no markers anywhere (b + c; a keeps its own pre-existing flag) ──

test('flag off (MEMDA_CONTEXT_PROVENANCE=0): buildMemdaLlmContextMessages carries no PRIOR_ANSWER_HEADER', async () => {
  const { dir, filePath } = writeJsonl([
    { type: 'user', content: 'compare both inventories', timestamp: fixtureStamp(0) },
    { type: 'assistant', content: 'Both inventories were walked end to end.', timestamp: fixtureStamp(1) },
  ]);
  try {
    const flagOff = await withEnv({ MEMDA_CONTEXT_PROVENANCE: '0' }, () => buildMemdaLlmContextMessages(filePath));
    const assistantOff = flagOff.find((m) => m.role === 'assistant');
    assert.ok(!assistantOff.content.startsWith(PRIOR_ANSWER_HEADER));
    assert.equal(assistantOff.content, 'Both inventories were walked end to end.', 'flag off must be byte-identical to the pre-provenance shape');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('flag off (MEMDA_CONTEXT_PROVENANCE=0): compaction replacement uses the legacy unprefixed shape, byte-identical to the pre-provenance shape', async () => {
  await withEnv({ MEMDA_CONTEXT_PROVENANCE: '0' }, async () => {
    const { summaryMessage } = await compactOnce();
    assert.ok(summaryMessage.content.startsWith(SUMMARY_PROVENANCE_PREFIX_LEGACY));
    assert.ok(!summaryMessage.content.startsWith(SUMMARY_PROVENANCE_PREFIX));
  });
});
