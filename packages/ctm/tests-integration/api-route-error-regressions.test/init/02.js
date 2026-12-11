'use strict';
const S = require('../state');
const presponseCapture = require('../parts/01-response-capture');
const assert = require('node:assert/strict');



// The runtime PRICING frame is additive, sanitized, and never claims a stopped worker's last
// observation as live state. `available` means exactly "a running worker reported a pricer version".
S.test('GET /api/sessions/:id/usage exposes a sanitized pricing_status from the runtime frame alone', async () => {
  const readStatus = async (ledger) => {
    presponseCapture.ledgerFixture({ ledger });
    const res = presponseCapture.responseCapture();
    try {
      await S.usageApi.handleLedgerSessionUsage({ method: 'GET' }, res, new URL('http://localhost/api/sessions/s-1/usage'), { id: 's-1' });
      assert.equal(res.status, 200, res.body);
      return JSON.parse(res.body);
    } finally { S.usageApi.configure({}); }
  };

  // A running worker with a version and an armed reprice pass.
  const running = await readStatus({ status: () => ({ running: true, lastStatus: { pricing: { version: 'v9:2026-10-16.1_a-b', repricing: true, repricedTotal: 12 } } }) });
  assert.deepEqual(running.pricing_status, { version: 'v9:2026-10-16.1_a-b', repricing: true, repriced_total: 12, available: true });
  // Additive: the rest of the ledger projection is untouched.
  assert.equal(running.schema_version, 3);
  assert.equal(running.totals.calls, 7);
  assert.equal(running.coverage.files_total, 2);

  // Cold: no frame at all.
  const cold = await readStatus({ status: () => ({ running: true }) });
  assert.deepEqual(cold.pricing_status, { version: null, repricing: false, repriced_total: null, available: false });
  const noLedger = await readStatus(null);
  assert.deepEqual(noLedger.pricing_status, { version: null, repricing: false, repriced_total: null, available: false });

  // A STOPPED worker's cached frame is stale evidence: no version, no repricing claim, no count.
  const stopped = await readStatus({ status: () => ({ running: false, lastStatus: { pricing: { version: 'v9', repricing: true, repricedTotal: 12 } } }) });
  assert.deepEqual(stopped.pricing_status, { version: null, repricing: false, repriced_total: null, available: false });

  // Settled with a version but nothing repriced, and an unpriced count that stays visible.
  const settled = await readStatus({ status: () => ({ running: true, lastStatus: { pricing: { version: 'v9', repricing: false, repricedTotal: 0 } } }) });
  assert.deepEqual(settled.pricing_status, { version: 'v9', repricing: false, repriced_total: 0, available: true });

  // Hostile/invalid values are dropped rather than republished: a version outside the opaque shape,
  // and a count that is not a non-negative safe integer.
  const hostile = await readStatus({ status: () => ({ running: true, lastStatus: { pricing: { version: '<script>alert(1)</script>', repricing: 1, repricedTotal: -3 } } }) });
  assert.deepEqual(hostile.pricing_status, { version: null, repricing: false, repriced_total: null, available: false });
  assert.ok(!JSON.parse(JSON.stringify(hostile)).pricing_status.version);
  const oversized = await readStatus({ status: () => ({ running: true, lastStatus: { pricing: { version: 'v'.repeat(81), repricing: true, repricedTotal: 1e40 } } }) });
  assert.deepEqual(oversized.pricing_status, { version: null, repricing: true, repriced_total: null, available: false });
  // A NaN/undefined count is unknown, never a fabricated zero.
  const missingCount = await readStatus({ status: () => ({ running: true, lastStatus: { pricing: { version: 'v9', repricing: false } } }) });
  assert.deepEqual(missingCount.pricing_status, { version: 'v9', repricing: false, repriced_total: null, available: true });
  // Only a real non-negative safe integer is a count. `'0'`, `false`, `''`, `[]`, `null`, a fraction
  // and a bigint-shaped string are UNAVAILABLE: coercing any of them would publish a measured zero the
  // frame never reported.
  for (const malformed of ['0', false, '', [], null, undefined, 1.5, '12', -0.5]) {
    const frame = await readStatus({ status: () => ({ running: true, lastStatus: { pricing: { version: 'v9', repricing: false, repricedTotal: malformed } } }) });
    assert.deepEqual(frame.pricing_status, { version: 'v9', repricing: false, repriced_total: null, available: true }, `repricedTotal ${JSON.stringify(malformed)} must stay unavailable`);
  }
  // Zero itself IS a count.
  const zeroCount = await readStatus({ status: () => ({ running: true, lastStatus: { pricing: { version: 'v9', repricing: false, repricedTotal: 0 } } }) });
  assert.deepEqual(zeroCount.pricing_status, { version: 'v9', repricing: false, repriced_total: 0, available: true });
});

