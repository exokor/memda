'use strict';
// @test-inputs: ../../fixtures/usage-ledger/codex-forked.jsonl ../../fixtures/usage-ledger/codex-forked-2.jsonl
const S = require('../state');
const testList = require('../parts/01-test-list');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');



// Usage-ledger ingest tests.
//
// Synthetic transcripts written by the test under os.tmpdir() --
// no real transcript content, ids, emails or paths. Every store is closed and every
// temp dir removed in after().

{ const __split_t = require('node:test'); S.test = __split_t.test; S.after = __split_t.after; }





{ const __split_t = require('../../../lib/usage-ledger/store'); S.openUsageLedger = __split_t.openUsageLedger; }
{ const __split_t = require('../../../lib/usage-ledger/ingest'); S.createUsageIngestor = __split_t.createUsageIngestor; S.fileProvider = __split_t.fileProvider; S.PARSER_VERSION = __split_t.PARSER_VERSION; }
{ const __split_t = require('../../../lib/usage-ledger/live'); S.createLiveLane = __split_t.createLiveLane; S.rootsKey = __split_t.rootsKey; S.normalizeRoots = __split_t.normalizeRoots; S.claudeSubagentsDir = __split_t.claudeSubagentsDir; }

S.TMP_DIRS = [];
S.STORES = [];

S.after(() => {
  for (const store of S.STORES) {
    try {
      store.close();
    } catch {
      /* expected: a test may already have closed it to prove re-open behaviour */
    }
  }
  for (const dir of S.TMP_DIRS) fs.rmSync(dir, { recursive: true, force: true });
});

// ---------------------------------------------------------------------------------------------

