'use strict';

// tools/test-timing-lint.js counts TM-1/TM-2/TM-3/TM-5/TM-6 per project, fails when a fixture adds one
// site (naming file:line), scans helpers, and exempts only mock-timer TM-1/TM-3 and fake-clock TM-2.

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const LINT = path.resolve(__dirname, '..', 'tools', 'test-timing-lint.js');
let tmpRoot;

before(() => {
  tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'test-timing-lint-'));
});
after(() => {
  fs.rmSync(tmpRoot, { recursive: true, force: true });
});

function makeProject(name, files) {
  const root = path.join(tmpRoot, name);
  for (const [rel, body] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
    fs.writeFileSync(path.join(root, rel), body);
  }
  return root;
}

function lint(root, ...args) {
  return spawnSync(process.execPath, [LINT, '--project-root', root, '--baseline', path.join(root, 'lint', 'test-timing-baseline.json'), ...args], { encoding: 'utf8' });
}

function counts(root) {
  const run = lint(root, '--report');
  assert.equal(run.status, 0, run.stderr);
  const m = /TM-1=(\d+) TM-2=(\d+) TM-3=(\d+) TM-5=(\d+) TM-6=(\d+) KEEP=(\d+)/.exec(run.stdout);
  assert.ok(m, `counts line not found:\n${run.stdout}`);
  return { 'TM-1': Number(m[1]), 'TM-2': Number(m[2]), 'TM-3': Number(m[3]), 'TM-5': Number(m[4]), 'TM-6': Number(m[5]), 'KEEP': Number(m[6]) };
}

const SLEEP = "await new Promise((resolve) => setTimeout(resolve, 50));\n";
const CLOCK = "assert.ok(Date.now() - startedAt < 500);\n";
const OPTS = "test('x', { timeout: 5000 }, async () => {});\n";

test('each rule counts its violating form', () => {
  const root = makeProject('forms', {
    'tests/h7a.test.js': `async function f() {\n  ${SLEEP}}\n`,
    'tests/h7b.test.js': 'async function f() {\n  await sleep(100);\n  await delay(25);\n}\n',
    'tests/h7c.test.js': "async function f() {\n  await new Promise(r => { setTimeout(() => { r(); }, 40); });\n}\n",
    'tests/h8a.test.js': `function f() {\n  ${CLOCK}}\n`,
    'tests/h8b.test.js': 'function f() {\n  assert.ok(elapsedMs <= 250);\n  assert.ok(took < 10);\n}\n',
    'tests-integration/h9.test.js': OPTS,
  });
  assert.deepEqual(counts(root), { 'TM-1': 4, 'TM-2': 3, 'TM-3': 1, 'TM-5': 0, 'TM-6': 0, 'KEEP': 0 });
});

test('allowed forms are not counted', () => {
  const root = makeProject('allowed', {
 // short sleeps, non-resolver timers, lower bounds, non-clock bounds, timeouts at/above the hang guard, masked text
    'tests/benign.test.js': [
      'setTimeout(resolve, 10);',
      'setTimeout(() => flush(), 500);',
      'assert.ok(count < 5);',
      'assert.ok(waited >= 900);',
      "test('x', { timeout: 54_000 }, async () => {});",
      "test('y', { timeout: 60_000 }, async () => {});",
      "const note = 'await sleep(500); assert.ok(elapsed < 5)'; // sleep(500)",
    ].join('\n') + '\n',
 // a mock-timer file is exempt from the timer lints
    'tests/mock.test.js': `t.mock.timers.enable({ apis: ['setTimeout'] });\n${SLEEP}${OPTS}`,
  });
  assert.deepEqual(counts(root), { 'TM-1': 0, 'TM-2': 0, 'TM-3': 0, 'TM-5': 0, 'TM-6': 0, 'KEEP': 0 });
});

test('counts a per-test timeout below the file tier hang guard, not only below 10 s', () => {
  const root = makeProject('tm3-guard', {
    'tests/unit.test.js': "test('a', { timeout: 20_000 }, async () => {});\ntest('b', { timeout: 27_000 }, async () => {});\n",
    'tests-integration/int.test.js': "test('c', { timeout: 120_000 }, async () => {});\ntest('d', { timeout: 135_000 }, async () => {});\n",
  });
  const run = lint(root, '--report');
  assert.equal(run.status, 0, run.stderr);
  assert.deepEqual(sitesOf(run.stdout, 'tests/unit.test.js'), ['tests/unit.test.js:1 TM-3']);
  assert.deepEqual(sitesOf(run.stdout, 'tests-integration/int.test.js'), ['tests-integration/int.test.js:1 TM-3']);
});

test('a /* settle: */ comment no longer exempts a sleep', () => {
  const root = makeProject('settle', {
    'tests/settle.test.js': `${SLEEP.trimEnd()} /* settle: nothing must arrive */\n/* settle: still nothing */\n${SLEEP}`,
  });
  assert.equal(counts(root)['TM-1'], 2);
});

test('counts helper sleeps, waitMs, bare wait() and busy-waits, not waitFor or short sleeps', () => {
  const root = makeProject('tm1-forms', {
    'tests/pos.test.js': [
      'await sleep(50);',
      'await waitMs(300);',
      'await wait(100);',
      'await settle(1_000);',
      'while (Date.now() < until) {}',
      'while (performance.now() < deadline) { spin(); }',
      'await timers.setTimeout(40);',
    ].join('\n') + '\n',
    'tests/neg.test.js': [
      'await sleep(10);',
      'await waitMs(ms);',
      'await waitFor(() => ready, { label: "x" });',
      'await waitForX(100);',
      'await waitForExit(child, 300);',
      'while (Date.now() - start > 5) {}',
      'while (pending.length < 3) {}',
      'socket.setTimeout(5000);',
      'test.setTimeout(30_000);',
    ].join('\n') + '\n',
  });
  const run = lint(root, '--report');
  assert.equal(run.status, 0, run.stderr);
  for (const line of [1, 2, 3, 4, 5, 6, 7]) assert.match(run.stdout, new RegExp(`tests/pos\\.test\\.js:${line} TM-1`));
  assert.doesNotMatch(run.stdout, /tests\/neg\.test\.js/);
  assert.equal(counts(root)['TM-1'], 7);
});

