'use strict';

// Render and
// install a service for a CHECKOUT -- the shape the cutover runs from, a dev tree, not the
// `<root>/source` install layout lib/service.js starts with `npm start`.
//
// Two platforms, two renderers, one capture-and-restore contract:
//   * linux (systemd --user): a unit at <home>/.config/systemd/user/<checkout unit> whose
//     ExecStart is the pinned node + the checkout's own server entry, EnvironmentFile=-<checkout>/.env
//     and WorkingDirectory=<checkout>. The service settings that matter are copied from the live
//     legacy unit (Type=simple, Restart=on-failure, RestartSec=5, TimeoutStartSec=180,
//     WantedBy=default.target, default KillMode=control-group) -- hosts survive a stop by moving
//     themselves into their own scopes (packages/ctm/lib/systemd-scope.js, INVOCATION_ID,
//     unit-name agnostic), so nothing here may pin a different KillMode.
//   * darwin (launchd): a plist at <home>/Library/LaunchAgents/<CURRENT.serviceLabel>.plist whose
//     ProgramArguments run a small launcher script this kit writes under <home>/<homeDirName>/bin/.
//     The launcher is `cd <checkout> && exec <node> <entry>` and does NOT source the .env: dotenv is
//     not shell, so a value containing `$(...)` or backticks would execute. The process loads the
//     checkout .env itself (packages/ctm/server/init/01.js:11-27 for server.js;
//     packages/ctm/bin/ctm-service-entry.js:11-33 loadDotEnv for the service entry), so NO
//     .env value (a secret, an API key) can ever appear in the plist or the launcher --
//     tools/install-service.sh used to interpolate every value into EnvironmentVariables, which is
//     exactly what this replaces.
//
// Nothing here runs systemctl/launchctl: applyPlan takes the exec it must use, and the caller (the
// switch driver) is the one that refuses a service command under a sandbox. Every write is a tmp file
// + rename, every replaced file is backed up byte for byte first, and a manifest records exactly what
// install wrote so uninstall removes exactly that and restores the rest.
//
// MODES (security finding): every file this kit writes is user-private -- the plist and
// the systemd unit 0600, the launcher 0700, and its own state dir 0700 with 0600 files (manifest,
// backups) -- because none of them is ever world-readable content
// (the plist names the checkout, its logs and the port; the launcher is executed). A mode a local user
// could read would expose the values it names, so these stay user-private. This kit never reads
// that file; the process loads it itself (packages/ctm/server/init/01.js:11-27).

const nodeFs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
// The tools-checkout CTM project directory name is private data (lib/legacy-names.js); a checkout laid
// out the old way is probed through it, never through a literal.
const { TOOLS_LAYOUT } = require('./legacy-names');
// The one atomic-write implementation lives in the platform seam.
const { writeFileAtomicSync } = require('../../shared/platform/fs-replace.js');
// The win32 renderer is the seam's module -- the task document and the schtasks
// command lines, rendered from structured values with XML escaping. Nothing here runs schtasks.
const { renderTaskXml, taskActionFor, schtasksCommands } = require('../../shared/platform/service-windows.js');
// The win32 service record's renderers live in the seam (packages/shared/platform) ONCE, so the
// npx installer's own writer (packages/installer/bin/create-memda/parts/02-format-skill.js) and this plan
// writer can never render different bytes for the same inputs.
const {
  windowsServiceDir,
  windowsTaskXmlPath,
  windowsLaunchJsonPath,
  launchJsonContent,
  encodedContent,
} = require('../../shared/platform/windows-service-record.js');
// The launch.json control endpoint is the seam's own createEndpoint (a named pipe on win32).
const { createEndpoint } = require('../../shared/platform/local-endpoint.js');
// Pattern 12: the service-manager program names live in the platform seam, never here. session-env.js
// owns the platform -> program mapping (launchctl on darwin, systemctl on linux); systemd-user.js owns the
// bounded `--user` journal read. Both are reached through the seam so no call site below spells a program.
const { managerEnvironmentProbe } = require('../../shared/platform/session-env.js');
const { journalctlUser } = require('../../shared/platform/systemd-user.js');
const { CURRENT, LEGACY } = require('./brand');
const { InstallError } = require('./layout');

const MANIFEST_SCHEMA = 1;
// The kit's own state directory (manifest + backups) is a SIBLING of the data home, never inside it
// The migrator refuses a non-empty target root and tolerates only its own `migrate/`, so a
// manifest left under `<home>/<home dir>/` would block every real apply. The name is brand-derived
// (`<home dir>-cutover`: `.memda-cutover` in this tree, `.memda-cutover` in the export).
const CUTOVER_DIR_SUFFIX = '-cutover';
const MANIFEST_NAME = 'service-manifest.json';
const BACKUP_DIR_NAME = 'backups';
// Every directory this kit creates is user-private (the state holds the checkout path, the service
// definition and the bytes of whatever it replaced); 0700 dirs, 0600 files.
const DIR_MODE = 0o700;
const FILE_MODE = 0o600;
// The launcher's own name is brand-free (`ctm` is not a spelling the export rewrites).
const LAUNCHER_NAME = 'ctm-service.sh';
// The systemd unit's optional EnvironmentFile: a missing file is not an error (`-` prefix).
const ENV_FILE_NAME = '.env';

// --- (permissions cutover): opt-in to the signed Memda.app launcher -------------------------
//
// Today the darwin plist runs `ctm-service.sh`, which `exec`s node. macOS privacy (TCC) attributes a
// grant to the RESPONSIBLE process, which under that exec chain is the bare node path -- it moves on
// every Node upgrade or home move, so grants are lost. `--memda-app` instead makes launchd run the
// signed app `<bundle>/Contents/MacOS/Memda`, which posix_spawns node and stays its parent, giving
// every descendant ONE stable identity (`com.memda.app`). The app is built and signed by
// packages/installer/lib/memda-app.js (a SEPARATE package; required lazily by the CLI).
//
// The old launcher stays the default: with no flag, `plistContent`/`planServiceInstall` render
// exactly today's bytes (the byte-identical pin).
const MEMDA_APP_BUNDLE_ID = 'com.memda.app';
const MEMDA_APP_NAME = 'Memda.app';
// The executable launchd runs inside the .app bundle.
const MEMDA_APP_EXEC_REL = Object.freeze(['Contents', 'MacOS', 'Memda']);

