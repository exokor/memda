'use strict';

// Point MEMDA_LEGACY_BRAND_FILE at the made-up test brand BEFORE any product module loads (the legacy
// brand is private data read at run time; a test must never spell the product's former one).
require('../tests/helpers/legacy-brand-fixture');

// The sandboxed rehearsal of the per-machine switch, on the fake
// machine packages/installer/lib/cutover/fake-machine.js builds. Gate: the whole sequence AND its rollback
// must run here first, on Linux AND on the darwin shape (simulated: `platform: 'darwin'` + the fake
// launchctl), before a real machine is touched.
//
// Nothing in this file reaches a real machine: no real service manager (every systemctl/launchctl is
// the fake, by absolute path), no real data home, no repo .env, no port 3456/3457. Every run reads and
// writes only inside one mkdtemp root, and the three real directories the meta checks stat
// (~/.config/systemd/user, ~/Library/LaunchAgents) are never read, let alone written.
//
// The rehearsal runs the EXPORT configuration, which is the one a real cut-over actually ships:
// both the driver and the migrator are handed the export-shaped brand pair (`~/.memda` legacy ->
// `~/.memda`), the migrator is handed the export's own manifests, and every path is the one the
// brief names. The driver forwards its own brand pair (and the manifests the caller passed) into the
// migrator (switch.js runMigrator), so ONE pair drives both sides -- exactly what a real machine
// has -- and the driver keeps its journal/manifest/backups in the brand-derived SIBLING
// `<home>/<home dir>-cutover`, OUTSIDE the migrator's target root. The production-parity test at the end runs that
// production configuration and requires it to exit 0.

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const { spawnSync, spawn } = require('node:child_process');
const { CURRENT, LEGACY, renameSpelling } = require('../lib/brand');
const serviceUnit = require('../lib/service-unit');
const { runSwitch, STEPS, journalFile, cutoverDir } = require('../lib/cutover/switch');
// A `switch --apply` runs only on the back of a FRESH, GREEN rehearsal receipt. The harness writes
// one with the PRODUCTION writer and THIS code's own `currentMigrator()` hash, so the gate is exercised
// through the real `checkReceipt` rule; the live-evidence scenario writes the other shape the gate reads.
const { currentMigrator, writeReceiptFile } = require('../lib/migrate/receipt');
// The agent re-point rides on the switch, and its own rollback runs BEFORE the switch's.
const { runRepointAgents } = require('../lib/cutover/agent-repoint');
const { createFakeMachine, writeAgentFixtures, SANDBOX_MARKER, UID, EXPORT_SPELLINGS } = require('../lib/cutover/fake-machine');
const { MANUAL_REASONS } = require('../lib/cutover/aux-units');

// The reserved application ports: this test never allocates one, and every port it does use is asserted
// against this set.
const FORBIDDEN_PORTS = new Set([3456, 3457, 3458, 3459, 3460]);
// The driver's real probes (httpGet) poll every second; the fake entries bind in well under one tick.
const VERIFY_TIMEOUT_MS = 20_000;
const FAIL_VERIFY_TIMEOUT_MS = 1_500;
const SERVICE_BASENAMES = new Set(['systemctl', 'launchctl', 'systemd-run']);
const MIGRATE_DIR = path.join(__dirname, '..', 'lib', 'migrate');

// The two committed manifests as the oss export leaves them: the run under test is handed the
// EXPORT's own keying, exactly as packages/installer/tests/migrate-cli.test.js builds it (the migrator maps
// every SOURCE name through the brand pair, and the committed manifests are keyed by CURRENT names).
const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const SPELL_RE = new RegExp(LEGACY.spellings.map(escapeRe).join('|'), 'g');
const SPELL_MAP = new Map(LEGACY.spellings.map((spelling, index) => [spelling, EXPORT_SPELLINGS[index]]));

function exportManifests() {
  const rename = (file) => JSON.parse(fs.readFileSync(path.join(MIGRATE_DIR, file), 'utf8').replace(SPELL_RE, (match) => SPELL_MAP.get(match)));
  return { columns: rename('column-classes.json'), files: rename('file-classes.json') };
}

// ---- helpers -----------------------------------------------------------------------------------

function bind(port) {
  return new Promise((resolve) => {
    const server = net.createServer();
    server.once('error', () => resolve(null));
    server.listen(port, '127.0.0.1', () => resolve(server));
  });
}

const closeServer = (server) => new Promise((resolve) => server.close(() => resolve(true)));

// The floor of this OS's ephemeral range: `bind(0)` never hands out a number below it, so a band
// strictly under it is invisible to every other process on the host that asks for an ephemeral port
// (`net.ipv4.ip_local_port_range`, 32768-60999 on Linux; the IANA dynamic range starts at 49152 on
// macOS and Windows). Same discipline as tests/test-slot-broker-port-band.test.js, which keeps the
// broker's leased band under every ephemeral floor for exactly this reason.
const EPHEMERAL_FLOOR = (() => {
  if (process.platform === 'linux') {
    try {
      const [low] = fs.readFileSync('/proc/sys/net/ipv4/ip_local_port_range', 'utf8').trim().split(/\s+/).map(Number);
      if (Number.isInteger(low) && low > 0) return low;
    } catch (error) {
      // expected: no /proc in this sandbox; the static Linux floor below is the fallback
      void error;
    }
    return 32_768;
  }
  return 49_152;
})();

// The band this file probes for its pairs: strictly BELOW the ephemeral floor, with the whole instance
// range n..n+4 inside it. It also stops below 30000 on purpose: `tools/test-slot-broker.js` leases
// 30000-30959 to the gate's slots (PORT_BASE 30000, 15 x 64) and CTM's own fallback band is 31000-32399,
// so probing there would fight them.
const PORT_BAND_START = 20_000;
const PORT_BAND_END = Math.min(EPHEMERAL_FLOOR - 8, 29_999);
// A host whose ephemeral floor reaches into the band would give this file's pairs away to any `bind(0)`
// -- the very race the band exists to remove -- so refuse loudly instead of probing inside the pool.
// tests/test-slot-broker-port-band.test.js pins the same property for the broker's band.
if (PORT_BAND_END - PORT_BAND_START < 100) {
  throw new Error(`ephemeral floor ${EPHEMERAL_FLOOR} leaves no probe band below it (need a band in 20000..29999)`);
}

// A free consecutive pair (CTM on `port`, Memda on `port + 1`), never one of the reserved ports.
//
// (AGENTS.md §"Test hygiene"): the pair is probed AND HELD -- both probes stay bound until the
// returned `release()` runs, and each caller awaits it at the LAST moment (immediately before the call
// that can start an entry: `startLegacy()`, or the run under test itself), so the numbers are never idle
// across the fixture setup. `release()` is idempotent and is also registered as a `t.after` hook, so a
// thrown assertion cannot leak the probes.
//
// The hold alone does not cover a scenario that starts an entry LATER than `release()` (the migrator
// quiesces the legacy job, and only ~1 s later does the driver start the new one). The exemption is
// file-granular, so it does not catch that TOCTOU -- the band above is what does. A pair probed inside
// the ephemeral pool and released there can be handed to a concurrent test file's own `bind(0)` in that
// window: the fake entry then exits 3 on EADDRINUSE (lib/cutover/fake-machine.js) and the driver's
// verify polls its whole timeout and reports "CTM 0, Memda 0" -- a red that names nothing. The band is
// scanned from a per-process offset so two concurrent runs of this file do not walk the same candidates
// in lockstep.
async function freePortPair(t) {
  const span = PORT_BAND_END - PORT_BAND_START;
  const offset = (process.pid * 13) % span;
  for (let attempt = 0; attempt < 400; attempt += 1) {
    const base = PORT_BAND_START + ((offset + attempt * 8) % span);
    // Keep n..n+4 inside the band (an install owns n..n+4: lib/doctor.js instancePorts), and out of the
    // reserved ports, exactly as the old bind(0) guard did.
    if (FORBIDDEN_PORTS.has(base) || FORBIDDEN_PORTS.has(base + 1) || base + 5 > PORT_BAND_END) continue;
    const first = await bind(base);
    if (!first) continue;
    const second = await bind(base + 1);
    if (!second) {
      await closeServer(first);
      continue;
    }
    let released = false;
    const release = async () => {
      if (released) return;
      released = true;
      await closeServer(second);
      await closeServer(first);
    };
    if (t && typeof t.after === 'function') t.after(release);
    return { port: base, release };
  }
  throw new Error('no free port pair');
}

