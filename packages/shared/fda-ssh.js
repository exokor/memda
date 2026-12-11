'use strict';

// SSH path — reach a
// Full-Disk-Access-protected file through `ssh localhost`, where macOS gives the grant to
// /usr/libexec/sshd-keygen-wrapper (the parent of every SSH session) rather than to Memda's
// own node. Everything here is dependency-injected so no test ever starts a real ssh.
//
// Rules this module encodes:
//   * never turn Remote Login on, never touch the user's key material or its directory,
//          never generate a key: the path is used only where an existing key already works.
//   * the probe is `ssh -o BatchMode=yes -o ConnectTimeout=3 -o StrictHostKeyChecking=yes
//          -T localhost -- <nodePath> -e <fs.accessSync over FDA_PROBE_PATHS>`. A host key that
//          is not already known is a failure (no trust-on-first-use is written here).
//   * an FDA-needing reader runs as a child spawned through the same hop (fdaSpawn),
//          speaking JSON lines over its stdio pipes.

const path = require('node:path');
const os = require('node:os');
const { spawn: childProcessSpawn } = require('node:child_process');
const { FDA_PROBE_PATHS } = require('./macos-permissions');

// The reason vocabulary the caller switches on. Frozen so a caller cannot mutate it.
const SSH_REASONS = Object.freeze([
  'not_darwin',
  'ssh_unavailable',
  'auth_failed',
  'host_key_unknown',
  'fda_denied',
  'timeout',
  'ok',
]);

// The options every ssh invocation carries, in a fixed order. StrictHostKeyChecking
// stays 'yes' so an unknown host key fails instead of being written to the user's known-hosts file.
const SSH_OPTIONS = Object.freeze([
  '-o', 'BatchMode=yes',
  '-o', 'ConnectTimeout=3',
  '-o', 'StrictHostKeyChecking=yes',
  '-T',
]);

// The hop is always to this machine: the FDA grant belongs to sshd's parent, and localhost reuses
// the user's existing key. `--` ends ssh option parsing so the remote command starts here.
const SSH_TARGET = 'localhost';

// POSIX single-quote quoting (Python's shlex.quote form). ssh joins its command argv into one
// string and hands it to the remote login shell, so every remote word must already be shell-safe.
// A string built only from these characters cannot be re-interpreted by the shell.
const SAFE_WORD_RE = /^[A-Za-z0-9_@%+=:,./-]+$/;

/**
 * Quote one word for a POSIX shell so a round-trip through `sh -c` yields the same word.
 * Empty string becomes `''`; an apostrophe becomes `'\''`; anything else is wrapped in
 * single quotes, which the shell never expands (`$`, backtick, glob, space all stay literal).
 *
 * @param {unknown} value
 * @returns {string}
 */
function shellQuote(value) {
  const text = String(value);
  if (text === '') return "''";
  if (SAFE_WORD_RE.test(text)) return text;
  return `'${text.replace(/'/g, "'\\''")}'`;
}

/**
 * The remote node script that ACCESSES (never reads) each probe path and prints one JSON array.
 * Built with JSON.stringify so a probe path with quotes/backslashes cannot break out of the
 * literal. The script prints to stdout only; ssh forwards stdout verbatim.
 *
 * @param {string[]} probePaths
 * @returns {string}
 */
function buildProbeScript(probePaths) {
  return [
    "const fs=require('fs');",
    `const paths=${JSON.stringify(probePaths)};`,
    'const out=[];',
    "for(const p of paths){try{fs.accessSync(p,fs.constants.R_OK);out.push({path:p,code:'ok'});}"
      + "catch(e){out.push({path:p,code:(e&&e.code)||'unknown'});}}",
    'process.stdout.write(JSON.stringify(out));',
  ].join('');
}

/**
 * Run a child and capture its streams. Resolves (never rejects) with
 * `{ spawnError, code, signal, stdout, stderr, timedOut }`. A synchronous throw from spawnImpl
 * rejects so probeFdaSsh can catch it; a spawned child that never closes is killed at the
 * deadline and resolved with timedOut:true.
 */
function runCaptured(spawnImpl, command, args, { timeoutMs, env } = {}) {
  return new Promise((resolve, reject) => {
    let child;
    try {
      child = spawnImpl(command, args, { stdio: ['ignore', 'pipe', 'pipe'], env });
    } catch (err) {
      reject(err);
      return;
    }
    if (!child || typeof child.on !== 'function') {
      reject(new Error('spawnImpl did not return a child process'));
      return;
    }

    let stdout = '';
    let stderr = '';
    let settled = false;
    const timer = timeoutMs > 0
      ? setTimeout(() => {
        try { child.kill('SIGKILL'); } catch { /* expected: the deadline kill may hit an already-dead child */ }
        finish({ spawnError: null, code: null, signal: 'SIGKILL', stdout, stderr, timedOut: true });
      }, timeoutMs)
      : null;

    function finish(result) {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      resolve(result);
    }

    if (child.stdout && typeof child.stdout.on === 'function') {
      if (typeof child.stdout.setEncoding === 'function') child.stdout.setEncoding('utf8');
      child.stdout.on('data', (chunk) => { stdout += chunk; });
    }
    if (child.stderr && typeof child.stderr.on === 'function') {
      if (typeof child.stderr.setEncoding === 'function') child.stderr.setEncoding('utf8');
      child.stderr.on('data', (chunk) => { stderr += chunk; });
    }
    child.on('error', (err) => finish({ spawnError: err, code: null, signal: null, stdout, stderr, timedOut: false }));
    child.on('close', (code, signal) => finish({ spawnError: null, code, signal, stdout, stderr, timedOut: false }));
  });
}

