'use strict';

// macOS capability helpers — Full Disk Access (FDA) detection + non-local volume
// classification. Used to stop the repeating "Memda would like to access
// files on a network volume" TCC prompt:
//   - FDA is a superset of the network-volume / app-data / removable TCC services, so one
//     FDA grant (persisting under the stable Dev-ID identity) ends all of those prompts.
//   - isPathOnNonLocalVolume() lets the startup restore SKIP statting a Dropbox/NFS cwd at
//     cold boot (no session is active yet), which is what fires the prompt today.
//
// Pure-with-injectable-deps so the logic is unit-testable without a real macOS; thin cached
// wrappers (default exports) read the real `mount` table / filesystem once.

const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');
// The shared registry owns the FDA probe (EPERM is the TCC denial; EACCES does not prove
// one). Requiring it here is what retires this file's own TCC.db probe path.
const { probeFda, FDA_PROBE_PATHS } = require('@memda/shared/macos-permissions');

const FDA_SETTINGS_URL = 'x-apple.systempreferences:com.apple.preference.security?Privacy_AllFiles';

// Filesystem types that are NOT the local boot volume — accessing files on these can trip the
// macOS "network volume" / "removable volume" TCC services.
const NONLOCAL_FS_TYPES = new Set([
  'nfs', 'smbfs', 'afpfs', 'webdav', 'ftp', 'fusefs', 'macfuse', 'osxfuse',
]);

function _isDarwin() {
  return process.platform === 'darwin';
}

// ---- non-local volume classification ------------------------------------------------

// Parse `mount` output into the list of mountpoints whose fs type is non-local.
// A macOS line looks like:
//   OrbStack:/OrbStack on /Users/example/OrbStack (nfs, nodev, nosuid, noatime, mounted by example)
// PURE: takes the raw text, returns mountpoints.
function parseNonLocalMountpoints(mountOutput) {
  const out = [];
  for (const line of String(mountOutput || '').split('\n')) {
    const m = line.match(/ on (.+?) \(([a-z0-9_]+)[,)]/i);
    if (!m) continue;
    const mountpoint = m[1];
    const fstype = (m[2] || '').toLowerCase();
    if (NONLOCAL_FS_TYPES.has(fstype)) out.push(mountpoint);
  }
  return out;
}

// Build the set of path prefixes that count as "non-local" (defer FS touch / FDA-covered).
// PURE given { mountOutput, home }:
//   - ~/Library/CloudStorage/  (Dropbox/iCloud/OneDrive File Provider — the actual Dropbox case)
//   - every non-local mountpoint parsed from `mount` (NFS/SMB/AFP/WebDAV, e.g. ~/OrbStack)
//   - /Volumes/  (external / network / disk-image mounts)
function nonLocalVolumePrefixes({ mountOutput = '', home = os.homedir() } = {}) {
  const prefixes = new Set();
  prefixes.add(path.join(home, 'Library', 'CloudStorage') + path.sep);
  // Legacy Dropbox folder (`~/Dropbox`) — older Dropbox installs and hand-made symlinks
  // (e.g. `~/.codex -> ~/Dropbox/work/codex`) live here rather than under CloudStorage, but
  // macOS still treats it as a File Provider and gates reads behind TCC.
  prefixes.add(path.join(home, 'Dropbox') + path.sep);
  prefixes.add('/Volumes' + path.sep);
  for (const mp of parseNonLocalMountpoints(mountOutput)) {
    if (mp && mp !== '/') prefixes.add(mp.endsWith(path.sep) ? mp : mp + path.sep);
  }
  return [...prefixes];
}

// PURE prefix match — NEVER touches the filesystem (so it cannot itself trigger a TCC prompt).
function pathHasNonLocalPrefix(p, prefixes) {
  if (!p) return false;
  const s = String(p);
  for (const pre of prefixes) {
    if (s === pre.slice(0, -1) || s.startsWith(pre)) return true;
  }
  return false;
}

// ---- cached real-system wrappers ----------------------------------------------------

