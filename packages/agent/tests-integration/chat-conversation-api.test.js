'use strict';

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const zlib = require('node:zlib');
const { Readable } = require('node:stream');
const { handleMemdaChatApi } = require('../http/chat-api');

function call(method, path, body, brain, actionMemoryPurge, trainingPurge) {
  return new Promise((resolve) => {
    const req = Readable.from(body ? [Buffer.from(JSON.stringify(body))] : []);
    req.method = method;
    req.headers = { 'content-type': 'application/json' };
    const res = {
      statusCode: 200,
      writeHead(code) { this.statusCode = code; },
      end(chunk) { resolve({ status: this.statusCode, body: chunk ? JSON.parse(String(chunk)) : null }); },
    };
    const handled = handleMemdaChatApi(req, res, new URL(`http://localhost${path}`), {
      brain,
      ensureBrainInit: () => true,
      ...(actionMemoryPurge ? { actionMemoryPurge } : {}),
      ...(trainingPurge ? { trainingPurge } : {}),
    });
    if (!handled) resolve({ status: 404, body: null });
  });
}

test('conversation projection endpoint returns canonical turns', async () => {
  const projection = { session: { id: 's1' }, turns: [{ id: 't1', prompt: 'hello' }] };
  let receivedOptions;
  const brain = { getConversationProjection: (id, options) => (
    receivedOptions = options, id === 's1' ? projection : null
  ) };
  const res = await call('GET', '/api/memda/conversations/s1?include_deleted=1', null, brain);
  assert.equal(res.status, 200);
  assert.deepEqual(res.body.data, projection);
  assert.deepEqual(receivedOptions, { include_deleted: true });
});

test('fork endpoint passes an explicit boundary and replacement prompt', async () => {
  let received;
  const brain = { forkConversationSession: (args) => (received = args, { id: 'child', ...args }) };
  const res = await call('POST', '/api/memda/conversations/s1/fork', {
    through_turn_id: 't2', replacement_prompt: 'edited', replacement_source_message_id: 'edited-user',
    fork_mode: 'conversation_only', materializer: 'ctm',
  }, brain);
  assert.equal(res.body.data.id, 'child');
  assert.deepEqual(received, {
    source_session_id: 's1', through_turn_id: 't2', replacement_prompt: 'edited',
    replacement_source_message_id: 'edited-user', title: undefined,
    fork_mode: 'conversation_only', worktree_path: undefined,
  });
});

test('fork endpoint rejects direct brain-only conversation forks', async () => {
  const brain = { forkConversationSession: () => assert.fail('must not create a brain-only fork') };
  const res = await call('POST', '/api/memda/conversations/s1/fork', {
    through_turn_id: 't2', fork_mode: 'conversation_only',
  }, brain);
  assert.equal(res.status, 400);
  assert.equal(res.body.code, 'not_materializable');
});

test('fork endpoint rejects workspace modes without CTM materialization', async () => {
  const brain = { forkConversationSession: () => assert.fail('must not create a brain-only fork') };
  const res = await call('POST', '/api/memda/conversations/s1/fork', {
    through_turn_id: 't2', fork_mode: 'worktree',
  }, brain);
  assert.equal(res.status, 400);
  assert.equal(res.body.code, 'not_materializable');
});

test('fork endpoint accepts CTM-materialized snapshot and worktree modes', async () => {
  const calls = [];
  const brain = { forkConversationSession: (args) => (calls.push(args), { id: `child-${args.fork_mode}` }) };
  for (const mode of ['snapshot', 'worktree']) {
    const res = await call('POST', '/api/memda/conversations/s1/fork', {
      through_turn_id: 't2', fork_mode: mode, materializer: 'ctm', worktree_path: mode === 'worktree' ? '/tmp/wt' : undefined,
    }, brain);
    assert.equal(res.status, 200);
    assert.equal(res.body.data.id, `child-${mode}`);
  }
  assert.deepEqual(calls.map((entry) => entry.fork_mode), ['snapshot', 'worktree']);
  assert.equal(calls[1].worktree_path, '/tmp/wt');
});

