'use strict';

const fs = require('fs');
const path = require('path');
const { homeDir } = require('@memda/shared/platform/fs-path.js');

const AGENT_WORKTREE_RE = /^(.+?)\/\.(claude|memda)\/worktrees\/([^/]+)\/?$/;

function normalizeCwd(value) {
  const raw = String(value || '').trim();
  if (!raw) return '';
  const expanded = raw.replace(/^~(?=\/|$)/, homeDir() || '~');
  return path.normalize(path.isAbsolute(expanded) ? expanded : path.resolve(expanded));
}

// canonicalizeClaudeProjectPath is called once
// PER ROW PER TICK by lib/session-restore.js's samePath (persist-agent-session-id, resume
// preflight) with the same small handful of cwds every time. A realpath answer for a given resolved path cannot change without the
// directory itself being replaced (rare), so a SUCCESSFUL resolve is cached for the process
// lifetime; a MISS (the path doesn't exist yet, or a transient stat error) retries after the
// same 10-minute TTL the other memos here use, so a directory that shows up later is
// still picked up.
const REALPATH_MEMO_TTL_MS = 10 * 60 * 1000;
const _realpathSuccessMemo = new Map(); // resolved path -> real path (process lifetime)
const _realpathMissMemo = new Map(); // resolved path -> missedAt ms (10-minute TTL)

function resetCanonicalizeClaudeProjectPathMemo() {
  _realpathSuccessMemo.clear();
  _realpathMissMemo.clear();
}

function canonicalizeClaudeProjectPath(cwd, opts = {}) {
  const home = opts.homeDir || homeDir();
  const resolved = path.resolve(normalizeCwd(cwd) || home || '.');

  const cachedSuccess = _realpathSuccessMemo.get(resolved);
  if (cachedSuccess !== undefined) return cachedSuccess;
  const missedAt = _realpathMissMemo.get(resolved);
  if (missedAt !== undefined && Date.now() - missedAt < REALPATH_MEMO_TTL_MS) return resolved;

  try {
    // Claude Code records the kernel-resolved cwd in JSONL metadata on macOS
    // (/tmp -> /private/tmp). Use the same path for project-entry prediction;
    // callers still pass the original cwd to the spawned process.
    const real = fs.realpathSync(resolved);
    _realpathSuccessMemo.set(resolved, real);
    return real;
  } catch {
    _realpathMissMemo.set(resolved, Date.now());
    return resolved;
  }
}

// Claude Code's project-dir name cap before it truncates and appends a hash.
const CLAUDE_PROJECT_ENTRY_MAX = 200;

// Byte-for-byte port of Claude Code's project-dir encoder (function `BS` in the
// Claude binary, v2.1.183):
//   BS(e){let t=e.replace(/[^a-zA-Z0-9]/g,"-");if(t.length<=200)return t;
//          return `${t.slice(0,200)}-${Math.abs(hash(e)).toString(36)}`}
//   hash(e){let t=0;for(...)t=(t<<5)-t+e.charCodeAt(n)|0;return t}  // djb2-ish
// Every NON-alphanumeric char (., _, space, @, …) becomes '-'. The earlier
// CTM encoder only handled '/' and a leading-dot segment, so a dot embedded in a
// path segment (e.g. a "first.last" username like jane.doe) survived and CTM
// predicted the wrong project dir — silently blocking resume/restore for anyone
// whose username or any path segment contains a non-alphanumeric. Matching
// Claude exactly is the only correct behavior.
function encodeClaudeProjectSegment(absPath) {
  const dashed = String(absPath).replace(/[^a-zA-Z0-9]/g, '-');
  if (dashed.length <= CLAUDE_PROJECT_ENTRY_MAX) return dashed;
  let hash = 0;
  for (let i = 0; i < absPath.length; i++) {
    hash = (hash << 5) - hash + absPath.charCodeAt(i) | 0;
  }
  return `${dashed.slice(0, CLAUDE_PROJECT_ENTRY_MAX)}-${Math.abs(hash).toString(36)}`;
}

function encodeClaudeProjectEntry(cwd, opts = {}) {
  return encodeClaudeProjectSegment(canonicalizeClaudeProjectPath(cwd, opts));
}

function claudeProjectDirForCwd(cwd, opts = {}) {
  const home = opts.homeDir || homeDir();
  const configDir = opts.claudeConfigDir || path.join(home, '.claude');
  return path.join(configDir, 'projects', encodeClaudeProjectEntry(cwd, opts));
}

// The path
// Claude Code writes a session's transcript to, derived from (cwd, session id) alone -- no fs
// read, no directory scan. A resume preflight that finds an empty agent_sessions.jsonl_path
// uses this to look where the file deterministically is before refusing, then verifies it
// through lib/transcript-source.js (lib/transcript-link.js) rather than trusting the guess.
function deriveClaudeTranscriptPath({ cwd, agentSessionId, homeDir: homeOpt, claudeConfigDir = '' } = {}) {
  // the default home comes from the platform seam (`os.homedir()`), never `process.env.HOME`,
  // which is unset on Windows. An explicit `homeDir` still wins, including ''.
  const home = homeOpt === undefined ? homeDir() : homeOpt;
  const dir = String(cwd || '').trim();
  const id = String(agentSessionId || '').trim();
  if (!dir || !id) throw new TypeError('deriveClaudeTranscriptPath requires cwd and agentSessionId');
  return path.join(claudeProjectDirForCwd(dir, { homeDir: home, claudeConfigDir }), `${id}.jsonl`);
}