let _cachedPrefixes = null;
function _defaultPrefixes() {
  if (_cachedPrefixes) return _cachedPrefixes;
  let mountOutput = '';
  if (_isDarwin()) {
    try { mountOutput = execFileSync('/sbin/mount', [], { encoding: 'utf8', timeout: 3000 }); }
    catch { mountOutput = ''; }
  }
  _cachedPrefixes = nonLocalVolumePrefixes({ mountOutput, home: os.homedir() });
  return _cachedPrefixes;
}

// Convenience used by the startup restore guard: is this cwd/worktree on a non-local volume?
function isPathOnNonLocalVolume(p, prefixes = _defaultPrefixes()) {
  return pathHasNonLocalPrefix(p, prefixes);
}

// ---- Full Disk Access detection -----------------------------------------------------

// Files that require Full Disk Access to read. Reading one of these is the canonical SILENT
// FDA probe — a denial returns EPERM with no dialog (unlike a network-volume access).
//
// The list is the SHARED registry's (`FDA_PROBE_PATHS`); the old leading
// `…/com.apple.TCC/TCC.db` entry is deliberately gone — it does not exist on Darwin 27, so it was
// never a usable probe, and an absent probe file must read as "unknown", never as a denial.
function _fdaProbePaths(home = os.homedir()) {
  return FDA_PROBE_PATHS(home);
}

// Returns true (granted), false (denied), or null (undeterminable → caller should NOT nag).
//
// Production delegates to the shared `probeFda`, which owns the EPERM-only denial rule.
// A caller-supplied `probePaths` (tests / a custom host) keeps its own existence rule and is then
// classified by the same rule locally, so both seams agree on what a denial is.
//
// Only EPERM is a TCC denial. EACCES is a plain chmod and must not, on its own, read as
// "denied": that would nag for a Full Disk Access the user cannot fix. A run that sees only EACCES
// (no readable probe, no EPERM) is undeterminable (null).
// DI: accessSync + existsSync + home injectable for tests; defaults probe the real filesystem.
function fullDiskAccessGranted({
  platform = process.platform,
  probePaths,
  accessSync = fs.accessSync,
  existsSync = fs.existsSync,
  home = os.homedir(),
} = {}) {
  if (platform !== 'darwin') return true; // n/a off macOS — never nag
  if (Array.isArray(probePaths)) {
    let sawProbe = false;
    let anyEperm = false;
    for (const p of probePaths) {
      if (!existsSync(p)) continue; // file absent on this machine — not a usable probe
      sawProbe = true;
      try {
        accessSync(p, fs.constants.R_OK);
        return true; // could read an FDA-gated file ⇒ FDA granted
      } catch (e) {
        if (e && e.code === 'EPERM') anyEperm = true; // only EPERM is a TCC denial
        // EACCES/ENOENT/other — not a reliable TCC signal; try the next probe.
      }
    }
    if (!sawProbe) return null; // no probe file on this machine ⇒ undeterminable, do not nag
    return anyEperm ? false : null;
  }
  const { status } = probeFda({ home, accessSync, platform });
  if (status === 'granted') return true;
  if (status === 'denied') return false;
  return null;
}

// ---- authoritative read-access probe ------------------------------------------------

// Does reading this path FAIL with a permission denial (EPERM/EACCES)? Unlike the pure
// prefix heuristics above, this is the GROUND TRUTH: it follows symlinks (so `~/.codex`
// pointing into Dropbox is seen as the real target) and reports the actual OS verdict,
// independent of where the file lives or how the volume is classified. EPERM is the
// signature of a macOS File-Provider / TCC denial (the file is owner-readable yet the
// process lacks Full Disk Access); EACCES is a plain permission denial. ENOENT / no path
// ⇒ null (not a denial — nothing to ask for). DI for tests.
//
// The return value stays the raw `e.code` for backwards compatibility, but only EPERM is a TCC
// denial — callers that gate the "grant Full Disk Access" path MUST test `isFdaDenial(code)` (or
// `=== 'EPERM'`), never merely truthiness, or a plain chmod EACCES would nag for FDA.
function probePathReadDenied(p, {
  platform = process.platform,
  accessSync = fs.accessSync,
  realpathSync = fs.realpathSync,
} = {}) {
  if (!p || platform !== 'darwin') return null;
  let target = String(p);
  try { target = realpathSync(target); } catch { /* broken symlink / unreadable parent — probe as-is */ }
  try {
    accessSync(target, fs.constants.R_OK);
    return null; // readable ⇒ not denied
  } catch (e) {
    if (e && (e.code === 'EPERM' || e.code === 'EACCES')) return e.code;
    return null; // ENOENT/other ⇒ not an access denial we can fix by granting FDA
  }
}

