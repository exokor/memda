'use strict';

// the landing runner (and every child it starts) runs with a data home under os.tmpdir(),
// never the owner's live one.
//
// the gate and verifier children of a `land` process must not inherit the owner's live data home
// through the landing env builders — a verifier run writing fixture backups into the live `backups/`
// folder and pruning there. These cases pin the fix at both ends:
//
//   the REAL runner child (`node bin/land.js run --once`) gates a job with a probe gate that
//         dumps its own env and writes a CANARY through the production data-dir reader. Neither the
//         dump nor the canary may name any live directory the test started the run with.
//   pinDataHome: every packages/shared/primary-state-env.js#PRIMARY_STATE_ENV key is pinned under scratch
//         or deleted, so a key added to that list later fails this case until the pin handles it.
//   `fleet-sync` is the one verb that keeps the owner's own data dir; every other verb pins.
//   a new scratch prunes ONLY same-namespace, provably-dead, day-old dirs (bounded, via the
//         nsId/now/kill seams); a live owner, another pid namespace and a legacy name are kept.
//   a `land` spawned by a pinned `land` re-pins, not re-derives: `liveEnv()` still names the
//         ORIGINAL live home (the record travels in `<scratch>/.live-home.json`), and the child's own
//         env carries no live value.
//   Fix A: the ONE consumer allowed to talk about the live CTM -- the restart scheduling
//         `land sync` reaches through lib/fleet-update.js -- is handed the original CTM_DATA_DIR, and
//         the helper process it launches is started with that env, never with the scratch pin.
//
// Scratch repositories only (tests/helpers/landing-world.js): no live repo, no live landing state, no
// CTM. The fake "live" directories are the test's own tmp dirs -- the run's job is to prove the pin
// never points at them, and every assertion below is on a path this file created and removes.

