#!/usr/bin/env node
'use strict';

// The ONE fixed-own-root managed
// runtime chooser for the shipped shell launchers.
//
// WHY THIS EXISTS. `tools/node-bin.sh` and `tools/ctm-launch.sh` used to resolve a runtime by walking
// candidates (`~/.memda/notarized-node`, our branded bundle, a stable-daemon marker, a PATH node)
// and gating each on an exact version match. That ladder is correct for a developer's source checkout
// pinned to 25.2.1, and it is exactly wrong for a shipped PUBLIC payload: the payload is qualified
// for ONE runtime tuple (Node 24.22.0 with its co-located npm 11.19.1), so a branded 25 candidate
// or an ambient 25 PATH node that happens to sit above it must never be selected as the service
// runtime. This module is the single place that answers "which runtime does THIS application root
// declare?" -- as bounded DATA, from a FIXED root, with no candidate ladder at all.
//
// The guarded root is FIXED: `path.resolve(__dirname, '..')`, i.e. the application root THIS copy of
// the file was installed into. It is never `process.cwd()`, never an ancestor, never inferred from
// `.git`, a version label, a pin file, the presence of a policy, the directory basename, argv or the
// environment, and there is no override/force/waiver option of any kind.
//
// Two modes, exactly:
//   * `--role`   -- print THIS root's own declared runtime role (`source` or `public`) as one line of
//                   DATA and exit 0. It reads the root's own bounded package metadata, its own
//                   canonical policy DATA and the pure role validator; it NEVER probes a runtime,
//                   never spawns a child, never imports the application and never selects a path.
//   * default    -- for a PUBLIC root, run the ONE canonical full verification of the retained
//                   runtime (`verifyManagedRuntimeContextSync`: fresh probe, all-ten-field capture
//                   comparison, co-located npm CLI bytes/metadata, then the original
//                   directory/metadata/policy snapshot and the cheap selection bookend) and print
//                   the ONE absolute RAW node path it proved. For a SOURCE root, print the fixed
//                   `source` SENTINEL -- a role label, never an executable path: the SOURCE lane's
//                   own pinned resolver (`tools/node-bin.sh`) remains the sole chooser of a source
//                   node, and this module deliberately does not compete with it.
//
// A missing/malformed/unknown role, a missing/unreadable policy, a role hash that does not match the
// root's own policy bytes and a FAILED proof are all one bounded refusal on stderr plus the fixed
// EX_CONFIG code 78. A candidate is never guessed into an application runtime: PATH `node` may run
// THIS file, but nothing here ever returns a path that was not proved from this root's own receipt.
//
// Purity contract: node builtins plus the ONE canonical shared managed-runtime reader. Requiring this
// module performs NO read, NO probe, NO child process and NO environment effect; every effect happens
// inside `main()`.

const path = require('node:path');

const {
  readExpectedManagedRuntimeContext,
  verifyManagedRuntimeContextSync,
} = require('../packages/shared/managed-runtime.js');

/** This file's OWN application root: `<root>/bin/managed-node-bin.js` -> `<root>`. */
const CODE_ROOT = path.resolve(__dirname, '..');
/** The one argument this CLI accepts, and the one mode it selects. */
const ROLE_FLAG = '--role';
/** EX_CONFIG: the exact historical stop code shared with the canonical runtime guard. */
const REFUSAL_EXIT_CODE = 78;
const ROLE_SOURCE = 'source';
const ROLE_PUBLIC = 'public';
/** The SOURCE lane's default output: a role LABEL, never a path. */
const SOURCE_SENTINEL = ROLE_SOURCE;
const LABEL_PREFIX = '[managed-node-bin] ';
const FALLBACK_LABEL = 'the own runtime role could not be established';
const MAX_LABEL_LENGTH = 240;

/** Read one own DATA property (never a getter, never the prototype chain). */
function ownData(value, key) {
  if (value === null || typeof value !== 'object') return undefined;
  const descriptor = Object.getOwnPropertyDescriptor(value, key);
  return descriptor === undefined || Object.hasOwn(descriptor, 'get') ? undefined : descriptor.value;
}

