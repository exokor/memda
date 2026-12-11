'use strict';
const S = require('../state');
const ptmpDir = require('../parts/01-tmp-dir');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const PROXY_DEADLINE_MS = 900_000;



S.test('a child rollout keeps its own brief out of Tasks and charges its calls to the parent human', () => {
  const { createUsageIngestor } = require('../../../lib/usage-ledger/ingest');
  const parentThread = '019f0001-0000-7000-8000-000000000000';
  const childThread = '019f0002-0000-7000-8000-000000000000';
  const parentTurn = '019f0001-1000-7000-8000-000000000000';
  const childTurn = '019f0002-1000-7000-8000-000000000000';
  const dir = ptmpDir.tmpDir('usage-ledger-child-shape-');
  const rollout = path.join(dir, 'rollout-2026-10-16T00-00-00-child.jsonl');
  fs.writeFileSync(rollout, [
    { type: 'session_meta', payload: { session_id: parentThread, id: childThread, parent_thread_id: parentThread } },
    { type: 'session_meta', payload: { session_id: parentThread, id: parentThread } },
    { type: 'event_msg', payload: { type: 'task_started', turn_id: parentTurn } },
    ptmpDir.codexChildResponseItem('the parent human request', parentTurn, '2026-10-16T00:00:01.000Z'),
    { type: 'event_msg', payload: { type: 'task_started', turn_id: childTurn } },
    ptmpDir.codexChildResponseItem('the child local brief', childTurn, '2026-10-16T00:00:02.000Z'),
    { type: 'token_usage_record', payload: { thread_id: childThread, session_id: parentThread, response_id: 'resp-child-1',
      turn_id: childTurn, root_turn_id: parentTurn, usage: { input_tokens: 30, cached_input_tokens: 0, output_tokens: 3 } } },
  ].map((record) => JSON.stringify(record)).join('\n') + '\n');

  const store = ptmpDir.openLedger('usage-ledger-child-shape-store-');
  assert.equal(createUsageIngestor({ store }).ingestFile(rollout).done, true);

  // The ledger's billing session is the tree root for the WHOLE file ...
  assert.equal(store.db.prepare('SELECT session_id FROM usage_files').get().session_id, parentThread);
  // ... while each prompt FACT is scoped to the thread that owns its turn. Both facts are kept.
  const facts = store.db.prepare('SELECT session_id, prompt_id, native_turn_id, preview FROM usage_prompts ORDER BY ts').all();
  assert.deepEqual(facts.map((f) => f.session_id), [parentThread, childThread]);
  assert.deepEqual(facts.map((f) => f.native_turn_id), [parentTurn, childTurn]);
  const [parentFact, briefFact] = facts;
  assert.notEqual(parentFact.prompt_id, briefFact.prompt_id);

  // The child's call keeps the PARENT root correlation -- the child's local brief is not its
  // human, and neither is the brief's event identity.
  const callRow = store.db.prepare('SELECT session_id, agent_id, prompt_id FROM usage_calls').get();
  assert.equal(callRow.session_id, parentThread);
  assert.equal(callRow.agent_id, childThread);
  assert.equal(callRow.prompt_id, parentTurn);
  assert.notEqual(callRow.prompt_id, briefFact.prompt_id);

  // The canonical corpus holds the parent's human under the digest the PARSER minted.
  const core = ptmpDir.canonicalCore([{ id: 'parent-human', event: parentFact.prompt_id.slice('codex-prompt:'.length) }]);
  const scope = { provider_sessions: [
    { session_id: parentThread, provider: 'codex', role: 'self' },
    { session_id: childThread, provider: 'codex', role: 'native' },
  ] };
  const ledger = S.readLedgerSession(store.db, scope);
  const result = S.taskRead.readTaskProjection(core, store.db, 'ctm', scope, ledger);
  // Canonical matching is retained for the copied parent prompt: exactly one task turn, carrying
  // the child's usage.
  assert.deepEqual(result.task_projection.turns.map((t) => [t.canonical_turn_id, t.identity_basis, t.totals.calls]),
    [['parent-human', 'canonical', 1]]);
  // The child's own brief never becomes a Tasks row and never becomes an unlinked source pending.
  assert.equal(result.task_projection.turns.some((t) => t.identity_basis === 'source_pending'), false);
  assert.equal(result.task_projection.unlinked.some((u) => u.reason === 'prompt_not_linked'), false);
  assert.equal(result.task_projection.turns.length, 1);
});

{ const __split_t = require('../../../lib/usage-ledger/task-coordinator'); S.createTaskCoordinator = __split_t.createTaskCoordinator; }
{ const __split_t = require('../../../lib/usage-ledger/detail-read'); S.readPromptDetail = __split_t.readPromptDetail; }
S.validDecision = () => ({ status: 200, json: { model: 'jev-latest', answers: { relation: { choice: 'continues_current_task', probabilities: { starts_new_task: 0.2, continues_current_task: 0.8 } } } } });

S.test('coordinator configuration is singleflight, throttled, explicit and never paid by status', async () => {
  const probe = ptmpDir.deferredTaskTest(); let calls = 0; let clock = 0;
  const coordinator = S.createTaskCoordinator({ now: () => clock, taskOperation: async () => { throw new Error('status must not touch writer'); },
    requestJson: async (path) => { calls++; assert.equal(path, '/api/decisions/status'); return probe.promise; } });
  const first = coordinator.status(); const second = coordinator.status({ refresh: true });
  assert.equal(first, second);
  probe.resolve({ status: 200, json: { configured: false, route: null } });
  assert.equal((await first).status, 'unconfigured');
  await coordinator.status({ refresh: true }); assert.equal(calls, 1);
  clock = 5000; await coordinator.status(); assert.equal(calls, 2);
  coordinator.stop();
});

S.test('status timeout and upstream errors leave configured unknown, never falsely missing', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const coordinator = S.createTaskCoordinator({ requestJson: () => new Promise(() => {}), taskOperation: async () => [] });
  const status = coordinator.status();
  t.mock.timers.tick(2000);
  const result = await status;
  assert.equal(result.status, 'upstream-error'); assert.equal(result.configured, null); assert.equal(result.error_code, 'STATUS_TIMEOUT');
  coordinator.stop();
  const failing = S.createTaskCoordinator({ requestJson: async () => { throw Object.assign(new Error('/Users/example-private/key'), { code: 'EACCES' }); }, taskOperation: async () => [] });
  const error = await failing.status();
  assert.equal(error.configured, null); assert.equal(error.error_code, 'STATUS_UNAVAILABLE');
  assert.ok(!JSON.stringify(error).includes('/Users/')); failing.stop();
});

S.test('background rounds cap at 25 and persist actual typed answers; GET status has no paid side effects', async () => {
  let paid = 0; const judgments = [];
  const coordinator = S.createTaskCoordinator({ requestJson: async (path, options) => {
    if (path.endsWith('/status')) return { status: 200, json: { configured: true, route: 'direct' } };
    paid++; assert.equal(options.body.model, 'jev'); assert.equal(options.body.feature, 'usage-task-grouping');
    // The decisions validator takes a criteria RECORD; an `options` array is a 400.
    assert.deepEqual(options.body.questions.relation.criteria, {
      continues_current_task: 'Same goal: a follow-up, correction, approval, or asking to proceed.',
      starts_new_task: 'A different goal from the current task.',
    });
    assert.equal(Object.hasOwn(options.body.questions.relation, 'options'), false);
    return S.validDecision();
  }, taskOperation: async (op, payload) => {
    if (op === 'pending') { assert.equal(payload.limit, 25); return Array.from({length: 40}, (_, i) => ({ ctm_session_id: 'ctm', turn_key: `t${i}`, fingerprint: `f${i}`, state: 'exact shared bounded state' })); }
    judgments.push(payload); return { accepted: true };
  } });
  await coordinator.status(); assert.equal(paid, 0);
  const round = coordinator.tick(); assert.equal(round, coordinator.tick()); await round;
  assert.equal(paid, 25); assert.equal(judgments.length, 25); assert.equal(judgments[0].relation, 'continues_current_task');
  await coordinator.tick(); assert.equal(paid, 25, 'completed fingerprints are not paid twice'); coordinator.stop();
});

S.test('judge questions are criteria records and the status snapshot carries only validated route detail', async () => {
  const questions = S.taskGrouping.JUDGE_QUESTIONS;
  assert.deepEqual(questions.relation.criteria, {
    continues_current_task: 'Same goal: a follow-up, correction, approval, or asking to proceed.',
    starts_new_task: 'A different goal from the current task.',
  });
  assert.equal(Object.hasOwn(questions.relation, 'options'), false);
  const chosen = { configured: true, route: 'portkey', provider_id: 'portkey-int-x-openrouter', model_id: '~typesafe/jev-latest', policy: 'auto' };
  const valid = S.createTaskCoordinator({ requestJson: async () => ({ status: 200, json: chosen }), taskOperation: async () => [] });
  const snapshot = await valid.status();
  assert.deepEqual([snapshot.provider_id, snapshot.model_id, snapshot.policy],
    ['portkey-int-x-openrouter', '~typesafe/jev-latest', 'auto']); valid.stop();
  const invalid = S.createTaskCoordinator({ requestJson: async () => ({ status: 200,
    json: { configured: true, route: 'direct', provider_id: 'portkey int x', model_id: '~typesafe/jev latest', policy: 'x' } }), taskOperation: async () => [] });
  const rejected = await invalid.status();
  assert.deepEqual([rejected.provider_id, rejected.model_id, rejected.policy], [null, null, null]);
  assert.equal(rejected.configured, true); invalid.stop();
  const failing = S.createTaskCoordinator({ requestJson: async () => { throw Object.assign(new Error('boom'), { code: 'EACCES' }); }, taskOperation: async () => [] });
  const failed = await failing.status();
  assert.deepEqual([failed.provider_id, failed.model_id, failed.policy, failed.route], [null, null, null, null]); failing.stop();
});

