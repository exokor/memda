'use strict';

// Pure unit test of the seam that closes the domain-split-boot vs
// db-worker-creation race — createDomainSplitBootGate. Does NOT load
// server.js (a multi-thousand-line script with heavy boot side effects);
// tests the extracted gate directly, dependency-injected.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const Module = require('node:module');
const path = require('node:path');
const vm = require('node:vm');
const acorn = require('acorn');
const walk = require('acorn-walk');

const { createDomainSplitBootGate } = require('../lib/domain-split-boot-gate');
const populationConfiguration = require('../lib/population-configuration');

function selectBootStatements(source) {
  const ast = acorn.parse(source, { ecmaVersion: 'latest', sourceType: 'script' });
  const statements = ast.body;
  const matches = {
    init: [],
    identityFlag: [],
    identityTry: [],
    domainGate: [],
  };
  const declares = (statement, name) => statement.declarations.some((declaration) =>
    declaration.id.type === 'Identifier' && declaration.id.name === name);

  for (const statement of statements) {
    if (statement.type === 'ExpressionStatement'
      && statement.expression.type === 'CallExpression'
      && statement.expression.callee.type === 'MemberExpression'
      && !statement.expression.callee.computed
      && statement.expression.callee.object.type === 'Identifier'
      && statement.expression.callee.object.name === 'dbModule'
      && statement.expression.callee.property.name === 'initDb') {
      matches.init.push(statement);
    }
    if (statement.type === 'VariableDeclaration' && declares(statement, 'CTM_IDENTITY_READY_GATE')) {
      matches.identityFlag.push(statement);
    }
    if (statement.type === 'TryStatement') {
      let identityCallCount = 0;
      walk.simple(statement, {
        VariableDeclarator(node) {
          const call = node.init && node.init.type === 'ChainExpression' ? node.init.expression : node.init;
          if (node.id.type !== 'Identifier' || node.id.name !== '_bootIdentity'
            || !call || call.type !== 'CallExpression' || !call.optional
            || call.callee.type !== 'MemberExpression'
            || call.callee.computed
            || call.callee.object.type !== 'Identifier' || call.callee.object.name !== 'dbModule'
            || call.callee.property.name !== 'getOrCreateInstanceIdentity') return;
          identityCallCount += 1;
        },
      });
      if (identityCallCount > 1) assert.fail('identity try statement contains multiple _bootIdentity prime calls');
      if (identityCallCount === 1) matches.identityTry.push(statement);
    }
    if (statement.type === 'VariableDeclaration' && declares(statement, '_domainSplitBootGate')) {
      matches.domainGate.push(statement);
    }
  }

  for (const [name, nodes] of Object.entries(matches)) {
    assert.equal(nodes.length, 1, `expected exactly one AST-selected ${name} statement, found ${nodes.length}`);
  }
  return Object.fromEntries(Object.entries(matches).map(([name, [node]]) => [name, {
    node,
    source: source.slice(node.start, node.end),
  }]));
}

const bootServerSource = require('./helpers/source-slice').readLogicalSource('packages/ctm/server.js');
const bootStatements = selectBootStatements(bootServerSource);

