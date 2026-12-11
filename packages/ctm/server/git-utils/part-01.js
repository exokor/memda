// @a4-section server/git-utils/part-01 -- moved verbatim from ../../git-utils.js (V lines 13-1197) by tools/split-section.js. Edit the body
// normally; after any edit run `node tools/split-section.js rebuild <entry>` (see docs/contributing/split-files.md).
module.exports = function a4Section(srv) { // @a4-prelude-begin
'use strict';
const require = srv.$require;
let _gitSafe, _requireGitCwd, attachedGroupOptions, createSemaphore, execFile, killTree, missingGitCwdError,
  normalizeGitRemote, path, resolveReviewCommit, spawn;
srv.$mirrors({
  _gitSafe: (v) => { _gitSafe = v; }, _requireGitCwd: (v) => { _requireGitCwd = v; },
  attachedGroupOptions: (v) => { attachedGroupOptions = v; }, createSemaphore: (v) => { createSemaphore = v; },
  execFile: (v) => { execFile = v; }, killTree: (v) => { killTree = v; },
  missingGitCwdError: (v) => { missingGitCwdError = v; },
  normalizeGitRemote: (v) => { normalizeGitRemote = v; }, path: (v) => { path = v; },
  resolveReviewCommit: (v) => { resolveReviewCommit = v; }, spawn: (v) => { spawn = v; },
});
// @a4-prelude-end

let DEFAULT_GIT_TIMEOUT_MS; srv.$step(() => { (DEFAULT_GIT_TIMEOUT_MS = _positiveInt(process.env.CTM_GIT_TIMEOUT_MS, 15000)); }, 'const');
let DEFAULT_WORKTREE_CREATE_TIMEOUT_MS; srv.$step(() => { (DEFAULT_WORKTREE_CREATE_TIMEOUT_MS = Math.max(
  DEFAULT_GIT_TIMEOUT_MS,
  _positiveInt(process.env.CTM_WORKTREE_CREATE_TIMEOUT_MS, 120000)
)); }, 'const');
let WORKTREE_CLEANUP_TIMEOUT_MS; srv.$step(() => { (WORKTREE_CLEANUP_TIMEOUT_MS = Math.max(
  DEFAULT_GIT_TIMEOUT_MS,
  _positiveInt(process.env.CTM_WORKTREE_CLEANUP_TIMEOUT_MS, 60000)
)); }, 'const');
let WORKTREE_COMMIT_TIMEOUT_MS; srv.$step(() => { (WORKTREE_COMMIT_TIMEOUT_MS = Math.max(
  DEFAULT_GIT_TIMEOUT_MS,
  _positiveInt(process.env.CTM_WORKTREE_COMMIT_TIMEOUT_MS, 60000)
)); }, 'const');
const GIT_FORCE_KILL_DELAY_MS = 2500;
let WORKTREE_GIT_CONCURRENCY; srv.$step(() => { (WORKTREE_GIT_CONCURRENCY = _positiveInt(process.env.CTM_WORKTREE_GIT_CONCURRENCY, 4)); }, 'const');
let _gitProbeSemaphore; srv.$step(() => { (_gitProbeSemaphore = createSemaphore(WORKTREE_GIT_CONCURRENCY)); }, 'const');
const _gitProbeMetrics = { started: 0, completed: 0, peak: 0, inventoryReads: 0 };
const GIT_PROBE_ENV_KEYS = [
  'GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_OBJECT_DIRECTORY',
  'GIT_ALTERNATE_OBJECT_DIRECTORIES', 'GIT_COMMON_DIR', 'GIT_CEILING_DIRECTORIES',
];

function _gitProbeEnv() {
  const env = { ...process.env, GIT_TERMINAL_PROMPT: '0' };
  for (const key of GIT_PROBE_ENV_KEYS) delete env[key];
  return env;
}

async function _withGitProbe(fn) {
  await _gitProbeSemaphore.acquire();
  _gitProbeMetrics.started += 1;
  _gitProbeMetrics.peak = Math.max(_gitProbeMetrics.peak, _gitProbeSemaphore.active);
  try {
    const diagnosticDelayMs = process.env.CTM_TEST_DIAGNOSTICS === '1'
      ? Math.max(0, Number(process.env.CTM_GIT_TEST_SPAWN_DELAY_MS) || 0)
      : 0;
    if (diagnosticDelayMs) await new Promise(resolve => setTimeout(resolve, diagnosticDelayMs));
    return await fn();
  } finally {
    _gitProbeMetrics.completed += 1;
    _gitProbeSemaphore.release();
  }
}

function _resetGitProbeMetrics() {
  _gitProbeMetrics.started = 0;
  _gitProbeMetrics.completed = 0;
  _gitProbeMetrics.peak = _gitProbeSemaphore.active;
  _gitProbeMetrics.inventoryReads = 0;
}

function _getGitProbeMetrics() {
  return {
    activeGitProbes: _gitProbeSemaphore.active,
    pendingGitProbes: _gitProbeSemaphore.pending,
    peakGitProbes: _gitProbeMetrics.peak,
    startedGitProbes: _gitProbeMetrics.started,
    completedGitProbes: _gitProbeMetrics.completed,
    concurrency: _gitProbeSemaphore.limit,
    inventoryReads: _gitProbeMetrics.inventoryReads,
  };
}

// The bounded mapper (with its yield hook) lives in lib/worktree-bounded-map.js.
let mapWorktreesBounded; srv.$step(() => { ({ mapWorktreesBounded } = require('./lib/worktree-bounded-map')); }, 'const');
function _mapWorktreesBounded(items, mapper, options = {}) {
  return mapWorktreesBounded(items, mapper, { ...options, concurrency: _positiveInt(options.concurrency, WORKTREE_GIT_CONCURRENCY) });
}

function _positiveInt(value, fallback) {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : fallback;
}

// 0 = no deadline: _runGitSpawn arms no timer for timeoutMs 0 (an explicit 0 must survive normalisation).
function _zeroOrPositiveInt(value, fallback) {
  return Number(value) === 0 ? 0 : _positiveInt(value, fallback);
}

function _normalizeGitOptions(maxBuffer, options) {
  if (maxBuffer && typeof maxBuffer === 'object') {
    options = options || {};
    return {
      maxBuffer: maxBuffer.maxBuffer || 1024 * 1024 * 5,
      timeoutMs: _zeroOrPositiveInt(maxBuffer.timeoutMs ?? options.timeoutMs, DEFAULT_GIT_TIMEOUT_MS),
      operation: maxBuffer.operation || options.operation || '',
      timeoutCode: maxBuffer.timeoutCode || options.timeoutCode || 'GIT_COMMAND_TIMEOUT',
      cancelCode: maxBuffer.cancelCode || options.cancelCode || 'GIT_COMMAND_CANCELLED',
      allowStdoutOnError: !!(maxBuffer.allowStdoutOnError || options.allowStdoutOnError),
      signal: maxBuffer.signal || options.signal || null,
      onProgress: typeof maxBuffer.onProgress === 'function' ? maxBuffer.onProgress : options.onProgress,
      heartbeatMs: _positiveInt(maxBuffer.heartbeatMs ?? options.heartbeatMs, 1000),
      env: maxBuffer.env || options.env || null,
    };
  }
  options = options || {};
  return {
    maxBuffer: maxBuffer || 1024 * 1024 * 5,
    timeoutMs: _zeroOrPositiveInt(options.timeoutMs, DEFAULT_GIT_TIMEOUT_MS),
    operation: options.operation || '',
    timeoutCode: options.timeoutCode || 'GIT_COMMAND_TIMEOUT',
    cancelCode: options.cancelCode || 'GIT_COMMAND_CANCELLED',
    allowStdoutOnError: !!options.allowStdoutOnError,
    signal: options.signal || null,
    onProgress: typeof options.onProgress === 'function' ? options.onProgress : null,
    heartbeatMs: _positiveInt(options.heartbeatMs, 1000),
    env: options.env || null,
  };
}

function _isExecTimeout(err) {
  if (!err) return false;
  if (err.timedOut === true) return true;
  return err.killed === true
    || err.code === 'ETIMEDOUT'
    || err.signal === 'SIGTERM';
}

function _isExecCancelled(err) {
  if (!err) return false;
  return err.cancelled === true || err.name === 'AbortError';
}

function _gitCommandForMessage(args) {
  return `git ${args.map(String).join(' ')}`;
}

function _wrapGitError(err, args, opts, stdout, stderr) {
  const cancelled = _isExecCancelled(err);
  const timedOut = !cancelled && _isExecTimeout(err);
  const command = _gitCommandForMessage(args);
  const rawMessage = String(stderr || stdout || err?.message || 'git command failed').trim();
  const message = cancelled
    ? `${opts.operation || command} was cancelled`
    : timedOut
    ? `${opts.operation || command} timed out after ${opts.timeoutMs}ms`
    : (rawMessage || `${command} failed`);
  const wrapped = new Error(message);
  wrapped.code = cancelled ? opts.cancelCode : timedOut ? opts.timeoutCode : err?.code;
  wrapped.originalCode = err?.code;
  wrapped.signal = err?.signal;
  wrapped.killed = err?.killed === true;
  wrapped.timedOut = timedOut;
  wrapped.cancelled = cancelled;
  wrapped.timeoutMs = opts.timeoutMs;
  wrapped.gitArgs = args.slice();
  wrapped.gitCommand = command;
  wrapped.stdout = stdout || '';
  wrapped.stderr = stderr || '';
  return wrapped;
}

function _emitGitProgress(onProgress, event) {
  if (typeof onProgress !== 'function') return;
  try {
    onProgress(event);
  } catch (_) {}
}

function _runGitSpawn(cwd, args, maxBuffer, options) {
  try { cwd = _requireGitCwd(cwd); } catch (error) { return Promise.reject(error); }
  const opts = _normalizeGitOptions(maxBuffer, options);
  const command = _gitCommandForMessage(args);
  return _withGitProbe(() => new Promise((resolve, reject) => {
    const startedAt = Date.now();
    let child = null;
    let stdout = '';
    let stderr = '';
    let stdoutBytes = 0;
    let stderrBytes = 0;
    let lastOutput = '';
    let lastOutputAt = startedAt;
    let settled = false;
    let timedOut = false;
    let cancelled = false;
    let bufferOverflow = false;
    let timeoutTimer = null;
    let heartbeatTimer = null;
    let forceKillTimer = null;

    function elapsedMs() {
      return Date.now() - startedAt;
    }

    function progress(extra) {
      _emitGitProgress(opts.onProgress, {
        type: 'heartbeat',
        status: cancelled ? 'cancelling' : 'running',
        operation: opts.operation || command,
        gitCommand: command,
        gitArgs: args.slice(),
        pid: child && child.pid,
        startedAt,
        elapsedMs: elapsedMs(),
        quietMs: Date.now() - lastOutputAt,
        lastOutputAt,
        lastOutput,
        ...(extra || {}),
      });
    }

    function cleanupListeners() {
      if (timeoutTimer) clearTimeout(timeoutTimer);
      if (heartbeatTimer) clearInterval(heartbeatTimer);
      if (forceKillTimer) clearTimeout(forceKillTimer);
      if (opts.signal && abortListener) {
        try { opts.signal.removeEventListener('abort', abortListener); } catch (_) {}
      }
    }

    function finish(err) {
      if (settled) return;
      settled = true;
      cleanupListeners();
      if (err) reject(err);
      else resolve(stdout);
    }

    const seam = { platform: (maxBuffer && typeof maxBuffer === 'object' && maxBuffer.platform) || (options && options.platform) || process.platform, killTree: (maxBuffer && typeof maxBuffer === 'object' && maxBuffer.killTree) || (options && options.killTree) || killTree, spawn: (maxBuffer && typeof maxBuffer === 'object' && maxBuffer.spawn) || (options && options.spawn) || spawn }; // Platform + tree kill + launcher injectable; the group stop below routes through the seam, worktree add's child `git reset --hard` outlived a top-git kill and held the stdio
    function signalGitGroup(signal) { seam.killTree(child.pid, { signal, platform: seam.platform }); }

    function killChild(reason) {
      if (!child || forceKillTimer) return; // signalling an exited group is a harmless ESRCH
      progress({
        type: reason || 'kill',
        status: cancelled ? 'cancelling' : timedOut ? 'timeout' : 'running',
        message: cancelled ? 'Cancel requested; stopping git checkout.' : timedOut ? 'Checkout exceeded the safety timeout; stopping git.' : 'Stopping git.',
      });
      signalGitGroup('SIGTERM');
      forceKillTimer = setTimeout(() => {
        if (!settled) signalGitGroup('SIGKILL'); // not settled: the group still holds git's stdio
      }, GIT_FORCE_KILL_DELAY_MS);
    }

    const abortListener = () => {
      cancelled = true;
      killChild('cancel');
    };

    if (opts.signal && opts.signal.aborted) {
      const err = _wrapGitError({ cancelled: true }, args, opts, stdout, stderr);
      return finish(err);
    }

    try {
      child = seam.spawn('git', args, { cwd, env: opts.env || process.env, stdio: ['ignore', 'pipe', 'pipe'], ...attachedGroupOptions({ platform: seam.platform }) });
    } catch (err) {
      return finish(_wrapGitError(err, args, opts, stdout, stderr));
    }

    if (opts.signal) {
      try { opts.signal.addEventListener('abort', abortListener, { once: true }); } catch (_) {}
    }

    progress({ type: 'start', message: `Started ${opts.operation || command}` });

    function append(stream, chunk) {
      if (settled) return;
      const text = Buffer.isBuffer(chunk) ? chunk.toString('utf8') : String(chunk || '');
      const bytes = Buffer.byteLength(text);
      if (stream === 'stdout') {
        stdout += text;
        stdoutBytes += bytes;
      } else {
        stderr += text;
        stderrBytes += bytes;
      }
      const trimmed = text.trim();
      if (trimmed) lastOutput = trimmed.split(/\r?\n/).slice(-1)[0].slice(0, 1000);
      lastOutputAt = Date.now();
      progress({ type: stream, stream, text: trimmed.slice(0, 2000), lastOutput });
      if (stdoutBytes + stderrBytes > opts.maxBuffer) {
        bufferOverflow = true;
        killChild('maxBuffer');
      }
    }

    child.stdout.on('data', chunk => append('stdout', chunk));
    child.stderr.on('data', chunk => append('stderr', chunk));
    child.on('error', err => finish(_wrapGitError(err, args, opts, stdout, stderr)));
    child.on('close', (code, signal) => {
      if (bufferOverflow) {
        const err = new Error(`${opts.operation || command} exceeded output buffer`);
        err.code = 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER';
        err.signal = signal;
        finish(_wrapGitError(err, args, opts, stdout, stderr));
        return;
      }
      if (cancelled) {
        const err = _wrapGitError({ cancelled: true, signal, killed: true }, args, opts, stdout, stderr);
        finish(err);
        return;
      }
      if (timedOut) {
        const err = _wrapGitError({ timedOut: true, signal, killed: true }, args, opts, stdout, stderr);
        finish(err);
        return;
      }
      if (code !== 0) {
        const err = new Error(stderr || stdout || `${command} exited with code ${code}`);
        err.code = code;
        err.signal = signal;
        finish(_wrapGitError(err, args, opts, stdout, stderr));
        return;
      }
      progress({ type: 'complete', status: 'succeeded', message: `${opts.operation || command} completed` });
      finish();
    });

    if (opts.timeoutMs > 0) {
      timeoutTimer = setTimeout(() => {
        timedOut = true;
        killChild('timeout');
      }, opts.timeoutMs);
    }
    if (opts.heartbeatMs > 0) {
      heartbeatTimer = setInterval(() => {
        if (!settled) progress({ type: 'heartbeat' });
      }, opts.heartbeatMs);
      if (heartbeatTimer.unref) heartbeatTimer.unref();
    }
  }));
}

function _runGit(cwd, args, maxBuffer, options) {
  try { cwd = _requireGitCwd(cwd); } catch (error) { return Promise.reject(error); }
  const opts = _normalizeGitOptions(maxBuffer, options);
  return _withGitProbe(async () => {
    const missingCwd = await missingGitCwdError(cwd, args);
    if (missingCwd) throw _wrapGitError(missingCwd, args, opts, '', '');
    return new Promise((resolve, reject) => {
      execFile('git', args, { cwd, env: opts.env || process.env, maxBuffer: opts.maxBuffer, timeout: opts.timeoutMs }, (err, stdout, stderr) => {
        if (!err) return resolve(stdout);
        const wrapped = _wrapGitError(err, args, opts, stdout, stderr);
        if (opts.allowStdoutOnError && stdout && !wrapped.timedOut) return resolve(stdout);
        reject(wrapped);
      });
    });
  });
}

function _worktreeNamespace(options) {
  const raw = typeof options === 'string'
    ? options
    : (options && (options.namespace || options.agentType || options.owner)) || '';
  const normalized = String(raw || '').toLowerCase();
  return normalized === 'memda' || normalized === 'memda' ? 'memda' : 'claude';
}

function _worktreeParentDir(cwd, options) {
  const namespace = _worktreeNamespace(options);
  return path.join(cwd, namespace === 'memda' ? '.memda' : '.claude', 'worktrees');
}

// Run a git command in a given project directory
function git(cwd, args, maxBuffer = 1024 * 1024 * 5, options) {
  return _runGit(cwd, args, maxBuffer, { ...(options || {}), allowStdoutOnError: true });
}

function gitStrict(cwd, args, maxBuffer = 1024 * 1024 * 5, options) {
  return _runGit(cwd, args, maxBuffer, options);
}

function gitExitCode(cwd, args, maxBuffer = 1024 * 1024 * 5) {
  try { cwd = _requireGitCwd(cwd); } catch { return Promise.resolve(1); }
  return _withGitProbe(() => new Promise((resolve) => {
    const opts = _normalizeGitOptions(maxBuffer, {});
    execFile('git', args, { cwd, maxBuffer: opts.maxBuffer, timeout: opts.timeoutMs }, (err) => {
      resolve(err ? (_isExecTimeout(err) ? 124 : Number(err.code || 1)) : 0);
    });
  }));
}

// Get list of recent commits for base-ref picker
async function getCommits(cwd, count = 30) {
  const out = await git(cwd, ['log', '--oneline', '--no-decorate', `-${count}`]);
  return out.trim().split('\n').filter(Boolean).map(line => {
    const i = line.indexOf(' ');
    return { sha: line.slice(0, i), message: line.slice(i + 1) };
  });
}

// Get rich commit log for display (author, date, message body, parent)
async function getCommitLog(cwd, count = 20) {
  const FSEP = '<<|>>';  // field separator
  const RSEP = '<<||>>';  // record separator
  const FMT = [
    '%H', '%h', '%an', '%ae', '%ai',
    '%cn', '%ce', '%ci', '%P', '%D', '%s',
  ].join(FSEP) + RSEP;
  // Get structured fields + body separately (body can contain any chars)
  const out = await git(cwd, ['log', `--format=${FMT}`, `-${count}`]);
  // Get bodies via a second pass with %b delimited
  const bodyOut = await git(cwd, ['log', `--format=%b${RSEP}`, `-${count}`]);
  const bodies = bodyOut.split(RSEP).map(b => b.trim());
  const commits = [];
  const records = out.split(RSEP);
  for (let i = 0; i < records.length; i++) {
    const fields = records[i].trim().split(FSEP);
    if (fields.length < 11) continue;
    commits.push({
      sha: fields[0],
      shortSha: fields[1],
      author: fields[2],
      authorEmail: fields[3],
      authorDate: fields[4],
      committer: fields[5],
      committerEmail: fields[6],
      committerDate: fields[7],
      parents: fields[8] ? fields[8].split(' ').filter(Boolean) : [],
      refs: fields[9] || '',
      subject: fields[10],
      body: bodies[i] || '',
    });
  }
  return commits;
}

// Get current branch name
async function getBranch(cwd) {
  const out = await git(cwd, ['rev-parse', '--abbrev-ref', 'HEAD']);
  return out.trim();
}
let statusPorcelainV2, parseStatusPorcelainV2; srv.$step(() => { ({ statusPorcelainV2, parseStatusPorcelainV2 } = require('./lib/git-status-v2')(git)); }, 'const'); // git-utils.js is at its size ceiling
function parseNumstat(out) {
  const files = [];
  for (const line of out.trim().split('\n')) {
    const m = line.match(/^(\d+|-)\t(\d+|-)\t(.+)$/);
    if (m) {
      files.push({
        additions: m[1] === '-' ? 0 : parseInt(m[1]),
        deletions: m[2] === '-' ? 0 : parseInt(m[2]),
        path: m[3],
      });
    }
  }
  return files;
}

// Get diff stat (file list with additions/deletions) - lightweight for badge polling.
// `baseRef`: '' (working tree vs HEAD), the internal '--staged', or a caller-supplied
// ref that review-base-ref.js validates and resolves to a commit id before git sees it.
async function getDiffStat(cwd, baseRef) {
  let args;
  if (!baseRef || baseRef === '--staged') {
    args = ['diff', '--relative', '--stat', '--numstat', ...(baseRef ? ['--staged'] : [])];
  } else if (/^[0-9a-f]{7,40}$/.test(baseRef)) {
    const sha = await resolveReviewCommit(_gitSafe, cwd, baseRef);
    try { return parseNumstat(await git(cwd, ['diff', '--stat', '--numstat', '--end-of-options', `${sha}^`, sha])); }
    catch { return parseNumstat(await git(cwd, ['diff-tree', '--stat', '--numstat', '--root', '--end-of-options', sha])); } // root commit
  } else {
    args = ['diff', '--relative', '--stat', '--numstat', '--end-of-options', await resolveReviewCommit(_gitSafe, cwd, baseRef)];
  }
  const out = await git(cwd, args);
  return parseNumstat(out);
}

// Get full unified diff - the source of truth for review
async function getFullDiff(cwd, baseRef) {
  let args;
  if (!baseRef || baseRef === '--staged') {
    // No base: working tree vs HEAD (or the index vs HEAD for '--staged')
    args = ['diff', '--relative', ...(baseRef ? ['--staged'] : []), '-U5'];
  } else if (/^[0-9a-f]{7,40}$/.test(baseRef)) {
    // Commit SHA: show what that commit introduced (parent..commit)
    // No --relative here: show all files the commit touched regardless of cwd
    const sha = await resolveReviewCommit(_gitSafe, cwd, baseRef);
    try { return parseDiff(await git(cwd, ['diff', '-U5', '--end-of-options', `${sha}^`, sha])); }
    catch { return parseDiff(await git(cwd, ['diff-tree', '-p', '-U5', '--root', '--end-of-options', sha])); } // root commit: diff-tree shows all changes
  } else {
    // Branch name or other ref: working tree vs ref (validated and resolved first)
    args = ['diff', '--relative', '-U5', '--end-of-options', await resolveReviewCommit(_gitSafe, cwd, baseRef)];
  }
  const raw = await git(cwd, args);
  return parseDiff(raw);
}

// Get diff for staged files only
async function getStagedDiff(cwd) {
  const raw = await git(cwd, ['diff', '--relative', '--staged', '-U5']);
  return parseDiff(raw);
}

// Run a git command feeding `input` on stdin (the shared runner ignores stdin).
// Used for `cat-file --batch-check`, which reads object names line-by-line.
function _gitWithInput(cwd, args, input, timeoutMs = DEFAULT_GIT_TIMEOUT_MS) {
  try { cwd = _requireGitCwd(cwd); } catch (error) { return Promise.reject(error); }
  return new Promise((resolve, reject) => {
    let child;
    try {
      child = spawn('git', args, { cwd, stdio: ['pipe', 'pipe', 'pipe'] });
    } catch (e) { return reject(e); }
    let stdout = '';
    let stderr = '';
    const timer = setTimeout(() => { try { child.kill('SIGKILL'); } catch (_) {} }, timeoutMs);
    child.stdout.on('data', (c) => { stdout += c; });
    child.stderr.on('data', (c) => { stderr += c; });
    child.on('error', (e) => { clearTimeout(timer); reject(e); });
    child.on('close', (code) => {
      clearTimeout(timer);
      if (code === 0) resolve(stdout);
      else reject(new Error(stderr.trim() || `git ${args.join(' ')} exited ${code}`));
    });
    try { child.stdin.write(input); child.stdin.end(); } catch (_) {}
  });
}

// Verify which of `shas` are real commit objects reachable in the repo at `cwd`.
// Returns a map keyed by the ORIGINAL input sha → { full, short, subject } for the
// verified commits only; non-commits (blobs/trees/unknown/ambiguous) are omitted.
// One `cat-file --batch-check` pass tolerates mixed valid/invalid in a single call;
// one `git log` pass fetches short + subject labels. Safe across worktrees because
// linked worktrees share the repo's object store.
async function verifyCommits(cwd, shas) {
  if (!cwd || !Array.isArray(shas) || shas.length === 0) return {};
  const seen = new Set();
  const candidates = [];
  for (const raw of shas) {
    const s = String(raw || '').trim().toLowerCase();
    if (!/^[0-9a-f]{4,40}$/.test(s) || seen.has(s)) continue;
    seen.add(s);
    candidates.push(s);
    if (candidates.length >= 50) break;
  }
  if (!candidates.length) return {};

  // Deref each candidate to a commit; non-commits / unknowns come back "missing".
  const input = candidates.map((s) => `${s}^{commit}`).join('\n') + '\n';
  let out;
  try {
    out = await _gitWithInput(cwd, ['cat-file', '--batch-check'], input);
  } catch {
    return {};
  }
  const lines = out.split('\n');
  const valid = []; // { sha: <input>, full: <resolved full sha> }
  for (let i = 0; i < candidates.length; i++) {
    const parts = String(lines[i] || '').trim().split(/\s+/);
    if (parts.length >= 2 && parts[1] === 'commit' && /^[0-9a-f]{40}$/.test(parts[0])) {
      valid.push({ sha: candidates[i], full: parts[0] });
    }
  }
  if (!valid.length) return {};

  // One pass for short + subject; key by %H so arg order is irrelevant.
  const labels = new Map(); // full -> { short, subject }
  try {
    const NUL = String.fromCharCode(0);
    const log = await git(cwd, ['log', '--no-walk=unsorted', '--format=%H%x00%h%x00%s', ...valid.map((v) => v.full)]);
    for (const line of log.split('\n')) {
      if (!line) continue;
      const [full, short, ...rest] = line.split(NUL);
      if (full) labels.set(full, { short: short || full.slice(0, 8), subject: rest.join(NUL) || '' });
    }
  } catch {}

  const result = {};
  for (const v of valid) {
    const lbl = labels.get(v.full) || { short: v.full.slice(0, 8), subject: '' };
    result[v.sha] = { full: v.full, short: lbl.short, subject: lbl.subject };
  }
  return result;
}

// --- Stable per-repo git fact cache --------------------------------------
// resolveMainBranch / getDefaultReviewBase / getDefaultDiffStat each spawn
// 3-7 git subprocesses. A CPU profile showed most of the synchronous
// spawn() fork/exec prefix cost on the main loop coming from these — fanned
// out by the Review tab/chooser polling these on demand AND the 30s
// file-change sweep calling getDefaultDiffStat per project. The underlying
// facts (main branch, merge-base, diff stat) are stable for seconds, so a
// short per-cwd TTL cache collapses the fan-out. The IN-FLIGHT promise is
// cached (not just the resolved value) so a burst of concurrent callers for
// the same repo shares ONE git invocation. Disable with CTM_GIT_CACHE=0.
let _GIT_CACHE_ENABLED; srv.$step(() => { (_GIT_CACHE_ENABLED = process.env.CTM_GIT_CACHE !== '0'); }, 'const');
function _ttlPromiseCache(ttlMs) {
  const m = new Map(); // key -> { at, p }
  const get = (key, producer) => {
    if (!_GIT_CACHE_ENABLED || ttlMs <= 0) return Promise.resolve().then(producer);
    const now = Date.now();
    const e = m.get(key);
    if (e && (now - e.at) < ttlMs) return e.p;
    const p = Promise.resolve().then(producer);
    m.set(key, { at: now, p });
    // Drop the entry if the producer rejects so the next call retries instead
    // of pinning a failed result for the whole TTL window.
    p.catch(() => { const cur = m.get(key); if (cur && cur.p === p) m.delete(key); });
    return p;
  };
  get.clear = () => m.clear();
  return get;
}
let _MAIN_BRANCH_TTL_MS; srv.$step(() => { (_MAIN_BRANCH_TTL_MS = Math.max(0, Number(process.env.CTM_GIT_MAIN_BRANCH_TTL_MS) || 60000)); }, 'const');
let _REVIEW_BASE_TTL_MS; srv.$step(() => { (_REVIEW_BASE_TTL_MS = Math.max(0, Number(process.env.CTM_GIT_REVIEW_BASE_TTL_MS) || 5000)); }, 'const');
let _DIFF_STAT_TTL_MS; srv.$step(() => { (_DIFF_STAT_TTL_MS = Math.max(0, Number(process.env.CTM_GIT_DIFF_STAT_TTL_MS) || 3000)); }, 'const');
let _mainBranchCache; srv.$step(() => { (_mainBranchCache = _ttlPromiseCache(_MAIN_BRANCH_TTL_MS)); }, 'const');
let _reviewBaseCache; srv.$step(() => { (_reviewBaseCache = _ttlPromiseCache(_REVIEW_BASE_TTL_MS)); }, 'const');
let _diffStatCache; srv.$step(() => { (_diffStatCache = _ttlPromiseCache(_DIFF_STAT_TTL_MS)); }, 'const');
// Drop cached facts (all repos) after an operation that changes branch/HEAD/
// working tree so the next read reflects it immediately.
function _invalidateGitFactCache() {
  _mainBranchCache.clear(); _reviewBaseCache.clear(); _diffStatCache.clear();
}

// Resolve the repo's main branch: origin/HEAD target, else local main, else master.
async function resolveMainBranch(cwd) {
  return _mainBranchCache(cwd || '', () => _resolveMainBranchUncached(cwd));
}

// The box-side `gitRemoteKey` for /api/projects rows.
//
// The SAME cached-promise pattern as resolveMainBranch above — async (never a sync spawn on the
// main thread), one `git remote get-url origin` per checkout per TTL, and a rejection drops the
// cache entry instead of pinning an empty key for the whole window. Everything about WHICH string
// is the key lives in packages/shared/git-remote-key.js (one implementation, both ends); this is only the
// git read. A non-repo / no-origin / detached cwd resolves to '' — the caller emits the field
// with an empty value rather than omitting it, so a client can tell "asked and there is no remote"
// from "this instance is too old to answer".
const _GIT_REMOTE_KEY_TTL_MS = 30000; // fixed on purpose: no new env var
let _remoteKeyCache; srv.$step(() => { (_remoteKeyCache = _ttlPromiseCache(_GIT_REMOTE_KEY_TTL_MS)); }, 'const');

async function gitRemoteKey(cwd) {
  const repoPath = String(cwd || '');
  if (!repoPath) return '';
  return _remoteKeyCache(repoPath, async () => {
    const url = await _gitSafe(repoPath, ['remote', 'get-url', 'origin']);
    return normalizeGitRemote(url);
  });
}

/**
 * Attach `gitRemoteKey` to every project row (in place, returning the same array).
 *
 * Bounded concurrency: a projects list is normally < 100 rows and each miss costs one `git`
 * process, but a shared box can hold hundreds — the pool keeps the fan-out flat instead of
 * spawning one git per row at once.
 */
async function attachGitRemoteKeys(projects) {
  const rows = Array.isArray(projects) ? projects : [];
  const concurrency = 8;
  for (let i = 0; i < rows.length; i += concurrency) {
    await Promise.all(rows.slice(i, i + concurrency).map(async (row) => {
      if (!row || typeof row !== 'object') return;
      row.gitRemoteKey = await gitRemoteKey(row.path);
    }));
  }
  return rows;
}
async function _resolveMainBranchUncached(cwd) {
  const originHead = await _gitSafe(cwd, ['symbolic-ref', '--quiet', '--short', 'refs/remotes/origin/HEAD']);
  if (originHead) {
    const b = originHead.replace(/^origin\//, '').trim();
    if (b) return b;
  }
  for (const cand of ['main', 'master']) {
    if (await _gitSafe(cwd, ['rev-parse', '--verify', '--quiet', cand])) return cand;
  }
  return 'main';
}

// Decide the default review base for a project (the PR-style "all branch work" model):
//   - on a branch ahead of / diverged from main → diff working tree vs merge-base(main, HEAD)
//   - on main / detached / no main → all uncommitted work (vs HEAD)
// Returns { kind:'vs-main'|'uncommitted', sentinel, ref, mainBranch, mergeBase }.
// `sentinel` is the value the client puts in crState.baseRef; `ref` is the concrete git ref.
async function getDefaultReviewBase(cwd) {
  return _reviewBaseCache(cwd || '', () => _getDefaultReviewBaseUncached(cwd));
}
async function _getDefaultReviewBaseUncached(cwd) {
  const mainBranch = await resolveMainBranch(cwd);
  const head = await _gitSafe(cwd, ['rev-parse', 'HEAD']);
  const mainSha = await _gitSafe(cwd, ['rev-parse', '--verify', '--quiet', mainBranch]);
  if (head && mainSha && head !== mainSha) {
    const mergeBase = await _gitSafe(cwd, ['merge-base', mainBranch, 'HEAD']);
    if (mergeBase && mergeBase !== head) {
      return { kind: 'vs-main', sentinel: '--vs-main', ref: mergeBase, mainBranch, mergeBase };
    }
  }
  return { kind: 'uncommitted', sentinel: '--uncommitted', ref: 'HEAD', mainBranch, mergeBase: null };
}

// Working tree vs an arbitrary ref (merge-base SHA or HEAD) — includes committed +
// staged + unstaged relative to that ref. Distinct from getFullDiff's commit mode,
// which shows a single commit's parent..commit diff.
async function getDiffVsRef(cwd, ref) {
  const raw = await git(cwd, ['diff', '--relative', '-U5', '--end-of-options', await resolveReviewCommit(_gitSafe, cwd, ref)]);
  return parseDiff(raw);
}
async function getDiffStatVsRef(cwd, ref) {
  const out = await git(cwd, ['diff', '--relative', '--stat', '--numstat', '--end-of-options', await resolveReviewCommit(_gitSafe, cwd, ref)]);
  return parseNumstat(out);
}

// Diff-stat for the default review base (used so the chooser badge matches what opens).
async function getDefaultDiffStat(cwd) {
  return _diffStatCache(cwd || '', () => _getDefaultDiffStatUncached(cwd));
}
async function _getDefaultDiffStatUncached(cwd) {
  const base = await getDefaultReviewBase(cwd);
  const files = await getDiffStatVsRef(cwd, base.ref);
  return { base, files };
}

// Read a file's full contents for the "new" side of a diff, so the UI can expand context
// lines hidden between hunks. For a commit SHA base the new side is the file at that commit;
// for staged it's the index version; otherwise (working tree / vs-main / uncommitted) it's
// the current working-tree file on disk.
async function getFileAtRef(cwd, relPath, ref) {
  if (relPath.includes('..') || relPath.startsWith('/')) throw new Error('invalid path');
  if (ref && /^[0-9a-f]{7,40}$/.test(ref)) return git(cwd, ['show', `${ref}:${relPath}`]);
  if (ref === '--staged') return git(cwd, ['show', `:${relPath}`]);
  const fs = require('fs'); const path = require('path');
  return fs.promises.readFile(path.join(cwd, relPath), 'utf8');
}

// Parse unified diff format into structured data
function parseDiff(raw) {
  const files = [];
  if (!raw || !raw.trim()) return files;

  const diffBlocks = raw.split(/^diff --git /m).filter(Boolean);

  for (const block of diffBlocks) {
    // Strip the terminating '\n': a bare split yields a final '' that the hunk loop
    // misreads as a phantom blank ctx row past the file's end; a real empty ctx line is ' '.
    const lines = block.replace(/\n$/, '').split('\n');
    // First line: a/path b/path
    const pathMatch = lines[0].match(/a\/(.+?) b\/(.+)/);
    if (!pathMatch) continue;

    const file = {
      oldPath: pathMatch[1],
      path: pathMatch[2],
      language: detectLanguage(pathMatch[2]),
      additions: 0,
      deletions: 0,
      hunks: [],
      isBinary: false,
      isNew: false,
      isDeleted: false,
      isRenamed: pathMatch[1] !== pathMatch[2],
    };

    // Check for binary, new file, deleted file markers
    let headerEnd = 1;
    for (let i = 1; i < lines.length; i++) {
      if (lines[i].startsWith('@@')) { headerEnd = i; break; }
      if (lines[i].startsWith('Binary files')) { file.isBinary = true; headerEnd = lines.length; break; }
      if (lines[i].startsWith('new file')) file.isNew = true;
      if (lines[i].startsWith('deleted file')) file.isDeleted = true;
      headerEnd = i + 1;
    }

    if (file.isBinary) { files.push(file); continue; }

    // Parse hunks
    let currentHunk = null;
    for (let i = headerEnd; i < lines.length; i++) {
      const line = lines[i];
      const hunkMatch = line.match(/^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@(.*)/);
      if (hunkMatch) {
        currentHunk = {
          oldStart: parseInt(hunkMatch[1]),
          oldLines: parseInt(hunkMatch[2] || '1'),
          newStart: parseInt(hunkMatch[3]),
          newLines: parseInt(hunkMatch[4] || '1'),
          header: hunkMatch[5].trim(),
          lines: [],
        };
        file.hunks.push(currentHunk);
        continue;
      }

      if (!currentHunk) continue;

      if (line.startsWith('+')) {
        currentHunk.lines.push({ type: 'add', content: line.slice(1) });
        file.additions++;
      } else if (line.startsWith('-')) {
        currentHunk.lines.push({ type: 'del', content: line.slice(1) });
        file.deletions++;
      } else if (line.startsWith(' ') || line === '') {
        currentHunk.lines.push({ type: 'ctx', content: line.slice(1) });
      } else if (line.startsWith('\\')) {
        // "No newline at end of file" marker - skip
      }
    }

    files.push(file);
  }

  // Assign line numbers to each line in each hunk
  for (const file of files) {
    for (const hunk of file.hunks) {
      let oldNum = hunk.oldStart;
      let newNum = hunk.newStart;
      for (const line of hunk.lines) {
        if (line.type === 'ctx') {
          line.oldNum = oldNum++;
          line.newNum = newNum++;
        } else if (line.type === 'add') {
          line.oldNum = null;
          line.newNum = newNum++;
        } else if (line.type === 'del') {
          line.oldNum = oldNum++;
          line.newNum = null;
        }
      }
    }
  }

  return files;
}

// Detect language from file extension for syntax highlighting class
function detectLanguage(filePath) {
  const ext = path.extname(filePath).toLowerCase();
  const map = {
    '.js': 'javascript', '.mjs': 'javascript', '.cjs': 'javascript',
    '.ts': 'typescript', '.tsx': 'typescript',
    '.py': 'python', '.rb': 'ruby', '.go': 'go',
    '.rs': 'rust', '.java': 'java', '.kt': 'kotlin',
    '.c': 'c', '.cpp': 'cpp', '.h': 'c', '.hpp': 'cpp',
    '.css': 'css', '.scss': 'scss', '.less': 'less',
    '.html': 'html', '.htm': 'html', '.xml': 'xml',
    '.json': 'json', '.yaml': 'yaml', '.yml': 'yaml',
    '.md': 'markdown', '.sh': 'bash', '.zsh': 'bash',
    '.sql': 'sql', '.graphql': 'graphql',
    '.toml': 'toml', '.ini': 'ini', '.cfg': 'ini',
    '.dockerfile': 'dockerfile', '.svelte': 'svelte',
    '.vue': 'vue', '.jsx': 'javascript',
  };
  return map[ext] || 'plaintext';
}

// --- Worktree Management ---

// List all git worktrees with metadata
async function listWorktrees(cwd, options) {
  _gitProbeMetrics.inventoryReads += 1;
  const out = await git(cwd, ['worktree', 'list', '--porcelain'], options || undefined);
  const worktrees = [];
  let current = null;

  for (const line of out.split('\n')) {
    if (line.startsWith('worktree ')) {
      if (current) worktrees.push(current);
      const wtPath = line.slice(9);
      current = {
        path: wtPath,
        worktreeName: path.basename(wtPath || ''),
        branch: null,
        head: null,
        isMain: false,
        bare: false,
      };
    } else if (line.startsWith('HEAD ') && current) {
      current.head = line.slice(5);
    } else if (line.startsWith('branch ') && current) {
      current.branch = line.slice(7).replace('refs/heads/', '');
    } else if (line === 'bare' && current) {
      current.bare = true;
    }
  }
  if (current) worktrees.push(current);

  // First worktree is always the main one
  if (worktrees.length > 0) worktrees[0].isMain = true;

  return worktrees;
}

async function _branchExists(cwd, branch) {
  try {
    await git(cwd, ['rev-parse', '--verify', '--quiet', `refs/heads/${branch}`]);
    return true;
  } catch (_) {
    return false;
  }
}

// Anything under refs/heads/<b>/ blocks creating refs/heads/<b> (worktree add -b exits 255); rev-parse <b> misses it.
async function _branchNamespaceOccupied(cwd, branch) {
  try { return String(await git(cwd, ['for-each-ref', '--count=1', '--format=%(refname)', `refs/heads/${branch}/`]) || '').trim() !== ''; }
  catch (_) { return false; } // expected: on a git failure the add itself reports the error
}

function _formatDuration(ms) {
  if (ms >= 1000 && ms % 1000 === 0) return `${ms / 1000}s`;
  if (ms >= 1000) return `${(ms / 1000).toFixed(1)}s`;
  return `${ms}ms`;
}

async function _cleanupPartialWorktree(cwd, worktreePath, branchName, options = {}) {
  const fs = require('fs');
  const cleanup = {
    attempted: true,
    worktreeRemoved: false,
    pathRemoved: false,
    pathAlreadyGone: false,
    pruned: false,
    branchDeleted: false,
    errors: [],
  };

  await new Promise(resolve => setTimeout(resolve, 150));

  try {
    await gitStrict(cwd, ['worktree', 'remove', '--force', worktreePath], 1024 * 1024, {
      timeoutMs: WORKTREE_CLEANUP_TIMEOUT_MS,
      operation: `cleanup partial worktree ${worktreePath}`,
    });
    cleanup.worktreeRemoved = true;
  } catch (e) {
    const notRegistered = /not a working tree|is not a working tree/i.test(String(e.message || ''));
    if (fs.existsSync(worktreePath)) {
      try {
        fs.rmSync(worktreePath, { recursive: true, force: true });
        cleanup.pathRemoved = true;
      } catch (rmErr) {
        cleanup.errors.push(`path remove: ${rmErr.message}`);
      }
    } else {
      cleanup.pathAlreadyGone = true;
    }
    if (!notRegistered) {
      cleanup.errors.push(`worktree remove: ${e.message}`);
    }
  }

  try {
    await gitStrict(cwd, ['worktree', 'prune'], 1024 * 1024, {
      timeoutMs: WORKTREE_CLEANUP_TIMEOUT_MS,
      operation: 'prune partial worktree metadata',
    });
    cleanup.pruned = true;
  } catch (e) {
    cleanup.errors.push(`worktree prune: ${e.message}`);
  }

  if (options.deleteBranch && branchName && await _branchExists(cwd, branchName)) {
    try {
      await gitStrict(cwd, ['branch', '-D', branchName], 1024 * 1024, {
        timeoutMs: WORKTREE_CLEANUP_TIMEOUT_MS,
        operation: `delete partial worktree branch ${branchName}`,
      });
      cleanup.branchDeleted = true;
    } catch (e) {
      cleanup.errors.push(`branch delete: ${e.message}`);
    }
  }

  return cleanup;
}

async function _gitWorktreeAdd(cwd, args, context) {
  const timeoutMs = _zeroOrPositiveInt(context?.timeoutMs, DEFAULT_WORKTREE_CREATE_TIMEOUT_MS);
  const onProgress = typeof context?.onProgress === 'function' ? context.onProgress : null;
  const branchName = context?.branchName || '';
  const worktreePath = context?.worktreePath || '';
  _emitGitProgress(onProgress, {
    stage: 'git_worktree_add',
    status: 'running',
    branch: branchName,
    worktreePath,
    message: `Starting git worktree checkout for "${branchName}".`,
  });
  try {
    await _runGitSpawn(cwd, args, 1024 * 1024 * 5, {
      timeoutMs,
      operation: `create worktree ${branchName || ''}`.trim(),
      timeoutCode: 'WORKTREE_CREATE_TIMEOUT',
      cancelCode: 'WORKTREE_CREATE_CANCELLED',
      signal: context?.signal,
      heartbeatMs: context?.heartbeatMs || 1000,
      onProgress: (event) => _emitGitProgress(onProgress, {
        stage: 'git_worktree_add',
        branch: branchName,
        worktreePath,
        ...event,
      }),
    });
  } catch (e) {
    e.stage = 'git_worktree_add';
    e.branch = branchName;
    e.worktreePath = worktreePath;
    if (e.code === 'WORKTREE_CREATE_CANCELLED' || e.cancelled) {
      e.code = 'WORKTREE_CREATE_CANCELLED';
      e.statusCode = 499;
      e.cleanup = await _cleanupPartialWorktree(cwd, e.worktreePath, e.branch, {
        deleteBranch: !!context?.deleteCreatedBranch,
      });
      e.message = `Worktree creation was cancelled while checking out "${e.branch}".`;
      e.message += e.cleanup?.errors?.length
        ? ' CTM attempted cleanup, but cleanup was incomplete; run Worktrees > Prune if the branch/path remains.'
        : ' CTM cleaned up the partial checkout; retrying is safe.';
    }
    if (e.code === 'WORKTREE_CREATE_TIMEOUT' || e.timedOut) {
      e.code = 'WORKTREE_CREATE_TIMEOUT';
      e.statusCode = 504;
      e.timeoutMs = timeoutMs;
      e.cleanup = await _cleanupPartialWorktree(cwd, e.worktreePath, e.branch, {
        deleteBranch: !!context?.deleteCreatedBranch,
      });
      e.message = `Worktree creation timed out after ${_formatDuration(timeoutMs)} while checking out "${e.branch}".`;
      e.message += e.cleanup?.errors?.length
        ? ' CTM attempted cleanup, but cleanup was incomplete; run Worktrees > Prune if the branch/path remains.'
        : ' CTM cleaned up the partial checkout; retrying is safe.';
    }
    throw e;
  }
}

function _abortError(message) {
  const err = new Error(message || 'Worktree creation was cancelled.');
  err.code = 'WORKTREE_CREATE_CANCELLED';
  err.cancelled = true;
  err.statusCode = 499;
  return err;
}

function _throwIfAborted(signal) {
  if (signal && signal.aborted) throw _abortError();
}

// Create or attach to a worktree. The user shouldn't be blocked when a
// worktree at this name already exists from a prior session — they almost
// always want to reuse it. Behavior:
//   - Existing registered worktree at our target path on the same-named
//     branch → reuse (returns reused: true).
//   - Existing branch with the same name but no checkout → attach a new
//     worktree to it (no -b).
//   - Path exists on disk but unregistered, or path/branch is in use by
//     a different mapping → auto-suffix the name (-2, -3, …) up to -20.
async function createWorktree(cwd, name, baseBranch, options) {
  const fs = require('fs');
  if (baseBranch && typeof baseBranch === 'object') {
    options = baseBranch;
    baseBranch = undefined;
  }
  const base = baseBranch || 'HEAD';
  const namespace = _worktreeNamespace(options);
  const createTimeoutMs = _zeroOrPositiveInt(options?.createTimeoutMs, DEFAULT_WORKTREE_CREATE_TIMEOUT_MS);
  const signal = options?.signal || null;
  const onProgress = typeof options?.onProgress === 'function' ? options.onProgress : null;
  const emitProgress = (event) => _emitGitProgress(onProgress, {
    stage: event?.stage || 'create_worktree',
    status: event?.status || 'running',
    requestedName: name,
    namespace,
    ...(event || {}),
  });
  _throwIfAborted(signal);
  const parentDir = _worktreeParentDir(cwd, namespace);
  fs.mkdirSync(parentDir, { recursive: true });

  emitProgress({ stage: 'scan_existing', message: 'Inspecting existing worktrees and branches.' });
  const worktrees = await listWorktrees(cwd).catch(() => []);
  const _real = (p) => { try { return fs.realpathSync(p); } catch (_) { return p; } };

  // Reuse: existing worktree at our target path on the same-named branch.
  const initialPath = path.join(parentDir, name);
  const initialReal = _real(initialPath);
  const existingAtPath = worktrees.find(w => _real(w.path) === initialReal);
  if (existingAtPath && existingAtPath.branch === name) {
    emitProgress({
      stage: 'reuse_existing',
      status: 'succeeded',
      branch: existingAtPath.branch,
      worktreePath: existingAtPath.path,
      message: `Reusing existing worktree "${name}".`,
    });
    return { path: existingAtPath.path, branch: existingAtPath.branch, reused: true, namespace };
  }

  // Attach to existing branch (no clash on path). Common after a worktree
  // was removed but its branch was kept.
  if (!existingAtPath && !fs.existsSync(initialPath) && await _branchExists(cwd, name)
      && !worktrees.some(w => w.branch === name)) {
    _throwIfAborted(signal);
    await _gitWorktreeAdd(cwd, ['worktree', 'add', initialPath, name], {
      timeoutMs: createTimeoutMs,
      branchName: name,
      worktreePath: initialPath,
      deleteCreatedBranch: false,
      signal,
      onProgress: emitProgress,
    });
    emitProgress({
      stage: 'attach_existing_branch',
      status: 'succeeded',
      branch: name,
      worktreePath: initialPath,
      message: `Attached worktree to existing branch "${name}".`,
    });
    return { path: initialPath, branch: name, attached: true, namespace };
  }

  // Pick a free (path, branch) pair. Suffix until both slots are clear.
  for (let attempt = 1; attempt <= 20; attempt++) {
    _throwIfAborted(signal);
    const candidateName = attempt === 1 ? name : `${name}-${attempt}`;
    const candidatePath = path.join(parentDir, candidateName);
    const candidateReal = _real(candidatePath);
    const pathInUse = worktrees.some(w => _real(w.path) === candidateReal);
    const branchInUse = await _branchExists(cwd, candidateName);
    const namespaceInUse = await _branchNamespaceOccupied(cwd, candidateName);
    const pathOnDisk = fs.existsSync(candidatePath);
    if (pathInUse || branchInUse || pathOnDisk || namespaceInUse) continue;
    await _gitWorktreeAdd(cwd, ['worktree', 'add', '-b', candidateName, candidatePath, base], {
      timeoutMs: createTimeoutMs,
      branchName: candidateName,
      worktreePath: candidatePath,
      deleteCreatedBranch: true,
      signal,
      onProgress: emitProgress,
    });
    emitProgress({
      stage: 'create_branch',
      status: 'succeeded',
      branch: candidateName,
      worktreePath: candidatePath,
      message: `Created worktree "${candidateName}".`,
    });
    return {
      path: candidatePath,
      branch: candidateName,
      namespace,
      ...(candidateName !== name ? { suffixed: true, requestedName: name } : {}),
    };
  }
  throw new Error(`Could not find a free worktree slot for "${name}" (tried up to ${name}-20)`);
}

// Check for merge conflicts before merging (requires git 2.38+)
async function mergeWorktreePreCheck(cwd, branchName, targetBranch) {
  targetBranch = targetBranch || 'main';
  // Use execFile directly so we can inspect exit code. Our shared git()
  // helper resolves on non-zero exit when stdout is non-empty, which hides
  // merge-tree --write-tree's exit=1 signal for conflicts.
  return new Promise((resolve, reject) => {
    execFile('git', ['merge-tree', '--write-tree', targetBranch, branchName],
      { cwd, timeout: 15000, maxBuffer: 1024 * 1024 * 5 },
      (err, stdout, stderr) => {
        if (!err) { resolve({ conflicts: false }); return; }
        const combined = String(stdout || '') + String(stderr || '');
        // Exit 1 == conflicts (git 2.38+). --write-tree on older git exits
        // with a different error — fall back to "no conflicts detected".
        if (err.code === 1) { resolve({ conflicts: true }); return; }
        if (combined.includes('unknown option') || combined.includes('not a git command')) {
          resolve({ conflicts: false });
          return;
        }
        reject(err);
      });
  });
}

// Merge a worktree branch into target (default: main)
async function mergeWorktree(cwd, branchName, targetBranch, strategy) {
  targetBranch = targetBranch || 'main';
  const currentBranch = await getBranch(cwd);

  // Must be on target branch to merge
  if (currentBranch !== targetBranch) {
    throw new Error(`Must be on ${targetBranch} branch to merge. Currently on: ${currentBranch}`);
  }

  const args = ['merge', branchName];
  if (strategy === 'squash') args.push('--squash');
  if (strategy === 'no-ff') args.push('--no-ff');

  await git(cwd, args);

  // Squash merge stages changes but doesn't commit — complete the commit
  if (strategy === 'squash') {
    await git(cwd, ['commit', '-m', `Squash merge branch '${branchName}'`], {
      timeoutMs: WORKTREE_COMMIT_TIMEOUT_MS,
      operation: `squash commit branch '${branchName}'`,
    });
  }

  return { merged: true, branch: branchName, into: targetBranch };
}
// @a4-epilogue-begin
srv.$provide({
  get DEFAULT_GIT_TIMEOUT_MS() { return DEFAULT_GIT_TIMEOUT_MS; },
  get DEFAULT_WORKTREE_CREATE_TIMEOUT_MS() { return DEFAULT_WORKTREE_CREATE_TIMEOUT_MS; },
  get WORKTREE_COMMIT_TIMEOUT_MS() { return WORKTREE_COMMIT_TIMEOUT_MS; },
  get WORKTREE_GIT_CONCURRENCY() { return WORKTREE_GIT_CONCURRENCY; },
  get _gitProbeEnv() { return _gitProbeEnv; }, get _withGitProbe() { return _withGitProbe; },
  get _resetGitProbeMetrics() { return _resetGitProbeMetrics; },
  get _getGitProbeMetrics() { return _getGitProbeMetrics; },
  get _mapWorktreesBounded() { return _mapWorktreesBounded; }, get _runGitSpawn() { return _runGitSpawn; },
  get _worktreeNamespace() { return _worktreeNamespace; },
  get _worktreeParentDir() { return _worktreeParentDir; }, get git() { return git; },
  get gitStrict() { return gitStrict; }, get gitExitCode() { return gitExitCode; },
  get getCommits() { return getCommits; }, get getCommitLog() { return getCommitLog; },
  get getBranch() { return getBranch; }, get statusPorcelainV2() { return statusPorcelainV2; },
  get parseStatusPorcelainV2() { return parseStatusPorcelainV2; }, get getDiffStat() { return getDiffStat; },
  get getFullDiff() { return getFullDiff; }, get getStagedDiff() { return getStagedDiff; },
  get verifyCommits() { return verifyCommits; },
  get _invalidateGitFactCache() { return _invalidateGitFactCache; },
  get resolveMainBranch() { return resolveMainBranch; }, get gitRemoteKey() { return gitRemoteKey; },
  get attachGitRemoteKeys() { return attachGitRemoteKeys; },
  get getDefaultReviewBase() { return getDefaultReviewBase; }, get getDiffVsRef() { return getDiffVsRef; },
  get getDiffStatVsRef() { return getDiffStatVsRef; }, get getDefaultDiffStat() { return getDefaultDiffStat; },
  get getFileAtRef() { return getFileAtRef; }, get parseDiff() { return parseDiff; },
  get listWorktrees() { return listWorktrees; }, get createWorktree() { return createWorktree; },
  get mergeWorktreePreCheck() { return mergeWorktreePreCheck; }, get mergeWorktree() { return mergeWorktree; },
}, 'ccccffffffffffffffccffffffffffffffffff');
}; // @a4-epilogue-end