test('orphan diagnostic is read-only and passes known live session ids', async () => {
  let received;
  const brain = { listOrphanConversationSessions: (args) => (received = args, [{ id: 'orphan' }]) };
  const res = await call('GET', '/api/memda/conversations/orphans?live_session_id=live-1&live_session_id=live-2', null, brain);
  assert.equal(res.status, 200);
  assert.deepEqual(res.body.data, [{ id: 'orphan' }]);
  assert.deepEqual(received, { live_session_ids: ['live-1', 'live-2'] });
});

test('legacy item delete and restore endpoints are gone', async () => {
  const calls = [];
  const brain = {
    deleteConversationItem: (args) => (calls.push(['delete', args]), { ok: true }),
    restoreConversationItem: (args) => (calls.push(['restore', args]), { ok: true }),
  };
  const deleted = await call('POST', '/api/memda/conversations/s1/items/delete', { item_type: 'turn', item_id: 't1' }, brain);
  const restored = await call('POST', '/api/memda/conversations/s1/items/restore', { item_type: 'turn', item_id: 't1' }, brain);
  assert.equal(deleted.status, 410);
  assert.equal(restored.status, 410);
  assert.equal(deleted.body.code, 'prompt_delete_contract_replaced');
  assert.deepEqual(calls, []);
});

test('CTM owns Memda purge fence, apply, sanitize, verify, and release commands', async () => {
  const calls = [];
  const brain = {
    fencePromptFamily: (closure, options) => (calls.push(['fence', closure, options]), { generations: { s1: 2 } }),
    purgePromptFamily: (closure, options) => (calls.push(['apply', closure, options]), { purged: 1 }),
    sanitizePromptPurgeStorage: () => (calls.push(['sanitize']), { verified: true }),
    verifyPromptFamilyAbsent: (closure) => (calls.push(['verify', closure]), { absent: true }),
    releasePromptFamilyFence: (closure) => (calls.push(['release', closure]), { released: 1 }),
  };
  const closure = { sessions: ['s1'], generations: { s1: 1 } };
  const actionMemoryPurge = {
    purge: async () => ({ entries: 0 }),
    verify: async () => ({ absent: true, hits: {} }),
    sanitize: async () => ({ verified: true }),
  };
  const trainingPurge = {
    purge: async () => ({ samples: 0 }),
    verify: async () => ({ absent: true, hits: {} }),
  };
  for (const command of ['fence', 'apply', 'sanitize', 'verify', 'release']) {
    const res = await call('POST', `/api/memda/conversations/s1/purge/${command}`, {
      materializer: 'ctm', closure, expected_generations: closure.generations,
    }, brain, actionMemoryPurge, trainingPurge);
    assert.equal(res.status, 200);
  }
  assert.deepEqual(calls.map(([name]) => name), ['fence', 'apply', 'sanitize', 'verify', 'release']);
  const rejected = await call('POST', '/api/memda/conversations/s1/purge/fence', { closure }, brain);
  assert.equal(rejected.status, 400);
  assert.equal(rejected.body.code, 'not_materializable');
  const sanitizeRejected = await call('POST', '/api/memda/conversations/s1/purge/sanitize', { closure }, brain);
  assert.equal(sanitizeRejected.status, 400);
  assert.equal(sanitizeRejected.body.code, 'not_materializable');
});

test('CTM owns media readiness, purge, and absence verification', async () => {
  const calls = [];
  const brain = {
    getPromptMediaReadiness: (closure) => (calls.push(['readiness', closure]), {
      supported: true, provenanceComplete: true,
    }),
    purgePromptMedia: async (closure) => (calls.push(['apply', closure]), { verified: true }),
    verifyPromptMediaAbsent: async (closure) => (calls.push(['verify', closure]), { absent: true }),
  };
  const closure = { sessions: ['s1'], sourceMessageIds: ['source-1'], attachments: [] };
  for (const command of ['media-readiness', 'media-apply', 'media-verify']) {
    const result = await call('POST', `/api/memda/conversations/s1/purge/${command}`, {
      materializer: 'ctm', closure,
    }, brain);
    assert.equal(result.status, 200);
  }
  assert.deepEqual(calls.map(([name]) => name), ['readiness', 'apply', 'verify']);
  const rejected = await call('POST', '/api/memda/conversations/s1/purge/media-apply', { closure }, brain);
  assert.equal(rejected.status, 400);
  assert.equal(rejected.body.code, 'not_materializable');
});

