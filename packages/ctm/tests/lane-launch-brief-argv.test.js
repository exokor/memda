'use strict';

// A program LANE's brief rides the CREATE argv as the CLI's positional initial
// prompt and is never typed into the PTY.
//
// Why: the old path created the session, waited ~200 ms, then bracketed-pasted the brief
// and sent Enter (`deps.submitPrompt`). That races the TUI's boot — the Enter can arrive BEFORE the
// alt screen draws, so the brief sits unsent. Both CLIs
// take an initial prompt as a positional argument, and CTM already launches landing-fixer /
// fleet-resolver sessions that way (lib/agent-capabilities.js#launchPromptArgv).
//
// What this file pins, one acceptance criterion per block:
// The brief is the LAST operand for claude-code and codex-cli, every flag before it, no `--`;
// `deps.submitPrompt` is never called by the lane path (the stub below FAILS the test if it
// is), and the `lane-brief-<ticket>` row is still recorded (status `launched_with_prompt`);
// An over-cap brief goes to `<dataDir>/lane-briefs/<ticket>.md` (0600, dir 0700) and the
// positional becomes the pointer text — both branches covered, in a test-owned temp dir;
// A restore/resume never replays the brief — driven through the REAL
// argv-building function (lib/session-restore.js#resolveRestoreArgsFromAgentSessions) and the
// REAL park fresh-relaunch rule (lib/park-fresh-relaunch.js).
//
// Everything here is a unit test: no server, no PTY, no port, no live ~/.memda path.
//
// @test-inputs: ../lib/program/lane-launch.js ../lib/session-restore.js ../lib/park-fresh-relaunch.js ../lib/remote-submission-status.js ../lib/launch-model-override.js

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const {
  buildLaneArgv,
  launchLaneSession,
  laneBriefClientMessageId,
  laneBriefPointerText,
  laneBriefLaunchPrompt,
  LANE_BRIEF_ARGV_MAX_BYTES,
} = require('../lib/program/lane-launch');
const { insertBeforeCodexResume } = require('../lib/launch-model-override');
const { resolveRestoreArgsFromAgentSessions } = require('../lib/session-restore');
const { freshRelaunchArgs } = require('../lib/park-fresh-relaunch');
const { createRemoteSubmissionStatusWriter } = require('../lib/remote-submission-status');

const BRIEF = [
  'Lane brief: lane-alpha.',
  '',
  '## Scope',
  'Land the alpha piece.',
].join('\n');

const INPUT = Object.freeze({
  ticketId: 'lane_abc123',
  title: 'oss/lane-alpha',
  cwd: '/repo',
  harness: 'claude-code',
  model: 'claude-opus-5-5',
  briefText: BRIEF,
});

// H-7-safe: every temp dir is created by mkdtempSync under os.tmpdir() and removed by the test that
// made it — never inside the repository, never the live data dir.
function ownedTempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-lane-brief-'));
  t.after(() => { fs.rmSync(dir, { recursive: true, force: true }); });
  return dir;
}

/**
 * The launch deps of one lane launch. `submitPrompt` is present ON PURPOSE: deleted the typed
 * path, so a call to it is a regression, and every test in this file asserts it stayed at zero.
 */
function launchDeps(over = {}) {
  const calls = { created: [], submitPrompt: [], records: [], watches: [] };
  const deps = {
    createSession: async (msg) => { calls.created.push(msg); return { id: msg.id }; },
    submitPrompt: async (args) => { calls.submitPrompt.push(args); return { ok: true }; },
    recordBriefSubmission: async (args) => { calls.records.push(args); return { message_id: args.messageId }; },
    // The delivery watch (lib/program/lane-brief-ack.js). Stubbed here so this file's launch
    // paths report no `brief_watch_error`; tests/lane-brief-ack.test.js owns its behaviour.
    watchBriefDelivery: async (args) => { calls.watches.push(args); return {}; },
    newSessionId: () => 'sess-lane-1',
    resolveGitCommonDir: async () => '',
    ...over,
  };
  return { deps, calls };
}

