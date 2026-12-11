'use strict';

// tools/test-bundle-entry.js is the child a bundle
// attempt spawns -- it must produce exactly the TAP shape
// tools/test-process-launcher.js's parseBundleMembers() depends on: a depth-0
// `ok N - <rel>` / `not ok N - <rel>` row per member (node's own describe()
// summary line), with each member's own hooks (before/after) scoped to its OWN
// describe() block, never leaking into a sibling member in the same bundle.

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { execFileSync, spawn, spawnSync } = require('node:child_process');

const { writeBundleStub } = require('../tools/test-process-launcher');
const { REPO_ROOT, projectDirs } = require('../tools/lib-repo-layout');

function runBundle(root, files) {
 // The real launcher writes this same stub into the child's hermetic tmp root.
  const stub = writeBundleStub(root, { bundleId: 'b', rootDir: root, files });
 // NODE_TEST_CONTEXT is set by the OUTER `node --test` process running THIS test
 // file -- it must never leak into the grandchild's env (the same way
 // tools/test-fixture.js's explicitBaseEnv() already scrubs it in the real launcher
 // path), or node's own `--test` CLI thinks it is a nested worker and silently
 // skips running the bundle entirely.
  const { NODE_TEST_CONTEXT, ...childEnv } = process.env;
  try {
    return execFileSync(process.execPath, [
      '--test', '--test-concurrency=1', '--test-timeout=60000', '--test-reporter=tap', stub,
    ], { cwd: root, env: childEnv, encoding: 'utf8' });
  } catch (error) {
 // node --test exits non-zero when any test fails -- stdout still has the TAP.
    return error.stdout;
  }
}