// Every path under `root` with its sha256 (and every directory), sorted; `skip` names directory trees
// the run under test is ALLOWED to leave behind (the two journals -- see the rollback test) and
// `nameSkip` names the files a rollback keeps BESIDE what it restores (`<file>.rolled-back-<UTC>`:
// only a drift could produce one, and keeping it beside is the point of the change). Content, not
// mode: the one mode a rollback is known to change is pinned by name in the darwin assertion below,
// and the modes that are part of a contract are asserted where they are produced.
function treeState(root, skip = [], nameSkip = []) {
  const out = [];
  const skipped = (full) => skip.some((prefix) => full === prefix || full.startsWith(`${prefix}${path.sep}`));
  const walk = (dir) => {
    for (const name of fs.readdirSync(dir).sort()) {
      const full = path.join(dir, name);
      if (skipped(full)) continue;
      if (nameSkip.some((hint) => name.includes(hint))) continue;
      const stat = fs.lstatSync(full);
      const rel = path.relative(root, full);
      if (stat.isDirectory()) {
        out.push(`${rel}/`);
        walk(full);
      } else if (stat.isSymbolicLink()) {
        out.push(`${rel} -> ${fs.readlinkSync(full)}`);
      } else {
        out.push(`${rel} ${crypto.createHash('sha256').update(fs.readFileSync(full)).digest('hex')}`);
      }
    }
  };
  walk(root);
  return out;
}

// The one file-name shape a rollback is allowed to leave behind: a changed agent-config file, kept
// beside the one it restored.
const KEPT_BESIDE = '.rolled-back-';

const hashTree = (root, skip = [], nameSkip = []) => treeState(root, skip, nameSkip).join('\n');

// Compare two tree hashes and, on a mismatch, name the entries that differ (a bare string compare
// would print two whole trees).
function assertTreeEqual(actual, expected, message) {
  if (actual === expected) return;
  const left = actual.split('\n');
  const right = expected.split('\n');
  assert.fail(`${message}: unexpected=${JSON.stringify(left.filter((line) => !right.includes(line)).slice(0, 10))} missing=${JSON.stringify(right.filter((line) => !left.includes(line)).slice(0, 10))}`);
}

function sha256(file) {
  return crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
}

const listDir = (dir) => (fs.existsSync(dir) ? fs.readdirSync(dir).sort() : null);

function isAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    // HANDLE: EPERM means the process exists but is not ours; ESRCH means it is gone
    return Boolean(error && error.code === 'EPERM');
  }
}

// `stat` only, never `readdir`: the meta rule is that this test cannot even look at the real
// machine's service directories, let alone change them.
function realServiceDirs() {
  const home = os.homedir();
  return [path.join(home, '.config', 'systemd', 'user'), path.join(home, 'Library', 'LaunchAgents')].map((dir) => {
    let stat = null;
    try {
      stat = fs.statSync(dir);
    } catch (error) {
      // expected: the other platform's directory does not exist on this machine
      void error;
    }
    return { dir, stat };
  });
}

function sameRealDirs(before, after) {
  assert.equal(after.length, before.length);
  for (let i = 0; i < before.length; i += 1) {
    const a = before[i];
    const b = after[i];
    assert.equal(Boolean(b.stat), Boolean(a.stat), `${a.dir} still exists`);
    if (!a.stat) continue;
    assert.equal(b.stat.mtimeMs, a.stat.mtimeMs, `${a.dir} mtime is unchanged`);
    assert.equal(b.stat.size, a.stat.size, `${a.dir} size is unchanged`);
    assert.equal(b.stat.ino, a.stat.ino, `${a.dir} inode is unchanged`);
  }
}

// Everything the driver's guarded exec is allowed to touch: the fakes, by absolute path. `run` is
// injected so every command is recorded AND the child sees the sandbox environment (HOME, PATH,
// CUTOVER_FAKE_SERVICE_BIN, and nothing inherited).
//
// The migrator seam is GONE: the driver forwards its own brand pair and its `manifests`
// option into runMigrator, so the real migrator runs with the export configuration exactly as
// production does, with no harness workaround in front of it.
// The gate reads a receipt written by the PRODUCTION writer (`writeReceiptFile`) with THIS code's
// own migrator hash; every run needs one, so the harness writes it inside the sandbox HOME -- in the
// driver's own state dir, which every HOME-tree comparison already excludes -- and hands the driver its
// path. `specimen` produces the two shapes the gate distinguishes: a fresh green QUIESCED go (the
// default, backing 'quiesced-go', which skips the in-window rehearsal), and a LIVE receipt (every
// documented criterion met, `go` false, backing 'live-evidence', which makes the switch re-rehearse the
// quiesced source in the window). All runs in this file use the export configuration, so the receipt's
// migrator hash is the same one the driver resolves.
function writeReceipt(machine, specimen, dirName = 'receipts') {
  const scratchDir = path.join(cutoverDir(machine.home, machine.brand), dirName);
  fs.mkdirSync(scratchDir, { recursive: true });
  const receipt = {
    schema: 1,
    at: '2026-11-21T00:00:00.000Z',
    migrator: currentMigrator(),
    source: { root: '.', brain: { path: null, resolvedFrom: null, carried: [] } },
    counts: {},
    go: true,
    failed: [],
    sourceChanged: [],
    sourceChangedTotal: 0,
    ...specimen,
  };
  return writeReceiptFile({ scratchDir, receipt }).file;
}

// A fresh green QUIESCED go (`receipt.js` `switchReady`): the existing path.
const greenReceiptFile = (machine) => writeReceipt(machine, {}, 'receipts');

// A LIVE receipt meeting EVERY criterion `receipt.js` `liveEvidenceGaps` names (the source was
// being written while it read, so `go` is false and `switchReady` is false): the switch admits it to
// preflight and quiesce only, then re-proves the quiesced source in the window. Its own scratch dir
// (`receipts-live`) keeps it from overwriting the green fixture at the same `receipt.json` name.
const liveReceiptFile = (machine) => writeReceipt(machine, {
  go: false,
  failed: ['refusals', 'sourceUnchanged'],
  counts: { refusals: 1 },
  sourceChanged: ['live-data/state.json'],
  sourceChangedTotal: 1,
  sourceChangedByClass: { sqlite: 1 },
  sourceChangedUnexplained: [],
  liveWritesOnly: true,
  apply: { ok: true, exitCode: 0 },
  verify: { ok: true, mismatches: 0, dbs: 1 },
}, 'receipts-live');

function driverCall(machine, port, extra = {}) {
  const calls = [];
  const options = {
    home: machine.home,
    checkout: machine.checkout,
    legacySource: machine.legacyCheckout,
    from: machine.legacyHome,
    port,
    platform: machine.shape,
    env: machine.env,
    uid: UID,
    nodeBin: process.execPath,
    brand: machine.brand,
    // The committed manifests are keyed by the tools (CURRENT) spellings; the export run needs the
    // export-shaped ones (`exportManifests`), and the driver now forwards them to the migrator.
    manifests: machine.brandParity ? undefined : exportManifests(),
    verifyTimeoutMs: VERIFY_TIMEOUT_MS,
    log: () => {},
    // The fresh green receipt the gate requires. `extra` can override it (the live-evidence
    // scenario passes `liveReceiptFile(machine)`), so a caller still controls the backing.
    receipt: greenReceiptFile(machine),
    run: (file, args = [], opts = {}) => {
      calls.push({ file, args: [...args] });
      return spawnSync(file, args, { encoding: 'utf8', timeout: 30_000, env: machine.env, ...opts });
    },
    ...extra,
  };
  return { options, calls };
}