const { test, describe, afterEach, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { createWorldRegistry } = require('../tests/helpers/landing-world');
const pin = require('../lib/landing/data-home-pin');
const fleetUpdate = require('../lib/fleet-update');
const { PRIMARY_STATE_ENV } = require('@memda/shared/primary-state-env');
const { binDirName, BIN_PROBE_SCRIPT } = require('@memda/shared/repo-root');

const {
  CTM_ROOT, mkTmp, mkWorld, seedJob, branchWith, landSync, killChildren, cleanup, waitTerminal,
} = createWorldRegistry();

// The shield the pin preloads: the module's own resolved default, never a path this file spells out.
const SHIELD_PATH = pin.DEFAULT_SHIELD_PATH;
const SCRATCH_DIRNAME = 'ctm-land-data-home';
// The production data-dir reader the canary goes through -- the same module (same relative path) every
// CTM process in this checkout resolves, so the canary measures the REAL reader, not a re-implementation.
const DATA_DIR_MODULE = path.join(CTM_ROOT, 'lib', 'data-dir.js');

afterEach(async () => {
  await killChildren();
});

after(async () => {
  await cleanup();
});

/** A single-quoted POSIX word for a `/bin/sh -c` gate command (paths here are tmp paths). */
function shq(value) {
  return `'${String(value).replace(/'/g, `'\\''`)}'`;
}

function readJsonl(file) {
  let raw = '';
  try {
    raw = fs.readFileSync(file, 'utf8');
  } catch (error) {
    /* expected: the probe has not run yet (or the gate never started) -- callers assert on [] */
    return [];
  }
  return raw.split('\n').filter(Boolean).map((line) => JSON.parse(line));
}

/**
 * A gate whose only job is to report what it was given: it appends `JSON.stringify(process.env)` to
 * `$LAND_PIN_PROBE_OUT` and then writes a CANARY through the production data-dir reader.
 *
 * The canary REFUSES to write outside `$LAND_PIN_PROBE_ALLOW_ROOT` (the test's tmp tree) and exits
 * non-zero instead: a case that ever resolved a live data dir would fail loudly here rather than write
 * into the owner's home. That refusal is a test-fixture guard, never a production fallback.
 */
const PROBE_SOURCE = `'use strict';
const fs = require('node:fs');
const path = require('node:path');
const out = process.env.LAND_PIN_PROBE_OUT;
const canaryOut = process.env.LAND_PIN_PROBE_CANARY;
const allowRoot = process.env.LAND_PIN_PROBE_ALLOW_ROOT;
fs.appendFileSync(out, JSON.stringify(process.env) + '\\n');
const dataDir = require(${JSON.stringify(DATA_DIR_MODULE)}).getDataDir();
const allowed = path.resolve(dataDir).startsWith(path.resolve(allowRoot) + path.sep);
let wrote = false;
if (allowed) {
  fs.mkdirSync(dataDir, { recursive: true });
  fs.writeFileSync(path.join(dataDir, 'canary.txt'), 'canary\\n');
  wrote = true;
}
// The preload is not just a string in NODE_OPTIONS: the shield marks fs when it has wrapped it
// (packages/shared/live-data-shield.cjs#SHIELD_FLAG).
const shieldLoaded = Boolean(fs[Symbol.for('memda.liveDataShield')]);
fs.appendFileSync(canaryOut, JSON.stringify({ dataDir, allowed, wrote, shieldLoaded, pid: process.pid }) + '\\n');
process.exit(wrote ? 0 : 3);
`;


// ── seams ─────────────────────────────────────────────────────────────────────────────────
//
// The restart the case drives is the REAL one (`lib/landing/sync.js` -> `lib/fleet-update.js`), with
// three things the test owns: the probe, the launcher, and nothing else. No process is started: the
// launcher is a recorder, so a case that got this wrong would spawn a helper that restarts a box.

/** Invented shas (`git rev-parse` shape, no id from any real session or job). */
const SHA_FROM = 'a1'.repeat(20);
const SHA_TO = 'b2'.repeat(20);

/** Records what the detached fleet-apply launcher was told, without starting a process. */
function makeLauncher() {
  const execCalls = [];
  const spawnCalls = [];
  return {
    execCalls,
    spawnCalls,
    execFileImpl: (cmd, argv, opts, cb) => { execCalls.push({ cmd, argv, opts }); cb(null); return { unref() {} }; },
    spawnImpl: (...args) => { spawnCalls.push(args); return { pid: 4711, unref() {} }; },
  };
}

/**
 * The MAIN worktree of the repository that ships lib/fleet-update.js: the only repo the restart
 * scheduler will schedule for. A `git archive` extract (the OSS export gate) has no `.git` at all,
 * so the same case runs against a SIMULATED main checkout -- a tmp dir whose `.git` is a directory
 * and whose `<bin>/<probe>` exists -- instead of refusing to run. The bin directory's NAME comes from
 * the tree's own resolver (never a literal), so the fixture lays out what `lib/fleet-update.js`'s own
 * `binScript()` probe looks for, in whichever layout this checkout is.
 */
async function mainWorktreeForRestart() {
  const real = await fleetUpdate.mainWorktreeOf(path.join(CTM_ROOT, '..'));
  if (real) return real;
  const dir = mkTmp('landing-pin-main-');
  const binDir = path.join(dir, binDirName(__dirname));
  fs.mkdirSync(path.join(dir, '.git'));
  fs.mkdirSync(binDir, { recursive: true });
  fs.writeFileSync(path.join(binDir, BIN_PROBE_SCRIPT), '');
  return dir;
}

describe('the landing runner pins every child data home to scratch', () => {
  test('`land run --once` gates with a scratch data home and its canary never touches the live dirs', async () => {
    // The "live" home this run is started with: four directories the owner-marker world would call live.
    const liveRoot = mkTmp('landing-pin-live-');
    const fakeLive = {
      CTM_DATA_DIR: path.join(liveRoot, 'ctm-data'),
      MEMDA_DATA_DIR: path.join(liveRoot, 'memda-data'),
      CTM_BACKUP_DIR: path.join(liveRoot, 'ctm-backups'),
      MEMDA_BACKUP_DIR: path.join(liveRoot, 'memda-backups'),
    };
    for (const dir of Object.values(fakeLive)) fs.mkdirSync(dir, { recursive: true });

    const probeDir = mkTmp('landing-pin-probe-');
    const probeScript = path.join(probeDir, 'gate-probe.js');
    fs.writeFileSync(probeScript, PROBE_SOURCE);
    const world = mkWorld({ gateRun: `${shq(process.execPath)} ${shq(probeScript)}` });
    const job = seedJob(world, { branch: 'feat-pin', tip: branchWith(world.repo, 'feat-pin', 'pin.txt', 'pin\n') });

    const envFile = path.join(world.sentinelDir, 'gate-env.jsonl');
    const canaryFile = path.join(world.sentinelDir, 'gate-canary.jsonl');
    const run = landSync(world, world.repo, ['run', '--once'], {
      ...fakeLive,
      CTM_INSTANCE_ID: 'fake-instance',
      LAND_PIN_PROBE_OUT: envFile,
      LAND_PIN_PROBE_CANARY: canaryFile,
      LAND_PIN_PROBE_ALLOW_ROOT: os.tmpdir(),
    });
    assert.equal(run.status, 0, `land run --once exited ${run.status}: ${run.stderr}`);

    const landed = await waitTerminal(world, job.id);
    assert.equal(landed.state, 'landed', `the probe gate PASSed and the job landed: ${JSON.stringify(landed)}`);

    const dumps = readJsonl(envFile);
    assert.ok(dumps.length > 0, 'the gate ran and dumped its environment');
    const gateEnv = dumps[dumps.length - 1];

    // No key -- not one -- still names a directory this run was started with as "live".
    for (const [key, value] of Object.entries(gateEnv)) {
      if (typeof value !== 'string') continue;
      for (const [liveKey, liveDir] of Object.entries(fakeLive)) {
        assert.ok(!value.includes(liveDir), `${key}=${value} still points into the live dir ${liveKey} (${liveDir})`);
      }
    }
    assert.equal('CTM_INSTANCE_ID' in gateEnv, false, 'the primary instance id does not reach a gate child');

    // Every data-home key the runner's children can read is under the scratch root.
    const scratch = path.dirname(gateEnv.CTM_DATA_DIR);
    assert.equal(path.basename(path.dirname(scratch)), SCRATCH_DIRNAME, `scratch lives under ${SCRATCH_DIRNAME}`);
    assert.equal(gateEnv.MEMDA_DATA_DIR, path.join(scratch, 'memda-data'));
    assert.equal(gateEnv.CTM_BACKUP_DIR, path.join(scratch, 'ctm-backups'));
    assert.equal(gateEnv.MEMDA_BACKUP_DIR, path.join(scratch, 'memda-backups'));
    assert.equal(gateEnv.CTM_TEST_CHILD_DATA_DIR, path.join(scratch, 'ctm-data'));
    assert.equal(gateEnv.CTM_MAIN_DB_REQUEST_VIOLATIONS_FILE, path.join(scratch, 'ctm-data', 'db-census-violations.json'));
    assert.ok(
      String(gateEnv.NODE_OPTIONS).includes(`--require=${SHIELD_PATH}`),
      `the gate child carries the live-data shield preload: ${gateEnv.NODE_OPTIONS}`,
    );

    // The canary went through the production reader and landed in the scratch CTM data dir.
    const canaries = readJsonl(canaryFile);
    assert.ok(canaries.length > 0, 'the probe wrote its canary record');
    const canary = canaries[canaries.length - 1];
    assert.equal(canary.allowed, true, `the canary resolved a path inside the test tmp tree: ${JSON.stringify(canary)}`);
    assert.equal(canary.wrote, true, `the canary wrote: ${JSON.stringify(canary)}`);
    assert.equal(canary.dataDir, gateEnv.CTM_DATA_DIR, 'the production reader resolved the pinned CTM data dir');
    assert.ok(
      fs.existsSync(path.join(gateEnv.CTM_DATA_DIR, 'canary.txt')),
      `canary.txt exists under the scratch CTM data dir ${gateEnv.CTM_DATA_DIR}`,
    );
    assert.equal(canary.shieldLoaded, true, 'the shield preload really wrapped fs in the gate child');

    // And the "live" directories are exactly as empty as the test left them.
    for (const [liveKey, liveDir] of Object.entries(fakeLive)) {
      assert.deepEqual(fs.readdirSync(liveDir), [], `the live dir ${liveKey} (${liveDir}) is still empty`);
    }
  });

  test('pinDataHome pins every PRIMARY_STATE_ENV key, deletes the rest, and never mutates its input', () => {
    const tmp = mkTmp('landing-pin-unit-');
    const scratch = path.join(tmp, SCRATCH_DIRNAME, 'unit-scratch');
    const env = {
      CTM_DATA_DIR: '/live/ctm-data',
      MEMDA_DATA_DIR: '/live/memda-data',
      CTM_BACKUP_DIR: '/live/ctm-backups',
      MEMDA_BACKUP_DIR: '/live/memda-backups',
      CTM_PRIMARY_DATA_DIR: '/live/primary',
      CTM_PRODUCTION_DATA_DIR: '/live/production',
      MEMDA_PRIMARY_DATA_DIR: '/live/memda-primary',
      CTM_INSTANCE_ID: 'live-instance',
      UNRELATED: 'kept',
    };
    const before = JSON.stringify(env);
    const pinned = pin.pinDataHome(env, scratch, { shieldPath: SHIELD_PATH });

    assert.equal(JSON.stringify(env), before, 'the input env object is never mutated');
    for (const key of PRIMARY_STATE_ENV) {
      const isDirKey = Object.prototype.hasOwnProperty.call(pin.DATA_HOME_DIR_KEYS, key);
      const isDeleteKey = pin.DATA_HOME_DELETE_KEYS.includes(key);
      assert.ok(isDirKey || isDeleteKey, `${key} is neither pinned nor deleted -- the pin must handle the whole family`);
      if (isDeleteKey) {
        assert.equal(key in pinned, false, `${key} names a live location and must not survive the pin`);
      } else {
        assert.ok(
          String(pinned[key]).startsWith(`${scratch}${path.sep}`),
          `${key} is pinned under the scratch dir, got ${pinned[key]}`,
        );
      }
    }
    assert.equal(pinned.UNRELATED, 'kept', 'unrelated keys pass through untouched');
    assert.equal(pinned.CTM_DATA_DIR, path.join(scratch, 'ctm-data'));
    assert.equal(pinned.CTM_MAIN_DB_REQUEST_VIOLATIONS_FILE, path.join(scratch, 'ctm-data', 'db-census-violations.json'));

    // The shield preload is added once, and re-pinning does not stack a second copy.
    assert.ok(String(pinned.NODE_OPTIONS).includes(`--require=${SHIELD_PATH}`), 'the shield is on NODE_OPTIONS');
    const twice = pin.pinDataHome(pinned, scratch, { shieldPath: SHIELD_PATH });
    const count = String(twice.NODE_OPTIONS).split(/\s+/).filter((token) => token === `--require=${SHIELD_PATH}`).length;
    assert.equal(count, 1, `the shield --require appears exactly once: ${twice.NODE_OPTIONS}`);

    // A missing shield file changes NODE_OPTIONS in no way at all.
    const missing = path.join(tmp, 'no-such-shield.cjs');
    const kept = pin.pinDataHome({ NODE_OPTIONS: '--max-old-space-size=2048' }, scratch, { shieldPath: missing });
    assert.equal(kept.NODE_OPTIONS, '--max-old-space-size=2048');
    const absent = pin.pinDataHome({}, scratch, { shieldPath: missing });
    assert.equal('NODE_OPTIONS' in absent, false, 'an unset NODE_OPTIONS stays unset');

    // The four scratch directories exist after the pin (mkdir -p).
    for (const sub of pin.SCRATCH_SUBDIRS) assert.ok(fs.statSync(path.join(scratch, sub)).isDirectory(), `${sub} exists`);
  });

  test('the fleet walk is left alone; every other verb is pinned', () => {
    const tmp = mkTmp('landing-pin-verb-');
    // Both spellings of the one command whose own data-dir read is legitimate: `land sync --fleet`
    // (what the fleet-sync skill runs, and what bin/land.js routes to cmdFleetSync) and the alias.
    for (const argv of [['node', 'land.js', 'fleet-sync'], ['node', 'land.js', 'sync', '--fleet', '--json']]) {
      const fleetEnv = { CTM_DATA_DIR: '/live/ctm-data', CTM_INSTANCE_ID: 'live-instance' };
      const fleetBefore = JSON.stringify(fleetEnv);
      assert.equal(
        pin.pinProcess(argv, { env: fleetEnv, tmpdir: tmp, pid: process.pid }),
        null,
        `${argv.slice(2).join(' ')} reads the owner data dir on purpose: the pin declines`,
      );
      assert.equal(JSON.stringify(fleetEnv), fleetBefore, 'and changes nothing at all');
    }
    // The flag is what makes it the fleet walk -- a plain `sync` is pinned like any other verb.
    assert.equal(pin.isFleetSyncVerb(['node', 'land.js', 'sync', '--json']), false, 'sync alone is not the fleet walk');

    for (const argv of [['node', 'land.js', 'run', '--once'], ['node', 'land.js', 'status'], ['node', 'land.js', 'sync'], ['node', 'land.js']]) {
      const env = { CTM_DATA_DIR: '/live/ctm-data', CTM_INSTANCE_ID: 'live-instance' };
      const result = pin.pinProcess(argv, { env, tmpdir: tmp, pid: process.pid });
      assert.ok(result && typeof result.scratch === 'string', `${argv.slice(2).join(' ') || '(no verb)'} pins`);
      assert.equal(path.basename(path.dirname(result.scratch)), SCRATCH_DIRNAME);
      assert.equal(env.CTM_DATA_DIR, path.join(result.scratch, 'ctm-data'));
      assert.equal('CTM_INSTANCE_ID' in env, false);
      assert.ok(fs.existsSync(result.scratch), 'the scratch dir really exists');
    }
  });

  test('a new scratch prunes only same-namespace, provably-dead, day-old dirs', () => {
    const tmp = mkTmp('landing-pin-prune-');
    const root = path.join(tmp, SCRATCH_DIRNAME);
    // An INVENTED pid namespace, never this host's: on a box whose tmpdir is shared with real `land`
    // processes, a case that used the real inode could reap a running runner's scratch.
    const NS = '4026531999';
    const OTHER_NS = '4026532000';
    const HOUR = 60 * 60 * 1000;
    const NOW = Date.now();
    const DEAD = 4194303;
    // The nsId/now/kill seams: everything but THIS process is provably gone (ESRCH), the clock stands
    // still, and "our" namespace is the invented one.
    const kill = (pid) => {
      if (pid !== process.pid) throw Object.assign(new Error(`kill ESRCH ${pid}`), { code: 'ESRCH' });
    };
    const seeded = (name, ageMs) => {
      const dir = path.join(root, name);
      fs.mkdirSync(dir, { recursive: true });
      const seconds = (NOW - ageMs) / 1000;
      fs.utimesSync(dir, seconds, seconds);
      return dir;
    };

    assert.equal(pin.MIN_PRUNE_AGE_MS, 24 * HOUR, 'the age window is a day');
    assert.equal(pin.nsIdOf({ nsId: NS }), NS, 'the nsId seam is what the prune compares against');
    assert.equal(pin.nsIdOf({ nsId: 7 }), '7');
    assert.match(pin.nsIdOf({}), /^\d+$/, 'a real pid-namespace read is digits');

    const stale = seeded(`${DEAD}-${NS}-aaaaaa`, 25 * HOUR);
    const young = seeded(`${DEAD}-${NS}-bbbbbb`, 1 * HOUR);
    const alive = seeded(`${process.pid}-${NS}-cccccc`, 25 * HOUR);
    const foreign = seeded(`${DEAD}-${OTHER_NS}-dddddd`, 25 * HOUR);
    const legacy = seeded(`${DEAD}-abc123`, 25 * HOUR);
    const unparseable = seeded('not-a-pid', 25 * HOUR);

    const options = { tmpdir: tmp, pid: process.pid, nsId: NS, now: NOW, kill };
    const scratch = pin.newScratch(options);
    assert.ok(fs.existsSync(scratch), 'the new scratch dir exists');
    assert.equal(path.basename(path.dirname(scratch)), SCRATCH_DIRNAME);
    assert.ok(
      path.basename(scratch).startsWith(`${process.pid}-${NS}-`),
      `a scratch dir names its pid AND its namespace: ${path.basename(scratch)}`,
    );
    assert.equal(fs.existsSync(stale), false, 'same namespace, provably gone, a day old: reaped');
    assert.equal(fs.existsSync(young), true, 'younger than the window: kept -- a detached descendant outlives its `land`');
    assert.equal(fs.existsSync(alive), true, "a live owner's dir is never a candidate");
    assert.equal(fs.existsSync(foreign), true, 'another pid namespace answers for its own pids: never ours to reap');
    assert.equal(fs.existsSync(legacy), true, 'a legacy `<pid>-XXXXXX` name is never parsed as ours');
    assert.equal(fs.existsSync(unparseable), true, 'and neither is anything else');

    // Bounded: one call reaps at most MAX_PRUNE_PER_CALL dirs, and the next start takes the rest.
    const boundTmp = mkTmp('landing-pin-bound-');
    const boundRoot = path.join(boundTmp, SCRATCH_DIRNAME);
    const bound = [];
    for (let index = 0; index < 70; index += 1) {
      const dir = path.join(boundRoot, `${DEAD}-${NS}-batch${index}`);
      fs.mkdirSync(dir, { recursive: true });
      const seconds = (NOW - 25 * HOUR) / 1000;
      fs.utimesSync(dir, seconds, seconds);
      bound.push(dir);
    }
    const boundOptions = { tmpdir: boundTmp, pid: process.pid, nsId: NS, now: NOW, kill };
    pin.newScratch(boundOptions);
    const remaining = bound.filter((dir) => fs.existsSync(dir));
    assert.equal(bound.length - remaining.length, 64, 'exactly the per-call bound was reaped');
    pin.newScratch(boundOptions);
    assert.deepEqual(bound.filter((dir) => fs.existsSync(dir)), [], 'the next call reaps the rest');
  });

  test('a nested `land` restores the ORIGINAL live home, never its parent scratch', () => {
    const tmp = mkTmp('landing-pin-nested-');
    const live = {
      CTM_DATA_DIR: path.join(tmp, 'live', 'ctm-data'),
      MEMDA_DATA_DIR: path.join(tmp, 'live', 'memda-data'),
      CTM_INSTANCE_ID: 'live-instance',
      NODE_OPTIONS: '--max-old-space-size=2048',
    };
    const outer = { ...live };
    const first = pin.pinProcess(['node', 'land.js', 'run', '--once'], { env: outer, tmpdir: tmp, pid: process.pid });
    assert.ok(first && typeof first.scratch === 'string', 'the first `land` pins');
    assert.equal(outer.CTM_DATA_DIR, path.join(first.scratch, 'ctm-data'), 'its env points at scratch');
    assert.equal(pin.liveEnv().CTM_DATA_DIR, live.CTM_DATA_DIR, 'and it remembers what it replaced');

    // The `land` THAT one spawns: its incoming env IS the pinned env, and its module state starts empty
    // (`_resetForTest`) -- exactly what a fresh process has.
    pin._resetForTest();
    const inner = { ...outer };
    const second = pin.pinProcess(['node', 'land.js', 'run', '--once'], { env: inner, tmpdir: tmp, pid: process.pid });
    assert.ok(second && second.scratch !== first.scratch, 'the child gets a scratch dir of its own');
    assert.equal(pin.liveEnv().CTM_DATA_DIR, live.CTM_DATA_DIR, 'the child still learns the LIVE data home');
    assert.equal(pin.liveEnv().MEMDA_DATA_DIR, live.MEMDA_DATA_DIR);
    assert.equal(pin.liveEnv().CTM_INSTANCE_ID, 'live-instance');
    assert.equal(pin.liveEnv().NODE_OPTIONS, '--max-old-space-size=2048', 'the shield preload is not an original');

    // The record travels with the scratch dir, so the grandchild can ask too.
    const record = JSON.parse(fs.readFileSync(path.join(second.scratch, pin.LIVE_HOME_FILE), 'utf8'));
    assert.equal(record.format, pin.LIVE_HOME_FORMAT);
    assert.equal(record.keys.CTM_DATA_DIR, live.CTM_DATA_DIR);

    // Neither pin left a live DIRECTORY anywhere in the env a child inherits. (NODE_OPTIONS legitimately
    // keeps its own value -- the shield preload is APPENDED to it -- so it is the directories, not every
    // live value, that must not survive.)
    const liveDirs = Object.entries(live).filter(([liveKey]) => liveKey.endsWith('DIR'));
    for (const [label, env] of [['first', outer], ['second', inner]]) {
      for (const [key, value] of Object.entries(env)) {
        if (typeof value !== 'string') continue;
        for (const [liveKey, liveValue] of liveDirs) {
          assert.ok(!value.includes(liveValue), `${label} pin: ${key}=${value} carries the live ${liveKey}`);
        }
      }
    }

    // A child started with a DIFFERENT TMPDIR than its parent still recognises the parent's scratch
    // (`…/ctm-land-data-home/<name>/ctm-data` under any tmpdir) and never records it as an original.
    pin._resetForTest();
    const otherTmp = mkTmp('landing-pin-nested-othertmp-');
    const crossTmp = { ...outer };
    const third = pin.pinProcess(['node', 'land.js', 'run', '--once'], { env: crossTmp, tmpdir: otherTmp, pid: process.pid });
    assert.ok(third.scratch.startsWith(otherTmp), 'the child pins under its own tmpdir');
    assert.equal(pin.liveEnv().CTM_DATA_DIR, live.CTM_DATA_DIR, 'a different TMPDIR still finds the LIVE home');
    assert.equal(pin.liveEnv().MEMDA_DATA_DIR, live.MEMDA_DATA_DIR);

    // An ancestor whose record is missing (or unreadable) leaves the child with NO known original, and
    // "unknown" reads as UNSET: the restart guard then refuses `no_env` instead of aiming a restart at
    // a scratch dir.
    pin._resetForTest();
    const orphan = path.join(tmp, SCRATCH_DIRNAME, `${process.pid}-${pin.nsIdOf({})}-orphan1`);
    fs.mkdirSync(path.join(orphan, 'ctm-data'), { recursive: true });
    const orphanEnv = { CTM_DATA_DIR: path.join(orphan, 'ctm-data'), CTM_PORT: '39997' };
    pin.pinProcess(['node', 'land.js', 'run', '--once'], { env: orphanEnv, tmpdir: tmp, pid: process.pid });
    const orphanLive = pin.liveEnv({ CTM_DATA_DIR: path.join(orphan, 'ctm-data'), CTM_PORT: '39997' });
    assert.equal('CTM_DATA_DIR' in orphanLive, false, 'an unknown original is absent, not scratch');
    assert.equal(orphanLive.CTM_PORT, '39997', 'keys the pin never touched pass through');
  });

  test('the restart a pinned `land` schedules reaches the LIVE CTM data home', async () => {
    const tmp = mkTmp('landing-pin-restart-');
    const liveRoot = path.join(tmp, 'live');
    const liveData = path.join(liveRoot, 'ctm-data');
    fs.mkdirSync(liveData, { recursive: true });
    // The "live" home of this fake CTM -- and the pin is the REAL one: `bin/land.js` line 2 pins
    // `process.env` itself (it passes no env), so that is what this case pins, and restores.
    const live = {
      CTM_DATA_DIR: liveData,
      CTM_BACKUP_DIR: path.join(liveRoot, 'ctm-backups'),
      CTM_INSTANCE_ID: 'test-instance',
      CTM_PORT: '39997',
      CTM_INSTANCE_TAG: 'test-box',
    };
    // ... and a `land` process on a real box carries NO test-harness markers. Two of the runner's own
    // would mask exactly what this case is about, so both are removed for the duration (and restored in
    // `finally`): its CTM_TEST_CHILD_DATA_DIR points at a fixture dir, and its NODE_OPTIONS preloads the
    // live-data shield -- with those present, "the pin's marker is gone" and "the pin added no shield"
    // would be unobservable. (Dropping a preload from NODE_OPTIONS cannot affect THIS process: node
    // reads it at startup. It only changes the env a child would see.)
    const savedEnv = new Map();
    const saveEnv = (key) => {
      if (!savedEnv.has(key)) {
        savedEnv.set(key, Object.prototype.hasOwnProperty.call(process.env, key) ? process.env[key] : null);
      }
    };
    for (const [key, value] of Object.entries(live)) {
      saveEnv(key);
      process.env[key] = value;
    }
    saveEnv('CTM_TEST_CHILD_DATA_DIR');
    delete process.env.CTM_TEST_CHILD_DATA_DIR;
    saveEnv('NODE_OPTIONS');
    const withoutShield = String(process.env.NODE_OPTIONS || '')
      .split(/\s+/)
      .filter((token) => token && token !== `--require=${SHIELD_PATH}`)
      .join(' ');
    if (withoutShield) process.env.NODE_OPTIONS = withoutShield;
    else delete process.env.NODE_OPTIONS;

    const scheduled = [];
    const launches = [];
    const cachePath = require.resolve('../lib/fleet-update');
    const savedEntry = require.cache[cachePath];
    try {
      const pinResult = pin.pinProcess(['node', 'land.js', 'run', '--once'], { tmpdir: tmp, pid: process.pid });
      assert.equal(process.env.CTM_DATA_DIR, path.join(pinResult.scratch, 'ctm-data'), 'the pin really moved the data home');
      assert.notEqual(process.env.CTM_DATA_DIR, liveData);
      assert.equal('CTM_INSTANCE_ID' in process.env, false, 'the pin deletes the primary-state family');

      // `sync.js#scheduleRestartAfterMove` requires the fleet-update module at CALL time, so this one
      // export can be swapped for the duration of the call: the wrapper records what the scheduler was
      // handed and then runs the REAL scheduler with the probe/launch seams this case owns.
      const mainWorktree = await mainWorktreeForRestart();
      require.cache[cachePath] = {
        id: cachePath,
        filename: cachePath,
        loaded: true,
        exports: {
          ...fleetUpdate,
          scheduleLocalApply: (options) => {
            scheduled.push(options);
            return fleetUpdate.scheduleLocalApply({
              ...options,
              repoRoot: mainWorktree,
              probe: () => ({ ok: false, body: '' }),
              readSelfRestart: async () => true,
              platform: 'darwin',
              spawner: (sha, launch) => { launches.push({ sha, launch }); },
            });
          },
        },
      };
      const sync = require('../lib/landing/sync');
      const result = await sync.scheduleRestartAfterMove({ from: SHA_FROM, to: SHA_TO, syncedRepoRoot: mainWorktree });

      // 1. What sync.js hands the scheduler: the LIVE values, and nothing that says "scratch".
      assert.equal(result && result.spawned, true, `the move scheduled its restart: ${JSON.stringify(result)}`);
      assert.equal(scheduled.length, 1, 'sync.js scheduled the restart through the fleet launcher exactly once');
      const options = scheduled[0];
      assert.equal(options.to, SHA_TO);
      assert.ok(options.env && typeof options.env === 'object', 'sync.js hands the scheduler an ENV, not its pinned process env');
      assert.equal(options.env.CTM_DATA_DIR, liveData, 'the scheduler is told about the LIVE data dir');
      assert.equal(options.env.CTM_BACKUP_DIR, live.CTM_BACKUP_DIR);
      assert.equal(options.env.CTM_INSTANCE_ID, 'test-instance', 'the deleted family comes back too');
      assert.equal(options.env.CTM_PORT, '39997');
      assert.equal(options.env.CTM_INSTANCE_TAG, 'test-box');
      assert.equal('CTM_TEST_CHILD_DATA_DIR' in options.env, false, 'the "not the primary" marker never speaks for the live CTM');
      assert.ok(!String(options.env.NODE_OPTIONS || '').includes(`--require=${SHIELD_PATH}`), 'and neither does the shield preload');
      for (const [key, value] of Object.entries(options.env)) {
        if (typeof value !== 'string') continue;
        assert.ok(!value.includes(pinResult.scratch), `${key}=${value} still names the pinned scratch dir`);
      }

      // 2. What the scheduler hands the launcher.
      assert.equal(launches.length, 1, 'the helper is launched once');
      const { sha, launch } = launches[0];
      assert.equal(sha, SHA_TO);
      assert.ok(launch && launch.env, 'the scheduler hands the launcher its launch options, env included');
      assert.equal(launch.dataDir, liveData, 'the helper polls the live CTM');
      assert.equal(launch.port, '39997');
      assert.equal(launch.env.CTM_DATA_DIR, liveData);
      assert.equal('CTM_TEST_CHILD_DATA_DIR' in launch.env, false);
      assert.ok(!String(launch.env.NODE_OPTIONS || '').includes(`--require=${SHIELD_PATH}`));

      // 3. And the helper PROCESS is started with that environ -- its own keys, never the pin's.
      const launcher = makeLauncher();
      await fleetUpdate._spawnFleetApplyDetached(sha, {
        ...launch,
        platform: 'darwin',
        spawnImpl: launcher.spawnImpl,
        execFileImpl: launcher.execFileImpl,
      });
      assert.equal(launcher.execCalls.length, 0, 'the local launch is a detached child, not a systemd unit');
      assert.equal(launcher.spawnCalls.length, 1);
      const childEnv = launcher.spawnCalls[0][2].env;
      assert.equal(childEnv.CTM_DATA_DIR, liveData);
      assert.equal(childEnv.CTM_PORT, '39997');
      assert.equal(childEnv.CTM_INSTANCE_ID, 'test-instance');
      assert.equal('CTM_TEST_CHILD_DATA_DIR' in childEnv, false, 'the helper is not told it is a test child');
      assert.ok(!String(childEnv.NODE_OPTIONS || '').includes(`--require=${SHIELD_PATH}`), 'the helper keeps the live NODE_OPTIONS');
      for (const [key, value] of Object.entries(childEnv)) {
        if (typeof value !== 'string') continue;
        assert.ok(!value.includes(pinResult.scratch), `${key}=${value} still names the pinned scratch dir`);
      }
    } finally {
      if (savedEntry) require.cache[cachePath] = savedEntry;
      else delete require.cache[cachePath];
      pin._resetForTest();
      for (const [key, value] of savedEnv) {
        if (value === null) delete process.env[key];
        else process.env[key] = value;
      }
    }
  });

  test('a runner hand-off carries the LIVE home explicitly; a scratch-only env still refuses', () => {
    const { restartRefusalReason } = require('../lib/restart-guard');
    const runnerLaunch = require('../lib/landing/runner-launch');
    const tmp = mkTmp('landing-pin-handoff-');
    const liveData = path.join(tmp, 'live', 'ctm-data');
    const live = { CTM_DATA_DIR: liveData, MEMDA_DATA_DIR: path.join(tmp, 'live', 'memda-data'), CTM_PORT: '39996' };
    const argv = ['node', 'land.js', 'run'];
    try {
      // Runner A, started by CTM with the live env.
      pin._resetForTest();
      const envA = { ...live };
      const a = pin.pinProcess(argv, { env: envA, tmpdir: tmp, pid: process.pid });
      assert.equal(pin.LIVE_HOME_ENV in envA, false, 'the pin never leaves a carrier in its own (inherited) env');

      // A hands off through the real launcher (direct shape, injected spawn): the successor's env
      // carries the live home, bound to A's scratch -- and A's own env, which every gate child of A
      // inherits, still does not.
      const launched = [];
      const fakeChild = { pid: 4242, on() {}, unref() {} };
      runnerLaunch.launchRunner({
        cwd: tmp, script: path.join(tmp, 'land.js'), logPath: path.join(tmp, 'runner.log'), platform: 'darwin', env: envA,
        spawn: (command, args, options) => { launched.push(options.env); return fakeChild; },
      });
      assert.equal(launched.length, 1, 'one runner launched');
      const envB = { ...launched[0] };
      const carrier = JSON.parse(envB[pin.LIVE_HOME_ENV]);
      assert.equal(carrier.scratch, path.resolve(a.scratch), 'the carrier is bound to the launcher\'s scratch');
      assert.equal(carrier.keys.CTM_DATA_DIR, liveData);
      assert.equal(envB.CTM_DATA_DIR, path.join(a.scratch, 'ctm-data'), 'the successor still starts pinned');

      // A predecessor whose on-disk record is EMPTY: the carrier wins over it.
      fs.writeFileSync(path.join(a.scratch, pin.LIVE_HOME_FILE), JSON.stringify({ format: pin.LIVE_HOME_FORMAT, keys: {} }));
      pin._resetForTest();
      const b = pin.pinProcess(argv, { env: envB, tmpdir: tmp, pid: process.pid });
      assert.equal(pin.LIVE_HOME_ENV in envB, false, 'the successor consumed the carrier: no gate child of B sees it');
      const liveB = pin.liveEnv(envB);
      assert.equal(liveB.CTM_DATA_DIR, liveData, 'runner B schedules restarts against the LIVE data home');
      assert.equal(liveB.MEMDA_DATA_DIR, live.MEMDA_DATA_DIR);
      assert.equal(pin.LIVE_HOME_ENV in liveB, false, 'the restored env is the pre-pin env, without a carrier');
      assert.equal(restartRefusalReason(liveB), null, 'so the restart guard does not refuse no_env');

      // B hands off again (no file this time at all): C still learns the live home.
      const envC = pin.withLiveHome(envB);
      fs.rmSync(path.join(b.scratch, pin.LIVE_HOME_FILE), { force: true });
      pin._resetForTest();
      pin.pinProcess(argv, { env: envC, tmpdir: tmp, pid: process.pid });
      assert.equal(pin.liveEnv(envC).CTM_DATA_DIR, liveData, 'a second hand-off keeps the live home');

      // A process started with only a SCRATCH CTM_DATA_DIR still refuses: no record, a carrier whose
      // only value is a scratch path, and a carrier bound to some OTHER scratch dir all read as unknown.
      const orphan = path.join(tmp, SCRATCH_DIRNAME, `${process.pid}-${pin.nsIdOf({})}-orphan7`);
      fs.mkdirSync(path.join(orphan, 'ctm-data'), { recursive: true });
      const scratchOnly = { CTM_DATA_DIR: path.join(orphan, 'ctm-data'), CTM_PORT: '39996' };
      const carrierOf = (scratch, keys) => JSON.stringify({ format: pin.LIVE_HOME_FORMAT, scratch, keys });
      const cases = [
        ['no carrier, no record', {}],
        ['a carrier naming only scratch', { [pin.LIVE_HOME_ENV]: carrierOf(orphan, { CTM_DATA_DIR: path.join(b.scratch, 'ctm-data') }) }],
        ['a carrier bound to another scratch', { [pin.LIVE_HOME_ENV]: carrierOf(b.scratch, { CTM_DATA_DIR: liveData }) }],
        ['a mangled carrier', { [pin.LIVE_HOME_ENV]: '{not json' }],
      ];
      for (const [label, extra] of cases) {
        pin._resetForTest();
        const env = { ...scratchOnly, ...extra };
        pin.pinProcess(argv, { env, tmpdir: tmp, pid: process.pid });
        const restored = pin.liveEnv(env);
        assert.equal('CTM_DATA_DIR' in restored, false, `${label}: an unknown original is absent, not scratch`);
        assert.equal(restartRefusalReason(restored), 'no_env', `${label}: the restart guard refuses`);
      }

      // A process that was never pinned has nothing to carry (its env IS its live env).
      pin._resetForTest();
      assert.equal(pin.LIVE_HOME_ENV in pin.withLiveHome({ ...live, [pin.LIVE_HOME_ENV]: 'stale' }), false);
    } finally {
      pin._resetForTest();
    }
  });
});
