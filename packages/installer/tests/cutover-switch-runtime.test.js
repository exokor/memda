'use strict';

// Point MEMDA_LEGACY_BRAND_FILE at the made-up test brand BEFORE any product module loads (the legacy
// brand is private data read at run time; a test must never spell the product's former one).
require('./helpers/legacy-brand-fixture');

// The per-machine switch's runtime -- the uid launchd's `gui/<uid>` domain is built
// from, the verify wait's budget, and the absolute node the service unit/plist names. Split out of
// cutover-switch.test.js; the fixtures below are copied verbatim from it.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { CURRENT, LEGACY, renameSpelling } = require('../lib/brand');

// The legacy .env is seeded in the LEGACY spelling, from brand.js LEGACY (the export keeps it). A literal
// would be renamed by the export, so the exported suite would seed a legacy .env with the NEW spellings
// and never exercise the rename. The token the switch
// carries over is expected in the CURRENT spelling: identity here, the renamed key in the export.
const LEGACY_TOKEN = `${LEGACY.spellings[6]}_API_TOKEN`;
const serviceUnit = require('../lib/service-unit');
const SW = require('../lib/cutover/switch');
const CH = require('../lib/cutover/checkout-helpers');
const { currentMigrator, writeReceiptFile } = require('../lib/migrate/receipt');
// The checkout layout in THIS tree, never spelled: `packages/ctm/` + `bin/` in tools,
// `packages/ctm/` + `tools/` in the OSS export (layout-literal-lint; tools/lib-repo-layout.js and
// packages/shared/repo-root.js are the layout tables, and the export rewrites these module specifiers).
const { projectDirs } = require('../../../tools/lib-repo-layout.js');
const { binDirName } = require('@memda/shared/repo-root.js');
const CTM_DIR = projectDirs().ctm;
const BIN_DIR = binDirName(__dirname);

function tmpHome(t) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cw-switch-')));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function world(t) {
  const home = tmpHome(t);
  const checkout = path.join(home, 'new-co');
  fs.mkdirSync(path.join(checkout, CTM_DIR), { recursive: true });
  fs.writeFileSync(path.join(checkout, CTM_DIR, 'server.js'), '// server\n');
  fs.mkdirSync(path.join(checkout, BIN_DIR), { recursive: true });
  fs.writeFileSync(path.join(checkout, BIN_DIR, 'node-bin.sh'), '#!/bin/sh\necho /opt/node/bin/node\n');
  const legacySource = path.join(home, 'legacy-co');
  fs.mkdirSync(legacySource, { recursive: true });
  return { home, checkout, legacySource };
}

// A REAL receipt, written the way `migrate --rehearse` writes it (the production writer, schema 1,
// THIS code's own migrator sha256). The switch's gate reads it through the production `checkReceipt`, so
// a fixture has to satisfy the production rule rather than a stub -- `go:false`/a stale hash/a different
// sha are produced by overriding the fields here.
let GREEN_MIGRATOR = null;
const greenMigrator = () => (GREEN_MIGRATOR = GREEN_MIGRATOR || currentMigrator());

function writeReceipt(t, { scratch = null, migrator = greenMigrator(), go = true, sourceChanged = [], sourceChangedTotal = sourceChanged.length, extra = {} } = {}) {
  const dir = scratch || tmpHome(t);
  fs.mkdirSync(dir, { recursive: true });
  const receipt = {
    schema: 1,
    at: '2026-11-21T00:00:00.000Z',
    migrator,
    source: { root: '.', brain: { path: null, resolvedFrom: null, carried: [] } },
    counts: {},
    go,
    failed: go ? [] : ['sourceUnchanged'],
    sourceChanged: [...sourceChanged],
    sourceChangedTotal,
    ...extra,
  };
  return writeReceiptFile({ scratchDir: dir, receipt }).file;
}

