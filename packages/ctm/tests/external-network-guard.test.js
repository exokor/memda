'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');

const {
  createExternalNetworkPolicy,
  installExternalNetworkGuard,
  armExternalNetworkGuardFromEnv,
  setPoolOriginSource,
  isPoolOriginAdmitted,
} = require('@memda/shared/network/external-network-guard');

test('external network policy always permits loopback and Unix sockets', () => {
  const policy = createExternalNetworkPolicy({
    CTM_NETWORK_MODE: 'local-only',
  });

  for (const host of ['', 'localhost', '127.0.0.1', '::1', '0.0.0.0', '::']) {
    assert.equal(policy.allows(host), true, `${host || '(default host)'} should be local`);
  }
  assert.equal(policy.allows('/tmp/ctm-test.sock'), true);
  assert.equal(policy.allows('api.openai.com'), false);
});

test('allowlist mode permits exact hosts and subdomains without widening to siblings', () => {
  const policy = createExternalNetworkPolicy({
    CTM_NETWORK_MODE: 'allowlist',
    CTM_NETWORK_ALLOWLIST: 'openai.com, registry.npmjs.org',
  });

  assert.equal(policy.allows('api.openai.com'), true);
  assert.equal(policy.allows('openai.com'), true);
  assert.equal(policy.allows('registry.npmjs.org'), true);
  assert.equal(policy.allows('notopenai.com'), false);
  assert.equal(policy.allows('npmjs.org'), false);
});

test('installed guard blocks external net/tls/http/fetch calls and preserves local connects', async () => {
  const calls = [];
  const netModule = {
    connect(...args) { calls.push(['net.connect', ...args]); return 'net'; },
    createConnection(...args) { calls.push(['net.createConnection', ...args]); return 'connection'; },
  };
  const tlsModule = {
    connect(...args) { calls.push(['tls.connect', ...args]); return 'tls'; },
  };
  const httpModule = {
    request(...args) { calls.push(['http.request', ...args]); return 'request'; },
    get(...args) { calls.push(['http.get', ...args]); return 'get'; },
  };
  const httpsModule = {
    request(...args) { calls.push(['https.request', ...args]); return 'secure-request'; },
    get(...args) { calls.push(['https.get', ...args]); return 'secure-get'; },
  };
  const globalObject = {
    fetch: async (...args) => { calls.push(['fetch', ...args]); return 'fetch'; },
  };

  installExternalNetworkGuard({
    env: { CTM_NETWORK_MODE: 'local-only', CTM_NETWORK_GUARD_CONTEXT: 'unit-test' },
    netModule,
    tlsModule,
    httpModule,
    httpsModule,
    globalObject,
  });

  assert.equal(netModule.connect({ host: '127.0.0.1', port: 3456 }), 'net');
  assert.equal(netModule.createConnection(3456, 'localhost'), 'connection');
  assert.equal(tlsModule.connect({ host: '::1', port: 443 }), 'tls');
  assert.equal(httpModule.get('http://127.0.0.1:3456/health'), 'get');

  for (const invoke of [
    () => netModule.connect({ host: 'example.com', port: 80 }),
    () => netModule.createConnection(443, 'api.openai.com'),
    () => tlsModule.connect({ hostname: 'telemetry.example.invalid', port: 443 }),
    () => httpsModule.request('https://example.com/private'),
    () => httpModule.get({ hostname: 'api.openai.com', path: '/' }),
  ]) {
    assert.throws(invoke, (error) => {
      assert.equal(error.code, 'CTM_EXTERNAL_NETWORK_DISABLED');
      assert.match(error.message, /unit-test/);
      return true;
    });
  }

  await assert.rejects(globalObject.fetch('https://mcp.logs.example.com'), (error) => {
    assert.equal(error.code, 'CTM_EXTERNAL_NETWORK_DISABLED');
    return true;
  });
  await assert.rejects(globalObject.fetch({ url: 'https://telemetry.example.invalid/private' }), (error) => {
    assert.equal(error.code, 'CTM_EXTERNAL_NETWORK_DISABLED');
    assert.equal(error.host, 'telemetry.example.invalid');
    return true;
  });

  assert.equal(calls.length, 4, 'blocked calls never reach the underlying connector');
});

