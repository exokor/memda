'use strict';

// @test-inputs: ../../server.js ../../lib/memda-supervisor.js ../../lib/memda-client.js ../../lib/server-config.js ../../lib/transport-security.js ../../../shared/request-provenance.js ../../../agent/http/auth.js ../fixtures/auth-provenance-child.js ../../server/

// test-local preload (developer-only; never shipped, never loaded by a
// product process).
//
// It exists for ONE purpose: let an end-to-end test observe the ACTUAL
// createMemdaSupervisor child-env construction (producer side of the single
// effective Memda service token) without disabling the hermetic launch guard
// and without starting a real Memda daemon.
//
// Loaded with `--require` into the CTM child that tests/helpers/server-fixture.js
// boots. It is inert unless the test created its manifest and pointed
// TEST_AUTH_FIXTURE_MANIFEST at it — the sealed test process that merely
// `require()`s this file for its constants installs nothing.
//
// What it does, and nothing more:
//   * admits ONE explicitly test-created operation root (see admitFixtureManifest:
//     canonical non-aliased root, private 0700, current uid, real parent, fixed
//     manifest/diagnostics leaves under that same root, owned fixture module,
//     distinct non-primary leased ports, owned storage/cache inputs) — every
//     check runs BEFORE any factory or spawn effect;
//   * wraps the module's own exported createMemdaSupervisor (the cache entry
//     server.js destructures from), keeping the ORIGINAL isDisabled callback,
//     config, token and environment;
//   * injects only the seams the factory already documents —
//     spawnProcess/orphanReapEnabled/processOps/nativeDeps — so the returned
//     product is the real one and `bootStart()` stays disabled;
//   * invokes the product's existing `spawnMemda('test-auth-fixture')` ONCE, to
//     exercise real child-env construction through a process it fully owns;
//   * refuses every other supervisor spawn (a second call is a hard failure),
//     and launches only process.execPath + the owned fixture module — never
//     agent.js, a branded runtime, a shell, npm, a service command or an
//     autonomous worker;
//   * observes that owned ChildProcess's ACTUAL close (code/signal) and publishes
//     every observation atomically through one finite fixture-only diagnostics
//     owner that holds the admitted root descriptor + exact dev/ino and rechecks
//     them before every write and every spawn/factory effect: the full JSON
//     payload goes to an unpredictably named, exclusively created, identity-
//     verified private 0600 scratch which is renamed over the fixed diagnostics
//     leaf, so a reader can never observe a torn record and no foreign, replaced
//     or unverified object is ever removed;
//   * never writes a token, a log line or a raw header value.

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { spawn } = require('node:child_process');

const MANIFEST_ENV = 'TEST_AUTH_FIXTURE_MANIFEST';
const FIXTURE_DIR = path.join(__dirname, '..', 'fixtures');
const FIXTURE_MODULE = path.join(FIXTURE_DIR, 'auth-provenance-child.js');
// The FIXED leaf names inside the test-created operation root.
const MANIFEST_LEAF = 'test-auth-fixture-manifest.json';
const DIAGNOSTICS_LEAF = 'test-auth-diagnostics.json';
// The user's live primary instance — never a fixture port.
const PRIMARY_PORTS = new Set([3456, 3457]);
// Group/other permission bits: the operation root is 0700, its records 0600.
const SHARED_MODE_MASK = 0o077;
// Storage/cache inputs the composition hands the CTM child. HOME and CTM_DATA_DIR
// are test-created inside the operation root; the XDG_*/MEMDA_* names are
// inherited from the sanctioned hermetic run root (tools/lib-test-env.js).
const OWNED_ROOT_INPUT_KEYS = Object.freeze(['HOME', 'CTM_DATA_DIR']);
const HERMETIC_ROOT_INPUT_KEYS = Object.freeze([
  'XDG_CACHE_HOME', 'XDG_DATA_HOME', 'XDG_CONFIG_HOME', 'XDG_STATE_HOME', 'MEMDA_DATA_DIR',
]);

function sha256(value) {
  return crypto.createHash('sha256').update(String(value === undefined || value === null ? '' : value)).digest('hex');
}

function inside(root, candidate) {
  const relative = path.relative(root, candidate);
  return relative !== '' && !relative.startsWith(`..${path.sep}`) && relative !== '..' && !path.isAbsolute(relative);
}