function fakes(t, overrides = {}) {
  const execCalls = [];
  const runCalls = [];
  const migrateCalls = [];
  const deps = {
    fs,
    platform: 'linux',
    env: {},
    run: (cmd, args) => { runCalls.push([cmd, ...args]); return { status: 0, stdout: '' }; }, // git status --porcelain: clean
    exec: (file, args = []) => { execCalls.push([file, ...args]); return { status: 0, stdout: '', stderr: '' }; },
    httpGet: async () => 200,
    isPortFree: async () => true,
    // The fake machine runs no processes. Without this seam the checkout stop reads the HOST's own
    // process table (/proc on linux, the faked `run` for ps/lsof elsewhere), so the result depended on
    // the host: on macOS the fake's empty lsof answer threw "lsof listed no working directories".
    listProcesses: () => [],
    sleep: async () => {},
    now: () => 'T0',
    log: () => {},
    nodeBin: '/opt/node/bin/node',
    migrate: async (options) => { migrateCalls.push(options); return { ok: true, exitCode: 0, refusals: [] }; },
    realHome: true,
    // Every apply in this file is backed by a fresh green receipt (the fixture above), exactly as
    // the CLI requires. Tests for the gate itself pass their own `receipt`/`receiptCheck` in overrides.
    receipt: writeReceipt(t),
    ...overrides,
  };
  return { deps, execCalls, runCalls, migrateCalls };
}

function seedLegacyEnv(w, body) {
  fs.writeFileSync(path.join(w.legacySource, '.env'), body);
}

// A darwin world: the same checkout/legacy pair, plus the LEGACY launch agent's plist in the home
// LaunchAgents dir -- the file the migrator boots out and its rollback re-bootstraps.
function darwinWorld(t, brand = { legacy: LEGACY, current: CURRENT }) {
  const w = world(t);
  const label = brand.legacy.serviceLabel;
  const plist = path.join(w.home, 'Library', 'LaunchAgents', `${label}.plist`);
  const bytes = [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<plist version="1.0"><dict>',
    `<key>Label</key><string>${label}</string>`,
    '<key>ProgramArguments</key><array><string>/legacy/node</string></array>',
    '</dict></plist>',
    '',
  ].join('\n');
  fs.mkdirSync(path.dirname(plist), { recursive: true });
  fs.writeFileSync(plist, bytes, { mode: 0o644 });
  return {
    ...w,
    brand,
    label,
    plist,
    bytes,
    backup: path.join(serviceUnit.backupDir(w.home, CURRENT), `legacy-${label}.plist`),
    installed: path.join(w.home, 'Library', 'LaunchAgents', `${brand.current.serviceLabel}.plist`),
  };
}

// ---- The switch's runtime (uid, verify budget, absolute node) --------------------

// The uid launchd's `gui/<uid>` domain is built from. The real failure was a hard-coded
// 0, so a non-root operator's job was bootstrapped into ROOT's domain and never started.
test('resolveRuntimeOptions never silently uses 0, and preflight refuses darwin with no uid', () => {
  const runtime = CH.resolveRuntimeOptions({ options: {}, platform: 'linux' });
  assert.equal(runtime.uid, process.getuid(), 'a missing uid with getuid is this process uid');
  if (process.getuid() !== 0) assert.notEqual(runtime.uid, 0, 'never a silent 0 for a non-root caller');
  assert.equal(CH.resolveRuntimeOptions({ options: { uid: 501 }, platform: 'darwin' }).uid, 501, 'an explicit uid wins');
  assert.equal(CH.resolveRuntimeOptions({ options: { uid: 501 }, platform: 'darwin' }).nodeBin, undefined);
  // The state getuid cannot produce here (Node always has getuid off Windows): darwin with no uid.
  // preflightRuntime refuses rather than render `gui/undefined`.
  const refused = CH.preflightRuntime({ platform: 'darwin', uid: null });
  assert.equal(refused.ok, false);
  assert.match(refused.refusal, /uid/);
});

test('a darwin switch with no uid borrows this process uid, never gui/0', async (t) => {
  const w = darwinWorld(t);
  const { deps, execCalls } = fakes(t, { platform: 'darwin' });
  // No `uid` option: the CLI normally passes it, but the switch must resolve one itself either way.
  const result = await SW.runSwitch({ ...deps, home: w.home, checkout: w.checkout, legacySource: w.legacySource, realHome: true });
  assert.equal(result.exitCode, 0, JSON.stringify(result.refusals));
  const bootstrap = execCalls.find(([cmd, verb]) => cmd === 'launchctl' && verb === 'bootstrap');
  assert.ok(bootstrap, `launchctl bootstrap ran: ${JSON.stringify(execCalls)}`);
  assert.equal(bootstrap[2], `gui/${process.getuid()}`, 'gui/<this process uid>');
  assert.equal(execCalls.some((args) => args.includes('gui/0')), false, 'never gui/0');
});