test('audit mode observes (never blocks) and logs non-local hosts via the logger DI option', () => {
  const calls = [];
  const logLines = [];
  const netModule = {
    connect(...args) { calls.push(args); return 'net'; },
  };

  const result = installExternalNetworkGuard({
    env: { CTM_NETWORK_MODE: 'audit', CTM_NETWORK_GUARD_CONTEXT: 'audit-test' },
    netModule,
    tlsModule: {},
    httpModule: {},
    httpsModule: {},
    globalObject: {},
    logger: (line) => logLines.push(line),
  });

  assert.equal(result.installed, true);
  assert.equal(result.policy.mode, 'audit');

  // Non-local host: proceeds unchanged AND is observed.
  const outcome = netModule.connect({ host: 'api.openai.com', port: 443 });
  assert.equal(outcome, 'net', 'audit mode must never throw or alter the return value');
  assert.equal(calls.length, 1, 'the original connector was actually called');
  assert.equal(logLines.length, 1);
  assert.match(logLines[0], /^\[net-guard\] observed host=api\.openai\.com mode=audit ctx=audit-test via=net\.connect stack=/);

  // Local host: proceeds unchanged and is NOT logged.
  netModule.connect({ host: '127.0.0.1', port: 3456 });
  assert.equal(calls.length, 2);
  assert.equal(logLines.length, 1, 'loopback traffic is not observed/logged');
});

test('blocked log line carries host/mode/ctx/via/stack and is rate-limited per host per window', () => {
  const logLines = [];
  const netModule = {
    connect() { return 'net'; },
    createConnection() { return 'connection'; },
  };

  installExternalNetworkGuard({
    env: { CTM_NETWORK_MODE: 'local-only', CTM_NETWORK_GUARD_CONTEXT: 'rate-limit-test' },
    netModule,
    tlsModule: {},
    httpModule: {},
    httpsModule: {},
    globalObject: {},
    logger: (line) => logLines.push(line),
  });

  assert.throws(() => netModule.connect({ host: 'api.openai.com', port: 443 }));
  assert.throws(() => netModule.connect({ host: 'api.openai.com', port: 443 }));
  assert.throws(() => netModule.connect({ host: 'api.openai.com', port: 443 }));

  assert.equal(logLines.length, 1, 'two calls to the same host within the 60s window log once');
  const line = logLines[0];
  assert.match(line, /^\[net-guard\] blocked host=api\.openai\.com mode=local-only ctx=rate-limit-test via=net\.connect stack=/);
  // Stack field is present and non-empty (at least the frame that made this call).
  const stackField = line.slice(line.indexOf('stack=') + 'stack='.length);
  assert.ok(stackField.length > 0, 'stack field must not be empty');

  // A different host is not suppressed by the first host's rate limit.
  assert.throws(() => netModule.createConnection(443, 'registry.npmjs.org'));
  assert.equal(logLines.length, 2);
  assert.match(logLines[1], /host=registry\.npmjs\.org/);
  assert.match(logLines[1], /via=net\.createConnection/);
});

test('CTM_NETWORK_GUARD_LOG=0 silences both blocked and observed log lines', () => {
  const blockedLines = [];
  const observedLines = [];

  const blockedNet = { connect() { return 'net'; } };
  installExternalNetworkGuard({
    env: { CTM_NETWORK_MODE: 'local-only', CTM_NETWORK_GUARD_LOG: '0' },
    netModule: blockedNet,
    tlsModule: {},
    httpModule: {},
    httpsModule: {},
    globalObject: {},
    logger: (line) => blockedLines.push(line),
  });
  assert.throws(() => blockedNet.connect({ host: 'api.openai.com', port: 443 }));
  assert.equal(blockedLines.length, 0);

  const auditNet = { connect() { return 'net'; } };
  installExternalNetworkGuard({
    env: { CTM_NETWORK_MODE: 'audit', CTM_NETWORK_GUARD_LOG: '0' },
    netModule: auditNet,
    tlsModule: {},
    httpModule: {},
    httpsModule: {},
    globalObject: {},
    logger: (line) => observedLines.push(line),
  });
  auditNet.connect({ host: 'api.openai.com', port: 443 });
  assert.equal(observedLines.length, 0);
});

test('armExternalNetworkGuardFromEnv is idempotent (double call never double-wraps)', () => {
  const netModule = { connect() { return 'net'; } };
  const options = {
    env: { CTM_NETWORK_MODE: 'local-only', CTM_NETWORK_GUARD_CONTEXT: 'idempotent-test' },
    netModule,
    tlsModule: {},
    httpModule: {},
    httpsModule: {},
    globalObject: {},
  };

  const first = armExternalNetworkGuardFromEnv(options);
  assert.equal(first.installed, true);
  const patchedOnce = netModule.connect;

  const second = armExternalNetworkGuardFromEnv(options);
  assert.equal(second.installed, true);
  assert.equal(netModule.connect, patchedOnce, 'a second arm call must not re-wrap the already-patched method');

  assert.throws(() => netModule.connect({ host: 'api.openai.com', port: 443 }), (error) => {
    assert.equal(error.code, 'CTM_EXTERNAL_NETWORK_DISABLED');
    return true;
  });
});