test('test-bundle-entry.js emits one depth-0 TAP row per member, hooks scoped to their own describe()', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'bundle-entry-'));
  try {
    fs.writeFileSync(path.join(root, 'a.test.js'), [
      "const { test, before, after } = require('node:test');",
      'let flag = false;',
      "before(() => { flag = true; });",
      "after(() => { flag = false; });",
      "test('a depends on before', () => { if (!flag) throw new Error('before not scoped to this file'); });",
      "test('a fails', () => { throw new Error('boom'); });",
      '',
    ].join('\n'));
    fs.writeFileSync(path.join(root, 'b.test.js'), [
      "const { test } = require('node:test');",
 // No before() at all -- if a's hook leaked, `flag` would still be visible
 // here via some shared module state; it must not be.
      "test('b passes', () => { if (typeof flag !== 'undefined') throw new Error('leaked global'); });",
      '',
    ].join('\n'));

    const output = runBundle(root, ['a.test.js', 'b.test.js']);
    const lines = output.split('\n');
    const depth0 = lines.filter((line) => /^(not )?ok \d+ - /.test(line));
    assert.deepEqual(depth0.map((line) => line.replace(/^(not )?ok \d+ - /, '').trim()), ['a.test.js', 'b.test.js']);
    assert.match(depth0[0], /^not ok 1 - a\.test\.js$/);
    assert.match(depth0[1], /^ok 2 - b\.test\.js$/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('runBundle rejects a manifest without rootDir or a non-empty files[] before registering anything', () => {
  const { runBundle: run } = require('../tools/test-bundle-entry');
  assert.throws(() => run({}), /rootDir and a non-empty files/);
  assert.throws(() => run({ rootDir: '/x', files: [] }), /rootDir and a non-empty files/);
  assert.throws(() => run({ files: ['a.test.js'] }), /rootDir and a non-empty files/);
});

test('writeBundleStub inlines the manifest and reads no environment variable', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'bundle-stub-'));
  try {
    const stub = writeBundleStub(root, { bundleId: 'b', rootDir: root, files: ['a.test.js'] });
    const source = fs.readFileSync(stub, 'utf8');
    assert.match(source, /runBundle\(\{"bundleId":"b"/);
    assert.doesNotMatch(source, /process\.env/);
    assert.throws(() => writeBundleStub('', {}), /tmp root is required/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('a member that leaks a ref\'d handle makes the backstop exit 86 with a line naming the active resources', () => {
  const { NODE_TEST_CONTEXT, ...childEnv } = process.env;
  const spawnBundle = (root, files) => {
    const stub = writeBundleStub(root, { bundleId: 'leak', rootDir: root, files });
 // spawnSync's timeout kills the child if the backstop itself were broken.
    return spawnSync(process.execPath, [
      '--test', '--test-concurrency=1', '--test-timeout=60000', '--test-reporter=tap', stub,
    ], { cwd: root, env: childEnv, encoding: 'utf8', timeout: 30_000, killSignal: 'SIGKILL' });
  };
  const clean = ["const { test } = require('node:test');", "test('clean passes', () => {});", ''].join('\n');
  const leaky = [
    "const { test } = require('node:test');",
    "test('leaky passes but leaks a ref\\'d interval', () => { setInterval(() => {}, 60000); });",
    '',
  ].join('\n');
  const leakRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'bundle-leak-'));
  const cleanRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'bundle-clean-'));
  try {
    fs.writeFileSync(path.join(leakRoot, 'clean.test.js'), clean);
    fs.writeFileSync(path.join(leakRoot, 'leaky.test.js'), leaky);
    const leaked = spawnBundle(leakRoot, ['clean.test.js', 'leaky.test.js']);
    const combined = `${leaked.stdout}\n${leaked.stderr}`;
 // The stub child exits 86; `node --test` reports that as `exitCode: 86` on the failed
 // file row and exits non-zero itself (it never propagates 86 to its own status).
    assert.notEqual(leaked.status, 0, combined);
    assert.match(combined, /exitCode: 86\b/);
    assert.match(combined, /TEST_BUNDLE_CLEANUP_FAILED active=\{.*"Timeout":1/);
 // The unref'd backstop timer must not be counted as a leak.
    assert.doesNotMatch(combined, /"Timeout":[2-9]/);

    fs.writeFileSync(path.join(cleanRoot, 'clean.test.js'), clean);
    const ok = spawnBundle(cleanRoot, ['clean.test.js']);
    assert.equal(ok.status, 0, `stdout=${ok.stdout}\nstderr=${ok.stderr}`);
    assert.doesNotMatch(`${ok.stdout}\n${ok.stderr}`, /TEST_BUNDLE_CLEANUP_FAILED/);
  } finally {
    fs.rmSync(leakRoot, { recursive: true, force: true });
    fs.rmSync(cleanRoot, { recursive: true, force: true });
  }
});

// Spawn the real generated stub (the launcher writes the same file) with an explicit child
// env, and report the exit status with both streams. NODE_TEST_CONTEXT is set by the OUTER
// `node --test` running this file and must not leak into the grandchild (see runBundle above).
function spawnBundleSync(root, files, env = {}) {
  const stub = writeBundleStub(root, { bundleId: 'b', rootDir: root, files });
  const { NODE_TEST_CONTEXT, ...childEnv } = process.env;
  const result = spawnSync(process.execPath, [
    '--test', '--test-concurrency=1', '--test-timeout=60000', '--test-reporter=tap', stub,
  ], { cwd: root, env: { ...childEnv, ...env }, encoding: 'utf8', timeout: 30_000, killSignal: 'SIGKILL' });
  return { status: result.status, stdout: String(result.stdout || ''), stderr: String(result.stderr || '') };
}

// A fifo is the one path whose READ open blocks in the threadpool until a writer arrives, which
// is what keeps an `fs.promises` request genuinely in flight across the backstop's 1 s check
// (getActiveResourcesInfo() then names it `FSReqPromise`).
function makeFifo(dir, name) {
  const fifo = path.join(dir, name);
  execFileSync('mkfifo', [fifo]);
  return fifo;
}

// Spawn the generated stub DIRECTLY (as runBundleWithSlowReader does, so the child's own exit
// code is observable) and LEAVE IT RUNNING, so a caller can act while the child is blocked. A
// watchdog kills a child that never finishes, so a broken fixture cannot hang the suite.
function runBundleDirect(root, files, env = {}, watchdogMs = 25_000) {
  const stub = writeBundleStub(root, { bundleId: 'b', rootDir: root, files });
  const { NODE_TEST_CONTEXT, ...childEnv } = process.env;
  const child = spawn(process.execPath, [stub], {
    cwd: root, env: { ...childEnv, ...env }, stdio: ['ignore', 'pipe', 'pipe'],
  });
  let text = '';
  child.stdout.on('data', (chunk) => { text += chunk; });
  child.stderr.on('data', (chunk) => { text += chunk; });
  const watchdog = setTimeout(() => child.kill('SIGKILL'), watchdogMs);
  watchdog.unref();
  const done = new Promise((resolve) => {
    child.on('close', (code, signal) => {
      clearTimeout(watchdog);
      resolve({ code, signal, text });
    });
  });
  return { done, kill: () => child.kill('SIGKILL') };
}

// Open the fifo for writing from a SEPARATE process after `delayMs`, then close it. The delay
// must outlive the bundle child's cap report: a read-open blocked in the threadpool blocks that
// child's process teardown too, so the writer is what lets the child finish exiting 86.
function scheduleFifoWriter(fifo, delayMs) {
  const source = "const fs = require('node:fs'); "
    + `setTimeout(() => { const writer = fs.openSync(${JSON.stringify(fifo)}, 'w'); fs.closeSync(writer); }, ${delayMs});`;
  const helper = spawn(process.execPath, ['-e', source], { detached: true, stdio: 'ignore' });
  helper.unref();
  return helper;
}

test('a member whose fs request is still in flight at the check is not a cleanup failure once it settles', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'bundle-fsreq-'));
  try {
    const fifo = makeFifo(root, 'settle.fifo');
    fs.writeFileSync(path.join(root, 'fifo-reader.test.js'), [
      "const fs = require('node:fs');",
      "const test = require('node:test');",
      `const FIFO = ${JSON.stringify(fifo)};`,
      "test('reader starts an open that cannot complete yet', () => {",
      "  fs.promises.open(FIFO, 'r').then((handle) => handle.close()).catch(() => {});",
      '});',
      // ~2 s later a writer arrives and leaves: the request settles well inside the cap, so
      // the bundle must exit 0 with no report line at all. The timer is UNREF'd -- a ref'd one
      // would itself be a leftover the check reports, hiding what this case is about.
      "setTimeout(() => { const writer = fs.openSync(FIFO, 'w'); fs.closeSync(writer); }, 2000).unref();",
      '',
    ].join('\n'));

    const result = spawnBundleSync(root, ['fifo-reader.test.js']);
    const combined = `${result.stdout}\n${result.stderr}`;
    assert.equal(result.status, 0, combined);
    assert.doesNotMatch(combined, /TEST_BUNDLE_CLEANUP_FAILED/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('an fs request still in flight at the cap is reported as a cleanup failure, naming the request', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'bundle-fsreq-stuck-'));
  try {
    const fifo = makeFifo(root, 'stuck.fifo');
    fs.writeFileSync(path.join(root, 'fifo-waiting.test.js'), [
      "const fs = require('node:fs');",
      "const test = require('node:test');",
      `const FIFO = ${JSON.stringify(fifo)};`,
      "test('reader starts an open no writer answers in time', () => {",
      "  fs.promises.open(FIFO, 'r').then((handle) => handle.close()).catch(() => {});",
      '});',
      '',
    ].join('\n'));

    // Cap 1 ms: the backstop's FIRST check reports, because the request has not settled.
    const run = runBundleDirect(root, ['fifo-waiting.test.js'], { CTM_TEST_BUNDLE_DRAIN_CAP_MS: '1' });
    // The writer arrives only after that report -- the request did not settle inside the cap.
    // (It is also what lets the child complete its exit: a read-open blocked in the threadpool
    // blocks process teardown too, so without a writer the child would have to be killed and
    // its exit code would never be observable.)
    const writer = scheduleFifoWriter(fifo, 6000);
    try {
      const { code, text } = await run.done;
      assert.match(text, /TEST_BUNDLE_CLEANUP_FAILED active=\{.*"FSReqPromise":1/);
      assert.equal(code, 86, `expected exit 86; tail=${text.slice(-2000)}`);
    } finally {
      writer.kill();
      run.kill();
    }
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

// The bundle process's OWN stdout pipe is not a leak. Spawn the stub directly (not
// through `node --test`, which buffers its child and hides the backpressure) and
// refuse to read its stdout for longer than the 1 s grace: a member that emits a
// burst larger than the 64 KiB pipe buffer leaves a write in flight, which is what
// `{"SimpleWriteWrap":1,"PipeWrap":2}` names.
function runBundleWithSlowReader(root, files, holdMs) {
  const stub = writeBundleStub(root, { bundleId: 'slow', rootDir: root, files });
  const { NODE_TEST_CONTEXT, ...childEnv } = process.env;
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [stub], { cwd: root, env: childEnv, stdio: ['ignore', 'pipe', 'pipe'] });
    const chunks = [];
    let stderr = '';
    child.stderr.on('data', (d) => { stderr += d; });
    child.stdout.pause();
    const holdTimer = setTimeout(() => {
      child.stdout.on('data', (d) => chunks.push(d));
      child.stdout.resume();
    }, holdMs);
    child.on('close', (code, signal) => {
      clearTimeout(holdTimer);
      resolve({ code, signal, stdout: Buffer.concat(chunks).toString('utf8'), stderr });
    });
  });
}

const noisyMember = [
  "const { test } = require('node:test');",
  "test('noisy but leak-free', () => { process.stdout.write('x'.repeat(1024 * 1024)); });",
  '',
].join('\n');

test("a bundle whose own stdio is slow to drain is not reported as a leak and exits 0", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'bundle-slow-'));
  try {
    fs.writeFileSync(path.join(root, 'noisy.test.js'), noisyMember);
    const result = await runBundleWithSlowReader(root, ['noisy.test.js'], 2_500);
    const combined = `${result.stdout}\n${result.stderr}`;
    assert.equal(result.code, 0, `expected a clean exit; tail=${combined.slice(-2000)}`);
    assert.doesNotMatch(combined, /TEST_BUNDLE_CLEANUP_FAILED/);
 // The burst must be flushed in full; the pre-fix backstop exited 86 mid-flush
 // (a truncated TAP stream is the failure this guards against).
    assert.ok(result.stdout.length > 900_000, `expected the full burst to be read, got ${result.stdout.length} bytes`);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("a real ref'd handle is still reported even while the stdio pipe is slow to drain", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'bundle-slow-leak-'));
  try {
    fs.writeFileSync(path.join(root, 'leaky.test.js'), [
      "const { test } = require('node:test');",
      "test('noisy and leaky', () => { process.stdout.write('y'.repeat(1024 * 1024)); setInterval(() => {}, 60_000); });",
      '',
    ].join('\n'));
    const result = await runBundleWithSlowReader(root, ['leaky.test.js'], 2_500);
    const combined = `${result.stdout}\n${result.stderr}`;
    assert.equal(result.code, 86, `expected exit 86; tail=${combined.slice(-2000)}`);
 // Excluding our own stdio must never swallow a genuine leak.
    assert.match(combined, /TEST_BUNDLE_CLEANUP_FAILED active=\{.*"Timeout":1/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------------------------
// Per-member module isolation: the fixtures below require the REAL project lib modules by
// ABSOLUTE path (they are run as the bundle members a temp dir holds), and reproduce the two
// recorded sibling-contamination reds: a module-level registry (hub-bridge OPS) and a load-time
// destructure of a stubbable dependency (responses-face <- upstream-http).
// ---------------------------------------------------------------------------------------------

const CTM_DIR = path.join(REPO_ROOT, projectDirs().ctm);
const CTM_LIB = path.join(CTM_DIR, 'lib');
// The launcher passes the project dir as rootDir; only modules under it are isolated.
// The fixture members live in a temp dir, so they are named relative to CTM_DIR.
const ctmRel = (dir, names) => names.map(name => path.relative(CTM_DIR, path.join(dir, name)));

// Spawns the real `node --test` bundle child on the stub the launcher writes, and returns the full
// result (status included) so a caller can assert on a member FAILING.
function runBundleChild(root, manifest) {
  const stub = writeBundleStub(root, manifest);
  const { NODE_TEST_CONTEXT, ...childEnv } = process.env;
  const result = spawnSync(process.execPath, [
    '--test', '--test-concurrency=1', '--test-timeout=60000', '--test-reporter=tap', stub,
  ], { cwd: root, env: childEnv, encoding: 'utf8', timeout: 60_000, killSignal: 'SIGKILL' });
  const stdout = result.stdout || '';
  const stderr = result.stderr || '';
  return { status: result.status, stdout, stderr, combined: `${stdout}\n${stderr}` };
}

// Like runBundleChild, but writes the child stub itself so a `preamble` (e.g. a Base global
// the runBundle snapshot must treat as shared) runs in the child BEFORE runBundle() does.
function runBundleStubChild(root, manifest, preamble) {
  const stubPath = path.join(root, '__globals-stub.js');
  fs.writeFileSync(stubPath, [
    "'use strict';",
    preamble,
    `require(${JSON.stringify(require.resolve('../tools/test-bundle-entry'))}).runBundle(${JSON.stringify(manifest)});`,
    '',
  ].join('\n'));
  const { NODE_TEST_CONTEXT, ...childEnv } = process.env;
  const result = spawnSync(process.execPath, [
    '--test', '--test-concurrency=1', '--test-timeout=60000', '--test-reporter=tap', stubPath,
  ], { cwd: root, env: childEnv, encoding: 'utf8', timeout: 60_000, killSignal: 'SIGKILL' });
  const stdout = result.stdout || '';
  const stderr = result.stderr || '';
  return { status: result.status, stdout, stderr, combined: `${stdout}\n${stderr}` };
}

// Pair H (hub-bridge): "victim" registers its OWN `landing.forward` stub at top level and asserts
// the registry serves it; "patcher" (SECOND, the clobbering order) requires the same real module
// and registers a different def at top level. Sharing one module instance, the patcher wins.
function writeHubBridgePair(root) {
  const hubBridge = JSON.stringify(path.join(CTM_LIB, 'hub-bridge.js'));
  fs.writeFileSync(path.join(root, 'victim.test.js'), [
    "'use strict';",
    "const test = require('node:test');",
    "const assert = require('node:assert/strict');",
    `const hubBridge = require(${hubBridge});`,
    "hubBridge.registerOp('landing.forward', { tier: 'none', run: async () => ({ from: 'victim' }) });",
    "test('victim: the registry serves the victim stub', async () => {",
    "  const out = await hubBridge.runLocalOp('landing.forward', {}, { machineInstanceId: 'm1', callerSessionId: 's1', via: 'test' });",
    "  assert.deepEqual(out, { ok: true, result: { from: 'victim' } });",
    "});",
    '',
  ].join('\n'));
  fs.writeFileSync(path.join(root, 'patcher.test.js'), [
    "'use strict';",
    "const test = require('node:test');",
    "const assert = require('node:assert/strict');",
    `const hubBridge = require(${hubBridge});`,
    "hubBridge.registerOp('landing.forward', { tier: 'none', run: async () => ({ from: 'patcher-real' }) });",
    "test('patcher: registers its own landing.forward', () => {",
    "  assert.ok(hubBridge.listOps().includes('landing.forward'));",
    "});",
    '',
  ].join('\n'));
}

// Pair R (Anthropic face): "early" (FIRST) requires the real face, binding its load-time
// destructure of upstream-http.upstreamRequest to the real dialer; "stubber" replaces that export
// and requires the face, then drives the smallest real passthrough path and proves the upstream
// call reached ITS stub.
//
// Made responses-face.js hold the upstream-http MODULE (so a stub installed after the load
// still takes effect) and changed its own test to pin that seam; responses-face can therefore no
// longer show this hazard. The Anthropic face is its peer module that still destructures
// `upstreamRequest` at load (lib/model-proxy/anthropic-face.js:27), so it carries the pair now.
function writeAnthropicFacePair(root) {
  const upstreamHttp = JSON.stringify(path.join(CTM_LIB, 'model-proxy', 'upstream-http.js'));
  const routes = JSON.stringify(path.join(CTM_LIB, 'model-proxy', 'routes.js'));
  const face = JSON.stringify(path.join(CTM_LIB, 'model-proxy', 'anthropic-face.js'));
  fs.writeFileSync(path.join(root, 'early.test.js'), [
    "'use strict';",
    "const test = require('node:test');",
    "const assert = require('node:assert/strict');",
    `const face = require(${face});`,
    "test('early: loads the real anthropic-face', () => {",
    "  assert.equal(typeof face.handle, 'function');",
    "});",
    '',
  ].join('\n'));
  fs.writeFileSync(path.join(root, 'stubber.test.js'), [
    "'use strict';",
    "const test = require('node:test');",
    "const assert = require('node:assert/strict');",
    "const { Readable } = require('node:stream');",
    `const upstreamHttp = require(${upstreamHttp});`,
    "let stubCalls = 0;",
    "upstreamHttp.upstreamRequest = async () => {",
    "  stubCalls += 1;",
    "  return { status: 200, headers: { 'content-type': 'application/json' }, body: Readable.from([Buffer.from('{\"ok\":true}')]) };",
    "};",
    `const routes = require(${routes});`,
    "routes.workerCapabilityForModel = () => ({ invalid: false });",
    "routes.selectUpstream = () => ({ mode: 'passthrough' });",
    `const face = require(${face});`,
    "test('stubber: the face reaches this file\\'s upstream stub', async () => {",
    "  const chunks = [];",
    "  const res = { statusCode: null, writeHead(status) { this.statusCode = status; }, write(c) { chunks.push(Buffer.from(c)); }, end() {} };",
    "  const req = { method: 'POST', headers: {}, url: '/v1/messages' };",
    "  await face.handle(req, res, {",
    "    route: { alias: 'r', baseUrl: 'http://127.0.0.1:1/v1', headers: {}, upstreamApis: ['anthropic'] },",
    "    pathSuffix: '/v1/messages',",
    "    body: { model: 'm' },",
    "    rawBody: Buffer.from('{}'),",
    "    signal: undefined, onAbort: undefined, telemetry: null,",
    "  });",
    "  assert.equal(stubCalls, 1, 'the upstream dial must be this file\\'s stub');",
    "  assert.equal(res.statusCode, 200);",
    "});",
    '',
  ].join('\n'));
}

test('Pair H: a sibling that registers the real landing.forward clobbers the victim WITHOUT isolation, never WITH it', () => {
  const shared = fs.mkdtempSync(path.join(os.tmpdir(), 'bundle-hub-shared-'));
  const isolated = fs.mkdtempSync(path.join(os.tmpdir(), 'bundle-hub-iso-'));
  try {
    writeHubBridgePair(shared);
    writeHubBridgePair(isolated);

 // Escape hatch: `isolate: false` is today's shared-cache behaviour.
    const off = runBundleChild(shared, { bundleId: 'h', rootDir: shared, files: ['victim.test.js', 'patcher.test.js'], isolate: false });
    assert.match(off.combined, /^not ok 1 - victim\.test\.js$/m, off.combined);
    assert.match(off.combined, /^ok 2 - patcher\.test\.js$/m, off.combined);
    assert.notEqual(off.status, 0, 'the clobbered victim must fail the child');

 // Default (isolation on): each member owns its hub-bridge instance. rootDir is
 // CTM_DIR here, so the member rows carry the temp dir's `../../tmp/...` path; match
 // the basename at the END of the depth-0 row (still strict on ok and the member number).
    const on = runBundleChild(isolated, { bundleId: 'h', rootDir: CTM_DIR, files: ctmRel(isolated, ['victim.test.js', 'patcher.test.js']) });
    assert.match(on.combined, /^ok 1 - .*victim\.test\.js$/m, on.combined);
    assert.match(on.combined, /^ok 2 - .*patcher\.test\.js$/m, on.combined);
    assert.equal(on.status, 0, on.combined);
  } finally {
    fs.rmSync(shared, { recursive: true, force: true });
    fs.rmSync(isolated, { recursive: true, force: true });
  }
});

test('Pair R: a sibling that caches the Anthropic face bound to the real dialer breaks the stubber WITHOUT isolation, never WITH it', () => {
  const shared = fs.mkdtempSync(path.join(os.tmpdir(), 'bundle-face-shared-'));
  const isolated = fs.mkdtempSync(path.join(os.tmpdir(), 'bundle-face-iso-'));
  try {
    writeAnthropicFacePair(shared);
    writeAnthropicFacePair(isolated);

    const off = runBundleChild(shared, { bundleId: 'r', rootDir: shared, files: ['early.test.js', 'stubber.test.js'], isolate: false });
    assert.match(off.combined, /^ok 1 - early\.test\.js$/m, off.combined);
    assert.match(off.combined, /^not ok 2 - stubber\.test\.js$/m, off.combined);
    assert.notEqual(off.status, 0, 'the bypassed stubber must fail the child');

 // Same as Pair H: rootDir is CTM_DIR, so match each member's basename at the END
 // of its depth-0 row rather than the whole (temp-dir-relative) name.
    const on = runBundleChild(isolated, { bundleId: 'r', rootDir: CTM_DIR, files: ctmRel(isolated, ['early.test.js', 'stubber.test.js']) });
    assert.match(on.combined, /^ok 1 - .*early\.test\.js$/m, on.combined);
    assert.match(on.combined, /^ok 2 - .*stubber\.test\.js$/m, on.combined);
    assert.equal(on.status, 0, on.combined);
  } finally {
    fs.rmSync(shared, { recursive: true, force: true });
    fs.rmSync(isolated, { recursive: true, force: true });
  }
});

test('a test-file delete require.cache[key] still works under isolation (the cache object is never replaced)', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'bundle-del-cache-'));
  try {
    fs.writeFileSync(path.join(root, 'proj.js'), [
      "'use strict';",
      "globalThis.__PROJ_LOADS__ = (globalThis.__PROJ_LOADS__ || 0) + 1;",
      "module.exports = { load: globalThis.__PROJ_LOADS__ };",
      '',
    ].join('\n'));
    fs.writeFileSync(path.join(root, 'reload.test.js'), [
      "'use strict';",
      "const test = require('node:test');",
      "const assert = require('node:assert/strict');",
      "const Module = require('node:module');",
      "const projPath = require.resolve('./proj.js');",
      "const first = require('./proj.js');",
      "const loadsAfterFirst = globalThis.__PROJ_LOADS__;",
      "test('delete + re-require yields a fresh instance on the live cache', () => {",
      "  assert.equal(require.cache, Module._cache, 'require.cache must be the live Module._cache object');",
      "  assert.ok(require.cache[projPath], 'the project module is installed under isolation');",
      "  delete require.cache[projPath];",
      "  assert.equal(require.cache[projPath], undefined, 'the delete took effect on the live cache');",
      "  const second = require('./proj.js');",
      "  assert.notEqual(second, first);",
      "  assert.equal(second.load, loadsAfterFirst + 1, 'the module body ran again');",
      "});",
      '',
    ].join('\n'));
    const run = runBundleChild(root, { bundleId: 'd', rootDir: root, files: ['reload.test.js'] });
    assert.match(run.combined, /^ok 1 - reload\.test\.js$/m, run.combined);
    assert.equal(run.status, 0, run.combined);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('node_modules modules stay SHARED across isolated members (never re-instantiated per member)', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'bundle-nm-shared-'));
  try {
    const pkgDir = path.join(root, 'node_modules', 'sharedpkg');
    fs.mkdirSync(pkgDir, { recursive: true });
 // A module-level counter object: an isolated (per-member) instance would reset it.
    fs.writeFileSync(path.join(pkgDir, 'index.js'), [
      "'use strict';",
      "module.exports = { state: { n: 0 } };",
      '',
    ].join('\n'));
    const pkg = JSON.stringify(path.join(pkgDir, 'index.js'));
    fs.writeFileSync(path.join(root, 'inc.test.js'), [
      "'use strict';",
      "const test = require('node:test');",
      `const pkg = require(${pkg});`,
      "test('inc bumps the shared package', () => { pkg.state.n += 1; });",
      '',
    ].join('\n'));
    fs.writeFileSync(path.join(root, 'check.test.js'), [
      "'use strict';",
      "const test = require('node:test');",
      "const assert = require('node:assert/strict');",
      `const pkg = require(${pkg});`,
      "test('check sees the sibling\\'s mutation on the SHARED instance', () => {",
      "  assert.equal(pkg.state.n, 1);",
      "});",
      '',
    ].join('\n'));
    const run = runBundleChild(root, { bundleId: 'n', rootDir: root, files: ['inc.test.js', 'check.test.js'] });
    assert.match(run.combined, /^ok 1 - inc\.test\.js$/m, run.combined);
    assert.match(run.combined, /^ok 2 - check\.test\.js$/m, run.combined);
    assert.equal(run.status, 0, run.combined);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('a module OUTSIDE rootDir stays SHARED across isolated members (only project modules are isolated)', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'bundle-outside-root-'));
 // The counter lives in a SIBLING temp dir, outside the project rootDir the launcher
 // passes. `isIsolatableKey` only isolates keys under rootDir, so this module stays on
 // the shared cache -- the mirror of the node_modules-shared test.
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'bundle-outside-shared-'));
  try {
    fs.writeFileSync(path.join(outside, 'counter.js'), [
      "'use strict';",
      "module.exports = { state: { n: 0 } };",
      '',
    ].join('\n'));
    const counter = JSON.stringify(path.join(outside, 'counter.js'));
    fs.writeFileSync(path.join(root, 'inc.test.js'), [
      "'use strict';",
      "const test = require('node:test');",
      `const counter = require(${counter});`,
      "test('inc bumps the outside module', () => { counter.state.n += 1; });",
      '',
    ].join('\n'));
    fs.writeFileSync(path.join(root, 'check.test.js'), [
      "'use strict';",
      "const test = require('node:test');",
      "const assert = require('node:assert/strict');",
      `const counter = require(${counter});`,
      "test('check sees the sibling\\'s mutation on the SHARED instance', () => {",
      "  assert.equal(counter.state.n, 1);",
      "});",
      '',
    ].join('\n'));
    const run = runBundleChild(root, { bundleId: 'o', rootDir: root, files: ['inc.test.js', 'check.test.js'] });
    assert.match(run.combined, /^ok 1 - inc\.test\.js$/m, run.combined);
    assert.match(run.combined, /^ok 2 - check\.test\.js$/m, run.combined);
    assert.equal(run.status, 0, run.combined);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
    fs.rmSync(outside, { recursive: true, force: true });
  }
});

