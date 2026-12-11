'use strict';

// `migrate rehearse`: the dress rehearsal the migration requires before a real switch, as one
// non-interactive command.
//
//   create-memda migrate --from <legacy home> --rehearse [--scratch <dir>] [--keep] [--json]
//
// It does exactly three things, in this order, and nothing else:
//
//   1. COPY. The legacy home is copied into the rehearsal scratch dir with backup.js -- SQLite's own
//      consistent snapshot per database (`VACUUM INTO` on a read-only connection), a byte copy for
//      everything else, symlinks recorded and never followed. The copy still names the ORIGINAL home
//      in its path cells, so the run adds the one `--path-alias <original>=<copy>` pair it needs.
//   2. APPLY. The full `--apply` path (all nine steps, journal, lock, integrations, service) runs
//      against a sandbox HOME inside the scratch dir, with `--sandbox`, so every command it would run
//      is recorded instead of executed: no service is stopped, no client config is written, and the
//      real install is untouched.
//   3. VERIFY. The independent verifier re-runs over the migrated copy and reports mismatches per
//      database. A rehearsal that migrated but did not verify is not a rehearsal.
//
// The rule the brief and the runbook both state: it writes ONLY inside its scratch dir. `--home` is
// refused unless it is inside that dir, the real HOME is refused outright, the scratch dir may not
// contain the real HOME or the home being read, and the source home is never written to -- the run
// reports the source's digest before and after, so "the source did not change" is evidence rather than
// an assumption. On success the scratch tree is deleted unless `--keep`; on any failure it is kept, so
// what went wrong is still on disk.

const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { DEFAULT_PORT } = require('../layout');
const { normalizePathAliases } = require('./maps');
const { resolveLegacyLayout, formatDataDirPins, BRAIN_DB_NAME } = require('./layout-source');
const { backupHome, resolveLegacyHome, sha256File } = require('./backup');
const { summarizeLiveWrites, classifyLiveWrites } = require('./live-writes');
// The per-machine receipt (schema 1) this verb writes beside its scratch tree, and the
// read-only check that says whether one is still valid for THIS migrator code. Kept in its own module
// so index.js (at its size cap) needs no wiring beyond the verb it already dispatches.
const { buildRehearsalReceipt, writeReceiptFile, formatReceiptSummary } = require('./receipt');
// SQLite's own temp files (the copy's VACUUM INTO, the engine's index rebuilds, the verifier's sorts)
// must land inside the scratch dir this verb owns: the unix VFS's default placement is `/var/tmp`,
// outside it, and a rehearsal exists to prove the real run writes only where it says it does.
const { pinSqliteTempDir } = require('./sqlite-tmpdir');
// The scratch tree holds the copy this verb made, which carries the source's read-only directories
// verbatim (a legacy home's 0555 bundle trees): `fs.rmSync` is EACCES on a child of an r-x directory.
// `removeTree` opens every directory inside for the walk before the remove (fs-writable.js).
const { removeTree } = require('./fs-writable');

const SCRATCH_ROOT = 'memda-rehearsal';
// At most this many changed source paths are named in the result and the receipt.
const SOURCE_CHANGED_CAP = 50;

// The two pin SOURCES of a resolved layout (`{dataPinSource, brainPinSource}`), spread into
// the `sourceLayout` a `--rehearse` hands its inner apply. They name where the REAL home's dirs came from,
// so the copy's own `data dirs:` line says `spawn-rule` rather than merely "rehearse-layout" -- one
// rule, one report (packages/installer/lib/migrate/layout-source.js `spawnRuleDataDir`).
function layoutPinSources(layout) {
  const pin = (layout && layout.pin) || {};
  return { dataPinSource: pin.ctm ? pin.ctm.source : null, brainPinSource: pin.brain ? pin.brain.source : null };
}

