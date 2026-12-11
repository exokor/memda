'use strict';
// @test-inputs: ../public/index.html ../public/m/index.html ../public/m/app.js ../server.js ../workers/db-owner-worker.js ../workers/read-pool-worker.js ../workers/worktree-worker.js ../workers/db-owner-worker/ ../../../lint/split-manifests/packages-ctm-workers-db-owner-worker.js.json ../../../lint/split-plans/packages-ctm-workers-db-owner-worker.json ../server/ ../workers/read-pool-worker/ ../public/js/index/

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const { createErrorSink } = require('../lib/error-sink');
const clientErrorsModule = require('../public/js/client-error-sink');
const { readLogicalSource } = require('./helpers/source-slice');

// The wiring assertions below read
// source TEXT, so they go through the logical-source reader -- a split entry (workers/db-owner-worker.js
// since its split; server.js when its own lands) is its emitted parts, not the loader the entry becomes;
// an unsplit file reads as before.
const read = relative => readLogicalSource(`packages/ctm/${relative}`);

test('server sink normalizes fingerprints and emits bounded first/Nth rollups', () => {
  const lines = [];
  const records = [];
  const sink = createErrorSink({
    name: 'test',
    logger: { warn(...args) { lines.push(args); } },
    rollupEvery: 100,
    minLogIntervalMs: 0,
    onRecord(entry) { records.push(entry); },
  });
  const firstError = Object.assign(new Error('failed /Users/example-alice/work/item-123.js:456\nprivate tail'), {
    code: 'E123',
  });
  const sameFingerprint = Object.assign(new Error('failed /tmp/item-999.js:777'), {
    code: 'E123',
  });

  const first = sink.report('load:42', firstError, { sessionId: 'session-1' });
  const normalized = sink.report('load:42', sameFingerprint);
  for (let index = 2; index < 1000; index += 1) sink.report('load:42', firstError);

  assert.equal(first.first, true);
  assert.equal(normalized.fingerprint, first.fingerprint);
  assert.equal(sink.snapshot().total, 1000);
  assert.equal(sink.snapshot().top[0].count, 1000);
  assert.ok(lines.length <= 11, `expected at most 11 log lines, got ${lines.length}`);
  assert.match(lines[0].join(' '), /\[error-sink:test\] load:42:/);
  assert.match(lines[0].join(' '), /Error: failed/);
  assert.doesNotMatch(lines.slice(1).flat().join('\n'), /\n\s+at /);
  assert.deepEqual(records[0], {
    scope: 'load:42',
    code: 'E123',
    message: 'failed <path>',
    count: 1,
    first: true,
    sessionId: 'session-1',
  });
});

test('server sink applies the logging interval across distinct-fingerprint storms', () => {
  let now = 1_000;
  const lines = [];
  const sink = createErrorSink({
    logger: { warn(line) { lines.push(line); } },
    rollupEvery: 1,
    minLogIntervalMs: 100,
    now: () => now,
  });
  const a = Object.assign(new Error('alpha'), { code: 'A' });
  const b = Object.assign(new Error('beta'), { code: 'B' });

  sink.report('scope-a', a);
  sink.report('scope-b', b);
  now = 1_050;
  sink.report('scope-a', a);
  sink.report('scope-b', b);
  now = 1_100;
  sink.report('scope-a', a);
  sink.report('scope-b', b);

  assert.equal(lines.length, 2);
});

test('server sink defaults to warn, supports error severity, and lets fatal reports bypass throttling', () => {
  const warnings = [];
  const errors = [];
  const sink = createErrorSink({
    name: 'severity',
    logger: {
      warn(...args) { warnings.push(args); },
      error(...args) { errors.push(args); },
    },
    rollupEvery: 100,
    minLogIntervalMs: 60_000,
    now: () => 1_000,
  });

  sink.report('normal', new Error('ordinary failure'));
  sink.report('normal-throttled', new Error('ordinary failure two'));
  sink.report('fatal-one', new Error('fatal step one'), {
    severity: 'error',
    bypassRateLimit: true,
  });
  sink.report('fatal-two', new Error('fatal step two'), {
    severity: 'error',
    bypassRateLimit: true,
  });

  assert.equal(warnings.length, 1);
  assert.equal(errors.length, 2);
  assert.match(errors[0][0], /fatal-one/);
  assert.match(errors[1][0], /fatal-two/);
});

