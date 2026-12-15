'use strict';

const fs = require('fs');
const path = require('path');
const { execFile } = require('child_process');

// The ONE canonical managed-runtime reader/verifier and the ONE PUBLIC child environment.
// Everything about "which runtime does this root declare, and is it still the one we admitted" lives
// there; this module never re-implements a role rule, a policy validator, a selector or a registry.
const {
  assertContextSelection,
  readExpectedManagedRuntimeContext,
  readInstalledRuntimeMetadata,
  verifyManagedRuntimeContextAsync,
} = require('@memda/shared/managed-runtime.js');
const { publicRuntimeNpmEnv } = require('@memda/shared/public-runtime.js');
// The workspace-aware node_modules inspection (every root npm could write) lives in its own module so
// this file stays under its size ceiling; it is re-exported below so existing callers are unchanged.
const { inspectMemdaNodeModules } = require('./npm-workspace-node-modules.js');

const MEMDA_NATIVE_DEPENDENCIES = Object.freeze([
  'better-sqlite3',
  'sqlite-vec',
  'tree-sitter-bash',
]);

// This module's OWN fixed repository/installation root: `packages/ctm/lib/memda-native-health.js`
// -> `<root>`. Its own `memdaRuntime` role is what decides whether a repair target that carries no
// readable managed metadata AT ALL may still be treated as a SOURCE checkout (see resolveRepairTarget).
const OWN_CODE_ROOT = path.resolve(__dirname, '..', '..', '..');

// The npm subcommands the reviewed PUBLIC script policy applies to. `install`, `ci` and `rebuild` are
// the applicable dependency commands; the SOURCE lane keeps its own 11.6 semantics and never receives
// a flag only the qualified 11.19 runner understands.
const PUBLIC_STRICT_SCRIPT_COMMANDS = Object.freeze(['install', 'ci', 'rebuild']);

// Fixed refusal codes/messages. A code is a LABEL this owner authors -- never caller text, a parser
// message or an OS error string -- so a caller can branch on it without reading a host path.
const ROLE_REFUSED_CODE = 'native_dependency_runtime_role_refused';
const RUNTIME_UNVERIFIED_CODE = 'native_dependency_runtime_unverified';
const RUNTIME_CHANGED_CODE = 'native_dependency_runtime_changed';
const REPAIR_UNVERIFIED_CODE = 'native_dependency_repair_unverified';

function safeRealpath(value) {
  try { return fs.realpathSync.native ? fs.realpathSync.native(value) : fs.realpathSync(value); } catch {}
  return '';
}

const NATIVE_CHECK_SCRIPT = `
const checked = ${JSON.stringify(MEMDA_NATIVE_DEPENDENCIES)};
function done(ok, payload) {
  const base = {
    ok,
    node: {
      execPath: process.execPath,
      version: process.version,
      modules: process.versions.modules || '',
      platform: process.platform,
      arch: process.arch
    }
  };
  process.stdout.write(JSON.stringify(Object.assign(base, payload || {})));
  process.exit(ok ? 0 : 42);
}
try {
  const Database = require('better-sqlite3');
  const db = new Database(':memory:');
  const quick = db.pragma('quick_check');
  let sqliteVec = 'not_checked';
  let treeSitterBash = 'not_checked';
  try {
    const vec = require('sqlite-vec');
    if (vec && typeof vec.load === 'function') {
      vec.load(db);
      sqliteVec = 'loaded';
    } else {
      sqliteVec = 'present';
    }
  } catch (err) {
    throw new Error('sqlite-vec failed: ' + err.message);
  } finally {
    try { db.close(); } catch {}
  }
  try {
    require('tree-sitter-bash');
    treeSitterBash = 'loaded';
  } catch (err) {
    throw new Error('tree-sitter-bash failed: ' + err.message);
  }
  done(true, {
    checked,
    sqlite: { quick_check: quick && quick[0] ? quick[0].quick_check : 'unknown' },
    sqlite_vec: sqliteVec,
    tree_sitter_bash: treeSitterBash
  });
} catch (err) {
  done(false, {
    checked,
    error: {
      name: err && err.name || 'Error',
      code: err && err.code || '',
      message: err && err.message || String(err || '')
    }
  });
}
`;

