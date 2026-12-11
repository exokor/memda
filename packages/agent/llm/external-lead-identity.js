'use strict';

// An unregistered lead -- a Claude Code or Codex session CTM did not start -- is named from the
// facts its harness already hands the MCP server. The proxy computes the id HERE (the stdio proxy
// process is the caller), never the daemon, and only when the CTM-started path resolved nothing
// (A session whose env carries CTM_SESSION_ID or CODEX_THREAD_ID stays byte-identical).
//
// The one shape an external lead id can take. The provider id is deterministic, so a lead
// that restarts on the same provider session (codex resume, the same Claude session) keeps
// ownership of the workers it started.
const EXTERNAL_LEAD_ID_RE = /^ext:(claude|codex):[0-9A-Za-z][0-9A-Za-z-]{7,127}$/;
// The process start-time token travels as `evidence.start_time` so CTM can refuse a pid REUSED between
// this naming and its later verification. The syscall lives in the platform seam
// (packages/shared/platform/proc-info.js), never spelled here; the proxy's caller-context hook is
// synchronous, so this is the seam's one synchronous reader.
const { readProcessStartTimeSync } = require('@memda/shared/platform/proc-info.js');
// The provider-id half of the id, without the `ext:<harness>:` prefix. Validated separately so a
// harness source that answered with a malformed id yields NO identity (never a half-built one).
const PROVIDER_ID_RE = /^[0-9A-Za-z][0-9A-Za-z-]{7,127}$/;

// The only tools that carry an external lead id. Memory, GitHub, landing, program and
// session-ask tools are deliberately excluded -- their own scopes are not lead ids.
const EXTERNAL_LEAD_TOOLS = new Set([
  'memda_delegate_implementation', 'memda_worker_wait', 'memda_resume_worker', 'memda_stop_worker',
]);
// The tools that also carry evidence ({ harness, pid, cwd }). Wait and stop only compare ids.
const EXTERNAL_EVIDENCE_TOOLS = new Set(['memda_delegate_implementation', 'memda_resume_worker']);

function _trim(value) {
  return typeof value === 'string' ? value.trim() : '';
}

// The Codex workspace is the cwd the turn actually ran in. `x-codex-turn-metadata.workspaces`
// is an object keyed by workspace root; exactly one key names the cwd, anything else falls back to the
// process cwd (never a guess).
function _codexWorkspaceCwd(turnMeta, fallbackCwd) {
  const workspaces = turnMeta && turnMeta.workspaces;
  if (workspaces && typeof workspaces === 'object' && !Array.isArray(workspaces)) {
    const keys = Object.keys(workspaces);
    if (keys.length === 1) return keys[0];
  }
  return fallbackCwd;
}

function _identity(harness, providerId, ppid, cwd, startTime) {
  return {
    id: `ext:${harness}:${providerId}`,
    harness,
    evidence: { harness, pid: ppid, cwd, start_time: startTime },
  };
}

// A start-time token is `ticks:<n>` (Linux) or `lstart:<epoch s>` (darwin). Two
// tokens bind only within the same kind; anything else is no proof.
function _token(value) {
  const match = typeof value === 'string' ? /^(ticks|lstart):(\d+)$/.exec(value) : null;
  return match ? { kind: match[1], value: Number(match[2]) } : null;
}

// The lead's start-time token, or null when it cannot be proven. The lead is this proxy's
// PARENT — an ancestor — so it started BEFORE this process; a reused pid started later and is
// refused. An unreadable read, a missing token, or two different token kinds all mean "do not name".
function _leadStartTime(ppid, readStartTime) {
  let lead;
  let self;
  try {
    lead = readStartTime(ppid);
    self = readStartTime(process.pid);
  } catch {
    return null; /* expected: an unreadable process table names nothing, never a half-checked pid */
  }
  const leadToken = _token(lead);
  const selfToken = _token(self);
  if (!leadToken || !selfToken || leadToken.kind !== selfToken.kind) return null;
  return leadToken.value > selfToken.value ? null : lead;
}

/**
 * Pure: env and the message's `params._meta` in, identity out. `env` is read through the
 * passed object (the caller passes `process.env`; tests inject their own), so this module never
 * reads `process.env` directly.
 *
 * @param {{ env?: object, meta?: object|null, ppid?: number, cwd?: string,
 *   readStartTime?: (pid: number) => string|null }} input
 * @returns {{ id: string, harness: 'claude'|'codex', evidence: { harness, pid, cwd, start_time } } | null}
 *   null when env carries CTM_SESSION_ID or CODEX_THREAD_ID (the CTM path), when no source
 *   answers, or when the answering source's provider id fails PROVIDER_ID_RE (fail closed).
 *   Also null when the lead's start-time token cannot be read, or when the pid
 *   started AFTER this proxy process (a reused pid is always newer).
 */
function resolveExternalLead({ env = process.env, meta = null, ppid = process.ppid, cwd = process.cwd(), readStartTime = readProcessStartTimeSync } = {}) {
  const environment = env && typeof env === 'object' ? env : {};
  // A session CTM started keeps today's path byte-identically -- no ext: id, no evidence.
  if (_trim(environment.CTM_SESSION_ID) || _trim(environment.CODEX_THREAD_ID)) return null;
  const metaObj = meta && typeof meta === 'object' && !Array.isArray(meta) ? meta : null;
  const turnMeta = metaObj && metaObj['x-codex-turn-metadata']
    && typeof metaObj['x-codex-turn-metadata'] === 'object'
    && !Array.isArray(metaObj['x-codex-turn-metadata'])
    ? metaObj['x-codex-turn-metadata'] : null;
  // Codex _meta wins over Claude env -- it is per call, and a Codex lead may itself run
  // inside a Claude shell. An answering source whose id is malformed yields NULL (never a
  // fall-through to the other harness, which could name the wrong process).
  const codexThreadId = _trim(turnMeta && turnMeta.thread_id) || _trim(metaObj && metaObj.threadId);
  if (codexThreadId) {
    if (!PROVIDER_ID_RE.test(codexThreadId)) return null;
    // The claim binds to the lead's start time, and the lead must predate this process.
    const startTime = _leadStartTime(ppid, readStartTime);
    if (!startTime) return null;
    return _identity('codex', codexThreadId, ppid, _codexWorkspaceCwd(turnMeta, cwd), startTime);
  }
  // The Claude id is observed (not documented) on CLAUDE_CODE_SESSION_ID, trusted only
  // alongside CLAUDECODE === '1'; the cwd is CLAUDE_PROJECT_DIR, else the process cwd.
  if (_trim(environment.CLAUDECODE) === '1') {
    const sessionId = _trim(environment.CLAUDE_CODE_SESSION_ID);
    if (!sessionId) return null;
    if (!PROVIDER_ID_RE.test(sessionId)) return null;
    const startTime = _leadStartTime(ppid, readStartTime);
    if (!startTime) return null;
    return _identity('claude', sessionId, ppid, _trim(environment.CLAUDE_PROJECT_DIR) || cwd, startTime);
  }
  return null;
}

module.exports = {
  EXTERNAL_LEAD_ID_RE, PROVIDER_ID_RE, EXTERNAL_LEAD_TOOLS, EXTERNAL_EVIDENCE_TOOLS, resolveExternalLead,
};