test('armExternalNetworkGuardFromEnv defaults to audit (installed:true) when mode is unset/empty', () => {
  const unset = armExternalNetworkGuardFromEnv({ env: {} });
  assert.equal(unset.installed, true);
  assert.equal(unset.mode, 'audit');
  assert.equal(unset.policy.mode, 'audit');

  const empty = armExternalNetworkGuardFromEnv({ env: { CTM_NETWORK_MODE: '  ' } });
  assert.equal(empty.installed, true);
  assert.equal(empty.mode, 'audit');
});

test('armExternalNetworkGuardFromEnv honors explicit opt-out values (case-insensitive, trimmed)', () => {
  for (const raw of ['unrestricted', 'UNRESTRICTED', '0', 'off', ' Off ']) {
    const result = armExternalNetworkGuardFromEnv({ env: { CTM_NETWORK_MODE: raw } });
    assert.deepEqual(result, { installed: false, policy: null, mode: 'unrestricted' }, `raw=${JSON.stringify(raw)}`);
  }
});

test('armExternalNetworkGuardFromEnv keeps prior behavior for unrecognized mode values', () => {
  const resultGarbage = armExternalNetworkGuardFromEnv({ env: { CTM_NETWORK_MODE: 'not-a-real-mode' } });
  assert.deepEqual(resultGarbage, { installed: false, policy: null, mode: 'unrestricted' });
});

test('armExternalNetworkGuardFromEnv default-audit still blocks nothing and preserves local-only/allowlist behavior', () => {
  const netModule = { connect() { return 'net'; } };
  const result = armExternalNetworkGuardFromEnv({
    env: {},
    netModule,
    tlsModule: {},
    httpModule: {},
    httpsModule: {},
    globalObject: {},
  });
  assert.equal(result.installed, true);
  assert.equal(result.mode, 'audit');
  // Audit mode never throws/blocks — the original connector still runs.
  assert.equal(netModule.connect({ host: 'api.openai.com', port: 443 }), 'net');

  const localOnly = armExternalNetworkGuardFromEnv({
    env: { CTM_NETWORK_MODE: 'local-only' },
    netModule: { connect() { return 'net'; } },
    tlsModule: {},
    httpModule: {},
    httpsModule: {},
    globalObject: {},
  });
  assert.equal(localOnly.installed, true);
  assert.equal(localOnly.mode, 'local-only');
});

test('audit dedupe logs one full stack line then one summary line for a storm of 100 hits to one host', () => {
  const logLines = [];
  const netModule = { connect() { return 'net'; } };
  let now = 1_000_000;

  installExternalNetworkGuard({
    env: { CTM_NETWORK_MODE: 'audit', CTM_NETWORK_GUARD_CONTEXT: 'dedupe-test' },
    netModule,
    tlsModule: {},
    httpModule: {},
    httpsModule: {},
    globalObject: {},
    logger: (line) => logLines.push(line),
    auditDedupeMs: 60_000,
  });

  const originalNow = Date.now;
  Date.now = () => now;
  try {
    for (let i = 0; i < 100; i += 1) {
      netModule.connect({ host: 'api.openai.com', port: 443 });
      now += 100; // 100 hits spread across 10s, well inside the 60s window
    }
  } finally {
    Date.now = originalNow;
  }

  // Semantics: the first hit logs the full stack line immediately. Hits 2..100
  // (99 more) land inside the window and are only counted. The summary line
  // (count includes the first hit, i.e. total hits observed in the window) is
  // emitted lazily on the NEXT hit after the window expires.
  assert.equal(logLines.length, 1, 'exactly one full stack line for the storm');
  assert.match(logLines[0], /^\[net-guard\] observed host=api\.openai\.com mode=audit ctx=dedupe-test via=net\.connect stack=/);

  Date.now = () => now + 60_001; // one more hit, now past the window
  try {
    netModule.connect({ host: 'api.openai.com', port: 443 });
  } finally {
    Date.now = originalNow;
  }

  assert.equal(logLines.length, 3, 'window-close summary line, plus a fresh full line for the post-window hit');
  assert.equal(
    logLines[1],
    '[net-guard] audit-summary host=api.openai.com ctx=dedupe-test count=100 windowMs=60000'
  );
  assert.match(logLines[2], /^\[net-guard\] observed host=api\.openai\.com mode=audit ctx=dedupe-test via=net\.connect stack=/);
});