S.test('GET /api/sessions/:id/usage validates the grouping mode and never dispatches a catalog sweep', async () => {
  const fixture = presponseCapture.ledgerFixture({ ledger: { status: () => null } });
  try {
    const accepted = presponseCapture.responseCapture();
    await S.usageApi.handleLedgerSessionUsage({ method: 'GET' }, accepted, new URL('http://localhost/api/sessions/s-1/usage?grouping=jev'), { id: 's-1' });
    assert.equal(accepted.status, 200, accepted.body);
    assert.deepEqual(JSON.parse(accepted.body).task_grouping, { mode: 'jev', status: 'unavailable', projection_status: 'pending', configured: null, route: null, provider_id: null, model_id: null, policy: null, error_code: 'OWNER_UNAVAILABLE', pending: 0, ready: 0, persistence_pending: false });
    // The grouping mode is NOT yet a pool input (the projection lands later).
    assert.deepEqual(fixture.calls[0].payload, { dbPath: '/internal/usage.db', ctmSessionId: 's-1', grouping: 'jev' });

    // An unsupported mode is the caller's 400 -- never silently ignored, and never a pool call.
    const before = fixture.calls.length;
    for (const query of ['?grouping=rules', '?grouping=JEV', '?grouping=groups']) {
      const res = presponseCapture.responseCapture();
      await S.usageApi.handleLedgerSessionUsage({ method: 'GET' }, res, new URL(`http://localhost/api/sessions/s-1/usage${query}`), { id: 's-1' });
      assert.equal(res.status, 400, `${query} is invalid: ${res.body}`);
      assert.equal(JSON.parse(res.body).code, 'invalid_usage_query');
    }
    assert.equal(fixture.calls.length, before, 'an invalid grouping never reaches the pool');
    assert.equal(fixture.reports.length, 0, 'a caller error is never reported as a server fault');

    // The session usage read NEVER runs the whole-catalog sweep: the catalog is the runtime's
    // own discovery lane, not something a page read fans out into.
    assert.ok(!fixture.calls.some((entry) => entry.op === 'readUsageLedgerSources'));
  } finally { S.usageApi.configure({}); }
});

S.test('GET /api/sessions/:id/usage/calls pages raw calls in one pool op, validating every cursor param', async () => {
  const fixture = presponseCapture.ledgerFixture({ ledger: { status: () => null } });
  const invoke = async (query) => {
    const res = presponseCapture.responseCapture();
    await S.usageApi.handleLedgerSessionCalls({ method: 'GET' }, res, new URL(`http://localhost/api/sessions/s-1/usage/calls${query}`), { id: 's-1' });
    return res;
  };
  try {
    const page = await invoke('?limit=25&before_ts=99&before_key=k9');
    assert.equal(page.status, 200, page.body);
    assert.deepEqual(JSON.parse(page.body), { calls: [{ call_key: 'k1', session_id: 'prov-1', ts: 5, input: 3, output: 1 }], next: { before_ts: 5, before_key: 'k1' }, revision: null, scope_fingerprint: null });
    // ONE pool op: the worker resolves the scope itself, so a page never reads the rollup.
    assert.deepEqual(fixture.calls.map((entry) => entry.op), ['readUsageLedgerCalls']);
    assert.deepEqual(fixture.calls[0].payload, { dbPath: '/internal/usage.db', ctmSessionId: 's-1', beforeTs: 99, beforeKey: 'k9', limit: 25 });

    // Param validation: each of these is the caller's 400, never a pool call.
    const before = fixture.calls.length;
    assert.equal((await invoke('?before_ts=notanumber')).status, 400);
    assert.equal((await invoke('?before_ts=-1')).status, 400);
    assert.equal((await invoke('?before_ts=1e3')).status, 400);
    assert.equal((await invoke('?before_key=has%20space')).status, 400);
    assert.equal((await invoke('?limit=0')).status, 400);
    assert.equal((await invoke('?limit=501')).status, 400);
    assert.equal((await invoke('?limit=abc')).status, 400);
    assert.equal(fixture.calls.length, before, 'invalid cursors fail before reaching the pool');
    assert.equal(fixture.reports.length, 0, 'a caller error is never reported as a server fault');
  } finally { S.usageApi.configure({}); }
});

