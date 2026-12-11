'use strict';
const S = require('../state');
const ptmpDir = require('../parts/01-tmp-dir');
const assert = require('node:assert/strict');



S.test('readLedgerSession on a pre-v3 ledger reports unavailable metadata instead of throwing on missing columns', () => {
  // Seed with the REAL writer (v3 facts), then devolve the file and read it through a READONLY
  // handle -- the reader is what this test is about; the legacy writer does not exist.
  const { dbPath, store } = ptmpDir.seededLedger('usage-ledger-read-legacy-', (ledger) => {
    ledger.upsertBatch({
      file: S.file({ source_path: '/r/legacy.jsonl', session_id: 'legacy-1' }),
      checkpoint: { read_offset: 4, size_seen: 4, status: 'current', parser_version: S.PARSER_CURRENT, mtime_ms: S.OBSERVED_MTIME_MS },
      prompts: [{ session_id: 'legacy-1', prompt_id: 'p1', ts: 10, preview: 'old' }],
      calls: [ptmpDir.call({ call_key: 'legacy:1', session_id: 'legacy-1', ts: 11 })],
    });
  });
  ptmpDir.devolveLedgerToV2(store);
  store.close();
  const ledger = ptmpDir.openReadonlyLedger(dbPath);

  const model = S.readLedgerSession(ledger, {
    provider_sessions: [{
      session_id: 'legacy-1', role: 'self', source_path: '/r/legacy.jsonl',
      expected_size: 4, expected_modified_at: null,
    }],
  });
  assert.deepEqual(model.availability, {
    files: true, rollup: true, prompts: true, agents: true, reported: true, calls: true,
    call_identity: false, prompt_metadata: false, prompt_aliases: false, revision: false,
    source_event_digest: false, prompt_content_fingerprint: false, prompt_native_turn_id: false,
    // The source-file column predicate is reported like every other optional column.
    // This devolved file never dropped `source_file_id`, so the reader still sees it.
    prompt_source_file: true,
  });
  assert.equal(model.revision, null, 'a ledger with no meta table has no known revision');
  assert.equal(model.totals.calls, 1);
  assert.equal(model.prompts[0].provider_message_digest, null);
  assert.equal(model.prompts[0].native_turn_id, null, 'a pre-v5 ledger has no native turn id to claim');
  assert.equal(model.prompts[0].kind, null);
  assert.equal(model.prompts[0].text, null);
  assert.equal(model.prompts[0].text_truncated, null);
  assert.deepEqual(model.prompts[0].aliases, []);
  assert.equal(model.aliases_truncated, false);
  // A pre-v3 prompt has no stored text to offer, and the page says so rather than inventing one.
  assert.equal(model.prompts[0].text_available, false);
  assert.equal(model.prompts[0].detail_available, false);
  assert.equal(model.prompts[0].overview_text_truncated, false);

  const page = S.readLedgerCalls(ledger, ['legacy-1'], { limit: 10 });
  assert.equal(page.identity_available, false);
  assert.equal(page.calls.length, 1);
  // Explicitly unavailable, never omitted and never invented.
  assert.equal(page.calls[0].request_id, null);
  assert.equal(page.calls[0].identity_conflict, null);
});

S.test('readLedgerSession on an empty scope answers zeroed coverage and empty arrays', () => {
  const store = ptmpDir.buildScopedLedger();
  const model = S.readLedgerSession(store.db, { provider_sessions: [] });
  assert.deepEqual(model.coverage, {
    files_total: 0, files_current: 0, files_error: 0, bytes_total: 0, bytes_read: 0, skipped_lines: 0,
    files_shown: 0, sources_truncated: false,
    expected_source_count: 0, discovered_source_count: 0,
    missing_source_count: 0, stale_source_count: 0, unknown_source_count: 0,
    expected_sources: [], discovered_sources: [], missing_sources: [], stale_sources: [], unknown_sources: [],
    last_observed_at: null,
    // 0/0 proves nothing, so it is never "complete".
    complete: false,
    scope_truncated: false,
    truncation_reasons: [],
    unverified: ['hidden_sdk_requests'],
  });
  assert.equal(model.totals.calls, 0);
  assert.equal(model.totals.cost_micros, null, 'no priced call means the cost is UNKNOWN, not zero');
  assert.deepEqual(model.rollup, []);
  assert.equal(model.rollup_truncated, false);
  assert.deepEqual(model.prompts, []);
  assert.equal(model.prompts_truncated, false);
  assert.deepEqual(model.agents, []);
  assert.deepEqual(model.reported, []);
  assert.equal(model.price_version, null);
});

S.test('readLedgerSession passes the scope truncation through to coverage instead of hiding it', () => {
  const store = ptmpDir.openLedger('usage-ledger-read-truncated-');
  const model = S.readLedgerSession(store.db, {
    provider_sessions: [],
    scope_truncated: true,
    truncation_reasons: ['provider_limit', 'depth_limit'],
  });
  assert.equal(model.coverage.scope_truncated, true);
  assert.deepEqual(model.coverage.truncation_reasons, ['provider_limit', 'depth_limit']);
  assert.equal(model.coverage.complete, false);
});

S.test('readLedgerCalls pages 250 calls newest-first with limit 100: three pages, no duplicates, no gaps, next null last', () => {
  const store = ptmpDir.buildPagingLedger();
  const seen = [];
  let cursor = null;
  let pages = 0;
  for (;;) {
    const page = S.readLedgerCalls(store.db, ['pg'], { beforeTs: cursor?.before_ts ?? null, beforeKey: cursor?.before_key ?? null, limit: 100 });
    pages += 1;
    seen.push(...page.calls.map((row) => row.call_key));
    if (!page.next) {
      assert.equal(page.calls.length, 50, 'the final page carries the remainder');
      break;
    }
    cursor = page.next;
    assert.ok(pages < 10, 'paging terminates');
  }
  assert.equal(pages, 3, '250 calls / limit 100 = 3 pages');
  assert.equal(seen.length, 250, 'every call was returned exactly once');
  assert.equal(new Set(seen).size, 250, 'no duplicate call_key across pages');
  const expected = Array.from({ length: 250 }, (_, i) => `k${String(i).padStart(4, '0')}`).sort();
  assert.deepEqual([...seen].sort(), expected, 'no gap: the union equals the full set');
  // Newest first: ts strictly descending across the whole stream.
  const tsStream = [];
  let c = null;
  for (;;) {
    const page = S.readLedgerCalls(store.db, ['pg'], { beforeTs: c?.before_ts ?? null, beforeKey: c?.before_key ?? null, limit: 100 });
    tsStream.push(...page.calls.map((row) => row.ts));
    if (!page.next) break;
    c = page.next;
  }
  for (let i = 1; i < tsStream.length; i += 1) assert.ok(tsStream[i] < tsStream[i - 1], 'strictly descending ts');
});

S.test('readLedgerCalls clamps the page limit, refuses a partial cursor, and carries the identity columns', () => {
  const store = ptmpDir.buildPagingLedger();
  // A non-positive / non-numeric limit falls back to the 100 default.
  assert.equal(S.readLedgerCalls(store.db, ['clamp'], { limit: 0 }).calls.length, 100);
  assert.equal(S.readLedgerCalls(store.db, ['clamp'], { limit: Number.NaN }).calls.length, 100);
  assert.equal(S.readLedgerCalls(store.db, ['clamp'], { limit: -5 }).calls.length, 100);
  // A fractional limit is truncated.
  assert.equal(S.readLedgerCalls(store.db, ['clamp'], { limit: 1.9 }).calls.length, 1);
  // An over-large limit is capped at 500 even though 600 rows exist for the session.
  const capped = S.readLedgerCalls(store.db, ['clamp'], { limit: 1_000_000 });
  assert.equal(capped.calls.length, 500);
  assert.ok(capped.next, 'the capped page still has more');
  // A partial cursor (only one half) is ignored, not silently applied.
  const full = S.readLedgerCalls(store.db, ['clamp'], { limit: 5 });
  const partial = S.readLedgerCalls(store.db, ['clamp'], { limit: 5, beforeTs: full.calls[0].ts });
  assert.deepEqual(partial.calls.map((r) => r.call_key), full.calls.map((r) => r.call_key));
  // The response identity travels with the page (evidence, never an admission requirement).
  assert.equal(capped.identity_available, true);
  assert.ok(Object.hasOwn(capped.calls[0], 'request_id'));
  assert.ok(Object.hasOwn(capped.calls[0], 'identity_conflict'));
  assert.equal(capped.calls[0].request_id, null);
  // An empty session list is empty, not an error.
  assert.deepEqual(S.readLedgerCalls(store.db, [], { limit: 10 }), { calls: [], next: null, identity_available: true });
});

