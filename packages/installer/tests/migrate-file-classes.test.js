'use strict';

// Point MEMDA_LEGACY_BRAND_FILE at the made-up test brand BEFORE any product module loads (the legacy
// brand is private data read at run time; a test must never spell the product's former one).
require('./helpers/legacy-brand-fixture');

// The file classification itself, proven as data:
//
//   * every entry in file-classes.json has a reason row in file-classes.reasons.json with a
//          `why` (starting with the class) and a `site` (a file:line, or "no creator: grep ..." for
//          residue). A missing row is a refusal-shaped failure, not a silent one.
//   * owner-/machine-specific names are classified by a GENERIC pattern, never by their real
//          name: no literal key may look like one of the machine-shaped families the patterns own.
//   * the same names resolve through files.js `resolveAction` (the real-shaped fixture test
//          proves the plan reports 0 unclassified; this file proves the rules by name).
//
// Safety: read-only over the committed manifests (no database, no service, no real home).

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { resolveAction, planFiles, applyFiles, accountFiles, actionKind, translateOverlayJson, globMatch } = require('../lib/migrate/files');
const { createMaps } = require('../lib/migrate/maps');
const { CURRENT, LEGACY } = require('../lib/brand');

const MIGRATE_DIR = path.join(__dirname, '..', 'lib', 'migrate');
const CLASSES = JSON.parse(fs.readFileSync(path.join(MIGRATE_DIR, 'file-classes.json'), 'utf8'));
const REASONS = JSON.parse(fs.readFileSync(path.join(MIGRATE_DIR, 'file-classes.reasons.json'), 'utf8'));

// The action words a reason's `why` may start with (`structural` is the `data` container row, and
// `translate-overlay` is the overlay container).
const REASON_PREFIX = /^(copy|skip|rebuild|db|rename|transform|archive|structural|translate-overlay)\b/;

// Every (key, action) pair the manifest declares, area by area.
function entries(area) {
  return Object.entries(CLASSES[area] || {}).map(([name, action]) => ({ name, action }));
}

test('every literal entry has a reason with a why and a site', () => {
  for (const area of ['home', 'data']) {
    for (const { name } of entries(area)) {
      const reason = REASONS[area] && REASONS[area][name];
      assert.ok(reason, `${area}/${name} has no reason row`);
      assert.equal(typeof reason.why, 'string', `${area}/${name} reason.why must be a string`);
      assert.ok(reason.why.length > 0, `${area}/${name} reason.why is empty`);
      assert.match(reason.why, REASON_PREFIX, `${area}/${name} reason.why must start with its class`);
      assert.equal(typeof reason.site, 'string', `${area}/${name} reason.site must be a string`);
      assert.ok(reason.site.length > 0, `${area}/${name} reason.site is empty`);
    }
  }
  for (const rel of Object.keys(CLASSES.nested || {})) {
    const reason = REASONS.nested && REASONS.nested[rel];
    assert.ok(reason && reason.why && reason.site, `nested/${rel} has no complete reason row`);
  }
  for (const pattern of CLASSES.patterns || []) {
    const reason = REASONS.patterns && REASONS.patterns[pattern.match];
    assert.ok(reason, `pattern ${pattern.match} has no reason row`);
    assert.match(reason, REASON_PREFIX, `pattern ${pattern.match} reason must start with its class`);
  }
});

test('no literal key is a machine- or owner-shaped name', () => {
  const literals = [...entries('home').map((e) => e.name), ...entries('data').map((e) => e.name)];
  // The machine-shaped families the patterns own. A literal key matching any of these would pin one
  // machine's name (or one owner's script) into a published file.
  const machineShaped = [
    /^ctm-devtunnel-/, /-launch\.sh$/, /-launch\.sh\.bak/, /-proof\./, /\.keychain-db$/, /^diag-dump/,
  ];
  for (const name of literals) {
    for (const re of machineShaped) {
      assert.equal(re.test(name), false, `${name} must be classified by a generic pattern, not a literal`);
    }
  }
  for (const pattern of CLASSES.patterns || []) {
    for (const re of machineShaped) {
      if (re.test(pattern.match)) return; // at least one family is covered by a pattern
    }
  }
  assert.fail('no machine-shaped pattern is declared');
});

test('every declared pattern resolves a matching name to its class', () => {
  const maps = createMaps({ fromHome: '/tmp/owner', toHome: '/tmp/machine' });
  const samples = [
    // [area, name, expected action]
    ['home', 'ctm-devtunnel-example', 'copy'],
    ['home', 'example-launch.sh', 'archive'],
    ['home', 'example-launch.sh.bak-20260101', 'archive'],
    ['home', 'example-launch.sh.bak-old', 'archive'],
    ['home', 'ctm-owner-config-proof.abc123', 'skip'],
    ['home', '.fl12345', 'skip'],
    ['home', 'example.keychain-db', 'skip'],
    ['data', 'recovery.log.1', 'skip'],
    ['data', 'diag-dump', 'archive'],
    ['data', 'diag-dump3', 'archive'],
    ['data', 'example-phantom.phantom-20260911.db', 'archive'],
    // The new generic pattern shapes alongside the originals.
    ['home', 'ctm-watchdog.sh', 'archive'],
    ['home', 'example-restart-0474', 'archive'],
    ['data', 'example.db.compact-1-abcdef', 'archive'],
    ['data', 'example-session-census.md', 'archive'],
    ['data', 'restart-hitless-20260101', 'archive'],
  ];
  for (const [area, name, expected] of samples) {
    assert.equal(resolveAction(CLASSES, area, name, maps), expected, `${area}/${name}`);
  }
});