// The ONE predicate for "this read-denial code is a TCC denial worth offering FDA for". EPERM is
// the File-Provider/TCC signature; EACCES is a plain chmod and never justifies an FDA prompt.
function isFdaDenial(code) {
  return code === 'EPERM';
}

// ---- FDA guidance (paths + deep link shown to the user) -----------------------------
//
// macOS keys an FDA grant to the RESPONSIBLE process (the exec launchd started), so the hint
// must name the binary/app that ACTUALLY runs — never a fixed bundle path. `targets` comes from
// packages/shared/macos-fda-target.js `fdaTargetForExec(process.execPath)` (CTM) plus the Memda exec the
// supervisor resolves. The hint wording carries the "other node rows" caveat; open/reveal commands are handled separately.

// PURE: build the user-facing hint from the already-resolved targets.
function fdaGuidance({ targets = [] } = {}) {
  const list = Array.isArray(targets) ? targets : [];
  const named = list.map((t) => t && t.path).filter(Boolean);
  const bundlePath = named.length ? named[0] : '';
  let hint = named.length
    ? `Open System Settings → Privacy & Security → Full Disk Access, click +, press ⌘⇧G, paste ${named.join(' and ')}, and turn it on.`
    : 'Open System Settings → Privacy & Security → Full Disk Access, click +, press ⌘⇧G, and turn it on.';
  // Homebrew's `node` is ad-hoc signed with a versioned Cellar path, so its row can look granted
  // while the running binary never matches. Name that trap only when the target really is `node`.
  const namesNode = list
    .some((t) => t && t.kind === 'binary' && t.displayName === 'node');
  if (namesNode) {
    hint += ' Settings lists it as “node”; other “node” rows (for example Homebrew’s) do not count.';
  }
  // macOS 27.3 lands the deep link on the top-level Privacy & Security pane and removed
  // drag-and-drop, so an app/bundle row needs the explicit "scroll to Full Disk Access, click +,
  // choose Memda in Applications" steps.
  if (list.some((t) => t && t.kind === 'app')) {
    hint += ' If Settings shows Privacy & Security, scroll to Full Disk Access, click +, and choose Memda in Applications (drag-and-drop no longer works).';
  }
  return { targets, bundlePath, settingsUrl: FDA_SETTINGS_URL, hint };
}

// PURE: the argv list for `open`, one entry per command: the settings pane first, then `open -R`
// for every target that EXISTS. A path we could not confirm is never revealed.
function fdaOpenCommands(guidance = {}) {
  const targets = Array.isArray(guidance.targets) ? guidance.targets : [];
  const commands = [[guidance.settingsUrl || FDA_SETTINGS_URL]];
  for (const target of targets) {
    if (target && target.exists === true && target.path) commands.push(['-R', target.path]);
  }
  return commands;
}

module.exports = {
  FDA_SETTINGS_URL,
  NONLOCAL_FS_TYPES,
  parseNonLocalMountpoints,
  nonLocalVolumePrefixes,
  pathHasNonLocalPrefix,
  isPathOnNonLocalVolume,
  probePathReadDenied,
  isFdaDenial,
  fullDiskAccessGranted,
  fdaGuidance,
  fdaOpenCommands,
  _fdaProbePaths,
};
