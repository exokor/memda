// @a4-section server/api-prompts/part-06 -- moved verbatim from ../../api-prompts.js (V lines 5159-6174) by tools/split-section.js. Edit the body
// normally; after any edit run `node tools/split-section.js rebuild <entry>` (see docs/contributing/split-files.md).
module.exports = function a4Section(srv) { // @a4-prelude-begin
const require = srv.$require;
let HOTKEY_BUILD_MARKER, HOTKEY_BUNDLE_DIR, HOTKEY_BUNDLE_EXEC, HOTKEY_LEGACY_BINARY, HOTKEY_PLIST,
  HOTKEY_PLIST_NAME, HOTKEY_SIGN_KEYCHAIN, HOTKEY_SWIFT_SOURCE, SCREEN_AUTH_BINARY, SCREEN_AUTH_NODE_SCRIPT,
  SCREEN_AUTH_PREFLIGHT_SCRIPT, SCREEN_AUTH_SIGN_IDENTIFIER, SCREEN_AUTH_SWIFT_SOURCE,
  SCREEN_CAPTURE_FIXTURE_SCRIPT, SCREEN_CAPTURE_NODE_SCRIPT, _getPublishedPermRules, _getPublishedSetting,
  _hotkeyBuildSignature, _hotkeyCtmPort, _pathExists, _writeHotkeyInfoPlist, classifyPermissionIntent, db,
  dbMaintenanceRunner, developerIdIdentityHashAsync, execFileAsync, fs, fsp, handlePermAIException,
  jsonResponse, localCodeSignIdentifierAsync, localCodeSignTeamIdAsync, memdaClient, os, path, perfTracker,
  permissionMatch, promptRouteError, readBody, reportRouteError, saveImageViaOwner, screenshotCaptureFixture,
  signCtmBinaryPreferDeveloperIdAsync, signHotkeyBundle, storageMigration, validatePermRule;
srv.$mirrors({
  HOTKEY_BUILD_MARKER: (v) => { HOTKEY_BUILD_MARKER = v; },
  HOTKEY_BUNDLE_DIR: (v) => { HOTKEY_BUNDLE_DIR = v; }, HOTKEY_BUNDLE_EXEC: (v) => { HOTKEY_BUNDLE_EXEC = v; },
  HOTKEY_LEGACY_BINARY: (v) => { HOTKEY_LEGACY_BINARY = v; }, HOTKEY_PLIST: (v) => { HOTKEY_PLIST = v; },
  HOTKEY_PLIST_NAME: (v) => { HOTKEY_PLIST_NAME = v; },
  HOTKEY_SIGN_KEYCHAIN: (v) => { HOTKEY_SIGN_KEYCHAIN = v; },
  HOTKEY_SWIFT_SOURCE: (v) => { HOTKEY_SWIFT_SOURCE = v; },
  SCREEN_AUTH_BINARY: (v) => { SCREEN_AUTH_BINARY = v; },
  SCREEN_AUTH_NODE_SCRIPT: (v) => { SCREEN_AUTH_NODE_SCRIPT = v; },
  SCREEN_AUTH_PREFLIGHT_SCRIPT: (v) => { SCREEN_AUTH_PREFLIGHT_SCRIPT = v; },
  SCREEN_AUTH_SIGN_IDENTIFIER: (v) => { SCREEN_AUTH_SIGN_IDENTIFIER = v; },
  SCREEN_AUTH_SWIFT_SOURCE: (v) => { SCREEN_AUTH_SWIFT_SOURCE = v; },
  SCREEN_CAPTURE_FIXTURE_SCRIPT: (v) => { SCREEN_CAPTURE_FIXTURE_SCRIPT = v; },
  SCREEN_CAPTURE_NODE_SCRIPT: (v) => { SCREEN_CAPTURE_NODE_SCRIPT = v; },
  _getPublishedPermRules: (v) => { _getPublishedPermRules = v; },
  _getPublishedSetting: (v) => { _getPublishedSetting = v; },
  _hotkeyBuildSignature: (v) => { _hotkeyBuildSignature = v; }, _hotkeyCtmPort: (v) => { _hotkeyCtmPort = v; },
  _pathExists: (v) => { _pathExists = v; }, _writeHotkeyInfoPlist: (v) => { _writeHotkeyInfoPlist = v; },
  classifyPermissionIntent: (v) => { classifyPermissionIntent = v; }, db: (v) => { db = v; },
  dbMaintenanceRunner: (v) => { dbMaintenanceRunner = v; },
  developerIdIdentityHashAsync: (v) => { developerIdIdentityHashAsync = v; },
  execFileAsync: (v) => { execFileAsync = v; }, fs: (v) => { fs = v; }, fsp: (v) => { fsp = v; },
  handlePermAIException: (v) => { handlePermAIException = v; }, jsonResponse: (v) => { jsonResponse = v; },
  localCodeSignIdentifierAsync: (v) => { localCodeSignIdentifierAsync = v; },
  localCodeSignTeamIdAsync: (v) => { localCodeSignTeamIdAsync = v; }, memdaClient: (v) => { memdaClient = v; },
  os: (v) => { os = v; }, path: (v) => { path = v; }, perfTracker: (v) => { perfTracker = v; },
  permissionMatch: (v) => { permissionMatch = v; }, promptRouteError: (v) => { promptRouteError = v; },
  readBody: (v) => { readBody = v; }, reportRouteError: (v) => { reportRouteError = v; },
  saveImageViaOwner: (v) => { saveImageViaOwner = v; },
  screenshotCaptureFixture: (v) => { screenshotCaptureFixture = v; },
  signCtmBinaryPreferDeveloperIdAsync: (v) => { signCtmBinaryPreferDeveloperIdAsync = v; },
  signHotkeyBundle: (v) => { signHotkeyBundle = v; }, storageMigration: (v) => { storageMigration = v; },
  validatePermRule: (v) => { validatePermRule = v; },
});
// @a4-prelude-end

async function _writeHotkeyPlist(ctmPort) {
  const logDir = path.join(os.homedir(), '.local', 'log');
  await fsp.mkdir(logDir, { recursive: true });
  const plistContent = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>${HOTKEY_PLIST_NAME}</string>
  <key>ProgramArguments</key>
  <array>
    <string>${HOTKEY_BUNDLE_EXEC}</string>
  </array>
  <key>EnvironmentVariables</key>
  <dict>
    <key>CTM_PORT</key>
    <string>${ctmPort}</string>
  </dict>
  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <dict>
    <key>SuccessfulExit</key>
    <false/>
  </dict>
  <key>StandardOutPath</key>
  <string>${logDir}/ctm-hotkey.log</string>
  <key>StandardErrorPath</key>
  <string>${logDir}/ctm-hotkey.log</string>
</dict>
</plist>`;
  await fsp.mkdir(path.dirname(HOTKEY_PLIST), { recursive: true });
  await fsp.writeFile(HOTKEY_PLIST, plistContent);
}

// Load (or reload) the launchd agent. Modern domain-target API: legacy `load`/`unload` fail with
// "5: Input/output error" when the label carries a stale *disabled* override (left by a prior
// bootout/disable or repeated early exits). `enable` clears it; without it the daemon can never
// be reinstalled. Fall back to legacy `load` only if bootstrap is absent.
async function _loadHotkeyLaunchAgent() {
  // Belt-and-suspenders against the e2e hijack (see _isEphemeralHome): never bootstrap the shared
  // per-user launchd label from a throwaway/temp HOME, even via an explicit install path.
  if (_isEphemeralHome()) return;
  const uid = process.getuid();
  const svc = `gui/${uid}/${HOTKEY_PLIST_NAME}`;
  try { await execFileAsync('launchctl', ['bootout', svc]); } catch { /* expected: bootout fails harmlessly when the label isn't currently loaded (first install); enable below still runs to clear any stale disabled override */ }
  try { await execFileAsync('launchctl', ['enable', svc]); } catch { /* expected: enable fails harmlessly when there's no disabled override to clear; bootstrap/load below proceeds regardless */ }
  try {
    await execFileAsync('launchctl', ['bootstrap', `gui/${uid}`, HOTKEY_PLIST]);
  } catch {
    await execFileAsync('launchctl', ['load', HOTKEY_PLIST]);
  }
  try { await execFileAsync('launchctl', ['kickstart', '-k', svc]); } catch { /* expected: kickstart can race the daemon's own launchd-triggered startup right after bootstrap/load; the agent is already loaded either way */ }
}

// Build the hotkey .app bundle, sign it, write its LaunchAgent plist, and (re)load it. Compiles the
// Carbon swift (RegisterEventHotKey / InstallEventHandler; Cocoa for NSApplication) straight INTO
// the bundle's Contents/MacOS, then writes Info.plist + signs the whole bundle. Records the build
// signature so the boot-time ensure knows what's installed. Throws if swiftc fails.
async function buildAndLoadHotkeyDaemon() {
  await fsp.mkdir(path.dirname(HOTKEY_BUNDLE_EXEC), { recursive: true });
  await execFileAsync('swiftc', ['-O', '-o', HOTKEY_BUNDLE_EXEC, HOTKEY_SWIFT_SOURCE, '-framework', 'Cocoa', '-framework', 'Carbon'], {
    timeout: 120000,
  });
  await fsp.chmod(HOTKEY_BUNDLE_EXEC, 0o755);
  await _writeHotkeyInfoPlist();
  const sign = await signHotkeyBundle();
  await _writeHotkeyPlist(_hotkeyCtmPort());
  await _loadHotkeyLaunchAgent();
  try { await fsp.writeFile(HOTKEY_BUILD_MARKER, await _hotkeyBuildSignature()); } catch { /* expected: marker write failure just means ensureHotkeyDaemon's builtHash check misses next time and rebuilds unnecessarily — safe, not silently broken */ }
  // Migrate off the pre-bundle bare binary + its stale marker so two daemons can't compete.
  try { await fsp.unlink(HOTKEY_LEGACY_BINARY); } catch { /* expected: ENOENT when the pre-bundle legacy binary was never installed; nothing to migrate off */ }
  try { await fsp.unlink(path.join(os.homedir(), '.local', 'bin', '.ctm-hotkey.build')); } catch { /* expected: ENOENT when the legacy build marker was never written; nothing to clean up */ }
  return { signed: sign.signed, identity: sign.identity, bundle: HOTKEY_BUNDLE_DIR };
}

async function isHotkeyDaemonLoaded() {
  try {
    await execFileAsync('launchctl', ['print', `gui/${process.getuid()}/${HOTKEY_PLIST_NAME}`]);
    return true;
  } catch {
    return false;
  }
}

// Pure decision: given the installed daemon's state, what should the boot-time ensure do?
//   'rebuild' — binary missing, or the source hash no longer matches what was built (new source
//               shipped, e.g. the CGEventTap→Carbon migration)
//   'reload'  — binary is current but the launchd job isn't loaded (e.g. it was booted out), or it is
//               loaded but its plist file is gone (launchd keeps running a bootstrapped job after its
//               file is removed, so the hotkey would not come back after a reboot/logout)
//   'noop'    — current, loaded, and persisted; nothing to do (the cheap happy path on every boot)
function hotkeyEnsureAction({ binaryExists, builtHash, srcHash, loaded, plistExists = true }) {
  if (!binaryExists || builtHash !== srcHash) return 'rebuild';
  if (!loaded || !plistExists) return 'reload';
  return 'noop';
}

// True when CTM is running out of a throwaway/temp HOME — the signature of a `npx create-memda`
// e2e/self-test instance. Such an instance boots with CTM_INSTANCE_TAG unset, so INSTANCE_TAG
// defaults to 'primary' and it would pass the boot-time primary gate. But the hotkey LaunchAgent
// label (com.ctm.hotkey) and bundle path are GLOBAL per-user — shared regardless of HOME — so a
// temp-HOME instance that auto-installs the daemon evicts the real primary's daemon onto its own
// temp binary + ephemeral port, then dies leaving a stale/zombie job (observed: a
// an e2e run left the hotkey job pointed at a deleted /var/folders bundle on a dead
// port, silently breaking Cmd+Shift+S). A throwaway instance must never manage the shared daemon.
function _isEphemeralHome(home = safeHomedir(), tmp = safeTmpdir()) {
  if (!home || !tmp) return false;
  return home === tmp || home.startsWith(tmp + path.sep);
}
function safeHomedir() { try { return os.homedir(); } catch { return ''; } }
function safeTmpdir() { try { return os.tmpdir(); } catch { return ''; } }

// Boot-time self-heal. End users never run the installer by hand — and a CTM restart alone never
// rebuilds the Swift LaunchAgent — so when CTM ships new daemon source the installed binary would
// stay stale forever (exactly the CGEventTap→Carbon migration failure). This rebuilds the daemon
// when the source hash no longer matches what's installed (or the binary is missing), otherwise
// just ensures it's loaded. Idempotent and cheap on the happy path (no recompile). Never throws —
// a daemon hiccup must not block CTM boot.
async function ensureHotkeyDaemon() {
  if (process.platform !== 'darwin') return { ok: false, reason: 'unsupported' };
  if (_isEphemeralHome()) return { ok: false, reason: 'skipped_ephemeral_home' };
  if (!(await _pathExists(HOTKEY_SWIFT_SOURCE))) return { ok: false, reason: 'missing_source' };
  try {
    const srcHash = await _hotkeyBuildSignature();
    let builtHash = null;
    try { builtHash = (await fsp.readFile(HOTKEY_BUILD_MARKER, 'utf8')).trim(); } catch {}
    const binaryExists = await _pathExists(HOTKEY_BUNDLE_EXEC);
    const action = hotkeyEnsureAction({
      binaryExists,
      builtHash,
      srcHash,
      loaded: await isHotkeyDaemonLoaded(),
      plistExists: await _pathExists(HOTKEY_PLIST),
    });
    if (action === 'rebuild') {
      const r = await buildAndLoadHotkeyDaemon();
      return { ok: true, action: binaryExists ? 'rebuilt' : 'installed', signed: r.signed, identity: r.identity };
    }
    if (action === 'reload') {
      await _writeHotkeyPlist(_hotkeyCtmPort());
      await _loadHotkeyLaunchAgent();
      return { ok: true, action: 'reloaded' };
    }
    return { ok: true, action: 'noop' };
  } catch (e) {
    return { ok: false, reason: 'ensure_failed', error: e && e.message ? e.message : String(e) };
  }
}

async function handleHotkeyInstall(req, res) {
  if (process.platform !== 'darwin') {
    return jsonResponse(res, 400, { error: 'macOS only' });
  }
  try {
    const r = await buildAndLoadHotkeyDaemon();
    jsonResponse(res, 200, { ok: true, binaryPath: HOTKEY_BUNDLE_EXEC, bundlePath: HOTKEY_BUNDLE_DIR, signed: r.signed, identity: r.identity });
  } catch (e) {
    promptRouteError(res, e);
  }
}

async function handleHotkeyUninstall(req, res) {
  try {
    // bootout (not `disable`) so the label stays enabled and a future reinstall isn't blocked
    // by a stale disabled override.
    try {
      await execFileAsync('launchctl', ['bootout', `gui/${process.getuid()}/${HOTKEY_PLIST_NAME}`]);
    } catch { /* expected: bootout fails harmlessly if the daemon isn't currently loaded; uninstall continues removing files below regardless */ }
    try { await fsp.unlink(HOTKEY_PLIST); } catch { /* expected: ENOENT when the plist was already removed or never installed */ }
    try { await fsp.rm(HOTKEY_BUNDLE_DIR, { recursive: true, force: true }); } catch { /* expected: rm({force:true}) already no-ops on a missing dir; this guards any other removal error so uninstall still reports ok below */ }
    try { await fsp.unlink(HOTKEY_BUILD_MARKER); } catch { /* expected: ENOENT when no build marker was ever written */ }
    try { await fsp.unlink(HOTKEY_LEGACY_BINARY); } catch { /* expected: ENOENT when the legacy binary was never installed */ }
    jsonResponse(res, 200, { ok: true });
  } catch (e) {
    promptRouteError(res, e);
  }
}

// A corrupted/clobbered helper must never be trusted just because it exists and is "newer"
// than the source (that's exactly how a test-fixture overwrite went undetected: the
// fake bytes are newer than ctm-screen-auth.swift, so the old mtime-only check reported
// helper=ok forever). Trust requires BOTH a plausible size and a real Mach-O magic header.
const SCREEN_AUTH_MIN_VALID_BYTES = 4096; // a compiled helper is tens of KB; anything <=4KB is not one
// First-4-bytes magic values for a Mach-O file, covering 32-bit/64-bit and fat/universal
// binaries in either byte order the compiling architecture may have written on disk:
//   0xfeedface / 0xcefaedfe = 32-bit Mach-O (native / byte-swapped)
//   0xfeedfacf / 0xcffaedfe = 64-bit Mach-O (native / byte-swapped) — what swiftc -O produces here
//   0xcafebabe / 0xbebafeca = fat/universal binary (native / byte-swapped)
const MACHO_MAGIC_VALUES = new Set([0xfeedface, 0xcefaedfe, 0xfeedfacf, 0xcffaedfe, 0xcafebabe, 0xbebafeca]);

async function _readFileMagicUInt32(filePath) {
  const fh = await fsp.open(filePath, 'r');
  try {
    const buf = Buffer.alloc(4);
    const { bytesRead } = await fh.read(buf, 0, 4, 0);
    if (bytesRead < 4) return 0;
    return buf.readUInt32LE(0);
  } finally {
    await fh.close();
  }
}

// Exported for unit testing (see tests/screenshot-helper-integrity.test.js) — deliberately
// separate from ensureScreenRecordingAuthBinary so the corruption check itself can be verified
// without paying for a real swiftc recompile in the common test case.
async function _isScreenAuthBinaryValid(filePath) {
  let size = -1;
  try {
    const stat = await fsp.stat(filePath);
    if (!stat.isFile()) return { valid: false, size };
    size = stat.size;
    if (size <= SCREEN_AUTH_MIN_VALID_BYTES) return { valid: false, size };
    const magic = await _readFileMagicUInt32(filePath);
    return { valid: MACHO_MAGIC_VALUES.has(magic), size };
  } catch {
    return { valid: false, size };
  }
}

async function ensureScreenRecordingAuthBinary() {
  if (process.platform !== 'darwin') {
    return { ok: false, reason: 'unsupported', verdict: 'unavailable' };
  }
  if (!(await _pathExists(SCREEN_AUTH_SWIFT_SOURCE))) {
    return { ok: false, reason: 'missing_source', verdict: 'unavailable', binaryPath: SCREEN_AUTH_BINARY };
  }
  try {
    let needsCompile = !(await _pathExists(SCREEN_AUTH_BINARY));
    if (!needsCompile) {
      const validity = await _isScreenAuthBinaryValid(SCREEN_AUTH_BINARY);
      if (!validity.valid) {
        needsCompile = true;
        console.error(`[screenshot] helper corrupted (size=${validity.size}) — recompiling`);
      } else {
        const [srcStat, binStat] = await Promise.all([
          fsp.stat(SCREEN_AUTH_SWIFT_SOURCE),
          fsp.stat(SCREEN_AUTH_BINARY),
        ]);
        needsCompile = srcStat.mtimeMs > binStat.mtimeMs;
      }
    }
    let signed = false;
    let signatureId = '';
    if (needsCompile) {
      await fsp.mkdir(path.dirname(SCREEN_AUTH_BINARY), { recursive: true });
      await execFileAsync('swiftc', ['-O', '-o', SCREEN_AUTH_BINARY, SCREEN_AUTH_SWIFT_SOURCE, '-framework', 'CoreGraphics'], {
        timeout: 60000,
      });
      await fsp.chmod(SCREEN_AUTH_BINARY, 0o755);
    }
    signatureId = await localCodeSignIdentifierAsync(SCREEN_AUTH_BINARY);
    const devIdAvailable = !!(await developerIdIdentityHashAsync());
    const teamId = await localCodeSignTeamIdAsync(SCREEN_AUTH_BINARY);
    // Re-sign when the identifier is wrong/absent, OR a Developer ID is now available but the
    // binary isn't yet Developer-ID-signed — upgrade self-signed → Developer ID so the Screen
    // Recording prompt (CGRequestScreenCaptureAccess) is honored and the grant persists.
    const needsSign = ((await _pathExists(HOTKEY_SIGN_KEYCHAIN)) || devIdAvailable)
      && (signatureId !== SCREEN_AUTH_SIGN_IDENTIFIER || (devIdAvailable && !teamId));
    if (needsSign) {
      const r = await signCtmBinaryPreferDeveloperIdAsync(SCREEN_AUTH_BINARY, SCREEN_AUTH_SIGN_IDENTIFIER);
      signed = r.signed;
      signatureId = await localCodeSignIdentifierAsync(SCREEN_AUTH_BINARY)
        || (signed ? SCREEN_AUTH_SIGN_IDENTIFIER : signatureId);
    } else {
      signed = signatureId === SCREEN_AUTH_SIGN_IDENTIFIER;
    }
    return { ok: true, binaryPath: SCREEN_AUTH_BINARY, compiled: needsCompile, signed, signatureId };
  } catch (e) {
    return {
      ok: false,
      reason: 'install_failed',
      verdict: 'unavailable',
      error: e && e.message ? e.message : String(e),
      binaryPath: SCREEN_AUTH_BINARY,
    };
  }
}

// Candidate node identities that could own the Screen Recording grant, in preference order:
// (1) the node create-memda recorded as the granted identity, (2) CTM's own exec (the stable
// notarized node; or the resolved real node when CTM runs from the .app bundle, which can't hold
// the grant), (3) common node locations. Only existing files are returned.
async function screenshotNodeCandidates() {
  const out = [];
  const push = (p) => { if (p && !out.includes(p)) out.push(p); };
  try { push((await fsp.readFile(path.join(os.homedir(), '.memda', 'bundles', 'node-origin'), 'utf8')).trim()); } catch {}
  try {
    const { isBundleExec, resolveRealNode } = require('./lib/real-node');
    push(isBundleExec(process.execPath) ? resolveRealNode() : process.execPath);
  } catch { push(process.execPath); }
  ['/opt/homebrew/bin/node', '/usr/local/bin/node', '/usr/bin/node'].forEach(push);
  const existing = await Promise.all(out.map(async (p) => (await _pathExists(p)) ? p : null));
  return existing.filter(Boolean);
}

// Probe whether `node`, run as its OWN responsible process (via ctm-disclaim), already holds the
// Screen Recording grant — using the helper's --preflight mode so it NEVER pops a dialog.
async function probeScreenshotNodeGranted(node, disclaim) {
  try {
    const { stdout } = await execFileAsync(
      disclaim, [node, '-e', SCREEN_AUTH_PREFLIGHT_SCRIPT, SCREEN_AUTH_BINARY],
      { timeout: 8000, encoding: 'utf8' },
    );
    return String(stdout || '').trim().endsWith('granted');
  } catch { return false; }
}

let _grantedScreenshotNode = null; // positive cache only: once a granted node is found, reuse it
async function pickGrantedScreenshotNode(disclaim) {
  if (_grantedScreenshotNode) return _grantedScreenshotNode;
  try { await ensureScreenRecordingAuthBinary(); } catch {}
  for (const node of await screenshotNodeCandidates()) {
    if (await probeScreenshotNodeGranted(node, disclaim)) {
      _grantedScreenshotNode = node;
      return node;
    }
  }
  return null; // not cached → re-probe next time, so a later user grant is picked up automatically
}
function _resetGrantedScreenshotNode() { _grantedScreenshotNode = null; }

// Short-lived positive cache of the Screen-Recording preflight verdict. requestScreenRecordingAccess
// spawns a helper (ctm-disclaim → node → ctm-screen-auth) on EVERY capture — ~200-950ms before the
// crosshair can even appear. Once we've confirmed 'granted' for a given responsible identity, reuse
// it for a short window so back-to-back captures skip that spawn. ONLY 'granted' is cached (never
// denied/requested — those must always re-probe so a fresh user grant surfaces immediately), and any
// capture-time permission error clears it, so a revoke self-corrects on the next attempt.
const _SCREEN_ACCESS_VERDICT_TTL_MS = 60 * 1000;
let _screenAccessVerdictCache = null; // { key, at }
function _screenAccessCacheKey(context) {
  return String((context && (context.responsiblePath || context.realNode)) || 'default');
}
function _cachedScreenAccessGranted(context, now = Date.now()) {
  const c = _screenAccessVerdictCache;
  return !!c && c.key === _screenAccessCacheKey(context) && (now - c.at) <= _SCREEN_ACCESS_VERDICT_TTL_MS;
}
function _rememberScreenAccessGranted(context, now = Date.now()) {
  srv.$set('_screenAccessVerdictCache', { key: _screenAccessCacheKey(context), at: now });
}
function _resetScreenAccessVerdictCache() { srv.$set('_screenAccessVerdictCache', null); }

async function screenshotResponsibleContext() {
  // macOS keys the Screen Recording grant on the RESPONSIBLE process of the `screencapture`
  // child. A direct capture inherits that from CTM's launcher ancestry (fragile: it's the
  // notarized node only when CTM is launchd-rooted; under /ctm-dev or a relaunch it's the
  // terminal/parent), so we ALWAYS route through ctm-disclaim — it makes the chosen node its OWN
  // responsible process. And we PREFER a node that is ALREADY granted (probed, no prompt) so the
  // common case needs zero user action; only a fresh machine with nothing granted falls through
  // to the stable identity + the one-time prompt.
  const disclaim = path.join(os.homedir(), '.local', 'bin', 'ctm-disclaim');
  const disclaimOk = process.platform === 'darwin' && await _pathExists(disclaim);
  let node = null;
  let granted = false;
  if (disclaimOk) {
    try { node = await pickGrantedScreenshotNode(disclaim); granted = !!node; } catch {}
  }
  if (!node) {
    node = process.execPath;
    try {
      const { isBundleExec, resolveRealNode } = require('./lib/real-node');
      if (isBundleExec(process.execPath)) node = resolveRealNode();
    } catch {}
  }
  let nodeIsBundle = false;
  try { nodeIsBundle = require('./lib/real-node').isBundleExec(node); } catch {}
  const useBridge = disclaimOk && !!node && !nodeIsBundle;
  const responsiblePath = useBridge ? node : process.execPath;
  const responsibleName = screenshotResponsibleDisplayName(responsiblePath);
  return { realNode: node, disclaim, useBridge, responsiblePath, responsibleName, granted };
}

// macOS attributes the Screen Recording grant to the responsible binary's code SIGNATURE, and shows
// the enclosing .app's CFBundleName. The adopted Developer-ID-notarized app's vendored node
// (~/.memda/notarized-app/Memda.app/Contents/Resources/node, create-memda ensureNotarizedBrandedApp)
// and the branded daemon bundles list as "Memda"/"Coding Task Manager", not the basename "node" —
// so the guidance must name the entry the user will actually see, else they grant the wrong thing.
function screenshotResponsibleDisplayName(responsiblePath) {
  if (!responsiblePath) return 'CTM';
  if (/(?:^|\/)Memda\.app\//.test(responsiblePath) || responsiblePath.includes('/.memda/notarized-app/')) return 'Memda';
  if (/(?:^|\/)Coding Task Manager\.app\//.test(responsiblePath)) return 'Coding Task Manager';
  return path.basename(responsiblePath);
}

function screenshotCaptureCommand(tmpFile, context = {}) {
  const fixture = screenshotCaptureFixture();
  if (fixture) return { cmd: process.execPath, cmdArgs: ['-e', SCREEN_CAPTURE_FIXTURE_SCRIPT, fixture, tmpFile] };
  if (context.useBridge) return { cmd: context.disclaim, cmdArgs: [context.realNode, '-e', SCREEN_CAPTURE_NODE_SCRIPT, tmpFile] };
  return { cmd: '/usr/sbin/screencapture', cmdArgs: ['-i', tmpFile] };
}

// Spawn the Screen Recording permission helper under the same macOS responsible process
// as the actual capture command. Direct captures preflight CTM's bundle identity. Bridged
// captures preflight the user's real node identity via ctm-disclaim, matching the
// screencapture child that will run next.
async function requestScreenRecordingAccess(context = {}) {
  const helper = await ensureScreenRecordingAuthBinary();
  if (!helper.ok) return { verdict: helper.verdict || 'unavailable', helper };
  return await new Promise((resolve) => {
    let done = false;
    const finish = (verdict) => { if (!done) { done = true; resolve({ verdict, helper }); } };
    try {
      const { execFile } = require('child_process');
      const cmd = context.useBridge ? context.disclaim : SCREEN_AUTH_BINARY;
      const cmdArgs = context.useBridge ? [context.realNode, '-e', SCREEN_AUTH_NODE_SCRIPT, SCREEN_AUTH_BINARY] : [];
      execFile(cmd, cmdArgs, { timeout: 15000 }, (err, stdout) => {
        const out = String(stdout || '').trim();
        if (out === 'granted' || out === 'requested' || out === 'denied') return finish(out);
        if (err && err.code === 'ENOENT') return finish('unavailable');
        finish('denied');
      });
    } catch { finish('unavailable'); }
  });
}

// Heuristic: a screencapture failure that means "no Screen Recording permission" (vs. a
// user-cancelled selection, which exits 0 with no file and is handled separately).
function isScreenRecordingPermissionError(msg) {
  return /could not create image|not authorized|screen recording|cannot run interactive|operation not permitted/i.test(msg || '');
}

function screenRecordingPermissionPayload(access, extra = {}) {
  const verdict = access && access.verdict ? access.verdict : 'unavailable';
  const helper = access && access.helper ? access.helper : null;
  const helperError = helper && helper.error ? ` Helper install error: ${helper.error}` : '';
  // Name the EXACT identity macOS attributes the capture to (the responsible process of the
  // `screencapture` child), so the user grants the right thing. Historically this guidance named
  // "Coding Task Manager" — but CTM now runs as the stable notarized node, so the bundle grant is
  // a no-op and capture stays blocked. responsiblePath/Name come from screenshotResponsibleContext.
  const responsiblePath = extra.responsiblePath || process.execPath;
  const responsibleName = extra.responsibleName || (responsiblePath ? path.basename(responsiblePath) : 'CTM');
  const hint = `Enable Screen Recording for "${responsibleName}" in System Settings → Privacy & Security → `
    + `Screen & System Audio Recording, then restart CTM. If "${responsibleName}" is not in the list, click +, `
    + `press ⌘⇧G, paste ${responsiblePath}, add it, and turn it on. (CTM captures under this exact binary — `
    + `granting any other app, including "Coding Task Manager", will not work.)`;
  return {
    error: 'Screen Recording permission required',
    reason: 'screen_recording_permission',
    permission: 'screen-recording',
    verdict,
    prompted: verdict === 'requested',
    helper: helper ? {
      ok: !!helper.ok,
      reason: helper.reason || '',
      compiled: !!helper.compiled,
      signed: !!helper.signed,
      signatureId: helper.signatureId || '',
      binaryPath: helper.binaryPath || SCREEN_AUTH_BINARY,
    } : undefined,
    hint,
    details: verdict === 'requested'
      ? `macOS showed the Screen Recording prompt for "${responsibleName}". Enable "${responsibleName}" (${responsiblePath}) in System Settings → Privacy & Security → Screen & System Audio Recording, then restart CTM. Granting any other app will not work.`
      : `CTM could not confirm Screen Recording access for "${responsibleName}" (${responsiblePath}). Enable it in System Settings → Privacy & Security → Screen & System Audio Recording, then restart CTM.${helperError}`,
    responsiblePath,
    responsibleName,
    ...extra,
  };
}

// --- Screenshot (macOS) ---
// In-flight coalescing guard. Interactive `screencapture -i` cannot run twice
// concurrently: a second concurrent invocation hard-fails with "cannot run two
// interactive screen captures at a time" (see isScreenshotBusyCaptureError below).
// Under load the crosshair can appear late; the user re-presses the hotkey, firing a
// second POST /api/screenshot while the first capture is still in flight. Rather than
// let the second request spawn its own (doomed) screencapture, it COALESCES onto the
// first: it awaits the same in-flight promise and mirrors that request's exact outcome
// (same image id on success, same error on failure) — so a double hotkey press behaves
// as one capture. The slot is cleared in a `finally` so it never outlives the request
// that owns it, and a slot older than the capture timeout (120s) + a 10s margin is
// treated as stale (e.g. the owning request's process died without clearing it) so a
// wedged guard can't permanently block screenshots.
let _screenshotInFlight = null; // { promise: Promise<{status:number, body:*}>, startedAt: number } | null
const SCREENSHOT_INFLIGHT_STALE_MS = 130000; // 120s execFile timeout + 10s margin

// macOS's own concurrency guard on `screencapture -i` — distinct from the SQLITE_BUSY
// check (isSqliteBusy) which guards a completely different resource (the DB write lock).
function isScreenshotBusyCaptureError(msg) {
  return /cannot run (?:two|multiple) interactive screen captures/i.test(msg || '');
}

// Test-only: force the in-flight slot back to empty between test cases so one test's
// capture can never be coalesced into by an unrelated later test.
function _resetScreenshotInFlightForTest() { _screenshotInFlight = null; }

// Filesystem-first save of a captured screenshot file. Reads the
// captured PNG into a buffer, hands it to the media-store write-behind path with
// `deferRow=true` — the content-addressed file is written and journaled (pure fs, via
// atomicBlobWrite) BEFORE any DB writer is touched, so a busy/wedged owner worker can no
// longer lose the capture — then removes the tmp `screenshot-<ms>.png` capture (its bytes
// now live under the content-addressed name). Factored out of `_captureScreenshotOnce` so it
// is callable without spawning `screencapture`. Resolves to the same broadcast
// payload shape as the removed file-based save path: `{ id: null | number, filename, path }`.
async function _saveScreenshotViaOwner(tmpFile, options = {}) {
  const buffer = await fs.promises.readFile(tmpFile);
  const result = await saveImageViaOwner(0, buffer, path.basename(tmpFile), 'image/png', true, options);
  // The content-addressed copy now exists (media-store atomicBlobWrite). Remove the tmp
  // capture; a concurrent reap (ENOENT) is not a capture failure.
  try {
    await fs.promises.unlink(tmpFile);
  } catch (err) {
    if (!err || err.code !== 'ENOENT') throw err; // expected: a concurrent reap already removed it
  }
  return result;
}

async function handleScreenshot(req, res) {
  const url = new URL(req.url, 'http://localhost');
  // Notification decision belongs to the OWNING request only (the one that actually runs
  // the capture) — see the rationale at the emit site below. A coalesced joiner must never
  // emit a second time regardless of its own token, so this is read here and threaded
  // through, not re-derived per-request inside the shared capture.
  const shouldNotify = !url.searchParams.get('token');
  const { sessions, sessionEvents } = require('./server-state');
  const sessionCount = sessions ? sessions.size : -1;
  const t0 = Date.now();

  const now = Date.now();
  const inFlight = _screenshotInFlight;
  const stale = inFlight && (now - inFlight.startedAt > SCREENSHOT_INFLIGHT_STALE_MS);
  if (inFlight && !stale) {
    console.warn(`[screenshot] COALESCE joining in-flight capture age=${now - inFlight.startedAt}ms sessions=${sessionCount}`);
    const outcome = await inFlight.promise;
    return jsonResponse(res, outcome.status, outcome.body);
  }
  if (stale) {
    console.warn(`[screenshot] in-flight slot stale age=${now - inFlight.startedAt}ms — starting a fresh capture`);
  }

  const capturePromise = _captureScreenshotOnce(t0, sessionCount, shouldNotify, sessionEvents);
  _screenshotInFlight = { promise: capturePromise, startedAt: now };
  try {
    const outcome = await capturePromise;
    jsonResponse(res, outcome.status, outcome.body);
  } finally {
    // Only clear the slot if it's still ours — a stale slot we just replaced may belong to
    // an older, still-settling promise from a prior (abandoned) owner; don't let its finally
    // clobber the slot we just installed.
    if (_screenshotInFlight && _screenshotInFlight.promise === capturePromise) {
      _screenshotInFlight = null;
    }
  }
}

// Runs the actual capture + save exactly once per owning request. Never touches `res` or
// throws — it always resolves to a { status, body } outcome so a coalesced joiner can
// mirror it verbatim. Self-describing diagnostics for the "press hotkey / take screenshot →
// nothing happens" reports: logs one [screenshot] line per capture with where the time went
// (capture vs DB write), the live session count, and the write outcome — so a stall can be
// attributed to a blocked loop, a busy lock, or a cancel.
// The same `<overlapMs>/<signal|none>` stall suffix the [img-upload] line prints, computed
// over the screenshot request's own span (t0 is the epoch-ms request start).
function _screenshotStallSuffix(t0) {
  const stall = perfTracker.eventLoopBlockOverlap(t0, Date.now());
  return `${stall.overlapMs}/${stall.dominantSignal || 'none'}`;
}

async function _captureScreenshotOnce(t0, sessionCount, shouldNotify, sessionEvents) {
  let captureMs = 0;
  let writeMs = 0;
  // Preflight (responsible-context resolution + access verdict) and spawn
  // (execFile call → child 'spawn') are timed, so the spawn-to-crosshair latency has data. Both are
  // measured, never assumed: preflightMs is ~0 on the warm cache path, and spawnMs stays 0 when the
  // child never reports 'spawn' (a failed exec). captureMs keeps its meaning (execFile call →
  // callback), so spawnMs <= captureMs always.
  let preflightMs = 0;
  let spawnMs = 0;
  const tPreflight = performance.now();
  // Hoisted to function scope so the failure catch can name (and report) the tmp capture that
  // may have survived on disk.
  let tmpFile = null;
  try {
    const captureContext = await screenshotResponsibleContext();
    // Warm path: a recent 'granted' verdict skips the per-request helper spawn (see the cache above).
    let access;
    if (screenshotCaptureFixture()) access = { verdict: 'granted', cached: true }; // dev/test fixture — no preflight
    else if (process.platform === 'darwin' && _cachedScreenAccessGranted(captureContext)) {
      access = { verdict: 'granted', cached: true };
    } else {
      access = await requestScreenRecordingAccess(captureContext);
      if (access.verdict === 'granted') _rememberScreenAccessGranted(captureContext);
    }
    preflightMs = Math.round(performance.now() - tPreflight);
    if (process.platform === 'darwin' && access.verdict !== 'granted') {
      console.warn(`[screenshot] PERMISSION preflight total=${Date.now() - t0}ms sessions=${sessionCount} bridge=${captureContext.useBridge ? 1 : 0} verdict=${access.verdict} helper=${access.helper && access.helper.reason ? access.helper.reason : 'ok'}`);
      // `unavailable` means the helper was never built (or is missing) — no user grant can
      // fix it, so answer 503 with the honest reason instead of the 403 "grant Screen Recording"
      // payload whose remedy would never work. A real `denied` (or a pending `requested`) keeps 403.
      if (access.verdict === 'unavailable') {
        const body = { error: 'screenshot helper not built', code: 'screen_helper_unavailable' };
        if (shouldNotify) sessionEvents.emit('screenshot-failed', { kind: 'permission', error: body.error, file: null, ts: Date.now(), permission: body });
        return { status: 503, body };
      }
      const body = screenRecordingPermissionPayload(access, { phase: 'preflight', bridge: !!captureContext.useBridge, responsiblePath: captureContext.responsiblePath, responsibleName: captureContext.responsibleName });
      // Broadcast the permission verdict — it used to reach only the daemon log.
      if (shouldNotify) sessionEvents.emit('screenshot-failed', { kind: 'permission', error: body.error, file: null, ts: Date.now(), permission: body });
      return { status: 403, body };
    }
    const { execFile } = require('child_process');
    tmpFile = path.join(db.DEFAULT_IMAGES_DIR, `screenshot-${Date.now()}.png`);
    // Capture command. When CTM runs from the self-signed .app bundle, `screencapture` is
    // attributed to com.memda.ctm (which macOS won't let a background daemon obtain a Screen
    // Recording grant for) and fails. The disclaim helper + the user's real, already-granted
    // `node` lets the capture inherit the granted "node" identity instead — see ctm-disclaim.c
    // and lib/real-node.js. Falls back to calling screencapture directly (e.g. when CTM runs
    // from real node, or the helper isn't built).
    const { cmd, cmdArgs } = screenshotCaptureCommand(tmpFile, captureContext);
    // Use async execFile so the event loop stays alive — this lets the browser
    // remain responsive and allows screencapture to work across all monitors.
    const tCap = Date.now();
    const tSpawn = performance.now();
    await new Promise((resolve, reject) => {
      // Interactive (-i) keeps the crosshair up until the user drags/clicks/Escapes — give them a
      // generous window (2 min) so a deliberating user isn't killed mid-selection and mis-reported
      // as a failure. An idle crosshair costs nothing; the timeout only bounds a truly abandoned one.
      const child = execFile(cmd, cmdArgs, { timeout: 120000, encoding: 'utf8' }, (err, _stdout, stderr) => {
        if (err) { if (stderr) err._stderr = stderr; reject(err); } else resolve();
      });
      // Node >= 15.1 emits 'spawn'. Guarded because test doubles may return no child at all.
      if (child && typeof child.once === 'function') {
        child.once('spawn', () => { spawnMs = Math.round(performance.now() - tSpawn); });
      }
    });
    captureMs = Date.now() - tCap;
    try {
      await fs.promises.access(tmpFile, fs.constants.R_OK);
    } catch (err) {
      if (err && err.code !== 'ENOENT') throw err;
      console.warn(`[screenshot] cancelled preflight=${preflightMs}ms spawn=${spawnMs}ms capture=${captureMs}ms stall=${_screenshotStallSuffix(t0)} sessions=${sessionCount}`);
      return { status: 400, body: { error: 'Screenshot cancelled' } };
    }
    const tWrite = Date.now();
    const result = await _saveScreenshotViaOwner(tmpFile);
    writeMs = Date.now() - tWrite;
    if (result && result._timing) delete result._timing; // internal timing — don't emit/return it (this path has its own [screenshot] log)
    // If triggered by hotkey daemon, notify browser clients to open the editor. This fires
    // ONCE, from the owning request only — a coalesced joiner shares this same outcome object
    // but must NOT re-emit (see handleScreenshot: shouldNotify is captured from the owning
    // request's own URL and threaded in here; a joiner's own token/URL is never consulted).
    if (shouldNotify) {
      sessionEvents.emit('screenshot-captured', result);
      require('./lib/screenshot-recent')._rememberHotkeyCapture(result); // ring it for a page that missed the broadcast
    }
    console.warn(`[screenshot] ok id=${result.id} total=${Date.now() - t0}ms preflight=${preflightMs}ms spawn=${spawnMs}ms capture=${captureMs}ms write=${writeMs}ms stall=${_screenshotStallSuffix(t0)} sessions=${sessionCount}`);
    return { status: 201, body: result };
  } catch (e) {
    const msg = ((e && e.message) || '') + ' ' + ((e && e._stderr) || '');
    const busy = /SQLITE_BUSY|write lock|database is locked/i.test(msg);
    // Defense-in-depth: the in-flight guard above should make this unreachable for CTM's own
    // concurrent requests, but a capture the USER triggers directly (e.g. their own Cmd-Shift-4)
    // can still collide with ours. Map it to a retryable 409 instead of a bare 500, and log it
    // as a short one-liner — this is an expected race, not a stack-trace-worthy failure.
    if (isScreenshotBusyCaptureError(msg)) {
      console.warn(`[screenshot] BUSY total=${Date.now() - t0}ms capture=${captureMs}ms sessions=${sessionCount}`);
      // A busy hotkey fire is the owner's own collision — show it, don't just log it.
      if (shouldNotify) sessionEvents.emit('screenshot-failed', { kind: 'busy', error: 'capture_in_progress', file: null, ts: Date.now() });
      return { status: 409, body: { error: 'capture_in_progress', retryable: true } };
    }
    // Fallback for stale TCC state or helper/capture disagreement. Normal requests
    // preflight Screen Recording before this point so user-initiated screenshots prompt
    // through CoreGraphics. (The global hotkey path needs no permission of its own.)
    if (isScreenRecordingPermissionError(msg)) {
      // The cached granted-node may have lost its grant (revoked / node moved) — re-probe.
      _resetGrantedScreenshotNode();
      _resetScreenAccessVerdictCache(); // a stale 'granted' must not survive a real permission failure
      const captureContext = await screenshotResponsibleContext();
      const access = await requestScreenRecordingAccess(captureContext);
      console.warn(`[screenshot] PERMISSION capture total=${Date.now() - t0}ms capture=${captureMs}ms sessions=${sessionCount} bridge=${captureContext.useBridge ? 1 : 0} verdict=${access.verdict} err=${msg}`);
      const body = screenRecordingPermissionPayload(access, { phase: 'capture', bridge: !!captureContext.useBridge, responsiblePath: captureContext.responsiblePath, responsibleName: captureContext.responsibleName });
      if (shouldNotify) sessionEvents.emit('screenshot-failed', { kind: 'permission', error: body.error, file: null, ts: Date.now(), permission: body });
      return { status: 403, body };
    }
    console.warn(`[screenshot] FAILED total=${Date.now() - t0}ms preflight=${preflightMs}ms spawn=${spawnMs}ms capture=${captureMs}ms write=${writeMs}ms stall=${_screenshotStallSuffix(t0)} sessions=${sessionCount} busy=${busy} err=${msg}`);
    // A capture that reached this point is neither a retryable collision (BUSY, mapped to
    // 409 above) nor a permission verdict (mapped to 403 above, which the client surfaces with
    // its own dialog) — it is a genuine, otherwise-silent loss. Broadcast it so the focused
    // window can show an error toast, and name the tmp capture when it survived on disk.
    if (shouldNotify) {
      const tmpSurvived = tmpFile
        ? await fs.promises.access(tmpFile).then(() => true, () => false)
        : false;
      sessionEvents.emit('screenshot-failed', {
        error: msg.trim(),
        file: tmpSurvived ? path.basename(tmpFile) : null,
        // The client claim key is 'failed:' + (file || ts); without a ts a failure whose tmp
        // capture did not survive collapses to the same 'failed:' key as the last one, so the
        // ScreenshotRouter cross-tab claim silently drops every such failure after the first.
        ts: Date.now(),
      });
    }
    return { status: 500, body: { error: msg } };
  }
}

// --- Backups ---
function _publishedBackupDirInfo() {
  const configured = _getPublishedSetting('backup_dir', '') || '';
  return {
    backup_dir: db.getBackupDir(),
    default_backup_dir: db.DEFAULT_BACKUP_DIR,
    configured_backup_dir: configured,
    source: configured ? 'settings' : (process.env.CTM_BACKUP_DIR ? 'env' : 'default'),
  };
}

async function handleListBackups(req, res) {
  const backups = db.listBackups();
  const dbPath = db.getDbPath();
  let dbSize = 0;
  try { dbSize = (await fsp.stat(dbPath)).size; } catch {}
  const backupInfo = _publishedBackupDirInfo();
  jsonResponse(res, 200, {
    backups,
    db_path: dbPath,
    data_dir: dbPath ? path.dirname(dbPath) : '',
    backup_dir: backupInfo.backup_dir || db.getBackupDir(),
    default_backup_dir: backupInfo.default_backup_dir || '',
    configured_backup_dir: backupInfo.configured_backup_dir || '',
    backup_dir_source: backupInfo.source || 'default',
    db_size: dbSize,
  });
}

async function handleCreateBackup(req, res) {
  try {
    const data = await readBody(req).catch(() => ({}));
    const snapshot = () => db.createBackup(data.label || 'manual');
    const result = dbMaintenanceRunner
      ? await dbMaintenanceRunner({ kind: 'create-backup', label: data.label || 'manual' }, snapshot)
      : await snapshot();
    jsonResponse(res, 201, result);
  } catch (e) { promptRouteError(res, e); }
}

async function handleRestoreBackup(req, res) {
  try {
    const data = await readBody(req);
    if (!data.name) return jsonResponse(res, 400, { error: 'Missing backup name' });
    const restore = () => db.restoreBackup(data.name);
    const result = dbMaintenanceRunner
      ? await dbMaintenanceRunner({ kind: 'restore-backup', backupName: data.name }, restore)
      : await restore();
    jsonResponse(res, 200, result);
  } catch (e) { promptRouteError(res, e); }
}

function handleDeleteBackup(req, res, url) {
  const name = decodeURIComponent(url.pathname.split('/').pop());
  db.deleteBackup(name);
  jsonResponse(res, 200, { ok: true });
}

async function _ctmStorageInfo() {
  const dbPath = db.getDbPath();
  const backupInfo = _publishedBackupDirInfo();
  let dbSize = 0;
  try { dbSize = (await fsp.stat(dbPath)).size; } catch {}
  return {
    service: 'ctm',
    label: 'CTM',
    db_path: dbPath,
    data_dir: dbPath ? path.dirname(dbPath) : '',
    db_size: dbSize,
    backup_dir: backupInfo.backup_dir || db.getBackupDir(),
    default_backup_dir: backupInfo.default_backup_dir || '',
    configured_backup_dir: backupInfo.configured_backup_dir || '',
    backup_dir_source: backupInfo.source || 'default',
  };
}

async function _requestMemdaData(pathname, opts = {}, timeoutMs = 5000) {
  const controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
  let timer = null;
  if (controller) timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const upstream = await memdaClient.requestJson(pathname, { ...opts, signal: controller ? controller.signal : null });
    if (upstream.status < 200 || upstream.status >= 300 || upstream.json?.error) {
      const err = new Error(upstream.json?.error || upstream.body || `Memda returned ${upstream.status}`);
      err.status = upstream.status;
      throw err;
    }
    return upstream.json?.data || upstream.json || {};
  } finally {
    if (timer) clearTimeout(timer);
  }
}

async function _storageLocations() {
  const ctm = await _ctmStorageInfo();
  let memda = null;
  let memdaError = '';
  try {
    memda = await _requestMemdaData('/api/memda/storage', {}, 5000);
    memda.service = 'memda';
    memda.label = 'Memda';
  } catch (e) {
    memdaError = e.message || String(e);
    reportRouteError('GET /api/storage/locations:memda', e);
  }
  return { ctm, memda, memda_error: memdaError };
}

async function handleGetStorageLocations(req, res) {
  try {
    const locations = await _storageLocations();
    jsonResponse(res, 200, { ok: true, ...locations, migration: storageMigration.readActiveMigration() });
  } catch (e) {
    promptRouteError(res, e);
  }
}

async function handlePutBackupDirs(req, res) {
  try {
    const data = await readBody(req, 64 * 1024);
    const result = await _applyBackupDirChanges(data);
    jsonResponse(res, result.ok ? 200 : 207, result);
  } catch (e) {
    promptRouteError(res, e, { status: 400 });
  }
}

async function _applyBackupDirChanges(data = {}) {
  const moveExisting = data.move_existing !== false && data.moveExisting !== false;
  const result = { ok: true, ctm: null, memda: null, errors: [] };
  if (Object.prototype.hasOwnProperty.call(data, 'ctm_backup_dir')) {
    result.ctm = db.setBackupDir(data.ctm_backup_dir || '', { persist: false, moveExisting });
    await db.setSetting('backup_dir', data.ctm_backup_dir ? result.ctm.backup_dir : '');
  }
  if (Object.prototype.hasOwnProperty.call(data, 'memda_backup_dir')) {
    try {
      result.memda = await _requestMemdaData('/api/memda/storage/backup-dir', {
        method: 'PUT',
        body: { backup_dir: data.memda_backup_dir || '', move_existing: moveExisting },
      }, 10000);
    } catch (e) {
      result.ok = false;
      result.errors.push({ service: 'memda', error: e.message || String(e) });
      reportRouteError('PUT /api/storage/backup-dir:memda', e);
    }
  }
  return result;
}

async function _buildPlanFromRequest(data) {
  const locations = await _storageLocations();
  return storageMigration.buildStorageMigrationPlan(data || {}, {
    dbModule: db,
    ctmCurrent: locations.ctm,
    memdaCurrent: locations.memda || {
      data_dir: '',
      db_path: '',
      backup_dir: '',
    },
  });
}

async function handlePreviewStorageMigration(req, res) {
  try {
    const data = await readBody(req, 128 * 1024);
    const plan = await _buildPlanFromRequest(data);
    jsonResponse(res, 200, { ok: true, plan });
  } catch (e) {
    promptRouteError(res, e, { status: 400 });
  }
}

async function handleApplyStorageMigration(req, res) {
  try {
    const data = await readBody(req, 128 * 1024);
    if (data.confirm !== true) return jsonResponse(res, 400, { error: 'confirmation_required' });
    const plan = await _buildPlanFromRequest(data);
    if (!plan.requires_restart) {
      const services = data.services || {};
      const backupInput = {
        move_existing: services.ctm?.move_backups !== false && services.memda?.move_backups !== false,
      };
      if (services.ctm && (Object.prototype.hasOwnProperty.call(services.ctm, 'backup_dir') || Object.prototype.hasOwnProperty.call(services.ctm, 'backupDir'))) {
        backupInput.ctm_backup_dir = services.ctm.backup_dir || services.ctm.backupDir || '';
      }
      if (services.memda && (Object.prototype.hasOwnProperty.call(services.memda, 'backup_dir') || Object.prototype.hasOwnProperty.call(services.memda, 'backupDir'))) {
        backupInput.memda_backup_dir = services.memda.backup_dir || services.memda.backupDir || '';
      }
      const backup = await _applyBackupDirChanges(backupInput);
      return jsonResponse(res, backup.ok ? 200 : 207, { ok: backup.ok, plan, backup });
    }
    const started = storageMigration.spawnStorageMigrationSupervisor(plan);
    jsonResponse(res, 202, { ok: true, plan, migration: started });
  } catch (e) {
    promptRouteError(res, e, { status: 400 });
  }
}

// ============================================================
// Tool Permissions — CTM's standalone, global permission config.
// ============================================================
// CTM permissions live ONLY in the CTM DB (perm_rules table) and are global
// (apply to all projects/sessions). They are intentionally decoupled from
// Claude Code / Codex settings files — CTM no longer reads or writes
// ~/.claude/settings*.json, project .claude/settings.json, or ~/.claude.json.
// The shadow approver (approval-agent.js + lib/permission-match.js) enforces them.

function handleGetProjects(req, res) {
  // CTM permissions are global — no per-project scoping, no Claude config read.
  jsonResponse(res, 200, []);
}

async function handleGetToolPermRules(req, res) {
  // CTM permissions are a standalone GLOBAL config stored only in the CTM DB —
  // no reading from Claude/Codex settings files. Every rule is global.
  const allRules = _getPublishedPermRules();
  const rules = [];
  const denyRules = [];
  for (const r of allRules) {
    const entry = { scope: 'global', project: '__global__', rule: r.rule };
    if (r.list_type === 'deny') {
      entry.exceptions = permissionMatch.parseExceptions(r);
      denyRules.push(entry);
    } else rules.push(entry);
  }
  jsonResponse(res, 200, { rules, denyRules, projects: [], toolRisk: require('@memda/shared/plugin-host').listToolRiskOverrides() }); // toolRisk: plugin risk overrides (packages/shared/plugin-host api.approvals.setToolRisk); [] with no plugins
}

// Validate + canonicalize one deny-rule exception entry from the client.
// type 'path': must start with / or ~, no `.`/`..` segments; glob suffixes and
// trailing slashes collapse ("/tmp/**" → "/tmp"). type 'rule': plain rule
// syntax. Returns { ok, exception? , error? }.
function validateRuleException(exc) {
  if (!exc || typeof exc !== 'object') return { ok: false, error: 'exception must be an object' };
  const type = exc.type === 'path' ? 'path' : exc.type === 'rule' ? 'rule' : null;
  if (!type) return { ok: false, error: 'exception type must be "path" or "rule"' };
  let value = String(exc.value || '').trim();
  if (!value) return { ok: false, error: 'exception value is required' };
  if (value.length > 500) return { ok: false, error: 'exception value too long (max 500)' };
  if (type === 'path') {
    value = value.replace(/\/\*{1,2}$/, '');
    while (value.length > 1 && value.endsWith('/')) value = value.slice(0, -1);
    if (!/^[~/]/.test(value)) return { ok: false, error: 'path must start with / or ~' };
    if (/\/\.\.?(\/|$)/.test(value)) return { ok: false, error: 'path must not contain . or .. segments' };
    if (value === '/' || value === '~') return { ok: false, error: 'pick a directory, not the root or home itself' };
  } else {
    if (!/^[A-Za-z]+\([^)]*\)$/.test(value)) return { ok: false, error: 'rule must look like Bash(cmd:*)' };
    if (!permissionMatch.parseRule(value)) return { ok: false, error: 'unparseable rule' };
  }
  const note = String(exc.note || '').slice(0, 200).trim();
  return { ok: true, exception: note ? { type, value, note } : { type, value } };
}

async function handleSetToolPermRules(req, res) {
  try {
    const body = await readBody(req);
    const { action, rule, listType } = body;
    const lt = listType === 'deny' ? 'deny' : 'allow';

    if (action === 'add') {
      // Refuse a rule CTM's matcher can never honor (or that carries a
      // credential) at the door, storing the trimmed canonical form.
      const verdict = validatePermRule(rule, { parseRule: permissionMatch.parseRule });
      if (!verdict.ok) return jsonResponse(res, 400, { ok: false, code: verdict.code, error: verdict.error });
      // Permission policy: rules apply globally to ALL projects. Every add is
      // stored as a global rule (~/.claude/settings.json) regardless of the UI
      // scope, so a permission granted once is honored everywhere.
      await db.addPermRule({ rule: verdict.rule, listType: lt, scope: 'global', project: '__global__' });
    } else if (action === 'remove') {
      // Rules added here are global; remove the global row (an earlier change deleted the
      // boot collapse, so a session-scoped row is never rewritten to global).
      await db.removePermRule({ rule, listType: lt, project: '__global__' });
    } else if (action === 'add-exception' || action === 'remove-exception') {
      // Allow-exceptions attached to a DENY rule ("deny rm except under /tmp").
      const row = _getPublishedPermRules({ listType: 'deny' }).find((r) => r.rule === rule);
      if (!row) return jsonResponse(res, 404, { error: `deny rule not found: ${rule}` });
      let exceptions = permissionMatch.parseExceptions(row);
      if (action === 'add-exception') {
        const v = validateRuleException(body.exception);
        if (!v.ok) return jsonResponse(res, 400, { error: v.error });
        if (exceptions.length >= 20) return jsonResponse(res, 400, { error: 'too many exceptions on this rule (max 20)' });
        if (!exceptions.some((e) => e.type === v.exception.type && e.value === v.exception.value)) {
          exceptions.push(v.exception);
        }
      } else {
        const value = String(body.value || '').trim();
        exceptions = exceptions.filter((e) => e.value !== value);
      }
      await db.setPermRuleExceptions({ rule, listType: 'deny', project: '__global__', exceptions });
      console.log(`[perm-rules] ${action} on ${rule}: ${exceptions.length} exception(s)`);
      return jsonResponse(res, 200, { ok: true, rule, exceptions });
    }

    // CTM permissions are a standalone config in the CTM DB — intentionally NOT
    // synced to Claude/Codex settings files. The shadow approver enforces them.

    jsonResponse(res, 200, { ok: true });
  } catch (e) {
    promptRouteError(res, e);
  }
}

async function handlePermAISuggest(req, res) {
  try {
    const body = await readBody(req);
    const query = (body.query || '').toLowerCase().trim();
    if (!query) return jsonResponse(res, 400, { error: 'No query provided' });

    // Exception mode: context is the parent rule we're adding exceptions to
    const parentRule = body.parentRule || null;
    if (parentRule) {
      return handlePermAIException(res, query, parentRule, body);
    }

    // Use LLM to interpret the natural language permission request
    const result = await classifyPermissionIntent(query);
    jsonResponse(res, 200, result);
  } catch (e) {
    promptRouteError(res, e);
  }
}
// @a4-epilogue-begin
srv.$provide({
  get hotkeyEnsureAction() { return hotkeyEnsureAction; }, get _isEphemeralHome() { return _isEphemeralHome; },
  get ensureHotkeyDaemon() { return ensureHotkeyDaemon; },
  get handleHotkeyInstall() { return handleHotkeyInstall; },
  get handleHotkeyUninstall() { return handleHotkeyUninstall; },
  get _isScreenAuthBinaryValid() { return _isScreenAuthBinaryValid; },
  get ensureScreenRecordingAuthBinary() { return ensureScreenRecordingAuthBinary; },
  get screenshotNodeCandidates() { return screenshotNodeCandidates; },
  get probeScreenshotNodeGranted() { return probeScreenshotNodeGranted; },
  get _screenAccessVerdictCache() { return _screenAccessVerdictCache; }, set _screenAccessVerdictCache(v) { _screenAccessVerdictCache = v; },
  get _cachedScreenAccessGranted() { return _cachedScreenAccessGranted; },
  get _rememberScreenAccessGranted() { return _rememberScreenAccessGranted; },
  get _resetScreenAccessVerdictCache() { return _resetScreenAccessVerdictCache; },
  get screenshotResponsibleContext() { return screenshotResponsibleContext; },
  get screenshotCaptureCommand() { return screenshotCaptureCommand; },
  get requestScreenRecordingAccess() { return requestScreenRecordingAccess; },
  get isScreenshotBusyCaptureError() { return isScreenshotBusyCaptureError; },
  get _resetScreenshotInFlightForTest() { return _resetScreenshotInFlightForTest; },
  get _saveScreenshotViaOwner() { return _saveScreenshotViaOwner; },
  get handleScreenshot() { return handleScreenshot; }, get handleListBackups() { return handleListBackups; },
  get handleCreateBackup() { return handleCreateBackup; },
  get handleRestoreBackup() { return handleRestoreBackup; },
  get handleDeleteBackup() { return handleDeleteBackup; },
  get handleGetStorageLocations() { return handleGetStorageLocations; },
  get handlePutBackupDirs() { return handlePutBackupDirs; },
  get handlePreviewStorageMigration() { return handlePreviewStorageMigration; },
  get handleApplyStorageMigration() { return handleApplyStorageMigration; },
  get handleGetProjects() { return handleGetProjects; },
  get handleGetToolPermRules() { return handleGetToolPermRules; },
  get validateRuleException() { return validateRuleException; },
  get handleSetToolPermRules() { return handleSetToolPermRules; },
  get handlePermAISuggest() { return handlePermAISuggest; },
}, 'ffffffffflfffffffffffffffffffffff');
}; // @a4-epilogue-end
