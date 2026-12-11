'use strict';

// The resume interstitial can only
// name what it's loading (size + history mode) if the server actually puts historyMode on the
// wire. This covers the two real server.js functions that make that true:
//   - _resumeHistoryFields: published, identity-qualified metadata only.
//   - _resumeWireProgressFields: the per-broadcast wire projection consumed by the client as
//     s.resume.historyMode (public/index.html's _resumeHistoryModeLabel).
//
// Matches this repo's established pattern (tests/resume-span-coverage.test.js): extract the
// real function bodies via anchors and eval them into a sandboxed module with minimal stubs,
// rather than re-implementing or requiring server.js directly (which has process-level
// side effects on require).

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const src = require('./helpers/source-slice').readLogicalSource('packages/ctm/server.js');

function slice(startAnchor, endAnchor) {
  const start = src.indexOf(startAnchor);
  assert.ok(start >= 0, `anchor not found: ${startAnchor}`);
  const end = src.indexOf(endAnchor, start);
  assert.ok(end > start, `end anchor not found after start: ${endAnchor}`);
  return src.slice(start, end);
}

function buildSandbox({ readCodexRolloutMetadata } = {}) {
  const historyFieldsBody = slice(
    'function _resumeHistoryFields(session) {',
    '\nfunction _logResumeOutcome',
  );
  const wireFieldsBody = slice(
    'function _resumeWireProgressFields(session) {',
    '\nfunction _publishResumeLifecycle',
  );
  const sandbox = {
    readCodexRolloutMetadata: readCodexRolloutMetadata || (() => null),
    // _matchingPublishedCodexRollout moved to lib/codex-rollout-history.js, so the
    // extracted server.js slices now reach it through the module object.
    codexRolloutHistory: {
      _matchingPublishedCodexRollout: (session) => {
        const cache = session?._codexRolloutPathCache;
        const agentId = session?._claudeSessionId || session?._providerResumeId || session?.id;
        const alias = session?._providerResumeId && session._providerResumeId !== agentId ? session._providerResumeId : '';
        return cache && cache.threadId === agentId && (cache.providerResumeId === undefined || cache.providerResumeId === alias) ? cache : null;
      },
    },
    _resumeViewportFrozenMs: () => 0,
    module: { exports: {} },
  };
  vm.createContext(sandbox);
  vm.runInContext(
    `${historyFieldsBody}\n${wireFieldsBody}\n`
    + 'module.exports = { _resumeHistoryFields, _resumeWireProgressFields };',
    sandbox,
  );
  return sandbox.module.exports;
}

test('_resumeHistoryFields: non-codex sessions never read disk, report "unknown"', () => {
  let reads = 0;
  const { _resumeHistoryFields } = buildSandbox({
    readCodexRolloutMetadata: () => { reads += 1; return { history_mode: 'legacy' }; },
  });
  const result = _resumeHistoryFields({ _resumeAgentType: 'claude', _resumeTranscriptPath: '/x' });
  assert.deepEqual(JSON.parse(JSON.stringify(result)), { historyMode: 'unknown', rolloutTurns: -1 });
  assert.equal(reads, 0, 'must not touch disk for a non-codex session');
});

test('_resumeHistoryFields: codex session with no transcript path yet reports "unknown"', () => {
  const { _resumeHistoryFields } = buildSandbox();
  const result = _resumeHistoryFields({ _resumeAgentType: 'codex', _resumeTranscriptPath: '' });
  assert.deepEqual(JSON.parse(JSON.stringify(result)), { historyMode: 'unknown', rolloutTurns: -1 });
});

test('_resumeHistoryFields: codex session consumes published metadata without reading the rollout', () => {
  let reads = 0;
  const { _resumeHistoryFields } = buildSandbox({
    readCodexRolloutMetadata: () => { reads += 1; return { history_mode: 'legacy' }; },
  });
  const legacy = _resumeHistoryFields({ id: 'session', _claudeSessionId: 'thread', _resumeAgentType: 'codex', _resumeTranscriptPath: '/rollout.jsonl',
    _codexRolloutPathCache: { threadId: 'thread', providerResumeId: '', path: '/rollout.jsonl', metadataPresent: true, historyMode: 'legacy' } });
  assert.deepEqual(JSON.parse(JSON.stringify(legacy)), { historyMode: 'legacy', rolloutTurns: -1 });
  assert.equal(reads, 0);
});

