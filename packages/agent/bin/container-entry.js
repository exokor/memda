#!/usr/bin/env node
'use strict';

/**
 * The ONE supported
 * PUBLIC container entry.
 *
 * A container is a SUPPORTED existing flat deployment: the generated public payload root, installed
 * dependencies, no installer slot, no `current`/`previous` pointer, no installer-managed control
 * directory and no install receipt. It still needs the SAME authenticated raw runtime the installer
 * uses, obtained through the SAME canonical factory and retained in the SAME versioned cache layout --
 * so this file owns no downloader, no cache, no digest, no selector and no second provenance record.
 *
 * What this file owns:
 *   * BUILD (`--install-dependencies`, Docker only): one held factory session, then the ordinary ROOT
 *     and `memda` `npm ci --omit=dev --strict-allow-scripts` runs under the SESSION's raw Node, the
 *     SESSION's co-located npm CLI and the PUBLIC child environment, with `assertCurrent()` before and
 *     after every real install. The session is closed exactly once and a non-complete close refuses.
 *   * PREP (the default, run once per new container realm by `container-entry.sh`): the factory is
 *     opened AGAIN and re-authenticates the RETAINED archive and the complete raw tree (fresh Node
 *     probe and fresh npm CLI/metadata measurement) -- never a build-time filesystem identity copied
 *     forward -- and the measured `{core10, available, npmRunner7}` record is stamped into this
 *     payload's OWN fixed `package.json` BEFORE any application or native code is imported.
 *
 * Hard rules, all enforced below:
 *   * The code root is FIXED from this file's own location (`packages/agent/bin` -> payload root). The cache
 *     root is a fixed literal. There is deliberately no `--root`, `--runtime`, `--url`, `--policy`
 *     override, no environment waiver, no `--skip`/`--force`/`--available` switch and no "qualified"
 *     flag anywhere on the CLI: the ONLY arguments are `--install-dependencies` or nothing.
 *   * Import is INERT. Requiring this module performs no filesystem, network, probe, npm or process
 *     effect; every effect happens inside the exported `prepare`/`main` call.
 *   * The payload's own role is admitted BEFORE any cache, network, npm, application or native effect:
 *     a SOURCE role, a missing role, a malformed role or a role whose raw policy digest does not match
 *     this payload's own `packages/shared/release-runtime-policy.json` refuses with a fixed non-secret label.
 *   * No application module, service, database or native addon is imported or initialized here, in
 *     either mode. No child's stderr, no parser message and no raw OS error text is ever forwarded
 *     into a refusal; every label below is a fixed string this file constructs.
 *
 * There is deliberately NO production override of any kind. The code root, the cache root, the
 * filesystem owner, the runtime factory and the child-command runner are the FIXED module-level
 * imports/constants below; `prepare()` accepts exactly one input (`mode`), and `main()` passes only the
 * parsed operation. A test that needs a different root compiles THIS source with its own module
 * `__dirname`, so the fixed root follows the module rather than a caller-supplied option.
 *
 * The ONE injectable seam is `main(argv, io)`: `io.out`/`io.err` are the WRITE SINKS for this entry's
 * own diagnostics. They choose where a fixed label is printed, never what is operated on, and
 * production `main()` passes none.
 */

const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

// Fixed literal module paths into THIS payload root's own canonical shared owners. Requiring them is
// inert (builtins and pure helpers only), and none of them is reached through a caller-supplied root.
const {
  assertPublicRuntimeBinding,
  openPublicRuntime,
  publicRuntimeNpmEnv,
} = require('../../shared/public-runtime.js');
const {
  readCheckedRegularFile,
  readOwnDataProperty,
  writeGuardedRuntimePackageFile,
} = require('../../shared/release-filesystem.js');
const {
  RELEASE_RUNTIME_POLICY_RELATIVE_PATH,
  parseReleaseRuntimePolicy,
  validateRuntimeRole,
} = require('../../shared/release-runtime-policy.js');
const { validateInstalledRuntimeCapture } = require('../../shared/managed-runtime.js');

/** The ONE argv token this entry accepts, and the ONE default operation. */
const INSTALL_DEPENDENCIES_FLAG = '--install-dependencies';
const PREP_MODE = 'prep';
const BUILD_MODE = 'build';
/** The CLOSED `prepare()` input surface: the operation, and nothing else. */
const PREPARE_OPTIONS = Object.freeze(['mode']);
/** The fixed refusal exit code, matching the fixed-root runtime-role guard's own refusal code. */
const REFUSAL_EXIT_CODE = 78;
/** `packages/agent/bin/container-entry.js` -> the payload root. Never argv, never the environment, never cwd. */
const CODE_ROOT = path.resolve(__dirname, '..', '..', '..');
/** The ONE fixed runtime cache root. The factory owns the `<version>/<platform-arch>/{archive,runtime}`
 *  layout beneath it; this entry only names the root. */
