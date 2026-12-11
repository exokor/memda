'use strict';
const S = require('../state');
const ptmpDir = require('../parts/01-tmp-dir');
const assert = require('node:assert/strict');
const PROXY_DEADLINE_MS = 900_000;



S.test('resolveScope reads each generation\'s launch record and degrades honestly without the columns', () => {
  const GEN1_CREATED = '2026-10-17T03:41:19.207Z';
  const GEN2_AT = '2026-10-17T03:45:35.860Z';
  const core = ptmpDir.buildCoreDb({
    ctmSessions: ['ctm-root', 'ctm-launched', 'ctm-legacy'],
    agentSessions: [
      { session_id: 'claude-root', provider: 'claude', ctm_session_id: 'ctm-root', jsonl_path: '/r/root.jsonl' },
      { session_id: 'claude-launched', provider: 'claude', ctm_session_id: 'ctm-launched', jsonl_path: '/r/launched.jsonl' },
      { session_id: 'claude-legacy', provider: 'claude', ctm_session_id: 'ctm-legacy', jsonl_path: '/r/legacy.jsonl' },
    ],
    workerSessions: [
      // The record: each generation's own launch instant, the lead's call id beside it, and the
      // brief file generation 1 was created with.
      { ctm_session_id: 'ctm-launched', parent_ctm_session_id: 'ctm-root', generation: 2,
        created_at: GEN1_CREATED,
        launch_json: JSON.stringify({ originalBriefPath: '/r/brief.md' }),
        runtime_json: JSON.stringify({
          delegationInvocations: [{ workerGeneration: 1, callerToolUseId: 'toolu-gen1' }],
          continuations: [{ generation: 2, receivedAt: GEN2_AT, callerToolUseId: 'toolu-gen2' }],
        }) },
      // A worker row written before the launch record existed: generation 1 is still NAMED (there is nothing else
      // it could be) while its instant, call id and argument stay unknown.
      { ctm_session_id: 'ctm-legacy', parent_ctm_session_id: 'ctm-root', generation: 1, runtime_json: 'not json at all' },
    ],
    workerRuntime: true,
    workerLaunch: true,
  });
  assert.deepEqual(S.resolveScope(core, 'ctm-root').workers, [
    { ctm_session_id: 'ctm-launched', parent_ctm_session_id: 'ctm-root', generation: 2, generation_ends_ms: null, launches: [
      { generation: 1, at_ms: Date.parse(GEN1_CREATED), caller_tool_use_id: 'toolu-gen1', arg_key: '/r/brief.md' },
      // A resume names the worker it resumes: the id IS the argument, in the ledger's own lowercase.
      { generation: 2, at_ms: Date.parse(GEN2_AT), caller_tool_use_id: 'toolu-gen2', arg_key: 'ctm-launched' },
    ] },
    { ctm_session_id: 'ctm-legacy', parent_ctm_session_id: 'ctm-root', generation: 1, generation_ends_ms: [], launches: [
      { generation: 1, at_ms: null, caller_tool_use_id: null, arg_key: null },
    ] },
  ]);
});

S.test('a worker generation with no launch edge is charged to the lead turn active at its launch', () => {
  const { result, ledger, rollupBefore } = ptmpDir.fallbackGen1Fixture({ turns: [
    // The turn that was RUNNING when the worker was created ...
    { id: 'T1', text: 'the turn that launched the worker', ts: S.LAUNCH_AT_MS - 1_000_000 },
    // ... and the next one, which started AFTER the launch.
    { id: 'T2', text: 'a later turn', ts: S.LAUNCH_AT_MS + 5_000 },
  ] });
  assert.equal(S.turnByCanonicalId(result, 'T1').totals.calls, 5, 'the turn active at the launch instant owns the calls');
  assert.equal(S.turnByCanonicalId(result, 'T1').totals.cost_micros, 50);
  assert.deepEqual(S.turnByCanonicalId(result, 'T1').models.map((m) => m.model), ['deepseek']);
  assert.equal(S.turnByCanonicalId(result, 'T2').totals.calls, 0, 'a turn that started after the launch never owns it');
  assert.deepEqual(result.task_projection.unlinked, []);
  ptmpDir.assertConserved(result, ledger, rollupBefore);
});

S.test('a turn that STARTED inside the launch window makes the fallback ambiguous, never a guess', () => {
  // T1 starts 84 s before the launch record: inside the proxy deadline (900 s), so the launch call
  // could equally have been made under T1 -- or under whatever turn preceded it.
  const { result, ledger, rollupBefore } = ptmpDir.fallbackGen1Fixture({ turns: [
    { id: 'T1', text: 'started inside the window', ts: S.LAUNCH_AT_MS - 84_000 },
    { id: 'T2', text: 'a later turn', ts: S.LAUNCH_AT_MS + 5_000 },
  ] });
  assert.equal(S.unlinkedCalls(result, 'delegation_edge_ambiguous'), 5);
  assert.equal(S.unlinkedCalls(result, 'delegation_edge_missing'), 0, 'ambiguity is a different fact from a missing record');
  assert.equal(S.turnByCanonicalId(result, 'T1').totals.calls, 0, 'an ambiguous launch is never charged');
  assert.equal(S.turnByCanonicalId(result, 'T2').totals.calls, 0);
  ptmpDir.assertConserved(result, ledger, rollupBefore);
});