// The CPU share
// the interactive CTM service asks for. On cgroup-v2, setting CPUWeight on a child unit ALSO makes
// systemd enable the cpu controller in the parent slice, so the kernel then divides CPU
// between CTM and each session-host scope as GROUPS rather than per-thread (nice only) -- under full
// contention with k busy scopes CTM keeps 1000/(1000+100k) of the CPU (1000 is the smallest
// round value that keeps CTM at its ~2 cores up to k ≈ 80). It acts only under contention. This is a
// Linux setting: the macOS launchd renderer is deliberately left byte-identical.
const CTM_SERVICE_CPU_WEIGHT = 1000;

// The two layouts a CTM checkout has: the tools tree (its project directory comes from
// lib/legacy-names.js, private data) and the open-source export (packages/ctm/). Within each, the
// SERVICE ENTRY (bin/ctm-service-entry.js) is preferred over
// the bare server.js: it is platform-neutral (no darwin/linux branch in it or in
// bin/conversation-storage-service-entry-lib.js), and it runs the conversation-storage boot gate that
// entering at server.js skips (packages/ctm/lib/ctm-boot-lifecycle.js:146-153 warns exactly
// about a service-managed CTM entered at server.js). server.js stays the fallback for a checkout that
// predates the entry.
const CTM_DIR_CANDIDATES = Object.freeze([
  TOOLS_LAYOUT.ctmDir,
  path.join('packages', 'ctm'),
].filter(Boolean));
const ENTRY_CANDIDATES = Object.freeze([
  path.join('bin', 'ctm-service-entry.js'),
  'server.js',
]);

// The kit's state directory: `<home>/<current home dir>-cutover/`, a SIBLING of the migrator's target
// root (see CUTOVER_DIR_SUFFIX above). `brand` is the CURRENT brand here (as in manifestPath).
function cutoverDir(home, brand = CURRENT) {
  return path.join(home, `${brand.homeDirName}${CUTOVER_DIR_SUFFIX}`);
}

function manifestPath(home, brand = CURRENT) {
  return path.join(cutoverDir(home, brand), MANIFEST_NAME);
}

function backupDir(home, brand = CURRENT) {
  return path.join(cutoverDir(home, brand), BACKUP_DIR_NAME);
}

function logDir(home, brand = CURRENT) {
  return path.join(home, brand.homeDirName, 'logs');
}

function launcherPath(home, brand = CURRENT) {
  return path.join(home, brand.homeDirName, brand.binDirName, LAUNCHER_NAME);
}

// The no-respawn sentinel CTM's own detached self-recovery helper honours
// (packages/ctm/lib/launchd-recovery.js noRespawnSentinelPath()); kept at the same path so
// install clears a stale uninstall sentinel and uninstall writes one before it tears the job down.
function sentinelPath(home, brand = CURRENT) {
  return path.join(logDir(home, brand), '.ctm-no-respawn');
}

// The default app bundle `--memda-app` uses, `<home>/Applications/Memda.app`. The literal is the
// same one packages/installer/lib/memda-app.js `defaultBundlePath` returns; the CLI passes the resolved
// bundle to both ensureMemdaApp and the plan, so the two can never disagree about where it is.
function defaultMemdaAppBundlePath(home) {
  return path.join(home, 'Applications', MEMDA_APP_NAME);
}

// The executable inside the bundle: what launchd runs under `--memda-app` and what asserts
// `ProgramArguments[0]` ends with.
function memdaAppExecPath(bundlePath) {
  return path.join(bundlePath, ...MEMDA_APP_EXEC_REL);
}

// The launch config the app reads when its plist passes no `--config`: `Library/Application
// Support/Memda/launch.json` under HOME. It lives OUTSIDE the bundle on purpose -- writing into
// `Contents/` would break the code-signature seal -- and it is user-private (0600 file, 0700 dir),
// because it names the checkout and its resolved entry.
function memdaLaunchConfigPath(home) {
  return path.join(home, 'Library', 'Application Support', 'Memda', 'launch.json');
}

// The config's exact bytes: `{node, entry, cwd, env}` (env empty in v1 -- the process loads its own
// .env, exactly as the script launcher did), pretty-printed with a trailing newline so a human can
// read it. The launcher parses JSON, so the layout is not load-bearing.
function memdaLaunchConfigContent({ node, entry, cwd }) {
  return `${JSON.stringify({ node, entry, cwd, env: {} }, null, 2)}\n`;
}

// The LEGACY launchd job's plist: the file the migrator boots the old label out of and the file a
// rollback re-bootstraps by absolute path (lib/migrate/index.js:439). A darwin cutover MOVES it into
// this run's backup dir rather than deleting it, so the rollback can put the exact bytes back before
// that bootstrap runs.
function legacyPlistPath(home, brand = { legacy: LEGACY }) {
  return path.join(home, 'Library', 'LaunchAgents', `${brand.legacy.serviceLabel}.plist`);
}

// The checkout's CTM entry, resolved for both layouts: the service entry inside the CTM dir when
// present, else that layout's server.js. Throws (naming all candidates) when the checkout names no CTM
// tree at all.
function resolveServerEntry(checkout, fs = nodeFs) {
  const tried = [];
  for (const dir of CTM_DIR_CANDIDATES) {
    for (const relative of ENTRY_CANDIDATES) {
      const candidate = path.join(checkout, dir, relative);
      tried.push(candidate);
      if (fs.existsSync(candidate)) return candidate;
    }
  }
  throw new InstallError(`no CTM entry in ${checkout}: looked for ${tried.join(', ')}`);
}

// The pinned node, resolved like tools/node-bin.sh / tools/managed-node-bin.js do: this checkout's own
// resolver first (it is the one owner of the pin), then the managed node, then PATH. Injectable: the
// switch driver (and every test) passes its own `run`/`fs`, and planServiceInstall takes the answer.
// On win32 NO script runs. The pinned runtime comes from the release runtime policy, and it
// lives where `packages/shared/public-runtime.js` MATERIALIZES it -- the versioned cache entry
// `<cacheRoot>/<nodeVersion>/<platform>-<arch>/runtime/node.exe`, never a hand-spelled second path.
// When the policy or its extracted tree is not reachable (a bare installer export, or a runtime that
// is already the pinned one this process was started from) the running `process.execPath` is used --
// never a POSIX script, and never a `.cmd` shim (the file records as missing).

/** The public-runtime CACHE ROOT, from its ONE owner: `packages/shared/public-runtime.js` exports the resolver
 *  for the versioned cache it materializes (`<home dir>/runtimes`). This module borrows that answer
 *  rather than spelling a second `<home>/<home dir>/runtimes` literal -- the same "one owner of the
 *  pin" rule the macOS/Linux branch above follows. A bare installer export carries no `packages/shared/` tree
 *  and therefore no public runtime, so the caller falls back to `process.execPath`. */