test('audit dedupe is per (host, ctx) — different hosts never share a window/count', () => {
  const logLines = [];
  const netModule = { connect() { return 'net'; } };

  installExternalNetworkGuard({
    env: { CTM_NETWORK_MODE: 'audit', CTM_NETWORK_GUARD_CONTEXT: 'multi-host-test' },
    netModule,
    tlsModule: {},
    httpModule: {},
    httpsModule: {},
    globalObject: {},
    logger: (line) => logLines.push(line),
  });

  netModule.connect({ host: 'api.openai.com', port: 443 });
  netModule.connect({ host: 'registry.npmjs.org', port: 443 });
  netModule.connect({ host: 'api.openai.com', port: 443 });

  assert.equal(logLines.length, 2, 'each host gets its own first-hit full line; the repeat is suppressed');
  assert.match(logLines[0], /host=api\.openai\.com/);
  assert.match(logLines[1], /host=registry\.npmjs\.org/);
});

test('a lone (non-repeated) audit hit never produces a summary line, even after the window/flush', () => {
  const logLines = [];
  const netModule = { connect() { return 'net'; } };

  installExternalNetworkGuard({
    env: { CTM_NETWORK_MODE: 'audit', CTM_NETWORK_GUARD_CONTEXT: 'lone-hit-test' },
    netModule,
    tlsModule: {},
    httpModule: {},
    httpsModule: {},
    globalObject: {},
    logger: (line) => logLines.push(line),
    auditDedupeMs: 1, // expire almost immediately
  });

  netModule.connect({ host: 'api.openai.com', port: 443 });
  assert.equal(logLines.length, 1);

  // A later hit to a DIFFERENT host after the first host's window has expired
  // must not resurrect a summary for the lone first host (count was never > 1).
  netModule.connect({ host: 'registry.npmjs.org', port: 443 });
  assert.equal(logLines.length, 2);
  assert.doesNotMatch(logLines[1], /audit-summary/);
});


test('default guard diagnostics write stderr rather than machine-readable stdout', () => {
  const guard = require('@memda/shared/network/external-network-guard');
  const originalError = console.error;
  const lines = [];
  try {
    console.error = (line) => lines.push(line);
    const log = guard.makeRateLimitedLogger({});
    log({ outcome: 'observed', host: 'api.openai.com', policy: { mode: 'audit' }, context: 'machine-output', via: 'net.connect' });
    assert.match(lines[0], /^\[net-guard\] observed host=api\.openai\.com/);
  } finally { console.error = originalError; }
});

// A unit test once missed a stub and POSTed to the
// primary Memda at 127.0.0.1:3457 on every run. The guard decided purely by
// HOST and isLocalHost() allows every loopback host, so the primary was
// reachable from any test. Root CLAUDE.md: "NEVER test code changes against
// the primary instance (port 3456/3457)." These tests assert the guard now
// refuses loopback:{3456,3457,3458} whenever it is installed with a TEST
// context (CTM_NETWORK_GUARD_CONTEXT ending in '-tests' or '-e2e'), in every
// mode a test context can run in (local-only, allowlist, audit) — and that
// non-test contexts (real CTM/Memda processes) are completely unaffected.
function makeTestModules() {
  return {
    netModule: { connect(...args) { return ['net.connect', args]; }, createConnection(...args) { return ['net.createConnection', args]; } },
    tlsModule: { connect(...args) { return ['tls.connect', args]; } },
    httpModule: { request(...args) { return ['http.request', args]; }, get(...args) { return ['http.get', args]; } },
    httpsModule: { request(...args) { return ['https.request', args]; }, get(...args) { return ['https.get', args]; } },
  };
}