S.test('a resumed generation is charged to the turn active at its resume, bounded by the previous generation\'s end', () => {
  // The worker's own record: generation 1 ended at E1, generation 2 was resumed at R.
  const E1 = S.LAUNCH_AT_MS + 1_800_000;
  const R = S.LAUNCH_AT_MS + 3_600_000;
  // A resume can only be accepted after E1, so the window opens at max(R - deadline, E1).
  const floor = Math.max(R - PROXY_DEADLINE_MS, E1);
  for (const [label, turns, expected] of [
    ['every canonical turn started at or before the generation-2 floor',
      [{ id: 'T1', text: 'first', ts: S.LAUNCH_AT_MS + 1_000_000 }, { id: 'T2', text: 'second', ts: S.LAUNCH_AT_MS + 2_000_000 }], 'T2'],
    ['a canonical turn started inside the resume window',
      [{ id: 'T1', text: 'first', ts: S.LAUNCH_AT_MS + 1_000_000 }, { id: 'T2', text: 'second', ts: floor + 300_000 }], null],
  ]) {
    const core = ptmpDir.canonicalCore(turns.map((turn) => ({ ...turn, session: 'ctm-root' })), {
      ctmSessions: ['ctm-root', 'ctm-w'],
      agentSessions: [
        { session_id: 'claude-root', provider: 'claude', ctm_session_id: 'ctm-root', jsonl_path: '/r/root.jsonl' },
        { session_id: 'wsess', provider: 'claude', ctm_session_id: 'ctm-w', jsonl_path: '/r/w.jsonl' },
      ],
      workerSessions: [{
        ctm_session_id: 'ctm-w', parent_ctm_session_id: 'ctm-root', generation: 2,
        created_at: new Date(S.LAUNCH_AT_MS).toISOString(),
        launch_json: JSON.stringify({ originalBriefPath: '/r/brief.md' }),
        runtime_json: JSON.stringify({
          generations: [{ generation: 1, terminalAt: new Date(E1).toISOString() }],
          continuations: [{ generation: 2, receivedAt: new Date(R).toISOString() }],
        }),
      }],
      workerRuntime: true,
      workerLaunch: true,
    });
    const store = ptmpDir.openLedger('usage-ledger-launch-fallback-gen2-');
    // The REAL reader publishes both the launch instants and the worker's parent, which is what makes
    // a nested worker fallback-proof. Asserted here so the fixture cannot drift from the read model.
    const scope = S.resolveScope(core, 'ctm-root');
    assert.deepEqual(scope.workers.map((w) => [w.ctm_session_id, w.parent_ctm_session_id, w.generation, w.generation_ends_ms]),
      [['ctm-w', 'ctm-root', 2, [E1]]], label);
    assert.deepEqual(scope.workers[0].launches.map((l) => [l.generation, l.at_ms]),
      [[1, S.LAUNCH_AT_MS], [2, R]], label);
    const rollup = [ptmpDir.rollupRow({ session_id: 'wsess', prompt_id: 'w-gen2', model: 'deepseek',
      calls: 4, input: 40, cost_micros: 40, first_ts: R + 1000, last_ts: R + 1000 })];
    const ledger = { revision: 1, totals: ptmpDir.sessionTotalsOf(rollup), prompts: [], rollup };
    const rollupBefore = JSON.stringify(rollup);
    const result = S.taskRead.readTaskProjection(core, store.db, 'ctm-root', scope, ledger);
    if (expected) {
      assert.equal(S.turnByCanonicalId(result, expected).totals.calls, 4, label);
      assert.deepEqual(result.task_projection.unlinked, [], label);
      ptmpDir.assertConserved(result, ledger, rollupBefore);
      continue;
    }
    assert.equal(S.unlinkedCalls(result, 'delegation_edge_ambiguous'), 4, label);
    assert.equal(S.turnByCanonicalId(result, 'T1').totals.calls, 0, label);
    assert.equal(S.turnByCanonicalId(result, 'T2').totals.calls, 0, label);
    ptmpDir.assertConserved(result, ledger, rollupBefore);
  }
});