test('counts CPU-time and timing-name bounds in both directions, including the reversed and expect forms', () => {
  const root = makeProject('tm2-forms', {
    'tests/pos.test.js': [
      'assert.ok(cpuMs < 50);',
      'assert.ok(stats.p99Ms <= 250, `p99`);',
      'assert.ok(50 > cpuMs);',
      'assert(lagMs <= 20);',
      'expect(result.wallMs).toBeLessThan(100);',
      'assert.ok(elapsed >= 900);',
      'assert(durationMs > 50);',
      'assert.ok(100 <= elapsedMs);',
      'expect(result.tookMs).toBeGreaterThanOrEqual(400);',
    ].join('\n') + '\n',
    'tests/neg.test.js': [
      'assert.ok(result.elapsedMs >= 0);',
      'assert.equal(report.durationMs, 250);',
      'assert.ok(rows < 50);',
      'assert.ok(5 > count);',
      'expect(rows.length).toBeLessThan(10);',
      'assert.ok(waited >= 900);',
      'assert.ok(elapsedMs > 0);',
      'assert.ok(0 <= latencyMs);',
      'expect(result.p95Ms).toBeGreaterThan(0);',
      'expect(count).toBeGreaterThan(5);',
      'const done = items.filter((x) => x > 100);',
    ].join('\n') + '\n',
  });
  const run = lint(root, '--report');
  assert.equal(run.status, 0, run.stderr);
  assert.doesNotMatch(run.stdout, /tests\/neg\.test\.js/);
  assert.equal(counts(root)['TM-2'], 9);
});

test('/* fake-clock: */ exempts a TM-2 lower bound the same way', () => {
  const site = '/* fake-clock: mock time */\nassert.ok(elapsedMs >= 1000);\n';
  const root = makeProject('fake-clock-lower', {
    'tests/mock.test.js': `t.mock.timers.enable({ apis: ['Date'] });\n${site}`,
    'tests/real.test.js': site,
  });
  const run = lint(root, '--report');
  assert.match(run.stdout, /tests\/real\.test\.js:2 TM-2/);
  assert.equal(counts(root)['TM-2'], 1);
});

test('/* fake-clock: */ exempts TM-2 only in a file on mock timers or an injected clock', () => {
  const site = '/* fake-clock: elapsed is mock time */\nassert.ok(elapsedMs < 100);\n';
  const root = makeProject('fake-clock', {
    'tests/mock.test.js': `t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });\n${site}`,
    'tests/injected.test.js': `const svc = create({ now: () => clock.t });\n${site}`,
    'tests/injected-timers.test.js': `const timers = { setTimeout(fn) { jobs.push(fn); } };\n${site}`,
    'tests/injected-timeout-fn.test.js': `waitFor(ready, { setTimeoutFn: fakeSetTimeout });\n${site}`,
    'tests/real-timeout-fn.test.js': `waitFor(ready, { setTimeoutFn: setTimeout });\n${site}`,
    'tests/real.test.js': site,
    'tests/mock-no-comment.test.js': "t.mock.timers.enable({ apis: ['Date'] });\nassert.ok(elapsedMs < 100);\n",
  });
  const run = lint(root, '--report');
  assert.equal(run.status, 0, run.stderr);
  assert.match(run.stdout, /tests\/real\.test\.js:2 TM-2/);
  assert.match(run.stdout, /tests\/real-timeout-fn\.test\.js:3 TM-2/, 'passing the real setTimeout injects no clock');
  assert.match(run.stdout, /tests\/mock-no-comment\.test\.js:2 TM-2/);
  assert.equal(counts(root)['TM-2'], 3);
});

test('/* fake-clock: */ on the line above exempts a TM-6 site in a file with injected timers, two lines above does not', () => {
  const root = makeProject('fake-clock-above', {
    'tests-integration/timers.test.js': [
      'const timers = { setTimeout(fn) { jobs.push(fn); }, clearTimeout() {} };',
      '/* fake-clock: injected timers only queue jobs */',
      'spawnIt({ timers, readyTimeoutMs: 1 });', // 3 exempt
      '/* fake-clock: too far above */',
      '',
      'spawnIt({ timers, readyTimeoutMs: 1 });', // 6
    ].join('\n') + '\n',
  });
  const run = lint(root, '--report');
  assert.equal(run.status, 0, run.stderr);
  assert.deepEqual(sitesOf(run.stdout, 'tests-integration/timers.test.js'), ['tests-integration/timers.test.js:6 TM-6']);
});

test('counts a wait deadline below the hang guard and a Promise.race timer, once per site', () => {
  const root = makeProject('tm5-forms', {
    'tests-integration/pos.test.js': [
      'await waitFor(() => ready, { timeoutMs: 5000, label: "ready" });',
      'await sharedWaitFor(() => gone, { timeoutMs: 2000 });',
      'await Promise.race([work(), new Promise((_, reject) => setTimeout(() => reject(new Error("t")), 30))]);',
      "const { waitFor: sharedWaitFor } = require('../../bin/wait-for');",
    ].join('\n') + '\n',
    'tests-integration/neg.test.js': [
      'await waitFor(() => ready, { label: "ready" });',
      'await waitFor(() => ready, { timeoutMs: 270_000 });',
      'await waitFor(() => ready, { timeoutMs: 0 });',
      'await Promise.race([work(), exited]);',
      'await Promise.race([work(), new Promise((r) => setTimeout(r, 600_000))]);',
      'const opts = { timeout: 50 };',
    ].join('\n') + '\n',
  });
  const run = lint(root, '--report');
  assert.equal(run.status, 0, run.stderr);
  for (const line of [1, 2, 3]) assert.match(run.stdout, new RegExp(`tests-integration/pos\\.test\\.js:${line} TM-5`));
  assert.doesNotMatch(run.stdout, /tests-integration\/neg\.test\.js/);
 // the race timer is a deadline, not also a TM-1 sleep; the waitFor key is TM-5, not also TM-6
  assert.deepEqual(counts(root), { 'TM-1': 0, 'TM-2': 0, 'TM-3': 0, 'TM-5': 3, 'TM-6': 0, 'KEEP': 0 });
});

