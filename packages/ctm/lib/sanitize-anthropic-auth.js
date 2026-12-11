'use strict';

// A worker's
// ANTHROPIC_AUTH_TOKEN/ANTHROPIC_BASE_URL are the ONLY Anthropic auth values this
// function must ever let survive on a `claude` spawn. A token matching this shape
// binds to a single CTM session id and route alias on the proxy side (lib/model-proxy/
// tokens.js) — it is worthless outside that binding, so keeping it here is safe.
const WORKER_TOKEN_RE = /^ctmw_[0-9a-f]{32}$/;
const WORKER_BASE_URL_RE = /^http:\/\/127\.0\.0\.1:\d+\/r\//;

function _isWorkerAuthPair(env) {
  return WORKER_TOKEN_RE.test(String(env.ANTHROPIC_AUTH_TOKEN || ''))
    && WORKER_BASE_URL_RE.test(String(env.ANTHROPIC_BASE_URL || ''));
}

// The launch-supplied env (`msg.env`, the value resolveWorkerLaunchParams/buildWorkerClaudeEnv
// produced) is the ONLY trusted source of a worker credential. A ctmw_ pair or a
// CTM_WORKER_TOKEN that merely arrived through the ambient `process.env` — a dev CTM started
// from inside a worker/lane shell — is an INHERITED credential, not this launch's own route
// resolution: the outer proxy refuses it with `worker_token_binding_mismatch` (403), and it
// must not survive a `claude` spawn as if the launch had minted it. Absent/malformed -> `{}`,
// so a caller that has no launch env simply gets no carve-out.
function _launchEnvOrEmpty(launchEnv) {
  return launchEnv && typeof launchEnv === 'object' ? launchEnv : {};
}

// A ctmw_ + loopback `/r/` pair is trusted only when it is byte-for-byte the pair the launch
// supplied. Equality (not mere shape) is the whole test: the ambient layer can carry a
// correctly-SHAPED pair that this launch never minted, and merge order
// (`{...process.env, ...msg.env}`) means a trusted launch pair always wins the merge — so a
// mismatch means the value came from somewhere else.
function _isLaunchSuppliedWorkerPair(env, launchEnv) {
  return _isWorkerAuthPair(env)
    && launchEnv.ANTHROPIC_AUTH_TOKEN === env.ANTHROPIC_AUTH_TOKEN
    && launchEnv.ANTHROPIC_BASE_URL === env.ANTHROPIC_BASE_URL;
}

// A Codex (or dsh) worker carries no ANTHROPIC_* pair at all —
// detect it the same way, under the same trusted-launch rule, so the cross-cutting strip below
// (VLLM_API_KEY/PORTKEY_API_KEY) applies to both agents, not just Claude.
function _isWorkerSpawn(env, launchEnv) {
  return _isLaunchSuppliedWorkerPair(env, launchEnv)
    || (WORKER_TOKEN_RE.test(String(launchEnv.CTM_WORKER_TOKEN || ''))
      && launchEnv.CTM_WORKER_TOKEN === env.CTM_WORKER_TOKEN);
}

// Worker env grep gate: no key
// matching /(ANTHROPIC|OPENAI|VLLM|PORTKEY)_API_KEY|x-portkey/i may survive in a worker's
// env. ANTHROPIC_API_KEY is handled by the passes below (cmd==='claude'); OPENAI_API_KEY by
// lib/sanitize-openai-auth.js (cmd==='codex'). VLLM_API_KEY/PORTKEY_API_KEY have no other
// owner — a worker never uses either directly (it always goes through the proxy), so they
// are stripped here, unconditionally, whenever the env is recognized as a worker spawn.
function _stripCrossProviderWorkerKeys(env) {
  delete env.VLLM_API_KEY;
  delete env.PORTKEY_API_KEY;
  // OPENAI_API_KEY is sanitize-openai-auth.js's job for cmd==='codex' — but a worker spawn
  // must never carry it regardless of which agent this particular launch is (a Claude
  // worker's env must be just as clean as a Codex worker's), so it is covered here too.
  delete env.OPENAI_API_KEY;
  delete env.OPENAI_BASE_URL;
  for (const key of Object.keys(env)) {
    if (/^x-portkey/i.test(key)) delete env[key];
  }
}

