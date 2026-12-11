'use strict';

const { describe, it, before, after, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const {
  handlePrecompact,
  handleSessionStart,
  handleStop,
  parseHarnessInput,
  validateTranscriptPath,
  memdaSessionRoots,
} = require('../hooks/session-memory');
const { CompactionService } = require('../coding/compaction-service');
const { runCompactionTransaction } = require('../coding/compaction-transaction');
const { useTempMemdaSessionsDir } = require('../tests/helpers/temp-memda-sessions');
const { waitFor } = require('../../../tools/wait-for');

// memdaSessionRoots() falls back to
// defaultSessionsDir(process.env) for the 'memda' harness when none of
// MEMDA_SESSIONS_DIR/MEMDA_SESSIONS_DIR/MEMDA_SESSION_DIR/MEMDA_SESSION_DIR is set --
// without this, handleStop's no-served-brain path reached the user's live
// ~/.memda/sessions as an "allowed transcript root" during tests.
let memdaSessionsStorage;
before(() => {
  memdaSessionsStorage = useTempMemdaSessionsDir();
});
after(() => {
  memdaSessionsStorage.cleanup();
});

describe('session memory hooks', () => {
  let tmpDir;
  let previousStateDir;
  let previousDataDir;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-session-hooks-'));
    previousStateDir = process.env.MEMDA_HOOK_STATE_DIR;
    previousDataDir = process.env.MEMDA_DATA_DIR;
    process.env.MEMDA_HOOK_STATE_DIR = path.join(tmpDir, 'state');
    process.env.MEMDA_DATA_DIR = path.join(tmpDir, 'data');
  });

  afterEach(() => {
    if (previousStateDir == null) delete process.env.MEMDA_HOOK_STATE_DIR;
    else process.env.MEMDA_HOOK_STATE_DIR = previousStateDir;
    if (previousDataDir == null) delete process.env.MEMDA_DATA_DIR;
    else process.env.MEMDA_DATA_DIR = previousDataDir;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('parses harness input', () => {
    assert.deepEqual(parseHarnessInput({ transcript_path: '/tmp/a.jsonl', cwd: '/repo' }, 'codex'), {
      harness: 'codex',
      transcriptPath: '/tmp/a.jsonl',
      cwd: '/repo',
      sessionId: '',
      stopHookActive: false,
    });
    assert.throws(() => parseHarnessInput({}, 'gemini'), /Unsupported harness/);
  });

  it('rejects unsafe transcript paths', () => {
    assert.throws(() => validateTranscriptPath('../bad.jsonl'), /traversal/);
    assert.throws(() => validateTranscriptPath('/tmp/not-json.txt'), /jsonl/);
  });

  it('uses the canonical Memda transcript root for the default data directory', () => {
    const defaultDataDir = path.join(os.homedir(), '.memda', 'data');
    assert.deepEqual(
      memdaSessionRoots({ MEMDA_DATA_DIR: defaultDataDir }),
      [path.join(os.homedir(), '.memda', 'sessions')],
    );
  });

  it('session-start writes no hook state and needs no transcript path', async () => {
    const result = await handleSessionStart({ session_id: 's1' }, { harness: 'claude-code' });
    assert.equal(result.action, 'session_start');
    assert.equal(result.journalReplay, null, 'only the Memda harness replays its journal');
    assert.equal(fs.existsSync(process.env.MEMDA_HOOK_STATE_DIR), false);
  });

  it('session-start schedules durable journal replay without blocking on the backlog', async () => {
    const calls = [];
    let releaseReplay;
    const replayGate = new Promise((resolve) => { releaseReplay = resolve; });
    const pending = handleSessionStart({ session_id: 's1' }, {
      harness: 'memda',
      replayJournalRetries: async (options) => {
        calls.push(options);
        await replayGate;
        return { replayed: 1, failed: 0, skipped: 0 };
      },
      journalDispatcher: { dispatchEntry() {} },
    });

    // No timer race: "Promise.race with a timer to prove does not block".
    // `pending` can only settle if the hook returned without awaiting the gated replay I/O,
    // and the microtask turn it settles on cannot run the setImmediate-scheduled replay —
    // so `calls.length === 0` here is the structural proof that session start does not
    // block on the backlog, and the replay then completes only because the test released
    // the gate.
    const result = await pending;
    assert.equal(calls.length, 0, 'session start must not await retry I/O');
    assert.equal(result.journalReplay.scheduled, true);
    assert.equal(result.journalReplay.completed, false, 'the scheduled replay has not run yet');

    releaseReplay();
    await waitFor(() => result.journalReplay.completed === true, { label: 'scheduled journal replay completed' });
    assert.equal(calls.length, 1);
    assert.equal(calls[0].dispatcher != null, true);
  });

  // Claude Code and Codex transcripts belong to CTM and reach the brain through the
  // change feed, so the hook never opens, counts or ingests them. A path that does not exist, or
  // sits outside any root, is irrelevant because it is never touched.
  it('stop and precompact for claude-code and codex acknowledge without reading the transcript', async () => {
    for (const harness of ['claude-code', 'codex']) {
      const stop = await handleStop({ transcript_path: '/nonexistent/outside/session.jsonl', session_id: 's1' }, { harness });
      assert.equal(stop.action, 'stop_delegated_to_ctm');
      assert.equal(stop.reason, 'ctm_change_feed_owns_coding_transcripts');
      const precompact = await handlePrecompact({ transcript_path: '/nonexistent/outside/session.jsonl' }, { harness });
      assert.equal(precompact.action, 'precompact_delegated_to_ctm');
    }
  });

  it('stop honours stop_hook_active and writes no hook state', async () => {
    const result = await handleStop({ stop_hook_active: true }, { harness: 'memda' });
    assert.equal(result.action, 'skip_active_stop_hook');
    assert.equal(fs.existsSync(process.env.MEMDA_HOOK_STATE_DIR), false);
  });

  it('memda stop recovers the terminal journal from a verified transcript', async () => {
    const filePath = writeJsonl('memda.jsonl', [
      { type: 'user', uuid: 'u1', timestamp: '2026-04-29T10:00:00.000Z', message: { role: 'user', content: 'first prompt' } },
    ]);
    const result = await handleStop({ transcript_path: filePath, session_id: 's1' }, {
      harness: 'memda',
      journalDispatcher: { async dispatchEntry() { return null; } },
      allowedTranscriptRoots: [tmpDir],
    });
    assert.equal(result.action, 'journal_recovery');
    assert.equal(result.sourceFile, filePath);
    assert.ok(result.journalRecovery, 'recovery result is reported');
  });

  it('rejects unsafe memda stop-hook sources before recovery', async () => {
    const { execFileSync } = require('node:child_process');
    const allowed = fs.realpathSync(fs.mkdtempSync(path.join(tmpDir, 'allowed-')));
    const outsideRoot = fs.realpathSync(fs.mkdtempSync(path.join(tmpDir, 'outside-')));
    const outside = path.join(outsideRoot, 'outside.jsonl');
    const symlink = path.join(allowed, 'symlink.jsonl');
    const record = { type: 'user', uuid: 'u1', message: { role: 'user', content: 'must not recover' } };
    fs.writeFileSync(outside, `${JSON.stringify(record)}\n`);
    fs.symlinkSync(outside, symlink);
    const unsafePaths = [outside, symlink];
    if (process.platform !== 'win32') {
      const fifo = path.join(allowed, 'pipe.jsonl');
      execFileSync('mkfifo', [fifo]);
      unsafePaths.push(fifo);
    }

    for (const transcriptPath of unsafePaths) {
      const result = await handleStop({ transcript_path: transcriptPath, session_id: 'unsafe' }, {
        harness: 'memda',
        allowedTranscriptRoots: [allowed],
        journalDispatcher: { async dispatchEntry() { throw new Error('unsafe source must not reach recovery'); } },
      });

      assert.equal(result.action, 'skip_unsafe_source');
      assert.match(result.reason, /^MEMDA_JOURNAL_TRANSCRIPT_(?:OUTSIDE_ROOT|UNSAFE|NOT_REGULAR)$/);
    }
  });

  // The hook CLI is a host-spawned process with no brain and no brain owner: it must acknowledge a
  // Claude Code stop hook and exit 0 without opening any database or touching the transcript.
  it('hook CLI stop for claude-code acknowledges with exit 0 and no brain', async () => {
    const { spawn } = require('node:child_process');
    const cli = path.join(__dirname, '..', 'hooks', 'cli.js');
    const child = spawn(process.execPath, [cli, 'stop', '--harness', 'claude-code'], {
      cwd: path.join(__dirname, '..'),
      env: { ...process.env, CTM_PROCESS_ROLE: '', MEMDA_DATA_DIR: path.join(tmpDir, 'no-brain-here') },
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk) => { stdout += chunk; });
    child.stderr.on('data', (chunk) => { stderr += chunk; });
    child.stdin.end(JSON.stringify({ transcript_path: path.join(tmpDir, 'absent.jsonl'), session_id: 'cli-s1' }));
    const exit = await new Promise((resolve, reject) => {
      child.once('error', reject);
      child.once('exit', (code, signal) => resolve({ code, signal }));
    });
    assert.deepEqual(exit, { code: 0, signal: null }, `child failed: ${stderr}`);
    assert.equal(JSON.parse(stdout.trim()).action, 'stop_delegated_to_ctm');
    assert.equal(fs.existsSync(path.join(tmpDir, 'no-brain-here')), false, 'the hook created no data directory');
  });

  it('compaction transaction calls precompact session memory hook before summarizing', async () => {
    const calls = [];
    const service = new CompactionService({ contextWindow: 200000, tailTokenBudget: 1, keepRecentUserTurns: 1 });
    const messages = [
      { role: 'user', content: 'older user message' },
      { role: 'assistant', content: 'older assistant message' },
      { role: 'user', content: 'new user message' },
    ];
    await runCompactionTransaction({
      messages,
      compactionService: service,
      reason: 'manual',
      durability: 'ephemeral',
      sessionId: 's1',
      cwd: '/repo',
      sessionMemory: {
        precompact: async (payload) => calls.push(payload),
      },
    });

    assert.equal(calls.length, 1);
    assert.equal(calls[0].sessionId, 's1');
  });

  function writeJsonl(name, entries) {
    const filePath = path.join(tmpDir, name);
    fs.writeFileSync(filePath, entries.map((entry) => JSON.stringify(entry)).join('\n') + '\n');
    return filePath;
  }
});
