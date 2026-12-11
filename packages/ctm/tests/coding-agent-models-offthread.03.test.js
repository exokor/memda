'use strict';
// Phase 1b: syncCodingSessionModelsOffThread moves the fs/DB-heavy model/title resolution
// (claude JSONL scan + Codex state-DB reads) onto the read-pool worker, keeping only the small
// DECIDE/APPLY work on the main loop. These tests pin the routing contract that makes that safe:
//  - the legacy no-owner path does not dispatch Gemini argv to the provider-file reader;
//  - claude/codex/opencode descriptors ARE sent to the worker with the right fields
//    (opencode reads OpenCode's own SQLite store off-thread, keyed by working directory);
//  - a null worker result (pool down) SKIPS the tick instead of throwing or mutating wrongly;
//  - worker results are applied back to the in-memory session.

const { test, describe, before, after } = require('node:test');
const assert = require('node:assert');
const Database = require('better-sqlite3');
const { createCodingAgentModelSync, resolveModelToRegistry } = require('../lib/coding-agent-models');
const rowCursorRegistry = require('../lib/row-cursor-registry');
function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((onResolve, onReject) => {
    resolve = onResolve;
    reject = onReject;
  });
  return { promise, resolve, reject };
}
function makeDeps(overrides = {}) {
  const broadcasts = [];
  const titleWrites = [];
  const modelWrites = [];
  const dbModule = {
    getSessionTitleNew: () => null,
    setSessionTitleNew: (id, title, userRenamed) => titleWrites.push({ id, title, userRenamed }),
    updateCodingSessionModel: (...args) => modelWrites.push(args),
    getSessionIdentity: () => null,
    ...overrides.dbModule,
  };
  const sessions = overrides.sessions || new Map();
  const persistCalls = [];
  const defaultPersistModelSelections = async (intents, metadata = {}) => {
    persistCalls.push(intents);
    for (const intent of intents) {
      if (intent.modelId) {
        modelWrites.push([
          intent.id,
          intent.modelProvider || '',
          intent.modelId,
          intent.agentSessionId || '',
        ]);
      }
      if (intent.title) titleWrites.push({ id: intent.id, title: intent.title, userRenamed: false });
    }
    return {
      entries: intents.map((intent) => ({
        id: intent.id,
        generation: intent.generation,
        capturedSignature: intent.capturedSignature,
        modelPersisted: !!intent.modelId,
        titleApplied: !!intent.title,
        title: intent.title || '',
        titleSynced: intent.agentType === 'codex',
      })),
      generation: metadata.generation,
    };
  };
  const persistModelSelections = overrides.disablePersistModelSelections
    ? undefined
    : (overrides.persistModelSelections || defaultPersistModelSelections);
  return {
    broadcasts,
    titleWrites,
    modelWrites,
    persistCalls,
    sessions,
    factoryArgs: {
      sessions,
      dbModule,
      broadcastSessionList: () => broadcasts.push(Date.now()),
      resolveClaudeJsonlPath: () => '/fake/path.jsonl',
      resolveAgentModelsOffThread: overrides.resolveAgentModelsOffThread,
      persistModelSelections,
      modelSyncYield: overrides.modelSyncYield,
      modelSyncNow: overrides.modelSyncNow,
      reportModelSyncDiagnostic: overrides.reportModelSyncDiagnostic,
    },
  };
}
test('worker opencode model result is applied to the session', async () => {
  const sessions = new Map([
    ['o1', { id: 'o1', cmd: 'opencode', cwd: '/work/wt', model_id: 'zai/glm-5.2', model_provider: 'zai' }],
  ]);
  const { factoryArgs } = makeDeps({
    sessions,
    // Worker resolved the live model from OpenCode's store: the user switched to Kimi.
    resolveAgentModelsOffThread: async () => [{ id: 'o1', modelName: 'kimi-k2.7-code-highspeed' }],
  });
  const { syncCodingSessionModelsOffThread } = createCodingAgentModelSync(factoryArgs);
  await syncCodingSessionModelsOffThread();

  assert.equal(sessions.get('o1').model_id, 'kimi-k2.7-code-highspeed', 'live model overrides launch default');
  assert.equal(sessions.get('o1').model_provider, 'moonshot', 'provider inferred from model id');
});
test('null worker result (pool down) skips the tick without throwing or mutating models', async () => {
  const sessions = new Map([
    ['c1', { id: 'c1', cmd: 'claude', _claudeSessionId: 'agent-c1', model_id: 'pre-existing' }],
  ]);
  const { factoryArgs } = makeDeps({
    sessions,
    resolveAgentModelsOffThread: async () => null, // simulate pool unavailable/timeout
  });
  const { syncCodingSessionModelsOffThread } = createCodingAgentModelSync(factoryArgs);
  await assert.doesNotReject(() => syncCodingSessionModelsOffThread());
  assert.equal(sessions.get('c1').model_id, 'pre-existing', 'model not clobbered when pool is down');
});
test('worker model results are applied to the in-memory session', async () => {
  // Pick a real model name that resolves through the registry so the apply path is exercised.
  const probe = resolveModelToRegistry('claude-opus-4-8') || resolveModelToRegistry('gpt-5.5');
  assert.ok(probe && probe.model_id, 'sanity: a known model resolves to the registry');
  const modelName = probe.model_id;

  const sessions = new Map([
    ['c1', { id: 'c1', cmd: 'claude', _claudeSessionId: 'agent-c1', model_id: null }],
  ]);
  const { factoryArgs, broadcasts } = makeDeps({
    sessions,
    resolveAgentModelsOffThread: async () => [{ id: 'c1', modelName }],
  });
  const { syncCodingSessionModelsOffThread } = createCodingAgentModelSync(factoryArgs);
  await syncCodingSessionModelsOffThread();

  assert.equal(sessions.get('c1').model_id, probe.model_id, 'model_id applied from worker result');
  assert.equal(sessions.get('c1').model_provider, probe.model_provider, 'model_provider applied');
  assert.ok(broadcasts.length >= 1, 'a change triggers a broadcast');
});
// A row whose persisted
// stamp disagrees with the resolver on the first generation after boot is REPAIRED by the normal
// sync loop, and the census says how many — proof the poisoned rows need no hand-written SQL.
test('the first generation after boot logs the stale-model repair census', async () => {
  const sessions = new Map([
    // A poisoned row: a fable stamp on a session the transcript says is on opus, exactly like
    // any other stale stamp. The second session already agrees and must NOT be counted.
    // Only a stamp still carrying the pre-apply 'db:restore' provenance counts as a repair.
    ['poisoned', { id: 'poisoned', cmd: 'claude', _claudeSessionId: 'agent-poisoned', model_id: 'claude-fable-5-1', model_provider: 'anthropic', model_source: 'db:restore' }],
    ['clean', { id: 'clean', cmd: 'claude', _claudeSessionId: 'agent-clean', model_id: 'claude-sonnet-5', model_provider: 'anthropic', model_source: 'db:restore' }],
    // A live-sourced session the user just /model-switched mid-session: a legitimate change,
    // NOT a repair of a row the retired settings.json heuristic poisoned.
    ['switched', { id: 'switched', cmd: 'claude', _claudeSessionId: 'agent-switched', model_id: 'claude-sonnet-5', model_provider: 'anthropic', model_source: 'hook:PostModelSwitch' }],
  ]);
  const { factoryArgs } = makeDeps({
    sessions,
    resolveAgentModelsOffThread: async () => [
      { id: 'poisoned', modelName: 'claude-opus-5' },
      { id: 'clean', modelName: 'claude-sonnet-5' },
      { id: 'switched', modelName: 'claude-opus-5' },
    ],
  });
  const { syncCodingSessionModelsOffThread } = createCodingAgentModelSync(factoryArgs);
  const lines = [];
  const realLog = console.log;
  console.log = (...args) => { lines.push(args.join(' ')); };
  try {
    await syncCodingSessionModelsOffThread();
  } finally {
    console.log = realLog;
  }

  assert.deepEqual(
    lines.filter((line) => line.includes('[model-sync] repaired')),
    ['[model-sync] repaired 1 stale model stamps'],
    'exactly the disagreeing db:restore row is counted, and the census prints once',
  );
  assert.equal(sessions.get('poisoned').model_id, 'claude-opus-5', 'the poisoned stamp is rewritten');
  assert.equal(sessions.get('switched').model_id, 'claude-opus-5', 'the live-sourced switch still applies');
});
// The latch must fire on the first generation that RESOLVED a Claude session, and print
// even when N is 0 — a census that prints 0 is evidence; one that never prints is not.
test('the repair census prints "repaired 0" when nothing needed repairing', async () => {
  const sessions = new Map([
    ['live', { id: 'live', cmd: 'claude', _claudeSessionId: 'agent-live', model_id: 'claude-sonnet-5', model_provider: 'anthropic', model_source: 'transcript:identity' }],
  ]);
  const { factoryArgs } = makeDeps({
    sessions,
    // A model change on a live-sourced row: an intent IS produced, but it is not a repair.
    resolveAgentModelsOffThread: async () => [{ id: 'live', modelName: 'claude-opus-5' }],
  });
  const { syncCodingSessionModelsOffThread } = createCodingAgentModelSync(factoryArgs);
  const lines = [];
  const realLog = console.log;
  console.log = (...args) => { lines.push(args.join(' ')); };
  try {
    await syncCodingSessionModelsOffThread();
  } finally {
    console.log = realLog;
  }
  assert.deepEqual(
    lines.filter((line) => line.includes('[model-sync] repaired')),
    ['[model-sync] repaired 0 stale model stamps'],
  );
});
test('worker model changes are persisted for restart restore', async () => {
  const sessions = new Map([
    ['x1', {
      id: 'x1',
      cmd: 'codex',
      _claudeSessionId: 'thread-x1',
      model_id: 'gpt-5.3-codex',
      model_provider: 'openai',
    }],
  ]);
  const { factoryArgs, modelWrites } = makeDeps({
    sessions,
    resolveAgentModelsOffThread: async () => [{ id: 'x1', modelName: 'gpt-5.5' }],
  });
  const { syncCodingSessionModelsOffThread } = createCodingAgentModelSync(factoryArgs);
  await syncCodingSessionModelsOffThread();

  assert.equal(sessions.get('x1').model_id, 'gpt-5.5');
  assert.deepEqual(modelWrites, [['x1', 'openai', 'gpt-5.5', 'thread-x1']]);
});
// Codex model chip (host-handoff restore): a Codex session with NO known thread id must
// resolve to a NULL model, never the newest thread's model. The pre-fix worker fell back to
// the newest-thread model ("SELECT model FROM threads ORDER BY created_at DESC LIMIT 1") —
// the model of whatever Codex thread was created LAST on the machine (a background subagent),
// persisted onto this session's chip. With the fallback deleted, a null worker result is
// "no change": the session keeps its last-known model and no write is issued.
test('a codex session with no known thread id resolves to null and keeps its model (no newest-thread fallback)', async () => {
  const sessions = new Map([
    ['x1', {
      id: 'x1',
      cmd: 'codex',
      model_id: 'gpt-6.1-sol',
      model_provider: 'openai',
    }],
  ]);
  let capturedItems = null;
  const { factoryArgs, modelWrites } = makeDeps({
    sessions,
    // The worker has no thread to read: codexThreadId is null, so modelName is null.
    resolveAgentModelsOffThread: async (items) => {
      capturedItems = items;
      return [{ id: 'x1', modelName: null }];
    },
  });
  const { syncCodingSessionModelsOffThread } = createCodingAgentModelSync(factoryArgs);
  await syncCodingSessionModelsOffThread();

  assert.equal(capturedItems.length, 1, 'the codex session is sent to the worker');
  assert.equal(capturedItems[0].codexThreadId, '', 'a session with no provider thread id carries no fallback thread');
  assert.equal(sessions.get('x1').model_id, 'gpt-6.1-sol', 'a null worker result is "no change" — the chip keeps its last-known model');
  assert.equal(sessions.get('x1').model_provider, 'openai');
  assert.deepEqual(modelWrites, [], 'no model write is issued for a null resolution');
});
test('missing off-thread resolver defers a nonempty tick without calling main-thread DB APIs', async () => {
  const diagnostics = [];
  const sessions = new Map([
    ['c1', { id: 'c1', cmd: 'claude', _claudeSessionId: 'agent-c1', model_id: 'existing' }],
  ]);
  const { factoryArgs } = makeDeps({
    sessions,
    resolveAgentModelsOffThread: undefined,
    reportModelSyncDiagnostic: (diagnostic) => diagnostics.push(diagnostic),
    dbModule: {
      getSessionTitleNew: () => { throw new Error('main title read forbidden'); },
      getSessionTitlesByIds: () => { throw new Error('main title batch forbidden'); },
      updateCodingSessionModel: () => { throw new Error('main model write forbidden'); },
      setSessionTitleNew: () => { throw new Error('main title write forbidden'); },
    },
  });
  const { syncCodingSessionModelsOffThread } = createCodingAgentModelSync(factoryArgs);
  await assert.doesNotReject(() => syncCodingSessionModelsOffThread());
  assert.equal(sessions.get('c1').model_id, 'existing');
  assert.equal(diagnostics.at(-1)?.reason, 'resolver-unavailable');
});
test('missing db-owner defers persistence without calling main-thread DB APIs', async () => {
  const diagnostics = [];
  const sessions = new Map([
    ['c1', { id: 'c1', cmd: 'claude', _claudeSessionId: 'agent-c1', model_id: 'existing' }],
  ]);
  const { factoryArgs } = makeDeps({
    sessions,
    disablePersistModelSelections: true,
    reportModelSyncDiagnostic: (diagnostic) => diagnostics.push(diagnostic),
    dbModule: {
      getDbPath: () => '',
      getSessionTitleNew: () => { throw new Error('main title read forbidden'); },
      getSessionTitlesByIds: () => { throw new Error('main title batch forbidden'); },
      updateCodingSessionModel: () => { throw new Error('main model write forbidden'); },
      setSessionTitleNew: () => { throw new Error('main title write forbidden'); },
    },
    resolveAgentModelsOffThread: async () => [{ id: 'c1', modelName: 'claude-opus-4-8' }],
  });
  const { syncCodingSessionModelsOffThread } = createCodingAgentModelSync(factoryArgs);

  await assert.doesNotReject(() => syncCodingSessionModelsOffThread());

  assert.equal(sessions.get('c1').model_id, 'existing');
  assert.equal(diagnostics.at(-1)?.reason, 'owner-unavailable');
});
test('degraded db-owner skip defers without an immediate retry loop', async () => {
  let ownerCalls = 0;
  const diagnostics = [];
  const sessions = new Map([
    ['c1', { id: 'c1', cmd: 'claude', _claudeSessionId: 'agent-c1', model_id: 'existing' }],
  ]);
  const { factoryArgs } = makeDeps({
    sessions,
    reportModelSyncDiagnostic: (diagnostic) => diagnostics.push(diagnostic),
    resolveAgentModelsOffThread: async () => [{ id: 'c1', modelName: 'claude-opus-4-8' }],
    persistModelSelections: async () => {
      ownerCalls += 1;
      if (ownerCalls > 1) throw new Error('immediate retry loop');
      return { skipped: 'degraded' };
    },
  });
  const { syncCodingSessionModelsOffThread } = createCodingAgentModelSync(factoryArgs);

  await syncCodingSessionModelsOffThread();

  assert.equal(ownerCalls, 1);
  assert.equal(sessions.get('c1').model_id, 'existing');
  assert.equal(diagnostics.at(-1)?.reason, 'owner-unavailable');
});
test('unchanged steady-state tick gathers nothing and issues zero main-thread DB statements', async () => {
  let resolves = 0;
  let dbCalls = 0;
  const sessions = new Map([
    ['c1', {
      id: 'c1', cmd: 'claude', _claudeSessionId: 'agent-c1',
      model_id: 'claude-opus-4-8', model_provider: 'anthropic', label: 'Build',
    }],
  ]);
  const { factoryArgs, persistCalls } = makeDeps({
    sessions,
    dbModule: {
      getSessionTitleNew: () => { dbCalls++; return null; },
      getSessionTitlesByIds: () => { dbCalls++; return new Map(); },
      getDb: () => ({ prepare: () => { dbCalls++; throw new Error('main prepare forbidden'); } }),
    },
    resolveAgentModelsOffThread: async (items) => {
      resolves++;
      return items.map((item) => ({ id: item.id, modelName: 'claude-opus-4-8' }));
    },
  });
  const { syncCodingSessionModelsOffThread } = createCodingAgentModelSync(factoryArgs);

  await syncCodingSessionModelsOffThread();
  const callsAfterWarmup = { resolves, persists: persistCalls.length, dbCalls };
  await syncCodingSessionModelsOffThread();

  assert.deepEqual(
    { resolves, persists: persistCalls.length, dbCalls },
    callsAfterWarmup,
    'unchanged tick does not call the resolver, persistence worker, or any main DB API',
  );
});
test('registry transcript mtime invalidates only the changed session signature', async () => {
  let resolves = 0;
  const sessions = new Map([
    ['c1', { id: 'c1', cmd: 'claude', _claudeSessionId: 'agent-c1', model_id: 'claude-opus-4-8' }],
  ]);
  rowCursorRegistry.publish('agent-c1', {
    ctmSessionId: 'c1', jsonlMtimeMs: 100, publishedAt: 100,
  });
  try {
    const { factoryArgs } = makeDeps({
      sessions,
      resolveAgentModelsOffThread: async (items) => {
        resolves++;
        return items.map((item) => ({ id: item.id, modelName: 'claude-opus-4-8' }));
      },
    });
    const { syncCodingSessionModelsOffThread } = createCodingAgentModelSync(factoryArgs);

    await syncCodingSessionModelsOffThread();
    await syncCodingSessionModelsOffThread();
    assert.equal(resolves, 1, 'unchanged registry metadata is skipped');

    rowCursorRegistry.publish('agent-c1', {
      ctmSessionId: 'c1', jsonlMtimeMs: 200, publishedAt: 200,
    });
    await syncCodingSessionModelsOffThread();
    assert.equal(resolves, 2, 'new transcript mtime gathers the changed session');
  } finally {
    rowCursorRegistry.remove('agent-c1');
  }
});
test('OpenCode store revision re-resolves a model switch on the second tick', async () => {
  const seenItems = [];
  let revision = 0;
  const sessions = new Map([
    ['o1', { id: 'o1', cmd: 'opencode', cwd: '/work/wt', model_id: 'zai/glm-5.2' }],
  ]);
  const { factoryArgs } = makeDeps({
    sessions,
    resolveAgentModelsOffThread: async (items) => {
      seenItems.push(items.map((item) => ({ ...item })));
      revision += 1;
      return [{
        id: 'o1',
        modelName: revision === 1 ? 'zai/glm-5.2' : 'kimi-k2.7-code-highspeed',
        sourceRevision: `opencode-rev-${revision}`,
      }];
    },
  });
  const { syncCodingSessionModelsOffThread } = createCodingAgentModelSync(factoryArgs);

  await syncCodingSessionModelsOffThread();
  await syncCodingSessionModelsOffThread();

  assert.equal(seenItems.length, 2, 'OpenCode store is probed again off-main');
  assert.equal(seenItems[1][0].knownSourceRevision, 'opencode-rev-1');
  assert.equal(sessions.get('o1').model_id, 'kimi-k2.7-code-highspeed');
});
test('transcript change during resolver await drops the stale result and reruns', async () => {
  const firstResolve = deferred();
  const persistedModels = [];
  let resolverCalls = 0;
  const sessions = new Map([
    ['c1', { id: 'c1', cmd: 'claude', _claudeSessionId: 'agent-c1', model_id: 'existing' }],
  ]);
  rowCursorRegistry.publish('agent-c1', { ctmSessionId: 'c1', jsonlMtimeMs: 100, publishedAt: 100 });
  try {
    const { factoryArgs } = makeDeps({
      sessions,
      resolveAgentModelsOffThread: async () => {
        resolverCalls += 1;
        if (resolverCalls === 1) return firstResolve.promise;
        return [{ id: 'c1', modelName: 'claude-sonnet-4-6' }];
      },
      persistModelSelections: async (intents, metadata) => {
        persistedModels.push(...intents.map((intent) => intent.modelId));
        return {
          generation: metadata.generation,
          entries: intents.map((intent) => ({
            id: intent.id,
            generation: intent.generation,
            capturedSignature: intent.capturedSignature,
            modelPersisted: true,
          })),
        };
      },
    });
    const { syncCodingSessionModelsOffThread } = createCodingAgentModelSync(factoryArgs);

    const tick = syncCodingSessionModelsOffThread();
    rowCursorRegistry.publish('agent-c1', { ctmSessionId: 'c1', jsonlMtimeMs: 200, publishedAt: 200 });
    firstResolve.resolve([{ id: 'c1', modelName: 'claude-opus-4-8' }]);
    await tick;

    assert.deepEqual(persistedModels, ['claude-sonnet-4-6'], 'stale resolver result never reaches owner');
    assert.equal(sessions.get('c1').model_id, 'claude-sonnet-4-6');
  } finally {
    rowCursorRegistry.remove('agent-c1');
  }
});
test('state change during owner await never applies or caches the stale owner result', async () => {
  const firstOwner = deferred();
  const ownerModels = [];
  let ownerCalls = 0;
  const sessions = new Map([
    ['c1', {
      id: 'c1', cmd: 'claude', _claudeSessionId: 'agent-c1',
      model_id: 'existing', label: 'before',
    }],
  ]);
  const { factoryArgs } = makeDeps({
    sessions,
    resolveAgentModelsOffThread: async () => [{
      id: 'c1',
      modelName: sessions.get('c1').label === 'before' ? 'claude-opus-4-8' : 'claude-sonnet-4-6',
    }],
    persistModelSelections: async (intents, metadata) => {
      ownerCalls += 1;
      ownerModels.push(...intents.map((intent) => intent.modelId));
      const result = {
        generation: metadata.generation,
        entries: intents.map((intent) => ({
          id: intent.id,
          generation: intent.generation,
          capturedSignature: intent.capturedSignature,
          modelPersisted: true,
        })),
      };
      if (ownerCalls === 1) return firstOwner.promise.then(() => result);
      return result;
    },
  });
  const { syncCodingSessionModelsOffThread } = createCodingAgentModelSync(factoryArgs);

  const tick = syncCodingSessionModelsOffThread();
  await new Promise((resolve) => setImmediate(resolve));
  sessions.get('c1').label = 'after';
  firstOwner.resolve();
  await tick;

  assert.deepEqual(ownerModels, ['claude-opus-4-8', 'claude-sonnet-4-6']);
  assert.equal(sessions.get('c1').model_id, 'claude-sonnet-4-6', 'only the rerun result is applied');
});
test('overlapping ticks coalesce and cannot apply owner results out of order', async () => {
  const firstResolve = deferred();
  let resolverCalls = 0;
  let activeOwners = 0;
  let maxActiveOwners = 0;
  const applied = [];
  const sessions = new Map([
    ['c1', { id: 'c1', cmd: 'claude', _claudeSessionId: 'agent-c1', model_id: 'existing' }],
  ]);
  const { factoryArgs } = makeDeps({
    sessions,
    resolveAgentModelsOffThread: async () => {
      resolverCalls += 1;
      if (resolverCalls === 1) return firstResolve.promise;
      return [{ id: 'c1', modelName: 'claude-sonnet-4-6' }];
    },
    persistModelSelections: async (intents, metadata) => {
      activeOwners += 1;
      maxActiveOwners = Math.max(maxActiveOwners, activeOwners);
      await Promise.resolve();
      activeOwners -= 1;
      applied.push(...intents.map((intent) => intent.modelId));
      return {
        generation: metadata.generation,
        entries: intents.map((intent) => ({
          id: intent.id,
          generation: intent.generation,
          capturedSignature: intent.capturedSignature,
          modelPersisted: true,
        })),
      };
    },
  });
  const { syncCodingSessionModelsOffThread } = createCodingAgentModelSync(factoryArgs);

  const firstTick = syncCodingSessionModelsOffThread();
  sessions.get('c1').label = 'new state';
  const overlappingTick = syncCodingSessionModelsOffThread();
  assert.equal(resolverCalls, 1, 'overlap does not start a second generation concurrently');
  firstResolve.resolve([{ id: 'c1', modelName: 'claude-opus-4-8' }]);
  await Promise.all([firstTick, overlappingTick]);

  assert.equal(maxActiveOwners, 1);
  assert.deepEqual(applied, ['claude-sonnet-4-6']);
  assert.equal(sessions.get('c1').model_id, 'claude-sonnet-4-6');
});
test('changed sessions persist through one batch and post-await apply performs no SQL', async () => {
  const sessions = new Map([
    ['x1', {
      id: 'x1', cmd: 'codex', _claudeSessionId: 'thread-x1',
      model_id: 'gpt-5.3-codex', model_provider: 'openai', label: 'Codex',
    }],
    ['x2', {
      id: 'x2', cmd: 'codex', _claudeSessionId: 'thread-x2',
      model_id: 'gpt-5.3-codex', model_provider: 'openai', label: 'Codex',
    }],
  ]);
  let persistenceAwaited = false;
  const persistCalls = [];
  const { factoryArgs } = makeDeps({
    sessions,
    dbModule: {
      getSessionTitleNew: () => { throw new Error('main title read forbidden'); },
      getSessionTitlesByIds: () => { throw new Error('main title batch forbidden'); },
      updateCodingSessionModel: () => { throw new Error('main model write forbidden'); },
      setSessionTitleNew: () => { throw new Error('main title write forbidden'); },
    },
    resolveAgentModelsOffThread: async (items) => items.map((item) => ({
      id: item.id,
      modelName: 'gpt-5.5',
      codexTitle: `Title ${item.id}`,
    })),
    persistModelSelections: async (intents, metadata) => {
      persistCalls.push(intents);
      await Promise.resolve();
      persistenceAwaited = true;
      return {
        generation: metadata.generation,
        entries: intents.map((intent) => ({
          id: intent.id,
          generation: intent.generation,
          capturedSignature: intent.capturedSignature,
          modelPersisted: true,
          titleApplied: true,
          title: intent.title,
          titleSynced: true,
        })),
      };
    },
  });
  const { syncCodingSessionModelsOffThread } = createCodingAgentModelSync(factoryArgs);

  await syncCodingSessionModelsOffThread();

  assert.equal(persistCalls.length, 1, 'all writes use one db-owner batch');
  assert.equal(persistCalls[0].length, 2);
  assert.equal(persistenceAwaited, true);
  assert.equal(sessions.get('x1').model_id, 'gpt-5.5');
  assert.equal(sessions.get('x1').label, 'Codex: Title x1');
  assert.equal(sessions.get('x2').label, 'Codex: Title x2');
});
test('exactly eight changed sessions with zero elapsed time do not yield', async () => {
  const sessions = new Map(Array.from({ length: 8 }, (_, index) => {
    const id = `c${index}`;
    return [id, { id, cmd: 'claude', _claudeSessionId: `agent-${id}` }];
  }));
  let yields = 0;
  const { factoryArgs } = makeDeps({
    sessions,
    modelSyncYield: async () => { yields++; },
    modelSyncNow: () => 0,
    resolveAgentModelsOffThread: async (items) => items.map((item) => ({ id: item.id, modelName: 'claude-opus-4-8' })),
  });
  const { syncCodingSessionModelsOffThread } = createCodingAgentModelSync(factoryArgs);

  await syncCodingSessionModelsOffThread();

  assert.equal(yields, 0);
});
test('more than eight changed sessions yield when the eight-millisecond budget expires', async () => {
  const sessions = new Map(Array.from({ length: 9 }, (_, index) => {
    const id = `c${index}`;
    return [id, { id, cmd: 'claude', _claudeSessionId: `agent-${id}` }];
  }));
  let yields = 0;
  let now = 0;
  const { factoryArgs } = makeDeps({
    sessions,
    modelSyncYield: async () => { yields++; },
    modelSyncNow: () => {
      now += 5;
      return now;
    },
    resolveAgentModelsOffThread: async (items) => items.map((item) => ({ id: item.id, modelName: 'claude-opus-4-8' })),
  });
  const { syncCodingSessionModelsOffThread } = createCodingAgentModelSync(factoryArgs);

  await syncCodingSessionModelsOffThread();

  assert.ok(yields >= 1, `expected a gather yield after the time budget, got ${yields}`);
});
describe('anti-wedge signature TTL (CTM_MODEL_SYNC_SIGNATURE_TTL_MS)', () => {
  // The TTL is a module-level const read once from process.env at require time, so it can only be
  // overridden by setting the env var BEFORE a fresh require. Per repo test rules, process.env is
  // set in before()/restored in after() (never at module top level), and the module cache entry is
  // deleted so this describe block's require picks up the override without disturbing the
  // already-imported `createCodingAgentModelSync` used by every other test in this file (which keeps
  // the default 10-minute TTL).
  let libSmallTtl;
  before(() => {
    process.env.CTM_MODEL_SYNC_SIGNATURE_TTL_MS = '20';
    delete require.cache[require.resolve('../lib/coding-agent-models')];
    libSmallTtl = require('../lib/coding-agent-models');
  });
  after(() => {
    delete process.env.CTM_MODEL_SYNC_SIGNATURE_TTL_MS;
    delete require.cache[require.resolve('../lib/coding-agent-models')];
  });

  test('a session with an unchanged signature is re-resolved once the cached signature ages past the TTL', async () => {
    let resolves = 0;
    let clock = 0;
    const sessions = new Map([
      ['c1', { id: 'c1', cmd: 'claude', _claudeSessionId: 'agent-c1' }],
    ]);
    const { factoryArgs } = makeDeps({
      sessions,
      modelSyncNow: () => clock,
      resolveAgentModelsOffThread: async (items) => {
        resolves++;
        return items.map((item) => ({ id: item.id, modelName: 'claude-opus-4-8' }));
      },
    });
    const { syncCodingSessionModelsOffThread } = libSmallTtl.createCodingAgentModelSync(factoryArgs);

    await syncCodingSessionModelsOffThread();
    assert.equal(resolves, 1, 'first tick resolves');

    await syncCodingSessionModelsOffThread();
    assert.equal(resolves, 1, 'unchanged signature within the TTL is skipped');

    clock = 25; // past the 20ms TTL configured for this describe block
    await syncCodingSessionModelsOffThread();
    assert.equal(resolves, 2, 'unchanged signature past the TTL is re-resolved (anti-wedge)');
  });
});
test('worker claude modelTruth is applied to the session and carried into the persist intent', async () => {
  const sessions = new Map([['c1', { id: 'c1', cmd: 'claude', jsonlPath: '/fake/path.jsonl' }]]);
  const observedAtMs = Date.parse('2026-09-16T17:42:33.562Z');
  const lastTurnAtMs = Date.parse('2026-09-16T17:48:55.000Z');
  let capturedItems = null;
  const { factoryArgs, persistCalls } = makeDeps({
    sessions,
    resolveAgentModelsOffThread: async (items) => {
      capturedItems = items;
      return [{
        id: 'c1',
        modelName: 'claude-opus-5',
        modelTruth: {
          selected: 'claude-opus-5[1m]',
          resolved: 'claude-opus-5',
          context1m: true,
          lastTurn: 'claude-opus-5',
          source: 'transcript:identity',
          observedAtMs,
          lastTurnAtMs,
        },
      }];
    },
  });
  const { syncCodingSessionModelsOffThread } = createCodingAgentModelSync(factoryArgs);
  await syncCodingSessionModelsOffThread();

  const claudeItem = capturedItems.find((i) => i.id === 'c1');
  assert.equal('sessionActivityMs' in claudeItem, false, 'no activity-window plumbing survives');
  const session = sessions.get('c1');
  assert.equal(session.model_id, 'claude-opus-5');
  assert.equal(session.model_selected, 'claude-opus-5[1m]');
  assert.equal(session.model_source, 'transcript:identity');
  assert.equal(session.model_observed_at, observedAtMs);
  assert.equal(session.model_last_turn, 'claude-opus-5');
  // The apply pass persists these columns; today the intent must already carry them.
  const intent = persistCalls[0].find((i) => i.id === 'c1');
  assert.equal(intent.modelSelected, 'claude-opus-5[1m]');
  assert.equal(intent.modelSource, 'transcript:identity');
  assert.equal(intent.modelObservedAt, observedAtMs);
  assert.equal(intent.modelLastTurn, 'claude-opus-5');
});
// `Last turn: …` / `as of HH:MM` are provenance the tooltip sells. Comparing only
// selected/source meant a settled session cached as complete forever, so a tick whose ONLY
// change is a newer last turn issued no intent and never advanced the field.
test('a tick whose only change is a newer last turn re-issues an intent and advances model_last_turn', async () => {
  const sessions = new Map([['c1', { id: 'c1', cmd: 'claude', jsonlPath: '/fake/path.jsonl' }]]);
  const observedAtMs = Date.parse('2026-09-16T17:42:33.562Z');
  let lastTurn = 'claude-opus-5';
  let lastTurnAtMs = Date.parse('2026-09-16T17:48:55.000Z');
  let clock = 1_000_000;
  const { factoryArgs, persistCalls } = makeDeps({
    sessions,
    modelSyncNow: () => clock,
    resolveAgentModelsOffThread: async () => [{
      id: 'c1',
      modelName: 'claude-opus-5',
      modelTruth: {
        selected: 'claude-opus-5',
        resolved: 'claude-opus-5',
        context1m: false,
        lastTurn,
        source: 'transcript:identity',
        observedAtMs,
        lastTurnAtMs,
      },
    }],
  });
  const { syncCodingSessionModelsOffThread } = createCodingAgentModelSync(factoryArgs);
  await syncCodingSessionModelsOffThread();
  assert.equal(sessions.get('c1').model_last_turn, 'claude-opus-5', 'tick 1 seeds the last turn');

  // The user /model-switched mid-session: the next assistant turn is served by sonnet while
  // the identity record (and therefore source/observedAt) is unchanged.
  lastTurn = 'claude-sonnet-5';
  lastTurnAtMs = Date.parse('2026-09-16T17:55:10.000Z');
  clock += 11 * 60 * 1000; // past CTM_MODEL_SYNC_SIGNATURE_TTL_MS, so the signature is rechecked
  await syncCodingSessionModelsOffThread();

  assert.equal(sessions.get('c1').model_last_turn, 'claude-sonnet-5', 'the newer last turn is applied');
  assert.equal(persistCalls.length, 2, 'the lastTurn-only change produced a second persist intent');
  assert.equal(persistCalls[1][0].modelLastTurn, 'claude-sonnet-5');
});
// A zero-row DB write (e.g. the row was deleted
// out from under a live session) must not be treated as a persisted model — the apply loop must
// not set session.model_id, and since the context is never cached as "complete", the next tick
// re-resolves and re-issues the intent rather than silently giving up.
test('a zero-row persistModelSelections write (modelPersisted:false) does not apply model_id and reruns next tick', async () => {
  const sessions = new Map([['c1', { id: 'c1', cmd: 'claude', jsonlPath: '/fake/path.jsonl' }]]);
  let resolves = 0;
  const myPersistCalls = [];
  const { factoryArgs } = makeDeps({
    sessions,
    resolveAgentModelsOffThread: async (items) => {
      resolves++;
      return items.map((item) => ({ id: item.id, modelName: 'claude-opus-5' }));
    },
    // Simulate the worker returning changes:0 from db.updateCodingSessionModel — modelPersisted
    // reflects the actual row-change count, not just "an id was sent".
    persistModelSelections: async (intents, metadata) => {
      myPersistCalls.push(intents);
      return {
        generation: metadata.generation,
        entries: intents.map((intent) => ({
          id: intent.id,
          generation: intent.generation,
          capturedSignature: intent.capturedSignature,
          modelPersisted: false,
        })),
      };
    },
  });
  const { syncCodingSessionModelsOffThread } = createCodingAgentModelSync(factoryArgs);

  await syncCodingSessionModelsOffThread();
  assert.equal(sessions.get('c1').model_id, undefined, 'a zero-row write must not apply model_id to the live session');
  assert.equal(myPersistCalls.length, 1);

  await syncCodingSessionModelsOffThread();
  assert.equal(resolves, 2, 'an unpersisted context is never cached as complete, so the next tick re-resolves and re-issues');
});
test('codex intent carries provenance and the thread id (never the Memda chat id); apply sets model_source; the log fires once', async () => {
  const sessions = new Map([
    ['x1', { id: 'x1', cmd: 'codex', agentSessionId: 'memda-chat-id', _providerResumeId: 'resume-thread-1', model_id: null }],
    ['x2', { id: 'x2', cmd: 'codex', agentSessionId: 'memda-chat-2', _claudeSessionId: 'thread-2', _providerResumeId: 'resume-2', model_id: null }],
    ['x3', { id: 'x3', cmd: 'codex', agentSessionId: 'memda-chat-3', model_id: 'gpt-6.1-sol', model_provider: 'openai' }],
  ]);
  const { factoryArgs, persistCalls } = makeDeps({
    sessions,
    resolveAgentModelsOffThread: async (items) => items.map((it) => (it.id === 'x3'
      ? { id: it.id, modelName: null, reason: 'no_thread_id' }
      : { id: it.id, modelName: 'gpt-5.5', modelSource: 'codex:turn-context', modelObservedAt: 1234 })),
  });
  const lines = [];
  const origLog = console.log;
  console.log = (...a) => { lines.push(a.join(' ')); };
  try {
    const { syncCodingSessionModelsOffThread } = createCodingAgentModelSync(factoryArgs);
    await syncCodingSessionModelsOffThread();
    sessions.get('x3').label = 'bump'; // force a second generation to gather again
    await syncCodingSessionModelsOffThread();
  } finally { console.log = origLog; }
  const byId = new Map(persistCalls.flat().map((i) => [i.id, i]));
  assert.equal(byId.get('x1').agentSessionId, 'resume-thread-1', 'falls back to _providerResumeId, never the chat id');
  assert.equal(byId.get('x2').agentSessionId, 'thread-2', '_claudeSessionId wins');
  assert.equal(byId.get('x1').modelSource, 'codex:turn-context');
  assert.equal(byId.get('x1').modelObservedAt, 1234);
  assert.equal(sessions.get('x1').model_source, 'codex:turn-context', 'apply pass exposes provenance on the session');
  assert.equal(sessions.get('x1').model_observed_at, 1234);
  assert.equal(lines.filter((l) => l.includes('[model-sync] codex x3 no thread id; model unknown')).length, 1, 'logs once per session across generations');
});
// A session with a pending lead-model request must be resolved on every pass: its signature may be
// unchanged (and fresh) while the first post-relaunch turn is exactly what the request waits for.
test('mustResolve: a wanted session with an unchanged fresh signature is still resolved; an unwanted one is skipped', async () => {
  const sessions = new Map([
    ['w1', { id: 'w1', cmd: 'claude', _claudeSessionId: 'agent-w1' }],
    ['u1', { id: 'u1', cmd: 'claude', _claudeSessionId: 'agent-u1' }],
  ]);
  const seen = [];
  const wanted = new Set();
  const { factoryArgs } = makeDeps({
    sessions,
    modelSyncNow: () => 0, // frozen clock: the cached signature never ages past the TTL
    resolveAgentModelsOffThread: async (items) => {
      seen.push(items.map((i) => i.id).sort());
      return items.map((item) => ({ id: item.id, modelName: 'claude-opus-4-8' }));
    },
  });
  const { syncCodingSessionModelsOffThread } = createCodingAgentModelSync({ ...factoryArgs, mustResolve: (id) => wanted.has(id) });
  await syncCodingSessionModelsOffThread();
  assert.deepEqual(seen, [['u1', 'w1']], 'first pass resolves everything');
  seen.length = 0;
  await syncCodingSessionModelsOffThread();
  assert.deepEqual(seen, [], 'nothing wanted and nothing changed: every session is skipped');
  wanted.add('w1');
  await syncCodingSessionModelsOffThread();
  assert.deepEqual(seen, [['w1']], 'only the wanted session is resolved again');
});
// An explicit CTM_DB_DOMAIN_SPLIT=0 boot stays at schema 17 and never creates the v49 journal.
// Deferred restore asks this store for a pending transition; an absent journal must read as "none"
// rather than throw (tests-slow/restart-auto-resume legacy mode refused every restore on the throw).
test('getActiveForSession reports no transition when the v49 journal table does not exist', () => {
  const { createLeadModelTransitionStore } = require('../lib/lead-model-transition-store');
  const db = new Database(':memory:');
  try {
    const store = createLeadModelTransitionStore({
      getCoreDb: () => db,
      modelIntentStore: { readOnHandle() {}, commitFromTransitionOnHandle() {} },
    });
    assert.strictEqual(store.getActiveForSession('session-on-a-v17-boot'), null);
  } finally {
    db.close();
  }
});
