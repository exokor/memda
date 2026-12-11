'use strict';
// Boot-order + once-latch tests for the shared
// callable lib/mcp-gateway-boot.js#startMcpGatewayEarly, plus the
// structural pin that agent.js calls it before brain.initDb.
//
// (MIGRATE-before-SERVE + warmup 503): the order-pin tests below
// cover the migrate-before-start half. The "503 during warmup" half is
// DELIBERATELY NOT implemented here — verified against the real worker
// (workers/mcp-gateway-process.js) that createGatewayHub()/
// createDownstreamManager() are built SYNCHRONOUSLY and fully return
// before createGatewayServer()/server.listen() is ever called (main(),
// lines ~344-346 vs ~473). There is no window between the port binding and
// the hub/backend being ready to route — migrate itself also completes in
// the PARENT process before the child is even forked. So there is nothing
// for a warmup-503 state machine to guard; that half is a documented no-op,
// not silently skipped.
//
// Hermetic: no real ports 3456/3457/3458 touched. All eligibility/ordering
// tests use fake env objects + injected migrate/startClient fns. Never
// mutates process.env at module scope.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { sanitizedGitEnv } = require('../../../tools/git-test-env');

const {
  startMcpGatewayEarly,
  isGatewayEligible,
  _startGatewayWithMigration,
  _resetForTests,
} = require('../lib/mcp-gateway-boot');

// A "primary-like" env: no transient markers (NODE_TEST_CONTEXT unset, no
// tmp-rooted data dirs, no explicit disable) — this is what
// lib/mcp-integration.js#getMcpAutoConfigSkipReason treats as eligible.
function primaryEnv(extra = {}) {
  return { ...extra };
}

// A transient-instance env (mirrors what every test/dev child actually has
// via NODE_TEST_CONTEXT) — must be ineligible unless MEMDA_MCP_GATEWAY_PORT
// is set explicitly.
function transientEnv(extra = {}) {
  return { NODE_TEST_CONTEXT: '1', ...extra };
}

test('isGatewayEligible: primary-like env is eligible, transient env is not', () => {
  assert.equal(isGatewayEligible(primaryEnv()), true);
  assert.equal(isGatewayEligible(transientEnv()), false);
  // Explicit opt-in port still makes a transient instance eligible (a dev
  // instance that genuinely wants its own gateway).
  assert.equal(isGatewayEligible(transientEnv({ MEMDA_MCP_GATEWAY_PORT: '9999' })), true);
  // MEMDA_MCP_GATEWAY=0 always wins, even for an otherwise-primary env.
  assert.equal(isGatewayEligible(primaryEnv({ MEMDA_MCP_GATEWAY: '0' })), false);
});

test('ineligible env calls neither migrate nor startClient', async (t) => {
  t.after(_resetForTests);
  const calls = [];
  await startMcpGatewayEarly({
    env: transientEnv(),
    warn: () => {},
    deps: {
      migrate: () => { calls.push('migrate'); return Promise.resolve(); },
      startClient: () => { calls.push('startClient'); return Promise.resolve(); },
      migrateOnIneligible: () => { calls.push('migrateOnIneligible'); return Promise.resolve(); },
    },
  });
  assert.deepEqual(calls, ['migrateOnIneligible']);
});

test('eligible env awaits migrate before invoking startClient (order pin)', async (t) => {
  t.after(_resetForTests);
  const calls = [];
  await startMcpGatewayEarly({
    env: primaryEnv(),
    warn: () => { throw new Error('warn should not fire on the happy path'); },
    deps: {
      migrate: () => new Promise((resolve) => setTimeout(() => { calls.push('migrate'); resolve(); }, 5)),
      startClient: () => { calls.push('startClient'); return Promise.resolve(); },
    },
  });
  assert.deepEqual(calls, ['migrate', 'startClient']);
});

