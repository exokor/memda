'use strict';
const S = require('../state');
const pjournalInput = require('../parts/01-journal-input');
const test = require('node:test');
const assert = require('node:assert/strict');



test('transcript recovery accepts only no-follow regular JSONL beneath an allowed canonical root', (t) => {
  const fs = require('node:fs');
  const os = require('node:os');
  const path = require('node:path');
  const { execFileSync } = require('node:child_process');
  const allowed = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'memda-journal-allowed-root-')));
  const unrelated = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'memda-journal-unrelated-root-')));
  const good = path.join(allowed, 'good.jsonl');
  const outside = path.join(unrelated, 'outside.jsonl');
  const symlink = path.join(allowed, 'symlink.jsonl');
  fs.writeFileSync(good, JSON.stringify({ type: 'session_meta', sessionId: 'safe' }) + '\n');
  fs.writeFileSync(outside, JSON.stringify({ type: 'session_meta', sessionId: 'outside' }) + '\n');
  fs.symlinkSync(good, symlink);

  try {
    assert.equal(S.readRecoveryTranscriptRecords(good, { allowedTranscriptRoots: [allowed] }).records.length, 1);
    assert.throws(
      () => S.readRecoveryTranscriptRecords(outside, { allowedTranscriptRoots: [allowed] }),
      (error) => error?.code === 'MEMDA_JOURNAL_TRANSCRIPT_OUTSIDE_ROOT',
    );
    assert.throws(
      () => S.readRecoveryTranscriptRecords(symlink, { allowedTranscriptRoots: [allowed] }),
      (error) => error?.code === 'MEMDA_JOURNAL_TRANSCRIPT_UNSAFE',
    );
    assert.throws(
      () => S.readRecoveryTranscriptRecords('/dev/null', { allowedTranscriptRoots: ['/dev'] }),
      (error) => error?.code === 'MEMDA_JOURNAL_TRANSCRIPT_NOT_REGULAR',
    );
    if (process.platform !== 'win32') {
      const fifo = path.join(allowed, 'pipe.jsonl');
      execFileSync('mkfifo', [fifo]);
      assert.throws(
        () => S.readRecoveryTranscriptRecords(fifo, { allowedTranscriptRoots: [allowed] }),
        (error) => error?.code === 'MEMDA_JOURNAL_TRANSCRIPT_NOT_REGULAR',
      );
    } else {
      t.diagnostic('FIFO coverage skipped on Windows');
    }
  } finally {
    fs.rmSync(allowed, { recursive: true, force: true });
    fs.rmSync(unrelated, { recursive: true, force: true });
  }
});

test('Memda stop-hook carries the configured session roots into recovery and refuses a path outside them', async () => {
  const fs = require('node:fs');
  const os = require('node:os');
  const path = require('node:path');
  const { handleStop, memdaSessionRoots } = require('../../../hooks/session-memory');
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'memda-journal-hook-root-')));
  const outsideDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'memda-journal-hook-outside-')));
  const previous = process.env.MEMDA_SESSIONS_DIR;
  process.env.MEMDA_SESSIONS_DIR = root;
  try {
    assert.deepEqual(memdaSessionRoots(), [root]);
    const record = JSON.stringify({ type: 'session_meta', sessionId: 'r1', chatSessionId: 'c1', cwd: '/repo' }) + '\n';
    const inside = path.join(root, 'run.jsonl');
    const outside = path.join(outsideDir, 'run.jsonl');
    fs.writeFileSync(inside, record);
    fs.writeFileSync(outside, record);
    const dispatcher = { async dispatchEntry() { return null; } };
    const ok = await handleStop({ transcript_path: inside, session_id: 'r1' }, { harness: 'memda', journalDispatcher: dispatcher, backstopDir: path.join(root, 'retry') });
    assert.equal(ok.action, 'journal_recovery', 'a transcript under the configured root is recovered');
    const refused = await handleStop({ transcript_path: outside, session_id: 'r1' }, { harness: 'memda', journalDispatcher: dispatcher, backstopDir: path.join(root, 'retry') });
    assert.equal(refused.action, 'skip_unsafe_source');
    assert.equal(refused.reason, 'MEMDA_JOURNAL_TRANSCRIPT_OUTSIDE_ROOT');
  } finally {
    if (previous == null) delete process.env.MEMDA_SESSIONS_DIR;
    else process.env.MEMDA_SESSIONS_DIR = previous;
    fs.rmSync(root, { recursive: true, force: true });
    fs.rmSync(outsideDir, { recursive: true, force: true });
  }
});

