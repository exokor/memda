'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const dbModule = require('../db');
const tempDb = require('../tests/helpers/temp-db');
const {
  commitProviderAppend,
  commitProviderSnapshot,
  messagesToDurableItems,
} = require('../lib/conversation-provider-adapters');

function withTempDb(name, fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), name));
  return Promise.resolve().then(async () => {
    tempDb.cloneDb(dir, { name: "task-manager.db", dbModule: dbModule });
    return fn(dbModule, dbModule.getDb());
  }).finally(() => {
    try { dbModule.closeDb({ checkpointMode: 'NONE' }); } catch {}
    fs.rmSync(dir, { recursive: true, force: true });
  });
}

function snapshotOptions(messages) {
  return {
    sourceId: 'memda:session-a',
    provider: 'memda',
    adapterKind: 'structured-projection',
    canonicalSessionId: 'ctm-a',
    logicalSessionKey: 'session-a',
    lineageGroup: 'memda:session-a',
    parserVersion: 1,
    messages,
    observedHwm: { historyRows: messages.length },
    snapshotComplete: true,
    replaceUnownedProjection: true,
    deletionProof: 'complete-snapshot',
    memberId: 'ctm-jsonl',
  };
}

test('durable Memda items retain bounded source identity for exact privacy deletion', () => {
  const items = messagesToDurableItems([
    { role: 'user', provenance: 'human', text: 'private prompt', uuid: 'prompt-secret', eventFamily: 'ctm-jsonl' },
  ], {
    provider: 'memda',
    canonicalSessionId: 'ctm-private',
    memberId: 'ctm-jsonl',
  });
  assert.equal(items.length, 1);
  assert.equal(items[0].sourceEventKey, 'ctm-jsonl:provider:prompt-secret');
  assert.equal(items[0].providerMessageId, 'prompt-secret');
  assert.equal(Object.hasOwn(items[0], 'sourcePayload'), false);
});

test('an unchanged provider snapshot repairs a missing v2 placement', async () => {
  await withTempDb('ctm-provider-snapshot-repair-', async (dbApi, db) => {
    const messages = [
      { role: 'user', provenance: 'human', text: 'question', uuid: 'user-1' },
      { role: 'assistant', text: 'answer', uuid: 'assistant-1', parentUuid: 'user-1' },
    ];
    await commitProviderSnapshot(dbApi, snapshotOptions(messages));
    const missing = db.prepare(
      'SELECT stable_key FROM conversation_item_placement_v2 WHERE session_id=? ORDER BY position_key LIMIT 1'
    ).get('ctm-a');
    db.prepare('DELETE FROM conversation_item_placement_v2 WHERE session_id=? AND stable_key=?')
      .run('ctm-a', missing.stable_key);

    assert.equal(db.prepare(
      'SELECT COUNT(*) AS n FROM conversation_item_placement_v2 WHERE session_id=? AND visible=1'
    ).get('ctm-a').n, 1, 'fixture must simulate a partial v2 projection');

    const repaired = await commitProviderSnapshot(dbApi, snapshotOptions(messages));

    assert.equal(repaired.placementChanges, 1);
    assert.equal(db.prepare(
      'SELECT COUNT(*) AS n FROM conversation_item_placement_v2 WHERE session_id=? AND visible=1'
    ).get('ctm-a').n, 2);
  });
});