// The coordinator's route
// detail used to carry a FORKED model-id rule (`ROUTE_MODEL_ID_RE`) that admitted a
// leading `-` and capped at 160. It now calls `isValidOverrideModel`, the ONE model-id rule, so the
// status reader can no longer publish an id the lead path would refuse (or vice versa).
S.test('the coordinator keeps @/~ route model ids and now drops a dash-led one', async () => {
  const snapshotFor = async (modelId) => {
    const coordinator = S.createTaskCoordinator({ requestJson: async () => ({ status: 200,
      json: { configured: true, route: 'portkey', provider_id: 'portkey-int-x-openrouter', model_id: modelId, policy: 'auto' } }),
      taskOperation: async () => [] });
    const snapshot = await coordinator.status();
    coordinator.stop();
    return snapshot;
  };
  // The OpenRouter latest alias is a REAL route model (it is in the census of the live catalog).
  assert.equal((await snapshotFor('~typesafe/jev-latest')).model_id, '~typesafe/jev-latest');
  assert.equal((await snapshotFor('~deepseek/deepseek-flash-latest')).model_id, '~deepseek/deepseek-flash-latest');
  // A Portkey model-catalog id.
  assert.equal((await snapshotFor('@slug/m')).model_id, '@slug/m');
  // Every option-shaped spelling is dropped, INCLUDING the leading dash the forked rule used to keep.
  for (const refused of ['-x', '-m', '--model=x', '', 'a b', 'x;rm', '$(id)', 'a=b']) {
    assert.equal((await snapshotFor(refused)).model_id, null, JSON.stringify(refused));
  }
  // A non-string is dropped too (the guard is `typeof === 'string'` in front of the rule).
  assert.equal((await snapshotFor(null)).model_id, null);
  // The other two detail fields are untouched by this change.
  const detail = await snapshotFor('@slug/m');
  assert.deepEqual([detail.provider_id, detail.policy, detail.route], ['portkey-int-x-openrouter', 'auto', 'portkey']);
});

S.test('invalid judgments remain pending/backoff, stale 409 never retries obsolete context, stop drops late work', async () => {
  const failures = []; let paid = 0;
  const item = { ctm_session_id: 'ctm', turn_key: 'turn', fingerprint: 'f', state: 'state' };
  const invalid = S.createTaskCoordinator({ requestJson: async (path) => path.endsWith('/status') ? {status:200,json:{configured:true}} : (paid++, {status:200,json:{model:'jev',answers:{relation:{choice:'unknown'}}}}),
    taskOperation: async (op, payload) => op === 'pending' ? [item] : (failures.push(payload), {accepted:false,pending:true}) });
  await invalid.tick(); await invalid.tick(); assert.equal(paid, 1); assert.equal(failures[0].error_code, 'INVALID_DECISION'); invalid.stop();
  paid = 0;
  const stale = S.createTaskCoordinator({ requestJson: async (path) => path.endsWith('/status') ? {status:200,json:{configured:true}} : (paid++, S.validDecision()),
    taskOperation: async (op) => { if (op === 'pending') return [item]; throw Object.assign(new Error('obsolete'), {status:409}); } });
  await stale.tick(); await stale.tick(); assert.equal(paid, 1); stale.stop();
  const started = ptmpDir.deferredTaskTest(); const late = ptmpDir.deferredTaskTest(); const saved = [];
  const stopped = S.createTaskCoordinator({ requestJson: async (path, options) => {
    if (path.endsWith('/status')) return {status:200,json:{configured:true}};
    started.resolve(options.signal); return late.promise;
  }, taskOperation: async (op, payload) => op === 'pending' ? [item] : (saved.push(payload), {accepted:true}) });
  const round = stopped.tick(); const signal = await started.promise;
  stopped.stop(); assert.equal(signal.aborted, true); await round;
  late.resolve(S.validDecision()); await Promise.resolve(); assert.equal(saved.length, 0);
});

S.test('decision timeout persists a safe pending error with mock deadlines', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const started = ptmpDir.deferredTaskTest(); const judgments = [];
  const coordinator = S.createTaskCoordinator({ requestJson: async (path) => {
    if (path.endsWith('/status')) return {status:200,json:{configured:true}};
    started.resolve(); return new Promise(() => {});
  }, taskOperation: async (op, payload) => op === 'pending' ? [{ctm_session_id:'ctm',turn_key:'t',fingerprint:'f',state:'state'}] : (judgments.push(payload), {accepted:false}) });
  const round = coordinator.tick(); await started.promise; t.mock.timers.tick(5000); await round;
  assert.equal(judgments[0].error_code, 'DECISION_TIMEOUT'); assert.equal((await coordinator.status()).pending, 1); coordinator.stop();
});

S.test('prompt detail is scoped, codepoint bounded, JSON bounded, purge-aware and supports zero-call canonical text', () => {
  const core = ptmpDir.canonicalCore([{id:'zero-call',text:'visible zero-call <script>"text"</script>',digest:'detail-digest'}]);
  const store = ptmpDir.openLedger('usage-ledger-detail-');
  const scope = {provider_sessions:[{session_id:'claude',role:'self'}]};
  const insert = store.db.prepare('INSERT INTO usage_prompts(session_id,prompt_id,ts,kind,text,text_truncated,provider_message_digest) VALUES(?,?,1,?,?,0,?)');
  insert.run('claude','long','human','😀'.repeat(20000),'long-digest');
  insert.run('claude','controls','human','\u0001'.repeat(65536),'controls');
  const long = S.readPromptDetail(core,store.db,'ctm',scope,{providerSessionId:'claude',promptId:'long'});
  assert.ok(Buffer.byteLength(long.text) <= 65536); assert.equal(long.text_truncated,true); assert.ok(!long.text.includes('\ufffd'));
  const controls = S.readPromptDetail(core,store.db,'ctm',scope,{providerSessionId:'claude',promptId:'controls'});
  assert.ok(Buffer.byteLength(JSON.stringify(controls)) < 256*1024); assert.equal(controls.text_truncated,true);
  assert.throws(() => S.readPromptDetail(core,store.db,'ctm',scope,{providerSessionId:'outside',promptId:'long'}), {code:'PROMPT_NOT_FOUND'});
  const zero = S.readPromptDetail(core,store.db,'ctm',scope,{turnKey:'canonical:zero-call'});
  assert.equal(zero.text,'visible zero-call <script>"text"</script>');
  insert.run('claude','purged','human',null,'detail-digest');
  store.db.prepare('INSERT INTO usage_prompt_purges(session_id,prompt_id) VALUES(?,?)').run('claude','purged');
  const purged = S.readPromptDetail(core,store.db,'ctm',scope,{turnKey:'canonical:zero-call'});
  assert.equal(purged.text,null); assert.equal(purged.purged,true);
});

S.test('call pages bind time/model filters and revision CAS to the same ledger snapshot', () => {
  const core=ptmpDir.buildCoreDb({ctmSessions:['ctm'],agentSessions:[{session_id:'s',provider:'claude',ctm_session_id:'ctm'}]});
  const store=ptmpDir.openLedger('usage-ledger-call-revision-');
  store.upsertBatch({file:S.file({source_path:'/r/calls',session_id:'s'}),checkpoint:{read_offset:1,size_seen:1,status:'current',parser_version:S.PARSER_CURRENT},calls:[
    ptmpDir.call({call_key:'a',session_id:'s',ts:10,model:'one'}),ptmpDir.call({call_key:'b',session_id:'s',ts:20,model:'two'}),ptmpDir.call({call_key:'c',session_id:'s',ts:30,model:'two'}),
  ]});
  const run=require('../../../lib/usage-ledger/read').runLedgerReadOperation;
  const page=run('readUsageLedgerCalls',{ctmSessionId:'ctm',fromTs:20,toTs:30,model:'two'},{coreDb:core,ledgerDb:store.db});
  assert.deepEqual(page.calls.map((r)=>r.call_key),['b']);assert.equal(typeof page.revision,'number');
  assert.throws(()=>run('readUsageLedgerCalls',{ctmSessionId:'ctm',expectedRevision:page.revision+1},{coreDb:core,ledgerDb:store.db}),{code:'USAGE_REPORT_CONFLICT',status:409});
  const stable=run('readUsageLedgerCalls',{ctmSessionId:'ctm',expectedRevision:page.revision,model:'two'},{coreDb:core,ledgerDb:store.db});
  assert.deepEqual(stable.calls.map((r)=>r.call_key),['c','b']);assert.equal(stable.revision,page.revision);
});

S.test('bulk judge contexts use bounded linear property reads and refuse omitted human context inputs', () => {
  let reads=0;const count=1000;
  const turns=Array.from({length:count},(_,i)=>{
    const turn={turn_key:`t${i}`,kind:'human',text:`task ${i}`,ts:i,text_truncated:i===500};
    Object.defineProperty(turn,'content_fingerprint',{enumerable:true,get(){reads++;return `original-${i}`;}});
    return turn;
  });
  const contexts=S.taskGrouping.buildJudgeContexts(turns);
  assert.equal(contexts.length,count);assert.ok(reads<=count*30,`property reads ${reads} must be linear in admitted turns`);
  assert.equal(contexts[500].complete,true,'a present bounded prefix with original hash can be judged');
  turns[499].text=null;turns[499].text_omitted=true;
  const missing=S.taskGrouping.buildJudgeContexts(turns);
  assert.equal(missing[500].complete,false);assert.equal(missing[500].fingerprint,null);
});

