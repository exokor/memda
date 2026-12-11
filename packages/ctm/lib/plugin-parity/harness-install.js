'use strict';

// Harness parity: the INSTALL engine for the pool's expected HARNESS plugins — the marketplace
// plugins a Claude Code or Codex install is configured to load. The CTM plugin-parity reconciler calls
// `installHarness({ host, marketplace, plugin, enabled })` once per MISSING harness entry.
//
// VERBS (copied — never refactored — from `lib/ctm-plugin.js` `syncClaudeUserCtmPlugin` /
// `syncCodexCtmPlugin`; that module's own CTM-plugin behaviour is unchanged):
//   claude  `claude plugin marketplace list --json` → `claude plugin marketplace add <source>` (ONLY
//           when the marketplace is not already known) → `claude plugin install <plugin>@<marketplace>`
//   codex   `codex plugin marketplace list` → `codex plugin marketplace add <source>` (same gate) →
//           `codex plugin add <plugin>@<marketplace>`
//
// SAFETY. The child env is `buildSandboxCliEnv` (the repo's sanctioned sandbox: rebuilt PATH, the
// gh/open shims, credential deletes, no-prompt knobs); stdin is closed; every call carries a timeout.
// This engine only ever runs the four fixed verbs above — it NEVER runs `login`/`auth`, never runs a
// plugin's own skills or scripts, and never uninstalls (that is the reconciler's `strictExtras` job,
// and it does not live here). `run` is injectable so a test drives the whole path with a fake spawn.
//
// LAUNCH PATH. The real spawn goes through CTM's own broker (`lib/process-launch.js` `execFile`), the
// same launcher every other CTM server-side caller uses, NOT `node:child_process` directly: on Linux
// libuv forks the whole multi-GB server for a main-thread child_process launch, which is what the
// broker exists to move off the main thread (bin/main-thread-lint.js's native-launch ratchet). The
// module is required once and its `execFile` reached through the namespace (`processLaunch.execFile`)
// — the shape lib/host-stats.js and lib/chrome-door/status.js use — so the lint reads this file as a
// BROKERED caller, never a new native launch site. The injectable `run` seam is what a unit test
// replaces; the default is the brokered launcher.

const processLaunch = require('../process-launch');

const { buildSandboxCliEnv } = require('@memda/shared/sandbox-cli-env');

const DEFAULT_TIMEOUT_MS = 120000;
const MAX_BUFFER = 1024 * 1024;

// The two hosts this engine knows. `plugin marketplace list` header, dropped when parsing codex rows.
const HOSTS = Object.freeze(['claude', 'codex']);
const MARKETPLACE_HEADER_RE = /^MARKETPLACE\s+ROOT$/i;

/**
 * The real spawn: the brokered `execFile` (lib/process-launch.js), `stdin` closed, normalised to
 * `{ code, stdout, stderr, missing }`. `input: ''` closes the child's stdin on BOTH the brokered and
 * the native-fallback path (the broker always ends stdin; process-launch's native path only ends
 * it when `input` is not null/undefined), so no CLI here can be left waiting on an open pipe.
 */
function _defaultRun(command, args, options) {
  return new Promise((resolve) => {
    let child;
    try {
      child = processLaunch.execFile(command, args, options, (error, stdout, stderr) => {
        if (error && error.code === 'ENOENT') {
          resolve({ code: null, stdout: '', stderr: (error && error.message) || '', missing: true });
          return;
        }
        resolve({
          code: error && typeof error.code === 'number' ? error.code : (error ? 1 : 0),
          stdout: stdout || '',
          stderr: stderr || '',
          missing: false,
        });
      });
    } catch (error) {
      resolve({ code: error && error.code === 'ENOENT' ? null : 1, stdout: '', stderr: (error && error.message) || String(error), missing: Boolean(error && error.code === 'ENOENT') });
      return;
    }
    // Belt-and-braces: a native fallback exposes the child's own stdin; end it so a CLI that reads
    // stdin sees EOF. (The brokered handle has no stdin — the broker already closed it.)
    if (child && child.stdin && typeof child.stdin.end === 'function') child.stdin.end();
  });
}

/** The `plugin marketplace list` names the CLI printed, per host. */
function parseMarketplaceNames(host, stdout) {
  const text = String(stdout || '');
  if (host === 'claude') {
    const raw = text.trim();
    if (raw === '') return [];
    let parsed;
    try {
      parsed = JSON.parse(raw);
    } catch {
      return { error: 'marketplace_list_unparsable' };
    }
    if (!Array.isArray(parsed)) return { error: 'marketplace_list_unparsable' };
    return parsed.map((row) => (row && typeof row.name === 'string' ? row.name.trim() : '')).filter(Boolean);
  }
  const names = [];
  for (const line of text.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || MARKETPLACE_HEADER_RE.test(trimmed)) continue;
    const cols = trimmed.split(/\s{2,}/);
    if (cols.length < 2) continue; // a block header or the "nothing here" sentence
    names.push(cols[0]);
  }
  return names;
}