function publicRuntimeCacheRoot() {
  try {
    return require('@memda/shared/public-runtime.js').defaultPublicRuntimeCacheRoot();
  } catch (error) {
    /* expected: a bare installer export with no packages/shared/ tree carries no public-runtime owner */
    return null;
  }
}

/** The win32 service node: the pinned runtime under the public-runtime owner's versioned cache
 *  entry. The `v<version>` prefix the pre-fix literal carried was drift -- the cache directory is the
 *  BARE `policy.nodeVersion` (`24.22.0`) and it has a `<platform>-<arch>` segment the literal omitted,
 *  so the service could never have found a real extracted tree. */
function windowsRuntimeNodeExe({ policy, platform = 'win32', arch = process.arch, fs = nodeFs } = {}) {
  const cacheRoot = publicRuntimeCacheRoot();
  const version = policy && typeof policy.nodeVersion === 'string' ? policy.nodeVersion : null;
  if (!cacheRoot || !version) return null;
  const segments = [version, `${platform}-${arch}`, 'runtime', 'node.exe'];
  // The cache tree is materialized with the host's own path flavour; probe both spellings so the
  // answer is the same absolute path on a Windows host and in a Linux-hosted test.
  for (const candidate of [path.join(cacheRoot, ...segments), path.win32.join(cacheRoot, ...segments)]) {
    if (fs.existsSync(candidate)) return candidate;
  }
  return null;
}

// The release runtime policy as DATA (never evaluated): read lazily so a bare export that carries no
// `packages/shared/` tree still loads this module, and an unreadable policy simply means "no policy-derived
// runtime here".
function readReleaseRuntimePolicy(explicit) {
  if (explicit) return explicit;
  try {
    return require('@memda/shared/release-runtime-policy.json');
  } catch (error) {
    /* expected: a bare installer export with no packages/shared/ tree carries no runtime policy */
    return null;
  }
}

// `fallbackToExecPath` (the cutover switch): when NO pinned runtime is reachable, name the node
// this process already runs on instead of throwing. A launchd plist needs an absolute EXISTING path and
// the switch runs on a machine whose new checkout has no `tools/node-bin.sh` and whose launchd PATH holds
// no `node`, so "nothing pinned here" must resolve to the running node, never to a bare `node` (or to a
// refusal that rolls a healthy switch back). `service --install` keeps the strict behaviour.
function resolveNodeBin({ checkout, home = '', run, fs = nodeFs, platform = process.platform, runtimePolicy = null, arch = process.arch, fallbackToExecPath = false } = {}) {
  if (platform === 'win32') {
    const fromPolicy = windowsRuntimeNodeExe({ policy: readReleaseRuntimePolicy(runtimePolicy), platform, arch, fs });
    if (fromPolicy) return fromPolicy;
    // The pinned runtime this installer itself runs on (the rule for the server): still no script.
    if (process.execPath) return process.execPath;
    throw new InstallError('could not resolve a node.exe runtime for the service; pass one explicit');
  }
  const script = path.join(checkout, 'bin', 'node-bin.sh');
  if (fs.existsSync(script)) {
    const r = run('bash', [script]);
    const out = String((r && r.stdout) || '').trim();
    if (r && r.status === 0 && path.isAbsolute(out) && fs.existsSync(out)) return out;
  }
  const managed = path.join(home, CURRENT.homeDirName, 'notarized-node', 'bin', 'node');
  if (fs.existsSync(managed)) return managed;
  const which = run('which', ['node']);
  const found = String((which && which.stdout) || '').trim();
  if (which && which.status === 0 && path.isAbsolute(found)) return found;
  if (fallbackToExecPath && process.execPath) return process.execPath;
  throw new InstallError('could not resolve a node runtime for the service; pass one explicit');
}

function systemdUnitContent({ checkout, nodeBin, entry, port, unitName, description = 'CTM + Memda (create-memda checkout)', egressEntries = null, installEnv = null }) {
  return [
    '[Unit]',
    `Description=${description}`,
    'After=default.target',
    '',
    '[Service]',
    'Type=simple',
    `WorkingDirectory=${checkout}`,
    `EnvironmentFile=-${path.join(checkout, ENV_FILE_NAME)}`,
    `ExecStart=${nodeBin} ${entry}`,
    `Environment=CTM_PORT=${port}`,
    // `EnvironmentFile` hands systemd the RAW `.env` lines, and systemd does not
    // expand `CTM_EGRESS_PROXY` into the proxy block Node needs at process start — so each of the
    // seven keys is rendered as its own explicit `Environment=` line. EMPTY when no proxy is
    // configured, i.e. byte-identical to the earlier unit.
    ...systemdEgressLines(egressEntries),
    // An installer-made install's own settings (lib/install-service.js installServiceEnv): its data dir,
    // ports, plugin list and install root. EMPTY for a plain checkout, so that unit is unchanged.
    ...systemdEgressLines(installEnv),
    'Restart=on-failure',
    'RestartSec=5',
    'TimeoutStartSec=180',
    // The interactive CTM service asks for the top CPUWeight so systemd enables the cpu
    // controller in `app.slice` and the kernel shares CPU with each session-host scope as a group.
    // Only acts under contention; macOS has no equivalent (the plist is unchanged).
    `CPUWeight=${CTM_SERVICE_CPU_WEIGHT}`,
    '',
    '[Install]',
    'WantedBy=default.target',
    '',
  ].join('\n');
}

// The launcher script the plist runs: `cd <checkout> && exec <node> <entry>`. It deliberately does
// NOT source the checkout .env in the shell -- dotenv is not shell, and a value containing `$(...)` or
// backticks would execute -- and it renders no .env value (they stay in the .env, which the process
// loads itself, packages/ctm/server/init/01.js:11-27 / bin/ctm-service-entry.js:11-33).
function launcherContent({ checkout, nodeBin, entry }) {
  return [
    '#!/bin/sh',
    '# rendered by create-memda (service-unit.js); the process loads its own environment file itself.',
    `cd ${JSON.stringify(checkout)} || exit 78`,
    `exec ${JSON.stringify(nodeBin)} ${JSON.stringify(entry)}`,
    '',
  ].join('\n');
}

