'use strict';

// The ONE
// narrow managed own-MCP runtime/script authority producer.
//
// What this module owns: turning "which code root is this process actually running from?" into ONE
// exact, frozen authority record for the `memda` MCP entry -- the managed command (the retained RAW
// runtime executable), the ONE stable script spelling, and the identity of the installation relations
// that make that spelling real (`current` pointer + authored compatibility link + script leaf for a
// release-slot installation; proven control ABSENCE + real non-link parents + script leaf for a flat
// payload). It consumes the canonical shared readers literally and nothing else:
//
//   @memda/shared/managed-runtime.js    -- the bounded metadata/policy/role DATA reader and the fresh
//                                         runtime verifiers. A SOURCE code root stays UNMANAGED (no
//                                         runtime claim is invented for a source checkout); a PUBLIC
//                                         code root is read as DATA here and proved by its callers.
//   @memda/shared/release-filesystem.js -- the ONE read-only ownership inspection of an installation
//                                         root (`inspectReleaseOwnership`).
//
// Purity contract: node builtins plus those two literal shared readers. Requiring this module
// performs NO filesystem read, NO probe, NO child process and NO environment/cwd mutation; every
// refusal happens inside a call. There is no production override/force option: a caller cannot widen
// the role, the layout, the script or the command, and an unknown/malformed/missing role is a
// REFUSAL -- never a source/PATH permission, never an ancestor scan.
//
// TWO managed profiles, ONE mode. A PUBLIC own code root is admitted under exactly one of two
// FINITE layouts, and BOTH report `mode: 'managed'` so the caller performs the SAME one fresh async
// proof before its mutex and the SAME cheap original bookend before its first effect:
//
//   * `layoutMode: 'slot'` -- the installer's `releases/<slot>` + `current` + authored `current/memda`
//     compatibility link. The default own code root under an exact `releases/<slot>` gets this law and
//     NOTHING else: a failed inspection or a non-current slot refuses, it never falls back to flat. On
//     win32 (where no directory link is authored at the installation root and `current` is
//     the pointer SET in `pointers.json`) this SAME slot is named through the admitted pointer record:
//     the canonical spelling is `<slotDir>/memda/bin/memda-mcp-stdio.js` -- exactly what the
//     installer's own `resolveInstalledCodePath` yields -- with the identity proved from that slot
//     directory instead of the absent compatibility link.
//   * `layoutMode: 'flat'` -- the fully QUALIFIED public FLAT payload the existing cloud container
//     deployment ships (a Docker image root, no `current` pointer, no compatibility link). It is
//     admitted only for a root the canonical reader has ALREADY admitted as its own PUBLIC role with
//     its raw policy digest and a MODERN ten-field receipt + seven-field PUBLIC npm runner, and only
//     when EVERY fixed installer control is proven ABSENT by lstat and the `memda`/`bin` parents are
//     real non-link directories with a regular non-link final leaf at the exact physical spelling.
//
// A refusal is never a downgrade: an UNQUALIFIED flat root (a bare public template, a missing
// receipt, an unknown role, a policy mismatch, or any present installer control -- a dangling symlink
// included) never falls back to the source/unmanaged selection, and a broken managed control is never
// read as "flat". There is no availability/native flag and no environment switch to widen either law.
//
// What this module may NOT do: no private installer import, no application/CTM DB, no native addon,
// no core SQLite, no child executor of its own, no global runtime cache/registry and no cleanup
// authority. It writes nothing.

const fs = require('node:fs');
const path = require('node:path');

const {
  assertContextSelection,
  readExpectedManagedRuntimeContext,
  verifyManagedRuntimeContextAsync,
} = require('@memda/shared/managed-runtime.js');
const { inspectReleaseOwnership } = require('@memda/shared/release-filesystem.js');

/** The ONE refusal code this owner authors. */
const MCP_OWN_AUTHORITY_CODE = 'MCP_OWN_AUTHORITY_INVALID';