const RUNTIME_CACHE_ROOT = '/opt/memda-runtimes';
const MANIFEST_RELATIVE_PATH = 'package.json';
const MEMDA_DIRECTORY = 'packages/agent';
/** The ONE admitted bound for the two DATA leaves this entry reads, applied by the admitted reader
 *  BEFORE a single byte is read (the writer re-applies the same bound to its replacement payload). */
const METADATA_LIMIT = 1048576;
const MAX_LABEL_LENGTH = 240;
const GENERIC_FAILURE_LABEL = 'the container entry failed';
const PUBLIC_ROLE = 'public';
/** The reviewed PUBLIC script policy, expressed only on the commands it applies to, exactly as the
 *  installer's own PUBLIC npm lane states it. `--ignore-scripts=false`/`--force` are never generated. */
const NPM_CI_ARGS = Object.freeze(['ci', '--omit=dev', '--strict-allow-scripts']);
/** The ordinary ROOT-then-Memda order. CTM dependencies are NOT installed here: the cloud deployment
 *  ships the Memda runtime only, and this entry does not widen that. */
const BUILD_INSTALLS = Object.freeze([
  Object.freeze({ label: 'root', directory: '.' }),
  Object.freeze({ label: 'memda', directory: MEMDA_DIRECTORY }),
]);
const MAX_CLOSE_ISSUES = 8;

/**
 * The ONE refusal this file authors. Its `message` is ALWAYS a fixed label constructed here (never a
 * caught error's text, a child's stderr, a parser message or an OS string); the ORIGINAL failure and
 * the bounded secondary session-close observation travel as own DATA, never as printed text.
 */
class ContainerEntryRefusal extends Error {
  #brand = 'memda.container-entry-refusal';

  constructor(label, cause = null, sessionClose = null) {
    super(boundedLabel(label));
    this.name = 'ContainerEntryRefusal';
    Object.defineProperty(this, 'code', {
      value: 'CONTAINER_ENTRY_REFUSED', enumerable: false, writable: false, configurable: false,
    });
    Object.defineProperty(this, 'cause', {
      value: cause === null ? undefined : cause, enumerable: false, writable: false, configurable: false,
    });
    Object.defineProperty(this, 'sessionClose', {
      value: sessionClose, enumerable: false, writable: false, configurable: false,
    });
  }

  static is(value) {
    try {
      return #brand in value;
    } catch {
      return false;
    }
  }
}

function refuse(label, cause = null, sessionClose = null) {
  return new ContainerEntryRefusal(label, cause, sessionClose);
}

/** One line, bounded and whitespace-collapsed. Every caller passes a FIXED label this file constructs. */
function boundedLabel(label) {
  const text = String(label === undefined || label === null ? '' : label).replace(/\s+/gu, ' ').trim();
  if (text.length === 0) return GENERIC_FAILURE_LABEL;
  return text.length > MAX_LABEL_LENGTH ? `${text.slice(0, MAX_LABEL_LENGTH - 1)}\u2026` : text;
}

/** The ONE printable label for a failure. An unknown error contributes NOTHING but its fixed fallback. */
function failureLabelFor(error) {
  return ContainerEntryRefusal.is(error) ? boundedLabel(error.message) : GENERIC_FAILURE_LABEL;
}

/** The ONE argv grammar: exactly the install flag, or no argument at all. A duplicate flag, an
 *  unknown flag, a positional argument and extra arguments all refuse BEFORE any effect. */
function parseMode(argv) {
  if (!Array.isArray(argv)) throw refuse('the container entry arguments are not admissible');
  if (argv.length === 0) return PREP_MODE;
  if (argv.length === 1 && argv[0] === INSTALL_DEPENDENCIES_FLAG) return BUILD_MODE;
  throw refuse('the container entry accepts only --install-dependencies, or no argument at all');
}

/**
 * The ONE read-only admission of this payload's OWN fixed root. It reads the payload manifest and the
 * payload's own canonical runtime policy through the admitted bounded reader, validates the policy
 * through the SAME pure validator the fixed-root guard uses, and then requires the manifest's own
 * `memdaRuntime` role to be the PUBLIC role naming THIS policy's raw byte digest. Nothing is created,
 * downloaded, installed or executed here, so a SOURCE/unprojected/malformed/stale payload can never
 * reach a cache, network, npm, application or native effect.
 */