function refuse(subject) {
  const error = new Error(`fixture manifest refused: ${subject}`);
  error.code = 'TEST_AUTH_MANIFEST_REFUSED';
  return error;
}

function diagnosticsRefusal(subject) {
  const error = new Error(`fixture diagnostics refused: ${subject}`);
  error.code = 'TEST_AUTH_DIAGNOSTICS_REFUSED';
  return error;
}

// Read-only admission converts EVERY source filesystem/JSON failure into ONE
// typed refusal carrying a bounded subject — never a raw parser message, path or
// token. A refusal raised inside `fn` is preserved as-is.
function guarded(subject, fn) {
  try {
    return fn();
  } catch (error) {
    if (error && error.code === 'TEST_AUTH_MANIFEST_REFUSED') throw error;
    throw refuse(subject);
  }
}

function assertFixturePort(subject, value) {
  if (!Number.isInteger(value) || value < 1 || value > 65535) {
    throw refuse(`${subject} must be an integer in 1..65535 (got ${JSON.stringify(value)})`);
  }
  if (PRIMARY_PORTS.has(value)) throw refuse(`${subject} must not be a live primary port (${value})`);
  return value;
}

// Purely read-only admission of the test-created fixture manifest. Exported so the
// e2e test can exercise the NEGATIVE cases (manifest outside the operation root,
// output alias, unsafe/duplicate ports, non-owned fixture module, world-readable
// root) without booting anything: it writes nothing, binds nothing and spawns
// nothing, so a refusal is provably free of side effects.
function admitFixtureManifest({ manifestPath, env = process.env } = {}) {
  const rawPath = String(manifestPath || '');
  if (!path.isAbsolute(rawPath)) throw refuse('manifest path must be absolute');
  const manifestStat = guarded('manifest must be an existing regular non-symlink file', () => {
    const stat = fs.lstatSync(rawPath);
    if (stat.isSymbolicLink() || !stat.isFile()) throw refuse('manifest must be a regular non-symlink file');
    return stat;
  });
  if (typeof process.getuid === 'function' && manifestStat.uid !== process.getuid()) {
    throw refuse('manifest must be owned by the current uid');
  }
  if ((manifestStat.mode & SHARED_MODE_MASK) !== 0) throw refuse('manifest must be private (0600)');
  const resolvedManifest = guarded('manifest path cannot be resolved', () => fs.realpathSync(rawPath));
  const manifest = guarded('manifest is not readable JSON', () => {
    const parsed = JSON.parse(fs.readFileSync(resolvedManifest, 'utf8'));
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw refuse('manifest must be a JSON object');
    return parsed;
  });

  const operationRoot = String(manifest.operationRoot || '');
  if (!path.isAbsolute(operationRoot)) throw refuse('operationRoot must be an absolute path');
  // Canonical root identity: the manifest must name the REAL root (so a /var vs
  // /private/var alias, or any symlinked spelling, is refused rather than
  // silently matched lexically) and must itself be the fixed leaf inside it.
  guarded('operationRoot cannot be resolved', () => {
    if (fs.realpathSync(operationRoot) !== operationRoot) {
      throw refuse('operationRoot must be its own canonical, non-aliased path');
    }
  });
  if (resolvedManifest !== path.join(operationRoot, MANIFEST_LEAF)) {
    throw refuse(`manifest must be the fixed leaf ${MANIFEST_LEAF} inside operationRoot`);
  }
  const rootStat = guarded('operationRoot must be a readable real directory', () => {
    const stat = fs.lstatSync(operationRoot, { bigint: true });
    if (stat.isSymbolicLink() || !stat.isDirectory()) throw refuse('operationRoot must be a real directory');
    return stat;
  });
  if ((rootStat.mode & 0o077n) !== 0n) throw refuse('operationRoot must be private (0700)');
  if (typeof process.getuid === 'function' && rootStat.uid !== BigInt(process.getuid())) {
    throw refuse('operationRoot must be owned by the current uid');
  }
  const parentStat = guarded('operationRoot parent must be readable', () => fs.lstatSync(path.dirname(operationRoot)));
  if (parentStat.isSymbolicLink() || !parentStat.isDirectory()) {
    throw refuse('operationRoot parent must be a real, non-symlink directory');
  }
  // The exact dev/ino admitted here is returned as DATA for the fixture-only
  // diagnostics owner. Admission itself stays read-only, holds no descriptor and
  // grants no filesystem authority.
  const rootIdentity = Object.freeze({ dev: rootStat.dev, ino: rootStat.ino });

  // The ONE output this fixture may write: the fixed diagnostics leaf in the SAME
  // operation root — never an arbitrary file under temp.
  const declaredDiagnostics = path.join(operationRoot, DIAGNOSTICS_LEAF);
  if (path.resolve(String(manifest.diagnosticsPath || '')) !== declaredDiagnostics) {
    throw refuse(`diagnosticsPath must be exactly ${DIAGNOSTICS_LEAF} inside operationRoot`);
  }
  // lstat with explicit ENOENT handling — existsSync would silently skip a
  // dangling alias occupying the fixed leaf.
  const outputStat = guarded('an existing diagnostics record must be readable', () => {
    try {
      return fs.lstatSync(declaredDiagnostics, { bigint: true });
    } catch (error) {
      if (error && error.code === 'ENOENT') return null;
      throw error;
    }
  });
  if (outputStat !== null) {
    if (outputStat.isSymbolicLink() || !outputStat.isFile()) throw refuse('an existing diagnostics record must be a regular non-link file');
    if ((outputStat.mode & 0o077n) !== 0n) throw refuse('an existing diagnostics record must be private (0600)');
    if (typeof process.getuid === 'function' && outputStat.uid !== BigInt(process.getuid())) {
      throw refuse('an existing diagnostics record must be owned by the current uid');
    }
  }

  // The ONE module this fixture may ever launch: the owned repository fixture.
  // No arbitrary module, provider or user file can be substituted. The declared
  // argument is compared to the exact fixed path BEFORE any realpath resolution,
  // so a missing or foreign module path is a bounded refusal, not a raw ENOENT.
  const declaredModule = String(manifest.fixtureModule || '');
  if (declaredModule !== FIXTURE_MODULE) {
    throw refuse(`fixtureModule must be exactly the owned fixture ${FIXTURE_MODULE}`);
  }
  const fixtureModule = guarded('fixtureModule cannot be resolved to a real file', () => fs.realpathSync(declaredModule));
  const fixtureDir = guarded('the owned fixture directory cannot be resolved', () => fs.realpathSync(FIXTURE_DIR));
  const fixtureModuleReal = guarded('the owned fixture module cannot be resolved', () => fs.realpathSync(FIXTURE_MODULE));
  if (fixtureModule !== fixtureModuleReal || !inside(fixtureDir, fixtureModule)) {
    throw refuse(`fixtureModule must be the owned fixture ${FIXTURE_MODULE}`);
  }

  // Finite fields, before any factory or spawn effect.
  assertFixturePort('childPort', manifest.childPort);
  assertFixturePort('ctmPort', manifest.ctmPort);
  if (manifest.childPort === manifest.ctmPort) throw refuse('childPort and ctmPort must be distinct');
  for (const key of ['probePath', 'settlePath']) {
    const value = manifest[key];
    if (typeof value !== 'string' || !value.startsWith('/') || value.length > 256) {
      throw refuse(`${key} must be a bounded absolute path`);
    }
  }
  if (manifest.probePath === manifest.settlePath) throw refuse('probePath and settlePath must differ');
  if (typeof manifest.remoteOrigin !== 'string' || !manifest.remoteOrigin) throw refuse('remoteOrigin is required');

  // Storage/cache inputs: the owned-root names must live inside THIS operation
  // root; the inherited hermetic names must live inside the sanctioned run root
  // (never a guess about the host temp directory's alias spelling).
  const envValue = (key) => (Object.prototype.hasOwnProperty.call(env, key) && env[key] !== undefined
    ? String(env[key])
    : '');
  for (const key of OWNED_ROOT_INPUT_KEYS) {
    const value = envValue(key);
    if (!value) throw refuse(`${key} must be set for the owned composition`);
    const resolved = guarded(`${key} cannot be resolved`, () => fs.realpathSync(value));
    if (resolved !== operationRoot && !inside(operationRoot, resolved)) {
      throw refuse(`${key} must live inside the operation root`);
    }
  }
  const hermeticRootRaw = envValue('CTM_TEST_TMP_ROOT');
  const hermeticRoot = hermeticRootRaw ? guarded('CTM_TEST_TMP_ROOT cannot be resolved', () => fs.realpathSync(hermeticRootRaw)) : '';
  for (const key of HERMETIC_ROOT_INPUT_KEYS) {
    const value = envValue(key);
    if (!value) continue;
    const resolved = guarded(`${key} cannot be resolved`, () => fs.realpathSync(value));
    if (resolved === operationRoot || inside(operationRoot, resolved)) continue;
    if (hermeticRoot && (resolved === hermeticRoot || inside(hermeticRoot, resolved))) continue;
    throw refuse(`${key} must live inside the operation root or the sanctioned hermetic run root`);
  }

  return { ...manifest, manifestPath: resolvedManifest, operationRoot, fixtureModule, diagnosticsPath: declaredDiagnostics, rootIdentity };
}