// The meta rules every scenario must satisfy.
function checkMeta(machine, calls, realDirs) {
  const serviceCalls = calls.filter(({ file }) => SERVICE_BASENAMES.has(path.basename(file)));
  for (const { file } of serviceCalls) {
    assert.equal(path.isAbsolute(file), true, `a service command is absolute: ${file}`);
    assert.equal(file.startsWith(`${machine.fakeBinDir}${path.sep}`), true, `a service command is the fake: ${file}`);
  }
  for (const record of machine.serviceCalls()) {
    assert.equal(path.dirname(record.bin), machine.fakeBinDir, `service-calls.jsonl came from the fake bin: ${record.bin}`);
    assert.equal(path.basename(record.bin), record.flavor === 'darwin' ? 'launchctl' : 'systemctl');
  }
  assert.deepEqual(machine.refusals(), [], `the fake manager refused no kill: ${JSON.stringify(machine.refusals())}`);
  sameRealDirs(realDirs, realServiceDirs());

  const ports = new Set([machine.port]);
  for (const report of ['legacy', 'new'].map((role) => machine.entryReport(role)).filter(Boolean)) ports.add(report.port);
  for (const record of machine.serviceCalls()) {
    for (const arg of record.argv) {
      const match = /^gui\/(\d+)$/.exec(String(arg));
      if (match) ports.add(Number(match[1]));
    }
  }
  for (const port of ports) assert.equal(FORBIDDEN_PORTS.has(port), false, `port ${port} is not a reserved port`);
}

// Register the machine's own teardown: stop every pid the fakes recorded (cmdline-checked), then
// remove the root, then prove every recorded pid is gone.
function own(t, machine) {
  t.after(() => {
    const recorded = machine.recordedPids().map((entry) => entry.pid);
    const result = machine.dispose();
    assert.deepEqual(result.refused, [], 'no recorded pid was outside the sandbox (kill refused)');
    for (const pid of recorded) assert.equal(isAlive(pid), false, `recorded pid ${pid} is dead at teardown`);
  });
  return machine;
}

// The paths a rollback is ALLOWED to leave behind, each with its reason. Everything else under the
// sandbox HOME must hash back to the pre-apply tree.
//
// The set-aside folder the new data home was renamed into lives INSIDE the driver's state dir
// (`<home>/<home dir>-cutover/rolled-back/<UTC stamp>/`) -- it is the one place the migrated copy is
// kept, and `assertKeptHome` below proves it is really there, so excluding the state dir cannot hide
// a delete. `.rolled-back-<UTC>` siblings (a changed file kept beside a restore) are name-skipped by
// hashTree's `nameSkip`, never by path.
function rollbackExclusions(machine) {
  return [
    // The driver's own state dir: the switch journal, the service manifest and the service
    // backups, in the brand-derived SIBLING `<home>/<home dir>-cutover`. It is OUTSIDE the migrator's
    // target root, so the migrator's rollback never touches it, and the driver writes the journal back
    // at the end of its own pass.
    cutoverDir(machine.home, machine.brand),
    // The migrator's journal, backups and lock: history by design (lib/migrate/rollback.js moves
    // everything under the target root EXCEPT `migrate/` into the rolled-back folder).
    machine.dataHome,
  ];
}

// The no-data-loss proof for a rollback: the migrated copy is reachable under the rolled-back folder
// the run reported, byte for byte.
function assertKeptHome(machine, keptNew) {
  const rolledBack = path.join(cutoverDir(machine.home, machine.brand), 'rolled-back');
  assert.ok(keptNew && keptNew.to, `the rollback reported the folder it set the new home aside in: ${JSON.stringify(keptNew)}`);
  assert.equal(path.dirname(keptNew.to), rolledBack, `it is under ${rolledBack}`);
  assert.equal(fs.existsSync(path.join(keptNew.to, 'data', 'core.db')), true, 'the migrated core.db is still there');
  assert.equal(fs.existsSync(path.join(keptNew.to, 'data', machine.brand.current.brainDbFile)), true, 'and so is the brain db');
  assert.equal(keptNew.files > 0, true, 'the report counts the files it kept');
  assert.equal(keptNew.writtenSinceSwitch.baseline, 'none', 'counts and names only: no per-table baseline is recorded');
  assert.equal(typeof keptNew.writtenSinceSwitch.files, 'number', 'and how many were written since the switch');
}

// What may remain under the data home after a rollback -- named exactly, so the exclusions above
// cannot hide a stray file. The migrator's rollback removes every entry under its target root EXCEPT
// its own `migrate/` journal; the switch then moves that lone `migrate/` into the SAME set-aside folder
// and drops the empty root (lib/cutover/rollback-keep.js `finishRollbackKeep`, bug 4), and the
// driver's own state (its journal, manifest and backups) is a sibling of that root. So no entry
// survives -- on both shapes -- and the next switch finds no new home.
function assertRollbackContainers(machine) {
  assert.equal(listDir(machine.dataHome), null,
    `${machine.dataHome} is gone after the rollback, saw ${JSON.stringify(listDir(machine.dataHome))}`);
}

// ---- scenario A: apply then rollback -----------------------------------------------------------