async function executeBootWiring({ order, enabled = true, identityGate = true, seamFailure = false, primeFailure = false } = {}) {
  const events = [];
  const reports = [];
  const diagnostics = [];
  let writerStarted = false;
  let resolveInfra;
  let gate;
  const heldInfra = new Promise((resolve) => { resolveInfra = resolve; });
  const dbModule = {
    initDb() { events.push('init'); },
    getDbPath() { return '/fixture/db.sqlite'; },
    getOrCreateInstanceIdentity() {
      events.push('prime');
      if (writerStarted) throw new Error('competing writer admitted before identity bootstrap');
      if (primeFailure) throw new Error('fixture identity prime failure');
      return { instance_id: 'fixture-instance' };
    },
    restampOwnerLineage() { events.push('restamp'); },
  };
  const safeConsole = {
    log: (...args) => diagnostics.push(['log', ...args]),
    warn: (...args) => diagnostics.push(['warn', ...args]),
    error: (...args) => diagnostics.push(['error', ...args]),
  };
  const context = {
    process: { env: { CTM_IDENTITY_READY_GATE: identityGate ? '1' : '0' } },
    serverConfig: { CTM_INSTANCE_ID: 'fixture-instance' },
    HOSTNAME: 'identity-boot-fixture',
    PORT: 43127,
    dbModule,
    _domainSplitEnabled: () => enabled,
    _instanceIdentityAccess: {
      assertIdentitySeam({ authoritativeId }) {
        events.push(`seam:${authoritativeId}`);
        assert.equal(authoritativeId, 'fixture-instance');
        if (seamFailure) throw new Error('fixture seam failure');
      },
    },
    errorSink: { report: (...args) => reports.push(args) },
    console: safeConsole,
    require(request) {
      if (request === './lib/domain-split-boot-gate') {
        return {
          createDomainSplitBootGate(options) {
            gate = createDomainSplitBootGate(options);
            return gate;
          },
        };
      }
      if (request === './lib/domain-split-boot') {
        return {
          bootDomainSplitInfra() {
            writerStarted = true;
            events.push('writer-start');
            return heldInfra;
          },
        };
      }
      throw new Error(`unexpected boot fixture require: ${request}`);
    },
  };
  const sandbox = vm.createContext(context);
  const sourceOrder = Object.entries(bootStatements).sort((a, b) => a[1].node.start - b[1].node.start).map(([name]) => name);
  const selectedOrder = order || sourceOrder;
  try {
    for (const name of selectedOrder) {
      const selected = bootStatements[name];
      assert.ok(selected, `unknown selected boot statement: ${name}`);
      vm.runInContext(selected.source, sandbox, { filename: `server.js:${name}` });
    }
  } finally {
    resolveInfra({ ok: true });
    if (gate) await gate.promise;
  }
  return { events, reports, diagnostics, writerStarted };
}

function silentLogger() {
  return { log: () => {}, warn: () => {} };
}

test('disabled: gate is open immediately, infra never runs', async () => {
  let called = false;
  const gate = createDomainSplitBootGate({
    enabled: false,
    bootDomainSplitInfra: () => { called = true; return Promise.resolve({}); },
    logger: silentLogger(),
  });
  assert.equal(gate.isOpen(), true);
  await gate.promise;
  assert.equal(called, false);
});

test('enabled + success: gate is closed until the infra promise resolves, then opens', async () => {
  let resolveInfra;
  const gate = createDomainSplitBootGate({
    enabled: true,
    bootDomainSplitInfra: () => new Promise((resolve) => { resolveInfra = resolve; }),
    logger: silentLogger(),
  });
  assert.equal(gate.isOpen(), false, 'must be closed before infra settles');
  resolveInfra({ ok: true });
  await gate.promise;
  assert.equal(gate.isOpen(), true, 'must open once infra resolves');
});

test('enabled + async rejection: gate still opens (non-fatal log-continue), warn is called, no throw', async () => {
  const warnings = [];
  const gate = createDomainSplitBootGate({
    enabled: true,
    bootDomainSplitInfra: () => Promise.reject(new Error('stand-up boom')),
    logger: { log: () => {}, warn: (msg) => warnings.push(msg) },
  });
  assert.equal(gate.isOpen(), false);
  await gate.promise; // must not throw
  assert.equal(gate.isOpen(), true, 'must open even after a rejection — non-fatal posture');
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /stand-up boom/);
});

test('enabled + synchronous throw: gate opens immediately, warn is called, no throw escapes', async () => {
  const warnings = [];
  const gate = createDomainSplitBootGate({
    enabled: true,
    bootDomainSplitInfra: () => { throw new Error('sync boom'); },
    logger: { log: () => {}, warn: (msg) => warnings.push(msg) },
  });
  assert.equal(gate.isOpen(), true, 'sync throw settles the gate open immediately');
  await gate.promise;
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /sync boom/);
});