// The ONE finite fixture diagnostics owner (developer-only, never a product API).
//
// It holds the ADMITTED operation root's own descriptor plus the exact dev/ino
// admission observed, rechecks both before every write and before every
// spawn/factory effect, and publishes the complete record through an
// identity-verified private scratch file followed by one rename. Every failure
// path is bounded: nothing foreign, replaced or unverified is ever removed, an
// unproven descriptor close is retained rather than retried, and no numeric
// retry exists. This is cooperative check/use discipline inside one test fixture
// — it is not, and does not claim to be, hostile same-uid race freedom.
function createFixtureDiagnosticsOwner(admitted, { fsOps = fs, randomBytes = crypto.randomBytes } = {}) {
  if (!admitted || typeof admitted !== 'object' || typeof admitted.operationRoot !== 'string' || !admitted.operationRoot) {
    throw diagnosticsRefusal('an admitted operation root is required');
  }
  if (typeof admitted.diagnosticsPath !== 'string' || !admitted.diagnosticsPath) {
    throw diagnosticsRefusal('an admitted diagnostics leaf is required');
  }
  const held = admitted.rootIdentity;
  if (!held || typeof held.dev !== 'bigint' || typeof held.ino !== 'bigint') {
    throw diagnosticsRefusal('the admitted root identity is required');
  }
  const rootPath = admitted.operationRoot;
  const finalPath = admitted.diagnosticsPath;
  const currentUid = typeof process.getuid === 'function' ? BigInt(process.getuid()) : null;

  let rootFd = null;
  let closed = false;
  const settleFailures = [];

  // Exactly one close attempt per acquired descriptor, on every terminal path.
  const closeOnce = () => {
    if (closed) return;
    closed = true;
    if (rootFd === null) return;
    const fd = rootFd;
    rootFd = null;
    try { fsOps.closeSync(fd); } catch (error) { settleFailures.push(error); }
  };

  // The original held root, rechecked live: the descriptor must still name the
  // admitted directory AND the spelling must still resolve to that same object.
  const recheckRoot = () => {
    if (rootFd === null) throw diagnosticsRefusal('the diagnostics owner is closed');
    const live = fsOps.fstatSync(rootFd, { bigint: true });
    if (live.dev !== held.dev || live.ino !== held.ino) {
      throw diagnosticsRefusal('the held operation root is no longer the admitted directory');
    }
    let current = null;
    try {
      current = fsOps.lstatSync(rootPath, { bigint: true });
    } catch {
      throw diagnosticsRefusal('the operation root is no longer readable');
    }
    if (current.dev !== held.dev || current.ino !== held.ino) throw diagnosticsRefusal('the operation root was replaced');
    if (current.isSymbolicLink() || !current.isDirectory()) throw diagnosticsRefusal('the operation root is no longer a real directory');
    return true;
  };

  try {
    rootFd = fsOps.openSync(rootPath, 'r');
    const opened = fsOps.fstatSync(rootFd, { bigint: true });
    if (opened.dev !== held.dev || opened.ino !== held.ino) {
      throw diagnosticsRefusal('the opened operation root is not the admitted directory');
    }
    recheckRoot();
  } catch (error) {
    // A factory refusal settles exactly what it opened, once, without retry.
    closeOnce();
    throw error;
  }
  process.once('exit', closeOnce);

  // The fixed leaf must be a real current-uid 0600 regular non-link file, or
  // absent, before the first publication and before every replacement.
  const assertFinalLeaf = () => {
    let leaf = null;
    try {
      leaf = fsOps.lstatSync(finalPath, { bigint: true });
    } catch (error) {
      if (error && error.code === 'ENOENT') return;
      throw diagnosticsRefusal('the diagnostics leaf cannot be read');
    }
    if (leaf.isSymbolicLink() || !leaf.isFile()) throw diagnosticsRefusal('the diagnostics leaf is not a regular non-link file');
    if ((leaf.mode & 0o777n) !== 0o600n) throw diagnosticsRefusal('the diagnostics leaf is not private (0600)');
    if (currentUid !== null && leaf.uid !== currentUid) throw diagnosticsRefusal('the diagnostics leaf is not owned by the current uid');
  };

  const publish = (record) => {
    recheckRoot();
    const bytes = Buffer.from(`${JSON.stringify(record, null, 2)}\n`);
    assertFinalLeaf();

    // Unpredictable, same-parent scratch: a nonce-derived name in the admitted
    // root. Occupying another process's abandoned name is never treated as ours.
    const nonce = Buffer.from(randomBytes(16)).toString('hex');
    const scratchPath = path.join(rootPath, `.${path.basename(finalPath)}.${nonce}.tmp`);
    let fd = null;
    let ownScratch = false;
    let created = null;
    let closeAttempted = false;
    let closeUnproven = false;
    const failures = [];

    const removeOwnScratch = () => {
      if (!ownScratch) return;
      ownScratch = false;
      // The captured leaf inode is cleanup authority only under the ORIGINAL
      // admitted root, including when a replacement root contains a hard link
      // to that same inode. An unreadable/replaced root retains the scratch.
      try {
        recheckRoot();
      } catch {
        failures.push(diagnosticsRefusal('the original operation root cannot be verified; the scratch is retained'));
        return;
      }
      if (created === null) {
        failures.push(diagnosticsRefusal('the scratch identity was never verified; retained'));
        return;
      }
      let current = null;
      try {
        current = fsOps.lstatSync(scratchPath, { bigint: true });
      } catch (error) {
        if (error && error.code === 'ENOENT') return;
        failures.push(error);
        return;
      }
      // A replaced leaf is never this call's own scratch: retain, never remove.
      if (current.dev !== created.dev || current.ino !== created.ino) {
        failures.push(diagnosticsRefusal('the scratch was replaced; retained'));
        return;
      }
      try {
        fsOps.unlinkSync(scratchPath);
      } catch (error) {
        // Cleanup is secondary: abandon still carries its original primary
        // first, together with this unresolved cleanup obligation.
        failures.push(error);
      }
    };

    const abandon = (error) => {
      if (fd !== null) {
        if (!closeAttempted) {
          closeAttempted = true;
          try { fsOps.closeSync(fd); } catch (closeError) { closeUnproven = true; failures.push(closeError); }
        } else {
          closeUnproven = true;
        }
      }
      if (closeUnproven) {
        // An ambiguous close is never retried, and its scratch is never removed.
        failures.push(diagnosticsRefusal('the scratch descriptor close is unproven; the scratch is retained'));
      } else {
        removeOwnScratch();
      }
      if (failures.length) throw new AggregateError([error, ...failures], 'fixture diagnostics publication failed');
      throw error;
    };

    try {
      try {
        fd = fsOps.openSync(scratchPath, 'wx', 0o600);
      } catch (error) {
        if (error && error.code === 'EEXIST') {
          throw diagnosticsRefusal('the scratch name is occupied by another object; nothing was removed');
        }
        throw error;
      }
      ownScratch = true;
      // Capture THIS writer's exact identity from the descriptor immediately,
      // before any byte of the record is written.
      created = fsOps.fstatSync(fd, { bigint: true });
      fsOps.writeFileSync(fd, bytes);
      closeAttempted = true;
      fsOps.closeSync(fd);
      fd = null;
      const prepared = fsOps.lstatSync(scratchPath, { bigint: true });
      if (prepared.dev !== created.dev || prepared.ino !== created.ino) {
        throw diagnosticsRefusal('the scratch identity changed before publication');
      }
      assertFinalLeaf();
      recheckRoot();
      // The one mutable step: a completed, identity-verified scratch becomes the
      // fixed leaf. An already-open reader keeps its complete previous bytes.
      fsOps.renameSync(scratchPath, finalPath);
      ownScratch = false;
    } catch (error) {
      abandon(error);
    }
    return record;
  };

  return { publish, recheckRoot, close: closeOnce, settleFailures };
}