S.test('the fallback never runs for a nested worker, an unusable turn index, an unknown instant or a launch before every turn', () => {
  const worker = (over = {}) => ({ session_id: 'wsess', ctm_session_id: 'W', generation: 1, generation_ends_ms: [],
    launches: [{ generation: 1, at_ms: S.LAUNCH_AT_MS, caller_tool_use_id: null, arg_key: null }], ...over });
  const earlierTurn = [{ id: 'T1', text: 'earlier turn', ts: S.LAUNCH_AT_MS - 1_000_000 }];
  const cases = [
    // A worker launched by ANOTHER worker: the launch was made by W1's turn, not by a lead turn, so
    // the lead's own turn index can never name its owner (that is the edge chain, not this).
    { label: 'the worker is nested', core: () => ptmpDir.canonicalCore(earlierTurn), scope: () => ptmpDir.launchFallbackScope([worker({ parent_ctm_session_id: 'W1' })]) },
    // No turn index at all: `canonical_available` is false, so nothing can be proven about turns.
    { label: 'the canonical turn index is unavailable', core: () => ptmpDir.buildCoreDb(), scope: () => ptmpDir.launchFallbackScope([worker()]) },
    // 2,001 canonical turns: the window was CAPPED, so an unseen turn could be the active one.
    { label: 'the canonical window is truncated', core: () => ptmpDir.canonicalCore(Array.from({ length: 2001 }, (_, i) => ({ id: `T${i}`, ts: i }))), scope: () => ptmpDir.launchFallbackScope([worker()]) },
    // No recorded launch instant (a legacy worker record): an unknown time proves nothing.
    { label: 'the launch instant is unknown', core: () => ptmpDir.canonicalCore(earlierTurn),
      scope: () => ptmpDir.launchFallbackScope([worker({ launches: [{ generation: 1, at_ms: null, caller_tool_use_id: null, arg_key: null }] })]) },
    // Every canonical turn started AFTER the launch: no turn was active at the launch instant.
    { label: 'no canonical turn started at or before the launch', core: () => ptmpDir.canonicalCore([{ id: 'T1', text: 'later turn', ts: S.LAUNCH_AT_MS + 1 }]), scope: () => ptmpDir.launchFallbackScope([worker()]) },
  ];
  for (const testCase of cases) {
    const core = testCase.core();
    const store = ptmpDir.openLedger('usage-ledger-launch-fallback-negative-');
    const rollup = [ptmpDir.rollupRow({ session_id: 'wsess', prompt_id: 'w-gen1', model: 'deepseek',
      calls: 3, input: 30, cost_micros: 30, first_ts: S.LAUNCH_AT_MS + 1000, last_ts: S.LAUNCH_AT_MS + 1000 })];
    const ledger = { revision: 1, totals: ptmpDir.sessionTotalsOf(rollup), prompts: [], rollup };
    const rollupBefore = JSON.stringify(rollup);
    const result = S.taskRead.readTaskProjection(core, store.db, 'ctm', testCase.scope(), ledger);
    assert.equal(S.unlinkedCalls(result, 'delegation_edge_missing'), 3, testCase.label);
    assert.equal(result.task_projection.turns.reduce((n, t) => n + (Number(t.totals.calls) || 0), 0), 0, testCase.label);
    ptmpDir.assertConserved(result, ledger, rollupBefore);
  }
  // The CONTROL: the nested fixture's own facts, with the scope-root parent, ARE attributed -- so the
  // negative cases above prove the guards (and not merely that the fallback is absent).
  const controlCore = ptmpDir.canonicalCore(earlierTurn);
  const controlStore = ptmpDir.openLedger('usage-ledger-launch-fallback-negative-control-');
  const controlRollup = [ptmpDir.rollupRow({ session_id: 'wsess', prompt_id: 'w-gen1', model: 'deepseek',
    calls: 3, input: 30, cost_micros: 30, first_ts: S.LAUNCH_AT_MS + 1000, last_ts: S.LAUNCH_AT_MS + 1000 })];
  const controlLedger = { revision: 1, totals: ptmpDir.sessionTotalsOf(controlRollup), prompts: [], rollup: controlRollup };
  const control = S.taskRead.readTaskProjection(controlCore, controlStore.db, 'ctm', ptmpDir.launchFallbackScope([worker()]), controlLedger);
  assert.equal(S.turnByCanonicalId(control, 'T1').totals.calls, 3, 'the same fixture with the scope-root parent IS attributed');
});