test('server boot waits for the domain split gate before selecting the DB owner worker', () => {
  const source = require('./helpers/source-slice').readLogicalSource('packages/ctm/server.js');
  const start = source.indexOf('function _prepareDbOwnerAndArm()');
  const end = source.indexOf('\nconst mobileNotifications', start);
  assert.ok(start >= 0 && end > start, 'must find the complete DB-owner boot preparation function');
  const body = source.slice(start, end);
  const gateAwait = body.indexOf('await _domainSplitBootGate.promise;');
  const workerSelection = body.indexOf('const worker = _getCtmDbWorkerClient();');
  assert.ok(gateAwait >= 0, 'boot preparation must await the domain-split stand-up gate');
  assert.ok(
    gateAwait < workerSelection,
    'the worker must be selected only after the gate settles; an early null selection is permanent for boot',
  );
});

test('production boot wiring completes identity before admitting the domain-split writer', async () => {
  const result = await executeBootWiring();
  const primeIndex = result.events.indexOf('prime');
  const writerIndex = result.events.indexOf('writer-start');
  assert.ok(primeIndex >= 0, 'identity prime must run');
  assert.ok(writerIndex >= 0, 'domain-split writer must start');
  assert.deepEqual(result.events, ['init', 'prime', 'seam:fixture-instance', 'restamp', 'writer-start'],
    'init, prime, seam check, and restamp must all precede writer admission');
  assert.equal(result.diagnostics.some((entry) => entry.join(' ').includes('competing writer admitted before identity bootstrap')), false);
});

test('forced bad boot order is caught by the swallowed identity prime diagnostic', async () => {
  const result = await executeBootWiring({ order: ['init', 'domainGate', 'identityFlag', 'identityTry'] });
  assert.ok(result.diagnostics.some((entry) => entry.join(' ').includes('competing writer admitted before identity bootstrap')));
  assert.equal(result.events.includes('restamp'), false, 'failed prime must not restamp');
  assert.equal(result.events.some((event) => event.startsWith('seam:')), false, 'failed prime must not reach seam check');
});

test('disabled domain split still primes identity without starting a writer', async () => {
  const result = await executeBootWiring({ enabled: false });
  assert.deepEqual(result.events, ['init', 'prime', 'seam:fixture-instance', 'restamp']);
  assert.equal(result.writerStarted, false);
});

test('seam failures retain reported nonfatal posture with the identity gate on and off', async () => {
  for (const identityGate of [true, false]) {
    const result = await executeBootWiring({ enabled: false, identityGate, seamFailure: true });
    assert.ok(result.events.includes('restamp'), 'seam failure must not suppress restamp');
    assert.equal(result.reports.length, 1);
    assert.equal(result.reports[0][0], identityGate
      ? 'hosted-identity:seam-violation'
      : 'hosted-identity:seam-violation-gate-off');
    assert.equal(result.diagnostics.some((entry) => entry.join(' ').includes('startup prime error')), false);
  }
});

test('prime failures remain nonfatal diagnostics and skip seam/restamp with the identity gate on and off', async () => {
  for (const identityGate of [true, false]) {
    const result = await executeBootWiring({ enabled: false, identityGate, primeFailure: true });
    assert.ok(result.diagnostics.some((entry) => entry.join(' ').includes('fixture identity prime failure')));
    assert.equal(result.events.some((event) => event.startsWith('seam:')), false);
    assert.equal(result.events.includes('restamp'), false);
    // Still nonfatal, but no longer silent: a failed prime leaves a minted id with no
    // instance_lineage edge (host-death-drain), so it is reported once, structured.
    assert.equal(result.reports.length, 1);
    assert.equal(result.reports[0][0], 'hosted-identity:prime-failed');
    assert.equal(result.reports[0][2]?.severity, 'error');
  }
});