// (the first real-home rehearsal): the legacy-home names the migrator classified nowhere. Each one
// resolves through files.js `resolveAction` to the class the manifest states — literals, the
// host-named/rotating shapes a generic pattern owns, and the atomic-writer tmp shape.
test('the legacy-home names the migrator did not know yet resolve to their classes', () => {
  const maps = createMaps({ fromHome: '/tmp/owner', toHome: '/tmp/machine' });
  const samples = [
    // home: the self-managed runtime cache, owner reports, and two generic machine-shaped families
    ['home', 'runtimes', 'rebuild'],
    ['home', 'lane-reports', 'copy'],
    ['home', 'ctm-watchdog.sh', 'archive'],
    ['home', 'ctm-watchdog.hold', 'archive'],
    ['home', 'example-restart-0474', 'archive'],
    // data: literals the running install writes
    ['data', 'program-lanes', 'copy'],
    ['data', 'lan-tls', 'copy'],
    ['data', 'peer-identity', 'copy'],
    ['data', 'hub-bridge-ttl-grants.json', 'skip'],
    ['data', 'hub-bridge-pending.json', 'skip'],
    ['data', 'hub-bridge-last-allowed.json', 'copy'],
    ['data', '.sqlite-tmp', 'skip'],
    ['data', 'chrome-door', 'skip'],
    ['data', 'connection-alerts-state.json', 'copy'],
    ['data', 'eval', 'copy'],
    ['data', 'host-suspend-events.jsonl', 'skip'],
    ['data', 'landing-inbox', 'skip'],
    ['data', 'lane-reports', 'copy'],
    ['data', 'machine-links', 'skip'],
    ['data', 'owner-ask-ledger.jsonl', 'copy'],
    ['data', 'owner-asks-dismissed.json', 'copy'],
    ['data', 'peer-origin-proofs.json', 'skip'],
    ['data', 'plugin-origins.json', 'copy'],
    ['data', 'remote-catalog-last-good.json', 'skip'],
    ['data', 'session-close-journal.jsonl', 'skip'],
    ['data', 'session-inbox', 'skip'],
    ['data', 'tool-unavailable-notify.json', 'copy'],
    // data: the generic rotation / compaction / scratch / census shapes
    ['data', 'hub-bridge-audit.jsonl.1', 'archive'],
    ['data', 'owner-ask-ledger.jsonl.1', 'copy'],
    ['data', 'example.db.compact-1-abcdef', 'archive'],
    ['data', 'scratch-example', 'copy'],
    ['data', 'example-scratch', 'copy'],
    ['data', 'example-session-census.md', 'archive'],
    ['data', 'restart-hitless-20260101', 'archive'],
  ];
  for (const [area, name, expected] of samples) {
    assert.equal(resolveAction(CLASSES, area, name, maps), expected, `${area}/${name}`);
  }
});

// A seed pass: a SPLIT-LAYOUT home -- `CTM_DATA_DIR=<home>/data` and
// `MEMDA_DATA_DIR=<home>/live-data` (the brain lives in the pinned `live-data`) -- held six top-level
// names nothing classified, so `memda migrate --sync` refused before writing any DB:
//
//   home  .DS_Store (junk),  backups/ (owner snapshots),  brain.db (a 0-byte leftover)
//   data  github/ (a mirrored checkout),  github-accounts.json (the account registry),
//         memory-note-backups/ (owner note copies)
//
// Each now resolves to a class (the .DS_Store ones by PATTERN, in BOTH areas), so the plan comes back
// `ok` with nothing unclassified. Design rule: nothing is ever dropped -- `backups`/`brain.db`/
// memory-note-backups archive, `github`/`github-accounts.json` copy.
test('the split-layout seed-pass names classify, and the real-shaped plan is ok', (t) => {
  const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'migrate-split-')));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  assert.equal(path.dirname(base), os.tmpdir(), 'the fixture root is under os.tmpdir()');

  const fromHome = path.join(base, 'example-home');
  const toHome = path.join(base, 'example-target');
  const root = path.join(fromHome, LEGACY.homeDirName);
  const dataDir = path.join(root, 'data');        // CTM_DATA_DIR
  const brainDir = path.join(root, 'live-data');  // MEMDA_DATA_DIR (the pinned brain dir)
  const write = (file, content) => {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, content);
    return file;
  };

  // The six names the refusal named, each in its own AREA, with a file inside every directory (the plan
  // classifies the entry itself, never its contents).
  write(path.join(root, '.DS_Store'), 'Mac junk\u0000\n');
  write(path.join(root, 'backups', 'keep.db'), 'SQLite format 3\u0000snapshot\n');
  write(path.join(root, 'brain.db'), ''); // a 0-byte leftover the engine must never be handed
  write(path.join(dataDir, 'github', 'a.bin'), 'checkout bytes\n');
  write(path.join(dataDir, 'github-accounts.json'), '{}\n');
  write(path.join(dataDir, 'memory-note-backups', 'note.md'), 'note copy\n');
  // The split layout's brain lives in the pinned dir, and is a real database (so the pinned-dir plan
  // migrates it, never byte-copies it) -- the shape the split install really has.
  write(path.join(brainDir, 'data', 'keep.txt'), 'must not be walked\n'); // a `<home>/live-data/data` accent
  write(path.join(brainDir, 'memda-brain.db'), 'SQLite format 3\u0000brain\n');
  write(path.join(brainDir, '.memda-live-data'), '{}\n');

  const maps = createMaps({ fromHome, toHome });
  const plan = planFiles({ fromHome, toHome, classes: CLASSES, maps, dataDir, brainDir });
  assert.equal(plan.ok, true, `unclassified: ${JSON.stringify(plan.unclassified)}`);
  assert.deepEqual(plan.unclassified, []);

  const kind = (area, name) => {
    const entry = plan.entries.find((e) => e.area === area && e.name === name);
    assert.ok(entry, `${name} is in the plan (${area})`);
    return actionKind(entry.action);
  };
  assert.equal(kind('home', '.DS_Store'), 'skip', 'a macOS junk file is skipped, never carried');
  assert.equal(kind('home', 'backups'), 'archive', 'owner snapshots are archived, never dropped');
  assert.equal(kind('home', 'brain.db'), 'archive', 'the 0-byte brain leftover is archived, not handed to the engine');
  assert.equal(kind('data', 'github'), 'copy', 'the mirrored checkout is carried');
  assert.equal(kind('data', 'github-accounts.json'), 'copy', 'the account registry is carried');
  assert.equal(kind('data', 'memory-note-backups'), 'archive', 'owner note copies are archived, never dropped');

  // The .DS_Store rule is a PATTERN over BOTH areas: the same junk name under the data dir is skipped
  // too (its own resolution, proven by name rather than by a file).
  assert.equal(resolveAction(CLASSES, 'data', '.DS_Store', maps), 'skip');
});