S.test('failed judgments remain pending when writer backoff makes the next round queue empty', async () => {
  let rounds=0;
  const coordinator=S.createTaskCoordinator({requestJson:async(path)=>path.endsWith('/status')?{status:200,json:{configured:true,route:'direct'}}:{status:502,json:{}},
    taskOperation:async(op)=>op==='pending'?(rounds++===0?[{ctm_session_id:'ctm',turn_key:'turn',fingerprint:'f',state:'state'}]:[]):{accepted:false,pending:true}});
  await coordinator.tick();const empty=await coordinator.tick();
  assert.equal(empty.status,'upstream-error');assert.equal(empty.pending,1);assert.equal(empty.error_code,'DECISION_UPSTREAM');coordinator.stop();
});

S.test('canonical detail honors durable purge digests during reset gaps and withholds unresolved legacy redactions', () => {
  const core=ptmpDir.canonicalCore([{id:'canonical',text:'must remain private',digest:'durable-digest'}]);
  const scope={provider_sessions:[{session_id:'claude',role:'self'}]};
  const store=ptmpDir.openLedger('usage-ledger-detail-reset-');
  const purgeCols=new Set(store.db.prepare('PRAGMA table_info(usage_prompt_purges)').all().map((r)=>r.name));
  if(!purgeCols.has('provider_message_digest'))store.db.exec('ALTER TABLE usage_prompt_purges ADD COLUMN provider_message_digest TEXT');
  if(!purgeCols.has('source_event_digest'))store.db.exec('ALTER TABLE usage_prompt_purges ADD COLUMN source_event_digest TEXT');
  store.db.prepare('INSERT INTO usage_prompt_purges(session_id,prompt_id,provider_message_digest) VALUES(?,?,?)').run('claude','reset-gap','durable-digest');
  const protectedDetail=S.readPromptDetail(core,store.db,'ctm',scope,{turnKey:'canonical:canonical'});
  assert.equal(protectedDetail.text,null);assert.equal(protectedDetail.purged,true);assert.equal(protectedDetail.text_available,false);assert.equal(protectedDetail.redaction_unresolved,false);
  store.db.prepare('DELETE FROM usage_prompt_purges').run();
  store.db.prepare('INSERT INTO usage_prompt_purges(session_id,prompt_id) VALUES(?,?)').run('claude','legacy-unknown');
  const unknown=S.readPromptDetail(core,store.db,'ctm',scope,{turnKey:'canonical:canonical'});
  assert.equal(unknown.text,null);assert.equal(unknown.purged,false);assert.equal(unknown.redaction_unresolved,true);
  store.db.prepare('INSERT INTO usage_prompts(session_id,prompt_id,ts,kind,text) VALUES(?,?,1,?,NULL)').run('claude','unavailable','human');
  const unavailable=S.readPromptDetail(core,store.db,'ctm',scope,{providerSessionId:'claude',promptId:'unavailable'});
  assert.equal(unavailable.purged,false);assert.equal(unavailable.text_available,false);
});

S.test('overview and detail both retain purge intent across source reset and expose unresolved legacy redaction safely', () => {
  const core=ptmpDir.canonicalCore([{id:'private-turn',text:'private original human',digest:'purged-alias'}]);
  const store=ptmpDir.openLedger('usage-ledger-overview-purge-');
  const scope={provider_sessions:[{session_id:'claude',role:'self'}]};
  const purgeCols=new Set(store.db.prepare('PRAGMA table_info(usage_prompt_purges)').all().map((r)=>r.name));
  if(!purgeCols.has('provider_message_digest'))store.db.exec('ALTER TABLE usage_prompt_purges ADD COLUMN provider_message_digest TEXT');
  if(!purgeCols.has('source_event_digest'))store.db.exec('ALTER TABLE usage_prompt_purges ADD COLUMN source_event_digest TEXT');
  store.db.exec('CREATE TABLE IF NOT EXISTS usage_prompt_purge_aliases(session_id TEXT,prompt_id TEXT,provider_message_digest TEXT,PRIMARY KEY(session_id,prompt_id,provider_message_digest))');
  store.db.prepare('INSERT INTO usage_prompt_purges(session_id,prompt_id,provider_message_digest) VALUES(?,?,?)').run('claude','source-prompt','other-preferred-digest');
  store.db.prepare('INSERT INTO usage_prompt_purge_aliases VALUES(?,?,?)').run('claude','source-prompt','purged-alias');
  const overview=S.taskRead.readTaskProjection(core,store.db,'ctm',scope,{prompts:[],rollup:[],revision:1});
  assert.equal(overview.task_snapshot.turns[0].text,null);assert.equal(overview.task_snapshot.turns[0].preview,'');assert.equal(overview.task_projection.turns[0].purged,true);assert.equal(overview.task_projection.turns[0].rule_source,'first');
  assert.equal(overview.task_projection.tasks[0].preview,'');assert.ok(!JSON.stringify(overview).includes('private original human'));
  const detail=S.readPromptDetail(core,store.db,'ctm',scope,{turnKey:'canonical:private-turn'});assert.equal(detail.text,null);assert.equal(detail.purged,true);
  store.db.prepare('DELETE FROM usage_prompt_purge_aliases').run();store.db.prepare('DELETE FROM usage_prompt_purges').run();
  store.db.prepare('INSERT INTO usage_prompt_purges(session_id,prompt_id) VALUES(?,?)').run('claude','legacy');
  const unresolved=S.taskRead.readTaskProjection(core,store.db,'ctm',scope,{prompts:[],rollup:[],revision:2});
  assert.equal(unresolved.task_snapshot.turns[0].text,null);assert.equal(unresolved.task_projection.turns[0].purged,false);assert.equal(unresolved.task_projection.turns[0].redaction_unresolved,true);
});

S.test('unchanged ledger revision cannot hide scope mapping changes between call pages', () => {
  const core=ptmpDir.buildCoreDb({ctmSessions:['ctm'],agentSessions:[{session_id:'a',provider:'claude',ctm_session_id:'ctm'}]});
  const store=ptmpDir.openLedger('usage-ledger-scope-cas-');
  store.upsertBatch({file:S.file({source_path:'/r/scope',session_id:'a'}),checkpoint:{read_offset:1,size_seen:1,status:'current',parser_version:S.PARSER_CURRENT},calls:[ptmpDir.call({call_key:'a',session_id:'a',ts:1})]});
  const run=require('../../../lib/usage-ledger/read').runLedgerReadOperation;
  const before=run('readUsageLedgerCalls',{ctmSessionId:'ctm'},{coreDb:core,ledgerDb:store.db});
  assert.match(before.scope_fingerprint,/^[a-f0-9]{64}$/);
  core.prepare('INSERT INTO agent_sessions(agent_session_id,provider,ctm_session_id) VALUES(?,?,?)').run('b','codex','ctm');
  const after=run('readUsageLedgerCalls',{ctmSessionId:'ctm'},{coreDb:core,ledgerDb:store.db});
  assert.equal(after.revision,before.revision);assert.notEqual(after.scope_fingerprint,before.scope_fingerprint);
  assert.throws(()=>run('readUsageLedgerCalls',{ctmSessionId:'ctm',expectedRevision:before.revision,expectedScopeFingerprint:before.scope_fingerprint},{coreDb:core,ledgerDb:store.db}),{code:'USAGE_REPORT_CONFLICT',status:409});
});

S.test('reader rollover keeps current user and Jev intent beyond 2000 archived rows without widening limits', () => {
  const core=ptmpDir.canonicalCore([{id:'head',text:'first task'},{id:'user',text:'different user prompt'},{id:'judge',text:'different judged prompt'}]);
  const store=ptmpDir.openLedger('usage-ledger-reader-rollover-');
  const scope={provider_sessions:[]};
  const snapshot=S.taskRead.buildTaskSnapshot(core,'ctm',scope,{prompts:[],revision:1});
  const contexts=S.taskGrouping.buildJudgeContexts(snapshot.turns);
  const insert=store.db.prepare(`INSERT INTO usage_task_turns(ctm_session_id,turn_key,position_key,kind,identity_basis,active_snapshot,user_relation,judge_relation,judge_probability,judge_model,judge_fingerprint)
    VALUES('ctm',?,?,'human','canonical',?,?,?,?,?,?)`);
  store.db.transaction(()=>{
    for(let i=0;i<2100;i++)insert.run(`archive-${i}`,`old-${i}`,0,'starts_new_task',null,null,null,null);
    insert.run('canonical:user','current-1',1,'continues_current_task',null,null,null,null);
    insert.run('canonical:judge','current-2',1,null,'continues_current_task',0.1,'jev',contexts[2].fingerprint);
  })();
  const result=S.taskRead.readTaskProjection(core,store.db,'ctm',scope,{prompts:[],rollup:[],revision:1},{grouping:'jev'});
  assert.equal(result.task_projection.persistence_truncated,false);
  assert.equal(result.task_projection.turns.find((turn)=>turn.turn_key==='canonical:user').relation_source,'user');
  assert.equal(result.task_projection.turns.find((turn)=>turn.turn_key==='canonical:judge').relation_source,'judge');
  assert.equal(result.task_projection.tasks.length,1);
  assert.equal(store.db.prepare('SELECT count(*) AS n FROM usage_task_turns WHERE active_snapshot=0').get().n,2100,'reading never deletes archived intent');
});

