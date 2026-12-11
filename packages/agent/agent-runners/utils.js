'use strict';

const { spawn } = require('node:child_process');
const { execFileSync } = require('node:child_process');
const readline = require('node:readline');

const DEFAULT_MAX_OUTPUT = 512 * 1024;

function sanitizeEnv(env, { deleteKeys = [], deletePrefixes = [] } = {}) {
  const next = { ...env };
  for (const key of deleteKeys) delete next[key];
  for (const key of Object.keys(next)) {
    if (deletePrefixes.some(prefix => key.startsWith(prefix))) delete next[key];
  }
  return next;
}

function runCommand(command, args, opts = {}) {
  const {
    cwd,
    env,
    timeoutMs = 300000,
    maxOutputBytes = DEFAULT_MAX_OUTPUT,
    stdin = null,
    onLine = null,
  } = opts;
  const start = Date.now();

  return new Promise((resolve) => {
    let proc;
    try {
      proc = spawn(command, args, {
        cwd: cwd || process.cwd(),
        env: env || process.env,
        stdio: ['pipe', 'pipe', 'pipe'],
      });
    } catch (err) {
      return resolve({
        success: false,
        output: '',
        stderr: err.message,
        exitCode: -1,
        timedOut: false,
        signal: null,
        latencyMs: Date.now() - start,
        outputTruncated: false,
        onLineErrors: 0,
      });
    }

    let stdout = '';
    let stderr = '';
    let timedOut = false;
    let outputTruncated = false;
    let onLineErrors = 0;
    const timer = timeoutMs > 0 ? setTimeout(() => {
      timedOut = true;
      try { proc.kill('SIGTERM'); } catch {}
    }, timeoutMs) : null;

    proc.stdout.on('data', (chunk) => {
      if (stdout.length < maxOutputBytes) stdout += chunk;
      else outputTruncated = true;
    });
    proc.stderr.on('data', (chunk) => {
      // Stderr overflow must also flip
      // outputTruncated — previously only stdout overflow did, so a run
      // whose noisy stderr blew past maxOutputBytes silently dropped bytes
      // with no signal to the caller at all.
      if (stderr.length < maxOutputBytes) stderr += chunk;
      else outputTruncated = true;
    });

    // When a caller
    // passes onLine, stream stdout/stderr line-by-line AS THEY ARRIVE instead of
    // only after the child exits — a long codex CLI turn could otherwise run
    // with zero narration reaching the user, because the earlier runner only
    // parsed JSONL after `close`. readline buffers partial lines across chunk
    // boundaries itself, so a line split across two `data` chunks still arrives
    // whole and in order. This is a SECOND consumer of the same streams as the
    // `data` listeners above (both simply receive every chunk) — it does not
    // change what ends up buffered into `stdout`/`stderr`.
    let stdoutRl = null;
    let stderrRl = null;
    if (typeof onLine === 'function') {
      const safeOnLine = (line, stream) => {
        try {
          onLine(line, stream);
        } catch {
          // The caller's onLine must never be able to kill the child or the
          // promise — count and move on.
          onLineErrors += 1;
        }
      };
      stdoutRl = readline.createInterface({ input: proc.stdout, crlfDelay: Infinity });
      stdoutRl.on('line', (line) => safeOnLine(line, 'stdout'));
      stderrRl = readline.createInterface({ input: proc.stderr, crlfDelay: Infinity });
      stderrRl.on('line', (line) => safeOnLine(line, 'stderr'));
    }

    function closeReadlines() {
      try { stdoutRl?.close(); } catch { /* expected: best-effort teardown */ }
      try { stderrRl?.close(); } catch { /* expected: best-effort teardown */ }
    }

    proc.on('error', (err) => {
      if (timer) clearTimeout(timer);
      closeReadlines();
      resolve({
        success: false,
        output: stdout,
        stderr: err.message,
        exitCode: -1,
        timedOut,
        signal: null,
        latencyMs: Date.now() - start,
        outputTruncated,
        onLineErrors,
      });
    });
    proc.on('close', (code, signal) => {
      if (timer) clearTimeout(timer);
      closeReadlines();
      resolve({
        success: code === 0 && !timedOut,
        output: stdout,
        stderr,
        exitCode: Number.isInteger(code) ? code : -1,
        timedOut,
        signal: signal || null,
        latencyMs: Date.now() - start,
        outputTruncated,
        onLineErrors,
      });
    });

    // A CLI child can exit before it reads its prompt (bad args, a crash, a mock that ignores
    // stdin). The prompt write then fails EPIPE/ECONNRESET on proc.stdin, and with no listener
    // the stream's 'error' is re-thrown from a tick as an uncaught exception -- on Node 25 a
    // native SIGABRT of the whole process (InternalCallbackScope::Close), which is what took
    // down coding-orchestrator-agent-loop.test.js. A closed pipe is not a run failure: the
    // child's exit code and output (the 'close' handler above) already carry the outcome.
    proc.stdin.on('error', (err) => {
      if (err && (err.code === 'EPIPE' || err.code === 'ECONNRESET')) return; /* expected: the child closed stdin before the prompt write finished; 'close' reports its real result */
      stderr += `${stderr && !stderr.endsWith('\n') ? '\n' : ''}[stdin] ${err?.message || err}\n`; // REPORT: any other pipe fault rides on the run's stderr
    });
    if (stdin != null) proc.stdin.end(stdin);
    else proc.stdin.end();
  });
}