test('append budget persists an intra-delta continuation before returning partial', async () => {
  let source = {
    sourceId: 'memda:bounded', provider: 'memda', adapterKind: 'structured-projection',
    canonicalSessionId: 'ctm-bounded', sourceVersion: 0, generation: 1,
    parserVersion: 1, committedHwm: JSON.stringify({ bytes: 10 }),
    continuation: JSON.stringify({ consumedBytes: 10 }),
  };
  const calls = [];
  const fakeDb = {
    async getConversationSource() { return { ...source }; },
    async commitConversationDelta(delta) {
      calls.push(delta);
      await new Promise((resolve) => setTimeout(resolve, 3));
      source = {
        ...source,
        sourceVersion: source.sourceVersion + 1,
        continuation: JSON.stringify(delta.continuation || {}),
        committedHwm: JSON.stringify(delta.committedHwm || {}),
      };
      return { sourceVersion: source.sourceVersion, transactionHoldMs: 3 };
    },
  };
  const mutations = Array.from({ length: 6 }, (_, index) => ({
    op: 'upsert', sourceEventKey: `event-${index}`, role: 'user', text: `row ${index}`,
  }));
  const result = await commitProviderAppend(fakeDb, {
    sourceId: source.sourceId,
    provider: source.provider,
    adapterKind: source.adapterKind,
    canonicalSessionId: source.canonicalSessionId,
    mutations,
    observedHwm: { bytes: 20 },
    continuation: { consumedBytes: 20 },
    partialContinuation: (offset) => ({ consumedBytes: 10, pendingCommit: { mutationOffset: offset } }),
    commitChunkRows: 2,
    commitBudgetMs: 1,
  });

  assert.equal(result.partial, true);
  assert.equal(result.committedMutations, 2);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].continuation.pendingCommit.mutationOffset, 2);
  assert.deepEqual(calls[0].committedHwm, { bytes: 10 },
    'the source byte HWM cannot advance until every mutation in the delta commits');
});

test('an out-of-band append preserves the durable source checkpoint when no replacement is supplied', async () => {
  const checkpoint = {
    version: 1,
    consumedBytes: 1234,
    prefixGuard: 'guard',
    fold: { recentMessages: [] },
  };
  const source = {
    sourceId: 'memda:live-submit', provider: 'memda', adapterKind: 'structured-projection',
    canonicalSessionId: 'ctm-live-submit', sourceVersion: 4, generation: 1,
    parserVersion: 1, committedHwm: JSON.stringify({ bytes: 1234 }),
    continuation: JSON.stringify(checkpoint),
  };
  let committedDelta = null;
  const fakeDb = {
    async getConversationSource() { return { ...source }; },
    async commitConversationDelta(delta) {
      committedDelta = delta;
      return { sourceVersion: source.sourceVersion + 1, rowsInserted: 1, transactionHoldMs: 1 };
    },
  };

  await commitProviderAppend(fakeDb, {
    sourceId: source.sourceId,
    provider: source.provider,
    adapterKind: source.adapterKind,
    canonicalSessionId: source.canonicalSessionId,
    messages: [{ role: 'user', provenance: 'human', text: 'live prompt', uuid: 'live-user-1' }],
    observedHwm: { liveSubmit: '2026-07-18T12:00:00.000Z' },
  });

  assert.deepEqual(committedDelta.continuation, checkpoint);
  assert.equal(committedDelta.continuationPending, false);
});