for (const shape of ['linux', 'darwin']) {
  test(`scenario A (${shape}): apply switches the machine over, rollback puts it back`, async (t) => {
    const { port, release } = await freePortPair(t);
    const machine = own(t, createFakeMachine({ shape, port }));
    const realDirs = realServiceDirs();

    // The pre-apply state: the legacy job is up, from the legacy checkout, and so are the machine's
    // OTHER user jobs that run legacy-checkout code (the synthetic aux pair).
    await release();
    const legacyUp = machine.startLegacy();
    assert.equal(legacyUp.checkout, machine.legacyCheckout);
    assert.equal(isAlive(legacyUp.pid), true);
    machine.startAuxJobs();
    assert.equal(machine.unit(machine.auxJobs.rewrite.unit).loaded, true, 'the aux job is up before the switch');
    const legacyEnvBefore = sha256(path.join(machine.legacyCheckout, '.env'));
    const legacyDataBefore = hashTree(machine.legacyHome);
    const homeBefore = hashTree(machine.home);
    // The legacy plist's PRE-apply mode (darwin): the rollback must restore the file it moved aside,
    // bytes AND mode, not the 0600 the private backup copy carries.
    const legacyPlistMode = shape === 'darwin' ? (fs.statSync(machine.legacyPlistFile).mode & 0o777) : null;

    const { options, calls } = driverCall(machine, port);
    const result = await runSwitch({ ...options, verb: 'apply' });
    assert.equal(result.exitCode, 0, JSON.stringify(result.refusals));
    assert.deepEqual(result.steps.map((step) => step.name), [...STEPS]);
    // The backing is the fresh quiesced go: every step runs EXCEPT the in-window rehearsal, which a
    // quiesced-go receipt skips (the operator already rehearsed a quiesced source -- the receipt IS that
    // rehearsal's evidence). `live-evidence` is the other backing, and scenario G below runs it.
    assert.deepEqual(result.steps.filter((step) => step.skipped).map((step) => step.name), ['rehearse'], 'the quiesced-go receipt skips only the in-window rehearsal');
    assert.equal(result.steps.filter((step) => step.name !== 'rehearse').every((step) => step.state === 'done' && !step.skipped), true, 'every step but the quiesced-go no-op is done');
    assert.equal(fs.existsSync(journalFile(machine.home, machine.brand)), true, 'the journal is on disk');

    // The legacy job is disabled (linux) / booted out (darwin) in the fake manager's state.
    if (shape === 'linux') {
      const legacyUnit = machine.unit(LEGACY.serviceUnit);
      assert.equal(legacyUnit.enabled, false, 'the legacy unit is disabled');
      assert.equal(legacyUnit.pid, null, 'the legacy unit is stopped');
      assert.equal(fs.existsSync(machine.legacyUnitFile), true, 'the legacy unit file stays on disk');
      assert.equal(machine.unit(machine.brand.current.checkoutServiceUnit).enabled, true, 'the new unit is enabled');
      assert.equal(machine.entryAlive('new'), true, 'the new job is running');
    } else {
      assert.equal(machine.unit(LEGACY.serviceLabel).loaded, false, 'the legacy job is booted out');
      assert.equal(machine.unit(LEGACY.serviceLabel).pid, null);
      assert.equal(machine.unit(machine.brand.current.serviceLabel).loaded, true, 'the new job is bootstrapped');
      assert.equal(machine.entryAlive('new'), true, 'the new job is running');
    }
    // ...and the new job runs the NEW checkout's own entry (the process command line, not the fake
    // entry's own report, is the evidence: it is what the unit file / launcher actually exec'd).
    const newReport = machine.entryReport('new');
    assert.equal(newReport.checkout, machine.checkout);
    const newUnit = shape === 'linux' ? machine.brand.current.checkoutServiceUnit : machine.brand.current.serviceLabel;
    const newCommand = machine.commandOf(machine.unit(newUnit).pid);
    assert.equal(machine.entryFiles.new.some((file) => newCommand.includes(file)), true, `the new job runs a checkout entry: ${newCommand}`);
    assert.equal(fs.readFileSync(path.join(machine.checkout, 'README.md'), 'utf8').includes('new checkout'), true);

    // The aux step: the machine's OTHER job that runs legacy-checkout code is re-pointed at the new
    // checkout and left enabled/loaded; the one under the legacy data home is stopped and listed for
    // the manual checklist, never rewritten.
    const aux = machine.auxJobs;
    const rewrittenAux = fs.readFileSync(aux.rewrite.file, 'utf8');
    assert.equal(rewrittenAux.includes(aux.rewrite.newScript), true, 'the aux job names the new checkout');
    assert.equal(rewrittenAux.includes(machine.legacyCheckout), false, 'and no longer names the legacy checkout');
    assert.deepEqual(result.aux.rewrites, [path.basename(aux.rewrite.file)], 'the prefix-swap job is the one re-pointed');
    assert.deepEqual(result.aux.manual, [{ id: path.basename(aux.manual.file), reason: MANUAL_REASONS.DATA_HOME }], 'the data-home job is listed for the checklist');
    if (shape === 'linux') {
      assert.equal(machine.unit(aux.rewrite.unit).enabled, true, 'the rewritten aux job is enabled');
      assert.equal(machine.unit(aux.rewrite.unit).loaded, true, 'and running from the new checkout');
      assert.equal(machine.unit(aux.manual.unit).enabled, false, 'the data-home aux job is disabled');
      assert.equal(machine.unit(aux.manual.unit).pid, null, 'and stopped');
    } else {
      assert.equal(machine.unit(aux.rewrite.unit).loaded, true, 'the rewritten aux job is bootstrapped');
      assert.equal(machine.unit(aux.manual.unit).loaded, false, 'the data-home aux job is booted out');
      assert.equal(machine.unit(aux.manual.unit).pid, null, 'and stopped');
    }

    // The migrator populated the new data home.
    assert.equal(fs.existsSync(path.join(machine.dataHome, 'data', 'core.db')), true, 'core.db migrated');
    assert.equal(fs.existsSync(path.join(machine.dataHome, 'data', machine.brand.current.brainDbFile)), true, 'the brain db migrated');

    // The new checkout's .env: 0600, the data-dir pins gone, the API key carried (names only here).
    const newEnvFile = path.join(machine.checkout, '.env');
    assert.equal(fs.statSync(newEnvFile).mode & 0o777, 0o600, 'the new .env is 0600');
    const newEnv = fs.readFileSync(newEnvFile, 'utf8');
    // Both brands' pins, from the brand pair (never literals: the export would rename a legacy one).
    for (const pin of [...new Set([...machine.brand.legacy.dataDirEnvKeys, ...machine.brand.current.dataDirEnvKeys])]) {
      assert.equal(newEnv.includes(pin), false, `${pin} is not carried into the new checkout`);
    }
    const mappedKey = renameSpelling(machine.secretKey, LEGACY.spellings, EXPORT_SPELLINGS);
    assert.equal(newEnv.includes(mappedKey), true, 'the API key NAME is carried');
    assert.equal(newEnv.includes(machine.secretValue), true, 'the API key VALUE is carried (never printed)');
    assert.equal(result.env.dropped.includes('CTM_DATA_DIR'), true, 'the data-dir pin is dropped');
    assert.equal(result.env.dropped.includes(LEGACY.brainDataDirEnv), shape === 'linux', 'the linux brain pin is dropped');

    // Copy-never-move: the legacy checkout .env and the legacy data home are byte-identical.
    assert.equal(sha256(path.join(machine.legacyCheckout, '.env')), legacyEnvBefore, 'the legacy .env is untouched');
    assert.equal(hashTree(machine.legacyHome), legacyDataBefore, 'the legacy data home is untouched');

    // ---- rollback ------------------------------------------------------------------------------
    const back = await runSwitch({ ...options, verb: 'rollback' });
    assert.equal(back.exitCode, 0, JSON.stringify(back.refusals));
    assert.equal(machine.entryAlive('new'), false, 'the new job is stopped');
    if (shape === 'linux') {
      assert.equal(fs.existsSync(path.join(machine.home, '.config', 'systemd', 'user', machine.brand.current.checkoutServiceUnit)), false, 'the new unit is gone');
      assert.equal(machine.unit(LEGACY.serviceUnit).enabled, true, 'the legacy unit is enabled again');
    } else {
      assert.equal(fs.existsSync(path.join(machine.home, 'Library', 'LaunchAgents', `${machine.brand.current.serviceLabel}.plist`)), false, 'the new plist is gone');
      assert.equal(fs.existsSync(serviceUnit.launcherPath(machine.home, machine.brand.current)), false, 'the new launcher is gone');
      assert.equal(machine.unit(LEGACY.serviceLabel).loaded, true, 'the legacy job is bootstrapped again');
    }
    // ...and the aux step's rollback put both of the machine's other jobs back: enabled/loaded, and the
    // definition that names the legacy checkout restored (the bytes are covered by the HOME hash below).
    if (shape === 'linux') {
      assert.equal(machine.unit(aux.rewrite.unit).enabled, true, 'the aux job is enabled again');
      assert.equal(machine.unit(aux.manual.unit).enabled, true, 'the data-home aux job is enabled again');
    } else {
      assert.equal(machine.unit(aux.rewrite.unit).loaded, true, 'the aux job is loaded again');
      assert.equal(machine.unit(aux.manual.unit).loaded, true, 'the data-home aux job is loaded again');
    }
    const restoredAux = fs.readFileSync(aux.rewrite.file, 'utf8');
    assert.equal(restoredAux.includes(machine.legacyCheckout), true, 'the aux definition names the legacy checkout again');
    assert.equal(restoredAux.includes(aux.rewrite.newScript), false, 'and no longer names the new checkout');
    // ...and the legacy job is RUNNING again, from the legacy checkout.
    const legacyBack = machine.awaitEntry('legacy');
    assert.notEqual(legacyBack, null, 'the legacy job is running after the rollback');
    assert.equal(legacyBack.checkout, machine.legacyCheckout);
    assert.equal(machine.unit(shape === 'linux' ? LEGACY.serviceUnit : LEGACY.serviceLabel).pid, legacyBack.pid);
    if (shape === 'darwin') {
      // Bytes AND mode: the rollback used to restore the moved-aside plist through its private
      // 0600 backup copy, so a pre-cutover launch agent came back 0600. The undo records the ORIGINAL
      // mode and the restore puts it back. (The bytes are covered by the HOME-tree hash below.)
      assert.equal(fs.statSync(machine.legacyPlistFile).mode & 0o777, legacyPlistMode, 'the restored legacy plist keeps its ORIGINAL mode, not the backup copy 0600');
    }

    // The migrator's rollback contract: everything under the target root goes except its own journal,
    // which the switch then moves into the same set-aside folder (bug 4) -- kept, never deleted.
    assert.equal(listDir(path.join(back.migrateRollback.keptNew.to, 'migrate')).includes('journal.json'), true);
    assert.equal(back.migrateRollback.ok, true, 'the migrator rolled back');
    assert.equal(back.rolledBack.includes('migrate'), true);

    // The whole HOME tree is back to its pre-apply state, except the two journals and the folder the
    // migrated copy was SET ASIDE in (never deleted).
    assertRollbackContainers(machine);
    assertKeptHome(machine, back.migrateRollback.keptNew);
    assertTreeEqual(hashTree(machine.home, rollbackExclusions(machine), [KEPT_BESIDE]), homeBefore, 'the HOME tree is restored');
    assertTreeEqual(hashTree(machine.legacyHome), legacyDataBefore, 'the legacy data home is still untouched');
    checkMeta(machine, calls, realDirs);
  });
}