test('a key nested in a wait predicate is neither TM-5 nor TM-6; only the options deadline is TM-5', () => {
  const root = makeProject('tm5-predicate', {
    'tests-e2e/proxy.test.js': [
      "await waitFor(() => proxySupervisor.waitForHealth({ port, timeoutMs: 500 }), { timeoutMs: 8000, label: 'proxy healthy' });",
      "await waitFor(() => fetch(url, { signal: AbortSignal.timeout(500) }).then((r) => r.ok), { label: 'up' });",
      'await waitFor(async () => (await client.call({ requestTimeoutMs: 200 })).ok);',
      "await expect.poll(() => probe({ timeoutMs: 100 }), { timeout: 5000 }).toBe(true);",
      "await expect(page.locator('#x')).toBeVisible({ timeout: 4000 });",
    ].join('\n') + '\n',
  });
  const run = lint(root, '--report');
  assert.equal(run.status, 0, run.stderr);
  const sites = run.stdout.split('\n').filter((line) => /TM-[56]$/.test(line)).map((line) => line.trim());
  assert.deepEqual(sites, [
    'tests-e2e/proxy.test.js:1 TM-5',
    'tests-e2e/proxy.test.js:4 TM-5',
    'tests-e2e/proxy.test.js:5 TM-5',
  ]);
});

test('compares against the file hang guard (unit 27 s, integration 135 s, env override injectable)', () => {
  const { scanSource } = require('../tools/test-timing-lint');
  const src = 'await waitFor(() => ready, { timeoutMs: 60_000 });\n';
  assert.equal(scanSource(src, { rel: 'tests/a.test.js' })['TM-5'].length, 0, '60 s >= unit guard 27 s');
  assert.equal(scanSource(src, { rel: 'tests-integration/a.test.js' })['TM-5'].length, 1, '60 s < integration guard 135 s');
  const five = 'await waitFor(() => ready, { timeoutMs: 5000 });\n';
  assert.equal(scanSource(five, { rel: 'tests-integration/a.test.js' })['TM-5'].length, 1);
  assert.equal(scanSource(five, { rel: 'tests-integration/a.test.js', env: { CTM_TEST_FILE_TIMEOUT_MS: '1000' } })['TM-5'].length, 0,
    '5000 >= a 900 ms guard from a 1000 ms file budget');
});

test('counts a short positional deadline passed to, or defaulted in, a same-file wait helper', () => {
  const root = makeProject('tm5-positional', {
    'tests-integration/pos.test.js': [
      'const EVENT_BUDGET_MS = 30_000;',
      'function waitForEvent(emitter, eventName, predicate = () => true, timeoutMs = EVENT_BUDGET_MS) {',
      '  return new Promise((resolve, reject) => {',
      '    const timer = setTimeout(() => reject(new Error(`Timed out waiting for ${eventName}`)), timeoutMs);',
      '    emitter.on(eventName, (msg) => { if (predicate(msg)) { clearTimeout(timer); resolve(msg); } });',
      '  });',
      '}',
      'const waitForExit = (child, budgetMs = 2000) => new Promise((resolve) => { setTimeout(resolve, budgetMs); child.on("exit", resolve); });',
      'test("x", async () => {',
      "  await waitForEvent(manager, 'headless-message', (msg) => msg.ok, 5000);",
      "  await waitForEvent(manager, 'ready', () => true, 270_000);",
      "  await waitForEvent(manager, 'payload', () => true, { queueWaitTimeoutMs: 5000 });",
      '  await waitForExit(child, 100);',
      '  await waitForExit(child, 300_000);',
      '});',
    ].join('\n') + '\n',
    'tests-integration/neg.test.js': [
      "const { hangGuardMsFor } = require('../../bin/wait-for');",
      'function waitGuarded(emitter, name, timeoutMs = hangGuardMsFor(__filename)) {',
      '  return new Promise((resolve) => { const t = setTimeout(resolve, timeoutMs); emitter.once(name, () => { clearTimeout(t); resolve(); }); });',
      '}',
      'function configure(host, port, timeoutMs = 500) { return host.set({ port, t: timeoutMs }); }',
      'function send(socket, type, payload) { return socket.write(type, payload); }',
      'test("y", async () => {',
      "  await waitGuarded(bus, 'up', 2000);",
      '  configure(host, 80, 100);',
      "  send(socket, 'ping', 5000);",
      '});',
    ].join('\n') + '\n',
  });
  const run = lint(root, '--report');
  assert.equal(run.status, 0, run.stderr);
  assert.deepEqual(sitesOf(run.stdout, 'tests-integration/pos.test.js'), [
    'tests-integration/pos.test.js:2 TM-5', // (c) const default 30 000 < 270 000
    'tests-integration/pos.test.js:8 TM-5', // (c) literal default 2000
    'tests-integration/pos.test.js:10 TM-5', // (a) positional 5000
    'tests-integration/pos.test.js:13 TM-5', // (a) positional 100
  ]);
 // (b) 270_000 / 300_000 >= the guard; a payload key is not positional. (d) hangGuardMsFor default,
 // and its 2000 call IS flagged below; (e) configure has no setTimeout; (f) send is not a helper.
  const negSites = sitesOf(run.stdout, 'tests-integration/neg.test.js');
  assert.deepEqual(negSites, ['tests-integration/neg.test.js:8 TM-5']);
});

test('positional helper: unit guard, arrow and function-expression forms, no TM-6 overlap', () => {
  const { scanSource } = require('../tools/test-timing-lint');
  const helper = [
    'const waitIdle = function (probe, waitMs) { return new Promise((r) => setTimeout(r, waitMs)); };',
    'const settleFor = async (deadlineMs = 60_000) => { await new Promise((r) => setTimeout(r, deadlineMs)); };',
    'waitIdle(p, 26_000);',
    'waitIdle(p, 27_000);',
    'settleFor();',
  ].join('\n') + '\n';
  const unit = scanSource(helper, { rel: 'tests/a.test.js' });
  assert.deepEqual(unit['TM-5'], [3], 'only 26 000 < unit guard 27 000; a 60 000 default is not short');
  const integration = scanSource(helper, { rel: 'tests-integration/a.test.js' });
  assert.deepEqual(integration['TM-5'], [2, 3, 4]);
  assert.deepEqual(integration['TM-6'], []);
});

