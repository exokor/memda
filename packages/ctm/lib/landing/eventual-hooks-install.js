'use strict';
// The INSTALLER for
// an ENROLLED repository's two publication hooks.
//
// An enrolled repository (a v2 publication control at `<landing>/publication-control`) may not run
// whatever `main` happens to contain: the loaded engine is pinned to the validated revision
// (lib/landing/runtime-pin.js). These hooks are the boundary that pin exists for, so the installed
// bytes must name the PINNED checkout's own driver — never `main`'s copy, never a PATH lookup:
//
//   * `reference-transaction` decides a local ref movement (integration, and certified updates) through
//     lib/landing/publication-hooks.js#handleReferenceTransaction with `hookVersion: 2`;
//   * `pre-push` is an admission guard only (it runs no tests) and refuses with
//     `certificate_verifier_unavailable` until a real certificate verifier is supplied.
//
// Both wrappers are tiny `/bin/sh` scripts generated HERE, from five baked values (node, driver, root,
// target, chain) and nothing else: no arbitrary command text is ever templated in, the options are a
// fixed set the driver parses by name, and the original Git argv/stdin are forwarded untouched. The
// wrapper carries its own version (`WRAPPER_VERSION`) in its bytes, and verification compares the
// installed bytes with this module's own rendering — a marker alone is never evidence.
//
// FAIL CLOSED, deliberately:
//   * a missing/unproven/tampered runtime pin is a typed refusal (`runtime_pin_*`) — never a fall back
//     to main's code, never a silent "install from main instead";
//   * the hooks directory must be the repository's own real directory: a symlinked `<common>/hooks`, a
//     non-directory, or a `core.hooksPath` redirection is refused rather than written through;
//   * a foreign hook is PRESERVED as `<hook>.chained` exactly once, by durable atomic COPY performed
//     BEFORE the wrapper replaces the hook path, so the original is never missing; a collision at that
//     name refuses before either file is touched, and a symlink, directory or other non-regular entry at
//     the hook path is refused rather than copied or overwritten;
//   * installation is preflighted for BOTH hooks, then performed hook by hook with a temp file + chmod +
//     file fsync + rename + directory fsync. A partial failure is a typed error naming what was and was
//     not installed — it never claims both.
//
// This module INSTALLS. It does not enroll, does not write the control, does not move a ref and does not
// run a gate.

const fs = require('fs');
const path = require('path');

const { runGitRaw, landingError } = require('./git');
const publicationStore = require('./publication-store');
const runtimePin = require('./runtime-pin');
const { GUARD_MARKER: LEGACY_GUARD_MARKER } = require('./hook-markers');

// The wrapper's own contract version, baked into the rendered bytes. It is a constant of THIS module, so
// a rendering produced by a different version can never compare equal to the expected one.
const WRAPPER_VERSION = 2;
// The managed marker. It must not collide with the RETIRED pre-push shim matcher in
// tools/install-hooks.sh#remove_retired_hook, which deletes a hook whose bytes contain
// `test-broker-hook-bootstrap.sh" "$WT_ROOT" "pre-push"` — this marker carries no such text, so a
// managed v2 pre-push wrapper is "not a managed pre-push hook" to that function and is left in place.
const WRAPPER_MARKER = '# landing-publication-hook (managed, wrapper-version: 2)';

const HOOK_REFERENCE_TRANSACTION = 'reference-transaction';
const HOOK_PRE_PUSH = 'pre-push';
// The two hooks this installer owns, in installation order.
const HOOK_NAMES = Object.freeze([HOOK_REFERENCE_TRANSACTION, HOOK_PRE_PUSH]);
const CHAIN_SUFFIX = '.chained';
// The driver inside the pinned CLI directory: `<pinned>/<project>/bin/publication-hook.js`, i.e. next to
// the pinned `land.js` the runtime pin named.
const DRIVER_BASENAME = 'publication-hook.js';