// A former hub home: four data-dir entries nothing classified, so
// `memda migrate --sync --sandbox --from <home>` refused with exit 1 --
//
//   data  coding-turn-results/ (a coding turn-result journal read back on refetch),
//         hub-jobs/ (the hub long-job store; a job does not survive a restart),
//         hub-link-events.jsonl.1 (a one-generation rotation of a classified journal),
//         owner-ask-decision-outbox.json (pending owner decisions hydrated at boot)
//
// Each now resolves to a class (the rotation by PATTERN, beside the other `*.jsonl.*` rules), and a
// fixture home holding them plans with 0 unclassified. Design rule: carry what a post-switch reader
// still needs (turn results, the outbox), skip what no restarted process can use (hub jobs). The same
// sweep found two more rotations of classified journals (machine-health-transitions.jsonl.1 and the
// write-audit's `brain-wal.<stamp>.jsonl`), which this test pins too.
test('the census-refusal names classify, and a fixture home holding them plans ok', (t) => {
  const maps = createMaps({ fromHome: '/tmp/owner', toHome: '/tmp/machine' });
  for (const [name, expected] of [
    ['coding-turn-results', 'copy'],
    ['hub-jobs', 'skip'],
    ['owner-ask-decision-outbox.json', 'copy'],
    ['hub-link-events.jsonl', 'skip'],
    ['hub-link-events.jsonl.1', 'skip'],
    ['hub-link-events.jsonl.2', 'skip'],
    ['machine-health-transitions.jsonl', 'skip'],
    ['machine-health-transitions.jsonl.1', 'skip'],
    ['brain-wal.jsonl', 'skip'],
    ['brain-wal.1700000000000.jsonl', 'skip'],
  ]) {
    assert.equal(resolveAction(CLASSES, 'data', name, maps), expected, `data/${name}`);
  }

  const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'migrate-census-')));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  assert.equal(path.dirname(base), os.tmpdir(), 'the fixture root is under os.tmpdir()');
  const fromHome = path.join(base, 'example-home');
  const toHome = path.join(base, 'example-target');
  const root = path.join(fromHome, LEGACY.homeDirName);
  const dataDir = path.join(root, 'data');
  const write = (rel, content) => {
    const file = path.join(dataDir, rel);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, content);
  };
  for (const rel of [
    'coding-turn-results/0123abcd.json', 'hub-jobs/0123456789abcdef/status.json',
    'owner-ask-decision-outbox.json', 'hub-link-events.jsonl.1', 'machine-health-transitions.jsonl.1',
    'brain-wal.1700000000000.jsonl',
  ]) write(rel, '{}\n');

  const plan = planFiles({ fromHome, toHome, classes: CLASSES, maps, dataDir });
  assert.equal(plan.ok, true, `unclassified: ${JSON.stringify(plan.unclassified)}`);
  assert.deepEqual(plan.unclassified, []);

  const kind = (name) => {
    const entry = plan.entries.find((e) => e.area === 'data' && e.name === name);
    assert.ok(entry, `${name} is in the plan (data)`);
    return actionKind(entry.action);
  };
  assert.equal(kind('coding-turn-results'), 'copy', 'the coding turn-result journal is carried');
  assert.equal(kind('hub-jobs'), 'skip', 'the hub long-job store is runtime state, never carried');
  assert.equal(kind('owner-ask-decision-outbox.json'), 'copy', 'pending owner decisions are carried');
  assert.equal(kind('hub-link-events.jsonl.1'), 'skip', 'a rotated log follows its base file');
});

// The atomic writer's portable tmp shape (a hidden `.<base>.tmp-<pid>-<6 hex>` file next to its
// target) is a leftover, while the older `<name>.tmp` form keeps its own `*.tmp` rule.
test('the atomic-write tmp shapes are skipped, and foo.tmp keeps the *.tmp rule', () => {
  const maps = createMaps({ fromHome: '/tmp/owner', toHome: '/tmp/machine' });
  assert.equal(resolveAction(CLASSES, 'data', '.remote-catalog-last-good.json.tmp-1-abcdef', maps), 'skip');
  assert.equal(resolveAction(CLASSES, 'data', 'foo.tmp', maps), 'skip');
});

// (first-match order): resolveAction tries literals first, then patterns in array order, so a new
// pattern placed ahead of an existing one can silently reclassify the names the older pattern owns. This
// pins the order: every declared pattern still resolves its own witness name to its own class.
test('no declared pattern is shadowed by an earlier one (first-match order holds)', () => {
  const maps = createMaps({ fromHome: '/tmp/owner', toHome: '/tmp/machine' });
  for (const pattern of CLASSES.patterns || []) {
    const area = pattern.in || 'home';
    const witness = String(pattern.match).replace(/\*/g, 'x');
    assert.equal(resolveAction(CLASSES, area, witness, maps), pattern.action,
      `pattern ${pattern.match} (${area}) witness ${witness}`);
  }
});

// The hand-placed-file + writer sweep: a second census pass over the top-level
// home/data names a writer can create but nothing classified. Each name below cites the code that
// writes it (the reason row carries the site) and the post-switch reader that decides its class.
//
//   home  IDENTITY.md SOUL.md USER.md TOOLS.md AGENTS.md BOOT.md HEARTBEAT.md -- owner-authored
//         workspace persona files read into the system prompt / boot phase (copy; never dropped)
//   data  action-memory/ (the action-memory store dir), artifacts/ (the coding artifact store),
//         coding-logs/ (per-session coding JSONL the evaluator harvests), dsh-usage/ (per-session
//         usage the CTM ledger ingests), evaluation/ (the private eval catalog) -- copy (read back
//         after the switch, owner data)
//   data  installer-cache/ (a <version>-<sha12> tarball cache) -- skip (regenerated on demand)
//   data  self-restart/ (watchdog state/budget + incident captures) -- copy (a lost budget flaps)
test('the writer-sweep names classify, and a fixture home holding them plans ok', (t) => {
  const maps = createMaps({ fromHome: '/tmp/owner', toHome: '/tmp/machine' });
  for (const name of ['IDENTITY.md', 'SOUL.md', 'USER.md', 'TOOLS.md', 'AGENTS.md', 'BOOT.md', 'HEARTBEAT.md']) {
    assert.equal(resolveAction(CLASSES, 'home', name, maps), 'copy', `home/${name}`);
  }
  for (const [name, expected] of [
    ['action-memory', 'copy'],
    ['artifacts', 'copy'],
    ['coding-logs', 'copy'],
    ['dsh-usage', 'copy'],
    ['evaluation', 'copy'],
    ['installer-cache', 'skip'],
    ['self-restart', 'copy'],
  ]) {
    assert.equal(resolveAction(CLASSES, 'data', name, maps), expected, `data/${name}`);
  }

  const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'migrate-sweep-')));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  assert.equal(path.dirname(base), os.tmpdir(), 'the fixture root is under os.tmpdir()');
  const fromHome = path.join(base, 'example-home');
  const toHome = path.join(base, 'example-target');
  const root = path.join(fromHome, LEGACY.homeDirName);
  const dataDir = path.join(root, 'data');
  const write = (file, content) => {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, content);
  };

  for (const name of ['IDENTITY.md', 'SOUL.md', 'USER.md', 'TOOLS.md', 'AGENTS.md', 'BOOT.md', 'HEARTBEAT.md']) {
    write(path.join(root, name), '# persona\n');
  }
  // The store dir holds its own sqlite db (a plain-copy entry folds the sqlite sidecars in).
  write(path.join(dataDir, 'action-memory', 'action-memory.db'), 'SQLite format 3\u0000store\n');
  write(path.join(dataDir, 'artifacts', 'example.json'), '{}\n');
  write(path.join(dataDir, 'coding-logs', 'example.jsonl'), '{}\n');
  write(path.join(dataDir, 'dsh-usage', 'example.jsonl'), '{}\n');
  write(path.join(dataDir, 'evaluation', 'benchmarks', 'coding-agent.json'), '{}\n');
  write(path.join(dataDir, 'installer-cache', '0.0.0-abcdef012345.tgz'), 'tgz\n');
  write(path.join(dataDir, 'self-restart', 'state.json'), '{}\n');

  const plan = planFiles({ fromHome, toHome, classes: CLASSES, maps, dataDir });
  assert.equal(plan.ok, true, `unclassified: ${JSON.stringify(plan.unclassified)}`);
  assert.deepEqual(plan.unclassified, []);

  const kind = (area, name) => {
    const entry = plan.entries.find((e) => e.area === area && e.name === name);
    assert.ok(entry, `${name} is in the plan (${area})`);
    return actionKind(entry.action);
  };
  assert.equal(kind('home', 'IDENTITY.md'), 'copy', 'the owner persona file is carried');
  assert.equal(kind('home', 'BOOT.md'), 'copy', 'the boot contract file is carried');
  assert.equal(kind('data', 'action-memory'), 'copy', 'the action-memory store is carried');
  assert.equal(kind('data', 'artifacts'), 'copy', 'the coding artifact store is carried');
  assert.equal(kind('data', 'coding-logs'), 'copy', 'the coding-log journal is carried');
  assert.equal(kind('data', 'dsh-usage'), 'copy', 'the dsh usage journal is carried');
  assert.equal(kind('data', 'evaluation'), 'copy', 'the eval catalog is carried');
  assert.equal(kind('data', 'installer-cache'), 'skip', 'the installer tarball cache is regenerated, never carried');
  assert.equal(kind('data', 'self-restart'), 'copy', 'the watchdog state is carried');
});