S.test('corrected semantic purge events survive replay reset gaps for overview and detail', () => {
  const core=ptmpDir.canonicalCore([{id:'event-a',text:'private event A',event:'event-a'},{id:'event-b',text:'private event B',event:'event-b'}]);
  const store=ptmpDir.openLedger('usage-ledger-event-purge-reset-');
  const purgeCols=new Set(store.db.prepare('PRAGMA table_info(usage_prompt_purges)').all().map((r)=>r.name));
  if(!purgeCols.has('source_event_digest'))store.db.exec('ALTER TABLE usage_prompt_purges ADD COLUMN source_event_digest TEXT');
  store.db.exec('CREATE TABLE IF NOT EXISTS usage_prompt_purge_events(session_id TEXT,prompt_id TEXT,source_event_digest TEXT,PRIMARY KEY(session_id,prompt_id,source_event_digest))');
  store.db.prepare('INSERT INTO usage_prompt_purges(session_id,prompt_id,source_event_digest) VALUES(?,?,?)').run('codex','purged-source','event-a');
  store.db.prepare('INSERT INTO usage_prompt_purge_events VALUES(?,?,?)').run('codex','purged-source','event-a');
  store.db.prepare('INSERT INTO usage_prompt_purge_events VALUES(?,?,?)').run('codex','purged-source','event-b');
  const scope={provider_sessions:[{session_id:'codex',provider:'codex',role:'self'}]};
  const overview=S.taskRead.readTaskProjection(core,store.db,'ctm',scope,{prompts:[],rollup:[],revision:1});
  for(const turn of overview.task_snapshot.turns){assert.equal(turn.text,null);assert.equal(turn.preview,'');assert.equal(turn.purged,true);}
  for(const id of ['event-a','event-b']){const detail=S.readPromptDetail(core,store.db,'ctm',scope,{turnKey:`canonical:${id}`});assert.equal(detail.text,null);assert.equal(detail.purged,true);}
});

S.test('attribution conserves every call across rendered rows, buckets and the session total', () => {
  const core = ptmpDir.canonicalCore([
    { id: 'human-one', text: 'first', digest: 'uuid-one' },
    { id: 'divider', kind: 'clear', text: '/clear', digest: 'uuid-divider' },
    { id: 'human-two', text: 'second', digest: 'uuid-two' },
  ]);
  const store = ptmpDir.openLedger('usage-ledger-conserve-');
  const ledger = {
    revision: 4,
    totals: { calls: 6, input: 60, output: 12, output_lower_bound: 0, cache_read: 3, cache_write_5m: 1, cache_write_1h: 0,
      reasoning: 0, cost_micros: 900, unpriced_calls: 0, first_ts: 1, last_ts: 9 },
    prompts: [
      { session_id: 'claude', prompt_id: 'p-one', kind: 'human', aliases: ['uuid-one'] },
      { session_id: 'claude', prompt_id: 'p-divider', kind: 'human', aliases: ['uuid-divider'] },
      { session_id: 'claude', prompt_id: 'p-two', kind: 'human', aliases: ['uuid-two'] },
    ],
    rollup: [
      ptmpDir.rollupRow({ prompt_id: 'p-one', calls: 2, input: 20, output: 4, cache_read: 1, cost_micros: 300 }),
      ptmpDir.rollupRow({ prompt_id: 'p-two', calls: 3, input: 30, output: 6, cache_write_5m: 1, cost_micros: 500 }),
      ptmpDir.rollupRow({ prompt_id: 'p-divider', calls: 1, input: 10, output: 2, cache_read: 2, cost_micros: 100 }),
    ],
  };
  const result = S.taskRead.readTaskProjection(core, store.db, 'ctm', S.taskScope, ledger);
  const a = result.task_projection.attribution;

  assert.equal(a.session_calls, 6);
  assert.equal(a.linked_calls, 5);
  assert.equal(a.unlinked_calls, 1);
  assert.equal(a.omitted_calls, 0);
  assert.equal(a.complete, true, `unexpected reasons: ${JSON.stringify(a.reasons)}`);
  assert.deepEqual(a.reasons, []);
  assert.equal(a.pending_calls, 0);
  assert.equal(a.unpriced_calls, 0);
  assert.equal(a.known_cost_micros, 900);
  // EVERY bucket conserves, not just the call count.
  for (const key of ['calls', 'input', 'output', 'cache_read', 'cache_write_5m', 'cache_write_1h', 'reasoning', 'output_lower_bound', 'unpriced_calls']) {
    const metric = a.metrics[key];
    assert.equal(metric.session, metric.linked + metric.unlinked + metric.omitted, `${key} must conserve`);
  }
  assert.deepEqual(a.metrics.calls, { session: 6, linked: 5, unlinked: 1, omitted: 0 });
  assert.deepEqual(a.metrics.cost_micros, { session: 900, linked: 800, unlinked: 100, omitted: 0 });
  assert.deepEqual(a.mismatched_metrics, []);
  assert.deepEqual(a.unavailable_metrics, []);

  // A `/clear` divider owns its usage but is filtered out of the tables: its calls stay visible in
  // exactly ONE bucket, and are never charged to a human or counted twice.
  const divider = result.task_projection.turns.find((t) => t.canonical_turn_id === 'divider');
  assert.equal(divider.attribution_status, 'non_prompt');
  assert.equal(divider.totals.calls, 0, 'a divider is not one of the rendered prompt rows');
  const bucket = result.task_projection.unlinked.find((u) => u.reason === 'non_prompt_turn');
  assert.equal(bucket.totals.calls, 1);
  assert.equal(bucket.totals.cost_micros, 100);
  assert.equal(result.task_projection.unlinked.reduce((n, u) => n + u.totals.calls, 0), 1);
  assert.equal(result.task_projection.turns.reduce((n, t) => n + t.totals.calls, 0), 5, 'a divider is never counted as attributed usage');
  assert.deepEqual(result.task_projection.turns.filter((t) => t.kind === 'human').map((t) => [t.canonical_turn_id, t.attribution_status]),
    [['human-one', 'linked'], ['human-two', 'linked']]);
});

S.test('a capped rollup is an explicit shortfall, never a silently smaller total', () => {
  const core = ptmpDir.canonicalCore([{ id: 'human-one', text: 'first', digest: 'uuid-one' }]);
  const store = ptmpDir.openLedger('usage-ledger-shortfall-');
  const ledger = {
    revision: 1, rollup_truncated: true,
    totals: { calls: 10, input: 100, output: 20, output_lower_bound: 0, cache_read: 0, cache_write_5m: 0, cache_write_1h: 0,
      reasoning: 0, cost_micros: 1000, unpriced_calls: 0 },
    prompts: [{ session_id: 'claude', prompt_id: 'p-one', kind: 'human', aliases: ['uuid-one'] }],
    rollup: [ptmpDir.rollupRow({ prompt_id: 'p-one', calls: 4, input: 40, output: 8, cost_micros: 400 })],
  };
  const result = S.taskRead.readTaskProjection(core, store.db, 'ctm', S.taskScope, ledger);
  const a = result.task_projection.attribution;
  assert.equal(a.complete, false);
  assert.equal(a.linked_calls, 4);
  assert.equal(a.unlinked_calls, 0);
  assert.equal(a.omitted_calls, 6, 'the calls the capped rollup never carried stay explicit');
  assert.deepEqual(a.metrics.calls, { session: 10, linked: 4, unlinked: 0, omitted: 6 });
  assert.ok(a.reasons.includes('rollup_truncated'), JSON.stringify(a.reasons));
  assert.ok(a.reasons.includes('call_shortfall'), JSON.stringify(a.reasons));
  assert.ok(a.mismatched_metrics.includes('input'));
  assert.equal(result.task_projection.turns[0].totals_partial, true, 'a capped rollup bounds every row');
});

S.test('a canonical row with no source link is pending; an ambiguous fallback keeps its calls', () => {
  const core = ptmpDir.canonicalCore([
    { id: 'no-link', text: 'canonical but unlinked' },
    { id: 'ambiguous-one', text: 'same digest', digest: 'collision' },
    { id: 'ambiguous-two', text: 'same digest', digest: 'collision' },
  ]);
  const store = ptmpDir.openLedger('usage-ledger-pending-');
  const ledger = {
    revision: 2,
    totals: { calls: 3, input: 30, output: 6, output_lower_bound: 0, cache_read: 0, cache_write_5m: 0, cache_write_1h: 0,
      reasoning: 0, cost_micros: 300, unpriced_calls: 0 },
    prompts: [{ session_id: 'claude', prompt_id: 'shared', kind: 'human', provider_message_digest: 'collision' }],
    rollup: [ptmpDir.rollupRow({ prompt_id: 'shared', calls: 3, input: 30, output: 6, cost_micros: 300 })],
  };
  const result = S.taskRead.readTaskProjection(core, store.db, 'ctm', S.taskScope, ledger);
  const a = result.task_projection.attribution;
  const unlinkedRow = result.task_projection.turns.find((t) => t.canonical_turn_id === 'no-link');
  const fallback = result.task_projection.turns.find((t) => t.identity_basis === 'ambiguous');
  assert.equal(unlinkedRow.attribution_status, 'pending', 'a canonical human with no proven source ref awaits attribution');
  assert.equal(unlinkedRow.totals.calls, 0, 'its blank total is NOT evidence of free use');
  assert.equal(fallback.attribution_status, 'pending');
  assert.equal(fallback.totals.calls, 3);
  // `linked_calls` counts the calls held by the rendered prompt rows; `pending_calls` reports how many
  // of them sit on a row whose SOURCE link is unproven. Neither is a license to show $0.00.
  assert.equal(a.linked_calls, 3);
  assert.equal(a.unlinked_calls, 0);
  assert.equal(a.pending_calls, 3);
  // The two canonical targets are visible rows too, and neither proves a source link either.
  assert.equal(a.pending_turns, 4);
  assert.equal(a.omitted_calls, 0);
  assert.equal(a.complete, true, `unexpected reasons: ${JSON.stringify(a.reasons)}`);
});