// Typed refusal codes. `eventual_hook_missing` is the only one a reader may map to "no fence here";
// every other code means damage or a redirected installation.
const HOOK_MISSING = 'eventual_hook_missing';
const HOOK_INVALID = 'eventual_hook_invalid';
const HOOK_MODIFIED = 'eventual_hook_modified';
const HOOK_CONFLICT = 'eventual_hook_conflict';
const HOOKS_DIR_INVALID = 'eventual_hooks_dir_invalid';
const HOOKS_PATH_REDIRECTED = 'eventual_hooks_path_redirected';
const DRIVER_MISSING = 'eventual_driver_missing';
const DRIVER_INVALID = 'eventual_driver_invalid';
const INSTALL_FAILED = 'eventual_hook_install_failed';
const REQUEST_INVALID = 'eventual_hooks_request_invalid';

function hookError(code, message, extra) {
  return landingError(code, message, extra);
}

// A single-quoted POSIX shell word. The only escape a single-quoted word has is the four-character
// sequence quote-backslash-quote-quote, so every other byte (including `$`, backticks and newlines) is
// literal and can never start a command.
function shQuote(value) {
  return `'${String(value).split("'").join("'\\''")}'`;
}

function lstatOrNull(fsImpl, target) {
  try {
    return fsImpl.lstatSync(target);
  } catch (error) {
    if (error && error.code === 'ENOENT') return null;
    throw hookError(HOOKS_DIR_INVALID, `cannot stat ${target}: ${error.message}`, { path: target, cause: error });
  }
}

// The exact bytes of one wrapper. Pure: the same five baked values always render the same script, which is
// what makes idempotence and byte-identity verification the same fact.
function renderHookWrapper(input) {
  const { hookName, node, driver, root, target, chain } = input;
  if (!HOOK_NAMES.includes(hookName)) throw hookError(REQUEST_INVALID, `unknown hook name ${JSON.stringify(hookName)}`);
  for (const [label, value] of [['node', node], ['driver', driver], ['root', root], ['target', target], ['chain', chain]]) {
    if (typeof value !== 'string' || value === '' || value.includes('\u0000')) {
      throw hookError(REQUEST_INVALID, `the wrapper's ${label} must be a non-empty value without NUL`);
    }
  }
  const invocation = [
    `exec ${shQuote(node)} ${shQuote(driver)}`,
    `--hook ${shQuote(hookName)}`,
    `--root ${shQuote(root)}`,
    `--target ${shQuote(target)}`,
    `--chain ${shQuote(chain)}`,
    '"$@"',
  ].join(' ');
  return [
    '#!/bin/sh',
    `${WRAPPER_MARKER} [${hookName}]`,
    '#',
    '# Installed by packages/ctm/lib/landing/eventual-hooks-install.js for an ENROLLED',
    `# repository (wrapper version ${WRAPPER_VERSION}). Do not edit this file: the installer verifies`,
    '# it byte for byte against its own rendering, and the file name plus those bytes are the',
    '# wrapper-version proof the pinned driver relies on (the driver itself hard-codes hookVersion 2).',
    '#',
    '# node/driver/root/target/chain are baked from the verified runtime pin; the driver parses exactly',
    '# those options and forwards the original Git argv and stdin to the chained hook, if any.',
    invocation,
    '',
  ].join('\n');
}