// --- the brief is the last positional, every flag before it, never a `--` -------------------

test('claude: the brief is the last operand, after the model/effort flags, with no -- terminator', () => {
  const built = buildLaneArgv({ harness: 'claude-code', model: 'claude-opus-5-5', effort: 'high', launchPrompt: BRIEF });
  assert.equal(built.applied, true);
  assert.equal(built.args[built.args.length - 1], BRIEF, 'the brief must be the LAST operand');
  assert.deepEqual(built.args, ['--model', 'claude-opus-5-5', '--effort', 'high', BRIEF]);
  assert.equal(built.args.includes('--'), false, 'never insert a -- terminator (resolve-launch-params declines its hook)');
});

test('codex: the lane posture block stays before the brief, and the brief is still last', () => {
  const built = buildLaneArgv({
    harness: 'codex-cli', model: 'gpt-6.1-sol', effort: 'high', ticketId: 'lane_abc123',
    gitCommonDir: '/repo/.git', launchPrompt: BRIEF,
  });
  assert.equal(built.applied, true);
  assert.equal(built.args[built.args.length - 1], BRIEF, 'the brief must be the LAST operand');
  // Every flag the builder places is BEFORE it: the sandbox/approval pair, the feature pin, the model
  // and effort flags, the compaction cap, and --add-dir.
  assert.deepEqual(built.args, [
    '--sandbox', 'workspace-write', '--ask-for-approval', 'on-request',
    '-c', 'features.default_mode_request_user_input=false',
    '-m', 'gpt-6.1-sol', '-c', 'model_reasoning_effort=high',
    '-c', 'model_auto_compact_token_limit=250000',
    '--add-dir', '/repo/.git',
    BRIEF,
  ]);
  assert.equal(built.args.includes('--'), false);
});

// Regression: a ROUTED codex program lane is spawned by composing the lane
// builder with the lead-route transform. The transform anchored its `-c`/`-m` block on a value-flag
// table that omitted `--add-dir`, so it landed BETWEEN `--add-dir` and its directory and codex exited
// 2 in 0.2 s ("a value is required for '--add-dir <DIR>' but none was supplied"). This drives the
// REAL pieces -- buildLaneArgv then insertBeforeCodexResume -- so the whole argv is composed as the
// launch path composes it.
test('routed codex lane keeps --add-dir paired with its directory and the brief last', () => {
  const built = buildLaneArgv({
    harness: 'codex-cli', model: 'M', ticketId: 'lane_x', gitCommonDir: '/repo/.git',
    launchPrompt: 'Read the brief and report.',
  });
  assert.equal(built.applied, true);
  const args = insertBeforeCodexResume(built.args, ['-c', 'model_provider="ctm-lead"', '-m', 'M']);
  const addDirIdx = args.indexOf('--add-dir');
  const dirIdx = args.indexOf('/repo/.git');
  assert.ok(addDirIdx >= 0, 'the lane argv carries --add-dir');
  assert.equal(dirIdx, addDirIdx + 1, 'the directory immediately follows --add-dir');
  assert.equal(args[args.length - 1], 'Read the brief and report.', 'the brief stays the last operand');
  assert.equal(args.slice(addDirIdx + 1, dirIdx).includes('-c'), false, 'no -c sits between --add-dir and its directory');
});

test('launchLaneSession hands the brief to the create as the last arg for both harnesses', async () => {
  for (const [harness, cmd] of [['claude-code', 'claude'], ['codex-cli', 'codex']]) {
    const { deps, calls } = launchDeps();
    const result = await launchLaneSession({ ...INPUT, harness }, deps);
    assert.equal(result.ok, true, `${harness}: the launch must succeed`);
    const msg = calls.created[0];
    assert.equal(msg.cmd, cmd);
    assert.equal(msg.args[msg.args.length - 1], BRIEF, `${harness}: the brief is the launch's last positional`);
    assert.equal(msg.args.includes('--'), false, `${harness}: no -- terminator`);
    assert.equal(calls.submitPrompt.length, 0, `${harness}: nothing may be typed into the PTY`);
  }
});

