'use strict';

// Slow acceptance for the routed-history handoff.
//
// A GPT Codex lead whose LAST compaction holds an OpenAI-encrypted `compaction` item cannot carry
// that ciphertext to a routed target model. The decision is that the SOURCE GPT model
// writes a plaintext handoff summary before the switch:
//
//   lib/codex-source-handoff.js drives a REAL `codex app-server` ephemeral fork
//          (`thread/fork {ephemeral:true, excludeTurns:true}` + one `turn/start`) and returns the
//          model's plaintext answer. A >=200 character answer is `ok:true` AND leaves the rollout
//          file set byte-identical (the fork persists no rollout); a short answer is `handoff_empty`;
//          an abort mid-turn is `transition_cancelled` and leaves no reader behind.
//
//   lib/native-history-control.js `forkCheckpoint({...}, {handoff})` persists the marker as
//          ONE developer message inside the forked thread, cold resume still passes, and
//          lib/history-transition-read-op.js `verifyCodexTransitionFork` accepts the fork only when
//          the readback proves the exact handoff text that covers the sealed compaction digest.
//
// NOTHING HERE TOUCHES THE REAL ~/.codex OR THE LIVE APP: every home/config/rollout path lives under
// the harness temp root, the source turn reaches a loopback fixture upstream, and the handoff turn
// reaches a second loopback fixture upstream written into that temp config.toml.
//
// The hermetic aggregate runner (bin/run-test-suite.js) sets CTM_TEST_AGENT_LAUNCH_DISABLED=1 and
// shadows the agent binaries with blocking stubs, so every test here SKIPS (never fails) there. Run
// it explicitly outside that env for the real proof:
//   node ../../tools/with-test-slots.js -- node --test tests-slow/codex-handoff-transition.test.js
// It also skips when the installed `codex` binary is absent or its version is unreadable, so a
// machine without a usable CLI stays green. Table absence is never a skip.

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const Database = require('better-sqlite3');
const { execFileSync } = require('node:child_process');

const { CODEX, createHarness } = require('../tests/helpers/provider-transition-harness');
// The Claude-native wire proof:
// the installed-native-Claude counterpart harness, used by the appended 'Claude native routed
// continuation' test below.
const {
  SYNTHETIC, ROUTED_WIRE_MODEL, COMPLETION_TEXT,
  claudeNativeSkipReason, createClaudeHistoryResumeHarness,
} = require('../tests/helpers/claude-history-resume-harness');
const { writeSourceHandoff, HANDOFF_MIN_CHARS } = require('../lib/codex-source-handoff');
const { createCodexNativeHistoryControl, handoffMessage } = require('../lib/native-history-control');
const { summarizeCodexHistoryRecords, verifyCodexTransitionFork } = require('../lib/history-transition-read-op');
const { readNativeHistoryPrefix } = require('../lib/codex-native-history-prefix');
const { CODEX_CONTROL_ADAPTER } = require('../lib/codex-harness-qualification');
const codexPaths = require('../lib/codex-paths');

const ROUTED_MODEL = 'deepseek-v4p1-flash';
const NATIVE_MODEL = 'gpt-6.1-sol';
// The version every real recipe records is the ACTUAL probed binary version (read once in
// realCodexSkip), never a table constant. An unmeasured release is not a skip condition.
let INSTALLED_CODEX_VERSION = '';