function admitOwnPublicRoot() {
  const manifestRead = readAdmitted(path.join(CODE_ROOT, MANIFEST_RELATIVE_PATH), 'the container payload manifest');
  let manifest;
  try {
    manifest = JSON.parse(manifestRead.bytes.toString('utf8'));
  } catch (error) {
    throw refuse('the container payload manifest is not valid JSON', error);
  }
  if (manifest === null || typeof manifest !== 'object' || Array.isArray(manifest)) {
    throw refuse('the container payload manifest is not a JSON object');
  }
  const policyRead = readAdmitted(
    path.join(CODE_ROOT, RELEASE_RUNTIME_POLICY_RELATIVE_PATH),
    'the container payload runtime policy',
  );
  let parsedPolicy;
  try {
    parsedPolicy = parseReleaseRuntimePolicy(policyRead.bytes);
  } catch (error) {
    throw refuse('the container payload runtime policy is not a valid canonical release runtime policy', error);
  }
  const declaredRole = readOwnDataProperty(manifest, 'memdaRuntime');
  if (declaredRole === undefined) {
    throw refuse('the container payload manifest carries no memdaRuntime role');
  }
  let role;
  try {
    role = validateRuntimeRole(declaredRole, parsedPolicy.sha256);
  } catch (error) {
    throw refuse('the container payload manifest memdaRuntime role is not the public role for its own runtime policy', error);
  }
  if (readOwnDataProperty(role, 'role') !== PUBLIC_ROLE) {
    throw refuse('the container payload manifest declares a source runtime role, which this container entry does not support');
  }
  return Object.freeze({
    manifest,
    manifestMetadata: Object.freeze({
      dev: manifestRead.dev,
      ino: manifestRead.ino,
      mode: manifestRead.mode,
      sha256: manifestRead.sha256,
      size: manifestRead.size,
    }),
    policy: parsedPolicy.policy,
    policyBytes: policyRead.bytes,
    policySha256: parsedPolicy.sha256,
  });
}

function readAdmitted(target, label) {
  try {
    return readCheckedRegularFile(fs, target, { captureBytes: true, maxBytes: METADATA_LIMIT });
  } catch (error) {
    throw refuse(`${label} is not an admitted bounded regular file`, error);
  }
}

/** The ONE factory session open. The FIXED cache root, the payload's own policy bytes and the FIXED
 *  child-command runner are the only inputs; there is no root/runtime/URL/policy override and no
 *  "already available" or "skip" switch that could turn admission into a caller-controlled bypass. */
function openSession(policyBytes) {
  try {
    return openPublicRuntime({ cacheRoot: RUNTIME_CACHE_ROOT, policyBytes, command: execFileSync });
  } catch (error) {
    throw refuse('the raw runtime session could not be established in this container', error);
  }
}

/** Close the ONE held session exactly once and report the bounded ACTUAL truth. A close fault is
 *  retained uncertainty, never a clean result, and the issue list is capped so a hostile session can
 *  never make this report unbounded. */
function closeSession(session) {
  let outcome = null;
  try {
    outcome = session.close();
  } catch {
    return Object.freeze({ state: 'retained', issues: Object.freeze([]) });
  }
  const state = readOwnDataProperty(outcome, 'state') === 'complete' ? 'complete' : 'retained';
  const raw = readOwnDataProperty(outcome, 'issues');
  const issues = [];
  if (Array.isArray(raw)) {
    for (const issue of raw.slice(0, MAX_CLOSE_ISSUES)) {
      const phase = readOwnDataProperty(issue, 'phase');
      const code = readOwnDataProperty(issue, 'code');
      if (typeof phase === 'string' && typeof code === 'string') issues.push(Object.freeze({ phase, code }));
    }
  }
  return Object.freeze({ state, issues: Object.freeze(issues) });
}

/** The ONE cross-binding read of a session's measured tuple: the runtime capture must BE
 *  `<npmRunner.root>/bin/node`, and the record must be the exact seven-field PUBLIC npm runner. */