S.test('a missing raw metric field is unavailable, never an observed zero', () => {
  const core = ptmpDir.canonicalCore([{ id: 'human-one', text: 'first', digest: 'uuid-one' }]);
  const store = ptmpDir.openLedger('usage-ledger-missing-metric-');
  // The rollup row genuinely OMITS `input` and `cache_read`: a field the ledger never wrote is not
  // evidence of an observed zero.
  const partial = ptmpDir.rollupRow({ prompt_id: 'p-one', calls: 2, cost_micros: 200 });
  delete partial.input; delete partial.cache_read;
  const ledger = {
    revision: 1,
    totals: { calls: 2, input: 20, output: 4, output_lower_bound: 0, cache_read: 0, cache_write_5m: 0, cache_write_1h: 0,
      reasoning: 0, cost_micros: 200, unpriced_calls: 0 },
    prompts: [{ session_id: 'claude', prompt_id: 'p-one', kind: 'human', aliases: ['uuid-one'] }],
    rollup: [partial],
  };
  const result = S.taskRead.readTaskProjection(core, store.db, 'ctm', S.taskScope, ledger);
  const turn = result.task_projection.turns[0];
  const a = result.task_projection.attribution;
  assert.ok(turn.missing_metrics.includes('input'), JSON.stringify(turn.missing_metrics));
  assert.ok(turn.missing_metrics.includes('cache_read'), JSON.stringify(turn.missing_metrics));
  assert.ok(!turn.missing_metrics.includes('calls'), 'a metric the row DID carry stays available');
  assert.ok(a.unavailable_metrics.includes('input'));
  assert.ok(a.reasons.includes('metrics_unavailable'), JSON.stringify(a.reasons));
  assert.equal(a.complete, false);
  // The projected sum is UNAVAILABLE, not a silently smaller observed total, and the accounting names
  // the side that is only a bounded subtotal.
  assert.equal(a.metrics.input.linked, null, 'a partial side is not certified as an observed sum');
  assert.equal(a.metrics.input.omitted, null);
  assert.equal(a.projected_partial.linked.includes('input'), true);
  // The rows the ledger DID report stay visible beside the gap, so the known call count is not lost.
  assert.equal(a.metrics.calls.linked, 2);
  assert.equal(turn.totals.calls, 2);
});

S.test('a cost the ledger could not measure is not added, and never hidden by clamping', () => {
  const core = ptmpDir.canonicalCore([{ id: 'human-one', text: 'first', digest: 'uuid-one' }]);
  const store = ptmpDir.openLedger('usage-ledger-unpriced-');
  // An all-unpriced session: cost is UNKNOWN PRICING (its own unpriced count is the evidence), and that
  // is distinct from a token-total mismatch.
  const ledger = {
    revision: 1,
    totals: { calls: 2, input: 20, output: 4, output_lower_bound: 0, cache_read: 0, cache_write_5m: 0, cache_write_1h: 0,
      reasoning: 0, cost_micros: null, unpriced_calls: 2 },
    prompts: [{ session_id: 'claude', prompt_id: 'p-one', kind: 'human', aliases: ['uuid-one'] }],
    rollup: [ptmpDir.rollupRow({ prompt_id: 'p-one', calls: 2, input: 20, output: 4, cost_micros: null, unpriced_calls: 2 })],
  };
  const result = S.taskRead.readTaskProjection(core, store.db, 'ctm', S.taskScope, ledger);
  const turn = result.task_projection.turns[0];
  const a = result.task_projection.attribution;
  assert.equal(turn.totals.cost_micros, null, 'no known price is not a measured zero');
  assert.equal(turn.totals.unpriced_calls, 2);
  assert.ok(!(turn.missing_metrics || []).includes('cost_micros'), 'a fully unpriced row explains its own unknown cost');
  assert.equal(a.known_cost_micros, null);
  assert.equal(a.unpriced_calls, 2);
  assert.equal(a.omitted_calls, 0);
  // Unknown PRICING is not a token-total mismatch: every call/token bucket still reconciles, and cost
  // stays unknown rather than being certified as zero.
  assert.ok(!a.reasons.includes('cost_mismatch'), JSON.stringify(a.reasons));
  assert.ok(!a.reasons.includes('metrics_mismatch'), JSON.stringify(a.reasons));
  assert.equal(a.metrics.cost_micros.session, null);
  assert.equal(a.metrics.cost_micros.linked, null);
  assert.equal(a.metrics.calls.omitted, 0);
  assert.equal(a.complete, true, `unexpected reasons: ${JSON.stringify(a.reasons)}`);
});

S.test('an over-counted projection reports the negative difference instead of clamping it', () => {
  const core = ptmpDir.canonicalCore([{ id: 'human-one', text: 'first', digest: 'uuid-one' }]);
  const store = ptmpDir.openLedger('usage-ledger-overcount-');
  const ledger = {
    revision: 1,
    totals: { calls: 1, input: 10, output: 2, output_lower_bound: 0, cache_read: 0, cache_write_5m: 0, cache_write_1h: 0,
      reasoning: 0, cost_micros: 100, unpriced_calls: 0 },
    prompts: [{ session_id: 'claude', prompt_id: 'p-one', kind: 'human', aliases: ['uuid-one'] }],
    rollup: [ptmpDir.rollupRow({ prompt_id: 'p-one', calls: 3, input: 30, output: 6, cost_micros: 300 })],
  };
  const result = S.taskRead.readTaskProjection(core, store.db, 'ctm', S.taskScope, ledger);
  const a = result.task_projection.attribution;
  assert.equal(a.omitted_calls, -2, 'a negative difference is reported, never clamped to zero');
  assert.equal(a.complete, false);
  assert.ok(a.reasons.includes('call_overcount'), JSON.stringify(a.reasons));
});

S.test('a linked prompt with no calls is a measured zero and its session reconciles', () => {
  const core = ptmpDir.canonicalCore([{ id: 'human-one', text: 'first', digest: 'uuid-one' }]);
  const store = ptmpDir.openLedger('usage-ledger-zero-');
  const zero = { calls: 0, input: 0, output: 0, output_lower_bound: 0, cache_read: 0, cache_write_5m: 0, cache_write_1h: 0, reasoning: 0, cost_micros: 0, unpriced_calls: 0 };
  const result = S.taskRead.readTaskProjection(core, store.db, 'ctm', S.taskScope, {
    revision: 1, totals: zero, prompts: [{ session_id: 'claude', prompt_id: 'p-one', kind: 'human', aliases: ['uuid-one'] }], rollup: [],
  });
  const turn = result.task_projection.turns[0];
  const a = result.task_projection.attribution;
  assert.equal(turn.attribution_status, 'linked');
  assert.equal(turn.totals.calls, 0);
  assert.equal(turn.totals.cost_micros, 0, 'a linked zero-call prompt keeps its known zero cost');
  assert.equal(a.session_calls, 0);
  assert.equal(a.linked_calls, 0);
  assert.equal(a.unlinked_calls, 0);
  assert.equal(a.omitted_calls, 0);
  assert.equal(a.known_cost_micros, 0);
  assert.equal(a.complete, true, `unexpected reasons: ${JSON.stringify(a.reasons)}`);
});

S.test('a task aggregate propagates pending and partial state from its members', () => {
  const core = ptmpDir.canonicalCore([
    { id: 'first', text: 'same text', content_hash: 'same-hash', digest: 'uuid-first' },
    { id: 'nudge', text: 'same text', content_hash: 'same-hash' },
  ]);
  const store = ptmpDir.openLedger('usage-ledger-task-partial-');
  const result = S.taskRead.readTaskProjection(core, store.db, 'ctm', S.taskScope, {
    revision: 1, rollup_truncated: true,
    totals: { calls: 1, input: 10, output: 2, output_lower_bound: 0, cache_read: 0, cache_write_5m: 0, cache_write_1h: 0,
      reasoning: 0, cost_micros: 100, unpriced_calls: 0 },
    prompts: [{ session_id: 'claude', prompt_id: 'p-first', kind: 'human', aliases: ['uuid-first'] }],
    rollup: [ptmpDir.rollupRow({ prompt_id: 'p-first', calls: 1, input: 10, output: 2, cost_micros: 100 })],
  });
  assert.equal(result.task_projection.tasks.length, 1);
  const task = result.task_projection.tasks[0];
  assert.deepEqual(task.turn_keys, ['canonical:first', 'canonical:nudge'], 'the stored member order stays chronological');
  assert.equal(task.attribution_status, 'pending', 'one pending member makes the aggregate pending');
  assert.equal(task.totals_partial, true, 'one partial member makes the aggregate a bounded subtotal');
  assert.equal(task.totals.calls, 1);
});