test('a brief the CLI could misread is refused with brief_not_argv_safe and no session is created', async () => {
  // `-` leading, single bare word, and whitespace-only are the three operand shapes launchPromptArgv refuses.
  for (const bad of ['-read the file', 'oneword', '   ']) {
    const built = buildLaneArgv({ harness: 'claude-code', model: 'm', launchPrompt: bad });
    assert.equal(built.applied, false, `${JSON.stringify(bad)} must not build an argv`);
    assert.equal(built.reason, 'prompt_not_argv_safe');
  }
  const { deps, calls } = launchDeps();
  const result = await launchLaneSession({ ...INPUT, briefText: '-read the whole file' }, deps);
  assert.equal(result.ok, false);
  assert.equal(result.code, 'brief_not_argv_safe');
  assert.equal(calls.created.length, 0, 'a refused argv must not create a session');
});

test('a caller that passes no launchPrompt keeps the flag-only argv (relaunch/adopt callers)', () => {
  const built = buildLaneArgv({ harness: 'claude-code', model: 'claude-opus-5-5' });
  assert.deepEqual(built.args, ['--model', 'claude-opus-5-5']);
  assert.equal(built.applied, true);
});

// --- nothing is typed; the row is still recorded --------------------------------------------

test('the lane path never calls submitPrompt, and records the lane-brief row with its mode', async () => {
  const { deps, calls } = launchDeps();
  const result = await launchLaneSession(INPUT, deps);
  assert.equal(result.ok, true);
  assert.equal(calls.submitPrompt.length, 0, 'deps.submitPrompt must never be called by the lane path');
  assert.equal(calls.records.length, 1, 'exactly one submission record');
  assert.deepEqual(calls.records[0], {
    sessionId: 'sess-lane-1',
    ticketId: 'lane_abc123',
    text: BRIEF,
    mode: 'argv',
    messageId: 'lane-brief-lane_abc123',
  });
  assert.equal(laneBriefClientMessageId('lane_abc123'), 'lane-brief-lane_abc123');
  assert.deepEqual(result.brief_delivery, { mode: 'argv', message_id: 'lane-brief-lane_abc123' });
  assert.equal(result.brief_record_error, undefined, 'a recorded row reports no error');
});

test('a record failure is REPORTED, never thrown: the session keeps running with its brief', async () => {
  const { deps } = launchDeps({
    recordBriefSubmission: async () => { throw new Error('db is read-only'); },
  });
  const result = await launchLaneSession(INPUT, deps);
  assert.equal(result.ok, true, 'the launch itself succeeded');
  assert.equal(result.ctm_session_id, 'sess-lane-1');
  assert.deepEqual(result.brief_delivery, { mode: 'argv', message_id: 'lane-brief-lane_abc123' });
  assert.equal(result.brief_record_error, 'db is read-only');
});

test('a recorder that writes no row is reported too, and a missing dep is named', async () => {
  const nulled = launchDeps({ recordBriefSubmission: async () => null });
  const noRow = await launchLaneSession(INPUT, nulled.deps);
  assert.equal(noRow.ok, true);
  assert.equal(noRow.brief_record_error, 'the submission record was not created');

  const missing = launchDeps({ recordBriefSubmission: undefined });
  const noDep = await launchLaneSession(INPUT, missing.deps);
  assert.equal(noDep.ok, true);
  assert.equal(noDep.brief_record_error, 'deps.recordBriefSubmission is not configured');
});

// --- status vocabulary: `launched_with_prompt` is sent-class, and never final -----------------