test('CTM owns backup inventory, deletion, clean baseline, and restore verification', async () => {
  const calls = [];
  const version = { key: 'memda-local:old.db', name: 'old.db', versionId: 'v1' };
  const baseline = { key: 'memda-local:clean.db', name: 'clean.db', versionId: 'v2' };
  const closure = { sessions: ['s1'], sourceMessageIds: ['source-1'] };
  const brain = {
    listPromptPurgeBackupVersions: () => (calls.push(['inventory']), [version]),
    deletePromptPurgeBackupVersion: (input) => (
      calls.push(['delete', input]), { deleted: true }
    ),
    createPromptPurgeBackupBaseline: async (jobId) => (
      calls.push(['baseline', jobId]), baseline
    ),
    restoreAndVerifyPromptPurgeBackupAbsent: (input, receivedClosure) => (
      calls.push(['verify', input, receivedClosure]), { absent: true, quickCheck: true }
    ),
  };
  const requests = [
    ['backup-inventory', {}, [version]],
    ['backup-delete', { version }, { deleted: true }],
    ['backup-baseline', { job_id: 'job-1' }, baseline],
    ['backup-verify', { baseline, closure }, { absent: true, quickCheck: true }],
  ];
  for (const [command, body, expected] of requests) {
    const result = await call('POST', '/api/memda/conversations/_backup/purge/' + command, {
      materializer: 'ctm', ...body,
    }, brain);
    assert.equal(result.status, 200);
    assert.deepEqual(result.body.data, expected);
  }
  assert.deepEqual(calls, [
    ['inventory'],
    ['delete', version],
    ['baseline', 'job-1'],
    ['verify', baseline, closure],
  ]);
  const rejected = await call('POST', '/api/memda/conversations/_backup/purge/backup-delete', {
    version,
  }, brain);
  assert.equal(rejected.status, 400);
  assert.equal(rejected.body.code, 'not_materializable');
});

test('purge preflight combines database, action-memory, and training readiness', async () => {
  const closure = { absent: false, sessions: ['s1'], sourceMessageIds: ['source-1'] };
  const brain = {
    resolvePromptFamilyClosure: () => closure,
    getPromptPurgeReadiness: () => ({ ready: true, reason: '', provenanceIncomplete: 0 }),
  };
  const actionMemoryPurge = {
    readiness: async () => ({ ready: true, unqualified: 0 }),
  };
  const trainingPurge = {
    readiness: async () => ({
      ready: false,
      reason: 'trained_derivative_unqualified',
      unqualified: 0,
      malformed: 0,
      linkedTrainingRuns: 1,
    }),
  };
  const result = await call('POST', '/api/memda/conversations/s1/purge/preflight', {
    materializer: 'ctm', source_message_id: 'source-1',
  }, brain, actionMemoryPurge, trainingPurge);
  assert.equal(result.status, 200);
  assert.equal(result.body.data.readiness.ready, false);
  assert.equal(result.body.data.readiness.reason, 'trained_derivative_unqualified');
  assert.equal(result.body.data.readiness.training.linkedTrainingRuns, 1);
});

test('CTM can inventory legacy prompt families without mutating them', async () => {
  let calls = 0;
  const brain = {
    getLegacyPromptPurgeInventory: () => {
      calls += 1;
      return { families: [{ sessionId: 's1', sourceMessageId: 'source-1' }], summary: { families: 1 } };
    },
  };
  const accepted = await call('POST', '/api/memda/conversations/_migration/purge/legacy-inventory', {
    materializer: 'ctm',
  }, brain);
  assert.equal(accepted.status, 200);
  assert.equal(accepted.body.data.summary.families, 1);
  assert.equal(calls, 1);
  const rejected = await call('POST', '/api/memda/conversations/_migration/purge/legacy-inventory', {}, brain);
  assert.equal(rejected.status, 400);
  assert.equal(calls, 1);
});