S.test('a missing ledger answers 503 usage_ledger_unavailable; a bad session id is a 400', async () => {
  const fixture = presponseCapture.ledgerFixture({ ledger: { status: () => null } });
  try {
    fixture.setMode('missing');
    const missing = presponseCapture.responseCapture();
    await S.usageApi.handleLedgerSessionUsage({ method: 'GET' }, missing, new URL('http://localhost/api/sessions/s-1/usage'), { id: 's-1' });
    assert.equal(missing.status, 503);
    assert.deepEqual(JSON.parse(missing.body), { code: 'usage_ledger_unavailable', reason: 'ledger_missing' });
    assert.equal(fixture.reports.length, 0, 'a cold ledger is a normal state, not a reportable error');

    fixture.setMode('ok');
    const bad = presponseCapture.responseCapture();
    await S.usageApi.handleLedgerSessionUsage({ method: 'GET' }, bad, new URL('http://localhost/api/sessions/bad%20id/usage'), { id: 'bad id' });
    assert.equal(bad.status, 400);
    assert.equal(JSON.parse(bad.body).code, 'invalid_usage_query');

    const empty = presponseCapture.responseCapture();
    await S.usageApi.handleLedgerSessionUsage({ method: 'GET' }, empty, new URL('http://localhost/api/sessions//usage'), { id: '' });
    assert.equal(empty.status, 400);
  } finally { S.usageApi.configure({}); }
});

S.test('a read-pool throw on the session usage read reports once and answers 503 usage_owner_unavailable', async () => {
  const fixture = presponseCapture.ledgerFixture({ ledger: { status: () => null } });
  try {
    fixture.setMode('throw');
    const res = presponseCapture.responseCapture();
    await S.usageApi.handleLedgerSessionUsage({ method: 'GET' }, res, new URL('http://localhost/api/sessions/s-1/usage'), { id: 's-1' });
    assert.equal(res.status, 503);
    const body = JSON.parse(res.body);
    assert.equal(body.code, 'usage_owner_unavailable');
    assert.equal(body.error_code, 'ETIMEDOUT');
    assert.equal(fixture.reports.length, 1);
    assert.equal(fixture.reports[0].name, 'usage-ledger-session');
    assert.equal(fixture.reports[0].error.code, 'ETIMEDOUT');
  } finally { S.usageApi.configure({}); }
});

S.test('POST /api/usage/backfill asks the running ledger client and coalesces a duplicate', async () => {
  const requests = [];
  const fixture = presponseCapture.ledgerFixture({ ledger: { requestBackfill: (reason) => requests.push(reason) } });
  try {
    const res = presponseCapture.responseCapture();
    await S.usageApi.handleUsageBackfill({ method: 'POST', body: { reason: 'manual re-ingest' } }, res);
    assert.equal(res.status, 202);
    assert.deepEqual(JSON.parse(res.body), { requested: true });
    assert.deepEqual(requests, ['manual re-ingest']);

    // No body at all: the default reason is used.
    const bare = presponseCapture.responseCapture();
    await S.usageApi.handleUsageBackfill({ method: 'POST', body: {} }, bare);
    assert.equal(bare.status, 202);
    assert.deepEqual(requests, ['manual re-ingest', 'manual']);

    // Malformed JSON on the wire is the caller's 400 (streamed, so readJsonBody parses).
    const malformed = presponseCapture.responseCapture();
    const malformedReq = S.Readable.from(['{not-json']);
    malformedReq.method = 'POST';
    malformedReq.headers = { 'content-type': 'application/json' };
    await S.usageApi.handleUsageBackfill(malformedReq, malformed);
    assert.equal(malformed.status, 400);
    assert.equal(JSON.parse(malformed.body).code, 'invalid_usage_query');
    assert.deepEqual(requests, ['manual re-ingest', 'manual'], 'a rejected body never reaches the ledger');

    // No ledger client: 503, and nothing is reported as a server fault.
    const noLedger = presponseCapture.recordingSink();
    S.setRouteErrorSink(noLedger);
    S.usageApi.configure({ getDbPath: () => '/internal/usage.db', usageLedger: () => null, requestOnActiveReadPool: async () => { throw new Error('unused'); } });
    const unavailable = presponseCapture.responseCapture();
    await S.usageApi.handleUsageBackfill({ method: 'POST', body: {} }, unavailable);
    assert.equal(unavailable.status, 503);
    assert.deepEqual(JSON.parse(unavailable.body), { code: 'usage_ledger_unavailable', error: 'usage ledger is not running' });
  } finally { S.usageApi.configure({}); }
});