function bindSession(session) {
  const runtime = readOwnDataProperty(session, 'runtime');
  const npmRunner = readOwnDataProperty(session, 'npmRunner');
  try {
    assertPublicRuntimeBinding(runtime, npmRunner);
  } catch (error) {
    throw refuse('the raw runtime session is not cross-bound to its own co-located npm runner', error);
  }
  const nodeBin = readOwnDataProperty(runtime, 'execPath');
  const npmCli = readOwnDataProperty(npmRunner, 'path');
  if (typeof nodeBin !== 'string' || !path.isAbsolute(nodeBin) || /[\r\n\u0000]/u.test(nodeBin)) {
    throw refuse('the raw runtime session did not report an absolute verified Node executable');
  }
  if (typeof npmCli !== 'string' || !path.isAbsolute(npmCli)) {
    throw refuse('the raw runtime session did not report an absolute co-located npm CLI');
  }
  return Object.freeze({ runtime, npmRunner, nodeBin, npmCli });
}

/** The receipt record the payload manifest carries: the canonical ten-field capture plus exactly the
 *  two known extensions. It is validated by the SAME pure receipt gate the installer uses, against
 *  THIS payload's own policy, BEFORE it is ever written. */
function buildRuntimeRecord({ runtime, npmRunner }) {
  const record = Object.freeze({ ...runtime, available: true, npmRunner });
  return record;
}

/** The next manifest DATA: every existing manifest field and every existing install-receipt field is
 *  preserved, and only `memdaInstallReceipt.buildRuntime` is replaced with the freshly measured
 *  record. Nothing else is added, removed or rewritten. */
function stampedManifest(manifest, buildRuntime) {
  const previous = readOwnDataProperty(manifest, 'memdaInstallReceipt');
  const receipt = previous !== null && typeof previous === 'object' && !Array.isArray(previous)
    ? { ...previous, buildRuntime }
    : { buildRuntime };
  return { ...manifest, memdaInstallReceipt: receipt };
}

/**
 * PREP (default): open the factory AGAIN, in THIS container realm, and re-authenticate the RETAINED
 * archive and the complete raw distribution (fresh Node probe, fresh npm CLI/metadata measurement).
 * A build-time dev/ino/selection capture is never compared to an OCI-extracted one and a stale echoed
 * receipt is never accepted: this is a NEW operation admission, not a rebinding of the original one.
 * The session must still be current, and must close COMPLETELY, BEFORE the fresh record is stamped --
 * so no descriptor, reference operation or scratch is left behind when the application starts.
 */
function runPrep() {
  const admitted = admitOwnPublicRoot();
  const session = openSession(admitted.policyBytes);
  let record;
  let bound;
  try {
    try {
      session.assertCurrent();
    } catch (error) {
      throw refuse('the raw runtime session is not current before the container runtime stamp', error);
    }
    bound = bindSession(session);
    record = buildRuntimeRecord(bound);
    try {
      validateInstalledRuntimeCapture(record, { policy: admitted.policy });
    } catch (error) {
      throw refuse('the freshly measured runtime record is not a valid installed runtime capture for this payload policy', error);
    }
  } catch (error) {
    throw asRefusal(error, closeSession(session));
  }
  const closed = closeSession(session);
  if (closed.state !== 'complete') {
    throw refuse('the raw runtime session did not close cleanly before the container runtime stamp', null, closed);
  }
  let manifestPath;
  try {
    manifestPath = writeGuardedRuntimePackageFile(
      { codeRoot: CODE_ROOT, contents: stampedManifest(admitted.manifest, record), expectedMetadata: admitted.manifestMetadata },
    );
  } catch (error) {
    throw refuse('the container payload manifest could not be replaced with the prepared runtime record', error);
  }
  return Object.freeze({ mode: PREP_MODE, nodePath: bound.nodeBin, manifestPath });
}

/**
 * BUILD (`--install-dependencies`, Docker only): ONE held factory session, then the ordinary ROOT and
 * Memda dependency installs under the SESSION's raw Node, the SESSION's co-located npm CLI and the
 * PUBLIC child environment. The ROOT pre-install guard, the payload policy, the payload role and both
 * manifests are copied into the image BEFORE this runs; the authenticated cache/archive this build
 * retains stays in the image and is the SOURCE the next realm's PREP re-authenticates.
 *
 * This mode deliberately does NOT stamp the payload manifest: the following `COPY` of the public
 * source would replace it, and the build's own filesystem identities are not portable into the runtime
 * realm anyway. Nothing here imports the application, starts a service or initializes a database.
 */