test('counts a shrunk production timeout in integration files without mock timers, never a wait key', () => {
  const site = [
    'const pool = createReadPoolClient({ requestTimeoutMs: 5000 });',
    'await client.close({ timeoutMs: 2000 });',
    'await waitFor(() => pool.ready, { timeoutMs: 3000 });',
    'createHost({ readyDeadlineMs: 0, cacheTtlMs: 900_000 });',
  ].join('\n') + '\n';
  const root = makeProject('tm6-forms', {
    'tests-integration/pos.test.js': site,
    'tests-e2e/pos.test.js': site,
    'tests-integration/mock.test.js': `t.mock.timers.enable({ apis: ['setTimeout'] });\n${site}`,
    'tests/unit.test.js': site,
  });
  const run = lint(root, '--report');
  assert.equal(run.status, 0, run.stderr);
  for (const file of ['tests-integration/pos', 'tests-e2e/pos']) {
    assert.match(run.stdout, new RegExp(`${file}\\.test\\.js:1 TM-6`));
    assert.match(run.stdout, new RegExp(`${file}\\.test\\.js:2 TM-6`));
    assert.match(run.stdout, new RegExp(`${file}\\.test\\.js:3 TM-5`));
  }
  assert.doesNotMatch(run.stdout, /mock\.test\.js:\d+ TM-6/);
  assert.doesNotMatch(run.stdout, /unit\.test\.js:\d+ TM-6/);
 // TM-5 hits: pos x2, mock x1, unit x1; TM-6 hits: pos x2 files x2 sites
  assert.deepEqual(counts(root), { 'TM-1': 0, 'TM-2': 0, 'TM-3': 0, 'TM-5': 4, 'TM-6': 4, 'KEEP': 0 });
});

test('mock timers do not exempt TM-2', () => {
  const root = makeProject('mock-h8', {
    'tests/mock.test.js': `t.mock.timers.enable();\n${CLOCK}`,
  });
  assert.equal(counts(root)['TM-2'], 1);
});

test('browser mode counts Playwright clock bounds without counting renderer geometry', () => {
  const root = makeProject('browser-clock-bounds', {
    'tests/rendering/scenarios/renderer.spec.js': [
      'expect(result.p95Ms).toBeLessThan(50);',
      'expect.soft(result.elapsedMs).toBeLessThanOrEqual(baselineMs + 20);',
      'expect(result.webglContexts).toBeLessThanOrEqual(4);',
      'expect(cpu).toBeLessThan(50);',
      'expect(Math.abs(newDims.cols - ptyCols)).toBeLessThanOrEqual(1);',
      'expect(result.p95Ms).not.toBeLessThan(50);',
      '// expect(result.p95Ms).toBeLessThan(50);',
      "const example = 'expect(result.p95Ms).toBeLessThan(50)';",
    ].join('\n') + '\n',
    'tests/rendering/soak/performance.spec.js': 'expect(result.p95Ms).toBeLessThan(50);\n',
  });
  const browser = lint(root, '--browser-specs', '--report');
  assert.equal(browser.status, 0, browser.stderr);
  assert.match(browser.stdout, /TM-2=2/);
  assert.match(browser.stdout, /tests\/rendering\/scenarios\/renderer\.spec\.js:1 TM-2/);
  assert.match(browser.stdout, /tests\/rendering\/scenarios\/renderer\.spec\.js:2 TM-2/);
  assert.equal(counts(root)['TM-2'], 0, 'the existing Node-tier scan must stay unchanged');
});

test('browser mode writes its own TM-2 ceiling and rejects an added clock verdict', () => {
  const root = makeProject('browser-ratchet', {
    'tests/rendering/scenarios/known.spec.js': 'expect(result.p95Ms).toBeLessThan(50);\n',
  });
  const written = lint(root, '--browser-specs', '--write-baseline');
  assert.equal(written.status, 0, written.stderr);
  assert.deepEqual(
    JSON.parse(fs.readFileSync(path.join(root, 'lint', 'test-timing-baseline.json'), 'utf8')),
    { 'TM-1': 0, 'TM-2': 1, 'TM-5': 0, 'KEEP': 0 },
  );
  fs.writeFileSync(path.join(root, 'tests/rendering/scenarios/new.spec.js'),
    'expect(result.elapsedMs).toBeLessThanOrEqual(1000);\n');
  const failed = lint(root, '--browser-specs');
  assert.equal(failed.status, 1);
  assert.match(failed.stderr, /TM-2: 2 exceeds ceiling 1/);
  assert.match(failed.stderr, /tests\/rendering\/scenarios\/new\.spec\.js:1 TM-2/);
});

test('adding one site fails above the baseline and names file:line', () => {
  const root = makeProject('ratchet', { 'tests/a.test.js': 'const x = 1;\n' });
  assert.equal(lint(root, '--write-baseline').status, 0);
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(root, 'lint', 'test-timing-baseline.json'), 'utf8')), { 'TM-1': 0, 'TM-2': 0, 'TM-3': 0, 'TM-5': 0, 'TM-6': 0, 'KEEP': 0 });
  assert.equal(lint(root).status, 0);

  fs.writeFileSync(path.join(root, 'tests', 'new.test.js'), `\n${SLEEP}`);
  const failed = lint(root);
  assert.equal(failed.status, 1);
  assert.match(failed.stderr, /TM-1: 1 exceeds ceiling 0/);
  assert.match(failed.stderr, /tests\/new\.test\.js:2 TM-1/);
});

test('a count below the baseline passes and prints the lower-it command', () => {
  const root = makeProject('lower', { 'tests/a.test.js': `${SLEEP}` });
  assert.equal(lint(root, '--write-baseline').status, 0);
  fs.writeFileSync(path.join(root, 'tests', 'a.test.js'), 'const x = 1;\n');
  const run = lint(root);
  assert.equal(run.status, 0);
  assert.match(run.stdout, /below ceiling/);
  assert.match(run.stdout, /--write-baseline/);
});

test('browser mode counts waitForTimeout sleeps and short Playwright deadlines in specs and rendering helpers', () => {
  const root = makeProject('browser-tm1-tm5', {
    'tests/rendering/scenarios/a.spec.js': [
      'await page.waitForTimeout(300);',
      'await waitForTimeout(500);',
      "await expect(page.locator('#x')).toBeVisible({ timeout: 5000 });",
      'await page.waitForTimeout(10);',
      "await expect(page.locator('#x')).toBeVisible({ timeout: 60_000 });",
      "await page.waitForFunction(() => window.ready, null, { timeout: 0 });",
    ].join('\n') + '\n',
    'tests/rendering/scenarios/long.spec.js': "test.setTimeout(3000);\nawait page.waitForSelector('#x', { timeout: 5000 });\n",
    'tests/rendering/helpers/drive.js': 'await page.waitForTimeout(250);\n',
    'tests/rendering/helpers/orphan.test.js': 'await page.waitForTimeout(250);\n',
  });
  const run = lint(root, '--browser-specs', '--report');
  assert.equal(run.status, 0, run.stderr);
  assert.match(run.stdout, /TM-1=3 TM-2=0 TM-5=1/);
  assert.match(run.stdout, /tests\/rendering\/scenarios\/a\.spec\.js:1 TM-1/);
  assert.match(run.stdout, /tests\/rendering\/scenarios\/a\.spec\.js:2 TM-1/);
  assert.match(run.stdout, /tests\/rendering\/scenarios\/a\.spec\.js:3 TM-5/);
  assert.match(run.stdout, /tests\/rendering\/helpers\/drive\.js:1 TM-1/);
  assert.doesNotMatch(run.stdout, /long\.spec\.js/, 'a 3 s spec timeout makes a 5 s deadline no shorter than the guard');
 // the Node scan does not double-count browser helpers, and does not treat waitForTimeout as a sleep
  assert.equal(counts(root)['TM-1'], 0);
});