S.test('an accepted edge or an attempt keeps its own attribution even when the fallback would pick another turn', () => {
  // The canonical turns: A is the human the launch PROVED it ran under, Z is the turn the fallback
  // would choose on time alone (it is the greatest start not after the launch, and it is older than
  // the proxy deadline). A recorded launch must outrank that inference.
  const turns = [
    { id: 'A', text: 'launch worker', digest: 'uuid-a' },
    { id: 'Z', text: 'an older turn the fallback would pick', ts: S.LAUNCH_AT_MS - 1_500_000 },
  ];
  const variants = [
    { label: 'an accepted usage_delegations edge',
      launch: { caller_tool_use_id: null, arg_key: null },
      seed: (store) => ptmpDir.insertEdges(store, [{ prompt_id: 'p-a', worker_ctm_session_id: 'W', generation: 1, ts: S.LAUNCH_AT_MS }]) },
    { label: 'an attempt match',
      launch: { caller_tool_use_id: 'toolu_lost', arg_key: null },
      seed: (store) => ptmpDir.insertAttempts(store, [{ call_id: 'toolu_lost', prompt_id: 'p-a', arg_key: '/r/brief.md', ts: S.LAUNCH_AT_MS }]) },
  ];
  for (const variant of variants) {
    const store = ptmpDir.openLedger('usage-ledger-launch-fallback-outranked-');
    variant.seed(store);
    const core = ptmpDir.canonicalCore(turns);
    const scope = ptmpDir.launchFallbackScope([{ session_id: 'wsess', ctm_session_id: 'W', generation: 1,
      generation_ends_ms: [], launches: [{ generation: 1, at_ms: S.LAUNCH_AT_MS, ...variant.launch }] }]);
    const rollup = [ptmpDir.rollupRow({ session_id: 'wsess', prompt_id: 'w-gen1', model: 'deepseek',
      calls: 5, input: 50, cost_micros: 50, first_ts: S.LAUNCH_AT_MS + 1000, last_ts: S.LAUNCH_AT_MS + 1000 })];
    const ledger = { revision: 1, totals: ptmpDir.sessionTotalsOf(rollup), prompts: [S.DELEGATION_PROMPT_A], rollup };
    const rollupBefore = JSON.stringify(rollup);
    const result = S.taskRead.readTaskProjection(core, store.db, 'ctm', scope, ledger);
    assert.equal(S.turnByCanonicalId(result, 'A').totals.calls, 5, variant.label);
    assert.equal(S.turnByCanonicalId(result, 'Z').totals.calls, 0, `${variant.label}: the fallback never re-points a proven launch`);
    assert.deepEqual(result.task_projection.unlinked, [], variant.label);
    ptmpDir.assertConserved(result, ledger, rollupBefore);
  }
  // The CONTROL: WITHOUT the recorded launch the very same facts resolve to Z, so the assertions above
  // prove the recorded edge/attempt outranks the launch-time inference rather than Z being unreachable.
  const controlStore = ptmpDir.openLedger('usage-ledger-launch-fallback-outranked-control-');
  const controlCore = ptmpDir.canonicalCore(turns);
  const controlScope = ptmpDir.launchFallbackScope([{ session_id: 'wsess', ctm_session_id: 'W', generation: 1, generation_ends_ms: [],
    launches: [{ generation: 1, at_ms: S.LAUNCH_AT_MS, caller_tool_use_id: null, arg_key: null }] }]);
  const controlRollup = [ptmpDir.rollupRow({ session_id: 'wsess', prompt_id: 'w-gen1', model: 'deepseek',
    calls: 5, input: 50, cost_micros: 50, first_ts: S.LAUNCH_AT_MS + 1000, last_ts: S.LAUNCH_AT_MS + 1000 })];
  const controlLedger = { revision: 1, totals: ptmpDir.sessionTotalsOf(controlRollup), prompts: [S.DELEGATION_PROMPT_A], rollup: controlRollup };
  const control = S.taskRead.readTaskProjection(controlCore, controlStore.db, 'ctm', controlScope, controlLedger);
  assert.equal(S.turnByCanonicalId(control, 'Z').totals.calls, 5, 'the fallback alone would have picked Z');
  assert.equal(S.turnByCanonicalId(control, 'A').totals.calls, 0);
});

S.test('a fallback that picks a compaction turn leaves the calls in non_prompt_turn', () => {
  const { result, ledger, rollupBefore } = ptmpDir.fallbackGen1Fixture({ turns: [
    { id: 'T1', text: 'a human turn', ts: S.LAUNCH_AT_MS - 3_000_000 },
    // The turn the fallback picks: a compaction divider, which Tasks and Prompts never render.
    { id: 'C', kind: 'compaction', text: '/compact', ts: S.LAUNCH_AT_MS - 2_000_000 },
  ] });
  assert.equal(S.unlinkedCalls(result, 'non_prompt_turn'), 5);
  assert.equal(S.unlinkedCalls(result, 'delegation_edge_missing'), 0);
  assert.equal(S.turnByCanonicalId(result, 'T1').totals.calls, 0);
  assert.equal(S.turnByCanonicalId(result, 'C').totals.calls, 0, 'a divider turn never renders the calls it owns');
  ptmpDir.assertConserved(result, ledger, rollupBefore);
});

