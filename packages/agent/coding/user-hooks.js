'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFile } = require('node:child_process');
const { buildAgentShellEnv } = require('./agent-shell-env');
const { isTrustedProjectRoot } = require('./trusted-repos-client');

/**
 * User-defined lifecycle hooks for the coding agent, loaded from
 * `<projectRoot>/.memda/hooks.json` and `~/.memda/hooks.json`.
 *
 * Config shape (either a bare array or `{ "hooks": [...] }`):
 *   {
 *     "event":      "pre_tool" | "post_tool" | "stop" | "pre_compact" | "session_start",
 *     "matcher":    "run_shell|edit_file",   // optional regex on tool name
 *     "command":    "./scripts/check.sh",    // shell hook: payload JSON on stdin
 *     "js":         "./hooks/check.js",      // OR a JS module exporting async (payload) => verdict
 *     "timeout_ms": 10000,
 *     "failMode":   "open" | "closed"        // hook crash/timeout: continue (default) or deny
 *   }
 *
 * Shell protocol: exit 0 = continue (stdout may be JSON `{updatedInput}` for
 * pre_tool, `{reason}` for context); exit 2 = deny, with the reason on stderr
 * (or stdout). Any other failure follows failMode.
 *
 * `stop` deny means "the agent may not finish yet" — the orchestrator feeds
 * the reason back to the model and continues the loop (bounded).
 *
 * Trust: hooks read from
 * `<projectRoot>/.memda/hooks.json` are CODE chosen by a file inside a cloned repo, so they run only
 * while that project root is trusted — checked at DISPATCH time (UserHooks.run), through
 * `coding/trusted-repos-client.js` (CTM settings keys `repo_trust_enforce` + `trusted_repo_roots`).
 * The user's own `~/.memda/hooks.json` is the explicitly trusted surface and is never gated.
 * Enforcement is off unless `repo_trust_enforce` is literal `true` and the list reads as an array,
 * and while it is off the oracle answers true: a project hook then runs exactly as before, with
 * no refusal and no "not trusted" line. Revocation applies on the next dispatch because nothing is
 * cached across dispatches.
 */

const USER_HOOK_EVENTS = Object.freeze(['pre_tool', 'post_tool', 'stop', 'stop.continue', 'pre_compact', 'session_start', 'user_prompt_submit', 'permission', 'event']);
const DEFAULT_HOOK_TIMEOUT_MS = 10000;
const DENY_EXIT_CODE = 2;
const MAX_HOOK_OUTPUT = 1024 * 1024;

function loadHookConfigs({ projectRoot = '', homeDir = os.homedir() } = {}) {
  const hooks = [];
  // `scope: 'user'` — the owner's own config file, the explicitly trusted surface. `scope:
  // 'project'` — a file inside the repo, gated at dispatch by the project root that HOLDS it.
  const files = [];
  const homeFile = homeDir ? path.join(homeDir, '.memda', 'hooks.json') : '';
  if (homeFile) files.push({ file: homeFile, scope: 'user', projectRoot: '' });
  if (projectRoot) {
    const projectFile = path.resolve(projectRoot, '.memda', 'hooks.json');
    if (projectFile !== homeFile) {
      files.push({ file: projectFile, scope: 'project', projectRoot: path.resolve(projectRoot) });
    }
  }
  for (const { file, scope, projectRoot: configRoot } of files) {
    let raw;
    try {
      raw = fs.readFileSync(file, 'utf8');
    } catch {
      continue; // missing config is the normal case
    }
    try {
      const parsed = JSON.parse(raw);
      const entries = Array.isArray(parsed) ? parsed : Array.isArray(parsed?.hooks) ? parsed.hooks : [];
      for (const entry of entries) {
        if (!entry || typeof entry !== 'object') continue;
        const event = entry.hook || entry.event;
        if (!USER_HOOK_EVENTS.includes(event)) continue;
        if (!entry.command && !entry.js) continue;
        hooks.push({ ...entry, event, source: file, scope, projectRoot: configRoot });
      }
    } catch (err) {
      console.warn(`[user-hooks] Ignoring invalid hooks config ${file}: ${err.message}`);
    }
  }
  return hooks;
}