// ---------------------------------------------------------------------------------------------
// Boot-read ordering (multi-hub monitor scope). `_loadMachinePoolState()` runs at
// server/init/13.js module load — before any listener binds, and therefore before
// `_prepareDbOwnerAndArm()` has selected and started the DB owner worker. The pool file and the
// machine-self cache are plain local loads; the hub role and the owner-pinned population
// assignment read through the owner's store bridge, and a legal pre-owner refusal is never
// retried — so an un-gated read leaves BOTH caches unconfigured for the whole boot.
//
// These are causal barriers, not timers: the owner gate is parked until the test releases it, no
// sleep appears anywhere, and nothing on the request path is started.
//
// The production part is required for REAL — its own requires are seamed through Module._load and
// the population-configuration facade is the actual pure module, so this is not a source-text
// test. No server.js load, no real DB, no pool-file / HOME read.

const PART_59_PATH = require.resolve('../server/parts/59-api-diagnostics-2');
const STORED_ASSIGNMENT = Object.freeze({
  poolId: 'bootfixturepool1',
  authorityId: 'bootfixture-owner',
  revision: 7,
  coordinatorIds: ['bootfixture-self'],
});
const STORED_UPDATED_AT = 1700000000000;

/**
 * A scripted seam around the production part: its own requires answer from this fixture, the owner
 * gate is a promise THIS test releases, and every boot read is counted in call order.
 */
function createBootReadSeam() {
  const events = [];
  const calls = { ownerPrepare: 0, pool: 0, machineSelf: 0, hubRole: 0, populationRead: 0 };
  let ownerArmed = false;
  let ownerSettled = false;
  let releaseOwner = () => {};
  let rejectOwner = () => {};
  const ownerGate = new Promise((resolve, reject) => {
    // Both are idempotent: the test body settles the gate and the `finally` settles it again as a
    // safety net, so the first settlement is the only one that counts.
    releaseOwner = () => {
      if (ownerSettled) return;
      ownerSettled = true;
      ownerArmed = true;
      events.push('owner-armed');
      resolve({ workerReady: true });
    };
    rejectOwner = (error) => {
      if (ownerSettled) return;
      ownerSettled = true;
      events.push('owner-arm-failed');
      reject(error);
    };
  });
  // The ACTUAL facade, with a DB that answers a valid stored view ONLY once the owner is armed.
  populationConfiguration.configure({
    db: {
      hubRoleStoreMutate: async (op) => {
        assert.equal(op, 'populationRead', 'the population cache must read through the closed owner op');
        calls.populationRead += 1;
        events.push('population-read');
        if (!ownerArmed) throw new Error('owner not armed');
        return {
          population: {
            assignment: { ...STORED_ASSIGNMENT },
            revision: STORED_ASSIGNMENT.revision,
            updatedAt: STORED_UPDATED_AT,
          },
        };
      },
    },
    selfInstanceId: () => 'bootfixture-self',
    poolId: () => STORED_ASSIGNMENT.poolId,
    knownMachineIds: () => [],
  });
  const state = {
    machineSelfStore: { load() { calls.machineSelf += 1; events.push('machine-self-load'); return Promise.resolve(); } },
    hubRoleStore: { load() { calls.hubRole += 1; events.push('hub-role-load'); return Promise.resolve(); } },
    populationConfiguration,
  };
  const originalLoad = Module._load;
  const cachedEntry = require.cache[PART_59_PATH];
  return {
    events,
    calls,
    configuration: populationConfiguration,
    releaseOwner: () => releaseOwner(),
    rejectOwner: (error) => rejectOwner(error),
    loadPart() {
      delete require.cache[PART_59_PATH];
      Module._load = function (request, parent, isMain) {
        if (parent && parent.filename === PART_59_PATH) {
          if (request === '../state') return state;
          if (request === './06-run-ctm') {
            return {
              _prepareDbOwnerAndArm() {
                calls.ownerPrepare += 1;
                events.push('owner-prepare');
                return ownerGate; // the same idempotent promise, exactly like the production function
              },
            };
          }
          // Lazy inside _loadMachinePoolState(), so the shim must stay installed across the call.
          if (request === '../../lib/machine-pool') {
            return { getMachinePool: () => ({ load() { calls.pool += 1; events.push('pool-load'); return Promise.resolve(); } }) };
          }
          if (request.startsWith('.')) return {};
        }
        return originalLoad.call(this, request, parent, isMain);
      };
      return require('../server/parts/59-api-diagnostics-2');
    },
    restore() {
      Module._load = originalLoad;
      if (cachedEntry === undefined) delete require.cache[PART_59_PATH];
      else require.cache[PART_59_PATH] = cachedEntry;
      populationConfiguration._resetForTests();
    },
  };
}