function realCodexSkip() {
  if (process.env.CTM_TEST_AGENT_LAUNCH_DISABLED === '1') {
    return 'real provider CLI disabled in the hermetic aggregate suite';
  }
  try {
    const output = execFileSync(CODEX, ['--version'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
    const version = output.match(/\d+\.\d+\.\d+/)?.[0] || '';
    // Never skip for table absence. Only an UNREADABLE version skips, because the
    // recipes below must record real measured provenance.
    if (!version) return `installed Codex version is unparseable (${output.slice(0, 80)})`;
    INSTALLED_CODEX_VERSION = version;
    return false;
  } catch { return `installed Codex is unavailable at ${CODEX}`; /* expected: a host without the CLI skips this opt-in proof */ }
}

function jsonLines(stdout) {
  return stdout.split('\n').filter(Boolean)
    .map((line) => { try { return JSON.parse(line); } catch { return null; } }).filter(Boolean);
}

function threadRollout(harness, threadId) {
  return harness.rolloutFiles().find(({ events }) => events.some((event) => event.type === 'session_meta' &&
    (event.payload?.id === threadId || event.payload?.thread_id === threadId)));
}

function sha256(value) { return crypto.createHash('sha256').update(value).digest('hex'); }

// The observable rollout-file identity: file name plus bytes. Comparing the whole set (not just the
// count) is what proves the ephemeral handoff fork persisted no transcript of its own.
function rolloutSignature(harness) {
  return harness.rolloutFiles().map(({ file, sha256: digest }) => ({ file: path.basename(file), sha256: digest }))
    .sort((left, right) => left.file.localeCompare(right.file));
}

// A loopback Responses upstream that either answers with `text` or never answers at all, so the
// abort path can be observed through the TCP connection it leaves open.
function startHandoffUpstream(t) {
  const state = { text: '', hang: false, responseRequests: 0, openResponses: 0 };
  const server = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (chunk) => { raw += chunk; });
    req.on('end', () => {
      if (!req.url.endsWith('/responses')) {
        res.writeHead(200, { 'content-type': 'application/json' });
        return res.end('{}');
      }
      state.responseRequests += 1;
      state.openResponses += 1;
      let released = false;
      const release = () => { if (released) return; released = true; state.openResponses -= 1; };
      res.on('close', release);
      res.on('error', release);
      if (state.hang) return;
      const id = `resp_handoff_${state.responseRequests}`;
      const item = { type: 'message', id: `${id}_msg`, role: 'assistant', status: 'completed',
        content: [{ type: 'output_text', text: state.text, annotations: [] }] };
      const send = (type, fields) => res.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...fields })}\n\n`);
      send('response.created', { response: { id, status: 'in_progress', output: [] } });
      send('response.output_item.done', { outputIndex: 0, item });
      send('response.completed', { response: { id, status: 'completed', output: [item],
        usage: { input_tokens: 64, output_tokens: 64, total_tokens: 128 } } });
      res.end();
    });
  });
  const listening = new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const handle = { state, waitUntil: (predicate, timeoutMs = 20000) => new Promise((resolve) => {
    const started = Date.now();
    const poll = () => {
      if (predicate()) return resolve(true);
      if (Date.now() - started > timeoutMs) return resolve(false);
      return setTimeout(poll, 50);
    };
    poll();
  }), close: () => new Promise((resolve) => {
    server.closeAllConnections?.();
    server.close(() => resolve());
  }) };
  t.after(() => handle.close());
  return listening.then(async () => {
    handle.port = server.address().port;
    handle.url = `http://127.0.0.1:${handle.port}`;
    return handle;
  });
}

// The handoff turn is started by `codex app-server` with no argv override, so it reads the temp
// CODEX_HOME's config.toml. The source turn is unaffected: the harness passes its own
// `-c openai_base_url=...` on argv, which wins over the file.
function pointCodexHomeAt(home, baseUrl) {
  fs.writeFileSync(path.join(home, 'config.toml'), `openai_base_url = ${JSON.stringify(`${baseUrl}/v1`)}\n`);
}

async function sourceCheckpoint(harness, prompt = 'source checkpoint for the handoff proof') {
  const sourceRun = await harness.run([...harness.nativeArgsFor(NATIVE_MODEL), prompt]);
  assert.equal(sourceRun.code, 0, `${sourceRun.stderr}\n${sourceRun.stdout.slice(-1000)}`);
  const sourceThreadId = jsonLines(sourceRun.stdout).find((event) => event.type === 'thread.started')?.thread_id;
  assert.ok(sourceThreadId, 'native source thread id exists');
  const rollout = threadRollout(harness, sourceThreadId);
  assert.ok(rollout?.file, `canonical source rollout exists for ${sourceThreadId}`);
  const turnContext = rollout.events.findLast((event) => event.type === 'turn_context')?.payload;
  assert.ok(turnContext?.turn_id, 'the source run left a completed native turn checkpoint');
  return { sourceThreadId, rollout, turnContext, lastTurnId: turnContext.turn_id };
}