// `<common>/hooks`, proven to be this repository's own real directory. `core.hooksPath` is read with git
// itself (never guessed) so a redirection is refused instead of silently ignored: hooks installed under
// the default path while git reads another one would be no fence at all.
function resolveHooksDir(common, cwd, fsImpl) {
  const commonStat = lstatOrNull(fsImpl, common);
  if (commonStat === null || commonStat.isSymbolicLink() || !commonStat.isDirectory()) {
    throw hookError(HOOKS_DIR_INVALID, `${common} is not a real directory`, { common });
  }
  const hooksDir = path.join(common, 'hooks');
  const hooksStat = lstatOrNull(fsImpl, hooksDir);
  if (hooksStat !== null) {
    if (hooksStat.isSymbolicLink() || !hooksStat.isDirectory()) {
      throw hookError(HOOKS_DIR_INVALID, `${hooksDir} is not a real directory`, { hooksDir });
    }
    // A symlinked ANCESTOR is not refused (macOS /var -> /private/var is normal), but the hooks directory
    // itself must be the one this common dir names: compare the canonical forms.
    let canonicalHooks;
    let canonicalCommon;
    try {
      canonicalHooks = fsImpl.realpathSync(hooksDir);
      canonicalCommon = fsImpl.realpathSync(common);
    } catch (error) {
      throw hookError(HOOKS_DIR_INVALID, `cannot canonicalize ${hooksDir}: ${error.message}`, { hooksDir, cause: error });
    }
    if (canonicalHooks !== path.join(canonicalCommon, 'hooks')) {
      throw hookError(HOOKS_DIR_INVALID, `${hooksDir} is not this repository's hooks directory`, { hooksDir, canonicalHooks });
    }
  }
  let configured;
  try {
    configured = runGitRaw(cwd, ['config', '--get', 'core.hooksPath']);
  } catch (error) {
    throw hookError(HOOKS_PATH_REDIRECTED, `cannot read core.hooksPath: ${error.message}`, { cause: error });
  }
  if (configured.status === 0 && String(configured.stdout).trim() !== '') {
    throw hookError(HOOKS_PATH_REDIRECTED, `core.hooksPath is set to ${String(configured.stdout).trim()}; hooks installed in ${hooksDir} would never run`, { hooksPath: String(configured.stdout).trim() });
  }
  if (configured.status !== 0 && configured.status !== 1) {
    throw hookError(HOOKS_PATH_REDIRECTED, `cannot read core.hooksPath: git exited ${configured.status}`, { status: configured.status });
  }
  return hooksDir;
}

// The pinned engine the hooks must execute: the verified pin, the driver inside its own CLI directory, and
// the hooks directory. Every failure is a typed refusal; nothing here falls back to main.
function resolveLayout(request, deps) {
  const fsImpl = deps.fsImpl || fs;
  const root = request.root;
  const target = request.target;
  if (typeof root !== 'string' || root === '') throw hookError(REQUEST_INVALID, 'the eventual hook installer needs { root }');
  if (typeof target !== 'string' || target === '') throw hookError(REQUEST_INVALID, 'the eventual hook installer needs { target }');
  const resolvePin = deps.resolveRuntimePin
    || (deps.runtimePin && deps.runtimePin.resolveRuntimePin)
    || runtimePin.resolveRuntimePin;
  const pinned = resolvePin({ root });
  if (!pinned || typeof pinned.script !== 'string' || pinned.script === '' || !pinned.pin) {
    throw hookError(DRIVER_INVALID, 'the runtime pin reader returned no pinned script');
  }
  const driver = path.join(path.dirname(pinned.script), DRIVER_BASENAME);
  const driverStat = lstatOrNull(fsImpl, driver);
  if (driverStat === null) {
    throw hookError(DRIVER_MISSING, `the pinned driver ${driver} is missing from the pinned checkout`, { driver });
  }
  if (driverStat.isSymbolicLink() || !driverStat.isFile()) {
    throw hookError(DRIVER_INVALID, `the pinned driver ${driver} is not a regular file`, { driver });
  }
  const common = deps.common === undefined ? path.dirname(path.resolve(root)) : deps.common;
  const hooksDir = resolveHooksDir(common, deps.gitCwd || path.dirname(pinned.script), fsImpl);
  return { fsImpl, root, target, pin: pinned.pin, driver, common, hooksDir };
}

function hookPath(layout, hookName) {
  return path.join(layout.hooksDir, hookName);
}

function chainPath(layout, hookName) {
  return path.join(layout.hooksDir, `${hookName}${CHAIN_SUFFIX}`);
}

function expectedWrappers(layout, deps) {
  const node = deps.node || process.execPath;
  const out = new Map();
  for (const hookName of HOOK_NAMES) {
    out.set(hookName, renderHookWrapper({
      hookName,
      node,
      driver: layout.driver,
      root: layout.root,
      target: layout.target,
      chain: chainPath(layout, hookName),
    }));
  }
  return out;
}