test('boot pool read: owner-backed caches wait for the owner gate, file loads do not', async () => {
  const seam = createBootReadSeam();
  let pending = null;
  try {
    const part = seam.loadPart();
    pending = part._loadMachinePoolState();

    // Synchronous observation while the owner gate is parked: the two plain file loads are already
    // in flight and ZERO owner-backed reads have happened. The pre-fix module reads both caches
    // right here, so these assertions fail promptly instead of hanging.
    assert.equal(seam.calls.ownerPrepare, 1, 'the boot read must kick the one idempotent owner-arm promise');
    assert.equal(seam.calls.pool, 1, 'the pool file load is issued immediately');
    assert.equal(seam.calls.machineSelf, 1, 'the machine-self load is issued immediately');
    assert.equal(seam.calls.hubRole, 0, 'no hub-role read before the owner is armed');
    assert.equal(seam.calls.populationRead, 0, 'no population read before the owner is armed');
    assert.equal(seam.configuration.currentPopulationConfiguration().configured, false);
    assert.equal(seam.configuration.configurationStateKnown(), false, 'nothing is known before the owner answers');

    seam.releaseOwner();
    await pending;

    assert.equal(seam.calls.hubRole, 1, 'the hub-role read runs once the owner is armed');
    assert.equal(seam.calls.populationRead, 1, 'the population read runs once the owner is armed');
    assert.deepEqual(seam.configuration.currentPopulationConfiguration(), {
      configured: true,
      revision: STORED_ASSIGNMENT.revision,
      assignment: { ...STORED_ASSIGNMENT },
      updatedAt: STORED_UPDATED_AT,
    }, 'the boot cache must hold the owner-stored assignment, its revision and its timestamp');
    assert.equal(seam.configuration.configurationStateKnown(), true, 'a completed owner read is what marks the cache known');
    const armedAt = seam.events.indexOf('owner-armed');
    assert.ok(seam.events.indexOf('owner-prepare') < armedAt, 'the arm follows the kick, never the reverse');
    assert.ok(seam.events.indexOf('hub-role-load') > armedAt, 'the hub-role load must run strictly after the arm');
    assert.ok(seam.events.indexOf('population-read') > armedAt, 'the population read must run strictly after the arm');
  } finally {
    // Settle and DRAIN before restoring the seam: an early assertion (or a module-load failure) must
    // never leave a parked owner-gated continuation behind, nor Module._load patched for the next test.
    seam.releaseOwner();
    if (pending) await pending.catch(() => {});
    seam.restore();
  }
});

test('boot pool read: an owner-arm rejection rejects combined readiness without any owner cache read', async () => {
  const seam = createBootReadSeam();
  let pending = null;
  try {
    const part = seam.loadPart();
    pending = part._loadMachinePoolState();
    const settled = pending.then(() => null, (error) => error);
    assert.equal(seam.calls.ownerPrepare, 1);
    assert.equal(seam.calls.pool, 1);
    assert.equal(seam.calls.machineSelf, 1);
    assert.equal(seam.calls.hubRole, 0);
    assert.equal(seam.calls.populationRead, 0);

    seam.rejectOwner(new Error('fixture owner arm failed'));
    const error = await settled;
    assert.ok(error instanceof Error, 'combined readiness must reject when the owner cannot be armed');
    assert.match(error.message, /fixture owner arm failed/);
    assert.equal(seam.calls.hubRole, 0, 'a failed arm must not be followed by a hub-role read');
    assert.equal(seam.calls.populationRead, 0, 'a failed arm must not be followed by a population read');
    assert.equal(seam.configuration.currentPopulationConfiguration().configured, false);
  } finally {
    seam.releaseOwner(); // no-op once the gate has been rejected; never a parked continuation
    if (pending) await pending.catch(() => {});
    seam.restore();
  }
});