/** One line, bounded, whitespace-collapsed: a fixed label this module constructs can never grow the
 *  diagnostic or inject extra lines. */
function bounded(label) {
  const collapsed = String(label === undefined || label === null ? '' : label).replace(/\s+/gu, ' ').trim();
  if (collapsed === '') return FALLBACK_LABEL;
  return collapsed.length > MAX_LABEL_LENGTH ? collapsed.slice(0, MAX_LABEL_LENGTH - 1) + '\u2026' : collapsed;
}

/** Read THIS root's own managed-runtime context through the ONE canonical shared reader. A SOURCE
 *  role comes back UNMANAGED (role + identity + policy identity, no capture); a PUBLIC role is only
 *  returned when its retained receipt, its seven-field npm runner and its own policy all validate.
 *  The reader spawns nothing: admitting a receipt is pure DATA work. */
function readOwnContext() {
  return readExpectedManagedRuntimeContext(CODE_ROOT);
}

/**
 * The CLI. `argv` is the ONLY input; there is no root/runtime/policy path, URL or environment
 * parameter, in the process or in this signature, so a caller cannot point this at another tree.
 *
 * Returns the process exit code instead of exiting, so a focused test can drive it in-process with a
 * synthetic `__dirname` (VM/require mapping) rather than through a production override flag.
 */
function main({ argv = process.argv.slice(2), out = (text) => process.stdout.write(text), err = (text) => process.stderr.write(text) } = {}) {
  const wantsRole = argv.length === 1 && argv[0] === ROLE_FLAG;
  if (!wantsRole && argv.length !== 0) {
    err(LABEL_PREFIX + bounded('usage: managed-node-bin.js [--role]') + '\n');
    return REFUSAL_EXIT_CODE;
  }

  let context;
  try {
    context = readOwnContext();
  } catch {
    // ONE fixed label for every way the reader can refuse (missing/malformed metadata, a missing
    // policy, a hash mismatch, an unknown role, a malformed/missing PUBLIC receipt). The reader's own
    // phase is deliberately not forwarded: it is diagnostics, and the contract here is a role.
    err(LABEL_PREFIX + bounded('this application root declares no usable managed runtime role, policy or captured receipt') + '\n');
    return REFUSAL_EXIT_CODE;
  }

  const role = ownData(context, 'role');
  if (role !== ROLE_SOURCE && role !== ROLE_PUBLIC) {
    err(LABEL_PREFIX + bounded('this application root declares an unrecognised managed runtime role') + '\n');
    return REFUSAL_EXIT_CODE;
  }

  if (wantsRole) {
    out(role + '\n');
    return 0;
  }

  if (role === ROLE_SOURCE) {
    // Documented exact return for the shell handoff: the SENTINEL. Never a node path -- a source
    // checkout's runtime is the source resolver's decision, not this module's.
    out(SOURCE_SENTINEL + '\n');
    return 0;
  }

  let verified;
  try {
    verified = verifyManagedRuntimeContextSync(context);
  } catch {
    err(LABEL_PREFIX + bounded('the public runtime for this application root could not be freshly verified') + '\n');
    return REFUSAL_EXIT_CODE;
  }

  const executable = ownData(ownData(verified, 'capture'), 'execPath');
  if (typeof executable !== 'string' || executable.length === 0 || !path.isAbsolute(executable)) {
    err(LABEL_PREFIX + bounded('the verified public runtime carries no absolute executable') + '\n');
    return REFUSAL_EXIT_CODE;
  }
  out(executable + '\n');
  return 0;
}

if (require.main === module) {
  process.exitCode = main();
}

module.exports = {
  CODE_ROOT,
  REFUSAL_EXIT_CODE,
  ROLE_FLAG,
  ROLE_PUBLIC,
  ROLE_SOURCE,
  SOURCE_SENTINEL,
  main,
};