// ---------------------------------------------------------------------------
// Native subagents and prompts written BEFORE `usage_spawns.source_file_id` and
// `usage_prompts.source_file_id` existed.
//
// The row is still there: a `source_file_id IS NULL` spawn with a non-null `prompt_id`. The read
// dropped it because `readAgentGraph` INNER JOINed `usage_files`, and the unlinked bucket then
// NAMED the loss "ambiguous". The match closes the other end of the chain: such a spawn names a legacy
// prompt with no digest, no event digest and no aliases, whose only identity evidence is that its
// `ts` IS the canonical human turn's `started_at_ms` (the same transcript row).
// ---------------------------------------------------------------------------

// A `usage_prompts` row as the read model serves a row WRITTEN BEFORE the column existed: the raw
// file id is never exposed, only the `source_less` fact the match is allowed to act on.
S.legacyPrompt = (over = {}) => ({
  session_id: 'claude', prompt_id: 'legacy-prompt', ts: 5000, kind: 'human', text: 'legacy task',
  provider_message_digest: null, source_event_digest: null, aliases: [], source_less: true, ...over,
});

S.test('a sourceless spawn row still attributes its subagent to the canonical turn its prompt names', () => {
  // The canonical human turn the legacy prompt's `ts` IS: same transcript row, same millisecond.
  const core = ptmpDir.canonicalCore([{ id: 'H', text: 'legacy task', ts: 5000 }]);
  const store = ptmpDir.openLedger('usage-ledger-legacy-spawn-');
  store.db.exec(`INSERT INTO usage_files(file_id,source_path,provider,session_id,agent_id,parser_version,updated_at)
      VALUES (1,'/r/lead','claude','claude','',3,1);
    INSERT INTO usage_agents(session_id,agent_id,parent_tool_use_id) VALUES ('claude','sub','T-legacy');
    INSERT INTO usage_spawns(session_id,tool_use_id,prompt_id,source_file_id) VALUES ('claude','T-legacy','legacy-prompt',NULL);`);
  const rollup = [ptmpDir.rollupRow({ session_id: 'claude', agent_id: 'sub', prompt_id: null, calls: 3, input: 30, cost_micros: 30, first_ts: 5100, last_ts: 5200 })];
  const ledger = { revision: 1, totals: ptmpDir.sessionTotalsOf(rollup), prompts: [S.legacyPrompt()], rollup };
  const before = JSON.stringify(rollup);
  const result = S.taskRead.readTaskProjection(core, store.db, 'ctm', S.taskScope, ledger);
  // The prompt IS the canonical turn: the match turns the legacy ts into a source ref.
  assert.deepEqual(S.turnByCanonicalId(result, 'H').source_refs, [{ session_id: 'claude', prompt_id: 'legacy-prompt' }]);
  assert.equal(S.turnByCanonicalId(result, 'H').totals.calls, 3, 'the subagent calls are attributed to the turn the spawn names');
  assert.equal(S.turnByCanonicalId(result, 'H').totals.cost_micros, 30);
  assert.equal(result.task_snapshot.pending_count, 0, 'the prompt is linked, so no source_pending fallback turn is created');
  assert.equal(S.unlinkedCalls(result, 'native_spawn_ambiguous'), 0);
  assert.equal(S.unlinkedCalls(result, 'native_spawn_missing'), 0);
  assert.deepEqual(result.task_projection.unlinked, []);
  ptmpDir.assertConserved(result, ledger, before);
});

S.test('a spawn row with a source file still resolves through that file\'s agent id', () => {
  // leaf -> T-leaf, spawned from the file whose agent_id is 'mid' -> mid -> T-mid, whose own spawn
  // is a LEGACY (source_file_id NULL) row naming the legacy prompt. Both hops must resolve, and the
  // file-proven hop must keep `parent_agent_id = usage_files.agent_id`.
  const core = ptmpDir.canonicalCore([{ id: 'H', text: 'legacy task', ts: 5000 }]);
  const store = ptmpDir.openLedger('usage-ledger-legacy-chain-');
  store.db.exec(`INSERT INTO usage_files(file_id,source_path,provider,session_id,agent_id,parser_version,updated_at)
      VALUES (1,'/r/lead','claude','claude','',3,1),(2,'/r/mid','claude','claude','mid',3,1);
    INSERT INTO usage_agents(session_id,agent_id,parent_tool_use_id) VALUES
      ('claude','mid','T-mid'),('claude','leaf','T-leaf');
    INSERT INTO usage_spawns(session_id,tool_use_id,prompt_id,source_file_id) VALUES
      ('claude','T-mid','legacy-prompt',NULL),('claude','T-leaf','mid-prompt',2);`);
  const rollup = [
    ptmpDir.rollupRow({ session_id: 'claude', agent_id: 'leaf', calls: 2, input: 20, cost_micros: 20, first_ts: 5100, last_ts: 5150 }),
    ptmpDir.rollupRow({ session_id: 'claude', agent_id: 'mid', calls: 1, input: 10, cost_micros: 10, first_ts: 5200, last_ts: 5200 }),
  ];
  const ledger = { revision: 1, totals: ptmpDir.sessionTotalsOf(rollup),
    prompts: [S.legacyPrompt()],
    agents: [{ session_id: 'claude', agent_id: 'leaf', parent_agent_id: null, spawn_prompt_id: 'mid-prompt' }], rollup };
  const before = JSON.stringify(rollup);
  const result = S.taskRead.readTaskProjection(core, store.db, 'ctm', S.taskScope, ledger);
  // The file-proven hop keeps the FILE's agent id as its parent -- never an inferred ''.
  assert.equal(ledger.agents[0].parent_agent_id, 'mid', 'a source-file spawn keeps usage_files.agent_id as its parent');
  assert.equal(ledger.agents[0].spawn_prompt_id, 'legacy-prompt', 'the chain walks through to the legacy prompt');
  assert.equal(S.turnByCanonicalId(result, 'H').totals.calls, 3, 'both hops land on the canonical turn');
  assert.equal(result.task_snapshot.pending_count, 0);
  ptmpDir.assertConserved(result, ledger, before);
});