S.test('readLedgerCalls exposes a recorded identity conflict without re-labelling or pricing it', () => {
  const store = ptmpDir.openLedger('usage-ledger-read-identity-');
  store.upsertBatch({
    file: S.file({ source_path: '/r/identity.jsonl', session_id: 'id-1' }),
    calls: [ptmpDir.call({
      call_key: 'claude:id:1', session_id: 'id-1', ts: 5, request_id: 'req-a', identity_conflict: 1,
      model: 'glm-5-3', cost_micros: null, price_version: 'v1',
    })],
  });
  const page = S.readLedgerCalls(store.db, ['id-1'], { limit: 10 });
  assert.equal(page.calls[0].request_id, 'req-a');
  assert.equal(page.calls[0].identity_conflict, 1);
  assert.equal(page.calls[0].cost_micros, null, 'an ambiguous identity stays unpriced');
});

S.test('coverage rejects orphan mappings, unread bytes and native missing paths; context sorts timestamps', () => {
  const core = ptmpDir.buildCoreDb({ ctmSessions: ['root'], workerSessions: [{ ctm_session_id: 'orphan', parent_ctm_session_id: 'root' }], agentSessions: [
    { session_id: 'r', provider: 'codex', ctm_session_id: 'root', jsonl_path: '/r/current', file_size: 10, tokens_ctx: 7, tokens_updated_at: '2026-10-15 14:00:00' },
    { session_id: 'older', provider: 'codex', ctm_session_id: 'root', jsonl_path: '/r/older', tokens_ctx: 2, tokens_updated_at: '2026-10-15T13:00:00Z' },
    { session_id: 'invalid', provider: 'codex', ctm_session_id: 'root', tokens_ctx: 'bad', tokens_updated_at: 'invalid' },
    { session_id: 'native', provider: 'codex', parent: 'r' },
  ] });
  const scope = S.resolveScope(core, 'root');
  assert.equal(scope.last_context.tokens_ctx, 7);
  assert.ok(scope.missing_mappings.some((row) => row.provider_session_id === 'native'));
  const store = ptmpDir.openLedger('usage-ledger-read-incomplete-');
  store.upsertBatch({ file: S.file({ source_path: '/r/current', session_id: 'r' }), checkpoint: { read_offset: 5, size_seen: 10, status: 'current', parser_version: S.PARSER_CURRENT, mtime_ms: S.OBSERVED_MTIME_MS } });
  const model = S.readLedgerSession(store.db, scope);
  assert.equal(model.coverage.complete, false);
  assert.ok(model.coverage.stale_sources.some((row) => row.reason === 'read_offset_behind'));
  const mapped = { provider_sessions: [{ session_id: 'r', source_path: '/r/current' }], missing_mappings: [{ reason: 'no_provider_mapping' }] };
  store.db.prepare('UPDATE usage_files SET read_offset = size_seen').run();
  assert.equal(S.readLedgerSession(store.db, mapped).coverage.complete, false);
});

// Read-only canonical/source-qualified task projection over synthetic SQLite schemas.
S.taskRead = require('../../../lib/usage-ledger/task-read');
S.taskGrouping = require('../../../lib/usage-ledger/task-grouping');
S.taskScope = { provider_sessions: [{ session_id: 'claude', role: 'self' }, { session_id: 'codex', role: 'self' }, { session_id: 'worker', role: 'delegated' }] };

S.test('canonical zero-call humans are visible, assistant/setup phantoms excluded, separators retained', () => {
  const core = ptmpDir.canonicalCore([
    { id: 'human', text: 'first' }, { id: 'assistant', itemKind: 'assistant_final' },
    { id: 'setup', kind: 'setup' }, { id: 'hidden', visible: false },
    { id: 'command', kind: 'clear', noPrompt: true }, { id: 'newest', text: 'latest human' },
    { id: 'workerbrief', session: 'worker' },
  ]);
  const ledger = ptmpDir.openLedger('usage-ledger-task-zero-');
  const result = S.taskRead.readTaskProjection(core, ledger.db, 'ctm', S.taskScope, { prompts: [], rollup: [], revision: 4 });
  assert.deepEqual(result.task_snapshot.turns.map((r) => r.canonical_turn_id), ['human', 'command', 'newest']);
  assert.equal(result.task_projection.turns.find((r) => r.canonical_turn_id === 'newest').totals.calls, 0);
  assert.equal(result.task_projection.tasks.length, 2);
  assert.equal(result.task_projection.persistence_pending, false);
  assert.equal(result.task_snapshot.migration_unavailable, true);
});

S.test('exact aliases and source events link uniquely; collisions remain qualified and unresolved', () => {
  const core = ptmpDir.canonicalCore([
    { id: 'a', digest: 'uuid-a' }, { id: 'b', event: 'codex-event' },
    { id: 'ambiguous-1', digest: 'collision' }, { id: 'ambiguous-2', digest: 'collision' },
  ]);
  const prompts = [
    { session_id: 'claude', prompt_id: 'same', kind: 'human', aliases: ['uuid-a'], ts: 1, text: 'a' },
    { session_id: 'codex', prompt_id: 'native-id-not-canonical', kind: 'human', source_event_digest: 'codex-event', ts: 2, text: 'b' },
    { session_id: 'codex', prompt_id: 'same', kind: 'human', provider_message_digest: 'collision', ts: 3, text: 'ambiguous' },
    { session_id: 'worker', prompt_id: 'brief', kind: 'human', ts: 4, text: 'machine brief' },
  ];
  const snapshot = S.taskRead.buildTaskSnapshot(core, 'ctm', S.taskScope, { prompts });
  assert.deepEqual(snapshot.turns.find((r) => r.canonical_turn_id === 'a').source_refs, [{ session_id: 'claude', prompt_id: 'same' }]);
  assert.equal(snapshot.turns.find((r) => r.canonical_turn_id === 'b').source_refs[0].prompt_id, 'native-id-not-canonical');
  assert.equal(snapshot.ambiguous_count, 1);
  assert.equal(snapshot.turns.filter((r) => r.identity_basis === 'ambiguous').length, 1);
  assert.ok(!snapshot.turns.some((r) => r.provider_session_id === 'worker'));
  const incomplete = S.taskRead.buildTaskSnapshot(core, 'ctm', S.taskScope, { prompts: [prompts[0]], aliases_truncated: true });
  assert.equal(incomplete.pending_count, 1);
  assert.equal(incomplete.turns.find((r) => r.canonical_turn_id === 'a').source_refs.length, 0);
  const separate = S.taskRead.buildTaskSnapshot(ptmpDir.buildCoreDb(), 'ctm', S.taskScope, { prompts: [
    { session_id: 'claude', prompt_id: 'same', text: 'one' }, { session_id: 'codex', prompt_id: 'same', text: 'two' },
  ] });
  assert.equal(new Set(separate.turns.map((r) => r.turn_key)).size, 2);
  assert.equal(separate.canonical_available, false);
});

S.test('established rules preserve typo nudges, repeats, dividers, provisional unknown text and judge validation', () => {
  const turns = [
    { turn_key: 'a', kind: 'human', text: 'build app' }, { turn_key: 'b', kind: 'human', text: 'contnue' },
    { turn_key: 'c', kind: 'human', text: 'contnue' }, { turn_key: 'd', kind: 'clear', text: '/clear' },
    { turn_key: 'e', kind: 'human', text: null }, { turn_key: 'f', kind: 'human', text: 'other work' },
  ];
  const rows = S.taskGrouping.resolveTasks(turns);
  assert.deepEqual(rows.map((r) => r.rule_source), ['first', 'nudge', 'nudge', 'divider', 'pending_text', 'own']);
  assert.deepEqual(rows.map((r) => r.task_key), ['a', 'a', 'a', null, 'e', 'f']);
  assert.equal(rows[5].predecessor_turn_key, 'e');
  assert.equal(S.taskGrouping.applyJudgeAnswer({ choice: 'bad', probabilities: { starts_new_task: 0.1, continues_current_task: 0.9 } }).valid, false);
  assert.equal(S.taskGrouping.applyJudgeAnswer({ choice: 'continues_current_task' }).pending, true);
  assert.equal(S.taskGrouping.applyJudgeAnswer({ choice: 'starts_new_task', probabilities: { starts_new_task: 1.1, continues_current_task: -0.1 } }).valid, false);
  assert.equal(S.taskGrouping.applyJudgeAnswer({ choice: 'continues_current_task', probabilities: { starts_new_task: 0.6, continues_current_task: 0.4 } }).split, true);
  assert.ok(S.taskGrouping.buildJudgeState({ taskHead: 'x'.repeat(5000), prev: 'x'.repeat(5000), prompt: 'x'.repeat(5000), next: 'x'.repeat(5000) }).length <= 2400);
  const judged = [...turns.slice(0, 1), { turn_key: 'j', kind: 'human', text: 'different', judge_relation: 'continues_current_task', judge_probability: 0.8, judge_fingerprint: 'current', judge_context_fingerprint: 'current' }];
  assert.equal(S.taskGrouping.resolveTasks(judged, { grouping: 'heuristics', fingerprint: 'current' })[1].task_key, 'j');
  assert.equal(S.taskGrouping.resolveTasks(judged, { grouping: 'jev', fingerprint: 'current' })[1].task_key, 'a');
  judged[1].judge_context_fingerprint = 'stale';
  assert.equal(S.taskGrouping.resolveTasks(judged, { grouping: 'jev' })[1].task_key, 'j');
  judged[1].judge_context_fingerprint = 'current';
  judged[1].user_relation = 'starts_new_task';
  assert.equal(S.taskGrouping.resolveTasks(judged, { grouping: 'jev', fingerprint: 'current' })[1].relation_source, 'user');
});