/**
 * Strip env-injected Anthropic auth before spawning a child process.
 *
 * Two passes:
 *   1. Always: when a real ANTHROPIC_API_KEY exists alongside the
 *      placeholder AUTH_TOKEN `sk-ant-api03-unused`, drop the placeholder
 *      and its companion gateway vars. This was the original CTM
 *      behavior — keeps spawned `claude` from emitting "auth conflict"
 *      warnings or routing to a private gateway the user may not have
 *      VPN'd into.
 *   2. When `cmd` is the `claude` CLI: drop ALL env-injected Anthropic
 *      auth so Claude Code falls back to its keychain `/login` state.
 *      CTM's process env often inherits routing tokens from Memda's
 *      OAuth-proxy strategy or shell rc; when those rotate or expire,
 *      Claude Code surfaces the synthetic 401 "Invalid API key · Fix
 *      external API key" because the env-source key took precedence
 *      over the keychain. Letting Claude Code own its own auth is the
 *      correct default — it matches what users see when they run
 *      `claude` from a fresh terminal.
 *
 *      Opt-out: set CTM_KEEP_ANTHROPIC_ENV_FOR_CLAUDE=1 (e.g. for
 *      corporate users running through a custom gateway who DO want
 *      every spawned session to inherit those env vars).
 *
 * `options.launchEnv` is the launch-supplied env (`msg.env`). It is the only source trusted
 * for the worker carve-out below: an inherited ctmw_ pair / CTM_WORKER_TOKEN is stripped
 * exactly like any other env-injected Anthropic auth. Omit it (or pass an env without the
 * pair/token) and no carve-out applies.
 *
 * Mutates `env` in place and returns it for chaining.
 */
function sanitizeAnthropicAuth(env, cmd, options = {}) {
  const launchEnv = _launchEnvOrEmpty(options && options.launchEnv);
  // Carve-out: a worker's ctmw_ token + loopback proxy base URL is kept verbatim,
  // for both passes below — it is never the placeholder/real-key pair pass 1 targets
  // (ANTHROPIC_API_KEY is never set alongside it) and it must survive pass 2's blanket
  // strip for `claude` spawns, which is the whole point of this carve-out. Only a pair the
  // LAUNCH supplied qualifies; a same-shaped pair inherited from the ambient process env is
  // stripped by pass 2 instead (see _isLaunchSuppliedWorkerPair).
  if (_isLaunchSuppliedWorkerPair(env, launchEnv)) {
    // Keep ANTHROPIC_AUTH_TOKEN/ANTHROPIC_BASE_URL (the carve-out) and ANTHROPIC_MODEL/
    // ANTHROPIC_SMALL_FAST_MODEL; still drop an inherited real ANTHROPIC_API_KEY —
    // Claude Code prefers AUTH_TOKEN, but an env-level API_KEY must never ride along.
    delete env.ANTHROPIC_API_KEY;
    delete env.ANTHROPIC_CUSTOM_HEADERS_B64;
    _stripCrossProviderWorkerKeys(env);
    return env;
  }
  if (_isWorkerSpawn(env, launchEnv)) {
    // Codex worker: no ANTHROPIC_* pair to preserve, but still strip every cross-provider key.
    _stripCrossProviderWorkerKeys(env);
    return env;
  }
  if (env.ANTHROPIC_API_KEY && env.ANTHROPIC_AUTH_TOKEN === 'sk-ant-api03-unused') {
    delete env.ANTHROPIC_AUTH_TOKEN;
    delete env.ANTHROPIC_BASE_URL;
    delete env.ANTHROPIC_CUSTOM_HEADERS_B64;
  }
  if (typeof cmd === 'string' &&
      /(^|\/)claude($|\s)/.test(cmd) &&
      !process.env.CTM_KEEP_ANTHROPIC_ENV_FOR_CLAUDE) {
    delete env.ANTHROPIC_API_KEY;
    delete env.ANTHROPIC_AUTH_TOKEN;
    delete env.ANTHROPIC_BASE_URL;
    delete env.ANTHROPIC_CUSTOM_HEADERS_B64;
  }
  return env;
}

module.exports = { sanitizeAnthropicAuth, WORKER_TOKEN_RE, WORKER_BASE_URL_RE };