S.test('GET /api/usage/health carries the ledger lane snapshot', async () => {
  const ledgerStatus = { running: true, restarts: 1, ticks: 12, lastStatus: { backfill: { status: 'running' }, paused: false, errors: [] }, lastExit: null };
  S.usageApi.configure({
    getDbPath: () => '/internal/usage.db',
    now: () => Date.parse('2026-10-02T00:00:00.000Z'),
    usageLedger: () => ({ status: () => ledgerStatus }),
    requestOnActiveReadPool: async () => ({ available: true, observations: [], has_more: false, revision: 1 }),
    requestJson: async () => ({ status: 200, json: { available: true, observations: [], has_more: false } }),
  });
  try {
    const res = presponseCapture.responseCapture();
    await S.usageApi.handle({ method: 'GET' }, res, new URL('http://localhost/api/usage/health?session_id=s'));
    assert.equal(res.status, 200, res.body);
    const body = JSON.parse(res.body);
    assert.deepEqual(body.ledger, ledgerStatus);

    // A throwing status probe must not fail the page: the ledger reads as absent.
    S.usageApi.configure({ usageLedger: () => ({ status: () => { throw new Error('probe boom'); } }) });
    const degraded = presponseCapture.responseCapture();
    await S.usageApi.handle({ method: 'GET' }, degraded, new URL('http://localhost/api/usage/health?session_id=s'));
    assert.equal(degraded.status, 200);
    assert.equal(JSON.parse(degraded.body).ledger, null);
  } finally { S.usageApi.configure({}); }
});

S.test('task mutation validates route ownership and preserves safe writer CAS errors', async () => {
  const mutations = []; let status = 0;
  S.usageApi.configure({ usageLedger: () => ({ taskOperation: async (op, payload) => {
    mutations.push({op,payload});
    if (status) throw Object.assign(new Error('/Users/' + 'private' + '/credential'), {status,code:status===409?'stale_revision':'unknown_turn'});
    return {accepted:true,changed:true,projection_revision:8};
  } }), reportError: () => {} });
  try {
    const body = {turn_key:'canonical:turn',action:'split',grouping:'heuristics',expected_revision:7};
    const res = presponseCapture.responseCapture(); await S.usageApi.handleTaskMutation({body},res,null,{id:'ctm-root'});
    assert.equal(res.status,200); assert.deepEqual(mutations[0],{op:'mutate',payload:{ctm_session_id:'ctm-root',...body}});
    for (const invalid of [{...body,ctm_session_id:'other'},{...body,expected_revision:-1},{...body,action:'delete'},{...body,turn_key:'x'.repeat(5000)}]) {
      const rejected = presponseCapture.responseCapture(); await S.usageApi.handleTaskMutation({body:invalid},rejected,null,{id:'ctm-root'}); assert.equal(rejected.status,400);
    }
    status=409; const conflict=presponseCapture.responseCapture(); await S.usageApi.handleTaskMutation({body},conflict,null,{id:'ctm-root'}); assert.equal(conflict.status,409); assert.ok(!conflict.body.includes('/Users/'));
    status=404; const missing=presponseCapture.responseCapture(); await S.usageApi.handleTaskMutation({body},missing,null,{id:'ctm-root'}); assert.equal(missing.status,404);
  } finally { S.usageApi.configure(); }
});

