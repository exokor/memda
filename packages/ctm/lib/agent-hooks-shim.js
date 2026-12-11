// Per-port POSIX sh shim that Codex's `~/.codex/config.toml` names as its hook command.
//
// Why a shim and not the script path: Codex pins hook trust to a sha256 of the exact `command`
// text. A repo move
// that rewrites that text flips the hook to "Modified", Codex skips it, and every hosted Codex TUI
// shows a "Hooks need review" prompt — which the next move repeats. So the config names a path that
// never moves (`<home>/.memda/bin/ctm-hook-<port>`) and CTM rewrites only the shim BODY at each
// primary boot. Codex hashes the command text, which stays byte-identical.
//
// POSIX sh, not node: the failure this fixes is node printing MODULE_NOT_FOUND before any CTM code
// runs, so the `[ -f ]` check has to happen before node is involved.
//
// Exit 0, never 1, when the target is missing: Codex reports any non-zero exit other than 2 as
// "Hook failed" on every tool call (post_tool_use.rs:281), and this hook is a passive bridge
// (bin/codex-workspace-hook.js: "tracking never blocks coding"). Drift is reported by hookStatus and
// one stderr line, never by breaking the TUI.

const fs = require('fs');
const os = require('os');
const path = require('path');
const { WIN32 } = require('@memda/shared/platform/fs-path.js');

const HOOK_BIN_DIR = path.join(path.resolve(__dirname, '..'), 'bin');

/** The Codex bins CTM installs (the writers live in lib/agent-hooks-codex-toml.js). `agent-memory-hook`
 *  is the automatic-memory bridge for Codex's `UserPromptSubmit` event;
 *  `codex-lead-work-hook` is the lead-work deny for Codex's `PreToolUse` event; and
 *  `plugin-hook` is the generic before-edit seam for the same event (only while a configured
 *  plugin declares a contribution). An unlisted target is dropped by the shim's `*)` arm below, which
 *  is why every bin is named here. The retired `repo-scope-hook` is intentionally absent: it is no
 *  longer a write target. */
const SHIM_TARGETS = Object.freeze(['codex-workspace-hook', 'codex-notify', 'agent-memory-hook', 'codex-lead-work-hook', 'plugin-hook']);

/** Absolute shim path for a port. `homeDir` defaults to `os.homedir()`, resolved at CALL time, so a
 *  test that swaps `process.env.HOME` in `before()` resolves under the temp home.
 *
 *  win32 has no `sh` to run the POSIX script, so the shim is a JavaScript file Codex starts
 *  with `node` — hence the `.js` extension. POSIX keeps the extensionless name it has always had. */
function hookShimPath(port, { homeDir = os.homedir(), platform = process.platform } = {}) {
  const name = platform === WIN32 ? `ctm-hook-${port}.js` : `ctm-hook-${port}`;
  return path.join(homeDir, '.memda', 'bin', name);
}

/** POSIX single-quote quoting: every interpolated value goes through this before it lands in the body. */
const sq = (value) => `'${String(value).replace(/'/g, "'\\''")}'`;