// The core-db-shrink side files: the data-dir shrink tool
// (packages/ctm/lib/core-db-shrink.js) writes build/rollback copies BESIDE core.db that nothing
// classified -- `core.db.shrink-<ts>` (its default `--out`), `core.db.pre-shrink-<ts>` (the original, kept
// after `--swap`) and `core.db.rolled-back-<ts>` (after `--rollback`). Each now skips by PATTERN, while
// `core.db` keeps its literal `db` class: resolveAction tries the literal table first and none of the
// three globs matches the bare `core.db`. The pre-shrink copy's sidecars keep skipping through the
// existing `*-wal` / `*-shm` rules (already true before this change), and a real-shaped plan is ok.
test('the core-db-shrink side files skip, and core.db stays db', (t) => {
  const maps = createMaps({ fromHome: '/tmp/owner', toHome: '/tmp/machine' });
  for (const [name, expected] of [
    ['core.db', 'db'],
    ['core.db.shrink-1764800000000', 'skip'],
    ['core.db.pre-shrink-1764800000000', 'skip'],
    ['core.db.rolled-back-1764800000000', 'skip'],
    ['core.db.pre-shrink-1764800000000-wal', 'skip'],
    ['core.db.pre-shrink-1764800000000-shm', 'skip'],
  ]) {
    assert.equal(resolveAction(CLASSES, 'data', name, maps), expected, `data/${name}`);
  }

  const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'migrate-shrink-')));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  assert.equal(path.dirname(base), os.tmpdir(), 'the fixture root is under os.tmpdir()');
  const fromHome = path.join(base, 'example-home');
  const toHome = path.join(base, 'example-target');
  const dataDir = path.join(fromHome, LEGACY.homeDirName, 'data');
  const write = (name, content) => {
    fs.mkdirSync(dataDir, { recursive: true });
    fs.writeFileSync(path.join(dataDir, name), content);
  };
  write('core.db', 'SQLite format 3\u0000core\n');
  write('core.db.shrink-1764800000000', 'SQLite format 3\u0000build\n');
  write('core.db.pre-shrink-1764800000000', 'SQLite format 3\u0000original\n');
  write('core.db.rolled-back-1764800000000', 'SQLite format 3\u0000rollback\n');

  const plan = planFiles({ fromHome, toHome, classes: CLASSES, maps, dataDir });
  assert.equal(plan.ok, true, `unclassified: ${JSON.stringify(plan.unclassified)}`);
  assert.deepEqual(plan.unclassified, []);
  const kind = (name) => {
    const entry = plan.entries.find((e) => e.area === 'data' && e.name === name);
    assert.ok(entry, `${name} is in the plan (data)`);
    return actionKind(entry.action);
  };
  assert.equal(kind('core.db'), 'db', 'core.db keeps its database class');
  assert.equal(kind('core.db.shrink-1764800000000'), 'skip', 'the shrink build output is skipped');
  assert.equal(kind('core.db.pre-shrink-1764800000000'), 'skip', 'the pre-shrink copy is skipped');
  assert.equal(kind('core.db.rolled-back-1764800000000'), 'skip', 'the rolled-back copy is skipped');
});

// The matcher change is strictly additive. A glob with NO `**` segment compiles exactly as it did
// before (`*` crosses `/`), and only a glob with a whole `**` segment uses the segment-aware compiler.
test('a glob with no `**` is unchanged, and a `**` glob is segment-aware', () => {
  // The pre-change compiler, kept here as the reference: split on `*`, join with `.*`.
  const main = (glob, name) => new RegExp(`^${String(glob).split('*').map((s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('.*')}$`).test(String(name));
  const witnesses = [
    'data/codex/rollout.log', 'data/codex/sub/rollout.log', 'data/codex/a/b/c.log',
    'data/sessions/slugA/id1/subagents/s.jsonl', 'data/sessions/slugA/x.jsonl', 'slugA/id1/subagents/s.jsonl',
    'a/b/c.jsonl', 'recovery.log.1', 'logs/recovery.log.1', 'foo.tmp', 'core.db.shrink-1', 'x', 'a/b',
  ];
  const declared = [...Object.keys(CLASSES.nested || {}), ...(CLASSES.patterns || []).map((p) => p.match)];
  let plain = 0;
  for (const glob of declared) {
    if (String(glob).split('/').includes('**')) continue;
    plain += 1;
    for (const witness of witnesses) {
      assert.equal(globMatch(glob, witness), main(glob, witness), `no-** glob ${glob} on ${witness} must match as on main`);
    }
  }
  assert.ok(plain > 0, 'there is at least one declared glob without a `**` segment');

  // The nested file tails rely on `*` crossing `/`: a transcript nested under a session slug is claimed.
  assert.equal(globMatch('data/codex/*.log', 'data/codex/sub/rollout.log'), true, '`*` still crosses `/`, as on main');
  assert.equal(globMatch('data/sessions/*/*.jsonl', 'data/sessions/slugA/id1/subagents/s.jsonl'), true);
  assert.equal(globMatch('*.log.*', 'logs/recovery.log.1'), true);

  // `**` is zero or more whole segments, in the middle or at the end.
  assert.equal(globMatch('a/**/b', 'a/b'), true);
  assert.equal(globMatch('a/**/b', 'a/x/y/b'), true);
  assert.equal(globMatch('data/program-lanes/**/.venv', 'data/program-lanes/.venv'), true);
  assert.equal(globMatch('data/program-lanes/**/.venv', 'data/program-lanes/prog-x01/lane-x/sub/.venv'), true);
  assert.equal(globMatch('data/program-lanes/**/.venv', 'data/program-lanes/prog-x01/lane-x/sub/.venvx'), false);
  // A trailing `**` needs at least one segment, so the sync's `migrate/**` names the entries UNDER the
  // directory and never the directory itself.
  assert.equal(globMatch('migrate/**', 'migrate/journal.json'), true);
  assert.equal(globMatch('migrate/**', 'migrate'), false);
  assert.equal(globMatch('**/clean-shutdown.marker', 'clean-shutdown.marker'), true);
  assert.equal(globMatch('**/clean-shutdown.marker', 'home/data/clean-shutdown.marker'), true);
  // Inside a `**` glob, `*` is exactly one segment.
  assert.equal(globMatch('a/**/x/*.jsonl', 'a/b/x/c.jsonl'), true);
  assert.equal(globMatch('a/**/x/*.jsonl', 'a/b/x/c/d.jsonl'), false);
});