class UserHooks {
  constructor({ hooks = [], cwd = process.cwd(), env = process.env, logger = console, isTrustedProjectRoot: trustChecker = null } = {}) {
    this.hooks = hooks;
    this.cwd = cwd;
    this.env = env;
    this.logger = logger;
    // Injected for tests; the production default is the CTM-backed oracle, which answers true
    // whenever repo-trust enforcement is off (contract rule 2) and refuses only a listed-less root
    // while it is on.
    this.isTrustedProjectRoot = typeof trustChecker === 'function' ? trustChecker : null;
    this._untrustedRootsLogged = new Set();
  }

  hasHooks(event) {
    return this.hooks.some((hook) => hook.event === event);
  }

  _matching(event, payload = {}) {
    return this.hooks.filter((hook) => {
      if (hook.event !== event) return false;
      if (!hook.matcher) return true;
      if (!payload.tool) return true;
      try {
        return new RegExp(hook.matcher).test(payload.tool);
      } catch {
        return false;
      }
    });
  }

  /**
   * Run all matching hooks sequentially. First deny short-circuits.
   * @returns {Promise<{decision: 'allow'|'deny', reason: string, updatedInput: object|null}>}
   */
  async run(event, payload = {}) {
    const verdict = { decision: 'allow', reason: '', updatedInput: null };
    // ONE dispatch = at most one trust read per distinct project root (the memo), and the next
    // dispatch reads again — so a revocation takes effect on the next hook dispatch (trust rule 5).
    const trustMemo = new Map();
    for (const hook of this._matching(event, payload)) {
      if (!(await this._isHookTrusted(hook, trustMemo))) continue;
      let outcome;
      try {
        outcome = hook.js
          ? await this._runJsHook(hook, { event, ...payload })
          : await this._runShellHook(hook, { event, ...payload });
      } catch (err) {
        if (hook.failMode === 'closed') {
          return { decision: 'deny', reason: `Hook failed (failMode=closed): ${err.message}`, updatedInput: null };
        }
        this.logger?.warn?.(`[user-hooks] ${event} hook from ${hook.source || 'config'} failed open: ${err.message}`);
        continue;
      }
      if (outcome?.decision === 'deny') {
        return { decision: 'deny', reason: outcome.reason || 'denied by user hook', updatedInput: null };
      }
      if (outcome?.updatedInput && typeof outcome.updatedInput === 'object') {
        verdict.updatedInput = outcome.updatedInput;
      }
    }
    return verdict;
  }

  /**
   * A hook whose config file lives in the project (`<project>/.memda/hooks.json`) runs only
   * while that config root's repo root is trusted. Anonymous hooks (built in code, no `source`) and
   * the owner's own `~/.memda/hooks.json` are never gated. The oracle answers true whenever
   * enforcement is off, so that state runs every project hook as before — no refusal, no line.
   * A throwing oracle is a refusal, never an allow.
   */
  async _isHookTrusted(hook, memo) {
    if (hook?.scope !== 'project') return true;
    const projectRoot = hook.projectRoot || (hook.source ? path.dirname(path.dirname(hook.source)) : this.cwd);
    let trusted = false;
    try {
      const checker = this.isTrustedProjectRoot || isTrustedProjectRoot;
      trusted = (await checker(projectRoot, { memo })) === true;
    } catch (err) {
      this.logger?.warn?.(`[user-hooks] trust check failed for ${projectRoot}: ${err.message}; the hook is skipped`);
      return false;
    }
    if (!trusted && !this._untrustedRootsLogged.has(projectRoot)) {
      this._untrustedRootsLogged.add(projectRoot);
      this.logger?.warn?.(`[user-hooks] project hook config at ${projectRoot} is not trusted (repo_trust_enforce + trusted_repo_roots); hooks from it are skipped`);
    }
    return trusted;
  }

  /** Like run() but never denies — for observational events (post_tool). */
  async runObserved(event, payload = {}) {
    try {
      await this.run(event, payload);
    } catch (err) {
      this.logger?.warn?.(`[user-hooks] ${event} hook error ignored: ${err.message}`);
    }
  }