for (const mode of ['local-only', 'allowlist']) {
  test(`test context (${mode}) refuses loopback:{3456,3457,3458} via net/http/tls/fetch, distinct error code`, async () => {
    const { netModule, tlsModule, httpModule, httpsModule } = makeTestModules();
    const globalObject = { fetch: async (...args) => ['fetch', args] };

    installExternalNetworkGuard({
      env: {
        CTM_NETWORK_MODE: mode,
        CTM_NETWORK_ALLOWLIST: 'example.com',
        CTM_NETWORK_GUARD_CONTEXT: 'ctm-tests',
      },
      netModule,
      tlsModule,
      httpModule,
      httpsModule,
      globalObject,
    });

    const assertRefusesPrimaryPort = (invoke) => {
      assert.throws(invoke, (error) => {
        assert.equal(error.code, 'CTM_PRIMARY_PORT_FROM_TEST');
        assert.match(error.message, /ctm-tests/);
        return true;
      });
    };

    assertRefusesPrimaryPort(() => netModule.connect(3457, '127.0.0.1'));
    assertRefusesPrimaryPort(() => netModule.connect({ host: '127.0.0.1', port: 3457 }));
    assertRefusesPrimaryPort(() => netModule.createConnection(3456, 'localhost'));
    assertRefusesPrimaryPort(() => tlsModule.connect({ host: '::1', port: 3458 }));
    assertRefusesPrimaryPort(() => httpModule.request({ hostname: '127.0.0.1', port: 3457, path: '/api/decide' }));
    assertRefusesPrimaryPort(() => httpModule.request('http://127.0.0.1:3457/api/decide'));
    assertRefusesPrimaryPort(() => httpsModule.get('https://localhost:3458/mcp'));

    await assert.rejects(globalObject.fetch('http://127.0.0.1:3457/api/decide'), (error) => {
      assert.equal(error.code, 'CTM_PRIMARY_PORT_FROM_TEST');
      assert.match(error.message, /127\.0\.0\.1:3457/);
      return true;
    });
    await assert.rejects(globalObject.fetch({ url: 'http://localhost:3456/health' }), (error) => {
      assert.equal(error.code, 'CTM_PRIMARY_PORT_FROM_TEST');
      return true;
    });
  });
}

test('audit-mode test context also refuses loopback primary ports (never just observes)', () => {
  const { netModule } = makeTestModules();
  const logLines = [];

  installExternalNetworkGuard({
    env: { CTM_NETWORK_MODE: 'audit', CTM_NETWORK_GUARD_CONTEXT: 'memda-tests' },
    netModule,
    tlsModule: {},
    httpModule: {},
    httpsModule: {},
    globalObject: {},
    logger: (line) => logLines.push(line),
  });

  assert.throws(() => netModule.connect({ host: '127.0.0.1', port: 3457 }), (error) => {
    assert.equal(error.code, 'CTM_PRIMARY_PORT_FROM_TEST');
    return true;
  });
  // Audit mode's normal "observed, never blocks" behavior must not have run —
  // no audit-observed line should have been logged for this host.
  assert.ok(!logLines.some((line) => /^\[net-guard\] observed/.test(line)), 'primary-port refusal preempts audit observation');
});

test('e2e test context (CTM_NETWORK_GUARD_CONTEXT ending in -e2e) also refuses primary ports', () => {
  const { netModule } = makeTestModules();
  installExternalNetworkGuard({
    env: { CTM_NETWORK_MODE: 'allowlist', CTM_NETWORK_GUARD_CONTEXT: 'ctm-e2e' },
    netModule,
    tlsModule: {},
    httpModule: {},
    httpsModule: {},
    globalObject: {},
  });
  assert.throws(() => netModule.connect({ host: '127.0.0.1', port: 3456 }), (error) => {
    assert.equal(error.code, 'CTM_PRIMARY_PORT_FROM_TEST');
    return true;
  });
});

test('test context still allows loopback on a non-primary (ephemeral) port', () => {
  const { netModule } = makeTestModules();
  installExternalNetworkGuard({
    env: { CTM_NETWORK_MODE: 'local-only', CTM_NETWORK_GUARD_CONTEXT: 'ctm-tests' },
    netModule,
    tlsModule: {},
    httpModule: {},
    httpsModule: {},
    globalObject: {},
  });
  assert.deepEqual(netModule.connect({ host: '127.0.0.1', port: 51234 }), ['net.connect', [{ host: '127.0.0.1', port: 51234 }]]);
  assert.deepEqual(netModule.connect(51234, '127.0.0.1'), ['net.connect', [51234, '127.0.0.1']]);
});

