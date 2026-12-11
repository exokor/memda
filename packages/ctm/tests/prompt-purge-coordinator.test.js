'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createPromptPurgeCoordinator } = require('../lib/prompt-purge-coordinator');

function fixture(overrides = {}) {
  const calls = [];
  const closure = {
    absent: false,
    sessions: ['memda-1'],
    sourceMessageIds: ['source-1'],
    generations: { 'memda-1': 2 },
    impact: { versions: 1, responses: 1 },
  };
  const dbOps = {
    createIntent: async (value) => (calls.push('intent'), { intentId: 'intent-1', generationEtag: '"g"', impact: value.impact }),
    startJob: async () => (calls.push('start'), { jobId: 'job-1', closure: { ...closure, ctmSessionIds: ['ctm-1'], ctmGenerations: { 'ctm-1': 1 } } }),
    setPhase: async (_id, phase) => calls.push(`phase:${phase}`),
    fence: async () => (calls.push('fence'), { 'ctm-1': 2 }),
    purge: async () => calls.push('ctm-purge'),
    verify: async () => (calls.push('ctm-verify'), { absent: true }),
    releaseFence: async () => calls.push('release'),
    finalize: async () => calls.push('forget'),
    listPending: async () => [],
  };
  const coordinator = createPromptPurgeCoordinator({
    dbOps,
    memda: {
      preflight: async () => ({ closure, readiness: { ready: true, legacyReversibleItems: 0, provenanceIncomplete: 0 } }),
      fence: async () => calls.push('memda-fence'),
      purge: async () => calls.push('memda-purge'),
      verify: async () => (calls.push('memda-verify'), { absent: true }),
      releaseFence: async () => calls.push('memda-release'),
    },
    sources: {
      resolve: async () => [{ ctmSessionId: 'ctm-1', conversationSessionId: 'memda-1', jsonlPath: '/tmp/a.jsonl', active: false }],
    },
    transcripts: {
      purge: async () => calls.push('transcript-purge'),
      verify: async () => (calls.push('transcript-verify'), { absent: true }),
    },
    capabilities: { evaluate: async () => ({ ready: true, reasons: [] }) },
    peers: { purge: async () => calls.push('peer-purge'), verify: async () => ({ absent: true }) },
    backups: {
      purge: async () => calls.push('backup-purge'),
      baseline: async () => (calls.push('backup-baseline'), { verified: true }),
      verify: async () => ({ absent: true }),
    },
    media: { purge: async () => calls.push('media-purge'), verify: async () => ({ absent: true }) },
    sanitizer: { run: async () => { calls.push('sanitize'); return { verified: true }; } },
    broadcast: async () => calls.push('broadcast'),
    ...overrides,
  });
  return { calls, closure, coordinator, dbOps };
}

test('preflight is side-effect free except for one encrypted short-lived intent', async () => {
  const { calls, coordinator } = fixture();
  const result = await coordinator.preflight({ conversationSessionId: 'memda-1', sourceMessageId: 'source-1' });
  assert.equal(result.intentId, 'intent-1');
  assert.equal(result.generationEtag, '"g"');
  assert.deepEqual(result.impact, { versions: 1, responses: 1 });
  assert.deepEqual(calls, ['intent']);
});

test('readiness does not create an intent and reports precise capability remediation', async () => {
  const unavailable = fixture({
    capabilities: { evaluate: async () => ({ ready: false, reasons: ['backup_versions_unverified'] }) },
  });
  assert.deepEqual(await unavailable.coordinator.readiness({
    conversationSessionId: 'memda-1', sourceMessageId: 'source-1',
  }), {
    ready: false,
    absent: false,
    retryable: false,
    reasons: ['backup_versions_unverified'],
  });
  assert.equal(unavailable.calls.includes('intent'), false);
});

test('execute fences before any removal, verifies every owner, then forgets the job', async () => {
  const { calls, coordinator } = fixture();
  const result = await coordinator.execute({
    conversationSessionId: 'memda-1', sourceMessageId: 'source-1', intentId: 'intent-1',
    ifMatch: '"g"', idempotencyKey: 'request-1',
  });
  assert.equal(result.complete, true);
  assert.ok(calls.indexOf('fence') < calls.indexOf('transcript-purge'));
  assert.ok(calls.indexOf('memda-fence') < calls.indexOf('transcript-purge'));
  assert.ok(calls.indexOf('fence') < calls.indexOf('memda-purge'));
  assert.ok(calls.indexOf('fence') < calls.indexOf('ctm-purge'));
  assert.ok(calls.indexOf('sanitize') < calls.indexOf('backup-baseline'));
  assert.ok(calls.indexOf('ctm-verify') < calls.indexOf('release'));
  assert.deepEqual(calls.slice(-3), ['release', 'forget', 'broadcast']);
});