test('browser mode counts short deadlines on the terminal-output wait, other web-first matchers and locator actions', () => {
  const root = makeProject('browser-tm5-helpers', {
    'tests/rendering/scenarios/a.spec.js': [
      "await waitForTerminalOutput(page, 'READY', { sessionId, timeout: 10000 });",
      "await expect(chip).toHaveAttribute('data-status', 'ok', { timeout: 5000 });",
      "await expect(panel).toContainText('done', { timeout: 15_000 });",
      "await page.locator('#go').click({ timeout: 2000 });",
      "await waitForTerminalOutput(page, 'READY', { sessionId });",
      "await expect(panel).toContainText('done', { timeout: 0 });",
    ].join('\n') + '\n',
  });
  const run = lint(root, '--browser-specs', '--report');
  assert.equal(run.status, 0, run.stderr);
  assert.match(run.stdout, /TM-1=0 TM-2=0 TM-5=4/);
  for (const line of [1, 2, 3, 4]) assert.match(run.stdout, new RegExp(`a\\.spec\\.js:${line} TM-5`));
});

test('browser mode counts a computed waitForTimeout delay as a TM-1 sleep, but not a helper declaration', () => {
  const root = makeProject('browser-tm1-expr', {
    'tests/rendering/scenarios/a.spec.js': [
      'for (const delay of [25, 50]) await page.waitForTimeout(delay);',
      'await page.waitForTimeout(semanticDelayMs + 300);',
      'async function waitForTimeout(ms) { return ms; }',
      'await page.waitForTimeout(5);',
      'await page.waitForTimeout(3000 + ((n * 997) % 2000));',
    ].join('\n') + '\n',
  });
  const run = lint(root, '--browser-specs', '--report');
  assert.equal(run.status, 0, run.stderr);
  assert.match(run.stdout, /TM-1=3 TM-2=0 TM-5=0/);
  assert.match(run.stdout, /a\.spec\.js:5 TM-1/);
  assert.match(run.stdout, /a\.spec\.js:1 TM-1/);
  assert.match(run.stdout, /a\.spec\.js:2 TM-1/);
});

test('a baseline missing a rule key has ceiling 0 for it', () => {
  const root = makeProject('missing-key', {
    'tests-integration/a.test.js': 'await waitFor(() => ok, { timeoutMs: 100 });\n',
    'lint/test-timing-baseline.json': JSON.stringify({ 'TM-1': 0, 'TM-2': 0, 'TM-3': 0 }),
  });
  const failed = lint(root);
  assert.equal(failed.status, 1, failed.stdout);
  assert.match(failed.stderr, /TM-5: 1 exceeds ceiling 0/);
});

// Four detection gaps found while hardening the timing lints.
function sitesOf(stdout, file) {
  return stdout.split('\n').map(line => line.trim()).filter(line => line.startsWith(`${file}:`));
}

test('gap 1: mock timers exempt TM-1/TM-3/TM-6 per site, not for the whole file', () => {
  const root = makeProject('gap1-per-site', {
 // one faked test does not exempt its real-clock neighbours
    'tests-integration/mixed.test.js': [
      "test('faked', { timeout: 5000 }, async (t) => {", // 1 exempt: this test enables mock timers
      "  t.mock.timers.enable({ apis: ['setTimeout'] });",
      '  await new Promise((r) => setTimeout(r, 50));', // 3 exempt
      '  createHost({ readyTimeoutMs: 100 });', // 4 exempt
      '  t.mock.timers.tick(100);',
      '  assert.equal(host.state, \'ready\');',
      '});',
      "test('real', { timeout: 5000 }, async () => {", // 8
      '  await new Promise((r) => setTimeout(r, 50));', // 9
      '  createHost({ readyTimeoutMs: 100 });', // 10
      '  createHost({ readyTimeoutMs: 100 }); /* fake-clock: host takes an injected now */', // 11 exempt
      '  await sleep(50);', // 12
      '});',
      "describe('hooked', () => {",
      '  beforeEach(() => mock.timers.enable());',
      '  afterEach(() => mock.timers.reset());',
      "  test('inherits', async () => { await sleep(50); createHost({ readyTimeoutMs: 100 }); });", // 17 exempt
      '});',
      'function helper(t) { t.mock.timers.enable(); }',
      "test('via helper', async (t) => { helper(t); await sleep(50); });", // 20 TM-1: not provable
    ].join('\n') + '\n',
 // a top-level enable or a top-level before() hook fakes the whole file
    'tests-integration/top.test.js': `mock.timers.enable({ apis: ['setTimeout'] });\n${SLEEP}${OPTS}createHost({ readyTimeoutMs: 100 });\n`,
    'tests-integration/hook.test.js': `beforeEach(() => mock.timers.enable());\n${SLEEP}createHost({ readyTimeoutMs: 100 });\n`,
 // a fake-clock comment exempts nothing in a file with neither mock timers nor an injected clock
    'tests-integration/real.test.js': 'createHost({ readyTimeoutMs: 100 }); /* fake-clock: no */\n',
  });
  const run = lint(root, '--report');
  assert.equal(run.status, 0, run.stderr);
  assert.deepEqual(sitesOf(run.stdout, 'tests-integration/mixed.test.js'), [
    'tests-integration/mixed.test.js:9 TM-1',
    'tests-integration/mixed.test.js:12 TM-1',
    'tests-integration/mixed.test.js:20 TM-1',
    'tests-integration/mixed.test.js:8 TM-3',
    'tests-integration/mixed.test.js:10 TM-6',
  ]);
  assert.deepEqual(sitesOf(run.stdout, 'tests-integration/top.test.js'), []);
  assert.deepEqual(sitesOf(run.stdout, 'tests-integration/hook.test.js'), []);
  assert.deepEqual(sitesOf(run.stdout, 'tests-integration/real.test.js'), ['tests-integration/real.test.js:1 TM-6']);
});