/** The `marketplace add` / `plugin install` argument vectors, copied from `ctm-plugin.js`. */
function installArgs(host, id) {
  return host === 'claude' ? ['plugin', 'install', id] : ['plugin', 'add', id];
}

/**
 * Build the harness install engine.
 *
 * @param {object} [deps]
 * @param {(command: string, args: string[], options: object) => Promise<{code:number|null, stdout:string,
 *        stderr:string, missing:boolean}>} [deps.run]  the spawn seam (default: the brokered launcher)
 * @param {object} [deps.env]        the base env (default: the process env); sandboxed before use
 * @param {number} [deps.timeoutMs]  per-call deadline (default 120000)
 * @param {string} [deps.cwd]
 */
function createHarnessInstaller(deps = {}) {
  const source = deps && typeof deps === 'object' ? deps : {};
  const run = typeof source.run === 'function' ? source.run : _defaultRun;
  const baseEnv = source.env || process.env;
  const timeoutMs = Number.isFinite(source.timeoutMs) && source.timeoutMs > 0 ? source.timeoutMs : DEFAULT_TIMEOUT_MS;
  const cwd = source.cwd;
  let sandboxEnv = null;
  // Constructed lazily: with an injected `run` (a unit test) the sandbox builder is never invoked.
  // `input: ''` is the empty EOF the launcher writes to the child's stdin (see `_defaultRun`).
  const runOptions = () => {
    if (sandboxEnv === null) sandboxEnv = buildSandboxCliEnv({ baseEnv });
    return { timeout: timeoutMs, maxBuffer: MAX_BUFFER, env: sandboxEnv, cwd, input: '' };
  };

  /** Whether `marketplaceName` is already registered, per `plugin marketplace list`. */
  async function marketplaceKnown(host, marketplaceName) {
    const result = await run(host, ['plugin', 'marketplace', 'list', ...(host === 'claude' ? ['--json'] : [])], runOptions());
    if (result && result.missing) return { ok: false, code: 'cli_missing' };
    if (!result || result.code !== 0) return { ok: false, code: 'marketplace_list_failed' };
    const names = parseMarketplaceNames(host, result.stdout);
    if (names && names.error) return { ok: false, code: names.error };
    return { ok: true, known: names.includes(marketplaceName) };
  }

  /**
   * Install ONE missing harness entry. Returns `{ status: 'installed'|'failed', id, host, actions?,
   * code?, detail? }`; never throws for a CLI failure (the caller records it).
   */
  async function installHarness({ host, marketplace, plugin, enabled } = {}) {
    if (host !== 'claude' && host !== 'codex') {
      return { status: 'failed', code: 'harness_host_unknown', detail: `unknown host ${JSON.stringify(host)}` };
    }
    const name = marketplace && typeof marketplace.name === 'string' ? marketplace.name.trim() : '';
    const source = marketplace && typeof marketplace.source === 'string' ? marketplace.source.trim() : '';
    if (typeof plugin !== 'string' || !plugin.trim() || !name || !source) {
      return { status: 'failed', code: 'harness_entry_invalid', detail: 'plugin and marketplace { name, source } are required' };
    }
    const id = `${plugin.trim()}@${name}`;
    const actions = [];

    const known = await marketplaceKnown(host, name);
    if (!known.ok) return { status: 'failed', id, host, code: known.code, actions };
    if (!known.known) {
      const args = ['plugin', 'marketplace', 'add', source];
      actions.push([host, ...args]);
      const added = await run(host, args, runOptions());
      if (added && added.missing) return { status: 'failed', id, host, code: 'cli_missing', actions };
      if (!added || added.code !== 0) return { status: 'failed', id, host, code: 'marketplace_add_failed', actions };
    }

    const args = installArgs(host, id);
    actions.push([host, ...args]);
    const installed = await run(host, args, runOptions());
    if (installed && installed.missing) return { status: 'failed', id, host, code: 'cli_missing', actions };
    if (!installed || installed.code !== 0) return { status: 'failed', id, host, code: 'plugin_install_failed', actions };
    return { status: 'installed', id, host, actions };
  }

  return { installHarness };
}

module.exports = {
  DEFAULT_TIMEOUT_MS,
  HOSTS,
  createHarnessInstaller,
  parseMarketplaceNames,
  installArgs,
  _defaultRun,
};