S.test('a projection cannot claim completeness it cannot prove', () => {
  const core = ptmpDir.canonicalCore([{ id: 'human-one', text: 'first', digest: 'uuid-one' }]);
  const store = ptmpDir.openLedger('usage-ledger-incomplete-');
  const base = {
    revision: 1,
    totals: { calls: 1, input: 10, output: 2, output_lower_bound: 0, cache_read: 0, cache_write_5m: 0, cache_write_1h: 0,
      reasoning: 0, cost_micros: 100, unpriced_calls: 0 },
    prompts: [{ session_id: 'claude', prompt_id: 'p-one', kind: 'human', aliases: ['uuid-one'] }],
    rollup: [ptmpDir.rollupRow({ prompt_id: 'p-one', calls: 1, input: 10, output: 2, cost_micros: 100 })],
  };
  const codesFor = (over) => S.taskRead.readTaskProjection(core, store.db, 'ctm', S.taskScope, { ...base, ...over }).task_projection.attribution;
  assert.equal(codesFor({}).complete, true);
  for (const [over, code] of [
    [{ prompts_truncated: true }, 'prompt_page_truncated'],
    [{ aliases_truncated: true }, 'prompt_aliases_truncated'],
    [{ availability: { prompts: false } }, 'prompt_facts_unavailable'],
    [{ availability: { source_event_digest: false } }, 'event_identity_unavailable'],
    [{ totals: null }, 'session_totals_unavailable'],
  ]) {
    const attribution = codesFor(over);
    assert.equal(attribution.complete, false, JSON.stringify(over));
    assert.ok(attribution.reasons.includes(code), `${JSON.stringify(over)} → ${JSON.stringify(attribution.reasons)}`);
  }
  // A capped CANONICAL window is its own reason (the human that would prove a native turn may sit
  // just outside the retained window).
  const windowCore = ptmpDir.canonicalCore(Array.from({ length: 2001 }, (_, i) => ({ id: `t${i}`, text: `p${i}`, digest: `uuid-${i}` })));
  const windowed = S.taskRead.readTaskProjection(windowCore, store.db, 'ctm', S.taskScope, base).task_projection.attribution;
  assert.equal(windowed.complete, false);
  assert.ok(windowed.reasons.includes('canonical_window_truncated'), JSON.stringify(windowed.reasons));
  // A source fallback row on top of that capped window overflows the 2,000-row turn window: the calls
  // it owns have no displayed row at all, which is its own explicit reason.
  const overflowCore = ptmpDir.canonicalCore(Array.from({ length: 2001 }, (_, i) => ({ id: `o${i}`, text: `p${i}`, digest: i < 3 ? 'collision' : `uuid-${i}` })));
  const overflow = S.taskRead.readTaskProjection(overflowCore, store.db, 'ctm', S.taskScope,
    { ...base, prompts: [{ session_id: 'claude', prompt_id: 'shared', kind: 'human', provider_message_digest: 'collision' }] }).task_projection.attribution;
  assert.ok(overflow.reasons.includes('canonical_window_truncated'), JSON.stringify(overflow.reasons));
  assert.ok(overflow.reasons.includes('turn_window_truncated'), JSON.stringify(overflow.reasons));
});

S.test('an empty row is only a measured zero when the scope that produced it is complete', () => {
  const core = ptmpDir.canonicalCore([{ id: 'human-one', text: 'first', digest: 'uuid-one' }]);
  const store = ptmpDir.openLedger('usage-ledger-zero-certified-');
  const prompts = [{ session_id: 'claude', prompt_id: 'p-one', kind: 'human', aliases: ['uuid-one'] }];
  const zero = { calls: 0, input: 0, output: 0, output_lower_bound: 0, cache_read: 0, cache_write_5m: 0, cache_write_1h: 0,
    reasoning: 0, cost_micros: 0, unpriced_calls: 0 };
  const project = (over) => S.taskRead.readTaskProjection(core, store.db, 'ctm', S.taskScope, { revision: 1, totals: zero, prompts, rollup: [], ...over });

  // A QUALIFIED source row over a complete empty scope is a proven zero: totals are present and the
  // rollup was not capped, so there is nothing that could have been hiding calls for this row.
  const certified = project({});
  assert.equal(certified.task_projection.turns[0].missing_metrics, undefined, 'a complete empty scope certifies a genuine zero');
  assert.equal(certified.task_projection.attribution.complete, true, JSON.stringify(certified.task_projection.attribution.reasons));
  assert.equal(certified.task_projection.attribution.known_cost_micros, 0);

  // A CAPPED rollup may hold rows that belong to this prompt and were cut off: its blank may not be
  // certified as a measured zero, and neither may the aggregate above it.
  const capped = project({ rollup_truncated: true });
  const cappedTurn = capped.task_projection.turns[0];
  for (const key of ['calls', 'input', 'output', 'cache_read', 'cache_write_5m', 'cache_write_1h', 'reasoning', 'cost_micros', 'unpriced_calls']) {
    assert.ok(cappedTurn.missing_metrics.includes(key), `${key} may not be certified by a capped rollup: ${JSON.stringify(cappedTurn.missing_metrics)}`);
  }
  assert.equal(capped.task_projection.attribution.metrics.calls.linked, null, 'a zero from emptyTotals is not an observed total');
  assert.ok(capped.task_projection.attribution.reasons.includes('rollup_truncated'), JSON.stringify(capped.task_projection.attribution.reasons));
  assert.ok(capped.task_projection.attribution.reasons.includes('metrics_unavailable'), JSON.stringify(capped.task_projection.attribution.reasons));
  assert.equal(capped.task_projection.attribution.complete, false);
  const cappedTask = capped.task_projection.tasks[0];
  assert.ok(cappedTask.missing_metrics.includes('calls'), 'the aggregate inherits the member gap');
  assert.equal(cappedTask.totals.calls, 0);

  // Missing session totals are unknown, not zero: the same row is marked unavailable and the reason is
  // explicit rather than an invented observed total.
  const unknown = project({ totals: null });
  assert.ok(unknown.task_projection.turns[0].missing_metrics.includes('calls'));
  assert.ok(unknown.task_projection.attribution.reasons.includes('session_totals_unavailable'), JSON.stringify(unknown.task_projection.attribution.reasons));
  assert.equal(unknown.task_projection.attribution.session_calls, null);
});

S.test('the known cost subtotal only reports what pricing evidence supports', () => {
  const core = ptmpDir.canonicalCore([{ id: 'human-one', text: 'first', digest: 'uuid-one' }]);
  const store = ptmpDir.openLedger('usage-ledger-known-cost-');
  const prompts = [{ session_id: 'claude', prompt_id: 'p-one', kind: 'human', aliases: ['uuid-one'] }];
  const base = { calls: 1, input: 10, output: 2, output_lower_bound: 0, cache_read: 0, cache_write_5m: 0, cache_write_1h: 0,
    reasoning: 0, cost_micros: 0, unpriced_calls: 0 };
  const attributionsOf = (ledger) => S.taskRead.readTaskProjection(core, store.db, 'ctm', S.taskScope, ledger).task_projection.attribution;

  // A priced zero-rate call is a KNOWN zero: a priced call did contribute, it just cost nothing.
  const zeroRate = attributionsOf({ revision: 1, totals: base, prompts,
    rollup: [ptmpDir.rollupRow({ prompt_id: 'p-one', calls: 1, input: 10, output: 2, cost_micros: 0, unpriced_calls: 0 })] });
  assert.equal(zeroRate.known_cost_micros, 0);
  assert.equal(zeroRate.unpriced_calls, 0);
  assert.equal(zeroRate.complete, true, JSON.stringify(zeroRate.reasons));

  // A MIXED projection keeps the real known subtotal beside its unpriced count instead of dropping
  // either half.
  const mixed = attributionsOf({ revision: 1, prompts,
    totals: { ...base, calls: 3, input: 30, output: 6, cost_micros: 500, unpriced_calls: 2 },
    rollup: [ptmpDir.rollupRow({ prompt_id: 'p-one', calls: 1, input: 10, output: 2, cost_micros: 500, unpriced_calls: 0 }),
      ptmpDir.rollupRow({ prompt_id: 'p-one', calls: 2, input: 20, output: 4, cost_micros: null, unpriced_calls: 2 })] });
  assert.equal(mixed.known_cost_micros, 500, 'the priced part is preserved');
  assert.equal(mixed.unpriced_calls, 2, 'the unpriced count stays visible beside it');
  assert.equal(mixed.metrics.calls.omitted, 0);

  // ALL-UNPRICED nonempty usage has no known subtotal at all: an empty side must not manufacture a
  // zero next to it (this is the case the previous empty-side default got wrong).
  const allUnpriced = attributionsOf({ revision: 1, prompts,
    totals: { ...base, calls: 1, input: 10, output: 2, cost_micros: null, unpriced_calls: 1 },
    rollup: [ptmpDir.rollupRow({ prompt_id: 'p-one', calls: 1, input: 10, output: 2, cost_micros: null, unpriced_calls: 1 })] });
  assert.equal(allUnpriced.known_cost_micros, null);
  assert.equal(allUnpriced.unpriced_calls, 1);
  assert.equal(allUnpriced.metrics.cost_micros.linked, null);

  // An unlinked side that IS priced keeps its own contribution even while the linked side is unpriced.
  const mixedSides = attributionsOf({ revision: 1, prompts,
    totals: { ...base, calls: 2, input: 10, output: 2, cost_micros: 250, unpriced_calls: 1 },
    rollup: [ptmpDir.rollupRow({ prompt_id: 'p-one', calls: 1, input: 0, output: 0, cost_micros: null, unpriced_calls: 1 }),
      ptmpDir.rollupRow({ prompt_id: '', calls: 1, input: 10, output: 2, cost_micros: 250, unpriced_calls: 0 })] });
  assert.equal(mixedSides.known_cost_micros, 250, 'the known side is kept while the other side is unknown');
  assert.equal(mixedSides.unpriced_calls, 1);
});