// The memda structured-projection
// path already holds the parsed prior checkpoint (it needed it to fold the next delta) by the
// time it calls commitProviderAppend, which historically re-parsed `source.continuation` from
// scratch to compute the SAME `priorContinuation` value — a second full JSON.parse of a column
// that can be tens of MB for an un-migrated giant source. `options.priorContinuation` lets a
// caller hand over the already-parsed object so that re-parse is skipped entirely.
test('commitProviderAppend with options.priorContinuation does not re-parse source.continuation', async () => {
  const checkpoint = { version: 1, consumedBytes: 4321, prefixGuard: 'g', fold: { recentMessages: [] } };
  const continuationJson = JSON.stringify(checkpoint);
  const source = {
    sourceId: 'memda:priorcontinuation-skip', provider: 'memda', adapterKind: 'structured-projection',
    canonicalSessionId: 'ctm-priorcontinuation-skip', sourceVersion: 4, generation: 1,
    parserVersion: 1, committedHwm: JSON.stringify({ bytes: 4321 }),
    continuation: continuationJson,
  };
  const fakeDb = {
    async getConversationSource() { return { ...source }; },
    async commitConversationDelta(delta) {
      return { sourceVersion: source.sourceVersion + 1, rowsInserted: 1, transactionHoldMs: 1 };
    },
  };

  const originalParse = JSON.parse;
  const parsedTexts = [];
  JSON.parse = (text, ...rest) => {
    parsedTexts.push(text);
    return originalParse(text, ...rest);
  };
  let committedDelta = null;
  const spyDb = {
    async getConversationSource() { return { ...source }; },
    async commitConversationDelta(delta) {
      committedDelta = delta;
      return { sourceVersion: source.sourceVersion + 1, rowsInserted: 1, transactionHoldMs: 1 };
    },
  };
  try {
    await commitProviderAppend(spyDb, {
      sourceId: source.sourceId,
      provider: source.provider,
      adapterKind: source.adapterKind,
      canonicalSessionId: source.canonicalSessionId,
      messages: [{ role: 'user', provenance: 'human', text: 'live prompt', uuid: 'live-user-1' }],
      observedHwm: { liveSubmit: '2026-07-18T12:00:00.000Z' },
      priorContinuation: checkpoint,
    });
  } finally {
    JSON.parse = originalParse;
  }

  assert.ok(
    !parsedTexts.includes(continuationJson),
    'source.continuation must not be JSON.parse-d when options.priorContinuation is supplied',
  );
  assert.deepEqual(committedDelta.continuation, checkpoint, 'output identical to the re-parse fallback path');
  assert.equal(committedDelta.continuationPending, false);
});

test('commitProviderAppend: options.priorContinuation path produces output identical to the default re-parse path', async () => {
  const checkpoint = { version: 1, consumedBytes: 555, prefixGuard: 'h', fold: { recentMessages: [] } };
  function makeSource() {
    return {
      sourceId: 'memda:priorcontinuation-parity', provider: 'memda', adapterKind: 'structured-projection',
      canonicalSessionId: 'ctm-priorcontinuation-parity', sourceVersion: 7, generation: 1,
      parserVersion: 1, committedHwm: JSON.stringify({ bytes: 555 }),
      continuation: JSON.stringify(checkpoint),
    };
  }
  const messages = [{ role: 'user', provenance: 'human', text: 'same prompt', uuid: 'parity-user-1' }];

  let deltaViaReparse = null;
  const dbReparse = {
    async getConversationSource() { return makeSource(); },
    async commitConversationDelta(delta) { deltaViaReparse = delta; return { sourceVersion: 8, rowsInserted: 1, transactionHoldMs: 1 }; },
  };
  await commitProviderAppend(dbReparse, {
    sourceId: 'memda:priorcontinuation-parity', provider: 'memda', adapterKind: 'structured-projection',
    canonicalSessionId: 'ctm-priorcontinuation-parity', messages,
    observedHwm: { liveSubmit: '2026-07-18T12:00:00.000Z' },
  });

  let deltaViaOption = null;
  const dbOption = {
    async getConversationSource() { return makeSource(); },
    async commitConversationDelta(delta) { deltaViaOption = delta; return { sourceVersion: 8, rowsInserted: 1, transactionHoldMs: 1 }; },
  };
  await commitProviderAppend(dbOption, {
    sourceId: 'memda:priorcontinuation-parity', provider: 'memda', adapterKind: 'structured-projection',
    canonicalSessionId: 'ctm-priorcontinuation-parity', messages,
    observedHwm: { liveSubmit: '2026-07-18T12:00:00.000Z' },
    priorContinuation: checkpoint,
  });

  assert.deepEqual(deltaViaOption.continuation, deltaViaReparse.continuation);
  assert.deepEqual(deltaViaOption.committedHwm, deltaViaReparse.committedHwm);
  assert.equal(deltaViaOption.continuationPending, deltaViaReparse.continuationPending);
});