/**
 * The REAL status writer (lib/remote-submission-status.js#createRemoteSubmissionStatusWriter) with the
 * minimum deps it demands — the same harness shape tests/submit-prompt-contract.test.js uses for the
 * other sent-class statuses.
 */
function statusWriterHarness() {
  const db = {};
  const session = { id: 'sess-lane-1' };
  const current = { db, dbPath: '/fixture/lane-brief.db', instanceId: 'status-instance', session };
  const updates = [];
  const diagnostics = [];
  const frames = [];
  const writer = createRemoteSubmissionStatusWriter({
    getDb: () => current.db, getDbPath: () => current.dbPath,
    getInstanceId: () => current.instanceId, getSession: () => current.session,
    updateRemoteSubmission: async (...args) => { updates.push(args); return { message_id: args[1], ...args[2] }; },
    publicSubmission: (row) => row,
    remoteSubmissionIdentity: async () => null,
    broadcastSubmissionStatus: (args) => frames.push({ kind: 'private', args }),
    broadcastLegacyLoopbackStatus: (...args) => frames.push({ kind: 'legacy', args }),
    isWebPromptSubmission: (row) => row?.message_type === 'web.submit_prompt',
    submitterMap: new Map(), redact: (value) => value,
    buildPromptStatus: (...args) => ({ type: 'submit-prompt-status', status: args[2] }),
    broadcastPromptStatus: (...args) => ({ type: 'submit-prompt-status', status: args[2] }),
    counters: { increment() {} }, runtimeResultForStatus: () => '', recordRuntimeInputResult() {},
    recordSessionDiagnostic: (...args) => diagnostics.push(args), send() {}, clients: () => new Set(),
    broadcastAll: (payload) => frames.push({ kind: 'all', payload }), errorSink: { report() {} },
    isRootDeliveryJobLifetimeCurrent: (lifetime) => lifetime?.current === true,
  });
  return { writer, updates, diagnostics, frames };
}

test('status vocabulary: launched_with_prompt stays NON-final with accepted_at NULL', async () => {
  const harness = statusWriterHarness();
  const row = await harness.writer('sess-lane-1', 'lane-brief-lane_abc123', 'launched_with_prompt', {
    reason: 'launched_with_prompt', message: 'CTM launched this session with its lane brief as the launch prompt.',
    source: 'program-lane',
  });
  assert.ok(row, 'the status must be written, not refused');
  assert.equal(harness.updates.length, 1);
  assert.equal(harness.updates[0][2].status, 'launched_with_prompt');
  // `accepted_at` means "the TRANSCRIPT shows the brief" — stamps it as
  // durable_user_message_seen. A launch is not proof the TL read the brief, so it must NOT stamp it.
  assert.equal(harness.updates[0][2].acceptedAt, null, 'a launch-class status never stamps accepted_at');
  assert.equal(harness.updates[0][2].lastError, '', 'it is not a failure status either');
  assert.equal(harness.updates[0][2].result.source, 'program-lane');
  // NON-final: the reader-side vocabulary the observer consults lives in
  // server/init/06.js#REMOTE_SUBMISSION_FINAL_STATUSES, which deliberately does not list this status
  // (verified by reading it — not asserted from source text), so its delivery watch can still move
  // the same row on to durable_user_message_seen.
  assert.equal(harness.diagnostics.at(-1)[1], 'remote-submission-status');

  // The contrast that pins: the transcript-proven status DOES stamp it.
  const proof = statusWriterHarness();
  await proof.writer('sess-lane-1', 'lane-brief-lane_abc123', 'durable_user_message_seen', { reason: 'durable_row' });
  assert.ok(proof.updates[0][2].acceptedAt, 'durable_user_message_seen is the status that carries accepted_at');
});

// --- the size bound and the file fallback ---------------------------------------------------