// ---- scenario B: the new entry fails to start --------------------------------------------------

for (const shape of ['linux', 'darwin']) {
  test(`scenario B (${shape}): a new entry that dies at start fails at verify and rolls back`, async (t) => {
    const { port, release } = await freePortPair(t);
    const machine = own(t, createFakeMachine({ shape, port }));
    const realDirs = realServiceDirs();
    await release();
    machine.startLegacy();
    machine.failNewEntry();
    const homeBefore = hashTree(machine.home);
    const legacyDataBefore = hashTree(machine.legacyHome);

    const { options, calls } = driverCall(machine, port, { verifyTimeoutMs: FAIL_VERIFY_TIMEOUT_MS });
    const result = await runSwitch({ ...options, verb: 'apply' });
    assert.equal(result.exitCode, 1);
    assert.equal(result.ok, false);
    assert.equal(result.verify.ctm !== 200 || result.verify.memda !== 200, true, 'the health probe failed');
    assert.equal(result.refusals.some((line) => line.includes('did not become healthy')), true, result.refusals.join('|'));
    assert.equal(result.rollbackCommand.includes('--rollback'), true, 'the rollback command is reported');
    assert.equal(fs.existsSync(path.join(machine.runtimeDir, 'new.start-failed')), true, 'the fake entry reported its exit');
    assert.equal(fs.existsSync(path.join(machine.home, '.config', 'systemd', 'user', machine.brand.current.checkoutServiceUnit)), shape === 'linux');

    const back = await runSwitch({ ...options, verb: 'rollback' });
    assert.equal(back.exitCode, 0, JSON.stringify(back.refusals));
    assert.equal(machine.entryAlive('new'), false);
    const legacyBack = machine.awaitEntry('legacy');
    assert.notEqual(legacyBack, null, 'the legacy job is running again');
    assert.equal(legacyBack.checkout, machine.legacyCheckout);
    assertRollbackContainers(machine);
    assertTreeEqual(hashTree(machine.home, rollbackExclusions(machine), [KEPT_BESIDE]), homeBefore, 'the HOME tree is restored');
    assert.equal(hashTree(machine.legacyHome), legacyDataBefore, 'the legacy data home is untouched');
    checkMeta(machine, calls, realDirs);
  });
}

// ---- scenario C: resume after a crash ----------------------------------------------------------

for (const shape of ['linux', 'darwin']) {
  test(`scenario C (${shape}): an apply that dies after the service step resumes instead of restarting`, async (t) => {
    const { port, release } = await freePortPair(t);
    const machine = own(t, createFakeMachine({ shape, port }));
    const realDirs = realServiceDirs();
    await release();
    machine.startLegacy();
    const homeBefore = hashTree(machine.home, rollbackExclusions(machine), [KEPT_BESIDE]);

    const stop = new Error('simulated crash after the service step');
    const first = driverCall(machine, port, { crash: (name) => { if (name === 'service') throw stop; } });
    await assert.rejects(runSwitch({ ...first.options, verb: 'apply' }), (error) => error === stop);
    const journal = JSON.parse(fs.readFileSync(journalFile(machine.home, machine.brand), 'utf8'));
    assert.equal(journal.steps.find((step) => step.name === 'service').state, 'started', 'the effect is durable, the step is not done');
    // What the crash left durable: the undo recorded BEFORE the effect. On darwin that names the
    // legacy plist it moved aside, with the ORIGINAL mode recorded.
    const firstUndo = journal.steps.find((step) => step.name === 'service').undo;
    let plistMode = null;
    if (shape === 'darwin') {
      assert.deepEqual(Object.keys(firstUndo).sort(), ['manifestPath', 'restorePlist', 'uninstall']);
      assert.equal(fs.existsSync(machine.legacyPlistFile), false, 'the crash left the legacy plist moved aside');
      plistMode = firstUndo.restorePlist.mode;
      assert.equal(Number.isInteger(plistMode), true, 'the undo recorded the original plist mode');
    }

    const second = driverCall(machine, port);
    const resumed = await runSwitch({ ...second.options, verb: 'apply' });
    assert.equal(resumed.exitCode, 0, JSON.stringify(resumed.refusals));
    const skipped = resumed.steps.filter((step) => step.skipped).map((step) => step.name);
    // The finished steps are not redone -- and the quiesced-go `rehearse` no-op is re-recorded as skipped
    // on the resume too (it is not `done`, so it is not itself a finished step).
    // gitconfig sits between env and service in the driver's STEPS, so the crash at the
    // service step leaves it finished too.
    assert.deepEqual(skipped, ['preflight', 'quiesce', 'rehearse', 'migrate', 'env', 'gitconfig'], 'the finished steps are not redone');
    assert.deepEqual(resumed.steps.filter((step) => !step.skipped).map((step) => step.name), ['service', 'aux', 'start', 'verify']);
    assert.equal(machine.entryAlive('new'), true, 'the new job is running after the resume');
    assert.equal(second.calls.some(({ file }) => path.basename(file) === (shape === 'linux' ? 'systemctl' : 'launchctl')), true, 'the resumed run re-ran the service step');
    // The resume re-derives `prep.undo` from the world the effect already changed (the plist is
    // moved, so the second run's prep carries no restorePlist). markStep keeps the FIRST recorded undo
    // and merges only keys it is missing, so the recorded undo survives the resume.
    const resumedUndo = JSON.parse(fs.readFileSync(journalFile(machine.home, machine.brand), 'utf8')).steps.find((step) => step.name === 'service').undo;
    assert.deepEqual(Object.keys(resumedUndo).sort(), Object.keys(firstUndo).sort(), 'the recorded undo survives the resume');
    if (shape === 'darwin') assert.deepEqual(resumedUndo.restorePlist, firstUndo.restorePlist, 'the legacy-plist undo survives the resume');

    const back = await runSwitch({ ...second.options, verb: 'rollback' });
    assert.equal(back.exitCode, 0, JSON.stringify(back.refusals));
    assert.equal(machine.entryAlive('new'), false, 'the new job is stopped');
    // The legacy job is RUNNING again, from the legacy checkout.
    const legacyBack = machine.awaitEntry('legacy');
    assert.notEqual(legacyBack, null, 'the legacy job is running after the rollback');
    assert.equal(legacyBack.checkout, machine.legacyCheckout);
    if (shape === 'darwin') {
      // The rollback put the moved-aside plist back at its own path, bytes and ORIGINAL mode,
      // BEFORE the migrator's rollback re-bootstrapped the legacy label by absolute path.
      assert.equal(fs.existsSync(machine.legacyPlistFile), true, 'the legacy plist is back');
      assert.equal(fs.statSync(machine.legacyPlistFile).mode & 0o777, plistMode, '...at its original mode, not the backup copy 0600');
    }
    assertRollbackContainers(machine);
    // A resumed install must not back up its own first-run output: the rollback removes the new
    // unit/plist instead of "restoring" it, so the whole HOME tree is back to its pre-apply hash.
    assertTreeEqual(hashTree(machine.home, rollbackExclusions(machine), [KEPT_BESIDE]), homeBefore, 'the HOME tree is restored after a resumed apply');
    checkMeta(machine, [...first.calls, ...second.calls], realDirs);
  });
}