S.test('a bucket with one measured contributor and one gap keeps the measured part', () => {
  const core = ptmpDir.canonicalCore([{ id: 'human-one', text: 'first', digest: 'uuid-one' }]);
  const store = ptmpDir.openLedger('usage-ledger-mixed-bucket-');
  // Three rows: two on the same human prompt, one of which never reported `output`, plus one that
  // cannot be linked to any prompt. Call counts and input are fully measured everywhere, so they must
  // stay exact while `output` becomes a bounded subtotal -- a gap in ONE bucket never hides a
  // measured contribution in another, and never turns into a certified zero.
  const measuredRow = ptmpDir.rollupRow({ prompt_id: 'p-one', calls: 1, input: 10, output: 100, cost_micros: 500 });
  const gapRow = ptmpDir.rollupRow({ prompt_id: 'p-one', calls: 1, input: 20, cost_micros: 300 });
  delete gapRow.output;
  const unlinkedGap = ptmpDir.rollupRow({ prompt_id: '', calls: 1, input: 5, cost_micros: 100 });
  delete unlinkedGap.output;
  const ledger = {
    revision: 1,
    totals: { calls: 3, input: 35, output: 100, output_lower_bound: 0, cache_read: 0, cache_write_5m: 0, cache_write_1h: 0,
      reasoning: 0, cost_micros: 900, unpriced_calls: 0 },
    prompts: [{ session_id: 'claude', prompt_id: 'p-one', kind: 'human', aliases: ['uuid-one'] }],
    rollup: [measuredRow, gapRow, unlinkedGap],
  };
  const result = S.taskRead.readTaskProjection(core, store.db, 'ctm', S.taskScope, ledger);
  const turn = result.task_projection.turns[0];
  const task = result.task_projection.tasks[0];
  const a = result.task_projection.attribution;

  // The prompt row: measured evidence for output (100) AND a missing contributor -> lower bound.
  assert.deepEqual(turn.missing_metrics, ['output']);
  assert.ok(turn.measured_metrics.includes('output'), JSON.stringify(turn.measured_metrics));
  assert.equal(turn.totals.output, 100, 'the measured part is retained, not discarded');
  assert.equal(turn.totals.calls, 2, 'calls stay exact: nothing was missing for them');
  assert.equal(turn.totals.input, 30, 'input stays exact: nothing was missing for it');
  // The task aggregate propagates BOTH sides.
  assert.deepEqual(task.missing_metrics, ['output']);
  assert.ok(task.measured_metrics.includes('output'));
  // The unlinked bucket keeps its own evidence: nothing in it measured output at all.
  const bucket = result.task_projection.unlinked.find((u) => u.reason === 'prompt_not_linked');
  assert.deepEqual(bucket.missing_metrics, ['output']);
  assert.equal(bucket.measured_metrics.includes('output'), false, 'no contributor measured output here');
  assert.equal(bucket.totals.calls, 1);
  assert.equal(bucket.totals.cost_micros, 100);

  // Accounting: the partial side keeps its known part, and the exact buckets stay certified.
  assert.equal(a.metrics.output.linked, null, 'a partly measured side is not an observed total');
  assert.equal(a.projected_known.linked.output, 100);
  assert.deepEqual(a.projected_partial.linked, ['output']);
  assert.equal(a.projected_known.unlinked.output, null, 'no measured contribution, so nothing known');
  assert.equal(a.metrics.calls.linked, 2);
  assert.equal(a.metrics.input.linked, 30);
  assert.equal(a.known_cost_micros, 900, 'both sides contributed priced cost evidence');
  assert.ok(!a.reasons.includes('call_shortfall'), JSON.stringify(a.reasons));
});

S.test('only a proven complete scope certifies an empty row, and only finite numbers are evidence', () => {
  const core = ptmpDir.canonicalCore([{ id: 'human-one', text: 'first', digest: 'uuid-one' }]);
  const store = ptmpDir.openLedger('usage-ledger-authoritative-');
  const prompts = [{ session_id: 'claude', prompt_id: 'p-one', kind: 'human', aliases: ['uuid-one'] }];
  const project = (over) => S.taskRead.readTaskProjection(core, store.db, 'ctm', S.taskScope, { revision: 1, prompts, rollup: [], ...over });
  const zero = { calls: 0, input: 0, output: 0, output_lower_bound: 0, cache_read: 0, cache_write_5m: 0, cache_write_1h: 0,
    reasoning: 0, cost_micros: 0, unpriced_calls: 0 };

  // A genuinely complete empty scope: every bucket is a certified measured zero.
  const proven = project({ totals: zero }).task_projection;
  assert.equal(proven.turns[0].missing_metrics, undefined);
  assert.equal(proven.turns[0].measured_metrics.includes('calls'), true, 'a certified zero IS evidence');
  assert.equal(proven.attribution.known_cost_micros, 0);
  assert.equal(proven.attribution.complete, true, JSON.stringify(proven.attribution.reasons));

  // An EMPTY object is not an authoritative total: nothing is certified, so nothing is claimed free.
  for (const [label, totals] of [['{}', {}], ['{calls:null}', { calls: null }]]) {
    const attribution = project({ totals }).task_projection;
    assert.equal(attribution.attribution.session_calls, null, label);
    assert.ok(attribution.turns[0].missing_metrics.includes('calls'), label);
    assert.equal(attribution.turns[0].measured_metrics, undefined, `${label}: no measured evidence may be invented`);
    assert.equal(attribution.attribution.known_cost_micros, null, `${label}: no known cost may be certified`);
    assert.equal(attribution.attribution.complete, false, label);
  }

  // calls:0 with an unknown cost total still certifies the CALL zero and nothing else, and the known
  // cost claim is withdrawn rather than inferred from calls alone.
  const callsOnly = project({ totals: { calls: 0, cost_micros: null } }).task_projection;
  assert.deepEqual(callsOnly.turns[0].measured_metrics, ['calls']);
  assert.ok(callsOnly.turns[0].missing_metrics.includes('cost_micros'));
  assert.equal(callsOnly.attribution.session_calls, 0);
  assert.equal(callsOnly.attribution.known_cost_micros, null);

  // A nominal call/cost zero cannot certify a free scope when another accounting bucket is unknown.
  for (const totals of [{ calls: 0, cost_micros: 0 }, { ...zero, input: null },
    { ...zero, calls: '0' }, { ...zero, calls: false }, { ...zero, cost_micros: '' }]) {
    const incomplete = project({ totals }).task_projection.attribution;
    assert.equal(incomplete.known_cost_micros, null, `no complete empty proof: ${JSON.stringify(totals)}`);
    assert.equal(incomplete.complete, false);
  }

  // A CAP (capped rollup or truncated SCOPE) withdraws every certification even with full totals.
  const cappedRollup = project({ rollup_truncated: true }).task_projection;
  const cappedScope = S.taskRead.readTaskProjection(core, store.db, 'ctm', { ...S.taskScope, scope_truncated: true },
    { revision: 1, totals: zero, prompts, rollup: [] }).task_projection;
  for (const [label, capped] of [['rollup_truncated', cappedRollup], ['scope_truncated', cappedScope]]) {
    assert.equal(capped.turns[0].measured_metrics, undefined, label);
    assert.equal(capped.turns[0].missing_metrics.includes('calls'), true, label);
    assert.equal(capped.attribution.known_cost_micros, null, label);
    assert.equal(capped.attribution.complete, false, label);
  }

  // Booleans, numeric strings and empty strings are NOT measurements: the bucket stays a gap, and the
  // numeric buckets the row DID report stay measured.
  const hostile = ptmpDir.rollupRow({ prompt_id: 'p-one', calls: 1, cost_micros: 100 });
  hostile.input = '20'; hostile.output = true; hostile.cache_read = '';
  const hostileTurn = S.taskRead.readTaskProjection(core, store.db, 'ctm', S.taskScope, { revision: 1,
    totals: { ...zero, calls: 1, input: 20, output: 1, cost_micros: 100 }, prompts, rollup: [hostile] }).task_projection.turns[0];
  for (const key of ['input', 'output', 'cache_read']) {
    assert.ok(hostileTurn.missing_metrics.includes(key), `${key} was never reported as a number`);
    assert.equal(hostileTurn.measured_metrics.includes(key), false, `${key} must not be coerced into evidence`);
  }
  assert.ok(hostileTurn.measured_metrics.includes('calls'));
  assert.ok(hostileTurn.measured_metrics.includes('cost_micros'));
});

// ---------------------------------------------------------------------------
// A LAUNCH ATTEMPT recovers a delegation edge the lead's transcript never
// recorded as ACCEPTED. Two observed cases: a Codex exec held past its proxy deadline, and a Claude
// `memda_resume_worker` held past the proxy deadline. The worker STARTED in both; only the
// result was lost, so the launch RECORD (core-db state) and the ATTEMPT the parser wrote at
// the CALL are the evidence, and neither is the result text.
// ---------------------------------------------------------------------------