// (the study-lane skip): the four re-creatable subtrees under `data/program-lanes` are skipped and
// the copy walk never descends into them, while every other file there stays a copy. The fixture is the
// shape the brief names, with made-up ids only.
test('the study-lane subtrees skip and a plan copies only report.md', (t) => {
  const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'migrate-lanes-')));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  assert.equal(path.dirname(base), os.tmpdir(), 'the fixture root is under os.tmpdir()');
  const fromHome = path.join(base, 'example-home');
  const toHome = path.join(base, 'example-target');
  const root = path.join(fromHome, LEGACY.homeDirName);
  const dataDir = path.join(root, 'data');
  const lanes = path.join(dataDir, 'program-lanes', 'prog-x01', 'lane-x');
  const write = (file, content) => {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, content);
  };
  write(path.join(lanes, 'items', 't1', 'repo_base', 'a.py'), 'a\n');
  write(path.join(lanes, 'run', 'full', 'checkouts', 't2', 'b.py'), 'b\n');
  write(path.join(lanes, 'sub', '.venv', 'lib', 'c.py'), 'c\n');
  write(path.join(lanes, 'node_modules', 'd.js'), 'd\n');
  write(path.join(lanes, 'report.md'), 'report\n');

  const maps = createMaps({ fromHome, toHome });
  const plan = planFiles({ fromHome, toHome, classes: CLASSES, maps, dataDir });
  assert.equal(plan.ok, true, `unclassified: ${JSON.stringify(plan.unclassified)}`);
  assert.deepEqual(plan.unclassified, []);

  // The four subtrees are their own skip entries, and each is excluded from its parent's copy so the
  // walk never descends into it.
  const skipped = [
    'data/program-lanes/prog-x01/lane-x/items/t1/repo_base',
    'data/program-lanes/prog-x01/lane-x/run/full/checkouts',
    'data/program-lanes/prog-x01/lane-x/sub/.venv',
    'data/program-lanes/prog-x01/lane-x/node_modules',
  ];
  const relSrc = (src) => path.relative(root, src).split(path.sep).join('/');
  for (const rel of skipped) {
    const entry = plan.entries.find((e) => relSrc(e.src) === rel);
    assert.ok(entry, `${rel} is in the plan`);
    assert.equal(actionKind(entry.action), 'skip', `${rel} skips`);
    assert.ok(plan.excludes.has(path.resolve(path.join(root, rel))), `${rel} is excluded from the copy walk`);
  }

  // The lane report is NOT excluded: it rides the `data/program-lanes` copy entry.
  assert.equal(plan.excludes.has(path.resolve(path.join(root, 'data/program-lanes/prog-x01/lane-x/report.md'))), false,
    'report.md is carried, not excluded');

  // Applying the plan writes exactly one file under program-lanes: report.md.
  applyFiles(plan, { maps });
  const filesUnder = (dir, out = []) => {
    for (const name of fs.readdirSync(dir)) {
      const p = path.join(dir, name);
      if (fs.lstatSync(p).isDirectory()) filesUnder(p, out);
      else out.push(path.relative(toHome, p).split(path.sep).join('/'));
    }
    return out;
  };
  const carried = filesUnder(toHome);
  assert.equal(carried.length, 1, `exactly one file is carried, got ${JSON.stringify(carried)}`);
  assert.ok(carried[0].endsWith('/data/program-lanes/prog-x01/lane-x/report.md'), carried[0]);
});

// (companion, the regression the matcher change must not cause): the `data/sessions/*/*.jsonl`
// nested glob is matched against each file's path relative to `data/sessions`, and it claimed a
// transcript nested under a session slug on main (`*` crosses `/`). It must still be planned as its own
// `session-meta-jsonl` entry, never silently fall back to the parent's plain copy.
test('the sessions nested glob still transforms a transcript nested under a session slug', (t) => {
  const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'migrate-sessions-glob-')));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  assert.equal(path.dirname(base), os.tmpdir(), 'the fixture root is under os.tmpdir()');
  const fromHome = path.join(base, 'example-home');
  const toHome = path.join(base, 'example-target');
  const root = path.join(fromHome, LEGACY.homeDirName);
  const dataDir = path.join(root, 'data');
  const write = (rel, content) => {
    const file = path.join(root, rel);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, content);
  };
  write('data/sessions/slugA/x.jsonl', '{}\n');
  write('data/sessions/slugA/id1/subagents/s.jsonl', '{}\n');
  write('data/sessions/slugA/id1/notes.txt', 'plain\n');

  const maps = createMaps({ fromHome, toHome });
  const plan = planFiles({ fromHome, toHome, classes: CLASSES, maps, dataDir });
  assert.equal(plan.ok, true, `unclassified: ${JSON.stringify(plan.unclassified)}`);

  const transformed = plan.entries.filter((e) => typeof e.nested === 'string' && e.nested.endsWith('.jsonl'));
  assert.deepEqual(transformed.map((e) => e.nested).sort(), [
    'data/sessions/slugA/id1/subagents/s.jsonl',
    'data/sessions/slugA/x.jsonl',
  ], 'both transcripts are their own nested entries');
  for (const entry of transformed) {
    assert.equal(actionKind(entry.action), 'transform', `${entry.nested} is transformed, not plain-copied`);
  }
  assert.equal(transformed.some((e) => e.nested === 'data/sessions/slugA/id1/notes.txt'), false, 'a non-jsonl is not claimed');
});