// ---- scenario D: the sandbox guard -------------------------------------------------------------

for (const shape of ['linux', 'darwin']) {
  test(`scenario D (${shape}): without the sandbox marker nothing is written and no service is called`, async (t) => {
    const { port, release } = await freePortPair(t);
    const machine = own(t, createFakeMachine({ shape, port, marker: false }));
    const realDirs = realServiceDirs();

    await release();
    const { options, calls } = driverCall(machine, port);
    // The harness's own receipt write lives in the driver's state dir, under HOME: snapshot AFTER it, so
    // the tree comparison below still proves the REFUSED run wrote nothing at all.
    const homeBefore = hashTree(machine.home);
    const result = await runSwitch({ ...options, verb: 'apply' });
    assert.equal(result.exitCode, 1, 'the guard refuses');
    assert.equal(result.refusals.some((line) => line.includes(SANDBOX_MARKER) || line.includes('--real-home')), true, result.refusals.join('|'));
    assert.equal(fs.existsSync(machine.manager.calls), false, 'the fake service manager was never called');
    assert.equal(calls.some(({ file }) => SERVICE_BASENAMES.has(path.basename(file))), false, 'no service command ran');
    assertTreeEqual(hashTree(machine.home), homeBefore, 'nothing under HOME was written');
    checkMeta(machine, calls, realDirs);
  });
}

// Scenario E: a pre-existing target home is set aside, never deleted --------
//
// The target home already exists and contains files (`<home>/<current home dir>`). The migrator REFUSES
// such a target by default; the driver passes the module option the CLI flag
// `--set-aside-existing-target` maps to, so the run renames the whole tree aside (ONE rename in the
// target's own parent -- never a delete, never a merge) and proceeds into a fresh target, and the
// migrator's own `--rollback` renames it back onto its path. linux is enough: the set-aside is file
// work, not a service-shape difference.

test('scenario E (linux): a non-empty target home is set aside, and the rollback puts it back', async (t) => {
  const { port, release } = await freePortPair(t);
  const machine = own(t, createFakeMachine({ shape: 'linux', port }));
  const realDirs = realServiceDirs();
  await release();
  machine.startLegacy();
  const seeded = machine.seedPreExistingTarget();
  const sentinel = seeded.files['sentinel.txt'];
  const nested = seeded.files['nested/kept.txt'];
  const sentinelBytes = sha256(sentinel);
  const nestedBytes = sha256(nested);
  // What a rollback may leave behind: the driver's own state dir (the switch journal), and the
  // MIGRATOR's own journal dir inside the restored tree -- lib/migrate/rollback.js writes its journal
  // AFTER it has renamed the set-aside tree back, so exactly `migrate/` is history rather than state.
  // Everything else, the restored pre-existing tree INCLUDED, has to hash back.
  const exclusions = [cutoverDir(machine.home, machine.brand), path.join(machine.dataHome, 'migrate')];
  const homeBefore = hashTree(machine.home, exclusions);
  const legacyDataBefore = hashTree(machine.legacyHome);

  const { options, calls } = driverCall(machine, port);
  const result = await runSwitch({ ...options, verb: 'apply' });
  assert.equal(result.exitCode, 0, JSON.stringify(result.refusals));
  assert.equal(result.setAside && result.setAside.action, 'set-aside', `the migrator set the pre-existing target aside: ${JSON.stringify(result.setAside)}`);
  assert.equal(result.setAside.from, machine.dataHome, 'the set-aside names the target home it moved');
  const setAside = result.setAside.to;
  assert.equal(setAside.startsWith(`${machine.dataHome}.pre-migrate-`), true, `the set-aside is the .pre-migrate-<stamp> dir: ${setAside}`);
  assert.equal(path.dirname(setAside), machine.home, 'it is a sibling of the target home, so the rename stays on one filesystem');
  // The pre-existing tree MOVED (it is not copied, and the fresh target does not carry it)...
  assert.equal(fs.existsSync(sentinel), false, 'nothing is left at the pre-existing path');
  assert.equal(sha256(path.join(setAside, 'sentinel.txt')), sentinelBytes, 'the sentinel moved with the tree, byte for byte');
  assert.equal(sha256(path.join(setAside, 'nested', 'kept.txt')), nestedBytes, 'so did the nested file');
  // ...and the migrator copied into a fresh target beside it, as the cutover needs.
  assert.equal(fs.existsSync(path.join(machine.dataHome, 'data', 'core.db')), true, 'core.db migrated into the fresh target');
  // The driver's own report names the set-aside path (the migrate step's postcondition).
  const migrateStep = result.steps.find((step) => step.name === 'migrate');
  assert.equal(String(migrateStep.postcondition).includes(setAside), true, `the migrate step names the set-aside: ${migrateStep.postcondition}`);

  // ---- rollback: the migrator's own rollback renames the tree back -----------------------------
  const back = await runSwitch({ ...options, verb: 'rollback' });
  assert.equal(back.exitCode, 0, JSON.stringify(back.refusals));
  assert.equal(back.migrateRollback.ok, true, 'the migrator rolled back');
  assert.equal(back.migrateRollback.setAside.to, setAside, 'the rollback names the set-aside it restored');
  assert.equal(fs.existsSync(setAside), false, 'the set-aside dir was renamed back, not copied');
  assert.equal(sha256(sentinel), sentinelBytes, 'the sentinel is back at its ORIGINAL path, byte for byte');
  assert.equal(fs.readFileSync(nested, 'utf8'), seeded.contents['nested/kept.txt'], 'and so is the nested file');
  assert.equal(fs.statSync(sentinel).mode & 0o777, seeded.mode, 'with the mode the tree had before the cutover');
  assert.equal(machine.entryAlive('new'), false, 'the new job is stopped');
  // ...and the migrated copy the rollback moved out of the way is kept, not deleted.
  assertKeptHome(machine, back.migrateRollback.keptNew);
  // The whole HOME tree, the restored pre-existing target included, is back to its pre-apply state.
  assertTreeEqual(hashTree(machine.home, exclusions, [KEPT_BESIDE]), homeBefore, 'the HOME tree is restored');
  assert.equal(hashTree(machine.legacyHome), legacyDataBefore, 'the legacy data home is untouched');
  checkMeta(machine, calls, realDirs);
});

// ---- scenario F: the agent re-point rides on the switch and unwinds with it ----------------
//
// The real order on a machine is: `switch --apply` moves the install over, then `repoint-agents
// --apply` re-points the agent CLIs; an unwind runs `repoint-agents --rollback` FIRST, then `switch
// --rollback`. The machine is seeded with the whole agent side (its legacy project dirs for the repo
// root and a worktree, `mcp__<legacy>__*` permission globs, BOTH MCP entries, BOTH instruction
// blocks), and this scenario requires the whole HOME hash to come back to its pre-switch state. linux
// is enough: the work is file work, not a service-shape difference.