test('non-test context (e.g. ctm-process, or unset) is unaffected — primary ports remain reachable (production)', () => {
  const { netModule } = makeTestModules();
  installExternalNetworkGuard({
    env: { CTM_NETWORK_MODE: 'local-only', CTM_NETWORK_GUARD_CONTEXT: 'ctm-process' },
    netModule,
    tlsModule: {},
    httpModule: {},
    httpsModule: {},
    globalObject: {},
  });
  assert.deepEqual(netModule.connect({ host: '127.0.0.1', port: 3457 }), ['net.connect', [{ host: '127.0.0.1', port: 3457 }]]);

  const { netModule: netModuleUnset } = makeTestModules();
  installExternalNetworkGuard({
    env: { CTM_NETWORK_MODE: 'local-only' }, // CTM_NETWORK_GUARD_CONTEXT unset -> defaults to 'ctm-process'
    netModule: netModuleUnset,
    tlsModule: {},
    httpModule: {},
    httpsModule: {},
    globalObject: {},
  });
  assert.deepEqual(netModuleUnset.connect({ host: '127.0.0.1', port: 3458 }), ['net.connect', [{ host: '127.0.0.1', port: 3458 }]]);
});

test('unix socket paths are exempt from the primary-port rule even in a test context', () => {
  const { netModule, httpModule } = makeTestModules();
  installExternalNetworkGuard({
    env: { CTM_NETWORK_MODE: 'local-only', CTM_NETWORK_GUARD_CONTEXT: 'ctm-tests' },
    netModule,
    tlsModule: {},
    httpModule,
    httpsModule: {},
    globalObject: {},
  });
  assert.deepEqual(netModule.connect({ path: '/tmp/ctm-test.sock' }), ['net.connect', [{ path: '/tmp/ctm-test.sock' }]]);
  assert.deepEqual(
    httpModule.request({ socketPath: '/tmp/ctm-test.sock', path: '/health' }),
    ['http.request', [{ socketPath: '/tmp/ctm-test.sock', path: '/health' }]]
  );
});

// A machine row's SSH/tailnet forward is `http://<name>.localhost:<port>` — the name
// RFC 6761 §6.3 reserves for the loopback interface. `CTM_NETWORK_MODE=local-only` (the tools/dev.sh
// default) refused those rows before this fix, because the guard only recognized the bare
// `localhost`. The rule is the `.localhost` SUFFIX, so a lookalike host that merely contains the word
// is still external.
test('local-only classifies <name>.localhost as loopback, and nothing else as local', () => {
  const policy = createExternalNetworkPolicy({ CTM_NETWORK_MODE: 'local-only' });
  for (const host of ['dev-4621.localhost:4621', 'box-a.localhost:3556', 'BOX-A.LOCALHOST:3556', 'x.localhost']) {
    assert.equal(policy.allows(host), true, `${host} is a loopback row`);
  }
  for (const host of ['localhost.evil.com', 'notlocalhost', 'box-a.localhost.evil.com', 'box-a.tail1234.ts.net']) {
    assert.equal(policy.allows(host), false, `${host} is not loopback`);
  }
  // The allowlist mode is unchanged: these rows are loopback there too, and no suffix rule widened it.
  const allowlist = createExternalNetworkPolicy({ CTM_NETWORK_MODE: 'allowlist', CTM_NETWORK_ALLOWLIST: 'example.com' });
  assert.equal(allowlist.allows('dev-4621.localhost:4621'), true);
  assert.equal(allowlist.allows('box-a.tail1234.ts.net'), false);
});

test('a test context refuses the primary ports on a <name>.localhost row too', () => {
  const { netModule, httpModule } = makeTestModules();
  installExternalNetworkGuard({
    env: { CTM_NETWORK_MODE: 'local-only', CTM_NETWORK_GUARD_CONTEXT: 'ctm-tests' },
    netModule,
    tlsModule: {},
    httpModule,
    httpsModule: {},
    globalObject: {},
  });
  // A `<name>.localhost` host IS loopback, so the test-context primary-port rule sees it — the same
  // refusal a raw 127.0.0.1/3456 gets. This is the fix behaving correctly, not a regression.
  assert.throws(() => netModule.connect({ host: 'x.localhost', port: 3456 }), (error) => {
    assert.equal(error.code, 'CTM_PRIMARY_PORT_FROM_TEST');
    return true;
  });
  assert.throws(() => httpModule.request('http://x.localhost:3457/api/decide'), (error) => {
    assert.equal(error.code, 'CTM_PRIMARY_PORT_FROM_TEST');
    return true;
  });
});