test('gap 2: TM-2 follows clock taint through assignments, whatever the name', () => {
  const root = makeProject('gap2-taint', {
    'tests/pos.test.js': [
      "test('mean', () => {",
      '  let nanos = 0n;',
      '  for (let i = 0; i < samples; i += 1) {',
      '    const started = process.hrtime.bigint();',
      '    work();',
      '    nanos += process.hrtime.bigint() - started;',
      '  }',
      '  const meanMs = Number(nanos) / 1e6 / samples;',
      '  assert.ok(meanMs <= 1);', // 9
      '});',
      "test('best', () => {",
      '  const runs = [];',
      '  for (const input of inputs) { const s = performance.now(); f(input); runs.push(performance.now() - s); }',
      '  const best = Math.min(...runs);',
      '  assert.equal(best < 50, true);', // 15
      '  const spent = process.cpuUsage(before);',
      '  const usage = (spent.user + spent.system) / 1000;',
      '  assert.ok(usage < 20);', // 18
      '  const t0 = Date.now();',
      '  await op();',
      '  const gap = Date.now() - t0;',
      '  expect(gap).toBeLessThan(100);', // 22
      '});',
    ].join('\n') + '\n',
    'tests/neg.test.js': [
      "test('data', () => {",
      '  const row = { id: 1, createdAt: Date.now() };', // object-literal values are data
      '  assert.ok(row.count < 5);',
      "  const sid = 'sess-' + Date.now();", // a string id is not a measurement
      '  const seen = map.get(sid);',
      '  const maxLen = Math.max(...seen);',
      '  assert.ok(maxLen < 200);',
      '  const generation = String(Date.now());',
      '  assert.ok(generation.length >= 13);',
      '  const svc = create({ now: () => Date.now() });',
      '  assert.ok(svc.queue < 3);',
      '  const t0 = Date.now();',
      '  assert.ok(t0 > 0);', // a lower bound of 0
      '  expect(firstAt).toBeLessThan(secondAt);', // ordering two events, not a numeric budget
      '});',
      "test('shadow', () => { const meanMs = rows.length; assert.ok(meanMs <= 1); });",
 // the same name in a sibling function is not tainted
      "test('one', () => { const v = Date.now() - start; use(v); });",
      "test('two', () => { const v = items.length; assert.ok(v < 3); });",
    ].join('\n') + '\n',
  });
  const run = lint(root, '--report');
  assert.equal(run.status, 0, run.stderr);
  assert.deepEqual(sitesOf(run.stdout, 'tests/pos.test.js'), [
    'tests/pos.test.js:9 TM-2',
    'tests/pos.test.js:15 TM-2',
    'tests/pos.test.js:18 TM-2',
    'tests/pos.test.js:22 TM-2',
  ]);
  assert.deepEqual(sitesOf(run.stdout, 'tests/neg.test.js'), []);
});

test('gap 3: a loop that awaits a promise-resolving setTimeout is a TM-1 sleep-poll, whatever its condition', () => {
  const root = makeProject('gap3-poll', {
    'tests/pos.test.js': [
      'while (!ready && Date.now() < deadline) await new Promise((r) => setTimeout(r, pollMs));', // 1
      'while (pending() && performance.now() < until) {',
      '  await new Promise((resolve) => setTimeout(resolve, POLL_MS));', // 3
      '}',
      'for (let i = 0; i < 50 && Date.now() - start < limitMs; i += 1) await timers.setTimeout(pollMs);', // 5
      'do {',
      '  await new Promise((resolve) => setTimeout(resolve, interval));', // 7
      '} while (!ready && Date.now() < deadline);',
    ].join('\n') + '\n',
 // The clock-deadline requirement was dropped: the three former negatives below are now
 // positives and are covered by the gap 3 test. Only a genuinely benign form is still negative.
    'tests/neg.test.js': [
      'while (queue.length && Date.now() < deadline) setTimeout(() => flush(), pollMs);', // not a promise sleep
      'for (const item of items) { process(item); }', // no sleep at all
      "await waitFor(() => ready, { label: 'ready' });", // a condition wait, not a timer
    ].join('\n') + '\n',
  });
  const run = lint(root, '--report');
  assert.equal(run.status, 0, run.stderr);
  assert.deepEqual(sitesOf(run.stdout, 'tests/pos.test.js'), [
    'tests/pos.test.js:1 TM-1',
    'tests/pos.test.js:3 TM-1',
    'tests/pos.test.js:5 TM-1',
    'tests/pos.test.js:7 TM-1',
  ]);
  assert.deepEqual(sitesOf(run.stdout, 'tests/neg.test.js'), []);
});

test('gap 4: a setTimeout that calls the enclosing promise resolve anywhere in its body is a TM-1 stub delay', () => {
  const root = makeProject('gap4-stub', {
    'tests/pos.test.js': [
      'const a = () => new Promise((resolve) => { setTimeout(() => { inFlight -= 1; resolve(x); }, 20); });', // 1
      'const b = () => new Promise(function (done) { setTimeout(function () { log(); done(); }, 40); });', // 2
      'const c = () => new Promise((go) => setTimeout(go, 30));', // 3
    ].join('\n') + '\n',
    'tests/neg.test.js': [
      'const a = () => new Promise((resolve) => { setTimeout(() => { inFlight -= 1; }, 20); resolve(); });',
      'const b = () => new Promise((resolve) => { setTimeout(() => { resolve(x); }, 10); });', // short
      'setTimeout(() => { inFlight -= 1; resolve(x); }, 50);', // no enclosing promise, resolver not first
      "test('fake', (t) => { t.mock.timers.enable(); const p = new Promise((resolve) => { setTimeout(() => { n += 1; resolve(); }, 50); }); t.mock.timers.tick(50); });",
    ].join('\n') + '\n',
  });
  const run = lint(root, '--report');
  assert.equal(run.status, 0, run.stderr);
  assert.deepEqual(sitesOf(run.stdout, 'tests/pos.test.js'), [
    'tests/pos.test.js:1 TM-1',
    'tests/pos.test.js:2 TM-1',
    'tests/pos.test.js:3 TM-1',
  ]);
  assert.deepEqual(sitesOf(run.stdout, 'tests/neg.test.js'), []);
});

