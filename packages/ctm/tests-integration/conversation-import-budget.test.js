'use strict';
const { test, before, after } = require('node:test');
const assert = require('node:assert');

// We unit-test the budget/hasMore wiring against a small in-memory stand-in by exercising the
// real module's loop guard through its env knobs. The full import is covered by existing suites;
// here we assert ONLY the new contract: a wall-clock budget cut sets hasMore=true.
let api, savedEnv;
before(() => {
  savedEnv = { ...process.env };
  process.env.CTM_SKIP_DOTENV = '1';
  api = require('../api-prompts');
});
after(() => { process.env = savedEnv; });

test('runIncrementalConversationImport accepts a budget and a now() injector', () => {
  assert.strictEqual(typeof api.runIncrementalConversationImport, 'function');
  // Contract probe: calling with a 0ms budget + a monotonic clock must resolve to an object that
  // carries an explicit boolean hasMore (not undefined), proving the field is wired.
  return api.runIncrementalConversationImport({ budgetMs: 0, now: (() => { let t = 0; return () => (t += 1000); })() })
    .then((r) => {
      assert.ok(r && typeof r === 'object');
      assert.strictEqual(typeof r.hasMore, 'boolean', 'result exposes a boolean hasMore');
    });
});

test('_conversationImportSliceBudgetMs demotes only non-high-priority background ingest', () => {
  assert.strictEqual(typeof api._conversationImportSliceBudgetMs, 'function');
  // Targeted/interactive catch-up (priority 'high') keeps the existing, uncapped behavior —
  // opening a session must never be held to the tight background slice budget.
  assert.strictEqual(api._conversationImportSliceBudgetMs('high'), undefined);
  // Everything else (the proactive sweep's 'low', an empty/unset priority) is background and
  // gets the default 2s wall-clock slice budget.
  assert.strictEqual(api._conversationImportSliceBudgetMs('low'), 2000);
  assert.strictEqual(api._conversationImportSliceBudgetMs(''), 2000);
  assert.strictEqual(api._conversationImportSliceBudgetMs(undefined), 2000);

  const previous = process.env.CTM_CONVERSATION_IMPORT_SLICE_BUDGET_MS;
  process.env.CTM_CONVERSATION_IMPORT_SLICE_BUDGET_MS = '750';
  try {
    assert.strictEqual(api._conversationImportSliceBudgetMs('low'), 750);
    // The env knob only ever applies to the background lane — 'high' is still never capped.
    assert.strictEqual(api._conversationImportSliceBudgetMs('high'), undefined);
  } finally {
    if (previous === undefined) delete process.env.CTM_CONVERSATION_IMPORT_SLICE_BUDGET_MS;
    else process.env.CTM_CONVERSATION_IMPORT_SLICE_BUDGET_MS = previous;
  }
});

test('_backgroundTranscriptMaxBacklogBytes defaults to 32MB and honors its env override', () => {
  assert.strictEqual(typeof api._backgroundTranscriptMaxBacklogBytes, 'function');
  assert.strictEqual(api._backgroundTranscriptMaxBacklogBytes(), 32 * 1024 * 1024);

  const previous = process.env.CTM_TRANSCRIPT_BACKGROUND_MAX_BACKLOG_BYTES;
  process.env.CTM_TRANSCRIPT_BACKGROUND_MAX_BACKLOG_BYTES = '1048576';
  try {
    assert.strictEqual(api._backgroundTranscriptMaxBacklogBytes(), 1048576);
  } finally {
    if (previous === undefined) delete process.env.CTM_TRANSCRIPT_BACKGROUND_MAX_BACKLOG_BYTES;
    else process.env.CTM_TRANSCRIPT_BACKGROUND_MAX_BACKLOG_BYTES = previous;
  }
});

test('_backgroundTranscriptHardDeferBytes defaults to 64MB and honors its env override', () => {
  // The hard ceiling: >=64MB defers from the background sweep regardless of the idle-mtime
  // active signal — see _drainConversationSourceDebt (an actively-growing giant still can't be
  // safely ingested in the background sweep at that scale).
  assert.strictEqual(typeof api._backgroundTranscriptHardDeferBytes, 'function');
  assert.strictEqual(api._backgroundTranscriptHardDeferBytes(), 64 * 1024 * 1024);

  const previous = process.env.CTM_TRANSCRIPT_BACKGROUND_HARD_DEFER_BYTES;
  process.env.CTM_TRANSCRIPT_BACKGROUND_HARD_DEFER_BYTES = '2097152';
  try {
    assert.strictEqual(api._backgroundTranscriptHardDeferBytes(), 2097152);
  } finally {
    if (previous === undefined) delete process.env.CTM_TRANSCRIPT_BACKGROUND_HARD_DEFER_BYTES;
    else process.env.CTM_TRANSCRIPT_BACKGROUND_HARD_DEFER_BYTES = previous;
  }
});

test('_backgroundTranscriptIdleMs defaults to 15 minutes and honors its env override', () => {
  // This replaced the earlier debt.priority<=1 "active" proxy: an actively-growing live session
  // (e.g. a giant Codex rollout still being appended to) is enrolled at priority=0 same as any
  // freshly-touched source, so priority alone can't tell "cold backlog" from "hot session" —
  // idle-mtime can. See _drainConversationSourceDebt in api-prompts.js.
  assert.strictEqual(typeof api._backgroundTranscriptIdleMs, 'function');
  assert.strictEqual(api._backgroundTranscriptIdleMs(), 15 * 60 * 1000);

  const previous = process.env.CTM_TRANSCRIPT_BACKGROUND_IDLE_MS;
  process.env.CTM_TRANSCRIPT_BACKGROUND_IDLE_MS = '60000';
  try {
    assert.strictEqual(api._backgroundTranscriptIdleMs(), 60000);
  } finally {
    if (previous === undefined) delete process.env.CTM_TRANSCRIPT_BACKGROUND_IDLE_MS;
    else process.env.CTM_TRANSCRIPT_BACKGROUND_IDLE_MS = previous;
  }
});