S.test('nested native spawn proof owns machine prompts; cycles keep their calls unlinked', () => {
  const core = ptmpDir.canonicalCore([{ id: 'root-human', digest: 'uuid' }]);
  const store = ptmpDir.openLedger('usage-ledger-task-native-');
  store.db.exec(`INSERT INTO usage_files(file_id,source_path,provider,session_id,agent_id,parser_version,updated_at) VALUES
    (1,'/r/root','claude','claude','',3,1),(2,'/r/child','claude','claude','child',3,1);
    INSERT INTO usage_agents(session_id,agent_id,parent_tool_use_id) VALUES
    ('claude','child','spawn-child'),('claude','grandchild','spawn-grandchild'),('claude','cycle','spawn-cycle');
    INSERT INTO usage_spawns(session_id,tool_use_id,prompt_id,source_file_id) VALUES
    ('claude','spawn-child','human-prompt',1),('claude','spawn-grandchild','machine-prompt',2),('claude','spawn-cycle','machine-prompt',2);`);
  // The cycle's spawn comes from itself, never an inferred timestamp owner.
  store.db.exec("INSERT INTO usage_files(file_id,source_path,provider,session_id,agent_id,parser_version,updated_at) VALUES (3,'/r/cycle','claude','claude','cycle',3,1); UPDATE usage_spawns SET source_file_id=3 WHERE tool_use_id='spawn-cycle'");
  const ledger = { revision: 1, agents: [{session_id:'claude', agent_id:'grandchild', parent_agent_id:null, spawn_prompt_id:'machine-prompt'}], prompts: [{ session_id: 'claude', prompt_id: 'human-prompt', kind: 'human', aliases: ['uuid'] }], rollup: [
    { session_id: 'claude', prompt_id: 'human-prompt', agent_id: '', calls: 1, input: 1, cost_micros: 2, model: 'root' },
    { session_id: 'claude', prompt_id: 'machine-prompt', agent_id: 'grandchild', calls: 2, input: 3, cost_micros: null, unpriced_calls: 2, model: 'native' },
    { session_id: 'claude', prompt_id: 'machine-prompt', agent_id: 'cycle', calls: 4, model: 'cycle' },
    { session_id: 'worker', prompt_id: 'brief', agent_id: '', calls: 8, model: 'deepseek' },
  ] };
  const result = S.taskRead.readTaskProjection(core, store.db, 'ctm', S.taskScope, ledger);
  assert.equal(result.task_projection.tasks[0].totals.calls, 3);
  assert.equal(result.task_projection.tasks[0].totals.cost_micros, 2);
  assert.equal(result.task_projection.tasks[0].totals.unpriced_calls, 2);
  assert.deepEqual(result.task_projection.tasks[0].models.map((m) => m.model), ['root', 'native']);
  // A delegated row with NO launch edge and no recorded generation window cannot be owned: it is a
  // NAMED gap, never an unlinked bucket that hides which worker the calls came from.
  assert.equal(result.task_projection.unlinked.find((r) => r.reason === 'delegation_edge_missing').totals.calls, 8);
  assert.equal(result.task_projection.unlinked.find((r) => r.reason === 'native_agent_cycle').totals.calls, 4);
  assert.equal(ledger.agents[0].parent_agent_id, 'child');
  assert.equal(ledger.agents[0].spawn_prompt_id, 'human-prompt');
});

// ---------------------------------------------------------------------------
// Delegated worker usage is owned by the LEAD prompt that launched it
//
// A delegated row keeps every call it ever had: attribution only decides WHICH rendered turn
// owns it. The launch edge is the usage_delegations row -- the lead provider session, the prompt
// the launch call ran under, and the worker CTM session + generation -- and the generation window a
// worker's own runtime recorded decides which launch a row belongs to.
// ---------------------------------------------------------------------------
S.DELEGATION_PROMPT_A = { session_id: 'claude', prompt_id: 'p-a', kind: 'human', aliases: ['uuid-a'] };
S.DELEGATION_PROMPT_B = { session_id: 'claude', prompt_id: 'p-b', kind: 'human', aliases: ['uuid-b'] };

S.turnByCanonicalId = (result, id) => result.task_projection.turns.find((t) => t.canonical_turn_id === id);
S.unlinkedCalls = (result, reason) => result.task_projection.unlinked.find((r) => r.reason === reason)?.totals.calls ?? 0;

S.test('a worker resume moves each generation onto the lead prompt that launched it', () => {
  const core = ptmpDir.canonicalCore([{ id: 'A', text: 'launch worker', digest: 'uuid-a' }, { id: 'B', text: 'resume worker', digest: 'uuid-b' }]);
  const store = ptmpDir.openLedger('usage-ledger-delegation-resume-');
  ptmpDir.insertEdges(store, [
    { prompt_id: 'p-a', worker_ctm_session_id: 'W', generation: 1, ts: 900 },
    { prompt_id: 'p-b', worker_ctm_session_id: 'W', generation: 2, tool: 'resume', ts: 1900 },
  ]);
  const scope = ptmpDir.delegatedScope([{ session_id: 'wsess', ctm_session_id: 'W', generation: 2, generation_ends_ms: [1000] }]);
  const rollup = [
    ptmpDir.rollupRow({ session_id: 'wsess', prompt_id: 'w-gen1', model: 'deepseek', calls: 3, input: 30, cost_micros: 30, first_ts: 500, last_ts: 500 }),
    ptmpDir.rollupRow({ session_id: 'wsess', prompt_id: 'w-gen2', model: 'deepseek', calls: 2, input: 20, cost_micros: 20, first_ts: 2000, last_ts: 2000 }),
  ];
  const ledger = { revision: 1, totals: ptmpDir.sessionTotalsOf(rollup), prompts: [S.DELEGATION_PROMPT_A, S.DELEGATION_PROMPT_B], rollup };
  const before = JSON.stringify(rollup);
  const result = S.taskRead.readTaskProjection(core, store.db, 'ctm', scope, ledger);
  // Generation 1's calls end at the recorded boundary -> the LAUNCH prompt; the running generation's
  // calls belong to the RESUME prompt that started it.
  assert.equal(S.turnByCanonicalId(result, 'A').totals.calls, 3);
  assert.equal(S.turnByCanonicalId(result, 'A').totals.cost_micros, 30);
  assert.equal(S.turnByCanonicalId(result, 'B').totals.calls, 2);
  assert.equal(S.turnByCanonicalId(result, 'B').totals.cost_micros, 20);
  // The worker's own model is visible on BOTH lead turns -- that is the whole point.
  assert.deepEqual(S.turnByCanonicalId(result, 'A').models.map((m) => m.model), ['deepseek']);
  assert.deepEqual(S.turnByCanonicalId(result, 'B').models.map((m) => m.model), ['deepseek']);
  assert.deepEqual(result.task_projection.unlinked, []);
  ptmpDir.assertConserved(result, ledger, before);
});

S.test('a Codex root rollout (file agent_id = its own thread id) owns its launches as the main agent', () => {
  // ingest.js stores a Codex file's agent_id as the raw thread id, which for the ROOT rollout equals
  // the session id; that thread's calls are stored under the main agent ''. Reading the raw id made
  // every launch look like a native sub-agent with no spawn edge (native_spawn_unresolved, 10-20).
  const core = ptmpDir.canonicalCore([{ id: 'A', text: 'launch worker', digest: 'uuid-a' }]);
  const store = ptmpDir.openLedger('usage-ledger-delegation-codex-root-');
  ptmpDir.insertEdges(store, [{ prompt_id: 'p-a', worker_ctm_session_id: 'W', generation: 1, ts: 900 }], { agentId: 'CLAUDE' });
  const scope = ptmpDir.delegatedScope([{ session_id: 'wsess', ctm_session_id: 'W', generation: 1, generation_ends_ms: [] }]);
  const rollup = [ptmpDir.rollupRow({ session_id: 'wsess', prompt_id: 'w-1', model: 'deepseek', calls: 4, cost_micros: 40, first_ts: 950, last_ts: 960 })];
  const ledger = { revision: 1, totals: ptmpDir.sessionTotalsOf(rollup), prompts: [S.DELEGATION_PROMPT_A], rollup };
  const before = JSON.stringify(rollup);
  const result = S.taskRead.readTaskProjection(core, store.db, 'ctm', scope, ledger);
  assert.equal(S.turnByCanonicalId(result, 'A').totals.calls, 4);
  assert.deepEqual(S.turnByCanonicalId(result, 'A').models.map((m) => m.model), ['deepseek']);
  assert.deepEqual(result.task_projection.unlinked, []);
  ptmpDir.assertConserved(result, ledger, before);
});