S.test('a missing spawn record (no row, or a source-less row with no prompt) is native_spawn_missing', () => {
  const core = ptmpDir.canonicalCore([{ id: 'H', text: 'lead task', ts: 5000 }]);
  const store = ptmpDir.openLedger('usage-ledger-spawn-reasons-');
  store.db.exec(`INSERT INTO usage_files(file_id,source_path,provider,session_id,agent_id,parser_version,updated_at) VALUES
      (1,'/r/lead','claude','claude','',3,1);
    INSERT INTO usage_agents(session_id,agent_id,parent_tool_use_id) VALUES
      ('claude','no-row','T-no-row'),('claude','null-prompt','T-null-prompt');
    INSERT INTO usage_spawns(session_id,tool_use_id,prompt_id,source_file_id) VALUES
      ('claude','T-null-prompt',NULL,NULL);`);
  const rollup = [
    ptmpDir.rollupRow({ session_id: 'claude', agent_id: 'no-row', calls: 2, input: 20, cost_micros: 20, first_ts: 100, last_ts: 110 }),
    ptmpDir.rollupRow({ session_id: 'claude', agent_id: 'null-prompt', calls: 3, input: 30, cost_micros: 30, first_ts: 200, last_ts: 210 }),
  ];
  const ledger = { revision: 1, totals: ptmpDir.sessionTotalsOf(rollup), prompts: [], rollup };
  const before = JSON.stringify(rollup);
  const result = S.taskRead.readTaskProjection(core, store.db, 'ctm', S.taskScope, ledger);
  // NOTHING is recorded for `T-no-row`, and the `T-null-prompt` row proves no parent at all: both
  // are MISSING records, never "ambiguous". The `size > 1` branch is not exercised here: the
  // `usage_spawns` PRIMARY KEY(session_id, tool_use_id) makes it unreachable in production, and the
  // `native_spawn_ambiguous` guard stays as defence in depth.
  assert.equal(S.unlinkedCalls(result, 'native_spawn_missing'), 5);
  assert.equal(S.unlinkedCalls(result, 'native_spawn_ambiguous'), 0);
  assert.equal(S.turnByCanonicalId(result, 'H').totals.calls, 0, 'an unresolved spawn is never charged to a turn');
  ptmpDir.assertConserved(result, ledger, before);
});

S.test('a legacy prompt matching zero or two canonical human turns stays source_pending', () => {
  for (const [label, rows, ts] of [
    ['no canonical human at that millisecond', [{ id: 'H', text: 'other task', ts: 5000 }], 9999],
    ['two canonical humans sharing the millisecond', [{ id: 'H1', text: 'one', ts: 5000 }, { id: 'H2', text: 'two', ts: 5000 }], 5000],
  ]) {
    const core = ptmpDir.canonicalCore(rows);
    const store = ptmpDir.openLedger('usage-ledger-legacy-unmatched-');
    store.db.exec(`INSERT INTO usage_files(file_id,source_path,provider,session_id,agent_id,parser_version,updated_at)
        VALUES (1,'/r/lead','claude','claude','',3,1);
      INSERT INTO usage_agents(session_id,agent_id,parent_tool_use_id) VALUES ('claude','sub','T-legacy');
      INSERT INTO usage_spawns(session_id,tool_use_id,prompt_id,source_file_id) VALUES ('claude','T-legacy','legacy-prompt',NULL);`);
    const rollup = [ptmpDir.rollupRow({ session_id: 'claude', agent_id: 'sub', calls: 2, input: 20, cost_micros: 20, first_ts: 100, last_ts: 110 })];
    const ledger = { revision: 1, totals: ptmpDir.sessionTotalsOf(rollup), prompts: [S.legacyPrompt({ ts })], rollup };
    const before = JSON.stringify(rollup);
    const result = S.taskRead.readTaskProjection(core, store.db, 'ctm', S.taskScope, ledger);
    // The unmatched prompt keeps its own source_pending row -- exactly the base behaviour.
    assert.equal(result.task_snapshot.pending_count, 1, label);
    const pendings = result.task_snapshot.turns.filter((t) => t.identity_basis === 'source_pending');
    assert.equal(pendings.length, 1, label);
    assert.equal(pendings[0].ts, ts, label);
    assert.equal(result.task_projection.turns.filter((t) => t.canonical_turn_id).reduce((n, t) => n + t.totals.calls, 0), 0, label);
    ptmpDir.assertConserved(result, ledger, before);
  }
});