function xmlEscape(value) {
  return String(value).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

// --- The win32 service directory, its two files and the launch record ----------------
//
// `windowsServiceDir`, `windowsTaskXmlPath`, `windowsLaunchJsonPath`, `launchJsonContent`
// and `encodedContent` are the seam's (`../../shared/platform/windows-service-record.js`), required
// above, so the installer CLI and the npx installer's own transaction write the same bytes.

// The task action and the four schtasks command lines, as `{ file, args }` the plan and the
// guarded exec already speak. `/End` is deliberately absent: stopping goes through the supervisor.
function windowsPlanCommands(label, xmlPath) {
  const verbs = schtasksCommands(label, xmlPath);
  const asCommand = ([file, args]) => ({ file, args: [...args] });
  return {
    install: asCommand(verbs.install),
    start: asCommand(verbs.start),
    query: asCommand(verbs.query),
    remove: asCommand(verbs.remove),
  };
}

// --- Writer B renders the SAME egress block writer A does --------------------------------

// The ONE egress setting. The shared primitive
// beside this package is the same module the npx installer mirrors into its own lib/.
const { resolveEgressProxy, egressEnv } = require('../../shared/network/egress-proxy');
const EGRESS_SETTING_KEY = 'CTM_EGRESS_PROXY';

/**
 * The checkout's own `.env`, through CTM's ONE env-file resolver when it is beside this package (a
 * tools checkout, and the payload template where `packages/ctm/` sits next to `packages/installer/`).
 * The resolver is what turns a managed `<install>/.env` SYMLINK into the shared config file it
 * points at, so an append here can never split the file the server reads. Where the CTM package is
 * absent (a bare installer export) the plain checkout path is the only candidate there is.
 */
function checkoutEnvPath(checkout) {
  try {
    const { resolveEnvFilePath } = require('@memda/ctm/lib/env-file-path');
    return resolveEnvFilePath({ repoRoot: checkout, dataDir: path.join(checkout, '.memda') });
  } catch (error) {
    /* expected: the CTM package is not beside this installer (a bare export/partial tree) */
    return path.join(checkout, ENV_FILE_NAME);
  }
}

/**
 * The RAW setting out of the checkout `.env`. This reads ONE line: a full dotenv parser is not
 * duplicated here, and writer A's parser (`packages/installer/lib/launchd-environment.js`) is not
 * reachable from `packages/installer/` — it lives in the other package's lib/. An unreadable file is
 * "nothing configured", never an error.
 */
function readEgressSetting(checkout, fs = nodeFs) {
  try {
    const text = fs.readFileSync(checkoutEnvPath(checkout), 'utf8');
    const match = String(text).match(new RegExp(`^\\s*${EGRESS_SETTING_KEY}\\s*=\\s*(.*?)\\s*$`, 'm'));
    return match ? match[1] : '';
  } catch (error) {
    /* expected: no shared .env yet -- nothing is configured, so no proxy env is rendered */
    return '';
  }
}

/**
 * The 7-key egress block for this checkout, or `{}`. An UNPARSEABLE setting (a typo, a SOCKS URL)
 * is reported on one line and rendered as nothing: it must never block a service install, and
 * "no proxy env" is exactly the earlier render.
 */
function egressEntriesFor(checkout, fs = nodeFs) {
  try {
    return egressEnv(resolveEgressProxy({ settingValue: readEgressSetting(checkout, fs), env: {} }));
  } catch (error) {
    // REPORT: name the failed code on one line; the unit/plist then carries no proxy env at all.
    process.stderr.write(`egress proxy ignored: ${error && error.code ? error.code : 'egress_proxy_invalid'}\n`);
    return {};
  }
}

function plistEgressLines(entries) {
  if (!entries) return [];
  return Object.entries(entries).flatMap(([key, value]) => [
    `    <key>${xmlEscape(key)}</key>`,
    `    <string>${xmlEscape(value)}</string>`,
  ]);
}

// systemd's own quoting: an unquoted value may not contain whitespace or `"`; anything else is
// emitted double-quoted with backslash escapes, which is the form `systemd.exec(5)` documents.
function systemdEnvironmentLine(key, value) {
  const text = String(value);
  if (/^[A-Za-z0-9_./:@,+-]+$/.test(text)) return `Environment=${key}=${text}`;
  return `Environment=${key}="${text.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;
}

function systemdEgressLines(entries) {
  if (!entries) return [];
  return Object.entries(entries).map(([key, value]) => systemdEnvironmentLine(key, value));
}

function plistContent({ label, launcher, checkout, home, nodeBin, port, out, err, egressEntries = null, memdaApp = null, installEnv = null }) {
  const nodeDir = path.dirname(nodeBin);
  // With `memdaApp` the job runs the signed bundle executable and hands it the config path;
  // without it, today's `ctm-service.sh` launcher is the single program argument, byte for byte.
  const programArguments = memdaApp ? [memdaApp.exec, '--config', memdaApp.configPath] : [launcher];
  // Only non-secret, plan-derived values appear here: the label, the launcher, the checkout, HOME,
  // PATH, the port, the managed-by flag -- and the expanded egress block. Anything
  // ELSE out of the checkout's .env stays in the .env.
  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">',
    '<plist version="1.0">',
    '<dict>',
    '  <key>Label</key>',
    `  <string>${xmlEscape(label)}</string>`,
    '  <!-- Interactive: CTM is the user\'s live workbench; keep it out of launchd\'s utility band -->',
    '  <key>ProcessType</key>',
    '  <string>Interactive</string>',
    '  <key>ProgramArguments</key>',
    '  <array>',
    ...programArguments.map((argument) => `    <string>${xmlEscape(argument)}</string>`),
    '  </array>',
    // macOS keys the TCC grant on this bundle id, so the app and the job it runs share ONE
    // identity across upgrades and home moves. Emitted only under `--memda-app`.
    ...(memdaApp ? [
      '  <key>AssociatedBundleIdentifiers</key>',
      '  <array>',
      `    <string>${MEMDA_APP_BUNDLE_ID}</string>`,
      '  </array>',
    ] : []),
    '  <key>WorkingDirectory</key>',
    `  <string>${xmlEscape(checkout)}</string>`,
    '  <key>EnvironmentVariables</key>',
    '  <dict>',
    '    <key>PATH</key>',
    `    <string>${xmlEscape(`${nodeDir}:/usr/local/bin:/opt/homebrew/bin:/usr/bin:/bin`)}</string>`,
    '    <key>HOME</key>',
    `    <string>${xmlEscape(home)}</string>`,
    '    <key>CTM_PORT</key>',
    `    <string>${xmlEscape(String(port))}</string>`,
    '    <key>CTM_MANAGED_BY_LAUNCHD</key>',
    '    <string>1</string>',
    // The 7-key egress block, expanded from the checkout's CTM_EGRESS_PROXY.
    // EMPTY when nothing is configured, so the rendered plist is byte-identical to the earlier
    // output (byte-identical output is required).
    ...plistEgressLines(egressEntries),
    // An installer-made install's own settings (lib/install-service.js installServiceEnv): paths, ports
    // and the plugin list, never a secret. EMPTY for a plain checkout, so that plist is byte-identical.
    ...plistEgressLines(installEnv),
    '  </dict>',
    '  <key>RunAtLoad</key>',
    '  <true/>',
    '  <key>KeepAlive</key>',
    '  <dict>',
    '    <key>SuccessfulExit</key>',
    '    <false/>',
    '  </dict>',
    '  <key>ThrottleInterval</key>',
    '  <integer>5</integer>',
    '  <key>ExitTimeOut</key>',
    '  <integer>60</integer>',
    '  <key>StandardOutPath</key>',
    `  <string>${xmlEscape(out)}</string>`,
    '  <key>StandardErrorPath</key>',
    `  <string>${xmlEscape(err)}</string>`,
    '</dict>',
    '</plist>',
    '',
  ].join('\n');
}

// ---- planning ---------------------------------------------------------------------------------

/**
 * Plan the install of a service for `checkout`. Pure: it reads the filesystem only to resolve the
 * server entry, the node and which files already exist; it writes nothing and runs nothing.
 *
 * @returns {{ platform, serviceName, manifestPath, files: {path,mode,content}[], replace: string[],
 *   remove: string[], commands: {file,args}[], startCommands: {file,args}[], stopCommands: {file,args}[],
 *   manifest: object }}
 */
function planServiceInstall({ platform, home, checkout, nodeBin, port, brand = { legacy: LEGACY, current: CURRENT }, unitName, uid, fs = nodeFs,
  launcherForm = 'A', userSid = '', systemRoot = '', endpoint = null, randomBytes, runtimePolicy = null,
  memdaApp = null, willBuild = false, install = null }) {
  if (platform !== 'linux' && platform !== 'darwin' && platform !== 'win32') {
    throw new InstallError(`no service renderer for platform ${platform}; only linux, darwin and win32 are supported`);
  }
  // The signed-app launcher is a macOS mechanism (launchd + TCC). It is refused on every other
  // platform, by name, before anything is read or planned.
  if (memdaApp && platform !== 'darwin') {
    const error = new InstallError(`--memda-app needs macOS (darwin); this is ${platform}`);
    error.code = 'memda_app_darwin_only';
    throw error;
  }
  const entry = resolveServerEntry(checkout, fs);
  const logs = logDir(home, brand.current);
  // ONE read of the checkout's egress setting, shared by both renderers below.
  const egressEntries = egressEntriesFor(checkout, fs);
  const files = [];
  const manifest = { schema: MANIFEST_SCHEMA, platform, home, checkout, nodeBin, entry, port, files: [], backedUp: [] };
  // `install` ({ root, env }): the checkout is an installer-made install's source/. Its env rides in the
  // service definition, and the manifest names the root so `create-memda start/stop` find the job.
  const installEnv = install ? install.env : null;
  if (install) manifest.install = { root: install.root };

  if (platform === 'win32') {
    // Files are the task XML and launch.json; commands are schtasks lines. The node
    // is the release-runtime-policy runtime (no script runs).
    const label = brand.current.serviceLabel;
    const exe = nodeBin || resolveNodeBin({ checkout, home, fs, platform, runtimePolicy });
    const action = taskActionFor(launcherForm, { nodeExe: exe, root: checkout, systemRoot: systemRoot || undefined });
    const xmlPath = windowsTaskXmlPath(home, brand.current);
    const launchPath = windowsLaunchJsonPath(home, brand.current);
    const control = endpoint || createEndpoint({ platform: 'win32', randomBytes });
    files.push({
      path: xmlPath,
      mode: FILE_MODE,
      // The declared document encoding travels with the file: the writer encodes it (UTF-16 + BOM).
      encoding: 'utf16le',
      content: renderTaskXml({
        label,
        userSid,
        command: action.command,
        arguments: `${action.arguments} --label ${label}`,
        root: checkout,
      }),
    });
    files.push({
      path: launchPath,
      mode: FILE_MODE,
      content: launchJsonContent({
        node: exe, entry, cwd: checkout, port, log: path.join(logs, 'ctm.log'), form: launcherForm, endpoint: control,
        // The already-computed egress block rides in `launch.json` `env`, which the
        // supervisor spreads over its own environment when it spawns the server. An empty block is
        // today's `{CTM_PORT, CTM_HOST}` record exactly.
        env: { ...egressEntries, ...(installEnv || {}) },
      }),
    });
    const commands = windowsPlanCommands(label, xmlPath);
    manifest.serviceName = label;
    manifest.taskXml = xmlPath;
    manifest.launch = launchPath;
    manifest.logs = { dir: logs, out: path.join(logs, 'ctm.log') };
    manifest.endpoint = control;
    manifest.commands = [commands.install];
    manifest.startCommands = [commands.start];
    // `/End` is deliberately absent -- stopping goes through the supervisor so the server flushes.
    manifest.stopCommands = [];
    manifest.queryCommands = [commands.query];
    manifest.removeCommands = [commands.remove];
    const winPlan = {
      platform,
      serviceName: label,
      manifestPath: manifestPath(home, brand.current),
      files,
      replace: files.map((file) => file.path).filter((file) => fs.existsSync(file)),
      dirs: [logs],
      remove: [],
      commands: manifest.commands,
      startCommands: manifest.startCommands,
      stopCommands: manifest.stopCommands,
      queryCommands: manifest.queryCommands,
      removeCommands: manifest.removeCommands,
      endpoint: control,
      manifest,
    };
    manifest.files = files.map((file) => file.path);
    return winPlan;
  }

  if (platform === 'linux') {
    const name = unitName || brand.current.checkoutServiceUnit;
    const unit = path.join(home, '.config', 'systemd', 'user', name);
    files.push({ path: unit, mode: 0o600, content: systemdUnitContent({ checkout, nodeBin, entry, port, unitName: name, egressEntries, installEnv }) });
    manifest.serviceName = name;
    manifest.unit = unit;
    manifest.commands = [{ file: 'systemctl', args: ['--user', 'daemon-reload'] }];
    manifest.startCommands = [{ file: 'systemctl', args: ['--user', 'enable', '--now', name] }];
    manifest.stopCommands = [{ file: 'systemctl', args: ['--user', 'disable', '--now', name] }];
  } else {
    const label = brand.current.serviceLabel;
    const launcher = launcherPath(home, brand.current);
    const plist = path.join(home, 'Library', 'LaunchAgents', `${label}.plist`);
    const plistLogs = { out: path.join(logs, 'ctm.log'), err: path.join(logs, 'ctm.err') };
    // `memdaApp` swaps the launcher script for the signed bundle executable and writes the
    // app's own launch config. It never writes ctm-service.sh, and a run that asked for the app never
    // falls back to a script plist -- a missing app is refused by name below.
    let launchConfig = null;
    if (memdaApp) {
      const exec = memdaAppExecPath(memdaApp.bundlePath);
      // `willBuild` is set only by `--build-memda-app` (which runs `ensureMemdaApp` first, or -- under
      // `--dry-run` -- merely plans that build), so a missing app is expected then. ANY other run that
      // asked for the app -- including a plain `--memda-app --dry-run` -- refuses, naming the flag that
      // builds it, rather than silently rendering a node plist or skipping the check.
      if (!willBuild && !fs.existsSync(exec)) {
        const error = new InstallError(`no Memda app at ${exec}: run the same command with --build-memda-app to build it`);
        error.code = 'memda_app_missing';
        throw error;
      }
      launchConfig = memdaLaunchConfigPath(home);
      files.push({ path: launchConfig, mode: FILE_MODE, content: memdaLaunchConfigContent({ node: nodeBin, entry, cwd: checkout }) });
      files.push({
        path: plist,
        mode: 0o600,
        content: plistContent({
          label, launcher, checkout, home, nodeBin, port, egressEntries, installEnv, ...plistLogs,
          memdaApp: { exec, configPath: launchConfig },
        }),
      });
    } else {
      files.push({ path: launcher, mode: 0o700, content: launcherContent({ checkout, nodeBin, entry }) });
      files.push({
        path: plist,
        mode: 0o600,
        content: plistContent({ label, launcher, checkout, home, nodeBin, port, egressEntries, installEnv, ...plistLogs }),
      });
    }
    manifest.serviceName = label;
    if (launchConfig) manifest.launchConfig = launchConfig;
    else manifest.launcher = launcher;
    manifest.plist = plist;
    manifest.sentinel = sentinelPath(home, brand.current);
    manifest.logs = { dir: logs, ...plistLogs };
    manifest.commands = [];
    manifest.startCommands = [{ file: 'launchctl', args: ['bootstrap', `gui/${uid}`, plist] }];
    manifest.stopCommands = [{ file: 'launchctl', args: ['bootout', `gui/${uid}/${label}`] }];
  }
  manifest.files = files.map((file) => file.path);
  // launchd opens the log paths itself and does NOT create their directory: install-service.sh ran
  // `mkdir -p <home>/<homeDirName>/logs` before writing the plist, so the kit does the same.
  const dirs = manifest.logs && manifest.logs.dir ? [manifest.logs.dir] : [];
  // The app's launch config lives in a dir the kit owns under HOME, not one launchd does, so it
  // is created 0700 (the launcher contract: 0600 file in a 0700 dir). A plain string dir keeps a
  // default mode; the map carries the exceptions.
  const dirModes = {};
  if (manifest.launchConfig) {
    const configDir = path.dirname(manifest.launchConfig);
    if (!dirs.includes(configDir)) dirs.push(configDir);
    dirModes[configDir] = DIR_MODE;
  }
  const plan = {
    platform,
    serviceName: manifest.serviceName,
    manifestPath: manifestPath(home, brand.current),
    files,
    replace: files.map((file) => file.path).filter((file) => fs.existsSync(file)),
    dirs,
    dirModes,
    // A (re)install clears a stale uninstall sentinel so self-recovery is re-armed (install-service.sh).
    remove: manifest.sentinel ? [manifest.sentinel] : [],
    commands: manifest.commands,
    startCommands: manifest.startCommands,
    stopCommands: manifest.stopCommands,
    manifest,
  };
  return plan;
}

/**
 * Plan the uninstall of exactly what `planServiceInstall` wrote, from the manifest it left beside its
 * own state. Restores every backed-up file byte for byte.
 */
function planServiceUninstall({ home, brand = { legacy: LEGACY, current: CURRENT }, uid, fs = nodeFs }) {
  const file = manifestPath(home, brand.current);
  let text;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch (error) {
    if (error && error.code === 'ENOENT') throw new InstallError(`no service manifest at ${file}: nothing was installed here`);
    throw error; // RETHROW: EACCES and friends must not read as "nothing installed"
  }
  let manifest;
  try {
    manifest = JSON.parse(text);
  } catch {
    // REPORT: a corrupt manifest names files this run must not guess at.
    throw new InstallError(`${file} is not valid JSON; refusing to remove files it names`);
  }
  if (!manifest || manifest.schema !== MANIFEST_SCHEMA || !Array.isArray(manifest.files)) {
    throw new InstallError(`${file} was not written by this kit (schema ${manifest && manifest.schema})`);
  }
  const files = Array.isArray(manifest.files) ? manifest.files : [];
  // win32: no stop command is rendered here -- `/End` is deliberately absent, because stopping
  // goes through the supervisor so the server can flush. The task is unregistered by the remove verb.
  const stops = manifest.platform === 'win32'
    ? []
    : (manifest.platform === 'darwin'
      ? [{ file: 'launchctl', args: ['bootout', `gui/${uid}/${manifest.serviceName}`] }]
      : [{ file: 'systemctl', args: ['--user', 'disable', '--now', manifest.serviceName] }]);
  return {
    platform: manifest.platform,
    serviceName: manifest.serviceName,
    manifestPath: file,
    manifest,
    // What uninstall removes: every file install wrote, plus the manifest itself.
    remove: [...files, file],
    // The sentinel suppresses a launchd self-recovery resurrecting the job mid-teardown.
    touch: manifest.platform === 'darwin' && manifest.sentinel ? [manifest.sentinel] : [],
    // `mode` is the mode the file had BEFORE install replaced it: the restore puts back both the
    // bytes and that mode, never the backup copy's own 0600.
    restore: (manifest.backedUp || []).map((entry) => ({ path: entry.path, backup: entry.backup, mode: entry.mode })),
    commands: stops,
  };
}

// The legacy job's stop commands for a cutover: linux DISABLES the unit (its file stays on disk until
// retirement) without starting it; darwin returns none, because the migrator's own service
// step already booted the legacy label out -- stopping it twice is what this guards against.
function planLegacyDisable({ platform, brand = { legacy: LEGACY, current: CURRENT } }) {
  if (platform !== 'linux') return { unit: null, commands: [] };
  const unit = brand.legacy.serviceUnit;
  return {
    unit,
    checkoutUnit: brand.current.checkoutServiceUnit,
    commands: [{ file: 'systemctl', args: ['--user', 'disable', unit] }],
  };
}

/**
 * The retired-legacy
 * drop-in. Linux only — launchd has no drop-in, and the switch MOVES the legacy plist aside instead.
 *
 * Returns a plain `{path, content}` descriptor (no side effect: the caller writes it). The cutover
 * writes it AFTER `systemctl --user disable --now <legacyUnit>` and then runs
 * `systemctl --user daemon-reload`; the rollback DELETES the file before it re-enables the legacy
 * unit. The legacy unit FILE is never touched — rollback is one file delete.
 *
 * `ExecCondition=` (systemd ≥243) makes the retired unit SKIP its start while the new checkout's unit
 * is enabled, without marking it failed. A systemd-<243 fallback to `ExecStartPre=` is
 * NOT wired here: no `systemctl --version` probe exists yet (reported as an open risk, not claimed).
 */
function retiredLegacyDropIn({ home = os.homedir(), legacyUnit, checkoutUnit } = {}) {
  if (!legacyUnit || !checkoutUnit) return { path: null, content: null };
  const dir = path.join(String(home), '.config', 'systemd', 'user', `${legacyUnit}.d`);
  const content = '[Service]\n'
    + `ExecCondition=/bin/sh -c '! systemctl --user is-enabled -q ${checkoutUnit}'\n`;
  return { path: path.join(dir, '60-retired-by-cutover.conf'), content };
}

// ---- effects ----------------------------------------------------------------------------------

function writeAtomic(fs, file, content, mode, encoding = null) {
  // The PARENT is not this kit's to re-mode: the plist/unit/launcher land in directories launchd and
  // systemd own (`~/Library/LaunchAgents`, `<home>/.config/systemd/user`), so only the kit's OWN state
  // dir is created 0700 (see applyPlan / cutoverDir).
  fs.mkdirSync(path.dirname(file), { recursive: true });
  // The write+fsync+rename is the one implementation in packages/shared/platform/fs-replace.js; the injected
  // `fs` is threaded through so every effect still goes through the caller's filesystem. The
  // task document's declared UTF-16 encoding is applied HERE, so every writer of a plan file agrees.
  writeFileAtomicSync(file, encodedContent(content, encoding), { mode, fs });
  // open(2) masks the mode with the process umask; a service definition lands at ITS OWN mode whatever
  // the caller's umask is (0600 plist/unit, 0700 launcher, 0600 manifest).
  if (typeof fs.chmodSync === 'function') fs.chmodSync(file, mode);
}

function runCommands(exec, commands, { dryRun = false, log = () => {} } = {}) {
  const ran = [];
  for (const command of commands || []) {
    const line = `${command.file} ${command.args.join(' ')}`;
    log(dryRun ? `would run: ${line}` : `run: ${line}`);
    if (!dryRun) exec(command.file, command.args);
    ran.push(command);
  }
  return ran;
}

/**
 * Apply a plan: back up every file it would replace, write its files atomically with their modes,
 * remove the paths it says to remove, write the manifest, then run its commands through the injected
 * `exec` -- the ONLY way any systemctl/launchctl reaches the system. A dry run prints the plan and
 * neither writes nor runs.
 */
function applyPlan(plan, { fs = nodeFs, exec = () => {}, dryRun = false, log = () => {}, phase = 'commands' } = {}) {
  if (dryRun) {
    for (const file of plan.files) log(`would write: ${file.path} (mode ${file.mode.toString(8)})`);
    for (const dir of plan.dirs || []) log(`would create directory: ${dir}`);
    for (const file of plan.replace || []) log(`would back up: ${file}`);
    for (const file of plan.remove || []) log(`would remove: ${file}`);
    const commands = phase === 'start' ? plan.startCommands : (phase === 'stop' ? plan.stopCommands : plan.commands);
    runCommands(exec, commands, { dryRun: true, log });
    return { ok: true, dryRun: true, wrote: [], ran: [] };
  }
  for (const dir of plan.dirs || []) {
    // A dir the kit OWNS under HOME (the app's launch config dir) carries its own mode in
    // `dirModes` and is created 0700; launchd-owned dirs (logs) keep the caller's umask.
    const mode = plan.dirModes && plan.dirModes[dir];
    fs.mkdirSync(dir, { recursive: true, ...(Number.isInteger(mode) ? { mode } : {}) });
    log(`created ${dir}`);
  }
  // The kit's own state dir (manifest + backups) is user-private: 0700, like the switch journal.
  fs.mkdirSync(path.dirname(plan.manifestPath), { recursive: true, mode: DIR_MODE });
  const backups = [];
  const backupsDir = path.join(path.dirname(plan.manifestPath), BACKUP_DIR_NAME);
  // A re-install (a resumed switch, or `service --install` run twice) must not back up the kit's
  // OWN earlier output: the uninstall would then "restore" the new unit and leave it behind. A path
  // the previous manifest lists as installed keeps that manifest's original backup (or none).
  let previous = null;
  try { previous = JSON.parse(fs.readFileSync(plan.manifestPath, 'utf8')); } catch { previous = null; /* expected: no earlier install, or an unreadable manifest is treated as none */ }
  const previousFiles = new Set(previous && Array.isArray(previous.files) ? previous.files : []);
  const previousBackups = new Map((previous && Array.isArray(previous.backedUp) ? previous.backedUp : []).map((entry) => [entry.path, entry]));
  for (const file of plan.replace || []) {
    if (previousFiles.has(file)) {
      if (previousBackups.has(file)) backups.push(previousBackups.get(file));
      log(`kept the earlier backup for ${file} (it is this kit's own output)`);
      continue;
    }
    if (!fs.existsSync(file)) continue;
    const dest = path.join(backupsDir, `${backups.length}-${path.basename(file)}`);
    fs.mkdirSync(path.dirname(dest), { recursive: true, mode: DIR_MODE });
    // Record the ORIGINAL mode with the bytes: a restore must put back what was there, not the mode
    // the backup copy happens to carry. The copy itself is user-private (0600).
    const mode = fs.statSync(file).mode & 0o777;
    fs.copyFileSync(file, dest);
    if (typeof fs.chmodSync === 'function') fs.chmodSync(dest, FILE_MODE);
    backups.push({ path: file, backup: dest, mode });
    log(`backed up ${file} -> ${dest}`);
  }
  for (const file of plan.files) {
    writeAtomic(fs, file.path, file.content, file.mode, file.encoding);
    log(`wrote ${file.path}`);
  }
  for (const file of plan.remove || []) fs.rmSync(file, { force: true });
  if (plan.manifest) {
    plan.manifest.backedUp = backups;
    writeAtomic(fs, plan.manifestPath, `${JSON.stringify(plan.manifest, null, 2)}\n`, FILE_MODE);
  }
  const commands = phase === 'start' ? plan.startCommands : (phase === 'stop' ? plan.stopCommands : plan.commands);
  const ran = runCommands(exec, commands, { dryRun: false, log });
  return { ok: true, dryRun: false, wrote: plan.files.map((file) => file.path), backedUp: backups, ran };
}