S.test('prompt API validates complete exclusive identity and reports bounded pool detail', async () => {
  const reads=[];
  S.usageApi.configure({getDbPath:()=>'/internal/core.db',requestOnActiveReadPool:async(op,payload,options)=>{
    reads.push({op,payload,options});return {available:true,text:'<script>"literal"</script>',kind:'human',text_truncated:false,identity_basis:'canonical',purged:false};
  },reportError:()=>{}});
  try {
    for (const query of ['?prompt_id=p','?provider_session_id=s','?turn_key=canonical:t&provider_session_id=s&prompt_id=p','']) {
      const res=presponseCapture.responseCapture();await S.usageApi.handlePromptDetail({},res,new URL(`http://localhost/api/sessions/root/usage/prompt${query}`),{id:'root'});assert.equal(res.status,400);
    }
    const res=presponseCapture.responseCapture();await S.usageApi.handlePromptDetail({},res,new URL('http://localhost/api/sessions/root/usage/prompt?turn_key=canonical:t'),{id:'root'});
    assert.equal(res.status,200);assert.equal(JSON.parse(res.body).text,'<script>"literal"</script>');assert.equal(reads[0].op,'readUsageLedgerPrompt');assert.equal(reads[0].payload.ctmSessionId,'root');
    assert.equal(reads[0].options.requestClass,'interactive');
    S.usageApi.configure({requestOnActiveReadPool:async()=>{throw Object.assign(new Error('/private/path'),{code:'PROMPT_NOT_FOUND'});},getDbPath:()=>'/internal/core.db',reportError:()=>{}});
    const missing=presponseCapture.responseCapture();await S.usageApi.handlePromptDetail({},missing,new URL('http://localhost/x?turn_key=canonical:t'),{id:'root'});assert.equal(missing.status,404);assert.ok(!missing.body.includes('/private/'));
  } finally {S.usageApi.configure();}
});