test('at or under the cap the brief itself is the positional (argv mode, no file)', async (t) => {
  const dir = ownedTempDir(t);
  const under = await laneBriefLaunchPrompt({ ticketId: 'lane_x', briefText: BRIEF, dataDir: dir });
  assert.deepEqual(under, { prompt: BRIEF, mode: 'argv', filePath: null });

  // The boundary is BYTES: exactly LANE_BRIEF_ARGV_MAX_BYTES rides argv, one more rides the file.
  const exact = await laneBriefLaunchPrompt({ ticketId: 'lane_x', briefText: 'a'.repeat(LANE_BRIEF_ARGV_MAX_BYTES), dataDir: dir });
  assert.equal(exact.mode, 'argv');
  assert.equal(Buffer.byteLength(exact.prompt, 'utf8'), LANE_BRIEF_ARGV_MAX_BYTES);
  assert.equal(fs.existsSync(path.join(dir, 'lane-briefs')), false, 'the argv branch writes nothing');

  const over = await laneBriefLaunchPrompt({ ticketId: 'lane_x', briefText: 'a'.repeat(LANE_BRIEF_ARGV_MAX_BYTES + 1), dataDir: dir });
  assert.equal(over.mode, 'file');
  assert.equal(fs.readFileSync(over.filePath, 'utf8'), 'a'.repeat(LANE_BRIEF_ARGV_MAX_BYTES + 1));
});

test('an over-cap brief goes to <dataDir>/lane-briefs/<ticket>.md at 0600 (dir 0700)', async (t) => {
  const dir = ownedTempDir(t);
  const text = `${'x'.repeat(LANE_BRIEF_ARGV_MAX_BYTES)} tail`;
  const launch = await laneBriefLaunchPrompt({ ticketId: 'lane_abc123', briefText: text, dataDir: dir });
  assert.equal(launch.mode, 'file');
  assert.equal(launch.prompt, laneBriefPointerText(launch.filePath));
  assert.equal(launch.prompt.startsWith('Your lane brief is in '), true);
  assert.equal(launch.prompt.endsWith('. Read the whole file first and follow it as your brief.'), true);
  assert.equal(launch.filePath, path.join(dir, 'lane-briefs', 'lane_abc123.md'));
  // The brief is on disk byte-for-byte, unreadable to anyone but the owner.
  assert.equal(fs.readFileSync(launch.filePath, 'utf8'), text);
  assert.equal(fs.statSync(launch.filePath).mode & 0o777, 0o600, 'the brief file is 0600');
  assert.equal(fs.statSync(path.dirname(launch.filePath)).mode & 0o777, 0o700, 'the lane-briefs dir is 0700');
  // No temp file survives the atomic write.
  assert.deepEqual(fs.readdirSync(path.dirname(launch.filePath)), ['lane_abc123.md']);
});

test('a hostile ticket id cannot name a path outside <dataDir>/lane-briefs', async (t) => {
  const dir = ownedTempDir(t);
  const launch = await laneBriefLaunchPrompt({
    ticketId: '../../etc/passwd', briefText: 'y'.repeat(LANE_BRIEF_ARGV_MAX_BYTES + 10), dataDir: dir,
  });
  assert.equal(path.dirname(launch.filePath), path.join(dir, 'lane-briefs'));
  // `[^A-Za-z0-9_-]` -> `_`, so neither `.` nor `/` can survive into the file name.
  assert.equal(path.basename(launch.filePath), '______etc_passwd.md');
});

test('launchLaneSession passes the POINTER as the positional in file mode (never the brief text)', async (t) => {
  const dir = ownedTempDir(t);
  const text = `${'z'.repeat(LANE_BRIEF_ARGV_MAX_BYTES)} tail`;
  const briefFile = path.join(dir, 'lane-briefs', `${INPUT.ticketId}.md`);
  const { deps, calls } = launchDeps({ dataDir: dir });
  const result = await launchLaneSession({ ...INPUT, briefText: text }, deps);
  assert.equal(result.ok, true);
  assert.equal(result.brief_delivery.mode, 'file');
  const args = calls.created[0].args;
  assert.equal(args[args.length - 1], laneBriefPointerText(briefFile));
  assert.equal(args.includes(text), false, 'the over-cap brief must not ride the argv');
  assert.equal(fs.readFileSync(briefFile, 'utf8'), text);
  assert.deepEqual(calls.records[0], {
    sessionId: 'sess-lane-1', ticketId: INPUT.ticketId, text, mode: 'file',
    messageId: 'lane-brief-lane_abc123',
  });
});