test('commitProviderAppend without options.priorContinuation still re-parses source.continuation (non-memda callers unaffected)', async () => {
  const checkpoint = { version: 1, consumedBytes: 111, fold: { recentMessages: [] } };
  const continuationJson = JSON.stringify(checkpoint);
  const source = {
    sourceId: 'other:provider', provider: 'codex', adapterKind: 'append-log',
    canonicalSessionId: 'ctm-other', sourceVersion: 1, generation: 1,
    parserVersion: 1, committedHwm: JSON.stringify({ bytes: 111 }),
    continuation: continuationJson,
  };
  const fakeDb = {
    async getConversationSource() { return { ...source }; },
    async commitConversationDelta() { return { sourceVersion: 2, rowsInserted: 1, transactionHoldMs: 1 }; },
  };
  const originalParse = JSON.parse;
  const parsedTexts = [];
  JSON.parse = (text, ...rest) => { parsedTexts.push(text); return originalParse(text, ...rest); };
  try {
    await commitProviderAppend(fakeDb, {
      sourceId: source.sourceId, provider: source.provider, adapterKind: source.adapterKind,
      canonicalSessionId: source.canonicalSessionId,
      messages: [{ role: 'user', provenance: 'human', text: 'other provider prompt', uuid: 'other-user-1' }],
      observedHwm: {},
    });
  } finally {
    JSON.parse = originalParse;
  }
  assert.ok(parsedTexts.includes(continuationJson), 'without the option, source.continuation is still parsed exactly like before');
});

test('v2 authority records committed offset separately from the full observed source size', async () => {
  let batch = null;
  const fakeDb = {
    async commitConversationBatchV2(value) {
      batch = value;
      return {
        result: 'cursor_only', contentChanges: 0, placementChanges: 0,
        cursorChanges: 1, outboxChanges: 0, changedStableKeys: [],
      };
    },
  };

  await commitProviderAppend(fakeDb, {
    storageAuthority: 'v2',
    sourceId: 'memda:large-session',
    provider: 'memda',
    canonicalSessionId: 'large-session',
    parserVersion: 10,
    mutations: [],
    observedHwm: { jsonlBytes: 2_097_152, prefixGuard: 'prefix-v1' },
    observedSourceSize: 71_393_634,
  });

  assert.equal(batch.cursor.byteOffset, 2_097_152);
  assert.equal(batch.cursor.sourceSize, 71_393_634);
});

test('Memda append uses v2 authority whenever the canonical writer is available', async () => {
  let legacyCalls = 0;
  let v2Calls = 0;
  const source = {
    sourceId: 'memda:explicit-authority', provider: 'memda',
    canonicalSessionId: 'ctm-explicit-authority',
  };
  const fakeDb = {
    async commitConversationDelta() {
      legacyCalls += 1;
      return { sourceVersion: 1, rowsInserted: 0, transactionHoldMs: 0 };
    },
    async commitConversationBatchV2() {
      v2Calls += 1;
      return {
        result: 'noop', contentChanges: 0, placementChanges: 0,
        cursorChanges: 0, outboxChanges: 0, changedStableKeys: [],
      };
    },
  };

  await commitProviderAppend(fakeDb, {
    sourceId: source.sourceId,
    provider: 'memda',
    canonicalSessionId: source.canonicalSessionId,
    mutations: [],
    observedHwm: { jsonlBytes: 0 },
  });

  assert.equal(legacyCalls, 0);
  assert.equal(v2Calls, 1);
});

test('non-Memda providers retain the existing implicit v2 adapter behavior', async () => {
  let v2Calls = 0;
  const fakeDb = {
    async commitConversationBatchV2() {
      v2Calls += 1;
      return {
        result: 'noop', contentChanges: 0, placementChanges: 0,
        cursorChanges: 0, outboxChanges: 0, changedStableKeys: [],
      };
    },
  };
  await commitProviderAppend(fakeDb, {
    sourceId: 'codex:unchanged-authority',
    provider: 'codex',
    canonicalSessionId: 'codex-session',
    mutations: [],
  });
  assert.equal(v2Calls, 1);
});