function handoffSource(harness) {
  return { executablePath: CODEX, homeDir: harness.root, codexHome: harness.home,
    workingDirectory: harness.cwd, tmpDir: os.tmpdir() };
}

test('a long native answer is a usable handoff and the ephemeral fork persists no rollout', { skip: realCodexSkip() }, async (t) => {
  const harness = await createHarness(t);
  const upstream = await startHandoffUpstream(t);
  upstream.state.text = 'Handoff summary. The source lead lists the remaining work in plaintext. '
    + 'Files changed: lib/codex-source-handoff.js, lib/native-history-control.js. '
    + 'Next action: inject the summary into the forked target thread as one developer message. '
    + 'No tools were called; this answer exists only so the length contract is exercised end to end.';
  assert.ok(upstream.state.text.length >= HANDOFF_MIN_CHARS, 'fixture answer clears the minimum length');
  pointCodexHomeAt(harness.home, upstream.url);
  const { sourceThreadId, lastTurnId } = await sourceCheckpoint(harness);
  const filesBefore = rolloutSignature(harness);
  const written = await writeSourceHandoff(handoffSource(harness), { sourceThreadId, lastTurnId },
    { signal: new AbortController().signal });
  assert.equal(written.ok, true, JSON.stringify(written));
  assert.equal(written.text, upstream.state.text.trim(), 'the returned summary is the model answer, verbatim');
  assert.equal(written.textSha256, sha256(written.text));
  assert.equal(written.text.includes('<ctm_handoff'), false, 'the source answer never carries the marker itself');
  assert.ok(written.turnId, 'the ephemeral turn identity is reported');
  // `thread/fork` performs no inference of its own; the requests below are the ONE handoff turn the
  // caller asked for (the installed CLI may re-issue a request while it settles the turn).
  assert.ok(upstream.state.responseRequests >= 1, 'the handoff turn reached the source model');
  assert.deepEqual(rolloutSignature(harness), filesBefore,
    'the ephemeral handoff fork wrote no rollout file: the set is byte-identical before and after');
});

test('a short native answer is refused as handoff_empty', { skip: realCodexSkip() }, async (t) => {
  const harness = await createHarness(t);
  // The harness fixture upstream answers with the 15-character `fixture complete`, which is far
  // below the contract minimum -- no extra plumbing is needed to reach the refusal.
  const { sourceThreadId, lastTurnId } = await sourceCheckpoint(harness);
  const filesBefore = rolloutSignature(harness);
  const written = await writeSourceHandoff(handoffSource(harness), { sourceThreadId, lastTurnId },
    { signal: new AbortController().signal });
  assert.equal(written.ok, false, JSON.stringify(written));
  assert.equal(written.reason, 'handoff_empty');
  assert.deepEqual(rolloutSignature(harness), filesBefore, 'a refused handoff persists no rollout either');
});

