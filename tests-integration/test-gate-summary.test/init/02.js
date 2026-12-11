'use strict';
const S = require('../state');
const prunSummary = require('../parts/01-run-summary');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const NO_NIGHTLY_RECEIPT = 'tools/nightly-receipt.js is not in this tree (tools-only)';
const RENDER_OWNER_HEAD = '0123456789abcdef0123456789abcdef01234567';



test('the gate summary names the render owner\'s newest nightly receipt', { skip: !S.resolveNightlyPaths && NO_NIGHTLY_RECEIPT }, (t) => {
  const { home, repo } = prunSummary.makeNightlyStoreFixture(t);
  const paths = S.resolveNightlyPaths({ repoRoot: repo, env: { ...process.env, HOME: home } });
  const runId = 'run-nightly-pass-final';
  const finishedAtMs = Date.now() - 5 * 24 * 60 * 60 * 1000;
  S.writeNightlyReceipt({
    paths,
    runId,
    receipt: { schema: 2, runId, verdict: 'FAIL', tier: 'full', failures: [], headOid: RENDER_OWNER_HEAD, startedAtMs: finishedAtMs - 1000, finishedAtMs },
  });

  const out = prunSummary.runSummary(prunSummary.summaryScript(), { HOME: home, ROOT: repo, SCRIPT_ROOT: S.REPO_ROOT });

  assert.ok(out.includes(`[test-gate] render owner: nightly FAIL 5d ago head=0123456789 (receipt ${runId})`), out);
});

test('an empty nightly store still prints the line, as none', { skip: !S.resolveNightlyPaths && NO_NIGHTLY_RECEIPT }, (t) => {
  const { home, repo } = prunSummary.makeNightlyStoreFixture(t);
  const paths = S.resolveNightlyPaths({ repoRoot: repo, env: { ...process.env, HOME: home } });
  assert.ok(paths.root.startsWith(`${home}${path.sep}`), `the store must live under the test HOME: ${paths.root}`);

  const out = prunSummary.runSummary(prunSummary.summaryScript(), { HOME: home, ROOT: repo, SCRIPT_ROOT: S.REPO_ROOT });

  assert.ok(out.includes(`[test-gate] render owner: nightly none (no final receipt under ${paths.root})`), out);
});