// Apply an uninstall plan: suppress self-recovery, remove exactly what install wrote, restore the
// backed-up bytes, then (unless `commands: false`) run the stop commands through the injected exec.
// The caller splits the two when a rollback has already stopped the job and must not stop it twice.
function applyUninstall(plan, { fs = nodeFs, exec = () => {}, dryRun = false, log = () => {}, commands = true } = {}) {
  if (dryRun) {
    for (const file of plan.remove) log(`would remove: ${file}`);
    for (const entry of plan.restore) log(`would restore: ${entry.path} <- ${entry.backup}`);
    if (commands) for (const command of plan.commands) log(`would run: ${command.file} ${command.args.join(' ')}`);
    return { ok: true, dryRun: true };
  }
  if (commands) {
    for (const file of plan.touch || []) writeAtomic(fs, file, '', 0o600);
    for (const command of plan.commands) {
      log(`run: ${command.file} ${command.args.join(' ')}`);
      exec(command.file, command.args);
    }
  }
  for (const file of plan.remove) {
    fs.rmSync(file, { force: true });
    log(`removed ${file}`);
  }
  for (const entry of plan.restore) {
    if (!fs.existsSync(entry.backup)) continue;
    fs.mkdirSync(path.dirname(entry.path), { recursive: true });
    fs.copyFileSync(entry.backup, entry.path);
    // Bytes AND the original mode: the backup copy is 0600 for privacy, but the file it replaced
    // had its own mode and one restore must not silently chmod it.
    if (Number.isInteger(entry.mode) && typeof fs.chmodSync === 'function') fs.chmodSync(entry.path, entry.mode);
    log(`restored ${entry.path}`);
  }
  return { ok: true, dryRun: false };
}