test('CTM materialization endpoint enrolls the complete transcript before mutation', async () => {
  let received;
  const envelope = {
    materializer: 'ctm', schema_version: 1, session_id: 's1',
    source: { kind: 'ctm', identity_digest: 'digest', row_count: 1, prompt_count: 1 },
    turns: [],
  };
  const brain = {
    materializeConversationTranscript: (args) => (received = args, { coverage: { status: 'complete' } }),
  };
  const accepted = await call(
    'POST', '/api/memda/conversations/s1/materialize', envelope, brain,
  );
  assert.equal(accepted.status, 200);
  assert.equal(received.session_id, 's1');
  assert.equal(received.materializer, undefined);
  assert.equal(accepted.body.data.coverage.status, 'complete');

  const rejected = await call('POST', '/api/memda/conversations/s1/materialize', {
    ...envelope, materializer: undefined,
  }, brain);
  assert.equal(rejected.status, 400);
  assert.equal(rejected.body.code, 'not_materializable');
});

test('CTM ledger bridge appends an edit version using source-message identity', async () => {
  let received;
  const original = { id: 'turn-original', parent_turn_id: 'turn-parent' };
  const brain = {
    resolveConversationTurnBySourceMessage: (sessionId, sourceId) => {
      assert.equal(sessionId, 's1');
      assert.equal(sourceId, 'user-original');
      return original;
    },
    appendConversationTurn: (args) => (received = args, { id: 'turn-edited', ...args }),
  };

  const result = await call('POST', '/api/memda/conversations/s1/turns/append', {
    materializer: 'ctm',
    prompt: 'Edited prompt',
    source_message_id: 'user-edited',
    edit_of_source_message_id: 'user-original',
  }, brain);

  assert.equal(result.status, 200);
  assert.deepEqual(received, {
    session_id: 's1',
    prompt: 'Edited prompt',
    attachments: [],
    source_key: 'chat-message:user-edited',
    source_message_id: 'user-edited',
    parent_turn_id: 'turn-parent',
    edit_of_turn_id: 'turn-original',
  });
});

test('materialization coverage endpoint is read-only and returns null before enrollment', async () => {
  const brain = { getConversationMaterialization: (id) => (id === 's1' ? null : assert.fail()) };
  const result = await call('GET', '/api/memda/conversations/s1/materialization', null, brain);
  assert.equal(result.status, 200);
  assert.equal(result.body.data, null);
});

test('legacy source-only delete cannot bypass the CTM purge coordinator', async () => {
  const calls = [];
  const brain = {
    resolveConversationItemBySourceMessage: (_sessionId, sourceId) => sourceId === 'u1'
      ? { item_type: 'turn', item_id: 't1', turn_id: 't1' }
      : null,
    deleteConversationItem: (args) => (calls.push(args), { deleted: true }),
  };
  const accepted = await call('POST', '/api/memda/conversations/s1/items/delete', {
    item_type: 'turn', source_message_id: 'u1',
  }, brain);
  assert.equal(accepted.status, 410);
  assert.deepEqual(calls, []);

  const missing = await call('POST', '/api/memda/conversations/s1/items/delete', {
    item_type: 'turn', source_message_id: 'unknown',
  }, brain);
  assert.equal(missing.status, 410);
  assert.equal(missing.body.code, 'prompt_delete_contract_replaced');
});

test('revert restore and integrity endpoints expose reversible linear state', async () => {
  const calls = [];
  const brain = {
    revertConversationSession: (args) => (calls.push(['revert', args]), { turns: [] }),
    restoreConversationSession: (args) => (calls.push(['restore', args]), { turns: [] }),
    getConversationIntegrity: (id) => ({ session_id: id, healthy: true }),
  };
  const reverted = await call('POST', '/api/memda/conversations/s1/revert', { through_turn_id: 't1' }, brain);
  const restored = await call('POST', '/api/memda/conversations/s1/restore', {}, brain);
  const integrity = await call('GET', '/api/memda/conversations/s1/integrity', null, brain);
  assert.equal(reverted.status, 200);
  assert.equal(restored.status, 200);
  assert.deepEqual(integrity.body.data, { session_id: 's1', healthy: true });
  assert.deepEqual(calls, [
    ['revert', { session_id: 's1', through_turn_id: 't1' }],
    ['restore', { session_id: 's1' }],
  ]);
});