function execFileJson(file, args, options = {}) {
  const execFileImpl = options.execFileImpl || execFile;
  return new Promise((resolve) => {
    execFileImpl(file, args, {
      cwd: options.cwd,
      env: options.env || process.env,
      timeout: options.timeoutMs || 5000,
      maxBuffer: 1024 * 1024,
    }, (err, stdout, stderr) => {
      resolve({
        err,
        stdout: String(stdout || ''),
        stderr: String(stderr || ''),
        code: err && typeof err.code !== 'undefined' ? err.code : 0,
        signal: err && err.signal || null,
        // execFile reports its own timeout only as a killed child ("Command failed: ..."), with no
        // "timed out" text, so name it here; an output-limit kill carries its own code.
        timedOut: Boolean(err && err.killed && err.code !== 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER'),
      });
    });
  });
}

function classifyNativeDependencyError(message, code = '') {
  const text = String(message || '');
  if (/NODE_MODULE_VERSION/i.test(text) || /compiled against a different Node\.js version/i.test(text)) {
    return 'native_dependency_abi_mismatch';
  }
  if (/Cannot find module/i.test(text) || code === 'MODULE_NOT_FOUND') {
    return 'native_dependency_missing';
  }
  if (/ERR_DLOPEN_FAILED|dlopen|invalid ELF|mach-o|was built for/i.test(text) || code === 'ERR_DLOPEN_FAILED') {
    return 'native_dependency_load_failed';
  }
  if (/timed out/i.test(text)) return 'native_dependency_check_timeout';
  return 'native_dependency_failed';
}

function parseJsonOutput(stdout) {
  const text = String(stdout || '').trim();
  if (!text) return null;
  try {
    return JSON.parse(text.split(/\r?\n/).filter(Boolean).pop());
  } catch {
    return null;
  }
}

function normalizeNativeHealth(raw, fallbackMessage = '') {
  const payload = raw && typeof raw === 'object' ? raw : {};
  if (payload.ok) {
    return {
      ok: true,
      code: 'ok',
      message: 'Memda native dependencies are loadable.',
      checked: payload.checked || [],
      node: payload.node || {},
      sqlite: payload.sqlite || {},
      sqlite_vec: payload.sqlite_vec || '',
      tree_sitter_bash: payload.tree_sitter_bash || '',
      rebuild_attempted: false,
    };
  }

  const error = payload.error || {};
  const message = error.message || fallbackMessage || 'Memda native dependency check failed.';
  const code = classifyNativeDependencyError(message, error.code);
  return {
    ok: false,
    code,
    message,
    checked: payload.checked || MEMDA_NATIVE_DEPENDENCIES,
    node: payload.node || {},
    error: {
      name: error.name || 'Error',
      code: error.code || '',
      message,
    },
    rebuild_hint: `npm rebuild ${MEMDA_NATIVE_DEPENDENCIES.join(' ')} --loglevel=warn`,
    rebuild_attempted: false,
  };
}

// The deps-doctor dimension — declared (package.json)
// dependency satisfaction, distinct from the native-module LOAD probe above.
// Resolved relative to THIS file's dir (`<repoRoot>/bin/deps-doctor.js`);
// shipped layouts that don't carry bin/ alongside packages/ctm/ skip
// with a note, never throw — this is a verify layer, its absence must never
// block a native-health check.
function defaultDepsDoctorCheckDeps() {
  try {
    const doctorPath = require('@memda/shared/repo-root').binScript('deps-doctor.js', __dirname);
    return require(doctorPath).checkDeps;
  } catch {
    return null;
  }
}

// Runs the deps-doctor dimension (best-effort) and returns a compact
// `{ ok, missing, invalid, names, note? }` summary to merge into the
// checkMemdaNativeDeps() verdict. Never throws.
function runDepsDoctorDimension(cwd, depsDoctorCheckDeps) {
  const checkDeps = depsDoctorCheckDeps === undefined ? defaultDepsDoctorCheckDeps() : depsDoctorCheckDeps;
  if (typeof checkDeps !== 'function') {
    return { ok: true, missing: 0, invalid: 0, names: [], note: 'deps-doctor not available, skipped' };
  }
  try {
    const verdict = checkDeps(cwd);
    const names = [
      ...(verdict.missing || []).map((m) => m.name),
      ...(verdict.invalid || []).map((i) => i.name),
    ];
    return {
      ok: !!verdict.ok,
      missing: (verdict.missing || []).length,
      invalid: (verdict.invalid || []).length,
      names,
      manifestHash: verdict.manifestHash || null,
    };
  } catch (err) {
    return { ok: true, missing: 0, invalid: 0, names: [], note: `deps-doctor threw, skipped: ${err && err.message}` };
  }
}

// `depsDoctorCheckDeps` is an injectable test seam for the
// deps-doctor dimension (pass a fake `checkDeps(cwd) -> verdict` fn, or
// `null` to force the "not available" skip path) — defaults to resolving
// the real tools/deps-doctor.js. Leave undefined in production callers.
// The preflight loads better-sqlite3, sqlite-vec and tree-sitter in a fresh Node. On a cold cache under
// heavy load that has been measured at about 7 s, so 5 s timed out on a healthy install.
const NATIVE_CHECK_TIMEOUT_MS = 30000;

async function checkMemdaNativeDeps({
  memdaDir,
  nodePath = process.execPath,
  execFileImpl = execFile,
  timeoutMs = NATIVE_CHECK_TIMEOUT_MS,
  depsDoctorCheckDeps = undefined,
} = {}) {
  const cwd = memdaDir || path.resolve(__dirname, '..', '..', 'agent');
  const nodeModules = inspectMemdaNodeModules(cwd);
  const result = await execFileJson(nodePath, ['-e', NATIVE_CHECK_SCRIPT], {
    cwd,
    execFileImpl,
    timeoutMs,
  });
  const payload = parseJsonOutput(result.stdout);
  const base = payload
    ? normalizeNativeHealth(payload, result.stderr || result.err?.message)
    : normalizeNativeHealth(null, (result.timedOut && `Native dependency check timed out after ${timeoutMs}ms.`)
      || result.stderr || result.err?.message || 'Native dependency check produced no JSON output.');

  const deps = runDepsDoctorDimension(cwd, depsDoctorCheckDeps);
  const doctorRan = !('note' in deps);

  // The native LOAD probe already failed — merge the deps dimension in for
  // visibility but never let a doctor pass upgrade an already-broken native
  // verdict to ok:true.
  if (!base.ok) {
    return { ...base, node_modules: nodeModules, deps };
  }

  // Native probe passed. Only when the doctor actually ran do we get to say
  // anything about DECLARED dependencies — an absent/thrown doctor must not
  // change the message (never overclaim, but also never underclaim when
  // the doctor legitimately couldn't run).
  if (doctorRan && !deps.ok) {
    return {
      ...base,
      node_modules: nodeModules,
      deps,
      ok: false,
      code: 'deps_incomplete',
      message: `Memda declared dependencies are incomplete${deps.names.length ? `: ${deps.names.join(', ')}` : ''}.`,
    };
  }

  return {
    ...base,
    node_modules: nodeModules,
    deps,
    message: doctorRan ? 'Memda native and declared dependencies verified.' : base.message,
  };
}

function shouldRebuildNativeDeps(health) {
  if (health?.node_modules?.shared) return false;
  return Boolean(health && !health.ok && [
    'native_dependency_abi_mismatch',
    'native_dependency_load_failed',
    'native_dependency_missing',
    // A declared dep missing from the
    // checkout (parse5) is exactly what `npm install` fixes. Without this
    // code NO automatic repair runs — the user
    // is shown a native-module failure that never happened.
    'deps_incomplete',
  ].includes(health.code));
}

function dependencyPackagePath(cwd, dependency) {
  return path.join(cwd, 'node_modules', ...dependency.split('/'), 'package.json');
}

function missingNativeDependencies(cwd) {
  return MEMDA_NATIVE_DEPENDENCIES.filter(dep => !fs.existsSync(dependencyPackagePath(cwd, dep)));
}

function normalizeNpmExecPath(value) {
  if (!value) return null;
  const resolved = path.resolve(value);
  if (path.basename(resolved) === 'npx-cli.js') {
    return path.join(path.dirname(resolved), 'npm-cli.js');
  }
  return resolved;
}

function npmCliCandidates(nodePath = process.execPath) {
  const binDir = path.dirname(nodePath);
  return [
    path.join(binDir, 'node_modules', 'npm', 'bin', 'npm-cli.js'),
    path.join(binDir, '..', 'lib', 'node_modules', 'npm', 'bin', 'npm-cli.js'),
    path.join(binDir, '..', 'libexec', 'lib', 'node_modules', 'npm', 'bin', 'npm-cli.js'),
    path.join(binDir, '..', '..', '..', '..', 'lib', 'node_modules', 'npm', 'bin', 'npm-cli.js'),
  ].map(candidate => path.resolve(candidate));
}

function resolveNpmRunner({ env = process.env, nodePath = process.execPath } = {}) {
  // Only trust the ambient npm_execpath when resolving npm for the SAME Node that
  // launched this process. When rebuilding native deps for a specific (possibly
  // different) target Node, that Node's own bundled npm must win — the ambient
  // npm_execpath points at whatever npm launched CTM (or the test runner) and
  // would rebuild against the wrong install/ABI.
  let resolvingForCurrentNode = true;
  try {
    resolvingForCurrentNode = path.resolve(nodePath) === path.resolve(process.execPath);
  } catch { resolvingForCurrentNode = true; }
  if (resolvingForCurrentNode) {
    const envPath = normalizeNpmExecPath(env.npm_execpath);
    if (envPath && fs.existsSync(envPath)) return { type: 'node-cli', path: envPath };
  }
  for (const candidate of npmCliCandidates(nodePath)) {
    if (fs.existsSync(candidate)) return { type: 'node-cli', path: candidate };
  }
  return { type: 'bin', path: 'npm' };
}

function npmChildEnv(nodePath = process.execPath) {
  const nodeDir = path.dirname(nodePath);
  return {
    ...process.env,
    PATH: [nodeDir, process.env.PATH || ''].filter(Boolean).join(path.delimiter),
    npm_config_update_notifier: 'false',
  };
}

/* ── The ONE repair runtime LANE ─────────────────────────────────────────────────────────
 *
 * A repair WRITES into a tree, so "which Node/npm does this write for" is a release decision, not a
 * caller preference. The lane is decided by the TARGET code root's OWN declared `memdaRuntime` role,
 * read as bounded DATA through the ONE canonical shared reader — never from an environment variable,
 * a caller-supplied path, a branded/notarized candidate, a version label or an ancestor walk:
 *
 *   * `public` — a shipped managed payload. The repair runs the EXACT retained RAW runtime and the
 *     co-located qualified npm runner that the shared reader admitted, after ONE fresh full proof,
 *     with the original admission snapshot re-checked before and after every command. No caller
 *     `nodePath`, `npm_execpath`, PATH npm, branded 25 runtime or controller runtime can redirect
 *     those effects.
 *   * `source` — an owner checkout. The historical behavior is kept verbatim: the repo pin guard,
 *     the caller's Node and its own/ambient npm, `npmChildEnv` and the old command spelling. A
 *     PUBLIC-only flag never reaches this lane.
 *
 * The target code root is the PHYSICAL parent of the physical Memda directory, so a worktree or a
 * release slot resolves to the root that actually owns the tree being repaired. A target whose own
 * role/receipt DATA is unusable is a REFUSAL — never a silent SOURCE fallback. The SOURCE
 * compatibility for a target that carries no managed metadata AT ALL (a legacy fixture, or a bare
 * scratch directory) is admissible only when THIS module's own fixed root declares the SOURCE role,
 * i.e. only when we are running from an owner checkout and were handed a directory that is not a
 * managed payload at all.
 */

function isAbsolutePath(value) {
  return typeof value === 'string' && value.length > 0 && path.isAbsolute(value);
}

/** One typed repair refusal, in the shape every caller of this module already consumes. */
function repairFailure(code, message, extra) {
  return { ok: false, code, message, ...(extra || {}) };
}

/** A failed command RESULT in the same shape `execFileJson` produces, so `runNpmForNode` callers
 *  that only look at `err`/`stdout` keep working without a second result vocabulary. */
function failedCommandResult(code, message) {
  const error = new Error(message);
  error.code = code;
  return { err: error, stdout: '', stderr: '', code, signal: null };
}

/** The FIXED manifest leaf name every managed root is read through. One literal, no caller path. */
const MANIFEST_FILE_NAME = 'package.json';

/**
 * Is the target code root's own manifest leaf DEMONSTRABLY ABSENT, inside a real directory?
 *
 * This is the ONLY fact that can license "this root declares nothing" when the bounded reader refuses
 * the manifest. Everything else is a presence proof: a regular file, a DIRECTORY, a symlink (dangling
 * included, since `lstat` never follows), a special node, an unreadable leaf, an oversized leaf and
 * any IO error that is not a plain ENOENT all report FALSE -- i.e. "this root declares something this
 * resolver cannot admit", which fails closed instead of silently promoting a broken managed root to
 * SOURCE repair. A non-ENOENT error is deliberately NOT an absence proof either.
 *
 * Read through the ASYNC fs API: this runs on the repair path, never on a client request path, and
 * keeping it async adds no synchronous IO site to the main-thread ledger.
 */
async function manifestLeafIsAbsent(codeRoot) {
  try {
    await fs.promises.lstat(path.join(codeRoot, MANIFEST_FILE_NAME));
    return false;
  } catch (error) {
    if (!error || error.code !== 'ENOENT') return false;
  }
  try {
    const root = await fs.promises.lstat(codeRoot);
    return root.isDirectory();
  } catch {
    return false;
  }
}

/**
 * Does the target code root's own manifest DECLARE a `memdaRuntime` role?
 *
 * A manifest this reader ADMITS is decided by its own DATA: a role key of any shape is a declaration,
 * and a valid ordinary object with no role key is the legacy "declares nothing" case that keeps SOURCE
 * compatibility. When the reader REFUSES the manifest it never says why, so presence is proved
 * independently on the FIXED leaf: only a demonstrable absence licenses "no declaration", and every
 * other outcome -- present, unreadable, unknown error -- is a declaration. No ancestor, caller-named
 * or environment-selected manifest is ever consulted.
 */
async function declaresRuntimeRole(codeRoot) {
  let admitted;
  try {
    admitted = readInstalledRuntimeMetadata(codeRoot);
  } catch {
    return !(await manifestLeafIsAbsent(codeRoot));
  }
  let parsed;
  try {
    parsed = JSON.parse(admitted.bytes.toString('utf8'));
  } catch {
    return true;
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return true;
  return Object.hasOwn(parsed, 'memdaRuntime');
}

/**
 * Resolve the runtime lane of ONE repair target. `memdaDir` is the Memda package directory (or any
 * directory below the code root that owns it); the code root is the PHYSICAL grandparent
 * (`<codeRoot>/packages/agent`).
 *
 * SOURCE compatibility for a target whose role DATA is unusable exists ONLY for a target that
 * declares NO managed role at all, AND only when this module's own fixed root is a SOURCE checkout.
 * A target that DECLARES a role it cannot substantiate -- a managed root with a missing/malformed
 * receipt, a wrong policy hash, an unreadable policy or an unknown role name -- is a refusal, and a
 * PUBLIC module never falls through to SOURCE whatever the target declares. A manifest that is
 * present in ANY form but cannot be admitted (oversized, a directory, a dangling link, unreadable) is
 * a declaration too, so it refuses rather than being repaired as an unmanaged checkout.
 *
 * Async because the presence proof above uses the async fs API; both callers (`runNpmForNode`,
 * `rebuildMemdaNativeDeps`) are already async.
 */
async function resolveRepairTarget(memdaDir) {
  const target = safeRealpath(memdaDir) || path.resolve(memdaDir);
  // The Memda package lives at <codeRoot>/packages/agent, so the code root is two levels up.
  const codeRoot = path.dirname(path.dirname(target));
  let ownRole = null;
  try { ownRole = readExpectedManagedRuntimeContext(OWN_CODE_ROOT).role; } catch { ownRole = null; }
  let context = null;
  try { context = readExpectedManagedRuntimeContext(codeRoot); } catch { context = null; }
  if (context !== null) {
    return Object.freeze({ lane: context.role, memdaDir: target, codeRoot, context, ownRole });
  }
  if (ownRole === 'source' && !(await declaresRuntimeRole(codeRoot))) {
    return Object.freeze({ lane: 'source', memdaDir: target, codeRoot, context: null, ownRole });
  }
  return Object.freeze({ lane: 'refused', memdaDir: target, codeRoot, context: null, ownRole });
}

/** The reviewed PUBLIC script policy, expressed ONLY on the commands it applies to. It is APPENDED
 *  (never substituted, so no caller arg is dropped) and `--ignore-scripts=false`/`--force`/allow-all
 *  are never generated: the effective ignore-scripts/script-approval configuration is respected, and
 *  a native that genuinely cannot build under it fails actionably below instead of being forced. */
function strictPublicArgs(args) {
  const list = Array.from(args);
  const command = typeof list[0] === 'string' ? list[0] : '';
  return PUBLIC_STRICT_SCRIPT_COMMANDS.includes(command) ? [...list, '--strict-allow-scripts'] : list;
}

/** Re-project the admitted context. Later reads COMPARE against the stored snapshot and never rebind
 *  it, so a moved/replaced runtime, npm CLI or metadata makes every further write refuse. */
function contextDrift(context) {
  try {
    assertContextSelection(context);
    return null;
  } catch {
    return new Error('managed runtime changed since it was admitted');
  }
}

/**
 * Run ONE repair command for an already-proved PUBLIC context: the EXACT retained raw runtime
 * (`capture.execPath`) with the EXACT bound co-located npm runner (`npmRunner.path`), under the ONE
 * PUBLIC child environment. The caller's `nodePath`/`npmRunner` are not parameters here at all, so no
 * caller-provided value can make a PUBLIC effect choose another Node.
 */
async function runPublicCommand({ context, cwd, args, execFileImpl, timeoutMs }) {
  const rawNode = context.capture === null ? null : context.capture.execPath;
  const npmRunner = context.npmRunner;
  const runnerPath = npmRunner === null ? null : npmRunner.path;
  const command = runnerPath === null ? '' : `node ${runnerPath} ${args.join(' ')}`;
  const runner = npmRunner === null
    ? null
    : { type: npmRunner.type, path: npmRunner.path, version: npmRunner.version };
  if (!isAbsolutePath(rawNode) || !isAbsolutePath(runnerPath)) {
    return {
      ...failedCommandResult(RUNTIME_UNVERIFIED_CODE,
        'the managed public runtime carries no absolute raw node/npm runner'),
      command,
      runner,
    };
  }
  // BEFORE the command: the write authority must still be the one that was admitted.
  if (contextDrift(context) !== null) {
    return {
      ...failedCommandResult(RUNTIME_CHANGED_CODE,
        'the managed runtime changed before this command ran, so it was not run'),
      command,
      runner,
    };
  }
  const result = await execFileJson(rawNode, [runnerPath, ...strictPublicArgs(args)], {
    cwd,
    env: publicRuntimeNpmEnv(rawNode),
    execFileImpl,
    timeoutMs,
  });
  // AFTER the command: a drift observed here invalidates THIS command's outcome (whatever it was),
  // and the caller stops -- no further write is attempted against a tree we no longer recognize.
  if (contextDrift(context) !== null) {
    return {
      ...failedCommandResult(RUNTIME_CHANGED_CODE,
        'the managed runtime changed while this command ran, so its outcome is not trusted and no further command was run'),
      command,
      runner,
      stdout: result.stdout,
      stderr: result.stderr,
      observed: { code: result.code, signal: result.signal },
    };
  }
  return { ...result, command, runner, lane: 'public' };
}

/** Run ONE command for the SOURCE lane: the historical resolution, verbatim (the caller's Node, its
 *  own or ambient npm, `npmChildEnv`). No PUBLIC-only flag and no managed-runtime bookend applies. */
async function runSourceCommand({ cwd, args, nodePath, execFileImpl, timeoutMs }) {
  const runner = resolveNpmRunner({ nodePath });
  const env = npmChildEnv(nodePath);
  if (runner.type === 'node-cli') {
    const result = await execFileJson(nodePath, [runner.path, ...args], {
      cwd, env, execFileImpl, timeoutMs,
    });
    return { ...result, command: `node ${runner.path} ${args.join(' ')}`, runner };
  }
  const result = await execFileJson('npm', args, { cwd, env, execFileImpl, timeoutMs });
  return { ...result, command: `npm ${args.join(' ')}`, runner };
}

async function runNpmForNode({
  cwd,
  args,
  nodePath = process.execPath,
  execFileImpl = execFile,
  timeoutMs = 120000,
} = {}) {
  const target = await resolveRepairTarget(cwd === undefined || cwd === null ? process.cwd() : cwd);
  if (target.lane === 'refused') {
    return {
      ...failedCommandResult(ROLE_REFUSED_CODE,
        'the target code root declares no usable managed runtime role/receipt, so no runtime this npm command could write for can be proved'),
      command: '',
      runner: null,
      lane: 'refused',
    };
  }
  if (target.lane === 'public') {
    // The ONE full fresh proof BEFORE this operation. A context that cannot be proved never reaches a
    // command, so no caller `nodePath` can turn an unproved payload into a write.
    try {
      await verifyManagedRuntimeContextAsync(target.context);
    } catch {
      return {
        ...failedCommandResult(RUNTIME_UNVERIFIED_CODE,
          'the managed public runtime could not be freshly verified, so no npm command was run'),
        command: '',
        runner: null,
        lane: 'public',
      };
    }
    // `cwd` is passed through exactly as the caller named it; only the LANE resolution above used the
    // physical spelling, so a caller that passes a symlinked checkout keeps npm running in the path it
    // asked for.
    return runPublicCommand({ context: target.context, cwd, args, execFileImpl, timeoutMs });
  }
  return runSourceCommand({ cwd, args, nodePath, execFileImpl, timeoutMs });
}

async function rebuildMemdaNativeDeps({
  memdaDir,
  nodePath = process.execPath,
  execFileImpl = execFile,
  timeoutMs = 120000,
  // Same injectable deps-doctor seam as checkMemdaNativeDeps(); leave
  // undefined in production callers.
  depsDoctorCheckDeps = undefined,
} = {}) {
  const cwd = memdaDir || path.resolve(__dirname, '..', '..', 'agent');
  const target = await resolveRepairTarget(cwd);

  // The runtime lane is decided BEFORE any effect, and a target whose own role/receipt DATA is
  // unusable is refused rather than being read as a source checkout. Nothing below has run yet: no
  // probe, no npm, no native write.
  if (target.lane === 'refused') {
    return repairFailure(ROLE_REFUSED_CODE,
      'Refusing to rebuild Memda native dependencies because the target code root declares no usable memdaRuntime role/receipt, and this checkout is not a SOURCE root, so the runtime this rebuild would write for cannot be proved. No npm command was run.', {
        memdaDir: target.memdaDir,
        codeRoot: target.codeRoot,
      });
  }

  // The shared/foreign node_modules guard is a property of the TARGET tree and is unchanged in both
  // lanes: a rebuild must never mutate another checkout's dependency forest. It covers EVERY root npm
  // could write — the target's own node_modules AND the enclosing workspace root's — so a workspace
  // member with a symlinked root node_modules refuses before any npm command (see
  // discoverWorkspaceRoot).
  const nodeModules = inspectMemdaNodeModules(cwd);
  if (nodeModules.shared) {
    const offender = (nodeModules.roots || []).find((entry) => entry.shared) || nodeModules;
    return {
      ok: false,
      code: 'native_dependency_shared_node_modules',
      message: `Refusing to rebuild Memda native dependencies because ${offender.path} resolves outside this Memda checkout (${offender.realpath}). Use the same Node runtime as the owner or install isolated Memda dependencies in this worktree.`,
      node_modules: nodeModules,
    };
  }

  const lane = target.lane === 'public'
    ? await provePublicLane(target)
    : proveSourceLane();
  if (lane.ok !== true) return { ...lane, node_modules: nodeModules };
  return executeRepairLane({ lane, cwd, nodePath, execFileImpl, timeoutMs, depsDoctorCheckDeps, nodeModules });
}

/**
 * The PUBLIC lane's ONE admission + proof. The context is derived FIRST (never from
 * `findPinRoot`/`process.versions.node`), so a payload the CURRENT interpreter is not qualified for
 * is still repaired correctly by the raw runtime its own receipt names -- and the reverse, a branded
 * 25 runtime sitting above the payload, is never promoted to its npm executable.
 */
async function provePublicLane(target) {
  const context = target.context;
  const rawNode = context.capture === null ? null : context.capture.execPath;
  const runnerPath = context.npmRunner === null ? null : context.npmRunner.path;
  if (!isAbsolutePath(rawNode) || !isAbsolutePath(runnerPath)) {
    return repairFailure(RUNTIME_UNVERIFIED_CODE,
      'Refusing to rebuild Memda native dependencies because the managed public runtime carries no absolute raw node/npm runner. No npm command was run.');
  }
  try {
    await verifyManagedRuntimeContextAsync(context);
  } catch {
    return repairFailure(RUNTIME_UNVERIFIED_CODE,
      'Refusing to rebuild Memda native dependencies because the managed public runtime this payload is configured for could not be freshly verified. No npm command was run.');
  }
  return {
    ok: true,
    lane: 'public',
    context,
    // The ADMITTED capture is carried forward so the post-repair probe's own report can be compared
    // against the exact tuple this payload was admitted for (execPath/version/modules/platform/arch).
    capture: context.capture,
    rawNode,
    runnerPath,
    verified: true,
    // Reported as the runtime this repair actually MEASURED, not as a version label.
    runtime: Object.freeze({
      execPath: rawNode,
      version: context.capture.version,
      modules: context.capture.modules,
      platform: context.capture.platform,
      arch: context.capture.arch,
    }),
  };
}

/**
 * The SOURCE lane's historical admission, verbatim: the ABI ping-pong backstop. Never let a process
 * running under a non-pinned Node major rebuild the shared native binary (that flip is what
 * crash-loops the daemon). The entry guard normally prevents reaching here under the wrong Node; this
 * also covers direct/CLI rebuild callers.
 */
function proveSourceLane() {
  try {
    const { findPinRoot, readPin } = require('./node-pin-guard');
    const pinRoot = findPinRoot(__dirname);
    const pin = pinRoot ? readPin(pinRoot) : '';
    if (pin && pin.split('.')[0] !== process.versions.node.split('.')[0]) {
      return {
        ok: false,
        code: 'native_dependency_wrong_node_major',
        message: `Refusing to rebuild Memda native dependencies under Node v${process.versions.node}: this repo is pinned to v${pin}. Rebuilding here would flip the shared better-sqlite3 ABI and crash-loop the daemon. Re-run under the pinned Node ("$(bash ${(() => { try { return require('@memda/shared/repo-root').binScript('node-bin.sh', __dirname, { root: pinRoot }); } catch { return path.join(pinRoot, 'bin', 'node-bin.sh'); /* expected: must never throw (the catch below would rebuild under the wrong Node); no bin dir under the pin root keeps the tools spelling */ } })()})") or follow the deliberate upgrade procedure.`,
        pinned: pin,
        running: process.versions.node,
      };
    }
  } catch { /* no pin guard available — non-owner/shipped context, proceed */ }
  return { ok: true, lane: 'source', context: null, rawNode: null, runnerPath: null, verified: false, runtime: null };
}

/**
 * Run the repair plan for ONE already-admitted lane.
 *
 * The plan is environment-independent and shared: `npm install` when something is genuinely missing
 * (a native package dir, or a declared dependency the doctor reports incomplete), then `npm rebuild`
 * of the three native modules. The forced `--ignore-scripts=false` is GONE from BOTH lanes: the
 * effective ignore-scripts / script-approval configuration is respected, and the PUBLIC lane
 * expresses its reviewed policy as `--strict-allow-scripts` on the applicable commands only.
 *
 * A PUBLIC command is bookended by the admitted-context re-projection, so a drift observed around a
 * command stops the operation with ZERO further writes. The FIRST failure observed is the one
 * reported.
 */
async function executeRepairLane({ lane, cwd, nodePath, execFileImpl, timeoutMs, depsDoctorCheckDeps, nodeModules }) {
  const missing = missingNativeDependencies(cwd);
  // A missing NATIVE package dir is only one reason to install. A
  // missing/invalid *declared* dep (parse5) leaves `missing` empty, so the install step was skipped and
  // only `npm rebuild better-sqlite3 …` ran — which can never install it. Ask the deps-doctor dimension
  // too. Its "unavailable" fallback (ok:true + note) is no extra reason to install, and must never
  // suppress a native install.
  const depsIncomplete = !runDepsDoctorDimension(cwd, depsDoctorCheckDeps).ok;
  const installReason = missing.length > 0
    ? 'native_missing'
    : (depsIncomplete ? 'deps_incomplete' : null);
  const plan = [];
  if (missing.length > 0 || depsIncomplete) plan.push(['install', '--omit=dev', '--loglevel=warn']);
  plan.push(['rebuild', ...MEMDA_NATIVE_DEPENDENCIES, '--loglevel=warn']);

  const attempts = [];
  const invoke = lane.lane === 'public'
    ? (args) => runPublicCommand({ context: lane.context, cwd, args, execFileImpl, timeoutMs })
    : (args) => runSourceCommand({ cwd, args, nodePath, execFileImpl, timeoutMs });

  for (const args of plan) {
    const result = await invoke(args);
    attempts.push(result);
    const output = `${result.stdout}\n${result.stderr}`.trim();
    if (result.err) {
      const code = result.code === RUNTIME_CHANGED_CODE
        ? RUNTIME_CHANGED_CODE
        : (args[0] === 'install' ? 'native_dependency_install_failed' : 'native_dependency_rebuild_failed');
      return repairFailure(code, output || result.err.message || `npm ${args[0]} failed`, {
        command: attempts.map((a) => a.command).join(' && '),
        missing,
        installReason,
        node_modules: nodeModules,
        runtime: lane.runtime,
      });
    }
  }

  if (lane.lane === 'public') {
    // The REQUIRED post-repair proof, run under the CAPTURED RAW runtime -- the same runtime the
    // build targeted. A rebuild that exits 0 while the effective script policy blocked the build is
    // NOT a success: it is reported actionably, with no auto-approval, no forced retry and no
    // `--dangerously-allow-all`.
    const postcheck = await execFileJson(lane.rawNode, ['-e', NATIVE_CHECK_SCRIPT], {
      cwd,
      execFileImpl,
      timeoutMs,
      env: publicRuntimeNpmEnv(lane.rawNode),
    });
    // Judge the probe's own OUTCOME before its payload (see publicPostcheckFailure), and then -- AFTER
    // the ACTUAL probe -- re-check the original admission snapshot: a runtime that moved under us makes
    // even a clean-looking report untrustworthy, so drift wins and no further command is issued.
    const drifted = contextDrift(lane.context) !== null;
    const defect = publicPostcheckFailure(postcheck, lane.capture);
    if (drifted || defect !== null) {
      const message = drifted
        ? 'The managed runtime changed while the post-repair native probe ran, so its report is not trusted and no further command was run.'
        : `Memda native dependencies did not verify after the repair (${defect}). The effective npm ignore-scripts / script-approval configuration may have blocked the native build; enable build scripts for this tree (or install a prebuilt binary) and retry — this repair never forces or approves scripts on your behalf.`;
      return repairFailure(drifted ? RUNTIME_CHANGED_CODE : REPAIR_UNVERIFIED_CODE, message, {
        command: attempts.map((a) => a.command).join(' && '),
        missing,
        installReason,
        node_modules: nodeModules,
        runtime: lane.runtime,
      });
    }
    const payload = JSON.parse(String(postcheck.stdout).trim());
    return {
      ok: true,
      code: 'ok',
      message: `${attempts.map((a) => a.command).join(' && ')} ok`,
      command: attempts.map((a) => a.command).join(' && '),
      missing,
      installReason,
      node_modules: nodeModules,
      runtime: measuredRuntimeOf(payload, lane.rawNode),
    };
  }

  const last = attempts[attempts.length - 1];
  const output = `${last.stdout}\n${last.stderr}`.trim();
  return {
    ok: true,
    code: 'ok',
    message: output || 'rebuilt dependencies successfully',
    command: attempts.map((a) => a.command).join(' && '),
    missing,
    installReason,
  };
}

/**
 * Judge the PUBLIC post-repair native probe. Returns `null` only for a CLEAN, COMPLETE proof;
 * otherwise one short fixed reason label (never caller text, never a child's message).
 *
 * What this deliberately does NOT accept:
 *   - a spawn error, a nonzero exit or a signal: a report from a probe that failed is not evidence,
 *     however well-formed its stdout looks;
 *   - LAST-LINE JSON extraction: the WHOLE trimmed stdout must be exactly one JSON value, so a
 *     diagnostic line cannot be skipped over to reach a passing object;
 *   - a report whose measured runtime is not the EXACT admitted tuple
 *     (`execPath`/`version`/`modules`/`platform`/`arch`): a foreign node that happens to load the
 *     three modules is not this payload's runtime;
 *   - a report that omits or soft-passes a native outcome (`sqlite.quick_check` must be exactly `ok`,
 *     and `sqlite_vec` / `tree_sitter_bash` must be exactly `loaded`).
 */
function publicPostcheckFailure(result, capture) {
  if (result.err) return 'the native probe did not complete cleanly';
  if (result.code !== 0) return `the native probe exited with code ${String(result.code)}`;
  if (result.signal !== null) return `the native probe was terminated by ${String(result.signal)}`;
  let payload;
  try {
    payload = JSON.parse(String(result.stdout).trim());
  } catch {
    return 'the native probe did not emit exactly one JSON report';
  }
  if (payload === null || typeof payload !== 'object' || Array.isArray(payload)) {
    return 'the native probe report is not a JSON object';
  }
  if (payload.ok !== true) return 'the native probe reported a failure';
  const node = payload.node;
  if (node === null || typeof node !== 'object' || Array.isArray(node)) {
    return 'the native probe reported no measured runtime';
  }
  for (const [key, expected] of [
    ['execPath', capture.execPath],
    ['version', capture.version],
    ['modules', capture.modules],
    ['platform', capture.platform],
    ['arch', capture.arch],
  ]) {
    if (node[key] !== expected) return `the native probe ran a different runtime ${key}`;
  }
  const sqlite = payload.sqlite;
  if (sqlite === null || typeof sqlite !== 'object' || sqlite.quick_check !== 'ok') {
    return 'the native probe did not report a clean SQLite quick_check';
  }
  if (payload.sqlite_vec !== 'loaded') return 'sqlite-vec did not load';
  if (payload.tree_sitter_bash !== 'loaded') return 'tree-sitter-bash did not load';
  return null;
}

/** The runtime a completed repair ACTUALLY measured (from the child's own report), never a label. */
function measuredRuntimeOf(payload, rawNode) {
  const node = payload && typeof payload.node === 'object' && payload.node !== null ? payload.node : {};
  return Object.freeze({
    execPath: typeof node.execPath === 'string' && node.execPath !== '' ? node.execPath : rawNode,
    version: typeof node.version === 'string' ? node.version : '',
    modules: typeof node.modules === 'string' ? node.modules : '',
    platform: typeof node.platform === 'string' ? node.platform : '',
    arch: typeof node.arch === 'string' ? node.arch : '',
    sqliteVec: payload && typeof payload.sqlite_vec === 'string' ? payload.sqlite_vec : '',
    treeSitterBash: payload && typeof payload.tree_sitter_bash === 'string' ? payload.tree_sitter_bash : '',
  });
}

module.exports = {
  PUBLIC_STRICT_SCRIPT_COMMANDS,
  MEMDA_NATIVE_DEPENDENCIES,
  NATIVE_CHECK_TIMEOUT_MS,
  checkMemdaNativeDeps,
  classifyNativeDependencyError,
  inspectMemdaNodeModules,
  normalizeNativeHealth,
  npmCliCandidates,
  rebuildMemdaNativeDeps,
  resolveRepairTarget,
  resolveNpmRunner,
  runNpmForNode,
  runDepsDoctorDimension,
  shouldRebuildNativeDeps,
  _NATIVE_CHECK_SCRIPT: NATIVE_CHECK_SCRIPT,
};