// --- restore and resume never replay the brief ----------------------------------------

/** A core-DB double that answers the ONE read lib/session-restore.js makes: the ordered agent rows. */
function agentRowDb(rows) {
  return { prepare: () => ({ all: () => rows }) };
}

test('a RESUMED lane session gets the provider resume argv only — the brief is not in it', () => {
  for (const [agentType, provider, resumeArgs] of [
    ['claude', 'claude', ['--resume', 'agent-sess-1']],
    ['codex', 'codex', ['resume', 'agent-sess-1']],
  ]) {
    // The stored startup task carries the CREATE argv — the one buildLaneArgv produced, brief included.
    const storedArgs = buildLaneArgv({ harness: `${agentType === 'claude' ? 'claude-code' : 'codex-cli'}`, model: 'm', launchPrompt: BRIEF }).args;
    assert.equal(storedArgs.includes(BRIEF), true, 'precondition: the stored create argv carries the brief');

    const choice = resolveRestoreArgsFromAgentSessions({
      db: agentRowDb([{
        agent_session_id: 'agent-sess-1', provider, file_size: 128, jsonl_path: '',
      }]),
      task: { ctm_session_id: 'sess-lane-1', args: storedArgs },
      agentType,
    });
    assert.equal(choice.source, 'agent_sessions');
    assert.deepEqual(choice.args, resumeArgs, `${agentType}: the resume argv is the provider spec, nothing else`);
    assert.equal(choice.args.includes(BRIEF), false, `${agentType}: the brief must never be replayed on resume`);
    assert.equal(choice.args.includes('--'), false);
  }
});

test('the fresh-relaunch path is the only one that copies the stored argv, and it refuses a resume form', () => {
  const storedArgs = buildLaneArgv({ harness: 'claude-code', model: 'm', launchPrompt: BRIEF }).args;
  const storedTask = { cmd: 'claude', args: storedArgs };

  // Nothing to resume (park's freshness ladder said so): the relaunched process is a NEW provider
  // session with no context, so the brief rides the stored argv into it. This is a fresh launch, not
  // the resume the rule forbids — the resume argv above never carries it.
  const fresh = freshRelaunchArgs({
    agentType: 'claude', storedTask, sessionCmd: 'claude', sessionId: 'sess-lane-1', resumeId: 'sess-lane-1',
  });
  assert.deepEqual(fresh.args, storedArgs);
  assert.equal(fresh.args.includes(BRIEF), true);

  // A stored argv that already names a conversation is NOT a fresh launch: the rule refuses, so
  // today's resume path (→ the provider resume spec, asserted above) stands and the brief is dropped.
  for (const resumeForm of ['--resume', '-r', '--continue', '-c']) {
    assert.equal(freshRelaunchArgs({
      agentType: 'claude', storedTask: { cmd: 'claude', args: [resumeForm, 'agent-sess-1', BRIEF] },
      sessionCmd: 'claude', sessionId: 'sess-lane-1', resumeId: 'sess-lane-1',
    }), null, `${resumeForm}: a resume argv is never rebuilt from the stored launch args`);
  }
  assert.equal(freshRelaunchArgs({
    agentType: 'codex', storedTask: { cmd: 'codex', args: ['resume', 'agent-sess-1', BRIEF] },
    sessionCmd: 'codex', sessionId: 'sess-lane-1', resumeId: 'agent-sess-1',
  }), null);
});