S.test('a digest-less prompt WITH a source file is never matched to a turn by timestamp', () => {
  const core = ptmpDir.canonicalCore([{ id: 'H', text: 'legacy task', ts: 5000 }]);
  const store = ptmpDir.openLedger('usage-ledger-sourced-prompt-');
  store.db.exec(`INSERT INTO usage_files(file_id,source_path,provider,session_id,agent_id,parser_version,updated_at)
      VALUES (1,'/r/lead','claude','claude','',3,1);
    INSERT INTO usage_agents(session_id,agent_id,parent_tool_use_id) VALUES ('claude','sub','T-sourced');
    INSERT INTO usage_spawns(session_id,tool_use_id,prompt_id,source_file_id) VALUES ('claude','T-sourced','sourced-prompt',1);`);
  const rollup = [ptmpDir.rollupRow({ session_id: 'claude', agent_id: 'sub', calls: 2, input: 20, cost_micros: 20, first_ts: 100, last_ts: 110 })];
  // SAME ts as the canonical human turn, but the prompt HAS a source file: `source_less` is false, so
  // the timestamp is not identity evidence and the prompt stays unresolved.
  const ledger = { revision: 1, totals: ptmpDir.sessionTotalsOf(rollup),
    prompts: [S.legacyPrompt({ prompt_id: 'sourced-prompt', source_less: false })], rollup };
  const before = JSON.stringify(rollup);
  const result = S.taskRead.readTaskProjection(core, store.db, 'ctm', S.taskScope, ledger);
  assert.equal(S.turnByCanonicalId(result, 'H').totals.calls, 0, 'a sourced prompt is never matched by time');
  assert.deepEqual(S.turnByCanonicalId(result, 'H').source_refs, []);
  assert.equal(result.task_snapshot.pending_count, 1, 'the prompt keeps its own source_pending turn');
  assert.equal(result.task_projection.turns.reduce((n, t) => n + t.totals.calls, 0)
    + result.task_projection.unlinked.reduce((n, u) => n + u.totals.calls, 0), 2);
  ptmpDir.assertConserved(result, ledger, before);
});

S.test('the read model reports a sourceless prompt as source_less and never leaks the file id', () => {
  const { dbPath, store } = ptmpDir.seededLedger('usage-ledger-source-less-', (ledger) => {
    ledger.upsertBatch({
      file: S.file({ source_path: '/r/sourceless.jsonl', session_id: 'claude-root-1' }),
      checkpoint: { read_offset: 4, size_seen: 4, status: 'current', parser_version: S.PARSER_CURRENT, mtime_ms: S.OBSERVED_MTIME_MS },
      prompts: [
        { session_id: 'claude-root-1', prompt_id: 'legacy-row', ts: 10, preview: 'written before the column' },
        { session_id: 'claude-root-1', prompt_id: 'sourced-row', ts: 20, preview: 'has a source file' },
      ],
    });
  });
  // The legacy row is what the writer CANNOT produce: a prompt stored before `source_file_id` existed.
  store.db.exec("UPDATE usage_prompts SET source_file_id = NULL WHERE prompt_id = 'legacy-row'");
  store.close();
  const ledgerDb = ptmpDir.openReadonlyLedger(dbPath);
  const model = S.readLedgerSession(ledgerDb, { provider_sessions: [{ session_id: 'claude-root-1', role: 'self', source_path: '/r/sourceless.jsonl' }] });
  assert.equal(model.availability.prompt_source_file, true);
  const byId = new Map(model.prompts.map((row) => [row.prompt_id, row]));
  assert.equal(byId.get('legacy-row').source_less, true);
  assert.equal(byId.get('sourced-row').source_less, false);
  assert.ok(!('source_file_id' in byId.get('legacy-row')), 'the raw source file id is internal plumbing');
});
// ── the stop/compact stale-ledger handling ──────────
//
// The OPTIONAL freshness verdict on `readUsageLedgerCalls`. The ledger is authoritative for the
// AMOUNT of a context, never for its RECENCY: `usage_files` is the ingest watermark (the
// size/mtime/offset/status the last completed pass left), so comparing it with the transcript's
// CURRENT stat answers "has the ledger caught up?" — the question stop-compact got wrong on
// 2026-11-18, when it read a 46-minute-old row as the last model call and injected /compact at the
// end of a live turn.
//
// Every case here compares a watermark against a REAL temp transcript (the verdict IS a stat), and
// the two shapes are the incident's own: an unread tail (`read_offset < size_seen`, the parse
// budget) and growth AFTER the pass (`stat.size > size_seen`).