test('the render owner line never changes the verdict or the exit status', { skip: !S.resolveNightlyPaths && NO_NIGHTLY_RECEIPT }, (t) => {
  const { home, repo } = prunSummary.makeNightlyStoreFixture(t);
  const paths = S.resolveNightlyPaths({ repoRoot: repo, env: { ...process.env, HOME: home } });
  const runId = 'run-nightly-fail-final';
  const finishedAtMs = Date.now() - 5 * 24 * 60 * 60 * 1000;
  S.writeNightlyReceipt({
    paths,
    runId,
    receipt: { schema: 2, runId, verdict: 'FAIL', tier: 'full', failures: [], headOid: RENDER_OWNER_HEAD, startedAtMs: finishedAtMs - 1000, finishedAtMs },
  });
  const emptyHome = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-gate-owner-nostore-')));
  const withoutReader = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-gate-owner-noreader-')));
  const withoutNode = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-gate-owner-nonode-')));
  const corruptHome = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-gate-owner-corrupt-')));
  t.after(() => {
    for (const dir of [emptyHome, withoutReader, withoutNode, corruptHome]) fs.rmSync(dir, { recursive: true, force: true });
  });
  // A `node` shim that always fails: the summary must survive a missing/broken node.
  fs.writeFileSync(path.join(withoutNode, 'node'), '#!/bin/sh\nexit 127\n');
  fs.chmodSync(path.join(withoutNode, 'node'), 0o755);
  // A store whose pointer exists but cannot be followed: `unknown`, never `none`.
  const corruptPaths = S.resolveNightlyPaths({ repoRoot: repo, env: { ...process.env, HOME: corruptHome } });
  fs.writeFileSync(corruptPaths.lastRunPath, '{not-json', { mode: 0o600 });

  const cases = [
    ['with a nightly FAIL receipt', { HOME: home, ROOT: repo, SCRIPT_ROOT: S.REPO_ROOT }],
    ['with an empty store', { HOME: emptyHome, ROOT: repo, SCRIPT_ROOT: S.REPO_ROOT }],
    ['with no receipt reader on SCRIPT_ROOT', { HOME: home, ROOT: repo, SCRIPT_ROOT: withoutReader }],
    ['with a failing node', { HOME: home, ROOT: repo, SCRIPT_ROOT: S.REPO_ROOT, PATH: `${withoutNode}:${process.env.PATH}` }],
    ['with a corrupt pointer', { HOME: corruptHome, ROOT: repo, SCRIPT_ROOT: S.REPO_ROOT }],
  ];
  const results = cases.map(([label, env]) => {
    const result = prunSummary.runSummaryResult(prunSummary.summaryScript({ status: 1, rc: 1 }), env);
    assert.equal(result.status, 1, `${label}: the summarised verdict must still exit 1\n${result.out}`);
    assert.equal(result.verdict, '[test-gate] VERDICT: FAIL (only-phase)', `${label}: verdict line\n${result.out}`);
    assert.match(result.out, /\[test-gate\] render owner: nightly /, `${label}: the line is always printed\n${result.out}`);
    return { label, result };
  });
  assert.match(results[0].result.out, /render owner: nightly FAIL 5d ago head=0123456789 \(receipt run-nightly-fail-final\)/);
  assert.match(results[1].result.out, /render owner: nightly none \(no final receipt under /);
  assert.match(results[2].result.out, /render owner: nightly unknown \(nightly receipt reader unavailable\)/);
  assert.match(results[3].result.out, /render owner: nightly unknown \(nightly receipt reader unavailable\)/);
  assert.match(results[4].result.out, /render owner: nightly unknown \(nightly receipt pointer or bytes are invalid\)/);

  // Same phases, no receipt anywhere: the verdict line is byte-identical to the
  // three degraded runs above (the line is report-only).
  const reference = prunSummary.runSummaryResult(prunSummary.summaryScript({ status: 1, rc: 1 }), { HOME: emptyHome, ROOT: repo, SCRIPT_ROOT: S.REPO_ROOT });
  assert.equal(reference.status, 1, reference.out);
  assert.equal(reference.verdict, results[0].result.verdict);
  for (const { label, result } of results) assert.equal(result.verdict, reference.verdict, label);
  assert.match(reference.out, /\[test-gate\] render owner: nightly none \(no final receipt under /);
});

// The nightly renderer owns full rendering under CTM_NIGHTLY_RENDER_OWNED=1.
// Full still runs every non-browser tier; only its duplicate Playwright smoke phase is omitted.
test('--full skips every render phase when nightly render ownership is declared', () => {
  const fixtureRoot = prunSummary.makeDagFixture();
  const phasesFile = prunSummary.writeDagPhasesFile(fixtureRoot, {
    ...S.QUICK_STUBS,
    'ctm-full': 'echo MARK_CTMFULL',
    'memda-full': 'echo MARK_MEMDAFULL',
    'ctm-render-smoke': 'echo MARK_CTMRENDERSMOKE',
  });
  const result = prunSummary.runDagGate(fixtureRoot, ['--full', '--phases-file', phasesFile], { CTM_NIGHTLY_RENDER_OWNED: '1' });
  assert.equal(result.status, 0, result.out);
  assert.match(result.out, /MARK_CTMFULL/);
  assert.match(result.out, /MARK_MEMDAFULL/);
  assert.doesNotMatch(result.out, /MARK_CTMRENDERSMOKE|ctm-render-smoke|ctm-render-smoke-image|ctm-render-smoke-curated/);
});

test('normal --full still runs its smoke phase when nightly ownership is absent', () => {
  const fixtureRoot = prunSummary.makeDagFixture();
  const phasesFile = prunSummary.writeDagPhasesFile(fixtureRoot, {
    ...S.QUICK_STUBS,
    'ctm-full': 'echo MARK_CTMFULL',
    'memda-full': 'echo MARK_MEMDAFULL',
    'ctm-render-smoke': 'echo MARK_CTMRENDERSMOKE',
  });
  const result = prunSummary.runDagGate(fixtureRoot, ['--full', '--phases-file', phasesFile]);
  assert.equal(result.status, 0, result.out);
  assert.match(result.out, /MARK_CTMRENDERSMOKE/);
  assert.match(result.out, /\[test-gate\] PASS {2}ctm-render-smoke/);
});

// The render-ownership declaration is the NIGHTLY's, not the fixture's. When this
// test process itself runs inside a nightly-spawned gate -- tools/nightly-gate.sh exports
// CTM_NIGHTLY_RENDER_OWNED=1 into everything under it, the export-layout phase's child test
// process included -- a fixture gate must not inherit it, or its --full smoke phase is
// skipped and the assertion above fails for an environment reason (observed: the
// export-layout phase of a release-mode nightly full gate). Pin the
// ambient knob here and require the fixture gate to run its smoke phase anyway. The write is
// body-scoped and restored in `finally`, never a module-top-level mutation.
test('a nightly-owned ambient env does not leak CTM_NIGHTLY_RENDER_OWNED into a fixture gate', () => {
  const fixtureRoot = prunSummary.makeDagFixture();
  const phasesFile = prunSummary.writeDagPhasesFile(fixtureRoot, {
    ...S.QUICK_STUBS,
    'ctm-full': 'echo MARK_CTMFULL',
    'memda-full': 'echo MARK_MEMDAFULL',
    'ctm-render-smoke': 'echo MARK_CTMRENDERSMOKE',
  });
  const previous = process.env.CTM_NIGHTLY_RENDER_OWNED;
  process.env.CTM_NIGHTLY_RENDER_OWNED = '1';
  let result;
  try {
    result = prunSummary.runDagGate(fixtureRoot, ['--full', '--phases-file', phasesFile]);
  } finally {
    if (previous === undefined) delete process.env.CTM_NIGHTLY_RENDER_OWNED;
    else process.env.CTM_NIGHTLY_RENDER_OWNED = previous;
  }
  assert.equal(result.status, 0, result.out);
  assert.match(result.out, /MARK_CTMRENDERSMOKE/, `the fixture gate must keep its smoke phase despite the ambient nightly flag:\n${result.out}`);
  assert.match(result.out, /\[test-gate\] PASS {2}ctm-render-smoke/);
});

test('gate phases inherit one originating broker context', () => {
  const fixtureRoot = prunSummary.makeDagFixture();
  const phasesFile = prunSummary.writeDagPhasesFile(fixtureRoot, { ...S.QUICK_STUBS, shared: "node -e 'console.log(\"ORIGIN=\" + JSON.parse(process.env.CTM_TEST_BROKER_CONTEXT).tenantId)'" });
  const result = prunSummary.runDagGate(fixtureRoot, ['--fast', '--phases-file', phasesFile]);
  assert.equal(result.status, 0, result.out);
  const origins = result.out.match(/ORIGIN=[a-f0-9]{64}/g) || [];
  assert.ok(origins.length > 0, result.out);
  assert.equal(new Set(origins).size, 1, result.out);
});

test('planner banner reports zero direct-impact contracts beside a nonzero canonical required Node set', (t) => {
  const { requiredPlanFiles } = require('../../../tools/test-plan-consumer');
  for (const gateArgs of [['--fast', '--changed'], ['--commit', '--staged-snapshot']]) {
    const { fixtureRoot, gitEnv } = prunSummary.makePlannerBannerFixture();
    t.after(() => fs.rmSync(fixtureRoot, { recursive: true, force: true }));
    // The fixture's derived-fresh phase runs the copied tools/landing-derived-paths.js, which requires its
    // private index-copy sibling, so the fixture is topped up here with the same copy
    // idiom this file already uses for lint-model-facts.js/curated-browser-membership.js.
    fs.copyFileSync(path.join(S.REPO_ROOT, S.REPO_BIN_DIR, 'lib-git-index-snapshot.js'), path.join(fixtureRoot, S.REPO_BIN_DIR, 'lib-git-index-snapshot.js'));
    const phasesFile = prunSummary.writeDagPhasesFile(fixtureRoot, S.QUICK_STUBS);
    const result = prunSummary.runDagGate(fixtureRoot, [...gateArgs, '--phases-file', phasesFile], gitEnv);
    assert.equal(result.status, 0, result.out);
    const banner = result.out.match(/\[test-gate\] planner: (\d+) direct-impact contracts; (\d+) required Node file contracts \(browser lanes reported separately\)/);
    assert.ok(banner, `expected the planner banner to separate direct impact from required contracts:\n${result.out}`);
    assert.equal(Number(banner[1]), 0, 'an unknown metadata-only change has no direct-impact row');
    const requiredCount = Number(banner[2]);
    assert.ok(requiredCount > 0, 'the component widening still carries a required Node obligation');

    const resultsDir = path.join(fixtureRoot, 'tests', '.results');
    const planFiles = fs.readdirSync(resultsDir).filter((file) => file.startsWith('plan-') && file.endsWith('.json'));
    assert.equal(planFiles.length, 1, `expected exactly one plan-*.json, found: ${planFiles.join(', ')}`);
    const plan = JSON.parse(fs.readFileSync(path.join(resultsDir, planFiles[0]), 'utf8'));
    assert.equal(requiredCount, requiredPlanFiles(plan).length, 'the banner count is the canonical required-set size the runner uses');
    assert.doesNotMatch(result.out, /pre-push/, 'the retired pre-push ownership wording is removed');
  }
});

test('parent collects broad node barriers before it starts the selected browser lane', async () => {
  const { fixtureRoot, gitEnv } = prunSummary.makeRenderInG2Fixture();
  const g1Marker = path.join(fixtureRoot, 'g1-done.marker');
  const ready = (name) => path.join(fixtureRoot, `${name}.ready`), release = (name) => path.join(fixtureRoot, `${name}.release`), done = (name) => path.join(fixtureRoot, `${name}.done`);
  const browser = path.join(fixtureRoot, 'browser.started');
  const barrier = (name, suffix = '') => prunSummary.gateReleaseBarrier(ready(name), release(name), done(name), suffix);
  const phasesFile = prunSummary.writeDagPhasesFile(fixtureRoot, {
    ...S.QUICK_STUBS,
    'ctm-changed': 'echo MARK_CTMCHANGED',
    'memda-changed': 'echo MARK_MEMDACHANGED',
    shared: `touch ${prunSummary.shQuote(g1Marker)}; echo MARK_SHARED`,
    'ctm-unit': `test -f ${prunSummary.shQuote(g1Marker)} || exit 1; ${barrier('ctm', 'echo MARK_CTMUNIT')}`,
    'memda-unit': barrier('memda', 'echo MARK_MEMDAUNIT'),
    'ctm-render-selected': `touch ${prunSummary.shQuote(browser)}; echo MARK_RENDERSELECTED`,
  });

  const gate = prunSummary.spawnDagGate(fixtureRoot, ['--fast', '--changed', '--phases-file', phasesFile], gitEnv); let result;
  try {
    await prunSummary.waitForPaths([ready('ctm'), ready('memda')]);
    assert.equal(fs.existsSync(browser), false, 'browser waits for both node receipts');
    fs.writeFileSync(release('ctm'), 'open\n'); await S.waitFor(() => fs.existsSync(done('ctm')), { label: 'ctm barrier release' });
    assert.equal(fs.existsSync(browser), false, 'one released node cannot start browser while sibling is held');
  } finally {
    for (const name of ['ctm', 'memda']) if (!fs.existsSync(release(name))) fs.writeFileSync(release(name), 'open\n');
    result = await gate.done;
  }

  assert.strictEqual(result.status, 0, result.out);
  assert.match(result.out, /\[test-gate\] group G2: ctm-unit \u2225 memda-unit\n/);
  const g2Line = result.out.match(/\[test-gate\] group G2: ([^\n]*)/)[1];
  assert.doesNotMatch(g2Line, /ctm-render-selected/);
  assert.match(result.out, /MARK_RENDERSELECTED/); assert.equal(fs.existsSync(browser), true);
  assert.ok(result.out.indexOf('MARK_CTMUNIT') < result.out.indexOf('MARK_RENDERSELECTED'), 'render transcript replays after the node members');
  assert.ok(result.out.indexOf('MARK_MEMDAUNIT') < result.out.indexOf('MARK_RENDERSELECTED'), 'render transcript replays after both node members');
  assert.ok(result.out.indexOf('group G2:') < result.out.indexOf('ctm-render-smoke-image'), 'smoke-image stays serial after G2');
});

test('a real failed node barrier still starts the selected browser lane', async () => {
  const { fixtureRoot, gitEnv } = prunSummary.makeRenderInG2Fixture();
  const ready = (name) => path.join(fixtureRoot, `${name}.ready`), release = (name) => path.join(fixtureRoot, `${name}.release`), done = (name) => path.join(fixtureRoot, `${name}.done`);
  const browser = path.join(fixtureRoot, 'browser.started');
  const barrier = (name, suffix = '') => prunSummary.gateReleaseBarrier(ready(name), release(name), done(name), suffix);
  const phasesFile = prunSummary.writeDagPhasesFile(fixtureRoot, {
    ...S.QUICK_STUBS,
    'ctm-changed': 'echo MARK_CTMCHANGED',
    'memda-changed': 'echo MARK_MEMDACHANGED',
    'ctm-unit': barrier('ctm', 'echo MARK_CTMUNIT; exit 1'),
    'memda-unit': barrier('memda', 'echo MARK_MEMDAUNIT'),
    'ctm-render-selected': `touch ${prunSummary.shQuote(browser)}; echo MARK_RENDERSELECTED`,
  });

  const gate = prunSummary.spawnDagGate(fixtureRoot, ['--fast', '--changed', '--phases-file', phasesFile], gitEnv); let result;
  try {
    await prunSummary.waitForPaths([ready('ctm'), ready('memda')]);
    fs.writeFileSync(release('ctm'), 'open\n'); await S.waitFor(() => fs.existsSync(done('ctm')), { label: 'failed ctm barrier release' });
    assert.equal(fs.existsSync(browser), false, 'browser waits for still-held sibling');
  } finally {
    for (const name of ['ctm', 'memda']) if (!fs.existsSync(release(name))) fs.writeFileSync(release(name), 'open\n');
    result = await gate.done;
  }

  assert.notStrictEqual(result.status, 0, 'the failed node member fails the gate');
  assert.match(result.out, /MARK_RENDERSELECTED/, 'parent still schedules browser after a valid failed receipt');
  assert.ok(result.out.indexOf('MARK_CTMUNIT') < result.out.indexOf('MARK_MEMDAUNIT'), 'replay order unchanged');
  assert.ok(result.out.indexOf('MARK_MEMDAUNIT') < result.out.indexOf('MARK_RENDERSELECTED'), 'replay order unchanged');
  assert.equal(fs.existsSync(browser), true);
});

test('parent collects planned node barrier before it starts the selected browser lane once', async () => {
  const { fixtureRoot, gitEnv } = prunSummary.makeRenderInG2Fixture({ broad: false });
  const ready = path.join(fixtureRoot, 'ctm.ready'), release = path.join(fixtureRoot, 'ctm.release'), browser = path.join(fixtureRoot, 'browser.started');
  const phasesFile = prunSummary.writeDagPhasesFile(fixtureRoot, {
    ...S.QUICK_STUBS,
    'ctm-selected': prunSummary.gateReleaseBarrier(ready, release, path.join(fixtureRoot, 'ctm.done'), 'echo MARK_CTMSELECTED'),
    'ctm-render-selected': `touch ${prunSummary.shQuote(browser)}; echo MARK_RENDERSELECTED`,
  });
  const gate = prunSummary.spawnDagGate(fixtureRoot, ['--fast', '--changed', '--phases-file', phasesFile], gitEnv); let result;
  try {
    await S.waitFor(() => fs.existsSync(ready), { label: 'planned node ready' });
    assert.equal(fs.existsSync(browser), false, 'browser waits for planned node receipt');
  } finally {
    if (!fs.existsSync(release)) fs.writeFileSync(release, 'open\n');
    result = await gate.done;
  }

  assert.strictEqual(result.status, 0, result.out);
  assert.doesNotMatch(result.out, /group G2:/, 'the planned run has no node G2 members');
  assert.match(result.out, /\[test-gate\] >>> ctm-selected/);
  assert.doesNotMatch(result.out, /group planned:.*ctm-render-selected/);
  assert.equal((result.out.match(/>>> ctm-render-selected/g) || []).length, 1, 'browser lane launches exactly once');
  assert.ok(result.out.indexOf('MARK_CTMSELECTED') < result.out.indexOf('MARK_RENDERSELECTED'), 'render replays last');
  assert.doesNotMatch(result.out, /browser contracts deferred/);
  assert.equal(fs.existsSync(browser), true);
});

// ---------------------------------------------------------------------------
// The summary and controller contracts that used to open this
// block drove the retired pre-push controller and its test fixture, both deleted
// with the pre-push gate. The surviving gate-progress and observer-CLI contracts
// below need only the file-scope imports.
// ---------------------------------------------------------------------------
{

  test('progress cursor bounds reads and partial records, survives rotation and emits safe observer events',t=>{
    const {createLogCursor,observeGroup,READ_CHUNK_BYTES,MAX_PARTIAL_BYTES}=require('../../../tools/test-gate-progress');
    const dir=fs.mkdtempSync(path.join(os.tmpdir(),'gate-progress-'));t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
    const log=path.join(dir,'phase.log'),rc=path.join(dir,'phase.rc'),reads=[];
    const fsImpl={...fs,readSync(fd,buffer,offset,length,position){reads.push(length);return fs.readSync(fd,buffer,offset,length,position);}};
    const cursor=createLogCursor({logFile:log,fsImpl});
    fs.writeFileSync(log,`[browser-selection] shard 1/2 start: ${'x'.repeat(MAX_PARTIAL_BYTES+1)}`);
    assert.deepEqual(cursor.drain({onLine:line=>assert.fail(line)}),undefined);
    fs.appendFileSync(log,'\n[browser-selection] shard 1/2 finish: done\n');
    const lines=[];cursor.drain({onLine:line=>lines.push(line)});
    assert.deepEqual(lines,['[browser-selection] shard 1/2 finish: done']);
    fs.writeFileSync(log,'split');cursor.drain({onLine:line=>lines.push(line)});fs.appendFileSync(log,' line\n');cursor.drain({onLine:line=>lines.push(line)});
    assert.ok(lines.includes('split line'));
    const rotated=path.join(dir,'rotated.log');fs.writeFileSync(rotated,Buffer.from([0xff,10]));fs.renameSync(rotated,log);cursor.drain({onLine:line=>lines.push(line)});assert.ok(lines.some(line=>line.includes('\ufffd')),'malformed UTF-8 is diagnostic-only');
    assert.ok(reads.every(length=>length<=READ_CHUNK_BYTES),reads.join(','));
    let now=0;const seen=[];const observer=observeGroup({group:'G2',phases:[{name:'phase',logFile:log,rcFile:rc}],gateTmp:dir,out:{write:line=>seen.push(line)},intervalMs:2000,now:()=>now,fsImpl});
    observer.sample();fs.writeFileSync(rc,'0\n');now=3000;observer.sample();observer.sample();observer.stop();observer.stop();
    assert.match(seen[0],/state=running elapsed=0s bytes=2 log=/);assert.match(seen[1],/state=finished rc=0 elapsed=3s bytes=2 log=/);
    assert.equal(seen.length,2,'a finished phase emits one terminal record only');
  });

  test('progress cursor retains mixed trailing records and drops a multi-chunk oversized record',t=>{
    const {createLogCursor,READ_CHUNK_BYTES,MAX_PARTIAL_BYTES}=require('../../../tools/test-gate-progress');const dir=fs.mkdtempSync(path.join(os.tmpdir(),'cursor-mixed-'));t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));const log=path.join(dir,'log'),seen=[];const cursor=createLogCursor({logFile:log});
    fs.writeFileSync(log,'a\nb');cursor.drain({onLine:l=>seen.push(l)});assert.deepEqual(seen,['a']);fs.appendFileSync(log,'\n');cursor.drain({onLine:l=>seen.push(l)});assert.deepEqual(seen,['a','b']);
    fs.writeFileSync(log,Buffer.concat([Buffer.alloc(READ_CHUNK_BYTES*5,120),Buffer.from('\nend\n')]));cursor.drain({onLine:l=>seen.push(l)});assert.ok(!seen.includes('end'),'bounded drain has not yet reached final record');for(let i=0;i<4;i++)cursor.drain({onLine:l=>seen.push(l)});assert.ok(seen.includes('end'));assert.ok(MAX_PARTIAL_BYTES<READ_CHUNK_BYTES);
  });

  test('CLI observer heartbeats until an owned stop file is published',async t=>{
    const dir=fs.mkdtempSync(path.join(os.tmpdir(),'observer-cli-'));t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));const stop=path.join(dir,'G2.progress.stop');
    const child=S.spawn(process.execPath,[path.join(S.REPO_ROOT,S.REPO_BIN_DIR,'test-gate-progress.js'),'--group','G2','--gate-tmp',dir,'--stop-file',stop,'--phase','quiet'],{stdio:['ignore','pipe','pipe']});let output='';child.stdout.on('data',b=>{output+=b});const done=new Promise((resolve,reject)=>{child.once('error',reject);child.once('close',code=>resolve(code));});
    await S.waitFor(()=>output.match(/state=running/g)?.length>=2,{label:'two observer heartbeats'});assert.equal(child.exitCode,null);fs.writeFileSync(stop,'stop\n');assert.equal(await done,0);
  });

  test('CLI observer exits on a polled stop file even with an active preload handle and lost watch event',async t=>{
    const dir=fs.mkdtempSync(path.join(os.tmpdir(),'observer-lost-watch-event-'));t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
    const preload=path.join(dir,'lost-watch-preload.cjs'),stop=path.join(dir,'G2.progress.stop');
    fs.writeFileSync(preload,'const fs=require("node:fs"),{EventEmitter}=require("node:events");setInterval(()=>{},60000);fs.watch=()=>{const watcher=new EventEmitter();watcher.close=()=>{};return watcher};\n');
    const child=S.spawn(process.execPath,['--require',preload,path.join(S.REPO_ROOT,S.REPO_BIN_DIR,'test-gate-progress.js'),'--group','G2','--gate-tmp',dir,'--stop-file',stop,'--phase','quiet'],{stdio:['ignore','pipe','pipe']});
    let output='';child.stdout.on('data',b=>{output+=b});child.stderr.on('data',b=>{output+=b});
    const done=new Promise((resolve,reject)=>{child.once('error',reject);child.once('close',code=>resolve(code));});
    try {
      await S.waitFor(()=>/state=running/.test(output),{label:'observer with active preload handle startup'});
      fs.writeFileSync(stop,'stop\n');
      await S.waitFor(()=>child.exitCode!==null,{label:'observer stop poll closes child with active preload handle'});
      assert.equal(await done,0,output);
    } finally {
      if(child.exitCode===null){child.kill('SIGTERM');await done;}
    }
  });

  test('CLI accepts a symlink alias parent and rejects an escaping stop parent',async t=>{
    const parent=fs.mkdtempSync(path.join(os.tmpdir(),'observer-alias-')),dir=path.join(parent,'real'),alias=path.join(parent,'alias');fs.mkdirSync(dir);t.after(()=>fs.rmSync(parent,{recursive:true,force:true}));fs.symlinkSync(dir,alias);
    const ok=S.spawn(process.execPath,[path.join(S.REPO_ROOT,S.REPO_BIN_DIR,'test-gate-progress.js'),'--group','G2','--gate-tmp',dir,'--stop-file',path.join(alias,'G2.progress.stop'),'--phase','quiet'],{stdio:['ignore','ignore','pipe']});const okDone=new Promise(resolve=>ok.once('close',resolve));fs.writeFileSync(path.join(dir,'G2.progress.stop'),'stop\n');assert.equal(await okDone,0);
    const bad=S.spawn(process.execPath,[path.join(S.REPO_ROOT,S.REPO_BIN_DIR,'test-gate-progress.js'),'--group','G2','--gate-tmp',dir,'--stop-file',path.join(os.tmpdir(),'G2.progress.stop'),'--phase','quiet']);assert.equal(await new Promise(resolve=>bad.once('close',resolve)),2);
  });

  test('CLI observer SIGTERM exits cleanly without a verdict',async t=>{
    const dir=fs.mkdtempSync(path.join(os.tmpdir(),'observer-signal-'));t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));const child=S.spawn(process.execPath,[path.join(S.REPO_ROOT,S.REPO_BIN_DIR,'test-gate-progress.js'),'--group','G2','--gate-tmp',dir,'--phase','quiet'],{stdio:['ignore','pipe','pipe']});let output='';child.stdout.on('data',b=>{output+=b});const done=new Promise(resolve=>child.once('close',resolve));await S.waitFor(()=>/state=running/.test(output),{label:'observer startup'});child.kill('SIGTERM');assert.equal(await done,0);assert.doesNotMatch(output,/VERDICT/);
  });

  test('CLI observer exits before timers when startup parent is already orphaned',async t=>{
    const dir=fs.mkdtempSync(path.join(os.tmpdir(),'observer-initial-orphan-'));t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
    const preload=path.join(dir,'orphan-preload.cjs');
    fs.writeFileSync(preload,'Object.defineProperty(process,"ppid",{value:1});for(const timer of ["setInterval","setTimeout"])global[timer]=()=>{process.stderr.write("UNEXPECTED_TIMER\\n");return 1};\n');
    const child=S.spawn(process.execPath,['--require',preload,path.join(S.REPO_ROOT,S.REPO_BIN_DIR,'test-gate-progress.js'),'--group','G2','--gate-tmp',dir,'--phase','quiet'],{stdio:['ignore','pipe','pipe']});let output='';child.stdout.on('data',b=>{output+=b});child.stderr.on('data',b=>{output+=b});
    assert.equal(await new Promise(resolve=>child.once('close',resolve)),0);assert.equal(output,'');
  });

  test('CLI watcher setup failure falls back to owned stop-file polling',async t=>{
    const dir=fs.mkdtempSync(path.join(os.tmpdir(),'observer-watch-fallback-'));t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));const preload=path.join(dir,'watch-throws.cjs'),stop=path.join(dir,'G2.progress.stop');fs.writeFileSync(preload,'require("node:fs").watch=()=>{throw Error("fixture-watch-fail")};\n');
    const child=S.spawn(process.execPath,['--require',preload,path.join(S.REPO_ROOT,S.REPO_BIN_DIR,'test-gate-progress.js'),'--group','G2','--gate-tmp',dir,'--stop-file',stop,'--phase','quiet'],{stdio:['ignore','pipe','pipe']});let output='';child.stdout.on('data',b=>{output+=b});const done=new Promise(resolve=>child.once('close',resolve));await S.waitFor(()=>/state=running/.test(output),{label:'fallback first heartbeat'});fs.writeFileSync(stop,'stop\n');assert.equal(await done,0);assert.match(output,/state=running/);
  });

  test('CLI late watcher errors do not resurrect fallback after stop',async t=>{
    const dir=fs.mkdtempSync(path.join(os.tmpdir(),'observer-watch-late-'));t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));const preload=path.join(dir,'watch-late.cjs'),stop=path.join(dir,'G2.progress.stop');fs.writeFileSync(preload,'const fs=require("node:fs"),{EventEmitter}=require("node:events");fs.watch=()=>{const e=new EventEmitter;e.close=()=>queueMicrotask(()=>e.emit("error",Error("late")));queueMicrotask(()=>e.emit("error",Error("first")));return e};\n');
    const child=S.spawn(process.execPath,['--require',preload,path.join(S.REPO_ROOT,S.REPO_BIN_DIR,'test-gate-progress.js'),'--group','G2','--gate-tmp',dir,'--stop-file',stop,'--phase','quiet'],{stdio:['ignore','pipe','pipe']});let output='';child.stdout.on('data',b=>{output+=b});const done=new Promise(resolve=>child.once('close',resolve));await S.waitFor(()=>/state=running/.test(output),{label:'late-error first heartbeat'});fs.writeFileSync(stop,'stop\n');assert.equal(await done,0);assert.equal((output.match(/warning: progress stop watcher unavailable/g)||[]).length,0);
  });
  test('CLI observer observes the owned stop file even when watcher delivery is silent', async t => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'observer-watch-silent-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const preload = path.join(dir, 'watch-silent.cjs'), stop = path.join(dir, 'G2.progress.stop');
    const stateFile = path.join(dir, 'state.json');
    // Lift on an EVENT, not on a polled tick file: the parent writes to our stdin, so
    // no attempt budget of ours can expire first. A polled tick goes through
    // tools/wait-for.js, whose default budget is 10 s whenever argv[1] is not a test root
    // (tools/wait-for.js:70 -- true for a --require preload over tools/test-gate-progress.js),
    // and under load child startup plus the parent's wait for `state=running` beat that:
    // the wait rejects, the sample is never written, and the parent then waits out its
    // 270 s hang guard.
    fs.writeFileSync(preload, `
      const fs = require('node:fs'), { EventEmitter } = require('node:events');
      const timers = new Map(); let closed = false;
      global.setInterval = fn => { const token = {}; timers.set(token, fn); return token; };
      global.clearInterval = token => timers.delete(token);
      fs.watch = () => { const watcher = new EventEmitter(); watcher.close = () => { closed = true; }; return watcher; };
      process.stdin.once('data', () => {
        process.stdin.pause();   // stdin must not keep the child alive
        for (const [token, fn] of [...timers]) if (timers.has(token)) fn();
        // Publish the sample atomically: the parent polls for the file's existence, so a plain
        // write lets it read the file between create and write ("Unexpected end of JSON input").
        fs.writeFileSync(${JSON.stringify(stateFile + '.tmp')}, JSON.stringify({ activeTimers: timers.size, watcherClosed: closed }));
        fs.renameSync(${JSON.stringify(stateFile + '.tmp')}, ${JSON.stringify(stateFile)});
      });
    `);
    const child = S.spawn(process.execPath, ['--require', preload, path.join(S.REPO_ROOT, S.REPO_BIN_DIR, 'test-gate-progress.js'), '--group', 'G2', '--gate-tmp', dir, '--stop-file', stop, '--phase', 'quiet'], { stdio: ['pipe', 'pipe', 'pipe'] });
    let output = ''; child.stdout.on('data', b => { output += b; });
    const done = new Promise((resolve, reject) => { child.once('error', reject); child.once('close', resolve); });
    await S.waitFor(() => /state=running/.test(output), { label: 'silent-watcher first heartbeat' });
    fs.writeFileSync(stop, 'stop\n');
    child.stdin.write('tick\n');
    await S.waitFor(() => fs.existsSync(stateFile), { label: 'explicit liveness sample' });
    assert.deepEqual(JSON.parse(fs.readFileSync(stateFile, 'utf8')), { activeTimers: 0, watcherClosed: true }, 'one explicit liveness tick retires every observer timer and watcher');
    assert.equal(await done, 0);
    assert.doesNotMatch(output, /VERDICT/);
  });

}