// In `allowlist` mode the guard is default-deny
// for every host outside loopback/`*.localhost`/`CTM_NETWORK_ALLOWLIST`, so a CTM box could not dial its
// own pool members. The pool-origin source (`setPoolOriginSource`) admits an EXACT `host:port` a current
// member's row names — and nothing else. The tests below pin the rule at the patched net/http/tls/fetch
// call sites, the live re-read (no reinstall), and fail-closed on a throwing source.
function installAllowlistGuard(modules, logLines, env = {}) {
  return installExternalNetworkGuard({
    env: { CTM_NETWORK_MODE: 'allowlist', CTM_NETWORK_GUARD_CONTEXT: 'wp1-unit', ...env },
    netModule: modules.netModule,
    tlsModule: modules.tlsModule,
    httpModule: modules.httpModule,
    httpsModule: modules.httpsModule,
    globalObject: modules.globalObject,
    logger: (line) => logLines.push(line),
  });
}

test('allowlist mode admits the exact host:port the pool-origin source names, via fetch/http/net/tls', async () => {
  const { netModule, tlsModule, httpModule, httpsModule } = makeTestModules();
  const globalObject = { fetch: async (...args) => ['fetch', args] };
  const logLines = [];
  setPoolOriginSource(() => ['100.64.0.10:3466', 'hub.example.test:443']);
  try {
    installAllowlistGuard({ netModule, tlsModule, httpModule, httpsModule, globalObject }, logLines);

    // Allowed: the exact pairs, on every patched call site.
    assert.deepEqual(netModule.connect({ host: '100.64.0.10', port: 3466 }), ['net.connect', [{ host: '100.64.0.10', port: 3466 }]]);
    assert.deepEqual(tlsModule.connect({ hostname: 'hub.example.test', port: 443 }), ['tls.connect', [{ hostname: 'hub.example.test', port: 443 }]]);
    assert.deepEqual(httpModule.request('http://100.64.0.10:3466/api/health'), ['http.request', ['http://100.64.0.10:3466/api/health']]);
    assert.deepEqual(await globalObject.fetch('https://hub.example.test/manifest'), ['fetch', ['https://hub.example.test/manifest']]);

    // The `https://h` scheme default (443) matches a bare `hub.example.test:443` source entry.
    assert.deepEqual(httpsModule.get('https://hub.example.test/mcp'), ['https.get', ['https://hub.example.test/mcp']]);

    // Blocked: the same host on another port; an unregistered host; a SUBDOMAIN of a registered host.
    for (const invoke of [
      () => netModule.connect({ host: '100.64.0.10', port: 9999 }),
      () => netModule.connect({ host: 'evil.example.test', port: 443 }),
      () => httpsModule.request('https://sub.hub.example.test/'),
      () => httpModule.get({ hostname: '100.64.0.10', port: 3467, path: '/' }),
    ]) {
      assert.throws(invoke, (error) => {
        assert.equal(error.code, 'CTM_EXTERNAL_NETWORK_DISABLED');
        return true;
      });
    }
    await assert.rejects(globalObject.fetch('https://sub.hub.example.test/x'), (error) => {
      assert.equal(error.code, 'CTM_EXTERNAL_NETWORK_DISABLED');
      return true;
    });

    // A pool-admitted dial logs at most ONE line per distinct host:port per install.
    const admitted = logLines.filter((line) => line.includes('pool-admitted'));
    assert.equal(admitted.length, 2, `one line per admitted host:port, got ${JSON.stringify(admitted)}`);
    assert.match(admitted[0], /^\[net-guard\] pool-admitted host=100\.64\.0\.10 port=3466 ctx=wp1-unit$/);
    assert.match(admitted[1], /^\[net-guard\] pool-admitted host=hub\.example\.test port=443 ctx=wp1-unit$/);
    // The block line text is unchanged and still carries mode/ctx/via/stack.
    const blocked = logLines.filter((line) => line.includes('blocked host='));
    assert.ok(blocked.some((line) => /^\[net-guard\] blocked host=100\.64\.0\.10 mode=allowlist ctx=wp1-unit via=net\.connect stack=/.test(line)));
  } finally {
    setPoolOriginSource(null);
  }
});