test('aborting mid-turn returns transition_cancelled and leaves no reader behind', { skip: realCodexSkip() }, async (t) => {
  const harness = await createHarness(t);
  const upstream = await startHandoffUpstream(t);
  upstream.state.hang = true;
  pointCodexHomeAt(harness.home, upstream.url);
  const { sourceThreadId, lastTurnId } = await sourceCheckpoint(harness);
  const filesBefore = rolloutSignature(harness);
  const controller = new AbortController();
  const pending = writeSourceHandoff(handoffSource(harness), { sourceThreadId, lastTurnId },
    { signal: controller.signal });
  assert.equal(await upstream.waitUntil(() => upstream.state.responseRequests > 0), true,
    'the handoff turn reached the loopback upstream before the abort');
  controller.abort();
  const written = await pending;
  assert.equal(written.ok, false, JSON.stringify(written));
  assert.equal(written.reason, 'transition_cancelled');
  // `writeSourceHandoff` awaits `rpc.close()` before it returns, and the bounded RPC terminates the
  // child (SIGTERM, then SIGKILL after the grace period, awaiting the close event), so the socket
  // the app-server held must be gone once the promise settles.
  assert.equal(await upstream.waitUntil(() => upstream.state.openResponses === 0, 10000), true,
    `the aborted app-server closed its upstream connection (open=${upstream.state.openResponses})`);
  assert.deepEqual(rolloutSignature(harness), filesBefore, 'the aborted fork persists no rollout');
});

// The sealed-compaction half of the checkpoint proof is synthesised: a real OpenAI ciphertext cannot be produced
// through a fixture upstream, and a `compacted` record is the only native shape that carries one.
// The synthetic record is ordered exactly like the real sequence (the sealed compaction precedes the
// plaintext handoff that covers it) and carries `last_turn_id`, which is what the readback uses to
// recover the checkpoint once a compaction has reset the window.
function sealedCompactionRecord(ciphertext, lastTurnId) {
  return { type: 'compacted', payload: { comp_hash: 'fixture-compaction', last_turn_id: lastTurnId,
    replacement_history: [{ type: 'text', text: 'fixture pre-window digest' },
      { type: 'compaction', id: 'compaction-fixture', encrypted_content: ciphertext }] } };
}

function readRecords(file) {
  return fs.readFileSync(file, 'utf8').split('\n').filter((line) => line.trim()).map((line) => JSON.parse(line));
}

// Native rollouts number every record and the readback requires contiguous ordinals (n, n+1, ...),
// so a fixture record has to be numbered and the following gap closed before the file is read again.
function writeRecords(file, records) {
  records.forEach((record, index) => { record.ordinal = index; });
  fs.writeFileSync(file, `${records.map((record) => JSON.stringify(record)).join('\n')}\n`);
}

// The installed CLI keeps writing thread-scoped `event_msg` records after the injection, so the
// handoff is anchored by identity (the one developer message), not by file position.
function isDeveloperMarker(event) {
  return event.type === 'response_item' && event.payload?.type === 'message' && event.payload?.role === 'developer';
}

function developerMarkers(rollout) {
  return rollout.events.filter(isDeveloperMarker);
}

function policyRevision(values) {
  return sha256(JSON.stringify([...values].sort()));
}

function nativeRecipes(harness, turnContext, catalogPath) {
  const nativeSandbox = turnContext.sandbox_policy;
  const sandboxPolicy = {
    type: nativeSandbox.type,
    networkAccess: nativeSandbox.network_access === true,
    writableRootsRevision: Array.isArray(nativeSandbox.writable_roots) ? policyRevision(nativeSandbox.writable_roots) : null,
    allowedDomainsRevision: Array.isArray(nativeSandbox.allowed_domains) ? policyRevision(nativeSandbox.allowed_domains) : null,
  };
  return {
    sandboxPolicy,
    sourceRecipe: { controlAdapterVersion: CODEX_CONTROL_ADAPTER, programVersion: INSTALLED_CODEX_VERSION,
      cyberAccessProgram: null, approvalPolicy: turnContext.approval_policy, sandboxPolicy,
      executablePath: CODEX, codexHome: harness.home, homeDir: harness.root,
      workingDirectory: harness.cwd, tmpDir: os.tmpdir() },
    targetRecipe: { harness: 'codex-cli', harnessVersion: INSTALLED_CODEX_VERSION, providerId: 'ctm-worker',
      providerName: 'CTM Worker', proxyPort: harness.port, alias: 'worker0', authEnvKey: 'CTM_WORKER_TOKEN',
      modelId: ROUTED_MODEL, catalogPath, cyberAccessProgram: null,
      approvalPolicy: turnContext.approval_policy, sandboxMode: nativeSandbox.type, sandboxPolicy },
  };
}