test('a failed owner leaves the generation fence and records retryable blocked state', async () => {
  const blocked = fixture({ transcripts: {
    purge: async () => { throw Object.assign(new Error('busy'), { code: 'transcript_busy' }); },
    verify: async () => ({ absent: false }),
  } });
  await assert.rejects(blocked.coordinator.execute({
    conversationSessionId: 'memda-1', sourceMessageId: 'source-1', intentId: 'intent-1',
    ifMatch: '"g"', idempotencyKey: 'request-2',
  }), (error) => error.code === 'transcript_busy');
  assert.ok(blocked.calls.includes('fence'));
  assert.ok(blocked.calls.includes('phase:RETRYABLE_BLOCKED'));
  assert.equal(blocked.calls.includes('release'), false);
  assert.equal(blocked.calls.includes('forget'), false);
});

test('unverified physical sanitization blocks completion and preserves the fence', async () => {
  const blocked = fixture({ sanitizer: {
    run: async () => ({ verified: false }),
  } });
  await assert.rejects(blocked.coordinator.execute({
    conversationSessionId: 'memda-1', sourceMessageId: 'source-1', intentId: 'intent-1',
    ifMatch: '"g"', idempotencyKey: 'request-physical',
  }), (error) => error.code === 'physical_sanitization_verification_failed');
  assert.ok(blocked.calls.includes('phase:RETRYABLE_BLOCKED'));
  assert.equal(blocked.calls.includes('release'), false);
  assert.equal(blocked.calls.includes('forget'), false);
});

test('preflight rejects a partial provider-transcript closure before creating an intent', async () => {
  const partial = fixture({
    memda: {
      preflight: async () => ({
        closure: {
          absent: false,
          sessions: ['memda-1', 'memda-2'],
          sourceMessageIds: ['source-1'],
          generations: { 'memda-1': 1, 'memda-2': 1 },
        },
        readiness: { ready: true, legacyReversibleItems: 0, provenanceIncomplete: 0 },
      }),
      fence: async () => {},
      purge: async () => {},
      verify: async () => ({ absent: true }),
      releaseFence: async () => {},
    },
  });
  await assert.rejects(partial.coordinator.preflight({
    conversationSessionId: 'memda-1', sourceMessageId: 'source-1',
  }), (error) => error.code === 'provider_rewriter_unavailable');
  assert.equal(partial.calls.includes('intent'), false);
});

test('repeating DELETE after transient state is forgotten returns complete only when source is absent', async () => {
  const repeated = fixture();
  repeated.dbOps.startJob = async () => {
    throw Object.assign(new Error('expired'), { code: 'purge_intent_expired' });
  };
  repeated.coordinator = createPromptPurgeCoordinator({
    dbOps: repeated.dbOps,
    memda: {
      preflight: async () => ({ closure: { absent: true } }),
      fence: async () => {},
      purge: async () => {},
      verify: async () => ({ absent: true }),
      releaseFence: async () => {},
    },
    sources: { resolve: async () => [] },
    transcripts: { purge: async () => {}, verify: async () => ({ absent: true }) },
    capabilities: { evaluate: async () => ({ ready: true }) },
    peers: { purge: async () => {}, verify: async () => ({ absent: true }) },
    backups: { purge: async () => {}, baseline: async () => ({ verified: true }), verify: async () => ({ absent: true }) },
    media: { purge: async () => {}, verify: async () => ({ absent: true }) },
    sanitizer: { run: async () => ({ verified: true }) },
    dbOps: { ...repeated.dbOps, listPending: async () => [] },
  });
  const result = await repeated.coordinator.execute({
    conversationSessionId: 'memda-1', sourceMessageId: 'source-1', intentId: 'forgotten',
    ifMatch: '"g"', idempotencyKey: 'request-repeat',
  });
  assert.deepEqual(result, { complete: true, alreadyAbsent: true, impact: {} });
});