S.test('a delegated row with no edge for its generation is delegation_edge_missing', () => {
  const core = ptmpDir.canonicalCore([{ id: 'A', text: 'launch worker', digest: 'uuid-a' }]);
  const store = ptmpDir.openLedger('usage-ledger-delegation-missing-');
  // Only generation 1 was ever launched from this scope; the worker is now RUNNING generation 2.
  ptmpDir.insertEdges(store, [{ prompt_id: 'p-a', worker_ctm_session_id: 'W', generation: 1, ts: 900 }]);
  const scope = ptmpDir.delegatedScope([{ session_id: 'wsess', ctm_session_id: 'W', generation: 2, generation_ends_ms: [1000] }]);
  const rollup = [ptmpDir.rollupRow({ session_id: 'wsess', prompt_id: 'w-gen2', model: 'deepseek', calls: 7, cost_micros: 70, first_ts: 2000, last_ts: 2000 })];
  const ledger = { revision: 1, totals: ptmpDir.sessionTotalsOf(rollup), prompts: [S.DELEGATION_PROMPT_A], rollup };
  const before = JSON.stringify(rollup);
  const result = S.taskRead.readTaskProjection(core, store.db, 'ctm', scope, ledger);
  assert.equal(S.unlinkedCalls(result, 'delegation_edge_missing'), 7);
  assert.equal(S.turnByCanonicalId(result, 'A').totals.calls, 0, 'a missing launch is never charged to the first prompt');
  ptmpDir.assertConserved(result, ledger, before);
});

S.test('two launches of one worker generation are delegation_edge_ambiguous', () => {
  const core = ptmpDir.canonicalCore([{ id: 'A', text: 'launch worker', digest: 'uuid-a' }, { id: 'B', text: 'resume worker', digest: 'uuid-b' }]);
  const store = ptmpDir.openLedger('usage-ledger-delegation-ambiguous-');
  // The SAME (worker, generation) launched from two different lead prompts: no arbitrary winner.
  ptmpDir.insertEdges(store, [
    { prompt_id: 'p-a', worker_ctm_session_id: 'W', generation: 2, ts: 900 },
    { prompt_id: 'p-b', worker_ctm_session_id: 'W', generation: 2, ts: 1800 },
  ]);
  const scope = ptmpDir.delegatedScope([{ session_id: 'wsess', ctm_session_id: 'W', generation: 2, generation_ends_ms: [1000] }]);
  const rollup = [ptmpDir.rollupRow({ session_id: 'wsess', prompt_id: 'w-gen2', model: 'deepseek', calls: 5, cost_micros: 50, first_ts: 2000, last_ts: 2000 })];
  const ledger = { revision: 1, totals: ptmpDir.sessionTotalsOf(rollup), prompts: [S.DELEGATION_PROMPT_A, S.DELEGATION_PROMPT_B], rollup };
  const before = JSON.stringify(rollup);
  const result = S.taskRead.readTaskProjection(core, store.db, 'ctm', scope, ledger);
  assert.equal(S.unlinkedCalls(result, 'delegation_edge_ambiguous'), 5);
  assert.equal(S.turnByCanonicalId(result, 'A').totals.calls, 0);
  assert.equal(S.turnByCanonicalId(result, 'B').totals.calls, 0);
  ptmpDir.assertConserved(result, ledger, before);
});

S.test('a worker with no recorded generation boundaries is delegation_generation_unknown', () => {
  const core = ptmpDir.canonicalCore([{ id: 'A', text: 'launch worker', digest: 'uuid-a' }]);
  const store = ptmpDir.openLedger('usage-ledger-delegation-unknown-');
  ptmpDir.insertEdges(store, [{ prompt_id: 'p-a', worker_ctm_session_id: 'W', generation: 1, ts: 900 }]);
  // Generation 3 with no runtime record: which generation a 2,000 ms row belongs to is unprovable.
  const scope = ptmpDir.delegatedScope([{ session_id: 'wsess', ctm_session_id: 'W', generation: 3, generation_ends_ms: null }]);
  const rollup = [ptmpDir.rollupRow({ session_id: 'wsess', prompt_id: 'w-gen3', model: 'deepseek', calls: 4, cost_micros: 40, first_ts: 2000, last_ts: 2000 })];
  const ledger = { revision: 1, totals: ptmpDir.sessionTotalsOf(rollup), prompts: [S.DELEGATION_PROMPT_A], rollup };
  const before = JSON.stringify(rollup);
  const result = S.taskRead.readTaskProjection(core, store.db, 'ctm', scope, ledger);
  assert.equal(S.unlinkedCalls(result, 'delegation_generation_unknown'), 4);
  assert.equal(S.turnByCanonicalId(result, 'A').totals.calls, 0);
  ptmpDir.assertConserved(result, ledger, before);
});

S.test('a row spanning two generations is delegation_generation_split', () => {
  const core = ptmpDir.canonicalCore([{ id: 'A', text: 'launch worker', digest: 'uuid-a' }, { id: 'B', text: 'resume worker', digest: 'uuid-b' }]);
  const store = ptmpDir.openLedger('usage-ledger-delegation-split-');
  ptmpDir.insertEdges(store, [
    { prompt_id: 'p-a', worker_ctm_session_id: 'W', generation: 1, ts: 900 },
    { prompt_id: 'p-b', worker_ctm_session_id: 'W', generation: 2, tool: 'resume', ts: 1900 },
  ]);
  const scope = ptmpDir.delegatedScope([{ session_id: 'wsess', ctm_session_id: 'W', generation: 2, generation_ends_ms: [1000] }]);
  // first_ts is inside generation 1 (<= 1,000 ms) while last_ts is in the running generation: the row
  // is a rollup ACROSS a resume, so neither launch owns it.
  const rollup = [ptmpDir.rollupRow({ session_id: 'wsess', prompt_id: 'w-span', model: 'deepseek', calls: 6, cost_micros: 60, first_ts: 500, last_ts: 2000 })];
  const ledger = { revision: 1, totals: ptmpDir.sessionTotalsOf(rollup), prompts: [S.DELEGATION_PROMPT_A, S.DELEGATION_PROMPT_B], rollup };
  const before = JSON.stringify(rollup);
  const result = S.taskRead.readTaskProjection(core, store.db, 'ctm', scope, ledger);
  assert.equal(S.unlinkedCalls(result, 'delegation_generation_split'), 6);
  assert.equal(S.turnByCanonicalId(result, 'A').totals.calls, 0);
  assert.equal(S.turnByCanonicalId(result, 'B').totals.calls, 0);
  ptmpDir.assertConserved(result, ledger, before);
});

S.test('a worker launched by a worker lands on the lead turn that launched its parent', () => {
  const core = ptmpDir.canonicalCore([{ id: 'A', text: 'launch W1', digest: 'uuid-a' }]);
  const store = ptmpDir.openLedger('usage-ledger-delegation-nested-');
  ptmpDir.insertEdges(store, [
    // The lead launched W1 from prompt A ...
    { prompt_id: 'p-a', worker_ctm_session_id: 'W1', generation: 1, ts: 900 },
    // ... and W1's OWN transcript launched W2 (its prompt id is W1's, not the lead's).
    { session_id: 'w1sess', prompt_id: 'w1-prompt', worker_ctm_session_id: 'W2', generation: 1, ts: 950 },
  ]);
  const scope = ptmpDir.delegatedScope([
    { session_id: 'w1sess', ctm_session_id: 'W1', generation: 1, generation_ends_ms: [] },
    { session_id: 'w2sess', ctm_session_id: 'W2', generation: 1, generation_ends_ms: [] },
  ]);
  const rollup = [ptmpDir.rollupRow({ session_id: 'w2sess', prompt_id: 'w2-brief', model: 'deepseek', calls: 9, cost_micros: 90, first_ts: 1000, last_ts: 1000 })];
  const ledger = { revision: 1, totals: ptmpDir.sessionTotalsOf(rollup), prompts: [S.DELEGATION_PROMPT_A], rollup };
  const before = JSON.stringify(rollup);
  const result = S.taskRead.readTaskProjection(core, store.db, 'ctm', scope, ledger);
  assert.equal(S.turnByCanonicalId(result, 'A').totals.calls, 9, "W2's calls are owned by the lead prompt that launched W1");
  assert.deepEqual(S.turnByCanonicalId(result, 'A').models.map((m) => m.model), ['deepseek']);
  assert.deepEqual(result.task_projection.unlinked, []);
  ptmpDir.assertConserved(result, ledger, before);
});