test('context generation endpoint records compaction independently from transcript order', async () => {
  let received;
  const brain = {
    appendConversationContextGeneration: (args) => (received = args, { generation: 2 }),
  };
  const res = await call('POST', '/api/memda/conversations/s1/context-generations', {
    reason: 'manual', summary: 'summary', messages: [{ role: 'system', content: 'summary' }], token_count: 9,
  }, brain);
  assert.equal(res.status, 200);
  assert.deepEqual(received, {
    session_id: 's1', reason: 'manual', summary: 'summary',
    messages: [{ role: 'system', content: 'summary' }], token_count: 9,
  });
});

test('legacy permanent erase cannot bypass the CTM purge coordinator', async () => {
  let received;
  const brain = {
    eraseConversationItem: (args) => (received = args, { erased: true, source_message_ids: ['u1', 'a1'] }),
  };
  const rejected = await call('POST', '/api/memda/conversations/s1/items/erase', {
    item_type: 'turn', item_id: 't1',
  }, brain);
  assert.equal(rejected.status, 410);
  assert.equal(rejected.body.code, 'prompt_delete_contract_replaced');
  const accepted = await call('POST', '/api/memda/conversations/s1/items/erase', {
    item_type: 'turn', item_id: 't1', materializer: 'ctm',
  }, brain);
  assert.equal(received, undefined);
  assert.equal(accepted.status, 410);
  assert.equal(accepted.body.code, 'prompt_delete_contract_replaced');
});

test('discard endpoint is CTM-only and removes a rollback child', async () => {
  let received;
  const brain = {
    discardConversationSession: (args) => (received = args, { id: args.session_id, discarded: true }),
  };
  const rejected = await call('POST', '/api/memda/conversations/child/discard', {}, brain);
  assert.equal(rejected.status, 400);
  assert.equal(rejected.body.code, 'not_materializable');
  const accepted = await call('POST', '/api/memda/conversations/child/discard', { materializer: 'ctm' }, brain);
  assert.deepEqual(received, { session_id: 'child' });
  assert.deepEqual(accepted.body.data, { id: 'child', discarded: true });
});