test('the fork carries the source handoff and the verifier accepts exactly the covering digest', { skip: realCodexSkip() }, async (t) => {
  const harness = await createHarness(t);
  const { sourceThreadId, rollout: sourceRollout, turnContext, lastTurnId } = await sourceCheckpoint(harness);
  const digestBeforeFork = sourceRollout.sha256;
  const catalogPath = harness.writeCatalog(ROUTED_MODEL, 1048576);
  const recipes = nativeRecipes(harness, turnContext, catalogPath);
  const control = createCodexNativeHistoryControl({ sourceRecipe: recipes.sourceRecipe, targetRecipe: recipes.targetRecipe });

  const handoffText = 'Handoff summary. The source lead records the decisions and the next action '
    + 'that the routed target needs, in plaintext, because its own compaction history is sealed ciphertext.';
  const ciphertext = 'gAAAAABfixture-sealed-compaction-ciphertext';
  const sealedSha = sha256(ciphertext);
  const handoff = { compactionSha256: sealedSha, text: handoffText, sourceModel: NATIVE_MODEL };
  const fork = await control.forkCheckpoint({ sourceThreadId, lastTurnId, sourceGeneration: digestBeforeFork },
    { targetAuthToken: 'isolated-staged-auth', handoff });
  assert.notEqual(fork.targetThreadId, sourceThreadId, 'the fork owns a distinct native target thread');
  assert.equal(fork.coldResumeVerified, true, 'a fresh app-server process cold-resumes the forked target');
  t.diagnostic(`Native fork evidence source=${sourceThreadId} target=${fork.targetThreadId} lastTurn=${lastTurnId}`);
  assert.equal(threadRollout(harness, sourceThreadId).sha256, digestBeforeFork,
    'the fork left the source rollout bytes unchanged');

  const targetRollout = threadRollout(harness, fork.targetThreadId);
  assert.ok(targetRollout?.file, 'the fork has a canonical target rollout');
  const markers = developerMarkers(targetRollout);
  assert.equal(markers.length, 1, `the fork persisted exactly one injected developer message: ${JSON.stringify(markers)}`);
  const tail = markers[0];
  assert.equal(targetRollout.events.filter((event) => event.type === 'response_item').at(-1), tail,
    'no other response item follows the injected handoff');
  assert.equal(tail.payload?.type, 'message');
  assert.equal(tail.payload?.role, 'developer');
  assert.equal(tail.payload?.content?.[0]?.type, 'input_text');
  const markerText = tail.payload.content[0].text;
  assert.ok(markerText.startsWith(`<ctm_handoff compaction_sha256="${sealedSha}" source_model="${NATIVE_MODEL}">`),
    'the injected record opens at the handoff marker for the sealed digest');
  assert.ok(markerText.endsWith('\n</ctm_handoff>'), 'the injected record closes the handoff element');
  // The installed CLI adds its own id/metadata envelope around the injected item; the message body
  // the scanner reads is byte-identical to what the controller generated.
  assert.equal(markerText, handoffMessage(handoff).content[0].text,
    'the persisted handoff text is the controller-generated message verbatim');

  // The covering proof is read from the rollout, not from the inject call. With no sealed compaction
  // in this fork there is nothing to cover, so the readback reports no covering-text digest yet -- the
  // final block below re-reads the same rollout once the sealed history is present.
  const covering = summarizeCodexHistoryRecords(targetRollout.events, { threadId: fork.targetThreadId, generation: 'g' });
  assert.deepEqual(covering.encryptedCompactions, [],
    'this fork carries no sealed compaction yet, so the coverage guard is not yet exercised');
  assert.equal(covering.handoffTextSha256, null,
    'the readback withholds a covering-text digest when no sealed compaction needs covering');

  const transitionId = 'handoff-transition';
  const sessionId = 'handoff-session';
  const databasePath = path.join(harness.root, 'handoff.sqlite');
  const db = new Database(databasePath);
  t.after(() => db.close());
  db.exec(`CREATE TABLE agent_sessions (
    agent_session_id TEXT, provider_resume_id TEXT, provider TEXT, jsonl_path TEXT, ctm_session_id TEXT
  );
  CREATE TABLE coding_model_transitions (
    transition_id TEXT PRIMARY KEY, ctm_session_id TEXT, revision INTEGER, source_generation INTEGER,
    target_generation INTEGER, source_recipe_json TEXT, target_recipe_json TEXT, profile_fingerprint TEXT,
    state TEXT, checkpoint TEXT, reason TEXT, updated_at TEXT, request_json TEXT DEFAULT '{}'
  );`);
  const sourceRecipeForJournal = { id: `${transitionId}:source`, sessionId, providerThreadId: sourceThreadId,
    harness: 'codex-cli', providerId: 'openai', routeId: null, wireModelId: null, processGeneration: 1 };
  const targetRecipeForJournal = { ...sourceRecipeForJournal, id: `${transitionId}:target`,
    providerId: 'ctm-worker', routeId: 'worker0', wireModelId: ROUTED_MODEL, processGeneration: 2 };
  db.prepare('INSERT INTO agent_sessions VALUES (?,?,?,?,?)')
    .run(sourceThreadId, sourceThreadId, 'codex', sourceRollout.file, sessionId);
  db.prepare(`INSERT INTO coding_model_transitions
    (transition_id,ctm_session_id,revision,source_generation,target_generation,source_recipe_json,target_recipe_json,profile_fingerprint,state,request_json)
    VALUES (?,?,?,?,?,?,?,?,?,?)`)
    .run(transitionId, sessionId, 0, 1, 2, JSON.stringify(sourceRecipeForJournal),
      JSON.stringify(targetRecipeForJournal), null, 'handing_off',
      JSON.stringify({ modelId: ROUTED_MODEL, effort: null, scope: 'session', effortOnly: false }));

  const priorHome = process.env.HOME;
  const priorCodexHome = process.env.CODEX_HOME;
  const sessionHistory = require('../lib/session-history');
  sessionHistory._resetCodexRolloutIndexForTests();
  process.env.HOME = harness.root;
  process.env.CODEX_HOME = harness.home;
  t.after(() => {
    if (priorHome === undefined) delete process.env.HOME; else process.env.HOME = priorHome;
    if (priorCodexHome === undefined) delete process.env.CODEX_HOME; else process.env.CODEX_HOME = priorCodexHome;
    sessionHistory._resetCodexRolloutIndexForTests();
  });

  // What a real sealed source looks like: the compaction record is part of the history the fork
  // inherited, and the plaintext handoff was written after it.
  const sealed = sealedCompactionRecord(ciphertext, lastTurnId);
  writeRecords(sourceRollout.file, [...readRecords(sourceRollout.file), { ...sealed }]);
  const targetRecords = readRecords(targetRollout.file);
  const markerIndex = targetRecords.findIndex(isDeveloperMarker);
  assert.ok(markerIndex >= 0, 'the forked rollout carries the injected developer message');
  const [markerRecord] = targetRecords.splice(markerIndex, 1);
  writeRecords(targetRollout.file, [...targetRecords, { ...sealed }, markerRecord]);
  sessionHistory._resetCodexRolloutIndexForTests();
  const splicedTarget = threadRollout(harness, fork.targetThreadId);
  const spliced = summarizeCodexHistoryRecords(splicedTarget.events, { threadId: fork.targetThreadId, generation: 'g' });
  assert.deepEqual(spliced.encryptedCompactions, [sealedSha], 'the sealed compaction is tracked by digest');
  assert.equal(spliced.encrypted, false, 'a covered sealed compaction is not the blanket non-portable flag');
  assert.equal(spliced.handoffCovers, true, 'the plaintext handoff covers the sealed digest');
  assert.equal(spliced.handoffTextSha256, sha256(markerText), 'coverage is proven against the exact handoff text');
  assert.deepEqual(developerMarkers(splicedTarget).map((event) => event.payload.content[0].text), [markerText],
    'the sealed history sits in front of one unchanged handoff message');

  const storageRootReceipt = codexPaths.codexSessionsRootReceipt({ homeDir: harness.root, codexHomePath: harness.home });
  assert.ok(storageRootReceipt?.canonicalPath, 'the fixture captured a canonical Codex sessions-root receipt');
  {
    // The production reader (not the test's own JSONL parse) is the one the verifier uses, so the
    // fixture is proved against it directly before the verifier is asked.
    const probe = readNativeHistoryPrefix(splicedTarget.file, { expectedThreadId: fork.targetThreadId,
      storageRoots: [storageRootReceipt.canonicalPath] });
    assert.equal(probe.ok, true, JSON.stringify(probe));
    assert.deepEqual(probe.records.slice(-2).map((record) => record.type), ['compacted', 'response_item'],
      'the production reader sees the sealed compaction immediately in front of the handoff');
  }
  const sourceContentDigest = threadRollout(harness, sourceThreadId).sha256;
  const request = {
    db, transitionId, expectedRevision: 0, sessionId, sourceThreadId, sourceGeneration: 1, targetGeneration: 2,
    sourceCheckpointId: lastTurnId, sourceContentDigest, targetThreadId: fork.targetThreadId,
    storageRootReceipt, signal: new AbortController().signal,
  };
  const covered = await verifyCodexTransitionFork({ ...request,
    expectedHandoff: { compactionSha256: sealedSha, textSha256: sha256(markerText) } });
  assert.equal(covered.ok, true, JSON.stringify(covered));
  assert.equal(covered.targetSnapshot.handoffCovers, true);
  assert.deepEqual(covered.targetSnapshot.encryptedCompactions, [sealedSha]);
  assert.equal(covered.targetSnapshot.checkpoint.id, lastTurnId, 'the fork still owns the inherited checkpoint');

  // A digest that is not the covered one, a text digest that is not the persisted one, and an
  // omitted handoff all have to fail the same way -- trusting the inject call would accept a lost
  // or partial marker.
  const rejected = [
    await verifyCodexTransitionFork({ ...request }),
    await verifyCodexTransitionFork({ ...request,
      expectedHandoff: { compactionSha256: sha256('other-ciphertext'), textSha256: sha256(markerText) } }),
    await verifyCodexTransitionFork({ ...request,
      expectedHandoff: { compactionSha256: sealedSha, textSha256: sha256('other text') } }),
  ];
  for (const result of rejected) {
    assert.equal(result.complete, false, JSON.stringify(result));
    assert.equal(result.reason, 'fork_target_handoff_missing', JSON.stringify(result));
  }
});