test('server sink bounds LRU state and folds evicted counts into overflow', () => {
  const sink = createErrorSink({
    logger: { warn() {} },
    maxFingerprints: 2,
    minLogIntervalMs: 0,
  });

  sink.report('a', Object.assign(new Error('a'), { code: 'A' }));
  sink.report('b', Object.assign(new Error('b'), { code: 'B' }));
  sink.report('a', Object.assign(new Error('a'), { code: 'A' }));
  sink.report('c', Object.assign(new Error('c'), { code: 'C' }));

  const snapshot = sink.snapshot();
  assert.equal(snapshot.total, 4);
  assert.equal(snapshot.unique, 2);
  assert.equal(snapshot.dropped, 2);
  assert.equal(snapshot.top.reduce((sum, row) => sum + row.count, 0), 4);
  assert.equal(snapshot.top.find(row => row.scope === 'overflow').count, 2);
});

test('server and client sinks bound expected-error scope cardinality', () => {
  const server = createErrorSink({
    logger: { warn() {} },
    maxFingerprints: 8,
  });
  const client = clientErrorsModule.createClientErrorSink({ console: { warn() {} } });

  server.expected('overflow');
  client.expected('overflow');
  for (let index = 0; index < 10_000; index += 1) {
    server.expected(`server-expected-${index}`);
    client.expected(`client-expected-${index}`);
  }

  const serverSnapshot = server.snapshot();
  const clientSnapshot = client.snapshot();
  assert.equal(serverSnapshot.expectedTotal, 10_001);
  assert.ok(serverSnapshot.expected.length <= 8);
  assert.equal(serverSnapshot.expected.reduce((sum, row) => sum + row.count, 0), 10_001);
  assert.equal(clientSnapshot.expectedTotal, 10_001);
  assert.ok(clientSnapshot.expected.length <= 20);
  assert.equal(clientSnapshot.expected.reduce((sum, row) => sum + row.count, 0), 10_001);
});

test('server sink redacts secrets and PII from logs and record hooks', () => {
  const lines = [];
  const records = [];
  const sink = createErrorSink({
    logger: { warn(...args) { lines.push(args.join(' ')); } },
    minLogIntervalMs: 0,
    onRecord(entry) { records.push(entry); },
  });
  const error = new Error(
    'request failed token=definitely-not-a-real-secret for alice@example.com '
      + 'at /Users/example-alice/private/project.js',
  );
  error.stack = [
    error.message,
    '    at /Users/example-alice/private/project.js:1:2',
    'Authorization: Bearer placeholder-credential',
  ].join('\n');

  sink.report('privacy', error);

  const serialized = JSON.stringify({ lines, records });
  assert.doesNotMatch(serialized, /definitely-not-a-real-secret/);
  assert.doesNotMatch(serialized, /alice@example\.com/);
  assert.doesNotMatch(serialized, /\/Users\/example-alice/);
  assert.doesNotMatch(serialized, /placeholder-credential/);
  assert.match(serialized, /<email>/);
  assert.match(serialized, /<redacted>/);
  assert.match(serialized, /\/Users\/<user>/);
});

// The CLIENT telemetry redactor now
// keeps the drive letter that actually appeared (it used to rewrite every `X:\Users\…` to `C:\Users\…`
// — a wrong path AND, on a D: drive, a missed redaction) and covers POSIX `/home/` as well as
// `/Users/`. The profile segment is redacted whole, so a profile with a space is not half-leaked.
test('client sink redacts Windows and /home profiles, keeping the drive letter', () => {
  const sanitize = clientErrorsModule.sanitizeTelemetryText;

  assert.equal(sanitize('C:\\Users\\someone\\x', 2048), 'C:\\Users\\<user>\\x');
  assert.equal(sanitize('D:\\Users\\a b\\x', 2048), 'D:\\Users\\<user>\\x',
    'a non-C drive letter is kept AND a profile containing a space is redacted whole');
  assert.equal(sanitize('D:\\Users\\a b', 2048), 'D:\\Users\\<user>');
  assert.equal(sanitize('D:\\Users\\alice', 2048), 'D:\\Users\\<user>');
  assert.equal(sanitize('/home/someone/x', 2048), '/home/<user>/x');
  assert.equal(sanitize('/Users/someone/x', 2048), '/Users/<user>/x', 'the existing /Users/ case is unchanged');

  // A drive-path inside a longer line: the profile goes, the rest of the path stays.
  assert.equal(sanitize('at D:\\Users\\alice\\proj\\file.js:12:3', 2048), 'at D:\\Users\\<user>\\proj\\file.js:12:3');

  // In a sentence: the profile is redacted in place and the prose around it survives.
  assert.equal(sanitize('open D:\\Users\\someone\\x failed', 2048), 'open D:\\Users\\<user>\\x failed');
});