/** The ONE fixed phase vocabulary. A phase is a label, never caller text, a parser message, an OS
 *  error string or a path. */
const MCP_OWN_AUTHORITY_PHASES = Object.freeze([
  'options', 'code-root', 'context', 'role', 'layout', 'flat', 'install-root', 'pointer', 'slot',
  'compat-link', 'script', 'identity', 'selection', 'verification',
]);

/**
 * The ONE refusal class this owner authors, carrying a PRIVATE brand and an IMMUTABLE
 * `code`/`phase`/`message`. The brand lives with the class and nowhere else, so an object literal
 * that merely looks like this error is never admitted by `isMcpOwnAuthorityError`.
 */
class McpOwnAuthorityError extends Error {
  #brand = 'memda.mcp-own-authority-refusal';

  constructor(phase, message) {
    super(message);
    this.name = 'McpOwnAuthorityError';
    Object.defineProperty(this, 'code', {
      value: MCP_OWN_AUTHORITY_CODE, enumerable: false, writable: false, configurable: false,
    });
    Object.defineProperty(this, 'phase', {
      value: MCP_OWN_AUTHORITY_PHASES.includes(phase) ? phase : 'options',
      enumerable: true, writable: false, configurable: false,
    });
    Object.defineProperty(this, 'message', {
      value: message, enumerable: false, writable: false, configurable: false,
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

function isMcpOwnAuthorityError(value) {
  return McpOwnAuthorityError.is(value);
}

function refuse(phase, message) {
  return new McpOwnAuthorityError(phase, message);
}

/* -- the installation layout vocabulary ---------------------------------------------------------
 * These are the SAME fixed names the installer's own release owners use: `releases/<slot>`,
 * `current` -> `releases/<slot>`, and the `installCompatibilityLinks` literal `current/memda`. One
 * definition here, no second selector.
 */
const RELEASES_DIR_NAME = 'releases';
const CURRENT_LINK_NAME = 'current';
/** The directory the installer's compatibility links place at the installation root. */
const COMPAT_LINK_NAME = 'memda';
/** The Memda entry directory INSIDE a release slot / flat payload (the compatibility link points at it). */
const SLOT_ENTRY_DIR = 'packages/agent';
/** The stable stdio script, relative to that compatibility entry. */
const STDIO_SCRIPT_RELATIVE = Object.freeze(['bin', 'memda-mcp-stdio.js']);
/** The EXACT link literal `installCompatibilityLinks` authors for the `memda` entry. */
const AUTHORED_COMPAT_LITERAL = path.join(CURRENT_LINK_NAME, ownSlotEntryDir());

/**
 * The FIXED installer-control vocabulary whose ABSENCE qualifies a FLAT public payload root.
 * These are the installer package's own release-control names (its release-slots module's
 * `RELEASE_CONTROL_PATHS`, minus the environment/dotenv decoration this profile does not own). A root
 * that carries ANY of them is a managed installation -- or a broken one -- and is never read as flat.
 * `.git` is opaque VCS metadata and is deliberately not in this finite set.
 */
const FLAT_CONTROL_NAMES = Object.freeze([
  '.state', RELEASES_DIR_NAME, '.staging', 'receipts', CURRENT_LINK_NAME, 'previous',
  '.update-lease.json', 'update-failed.json',
]);

/**
 * The module's OWN default code root: `<...>/memda/lib` -> `<...>`. In an installed payload this is
 * a release slot; in a source checkout it is the repository root, whose own `memdaRuntime` role is
 * `source`.
 */
function defaultOwnCodeRoot() {
  return path.resolve(__dirname, '..', '..', '..');
}

/**
 * The Memda entry directory INSIDE a release slot / flat payload / source root (what the authored
 * compatibility link points at), derived from this module's own place under its code root rather
 * than spelled: the tools tree keeps it at `memda`, the open-source layout at `packages/agent`, while
 * the compatibility link at the installation root keeps its own name (COMPAT_LINK_NAME) in both.
 */
function ownSlotEntryDir() {
  return path.relative(defaultOwnCodeRoot(), path.resolve(__dirname, '..'));
}

function isAbsoluteNonEmpty(value) {
  return typeof value === 'string' && value.length > 0 && path.isAbsolute(value);
}

/**
 * The platform the layout laws are evaluated under. A caller may INJECT it -- so a test on any host can
 * drive the other platform's law -- and the module's own default is the HOST platform. A context with
 * no `process` at all (the `vm`-loaded sandboxes this module is exercised in) keeps the POSIX reading
 * this module has always had instead of failing on the missing global.
 */
function ownPlatform(injected) {
  if (typeof injected === 'string' && injected.length > 0) return injected;
  return typeof process === 'object' && process !== null && typeof process.platform === 'string'
    ? process.platform
    : 'posix';
}

function boundedIdentity(stat) {
  return Object.freeze({
    dev: String(stat.dev),
    ino: String(stat.ino),
    mode: String(stat.mode),
    size: String(stat.size),
    // mtimeNs is carried as IDENTITY, never as a freshness/timestamp policy: a same-inode, same-size
    // rewrite of the script leaf still changes it, so the bookend observes the substitution instead
    // of silently accepting it.
    mtimeNs: String(stat.mtimeNs),
  });
}

function sameBoundedIdentity(left, right) {
  return Boolean(left) && Boolean(right)
    && left.dev === right.dev
    && left.ino === right.ino
    && left.mode === right.mode
    && left.size === right.size
    && left.mtimeNs === right.mtimeNs;
}

/** The final leaf must be a regular, non-link file: a directory, an alias or any other object type
 *  refuses rather than being followed. */
function readRegularLeaf(target) {
  let stat;
  try {
    stat = fs.lstatSync(target, { bigint: true });
  } catch {
    throw refuse('script', 'the stable stdio script is missing');
  }
  if (stat.isSymbolicLink() || !stat.isFile()) {
    throw refuse('script', 'the stable stdio script is not a regular file');
  }
  return stat;
}

/** A flat payload PARENT must be a real, non-link directory: a symlinked or otherwise non-directory
 *  parent is an alias relation this profile does not own, so it refuses rather than being followed. */
function readRealDirectory(target, label, phase = 'flat') {
  let stat;
  try {
    stat = fs.lstatSync(target, { bigint: true });
  } catch {
    throw refuse(phase, `the ${label} is missing`);
  }
  if (stat.isSymbolicLink() || !stat.isDirectory()) {
    throw refuse(phase, `the ${label} is not a real non-link directory`);
  }
  return stat;
}

/**
 * Read the code root's own role/policy/receipt DATA through the canonical shared reader. A refusal
 * from that reader is a refusal here: a missing, malformed or unknown role is NEVER reinterpreted as
 * a source/PATH permission.
 */
function readOwnContext(codeRoot) {
  let context;
  try {
    context = readExpectedManagedRuntimeContext(codeRoot);
  } catch {
    throw refuse('context', 'the own managed runtime context could not be read');
  }
  if (context.role !== 'source' && context.role !== 'public') {
    throw refuse('role', 'the own managed runtime role is not one this product authors');
  }
  return context;
}

/**
 * Inspect ONE explicit installation root read-only and return its canonical layout plus the admitted
 * `current` pointer. There is no ancestor scan and no PATH fallback: an unowned, dangling, nonlink or
 * non-release root refuses.
 */
function inspectInstallation(installRoot, platform = ownPlatform()) {
  let ownership;
  try {
    ownership = inspectReleaseOwnership(installRoot, { platform });
  } catch {
    throw refuse('install-root', 'the managed installation root is not an owned release root');
  }
  const current = ownership.pointers.current;
  if (!current) throw refuse('pointer', 'the managed installation has no current release pointer');
  return Object.freeze({
    installRoot: ownership.layout.installRoot,
    current: Object.freeze({
      slotId: current.slotId,
      slotDir: current.slotDir,
      target: current.target,
    }),
  });
}

/**
 * Prove and capture the installation RELATIONS that make the stable script spelling real:
 *   * `<installRoot>/memda` is a symlink whose EXACT literal is the authored `current/memda`
 *     (never an arbitrary same-realpath alias);
 *   * `<installRoot>/memda/bin/memda-mcp-stdio.js` is a regular non-link leaf;
 *   * its real path is EXACTLY this slot's own script.
 * Everything is captured as identity so a later bookend COMPARES instead of rebinding.
 */
function captureInstallIdentity({ installRoot, codeRoot }) {
  const compatLink = path.join(installRoot, COMPAT_LINK_NAME);
  let linkStat;
  try {
    linkStat = fs.lstatSync(compatLink, { bigint: true });
  } catch {
    // Before the compatibility links exist (mid-activation) there is NO authority to infer: refuse.
    throw refuse('compat-link', 'the installation compatibility link is not available yet');
  }
  if (!linkStat.isSymbolicLink()) {
    throw refuse('compat-link', 'the installation compatibility entry is not an authored link');
  }
  let literal = null;
  try {
    literal = fs.readlinkSync(compatLink);
  } catch {
    throw refuse('compat-link', 'the installation compatibility link is unreadable');
  }
  if (literal !== AUTHORED_COMPAT_LITERAL) {
    throw refuse('compat-link', 'the installation compatibility link is not the authored current link');
  }
  const stableScript = path.join(compatLink, ...STDIO_SCRIPT_RELATIVE);
  const slotScript = path.join(codeRoot, ownSlotEntryDir(), ...STDIO_SCRIPT_RELATIVE);
  const stableLeaf = readRegularLeaf(stableScript);
  let realScript = null;
  try {
    realScript = fs.realpathSync(stableScript);
  } catch {
    throw refuse('script', 'the stable stdio script is unreadable');
  }
  if (realScript !== slotScript) {
    throw refuse('script', 'the stable stdio script is not the current slot script');
  }
  const slotLeaf = readRegularLeaf(slotScript);
  return Object.freeze({
    compatLink,
    compatLiteral: literal,
    compatIdentity: boundedIdentity(linkStat),
    script: stableScript,
    scriptIdentity: boundedIdentity(stableLeaf),
    slotScript,
    slotScriptIdentity: boundedIdentity(slotLeaf),
  });
}

function sameInstallIdentity(retained, current) {
  return Boolean(retained) && Boolean(current)
    && retained.compatLink === current.compatLink
    && retained.compatLiteral === current.compatLiteral
    && sameBoundedIdentity(retained.compatIdentity, current.compatIdentity)
    && retained.script === current.script
    && sameBoundedIdentity(retained.scriptIdentity, current.scriptIdentity)
    && retained.slotScript === current.slotScript
    && sameBoundedIdentity(retained.slotScriptIdentity, current.slotScriptIdentity);
}

/**
 * The same installation RELATION proof for a platform that authors NO directory link at the
 * installation root. On win32 `current`/`previous` are read from the pointer SET and the same-named
 * junctions are a convenience the installer deliberately skips for directories (a Windows junction is
 * never traversable), so `<installRoot>/memda` does not exist and the installer names the ACTIVE
 * RELEASE's own payload instead (`resolveInstalledCodePath` -> `releases/<slot>`, then
 * `<slotDir>/memda/bin/memda-mcp-stdio.js`). The installation identity is therefore the release SLOT
 * directory the admitted pointer record names plus that exact script leaf, captured as identity so a
 * later bookend COMPARES instead of rebinding. The admitted pointer record itself (slotId + canonical
 * `releases/<slot>` target) is re-proved by `inspectInstallation` on every read, never trusted here.
 */
function captureWin32InstallIdentity({ installRoot, slotDir }) {
  const script = path.join(slotDir, ownSlotEntryDir(), ...STDIO_SCRIPT_RELATIVE);
  const slotStat = readRealDirectory(slotDir, 'release slot', 'slot');
  const leafStat = readRegularLeaf(script);
  let realScript = null;
  try {
    realScript = fs.realpathSync(script);
  } catch {
    throw refuse('script', 'the win32 stdio script is unreadable');
  }
  if (realScript !== script) {
    throw refuse('script', 'the win32 stdio script is not the exact physical spelling');
  }
  return Object.freeze({
    profile: 'win32',
    installRoot,
    slotDir,
    slotIdentity: boundedIdentity(slotStat),
    script,
    scriptIdentity: boundedIdentity(leafStat),
  });
}

function sameWin32InstallIdentity(retained, current) {
  return Boolean(retained) && Boolean(current)
    && retained.profile === current.profile
    && retained.installRoot === current.installRoot
    && retained.slotDir === current.slotDir
    && sameBoundedIdentity(retained.slotIdentity, current.slotIdentity)
    && retained.script === current.script
    && sameBoundedIdentity(retained.scriptIdentity, current.scriptIdentity);
}

/** The explicit internal installation root, resolved to its PHYSICAL spelling and admitted only as a
 *  real, non-link directory. A missing, aliased or non-directory root refuses before any control read. */
function resolveRealDirectory(root) {
  let real;
  try {
    real = fs.realpathSync(root);
  } catch {
    throw refuse('install-root', 'the managed installation root is unavailable');
  }
  readRealDirectory(real, 'managed installation root', 'install-root');
  return real;
}

/** True only when EVERY fixed installer control is genuinely ABSENT (lstat ENOENT, per name) at
 *  this root. A present entry of ANY kind -- a real directory, a regular file, a symlink (dangling
 *  included) or any other object -- is a managed control and reports `false`; a non-ENOENT IO error is
 *  never an absence proof and refuses. */
function hasNoManagedControls(root) {
  for (const name of FLAT_CONTROL_NAMES) {
    try {
      fs.lstatSync(path.join(root, name), { bigint: true });
    } catch (error) {
      if (error && error.code === 'ENOENT') continue;
      throw refuse('flat', 'the own managed root controls could not be inspected');
    }
    return false;
  }
  return true;
}

/**
 * Prove the FLAT layout of ONE already-qualified PUBLIC root, and capture the identity a later
 * bookend COMPARES rather than rebinds. Two proofs, both per-name and both fixed-label:
 *
 *   1. ABSENCE -- `hasNoManagedControls` above: a present installer control means this root is a
 *      managed installation, so flat refuses rather than being read as a flat payload.
 *   2. RELATION -- `memda` and `bin` are real non-link directories and the final leaf is a regular
 *      non-link file at the EXACT physical spelling. A flat payload has no `current` pointer and no
 *      compatibility link, so none is required -- and none is admitted.
 */
function captureFlatLayout(codeRoot) {
  if (!hasNoManagedControls(codeRoot)) {
    throw refuse('flat', 'the own managed root carries a managed control, not a flat public payload');
  }
  const entryDir = path.join(codeRoot, ownSlotEntryDir());
  const binDir = path.join(entryDir, ...STDIO_SCRIPT_RELATIVE.slice(0, -1));
  const script = path.join(codeRoot, ownSlotEntryDir(), ...STDIO_SCRIPT_RELATIVE);
  const rootStat = readRealDirectory(codeRoot, 'own code root');
  const entryStat = readRealDirectory(entryDir, 'own payload entry directory');
  const binStat = readRealDirectory(binDir, 'own payload bin directory');
  const leafStat = readRegularLeaf(script);
  let realScript;
  try {
    realScript = fs.realpathSync(script);
  } catch {
    throw refuse('script', 'the flat stdio script is unreadable');
  }
  if (realScript !== script) {
    throw refuse('script', 'the flat stdio script is not the exact physical spelling');
  }
  return Object.freeze({
    script,
    identity: Object.freeze({
      codeRoot,
      rootIdentity: boundedIdentity(rootStat),
      entry: Object.freeze({ path: entryDir, identity: boundedIdentity(entryStat) }),
      bin: Object.freeze({ path: binDir, identity: boundedIdentity(binStat) }),
      script,
      scriptIdentity: boundedIdentity(leafStat),
    }),
  });
}

function sameFlatIdentity(retained, current) {
  return Boolean(retained) && Boolean(current)
    && retained.codeRoot === current.codeRoot
    && sameBoundedIdentity(retained.rootIdentity, current.rootIdentity)
    && retained.entry.path === current.entry.path
    && sameBoundedIdentity(retained.entry.identity, current.entry.identity)
    && retained.bin.path === current.bin.path
    && sameBoundedIdentity(retained.bin.identity, current.bin.identity)
    && retained.script === current.script
    && sameBoundedIdentity(retained.scriptIdentity, current.scriptIdentity);
}

/** A caller that names a script in a managed profile may only name the EXACT canonical
 *  spelling for that profile. An empty/absent value means "use the canonical spelling"; anything else
 *  -- including an alias that resolves to the same inode -- refuses. */
function admitCallerScript(stdioScript, script) {
  if (stdioScript !== undefined && stdioScript !== null && stdioScript !== '' && stdioScript !== script) {
    throw refuse('script', 'a managed own entry may only use the canonical stable stdio script');
  }
}

/** The managed command is ALWAYS the retained RAW runtime executable the canonical reader admitted;
 *  there is no controller/branded/PATH preference and no fallback to an explicit executable. */
function admitManagedCommand(context) {
  const command = context.capture ? context.capture.execPath : null;
  if (!isAbsoluteNonEmpty(command)) {
    throw refuse('context', 'the managed runtime has no absolute retained executable');
  }
  return command;
}

/** The SLOT profile: `releases/<slot>` + `current` + the authored `current/memda` compatibility
 *  link, normalized to the installation's CURRENT release slot. On win32 the SAME slot is named
 *  directly through the admitted pointer record, because no directory link is authored there. */
function slotAuthority({ install, context, stdioScript, platform = ownPlatform() }) {
  if (context.role !== 'public') {
    throw refuse('role', 'the managed installation code root is not a public runtime payload');
  }
  const win32 = platform === 'win32';
  const script = win32
    ? path.join(install.current.slotDir, ownSlotEntryDir(), ...STDIO_SCRIPT_RELATIVE)
    : path.join(install.installRoot, COMPAT_LINK_NAME, ...STDIO_SCRIPT_RELATIVE);
  admitCallerScript(stdioScript, script);
  return Object.freeze({
    mode: 'managed',
    layoutMode: 'slot',
    platform,
    codeRoot: install.current.slotDir,
    installRoot: install.installRoot,
    slotId: install.current.slotId,
    command: admitManagedCommand(context),
    script,
    context,
    identity: win32
      ? captureWin32InstallIdentity({
        installRoot: install.installRoot,
        slotDir: install.current.slotDir,
      })
      : captureInstallIdentity({
        installRoot: install.installRoot,
        codeRoot: install.current.slotDir,
      }),
  });
}

/** The FLAT profile: the qualified public container payload, whose code root IS the installation root
 *  and whose script is `<codeRoot>/memda/bin/memda-mcp-stdio.js`. */
function flatAuthority({ codeRoot, context, stdioScript }) {
  if (context.role !== 'public') {
    throw refuse('role', 'the flat own code root is not a public runtime payload');
  }
  const script = path.join(codeRoot, ownSlotEntryDir(), ...STDIO_SCRIPT_RELATIVE);
  admitCallerScript(stdioScript, script);
  const layout = captureFlatLayout(codeRoot);
  return Object.freeze({
    mode: 'managed',
    layoutMode: 'flat',
    codeRoot,
    installRoot: codeRoot,
    slotId: null,
    command: admitManagedCommand(context),
    script,
    context,
    identity: layout.identity,
  });
}

/**
 * Capture the own managed runtime authority ONCE per operation.
 *
 * `managedInstallRoot` is the INTERNAL explicit installation root an installer CLI passes after its
 * own canonical install admission (its module is a template copy, so the template's own `__dirname`
 * cannot name the installed code). It is never read from an HTTP body, the environment or a client
 * config. `codeRoot` is this caller's own code root (defaults to the module's own `../..`).
 *
 * A SOURCE role returns `{ mode: 'source' }` -- the unmanaged source selection -- and this module
 * makes no runtime claim for it. A PUBLIC role is normalized to the installation's CURRENT release
 * slot and the authored compatibility script, OR -- for a code root that is not an exact
 * `releases/<slot>` -- to the fully QUALIFIED FLAT public payload profile. A stale (non-current) slot,
 * a missing pointer/link/script, a caller-named noncanonical script, an UNQUALIFIED flat root (a bare
 * template, a missing modern receipt, an unknown role, a policy mismatch) and every malformed control
 * refuse. Neither profile ever falls back to the other, and neither falls back to the source/PATH
 * selection.
 */
function captureOwnManagedRuntime({ codeRoot, managedInstallRoot, stdioScript, platform } = {}) {
  const ownPlat = ownPlatform(platform);
  const explicitRoot = managedInstallRoot === undefined || managedInstallRoot === null
    ? null
    : managedInstallRoot;
  if (explicitRoot !== null && !isAbsoluteNonEmpty(explicitRoot)) {
    throw refuse('install-root', 'the managed installation root must be an absolute path');
  }
  if (explicitRoot !== null) {
    // The caller's own module root is a TEMPLATE here: the installed code root is resolved from the
    // inspected installation (slot profile) or IS this root (flat profile), and the same shared reader
    // is used on it in both cases.
    const physicalRoot = resolveRealDirectory(explicitRoot);
    // A root with NO installer control at all is considered as the flat profile; any broken managed
    // control is decided by the STRICT slot inspection below (which refuses), never read as flat.
    if (hasNoManagedControls(physicalRoot)) {
      const context = readOwnContext(physicalRoot);
      return flatAuthority({ codeRoot: physicalRoot, context, stdioScript });
    }
    const install = inspectInstallation(physicalRoot, ownPlat);
    const context = readOwnContext(install.current.slotDir);
    return slotAuthority({ install, context, stdioScript, platform: ownPlat });
  }
  const requestedRoot = codeRoot === undefined ? defaultOwnCodeRoot() : codeRoot;
  if (!isAbsoluteNonEmpty(requestedRoot)) {
    throw refuse('code-root', 'the own code root must be an absolute path');
  }
  const context = readOwnContext(requestedRoot);
  if (context.role === 'source') {
    return Object.freeze({
      mode: 'source',
      layoutMode: null,
      codeRoot: context.codeRoot,
      installRoot: null,
      slotId: null,
      command: null,
      script: null,
      context: null,
      identity: null,
    });
  }
  // A PUBLIC own code root under an exact `releases/<slot>` must BE the installation's current release
  // slot: derive the candidate physical installation root lexically, then prove the relationship. A
  // previous (stale) slot refuses rather than silently emitting its own temporary tuple, and a failed
  // inspection or a non-current slot is NEVER retried as a flat layout.
  const releasesDir = path.dirname(context.codeRoot);
  if (path.basename(releasesDir) === RELEASES_DIR_NAME) {
    const install = inspectInstallation(path.dirname(releasesDir), ownPlat);
    if (install.current.slotDir !== context.codeRoot) {
      throw refuse('slot', 'the loaded module is not the installation current release slot');
    }
    return slotAuthority({ install, context, stdioScript, platform: ownPlat });
  }
  // Anything else is considered ONLY as the FINITE qualified FLAT public profile: the canonical reader
  // already admitted this root's own PUBLIC role/policy/modern receipt above, and `flatAuthority`
  // proves every installer control ABSENT plus the real non-link `memda`/`bin`/leaf relation.
  return flatAuthority({ codeRoot: context.codeRoot, context, stdioScript });
}

/**
 * The CHEAP post-proof bookend, called after the full proof and immediately before the caller takes
 * any effect: re-project the retained selection's metadata (never re-hashing the binary) and
 * re-prove the installation relations this authority was captured from. A SOURCE authority is a no-op
 * (there is no managed relation to reassert).
 *
 * The re-proof is profile-exact and NEVER rebinds: the SLOT profile re-checks the current pointer, the
 * authored compatibility literal and the script leaf identity; the FLAT profile re-checks the ABSENCE
 * of every installer control and the real non-link `memda`/`bin`/leaf relation at the same physical
 * spelling. A new control, an alias, a replaced script or a moved root refuses with zero effects.
 */
function assertOwnManagedRuntimeSelection(authority) {
  if (!authority || typeof authority !== 'object') {
    throw refuse('options', 'a captured own managed runtime authority is required');
  }
  if (authority.mode === 'source') return true;
  if (authority.mode !== 'managed') {
    throw refuse('options', 'the captured own managed runtime authority is not recognized');
  }
  try {
    assertContextSelection(authority.context);
  } catch {
    throw refuse('selection', 'the managed runtime selection changed since it was proved');
  }
  if (authority.layoutMode === 'flat') {
    const current = captureFlatLayout(authority.codeRoot);
    if (current.script !== authority.script || !sameFlatIdentity(authority.identity, current.identity)) {
      throw refuse('identity', 'the flat own installation identity changed');
    }
    return true;
  }
  if (authority.layoutMode !== 'slot') {
    throw refuse('options', 'the captured own managed runtime layout is not recognized');
  }
  const install = inspectInstallation(authority.installRoot, authority.platform);
  if (install.current.slotId !== authority.slotId || install.current.slotDir !== authority.codeRoot) {
    throw refuse('pointer', 'the managed installation current release changed');
  }
  const win32 = authority.platform === 'win32';
  const current = win32
    ? captureWin32InstallIdentity({ installRoot: authority.installRoot, slotDir: authority.codeRoot })
    : captureInstallIdentity({ installRoot: authority.installRoot, codeRoot: authority.codeRoot });
  const same = win32
    ? sameWin32InstallIdentity(authority.identity, current)
    : sameInstallIdentity(authority.identity, current);
  if (!same) {
    throw refuse('identity', 'the managed installation identity changed');
  }
  return true;
}

/**
 * The ONE full fresh verification for a managed authority: the canonical async probe/hash proof of
 * the retained runtime (including the co-located npm CLI bytes/metadata and the original
 * directory/metadata/policy bookends), followed by the cheap re-proof of the installation relations
 * this authority was captured from. A SOURCE authority has nothing to verify -- an unmanaged source
 * selection is deliberately not a runtime claim -- and reports `null`. BOTH managed profiles ('slot'
 * and 'flat') run this SAME one full fresh proof, because both are the SAME managed `mode`; only the
 * cheap bookend's layout relation differs.
 *
 * There is deliberately NO synchronous twin here: the mutator's ONE full proof is async, and the
 * sync config/status helpers read DATA only (never a full sync binary hash on a server main loop).
 */
async function verifyOwnManagedRuntimeAsync(authority) {
  if (!authority || typeof authority !== 'object') {
    throw refuse('options', 'a captured own managed runtime authority is required');
  }
  if (authority.mode === 'source') return null;
  if (authority.mode !== 'managed') {
    throw refuse('options', 'the captured own managed runtime authority is not recognized');
  }
  let verified = null;
  try {
    verified = await verifyManagedRuntimeContextAsync(authority.context);
  } catch {
    throw refuse('verification', 'the managed runtime could not be freshly verified');
  }
  assertOwnManagedRuntimeSelection(authority);
  return verified;
}

module.exports = {
  MCP_OWN_AUTHORITY_CODE,
  MCP_OWN_AUTHORITY_PHASES,
  McpOwnAuthorityError,
  assertOwnManagedRuntimeSelection,
  captureOwnManagedRuntime,
  defaultOwnCodeRoot,
  isMcpOwnAuthorityError,
  ownSlotEntryDir,
  verifyOwnManagedRuntimeAsync,
};