test('isolation keeps the depth-0 TAP member rows and the leak backstop unchanged', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'bundle-iso-backstop-'));
  try {
    fs.writeFileSync(path.join(root, 'clean.test.js'), [
      "const { test } = require('node:test');",
      "test('clean passes', () => {});",
      '',
    ].join('\n'));
    fs.writeFileSync(path.join(root, 'leaky.test.js'), [
      "const { test } = require('node:test');",
      "test('leaky passes but leaks a ref\\'d interval', () => { setInterval(() => {}, 60_000); });",
      '',
    ].join('\n'));
    const run = runBundleChild(root, { bundleId: 'b', rootDir: root, files: ['clean.test.js', 'leaky.test.js'] });
 // Both members report (plan intact) and the leak is still named by the backstop.
    assert.match(run.combined, /^ok 1 - clean\.test\.js$/m, run.combined);
    assert.match(run.combined, /TEST_BUNDLE_CLEANUP_FAILED active=\{.*"Timeout":1/);
    assert.doesNotMatch(run.combined, /"Timeout":[2-9]/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------------------------
// Per-member GLOBAL isolation: a UMD factory assigns itself to a process global on load,
// and its consumer prefers that global over its own `require` -- exactly
// public/js/terminal-projection-writer.js (`root.TerminalProjectionWriter = api`) read by
// public/js/state-sync-client/init/01.js (`globalThis.TerminalProjectionWriter || require(...)`).
// ---------------------------------------------------------------------------------------------

// "setter" installs the UMD global (a DIFFERENT module instance from the consumer's fallback, so
// the stale-global preference is observable even on the shared cache); "consumer" captures the
// global if present, else its own `./foo`.
function writeGlobalPreferencePair(root) {
  fs.writeFileSync(path.join(root, 'setter.js'), [
    "'use strict';",
    "const api = { greet: () => 'setter-real' };",
    'module.exports = api;',
    'globalThis.Foo = api;',
    '',
  ].join('\n'));
  fs.writeFileSync(path.join(root, 'foo.js'), [
    "'use strict';",
    "module.exports = { greet: () => 'consumer-real' };",
    '',
  ].join('\n'));
  fs.writeFileSync(path.join(root, 'consumer.js'), [
    "'use strict';",
    "const foo = globalThis.Foo || require('./foo');",
    'module.exports = { greet: () => foo.greet() };',
    '',
  ].join('\n'));
  fs.writeFileSync(path.join(root, 'a.test.js'), [
    "'use strict';",
    "const test = require('node:test');",
    "require('./setter');",
    "test('a: installs the umd global', () => {});",
    '',
  ].join('\n'));
  fs.writeFileSync(path.join(root, 'b.test.js'), [
    "'use strict';",
    "const test = require('node:test');",
    "const assert = require('node:assert/strict');",
    "const consumer = require('./consumer');",
    "const foo = require('./foo');",
    "test('b: the consumer reaches this member\\'s own foo stub', () => {",
    "  foo.greet = () => 'stubbed';",
    "  assert.equal(consumer.greet(), 'stubbed');",
    '});',
    '',
  ].join('\n'));
}

test('globals: a sibling\'s UMD global captures the next member\'s consumer WITHOUT isolation, never WITH it', () => {
  const shared = fs.mkdtempSync(path.join(os.tmpdir(), 'bundle-glob-shared-'));
  const isolated = fs.mkdtempSync(path.join(os.tmpdir(), 'bundle-glob-iso-'));
  try {
    writeGlobalPreferencePair(shared);
    writeGlobalPreferencePair(isolated);

 // Escape hatch: `isolate: false` shares globalThis (and the cache) -- member A's `globalThis.Foo`
 // is what member B's consumer captures, so B's stub on its own `./foo` is never seen.
    const off = runBundleChild(shared, { bundleId: 'g', rootDir: shared, files: ['a.test.js', 'b.test.js'], isolate: false });
    assert.match(off.combined, /^ok 1 - a\.test\.js$/m, off.combined);
    assert.match(off.combined, /^not ok 2 - b\.test\.js$/m, off.combined);
    assert.notEqual(off.status, 0, 'the stale-global consumer must fail the child');

 // Isolation on: member B collects against a clean globalThis, so its consumer falls back to its
 // OWN `./foo` and the stub is seen. rootDir is the temp dir, so the member rows are plain names.
    const on = runBundleChild(isolated, { bundleId: 'g', rootDir: isolated, files: ['a.test.js', 'b.test.js'] });
    assert.match(on.combined, /^ok 1 - a\.test\.js$/m, on.combined);
    assert.match(on.combined, /^ok 2 - b\.test\.js$/m, on.combined);
    assert.equal(on.status, 0, on.combined);
  } finally {
    fs.rmSync(shared, { recursive: true, force: true });
    fs.rmSync(isolated, { recursive: true, force: true });
  }
});

test('globals: a member global is dropped before the next member, a base global survives, and a non-configurable global never throws', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'bundle-glob-scope-'));
  try {
    fs.writeFileSync(path.join(root, 'a.test.js'), [
      "'use strict';",
      "const test = require('node:test');",
      "const assert = require('node:assert/strict');",
      "globalThis.__MEMBER_A_GLOBAL__ = 'a';",
 // Non-configurable: it CANNOT be deleted or redefined, so the harness must skip it --
 // never throw -- and leave it visible. Its only job here is to prove that.
      "Object.defineProperty(globalThis, '__MEMBER_A_FROZEN__', { value: 'frozen', configurable: false, writable: false });",
      "test('a: installs a configurable and a non-configurable global', () => {",
      "  assert.equal(globalThis.__MEMBER_A_GLOBAL__, 'a');",
      "  assert.equal(globalThis.__MEMBER_A_FROZEN__, 'frozen');",
      "  assert.equal(globalThis.__BUNDLE_BASE_GLOBAL__, 'base', 'the base global is visible to every member');",
      '});',
      '',
    ].join('\n'));
    fs.writeFileSync(path.join(root, 'b.test.js'), [
      "'use strict';",
      "const test = require('node:test');",
      "const assert = require('node:assert/strict');",
      "test('b: member A\\'s global is gone, the base global survives, collection did not throw', () => {",
      "  assert.equal(typeof globalThis.__MEMBER_A_GLOBAL__, 'undefined', 'a member global must not leak into the next member');",
      "  assert.equal(globalThis.__BUNDLE_BASE_GLOBAL__, 'base');",
      '});',
      '',
    ].join('\n'));
 // __BUNDLE_BASE_GLOBAL__ is set BEFORE runBundle, so it is in the base set: never touched.
    const run = runBundleStubChild(root, { bundleId: 's', rootDir: root, files: ['a.test.js', 'b.test.js'] }, "globalThis.__BUNDLE_BASE_GLOBAL__ = 'base';");
    assert.match(run.combined, /^ok 1 - a\.test\.js$/m, run.combined);
    assert.match(run.combined, /^ok 2 - b\.test\.js$/m, run.combined);
    assert.doesNotMatch(run.combined, /^not ok /m, run.combined);
    assert.equal(run.status, 0, run.combined);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('globals: a global a SHARED (out-of-rootDir) module sets on first load survives every member', () => {
 // A module OUTSIDE rootDir stays on the cache and is never re-evaluated: a global it installs on
 // its first load must NOT be cleared between members, or a later member that relies on it breaks.
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'bundle-glob-shared-lib-'));
  const sharedDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bundle-glob-shared-src-'));
  try {
    fs.writeFileSync(path.join(sharedDir, 'shared-lib.js'), [
      "'use strict';",
      "module.exports = { tag: 'shared' };",
      'globalThis.SharedThing = module.exports;',
      '',
    ].join('\n'));
    const sharedAbs = JSON.stringify(path.join(sharedDir, 'shared-lib.js'));
    fs.writeFileSync(path.join(root, 'a.test.js'), [
      "'use strict';",
      "const test = require('node:test');",
      "const assert = require('node:assert/strict');",
      `const shared = require(${sharedAbs});`,
      "test('a: loads the shared lib, which installs globalThis.SharedThing', () => {",
      '  assert.equal(globalThis.SharedThing, shared);',
      '});',
      '',
    ].join('\n'));
    fs.writeFileSync(path.join(root, 'b.test.js'), [
      "'use strict';",
      "const test = require('node:test');",
      "const assert = require('node:assert/strict');",
 // Cached: the module body does NOT run again, so it does not re-install the global.
      `const shared = require(${sharedAbs});`,
      "test('b: the shared module\\'s global survived (the module is never re-evaluated)', () => {",
      "  assert.equal(globalThis.SharedThing, shared, 'a shared module\\'s global must not be cleared between members');",
      '});',
      '',
    ].join('\n'));
    const run = runBundleChild(root, { bundleId: 'sh', rootDir: root, files: ['a.test.js', 'b.test.js'] });
    assert.match(run.combined, /^ok 1 - a\.test\.js$/m, run.combined);
    assert.match(run.combined, /^ok 2 - b\.test\.js$/m, run.combined);
    assert.equal(run.status, 0, run.combined);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
    fs.rmSync(sharedDir, { recursive: true, force: true });
  }
});