// The verify wait. The default is long enough for a real first boot (20 min); a fake clock proves the
// 150 s case passes without waiting, and that progress prints at most every 30 s.
test('waitForAnswer honours the 20 min default and prints progress at most every 30 s', async () => {
  assert.equal(CH.DEFAULT_VERIFY_TIMEOUT_MS, 1_200_000, 'twenty minutes: a real first boot needs more than ten');
  let clock = 0;
  const progress = [];
  const res = await CH.waitForAnswer({
    ctx: { nowMs: () => clock, sleep: async (ms) => { clock += ms; }, log: (line) => progress.push({ at: clock, line }) },
    label: 'CTM/Memda health',
    sample: async () => ({ code: clock >= 150_000 ? 200 : 0 }),
    ok: (sample) => sample.code === 200,
  });
  assert.equal(res.code, 200, 'green after 150 s of fake time, well under the 20 min default');
  assert.ok(clock >= 150_000 && clock < CH.DEFAULT_VERIFY_TIMEOUT_MS, `stopped as soon as green: ${clock}`);
  assert.ok(progress.length >= 1, 'progress was printed while waiting');
  for (let i = 1; i < progress.length; i += 1) {
    assert.ok(progress[i].at - progress[i - 1].at >= 30_000, `progress is at most every 30 s: ${JSON.stringify(progress)}`);
  }
  assert.match(progress[0].line, /still waiting for CTM\/Memda health after 30s \(up to 1200s\)/);
});

test('--verify-timeout-ms is the budget waitForAnswer honours, and a never-green sample ends at it', async () => {
  let clock = 0;
  const res = await CH.waitForAnswer({
    ctx: { nowMs: () => clock, sleep: async (ms) => { clock += ms; }, log: () => {}, verifyTimeoutMs: 5_000 },
    label: 'health',
    sample: async () => 0,
    ok: (code) => code === 200,
  });
  assert.equal(res, 0, 'still red, reported rather than thrown');
  assert.ok(clock >= 5_000 && clock < 6_000, `the custom budget is honoured: ${clock}`);
});

// The budget precedence: flag, then the brand-spelled env override, then the 20 min default. The env
// name is derived (renameSpelling), never a literal: the export renames it.
test('the verify budget is the flag, then the env override, then the default', async () => {
  const ENV = CH.VERIFY_TIMEOUT_ENV;
  assert.equal(ENV, renameSpelling('MEMDA_SWITCH_VERIFY_TIMEOUT_MS', LEGACY.spellings, CURRENT.spellings), 'the env name is the brand helper spelling, never hard-coded');
  // flag wins over env
  assert.equal(CH.resolveRuntimeOptions({ options: { verifyTimeoutMs: 5_000 }, platform: 'linux', env: { [ENV]: '900000' } }).verifyTimeoutMs, 5_000, 'the flag wins');
  // env wins over the default
  assert.equal(CH.resolveRuntimeOptions({ options: {}, platform: 'linux', env: { [ENV]: '900000' } }).verifyTimeoutMs, 900_000, 'the env override is honoured when the flag is absent');
  assert.equal(CH.resolveRuntimeOptions({ options: {}, platform: 'linux', env: { [ENV]: '0' } }).verifyTimeoutMs, 0, '0 is allowed (poll once)');
  // no flag, no env: undefined, so waitForAnswer's own default applies
  assert.equal(CH.resolveRuntimeOptions({ options: {}, platform: 'linux', env: {} }).verifyTimeoutMs, undefined, 'no flag and no env falls through to the default');
  // an unusable env value is ignored rather than bricking the run
  assert.equal(CH.resolveRuntimeOptions({ options: {}, platform: 'linux', env: { [ENV]: 'soon' } }).verifyTimeoutMs, undefined);
  assert.equal(CH.resolveRuntimeOptions({ options: {}, platform: 'linux', env: { [ENV]: '-1' } }).verifyTimeoutMs, undefined);
  // the env-derived budget drives waitForAnswer on a fake clock
  let clock = 0;
  const ctx = { ...CH.resolveRuntimeOptions({ options: {}, platform: 'linux', env: { [ENV]: '7000' } }), nowMs: () => clock, sleep: async (ms) => { clock += ms; }, log: () => {} };
  const res = await CH.waitForAnswer({ ctx, label: 'health', sample: async () => 0, ok: (code) => code === 200 });
  assert.equal(res, 0, 'still red, reported rather than thrown');
  assert.ok(clock >= 7_000 && clock < 8_000, `the env budget is what waitForAnswer ends at: ${clock}`);
});