/** Escape for a double-quoted shell string (the two diagnostics lines only). */
const dq = (value) => String(value).replace(/[\\"$`]/g, (c) => `\\${c}`);

/** Exact shim body. `binDir` = absolute CTM bin dir; `nodePath` = `process.execPath`. Pure.
 *
 *  `platform` picks the body. POSIX is the `/bin/sh` script above, byte-for-byte as written
 *  since the stable shim; win32 is the JavaScript body, which needs no shell
 *  at all ("No hook path may go through cmd.exe"). */
function renderHookShim({ port, binDir, nodePath, platform = process.platform }) {
  if (platform === WIN32) return renderWindowsShim({ port, binDir });
  const name = `ctm-hook-${dq(port)}`;
  return [
    '#!/bin/sh',
    `# Written by CTM (port ${dq(port)}) at each primary boot. Do not edit; the config.toml hook names`,
    "# this file so a CTM checkout move never changes Codex's trusted hook command.",
    `BIN=${sq(binDir)}`,
    `NODE=${sq(nodePath)}`,
    `case "$1" in ${SHIM_TARGETS.join('|')}) ;; *) echo "${name}: unknown target $1" >&2; exit 0;; esac`,
    'SCRIPT="$BIN/$1.js"; shift',
    `[ -f "$SCRIPT" ] || { echo "${name}: $SCRIPT missing; CTM refreshes this shim at its next boot" >&2; exit 0; }`,
    '[ -x "$NODE" ] || NODE=node',
    'exec "$NODE" "$SCRIPT" "$@"',
    '',
  ].join('\n');
}

/**
 * Shim body (verbatim shape): a JavaScript file the config names through `node`.
 * `binDir` and the target list are `JSON.stringify` output, so a path with a quote or a backslash
 * cannot break the literal. The child is spawned with `stdio: 'inherit'` and `windowsHide: true` —
 * no shell, no console flash — and its exit status is forwarded, with a null status (killed by a
 * signal) mapped to 0 so a Codex hook never reports a spurious failure. Pure.
 */
function renderWindowsShim({ port, binDir }) {
  const name = `ctm-hook-${port}`;
  return [
    "'use strict';",
    `// Written by CTM (port ${port}) at each primary boot. Do not edit.`,
    `const BIN = ${JSON.stringify(binDir)}, TARGETS = ${JSON.stringify(SHIM_TARGETS)};`,
    'const target = process.argv[2];',
    `if (!TARGETS.includes(target)) { process.stderr.write('${name}: unknown target ' + target + '\\n'); process.exit(0); }`,
    "const script = require('node:path').join(BIN, target + '.js');",
    `if (!require('node:fs').existsSync(script)) { process.stderr.write('${name}: ' + script + ' missing; CTM refreshes this shim at its next boot\\n'); process.exit(0); }`,
    "const r = require('node:child_process').spawnSync(process.execPath, [script, ...process.argv.slice(3)], { stdio: 'inherit', windowsHide: true });",
    'process.exit(r.status === null ? 0 : r.status);',
    '',
  ].join('\n');
}

/** Read the shim body, or null when it does not exist. */
function readShimBody(target) {
  try { return fs.readFileSync(target, 'utf8'); }
  catch (e) {
    if (e.code === 'ENOENT') return null; // expected: the shim may not have been written yet
    throw e; // RETHROW: an unreadable shim is not "missing" — never treat it as absent
  }
}

/**
 * Write the shim iff its body differs (atomic tmp+rename, mode 0755, `mkdir -p` the dir).
 * Returns `{ path, changed }`. Throws on I/O failure (RETHROW: `install()` must not write a
 * config.toml that names a shim it could not create).
 */
function ensureHookShim({ port, binDir = HOOK_BIN_DIR, nodePath = process.execPath, homeDir, platform = process.platform } = {}) {
  const target = hookShimPath(port, { homeDir, platform });
  const body = renderHookShim({ port, binDir, nodePath, platform });
  if (readShimBody(target) === body) return { path: target, changed: false };
  const tmpPath = `${target}.tmp-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  try {
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(tmpPath, body, { mode: 0o755 });
    fs.renameSync(tmpPath, target);
  } catch (error) {
    // RETHROW: clean up the orphaned tmp file, then surface the original error.
    try { fs.unlinkSync(tmpPath); } catch { /* expected: tmp file may already be gone */ }
    throw error;
  }
  fs.chmodSync(target, 0o755);
  return { path: target, changed: true };
}

/** `'current' | 'stale' | 'missing'` — compares the on-disk body to `renderHookShim()`. */
function hookShimState({ port, binDir = HOOK_BIN_DIR, nodePath = process.execPath, homeDir, platform = process.platform } = {}) {
  const body = readShimBody(hookShimPath(port, { homeDir, platform }));
  if (body === null) return 'missing';
  return body === renderHookShim({ port, binDir, nodePath, platform }) ? 'current' : 'stale';
}

/** Remove the shim (uninstall). Returns true when a file was removed. */
function removeHookShim({ port, homeDir, platform = process.platform } = {}) {
  try { fs.unlinkSync(hookShimPath(port, { homeDir, platform })); return true; }
  catch (e) {
    if (e.code === 'ENOENT') return false; // expected: the shim was never written, or is already gone
    throw e; // RETHROW: report a shim we could not remove
  }
}

module.exports = { hookShimPath, renderHookShim, renderWindowsShim, ensureHookShim, hookShimState, removeHookShim, SHIM_TARGETS };