// What is at `<hooks>/<name>` right now. `managed-legacy` is the retired `landing-ref-guard.sh` wrapper:
// it is OURS, and upgrading it deliberately does NOT chain it — its LAND_TOKEN/manual fast-forward policy
// is exactly what the v2 driver replaces, so chaining it would re-authorize moves the v2 policy refuses
// (and would collide with a foreign hook already preserved at `.chained`).
//
// A symlink, a directory or any other non-regular entry at the hook path is NOT preserved and NOT
// overwritten: it is a typed refusal, because "hook" for this installer means one executable regular file
// whose bytes can be copied and compared.
function classifyHook(layout, hookName) {
  const file = hookPath(layout, hookName);
  const stat = lstatOrNull(layout.fsImpl, file);
  if (stat === null) return { state: 'absent', file, stat: null, content: null };
  if (stat.isSymbolicLink() || !stat.isFile()) {
    const kind = stat.isSymbolicLink() ? 'a symlink' : stat.isDirectory() ? 'a directory' : 'not a regular file';
    throw hookError(HOOK_INVALID, `${file} is ${kind}; this installer only replaces a regular file`, { file, hookName });
  }
  let content;
  try {
    content = layout.fsImpl.readFileSync(file, 'utf8');
  } catch (error) {
    throw hookError(HOOK_INVALID, `cannot read ${file}: ${error.message}`, { file, cause: error });
  }
  if (content.includes(WRAPPER_MARKER)) return { state: 'managed-v2', file, stat, content };
  if (content.includes(LEGACY_GUARD_MARKER)) return { state: 'managed-legacy', file, stat, content };
  return { state: 'foreign', file, stat, content };
}

// One durable atomic write inside the hooks directory: private temp file, explicit chmod (before the fsync,
// and before umask can matter), file fsync, close, a publish step, directory fsync.
//
// Two publish shapes, deliberately different:
//   * `replace: true` (our OWN wrapper) renames the temp over the hook path — an atomic replace, which is
//     what re-installing an identical file needs;
//   * `replace: false` (a preserved FOREIGN chain) LINKS the temp into place and then unlinks the temp.
//     `link(2)` fails with EEXIST instead of clobbering, so a chain another installer created between this
//     call's preflight and this publish is never overwritten — the install refuses instead. The temp lives
//     in the same directory, so the link is same-filesystem and atomic.
//
// A reader (git, mid-transaction) never sees a half-written file. Durability, however, is established only
// once the DIRECTORY fsync below returns: before that the entry can be visible and still be lost by a
// crash, so this function never reports success earlier than that.
function writeDurableFile(layout, tempName, dest, bytes, mode, options = {}) {
  const replace = options.replace !== false;
  const fsImpl = layout.fsImpl;
  const temp = path.join(layout.hooksDir, tempName);
  let fd = null;
  try {
    fsImpl.mkdirSync(layout.hooksDir, { recursive: true });
    fd = fsImpl.openSync(temp, 'wx', mode);
    fsImpl.writeFileSync(fd, bytes);
    fsImpl.chmodSync(temp, mode);
    fsImpl.fsyncSync(fd);
    const writing = fd;
    fd = null;
    fsImpl.closeSync(writing);
    if (replace) {
      fsImpl.renameSync(temp, dest);
    } else {
      try {
        fsImpl.linkSync(temp, dest);
      } catch (error) {
        if (error && error.code === 'EEXIST') {
          throw hookError(HOOK_CONFLICT, `${dest} was created by another installer while this one was running; refusing to overwrite it`, {
            file: dest,
            cause: error,
          });
        }
        throw error;
      }
      fsImpl.unlinkSync(temp);
    }
    publicationStore.syncDirectory(layout.hooksDir, fsImpl);
  } catch (error) {
    if (fd !== null) {
      try {
        fsImpl.closeSync(fd);
      } catch (closeError) {
        /* expected: the descriptor is abandoned because the write failed; the write failure is the error
           that matters and is rethrown unchanged */
      }
    }
    try {
      fsImpl.rmSync(temp, { force: true });
    } catch (cleanupError) {
      /* expected: the temp file is private to this call; a failed cleanup leaves a stray dotfile in the
         hooks directory, never a half-installed hook */
    }
    // A lost publish race is the caller's typed conflict, not an I/O failure: the destination it refused to
    // clobber belongs to someone else.
    if (error && error.code === HOOK_CONFLICT) throw error;
    throw hookError(INSTALL_FAILED, `cannot write ${dest}: ${error.message}`, { file: dest, cause: error });
  }
  return dest;
}