test('_resumeHistoryFields: paginated is passed through; any other/missing value defaults to legacy', () => {
  const { _resumeHistoryFields } = buildSandbox({
    readCodexRolloutMetadata: () => ({ history_mode: 'paginated' }),
  });
  const paginated = _resumeHistoryFields({ _claudeSessionId: 'thread', _resumeAgentType: 'codex', _resumeTranscriptPath: '/r.jsonl',
    _codexRolloutPathCache: { threadId: 'thread', providerResumeId: '', path: '/r.jsonl', metadataPresent: true, historyMode: 'paginated' } });
  assert.deepEqual(JSON.parse(JSON.stringify(paginated)), { historyMode: 'paginated', rolloutTurns: -1 });

  const { _resumeHistoryFields: withMissingKey } = buildSandbox({
    // codex's own serde default (protocol::ThreadHistoryMode) — absent key means legacy.
    readCodexRolloutMetadata: () => ({ history_mode: '' }),
  });
  const legacyDefault = withMissingKey({ _claudeSessionId: 'thread', _resumeAgentType: 'codex', _resumeTranscriptPath: '/r.jsonl',
    _codexRolloutPathCache: { threadId: 'thread', providerResumeId: '', path: '/r.jsonl', metadataPresent: true, historyMode: '' } });
  assert.deepEqual(JSON.parse(JSON.stringify(legacyDefault)), { historyMode: 'legacy', rolloutTurns: -1 });
});

test('_resumeHistoryFields: absent metadata, changed path/agent/alias or no publication remains unknown even if disk has metadata', () => {
  let reads = 0;
  const { _resumeHistoryFields } = buildSandbox({ readCodexRolloutMetadata: () => { reads += 1; return { history_mode: 'paginated' }; } });
  const base = { id: 'session', _claudeSessionId: 'thread', _providerResumeId: 'alias', _resumeAgentType: 'codex', _resumeTranscriptPath: '/r.jsonl' };
  for (const cache of [undefined, { threadId: 'thread', providerResumeId: 'alias', path: '/r.jsonl', metadataPresent: false },
    { threadId: 'old', providerResumeId: 'alias', path: '/r.jsonl', metadataPresent: true },
    { threadId: 'thread', providerResumeId: 'old-alias', path: '/r.jsonl', metadataPresent: true },
    { threadId: 'thread', providerResumeId: 'alias', path: '/old.jsonl', metadataPresent: true }]) {
    const value = _resumeHistoryFields({ ...base, _codexRolloutPathCache: cache });
    assert.deepEqual(JSON.parse(JSON.stringify(value)), { historyMode: 'unknown', rolloutTurns: -1 });
  }
  assert.equal(reads, 0);
});

test('_resumeHistoryFields: rolloutTurns is ALWAYS -1 — no cheap full-file count is invented', () => {
  const { _resumeHistoryFields } = buildSandbox({
    readCodexRolloutMetadata: () => ({ history_mode: 'legacy', line_count: 57706 }),
  });
  const result = _resumeHistoryFields({ _resumeAgentType: 'codex', _resumeTranscriptPath: '/r.jsonl' });
  assert.equal(result.rolloutTurns, -1);
});

test('_resumeHistoryFields: a metadata-read exception is treated as unknown, not thrown', () => {
  const { _resumeHistoryFields } = buildSandbox({
    readCodexRolloutMetadata: () => { throw new Error('boom'); },
  });
  const result = _resumeHistoryFields({ _resumeAgentType: 'codex', _resumeTranscriptPath: '/r.jsonl' });
  assert.deepEqual(JSON.parse(JSON.stringify(result)), { historyMode: 'unknown', rolloutTurns: -1 });
});

test('_resumeWireProgressFields: carries historyMode onto the per-broadcast wire projection', () => {
  const { _resumeWireProgressFields } = buildSandbox({
    readCodexRolloutMetadata: () => ({ history_mode: 'legacy' }),
  });
  const fields = _resumeWireProgressFields({
    _claudeSessionId: 'thread',
    _resumeAgentType: 'codex',
    _resumeTranscriptPath: '/r.jsonl',
    _codexRolloutPathCache: { threadId: 'thread', providerResumeId: '', path: '/r.jsonl', historyMode: 'legacy', metadataPresent: true },
    _launchPlanGeneration: 1,
  });
  assert.equal(fields.historyMode, 'legacy');
});

test('_resumeWireProgressFields: a session with no resume state yet still yields "unknown", never throws', () => {
  const { _resumeWireProgressFields } = buildSandbox();
  const fields = _resumeWireProgressFields({});
  assert.equal(fields.historyMode, 'unknown');
});