function parseProbeJson(stdout) {
  const text = typeof stdout === 'string' ? stdout.trim() : '';
  if (!text) return null;
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch {
    return null;
  }
  return Array.isArray(parsed) ? parsed : null;
}

/**
 * Map a finished ssh run to one SSH_REASONS value. stdout JSON wins when the remote node ran
 * (a successful run prints before any warning stderr); otherwise ssh's own stderr names the
 * transport failure. The default for a run that produced neither is 'ssh_unavailable'.
 */
function classifyOutcome({ spawnError, code, stdout, stderr, timedOut }) {
  if (timedOut) return 'timeout';
  if (spawnError) return 'ssh_unavailable';

  const err = typeof stderr === 'string' ? stderr : '';
  const rows = parseProbeJson(stdout);
  if (rows) {
    if (rows.some((row) => row && row.code === 'ok')) return 'ok';
    // The remote node ran and reported its access() results: no readable path means the TCC
    // grant is not in force for this hop.
    return 'fda_denied';
  }

  if (/Permission denied \(publickey/i.test(err)) return 'auth_failed';
  if (/Host key verification failed/i.test(err)) return 'host_key_unknown';
  if (/Connection refused/i.test(err)) return 'ssh_unavailable';
  if (/Operation timed out|Connection timed out|No route to host/i.test(err)) return 'timeout';
  return code === 0 ? 'fda_denied' : 'ssh_unavailable';
}

/**
 * Probe whether an ssh hop to localhost can read the FDA-protected paths.
 *
 * Never throws and never writes to the user's key material: a non-darwin platform, an
 * unavailable ssh binary, a synchronous spawn throw and a deadline all resolve to a reason.
 *
 * @param {{ spawnImpl?: Function, nodePath?: string, probePaths?: string[], timeoutMs?: number, platform?: string }} [options]
 * @returns {Promise<{ ok: boolean, reason: string, detail?: string }>}
 */
async function probeFdaSsh({
  spawnImpl = childProcessSpawn,
  nodePath = process.execPath,
  probePaths,
  timeoutMs = 8000,
  platform = process.platform,
} = {}) {
  if (platform !== 'darwin') return { ok: false, reason: 'not_darwin' };
  const paths = Array.isArray(probePaths) && probePaths.length > 0 ? probePaths : FDA_PROBE_PATHS(os.homedir());
  const script = buildProbeScript(paths);

  let result;
  try {
    const args = [...SSH_OPTIONS, SSH_TARGET, '--', shellQuote(nodePath), '-e', shellQuote(script)];
    result = await runCaptured(spawnImpl, 'ssh', args, { timeoutMs });
  } catch (err) {
    return { ok: false, reason: 'ssh_unavailable', detail: err && err.message ? err.message : String(err) };
  }

  const reason = classifyOutcome(result);
  if (reason === 'ok') return { ok: true, reason: 'ok' };
  const detail = typeof result.stderr === 'string' && result.stderr.trim() ? result.stderr.trim() : undefined;
  return { ok: false, reason, detail };
}

/**
 * Spawn `<nodePath> <script> ...args` as a child through the same ssh hop, with stdio pipes
 * (stdin writable, stdout/stderr readable) so a caller can speak JSON lines with it.
 *
 * `script` MUST be an absolute path: ssh runs the remote login shell, whose cwd is not ours, so
 * a relative path would silently resolve somewhere else. Every remote word is shell-quoted
 * because ssh joins argv into one string.
 *
 * @param {{ spawnImpl?: Function, nodePath?: string, script: string, args?: unknown[], env?: object }} options
 * @returns {import('node:child_process').ChildProcess}
 */
function fdaSpawn({
  spawnImpl = childProcessSpawn,
  nodePath = process.execPath,
  script,
  args = [],
  env,
} = {}) {
  if (typeof script !== 'string' || !path.isAbsolute(script)) {
    throw new Error(`fdaSpawn: script must be an absolute path, got ${JSON.stringify(script)}`);
  }
  const remoteArgs = [shellQuote(nodePath), shellQuote(script), ...args.map((arg) => shellQuote(arg))];
  const sshArgs = [...SSH_OPTIONS, SSH_TARGET, '--', ...remoteArgs];
  return spawnImpl('ssh', sshArgs, { stdio: ['pipe', 'pipe', 'pipe'], env });
}

module.exports = {
  probeFdaSsh,
  fdaSpawn,
  shellQuote,
  buildProbeScript,
  classifyOutcome,
  SSH_OPTIONS,
  SSH_REASONS,
};