// The absolute node the unit/plist must name, and the preflight refusal a bad --node-bin
// produces. A bare `node` is what launchd's PATH could not find.
test('resolveServiceNodeBin verifies an explicit --node-bin and refuses a relative or missing one', () => {
  assert.deepEqual(CH.resolveServiceNodeBin({ nodeBin: 'node', nodeBinExplicit: true }), { ok: false, refusal: '--node-bin must be an absolute path, got: node' });
  const missing = path.join(os.tmpdir(), 'no-such-node-bin-9f3a', 'node');
  assert.deepEqual(CH.resolveServiceNodeBin({ nodeBin: missing, nodeBinExplicit: true }), {
    ok: false,
    refusal: `--node-bin ${missing} is not an executable file; pass an absolute path to the node the service should run`,
  });
  // An absolute, existing, executable file is accepted; a programmatic caller's value is not stat'd.
  assert.deepEqual(CH.resolveServiceNodeBin({ nodeBin: process.execPath, nodeBinExplicit: true }), { ok: true, nodeBin: process.execPath });
  assert.deepEqual(CH.resolveServiceNodeBin({ nodeBin: '/opt/pinned-node/bin/node', fs: { existsSync: () => true, accessSync: () => true } }), { ok: true, nodeBin: '/opt/pinned-node/bin/node' });
});

test('the unit the service step writes names the absolute node, and a bad --node-bin refuses at preflight', async (t) => {
  // A linux apply with an explicit, existing node: the systemd unit's ExecStart names it, never `node`.
  const w = world(t);
  seedLegacyEnv(w, `${LEGACY_TOKEN}=x\n`);
  const { deps } = fakes(t, { nodeBin: process.execPath, nodeBinExplicit: true });
  const result = await SW.runSwitch({ ...deps, home: w.home, checkout: w.checkout, legacySource: w.legacySource });
  assert.equal(result.exitCode, 0, JSON.stringify(result.refusals));
  const unit = path.join(w.home, '.config', 'systemd', 'user', CURRENT.checkoutServiceUnit);
  const content = fs.readFileSync(unit, 'utf8');
  assert.ok(content.includes(`ExecStart=${process.execPath} `), `the unit names the absolute node: ${content.split('\n').find((l) => l.startsWith('ExecStart='))}`);
  assert.equal(/^ExecStart=node /m.test(content), false, 'never a bare `node`');

  // A --node-bin that is not there refuses at preflight (exit 1), before any service write.
  const w2 = world(t);
  seedLegacyEnv(w2, `${LEGACY_TOKEN}=x\n`);
  const missing = path.join(w2.home, 'no-such-node', 'node');
  const bad = fakes(t, { nodeBin: missing, nodeBinExplicit: true });
  const refused = await SW.runSwitch({ ...bad.deps, home: w2.home, checkout: w2.checkout, legacySource: w2.legacySource });
  assert.equal(refused.exitCode, 1);
  assert.ok(refused.refusals.some((line) => line.includes(missing) && line.includes('not an executable file')), refused.refusals.join(' | '));
  assert.deepEqual(bad.execCalls, [], 'nothing ran: the refusal is before any effect');
  assert.equal(fs.existsSync(SW.journalFile(w2.home)), false, 'no journal was written');
});