test('scenario F (linux): repoint-agents applies after the switch, and its rollback unwinds before the switch rollback', async (t) => {
  const { port, release } = await freePortPair(t);
  const machine = own(t, createFakeMachine({ shape: 'linux', port }));
  const realDirs = realServiceDirs();
  await release();
  machine.startLegacy();
  const agent = writeAgentFixtures(machine);
  const exclusions = rollbackExclusions(machine);
  const homeBefore = hashTree(machine.home, exclusions, [KEPT_BESIDE]);
  const legacyDataBefore = hashTree(machine.legacyHome);
  const repointOptions = () => ({
    home: machine.home,
    checkout: machine.checkout,
    legacyCheckout: machine.legacyCheckout,
    brand: machine.brand,
    env: machine.env,
    log: () => {},
  });

  // The switch first.
  const { options, calls } = driverCall(machine, port);
  const sw = await runSwitch({ ...options, verb: 'apply' });
  assert.equal(sw.exitCode, 0, JSON.stringify(sw.refusals));
  // The switch ITSELF leaves the agent side alone: both MCP entries and both blocks are still there,
  // which is exactly why the re-point is a separate step.
  assert.equal(fs.readFileSync(agent.files.claudeJson, 'utf8').includes(machine.brand.legacy.mcpServerName), true);
  assert.equal(fs.readFileSync(agent.files.claudeMd, 'utf8').includes(machine.brand.legacy.routingMarkers[0]), true);
  assert.equal(fs.readFileSync(agent.files.settings, 'utf8').includes(`mcp__${machine.brand.legacy.mcpServerName}__*`), true);

  // ...then the agent re-point: one call, four parts.
  const applied = await runRepointAgents({ ...repointOptions(), verb: 'apply' });
  assert.equal(applied.exitCode, 0, JSON.stringify(applied.refusals));
  // claude-projects: the repo root's project dir and the worktree's, COPIED (the sources stay put).
  assert.equal(applied.parts.claudeProjects.copied, 2, 'the two memory files; the transcript stays at the legacy slug');
  assert.equal(fs.existsSync(path.join(agent.newProjectDir, 'transcript.jsonl')), false);
  assert.equal(applied.parts.claudeProjects.keptExisting, 0);
  for (const dir of [agent.newProjectDir, agent.newWorktreeProjectDir]) {
    assert.equal(fs.existsSync(path.join(dir, 'memory', 'MEMORY.md')), true, `${dir} was copied`);
  }
  assert.equal(fs.existsSync(path.join(agent.legacyProjectDir, 'memory', 'MEMORY.md')), true, 'the legacy project dir is still there');
  // permissions: no legacy-server spelling survives, and the current server's glob is present.
  const settings = fs.readFileSync(agent.files.settings, 'utf8');
  assert.equal(settings.includes(`mcp__${machine.brand.legacy.mcpServerName}__`), false);
  assert.equal(settings.includes(`mcp__${agent.legacyServerNormalized}__`), false);
  assert.equal(settings.includes(`mcp__${machine.brand.current.mcpServerName}__*`), true);
  // MCP entries: both gone from both files.
  assert.deepEqual(applied.parts.legacyMcpEntries.removed.map((entry) => entry.file).sort(), ['.claude.json', '.codex/config.toml']);
  assert.equal(fs.readFileSync(agent.files.claudeJson, 'utf8').includes(machine.brand.legacy.mcpServerName), false);
  assert.equal(fs.readFileSync(agent.files.codexToml, 'utf8').includes(`[mcp_servers."${machine.brand.legacy.mcpServerName}"]`), false);
  // instruction blocks: the legacy span is gone from both files, the current block stays.
  for (const file of [agent.files.claudeMd, agent.files.agentsMd]) {
    const text = fs.readFileSync(file, 'utf8');
    assert.equal(text.includes(machine.brand.legacy.routingMarkers[0]), false, `${file}: the legacy block is gone`);
    assert.equal(text.includes(machine.brand.current.routingMarkers[0]), true, `${file}: the current block stays`);
  }

  // The re-point's own rollback: back to the post-switch bytes.
  const backAgent = await runRepointAgents({ ...repointOptions(), verb: 'rollback' });
  assert.equal(backAgent.exitCode, 0, JSON.stringify(backAgent.refusals));
  assert.equal(fs.readFileSync(agent.files.claudeMd, 'utf8').includes(machine.brand.legacy.routingMarkers[0]), true);
  assert.equal(fs.readFileSync(agent.files.claudeJson, 'utf8').includes(machine.brand.legacy.mcpServerName), true);
  assert.equal(fs.readFileSync(agent.files.settings, 'utf8').includes(`mcp__${machine.brand.legacy.mcpServerName}__*`), true);
  assert.equal(fs.existsSync(agent.newProjectDir), false, 'the copied project dir is gone again');

  // ...and then the switch's own rollback, exactly as scenario A runs it.
  const back = await runSwitch({ ...options, verb: 'rollback' });
  assert.equal(back.exitCode, 0, JSON.stringify(back.refusals));
  assert.equal(machine.entryAlive('new'), false, 'the new job is stopped');
  assertRollbackContainers(machine);
  assertTreeEqual(hashTree(machine.home, exclusions, [KEPT_BESIDE]), homeBefore, 'the HOME tree is back to its pre-switch state');
  assert.equal(hashTree(machine.legacyHome), legacyDataBefore, 'the legacy data home is untouched');
  checkMeta(machine, calls, realDirs);
});

// ---- the fake service manager's own kill guard -------------------------------------------------

test('the fake manager refuses to stop a pid that is not sandbox-owned', async (t) => {
  const { port, release } = await freePortPair(t);
  const machine = own(t, createFakeMachine({ shape: 'linux', port }));
  await release(); // nothing in this test starts an entry; the machine only writes its fixture home
  // A helper process this test spawns itself, so stopping it is allowed; its cmdline names no sandbox.
  const helper = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 60000)'], { stdio: 'ignore' });
  t.after(() => { try { helper.kill('SIGKILL'); } catch (error) { /* expected: already gone */ void error; } });

  // A pid the fake recorded, but whose command line is not inside the sandbox: stop must refuse.
  const state = machine.state();
  state.units['ctm.service'] = { enabled: true, loaded: true, pid: helper.pid };
  fs.writeFileSync(machine.manager.state, `${JSON.stringify(state, null, 2)}\n`);

  const stopped = spawnSync(path.join(machine.fakeBinDir, 'systemctl'), ['--user', 'stop', LEGACY.serviceUnit], { encoding: 'utf8', env: machine.env });
  assert.equal(stopped.status, 0);
  assert.equal(isAlive(helper.pid), true, 'the foreign pid is still alive');
  const refusals = machine.refusals();
  assert.equal(refusals.length, 1);
  assert.equal(refusals[0].reason.includes('not sandbox-owned'), true);
  assert.equal(machine.unit(LEGACY.serviceUnit).pid, helper.pid, 'the refused pid stays recorded');
});

// ---- production parity: one brand pair on both sides -------------------------------