// The ONE resolver for the Claude
// Code projects root, so the JSONL watcher and the boot restore-index scan agree with where the
// spawned `claude` child actually writes transcripts. The child honors a non-empty
// CLAUDE_CONFIG_DIR (lib/session-create/provider-launch-context.js: `spawnEnv.CLAUDE_CONFIG_DIR ||
// <HOME>.claude`), and CTM's own transcript-link backfill already passes
// `serverConfig.CLAUDE_CONFIG_DIR` for the same reason (server/parts/57-pid-command.js). Before
// this, the watcher's root was hard-coded `<home>.claude/projects` and ignored CLAUDE_CONFIG_DIR,
// so transcripts landed under `$CLAUDE_CONFIG_DIR/projects` and stayed `no-jsonl-path` until the
// next boot backfill.
//
// Evaluated at CALL time (never a module-load constant) so a caller — or a test — can set the
// env/config before constructing a watcher. `claudeConfigDir` (explicit, or from `env`, default
// process.env) is trimmed; a blank value falls back to `<homeDir>.claude/projects` (the platform
// `os.homedir()` seam, never `process.env.HOME`, which is unset on Windows).
function resolveClaudeProjectsRoot(opts = {}) {
  const raw = opts.claudeConfigDir !== undefined ? opts.claudeConfigDir : (opts.env || process.env).CLAUDE_CONFIG_DIR;
  const configDir = String(raw || '').trim();
  if (configDir) return path.join(configDir, 'projects');
  const home = opts.homeDir === undefined ? homeDir() : opts.homeDir;
  return path.join(home || '', '.claude', 'projects');
}

// decodeClaudeProjectEntry used to duplicate
// session-utils.js's own backtracking search AND add the authoritative-transcript-cwd fallback
// session-utils.js lacked, with no memo at all. The full
// implementation (backtracking search + authoritative() fallback + hiddenFallback() + the
// process-lifetime/10-minute-TTL memo) now lives in lib/decode-project-entry.js as the single
// source of truth; this is a thin re-export so every existing caller/test of this module keeps
// working unchanged.
const { decodeClaudeProjectEntry } = require('./decode-project-entry');

function samePath(a, b) {
  const comparable = (value) => {
    const normalized = normalizeCwd(value);
    if (!normalized) return '';
    return canonicalizeClaudeProjectPath(normalized);
  };
  const left = comparable(a);
  const right = comparable(b);
  return !!left && !!right && left === right;
}

function parseAgentWorktreePath(value) {
  const cwd = normalizeCwd(value);
  if (!cwd) return null;
  const match = cwd.match(AGENT_WORKTREE_RE);
  if (!match) return null;
  return {
    cwd,
    projectRoot: match[1],
    namespace: match[2] === 'memda' ? 'memda' : 'claude',
    worktreeName: match[3],
  };
}

function resolveResumeCwd(cwd, opts = {}) {
  const fsExists = opts.fsExists || fs.existsSync;
  const normalized = normalizeCwd(cwd);
  const parsed = parseAgentWorktreePath(normalized);
  const exists = !!(normalized && fsExists(normalized));

  if (!parsed || exists) {
    return {
      cwd: normalized,
      effectiveCwd: normalized,
      exists,
      isWorktree: !!parsed,
      missingWorktree: false,
      projectRoot: parsed ? parsed.projectRoot : '',
      projectRootExists: parsed ? !!fsExists(parsed.projectRoot) : false,
      namespace: parsed ? parsed.namespace : '',
      worktreeName: parsed ? parsed.worktreeName : '',
    };
  }

  const projectRootExists = !!fsExists(parsed.projectRoot);
  return {
    cwd: normalized,
    effectiveCwd: projectRootExists ? parsed.projectRoot : normalized,
    exists: false,
    isWorktree: true,
    missingWorktree: true,
    projectRoot: parsed.projectRoot,
    projectRootExists,
    namespace: parsed.namespace,
    worktreeName: parsed.worktreeName,
  };
}

function resolveResumeCwdFallback(cwd, opts = {}) {
  const info = resolveResumeCwd(cwd, opts);
  const changed = !!(info.missingWorktree && info.projectRootExists && info.effectiveCwd && info.effectiveCwd !== info.cwd);
  return {
    cwd: changed ? info.effectiveCwd : info.cwd,
    changed,
    info,
  };
}

module.exports = {
  canonicalizeClaudeProjectPath,
  resetCanonicalizeClaudeProjectPathMemo,
  claudeProjectDirForCwd,
  deriveClaudeTranscriptPath,
  resolveClaudeProjectsRoot,
  encodeClaudeProjectEntry,
  encodeClaudeProjectSegment,
  decodeClaudeProjectEntry,
  normalizeCwd,
  parseAgentWorktreePath,
  resolveResumeCwd,
  resolveResumeCwdFallback,
  samePath,
};
