#!/usr/bin/env node
'use strict';

// Provision a STABLE-IDENTITY node for the CTM daemon so macOS TCC grants (e.g. the recurring
// "Coding Task Manager would like to access data from other apps" prompt) persist across restarts.
//
// macOS keys a TCC grant to the requesting binary's code-signing Designated Requirement. A
// notarized or Developer-ID-signed binary has a stable requirement (its grant sticks); the
// self-signed .app bundle node or an ad-hoc PATH node does not, so the daemon re-prompts on every
// restart. End-user installs (npx create-memda / the downloadable app) already run the daemon
// under a notarized node — this gives the source/dev checkout the same stable identity.
//
// Side-effecting provisioner: it may download the notarized Node once and/or Developer-ID-sign the
// bundle node. Prints the absolute path of the stable node on stdout ('' if none) and ALWAYS exits
// 0 (fail-open — the launcher falls back to the pinned node, never worse than before). Run off the
// launchd boot path (from restart-ctm.sh), not inside ctm-launch.sh.

const path = require('path');
const fs = require('fs');
// the seam's home resolver (os.homedir()), never `process.env.HOME` — unset on Windows.
const { homeDir } = require('../packages/shared/platform/fs-path.js');

function readPin(root) {
  try {
    return fs.readFileSync(path.join(root, '.node-version'), 'utf8').trim().replace(/^v/, '');
  } catch {
    return '';
  }
}

// `…/Foo.app/Contents/MacOS/Foo` → `…/Foo.app` (the bundle dir codesign --deep signs).
function bundleAppDir(execPath) {
  return path.resolve(path.dirname(execPath), '..', '..');
}

// Pure resolver — all deps injected so it is unit-testable without macOS / network / codesign.
// Returns the absolute path of a stable-identity node for the CTM daemon, or '' if none could be
// provisioned. As a side effect it Developer-ID-signs BOTH daemon bundles (CTM + Memda) when a
// Developer ID is present, so the Memda daemon and the Memda MCP server also get the
// branded-stable identity (their execs are signed even though we return the CTM exec here).
//   deps.cw        — create-memda module (ctmBundleExec, memdaBundleExec, ensureNotarizedDaemonNode, nodeReportsVersion, NOTARIZED_NODE_VERSION)
//   deps.codesign  — lib/codesign-identity module (developerIdIdentityHash, devIdSignBundle, localCodeSignTeamId)
function resolveStableNode(deps) {
  const { platform, env, pin, cw, codesign, existsSync, log } = deps;
  if (platform !== 'darwin') return '';

  // 1) Prefer a Developer-ID-signed BRANDED bundle when a Developer ID is present. It is the only
  //    identity that is BOTH stable (TCC grants persist across restarts) AND branded (prompts show
  //    "Coding Task Manager" / "Memda", not the anonymous "node"). Sign BOTH daemon bundles so the
  //    CTM daemon, the Memda daemon, and the Memda MCP server share the branded-stable identity.
  //    Each bundle is gated on existing + version-matching the pin (ABI). Return the CTM exec (the
  //    CTM daemon's node); the Memda exec is signed for its own daemon/MCP to adopt.
  if (cw && codesign && codesign.developerIdIdentityHash && codesign.developerIdIdentityHash()) {
    try {
      const ctmExec = cw.ctmBundleExec();
      const memdaExec = cw.memdaBundleExec ? cw.memdaBundleExec() : '';
      const targets = [
        { exec: ctmExec, id: 'com.memda.ctm' },
        { exec: memdaExec, id: 'com.memda.agent' },
      ].filter((t) => t.exec && existsSync(t.exec) && (!pin || cw.nodeReportsVersion(t.exec, pin)));
      let ctmTeam = '';
      for (const t of targets) {
        const r = codesign.devIdSignBundle(bundleAppDir(t.exec), t.id);
        const team = r && r.signed ? codesign.localCodeSignTeamId(t.exec) : '';
        if (team) log(`Developer-ID-signed ${t.id} bundle (Team ${team})`);
        if (t.exec === ctmExec && team) ctmTeam = team;
      }
      if (ctmTeam) return ctmExec;
      // Re-signing did not land a Team Identifier THIS run (e.g. a transient codesign failure), but
      // the CTM bundle may ALREADY be Developer-ID-signed on disk from a prior run — that signature
      // is self-contained and stays valid regardless. Prefer it over the anonymous notarized node so
      // the marker records the BRANDED identity and the daemon keeps matching the user's Full Disk
      // Access grant to "Coding Task Manager.app" (otherwise it runs as "node" → the FDA banner
      // re-prompts every restart). Gated on existing + version-matching the pin (ABI safety).
      if (ctmExec && existsSync(ctmExec) && (!pin || cw.nodeReportsVersion(ctmExec, pin))
          && codesign.localCodeSignTeamId && codesign.localCodeSignTeamId(ctmExec)) {
        log('CTM bundle already Developer-ID-signed on disk → using it (skip notarized fallback)');
        return ctmExec;
      }
    } catch (e) {
      log(`bundle signing failed: ${e && e.message ? e.message : e}`);
    }
  }

  // 2) No Developer ID (or bundle signing failed): fall back to the official Apple-notarized Node
  //    (download-once + verify) — stable but anonymous ("node"). The only stable identity available
  //    on a machine without a Developer ID. Only adopt it when its version equals the repo's
  //    .node-version so the daemon's ABI matches the prebuilt native modules (never a mismatch).
  if (cw && env.MEMDA_NO_NOTARIZED_NODE !== '1' && (!pin || pin === cw.NOTARIZED_NODE_VERSION)) {
    try {
      const notarized = cw.ensureNotarizedDaemonNode({ log });
      if (notarized) return notarized;
    } catch (e) {
      log(`notarized provisioning failed: ${e && e.message ? e.message : e}`);
    }
  }

  return '';
}

module.exports = { resolveStableNode, readPin, bundleAppDir };

if (require.main === module) {
  const root = path.resolve(__dirname, '..');
  const log = (m) => { try { process.stderr.write(`[ensure-stable-node] ${m}\n`); } catch {} };
  let cw = null;
  let codesign = null;
  try { cw = require('../packages/installer/bin/create-memda.js'); } // export: optional (create-memda is not exported; absent: logged, no stable-node install)
  catch (e) { log(`create-memda load failed: ${e && e.message ? e.message : e}`); }
  try { codesign = require('../packages/ctm/lib/codesign-identity.js'); }
  catch (e) { log(`codesign-identity load failed: ${e && e.message ? e.message : e}`); }

  let out = '';
  try {
    out = resolveStableNode({
      platform: process.platform,
      env: process.env,
      pin: readPin(root),
      cw,
      codesign,
      existsSync: fs.existsSync,
      log,
    }) || '';
  } catch (e) {
    log(`error: ${e && e.message ? e.message : e}`);
  }
  // Record the chosen stable daemon node in a marker the launcher reads FIRST (keeps codesign off
  // the launchd boot path). Written only when non-empty; a stale/missing marker is harmless —
  // ctm-launch.sh re-validates the path's version before exec'ing it and falls through otherwise.
  try {
    const home = homeDir();
    const marker = path.join(home, '.memda', '.stable-daemon-node');
    if (out) {
      try { fs.mkdirSync(path.dirname(marker), { recursive: true }); } catch {}
      fs.writeFileSync(marker, `${out}\n`);
    } else {
      try { fs.rmSync(marker, { force: true }); } catch {}
    }
  } catch (e) {
    log(`marker write failed: ${e && e.message ? e.message : e}`);
  }
  process.stdout.write(out ? `${out}\n` : '\n');
  process.exit(0);
}