test('once-latch: a second invocation does NOT re-run migrate or startClient', async (t) => {
  t.after(_resetForTests);
  const calls = [];
  const deps = {
    migrate: () => { calls.push('migrate'); return Promise.resolve(); },
    startClient: () => { calls.push('startClient'); return Promise.resolve(); },
  };

  const first = startMcpGatewayEarly({ env: primaryEnv(), warn: () => {}, deps });
  // Second call: DIFFERENT deps object, proving it's not just deep-equal
  // args being coincidentally re-run — the once-latch must return the SAME
  // promise and never touch these fns at all.
  const secondCalls = [];
  const second = startMcpGatewayEarly({
    env: primaryEnv(),
    warn: () => {},
    deps: {
      migrate: () => { secondCalls.push('migrate'); return Promise.resolve(); },
      startClient: () => { secondCalls.push('startClient'); return Promise.resolve(); },
    },
  });

  assert.equal(first, second, 'second call must return the identical promise (once-latch)');
  await Promise.all([first, second]);

  assert.deepEqual(calls, ['migrate', 'startClient']);
  assert.deepEqual(secondCalls, [], 'second call\'s injected deps must never run');
});

test('RED-FIRST: a naive (non-latched) double-start DOES fork/migrate twice', async () => {
  // Documents what the bug looks like without the once-latch: calling the
  // raw ordering seam twice (as server.js's inline code used to, with no
  // shared/cached promise) runs startClient twice — this is exactly the
  // double-fork startMcpGatewayEarly's latch prevents.
  const calls = [];
  const migrate = () => Promise.resolve();
  const startClient = () => { calls.push('startClient'); return Promise.resolve(); };
  const warn = () => {};

  await _startGatewayWithMigration({ migrate, startClient, warn });
  await _startGatewayWithMigration({ migrate, startClient, warn });

  assert.equal(calls.length, 2, 'naive double-invocation forks twice — this is the pre-latch bug shape');
});

// Structural pin — the early-start call site must appear textually
// before the brain.initDb phase inside agent.js's boot function. Anchored
// on the SAME phase-name strings agent.js's own _phase(...) instrumentation
// uses, so a rename of either phase breaks this test loudly rather than
// silently passing on stale text.
test('structural pin: agent.js calls startMcpGatewayEarly before _phase(\'brain.initDb\')', () => {
  const agentSrc = fs.readFileSync(path.join(__dirname, '..', 'agent.js'), 'utf8');
  const earlyStartIdx = agentSrc.indexOf('mcp-gateway-boot');
  const initDbPhaseIdx = agentSrc.indexOf("_phase('brain.initDb')");
  assert.ok(earlyStartIdx >= 0, 'agent.js must require lib/mcp-gateway-boot');
  assert.ok(initDbPhaseIdx >= 0, "agent.js must still mark the 'brain.initDb' phase");
  assert.ok(
    earlyStartIdx < initDbPhaseIdx,
    `expected the mcp-gateway-boot require/call (index ${earlyStartIdx}) to appear before ` +
    `the brain.initDb phase mark (index ${initDbPhaseIdx})`,
  );
});

// RED-FIRST (base): on the pre-change base, agent.js has no early-start
// call at all — this is the trivial structural red the test above
// guards against regressing to.
test('RED-FIRST base: agent.js has no mcp-gateway-boot early-start call', () => {
  const repoRoot = path.join(__dirname, '..', '..', '..');
  let baseSrc;
  try {
    baseSrc = execFileSync('git', ['show', '56d517723:packages/agent/agent.js'], { env: sanitizedGitEnv(), cwd: repoRoot, encoding: 'utf8' });
  } catch (error) {
    // If the base commit isn't reachable in this checkout (e.g. a shallow
    // clone), this is a diagnostic-only assertion — do not fail the suite
    // over git plumbing.
    console.warn('[mcp-gateway-early-bind.test.js] skipping base-commit red-first check:', error.message);
    return;
  }
  assert.equal(baseSrc.includes('mcp-gateway-boot'), false, 'base agent.js must NOT already reference mcp-gateway-boot');
});