// ---- read-only unit probes for the rollback's stability window ------------------------
//
// A rollback is only "rolled back" when the legacy job answered 200 on every probe
// for a stability window AND its run count did not change. launchd KeepAlive/ThrottleInterval restarts a
// crash-looping job at most every 10 s, so a single probe misses a boot-then-crash; the run count is what
// catches it. Both probes are READ-ONLY (`launchctl print`, `systemctl show`), so the guarded exec admits
// them in a test process; a command that cannot run yields null, never a throw.

/** `runs = N` out of `launchctl print gui/<uid>/<label>` (darwin), or NRestarts out of
 *  `systemctl --user show -p NRestarts <unit>` (linux). null when the output (or the command) is
 *  unreadable: "unknown" is never itself a failure. */
function runCount(exec, { platform = process.platform, uid = 0, label, unit } = {}) {
  // `exec` is the caller's service executor (service-exec.js makeServiceExec, read-only verbs), driven
  // with the same { file, args } command shape runCommands uses. The program is the seam's (pattern
  // 12); only the env-probe's own args are irrelevant here, so just its `program` is taken.
  const darwin = platform === 'darwin';
  if (darwin ? !label : !unit) return null;
  const probe = managerEnvironmentProbe({ platform });
  if (!probe) return null; // no POSIX session manager (win32/unknown): nothing to read, never a throw
  const command = darwin
    ? { file: probe.program, args: ['print', `gui/${uid}/${label}`], re: /^\s*runs\s*=\s*(\d+)\s*$/m }
    : { file: probe.program, args: ['--user', 'show', '-p', 'NRestarts', unit], re: /^NRestarts=(\d+)\s*$/m };
  try {
    const res = exec(command.file, command.args);
    if (!res || res.status !== 0) return null;
    const match = String(res.stdout || '').match(command.re);
    return match ? Number(match[1]) : null;
  } catch {
    return null; // expected: the service manager is unreachable; "unknown" is not a failure
  }
}