S.test('fileProvider classifies rollout files as codex and Claude transcript basenames as claude', () => {
  const dir = testList.makeDir('ul-provider-');
  const rollout = path.join(dir, 'rollout-2026-10-12T00-00-00-abc.jsonl');
  const claude = path.join(dir, 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee.jsonl');
  const bak = path.join(dir, 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee.jsonl.bak');
  const subagent = path.join(dir, 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee', 'subagents', 'agent-alpha.jsonl');
  fs.mkdirSync(path.dirname(subagent), { recursive: true });
  for (const file of [rollout, claude, bak, subagent]) fs.writeFileSync(file, '');
  assert.equal(S.fileProvider(rollout), 'codex');
  assert.equal(S.fileProvider(claude), 'claude');
  assert.equal(S.fileProvider(bak), 'claude');
  // `<id>.jsonl` is the identity rule (claudeFileIdentity); a subagent file is claude too.
  assert.equal(S.fileProvider(subagent), 'claude');
  assert.equal(S.fileProvider(''), null);
});

S.test('a missing file writes nothing and reports status missing', () => {
  const dir = testList.makeDir('ul-missing-');
  const store = testList.open(path.join(dir, 'usage.db'));
  const ingestor = S.createUsageIngestor({ store });
  const result = ingestor.ingestFile(path.join(dir, 'nope.jsonl'));
  assert.equal(result.status, 'missing');
  assert.equal(result.done, true);
  assert.equal(testList.countCalls(store), 0);
  assert.equal(store.getFile(path.join(dir, 'nope.jsonl')), null);
});

S.test('Claude main + subagent + meta.json, and a Codex root + child rollout, all ingest', () => {
  const dir = testList.makeDir('ul-all-');
  const projects = path.join(dir, 'projects', 'sample-project');
  const sessionId = 'aaaaaaaa-1111-2222-3333-444444444444';
  const sessionDir = path.join(projects, sessionId);
  const subagentsDir = path.join(sessionDir, 'subagents');
  fs.mkdirSync(subagentsDir, { recursive: true });

  const main = path.join(projects, `${sessionId}.jsonl`);
  testList.writeLines(main, [
    testList.claudeUser('u1', 'please run the task', '2026-10-12T00:00:00.000Z'),
    testList.claudeAssistant({
      id: 'msg_main_1',
      requestId: 'req_main_1',
      ts: '2026-10-12T00:00:01.000Z',
      stopReason: 'tool_use',
      output: 11,
      content: [testList.taskBlock('tu_alpha')],
    }),
  ]);

  const subagent = path.join(subagentsDir, 'agent-alpha.jsonl');
  testList.writeLines(subagent, [
    testList.claudeAssistant({
      id: 'msg_sub_1',
      requestId: 'req_sub_1',
      ts: '2026-10-12T00:00:02.000Z',
      model: 'claude-haiku-4-5',
      stopReason: null,
      output: 7,
    }),
  ]);
  fs.writeFileSync(
    path.join(subagentsDir, 'agent-alpha.meta.json'),
    JSON.stringify({ agentType: 'explorer', description: 'look around', toolUseId: 'tu_alpha' }),
  );

  const codexDir = path.join(dir, 'codex', '2026', '10', '12');
  fs.mkdirSync(codexDir, { recursive: true });
  const rootSession = 'codex-root-session';
  const codexRoot = path.join(codexDir, 'rollout-2026-10-12T00-00-00-root.jsonl');
  testList.writeLines(codexRoot, [
    testList.codexSessionMeta({ id: 'thread-root', session_id: rootSession }),
    { type: 'turn_context', payload: { model: 'gpt-5.6-terra' } },
    testList.codexRecord({ threadId: 'thread-root', sessionId: rootSession, responseId: 'resp-root', rootTurnId: 'rt-root' }),
  ]);
  const codexChild = path.join(codexDir, 'rollout-2026-10-12T00-00-05-child.jsonl');
  testList.writeLines(codexChild, [
    testList.codexSessionMeta({ id: 'thread-child', session_id: rootSession, parent_thread_id: 'thread-root', agent_nickname: 'explorer' }),
    testList.codexRecord({ threadId: 'thread-child', sessionId: rootSession, responseId: 'resp-child', rootTurnId: 'rt-child', input: 30, cached: 0, output: 4 }),
  ]);

  const store = testList.open(path.join(dir, 'usage.db'));
  const ingestor = S.createUsageIngestor({ store });
  for (const file of [main, subagent, codexRoot, codexChild]) {
    const result = ingestor.ingestFile(file);
    assert.equal(result.done, true, `${file} should reach EOF`);
  }

  // 2 Claude calls + 2 Codex calls.
  assert.equal(testList.countCalls(store), 4);

  // The subagent call is attributed to the prompt that spawned it (through usage_spawns).
  const byAgent = testList.rollupRows(store).filter((row) => row.session_id === sessionId);
  const mainRoll = byAgent.filter((row) => row.agent_id === '');
  const subRoll = byAgent.filter((row) => row.agent_id === 'alpha');
  assert.equal(mainRoll.length, 1);
  assert.equal(subRoll.length, 1);
  assert.equal(mainRoll[0].prompt_id, 'u1');
  assert.equal(subRoll[0].prompt_id, 'u1', 'the subagent call resolves to the spawning prompt');

  // The Codex child hangs off the root session, with its parent thread recorded.
  const codexRows = testList.callRows(store).filter((row) => row.session_id === rootSession);
  assert.deepEqual(codexRows.map((row) => row.agent_id).sort(), ['thread-child', 'thread-root']);
  const childAgent = store.db
    .prepare('SELECT * FROM usage_agents WHERE session_id = ? AND agent_id = ?')
    .get(rootSession, 'thread-child');
  assert.equal(childAgent.parent_agent_id, 'thread-root');
  assert.equal(childAgent.agent_type, 'explorer');

  const claudeMeta = store.db
    .prepare('SELECT * FROM usage_agents WHERE session_id = ? AND agent_id = ?')
    .get(sessionId, 'alpha');
  assert.equal(claudeMeta.parent_tool_use_id, 'tu_alpha');
  assert.equal(claudeMeta.agent_type, 'explorer');
  assert.equal(claudeMeta.description, 'look around');
});

S.test('a subagent file ingests before its root and is attributed once the root lands', () => {
  const dir = testList.makeDir('ul-case-c-');
  const projects = path.join(dir, 'projects');
  const sessionId = 'bbbbbbbb-1111-2222-3333-444444444444';
  const subagentsDir = path.join(projects, sessionId, 'subagents');
  fs.mkdirSync(subagentsDir, { recursive: true });

  const main = path.join(projects, `${sessionId}.jsonl`);
  const subagent = path.join(subagentsDir, 'agent-beta.jsonl');

  testList.writeLines(subagent, [
    testList.claudeAssistant({ id: 'msg_sub_b', requestId: 'req_sub_b', ts: '2026-10-12T00:00:02.000Z', stopReason: null }),
  ]);
  // The sidecar is what links the subagent's agent row to the spawning Task tool_use
  // the rollup resolves the prompt through usage_spawns.
  fs.writeFileSync(
    path.join(subagentsDir, 'agent-beta.meta.json'),
    JSON.stringify({ agentType: 'explorer', description: 'beta work', toolUseId: 'tu_beta' }),
  );

  const store = testList.open(path.join(dir, 'usage.db'));
  const ingestor = S.createUsageIngestor({ store });

  // No gate: the subagent file is read on its own, with no root in sight.
  const first = ingestor.ingestFile(subagent);
  assert.equal(first.done, true);
  assert.equal(testList.countCalls(store), 1);
  assert.equal(
    store.db.prepare('SELECT prompt_id FROM usage_rollup WHERE agent_id = ?').get('beta').prompt_id,
    '',
    'with no spawn yet the subagent rollup has no prompt',
  );

  testList.writeLines(main, [
    testList.claudeUser('u9', 'spawn beta', '2026-10-12T00:00:00.000Z'),
    testList.claudeAssistant({
      id: 'msg_main_b',
      requestId: 'req_main_b',
      ts: '2026-10-12T00:00:01.000Z',
      stopReason: 'tool_use',
      content: [testList.taskBlock('tu_beta')],
    }),
  ]);
  ingestor.ingestFile(main);

  assert.equal(
    store.db.prepare('SELECT prompt_id FROM usage_rollup WHERE agent_id = ?').get('beta').prompt_id,
    'u9',
    'after the root file lands the same call is attributed',
  );
});

S.test('copying a main file to <same>.jsonl.bak leaves counts, tokens and rollup unchanged', () => {
  const dir = testList.makeDir('ul-case-b-');
  const projects = path.join(dir, 'projects');
  const sessionId = 'cccccccc-1111-2222-3333-444444444444';
  fs.mkdirSync(projects, { recursive: true });
  const main = path.join(projects, `${sessionId}.jsonl`);
  testList.writeLines(main, [
    testList.claudeUser('u1', 'one', '2026-10-12T00:00:00.000Z'),
    testList.claudeAssistant({ id: 'msg_1', requestId: 'req_1', ts: '2026-10-12T00:00:01.000Z', output: 9 }),
    testList.claudeAssistant({ id: 'msg_2', requestId: 'req_2', ts: '2026-10-12T00:00:02.000Z', output: 4 }),
  ]);

  const store = testList.open(path.join(dir, 'usage.db'));
  const ingestor = S.createUsageIngestor({ store });
  ingestor.ingestFile(main);

  const before = { calls: testList.countCalls(store), tokens: testList.sumTokens(store), rollup: testList.rollupRows(store) };

  // Copy (do not move): both paths now exist and both are read.
  const bak = `${main}.bak`;
  fs.copyFileSync(main, bak);
  const result = ingestor.ingestFile(bak);
  assert.equal(result.done, true);

  assert.equal(testList.countCalls(store), before.calls, 'the same call_keys cannot be counted twice');
  assert.deepEqual(testList.sumTokens(store), before.tokens);
  assert.deepEqual(testList.rollupRows(store), before.rollup);
});

S.test('head change and shrink: totals converge, no throw, no double count', () => {
  const dir = testList.makeDir('ul-head-');
  const projects = path.join(dir, 'projects');
  const sessionId = 'dddddddd-1111-2222-3333-444444444444';
  fs.mkdirSync(projects, { recursive: true });
  const main = path.join(projects, `${sessionId}.jsonl`);

  const store = testList.open(path.join(dir, 'usage.db'));
  const ingestor = S.createUsageIngestor({ store });

  testList.writeLines(main, [
    testList.claudeUser('u1', 'first phrasing', '2026-10-12T00:00:00.000Z'),
    testList.claudeAssistant({ id: 'msg_1', requestId: 'req_1', ts: '2026-10-12T00:00:01.000Z', output: 9 }),
  ]);
  ingestor.ingestFile(main);
  assert.equal(testList.countCalls(store), 1);

  // Same call, different first line: the head fingerprint changes, so the file is
  // re-read from 0 and the upsert converges instead of double counting.
  testList.writeLines(main, [
    testList.claudeUser('u1', 'second phrasing that changes the head', '2026-10-12T00:00:00.000Z'),
    testList.claudeAssistant({ id: 'msg_1', requestId: 'req_1', ts: '2026-10-12T00:00:01.000Z', output: 9 }),
    testList.claudeAssistant({ id: 'msg_2', requestId: 'req_2', ts: '2026-10-12T00:00:02.000Z', output: 3 }),
  ]);
  const afterHeadChange = ingestor.ingestFile(main);
  assert.equal(afterHeadChange.done, true);
  assert.equal(testList.countCalls(store), 2, 'the re-read converges on the two distinct calls');
  assert.equal(store.getFile(main).read_offset, fs.statSync(main).size);

  // A fresh ingest of these complete bytes into another DB agrees exactly: the
  // head-change re-read produced the same facts, not a doubled set.
  const freshStore = testList.open(path.join(dir, 'fresh.db'));
  testList.ingestAll(freshStore, main);
  assert.deepEqual(testList.callRows(freshStore), testList.callRows(store));
  assert.deepEqual(testList.rollupRows(freshStore), testList.rollupRows(store));
  const rollupAfterHeadChange = testList.rollupRows(store);

  // Truncate below the checkpoint offset: the head no longer matches AND the file
  // shrank, so the file is re-read from 0. A CLAUDE re-read deletes nothing
  // up front. The two calls the longer version carried came from rows the truncation
  // REMOVED, so their vendor ids (message ids msg_1/msg_2) are not among the ids the
  // short file is observed to carry -- and a fact whose source row the vendor removed is
  // KEPT, because nothing can re-create it.
  const truncated = [testList.claudeUser('u1', 'second phrasing that changes the head', '2026-10-12T00:00:00.000Z')];
  testList.writeLines(main, truncated);
  const afterShrink = ingestor.ingestFile(main);
  assert.equal(afterShrink.done, true);
  assert.equal(testList.countCalls(store), 2, 'the two calls whose source rows the truncation removed are kept');
  assert.equal(store.getFile(main).read_offset, fs.statSync(main).size, 'the checkpoint tracks the shorter file');
  assert.equal(store.getFile(main).status, 'current');

  // No throw, no double count: each call key appears exactly once, and every total is
  // exactly what it was before the shrink (the pass changed no fact).
  assert.equal(new Set(testList.callRows(store).map((row) => row.call_key)).size, 2, 'no call key is duplicated');
  assert.deepEqual(testList.rollupRows(store), rollupAfterHeadChange);
  assert.deepEqual(testList.sumTokens(store), { input: 20, output: 12 });
});

S.test('a torn last line is not consumed, then is ingested exactly once when completed', () => {
  const dir = testList.makeDir('ul-torn-');
  const projects = path.join(dir, 'projects');
  const sessionId = 'eeeeeeee-1111-2222-3333-444444444444';
  fs.mkdirSync(projects, { recursive: true });
  const main = path.join(projects, `${sessionId}.jsonl`);

  const store = testList.open(path.join(dir, 'usage.db'));
  const ingestor = S.createUsageIngestor({ store });

  const complete = testList.claudeAssistant({ id: 'msg_1', requestId: 'req_1', ts: '2026-10-12T00:00:01.000Z', output: 6 });
  const tornLine = JSON.stringify(testList.claudeAssistant({ id: 'msg_2', requestId: 'req_2', ts: '2026-10-12T00:00:02.000Z', output: 8 }));

  fs.writeFileSync(main, `${JSON.stringify(testList.claudeUser('u1', 'go', '2026-10-12T00:00:00.000Z'))}\n${JSON.stringify(complete)}\n`);
  ingestor.ingestFile(main);
  const committed = fs.statSync(main).size;
  assert.equal(testList.countCalls(store), 1);
  assert.equal(store.getFile(main).read_offset, committed);

  // Append a partial line with no newline: nothing past the last \n is consumed.
  // The pass reports `done` (only an unterminated tail is left), but the
  // tail itself is never read into a fact and the checkpoint does not move.
  // Appending to a file smaller than the 4 KiB head window changes the head
  // fingerprint, so the pass re-reads from 0 with reset -- it rewrites the one call it
  // already knew (partial.calls is 1, not 0) and must NOT double-count it.
  fs.appendFileSync(main, tornLine);
  const partial = ingestor.ingestFile(main);
  assert.equal(partial.done, true, 'only an unterminated tail was left');
  assert.equal(testList.countCalls(store), 1, 'the re-read replaces, never double-counts, the known call');
  assert.equal(store.getFile(main).read_offset, committed, 'the torn tail is not consumed');
  assert.ok(store.getFile(main).read_offset < store.getFile(main).size_seen, 'the tail is still unread');

  // Complete the line: it is ingested exactly once.
  fs.appendFileSync(main, '\n');
  ingestor.ingestFile(main);
  assert.equal(testList.countCalls(store), 2);
  assert.equal(store.getFile(main).read_offset, fs.statSync(main).size);
  assert.equal(store.getFile(main).status, 'current');

  // Re-ingesting a current file adds nothing.
  ingestor.ingestFile(main);
  assert.equal(testList.countCalls(store), 2);
});

S.test('a file appended past 16 MiB across 90 rounds still reaches EOF, with no double count', () => {
  const dir = testList.makeDir('ul-case-a-');
  const projects = path.join(dir, 'projects');
  const sessionId = 'ffffffff-1111-2222-3333-444444444444';
  fs.mkdirSync(projects, { recursive: true });
  const main = path.join(projects, `${sessionId}.jsonl`);

  const ROUNDS = 90;
  const LINES_PER_ROUND = 1000;
  const MAX_BYTES = 4 * 1024 * 1024;
  // Long enough that the file crosses 16 MiB well before the last round.
  const FILLER = 'x'.repeat(120);

  let written = 0;
  let seq = 0;
  testList.writeLines(main, [testList.claudeUser('u0', 'kick off', '2026-10-12T00:00:00.000Z')]);

  const store = testList.open(path.join(dir, 'usage.db'));
  const ingestor = S.createUsageIngestor({ store });

  const startedMs = Date.now();
  let passes = 0;
  for (let round = 0; round < ROUNDS; round += 1) {
    const batch = [];
    for (let i = 0; i < LINES_PER_ROUND; i += 1) {
      seq += 1;
      written += 1;
      batch.push(testList.claudeAssistant({
        id: `msg_${seq}`,
        requestId: `req_${seq}`,
        ts: '2026-10-12T00:00:01.000Z',
        output: 1,
        content: [{ type: 'text', text: `${FILLER}${seq}` }],
      }));
    }
    testList.appendLines(main, batch);
    // One capped pass per round: it must make forward progress, never livelock.
    const before = store.getFile(main);
    const beforeOffset = before ? before.read_offset : 0;
    const result = ingestor.ingestFile(main, { maxBytes: MAX_BYTES });
    passes += 1;
    assert.ok(result.bytes <= MAX_BYTES, 'a pass never reads past its budget');
    const after = store.getFile(main);
    assert.ok(after.read_offset > beforeOffset || result.done, `round ${round} made no progress`);
  }
  const roundsMs = Date.now() - startedMs;

  const size = fs.statSync(main).size;
  assert.ok(size > 16 * 1024 * 1024, `the file should exceed 16 MiB (got ${size})`);

  const final = testList.ingestAll(store, main, { maxBytes: MAX_BYTES });
  passes += final.passes;
  assert.equal(final.last.done, true);

  const row = store.getFile(main);
  assert.equal(row.read_offset, size, 'the checkpoint reaches exactly EOF');
  assert.equal(row.size_seen, size);
  assert.equal(row.status, 'current');
  assert.equal(testList.countCalls(store), written, 'every unique call is present exactly once');

  // A single fresh ingest of the final bytes into another DB must agree exactly.
  const freshStore = testList.open(path.join(dir, 'fresh.db'));
  const fresh = testList.ingestAll(freshStore, main, { maxBytes: MAX_BYTES });
  assert.equal(fresh.last.done, true);
  assert.equal(testList.countCalls(freshStore), written);
  assert.deepEqual(testList.callRows(freshStore), testList.callRows(store));
  assert.deepEqual(testList.rollupRows(freshStore), testList.rollupRows(store));
  assert.equal(freshStore.getFile(main).read_offset, size);

  // eslint-disable-next-line no-console -- evidence for the report
  console.log(`size=${(size / (1024 * 1024)).toFixed(1)}MiB rounds=${ROUNDS} passes=${passes} roundsMs=${roundsMs} calls=${written}`);
});

S.test('a mid-file store failure keeps the last good offset and stamps status=error', () => {
  const dir = testList.makeDir('ul-error-');
  const projects = path.join(dir, 'projects');
  const sessionId = 'gggggggg-1111-2222-3333-444444444444';
  fs.mkdirSync(projects, { recursive: true });
  const main = path.join(projects, `${sessionId}.jsonl`);

  testList.writeLines(main, [
    testList.claudeUser('u1', 'go', '2026-10-12T00:00:00.000Z'),
    testList.claudeAssistant({ id: 'msg_1', requestId: 'req_1', ts: '2026-10-12T00:00:01.000Z', output: 5 }),
  ]);

  const realStore = testList.open(path.join(dir, 'usage.db'));
  let failNext = true;
  // The first upsert always throws; the error-stamping upsert is allowed through so
  // the checkpoint can record the failure.
  const store = {
    getFile: (p) => realStore.getFile(p),
    upsertBatch: (payload) => {
      if (failNext && payload.calls && payload.calls.length) {
        failNext = false;
        throw new Error('synthetic store failure');
      }
      return realStore.upsertBatch(payload);
    },
  };

  const ingestor = S.createUsageIngestor({ store });
  assert.throws(() => ingestor.ingestFile(main), /synthetic store failure/);

  const row = realStore.getFile(main);
  assert.equal(row.status, 'error');
  assert.equal(row.error, 'synthetic store failure');
  assert.equal(row.read_offset, 0, 'the offset does not advance past a failed slice');
  assert.equal(testList.countCalls(realStore), 0);

  // The next pass reads the file from 0 and succeeds.
  const recovered = S.createUsageIngestor({ store: realStore }).ingestFile(main);
  assert.equal(recovered.done, true);
  assert.equal(testList.countCalls(realStore), 1);
  assert.equal(realStore.getFile(main).status, 'current');
  assert.equal(realStore.getFile(main).parser_version, S.PARSER_VERSION);
});

S.test('a checkpoint written by another parser version is discarded and re-read from 0', () => {
  const dir = testList.makeDir('ul-version-');
  const projects = path.join(dir, 'projects');
  const sessionId = 'hhhhhhhh-1111-2222-3333-444444444444';
  fs.mkdirSync(projects, { recursive: true });
  const main = path.join(projects, `${sessionId}.jsonl`);
  testList.writeLines(main, [
    testList.claudeUser('u1', 'go', '2026-10-12T00:00:00.000Z'),
    testList.claudeAssistant({ id: 'msg_1', requestId: 'req_1', ts: '2026-10-12T00:00:01.000Z', output: 5 }),
  ]);

  const store = testList.open(path.join(dir, 'usage.db'));
  S.createUsageIngestor({ store }).ingestFile(main);
  assert.equal(testList.countCalls(store), 1);

  store.db.prepare('UPDATE usage_files SET parser_version = ? WHERE source_path = ?').run(S.PARSER_VERSION + 1, main);
  const result = S.createUsageIngestor({ store }).ingestFile(main);
  assert.equal(result.done, true);
  assert.equal(testList.countCalls(store), 1, 'the re-read is idempotent');
  assert.equal(store.getFile(main).parser_version, S.PARSER_VERSION);
});

S.test('createLiveLane requires an injected listDir and sweeps Claude subagents through it', () => {
  // No fs in this module (main-thread-lint): a missing listDir is a programmer error.
  assert.throws(() => S.createLiveLane({ ingestor: {}, store: {} }), /listDir/);

  const dir = testList.makeDir('ul-live-');
  const projects = path.join(dir, 'projects');
  const sessionId = 'iiiiiiii-1111-2222-3333-444444444444';
  const subagentsDir = path.join(projects, sessionId, 'subagents');
  fs.mkdirSync(subagentsDir, { recursive: true });
  const main = path.join(projects, `${sessionId}.jsonl`);
  testList.writeLines(main, [
    testList.claudeUser('u1', 'go', '2026-10-12T00:00:00.000Z'),
    testList.claudeAssistant({ id: 'msg_main', requestId: 'req_main', ts: '2026-10-12T00:00:01.000Z', output: 3 }),
  ]);
  const subagent = path.join(subagentsDir, 'agent-zeta.jsonl');
  testList.writeLines(subagent, [
    testList.claudeAssistant({ id: 'msg_sub', requestId: 'req_sub', ts: '2026-10-12T00:00:02.000Z', output: 4 }),
  ]);

  const store = testList.open(path.join(dir, 'usage.db'));
  const ingestor = S.createUsageIngestor({ store });
  const lane = S.createLiveLane({ ingestor, store, listDir: testList.testListDir });
  lane.setRoots([{ provider: 'claude', path: main }]);
  const summary = lane.tick();

  // The root plus its subagent file are both found (through the injected listDir) and
  // both ingested; a second tick is a no-op because neither file moved.
  assert.equal(summary.filesChecked, 2);
  assert.equal(summary.filesIngested, 2);
  assert.equal(testList.countCalls(store), 2);
  const second = lane.tick();
  assert.equal(second.filesIngested, 0, 'unchanged files are not re-ingested');
  assert.equal(S.claudeSubagentsDir(main), subagentsDir);
});

S.test('rootsKey is order-independent and normalizes providers, so a re-posted identical set is a no-op', () => {
  const a = { provider: 'claude', path: '/x/one.jsonl' };
  const b = { provider: 'codex', path: '/y/rollout-1.jsonl' };
  assert.equal(S.rootsKey([a, b]), S.rootsKey([b, a]), 'order does not change the key');
  assert.equal(S.rootsKey([a]), S.rootsKey([a]), 'an identical re-post yields the identical key');
  assert.notEqual(S.rootsKey([a]), S.rootsKey([b]));
  // An unknown provider collapses to claude; a path-less entry is dropped.
  assert.deepEqual(S.normalizeRoots([{ path: '/p.jsonl' }, { provider: 'x', path: '/q.jsonl' }, { path: '' }]),
    [{ provider: 'claude', path: '/p.jsonl' }, { provider: 'claude', path: '/q.jsonl' }]);
  assert.equal(S.rootsKey([]), '');
});

// The same parent block copied into two forks is stored ONCE, not once per fork.
// The fixture contents are the checked-in forked rollouts (tests/fixtures/usage-ledger);
// they are copied under rollout-*.jsonl so fileProvider classifies them as codex.
S.test('two forks of one parent ingest as 2 parent + 2 child + 1 child2 = 5 calls, not 9', () => {
  const dir = testList.makeDir('ul-forked-');
  const codexDir = path.join(dir, 'codex');
  fs.mkdirSync(codexDir, { recursive: true });
  const fixtureDir = path.join(S.__dirname, 'fixtures', 'usage-ledger');
  const fork1 = path.join(codexDir, 'rollout-2026-08-10T08-05-34-fork1.jsonl');
  const fork2 = path.join(codexDir, 'rollout-2026-08-10T09-00-00-fork2.jsonl');
  fs.copyFileSync(path.join(fixtureDir, 'codex-forked.jsonl'), fork1);
  fs.copyFileSync(path.join(fixtureDir, 'codex-forked-2.jsonl'), fork2);

  const store = testList.open(path.join(dir, 'usage.db'));
  const ingestor = S.createUsageIngestor({ store });
  for (const file of [fork1, fork2]) {
    const result = ingestor.ingestFile(file);
    assert.equal(result.done, true, `${file} should reach EOF`);
  }

  // 2 copied parent + 2 fork1 child + 1 fork2 child = 5 (not 4 + 3 + 2 = 9).
  assert.equal(testList.countCalls(store), 5);

  // F1: the copied parent block is the session ROOT -> agent_id '' (the main agent).
  const byAgent = store.db
    .prepare('SELECT agent_id, count(*) AS n FROM usage_calls GROUP BY agent_id ORDER BY agent_id')
    .all();
  assert.deepEqual(byAgent, [
    { agent_id: '', n: 2 },
    { agent_id: '019f0002-0000-7000-8000-000000000000', n: 2 },
    { agent_id: '019f0003-0000-7000-8000-000000000000', n: 1 },
  ]);

  // Each fork's agent row describes its own child; the shared parent IS the session
  // root, so parent_agent_id collapses to '' and the children nest under the main agent.
  const child1 = store.db
    .prepare('SELECT * FROM usage_agents WHERE agent_id = ?')
    .get('019f0002-0000-7000-8000-000000000000');
  const child2 = store.db
    .prepare('SELECT * FROM usage_agents WHERE agent_id = ?')
    .get('019f0003-0000-7000-8000-000000000000');
  assert.equal(child1.parent_agent_id, '');
  assert.equal(child2.parent_agent_id, '');

  // A fresh ingest into another store agrees exactly: content keys are order-free.
  const freshStore = testList.open(path.join(dir, 'fresh.db'));
  const fresh = S.createUsageIngestor({ store: freshStore });
  fresh.ingestFile(fork2);
  fresh.ingestFile(fork1);
  assert.deepEqual(testList.callRows(freshStore), testList.callRows(store));
});

// A re-read from 0 must REPLACE the file's previous facts, not upsert beside them.
// A v1 ledger holds `codex-tc:<thread>:<byteOffset>` keys and a thread-id agent row; under
// v2 the same file keys by content hash and stores the root call under ''. Without a reset
// the stale v1 rows would double-count and leave a phantom subagent.
S.test('a parser-version re-read replaces the file\'s stale calls and matches a fresh ingest', () => {
  const dir = testList.makeDir('ul-reset-');
  const codexDir = path.join(dir, 'codex');
  fs.mkdirSync(codexDir, { recursive: true });
  const rollout = path.join(codexDir, 'rollout-2026-08-11T00-00-00-reset.jsonl');
  // A ROOT rollout: session_meta id === session_id, so the v2 parser maps the owner to
  // the main agent ('') and emits NO usage_agents row for it.
  const rootId = 'sess-reset';
  testList.writeLines(rollout, [
    testList.codexSessionMeta({ id: rootId, session_id: rootId }),
    { type: 'turn_context', payload: { model: 'gpt-5.6-terra' } },
    testList.codexRecord({ threadId: rootId, sessionId: rootId, responseId: 'resp-reset-1', rootTurnId: rootId }),
  ]);

  const store = testList.open(path.join(dir, 'usage.db'));
  S.createUsageIngestor({ store }).ingestFile(rollout);
  const freshCalls = testList.countCalls(store);
  assert.equal(freshCalls, 1);
  assert.equal(store.db.prepare('SELECT count(*) AS n FROM usage_agents').get().n, 0, 'a root rollout emits no agent row');

  // Simulate a v1 ledger: stamp parser_version 1 and inject a stale v1-style call row
  // keyed by byte offset, plus the stale root agent row v1 emitted for the thread id.
  const fileRow = store.getFile(rollout);
  store.db.prepare('UPDATE usage_files SET parser_version = 1 WHERE source_path = ?').run(rollout);
  store.db.prepare(
    `INSERT INTO usage_calls (call_key, provider, session_id, agent_id, ts, model, input, output,
       cache_read, cache_write_5m, cache_write_1h, reasoning, output_final, basis, source_file_id, line_offset)
     VALUES ('codex-tc:sess-reset:123', 'codex', 'sess-reset', 'sess-reset', 1, NULL, 999, 999,
       0, 0, 0, 0, 1, 'token_count', ?, 123)`,
  ).run(fileRow.file_id);
  store.db.prepare(
    `INSERT INTO usage_agents (session_id, agent_id, parent_agent_id, parent_tool_use_id, agent_type, description)
     VALUES ('sess-reset', 'sess-reset', 'parent-ghost', NULL, 'ghost', NULL)`,
  ).run();
  assert.equal(testList.countCalls(store), 2, 'the stale v1 row is present before the re-read');

  // Re-ingest: parser_version 1 != 2, so the checkpoint is discarded and the file is
  // re-read from 0 with reset:true on the first slice.
  const result = S.createUsageIngestor({ store }).ingestFile(rollout);
  assert.equal(result.done, true);

  assert.equal(testList.countCalls(store), freshCalls, 'the stale v1 row is gone; only the v2 facts remain');
  const keys = store.db.prepare('SELECT call_key FROM usage_calls ORDER BY call_key').all().map((r) => r.call_key);
  assert.equal(keys.some((k) => k === 'codex-tc:sess-reset:123'), false, 'the stale v1 key is deleted');
  // The stale v1 agent row (a phantom subagent under the old thread id) is gone too.
  assert.equal(
    store.db.prepare("SELECT count(*) AS n FROM usage_agents WHERE session_id = 'sess-reset' AND agent_id = 'sess-reset'").get().n,
    0,
    'the stale v1 agent row is deleted',
  );

  // A fresh ingest of the same bytes into another store agrees exactly.
  const freshStore = testList.open(path.join(dir, 'fresh.db'));
  S.createUsageIngestor({ store: freshStore }).ingestFile(rollout);
  assert.deepEqual(testList.callRows(freshStore), testList.callRows(store));
  assert.deepEqual(testList.rollupRows(freshStore), testList.rollupRows(store));
});

// An UNCHANGED file at the SAME parser version resumes and must NOT reset --
// nothing is deleted and the row count is stable.
S.test('a resume (unchanged file, same version) does NOT reset or delete rows', () => {
  const dir = testList.makeDir('ul-resume-');
  const codexDir = path.join(dir, 'codex');
  fs.mkdirSync(codexDir, { recursive: true });
  const rollout = path.join(codexDir, 'rollout-2026-08-11T00-00-10-resume.jsonl');
  const rootSession = 'sess-resume';
  const threadRoot = 'thread-resume';
  testList.writeLines(rollout, [
    testList.codexSessionMeta({ id: threadRoot, session_id: rootSession }),
    { type: 'turn_context', payload: { model: 'gpt-5.6-terra' } },
    testList.codexRecord({ threadId: threadRoot, sessionId: rootSession, responseId: 'resp-resume-1', rootTurnId: threadRoot }),
  ]);

  const store = testList.open(path.join(dir, 'usage.db'));
  const ingestor = S.createUsageIngestor({ store });
  ingestor.ingestFile(rollout);
  const fileRow = store.getFile(rollout);
  assert.equal(fileRow.parser_version, S.PARSER_VERSION);
  assert.equal(testList.countCalls(store), 1);

  // A sentinel row owned by this file: if a resume wrongly reset, it would vanish.
  store.db.prepare(
    `INSERT INTO usage_calls (call_key, provider, session_id, agent_id, ts, model, input, output,
       cache_read, cache_write_5m, cache_write_1h, reasoning, output_final, basis, source_file_id, line_offset)
     VALUES ('sentinel:resume', 'codex', 'sess-resume', 'thread-resume', 1, NULL, 1, 1, 0, 0, 0, 0, 1, 'token_count', ?, 0)`,
  ).run(fileRow.file_id);
  const before = testList.countCalls(store);
  assert.equal(before, 2);

  // Re-ingest with no changes: the head matches and the version matches, so it resumes
  // at EOF and writes nothing -- and never resets.
  const result = ingestor.ingestFile(rollout);
  assert.equal(result.done, true);
  assert.equal(testList.countCalls(store), before, 'a resume neither deletes nor adds rows');
  assert.equal(
    store.db.prepare("SELECT count(*) AS n FROM usage_calls WHERE call_key = 'sentinel:resume'").get().n,
    1,
    'the sentinel survived -- no reset happened',
  );
});

S.test('a requestId-less GLM transcript ingests its calls, queued prompts and boundaries', () => {
  const dir = testList.makeDir('ul-glm-');
  const projects = path.join(dir, 'projects');
  const sessionId = 'gggggggg-1111-2222-3333-444444444444';
  const subagentsDir = path.join(projects, sessionId, 'subagents');
  fs.mkdirSync(subagentsDir, { recursive: true });
  const main = path.join(projects, `${sessionId}.jsonl`);

  const records = [
    testList.claudeUser('user-row-1', 'first task', '2026-10-14T09:00:00.000Z'),
    // One response written across two lines: the max output wins, and it stays ONE call.
    testList.glmAssistant({ id: 'glm_one', ts: '2026-10-14T09:00:01.000Z', output: 10, stopReason: null, content: [{ type: 'tool_use', id: 'tu_spawn', name: 'Task', input: {} }] }),
    testList.glmAssistant({ id: 'glm_one', ts: '2026-10-14T09:00:01.500Z', output: 44, stopReason: 'tool_use', content: [{ type: 'tool_use', id: 'tu_spawn', name: 'Task', input: {} }] }),
    testList.claudeQueuedAttachment({ uuid: 'attach-1', sourceUuid: 'user-row-2', text: 'also check the logs', ts: '2026-10-14T09:00:02.000Z' }),
    testList.claudeCommandEcho({ uuid: 'user-row-3', name: 'clear', ts: '2026-10-14T09:00:03.000Z' }),
    testList.claudeCommandEcho({ uuid: 'user-row-4', name: 'compact', ts: '2026-10-14T09:00:04.000Z' }),
    testList.glmAssistant({ id: 'glm_two', ts: '2026-10-14T09:00:05.000Z', output: 7 }),
    { type: 'cost-state', sessionId, totalCostUSD: 3.25, modelUsage: { 'glm-5-3': { inputTokens: 600 } } },
  ];
  testList.writeLines(main, records);
  // `line_offset` is the BYTE offset of the record's line in the transcript (the scanner's
  // cursor), not a line number.
  const byteOffsetOf = (index) => Buffer.byteLength(records.slice(0, index).map((r) => JSON.stringify(r)).join('\n') + '\n', 'utf8');

  const subagent = path.join(subagentsDir, 'agent-glm.jsonl');
  testList.writeLines(subagent, [
    testList.glmAssistant({ id: 'glm_sub', ts: '2026-10-14T09:00:06.000Z', output: 5 }),
  ]);
  fs.writeFileSync(
    path.join(subagentsDir, 'agent-glm.meta.json'),
    JSON.stringify({ agentType: 'Explore', description: 'look around', toolUseId: 'tu_spawn' }),
  );

  const store = testList.open(path.join(dir, 'usage.db'));
  const ingestor = S.createUsageIngestor({ store });
  for (const file of [main, subagent]) {
    assert.equal(ingestor.ingestFile(file).done, true);
  }

  // Two main calls (one per message id) + one subagent call: the requestId-free responses are
  // admitted, and the two-line response is still one call with its max output.
  const calls = testList.callRows(store);
  assert.equal(calls.length, 3);
  const mainCalls = calls.filter((row) => row.session_id === sessionId && row.agent_id === '');
  assert.deepEqual(mainCalls.map((row) => row.call_key), [`claude:${sessionId}::glm_one`, `claude:${sessionId}::glm_two`]);
  assert.equal(mainCalls[0].output, 44, 'the max snapshot wins');
  assert.equal(mainCalls[0].output_final, 1);
  assert.equal(
    store.db.prepare('SELECT count(*) AS n FROM usage_calls WHERE request_id IS NOT NULL').get().n,
    0,
    'no requestId is ever invented',
  );

  // The queued attachment is the human prompt, the two echoes are boundaries, and every row
  // keeps its line number and source file.
  const prompts = testList.dumpTable(store, 'usage_prompts', 'line_offset');
  assert.deepEqual(prompts.map((row) => [row.prompt_id, row.kind]), [
    ['user-row-1', 'human'],
    ['user-row-2', 'human'],
    ['user-row-3', 'command'],
    ['user-row-4', 'compaction'],
  ]);
  assert.equal(prompts[1].text, 'also check the logs');
  assert.equal(prompts[1].text_truncated, 0);
  assert.equal(prompts[1].line_offset, byteOffsetOf(3), 'the attachment record keeps its byte offset');
  assert.equal(prompts[0].source_file_id, store.getFile(main).file_id);
  // Attribution follows every persisted prompt row: glm_one was written before the queued
  // prompt, and glm_two after the /clear and /compact boundaries, so it is charged to the
  // LAST boundary (the /compact row) rather than silently to the earlier human task.
  const byKey = new Map(calls.map((row) => [row.call_key, row]));
  assert.equal(byKey.get(`claude:${sessionId}::glm_one`).prompt_id, 'user-row-1');
  assert.equal(byKey.get(`claude:${sessionId}::glm_two`).prompt_id, 'user-row-4', 'the /compact boundary owns the next turn');

  // Spawn and reported rows carry their source file too.
  const spawns = testList.dumpTable(store, 'usage_spawns', 'tool_use_id');
  assert.equal(spawns.length, 1);
  assert.equal(spawns[0].source_file_id, store.getFile(main).file_id);
  assert.equal(spawns[0].prompt_id, 'user-row-1');
  const reported = store.db.prepare('SELECT * FROM usage_session_reported').get();
  assert.equal(reported.total_cost_usd, 3.25);
  assert.equal(reported.source_file_id, store.getFile(main).file_id);

  // The stored rollup still agrees with a fresh derivation.
  // The subagent call is attributed through its spawn to the prompt that was current when
  // the Task tool_use was written (user-row-1), not to a later prompt.
  assert.deepEqual(
    store.db.prepare('SELECT session_id, prompt_id, agent_id, calls FROM usage_rollup ORDER BY 1,2,3').all(),
    [
      { session_id: sessionId, prompt_id: 'user-row-1', agent_id: '', calls: 1 },
      { session_id: sessionId, prompt_id: 'user-row-1', agent_id: 'glm', calls: 1 },
      { session_id: sessionId, prompt_id: 'user-row-4', agent_id: '', calls: 1 },
    ],
  );
});

S.test('the PARSER_VERSION 3 replay replaces the old reading\'s facts and is idempotent afterwards', () => {
  const dir = testList.makeDir('ul-replay-');
  const projects = path.join(dir, 'projects');
  const sessionId = 'rrrrrrrr-1111-2222-3333-444444444444';
  fs.mkdirSync(projects, { recursive: true });
  const main = path.join(projects, `${sessionId}.jsonl`);
  testList.writeLines(main, [
    testList.claudeUser('user-row-1', 'replay me', '2026-10-14T09:00:00.000Z'),
    testList.glmAssistant({ id: 'glm_replay', ts: '2026-10-14T09:00:01.000Z', output: 21, content: [{ type: 'tool_use', id: 'tu_r', name: 'Task', input: {} }] }),
    { type: 'cost-state', sessionId, totalCostUSD: 1, modelUsage: {} },
  ]);

  const store = testList.open(path.join(dir, 'usage.db'));
  S.createUsageIngestor({ store }).ingestFile(main);
  const revisionAfterFirst = store.revision();
  const fileId = store.getFile(main).file_id;

  // A v2 reading of the SAME file: call keys carried the requestId, prompts/spawns/reported
  // carried no source provenance. That is what the v2 writer left in the wild.
  store.db.prepare('UPDATE usage_files SET parser_version = 2 WHERE source_path = ?').run(main);
  store.db.prepare(
    `INSERT INTO usage_calls (call_key, provider, session_id, agent_id, ts, model, input, output,
       cache_read, cache_write_5m, cache_write_1h, reasoning, output_final, basis, source_file_id, line_offset)
     VALUES (?, 'claude', ?, '', 1, NULL, 1, 999, 0, 0, 0, 0, 1, 'record', ?, 99)`,
  ).run(`claude:stale-msg:stale-req`, sessionId, fileId);
  store.db.prepare("INSERT INTO usage_prompts (session_id, prompt_id, ts, preview) VALUES (?, 'stale-prompt', 1, 'stale')").run(sessionId);
  store.db.prepare("INSERT INTO usage_spawns (session_id, tool_use_id, prompt_id) VALUES (?, 'stale-spawn', NULL)").run(sessionId);
  // The reported row already exists (the transcript has a cost-state line): strip its v3
  // provenance and move its offset past the file, which is what a v2 writer left behind.
  store.db
    .prepare('UPDATE usage_session_reported SET total_cost_usd = 9, observed_line_offset = 99, source_file_id = NULL WHERE session_id = ?')
    .run(sessionId);

  // The re-read: parser_version 2 != 3, so the checkpoint is discarded, the file is read from
  // 0 and its own stale facts are replaced.
  assert.equal(S.createUsageIngestor({ store }).ingestFile(main).done, true);
  assert.equal(store.getFile(main).parser_version, S.PARSER_VERSION);

  const keys = store.db.prepare('SELECT call_key FROM usage_calls ORDER BY call_key').all().map((r) => r.call_key);
  assert.deepEqual(keys, [`claude:${sessionId}::glm_replay`], 'the stale v2 key is gone');
  // The stale prompt/spawn/reported rows have no source_file_id, so they are NOT this file's
  // to delete -- but a v3 re-read re-states the same (session, prompt) rows, which FILLS them
  // rather than duplicating them. Nothing invents an owner for a row it cannot prove.
  assert.equal(store.db.prepare("SELECT count(*) AS n FROM usage_prompts WHERE prompt_id = 'user-row-1'").get().n, 1);
  assert.equal(store.db.prepare("SELECT source_file_id FROM usage_prompts WHERE prompt_id = 'user-row-1'").get().source_file_id, fileId);
  assert.equal(store.db.prepare("SELECT count(*) AS n FROM usage_spawns WHERE tool_use_id = 'tu_r'").get().n, 1);
  assert.equal(store.db.prepare("SELECT source_file_id FROM usage_spawns WHERE tool_use_id = 'tu_r'").get().source_file_id, fileId);
  assert.equal(store.db.prepare('SELECT total_cost_usd FROM usage_session_reported').get().total_cost_usd, 1, 'the re-read restates the reported row');

  // A fresh ingest of the same bytes agrees exactly on the facts the replay owns.
  // (The injected v2-style rows have no source_file_id, so no source may claim -- or
  // delete -- them; they are compared no further than the two assertions above.)
  const freshStore = testList.open(path.join(dir, 'fresh.db'));
  S.createUsageIngestor({ store: freshStore }).ingestFile(main);
  const settled = (s) => JSON.stringify({
    calls: testList.dumpTable(s, 'usage_calls', 'call_key'),
    prompts: testList.dumpTable(s, 'usage_prompts', 'prompt_id', 'WHERE source_file_id IS NOT NULL'),
    reported: testList.dumpTable(s, 'usage_session_reported', 'session_id'),
  });
  assert.equal(settled(store), settled(freshStore));

  // The replay itself was a fact change; a second, byte-identical pass is not.
  const revisionAfterReplay = store.revision();
  assert.ok(revisionAfterReplay > revisionAfterFirst, 'the replay changed facts');
  S.createUsageIngestor({ store }).ingestFile(main);
  assert.equal(store.revision(), revisionAfterReplay, 'a no-op replay advances nothing');
});

// Fix 3, end to end: the ingestor hands its pricer to the store as a `price` callback, so
// a call is priced from the MERGED stored fact. A transcript whose big snapshot arrives before
// the model is named must still be priced on the big counts, with the model the row kept.
S.test('the ingestor prices the merged stored fact through the store, not the last snapshot', () => {
  const dir = testList.makeDir('ul-price-');
  const projects = path.join(dir, 'projects');
  const sessionId = 'pppppppp-1111-2222-3333-444444444444';
  fs.mkdirSync(projects, { recursive: true });
  const main = path.join(projects, `${sessionId}.jsonl`);

  // Two snapshots of ONE response: the first carries the full output but no model, the second
  // names the model while reporting much smaller counts.
  const snapshot = (over) => ({
    type: 'assistant',
    timestamp: '2026-10-14T09:00:00.000Z',
    message: {
      id: 'glm_price_merge',
      model: 'glm-5-3',
      stop_reason: 'end_turn',
      content: [],
      usage: { input_tokens: 0, output_tokens: 0, cache_read_input_tokens: 0, cache_creation_input_tokens: 0, ...over },
    },
  });
  const first = snapshot({ output_tokens: 400 });
  first.message.model = '';
  const second = snapshot({ input_tokens: 7, output_tokens: 7 });
  testList.writeLines(main, [
    testList.claudeUser('u1', 'price this', '2026-10-14T08:59:59.000Z'),
    first,
    second,
  ]);

  const callsPriced = [];
  const pricer = {
    price(call) {
      callsPriced.push({ model: call.model, input: call.input, output: call.output });
      // A stand-in for the real tariff: the cost is a function of the MERGED counts.
      return { cost_micros: call.output * 100, price_version: 'p-test' };
    },
  };

  const store = testList.open(path.join(dir, 'usage.db'));
  const ingestor = S.createUsageIngestor({ store, pricer });
  assert.equal(ingestor.ingestFile(main).done, true);

  const row = store.db.prepare('SELECT * FROM usage_calls').get();
  assert.equal(row.output, 400, 'the merged fact keeps the max output');
  assert.equal(row.model, 'glm-5-3', 'and the model the later snapshot named');
  assert.deepEqual(callsPriced, [{ model: 'glm-5-3', input: 7, output: 400 }], 'the pricer saw the merged row exactly once');
  assert.equal(row.cost_micros, 40000, 'the stored cost describes the merged fact');
  assert.equal(row.price_version, 'p-test');
});

// Fix 1, end to end: a purged prompt stays purged across the parser-version replay that
// deletes and re-creates its row.
S.test('a purge survives a parser-version replay of its transcript', () => {
  const dir = testList.makeDir('ul-purge-replay-');
  const projects = path.join(dir, 'projects');
  const sessionId = 'qqqqqqqq-1111-2222-3333-444444444444';
  fs.mkdirSync(projects, { recursive: true });
  const main = path.join(projects, `${sessionId}.jsonl`);
  testList.writeLines(main, [
    testList.claudeUser('u-purge', 'a prompt the user wants gone', '2026-10-14T09:00:00.000Z'),
    testList.glmAssistant({ id: 'glm_p', ts: '2026-10-14T09:00:01.000Z', output: 4 }),
  ]);

  const store = testList.open(path.join(dir, 'usage.db'));
  S.createUsageIngestor({ store }).ingestFile(main);
  assert.equal(store.db.prepare("SELECT text FROM usage_prompts WHERE prompt_id = 'u-purge'").get().text, 'a prompt the user wants gone');

  store.purgePromptText(sessionId, 'u-purge');

  // Force the replay: a checkpoint stamped with another parser version is discarded, which
  // resets this source's facts (calls AND prompts) and re-reads the file from 0.
  store.db.prepare('UPDATE usage_files SET parser_version = ? WHERE source_path = ?').run(S.PARSER_VERSION - 1, main);
  assert.equal(S.createUsageIngestor({ store }).ingestFile(main).done, true);

  const replayed = store.db.prepare("SELECT * FROM usage_prompts WHERE prompt_id = 'u-purge'").get();
  assert.ok(replayed, 'the prompt row survives the replay');
  assert.equal(replayed.preview, null);
  assert.equal(replayed.text, null, 'a replay must not resurrect purged text');
  assert.equal(store.isPromptPurged(sessionId, 'u-purge'), true);
});

// Follow-up: the case above is the only real `fs.copyFileSync` read of
// checked-in fixtures in this reader (`tests/fixtures/usage-ledger/codex-forked*.jsonl`). A split
// helper must DECLARE what it reads, or the entry's canonical input digest can omit a fixture change
// (the read would be invisible to the graph as well). The expected paths are parsed out of this
// file's own source with the repository's acorn -- a canned list could silently drift from the
// copies the case actually makes.
S.test('the fork fixtures this reader copies are exactly the declared inputs', () => {
  const acorn = require('acorn');
  const helperRel = 'packages/ctm/tests/usage-ledger-ingest.test/init/01.js';
  const ownerRel = 'packages/ctm/tests/usage-ledger-ingest.test.js';
  const controlRel = 'packages/ctm/tests/fixtures/usage-ledger/codex-record.jsonl';
  const rootDir = path.join(__dirname, '..', '..', '..', '..', '..');
  const digestLib = require('../../../../../tools/test-input-digest.js');
  const helperSource = fs.readFileSync(__filename, 'utf8');
  const ownerSource = fs.readFileSync(path.join(__dirname, '..', '..', 'usage-ledger-ingest.test.js'), 'utf8');

  // 1) recover the callback, then the fixture-dir initializer plus every
  //    `fs.copyFileSync(path.join(<that dir>, '<name>'), ...)` source inside it.
  const bodies = [];
  const findCase = (node) => {
    if (!node || typeof node !== 'object') return;
    if (Array.isArray(node)) { for (const child of node) findCase(child); return; }
    const name = node.arguments && node.arguments[0] && node.arguments[0].type === 'Literal' ? node.arguments[0].value : '';
    const callee = node.callee;
    const isTestCallee = callee && ((callee.type === 'Identifier' && callee.name === 'test')
      || (callee.type === 'MemberExpression' && !callee.computed && callee.property.name === 'test'));
    if (node.type === 'CallExpression' && isTestCallee
      && typeof name === 'string' && name.startsWith('two forks of one parent')) bodies.push(node.arguments[1]);
    for (const key of Object.keys(node)) { if (key !== 'type') findCase(node[key]); }
  };
  findCase(acorn.parse(helperSource, { ecmaVersion: 'latest', sourceType: 'script' }));
  assert.equal(bodies.length, 1, 'exactly one case in this reader');

  const statements = [];
  const collectStatements = (node) => {
    if (!node || typeof node !== 'object') return;
    if (Array.isArray(node)) { for (const child of node) collectStatements(child); return; }
    if (node.type === 'VariableDeclaration' || node.type === 'ExpressionStatement') statements.push(node);
    for (const key of Object.keys(node)) { if (key !== 'type') collectStatements(node[key]); }
  };
  collectStatements(bodies[0]);

  // `const fixtureDir = path.join(S.__dirname, 'fixtures', 'usage-ledger')`. state.js binds the
  // ENTRY's `__dirname`, so an `S.__dirname` base means `packages/ctm/tests` itself.
  const dirSegments = new Map();
  for (const statement of statements) {
    if (statement.type !== 'VariableDeclaration') continue;
    for (const declarator of statement.declarations) {
      const init = declarator.init;
      if (!init || init.type !== 'CallExpression' || init.arguments.length < 2) continue;
      const callee = init.callee;
      if (!(callee.type === 'MemberExpression' && callee.object.type === 'Identifier' && callee.object.name === 'path'
        && (callee.property.name === 'join' || callee.property.name === 'resolve'))) continue;
      const base = init.arguments[0];
      if (!(base.type === 'MemberExpression' && base.object.type === 'Identifier' && base.object.name === 'S' && base.property.name === '__dirname')) continue;
      if (!init.arguments.slice(1).every((argument) => argument.type === 'Literal' && typeof argument.value === 'string')) continue;
      dirSegments.set(declarator.id.name, init.arguments.slice(1).map((argument) => argument.value));
    }
  }
  const copied = [];
  const visit = (node) => {
    if (!node || typeof node !== 'object') return;
    if (Array.isArray(node)) { for (const child of node) visit(child); return; }
    if (node.type === 'CallExpression' && node.callee.type === 'MemberExpression'
      && node.callee.object.type === 'Identifier' && node.callee.object.name === 'fs' && node.callee.property.name === 'copyFileSync') {
      const source = node.arguments[0];
      if (source && source.type === 'CallExpression' && source.callee.type === 'MemberExpression'
        && source.callee.object.type === 'Identifier' && source.callee.object.name === 'path' && source.callee.property.name === 'join'
        && source.arguments[0] && source.arguments[0].type === 'Identifier' && dirSegments.has(source.arguments[0].name)
        && source.arguments[1] && source.arguments[1].type === 'Literal' && typeof source.arguments[1].value === 'string') {
        copied.push([...dirSegments.get(source.arguments[0].name), source.arguments[1].value]);
      }
    }
    for (const key of Object.keys(node)) { if (key !== 'type') visit(node[key]); }
  };
  for (const statement of statements) visit(statement);
  assert.ok(dirSegments.size >= 1, 'the case derives its fixture directory from the entry __dirname');
  assert.equal(copied.length, 2, 'the case copies exactly two checked-in fixtures');
  const expected = copied.map((segments) => `packages/ctm/tests/${segments.join('/')}`);
  assert.equal(new Set(expected).size, 2, 'the case copies no fixture twice');
  for (const rel of expected) assert.ok(fs.existsSync(path.join(rootDir, rel)), `${rel} must be a real checked-in file`);

  // 2) a bounded synthetic owner -> helper graph. No Git, no buildGraph, no child process, no scan.
  const graph = {
    edges: new Map([[ownerRel, new Set([helperRel])], [helperRel, new Set()]]),
    readEdges: new Map(), readReverse: new Map(), execEdges: new Map(), execReverse: new Map(),
    reverse: new Map(), dynamicCounts: new Map(), scanErrors: new Map(),
  };
  const shas = new Map([[ownerRel, 'sha:owner'], [helperRel, 'sha:helper'], [controlRel, 'sha:control']]);
  for (const rel of expected) shas.set(rel, `sha:${rel}`);
  const asked = [];
  const readText = (rel) => {
    asked.push(rel);
    if (rel === helperRel) return helperSource;
    if (rel === ownerRel) return ownerSource;
    throw new Error(`unexpected digest source ${rel}`);
  };
  const opts = { graph, rootDir, blobShaOf: shas, readText, assetDigestFor: () => 'FIXED_ASSET_DIGEST', tier: 'unit', fileTimeoutMs: 60000, resourceClass: ['pure'] };
  const base = digestLib.digestForTest(ownerRel, opts);

  // 3) the declaration is exactly the case's copy sources, and only the entry/reader were consulted:
  //    that is what makes a fixture change reach the LOGICAL entry's own input digest.
  assert.deepEqual(base.manifest.filter((row) => row[0] === 'source-read').map((row) => row[1]).sort(), [...expected].sort(), 'declared reads must be exactly the copy sources');
  assert.deepEqual([...new Set(asked)].sort(), [helperRel, ownerRel].sort(), 'only the entry and this reader carry a declaration');
  assert.deepEqual(base.manifest.filter((row) => row[0] === 'asset'), [['asset', '', 'FIXED_ASSET_DIGEST']], 'the asset digest is fixed for this probe');
  assert.match(base.digest, /^[0-9a-f]{64}$/);

  // 4) each declared fixture changes the digest on its own; an unrelated tracked fixture does not.
  for (const rel of expected) {
    const mutated = new Map(shas);
    mutated.set(rel, 'sha:mutated');
    assert.notEqual(digestLib.digestForTest(ownerRel, { ...opts, blobShaOf: mutated }).digest, base.digest, `mutating ${rel} must change the entry digest`);
  }
  const control = new Map(shas);
  control.set(controlRel, 'sha:mutated');
  assert.equal(digestLib.digestForTest(ownerRel, { ...opts, blobShaOf: control }).digest, base.digest, 'an unrelated tracked fixture must not change the entry digest');
});