test('the runtime and residue kinds are declared, with a reason each', () => {
  const columns = JSON.parse(fs.readFileSync(path.join(MIGRATE_DIR, 'column-classes.json'), 'utf8'));
  const columnReasons = JSON.parse(fs.readFileSync(path.join(MIGRATE_DIR, 'column-classes.reasons.json'), 'utf8'));
  assert.deepEqual(columns.runtimeTables, ['embedding_vec_*', 'embedding_cas_vec_*', 'embedding_cas_mem_vec_*']);
  for (const glob of columns.runtimeTables) {
    assert.ok(columnReasons[`runtimeTables/${glob}`], `runtimeTables/${glob} has no reason`);
  }
  assert.ok(columns.residueTables['memda-brain.db'].coding_checkpoints, 'coding_checkpoints is declared residue');
  assert.ok(columns.residueTables['memda-brain.db'].slack_pull_progress, 'slack_pull_progress is declared residue');
  for (const shadow of ['memories_fts', 'memories_fts_data', 'memories_fts_idx', 'memories_fts_content',
    'memories_fts_docsize', 'memories_fts_config']) {
    assert.ok(columns.residueTables['memda-brain.db'][shadow], `${shadow} is declared residue`);
    assert.ok(columnReasons[`residueTables/memda-brain.db/${shadow}`], `${shadow} has no reason`);
  }
  assert.ok(columns.residueColumns['memda-brain.db']['brain_metadata.updated_at'], 'brain_metadata.updated_at is declared residue');
  assert.ok(columnReasons['residueColumns/memda-brain.db/brain_metadata.updated_at'], 'the residue column has no reason');
});

// The migration-installer crash-loop. `overlays/<layer>/
// feature-defaults.json` was carried VERBATIM, so its feature-flag ids kept the legacy brand
// (`memda_memda_telemetry`). The new build's feature manifest (packages/agent/lib/feature-manifest.js:766-771)
// throws on an overlay key that does not name a declared BOOLEAN flag, so the migrated install
// crash-looped at boot. The switch now translates the whole `overlays` tree (`translate-overlay`, never
// byte-copied): every JSON key moves through the run's own `maps.mapName` (the identity in tools), so
// the migrated overlay names THIS build's own flag ids. This supersedes the earlier per-file
// `config-json` nested entries.
//
// The DOUBLED prefix is the SOURCE's own id scheme, not a transform artifact: the manifest generator's
// id is `<projectKey>_<env-lowercased>` (tools/generate-feature-manifest.js:300 toFeatureId), and the
// legacy env var is MEMDA_TELEMETRY, so the legacy id is `memda_memda_telemetry` -- two `memda` tokens.
// The export renames BOTH the projectKey and the env token to `memda`, so the migrated id is
// `memda_memda_telemetry`.
//
// The manifest is a SIBLING package (the installer publishes standalone), so it is read as TEXT -- never
// required (a require would register features and read the real owner overlay dir). Absent, the exact-id
// assertions below stand alone; present, they are additionally cross-checked against the ids the
// manifest itself declares as boolean flags.
function manifestDeclaredBooleanFlagIds() {
  const repoRoot = path.resolve(__dirname, '..', '..', '..');
  let names;
  try {
    names = fs.readdirSync(repoRoot);
  } catch {
    return null; // expected: a published installer has no sibling product tree
  }
  const ids = new Set();
  // The repo holds more than one product manifest (CTM's and the brand product's); the migrated id may
  // be declared by either, so union them all rather than betting on readdir order.
  for (const name of names.sort()) {
    let text;
    try {
      text = fs.readFileSync(path.join(repoRoot, name, 'lib', 'feature-manifest.js'), 'utf8');
    } catch {
      continue; // expected: this sibling is not a product tree
    }
    // An entry is `{ id: "...", ... defaultOn: <bool> ... }`; an entry with only `tunable`/no
    // `defaultOn` names no boolean flag, exactly the shape the manifest throws over.
    for (const m of text.matchAll(/\{\s*id:\s*"([^"]+)",[^}]*?\bdefaultOn:\s*(?:true|false)/g)) ids.add(m[1]);
  }
  return ids.size ? ids : null;
}

test('the overlay feature-defaults ids migrate to this build\'s flag ids', (t) => {
  // brand.js CURRENT as the oss export leaves it (Memda x5, MEMDA x3, memda x4, position-aligned with
  // LEGACY.spellings) -- the same pair
  // tests/migrate-pinned-defaults.test.js injects. This is the pair where the id actually moves, so the
  // proof is not vacuous.
  const exportCurrent = Object.freeze({
    homeDirName: '.memda',
    spellings: Object.freeze(['Memda', 'Memda', 'Memda', 'Memda', 'Memda', 'MEMDA', 'MEMDA', 'MEMDA', 'memda', 'memda', 'memda', 'memda']),
    brainDbFile: 'memda-brain.db',
    brainIdentityFile: 'memda-brain-identity.json',
    identityPrefix: 'memda-',
  });
  // The legacy overlay's id, spelled with brand.js's own LEGACY tokens so it stays the legacy spelling
  // in both trees: the manifest generator's `<brand>_<env-lowercased>` shape for MEMDA_TELEMETRY. (No
  // brand literal is written here: the oss export renames this file's text, so `memda_memda_telemetry`
  // typed out would itself become `memda_memda_telemetry` after the export and stop matching the
  // LEGACY-derived value -- the same trap tests/migrate-pinned-defaults.test.js documents.)
  const legacyId = `${LEGACY.spellings[11]}_${LEGACY.spellings[11]}_telemetry`;
  const expectedId = `${exportCurrent.spellings[11]}_${exportCurrent.spellings[11]}_telemetry`;
  assert.notEqual(expectedId, legacyId, 'the export pair must move the id, or this proof is vacuous');

  const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'migrate-overlays-')));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  assert.equal(path.dirname(base), os.tmpdir(), 'the fixture root is under os.tmpdir()');
  const fromHome = path.join(base, 'example-home');
  const toHome = path.join(base, 'example-target');
  const root = path.join(fromHome, LEGACY.homeDirName);
  const write = (rel, content) => {
    const file = path.join(root, rel);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, content);
    return file;
  };
  const LAYERS = ['personal', 'company'];
  write(`overlays/${LAYERS[0]}/feature-defaults.json`, `{\n  "_comment": "owner overlay",\n  "${legacyId}": true\n}\n`);
  write(`overlays/${LAYERS[1]}/feature-defaults.json`, `{\n  "${legacyId}": false\n}\n`);
  // A sibling in the same layer is NOT named by the manifest: it must ride the directory copy (proving
  // the nested entries exclude only their own file, never the whole layer).
  write(`overlays/${LAYERS[0]}/keep.json`, '{\n  "note": "carried verbatim"\n}\n');

  const maps = createMaps({ fromHome, toHome });
  const plan = planFiles({ fromHome, toHome, classes: CLASSES, maps, dataDir: path.join(root, 'data') });
  assert.equal(plan.ok, true, `unclassified: ${JSON.stringify(plan.unclassified)}`);

  // The whole `overlays` tree is ONE plan entry, action `translate-overlay` -- its layer files
  // are translated (real dirs, JSON keys through the run map), never byte-copied and never carried as a
  // nested `config-json` transform. It supersedes the earlier per-layer `config-json` nested entries.
  const overlayEntry = plan.entries.find((e) => e.area === 'home' && e.name === 'overlays');
  assert.ok(overlayEntry, 'overlays is a home plan entry');
  assert.equal(actionKind(overlayEntry.action), 'translate-overlay', 'the overlays entry is translated');

  // The migration itself: the SAME rule the file step runs (`translateOverlayJson`), with the export
  // maps. The result names the NEW build's flag id, not the legacy one.
  const exportMaps = createMaps({ legacy: LEGACY, current: exportCurrent, fromHome, toHome });
  const translate = (rel, m) => JSON.parse(translateOverlayJson(fs.readFileSync(path.join(root, rel), 'utf8'), m).text);
  const personal = translate(`overlays/${LAYERS[0]}/feature-defaults.json`, exportMaps);
  assert.deepEqual(Object.keys(personal), ['_comment', expectedId], 'the personal overlay key migrates, in place, the comment stays');
  assert.equal(personal[expectedId], true, 'the boolean value rides unchanged');
  assert.equal(personal._comment, 'owner overlay', 'prose is never rewritten');
  const company = translate(`overlays/${LAYERS[1]}/feature-defaults.json`, exportMaps);
  assert.deepEqual(Object.keys(company), [expectedId], 'the company overlay key migrates');
  assert.equal(company[expectedId], false);

  // The identity pair (tools) leaves the id alone: the map must not invent a rename where the brand pair
  // is the identity.
  const identityMaps = createMaps({ legacy: LEGACY, current: LEGACY, fromHome, toHome });
  const tools = translate(`overlays/${LAYERS[0]}/feature-defaults.json`, identityMaps);
  assert.deepEqual(Object.keys(tools), ['_comment', legacyId], 'the identity pair keeps the legacy id verbatim');
  assert.equal(tools[legacyId], true);

  // Cross-check against the manifest itself: under the run's OWN brand pair (brand.js CURRENT -- the
  // identity in tools, memda after the export) the migrated key is exactly an id the manifest declares
  // as a BOOLEAN flag, which is the one property its overlay loop requires.
  const realMaps = createMaps({ legacy: LEGACY, current: CURRENT, fromHome, toHome });
  const migrated = translate(`overlays/${LAYERS[0]}/feature-defaults.json`, realMaps);
  const migratedId = Object.keys(migrated).find((key) => key !== '_comment');
  assert.equal(migratedId, realMaps.mapName(legacyId), 'the migrated id is mapName(legacy id)');
  const manifestIds = manifestDeclaredBooleanFlagIds();
  if (manifestIds) {
    assert.ok(manifestIds.has(migratedId),
      `${migratedId} must name a declared boolean flag in the product tree's feature manifest`);
  } else {
    t.diagnostic('feature manifest not found beside the installer; the exact-id assertions above are the proof');
  }
});