function inside(parent, child) {
  const rel = path.relative(parent, child);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

function isFsRoot(dir) {
  return path.parse(dir).root === dir;
}

function specialType(stat) {
  if (stat.isSocket()) return 'socket';
  if (stat.isFIFO()) return 'fifo';
  if (stat.isCharacterDevice()) return 'char-device';
  if (stat.isBlockDevice()) return 'block-device';
  return 'other';
}

// A digest of the tree's shape: name, type, size and content hash per entry, recursively. Used to show
// that the rehearsal did not write into the home it read.
// One signature per path under `root`: a directory by its mode, a symlink by its mode, a file by size and
// sha256. A SQLite `-shm` file is the one exception, signed by its presence only: it is the WAL index,
// shared memory a READ-ONLY reader still updates (its read marks), never data -- every committed row
// is in the database or its `-wal`, both of which are compared byte for byte. Without the exception a
// rehearsal over a brain whose service holds it open could never be told apart from a write.
function treeEntries(root, fsImpl = fs) {
  const entries = new Map();
  const walk = (dir, rel) => {
    let names;
    try {
      names = fsImpl.readdirSync(dir).sort();
    } catch {
      entries.set(rel || '.', 'unreadable'); // REPORT: an unreadable dir is part of the comparison
      return;
    }
    for (const name of names) {
      const abs = path.join(dir, name);
      const relPath = rel ? `${rel}/${name}` : name;
      let stat;
      try {
        stat = fsImpl.lstatSync(abs);
      } catch {
        entries.set(relPath, 'vanished'); // expected: a race between readdir and lstat
        continue;
      }
      if (stat.isSymbolicLink()) {
        entries.set(relPath, `link\u0000${stat.mode & 0o777}`);
        continue;
      }
      if (stat.isDirectory()) {
        entries.set(relPath, `dir\u0000${stat.mode & 0o777}`);
        walk(abs, relPath);
        continue;
      }
      if (name.endsWith('-shm')) {
        entries.set(relPath, 'sqlite-shm');
        continue;
      }
      // A socket, fifo or device node is signed by its type and mode and never opened: a live
      // service's socket answers open(2) with ENXIO, a fifo would block the walk forever, and none of
      // them holds bytes the migration carries (files.js skips them too). A first real-home rehearsal
      // can hit exactly that on a live service's socket.
      if (!stat.isFile()) {
        entries.set(relPath, `special\u0000${specialType(stat)}\u0000${stat.mode & 0o777}`);
        continue;
      }
      let digest;
      try {
        digest = sha256File(abs, fsImpl);
      } catch (error) {
        // HANDLE: a live service removed the file between lstat and open; that is a change, not a crash.
        // An unreadable file is signed as such (the copy step refuses on it, naming it).
        if (error && error.code === 'ENOENT') entries.set(relPath, 'vanished');
        else if (error && (error.code === 'EACCES' || error.code === 'EPERM')) entries.set(relPath, 'unreadable');
        else throw error; // RETHROW: any other read failure is real
        continue;
      }
      entries.set(relPath, `file\u0000${stat.size}\u0000${digest}`);
    }
  };
  walk(root, '');
  return entries;
}

// The paths whose signature differs between two `treeEntries` maps (added, removed or changed), sorted.
function changedEntries(before, after) {
  const changed = new Set();
  for (const [rel, sig] of before) if (after.get(rel) !== sig) changed.add(rel);
  for (const rel of after.keys()) if (!before.has(rel)) changed.add(rel);
  return [...changed].sort();
}

// The changed paths that did not exist before the run and exist after it, directories left out: what the
// run CREATED in the source, reported with its own count and list, never folded into
// "changed". A reader that creates files (the soak copy's -wal/-shm) shows up here.
function createdEntries(before, after, changed) {
  return changed.filter((rel) => !before.has(rel) && after.has(rel) && !String(after.get(rel)).startsWith('dir\u0000'));
}

// The changed paths that are a directory on BOTH sides (a path absent on one side counts by the other):
// only such an entry may be explained by its changed contents (live-writes.js classifyLiveWrites). A
// file that became a directory, or the reverse, is never in it.
function changedDirs(before, after, changed) {
  const isDirSig = (sig) => typeof sig === 'string' && sig.startsWith('dir\u0000');
  const dirs = new Set();
  for (const rel of changed) {
    const a = before.get(rel);
    const b = after.get(rel);
    if ((a === undefined || isDirSig(a)) && (b === undefined || isDirSig(b)) && (isDirSig(a) || isDirSig(b))) dirs.add(rel);
  }
  return dirs;
}

function treeDigest(root, fsImpl = fs) {
  const hash = crypto.createHash('sha256');
  for (const [rel, sig] of treeEntries(root, fsImpl)) hash.update(`${rel}\u0000${sig}\n`);
  return hash.digest('hex');
}

/**
 * The service down-check, as code: three independent readings, so "CTM is stopped" is not a
 * single probe's opinion.
 *
 *   port        nothing answers on the CTM port
 *   process     the recorded pid (when there is one) is gone
 *   supervisor  launchd/systemd does not report the job as running
 *
 * `exec` and `portOpen` are injected, so the check is exercised without touching a real service.
 *
 * @param {{ label?: string, unit?: string, port?: number, pid?: number, platform?: string, uid?: number, exec: function, isAlive?: function, portOpen: function }} options
 * @returns {{ down: boolean, port: object, process: object, supervisor: object }}
 */
function serviceDownProbe({ label = null, unit = null, port = DEFAULT_PORT, pid = null, platform = process.platform, uid = null, exec, isAlive = () => false, portOpen }) {
  const open = Boolean(portOpen(port));
  const alive = Number.isInteger(pid) ? Boolean(isAlive(pid)) : false;
  const name = platform === 'darwin' ? label : (unit || label);
  const command = !name
    ? null
    : (platform === 'darwin'
      ? { file: 'launchctl', args: ['print', `gui/${uid}/${name}`] }
      : { file: 'systemctl', args: ['--user', 'is-active', name] });
  let running = null;
  if (command) {
    const r = exec(command.file, command.args, { sandbox: false });
    running = platform === 'darwin'
      // `launchctl print` exits 0 only while the job is loaded; the state line says which.
      ? r.status === 0 && !/state = exited/.test(String(r.stdout || ''))
      : String(r.stdout || '').trim() === 'active';
  }
  return {
    down: !open && !alive && running !== true,
    port: { port, open },
    process: { pid, alive },
    supervisor: { command, name, running },
  };
}

function formatRehearse(result) {
  const r = result.rehearse || {};
  const lines = [];
  if (result.ok) {
    lines.push(`migrate: rehearsal ok -- copied ${r.copy ? r.copy.dbs : 0} database(s), ${r.copy ? r.copy.files : 0} file(s); migrated and verified ${r.verify ? r.verify.dbs : 0} database(s), ${r.verify ? r.verify.mismatches : 0} mismatch(es)`);
    lines.push(`  from ${r.source}`);
    // Where the REAL source's two data dirs came from (`unit` | `env` | `spawn-rule` |
    // `default`) -- the same line the real run prints, resolved on the REAL home and re-based onto the
    // copy. Home-relative names only.
    lines.push(...formatDataDirPins(r.source, r.pin));
    // The per-machine receipt: the brain the REAL source resolved to, and how.
    if (r.brain) lines.push(`  brain ${r.brain.path} [${r.brain.resolvedFrom}${r.brain.carried && r.brain.carried.length ? `, ${r.brain.carried.length} carried` : ''}]`);
    lines.push(`  copy ${r.copy ? r.copy.root : ''}`);
    lines.push(`  home ${r.home} (sandbox: no service was stopped, no client config written)`);
    lines.push(`  scratch ${r.scratch} ${r.scratchKept ? '(kept)' : '(removed: pass --keep to keep it)'}`);
    // The receipt's one-line summary; its failing fields are named when `go` is false.
    if (r.receipt) lines.push(formatReceiptSummary(r.receipt, r.receiptFile));
  } else if (result.exitCode === 2) {
    lines.push('migrate: rehearsal refused (exit 2), nothing was written');
  } else {
    lines.push(`migrate: rehearsal failed (exit ${result.exitCode})`);
    if (r.scratch) lines.push(`  scratch kept for inspection: ${r.scratch}`);
    if (r.receipt) lines.push(formatReceiptSummary(r.receipt, r.receiptFile));
    if (r.apply) lines.push(`  apply: ok=${r.apply.ok} exit=${r.apply.exitCode}`);
    if (r.verify) lines.push(`  verify: ok=${r.verify.ok} mismatches=${r.verify.mismatches} of ${r.verify.dbs} database(s)`);
  }
  const lw = r.liveWrites;
  if (lw && lw.total) {
    const classes = Object.entries(lw.byClass).map(([id, n]) => `${id} ${n}`).join(', ');
    lines.push(`  source changed during the run: ${lw.total} path(s)${classes ? `: ${classes}` : ''}; unexplained ${lw.unexplained}${lw.liveWritesOnly ? ' (live writes only)' : ''}`);
    for (const name of lw.unexplainedNames.slice(0, 20)) lines.push(`    unexplained: ${name}`);
    if (lw.created) lines.push(`  created during the run: ${lw.created} file(s)${lw.createdSidecars ? `, ${lw.createdSidecars} of them a -wal/-shm beside a database that did not change (a reader made it; never a live write)` : ''}`);
  }
  for (const refusal of result.refusals.slice(0, 20)) lines.push(`  - ${refusal}`);
  return lines.join('\n');
}

// Says what was measured: the source changed while the rehearsal read it. The rehearsal never opens
// the source for writing (migrate-rehearse-readonly-source.test.js), so the writer is something else
// still running; the counts say how much of it a declared live writer explains.
// The uncapped change lists beside the receipt: every changed path, and every path no
// declared live writer explains, one source-relative path per line -- names only, never a value -- so a
// live run's unexplained writes stay nameable after it (the receipt keeps the first 50). A name with a
// line break is written JSON-quoted. Recorded as `liveWrites.files`; an unwritable list is a refusal.
const CHANGED_LIST = 'source-changed.txt';
const UNEXPLAINED_LIST = 'source-changed-unexplained.txt';
const CREATED_LIST = 'source-created.txt';

function recordChangedLists({ scratchDir, changed, dirs, created = null, fsImpl, result }) {
  if (!changed.length || !result.rehearse.liveWrites) return;
  const line = (rel) => (/[\r\n]/.test(rel) ? JSON.stringify(rel) : rel);
  const write = (name, list) => {
    fsImpl.writeFileSync(path.join(scratchDir, name), list.map((rel) => `${line(rel)}\n`).join(''), { mode: 0o600 });
    return name;
  };
  try {
    const classes = classifyLiveWrites(changed, { dirs, created });
    const unexplained = changed.filter((rel) => !classes.get(rel));
    const files = { all: write(CHANGED_LIST, changed), unexplained: write(UNEXPLAINED_LIST, unexplained) };
    if (created && created.size) files.created = write(CREATED_LIST, changed.filter((rel) => created.has(rel)));
    result.rehearse.liveWrites.files = files;
  } catch (error) {
    result.refusals.push(`cannot write the source-change lists: ${(error && error.message) || error}`); // REPORT
  }
}

// The rehearsal's SQLite temp-file pin: the scratch dir is the one directory this verb owns, so its
// spills -- the copy's VACUUM INTO, the engine's writes, the verifier's reads -- all stay inside it. A
// pin that cannot be created warns and the run goes on with SQLite's own placement (sqlite-tmpdir.js).
function pinRehearsalTempDir(scratchDir, fsImpl, log) {
  return pinSqliteTempDir({ dataDir: scratchDir, fs: fsImpl, warn: (message) => log(`  warning: ${message}`) });
}

// COPY: the legacy home into the scratch dir (backup.js). Returns false when the copy could not be
// made -- the refusal and the exit code are recorded on the result, and the verb reports them -- and
// records what it carried (and any path it could not read, which is never a go) otherwise.
function copyRehearsalSource({ sourceRoot, copyDir, copyRoot, brand, fsImpl, now, result }) {
  const copied = backupHome({ home: sourceRoot, to: copyDir, brand, fs: fsImpl, now, log: () => {} });
  if (!copied.ok) {
    result.rehearse.scratchKept = true;
    result.refusals.push(...copied.refusals.map((r) => `copy: ${r}`));
    result.exitCode = copied.exitCode;
    return false;
  }
  result.rehearse.copy = { root: copyRoot, ...copied.totals };
  // A path the source walk could not read is data this migration would not carry: never a go.
  if (copied.totals.unreadable) {
    result.refusals.push(`copy: ${copied.totals.unreadable} unreadable path(s) under the source would not be carried: ${copied.unreadable.join(', ')}`);
  }
  return true;
}

// The verdict, the scratch tree (a clean run removes it, --keep keeps it) and the pin: the pin's own
// directory normally went with the scratch tree, and this is what drops the variable again, so a later
// rehearsal in this process never inherits a directory that is already gone.
function finishRehearsal({ result, applied, verify, keep, scratchDir, fsImpl, log, tmpPin }) {
  result.ok = applied.ok === true && verify.ok && result.rehearse.sourceUnchanged && result.refusals.length === 0;
  result.exitCode = result.ok ? 0 : (applied.exitCode === 0 ? 1 : applied.exitCode);
  const removable = result.ok && keep !== true;
  result.rehearse.scratchKept = !removable;
  if (removable) removeTree(scratchDir, fsImpl);
  log(formatRehearse(result));
  tmpPin.cleanup();
  return result;
}

function sourceChangedRefusal(live, sourceRoot) {
  const created = live.created ? `; ${live.created} file(s) created during the run${live.createdSidecars ? `, ${live.createdSidecars} a -wal/-shm beside an unchanged database` : ''}` : '';
  return `the source changed while the rehearsal read it: ${live.total} path(s), ${live.total - live.unexplained} from declared live writers, ${live.unexplained} unexplained${created} (${sourceRoot}); stop every writer for a clean receipt`;
}

/**
 * The options for the rehearsal's verify step: the independent verifier, re-run over the
 * migrated COPY, from the inner apply's journal rather than from a plan -- this verb never holds one.
 * Each database's SOURCE inside the copy comes from the apply's own record (`db.src`): for the brain that
 * is `<copy>/live-data/memda-brain.db`, not the `<copy>/data` default, which would compare the wrong
 * file (the same shape, one level down).
 *
 * The collision scan's set-aside rows: the rows the inner apply set aside travel in the journal as `keyDrops`
 * (recorded by the verify-dbs step as data) and are handed over here as `setAsideDrops`. Without them
 * every row a collision or the target build's own first-boot dedupe moved aside reads as a missing row
 * and refuses a rehearsal the real apply calls green.
 */
function rehearsalVerifyOptions({ ctx, applied, copyRoot, relDataDir, targetRoot, targetHome, brand, pathAliases, scratchDir }) {
  return {
    items: ((applied.journal && applied.journal.dbs) || []).map((db) => ({
      file: db.file,
      target: db.target,
      srcPath: db.src || path.join(copyRoot, relDataDir, db.file),
      setAsideDrops: db.keyDrops || null,
    })),
    fromDataDir: path.join(copyRoot, relDataDir),
    toDataDir: path.join(targetRoot, 'data'),
    brand,
    // The maps the apply itself built: the run reads the COPY, so its source home is the copy's
    // parent, and the alias is what carries the copy's original-home paths into that map.
    fromHome: path.dirname(copyRoot),
    toHome: targetHome,
    classes: ctx.columns,
    pathAliases,
    // The verifier's private copy of each source database belongs in this verb's own scratch dir,
    // never in the system temp folder (run-staging.js).
    stagingDir: scratchDir,
  };
}

/**
 * The `rehearse` verb. `ctx` is built by lib/migrate/index.js; `apply` is that module's own runMigrate
 * (a callback, never a require, so the two modules cannot form a cycle) and `verify` is its
 * verifyMigrated.
 */
async function runRehearseVerb(ctx) {
  const { fsImpl, log, result, now, brand, from, home, scratch, keep, homedir, columns } = ctx;
  const refuse = (reason) => {
    result.refusals.push(reason);
    result.exitCode = 2;
    log(formatRehearse(result));
    return result;
  };
  result.rehearse = { scratch: null, scratchKept: false };

  const resolved = resolveLegacyHome({ from, brand, fs: fsImpl });
  if (!resolved.ok) return refuse(resolved.reason);
  const sourceRoot = resolved.root;

  // The scratch dir is the only place this verb may write, and the guard runs before anything is
  // created: a refusal here has written nothing at all.
  const stamp = String(now()).replace(/[^0-9A-Za-z]/g, '');
  const realHome = path.resolve(homedir || os.homedir());
  const scratchDir = path.resolve(String(scratch || path.join(os.tmpdir(), SCRATCH_ROOT, `${stamp}-${process.pid}`)));
  if (isFsRoot(scratchDir)) return refuse(`the rehearsal scratch dir must not be a filesystem root: ${scratchDir}`);
  if (inside(scratchDir, realHome)) return refuse(`refusing: the rehearsal scratch dir ${scratchDir} contains your HOME; it must be a directory outside every live home`);
  if (inside(scratchDir, sourceRoot) || inside(sourceRoot, scratchDir)) {
    return refuse(`refusing: the rehearsal scratch dir ${scratchDir} and the home being read (${sourceRoot}) are inside one another`);
  }
  if (fsImpl.existsSync(scratchDir) && !fsImpl.statSync(scratchDir).isDirectory()) return refuse(`the rehearsal scratch dir is not a directory: ${scratchDir}`);
  if (fsImpl.existsSync(scratchDir) && fsImpl.readdirSync(scratchDir).length) {
    return refuse(`the rehearsal scratch dir is not empty: ${scratchDir}; pass a fresh --scratch directory`);
  }
  // The target home: inside the scratch dir, never the real HOME (the wholesale guard above already
  // refuses a scratch dir that contains it, and this names the mistake directly).
  const targetHome = path.resolve(String(home || path.join(scratchDir, 'home')));
  if (targetHome === realHome) return refuse(`refusing: --home is your real HOME; a rehearsal migrates into a scratch HOME, never the live one`);
  if (!inside(scratchDir, targetHome)) return refuse(`refusing: the rehearsal target ${targetHome} is outside its scratch dir ${scratchDir}`);
  result.rehearse = { source: sourceRoot, scratch: scratchDir, home: targetHome, scratchKept: false };

  // Inside the rehearsal: resolve the REAL source's layout read-only FIRST, with the
  // SAME inputs and the SAME discovery rule the apply uses (one shared function, layout-source.js), so
  // the rehearsal rehearses the brain the real run would migrate. It must not be left to the apply on
  // the copy: the copy is not inside `homedir`, so the service env is not discoverable there and the
  // layout falls back to `<copy>/data` — the 0-byte leftover (finding, reproduced inside the
  // rehearsal). A layout refusal is the same refusal, before anything has been copied.
  const layout = resolveLegacyLayout({
    // `--legacy-source` is a layout input too (its `.env` is the repo-env source): without it a home
    // whose brain dir is set only in the repo `.env` would rehearse the default brain.
    options: { ...(ctx.layout || {}), legacySource: ctx.legacySource },
    sourceRoot,
    brand,
    fsImpl,
    platform: ctx.platform,
    homedir,
  });
  if (!layout.ok) {
    result.refusals.push(...layout.refusals);
    result.exitCode = 2;
    log(formatRehearse(result));
    return result;
  }
  result.rehearse = { ...result.rehearse, pin: layout.pin || null, brain: { path: layout.brainPath, resolvedFrom: layout.source, carried: [...layout.carried] } }; // the pin report for the REAL source home

  // index.js normalizes the caller's pairs before it dispatches, but this verb is also callable on its
  // own (the tests do): a malformed pair is the same exit-2 usage refusal either way.
  const aliases = normalizePathAliases(ctx.pathAliases || []);
  if (!aliases.ok) return refuse(aliases.reason);

  fsImpl.mkdirSync(scratchDir, { recursive: true, mode: 0o700 });
  // Pinned HERE, before the first database is opened: every spill of the rehearsal lands in the scratch
  // dir this verb owns (the inner apply is handed the same root as `stagingRoot`, and its own pin then
  // sees a variable that is already set). See sqlite-tmpdir.js and `pinRehearsalTempDir` below.
  const tmpPin = pinRehearsalTempDir(scratchDir, fsImpl, log);
  const copyDir = path.join(scratchDir, 'source');
  const copyRoot = path.join(copyDir, brand.legacy.homeDirName);
  const sourceBefore = treeEntries(sourceRoot, fsImpl);

  // The copy mirrors the source root, so the resolved layout re-based onto it is the same three paths
  // RELATIVE to the source root; the apply on the copy gets `sourceLayout` and reads the same brain.
  const relDataDir = path.relative(sourceRoot, layout.dataDir) || 'data';
  const relBrainDir = path.relative(sourceRoot, layout.brainDir) || relDataDir;
  const relBrainFile = layout.brainPath ? path.relative(sourceRoot, layout.brainPath) : path.join(relBrainDir, BRAIN_DB_NAME);
  const sourceLayout = { dataDir: relDataDir, brainDir: relBrainDir, brainFile: relBrainFile, ...layoutPinSources(layout) };

  if (!copyRehearsalSource({ sourceRoot, copyDir, copyRoot, brand, fsImpl, now, result })) {
    log(formatRehearse(result));
    tmpPin.cleanup();
    return result;
  }

  // The copy's path cells still name the original home: that one pair is the whole difference between
  // the rehearsal and the real run, and it is why `--path-alias` exists.
  const pathAliases = [{ from: sourceRoot, to: copyRoot }];
  for (const alias of aliases.aliases) {
    if (alias.from === sourceRoot) continue;
    pathAliases.push(alias);
  }

  const applied = await ctx.apply({
    from: copyRoot,
    home: targetHome,
    verb: 'apply',
    sandbox: true,
    // The inner apply must run under
    // the SAME brand pair this verb resolved the source and copy paths with. Without it the apply fell
    // back to the default (identity) pair, so a non-identity brand -- the exported product's -- made its
    // `--from` shape check refuse the very copy this verb built (`<copy>/<legacy home dir>`).
    brand,
    // The scratch dir this verb owns: the apply stages its plan-stage copies inside it, so a fenced
    // rehearsal never reaches the system temp dir (index.js `tmpPinForRun`).
    stagingRoot: scratchDir,
    // The inner apply's step-boundary seam, passed straight through (see runRehearseVerb's `crash`).
    crash: typeof ctx.crash === 'function' ? ctx.crash : undefined,
    pathAliases,
    // The layout of the REAL home, re-based onto this copy (inside the rehearsal).
    sourceLayout,
    legacySource: ctx.legacySource,
    hostMaps: ctx.hostMaps,
    manifests: ctx.manifests,
    port: ctx.port,
    log: () => {},
  });
  result.rehearse.apply = {
    ok: applied.ok === true,
    exitCode: applied.exitCode,
    dbs: (applied.dbs || []).length,
    steps: (applied.steps || []).map((step) => `${step.name}=${step.state}`),
  };
  result.refusals.push(...(applied.refusals || []).map((r) => `apply: ${r}`));

  // Verify: re-run the independent verifier over the migrated copy, from the journal's
  // own database list, so the rehearsal reports mismatches rather than an apply exit code alone. Each
  // DB's SOURCE inside the copy comes from the apply's own record (`db.src`): for the brain that is
  // `<copy>/live-data/memda-brain.db`, not the `<copy>/data` default, which would compare the wrong
  // file (the same shape, one level down).
  let verify = { ok: false, mismatches: 0, dbs: 0 };
  const journalDbs = (applied.journal && applied.journal.dbs) || [];
  // The target this rehearsal migrated into. Hoisted out of the verify block: the receipt
  // needs it even on a run that never reached the verifier.
  const targetRoot = path.join(targetHome, brand.current.homeDirName);
  if (applied.ok && journalDbs.length) {
    // The collision scan's set-aside rows ride in the journal (`keyDrops`): see
    // `rehearsalVerifyOptions`.
    const report = ctx.verify(rehearsalVerifyOptions({ ctx, applied, copyRoot, relDataDir, targetRoot, targetHome, brand, pathAliases, scratchDir }));
    verify = {
      ok: report.ok,
      mismatches: report.dbs.reduce((n, db) => n + db.result.mismatches.length, 0),
      dbs: report.dbs.length,
    };
    for (const db of report.dbs) {
      if (!db.result.ok) result.refusals.push(`rehearsal verify ${db.target}: ${db.result.mismatches.length} mismatch(es)`);
    }
  }
  result.rehearse.verify = verify;

  // Names only (relative to the source root), capped: what changed under the rehearsal, so a live
  // service's writes are visible as such instead of one bare boolean.
  const sourceAfter = treeEntries(sourceRoot, fsImpl);
  const sourceChanged = changedEntries(sourceBefore, sourceAfter);
  const sourceChangedDirs = changedDirs(sourceBefore, sourceAfter, sourceChanged);
  result.rehearse.sourceUnchanged = sourceChanged.length === 0;
  result.rehearse.sourceChanged = sourceChanged.slice(0, SOURCE_CHANGED_CAP);
  // Uncapped: the total, a count per declared live-write class (live-writes.js), and every path no
  // declared writer explains. A live rehearsal's go stays false; `liveWritesOnly` says whether only the
  // running services wrote, which is what a reader may accept for a LIVE run (never for the switch).
  const sourceCreated = new Set(createdEntries(sourceBefore, sourceAfter, sourceChanged));
  result.rehearse.liveWrites = summarizeLiveWrites(sourceChanged, SOURCE_CHANGED_CAP, { dirs: sourceChangedDirs, created: sourceCreated });
  recordChangedLists({ scratchDir, changed: sourceChanged, dirs: sourceChangedDirs, created: sourceCreated, fsImpl, result });
  if (!result.rehearse.sourceUnchanged) result.refusals.push(sourceChangedRefusal(result.rehearse.liveWrites, sourceRoot));

  // The per-machine receipt, written into the scratch dir BEFORE
  // the scratch tree is removed (a clean run keeps it only with --keep) and returned on the result.
  // It is assembled from the real layout and the sandboxed apply's own result, so the numbers are the
  // run's own evidence rather than a recount; counts, names and relative paths only -- never a value.
  const receipt = buildRehearsalReceipt({
    at: now(),
    brand,
    sourceRoot,
    homedir,
    layout,
    apply: applied,
    verify,
    columns,
    targetRoot,
    result,
    fs: fsImpl,
    // Its brain row counts read a private staged copy: inside this verb's scratch dir (run-staging.js).
    stagingDir: scratchDir,
  });
  try {
    const written = writeReceiptFile({ scratchDir, receipt, fs: fsImpl });
    result.rehearse.receiptFile = written.file;
  } catch (error) {
    // HANDLE: an unwritable scratch dir is already a failed rehearsal (the copy needs it); report the
    // receipt path instead of throwing away the run's evidence.
    result.refusals.push(`cannot write the rehearsal receipt: ${(error && error.message) || error}`);
  }
  result.rehearse.receipt = receipt;

  return finishRehearsal({ result, applied, verify, keep, scratchDir, fsImpl, log, tmpPin });
}

/**
 * The `rehearse` verb's context, built from the run's own options.
 *
 * Moved out of index.js (at its size cap): the list of inputs a rehearsal needs belongs next to the
 * verb, not in the dispatcher. `columns`, `apply` and `verify` are the caller's own readers/callbacks --
 * never requires, so the two modules cannot form a cycle (`apply` is index.js's own runMigrate).
 */
function runRehearseFrom({ options = {}, fsImpl, log, result, now, brand, homedir, platform, port, columns, apply, verify }) {
  return runRehearseVerb({
    fsImpl,
    log,
    result,
    now,
    brand,
    from: options.from,
    home: options.home,
    scratch: options.scratch,
    keep: options.keep === true,
    homedir,
    platform,
    port,
    manifests: options.manifests,
    columns,
    pathAliases: result.pathAliases,
    legacySource: options.legacySource,
    hostMaps: result.hostMaps,
    // The layout inputs, so the rehearsal resolves the REAL source layout the same way
    // the apply does before it copies anything (see runRehearseVerb).
    layout: {
      brainSource: options.brainSource,
      unitPath: options.unitPath,
      plistPath: options.plistPath,
      envFiles: options.envFiles,
      serviceEnvDiscovery: options.serviceEnvDiscovery,
    },
    apply,
    verify,
    // The inner apply's step-boundary seam (index.js -> ctx.apply -> runMigrate), forwarded verbatim:
    // the rehearsal's run IS that apply, so a caller that watches one watches the other. Read-only.
    crash: options.crash,
  });
}

module.exports = { runRehearseVerb, runRehearseFrom, serviceDownProbe, treeDigest, treeEntries, changedEntries, changedDirs, createdEntries, SCRATCH_ROOT };