// The conversation-order authority design
// requires that GET /conversations/:id lazily backfill `conversation_sessions` when the
// projection is missing but the session's jsonl transcript exists on disk, instead of 404ing
// forever. Rate-limited to one attempt per id per process lifetime.
{
  const {
    _resetConversation404BackfillLatchForTest,
  } = require('../http/chat-api');
  let tmpRoot;
  let savedDataDir;

  before(() => {
    tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-conv-404-backfill-'));
    savedDataDir = process.env.MEMDA_DATA_DIR;
    process.env.MEMDA_DATA_DIR = tmpRoot;
  });

  after(() => {
    if (savedDataDir === undefined) delete process.env.MEMDA_DATA_DIR;
    else process.env.MEMDA_DATA_DIR = savedDataDir;
    try { fs.rmSync(tmpRoot, { recursive: true, force: true }); } catch { /* expected: best-effort teardown */ }
  });

  function writeSessionJsonl(sessionId, { projectSlug = 'proj' } = {}) {
    const dir = path.join(tmpRoot, 'sessions', projectSlug);
    fs.mkdirSync(dir, { recursive: true });
    const filePath = path.join(dir, `${sessionId}.jsonl`);
    const lines = [
      JSON.stringify({ type: 'user', message: { role: 'user', content: 'recovered prompt text' } }),
      JSON.stringify({ type: 'assistant', message: { role: 'assistant', content: 'reply' } }),
    ];
    fs.writeFileSync(filePath, `${lines.join('\n')}\n`);
    return filePath;
  }

  test('404 path lazily backfills a conversation session when the jsonl exists', async () => {
    _resetConversation404BackfillLatchForTest();
    const sessionId = 'recoverable-session-1';
    writeSessionJsonl(sessionId);

    let created = null;
    const projections = { after: { session: { id: sessionId }, turns: [] } };
    const brain = {
      getConversationProjection: (id) => (created ? projections.after : null),
      createConversationSession: (args) => { created = args; return { id: sessionId }; },
    };
    const originalReaddirSync = fs.readdirSync;
    const originalReadFileSync = fs.readFileSync;
    fs.readdirSync = () => { throw new Error('conversation backfill must not read directories synchronously'); };
    fs.readFileSync = () => { throw new Error('conversation backfill must not read files synchronously'); };
    let res;
    try {
      res = await call('GET', `/api/memda/conversations/${sessionId}`, null, brain);
    } finally {
      fs.readdirSync = originalReaddirSync;
      fs.readFileSync = originalReadFileSync;
    }
    assert.equal(res.status, 200, `expected a 200 after lazy backfill, got ${JSON.stringify(res.body)}`);
    assert.ok(created, 'createConversationSession must have been called');
    assert.equal(created.id, sessionId);
    assert.equal(created.title, 'recovered prompt text', 'title must come from the first user line');
  });

  test('404 backfill recovers the first user title from an archived transcript', {
    skip: typeof zlib.zstdCompressSync !== 'function',
  }, async () => {
    _resetConversation404BackfillLatchForTest();
    const sessionId = 'archived-recoverable-session';
    const plainPath = writeSessionJsonl(sessionId);
    const transcript = fs.readFileSync(plainPath);
    fs.unlinkSync(plainPath);
    fs.writeFileSync(`${plainPath}.zst`, zlib.zstdCompressSync(transcript));

    let created = null;
    const brain = {
      getConversationProjection: (id) => (created ? { session: { id }, turns: [] } : null),
      createConversationSession: (args) => { created = args; return { id: sessionId }; },
    };
    const res = await call('GET', `/api/memda/conversations/${sessionId}`, null, brain);
    assert.equal(res.status, 200, `expected archived transcript recovery, got ${JSON.stringify(res.body)}`);
    assert.equal(created.title, 'recovered prompt text');
  });

  test('missing jsonl still 404s (no backfill attempted)', async () => {
    _resetConversation404BackfillLatchForTest();
    const sessionId = 'never-existed-session';
    const brain = {
      getConversationProjection: () => null,
      createConversationSession: () => assert.fail('must not backfill when no jsonl exists'),
    };
    const res = await call('GET', `/api/memda/conversations/${sessionId}`, null, brain);
    assert.equal(res.status, 404);
  });

  test('latches: a second request for the same id does not re-attempt after a failed backfill', async () => {
    _resetConversation404BackfillLatchForTest();
    const sessionId = 'recoverable-session-2';
    writeSessionJsonl(sessionId);

    let createAttempts = 0;
    const failingBrain = {
      getConversationProjection: () => null,
      createConversationSession: () => { createAttempts += 1; throw new Error('brain unavailable'); },
    };
    const first = await call('GET', `/api/memda/conversations/${sessionId}`, null, failingBrain);
    assert.equal(first.status, 404, 'a failed backfill attempt still 404s this request');
    assert.equal(createAttempts, 1);

    // Second request: even with a brain that WOULD succeed now, the latch must block a retry.
    const succeedingBrain = {
      getConversationProjection: () => null,
      createConversationSession: () => assert.fail('must not re-attempt after the first attempt (success or failure)'),
    };
    const second = await call('GET', `/api/memda/conversations/${sessionId}`, null, succeedingBrain);
    assert.equal(second.status, 404);
  });

  test('resolves both bare and memda-prefixed id forms against the jsonl filename', async () => {
    _resetConversation404BackfillLatchForTest();
    const bareId = 'prefix-form-session';
    writeSessionJsonl(`memda-${bareId}`); // file written under the memda- prefixed name

    let created = null;
    const brain = {
      getConversationProjection: () => (created ? { session: { id: bareId }, turns: [] } : null),
      createConversationSession: (args) => { created = args; return { id: bareId }; },
    };
    const res = await call('GET', `/api/memda/conversations/${bareId}`, null, brain);
    assert.equal(res.status, 200, `expected id-form resolution to find the memda- prefixed jsonl, got ${JSON.stringify(res.body)}`);
    assert.equal(created.id, bareId);
  });
}