// R12b (the overlay-SYMLINK half of the same incident). The profile applier symlinks
// `<config dir>/overlays/<layer>` at the profile's own overlay directory (packages/shared/overlays.js), so in
// a linked layout the legacy home's `overlays/personal` is a LINK outside the source tree. Carried as a
// link, the legacy home and the new home shared ONE feature-defaults.json, and the write-through renamed
// the id IN PLACE, crash-looping whichever build did not declare it (the legacy one after a rollback).
// home.overlays is now `translate-overlay`: the layer is READ THROUGH the link and written as PRIVATE
// real files/directories (a symlink under the overlays tree, whether the LAYER DIRECTORY or a FILE inside
// it, becomes a real node), the link's destination is only READ, and every JSON key is moved through the
// run's map in the TARGET copy only. This supersedes the earlier `materializeLinks` copy.
function hashFile(file) {
  return crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
}

test('R12b: a symlinked overlay layer and a symlinked layer file are materialised privately, and the shared files are never written', (t) => {
  // The export brand pair: the id moves `memda_memda_telemetry` -> `memda_memda_telemetry`,
  // so a materialised-but-untransformed copy would be caught.
  const exportCurrent = Object.freeze({
    homeDirName: '.memda',
    spellings: Object.freeze(['Memda', 'Memda', 'Memda', 'Memda', 'Memda', 'MEMDA', 'MEMDA', 'MEMDA', 'memda', 'memda', 'memda', 'memda']),
    brainDbFile: 'memda-brain.db',
    brainIdentityFile: 'memda-brain-identity.json',
    identityPrefix: 'memda-',
  });
  const legacyId = `${LEGACY.spellings[11]}_${LEGACY.spellings[11]}_telemetry`;
  const expectedId = `${exportCurrent.spellings[11]}_${exportCurrent.spellings[11]}_telemetry`;
  assert.notEqual(expectedId, legacyId, 'the export pair must move the id, or this proof is vacuous');

  const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'migrate-overlays-link-')));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  assert.equal(path.dirname(base), os.tmpdir(), 'the fixture root is under os.tmpdir()');
  const fromHome = path.join(base, 'example-home');
  const toHome = path.join(base, 'example-target');
  const root = path.join(fromHome, LEGACY.homeDirName);

  // The shared private checkout the layer directory links into (OUTSIDE the home), readable.
  const shared = path.join(base, 'profile-checkout', 'personal');
  fs.mkdirSync(path.join(shared, 'nested'), { recursive: true });
  const sharedDefaults = path.join(shared, 'feature-defaults.json');
  fs.writeFileSync(sharedDefaults, `{\n  "_comment": "owner overlay",\n  "${legacyId}": true\n}\n`);
  const sharedKeep = path.join(shared, 'keep.json');
  fs.writeFileSync(sharedKeep, '{\n  "note": "carried verbatim"\n}\n');
  fs.writeFileSync(path.join(shared, 'nested', 'deep.txt'), 'deep bytes\n');
  const beforeDefaults = hashFile(sharedDefaults);
  const beforeKeep = hashFile(sharedKeep);

  // A symlinked FILE inside a layer directory that is itself a REAL directory (`company/loose.json`).
  const sharedLoose = path.join(base, 'profile-checkout', 'loose.json');
  fs.writeFileSync(sharedLoose, '{\n  "loose": true\n}\n');
  const beforeLoose = hashFile(sharedLoose);

  // overlays/personal is a symlink to the shared dir; overlays/company is a real dir holding a symlink.
  fs.mkdirSync(path.join(root, 'overlays', 'company'), { recursive: true });
  fs.symlinkSync(shared, path.join(root, 'overlays', 'personal'));
  fs.symlinkSync(sharedLoose, path.join(root, 'overlays', 'company', 'loose.json'));

  const maps = createMaps({ legacy: LEGACY, current: exportCurrent, fromHome, toHome });
  const plan = planFiles({ fromHome, toHome, classes: CLASSES, maps, dataDir: path.join(root, 'data') });
  assert.equal(plan.ok, true, `unclassified: ${JSON.stringify(plan.unclassified)}`);
  // The manifest action is `translate-overlay`, so the plan translates the layer (real files,
  // mapped keys) rather than byte-copying it.
  assert.equal(actionKind(CLASSES.home.overlays), 'translate-overlay', 'home.overlays is translated');

  const stats = applyFiles(plan, { maps });
  assert.deepEqual(accountFiles(plan, stats).unaccounted, 0, 'no source file is unaccounted');
  assert.deepEqual(stats.vanished, { count: 0, sample: [] }, 'nothing vanished');

  const dstRoot = path.join(toHome, exportCurrent.homeDirName);
  const dstLayer = path.join(dstRoot, 'overlays', 'personal');
  const layerStat = fs.lstatSync(dstLayer);
  assert.equal(layerStat.isSymbolicLink(), false, 'the target layer is not a link');
  assert.equal(layerStat.isDirectory(), true, 'the target layer is a real directory');

  // The materialised feature-defaults.json went through config-json: the TARGET names the current id.
  const migrated = JSON.parse(fs.readFileSync(path.join(dstLayer, 'feature-defaults.json'), 'utf8'));
  assert.deepEqual(Object.keys(migrated), ['_comment', expectedId], 'the materialised file holds the current-brand id, prose untouched');
  assert.equal(migrated[expectedId], true, 'the boolean value rides unchanged');
  // Every other file under the link is materialised as a real file too.
  assert.equal(fs.lstatSync(path.join(dstLayer, 'keep.json')).isFile(), true, 'the layer sibling is a real file');
  assert.equal(fs.readFileSync(path.join(dstLayer, 'nested', 'deep.txt'), 'utf8'), 'deep bytes\n', 'a nested file is materialised');
  // The symlinked layer file is a real file, holding the transformed bytes.
  const dstLoose = path.join(dstRoot, 'overlays', 'company', 'loose.json');
  assert.equal(fs.lstatSync(dstLoose).isSymbolicLink(), false, 'the symlinked layer file is materialised');
  assert.equal(fs.readFileSync(dstLoose, 'utf8'), '{\n  "loose": true\n}\n', 'its bytes are carried');

  // The legacy side is untouched: the source links still exist, and every shared file's bytes are unchanged.
  assert.equal(fs.lstatSync(path.join(root, 'overlays', 'personal')).isSymbolicLink(), true, 'the source layer link still exists');
  assert.equal(fs.lstatSync(path.join(root, 'overlays', 'company', 'loose.json')).isSymbolicLink(), true, 'the source layer file link still exists');
  assert.equal(hashFile(sharedDefaults), beforeDefaults, 'the shared feature-defaults.json is never written');
  assert.equal(hashFile(sharedKeep), beforeKeep, 'the shared sibling is never written');
  assert.equal(hashFile(sharedLoose), beforeLoose, 'the shared layer file is never written');
});