test('transcript recovery redacts credentials and bounds recovered structured fields', () => {
  const secret = 'fixtureCredential';
  const input = S.reconstructJournalInputFromTranscript([
    { type: 'session_meta', sessionId: 'run-private', chatSessionId: 'chat-private', cwd: '/repo' },
    { type: 'user', message: { content: [{ type: 'text', text: `Fix auth using token=${secret}` }] } },
    { type: 'memda_part', partType: 'tool_call', data: { name: 'run_shell', input: { command: `curl -H 'Authorization: Bearer ${secret}' https://example.invalid` } } },
    { type: 'memda_part', partType: 'tool_result', data: { name: 'run_shell', input: { command: 'curl' }, exitCode: 1, stderr: `failed with secret=${secret}` } },
  ]);
  assert.doesNotMatch(JSON.stringify(input), /fixtureCredential/);
  assert.ok(input.request.length <= 4000);
  assert.ok(input.commands.every((command) => command.length <= 1000));
  assert.ok(input.testEvidence.every((evidence) => String(evidence.detail || '').length <= 300));
});

test('orchestrator has no dead memory, public checkpoint-resume, or action-memory wrappers', () => {
  const fs = require('node:fs');
  const path = require('node:path');
  const orchestratorPath = path.join(S.__dirname, '..', 'coding-orchestrator.js');
  const apiPath = path.join(S.__dirname, '..', 'api-memda.js');
  // A later refactor moved runAgentLoopInternal's `onError` policy
  // closure verbatim out of coding-orchestrator.js into
  // coding/loop/on-error-policy.js (see that file's header) — one of the two
  // manual/overflow-compaction `sessionId: opts._journalSessionId || sid`
  // call sites this test counts moved with it (its context-overflow branch),
  // and the codemod that moved it rewrote the bare identifiers to
  // `ctx.opts`/`ctx.sid`. Per this file's own contract, the scan below is
  // updated in the SAME change to union both files — the set of call sites
  // is unchanged, only which file the moved one now lives in.
  const onErrorPolicyPath = path.join(S.__dirname, '..', 'coding', 'loop', 'on-error-policy.js');
  const source = fs.readFileSync(orchestratorPath, 'utf8')
    + '\n' + fs.readFileSync(onErrorPolicyPath, 'utf8').replace(/\bctx\.(opts|sid)\b/g, '$1');
  const apiSource = fs.readFileSync(apiPath, 'utf8');
  const orchestrator = require('../../../coding-orchestrator');

  assert.doesNotMatch(source, /brain\.storeMemory/);
  assert.doesNotMatch(source, /function saveCheckpointToBrain|function compactMessagesForCheckpoint/);
  assert.doesNotMatch(source, /function resumeFromCheckpoint|_resumeSessionId|_resumeTurn/);
  assert.doesNotMatch(source, /function executeWithActionMemoryPolicy|function emitActionMemoryDecision/);
  assert.equal(Object.hasOwn(orchestrator, 'resumeFromCheckpoint'), false);
  assert.equal(Object.hasOwn(orchestrator, 'compactMessagesForCheckpoint'), false);
  assert.equal(Object.hasOwn(orchestrator, 'CHECKPOINT_INTERVAL'), false);
  assert.doesNotMatch(apiSource, /coding\/sessions\/\[\^\/\]\+\\\/resume|resumeFromCheckpoint/);
  assert.equal(
    (source.match(/sessionId:\s*opts\._journalSessionId\s*\|\|\s*sessionId/g) || []).length,
    1,
    'automatic compaction must carry the chat journal session id separately from its internal session id',
  );
  assert.equal(
    (source.match(/sessionId:\s*opts\._journalSessionId\s*\|\|\s*sid/g) || []).length,
    2,
    'manual and overflow compaction must carry the chat journal session id separately from the internal run id',
  );

  for (const relative of [
    'brain.js',
    'api-memda.js',
    '../shared/storage/contract.js',
    '../shared/storage/pg-backend.js',
  ]) {
    const runtimeSource = fs.readFileSync(path.join(S.__dirname, '..', relative), 'utf8');
    assert.doesNotMatch(runtimeSource, /coding_checkpoints|saveCodingCheckpoint|getCodingCheckpoint|deleteCodingCheckpoint|listActiveCodingCheckpoints/, `${relative} must not retain checkpoint runtime/schema paths`);
  }
  const tablesTest = require('../../../tests/helpers/source-slice').readLogicalSource(require('node:path').resolve(path.join(S.__dirname, 'brain.test.js')));
  assert.doesNotMatch(tablesTest, /coding_checkpoints/);
});