// The wrapper's own executable bytes, written durably over the hook path.
function writeHookFileAtomic(layout, hookName, content) {
  return writeDurableFile(
    layout,
    `.${hookName}.eventual.${process.pid}.${Date.now()}`,
    hookPath(layout, hookName),
    content,
    0o755,
  );
}

// Preserve a FOREIGN hook as `<name>.chained` — a COPY, published with the no-clobber primitive and written
// durably before the wrapper replaces the hook path, so the original is never missing: a failure while
// installing the wrapper leaves the foreign hook exactly where it was (and a re-run reports the collision,
// which is the honest state). Its bytes and its permission bits are copied verbatim; a foreign script is
// never edited, and a `.chained` name that appeared after preflight is never overwritten — that race is
// reported as the same `eventual_hook_conflict` preflight would have reported.
function writeChainCopy(layout, hookName, state) {
  const mode = state.stat.mode & 0o777;
  return writeDurableFile(
    layout,
    `.${hookName}${CHAIN_SUFFIX}.eventual.${process.pid}.${Date.now()}`,
    chainPath(layout, hookName),
    layout.fsImpl.readFileSync(state.file),
    mode,
    { replace: false },
  );
}

// Re-establish durability for a wrapper this installer already accepts as correct (byte-identical and
// executable): chmod it back to 0o755, fsync the file itself and then its directory. Without this, a
// wrapper that is merely VISIBLE because an earlier fsync was lost would be reported as installed.
function refsyncInstalledHook(layout, file) {
  const fsImpl = layout.fsImpl;
  fsImpl.chmodSync(file, 0o755);
  const fd = fsImpl.openSync(file, 'r');
  try {
    fsImpl.fsyncSync(fd);
  } finally {
    fsImpl.closeSync(fd);
  }
  publicationStore.syncDirectory(layout.hooksDir, fsImpl);
}

// Materialize the hooks directory, but only as a REAL directory this repository owns.
function ensureHooksDir(layout) {
  const fsImpl = layout.fsImpl;
  const stat = lstatOrNull(fsImpl, layout.hooksDir);
  if (stat === null) fsImpl.mkdirSync(layout.hooksDir, { recursive: true, mode: 0o755 });
}

// Install (or refresh) both v2 wrappers for an enrolled repository.
//
// Preflight first — classification, collisions and the pinned driver are all decided before anything is
// written — then install hook by hook, preserving a foreign hook by durable copy before the wrapper
// replaces it. Idempotent by construction: the installed bytes are a pure function of the pin, the target
// and the repository paths, so a second run rewrites nothing, copies nothing again, and simply
// re-establishes the durability of what is already there.
function installEventualHooks(request = {}, deps = {}) {
  const layout = resolveLayout(request, deps);
  const expected = expectedWrappers(layout, deps);
  const existing = new Map();
  for (const hookName of HOOK_NAMES) {
    const state = classifyHook(layout, hookName);
    existing.set(hookName, state);
    if (state.state !== 'foreign') continue;
    const chained = chainPath(layout, hookName);
    if (lstatOrNull(layout.fsImpl, chained) !== null) {
      throw hookError(HOOK_CONFLICT, `${chained} already exists; refusing to duplicate the foreign ${state.file} on top of it`, {
        hook: state.file,
        chained,
      });
    }
  }
  ensureHooksDir(layout);
  const installed = [];
  const actions = [];
  for (const hookName of HOOK_NAMES) {
    const state = existing.get(hookName);
    const content = expected.get(hookName);
    const file = hookPath(layout, hookName);
    const same = state.state === 'managed-v2' && state.content === content
      && ((state.stat.mode & 0o111) === 0o111);
    let action = 'unchanged';
    try {
      if (state.state === 'foreign') {
        // The COPY lands first, so the foreign hook is never missing — not even if the wrapper write
        // below fails.
        writeChainCopy(layout, hookName, state);
      }
      if (same) {
        refsyncInstalledHook(layout, file);
      } else {
        writeHookFileAtomic(layout, hookName, content);
        action = state.state === 'absent' ? 'installed' : 'updated';
      }
    } catch (error) {
      // A `.chained` name that another installer published while this one was running is its own refusal —
      // the destination belongs to someone else, so it is never reported as a failed write of ours.
      if (error && error.code === HOOK_CONFLICT) throw error;
      throw hookError(INSTALL_FAILED, `cannot install the ${hookName} hook: ${error.message}`, {
        hook: file,
        installed: installed.slice(),
        failed: hookName,
        cause: error,
      });
    }
    installed.push(file);
    actions.push({ hook: hookName, action });
  }
  const primary = actions.find((entry) => entry.hook === HOOK_REFERENCE_TRANSACTION) || actions[0];
  const chainedExisting = HOOK_NAMES
    .map((name) => chainPath(layout, name))
    .find((file) => lstatOrNull(layout.fsImpl, file) !== null) || null;
  return {
    version: WRAPPER_VERSION,
    action: primary.action,
    hook: hookPath(layout, HOOK_REFERENCE_TRANSACTION),
    chained: chainedExisting,
    engineRevision: layout.pin.engineRevision,
    pin: layout.pin,
    driver: layout.driver,
    hooksDir: layout.hooksDir,
    hookPaths: HOOK_NAMES.map((name) => hookPath(layout, name)),
    actions,
    installed,
  };
}

