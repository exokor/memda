'use strict';

// Resolve the REAL node binary for spawning children / configuring the Memda MCP command.
//
// create-memda (macOS) clones node into self-signed `.app` bundles so the top-level CTM and
// Memda daemons show a real icon + name in Activity Monitor. When Memda runs from that
// bundle, `process.execPath` IS the clone. Writing that clone as the MCP `command` (or
// spawning children from it) makes every agent launch the Memda MCP — and every other
// child — as a novel, self-signed, un-trust-cached executable. macOS's endpoint-security
// stack (Gatekeeper/syspolicyd/amfid, plus EDR like PANW Traps and Santa) cold-authorizes
// each through the synchronous, serialized EndpointSecurity AUTH_EXEC hook; on a
// multi-session restart, dozens fire at once and stall process creation system-wide.
//
// MCP servers need no icon, so point them at the real node binary (one stable, trust-cached
// cdhash) and keep the bundle exec only for the top-level daemon itself.
//
// EXCEPTION — a Developer-ID-signed bundle: the stall above is specific to SELF-SIGNED bundle
// clones, which carry no Team Identifier and are never in the OS trust cache, so each exec is
// cold-authorized. A Developer-ID-signed bundle exec has a stable Team ID and IS trust-cached, so
// it does NOT trigger the storm — and running the MCP under it makes macOS TCC prompts show the
// branded name ("Memda") instead of the anonymous "node". So when the current bundle exec carries
// a stable Team Identifier, we keep it; we only de-bundle the self-signed case.

const fs = require('node:fs');
const path = require('node:path');
const { execFileSync, spawnSync } = require('node:child_process');

let _cached;

function isBundleExec(p) {
  return !!p && p.includes('.app/Contents/MacOS/');
}

// The code-signing Team Identifier of a binary, or '' when unsigned/self-signed. A non-empty
// value ⇒ Developer-ID/notarized ⇒ stable + trust-cached (safe to exec repeatedly, branded TCC).
function execTeamId(p) {
  if (process.platform !== 'darwin' || !p) return '';
  try {
    const out = spawnSync('codesign', ['-dv', '--verbose=4', p], { encoding: 'utf8' });
    const text = `${out.stdout || ''}\n${out.stderr || ''}`; // codesign reports to stderr
    const m = text.match(/^TeamIdentifier=(.+)$/m);
    const team = m ? m[1].trim() : '';
    return team === 'not set' ? '' : team;
  } catch {
    return '';
  }
}

// Pure decision — all IO injected so both branches are unit-testable without macOS / codesign.
//   deps.execPath   — the current process.execPath
//   deps.teamIdOf   — (path) => Team Identifier string ('' if self-signed)
//   deps.existsSync — (path) => boolean
//   deps.readOrigin — () => the `node-origin` path recorded next to the bundle, or ''
//   deps.realNode   — () => `node -e process.execPath` result, or ''
//   deps.env        — process.env (for CTM_REAL_NODE)
function _resolveRealNode(deps) {
  const { execPath, teamIdOf, existsSync, readOrigin, realNode, env } = deps;
  if (!isBundleExec(execPath)) return execPath;
  // A Developer-ID-signed (or notarized) bundle exec is stable + trust-cached + branded — keep it:
  // no exec-storm (it's trust-cached) and TCC prompts show "Memda", not "node". Only de-bundle a
  // SELF-SIGNED bundle (no Team ID), whose novel cdhash would trigger the AUTH_EXEC storm above.
  if (teamIdOf(execPath)) return execPath;

  const candidates = [];
  try { const o = readOrigin(); if (o) candidates.push(o); } catch {}
  if (env && env.CTM_REAL_NODE) candidates.push(env.CTM_REAL_NODE);
  try { const r = realNode(); if (r) candidates.push(r); } catch {}
  candidates.push('/opt/homebrew/bin/node', '/usr/local/bin/node', '/usr/bin/node');

  for (const c of candidates) {
    try {
      if (c && !isBundleExec(c) && existsSync(c)) return c;
    } catch {}
  }
  return execPath;
}

function resolveRealNode() {
  if (_cached) return _cached;
  _cached = _resolveRealNode({
    execPath: process.execPath,
    teamIdOf: execTeamId,
    existsSync: fs.existsSync,
    env: process.env,
    readOrigin: () => {
      const bundleRoot = path.resolve(path.dirname(process.execPath), '..', '..', '..');
      return fs.readFileSync(path.join(bundleRoot, 'node-origin'), 'utf8').trim();
    },
    realNode: () => execFileSync('node', ['-e', 'process.stdout.write(process.execPath)'], { encoding: 'utf8' }).trim(),
  });
  return _cached;
}

function _resetCacheForTests() {
  _cached = undefined;
}

module.exports = { resolveRealNode, isBundleExec, execTeamId, _resolveRealNode, _resetCacheForTests };