function install() {
  const manifest = admitFixtureManifest({ manifestPath: process.env[MANIFEST_ENV] });
  const diagnostics = {
    operationRootMode: fs.lstatSync(manifest.operationRoot).mode & 0o777,
    childPort: manifest.childPort,
    ctmPort: manifest.ctmPort,
    spawnAttempts: 0,
    spawnViolations: [],
    childPid: null,
    childReady: false,
    childClosed: false,
    childExitCode: null,
    childSignal: null,
    childEnvTokenDigest: null,
    constructorTokenDigest: null,
    explicitEnvTokenPresent: Boolean(process.env.MEMDA_API_TOKEN),
    originalIsDisabled: null,
    requestedCommandIsAbsolute: null,
    requestedArgvIsMemdaAgent: null,
    bootStartInvoked: false,
  };

  // The owner holds the admitted operation root and publishes every observation
  // atomically: full prepared bytes into an identity-verified private 0600
  // scratch, then one rename over the fixed leaf. It never removes a foreign,
  // replaced or unverified object, and it rechecks the held root before every
  // publication and every effect below.
  const owner = createFixtureDiagnosticsOwner(manifest);
  const publishDiagnostics = () => owner.publish(diagnostics);

  // The ONLY spawn this preload ever performs: process.execPath + the owned
  // fixture, with the env the real supervisor just assembled. Anything else is a
  // hard failure the test asserts on, never a silent substitution.
  function spawnOwnedFixture(command, args, options) {
    diagnostics.spawnAttempts += 1;
    const env = (options && options.env) || {};
    const violation = (reason) => {
      diagnostics.spawnViolations.push(reason);
      const error = new Error(`fixture refused supervisor spawn: ${reason}`);
      error.code = 'TEST_AUTH_UNEXPECTED_SPAWN';
      // The refusal above is the primary failure; a refused publication must
      // never replace it with an untyped error.
      try { publishDiagnostics(); } catch { /* the refusal is primary */ }
      return error;
    };
    if (diagnostics.spawnAttempts > 1) throw violation('more than one supervisor spawn');
    // Every spawn effect rechecks the ORIGINAL held root first, so an observed
    // root replacement refuses before anything is launched.
    try { owner.recheckRoot(); } catch { throw violation('the operation root identity changed before spawn'); }
    diagnostics.requestedCommandIsAbsolute = path.isAbsolute(String(command || ''));
    diagnostics.requestedArgvIsMemdaAgent = String((args || [])[0] || '').endsWith(`${path.sep}agent.js`);
    if (!diagnostics.requestedCommandIsAbsolute) throw violation('requested command is not an absolute path');
    if (!diagnostics.requestedArgvIsMemdaAgent) throw violation('requested argv is not the Memda agent entry');
    if (String(env.MEMDA_PORT) !== String(manifest.childPort)) throw violation(`MEMDA_PORT ${env.MEMDA_PORT}`);
    if (String(env.CTM_PORT) !== String(manifest.ctmPort)) throw violation(`CTM_PORT ${env.CTM_PORT}`);
    if (typeof env.MEMDA_API_TOKEN !== 'string' || !env.MEMDA_API_TOKEN) throw violation('missing child service token');
    diagnostics.childEnvTokenDigest = sha256(env.MEMDA_API_TOKEN);

    const child = spawn(process.execPath, [manifest.fixtureModule], {
      cwd: options && options.cwd,
      env,
      stdio: ['ignore', 'pipe', 'pipe'],
      detached: false,
    });
    diagnostics.childPid = child.pid;
    // Register BOTH observers before anything can shut this child down or read the
    // record, so the close boundary can never race the teardown.
    child.once('close', (code, signal) => {
      diagnostics.childClosed = true;
      diagnostics.childExitCode = code === undefined ? null : code;
      diagnostics.childSignal = signal === undefined ? null : signal;
      publishDiagnostics();
    });
    child.once('error', (error) => {
      diagnostics.childSpawnError = String((error && error.code) || 'child_error');
      publishDiagnostics();
    });
    // Drain both pipes (so nothing keeps this process alive) and keep only the
    // fixture's own readiness boolean — never a log line, never a token.
    if (child.stdout) {
      child.stdout.setEncoding('utf8');
      child.stdout.on('data', (chunk) => {
        if (String(chunk).includes('TEST_AUTH_FIXTURE_READY')) {
          diagnostics.childReady = true;
          publishDiagnostics();
        }
      });
    }
    if (child.stderr) child.stderr.resume();
    publishDiagnostics();
    return child;
  }

  // Inert, explicitly finite seams. kill() reports ESRCH for EVERY pid/signal —
  // the fixture never signals anything (its owned child settles through its own
  // authenticated fixture route), and a harmless return value would tell the
  // supervisor that an arbitrary pid is still alive. Discovery seams return
  // nothing, so no foreign pid can ever be found, let alone signalled.
  const inertProcessOps = {
    pid: process.pid,
    kill: (pid) => {
      const error = new Error(`fixture does not signal pid ${pid}`);
      error.code = 'ESRCH';
      throw error;
    },
    getProcessUptime: async () => null,
    listPidsWithPpid: async () => [],
    findListeningPidsByExactCommand: () => [],
  };
  const inertNativeDeps = {
    check: async () => ({ ok: true, message: 'test-auth fixture: native dependencies not probed' }),
    rebuild: async () => ({ ok: true, message: 'test-auth fixture: native rebuild not run' }),
    shouldRebuild: () => false,
  };

  const supervisor = require('../../lib/memda-supervisor.js');
  const originalFactory = supervisor.createMemdaSupervisor;
  if (typeof originalFactory !== 'function') throw new Error('preload could not find createMemdaSupervisor');

  let spawned = false;
  supervisor.createMemdaSupervisor = function preloadFactory(options = {}) {
    // The factory is an effect: recheck the held root before it runs anything.
    try { owner.recheckRoot(); } catch { throw refuse('the fixture operation root is no longer the admitted directory'); }
    // The ORIGINAL production disabled callback (CTM_TEST_HERMETIC=1 → true) is
    // passed through untouched: nothing here clears hermetic mode or opts the
    // daemon in.
    diagnostics.originalIsDisabled = typeof options.isDisabled === 'function' ? Boolean(options.isDisabled()) : null;
    diagnostics.constructorTokenDigest = sha256(options.memdaToken);
    // The wiring must match the admitted leases BEFORE the factory runs.
    if (String(options.memdaPort) !== String(manifest.childPort) || String(options.ctmPort) !== String(manifest.ctmPort)) {
      diagnostics.spawnViolations.push(`factory ports ${options.ctmPort}/${options.memdaPort}`);
      const error = new Error('fixture refused a factory wired to different ports than the manifest leases');
      error.code = 'TEST_AUTH_MANIFEST_REFUSED';
      try { publishDiagnostics(); } catch { /* the refusal is primary */ }
      throw error;
    }
    publishDiagnostics();
    const product = originalFactory({
      ...options,
      orphanReapEnabled: () => false,
      processOps: inertProcessOps,
      nativeDeps: inertNativeDeps,
      spawnProcess: spawnOwnedFixture,
    });
    if (typeof product.bootStart === 'function') {
      const originalBootStart = product.bootStart;
      product.bootStart = function fixtureBootStart(...args) {
        diagnostics.bootStartInvoked = true;
        publishDiagnostics();
        return originalBootStart.apply(product, args);
      };
    }
    if (!spawned && typeof product.spawnMemda === 'function') {
      spawned = true;
      product.spawnMemda('test-auth-fixture');
    }
    publishDiagnostics();
    return product;
  };
}

if (process.env[MANIFEST_ENV]) install();

module.exports = {
  DIAGNOSTICS_LEAF,
  FIXTURE_DIR,
  FIXTURE_MODULE,
  MANIFEST_ENV,
  MANIFEST_LEAF,
  PRELOAD_PATH: __filename,
  admitFixtureManifest,
  createFixtureDiagnosticsOwner,
};