S.test('withFreshness:true reports caught-up vs behind off a real transcript stat', () => {
  const fs = require('node:fs');
  const path = require('node:path');
  const { runLedgerReadOperation } = require('../../../lib/usage-ledger/read');

  const dir = ptmpDir.tmpDir('usage-ledger-read-freshness-');
  const transcript = path.join(dir, 'lead-transcript.jsonl');
  fs.writeFileSync(transcript, 'a'.repeat(4096));
  const stat = fs.statSync(transcript);

  const core = ptmpDir.buildCoreDb({
    ctmSessions: ['ctm'],
    agentSessions: [{ session_id: 'claude-lead', provider: 'claude', ctm_session_id: 'ctm' }],
  });
  const store = ptmpDir.openLedger('usage-ledger-read-freshness-');
  const watermark = (over = {}) => ({
    source_path: transcript, read_offset: stat.size, size_seen: stat.size,
    mtime_ms: Math.round(stat.mtimeMs), status: 'current', ...over,
  });
  store.upsertBatch({
    file: S.file({ source_path: transcript, session_id: 'claude-lead' }),
    checkpoint: { ...watermark(), parser_version: S.PARSER_CURRENT },
    calls: [ptmpDir.call({ call_key: 'claude:f1:r1', session_id: 'claude-lead', ts: 1000, input: 10, output: 5, price_version: 'v1', cost_micros: 100 })],
  });
  // ONE connection on ONE store: the verdict is stat-vs-watermark, so a case moves the watermark row,
  // never the schema.
  const setWatermark = (over = {}) => store.db.prepare(`UPDATE usage_files
      SET source_path=@source_path, read_offset=@read_offset, size_seen=@size_seen,
          mtime_ms=@mtime_ms, status=@status
     WHERE file_id = 1`).run(watermark(over));
  const run = (payload = {}) => runLedgerReadOperation('readUsageLedgerCalls',
    { ctmSessionId: 'ctm', ...payload }, { coreDb: core, ledgerDb: store.db });

  // Caught up: the watermark IS the file (size, mtime, offset and status all agree).
  const caughtUp = run({ withFreshness: true });
  assert.equal(caughtUp.calls.length, 1, 'the page itself is unchanged by the freshness probe');
  assert.deepEqual(caughtUp.freshness, { behind: false, lag_bytes: 0, files: 1 });

  // The ledger has not parsed the tail it already saw: `read_offset < size_seen`.
  setWatermark({ read_offset: stat.size - 1000, size_seen: stat.size - 1000 });
  const unreadTail = run({ withFreshness: true });
  assert.equal(unreadTail.freshness.behind, true);
  assert.equal(unreadTail.freshness.lag_bytes, 1000);
  assert.equal(unreadTail.freshness.files, 1);

  // The shape under test: the transcript GREW after the pass -- the row is complete but no longer current.
  setWatermark();
  fs.appendFileSync(transcript, 'b'.repeat(512));
  const grown = run({ withFreshness: true });
  assert.equal(grown.freshness.behind, true);
  assert.equal(grown.freshness.lag_bytes, 512);

  // A non-current status is behind even when the numbers agree (an errored/incomplete pass).
  setWatermark({ status: 'error' });
  assert.equal(run({ withFreshness: true }).freshness.behind, true);

  // A file the ledger never saw (ENOENT) is NOT behind: a deleted transcript cannot catch up.
  setWatermark({ source_path: path.join(dir, 'rotated-away.jsonl') });
  assert.deepEqual(run({ withFreshness: true }).freshness, { behind: false, lag_bytes: 0, files: 1 });

  // A ledger predating the watermark table is not behind either -- the probe degrades to "unknown
  // files", never to a throw or a phantom `behind`.
  const bare = ptmpDir.openLedger('usage-ledger-read-freshness-bare-');
  bare.db.exec('DROP TABLE usage_files');
  const noTable = runLedgerReadOperation('readUsageLedgerCalls',
    { ctmSessionId: 'ctm', withFreshness: true }, { coreDb: core, ledgerDb: bare.db });
  assert.deepEqual(noTable.freshness, { behind: false, lag_bytes: 0, files: 0 });

  // Without withFreshness the page carries NO freshness key: every other caller is byte-identical.
  setWatermark();
  const plain = run({});
  assert.equal('freshness' in plain, false);
  assert.deepEqual(Object.keys(plain).sort(), ['available', 'calls', 'identity_available', 'next', 'revision', 'scope_fingerprint']);
});