// ---------------------------------------------------------------------------
// The clock-and-load-independent tests and the signal-witness work,
// a phase that died of a signal gains an attribution line under its
// FAIL line, read from tools/signal-witness.pl's $GATE_TMP/<name>.signals.jsonl,
// and retains GATE_TMP. One case per scope and the overwritten one.
// ---------------------------------------------------------------------------

test('the summary names the sender per scope, the overwritten siginfo, or a descendant only', (t) => {
  const gateTmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-signal-summary-'));
  t.after(() => fs.rmSync(gateTmp, { recursive: true, force: true }));
  const signalLine = (scope, extra = {}) => ({
    event: 'signal', at: '2026-10-18T00:00:00Z', signal: 'TERM', scope, senderPid: 1234, senderUid: 501, siCode: 0,
    witnessPid: 2000, childPid: 2001, sender: ' 1234  1200  1200   501   05:15 node /x/bin/foo.js --kill "q"', senderAncestry: [],
    ...extra,
  });
  const exitLine = (termSignal, exitCode) => ({ event: 'exit', at: '2026-10-18T00:00:01Z', childPid: 2001, exitCode, termSignal });
  const write = (name, rc, events) => {
    fs.writeFileSync(path.join(gateTmp, `${name}.rc`), `${rc}\n`);
    fs.writeFileSync(path.join(gateTmp, `${name}.sec`), '315\n');
    fs.writeFileSync(path.join(gateTmp, `${name}.detail`), '1.0 cpu-s, 1.00 cores, idle@start 5.0, foreign-test-procs 0\n');
    if (events) fs.writeFileSync(path.join(gateTmp, `${name}.signals.jsonl`), events.map((e) => `${JSON.stringify(e)}\n`).join(''));
  };
  write('direct-signalled', 143, [signalLine('direct'), exitLine('TERM', null)]);
  write('group-signalled', 143, [signalLine('group'), exitLine('TERM', null)]);
  write('overwritten', 143, [
    signalLine('direct', { senderPid: null, senderUid: null, siCode: 2, siginfoOverwritten: true, sender: null }),
    exitLine('TERM', null),
  ]);
  write('descendant', 143, [exitLine(null, 143)]);
  write('plain-fail', 1, [exitLine(null, 1)]);

  const run = (phase) => S.execFileSync('bash', ['-c', `
    set -uo pipefail
    GATE_TMP=${prunSummary.shQuote(gateTmp)}; source ${prunSummary.shQuote(S.LIB)}
    PHASE_NAMES=(); PHASE_STATUSES=(); PHASE_SECONDS=(); PHASE_DETAILS=(); OVERALL_STATUS=0; RETAIN_GATE_TMP=0; TOTAL_SECONDS=1
    report_phase_result ${phase} 0
    print_gate_summary
    echo "RETAIN_GATE_TMP=$RETAIN_GATE_TMP"
  `], { encoding: 'utf8' });

  const top = run('direct-signalled');
  const senderLine = '[test-gate]       signal: SIGTERM to the phase top from pid 1234 (uid 501, ppid 1200): node /x/bin/foo.js --kill "q"';
  // Once under the immediate FAIL line and once under the summary's FAIL line.
  assert.equal(top.split('\n').filter((l) => l === senderLine).length, 2, top);
  assert.match(top, /\[test-gate\] FAIL {2}direct-signalled \(exit 143, 315s wall[^\n]*\n\[test-gate\] {7}signal: SIGTERM to the phase top/);
  assert.match(top, /RETAIN_GATE_TMP=1/);

  const group = run('group-signalled');
  const groupLine = "[test-gate]       signal: SIGTERM to the phase's process group from pid 1234 (uid 501, ppid 1200): node /x/bin/foo.js --kill \"q\"";
  assert.equal(group.split('\n').filter((l) => l === groupLine).length, 2, group);
  assert.match(group, /RETAIN_GATE_TMP=1/);

  const overwritten = run('overwritten');
  assert.equal(overwritten.split('\n').filter((l) => l === '[test-gate]       signal: SIGTERM to the phase top from an overwritten siginfo (sender unknown)').length, 2, overwritten);
  assert.doesNotMatch(overwritten, /from pid/, overwritten);

  const desc = run('descendant');
  assert.equal(desc.split('\n').filter((l) => l === '[test-gate]       signal: SIGTERM reached a descendant only (no witness record); ps snapshot: none').length, 2, desc);
  assert.match(desc, /RETAIN_GATE_TMP=1/);

  const plain = run('plain-fail');
  assert.match(plain, /FAIL {2}plain-fail \(exit 1,/);
  assert.doesNotMatch(plain, /signal:/);
  assert.match(plain, /RETAIN_GATE_TMP=0/);
});

test('explicit evidence root: --full routes the node evidence root and coverage report to the caller directory', (t) => {
  const fixtureRoot = prunSummary.makeDagFixture();
  const gitEnv = S.gitEnvFor(fixtureRoot);
  const external = prunSummary.makeExternalEvidenceRoot(t);
  t.after(() => fs.rmSync(fixtureRoot, { recursive: true, force: true }));
  // Custody needs a NONEMPTY producer receipt: the synthetic fixture assigns
  // scopes only to the project full/selected phases (PHASE_PROJECT in
  // tests/helpers/gate-synthetic-producer-fixture.js), so a real root-owned
  // inventory file plus --full is what makes the existing root-full owner
  // publish a receipt naming it. No helper or scope authority is changed, and
  // nothing here certifies a native test body.
  const custodyFile = path.join(fixtureRoot, 'tests', 'evidence-custody.test.js');
  fs.mkdirSync(path.dirname(custodyFile), { recursive: true });
  fs.writeFileSync(custodyFile, "require('node:test')('evidence custody fixture body', () => {});\n");
  S.sh('git', ['add', '-A'], fixtureRoot, gitEnv);
  S.sh('git', ['-c', 'user.name=Synthetic Gate Fixture', '-c', 'user.email=synthetic-gate@example.test', 'commit', '-q', '-m', 'custody inventory'], fixtureRoot, gitEnv);
  const phasesFile = prunSummary.writeDagPhasesFile(fixtureRoot, S.QUICK_STUBS);

  const result = prunSummary.runDagGate(fixtureRoot, ['--full', '--phases-file', phasesFile, '--evidence-root', external]);

  assert.equal(result.status, 0, result.out);
  const reportLine = result.out.match(/^\[test-gate\] node coverage report: (.+)$/m);
  assert.ok(reportLine, `expected the gate to print its node coverage report path:\n${result.out}`);
  const reportPath = reportLine[1].trim();
  assert.ok(path.isAbsolute(reportPath), reportPath);
  assert.equal(fs.realpathSync(reportPath), reportPath, 'the printed report path must already be canonical');
  assert.ok(prunSummary.pathWithin(external, reportPath), `${reportPath} must stay inside the explicit root ${external}`);

  const reportBytes = fs.readFileSync(reportPath);
  const report = JSON.parse(reportBytes.toString('utf8'));
  assert.equal(report.coverageStatus, 'COMPLETE', reportBytes.toString('utf8'));
  assert.deepEqual(report.missingFiles, []);

  // The evidence root is the caller's directory: every completed.json receipt
  // reference stays inside it, and nothing is written back into the checkout.
  const completedFiles = prunSummary.walkFiles(external).filter((file) => path.basename(file) === 'completed.json');
  assert.ok(completedFiles.length > 0, `expected at least one completed.json under ${external}:\n${result.out}`);
  const receipts = [];
  for (const file of completedFiles) {
    const completion = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (completion.receiptPath === null) continue;
    assert.ok(prunSummary.pathWithin(external, completion.receiptPath), `${file} references ${completion.receiptPath}, outside ${external}`);
    assert.equal(fs.realpathSync(completion.receiptPath), completion.receiptPath, `${completion.receiptPath} must be canonical`);
    receipts.push(completion.receiptPath);
  }
  assert.ok(receipts.length > 0, 'the node phases must have published receipts');
  assert.equal(fs.existsSync(path.join(fixtureRoot, 'tests', '.results')), false,
    'an explicit evidence root must not create ROOT/tests/.results');

  // Retention: the report and every receipt it names survive removal of the
  // throwaway checkout, byte for byte.
  const preserved = [[reportPath, reportBytes], ...receipts.map((file) => [file, fs.readFileSync(file)])];
  fs.rmSync(fixtureRoot, { recursive: true, force: true });
  for (const [file, bytes] of preserved) {
    assert.equal(fs.existsSync(file), true, `${file} must survive removal of the throwaway checkout`);
    assert.deepEqual(fs.readFileSync(file), bytes, `${file} must be byte-identical after the checkout is removed`);
  }
});

test('explicit evidence root: a missing value exits 2 and names the missing argument', (t) => {
  const fixtureRoot = prunSummary.makeDagFixture();
  t.after(() => fs.rmSync(fixtureRoot, { recursive: true, force: true }));
  const phasesFile = prunSummary.writeDagPhasesFile(fixtureRoot, S.QUICK_STUBS);

  const result = prunSummary.runDagGate(fixtureRoot, ['--fast', '--phases-file', phasesFile, '--evidence-root']);

  assert.equal(result.status, 2, result.out);
  assert.match(result.out, /--evidence-root requires a <dir> argument/, result.out);
  assert.doesNotMatch(result.out, /MARK_/, result.out);
});

test('explicit evidence root: an existing regular file destination is refused unchanged', (t) => {
  const fixtureRoot = prunSummary.makeDagFixture();
  const holder = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-evidence-file-'));
  t.after(() => {
    fs.rmSync(fixtureRoot, { recursive: true, force: true });
    fs.rmSync(holder, { recursive: true, force: true });
  });
  const target = path.join(holder, 'not-a-directory');
  fs.writeFileSync(target, 'unchanged bytes\n', { mode: 0o600 });
  const beforeBytes = fs.readFileSync(target);
  const beforeMode = fs.statSync(target).mode & 0o777;
  const phasesFile = prunSummary.writeDagPhasesFile(fixtureRoot, S.QUICK_STUBS);

  const result = prunSummary.runDagGate(fixtureRoot, ['--fast', '--phases-file', phasesFile, '--evidence-root', target]);

  prunSummary.assertEvidenceRootRefusal(result, 'existing file');
  assert.equal(fs.lstatSync(target).isFile(), true, 'the destination must still be a regular file');
  assert.equal(fs.statSync(target).mode & 0o777, beforeMode, 'the destination mode must be unchanged');
  assert.deepEqual(fs.readFileSync(target), beforeBytes, 'the destination bytes must be unchanged');
});

test('explicit evidence root: a symlink leaf to a private directory is refused unchanged', (t) => {
  const fixtureRoot = prunSummary.makeDagFixture();
  const holder = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-evidence-symlink-')));
  t.after(() => {
    fs.rmSync(fixtureRoot, { recursive: true, force: true });
    fs.rmSync(holder, { recursive: true, force: true });
  });
  const realTarget = path.join(holder, 'real-target');
  fs.mkdirSync(realTarget, { mode: 0o700 });
  fs.chmodSync(realTarget, 0o700);
  const marker = path.join(realTarget, 'marker.txt');
  fs.writeFileSync(marker, 'target bytes\n', { mode: 0o600 });
  const link = path.join(holder, 'evidence-link');
  fs.symlinkSync(realTarget, link);
  const beforeMode = fs.statSync(realTarget).mode & 0o777;
  const phasesFile = prunSummary.writeDagPhasesFile(fixtureRoot, S.QUICK_STUBS);

  const result = prunSummary.runDagGate(fixtureRoot, ['--fast', '--phases-file', phasesFile, '--evidence-root', link]);

  prunSummary.assertEvidenceRootRefusal(result, 'symlink leaf');
  assert.equal(fs.lstatSync(link).isSymbolicLink(), true, 'the leaf must remain a symlink');
  assert.equal(fs.readlinkSync(link), realTarget, 'the leaf must still point at the same target');
  assert.equal(fs.statSync(realTarget).mode & 0o777, beforeMode, 'the target mode must be unchanged');
  assert.deepEqual(fs.readdirSync(realTarget), ['marker.txt'], 'no gate evidence may be written through the link');
  assert.deepEqual(fs.readFileSync(marker), Buffer.from('target bytes\n'), 'the target bytes must be unchanged');
});

test('explicit evidence root: a non-private 0755 directory is refused unchanged', (t) => {
  const fixtureRoot = prunSummary.makeDagFixture();
  const holder = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-evidence-mode-'));
  t.after(() => {
    fs.rmSync(fixtureRoot, { recursive: true, force: true });
    fs.rmSync(holder, { recursive: true, force: true });
  });
  const target = path.join(holder, 'world-readable');
  fs.mkdirSync(target, { mode: 0o755 });
  fs.chmodSync(target, 0o755);
  fs.writeFileSync(path.join(target, 'keep.txt'), 'keep\n');
  const beforeEntries = fs.readdirSync(target).sort();
  const beforeMode = fs.statSync(target).mode & 0o777;
  assert.equal(beforeMode, 0o755, 'fixture precondition: the destination is not private');
  const phasesFile = prunSummary.writeDagPhasesFile(fixtureRoot, S.QUICK_STUBS);

  const result = prunSummary.runDagGate(fixtureRoot, ['--fast', '--phases-file', phasesFile, '--evidence-root', target]);

  prunSummary.assertEvidenceRootRefusal(result, '0755 directory');
  assert.equal(fs.statSync(target).mode & 0o777, beforeMode, 'the refusal must never chmod the destination');
  assert.deepEqual(fs.readdirSync(target).sort(), beforeEntries, 'no gate evidence may be written into the destination');
  assert.equal(fs.readFileSync(path.join(target, 'keep.txt'), 'utf8'), 'keep\n');
});

test('explicit evidence root: a relative destination is refused before any phase', (t) => {
  const fixtureRoot = prunSummary.makeDagFixture();
  t.after(() => fs.rmSync(fixtureRoot, { recursive: true, force: true }));
  const relative = 'evidence-root-relative-destination';
  const phasesFile = prunSummary.writeDagPhasesFile(fixtureRoot, S.QUICK_STUBS);

  const result = prunSummary.runDagGate(fixtureRoot, ['--fast', '--phases-file', phasesFile, '--evidence-root', relative]);

  prunSummary.assertEvidenceRootRefusal(result, 'relative destination');
  assert.equal(fs.existsSync(path.join(fixtureRoot, relative)), false,
    'a relative destination must not be created inside the checkout the gate ran in');
});

test('explicit evidence root: old private node-evidence directories under the external root are all retained', (t) => {
  const fixtureRoot = prunSummary.makeDagFixture();
  const external = prunSummary.makeExternalEvidenceRoot(t);
  t.after(() => fs.rmSync(fixtureRoot, { recursive: true, force: true }));
  const DAY_MS = 24 * 60 * 60 * 1000;
  const now = Date.now();
  const seeded = [];
  for (let index = 0; index < 22; index += 1) {
    const dir = path.join(external, `node-evidence.seed${String(index).padStart(2, '0')}`);
    fs.mkdirSync(dir, { mode: 0o700 });
    fs.chmodSync(dir, 0o700);
    fs.utimesSync(dir, (now - 30 * DAY_MS) / 1000, (now - 30 * DAY_MS) / 1000);
    seeded.push(dir);
  }
  const phasesFile = prunSummary.writeDagPhasesFile(fixtureRoot, S.QUICK_STUBS);

  const result = prunSummary.runDagGate(fixtureRoot, ['--fast', '--phases-file', phasesFile, '--evidence-root', external]);

  assert.equal(result.status, 0, result.out);
  for (const dir of seeded) assert.equal(fs.existsSync(dir), true, `${path.basename(dir)} must be retained under an explicit root`);
  assert.doesNotMatch(result.out, /node-evidence reaped/, 'an explicit root asks for caller-owned retention, not reaping');
});

test('explicit evidence root: a nonexistent absolute destination under a private parent is created 0700 with canonical coverage', (t) => {
  const fixtureRoot = prunSummary.makeDagFixture();
  const parent = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-evidence-create-')));
  fs.chmodSync(parent, 0o700);
  t.after(() => {
    fs.rmSync(fixtureRoot, { recursive: true, force: true });
    fs.rmSync(parent, { recursive: true, force: true });
  });
  // The destination itself must not exist yet: the gate owns creating it, at
  // 0700, under an already-private canonical parent.
  const destination = path.join(parent, "created by gate' with space");
  assert.equal(fs.existsSync(destination), false, 'fixture precondition: the destination does not exist');
  const phasesFile = prunSummary.writeDagPhasesFile(fixtureRoot, S.QUICK_STUBS);

  const result = prunSummary.runDagGate(fixtureRoot, ['--fast', '--phases-file', phasesFile, '--evidence-root', destination]);

  assert.equal(result.status, 0, result.out);
  const created = fs.lstatSync(destination);
  assert.equal(created.isDirectory(), true, 'the gate must create the missing destination as a directory');
  assert.equal(created.isSymbolicLink(), false);
  assert.equal(created.mode & 0o777, 0o700, 'the created destination is private');
  assert.equal(fs.realpathSync(destination), destination, 'the canonical path must equal the passed destination');

  const reportLine = result.out.match(/^\[test-gate\] node coverage report: (.+)$/m);
  assert.ok(reportLine, `expected the gate to print its node coverage report path:\n${result.out}`);
  const reportPath = reportLine[1].trim();
  assert.ok(prunSummary.pathWithin(destination, reportPath), `${reportPath} must stay inside the created destination ${destination}`);
  assert.equal(fs.realpathSync(reportPath), reportPath, 'the report path is canonical');
  const report = JSON.parse(fs.readFileSync(reportPath, 'utf8'));
  assert.equal(report.coverageStatus, 'COMPLETE', JSON.stringify(report));
  assert.deepEqual(report.missingFiles, []);
});

test('explicit evidence root: a doc-only --commit change persists its plan in the explicit root and keeps it after checkout removal', (t) => {
  const fixtureRoot = prunSummary.makeDagFixture();
  const gitEnv = S.gitEnvFor(fixtureRoot);
  const external = prunSummary.makeExternalEvidenceRoot(t);
  t.after(() => fs.rmSync(fixtureRoot, { recursive: true, force: true }));
  // A tracked, committed doc file, then a worktree-only edit: --commit takes its
  // delta from HEAD (PLAN_MODE=worktree), so this is a real doc-only change.
  // The planner reads these manifests unconditionally/at graph build, so the
  // fixture carries the same minimal planner-aware setup this file already uses
  // elsewhere (tests/test-contracts.json) plus the planner's own declared-sites
  // shape for dynamic requires -- no invented schema, no planner change.
  for (const name of ['curated-browser-membership.js', 'lint-model-facts.js']) {
    fs.copyFileSync(path.join(S.REPO_ROOT, S.REPO_BIN_DIR, name), path.join(fixtureRoot, S.REPO_BIN_DIR, name));
  }
  // The shared mask at its own repo-relative home (S.LINT_MASK_REL, from this tree's own resolution of
  // the module), which is where the copied lint-model-facts.js's relative require of `./lib/lint-mask`
  // lands in either tree.
  fs.mkdirSync(path.dirname(path.join(fixtureRoot, S.LINT_MASK_REL)), { recursive: true });
  fs.copyFileSync(path.join(S.REPO_ROOT, S.LINT_MASK_REL), path.join(fixtureRoot, S.LINT_MASK_REL));
  fs.writeFileSync(path.join(fixtureRoot, S.REPO_BIN_DIR, 'lint-model-roles.js'), 'process.exit(0);\n');
  fs.mkdirSync(path.join(fixtureRoot, 'tests'), { recursive: true });
  fs.writeFileSync(path.join(fixtureRoot, 'tests', 'test-contracts.json'), JSON.stringify({ version: 1, contracts: [] }));
  fs.writeFileSync(path.join(fixtureRoot, 'tests', 'dynamic-requires.json'), JSON.stringify({ version: 1, sites: [] }));
  const docPath = path.join(fixtureRoot, 'docs', 'landing-evidence-note.md');
  fs.mkdirSync(path.dirname(docPath), { recursive: true });
  fs.writeFileSync(docPath, 'doc baseline\n');
  S.sh('git', ['add', '-A'], fixtureRoot, gitEnv);
  S.sh('git', ['-c', 'user.name=Synthetic Gate Fixture', '-c', 'user.email=synthetic-gate@example.test', 'commit', '-q', '-m', 'doc baseline'], fixtureRoot, gitEnv);
  fs.writeFileSync(docPath, 'doc worktree change\n');
  const phasesFile = prunSummary.writeDagPhasesFile(fixtureRoot, S.QUICK_STUBS);

  const result = prunSummary.runDagGate(fixtureRoot, ['--commit', '--phases-file', phasesFile, '--evidence-root', external], gitEnv);

  assert.equal(result.status, 0, result.out);
  assert.match(result.out, /\[test-gate\] staged classes: docs \(1 file\) \u2192 phases: doc-lint/, result.out);
  assert.match(result.out, /MARK_DOCLINT/, result.out);

  const { requiredPlanFiles } = require('../../../tools/test-plan-consumer');
  const planFiles = prunSummary.walkFiles(external).filter((file) => /^plan-\d+-\d+\.json$/.test(path.basename(file)));
  assert.equal(planFiles.length, 1, `expected exactly one persisted plan inside ${external}: ${planFiles.join(', ') || 'none'}`);
  const planBytes = fs.readFileSync(planFiles[0]);
  const plan = JSON.parse(planBytes.toString('utf8'));
  const changed = plan.changes.flatMap((change) => [change.from, change.to]).filter(Boolean);
  assert.ok(changed.includes('docs/landing-evidence-note.md'), `the real planner must record the doc change: ${JSON.stringify(changed)}`);
  assert.ok(Array.isArray(requiredPlanFiles(plan)), 'the real planner consumer must accept the persisted plan');
  assert.equal(fs.existsSync(path.join(fixtureRoot, 'tests', '.results')), false,
    'an explicit evidence root must not create ROOT/tests/.results');

  fs.rmSync(fixtureRoot, { recursive: true, force: true });
  assert.equal(fs.existsSync(planFiles[0]), true, 'the persisted plan must survive removal of the throwaway checkout');
  assert.deepEqual(fs.readFileSync(planFiles[0]), planBytes, 'the persisted plan must be byte-identical after checkout removal');
});

test('explicit evidence root: project_result_environment routes each prepared project phase and never invents a path', (t) => {
  const external = prunSummary.makeExternalEvidenceRoot(t);
  const EXPECTED = [
    ['ctm-unit', 'CTM_TEST_RESULT_PATH'],
    ['ctm-full', 'CTM_TEST_RESULT_PATH'],
    ['ctm-changed', 'CTM_TEST_RESULT_PATH'],
    ['ctm-selected', 'CTM_TEST_RESULT_PATH'],
    ['memda-unit', 'MEMDA_TEST_RESULT_PATH'],
    ['memda-full', 'MEMDA_TEST_RESULT_PATH'],
    ['memda-changed', 'MEMDA_TEST_RESULT_PATH'],
    ['memda-selected', 'MEMDA_TEST_RESULT_PATH'],
  ];
  // The prepared invocation directories are canonical and private, exactly as
  // prepare_node_phase leaves them, so the emitted override is a durable
  // address that already survived canonicalization.
  const dirs = EXPECTED.map(([phase]) => {
    const dir = path.join(external, phase);
    fs.mkdirSync(dir, { mode: 0o700 });
    fs.chmodSync(dir, 0o700);
    return dir;
  });
  const source = fs.readFileSync(S.GATE, 'utf8');
  const indexPrimitive = prunSummary.readGateFunction(source, 'node_invocation_index');
  const helper = prunSummary.readGateFunction(source, 'project_result_environment');

  // The real launcher's children already export fixture-owned result paths
  // (tools/test-fixture.js:144-145), so snapshot the parent values and compare
  // afterwards instead of assuming the parent environment is clean.
  const parentResultEnv = { ctm: process.env.CTM_TEST_RESULT_PATH, memda: process.env.MEMDA_TEST_RESULT_PATH };

  // project_result_environment emits its OWN export prefix (export VAR='<quoted
  // path>';), so the assignment survives the phase command's own cd ... && node
  // .... Running the prefix directly -- never eval "export $_prefix" -- is what
  // proves that: a helper emitting only a temporary assignment would be masked
  // by the test adding the export itself. Kept outside the template below,
  // because raw backticks inside it would terminate the template literal.
  const script = `
    set -uo pipefail
    # Start from a clean slate: this child may inherit fixture-owned result paths
    # from the real launcher, which would mask a missing project override.
    unset CTM_TEST_RESULT_PATH MEMDA_TEST_RESULT_PATH
${indexPrimitive}
${helper}
    NODE_BIN=${prunSummary.shQuote(process.execPath)}
    EVIDENCE_ROOT_OVERRIDE=${prunSummary.shQuote(external)}
    NODE_INVOCATION_PHASES=(${EXPECTED.map(([phase]) => prunSummary.shQuote(phase)).join(' ')})
    NODE_INVOCATION_DIRS=(${dirs.map((dir) => prunSummary.shQuote(dir)).join(' ')})
    for _phase in "\${NODE_INVOCATION_PHASES[@]}"; do
      _prefix="$(project_result_environment "$_phase")"
      _rc=$?
      if [ "$_rc" -ne 0 ]; then echo "FETCH_FAILED phase=$_phase rc=$_rc"; continue; fi
      eval "$_prefix"
      "$NODE_BIN" -e 'process.stdout.write(JSON.stringify({ phase: process.argv[1], ctm: process.env.CTM_TEST_RESULT_PATH ?? null, memda: process.env.MEMDA_TEST_RESULT_PATH ?? null }) + "\\n")' "$_phase"
      unset CTM_TEST_RESULT_PATH MEMDA_TEST_RESULT_PATH
    done
    _saved="$EVIDENCE_ROOT_OVERRIDE"
    # With NO explicit evidence root the eight project phases are routed too -- the
    # receipt must land next to its started.json inside the run's own evidence root in EVERY
    # gate run, not only one the caller pointed at a durable base.
    EVIDENCE_ROOT_OVERRIDE=""
    unset CTM_TEST_RESULT_PATH MEMDA_TEST_RESULT_PATH
    _ordinary="$(project_result_environment ctm-unit)"
    _rc=$?
    eval "$_ordinary"
    "$NODE_BIN" -e 'process.stdout.write("ORDINARY=" + (process.env.CTM_TEST_RESULT_PATH ?? "null") + "\\n")'
    unset CTM_TEST_RESULT_PATH MEMDA_TEST_RESULT_PATH
    echo "ORDINARY_PREFIX rc=$_rc prefix=[$_ordinary]"
    EVIDENCE_ROOT_OVERRIDE="$_saved"
    _nonproject="$(project_result_environment doc-lint)"
    echo "NONPROJECT rc=$? prefix=[$_nonproject]"
    NODE_INVOCATION_PHASES=(ctm-unit)
    NODE_INVOCATION_DIRS=(${prunSummary.shQuote(dirs[0])})
    if _unprepared="$(project_result_environment ctm-full 2>/dev/null)"; then _rc=0; else _rc=$?; fi
    echo "UNPREPARED rc=$_rc prefix=[$_unprepared]"
  `;
  const result = S.spawnSync('bash', ['-c', script], { encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr);

  const rows = result.stdout.split('\n').filter(Boolean).map((line) => (line.startsWith('{') ? JSON.parse(line) : line));
  const json = rows.filter((row) => typeof row === 'object');
  assert.equal(json.length, EXPECTED.length, result.stdout);
  for (const [phase, variable] of EXPECTED) {
    const row = json.find((candidate) => candidate.phase === phase);
    assert.ok(row, `expected a child reading for ${phase}: ${result.stdout}`);
    assert.equal(row[variable === 'CTM_TEST_RESULT_PATH' ? 'ctm' : 'memda'], path.join(dirs[EXPECTED.findIndex(([name]) => name === phase)], 'result.json'),
      `${phase} must route ${variable} to its own canonical result.json`);
    const other = variable === 'CTM_TEST_RESULT_PATH' ? 'memda' : 'ctm';
    assert.equal(row[other], null, `${phase} must not start the other project's variable: ${result.stdout}`);
  }
  assert.match(result.stdout, /ORDINARY_PREFIX rc=0 prefix=\[export CTM_TEST_RESULT_PATH=/, result.stdout);
  assert.ok(rows.includes(`ORDINARY=${path.join(dirs[0], 'result.json')}`),
    `an ordinary run (no explicit root) still routes the phase to <invocationDir>/result.json: ${result.stdout}`);
  assert.ok(rows.includes('NONPROJECT rc=0 prefix=[]'), result.stdout);
  assert.match(result.stdout, /UNPREPARED rc=[1-9]\d* prefix=\[\]/, result.stdout);
  assert.doesNotMatch(result.stdout, /FETCH_FAILED/, result.stdout);
  assert.equal(process.env.CTM_TEST_RESULT_PATH, parentResultEnv.ctm, 'the test process environment must stay untouched');
  assert.equal(process.env.MEMDA_TEST_RESULT_PATH, parentResultEnv.memda, 'the test process environment must stay untouched');
});