S.test('an edge recorded in a transcript outside the scope is ignored', () => {
  const core = ptmpDir.canonicalCore([{ id: 'A', text: 'launch worker', digest: 'uuid-a' }]);
  const store = ptmpDir.openLedger('usage-ledger-delegation-outofscope-');
  // A REAL edge for (W, 1), but its lead session is not one of this session's provider sessions:
  // it can never own a row here, so the row keeps its named gap.
  ptmpDir.insertEdges(store, [{ session_id: 'outsider', prompt_id: 'p-a', worker_ctm_session_id: 'W', generation: 1, ts: 900 }]);
  const scope = ptmpDir.delegatedScope([{ session_id: 'wsess', ctm_session_id: 'W', generation: 1, generation_ends_ms: [] }]);
  const rollup = [ptmpDir.rollupRow({ session_id: 'wsess', prompt_id: 'w-gen1', model: 'deepseek', calls: 8, cost_micros: 80, first_ts: 900, last_ts: 900 })];
  const ledger = { revision: 1, totals: ptmpDir.sessionTotalsOf(rollup), prompts: [S.DELEGATION_PROMPT_A], rollup };
  const before = JSON.stringify(rollup);
  const result = S.taskRead.readTaskProjection(core, store.db, 'ctm', scope, ledger);
  assert.equal(S.unlinkedCalls(result, 'delegation_edge_missing'), 8);
  assert.equal(S.turnByCanonicalId(result, 'A').totals.calls, 0);
  ptmpDir.assertConserved(result, ledger, before);
});

S.test('conservation holds across self, native, delegated, resumed and nested rows at once', () => {
  const core = ptmpDir.canonicalCore([{ id: 'A', text: 'launch', digest: 'uuid-a' }, { id: 'B', text: 'resume', digest: 'uuid-b' }]);
  const store = ptmpDir.openLedger('usage-ledger-delegation-conservation-');
  ptmpDir.insertEdges(store, [
    { prompt_id: 'p-a', worker_ctm_session_id: 'W1', generation: 1, ts: 900 },
    { prompt_id: 'p-b', worker_ctm_session_id: 'W1', generation: 2, tool: 'resume', ts: 1900 },
    { session_id: 'w1sess', prompt_id: 'w1-prompt', worker_ctm_session_id: 'W2', generation: 1, ts: 950 },
  ], { fileId: 1 });
  const workers = [
    { session_id: 'w1sess', ctm_session_id: 'W1', generation: 2, generation_ends_ms: [1000] },
    { session_id: 'w2sess', ctm_session_id: 'W2', generation: 1, generation_ends_ms: [] },
  ];
  const rollup = [
    ptmpDir.rollupRow({ prompt_id: 'p-a', calls: 2, input: 20, cost_micros: 20 }),
    ptmpDir.rollupRow({ prompt_id: 'p-b', calls: 1, input: 10, cost_micros: 10 }),
    ptmpDir.rollupRow({ session_id: 'w1sess', prompt_id: 'w1-gen1', model: 'deepseek', calls: 3, cost_micros: 30, first_ts: 500, last_ts: 500 }),
    ptmpDir.rollupRow({ session_id: 'w1sess', prompt_id: 'w1-gen2', model: 'deepseek', calls: 4, cost_micros: 40, first_ts: 2000, last_ts: 2000 }),
    ptmpDir.rollupRow({ session_id: 'w2sess', prompt_id: 'w2-brief', model: 'deepseek', calls: 5, cost_micros: 50, first_ts: 1000, last_ts: 1000 }),
    // A worker this scope CANNOT name: a timed-out launch leaves no edge at all.
    ptmpDir.rollupRow({ session_id: 'wsess', prompt_id: 'w-brief', model: 'deepseek', calls: 6, cost_micros: 60, first_ts: 2000, last_ts: 2000 }),
  ];
  const delegates = ptmpDir.delegatedScope(workers, [{ session_id: 'wsess', role: 'delegated' }]);
  const ledger = { revision: 3, totals: ptmpDir.sessionTotalsOf(rollup), prompts: [S.DELEGATION_PROMPT_A, S.DELEGATION_PROMPT_B], rollup };
  const before = JSON.stringify(rollup);
  const result = S.taskRead.readTaskProjection(core, store.db, 'ctm', delegates, ledger);
  assert.equal(S.turnByCanonicalId(result, 'A').totals.calls, 10, 'lead launch + gen-1 worker + the nested W2');
  assert.equal(S.turnByCanonicalId(result, 'B').totals.calls, 5, 'lead resume + gen-2 worker');
  assert.equal(S.unlinkedCalls(result, 'delegation_edge_missing'), 6);
  ptmpDir.assertConserved(result, ledger, before);
});

S.test('canonical latest-window and aggregate text bounds preserve original content fingerprints', () => {
  const core = ptmpDir.canonicalCore(Array.from({ length: 2002 }, (_, i) => ({ id: `t${i}`, text: 'x'.repeat(4096), content_hash: `original-${i}` })));
  const canonical = S.taskRead.readCanonicalUsageTurns(core, 'ctm');
  assert.equal(canonical.turns.length, 2000);
  assert.equal(canonical.turns[0].canonical_turn_id, 't2');
  assert.equal(canonical.truncated, true);
  assert.ok(canonical.turns.reduce((n, r) => n + Buffer.byteLength(r.text || ''), 0) <= 2 * 1024 * 1024);
  assert.equal(canonical.turns.at(-1).content_fingerprint, 'original-2001');
  assert.ok(canonical.turns.some((r) => r.text === null && r.text_truncated));
});

S.test('stored relations use task revision, exact-key or proven source-ref migration and optional legacy handle', () => {
  const core = ptmpDir.canonicalCore([{ id: 'first', digest: 'one' }, { id: 'second', digest: 'two', text: 'different work' }]);
  core.exec("CREATE TABLE conversation_session_generation_v2(session_id TEXT,generation INTEGER); INSERT INTO conversation_session_generation_v2 VALUES('ctm',7)");
  const store = { db: ptmpDir.buildCoreDb() }; // Minimal schema isolates reader contracts from schema4 writer migration.
  store.db.exec(`CREATE TABLE usage_task_turns(ctm_session_id TEXT,turn_key TEXT,user_relation TEXT,judge_relation TEXT,judge_probability REAL,judge_model TEXT,judge_fingerprint TEXT,content_fingerprint TEXT,source_refs_json TEXT);
    CREATE TABLE usage_task_source_refs(ctm_session_id TEXT,turn_key TEXT,provider_session_id TEXT,prompt_id TEXT);
    CREATE INDEX refs_lookup ON usage_task_source_refs(ctm_session_id,provider_session_id,prompt_id);
    CREATE TABLE usage_task_sessions(ctm_session_id TEXT,projection_revision INTEGER);
    INSERT INTO usage_task_sessions VALUES('ctm',12);`);
  const prompts = [
    { session_id: 'claude', prompt_id: 'one', kind: 'human', aliases: ['one'] },
    { session_id: 'claude', prompt_id: 'two', kind: 'human', aliases: ['two'] },
  ];
  const fallback = S.taskRead.buildTaskSnapshot(ptmpDir.buildCoreDb(), 'ctm', S.taskScope, { prompts: [prompts[1]] }).turns[0];
  store.db.prepare('INSERT INTO usage_task_turns(ctm_session_id,turn_key,user_relation,source_refs_json) VALUES(?,?,?,?)').run('ctm', fallback.turn_key, 'continues_current_task', JSON.stringify(fallback.source_refs));
  store.db.prepare('INSERT INTO usage_task_source_refs VALUES(?,?,?,?)').run('ctm',fallback.turn_key,'claude','two');
  const result = S.taskRead.readTaskProjection(core, store.db, 'ctm', S.taskScope, { prompts, rollup: [], revision: 99 });
  assert.equal(result.task_projection.revision, 12);
  assert.equal(result.task_snapshot.ledger_revision, 99);
  assert.equal(result.task_snapshot.canonical_generation, 7);
  assert.equal(result.task_projection.tasks.length, 1);
  assert.equal(result.task_projection.turns[1].persistence_basis, 'exact_source_refs');
  assert.equal(result.task_projection.turns[1].migrated_from_turn_key, fallback.turn_key);
  const legacy = ptmpDir.buildCoreDb();
  legacy.exec("CREATE TABLE usage_turn_tasks(session_id TEXT,turn_id TEXT,user_task_turn_id TEXT,position_key TEXT); INSERT INTO usage_turn_tasks VALUES('ctm','second','first','2'); INSERT INTO usage_turn_tasks VALUES('worker','first','second','3')");
  const migrated = S.taskRead.buildTaskSnapshot(core, 'ctm', S.taskScope, { prompts }, { legacyDb: legacy });
  assert.equal(migrated.migration_unavailable, false);
  assert.deepEqual(migrated.migration_candidates, [{ turn_key: 'canonical:second', canonical_turn_id: 'second', user_head_turn_key: 'canonical:first' }]);
});

