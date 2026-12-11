'use strict';

const { execFile } = require('node:child_process');

const DEFAULT_TIMEOUT_MS = 5000;
const PERMISSION_TIMEOUT_MS = 30000;

const HOOK_ALIASES = Object.freeze({
  pre_tool: 'pre_tool',
  post_tool: 'post_tool',
  stop: 'stop.continue',
  pre_compact: 'pre_compact',
  session_start: 'session_start',
  user_prompt_submit: 'user_prompt_submit',
  permission: 'permission',
  event: 'event',
});

class HookRegistry {
  constructor({ events = null, now = () => new Date().toISOString() } = {}) {
    this.events = events;
    this.now = now;
    this.handlers = new Map();
  }

  use(hook, handler, options = {}) {
    const name = canonicalHookName(hook);
    if (typeof handler !== 'function') throw new Error('hook handler must be a function');
    const entry = {
      hook: name,
      handler,
      source: options.source || 'runtime',
      priority: Number.isFinite(Number(options.priority)) ? Number(options.priority) : 0,
      timeoutMs: Number(options.timeoutMs || options.timeout_ms || defaultTimeoutForHook(name)),
    };
    const list = this.handlers.get(name) || [];
    list.push(entry);
    list.sort((a, b) => b.priority - a.priority);
    this.handlers.set(name, list);
    return () => this.off(name, handler);
  }

  off(hook, handler) {
    const name = canonicalHookName(hook);
    const list = this.handlers.get(name) || [];
    this.handlers.set(name, list.filter((entry) => entry.handler !== handler));
  }

  has(hook) {
    return (this.handlers.get(canonicalHookName(hook)) || []).length > 0;
  }

  async run(hook, payload = {}) {
    const name = canonicalHookName(hook);
    const list = this.handlers.get(name) || [];
    let verdict = allowVerdict();
    for (const entry of list) {
      this._emit('hook_started', { hook: name, source: entry.source });
      let next;
      try {
        next = normalizeHookVerdict(await withTimeout(
          Promise.resolve(entry.handler({ ...payload, verdict })),
          entry.timeoutMs,
          `${name} hook from ${entry.source}`
        ));
      } catch (err) {
        this._emit('hook_failed', { hook: name, source: entry.source, error: err.message });
        continue;
      }
      this._emit('hook_finished', { hook: name, source: entry.source, decision: next.decision });
      verdict = foldVerdicts(verdict, next);
      if (verdict.decision === 'block' || verdict.decision === 'deny') break;
    }
    return verdict;
  }

  useUserHooks(userHooks) {
    if (!userHooks?.run) return [];
    const disposers = [];
    for (const event of ['pre_tool', 'post_tool', 'stop', 'pre_compact', 'session_start']) {
      if (!userHooks.hasHooks?.(event)) continue;
      disposers.push(this.use(event, async (payload) => {
        const verdict = await userHooks.run(event, payload);
        if (verdict.decision === 'deny') return { decision: event === 'stop' ? 'block' : 'deny', reason: verdict.reason };
        if (verdict.updatedInput) return { decision: 'allow', updatedInput: verdict.updatedInput };
        return { decision: 'allow' };
      }, { source: 'user', priority: 10 }));
    }
    return disposers;
  }

  _emit(type, payload) {
    this.events?.emit?.(`runtime.${type}`, {
      type,
      timestamp: this.now(),
      payload,
      data: payload,
    });
  }
}

function canonicalHookName(name) {
  const raw = String(name || '').trim();
  return HOOK_ALIASES[raw] || raw;
}

function allowVerdict(extra = {}) {
  return { decision: 'allow', reason: '', updatedInput: null, additionalContext: [], ...extra };
}

function normalizeHookVerdict(value) {
  if (!value || typeof value !== 'object') return allowVerdict();
  const decision = value.decision === 'deny' || value.decision === 'block' || value.decision === 'ask'
    ? value.decision
    : 'allow';
  const additionalContext = [];
  if (value.additionalContext) {
    if (Array.isArray(value.additionalContext)) additionalContext.push(...value.additionalContext.map(String));
    else additionalContext.push(String(value.additionalContext));
  }
  return {
    decision,
    reason: String(value.reason || value.message || ''),
    updatedInput: value.updatedInput ?? null,
    additionalContext,
    permission: value.permission || null,
    allowAlways: Boolean(value.allowAlways || value.allow_always),
    metadata: value.metadata || {},
  };
}

function foldVerdicts(left, right) {
  if (!right) return left || allowVerdict();
  if (!left) return right;
  if (right.decision === 'block' || right.decision === 'deny') {
    return { ...right, additionalContext: [...(left.additionalContext || []), ...(right.additionalContext || [])] };
  }
  if (right.decision === 'ask') {
    return { ...left, ...right, additionalContext: [...(left.additionalContext || []), ...(right.additionalContext || [])] };
  }
  return {
    ...left,
    updatedInput: right.updatedInput ?? left.updatedInput ?? null,
    additionalContext: [...(left.additionalContext || []), ...(right.additionalContext || [])],
  };
}

function defaultTimeoutForHook(name) {
  return name === 'permission' ? PERMISSION_TIMEOUT_MS : DEFAULT_TIMEOUT_MS;
}

function withTimeout(promise, ms, label) {
  let timer;
  return Promise.race([
    promise,
    new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error(`${label} timed out after ${ms}ms`)), ms);
    }),
  ]).finally(() => clearTimeout(timer));
}

function shellHookHandler({ command, cwd = process.cwd(), env = process.env, timeoutMs = DEFAULT_TIMEOUT_MS } = {}) {
  return (payload) => new Promise((resolve, reject) => {
    const child = execFile('/bin/sh', ['-c', command], { cwd, env, timeout: timeoutMs }, (err, stdout, stderr) => {
      if (err && err.code === 2) {
        resolve({ decision: 'block', reason: String(stderr || stdout || '').trim() || 'hook blocked' });
        return;
      }
      if (err) {
        reject(new Error(String(stderr || '').trim() || err.message));
        return;
      }
      const text = String(stdout || '').trim();
      if (!text) {
        resolve({ decision: 'allow' });
        return;
      }
      try {
        resolve(JSON.parse(text));
      } catch {
        resolve({ decision: 'allow' });
      }
    });
    try {
      child.stdin.end(JSON.stringify(payload));
    } catch {
      /* expected: stdin.end() throws EPIPE when the hook script exited without reading its
         payload; the execFile callback above still runs and resolves/rejects this promise
         from the hook's exit code, which is what the caller acts on. */
    }
  });
}

module.exports = {
  HookRegistry,
  HOOK_ALIASES,
  canonicalHookName,
  normalizeHookVerdict,
  foldVerdicts,
  shellHookHandler,
  DEFAULT_TIMEOUT_MS,
  PERMISSION_TIMEOUT_MS,
};