S.test('overview forwards safe Tasks and discovery but never internal snapshot; queue failures stay pending', async () => {
  const snapshots=[];const sources=[];const reports=[];
  const projection={turns:[],tasks:[],pending_count:0,persistence_pending:false,canonical_available:false};
  S.usageApi.configure({getDbPath:()=>'/internal/core.db',reportError:(name)=>reports.push(name),usageLedger:()=>({
    requestSources:(hints)=>sources.push(hints),requestTaskSnapshot:(snapshot)=>{snapshots.push(snapshot);throw new Error('queue full /Users/example-owner');},
    taskGroupingStatus:async()=>({status:'unconfigured',configured:false,route:null,provider_id:null,model_id:null,policy:null,pending:0,ready:0}),
    status:()=>({running:true,catalog:{lastSweep:100,lastPageAt:120,backlog:3,pending:true,lookup:false,failure:null},lastStatus:{paused:false,live:{backlog:5,errors:[{message:'EACCES: /Users/example-owner'}]},errors:[{message:'EACCES: /Users/example-owner'}]}}),
  }),requestOnActiveReadPool:async(_op,payload)=>{
    assert.equal(payload.grouping,'jev');return{available:true,scope:{},coverage:{},task_projection:projection,task_snapshot:{ctm_session_id:'root',private_path:'/Users/example-owner'},source_hints:[{path:'/Users/' + 'private' + '/source'}]};
  }});
  try{
    const res=presponseCapture.responseCapture();await S.usageApi.handleLedgerSessionUsage({},res,new URL('http://localhost/api/sessions/root/usage?grouping=jev'),{id:'root'});
    assert.equal(res.status,200);const body=JSON.parse(res.body);assert.deepEqual(body.task_projection,projection);assert.equal(body.task_grouping.status,'unconfigured');assert.equal(body.task_grouping.persistence_pending,true);
    assert.deepEqual([body.task_grouping.provider_id,body.task_grouping.model_id,body.task_grouping.policy],[null,null,null]);
    assert.equal(body.coverage.discovery.backlog,5);assert.equal(body.coverage.discovery.backlog_is_lower_bound,true);assert.equal(body.coverage.discovery.last_catalog_sweep_at,100);assert.equal(body.coverage.discovery.source_errors_count,1);assert.deepEqual(body.coverage.discovery.error_codes,['EACCES']);assert.equal(snapshots.length,1);assert.equal(sources.length,1);assert.ok(!res.body.includes('/Users/'));assert.ok(!Object.hasOwn(body,'task_snapshot'));assert.ok(reports.includes('usage-requestTaskSnapshot'));
    S.usageApi.configure({getDbPath:()=>'/internal/core.db',reportError:()=>{},usageLedger:()=>({taskGroupingStatus:async()=>({status:'unconfigured',configured:false,route:null,provider_id:null,model_id:null,policy:null})}),requestOnActiveReadPool:async()=>({available:true,scope:{},coverage:{},task_projection:projection})});
    const rules=presponseCapture.responseCapture();await S.usageApi.handleLedgerSessionUsage({},rules,new URL('http://localhost/api/sessions/root/usage?grouping=heuristics'),{id:'root'});
    assert.equal(JSON.parse(rules.body).task_grouping.status,'unconfigured');assert.equal(JSON.parse(rules.body).task_grouping.configured,false);assert.equal(JSON.parse(rules.body).task_grouping.projection_status,'ready');
    const status=presponseCapture.responseCapture();await S.usageApi.handleTaskGroupingStatus({},status);assert.equal(status.status,200);assert.equal(JSON.parse(status.body).configured,false);
    // The chosen route reaches task_grouping unchanged, on the session read and on the
    // status route alike; an unvalidated provider_id/model_id/policy is null, never echoed.
    const routedLedger=()=>({taskGroupingStatus:async()=>({status:'pending',configured:true,route:'portkey',provider_id:'portkey-int-x-openrouter',model_id:'~typesafe/jev-latest',policy:'auto'})});
    S.usageApi.configure({getDbPath:()=>'/internal/core.db',reportError:()=>{},usageLedger:routedLedger,requestOnActiveReadPool:async()=>({available:true,scope:{},coverage:{},task_projection:projection})});
    const routed=presponseCapture.responseCapture();await S.usageApi.handleLedgerSessionUsage({},routed,new URL('http://localhost/api/sessions/root/usage?grouping=jev'),{id:'root'});
    const routedGrouping=JSON.parse(routed.body).task_grouping;
    assert.deepEqual([routedGrouping.route,routedGrouping.provider_id,routedGrouping.model_id,routedGrouping.policy],['portkey','portkey-int-x-openrouter','~typesafe/jev-latest','auto']);
    const routedStatus=presponseCapture.responseCapture();await S.usageApi.handleTaskGroupingStatus({},routedStatus);
    assert.deepEqual([JSON.parse(routedStatus.body).provider_id,JSON.parse(routedStatus.body).policy],['portkey-int-x-openrouter','auto']);
    S.usageApi.configure({getDbPath:()=>'/internal/core.db',reportError:()=>{},usageLedger:()=>({taskGroupingStatus:async()=>({status:'ready',configured:true,route:'direct',provider_id:'portkey int x',model_id:'~typesafe/jev latest',policy:'x'})})});
    const rejected=presponseCapture.responseCapture();await S.usageApi.handleTaskGroupingStatus({},rejected);const rejectedBody=JSON.parse(rejected.body);
    assert.deepEqual([rejectedBody.provider_id,rejectedBody.model_id,rejectedBody.policy],[null,null,null]);assert.equal(rejectedBody.route,'direct');
    S.usageApi.configure({getDbPath:()=>'/internal/core.db',reportError:()=>{},usageLedger:()=>({taskGroupingStatus:async()=>{throw Object.assign(new Error('/Users/example-owner'),{code:'OWNER_DOWN'});}})});
    const failed=presponseCapture.responseCapture();await S.usageApi.handleTaskGroupingStatus({},failed);const failedBody=JSON.parse(failed.body);
    assert.equal(failedBody.status,'upstream-error');assert.deepEqual([failedBody.provider_id,failedBody.model_id,failedBody.policy],[null,null,null]);
    assert.ok(!failed.body.includes('/Users/'));
    S.usageApi.configure({usageLedger:()=>null});const absent=presponseCapture.responseCapture();await S.usageApi.handleTaskGroupingStatus({},absent);assert.equal(absent.status,503);
  }finally{S.usageApi.configure();}
});