function safeGitOutput(cwd, args, maxBuffer = 2 * 1024 * 1024) {
  try {
    return execFileSync('git', args, {
      cwd,
      timeout: 10000,
      encoding: 'utf8',
      maxBuffer,
      stdio: ['ignore', 'pipe', 'ignore'],
    });
  } catch {
    return '';
  }
}

function isGitWorkspace(cwd) {
  return safeGitOutput(cwd, ['rev-parse', '--is-inside-work-tree']).trim() === 'true';
}

function isSafeRelativePath(relPath) {
  return relPath && !relPath.startsWith('/') && !relPath.split(/[\\/]+/).includes('..');
}

function getChangedFiles(cwd) {
  const stdout = safeGitOutput(cwd, ['status', '--porcelain=v1']);
  const files = [];
  for (const rawLine of stdout.split('\n')) {
    if (!rawLine) continue;
    let rel = rawLine.slice(3);
    const renameIdx = rel.indexOf(' -> ');
    if (renameIdx !== -1) rel = rel.slice(renameIdx + 4);
    rel = rel.replace(/^"|"$/g, '');
    if (isSafeRelativePath(rel)) files.push(rel);
  }
  return [...new Set(files)];
}

function getDiff(cwd, files = []) {
  const safeFiles = files.filter(isSafeRelativePath);
  const args = safeFiles.length > 0 ? ['diff', '--', ...safeFiles] : ['diff'];
  return safeGitOutput(cwd, args, 1024 * 1024);
}

const PARSE_JSON_LINES_RAW_CAP = 64;

// The real-world failure that motivated this closed with auth failures visible
// ONLY as non-JSON stdout lines (dropped silently by the JSON filter below). Keep
// those dropped lines (capped) so a classifier downstream (agent-runners/codex.js
// classifyCodexOutcome) can still see them instead of losing the signal entirely.
function parseJsonLinesWithRaw(text) {
  const events = [];
  const rawLines = [];
  for (const line of String(text || '').split('\n')) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      events.push(JSON.parse(trimmed));
    } catch {
      if (rawLines.length < PARSE_JSON_LINES_RAW_CAP) rawLines.push(trimmed);
    }
  }
  return { events, rawLines };
}

function parseJsonLines(text) {
  return parseJsonLinesWithRaw(text).events;
}

function parseJsonObject(text) {
  if (!text || typeof text !== 'string') return null;
  try {
    return JSON.parse(text);
  } catch {
    const fence = text.match(/```(?:json)?\s*\n?([\s\S]*?)\n?\s*```/);
    if (fence) {
      try { return JSON.parse(fence[1].trim()); } catch {}
    }
    return null;
  }
}

module.exports = {
  DEFAULT_MAX_OUTPUT,
  sanitizeEnv,
  runCommand,
  safeGitOutput,
  isGitWorkspace,
  isSafeRelativePath,
  getChangedFiles,
  getDiff,
  parseJsonLines,
  parseJsonLinesWithRaw,
  parseJsonObject,
};