S.test('judge context fingerprints cover neighboring content and original hashes, never overview hashes', () => {
  const turns = [
    { turn_key: 'one', kind: 'human', text: 'first', content_fingerprint: 'full-hash-one', ts: 1 },
    { turn_key: 'two', kind: 'human', text: 'other', content_fingerprint: 'full-hash-two', ts: 2 },
    { turn_key: 'three', kind: 'human', text: 'next', content_fingerprint: 'full-hash-three', ts: 3 },
  ];
  const fingerprint = S.taskGrouping.judgeFingerprint(turns, 1);
  assert.match(fingerprint, /^[a-f0-9]{64}$/);
  turns[2].content_fingerprint = 'changed-tail-not-visible-in-overview';
  assert.notEqual(S.taskGrouping.judgeFingerprint(turns, 1), fingerprint);
  turns[1].content_fingerprint = null;
  assert.equal(S.taskGrouping.judgeFingerprint(turns, 1), null);
  const unknown = S.taskRead.buildTaskSnapshot(ptmpDir.buildCoreDb(), 'ctm', S.taskScope, { prompts: [{ session_id: 'claude', prompt_id: 'unknown', text: 'overview' }] });
  assert.equal(unknown.turns[0].content_fingerprint, null);
});

S.test('attribution fingerprints change on new exact refs and a truncated canonical window never invents old fallback turns', () => {
  const core = ptmpDir.canonicalCore([{ id: 'existing', digest: 'uuid' }]);
  const before = S.taskRead.buildTaskSnapshot(core, 'ctm', S.taskScope, { prompts: [] });
  const after = S.taskRead.buildTaskSnapshot(core, 'ctm', S.taskScope, { prompts: [{ session_id: 'claude', prompt_id: 'p', kind: 'human', aliases: ['uuid'] }] });
  assert.notEqual(after.fingerprint, before.fingerprint);
  assert.equal(after.turns[0].canonical_turn_id, before.turns[0].canonical_turn_id);
  core.prepare('UPDATE conversation_turn_index_v2 SET started_at_ms=2').run();
  const changedTime = S.taskRead.buildTaskSnapshot(core, 'ctm', S.taskScope, { prompts: [] });
  assert.notEqual(changedTime.fingerprint, before.fingerprint);
  const windowCore = ptmpDir.canonicalCore(Array.from({ length: 2001 }, (_, i) => ({ id: `window-${i}`, digest: `uuid-${i}`, ts: i })));
  const window = S.taskRead.buildTaskSnapshot(windowCore, 'ctm', S.taskScope, { prompts: [
    { session_id: 'claude', prompt_id: 'old', kind: 'human', aliases: ['uuid-0'], ts: 0, text: 'old canonical outside window' },
  ] });
  assert.equal(window.turns.length, 2000);
  assert.equal(window.turns[0].canonical_turn_id, 'window-1');
  assert.ok(window.turns.every((r) => r.identity_basis === 'canonical'));
  assert.equal(window.complete, false);
  assert.equal(window.pending_count, 1);
});

S.test('known price subtotal survives unpriced rows in either order and zero calls remain zero', () => {
  const known = { calls: 2, cost_micros: 7, unpriced_calls: 0 };
  const unknown = { calls: 3, cost_micros: null, unpriced_calls: 3 };
  for (const rows of [[known, unknown], [unknown, known]]) {
    const total = S.taskRead.emptyTotals();
    for (const row of rows) S.taskRead.addTotals(total, row);
    assert.equal(total.cost_micros, 7);
    assert.equal(total.unpriced_calls, 3);
    assert.equal(total.calls, 5);
  }
  const total = S.taskRead.emptyTotals();
  S.taskRead.addTotals(total, unknown);
  assert.equal(total.cost_micros, null);
  assert.equal(S.taskRead.emptyTotals().cost_micros, 0);
});

S.test('Jev context names the preceding task and exact original hashes support clipped repeats', () => {
  const turns = [
    { turn_key: 'first', kind: 'human', text: 'build server', content_fingerprint: 'first', ts: 1 },
    { turn_key: 'new', kind: 'human', text: 'unrelated request', content_fingerprint: 'new', ts: 2 },
  ];
  const context = S.taskGrouping.buildJudgeContext(turns, 1);
  assert.equal(context.task_head_turn_key, 'first');
  assert.equal(context.taskHead, 'build server');
  assert.equal(context.prompt, 'unrelated request');
  assert.ok(context.state.startsWith('CURRENT TASK:\nbuild server'));
  const repeated = [
    { turn_key: 'a', kind: 'human', text: 'same clipped prefix', text_truncated: true, content_fingerprint: 'exact-full-hash' },
    { turn_key: 'b', kind: 'human', text: null, text_truncated: true, content_fingerprint: 'exact-full-hash' },
    { turn_key: 'c', kind: 'human', text: 'same clipped prefix', text_truncated: true, content_fingerprint: 'different-full-hash' },
  ];
  const resolved = S.taskGrouping.resolveTasks(repeated);
  assert.equal(resolved[1].task_key, 'a');
  assert.equal(resolved[1].rule_source, 'nudge');
  assert.equal(resolved[2].task_key, 'c');
});

S.test('Codex native root-turn proof links only an exact self canonical root prompt', () => {
  const core = ptmpDir.canonicalCore([{ id: 'canonical-human', event: 'event' }]);
  const store = ptmpDir.openLedger('usage-ledger-task-codex-native-');
  store.db.exec("INSERT INTO usage_agents(session_id,agent_id,parent_tool_use_id) VALUES('codex','child',NULL)");
  const ledger = { revision: 1, prompts: [
    { session_id: 'codex', prompt_id: 'root-native-turn', kind: 'human', source_event_digest: 'event' },
    { session_id: 'codex', prompt_id: 'child-own-machine-turn', kind: 'human', text: 'machine context' },
  ], rollup: [
    { session_id: 'codex', agent_id: 'child', prompt_id: 'root-native-turn', calls: 2, cost_micros: 5, model: 'codex-model' },
    { session_id: 'codex', agent_id: 'child', prompt_id: 'child-own-machine-turn', calls: 3, cost_micros: 7, model: 'codex-model' },
  ] };
  const scope = { provider_sessions: [{ session_id: 'codex', provider: 'codex', role: 'self' }] };
  const result = S.taskRead.readTaskProjection(core, store.db, 'ctm', scope, ledger);
  assert.equal(result.task_projection.turns.find((t) => t.canonical_turn_id === 'canonical-human').totals.calls, 2);
  assert.equal(result.task_projection.unlinked.find((u) => u.reason === 'native_spawn_unresolved').totals.calls, 3);
});

// A Codex child states its parent's NATIVE root turn id, while the ledger prompt
// identity is the human EVENT digest. The native turn id is resolved through the prompt's own
// `native_turn_id` -- and only when exactly one canonical human carries it.
S.test('a native child root resolves through the prompt native turn id when exactly one human owns it', () => {
  const core = ptmpDir.canonicalCore([{ id: 'canonical-human', event: 'event-digest' }]);
  const store = ptmpDir.openLedger('usage-ledger-native-one-');
  store.db.exec("INSERT INTO usage_agents(session_id,agent_id,parent_tool_use_id) VALUES('codex','child',NULL)");
  const ledger = { revision: 1, prompts: [
    { session_id: 'codex', prompt_id: 'codex-prompt:event-digest', kind: 'human', source_event_digest: 'event-digest', native_turn_id: 'native-root-1' },
  ], rollup: [
    // The main-agent call carries the EVENT prompt id directly.
    { session_id: 'codex', prompt_id: 'codex-prompt:event-digest', agent_id: '', calls: 4, cost_micros: 9, model: 'codex-model' },
    // The child's call carries the parent's NATIVE turn id.
    { session_id: 'codex', prompt_id: 'native-root-1', agent_id: 'child', calls: 2, cost_micros: 5, model: 'codex-model' },
  ] };
  const scope = { provider_sessions: [{ session_id: 'codex', provider: 'codex', role: 'self' }] };
  const result = S.taskRead.readTaskProjection(core, store.db, 'ctm', scope, ledger);
  const turn = result.task_projection.turns.find((t) => t.canonical_turn_id === 'canonical-human');
  assert.equal(turn.totals.calls, 6, 'both the direct event ref and the native correlation reach the one human');
  assert.equal(turn.totals.cost_micros, 14);
  assert.deepEqual(result.task_projection.unlinked, []);
  // The internal correlation index never rides the returned snapshot.
  assert.equal('native_prompt_index' in result.task_snapshot, false);
});