test('gaps add no false positive on condition waits, mock-timer exact asserts, one-sided lower bounds or clock data', () => {
  const root = makeProject('gap-negatives', {
    'tests-integration/clean.test.js': [
      "const { waitFor } = require('../../bin/wait-for');",
      "test('waits', async () => { await waitFor(() => server.ready, { label: 'server ready' }); });",
      "test('mocked', async (t) => {",
      "  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 0 });",
      '  const started = Date.now();',
      '  const p = new Promise((resolve) => setTimeout(resolve, 500));',
      '  t.mock.timers.tick(500);',
      '  await p;',
      '  assert.equal(Date.now() - started, 500);',
      '  createHost({ readyTimeoutMs: 100 });',
      '});',
      "test('one-sided timer', async () => {",
      "  const err = await waiter.wait({ waitMs: 50 }).catch((e) => e);",
      '  assert.ok(err.waitedMs >= 40);',
      '});',
      "test('clock as data', () => {",
      '  const row = { id: 1, createdAt: Date.now() };',
      '  store.insert(row);',
      '  assert.equal(store.count(), 1);',
      '});',
    ].join('\n') + '\n',
  });
  const run = lint(root, '--report');
  assert.equal(run.status, 0, run.stderr);
  assert.deepEqual(sitesOf(run.stdout, 'tests-integration/clean.test.js'), []);
});

test('tests, tests-integration, tests-e2e and tests-slow *.test.js files and helpers are scanned', () => {
  const root = makeProject('scope', {
    'tests/helpers/util.js': SLEEP,
    'tests-integration/suite/helpers/nested/wait.js': 'await sleep(50);\n', // a helpers/ dir below another dir: the lint scans *.js under ANY helpers/ dir
    'tests/fixtures/data.js': SLEEP,
    'lib/prod.test.js': SLEEP,
    'tests-e2e/e.test.js': SLEEP,
    'tests-slow/s.test.js': SLEEP,
    'tests/rendering/helpers/drive.js': SLEEP,
    'node_modules/pkg/tests/x.test.js': SLEEP,
  });
  const run = lint(root, '--report');
  assert.match(run.stdout, /tests\/helpers\/util\.js:1 TM-1/);
  assert.match(run.stdout, /tests-integration\/suite\/helpers\/nested\/wait\.js:1 TM-1/);
  assert.equal(counts(root)['TM-1'], 4);
});

// ---------------------------------------------------------------------------
// The `/* timing-keep: <reason> */` tag and the counted
// sleep-poll extension.
// ---------------------------------------------------------------------------

const TM6_SITE = 'createHost({ readyTimeoutMs: 100 });';

test('a /* timing-keep: */ tag counts the site as KEEP, not its rule, and --report names the rule it left', () => {
  const root = makeProject('keep-tm6', {
    'tests-integration/pos.test.js': [
      '/* timing-keep: the deadline under test; the fake never answers before cancel */', // 1 (above the site)
      TM6_SITE, // 2 -> KEEP
      `${TM6_SITE} /* timing-keep: one-sided silent peer */`, // 3 -> KEEP
      '/* timing-keep: short */', // 4 -> reason 5 chars, ignored
      TM6_SITE, // 5 -> TM-6
      '/* timing-keep: ab */', // 6 -> reason 2 chars, ignored
      TM6_SITE, // 7 -> TM-6
    ].join('\n') + '\n',
  });
  const run = lint(root, '--report');
  assert.equal(run.status, 0, run.stderr);
  assert.match(run.stdout, /tests-integration\/pos\.test\.js:2 KEEP\(TM-6\) the deadline under test; the fake never answers before cancel/);
  assert.match(run.stdout, /tests-integration\/pos\.test\.js:3 KEEP\(TM-6\) one-sided silent peer/);
  assert.match(run.stdout, /tests-integration\/pos\.test\.js:5 TM-6/);
  assert.match(run.stdout, /tests-integration\/pos\.test\.js:7 TM-6/);
  assert.doesNotMatch(run.stdout, /pos\.test\.js:5 KEEP/);
  assert.doesNotMatch(run.stdout, /pos\.test\.js:4 /, 'a comment line carries no site');
  assert.doesNotMatch(run.stdout, /pos\.test\.js:6 /, 'a comment line carries no site');
  assert.deepEqual(counts(root), { 'TM-1': 0, 'TM-2': 0, 'TM-3': 0, 'TM-5': 0, 'TM-6': 2, 'KEEP': 2 });
});

test('the tag moves TM-1 and a browser clock rule into KEEP too', () => {
  const root = makeProject('keep-rules', {
    'tests/a.test.js': [
      '/* timing-keep: the poll under test; the fake advances it */',
      'await sleep(50);',
    ].join('\n') + '\n',
    'tests/rendering/scenarios/b.spec.js': 'expect(result.p95Ms).toBeLessThan(50); /* timing-keep: one-sided silent peer */\n',
  });
  const node = lint(root, '--report');
  assert.equal(node.status, 0, node.stderr);
  assert.match(node.stdout, /tests\/a\.test\.js:2 KEEP\(TM-1\) the poll under test; the fake advances it/);
  assert.match(node.stdout, /TM-1=0 TM-2=0 TM-3=0 TM-5=0 TM-6=0 KEEP=1/);
  const browser = lint(root, '--browser-specs', '--report');
  assert.equal(browser.status, 0, browser.stderr);
  assert.match(browser.stdout, /tests\/rendering\/scenarios\/b\.spec\.js:1 KEEP\(TM-2\) one-sided silent peer/);
  assert.match(browser.stdout, /TM-1=0 TM-2=0 TM-5=0 KEEP=1/);
});

test('KEEP has its own ceiling, so a KEEP site above the baseline fails like any rule', () => {
  const root = makeProject('keep-ratchet', {
    'tests-integration/a.test.js': TM6_SITE + '\n',
    'lint/test-timing-baseline.json': JSON.stringify({ 'TM-1': 0, 'TM-2': 0, 'TM-3': 0, 'TM-5': 0, 'TM-6': 1, 'KEEP': 0 }),
  });
  assert.equal(lint(root).status, 0, 'baseline matches: TM-6 1, KEEP 0');
  fs.writeFileSync(path.join(root, 'tests-integration', 'a.test.js'),
    `/* timing-keep: one-sided silent peer */\n${TM6_SITE}\n`);
  const failed = lint(root);
  assert.equal(failed.status, 1, failed.stdout);
  assert.match(failed.stderr, /KEEP: 1 exceeds ceiling 0/);
  assert.match(failed.stderr, /tests-integration\/a\.test\.js:2 KEEP\(TM-6\) one-sided silent peer/);
});

