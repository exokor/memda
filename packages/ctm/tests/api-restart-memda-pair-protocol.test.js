'use strict';

// POST /api/restart/memda must not put Memda AHEAD of the CTM that is running.
//
// WHY. The hub's Memda was restarted alone (this route) onto a build
// whose population-read route requires the internal-caller proof, while the hub's running CTM
// predated the proof sender — every box memory read 403'd internal_caller_proof_required. A CTM
// restart re-spawns Memda by build hash (lib/memda-build-identity.js), so a CTM boot is the remedy
// for a skew and this route must refuse instead of restarting Memda into an unprovable contract.
//
// Tier: unit. No socket, no child process, no real Memda: `memdaSupervisor` is a spy, and the
// ledger/journal paths all point into a temp dir (CTM_RESTART_LEDGER_PATH). The pair protocol is
// injected through the route's `readPairProtocol` seam — production passes nothing and therefore
// reads packages/shared/ctm-memda-pair-protocol.json fresh on every request; this test drives the REAL reader
// against an unreadable temp file, which is the "temp file path seam" the brief names.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const worktrees = require('../lib/api/worktrees');
const { readOnDiskPairProtocol } = require('@memda/shared/ctm-memda-pair-protocol');

let tempDir = null;
let ledgerPath = null;
let savedLedgerPath;
const savedConsole = { log: null, error: null, warn: null };

test.before(() => {
  tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-pair-protocol-route-'));
  ledgerPath = path.join(tempDir, 'restart-ledger.jsonl');
  savedLedgerPath = process.env.CTM_RESTART_LEDGER_PATH;
  process.env.CTM_RESTART_LEDGER_PATH = ledgerPath;
  // The ledger append and the unreadable-report both log; the assertions below read these spies.
  savedConsole.log = console.log;
  savedConsole.error = console.error;
  savedConsole.warn = console.warn;
  console.log = () => {};
  console.warn = () => {};
});

test.after(() => {
  console.log = savedConsole.log;
  console.error = savedConsole.error;
  console.warn = savedConsole.warn;
  if (savedLedgerPath === undefined) delete process.env.CTM_RESTART_LEDGER_PATH;
  else process.env.CTM_RESTART_LEDGER_PATH = savedLedgerPath;
  if (tempDir) fs.rmSync(tempDir, { recursive: true, force: true });
});

function fakeReqRes(clientId = 'pair-protocol-test') {
  const req = {
    method: 'POST',
    url: `/api/restart/memda?clientId=${clientId}`,
    headers: {},
    socket: { remoteAddress: '127.0.0.1' },
  };
  const res = {
    statusCode: null,
    body: '',
    writeHead(code) { this.statusCode = code; return this; },
    end(body) { this.body = body || ''; return this; },
  };
  return { req, res };
}

// Every field apiRestartMemda reaches for, plus the pair-protocol seam under test.
function configureRoute({ bootPairProtocol, readPairProtocol, apiRestart }) {
  worktrees.configure({
    build: 'test-build-sha',
    bootPairProtocol,
    readPairProtocol,
    memdaSupervisor: { apiRestart },
  });
}

function readLedgerRows() {
  try {
    return fs.readFileSync(ledgerPath, 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line));
  } catch {
    /* expected: no ledger append has happened yet in this test — an absent file is "no rows". */
    return [];
  }
}

test('boot 1, on-disk 2 → 409 ctm_restart_required, Memda is never restarted, ledger tells the truth', () => {
  fs.rmSync(ledgerPath, { force: true });
  const calls = [];
  configureRoute({
    bootPairProtocol: 1,
    readPairProtocol: () => ({ ok: true, version: 2 }),
    apiRestart: (...args) => calls.push(args),
  });

  const { req, res } = fakeReqRes();
  worktrees.apiRestartMemda(req, res);

  assert.equal(res.statusCode, 409, 'a Memda ahead of its CTM is refused, not restarted');
  const body = JSON.parse(res.body);
  assert.equal(body.ok, false);
  assert.equal(body.code, 'ctm_restart_required');
  assert.equal(body.ctm_pair_protocol, 1, 'the response names the CTM boot value');
  assert.equal(body.memda_pair_protocol, 2, 'and the on-disk value it refused');
  assert.match(body.next, /restart-ctm\.sh/, 'the remedy is a CTM boot (it replaces Memda)');
  assert.deepEqual(calls, [], 'memdaSupervisor.apiRestart must not be called on a refusal');

  const rows = readLedgerRows();
  assert.deepEqual(
    rows.map((row) => row.reason),
    ['memda_restart', 'memda_restart_refused_pair_protocol'],
    'the accepted-path row is followed by the refusal row, so the ledger never claims a restart that did not happen',
  );
  assert.equal(rows[1].build, 'test-build-sha');
});

test('equal versions → the restart proceeds, exactly once', () => {
  fs.rmSync(ledgerPath, { force: true });
  const calls = [];
  configureRoute({
    bootPairProtocol: 1,
    readPairProtocol: () => ({ ok: true, version: 1 }),
    apiRestart: (...args) => calls.push(args),
  });

  const { req, res } = fakeReqRes();
  worktrees.apiRestartMemda(req, res);

  assert.equal(calls.length, 1, 'an equal pair protocol is a normal restart');
  assert.equal(res.statusCode, null, 'the handler wrote no response of its own — apiRestart owns it');
  assert.deepEqual(readLedgerRows().map((row) => row.reason), ['memda_restart']);
});

test('an unreadable protocol file fails OPEN and reports once per process', () => {
  fs.rmSync(ledgerPath, { force: true });
  const garbage = path.join(tempDir, 'unreadable-protocol.json');
  fs.writeFileSync(garbage, '{ not json at all');

  const errors = [];
  console.error = (...args) => errors.push(args.join(' '));
  try {
    const calls = [];
    // The REAL reader, pointed at the temp path — proves the production seam itself is what
    // survives a broken checkout, not just a stubbed return value.
    configureRoute({
      bootPairProtocol: 1,
      readPairProtocol: () => readOnDiskPairProtocol(garbage),
      apiRestart: (...args) => calls.push(args),
    });

    const first = fakeReqRes();
    worktrees.apiRestartMemda(first.req, first.res);
    const second = fakeReqRes();
    worktrees.apiRestartMemda(second.req, second.res);

    assert.equal(calls.length, 2, 'an unreadable protocol file never blocks a restart (fail open)');
    const unreadable = errors.filter((line) => line.includes('pair_protocol_unreadable'));
    assert.equal(unreadable.length, 1, `exactly one report per process, got ${JSON.stringify(errors)}`);
    assert.match(unreadable[0], /^\[memda\] pair protocol unreadable \(reason=pair_protocol_unreadable\)$/);
  } finally {
    console.error = savedConsole.error;
  }
});

test('no behaviour change when the on-disk version is BEHIND the boot value', () => {
  fs.rmSync(ledgerPath, { force: true });
  const calls = [];
  configureRoute({
    bootPairProtocol: 3,
    readPairProtocol: () => ({ ok: true, version: 1 }),
    apiRestart: (...args) => calls.push(args),
  });

  const { req, res } = fakeReqRes();
  worktrees.apiRestartMemda(req, res);

  assert.equal(calls.length, 1, 'only a Memda AHEAD of its CTM is refused — behind is normal (an old Memda)');
  assert.equal(res.statusCode, null);
});