test('an expired intent remains rejected when the exact source identity still exists', async () => {
  const repeated = fixture();
  repeated.dbOps.startJob = async () => {
    throw Object.assign(new Error('expired'), { code: 'purge_intent_expired' });
  };
  repeated.coordinator = createPromptPurgeCoordinator({
    dbOps: repeated.dbOps,
    memda: {
      preflight: async () => ({ closure: { absent: false } }),
      fence: async () => {},
      purge: async () => {},
      verify: async () => ({ absent: true }),
      releaseFence: async () => {},
    },
    sources: { resolve: async () => [] },
    transcripts: { purge: async () => {}, verify: async () => ({ absent: true }) },
    capabilities: { evaluate: async () => ({ ready: true }) },
    peers: { purge: async () => {}, verify: async () => ({ absent: true }) },
    backups: { purge: async () => {}, baseline: async () => ({ verified: true }), verify: async () => ({ absent: true }) },
    media: { purge: async () => {}, verify: async () => ({ absent: true }) },
    sanitizer: { run: async () => ({ verified: true }) },
    dbOps: { ...repeated.dbOps, listPending: async () => [] },
  });
  await assert.rejects(repeated.coordinator.execute({
    conversationSessionId: 'memda-1', sourceMessageId: 'source-1', intentId: 'forgotten',
    ifMatch: '"g"', idempotencyKey: 'request-existing',
  }), (error) => error.code === 'purge_intent_expired');
});

test('resumePending completes durable jobs without creating a new intent', async () => {
  const pending = fixture();
  const job = {
    jobId: 'job-recovered',
    impact: { versions: 1 },
    closure: {
      ...pending.closure,
      ctmSessionIds: ['ctm-1'],
      ctmGenerations: { 'ctm-1': 1 },
    },
  };
  pending.dbOps.listPending = async () => [job];
  pending.coordinator = createPromptPurgeCoordinator({
    dbOps: pending.dbOps,
    memda: {
      preflight: async () => { throw new Error('preflight must not run during recovery'); },
      fence: async () => pending.calls.push('memda-fence'),
      purge: async () => pending.calls.push('memda-purge'),
      verify: async () => ({ absent: true }),
      releaseFence: async () => pending.calls.push('memda-release'),
    },
    sources: {
      resolve: async () => [{
        ctmSessionId: 'ctm-1', conversationSessionId: 'memda-1', jsonlPath: '/tmp/a.jsonl', active: false,
      }],
    },
    transcripts: { purge: async () => pending.calls.push('transcript-purge'), verify: async () => ({ absent: true }) },
    capabilities: { evaluate: async () => { throw new Error('capability discovery must not abandon an accepted job'); } },
    peers: { purge: async () => {}, verify: async () => ({ absent: true }) },
    backups: { purge: async () => {}, baseline: async () => ({ verified: true }), verify: async () => ({ absent: true }) },
    media: { purge: async () => {}, verify: async () => ({ absent: true }) },
    sanitizer: { run: async () => ({ verified: true }) },
  });

  assert.deepEqual(await pending.coordinator.resumePending(), [{ jobId: 'job-recovered', complete: true }]);
  assert.equal(pending.calls.includes('intent'), false);
  assert.equal(pending.calls.includes('start'), false);
  assert.ok(pending.calls.includes('forget'));
});

test('concurrent recovery attempts serialize one destructive run per durable job', async () => {
  const current = fixture();
  let transcriptPurges = 0;
  let releaseTranscript;
  const transcriptGate = new Promise((resolve) => { releaseTranscript = resolve; });
  current.dbOps.listPending = async () => [{
    jobId: 'job-1',
    impact: {},
    closure: {
      ...current.closure,
      ctmSessionIds: ['ctm-1'],
      ctmGenerations: { 'ctm-1': 1 },
    },
  }];
  current.coordinator = createPromptPurgeCoordinator({
    dbOps: current.dbOps,
    memda: {
      preflight: async () => ({ closure: current.closure }),
      fence: async () => {}, purge: async () => {}, verify: async () => ({ absent: true }), releaseFence: async () => {},
    },
    sources: { resolve: async () => [{ ctmSessionId: 'ctm-1', conversationSessionId: 'memda-1', jsonlPath: '/tmp/a' }] },
    transcripts: {
      purge: async () => { transcriptPurges += 1; await transcriptGate; },
      verify: async () => ({ absent: true }),
    },
    capabilities: { evaluate: async () => ({ ready: true }) },
    peers: { purge: async () => {}, verify: async () => ({ absent: true }) },
    backups: { purge: async () => {}, baseline: async () => ({ verified: true }), verify: async () => ({ absent: true }) },
    media: { purge: async () => {}, verify: async () => ({ absent: true }) },
    sanitizer: { run: async () => ({ verified: true }) },
  });

  const first = current.coordinator.resumePending();
  const second = current.coordinator.resumePending();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(transcriptPurges, 1);
  releaseTranscript();
  await Promise.all([first, second]);
  assert.equal(transcriptPurges, 1);
});