S.test('an ambiguous native turn keeps all of its usage counted and picks no first human', () => {
  const core = ptmpDir.canonicalCore([
    { id: 'human-one', event: 'event-one' },
    { id: 'human-two', event: 'event-two' },
  ]);
  const store = ptmpDir.openLedger('usage-ledger-native-many-');
  store.db.exec("INSERT INTO usage_agents(session_id,agent_id,parent_tool_use_id) VALUES('codex','child',NULL)");
  const ledger = { revision: 1, prompts: [
    { session_id: 'codex', prompt_id: 'codex-prompt:event-one', kind: 'human', source_event_digest: 'event-one', native_turn_id: 'native-shared' },
    { session_id: 'codex', prompt_id: 'codex-prompt:event-two', kind: 'human', source_event_digest: 'event-two', native_turn_id: 'native-shared' },
  ], rollup: [
    { session_id: 'codex', prompt_id: 'codex-prompt:event-one', agent_id: '', calls: 1, cost_micros: 2, model: 'codex-model' },
    { session_id: 'codex', prompt_id: 'native-shared', agent_id: 'child', calls: 3, cost_micros: 7, model: 'codex-model' },
  ] };
  const scope = { provider_sessions: [{ session_id: 'codex', provider: 'codex', role: 'self' }] };
  const result = S.taskRead.readTaskProjection(core, store.db, 'ctm', scope, ledger);
  // One native turn, two real humans: the call is never charged to an arbitrary one of them.
  assert.equal(result.task_projection.turns.find((t) => t.canonical_turn_id === 'human-one').totals.calls, 1);
  assert.equal(result.task_projection.turns.find((t) => t.canonical_turn_id === 'human-two').totals.calls, 0);
  const ambiguous = result.task_projection.unlinked.find((u) => u.reason === 'native_prompt_ambiguous');
  assert.equal(ambiguous.totals.calls, 3, 'all of the ambiguous usage is retained, none dropped');
  assert.equal(ambiguous.totals.cost_micros, 7);
  // Conservation: every rollup call is counted exactly once, attributed or not.
  const attributed = result.task_projection.turns.reduce((n, t) => n + t.totals.calls, 0);
  const unlinked = result.task_projection.unlinked.reduce((n, u) => n + u.totals.calls, 0);
  assert.equal(attributed + unlinked, 4);
});

// One native Codex turn shared by TWO canonical humans, plus one child agent row with
// NO spawn edge -- the shape of a Codex sub-agent rollup (`agent_id` set, `prompt_id` = the parent's
// native root turn id). `canonicalCore` writes the per-turn timestamp into
// `conversation_turn_index_v2.started_at_ms`, which is the `ts` the owner resolver reads.
S.SHARED_NATIVE_PROMPTS = [
  { session_id: 'codex', prompt_id: 'codex-prompt:event-one', kind: 'human', source_event_digest: 'event-one', native_turn_id: 'native-shared' },
  { session_id: 'codex', prompt_id: 'codex-prompt:event-two', kind: 'human', source_event_digest: 'event-two', native_turn_id: 'native-shared' },
];

S.test('a Codex child turn shared by several humans is owned by the human in effect when the child started', () => {
  const { callsFor, costFor, result, conserved } = ptmpDir.sharedNativeTurnFixture('usage-ledger-child-time-', { rollup: [
    { session_id: 'codex', prompt_id: 'native-shared', agent_id: 'child', calls: 2, cost_micros: 5, model: 'codex-model', first_ts: 1500 },
    { session_id: 'codex', prompt_id: 'native-shared', agent_id: 'child', calls: 4, cost_micros: 11, model: 'codex-model', first_ts: 2500 },
  ] });
  // A child that started inside H1 (ts 1000, before H2's ts 2000) belongs to H1; the one that
  // started after H2 belongs to H2 -- never to an arbitrary member of the shared native turn.
  assert.equal(callsFor('H1'), 2, 'the child that started inside H1 is charged to H1');
  assert.equal(costFor('H1'), 5);
  assert.equal(callsFor('H2'), 4, 'the child that started after H2 is charged to H2');
  assert.equal(costFor('H2'), 11);
  assert.deepEqual(result.task_projection.unlinked, [], 'the start time decides, so nothing stays ambiguous');
  assert.equal(conserved(), 6);
});

S.test('a child that started before every member of the shared native turn stays ambiguous', () => {
  const { callsFor, reasonTotals, conserved } = ptmpDir.sharedNativeTurnFixture('usage-ledger-child-early-', { rollup: [
    { session_id: 'codex', prompt_id: 'native-shared', agent_id: 'child', calls: 3, cost_micros: 7, model: 'codex-model', first_ts: 500 },
    // No timestamp at all: the same "cannot choose" answer, never a guess.
    { session_id: 'codex', prompt_id: 'native-shared', agent_id: 'child', calls: 1, cost_micros: 2, model: 'codex-model' },
  ] });
  assert.equal(callsFor('H1'), 0);
  assert.equal(callsFor('H2'), 0);
  const ambiguous = reasonTotals('native_prompt_ambiguous');
  assert.equal(ambiguous.calls, 4, 'both the pre-human child and the timestamp-less child keep their usage');
  assert.equal(ambiguous.cost_micros, 9);
  assert.equal(conserved(), 4);
});

S.test('a tie on the greatest member timestamp is never broken by row order', () => {
  const core = ptmpDir.canonicalCore([
    { id: 'H1', event: 'event-one', ts: 1000 },
    { id: 'H2', event: 'event-two', ts: 1000 },
  ]);
  const store = ptmpDir.openLedger('usage-ledger-child-tie-');
  store.db.exec("INSERT INTO usage_agents(session_id,agent_id,parent_tool_use_id) VALUES('codex','child',NULL)");
  const ledger = { revision: 1, prompts: S.SHARED_NATIVE_PROMPTS, rollup: [
    { session_id: 'codex', prompt_id: 'native-shared', agent_id: 'child', calls: 3, cost_micros: 7, model: 'codex-model', first_ts: 2000 },
  ] };
  const scope = { provider_sessions: [{ session_id: 'codex', provider: 'codex', role: 'self' }] };
  const result = S.taskRead.readTaskProjection(core, store.db, 'ctm', scope, ledger);
  assert.equal(result.task_projection.unlinked.find((u) => u.reason === 'native_prompt_ambiguous').totals.calls, 3);
});

S.test('a poisoned native bucket ignores the child start time and stays ambiguous', () => {
  // One member that resolves to NO canonical human poisons the whole bucket: an
  // unseen member could be the very human that makes the id ambiguous, so time must not decide.
  const unresolvedMember = ptmpDir.sharedNativeTurnFixture('usage-ledger-child-poison-', {
    prompts: [...S.SHARED_NATIVE_PROMPTS, { session_id: 'codex', prompt_id: 'codex-prompt:event-unseen',
      kind: 'human', source_event_digest: 'event-unseen', native_turn_id: 'native-shared' }],
    rollup: [{ session_id: 'codex', prompt_id: 'native-shared', agent_id: 'child', calls: 3, cost_micros: 7, model: 'codex-model', first_ts: 1500 }],
  });
  assert.equal(unresolvedMember.callsFor('H1'), 0);
  assert.equal(unresolvedMember.callsFor('H2'), 0);
  assert.equal(unresolvedMember.reasonTotals('native_prompt_ambiguous').calls, 3);
  assert.equal(unresolvedMember.conserved(), 3);
  // Truncated alias evidence is unprovable for every native bucket, so it behaves the same way.
  const truncated = ptmpDir.sharedNativeTurnFixture('usage-ledger-child-aliases-', {
    aliasesTruncated: true,
    rollup: [{ session_id: 'codex', prompt_id: 'native-shared', agent_id: 'child', calls: 2, cost_micros: 5, model: 'codex-model', first_ts: 1500 }],
  });
  assert.equal(truncated.callsFor('H1'), 0);
  assert.equal(truncated.reasonTotals('native_prompt_ambiguous').calls, 2);
  assert.equal(truncated.conserved(), 2);
});