test('a production-parity apply exits 0 -- the driver keeps nothing inside the migrator target root', async (t) => {
  // The shape a real machine has: ONE build, so the driver and the migrator resolve the same data
  // home and the migrator's target root must be EMPTY when it runs. Before the fix the driver kept its
  // journal, service manifest and backups under `<home>/<home dir>` -- inside that target root -- and
  // the migrator's preflight refused it ("already exists and is not empty"); the driver now keeps all
  // of its state in the brand-derived SIBLING `<home>/<home dir>-cutover` and forwards its own brand
  // pair to the migrator. NO seam: this is the production configuration, end to end.
  const { port, release } = await freePortPair(t);
  const machine = own(t, createFakeMachine({ shape: 'linux', port, brandParity: true }));
  const realDirs = realServiceDirs();
  await release();
  machine.startLegacy();
  const legacyDataBefore = hashTree(machine.legacyHome);

  const { options, calls } = driverCall(machine, port);
  const result = await runSwitch({ ...options, verb: 'apply' });
  assert.equal(result.exitCode, 0, `the production-parity apply exits 0: ${JSON.stringify(result.refusals)} steps=${JSON.stringify(result.steps)}`);
  assert.deepEqual(result.steps.map((step) => step.name), [...STEPS]);
  // The backing is the fresh quiesced go (it forwards the driver's brand pair, it does not change the
  // gate): every step runs except the in-window rehearsal, which a quiesced-go receipt skips.
  assert.deepEqual(result.steps.filter((step) => step.skipped).map((step) => step.name), ['rehearse'], 'the quiesced-go receipt skips only the in-window rehearsal');
  assert.equal(result.steps.filter((step) => step.name !== 'rehearse').every((step) => step.state === 'done' && !step.skipped), true, 'every step but the quiesced-go no-op is done');
  assert.equal(result.migrate.ok, true, 'the migrator applied');

  // The driver's state lives BESIDE the data home, never inside the migrator's target root.
  const stateDir = cutoverDir(machine.home, machine.brand);
  assert.equal(path.dirname(stateDir), machine.home, 'the driver state dir is a sibling of the data home');
  assert.equal(listDir(stateDir).includes('switch-journal.json'), true, 'the journal is in the state dir');
  assert.equal(listDir(machine.dataHome).includes('cutover'), false, `the migrator target root is not the driver's state dir: ${JSON.stringify(listDir(machine.dataHome))}`);
  assert.equal(fs.existsSync(path.join(machine.dataHome, 'data', 'core.db')), true, 'the migrator wrote its data into the target root');
  assert.equal(machine.unit(machine.brand.current.checkoutServiceUnit).enabled, true, 'the new unit is enabled');
  assert.equal(machine.entryAlive('new'), true, 'the new job is running');
  assert.equal(hashTree(machine.legacyHome), legacyDataBefore, 'the legacy data home is untouched');

  // ...and the rollback still unwinds: the migrator's target root keeps only its own journal.
  const back = await runSwitch({ ...options, verb: 'rollback' });
  assert.equal(back.exitCode, 0, JSON.stringify(back.refusals));
  assert.equal(machine.entryAlive('new'), false, 'the new job is stopped');
  const legacyBack = machine.awaitEntry('legacy');
  assert.notEqual(legacyBack, null, 'the legacy job is running again');
  assertRollbackContainers(machine);
  checkMeta(machine, calls, realDirs);
});

// ---- scenario G: a live-evidence receipt runs the real in-window rehearsal end to end -------------
//
// The OTHER backing: a LIVE receipt (`go` false, every `receipt.js` `liveEvidenceGaps`
// criterion met) admits the switch to preflight and quiesce ONLY. The switch then stops the writers and
// runs the EXISTING rehearsal code -- the real migrator's `rehearse` verb, the same module
// `create-memda migrate --rehearse` drives -- on the now-quiesced source, writing its receipt inside
// this run's OWN cutover dir, and requires that nested receipt to be a switch go before it migrates.
// This is the proof that the integration gate really exercises the in-window rehearsal, not just the
// quiesced-go skip the other scenarios cover. linux is enough: the step is file/service work, not a
// service-shape difference.

test('scenario G (linux): a live-evidence receipt makes the switch re-rehearse the quiesced source in the window', async (t) => {
  const { port, release } = await freePortPair(t);
  const machine = own(t, createFakeMachine({ shape: 'linux', port }));
  const realDirs = realServiceDirs();
  await release();
  machine.startLegacy();
  const homeBefore = hashTree(machine.home, rollbackExclusions(machine), [KEPT_BESIDE]);
  const legacyDataBefore = hashTree(machine.legacyHome);

  const { options, calls } = driverCall(machine, port, { receipt: liveReceiptFile(machine) });
  const result = await runSwitch({ ...options, verb: 'apply' });
  assert.equal(result.exitCode, 0, JSON.stringify(result.refusals));
  assert.equal(result.receipt.backing, 'live-evidence', 'a live receipt is the live-evidence backing');
  assert.equal(result.receipt.switchReady, false, 'a live receipt never backs a migrate directly');
  assert.deepEqual(result.steps.map((step) => step.name), [...STEPS]);

  // The in-window rehearsal really RAN (this is not the quiesced-go skip): the step is `done`, and its
  // evidence names the nested receipt the real migrator wrote inside this run's own cutover dir.
  const rehearse = result.steps.find((step) => step.name === 'rehearse');
  assert.equal(rehearse.state, 'done', 'the in-window rehearsal ran');
  assert.equal(rehearse.skipped, undefined, 'it is not skipped');
  assert.equal(result.windowRehearsal.ok, true, 'the real migrator rehearsed the quiesced source');
  assert.equal(result.windowRehearsal.switchReady, true, 'and its receipt is a switch go');
  const windowEvidence = JSON.parse(fs.readFileSync(journalFile(machine.home, machine.brand), 'utf8')).windowEvidence;
  assert.equal(windowEvidence.switchReady, true, 'the journal evidence is a switch go');
  assert.equal(windowEvidence.attempt, 1);
  assert.equal(windowEvidence.file.startsWith(`${cutoverDir(machine.home, machine.brand)}${path.sep}`), true, `the nested receipt is inside this run's cutover dir: ${windowEvidence.file}`);
  const nested = JSON.parse(fs.readFileSync(windowEvidence.file, 'utf8'));
  assert.equal(nested.schema, 1);
  assert.equal(nested.go, true, 'the quiesced source rehearses to a go');
  assert.equal(nested.migrator.sha256, currentMigrator().sha256, 'the nested receipt is this code');

  // ...and the switch went on to migrate and activate.
  assert.equal(result.migrate.ok, true, 'the migrator applied');
  assert.equal(machine.entryAlive('new'), true, 'the new job is running');

  // The rollback still unwinds: the window stop is undone (the migrator's own rollback re-enables and
  // starts the legacy job), and the whole HOME tree comes back.
  const back = await runSwitch({ ...options, verb: 'rollback' });
  assert.equal(back.exitCode, 0, JSON.stringify(back.refusals));
  assert.equal(machine.entryAlive('new'), false, 'the new job is stopped');
  const legacyBack = machine.awaitEntry('legacy');
  assert.notEqual(legacyBack, null, 'the legacy job is running again');
  assertRollbackContainers(machine);
  assertTreeEqual(hashTree(machine.home, rollbackExclusions(machine), [KEPT_BESIDE]), homeBefore, 'the HOME tree is restored');
  assert.equal(hashTree(machine.legacyHome), legacyDataBefore, 'the legacy data home is untouched');
  checkMeta(machine, calls, realDirs);
});

// ---- the script entry points are the ones the driver resolves -----------------------------------

test('the fake bins are executable scripts the driver can spawn by absolute path', async (t) => {
  const { port, release } = await freePortPair(t);
  const machine = own(t, createFakeMachine({ shape: 'linux', port }));
  await release(); // nothing in this test starts an entry; the machine only writes its fixture home
  const probes = {
    systemctl: ['--user', 'is-active', LEGACY.serviceUnit],
    launchctl: ['list'],
  };
  for (const name of ['systemctl', 'launchctl']) {
    const file = path.join(machine.fakeBinDir, name);
    assert.equal(fs.statSync(file).mode & 0o111, 0o111, `${name} is executable`);
    const probe = spawnSync(file, probes[name], { encoding: 'utf8', env: machine.env });
    assert.equal(probe.status, 0, `${name} runs: ${probe.stderr}`);
    assert.equal(machine.serviceCalls().some((call) => call.bin === file), true, 'the call was recorded');
  }
});