test('every completed purge phase survives a process-style restart without false completion', async (t) => {
  const phases = [
    'FENCING',
    'PURGING_LIVE_STORES',
    'PURGING_PEERS',
    'PURGING_BACKUPS',
    'SANITIZING_MEDIA',
    'VERIFYING',
  ];

  for (const crashPhase of phases) {
    await t.test(crashPhase, async () => {
      const closure = {
        absent: false,
        sessions: ['memda-1'],
        sourceMessageIds: ['source-1'],
        generations: { 'memda-1': 2 },
        ctmSessionIds: ['ctm-1'],
        ctmGenerations: { 'ctm-1': 1 },
      };
      const job = { jobId: `job-${crashPhase}`, impact: { versions: 1 }, closure };
      const state = {
        pending: true,
        fenceActive: false,
        targetPresent: true,
        crashInjected: false,
        finalized: false,
        broadcast: false,
      };
      const dbOps = {
        createIntent: async () => ({ intentId: 'intent-1' }),
        startJob: async () => job,
        setPhase: async () => {},
        fence: async () => { state.fenceActive = true; return { 'ctm-1': 2 }; },
        purge: async () => { state.targetPresent = false; },
        verify: async () => ({ absent: !state.targetPresent }),
        releaseFence: async () => { state.fenceActive = false; },
        finalize: async () => { state.pending = false; state.finalized = true; },
        listPending: async () => (state.pending ? [job] : []),
      };
      const dependencies = {
        dbOps,
        memda: {
          preflight: async () => ({ closure, readiness: { ready: true } }),
          fence: async () => { state.fenceActive = true; },
          purge: async () => { state.targetPresent = false; },
          verify: async () => ({ absent: !state.targetPresent }),
          releaseFence: async () => {},
        },
        sources: { resolve: async () => [{ ctmSessionId: 'ctm-1', conversationSessionId: 'memda-1', jsonlPath: '/tmp/a.jsonl', active: false }] },
        transcripts: {
          purge: async () => { state.targetPresent = false; },
          verify: async () => ({ absent: !state.targetPresent }),
        },
        capabilities: { evaluate: async () => ({ ready: true }) },
        peers: { purge: async () => {}, verify: async () => ({ absent: true }) },
        backups: {
          purge: async () => {}, baseline: async () => ({ verified: true }), verify: async () => ({ absent: true }),
        },
        media: { purge: async () => {}, verify: async () => ({ absent: true }) },
        sanitizer: { run: async () => ({ verified: true }) },
        broadcast: async () => { state.broadcast = true; },
      };
      const crashing = createPromptPurgeCoordinator({
        ...dependencies,
        afterPhaseBoundary: async ({ phase }) => {
          if (phase === crashPhase && !state.crashInjected) {
            state.crashInjected = true;
            throw Object.assign(new Error(`crash after ${phase}`), { code: 'injected_process_crash' });
          }
        },
      });

      await assert.rejects(crashing.execute({
        conversationSessionId: 'memda-1',
        sourceMessageId: 'source-1',
        intentId: 'intent-1',
        ifMatch: '"g"',
        idempotencyKey: `request-${crashPhase}`,
      }), (error) => error.code === 'injected_process_crash');
      assert.equal(state.pending, true, 'a crash cannot report or persist completion');
      assert.equal(state.fenceActive, true, 'the accepted generation remains fenced');
      assert.equal(state.targetPresent && !state.fenceActive, false, 'fenced content cannot become readable');
      assert.equal(state.finalized, false);
      assert.equal(state.broadcast, false);

      const restarted = createPromptPurgeCoordinator(dependencies);
      assert.deepEqual(await restarted.resumePending(), [{ jobId: job.jobId, complete: true }]);
      assert.equal(state.targetPresent, false);
      assert.equal(state.pending, false);
      assert.equal(state.fenceActive, false);
      assert.equal(state.finalized, true);
      assert.equal(state.broadcast, true);
      assert.deepEqual(await dbOps.listPending(), [], 'completed jobs retain no target identity');
    });
  }
});