S.test('a native prompt id that no human claims stays unlinked, never guessed', () => {
  const core = ptmpDir.canonicalCore([{ id: 'canonical-human', event: 'event-digest' }]);
  const store = ptmpDir.openLedger('usage-ledger-native-none-');
  store.db.exec("INSERT INTO usage_agents(session_id,agent_id,parent_tool_use_id) VALUES('codex','child',NULL)");
  const ledger = { revision: 1, prompts: [
    { session_id: 'codex', prompt_id: 'codex-prompt:event-digest', kind: 'human', source_event_digest: 'event-digest', native_turn_id: 'native-root-1' },
  ], rollup: [
    { session_id: 'codex', prompt_id: 'native-unknown', agent_id: 'child', calls: 2, cost_micros: 5, model: 'codex-model' },
  ] };
  const scope = { provider_sessions: [{ session_id: 'codex', provider: 'codex', role: 'self' }] };
  const result = S.taskRead.readTaskProjection(core, store.db, 'ctm', scope, ledger);
  assert.equal(result.task_projection.turns.find((t) => t.canonical_turn_id === 'canonical-human').totals.calls, 0);
  assert.equal(result.task_projection.unlinked.find((u) => u.reason === 'native_spawn_unresolved').totals.calls, 2);
});

// Uniqueness must FAIL CLOSED. One unresolved, incomplete or unproven member of
// a native turn is enough to make every call that names that native id unresolved.
S.test('an unresolved member poisons its native turn and all of its usage is retained', () => {
  const core = ptmpDir.canonicalCore([{ id: 'canonical-human', event: 'event-digest' }]);
  const store = ptmpDir.openLedger('usage-ledger-native-poison-');
  store.db.exec("INSERT INTO usage_agents(session_id,agent_id,parent_tool_use_id) VALUES('codex','child',NULL)");
  const ledger = { revision: 1, prompts: [
    // ONE member resolves to the canonical human ...
    { session_id: 'codex', prompt_id: 'codex-prompt:event-digest', kind: 'human', source_event_digest: 'event-digest', native_turn_id: 'native-shared' },
    // ... and a second member on the SAME native turn resolves to nothing: uniqueness is unproven,
    // so no call may be charged to the first member.
    { session_id: 'codex', prompt_id: 'codex-prompt:unmatched', kind: 'human', source_event_digest: 'unmatched-digest', native_turn_id: 'native-shared' },
  ], rollup: [
    { session_id: 'codex', prompt_id: 'native-shared', agent_id: 'child', calls: 3, cost_micros: 7, model: 'codex-model' },
  ] };
  const scope = { provider_sessions: [{ session_id: 'codex', provider: 'codex', role: 'self' }] };
  const result = S.taskRead.readTaskProjection(core, store.db, 'ctm', scope, ledger);
  assert.equal(result.task_projection.turns.find((t) => t.canonical_turn_id === 'canonical-human').totals.calls, 0,
    'the resolved member is NOT charged for the whole native turn');
  const bucket = result.task_projection.unlinked.find((u) => u.reason === 'native_prompt_unresolved');
  assert.equal(bucket.totals.calls, 3, 'all of the usage is retained under a counted reason');
  assert.equal(bucket.totals.cost_micros, 7);
  const total = result.task_projection.turns.reduce((n, t) => n + t.totals.calls, 0)
    + result.task_projection.unlinked.reduce((n, u) => n + u.totals.calls, 0);
  assert.equal(total, 3, 'conservation holds');
});

S.test('truncated alias evidence, a capped prompt page or a capped canonical window are all unprovable', () => {
  const core = ptmpDir.canonicalCore([{ id: 'canonical-human', event: 'event-digest' }]);
  const store = ptmpDir.openLedger('usage-ledger-native-unprovable-');
  store.db.exec("INSERT INTO usage_agents(session_id,agent_id,parent_tool_use_id) VALUES('codex','child',NULL)");
  const base = { session_id: 'codex', prompt_id: 'codex-prompt:event-digest', kind: 'human', source_event_digest: 'event-digest', native_turn_id: 'native-1' };
  const rollup = [{ session_id: 'codex', prompt_id: 'native-1', agent_id: 'child', calls: 2, cost_micros: 5, model: 'codex-model' }];
  const scope = { provider_sessions: [{ session_id: 'codex', provider: 'codex', role: 'self' }] };
  const reasonFor = (ledger) => {
    const result = S.taskRead.readTaskProjection(core, store.db, 'ctm', scope, ledger);
    assert.equal(result.task_projection.turns.find((t) => t.canonical_turn_id === 'canonical-human').totals.calls, 0);
    return result.task_projection.unlinked.map((u) => [u.reason, u.totals.calls]);
  };
  // The member's own alias list was truncated: an unseen alias could name another human.
  assert.deepEqual(reasonFor({ revision: 1, prompts: [{ ...base, aliases_truncated: true }], rollup }), [['native_prompt_unresolved', 2]]);
  // The PAGE's alias set was truncated (same reasoning, page level).
  assert.deepEqual(reasonFor({ revision: 1, prompts: [base], aliases_truncated: true, rollup }), [['native_prompt_unresolved', 2]]);
  // The prompt page was capped: an unseen prompt row could carry the same native turn.
  assert.deepEqual(reasonFor({ revision: 1, prompts: [base], prompts_truncated: true, rollup }), [['native_prompt_unresolved', 2]]);
  // The canonical window was capped: the human that would make this native turn ambiguous may sit
  // just outside the selected window.
  const windowCore = ptmpDir.canonicalCore(Array.from({ length: 2002 }, (_, i) => ({ id: `t${i}`, event: `event-${i}` })));
  // The fact DOES resolve to exactly one human inside the retained window -- so the truncation
  // flag alone is what makes it unprovable.
  const windowFact = { ...base, source_event_digest: 'event-2001', prompt_id: 'codex-prompt:event-2001' };
  const windowed = S.taskRead.readTaskProjection(windowCore, store.db, 'ctm', scope, { revision: 1, prompts: [windowFact], rollup });
  assert.equal(windowed.task_projection.turns.some((t) => t.totals.calls > 0), false);
  assert.deepEqual(windowed.task_projection.unlinked.map((u) => [u.reason, u.totals.calls]), [['native_prompt_unresolved', 2]]);
});

// A RAW native id is resolved by its NATIVE evidence first. A legacy row
// whose prompt_id IS the raw native id puts a stale single-member direct ref in `refs`; the
// complete native evidence (several members, or an unresolved one) must outrank it.
S.test('native evidence outranks a legacy raw-id direct ref; an unknown raw id keeps legacy compat', () => {
  const core = ptmpDir.canonicalCore([
    { id: 'A', event: 'event-a' },
    { id: 'B', event: 'event-b' },
  ]);
  const store = ptmpDir.openLedger('usage-ledger-native-precedence-');
  store.db.exec("INSERT INTO usage_agents(session_id,agent_id,parent_tool_use_id) VALUES('codex','child',NULL)");
  const scope = { provider_sessions: [{ session_id: 'codex', provider: 'codex', role: 'self' }] };
  const legacyRow = { session_id: 'codex', prompt_id: 'native-shared', kind: 'human', source_event_digest: 'event-a' };
  const eventA = { session_id: 'codex', prompt_id: 'codex-prompt:event-a', kind: 'human', source_event_digest: 'event-a', native_turn_id: 'native-shared' };
  const eventB = { session_id: 'codex', prompt_id: 'codex-prompt:event-b', kind: 'human', source_event_digest: 'event-b', native_turn_id: 'native-shared' };
  const rollup = [{ session_id: 'codex', prompt_id: 'native-shared', agent_id: 'child', calls: 3, cost_micros: 7, model: 'm' }];
  const project = (prompts) => S.taskRead.readTaskProjection(core, store.db, 'ctm', scope, { revision: 1, prompts, rollup });

  // (a) Two complete members share the native turn: ambiguous, and canonical A is NOT charged -- even
  // though the legacy row supplies a direct ref to A.
  const ambiguous = project([legacyRow, eventA, eventB]);
  assert.equal(ambiguous.task_projection.turns.find((t) => t.canonical_turn_id === 'A').totals.calls, 0);
  assert.equal(ambiguous.task_projection.turns.find((t) => t.canonical_turn_id === 'B').totals.calls, 0);
  assert.deepEqual(ambiguous.task_projection.unlinked.map((u) => [u.reason, u.totals.calls]), [['native_prompt_ambiguous', 3]]);

  // (b) Incomplete member evidence: unresolved, still never charged to A, usage retained.
  const incomplete = project([legacyRow, { ...eventA, aliases_truncated: true }]);
  assert.equal(incomplete.task_projection.turns.find((t) => t.canonical_turn_id === 'A').totals.calls, 0);
  assert.deepEqual(incomplete.task_projection.unlinked.map((u) => [u.reason, u.totals.calls]), [['native_prompt_unresolved', 3]]);

  // (c) The legacy row ALONE: no native evidence exists for the raw id, so the pre-existing exact
  // legacy ref path still resolves it (compat preserved).
  const legacyOnly = project([legacyRow]);
  assert.equal(legacyOnly.task_projection.turns.find((t) => t.canonical_turn_id === 'A').totals.calls, 3);
  assert.deepEqual(legacyOnly.task_projection.unlinked, []);
});