// The Claude counterpart of the Codex proof above -- the INSTALLED native Claude CLI, in a
// temporary HOME/CLAUDE_CONFIG_DIR/cwd, resumed under a routed wire model through the PRODUCTION
// oauth-proxy and a loopback synthetic Chat upstream. Same harness contract as the Codex cases: the
// hermetic aggregate runner disables real CLI launches, so this skips there and runs only when asked
// for explicitly (never in --commit/--fast/--full):
//   node ../../tools/with-test-slots.js -- node --test tests-slow/codex-handoff-transition.test.js
// It also skips on a host without the installed CLI, so a machine without it stays green. A SKIP is
// never a qualification.
test('Claude native routed continuation: the installed CLI resumes the same thread, runs a real Read and preserves compacted history', { skip: claudeNativeSkipReason() }, async (t) => {
  const harness = await createClaudeHistoryResumeHarness(t);
  const run = await harness.runResumeReadTurn();
  assert.equal(run.code, 0, `${run.stderr}\n${run.stdout.slice(-2000)}`);
  assert.ok(run.parsed, `the CLI printed a JSON result: ${run.stdout.slice(0, 500)}`);

  // (1) The native result is the SAME session: the resume target, never a new/forked thread.
  assert.equal(run.parsed.session_id, harness.sessionId, 'the native CLI resumed the canonical thread');
  assert.equal(run.parsed.result, COMPLETION_TEXT, 'the routed upstream answer is the turn result');

  // (2) Every model request carried the SELECTED wire model -- a request that fell back to a native
  // Claude model would be a different (unqualified) transport.
  assert.ok(harness.requests.length >= 2, `the turn made at least a tool call and a completion request: ${harness.requests.length}`);
  assert.deepEqual([...new Set(harness.requests.map((body) => body.model))], [ROUTED_WIRE_MODEL],
    'every routed request selected the deepseek wire model');

  // (3) The real tool executed: the CLI read the synthetic temp file, and the result reached the
  // NEXT model request as an OpenAI-chat tool message.
  const toolResultRequest = harness.requests.find((body) => Array.isArray(body.messages)
    && body.messages.some((message) => message.role === 'tool' && message.tool_call_id === SYNTHETIC.freshToolCallId));
  assert.ok(toolResultRequest, 'the fresh Read result was sent on a later model request');
  assert.ok(JSON.stringify(toolResultRequest.messages).includes(SYNTHETIC.freshReadContents),
    'the tool result carries the file contents the CLI actually read');

  // (4) History projection: the compact summary, the historical tool pair and the visible text are
  // retained, while the incompatible signed reasoning and the image payload are absent from EVERY
  // request the upstream received. This harness drives the real CLI and the production proxy together,
  // so that absence is proved for the PAIR -- it is deliberately not attributed to one layer, because
  // nothing here can distinguish which of the two removed them. Originals stay on disk (checked below).
  const carriesSummary = harness.requests.find((body) => JSON.stringify(body).includes(SYNTHETIC.summary));
  assert.ok(carriesSummary, 'the compacted summary reached the routed upstream');
  const projected = JSON.stringify(carriesSummary);
  assert.ok(projected.includes(SYNTHETIC.toolResult), 'the historical tool result is retained');
  assert.ok(projected.includes(SYNTHETIC.visibleText), 'the visible historical text is retained');
  assert.ok(projected.includes(SYNTHETIC.imageNote), 'the image-bearing turn keeps its text');
  assert.ok(carriesSummary.messages.some((message) => message.role === 'tool'
    && message.tool_call_id === SYNTHETIC.historicalToolId), 'the historical tool result is a tool message');
  assert.ok(carriesSummary.messages.some((message) => message.role === 'assistant'
    && message.tool_calls?.some((call) => call.id === SYNTHETIC.historicalToolId)), 'the historical tool call is retained');
  const allRequests = JSON.stringify(harness.requests);
  assert.equal(allRequests.includes(SYNTHETIC.imagePayload), false, 'the base64 image payload was not forwarded');
  assert.equal(allRequests.includes(SYNTHETIC.thinkingSignature), false, 'the incompatible thinking signature was not forwarded');
  assert.equal(allRequests.includes(SYNTHETIC.thinkingText), false, 'the signed reasoning text was not forwarded');

  // (5) The stored native transcript is untouched: the summary/tool/image records survive on disk
  // for the next resume, which is the whole point of not migrating history.
  const stored = fs.readFileSync(harness.transcriptPath, 'utf8');
  for (const marker of [SYNTHETIC.summary, SYNTHETIC.toolResult, SYNTHETIC.visibleText, SYNTHETIC.thinkingSignature]) {
    assert.ok(stored.includes(marker), `the native transcript still holds ${marker}`);
  }
  t.diagnostic(`Claude native routed continuation evidence thread=${harness.sessionId} `
    + `requests=${harness.requests.length} models=${[...new Set(harness.requests.map((body) => body.model))].join(',')}`);
});