// `--ctm-mono` is the ONE monospace stack. This is a SOURCE assertion,
// not a rendered one: the browser spec that would render it is not in this file's reach, and no other
// test file this change owns reads CSS, so the check lives here (see the task report's note on why).
// The sites are located by SELECTOR, not by line number: the original numbers are pre-change and other
// branches shift the files (main's CtmModelPicker block moved memda-session.css by +46 lines), so a
// line pin rots on every merge. Each selector below is one site, and its rule must read the token.
test('every listed monospace declaration reads var(--ctm-mono), and :root defines the token', () => {
  const css = relative => fs.readFileSync(path.join(__dirname, '..', relative), 'utf8');
  const TOKEN = "--ctm-mono: 'SF Mono', ui-monospace, Menlo, 'Cascadia Mono', Consolas, 'Courier New', monospace;";

  // Selector -> the rule must read var(--ctm-mono). app.css and prompts.css use it,
  // as do memda-session.css and setup.css. Whitespace inside a selector matches any run of whitespace.
  const sites = {
    'public/css/app.css': [
      '.thought-group.tool-activity-group .thought-group-preview',
      '.thought-group.combined-activity-group .thought-group-preview',
      '.thought-group.codex-warning-group .thought-group-preview',
      '.thought-group.system-activity-group .thought-group-preview',
      '.thought-group .tool-result-item .msg-text',
      '.tool-badge',
      '.progress-log',
      '#tray-provider-slot',
      '.snapshot-loading-text',
      '.resume-chip',
      '.resume-chip-flyout',
      '.snapshot-loading-preview',
      '.snapshot-loading-detail',
    ],
    'public/css/prompts.css': [
      '.pe-modal textarea',
      '.pe-view .pe-view-ct',
      '.pe-tag-chip .pe-tag-ct',
      '.prompt-item .prompt-meta .pe-varbadge',
      '.prompt-item .prompt-meta .pe-vbadge',
      '.pe-token-meter',
      '.pe-var-chip',
      '.pe-var-inline',
      '.pe-md-preview code',
      '.pe-ff-input',
      '.pe-ff-dyn code',
      '.pe-ff-btn .pe-ff-kbd',
      '.pe-diff-stat',
      '.pe-insert-btn',
      '.pe-palette-foot .kbd',
    ],
    'public/css/memda-session.css': [
      '.memda-perm-detail',
      '.coding-summary-card .csum-file',
      '.coding-summary-card .csum-runbox',
      '.agent-tool-names',
    ],
    'public/css/setup.css': [
      '#setup-panel input[type="password"]',
    ],
  };

  for (const [file, selectors] of Object.entries(sites)) {
    const text = css(file);
    for (const selector of selectors) {
      // Literal-match the selector, then require its declaration block (no nesting in any rule)
      // to carry var(--ctm-mono). A rule whose selector matches but omits the token fails.
      const pattern = new RegExp(
        selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/\s+/g, '\\s+')
        + '\\s*\\{[^{}]*var\\(--ctm-mono\\)');
      assert.match(text, pattern,
        `${file}: the rule for \`${selector}\` must read var(--ctm-mono)`);
    }
  }

  // The token is DEFINED on :root in app.css, and prompts.css carries its own copy because
  // public/prompts.html loads no stylesheet at all (it never loads app.css).
  const appRows = css('public/css/app.css').split(/\r?\n/);
  const appRootAt = appRows.findIndex((row) => /^\s*:root\s*\{/.test(row));
  assert.notEqual(appRootAt, -1, 'app.css must keep its `:root {` rule');
  assert.ok(appRows.slice(appRootAt, appRootAt + 12).some((row) => row.trim() === TOKEN),
    'app.css :root must define the shared --ctm-mono token');

  const promptRows = css('public/css/prompts.css').split(/\r?\n/);
  const promptRootAt = promptRows.findIndex((row) => /^\s*:root\s*\{/.test(row));
  assert.notEqual(promptRootAt, -1, 'prompts.css must define its own :root token block');
  assert.ok(promptRows.slice(promptRootAt, promptRootAt + 12).some((row) => row.trim() === TOKEN),
    'prompts.css :root must define the same --ctm-mono token');
});

test('server sink and all helpers never throw when diagnostics are hostile', async () => {
  const circular = {};
  circular.self = circular;
  const hostile = {};
  Object.defineProperties(hostile, {
    code: { get() { throw new Error('code getter'); } },
    name: { get() { throw new Error('name getter'); } },
    message: { get() { throw new Error('message getter'); } },
    stack: { get() { throw new Error('stack getter'); } },
  });
  const sink = createErrorSink({
    logger: {
      get warn() { throw new Error('logger getter'); },
      get error() { throw new Error('logger getter'); },
    },
    onRecord() { throw new Error('record hook'); },
    now() { throw new Error('clock'); },
  });

  for (const value of [null, undefined, circular, hostile, Symbol('bad'), 42]) {
    assert.doesNotThrow(() => sink.report('hostile', value));
  }
  assert.doesNotThrow(() => sink.expected(hostile));
  assert.equal(sink.bestEffort('sync', () => { throw hostile; }, 'fallback'), 'fallback');
  assert.equal(await sink.bestEffortAsync('async', async () => { throw hostile; }, 'fallback'), 'fallback');
  assert.doesNotThrow(() => sink.tail('tail')(hostile));
  assert.doesNotThrow(() => sink.snapshot());
  assert.doesNotThrow(() => sink.reset());
  assert.equal(sink.snapshot().total, 0);
});

test('server sink kill switch silences logging without losing counts', () => {
  const previous = process.env.CTM_ERROR_SINK;
  const lines = [];
  const sink = createErrorSink({ logger: { warn(line) { lines.push(line); } }, minLogIntervalMs: 0 });
  try {
    process.env.CTM_ERROR_SINK = '0';
    sink.report('disabled', new Error('still counted'));
    assert.equal(lines.length, 0);
    assert.equal(sink.snapshot().total, 1);

    process.env.CTM_ERROR_SINK = '1';
    sink.report('enabled', new Error('logged'));
    assert.equal(lines.length, 1);
    assert.equal(sink.snapshot().total, 2);
  } finally {
    if (previous === undefined) delete process.env.CTM_ERROR_SINK;
    else process.env.CTM_ERROR_SINK = previous;
  }
});

test('server sink handles a 10k-report storm with bounded logs', () => {
  let logLines = 0;
  const sink = createErrorSink({
    logger: { warn() { logLines += 1; } },
    rollupEvery: 100,
    minLogIntervalMs: 0,
    now: () => 0,
  });
  const errors = Array.from({ length: 50 }, (_, index) => (
    Object.assign(new Error(`failure ${index}`), { code: `E${index}` })
  ));

  for (let index = 0; index < 10_000; index += 1) {
    sink.report(`storm:${index % 50}`, errors[index % 50]);
  }

  assert.equal(sink.snapshot().total, 10_000);
  assert.equal(logLines, 150, 'each of 50 fingerprints logs its first, 100th, and 200th report');
});

test('client sink is CJS-loadable, bounded, bridged to ClientHealth, and rolls up first/50th', () => {
  assert.equal(typeof clientErrorsModule.report, 'function');
  assert.equal(typeof clientErrorsModule.createClientErrorSink, 'function');
  const lines = [];
  const health = [];
  const client = clientErrorsModule.createClientErrorSink({
    console: { warn(...args) { lines.push(args); } },
    ClientHealth: { recordError(...args) { health.push(args); } },
  });

  for (let index = 0; index < 1000; index += 1) {
    client.report('panel:42', new Error(`failed /tmp/panel-${index}.js`));
  }

  const snapshot = client.snapshot();
  assert.equal(snapshot.total, 1000);
  assert.equal(snapshot.unique, 1);
  assert.equal(snapshot.top[0].count, 1000);
  assert.equal(lines.length, 21);
  assert.equal(health.length, 1000);
  assert.equal(health[0][0], 'client-error');
  assert.equal(health[0][1], 'panel:42');

  for (let index = 0; index < 200; index += 1) {
    client.report(`unique:${index}`, new Error(`unique ${index}`));
  }
  assert.equal(client.snapshot().unique, 128);
  assert.ok(client.snapshot().dropped > 0);
});

test('client helpers contain render and fetch failures and tail never rejects onward', async () => {
  const lines = [];
  const fetches = [];
  const client = clientErrorsModule.createClientErrorSink({
    console: { warn(line) { lines.push(line); } },
    async fetch(url, options) {
      fetches.push({ url, options });
      if (url === '/network') throw new Error('offline');
      if (url === '/bad') return { ok: false, status: 503, async json() { return { degraded: true }; } };
      return { ok: true, status: 200, async json() { return { value: 1 }; } };
    },
  });

  assert.equal(client.safeRender('timeline', () => { throw new Error('paint'); }), undefined);
  assert.equal(
    await client.safeRender('async-timeline', async () => { throw new Error('async paint'); }),
    undefined,
  );
  assert.deepEqual(await client.fetchJsonChecked('/ok', { label: 'ok-panel', headers: { accept: 'application/json' } }), {
    ok: true,
    status: 200,
    data: { value: 1 },
    error: null,
  });
  assert.deepEqual(await client.fetchJsonChecked('/bad', { label: 'bad-panel' }), {
    ok: false,
    status: 503,
    data: { degraded: true },
    error: 'HTTP 503',
  });
  assert.deepEqual(await client.fetchJsonChecked('/network', { label: 'network-panel' }), {
    ok: false,
    status: 0,
    data: null,
    error: 'offline',
  });
  assert.equal('label' in fetches[0].options, false);
  assert.doesNotThrow(() => client.tail('promise-tail')(new Error('tail')));
  assert.doesNotThrow(() => client.expected('optional-panel'));
  assert.ok(lines.length >= 4);
  assert.ok(client.snapshot().top.some(entry => entry.scope === 'render:async-timeline'));
});

test('client fetch helper contains hostile URL coercion failures', async () => {
  const client = clientErrorsModule.createClientErrorSink({ console: { warn() {} } });
  const hostileUrl = {
    [Symbol.toPrimitive]() {
      throw new Error('url coercion failed');
    },
  };

  await assert.doesNotReject(async () => {
    const result = await client.fetchJsonChecked(hostileUrl, {});
    assert.equal(result.ok, false);
    assert.equal(result.status, 0);
  });
  assert.equal(client.snapshot().total, 1);
});

test('ClientHealth keeps 30 enriched errors and derives message and stack head', () => {
  const previousCore = globalThis.ClientHealthCore;
  globalThis.ClientHealthCore = require('../public/js/client-health-core');
  const modulePath = require.resolve('../public/js/client-health-main');
  delete require.cache[modulePath];
  try {
    const clientHealth = require(modulePath);
    for (let index = 0; index < 35; index += 1) {
      clientHealth.recordError(
        'unhandledrejection',
        'TypeError',
        `message-${index}`,
        `TypeError: stack-${index}\n    at test.js:1:1`,
      );
    }
    const errors = clientHealth._errorSnapshot();
    assert.equal(errors.length, 30);
    assert.deepEqual(errors[0], {
      at: errors[0].at,
      kind: 'unhandledrejection',
      name: 'TypeError',
      message: 'message-5',
      stackHead: 'TypeError: stack-5',
    });
    assert.equal(errors.at(-1).message, 'message-34');
  } finally {
    delete require.cache[modulePath];
    if (previousCore === undefined) delete globalThis.ClientHealthCore;
    else globalThis.ClientHealthCore = previousCore;
  }
});

test('desktop/mobile/server/worker wiring loads and exposes the sink', () => {
  const desktop = read('public/index.html');
  const mobile = read('public/m/index.html');
  const mobileApp = read('public/m/app.js');
  const server = read('server.js');
  assert.ok(desktop.indexOf('js/client-error-sink.js') < desktop.indexOf('js/client-health-main.js'));
  assert.ok(mobile.indexOf('/js/client-error-sink.js') < mobile.indexOf('/m/app.js'));
  assert.match(mobileApp, /addEventListener\(['"]error['"]/);
  assert.match(mobileApp, /addEventListener\(['"]unhandledrejection['"]/);
  assert.match(mobileApp, /ClientErrors\.report/);
  assert.match(server, /createErrorSink\(\{\s*name:\s*['"]server['"]/);
  assert.match(server, /const _logDroppedBestEffortOp = errorSink\.report/);

  for (const worker of ['db-owner-worker.js', 'read-pool-worker.js', 'worktree-worker.js']) {
    const source = require('./helpers/source-slice').readLogicalSource(`packages/ctm/workers/${worker}`);
    assert.match(source, /createErrorSink/);
    assert.match(source, /errors:\s*errorSink\.snapshot\(\)/);
  }
});