// Prove the installed hooks are EXACTLY the wrappers this pin, target and repository render — bytes,
// executable mode, regular non-symlink file — and that the pinned driver is still there. A marker or a
// version string in the installed file is never enough on its own: the whole file is compared.
//
// Returns `{version, engineRevision, hookPaths, chainedPaths, pin, driver, hooksDir}`; every failure is a
// typed refusal (`eventual_hook_missing` / `eventual_hook_invalid` / `eventual_hook_modified` /
// `eventual_driver_*`, plus the runtime pin's own refusals).
function verifyEventualHooks(request = {}, deps = {}) {
  const layout = resolveLayout(request, deps);
  const expected = expectedWrappers(layout, deps);
  const hookPaths = [];
  for (const hookName of HOOK_NAMES) {
    const file = hookPath(layout, hookName);
    const stat = lstatOrNull(layout.fsImpl, file);
    if (stat === null) {
      throw hookError(HOOK_MISSING, `the ${hookName} hook is not installed at ${file}`, { hook: file, hookName });
    }
    if (stat.isSymbolicLink() || !stat.isFile()) {
      throw hookError(HOOK_INVALID, `${file} is not a regular file`, { hook: file, hookName });
    }
    if ((stat.mode & 0o111) !== 0o111) {
      throw hookError(HOOK_MODIFIED, `${file} is not executable`, { hook: file, hookName, mode: stat.mode & 0o777 });
    }
    let content;
    try {
      content = layout.fsImpl.readFileSync(file, 'utf8');
    } catch (error) {
      throw hookError(HOOK_INVALID, `cannot read ${file}: ${error.message}`, { hook: file, hookName, cause: error });
    }
    if (content !== expected.get(hookName)) {
      throw hookError(HOOK_MODIFIED, `${file} is not the wrapper this pin renders`, { hook: file, hookName });
    }
    hookPaths.push(file);
  }
  return {
    version: WRAPPER_VERSION,
    engineRevision: layout.pin.engineRevision,
    pin: layout.pin,
    driver: layout.driver,
    hooksDir: layout.hooksDir,
    hookPaths,
    chainedPaths: HOOK_NAMES.map((name) => chainPath(layout, name)),
  };
}

module.exports = {
  WRAPPER_VERSION,
  WRAPPER_MARKER,
  HOOK_NAMES,
  HOOK_REFERENCE_TRANSACTION,
  HOOK_PRE_PUSH,
  DRIVER_BASENAME,
  HOOK_MISSING,
  HOOK_INVALID,
  HOOK_MODIFIED,
  HOOK_CONFLICT,
  HOOKS_DIR_INVALID,
  HOOKS_PATH_REDIRECTED,
  DRIVER_MISSING,
  DRIVER_INVALID,
  INSTALL_FAILED,
  renderHookWrapper,
  shQuote,
  installEventualHooks,
  verifyEventualHooks,
};