// R12c: a link under the overlays tree that points back to an ancestor must TERMINATE (no infinite
// recursion), and a dangling link is skipped and counted, never a crash. The visited set is a
// `${dev}:${ino}` set taken from `statSync` (so the link PATH is only ever stat'ed, never realpath'ed).
test('R12c: an overlay link cycle terminates, and a dangling overlay link is skipped and counted', (t) => {
  const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'migrate-overlays-cycle-')));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  assert.equal(path.dirname(base), os.tmpdir(), 'the fixture root is under os.tmpdir()');
  const fromHome = path.join(base, 'example-home');
  const toHome = path.join(base, 'example-target');
  const root = path.join(fromHome, LEGACY.homeDirName);

  const shared = path.join(base, 'profile-checkout', 'personal');
  fs.mkdirSync(shared, { recursive: true });
  fs.writeFileSync(path.join(shared, 'feature-defaults.json'), '{\n  "example_flag": true\n}\n');
  fs.symlinkSync(shared, path.join(shared, 'loop')); // a link back to its own ancestor
  fs.symlinkSync('.', path.join(shared, 'dot'));     // a relative self-cycle

  fs.mkdirSync(path.join(root, 'overlays', 'company'), { recursive: true });
  fs.symlinkSync(shared, path.join(root, 'overlays', 'personal'));
  // A dangling overlay link: its destination does not exist, so it is skipped and counted.
  fs.symlinkSync(path.join(base, 'does-not-exist.json'), path.join(root, 'overlays', 'company', 'dangling.json'));

  const maps = createMaps({ fromHome, toHome });
  const plan = planFiles({ fromHome, toHome, classes: CLASSES, maps, dataDir: path.join(root, 'data') });
  assert.equal(plan.ok, true, `unclassified: ${JSON.stringify(plan.unclassified)}`);
  let stats;
  // The run must terminate and not throw: an ancestor cycle would recurse forever without the guard.
  stats = applyFiles(plan, { maps });

  const dstRoot = path.join(toHome, CURRENT.homeDirName);
  assert.equal(fs.lstatSync(path.join(dstRoot, 'overlays', 'personal')).isDirectory(), true, 'the layer is a real directory');
  assert.equal(fs.existsSync(path.join(dstRoot, 'overlays', 'personal', 'loop')), false, 'the ancestor cycle is not followed');
  assert.equal(fs.existsSync(path.join(dstRoot, 'overlays', 'personal', 'dot')), false, 'the relative self-cycle is not followed');
  assert.equal(fs.existsSync(path.join(dstRoot, 'overlays', 'company', 'dangling.json')), false, 'the dangling link writes nothing');
  assert.equal(stats.vanished.count, 1, 'the one dangling link is counted as vanished');
  assert.deepEqual(stats.vanished.sample, ['overlays/company/dangling.json'], 'counts and relative names only');
});