/** The legacy job's last `lines` log lines, for a rollback failure report. linux reads
 *  `journalctl --user -u <unit>`; darwin reads the checkout's own `<home>/<legacy home dir>/logs/`
 *  files (the plist's StandardOutPath/StandardErrorPath). NEVER throws: a missing or unreadable log is
 *  the empty list. */
function tailUnitLog({ exec, fs = nodeFs, home, brand = { legacy: LEGACY }, platform = process.platform, unit, lines = 40 } = {}) {
  const take = (text) => String(text || '').split(/\r?\n/).filter((line) => line !== '').slice(-lines);
  try {
    if (platform !== 'darwin') {
      if (!unit || typeof exec !== 'function') return [];
      const res = journalctlUser(['-u', unit, '-n', String(lines), '--no-pager'], { spawnSyncImpl: exec });
      if (!res || res.status !== 0) return [];
      return take(res.stdout);
    }
    if (!home) return [];
    const dir = path.join(home, brand.legacy.homeDirName, 'logs');
    for (const name of ['ctm.err', 'ctm.log']) {
      try {
        return take(fs.readFileSync(path.join(dir, name), 'utf8'));
      } catch {
        // expected: try the next log file; a missing log yields the empty list
      }
    }
    return [];
  } catch {
    return []; // expected: any read failure degrades to "no tail"
  }
}

module.exports = {
  MANIFEST_SCHEMA,
  runCount,
  tailUnitLog,
  CUTOVER_DIR_SUFFIX,
  MANIFEST_NAME,
  CTM_DIR_CANDIDATES,
  ENTRY_CANDIDATES,
  LAUNCHER_NAME,
  CTM_SERVICE_CPU_WEIGHT,
  MEMDA_APP_BUNDLE_ID,
  cutoverDir,
  manifestPath,
  backupDir,
  logDir,
  launcherPath,
  sentinelPath,
  defaultMemdaAppBundlePath,
  memdaAppExecPath,
  memdaLaunchConfigPath,
  memdaLaunchConfigContent,
  legacyPlistPath,
  resolveServerEntry,
  resolveNodeBin,
  windowsServiceDir,
  windowsTaskXmlPath,
  windowsLaunchJsonPath,
  launchJsonContent,
  checkoutEnvPath,
  readEgressSetting,
  egressEntriesFor,
  systemdUnitContent,
  launcherContent,
  plistContent,
  planServiceInstall,
  planServiceUninstall,
  planLegacyDisable,
  retiredLegacyDropIn,
  applyPlan,
  applyUninstall,
  runCommands,
};