// The proxy's own ceiling (packages/agent/bin/memda-mcp-stdio.js:37, MAX_PROXY_TIMEOUT_MS): the longest a
// launch call can be held open, so a launch record can never predate its call by more than this. The
// value is asserted literally here because it is the window the read side compares in.

S.LAUNCH_AT_MS = Date.parse('2026-10-20T12:05:00.000Z');

S.test('a launch attempt is resolved by the lead\'s own call id, even when the argument key differs', () => {
  const { result, ledger, rollupBefore } = ptmpDir.attemptProjection({
    attempts: [{ call_id: 'toolu_lost', prompt_id: 'p-a', arg_key: '/r/OTHER-brief.md', ts: S.LAUNCH_AT_MS }],
    launch: { caller_tool_use_id: 'toolu_lost' },
  });
  assert.equal(S.turnByCanonicalId(result, 'A').totals.calls, 5, 'the launch the result never confirmed is still attributed');
  assert.deepEqual(result.task_projection.unlinked, []);
  ptmpDir.assertConserved(result, ledger, rollupBefore);
});

S.test('a legacy launch is recovered by argument key, and ONLY inside the proxy deadline window', () => {
  // Exactly at the window edge: a call held open for the full deadline is still the same launch.
  const edge = ptmpDir.attemptProjection({
    attempts: [{ call_id: 'toolu_edge', prompt_id: 'p-a', arg_key: '/r/brief.md', ts: S.LAUNCH_AT_MS - PROXY_DEADLINE_MS }],
  });
  assert.equal(S.turnByCanonicalId(edge.result, 'A').totals.calls, 5);
  ptmpDir.assertConserved(edge.result, edge.ledger, edge.rollupBefore);

  // One millisecond earlier than the proxy can hold a call open: NOT this launch.
  const early = ptmpDir.attemptProjection({
    attempts: [{ call_id: 'toolu_early', prompt_id: 'p-a', arg_key: '/r/brief.md', ts: S.LAUNCH_AT_MS - PROXY_DEADLINE_MS - 1 }],
  });
  assert.equal(S.unlinkedCalls(early.result, 'delegation_edge_missing'), 5, 'outside the window stays missing');
  assert.equal(S.turnByCanonicalId(early.result, 'A').totals.calls, 0);
  ptmpDir.assertConserved(early.result, early.ledger, early.rollupBefore);

  // A call made AFTER the launch record was written is not the launch either (the record follows the
  // call, never the other way round).
  const late = ptmpDir.attemptProjection({
    attempts: [{ call_id: 'toolu_late', prompt_id: 'p-a', arg_key: '/r/brief.md', ts: S.LAUNCH_AT_MS + 1 }],
  });
  assert.equal(S.unlinkedCalls(late.result, 'delegation_edge_missing'), 5);

  // TWO candidates in the window: genuinely ambiguous, and never resolved by picking one.
  const ambiguous = ptmpDir.attemptProjection({
    attempts: [
      { call_id: 'toolu_a', prompt_id: 'p-a', arg_key: '/r/brief.md', ts: S.LAUNCH_AT_MS - 1000 },
      { call_id: 'toolu_b', prompt_id: 'p-b', arg_key: '/r/brief.md', ts: S.LAUNCH_AT_MS - 2000 },
    ],
    prompts: [S.DELEGATION_PROMPT_A, S.DELEGATION_PROMPT_B],
  });
  assert.equal(S.unlinkedCalls(ambiguous.result, 'delegation_edge_ambiguous'), 5);
  assert.equal(S.turnByCanonicalId(ambiguous.result, 'A').totals.calls, 0);
  ptmpDir.assertConserved(ambiguous.result, ambiguous.ledger, ambiguous.rollupBefore);

  // A launch record with NO argument key has nothing to match on: two absences must never compare
  // equal, so the row stays missing rather than being charged to a guessed prompt.
  const noKey = ptmpDir.attemptProjection({
    attempts: [{ call_id: 'toolu_any', prompt_id: 'p-a', arg_key: null, ts: S.LAUNCH_AT_MS }],
    launch: { arg_key: null },
  });
  assert.equal(S.unlinkedCalls(noKey.result, 'delegation_edge_missing'), 5);
});

S.test('a resumed generation is recovered by its own argument key while generation 1 keeps its accepted edge', () => {
  const core = ptmpDir.canonicalCore([
    { id: 'A', text: 'launch worker', digest: 'uuid-a' },
    { id: 'B', text: 'resume worker', digest: 'uuid-b' },
  ]);
  const store = ptmpDir.openLedger('usage-ledger-attempt-resume-');
  const gen2At = S.LAUNCH_AT_MS + 3_600_000;
  // Generation 1 was ACCEPTED: the normal edge exists and owns the first generation's calls.
  ptmpDir.insertEdges(store, [{ prompt_id: 'p-a', worker_ctm_session_id: 'W', generation: 1, ts: S.LAUNCH_AT_MS }]);
  // Generation 2 was resumed at the deadline: only the attempt survives. A resume names its WORKER,
  // so the argument key is the worker id -- and a decoy delegate attempt with that same key must not
  // be able to claim a resume's generation.
  ptmpDir.insertAttempts(store, [
    { call_id: 'toolu_resume', prompt_id: 'p-b', tool: 'resume', arg_key: 'w', ts: gen2At - 60_000 },
    { call_id: 'toolu_decoy', prompt_id: 'p-b', tool: 'delegate', arg_key: 'w', ts: gen2At - 60_000 },
  ], { fileId: 2 });
  const scope = ptmpDir.launchScope([{ session_id: 'wsess', ctm_session_id: 'W', generation: 2, generation_ends_ms: [S.LAUNCH_AT_MS + 1_800_000],
    launches: [
      { generation: 1, at_ms: S.LAUNCH_AT_MS, caller_tool_use_id: null, arg_key: '/r/brief.md' },
      { generation: 2, at_ms: gen2At, caller_tool_use_id: null, arg_key: 'w' },
    ] }]);
  const rollup = [
    ptmpDir.rollupRow({ session_id: 'wsess', prompt_id: 'w-gen1', model: 'deepseek', calls: 3, input: 30, cost_micros: 30, first_ts: 500, last_ts: 500 }),
    ptmpDir.rollupRow({ session_id: 'wsess', prompt_id: 'w-gen2', model: 'deepseek', calls: 2, input: 20, cost_micros: 20, first_ts: gen2At + 1000, last_ts: gen2At + 1000 }),
  ];
  const ledger = { revision: 1, totals: ptmpDir.sessionTotalsOf(rollup), prompts: [S.DELEGATION_PROMPT_A, S.DELEGATION_PROMPT_B], rollup };
  const before = JSON.stringify(rollup);
  const result = S.taskRead.readTaskProjection(core, store.db, 'ctm', scope, ledger);
  assert.equal(S.turnByCanonicalId(result, 'A').totals.calls, 3, 'generation 1 stays on the launch that was accepted');
  assert.equal(S.turnByCanonicalId(result, 'B').totals.calls, 2, 'generation 2 lands on the resume the transcript never recorded');
  assert.deepEqual(result.task_projection.unlinked, []);
  ptmpDir.assertConserved(result, ledger, before);
});

S.test('an ACCEPTED edge is never augmented by an attempt, and a recovered launch still conserves', () => {
  const core = ptmpDir.canonicalCore([
    { id: 'A', text: 'launch worker', digest: 'uuid-a' },
    { id: 'B', text: 'other human', digest: 'uuid-b' },
  ]);
  const store = ptmpDir.openLedger('usage-ledger-attempt-outranks-');
  // The transcript PROVED the launch under p-a (its result was accepted). The launch record points at
  // a DIFFERENT call id, and an attempt for it exists -- adding it would make a proven launch look
  // ambiguous, so the accepted edge alone decides.
  ptmpDir.insertEdges(store, [{ prompt_id: 'p-a', call_id: 'toolu_ok', worker_ctm_session_id: 'W', generation: 1, ts: S.LAUNCH_AT_MS }]);
  ptmpDir.insertAttempts(store, [{ call_id: 'toolu_lost', prompt_id: 'p-b', arg_key: '/r/brief.md', ts: S.LAUNCH_AT_MS }], { fileId: 2 });
  const scope = ptmpDir.launchScope([{ session_id: 'wsess', ctm_session_id: 'W', generation: 1,
    launches: [{ generation: 1, at_ms: S.LAUNCH_AT_MS, caller_tool_use_id: 'toolu_lost', arg_key: '/r/brief.md' }] }]);
  const rollup = [ptmpDir.rollupRow({ session_id: 'wsess', prompt_id: 'w-gen1', model: 'deepseek', calls: 5, input: 50, cost_micros: 50, first_ts: 500, last_ts: 500 })];
  const ledger = { revision: 1, totals: ptmpDir.sessionTotalsOf(rollup), prompts: [S.DELEGATION_PROMPT_A, S.DELEGATION_PROMPT_B], rollup };
  const before = JSON.stringify(rollup);
  const result = S.taskRead.readTaskProjection(core, store.db, 'ctm', scope, ledger);
  assert.equal(S.turnByCanonicalId(result, 'A').totals.calls, 5);
  assert.equal(S.turnByCanonicalId(result, 'B').totals.calls, 0, 'the recovered candidate never re-points a proven launch');
  assert.deepEqual(result.task_projection.unlinked, []);
  ptmpDir.assertConserved(result, ledger, before);
});