function runBuild() {
  const admitted = admitOwnPublicRoot();
  const session = openSession(admitted.policyBytes);
  let primary = null;
  let bound = null;
  try {
    try {
      session.assertCurrent();
    } catch (error) {
      throw refuse('the raw runtime session is not current before the container dependency build', error);
    }
    bound = bindSession(session);
    const env = publicRuntimeNpmEnv(bound.nodeBin);
    for (const install of BUILD_INSTALLS) {
      try {
        session.assertCurrent();
      } catch (error) {
        throw refuse('the raw runtime session changed during the container dependency build', error);
      }
      try {
        execFileSync(bound.nodeBin, [bound.npmCli, ...NPM_CI_ARGS], {
          cwd: path.join(CODE_ROOT, install.directory),
          stdio: 'inherit',
          env,
        });
      } catch (error) {
        throw refuse(`the ${install.label} dependency install did not complete`, error);
      }
      try {
        session.assertCurrent();
      } catch (error) {
        throw refuse('the raw runtime session changed during the container dependency build', error);
      }
    }
  } catch (error) {
    primary = error;
  }
  const closed = closeSession(session);
  // The FIRST body failure is preserved as the primary; a non-complete close rides beside it as the
  // bounded secondary observation instead of replacing it.
  if (primary !== null) throw asRefusal(primary, closed);
  if (closed.state !== 'complete') {
    throw refuse('the raw runtime session did not close cleanly after the container dependency build', null, closed);
  }
  return Object.freeze({
    mode: BUILD_MODE,
    nodeVersion: readOwnDataProperty(bound.runtime, 'version'),
    npmVersion: readOwnDataProperty(bound.npmRunner, 'version'),
  });
}

/** Preserve the ORIGINAL failure exactly and attach the bounded session-close observation. An
 *  already-labelled refusal keeps ITS primary (the real failure this file never authored), so the
 *  chain does not grow one wrapper per boundary. */
function asRefusal(error, sessionClose) {
  if (ContainerEntryRefusal.is(error)) {
    return refuse(boundedLabel(error.message), error.cause === undefined ? error : error.cause, sessionClose);
  }
  return refuse(GENERIC_FAILURE_LABEL, error, sessionClose);
}

/**
 * The ONE exported preparation entry point. Its input record is CLOSED to exactly one key (`mode`):
 * a root, a cache root, a runtime, a URL, a policy, a skip/force switch and every other key refuse
 * before any effect, so no caller can rebind what this entry operates on. Every other input it uses
 * (code root, cache root, filesystem owner, runtime factory, child runner) is a FIXED module binding.
 */
function prepare(options = {}) {
  if (options === null || typeof options !== 'object' || Array.isArray(options)) {
    throw refuse('the container entry options are not admissible');
  }
  if (Object.keys(options).some((key) => !PREPARE_OPTIONS.includes(key))) {
    throw refuse('the container entry accepts no option other than its operation');
  }
  const declaredMode = readOwnDataProperty(options, 'mode');
  const mode = declaredMode === undefined ? PREP_MODE : declaredMode;
  if (mode !== PREP_MODE && mode !== BUILD_MODE) throw refuse('the container entry operation is not supported');
  return mode === BUILD_MODE ? runBuild() : runPrep();
}

/**
 * The CLI. PREP writes ONLY the verified absolute raw Node path (plus one newline) to stdout, so the
 * shell can capture exactly one value; every diagnostic goes to stderr. BUILD writes one truthful
 * diagnostic line naming the measured runtime it installed under -- never a platform or qualification
 * claim -- and writes no machine-readable value at all.
 */
function main(argv = process.argv.slice(2), io = {}) {
  const out = io !== null && typeof io === 'object' && typeof io.out?.write === 'function' ? io.out : process.stdout;
  const err = io !== null && typeof io === 'object' && typeof io.err?.write === 'function' ? io.err : process.stderr;
  let mode;
  try {
    mode = parseMode(argv);
  } catch (error) {
    err.write(`${failureLabelFor(error)}\n`);
    return REFUSAL_EXIT_CODE;
  }
  let result;
  try {
    result = prepare({ mode });
  } catch (error) {
    err.write(`${failureLabelFor(error)}\n`);
    return REFUSAL_EXIT_CODE;
  }
  if (result.mode === PREP_MODE) {
    out.write(`${result.nodePath}\n`);
    return 0;
  }
  err.write('[container-entry] root and memda dependency installs completed under the authenticated raw runtime'
    + ` (node ${result.nodeVersion}, npm ${result.npmVersion})\n`);
  return 0;
}

if (require.main === module) {
  process.exitCode = main();
}

module.exports = {
  CODE_ROOT,
  RUNTIME_CACHE_ROOT,
  main,
  parseMode,
  prepare,
};