// -----------------------------------------------------------------------
// The coding journal must never default to ~/.memda/data. A
// process with no MEMDA_DATA_DIR and no daemon actually serving the
// live-data dir (no instance-id.json there) must skip the write entirely —
// never spawn the one-shot owner child, never create/migrate a phantom brain.
// -----------------------------------------------------------------------
test('with no MEMDA_DATA_DIR and no served live-data brain, the journal write is skipped (no_served_brain) and no memda-brain.db is created under HOME/.memda/data', async () => {
  const fs = require('node:fs');
  const os = require('node:os');
  const path = require('node:path');
  const { setSharedBrainOwnerClient } = require('../../../lib/brain-owner-worker-client');
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-journal-nohome-'));
  const unservedLiveData = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-journal-unserved-live-'));
  // No instance-id.json in unservedLiveData — no daemon is serving it.
  setSharedBrainOwnerClient(null);
  try {
    const env = { ...process.env, HOME: home };
    delete env.MEMDA_DATA_DIR;
    delete env.MEMDA_JOURNAL_RETRY_DIR;
    env.MEMDA_LIVE_DATA_DIR = unservedLiveData;

    const outcome = await S.scheduleJournalEntry(null, pjournalInput.journalInput({ runId: 'no-served-brain' }), { env });

    assert.equal(outcome.ok, true);
    assert.equal(outcome.result?.skipped, true);
    assert.equal(outcome.result?.reason, 'no_served_brain');
    assert.equal(fs.existsSync(path.join(home, '.memda', 'data', 'memda-brain.db')), false, 'must never create the phantom brain under ~/.memda/data');
  } finally {
    setSharedBrainOwnerClient(null);
    fs.rmSync(home, { recursive: true, force: true });
    fs.rmSync(unservedLiveData, { recursive: true, force: true });
  }
});

test('journal narrative model is the journal-polish role model, not MEMDA_JOURNAL_NARRATIVE_MODEL', async () => {
  const previous = process.env.MEMDA_JOURNAL_NARRATIVE_MODEL;
  process.env.MEMDA_JOURNAL_NARRATIVE_MODEL = 'env-model-should-lose';
  try {
    const calls = [];
    const kv = { memda_provider: 'anthropic' };
    const polisher = S.createJournalNarrativePolisher({
      client: {
        type: 'anthropic',
        async chat(request) {
          calls.push(request);
          return { content: 'The parser repair is complete and its focused regression suite passes. The repository is ready for the next step.' };
        },
      },
      // The model is the stored `background` role row (journal-polish's role) --
      // model_defaults -> registry -> provider -- never the KV `memda_provider` default.
      brain: {
        getKv: (key) => kv[key],
        getModelDefault: (key) => (key === 'background' ? { model_registry_id: 'anthropic-default:claude-haiku-4-5-20251001' } : null),
        getModelRegistryEntry: (id) => (id === 'anthropic-default:claude-haiku-4-5-20251001'
          ? { id, model_id: 'claude-haiku-4-5-20251001', provider_id: 'anthropic-default', enabled: 1 } : null),
        getModelProvider: (id) => (id === 'anthropic-default' ? { id, type: 'anthropic', enabled: 1 } : null),
      },
      budgetGate: () => ({ skip: false }),
      // No timeoutMs: this provider answers at once, so the polisher's production
      // default is never the verdict.
    });
    await polisher(S.buildJournalEntry(pjournalInput.journalInput({ request: 'Fix the parser.' })));
    assert.equal(calls.length, 1);
    assert.equal(calls[0].model, 'claude-haiku-4-5-20251001');
  } finally {
    if (previous === undefined) delete process.env.MEMDA_JOURNAL_NARRATIVE_MODEL;
    else process.env.MEMDA_JOURNAL_NARRATIVE_MODEL = previous;
  }
});