  async _runJsHook(hook, payload) {
    const base = hook.source ? path.dirname(hook.source) : this.cwd;
    const modulePath = path.isAbsolute(hook.js) ? hook.js : path.resolve(base, hook.js);
    const mod = require(modulePath);
    const handler = typeof mod === 'function' ? mod : mod?.handler;
    if (typeof handler !== 'function') throw new Error(`JS hook ${modulePath} does not export a function`);
    const result = await withTimeout(
      Promise.resolve(handler(payload)),
      hook.timeout_ms || DEFAULT_HOOK_TIMEOUT_MS,
      `JS hook ${hook.js}`
    );
    return normalizeVerdict(result);
  }

  _runShellHook(hook, payload) {
    const timeout = hook.timeout_ms || DEFAULT_HOOK_TIMEOUT_MS;
    return new Promise((resolve, reject) => {
      const child = execFile('/bin/sh', ['-c', hook.command], {
        cwd: this.cwd,
        env: buildAgentShellEnv({ ...this.env, MEMDA_HOOK_EVENT: payload.event || hook.event }),
        timeout,
        maxBuffer: MAX_HOOK_OUTPUT,
      }, (err, stdout, stderr) => {
        if (err && err.code === DENY_EXIT_CODE) {
          resolve({
            decision: 'deny',
            reason: String(stderr || stdout || '').trim() || `hook ${hook.command} denied`,
          });
          return;
        }
        if (err) {
          reject(new Error(err.killed ? `hook timed out after ${timeout}ms` : (String(stderr || '').trim() || err.message)));
          return;
        }
        resolve(parseShellOutput(stdout));
      });
      // A hook that exits without draining stdin (e.g. `exit 2` on the first
      // line) closes the pipe while the payload is still in flight. Node
      // surfaces that as an asynchronous 'error' (EPIPE) on child.stdin, not a
      // synchronous throw, and an unhandled stream error is an
      // uncaughtException that takes the whole agent process down. The verdict
      // still arrives through the execFile callback above, so the write error
      // carries no information of its own.
      child.stdin.on('error', () => { /* expected: hook exited before reading stdin; verdict comes from the exit code */ });
      try {
        child.stdin.write(JSON.stringify(payload));
        child.stdin.end();
      } catch { /* expected: stdin already closed; verdict comes from the exit code */ }
    });
  }
}

function parseShellOutput(stdout) {
  const text = String(stdout || '').trim();
  if (!text) return { decision: 'allow' };
  try {
    return normalizeVerdict(JSON.parse(text));
  } catch {
    return { decision: 'allow' };
  }
}

function normalizeVerdict(value) {
  if (!value || typeof value !== 'object') return { decision: 'allow' };
  return {
    decision: value.decision === 'deny' ? 'deny' : 'allow',
    reason: String(value.reason || ''),
    updatedInput: (value.updatedInput && typeof value.updatedInput === 'object') ? value.updatedInput : null,
  };
}

function withTimeout(promise, ms, label) {
  let timer;
  return Promise.race([
    promise,
    new Promise((_, rejectRace) => {
      timer = setTimeout(() => rejectRace(new Error(`${label} timed out after ${ms}ms`)), ms);
    }),
  ]).finally(() => clearTimeout(timer));
}

function createUserHooks({ projectRoot = '', cwd = '', env = process.env, logger = console, isTrustedProjectRoot: trustChecker = null } = {}) {
  if (process.env.MEMDA_USER_HOOKS === '0') return null;
  const hooks = loadHookConfigs({ projectRoot: projectRoot || cwd });
  if (hooks.length === 0) return null;
  // Project-file hooks are gated at dispatch (UserHooks.run) by the trust oracle; the default is the
  // CTM-backed one, so a caller that injects nothing gets the fail-closed production behaviour.
  return new UserHooks({ hooks, cwd: cwd || projectRoot || process.cwd(), env, logger, isTrustedProjectRoot: trustChecker });
}

module.exports = {
  UserHooks,
  createUserHooks,
  loadHookConfigs,
  USER_HOOK_EVENTS,
  DEFAULT_HOOK_TIMEOUT_MS,
};