test('--write-baseline refuses a tag that adds a site, and accepts one that only moves a site', () => {
  const root = makeProject('keep-write', {
    'tests-integration/a.test.js': `${TM6_SITE}\n${TM6_SITE}\n`,
  });
  const first = lint(root, '--write-baseline');
  assert.equal(first.status, 0, first.stderr);
  const baselineFile = path.join(root, 'lint', 'test-timing-baseline.json');
  assert.deepEqual(JSON.parse(fs.readFileSync(baselineFile, 'utf8')), { 'TM-1': 0, 'TM-2': 0, 'TM-3': 0, 'TM-5': 0, 'TM-6': 2, 'KEEP': 0 });

 // A tag that also adds a third site: KEEP rises and the whole total rises -> refuse.
  fs.writeFileSync(path.join(root, 'tests-integration', 'a.test.js'),
    `/* timing-keep: one-sided silent peer */\n${TM6_SITE}\n${TM6_SITE}\n${TM6_SITE}\n`);
  const refused = lint(root, '--write-baseline');
  assert.equal(refused.status, 1, refused.stdout);
  assert.match(refused.stderr, /refuse --write-baseline: KEEP 1 > baseline KEEP 0/);
  assert.match(refused.stderr, /now TM\+KEEP 3 > baseline 2/);
  assert.deepEqual(JSON.parse(fs.readFileSync(baselineFile, 'utf8')), { 'TM-1': 0, 'TM-2': 0, 'TM-3': 0, 'TM-5': 0, 'TM-6': 2, 'KEEP': 0 },
    'a refused write leaves the baseline untouched');

 // A tag that only moves one of the two sites: KEEP rises, the TM total falls by the same 1 -> accepted.
  fs.writeFileSync(path.join(root, 'tests-integration', 'a.test.js'), `/* timing-keep: one-sided silent peer */\n${TM6_SITE}\n${TM6_SITE}\n`);
  const accepted = lint(root, '--write-baseline');
  assert.equal(accepted.status, 0, accepted.stderr);
  assert.deepEqual(JSON.parse(fs.readFileSync(baselineFile, 'utf8')), { 'TM-1': 0, 'TM-2': 0, 'TM-3': 0, 'TM-5': 0, 'TM-6': 1, 'KEEP': 1 });
});

test('a baseline written before KEEP is still valid — a missing key reads as 0', () => {
  const { readBaseline, RULES, KEEP } = require('../tools/test-timing-lint');
  const file = path.join(tmpRoot, 'old-baseline.json');
  fs.writeFileSync(file, JSON.stringify({ 'TM-1': 1, 'TM-2': 0, 'TM-3': 0, 'TM-5': 0, 'TM-6': 2 }));
  assert.deepEqual(readBaseline(file, [...RULES, KEEP]), { 'TM-1': 1, 'TM-2': 0, 'TM-3': 0, 'TM-5': 0, 'TM-6': 2, 'KEEP': 0 });

  const root = makeProject('old-baseline-run', {
    'tests-integration/a.test.js': TM6_SITE + '\n',
    'tests-integration/b.test.js': `/* timing-keep: one-sided silent peer */\n${TM6_SITE}\n`,
    'lint/test-timing-baseline.json': JSON.stringify({ 'TM-1': 0, 'TM-2': 0, 'TM-3': 0, 'TM-5': 0, 'TM-6': 1 }),
  });
  const failed = lint(root);
  assert.equal(failed.status, 1, failed.stdout);
  assert.match(failed.stderr, /KEEP: 1 exceeds ceiling 0/);
  assert.match(failed.stderr, /tests-integration\/b\.test\.js:2 KEEP\(TM-6\) one-sided silent peer/);
  assert.doesNotMatch(failed.stderr, /TM-6: 2 exceeds/, 'TM-6 is at its ceiling 1');
});

test('a promise-resolving setTimeout awaited in the body of any for/while/do loop is a TM-1 sleep-poll', () => {
  const root = makeProject('sleep-poll', {
    'tests/pos.test.js': [
      'for (let i = 0; i < 200 && !rows.length; i += 1) { await new Promise((r) => setTimeout(r, 10)); rows = read(); }', // 1 the doc example
      'while (!ready) await new Promise((r) => setTimeout(r, pollMs));', // 2 no clock in the condition
      'for (const item of items) { await new Promise((r) => setTimeout(r, 5)); }', // 3 literal below 20
      'do { await new Promise((r) => setTimeout(r, 1)); } while (!done);', // 4 do-while
      'for (let i = 0; i < 3; i += 1) await timers.setTimeout(tickMs);', // 5 timers/promises form
    ].join('\n') + '\n',
    'tests/neg.test.js': [
      'for (const item of items) { process(item); }', // no timer at all
      'for (const item of items) { await handle(item); }', // awaits a non-timer
      'while (queue.length) setTimeout(() => flush(), pollMs);', // the timer does not resolve a promise
      'for (const item of items) { await new Promise((r) => setTimeout(() => log(), 50)); }', // callback never calls r
      "await waitFor(() => ready, { label: 'ready' });", // a condition wait, not a timer
    ].join('\n') + '\n',
  });
  const run = lint(root, '--report');
  assert.equal(run.status, 0, run.stderr);
  assert.deepEqual(sitesOf(run.stdout, 'tests/pos.test.js'), [
    'tests/pos.test.js:1 TM-1',
    'tests/pos.test.js:2 TM-1',
    'tests/pos.test.js:3 TM-1',
    'tests/pos.test.js:4 TM-1',
    'tests/pos.test.js:5 TM-1',
  ]);
  assert.deepEqual(sitesOf(run.stdout, 'tests/neg.test.js'), []);
  assert.equal(counts(root)['TM-1'], 5);
});

test('mock timers still exempt a loop sleep-poll per site', () => {
  const root = makeProject('sleep-poll-mock', {
    'tests/mock.test.js': `t.mock.timers.enable({ apis: ['setTimeout'] });\nfor (let i = 0; i < 3; i += 1) { await new Promise((r) => setTimeout(r, 10)); }\n`,
  });
  const run = lint(root, '--report');
  assert.equal(run.status, 0, run.stderr);
  assert.equal(counts(root)['TM-1'], 0);
});
