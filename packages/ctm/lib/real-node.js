'use strict';

// Resolve the REAL node binary to spawn child processes from.
//
// create-memda (macOS) clones node into self-signed `.app` bundles purely so the top-level
// CTM and Memda daemons show a real icon + name in Activity Monitor. When CTM is launched
// from that bundle, `process.execPath` IS the clone. Spawning CHILDREN from the clone —
// session-host workers, the oauth proxy, the migration supervisor, native-dep checks, the
// Memda MCP stdio server — makes every child a novel, self-signed, un-trust-cached
// executable. macOS's endpoint-security stack (Gatekeeper/syspolicyd/amfid, plus third-party
// EDR like PANW Traps and Santa) must cold-authorize each one through the SYNCHRONOUS,
// serialized EndpointSecurity AUTH_EXEC hook. On a multi-session restart, dozens fire at
// once, saturate that path, and stall process creation system-wide — the machine hangs.
//
// Children need no icon, so spawn them from the real node binary (a single stable cdhash the
// security stack trust-caches), and keep the bundle exec only for the two top-level daemons.
//
// EXCEPTION — a Developer-ID-signed / notarized bundle exec: the stall above is specific to
// SELF-SIGNED bundle clones, which carry no Team Identifier and are never trust-cached, so each
// exec is cold-authorized. A Developer-ID/notarized bundle exec has a stable Team ID and IS
// trust-cached, so it does NOT trigger the storm — and keeping it makes macOS TCC prompts (e.g.
// Screen Recording) attribute to the branded identity ("Memda") instead of the anonymous "node".
// So when the current exec carries a stable Team Identifier we keep it; only the self-signed case
// is de-bundled. (Mirrors packages/agent/lib/real-node.js.)

const fs = require('node:fs');
const path = require('node:path');
const { execFileSync, spawnSync } = require('node:child_process');

let _cached;

function isBundleExec(p) {
  return !!p && p.includes('.app/Contents/MacOS/');
}

// The code-signing Team Identifier of a binary, or '' when unsigned/self-signed. A non-empty
// value ⇒ Developer-ID/notarized ⇒ stable + trust-cached (safe to keep, branded TCC). `codesign
// -dv` writes its report to STDERR and exits 0, so read both streams via spawnSync.
function execTeamId(p) {
  if (process.platform !== 'darwin' || !p) return '';
  try {
    const r = spawnSync('codesign', ['-dv', '--verbose=4', p], { encoding: 'utf8' });
    const text = `${r.stdout || ''}\n${r.stderr || ''}`;
    const m = text.match(/^TeamIdentifier=(.+)$/m);
    const team = m ? m[1].trim() : '';
    return team === 'not set' ? '' : team;
  } catch {
    return '';
  }
}

// `execPath` is overridable for tests; production callers pass nothing and the result for the
// real process.execPath is memoized. `opts.teamIdOf` is injectable so the Team-ID-keep branch is
// unit-testable without a real codesigned binary.
//
// the whole bundle/de-bundle dance is
// macOS-specific (self-signed .app clones and the EndpointSecurity AUTH_EXEC storm). On win32 there
// is no bundle and no codesign, so the pinned runtime the supervisor started — process.execPath —
// is the answer, returned as-is. `opts.platform` is injectable so the win32 branch is reached from
// Linux; POSIX is byte-for-byte unchanged.
function resolveRealNode(execPath, opts = {}) {
  const platform = opts.platform || process.platform;
  const teamIdOf = opts.teamIdOf || execTeamId;
  const explicit = execPath !== undefined;
  const current = explicit ? execPath : process.execPath;
  if (platform === 'win32') return current;
  if (!explicit && _cached) return _cached;
  if (!isBundleExec(current)) {
    if (!explicit) _cached = current;
    return current;
  }
  // Keep a Developer-ID/notarized bundle exec (stable Team ID): trust-cached (no exec storm) AND
  // branded for TCC. Only de-bundle the self-signed case (no Team ID), whose novel cdhash storms.
  if (teamIdOf(current)) {
    if (!explicit) _cached = current;
    return current;
  }

  const candidates = [];
  // 1) Sidecar written by create-memda at bundle-build time — the exact node it cloned.
  try {
    const bundleRoot = path.resolve(path.dirname(current), '..', '..', '..');
    candidates.push(fs.readFileSync(path.join(bundleRoot, 'node-origin'), 'utf8').trim());
  } catch {}
  // 2) Explicit override.
  if (process.env.CTM_REAL_NODE) candidates.push(process.env.CTM_REAL_NODE);
  // 3) Whatever `node` on PATH reports as its own exec.
  try {
    candidates.push(
      execFileSync('node', ['-e', 'process.stdout.write(process.execPath)'], { encoding: 'utf8' }).trim()
    );
  } catch {}
  // 4) Common install locations.
  candidates.push('/opt/homebrew/bin/node', '/usr/local/bin/node', '/usr/bin/node');

  for (const c of candidates) {
    try {
      if (c && !isBundleExec(c) && fs.existsSync(c)) {
        if (!explicit) _cached = c;
        return c;
      }
    } catch {}
  }
  if (!explicit) _cached = current; // last resort: no worse than today
  return current;
}

// Test-only: drop the memoized value so env/execPath changes take effect.
function _resetCacheForTests() {
  _cached = undefined;
}

module.exports = { resolveRealNode, isBundleExec, execTeamId, _resetCacheForTests };