test('the same source in local-only mode still blocks, and audit mode is unchanged', async () => {
  const localModules = makeTestModules();
  const localGlobal = { fetch: async (...args) => ['fetch', args] };
  setPoolOriginSource(() => ['hub.example.test:443']);
  try {
    const local = installExternalNetworkGuard({
      env: { CTM_NETWORK_MODE: 'local-only', CTM_NETWORK_GUARD_CONTEXT: 'wp1-unit' },
      ...localModules,
      globalObject: localGlobal,
    });
    assert.equal(local.policy.mode, 'local-only');
    assert.throws(() => localModules.netModule.connect({ host: 'hub.example.test', port: 443 }), (error) => {
      assert.equal(error.code, 'CTM_EXTERNAL_NETWORK_DISABLED');
      return true;
    });

    const auditModules = makeTestModules();
    const auditLines = [];
    installExternalNetworkGuard({
      env: { CTM_NETWORK_MODE: 'audit', CTM_NETWORK_GUARD_CONTEXT: 'wp1-unit' },
      ...auditModules,
      globalObject: { fetch: async () => 'fetch' },
      logger: (line) => auditLines.push(line),
    });
    // Audit never blocks and never logs a pool-admitted line (the pool rule is allowlist-only).
    assert.deepEqual(auditModules.netModule.connect({ host: 'hub.example.test', port: 443 }), ['net.connect', [{ host: 'hub.example.test', port: 443 }]]);
    assert.equal(auditLines.filter((line) => line.includes('pool-admitted')).length, 0);
    assert.ok(auditLines.some((line) => /^\[net-guard\] observed host=hub\.example\.test/.test(line)));
  } finally {
    setPoolOriginSource(null);
  }
});

test('the source is read live — a member added mid-run is admitted, a removed one is blocked again', () => {
  const { netModule, tlsModule, httpModule, httpsModule } = makeTestModules();
  const logLines = [];
  let current = ['a.example.test:443'];
  setPoolOriginSource(() => current);
  try {
    installAllowlistGuard({ netModule, tlsModule, httpModule, httpsModule, globalObject: {} }, logLines);

    assert.deepEqual(netModule.connect({ host: 'a.example.test', port: 443 }), ['net.connect', [{ host: 'a.example.test', port: 443 }]]);
    assert.throws(() => netModule.connect({ host: 'b.example.test', port: 443 }));

    // No reinstall: just what the source returns now.
    current = ['a.example.test:443', 'b.example.test:443'];
    assert.deepEqual(netModule.connect({ host: 'b.example.test', port: 443 }), ['net.connect', [{ host: 'b.example.test', port: 443 }]]);

    // Removed member is blocked again on the next dial.
    current = ['b.example.test:443'];
    assert.throws(() => netModule.connect({ host: 'a.example.test', port: 443 }), (error) => {
      assert.equal(error.code, 'CTM_EXTERNAL_NETWORK_DISABLED');
      return true;
    });

    // A {host, port} pair object is accepted, and a pair with no port is never admitted.
    current = [{ host: 'c.example.test', port: 3466 }, { host: 'd.example.test' }];
    assert.deepEqual(tlsModule.connect({ host: 'c.example.test', port: 3466 }), ['tls.connect', [{ host: 'c.example.test', port: 3466 }]]);
    assert.throws(() => tlsModule.connect({ host: 'd.example.test', port: 443 }));
  } finally {
    setPoolOriginSource(null);
  }
});

test('fail-closed: a source that throws admits nothing (the existing block applies)', () => {
  const { netModule, tlsModule, httpModule, httpsModule } = makeTestModules();
  const logLines = [];
  setPoolOriginSource(() => { throw new Error('registry read failed'); });
  try {
    installAllowlistGuard({ netModule, tlsModule, httpModule, httpsModule, globalObject: {} }, logLines);
    assert.equal(isPoolOriginAdmitted('hub.example.test', 443), false);
    assert.throws(() => netModule.connect({ host: 'hub.example.test', port: 443 }), (error) => {
      assert.equal(error.code, 'CTM_EXTERNAL_NETWORK_DISABLED');
      return true;
    });
    assert.equal(logLines.filter((line) => line.includes('pool-admitted')).length, 0);
  } finally {
    setPoolOriginSource(null);
  }
});

test('isPoolOriginAdmitted is exact-match only and null-port-safe', () => {
  setPoolOriginSource(() => ['hub.example.test:443', '100.64.0.10:3466']);
  try {
    assert.equal(isPoolOriginAdmitted('hub.example.test', 443), true);
    assert.equal(isPoolOriginAdmitted('HUB.EXAMPLE.TEST', '443'), true, 'host/port normalize');
    assert.equal(isPoolOriginAdmitted('sub.hub.example.test', 443), false, 'no suffix match');
    assert.equal(isPoolOriginAdmitted('hub.example.test', 80), false, 'port must match');
    assert.equal(isPoolOriginAdmitted('hub.example.test', null), false, 'unknown port is never admitted');
    assert.equal(isPoolOriginAdmitted('', 443), false);
  } finally {
    setPoolOriginSource(null);
  }
  // No source installed: never admits.
  assert.equal(isPoolOriginAdmitted('hub.example.test', 443), false);
});
