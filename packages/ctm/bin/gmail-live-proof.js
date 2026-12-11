#!/usr/bin/env node
'use strict';

// gmail-live-proof -- the RE-RUNNABLE, REAL-CLI proof.
// A Claude Code session can read the user's mail through
// the Memda MCP Gmail tools, on a DEV instance only.
//
//   PATH="$(dirname "$(bash tools/node-bin.sh)"):$PATH" node packages/ctm/bin/gmail-live-proof.js \
//     --sender "alice.example" [--model <id>] [--out /tmp/answer.txt] [--keep-dev]
//     [--dev-ready-ms <n>] [--dev-deadline-ms <n>]
//
// It starts a fresh dev instance from THIS worktree tip (`bash tools/dev.sh --fresh`), writes a temp
// `--mcp-config` JSON that points the `memda` MCP server at the DEV Memda port (via MEMDA_PORT,
// resolved by packages/agent/lib/mcp-endpoint-file.js) and passes `--strict-mcp-config` so no other MCP server
// loads, then runs a real, non-interactive `claude -p ... --output-format stream-json --verbose` whose
// only job is to answer a prompt: "find my most recent email reply from <SENDER> and
// summarize it".
//
// It prints EXACTLY ONE final verdict line on stdout (all diagnostics go to stderr):
//   PASS: read a message dated <ISO date>       when memda_mail_search/memda_mail_read returned ok:true
//                                               with a message inside the fresh window
//   BLOCKED: <owner_step> code=<code>           when a mail tool returned ok:false (the remedy step is
//                                               printed verbatim, collapsed to one line)
//   FAIL: <reason>                              otherwise (no mail tool called, the tool was not
//                                               offered, the CLI errored, the dev instance failed to
//                                               start, or the agent used gws/hub_exec)
// Exit: 0 = PASS, 2 = BLOCKED, 1 = FAIL (a usage error is reported as FAIL too).
//
// The agent's final answer text is written to --out (default: <os tmpdir>/gmail-live-proof-answer.txt)
// with every email address redacted to `<address>`, so a screenshot step can render it with no account
// names and no mail content in a committed file, PNG or report.
//
// SAFETY / ANTI-GOALS: never contacts the primary workbench ports 3456/3457 (refused before any spawn,
// and never used as a default); never touches ~/.memda credentials/tokens, never logs in or out; the
// started dev instance is stopped on exit (`bash tools/dev.sh --stop`, the sanctioned path) unless
// --keep-dev; every long child step runs under `node tools/bounded.js --deadline-ms N -- ...` so no step
// outlives the deadline it declared (repo CLAUDE.md "Background shells").
//
// The verdict parser is pure and exported (`parseVerdict`) so a unit test can feed it canned
// stream-json lines; `main` runs only when this file is the entry point.

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const { spawn, execFileSync } = require('node:child_process');

// The child env for the real `claude` run is built through the repo's ONE sandbox-CLI env builder
// (rebuilds PATH from an allow-list, strips the credential knobs); requiring it is what sanctions the
// real `claude` invocation (tools/real-cli-spawn-lint.js). Dev tooling paths come from the tree's own
// resolvers, so a renamed exported tree (bin/ -> tools/, packages/agent/ -> packages/agent/) still resolves
// (tools/repo-root-join-lint.js).
const { buildSandboxCliEnv } = require('@memda/shared/sandbox-cli-env');
const { binScript, resolveAgentDir } = require('@memda/shared/repo-root');
// The ONE platform seam for running a shell script: POSIX `/bin/sh -c`, win32 PowerShell, with
// the seam's own quoting rule. Reaching dev.sh through this is what keeps a POSIX shell-name literal
// out of this file (bin/lib/fair-compare/dev-instance.js is the same shape).
const { userCommandInvocation, quotePosix } = require('@memda/shared/platform/shell.js');

const EXIT_PASS = 0;
const EXIT_FAILED = 1;
const EXIT_BLOCKED = 2;

// The primary workbench: never contacted (read-only or otherwise).
const PRIMARY_PORTS = Object.freeze([3456, 3457]);

// "dated after FRESH_AFTER_LABEL" == any UTC instant in the fresh window; a PASS
// must be strictly newer.
const FRESH_AFTER_MS = Date.parse('2026-12-01T23:59:59.999Z');
const FRESH_AFTER_LABEL = '2026-12-01';

// Our two MCP Gmail read tools. MCP exposes them as `mcp__memda__memda_mail_search`, so every
// name match is a suffix match on the bare name.
const MAIL_SEARCH_TOOL = 'memda_mail_search';
const MAIL_READ_TOOL = 'memda_mail_read';

const DEFAULT_SESSION_DEADLINE_MS = 10 * 60 * 1000;
// The dev launcher runs an unconditional `find /tmp -maxdepth 1 ...` purge before it starts anything;
// a fresh dev boot on a loaded host was measured ~8 min (/tmp purge included), so the
// dev deadline is 20 min -- comfortably above the 15 min default readiness budget below.
const DEFAULT_DEV_DEADLINE_MS = 20 * 60 * 1000;
// How long to wait for the dev instance's /api/services/status to answer before calling it a failed
// start. It is generous on purpose (the launcher's /tmp purge can take minutes on a busy host) and is
// capped by --dev-deadline-ms (Math.min below), so the two can never disagree about the boot window.
const DEFAULT_DEV_READY_MS = 900 * 1000;
// A stream-json transcript is buffered whole; a long session can exceed node's 1 MiB default.
const MAX_BUFFER = 64 * 1024 * 1024;

const ADDRESS_RE = /[\w.+-]+@[\w.-]+/g;

class UsageError extends Error {}

function usageText() {
  return [
    'usage: node packages/ctm/bin/gmail-live-proof.js --sender "<name>"',
    '         [--model <id>] [--out <file>] [--keep-dev]',
    '         [--session-deadline-ms <n>] [--dev-ready-ms <n>] [--dev-deadline-ms <n>]',
    '         [--ctm-port <n> --memda-port <n> --data-dir <dir>]   (reuse an existing dev instance)',
  ].join('\n');
}

// ── arg parsing + refusals (pure) ────────────────────────────────────────────────────────────────

function parseArgs(argv) {
  const args = Array.isArray(argv) ? argv : [];
  const opts = {
    sender: null,
    model: null,
    out: null,
    keepDev: false,
    ctmPort: null,
    memdaPort: null,
    dataDir: null,
    sessionDeadlineMs: DEFAULT_SESSION_DEADLINE_MS,
    devDeadlineMs: DEFAULT_DEV_DEADLINE_MS,
    devReadyMs: DEFAULT_DEV_READY_MS,
    help: false,
  };
  const intFlag = (name, raw) => {
    if (!/^\d+$/.test(String(raw))) throw new UsageError(`--${name} must be an integer, got: ${raw}`);
    return Number(raw);
  };
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    const next = () => {
      if (i + 1 >= args.length) throw new UsageError(`${arg} needs a value`);
      i += 1;
      return args[i];
    };
    if (arg === '--sender') opts.sender = next();
    else if (arg === '--model') opts.model = next();
    else if (arg === '--out') opts.out = next();
    else if (arg === '--keep-dev') opts.keepDev = true;
    else if (arg === '--ctm-port') opts.ctmPort = intFlag('ctm-port', next());
    else if (arg === '--memda-port') opts.memdaPort = intFlag('memda-port', next());
    else if (arg === '--data-dir') opts.dataDir = next();
    else if (arg === '--session-deadline-ms') opts.sessionDeadlineMs = intFlag('session-deadline-ms', next());
    else if (arg === '--dev-ready-ms') opts.devReadyMs = intFlag('dev-ready-ms', next());
    else if (arg === '--dev-deadline-ms') opts.devDeadlineMs = intFlag('dev-deadline-ms', next());
    else if (arg === '--help' || arg === '-h') opts.help = true;
    else throw new UsageError(`unknown argument: ${arg}`);
  }
  return opts;
}

function validateRequired(opts) {
  if (!opts.sender || !String(opts.sender).trim()) throw new UsageError('missing required flag: --sender');
  const reuse = [opts.ctmPort, opts.memdaPort, opts.dataDir].filter((v) => v !== null && v !== undefined);
  if (reuse.length && reuse.length !== 3) {
    throw new UsageError('--ctm-port, --memda-port and --data-dir must be given together (reuse an existing dev instance)');
  }
}

// Never the primary workbench and never the live data dir. Pure; called BEFORE any spawn.
function refusePrimary({ ctmPort, memdaPort, dataDir } = {}) {
  for (const port of [ctmPort, memdaPort]) {
    if (PRIMARY_PORTS.includes(port)) {
      return `refusing port ${port}: that is the primary CTM/Memda workbench (3456/3457), never a dev target`;
    }
  }
  if (typeof dataDir === 'string' && dataDir) {
    const resolved = path.resolve(dataDir);
    if (resolved === path.resolve(path.join(os.homedir(), '.memda', 'data'))) {
      return `refusing data dir ${resolved}: that is the live ~/.memda/data, never a dev data dir`;
    }
  }
  return null;
}

// ── recipe construction (pure) ───────────────────────────────────────────────────────────────────

function buildPrompt(sender) {
  return `find my most recent email reply from ${String(sender).trim()} and summarize it`;
}

// Every email address in the stored answer becomes `<address>`.
function redactAddresses(text) {
  return String(text == null ? '' : text).replace(ADDRESS_RE, '<address>');
}

// The `memda` MCP server config for the dev instance: the stdio bridge, pinned to the DEV Memda port
// via MEMDA_PORT (packages/agent/lib/mcp-endpoint-file.js resolveMcpPorts order: MEMDA_PORT is read first).
function claudeMcpConfig({ nodeBin, stdioJs, memdaPort, dataDir }) {
  return {
    mcpServers: {
      'memda': {
        command: nodeBin,
        args: [stdioJs],
        env: { MEMDA_PORT: String(memdaPort), MEMDA_DATA_DIR: dataDir },
      },
    },
  };
}

// ── stream-json parsing + verdict (pure) ─────────────────────────────────────────────────────────

function asJson(value) {
  if (value && typeof value === 'object') return value;
  if (typeof value === 'string') {
    const text = value.trim();
    if (!text) return null;
    try {
      const parsed = JSON.parse(text);
      return parsed && typeof parsed === 'object' ? parsed : null;
    } catch {
      return null; /* expected: a non-JSON tool result carries no mail payload */
    }
  }
  return null;
}

// A Claude stream-json tool_result `content` is either a string or an array of blocks.
function toolResultText(content) {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content.map((block) => (block && typeof block.text === 'string' ? block.text : '')).join('\n');
  }
  return '';
}

const isMailTool = (name) => typeof name === 'string'
  && (name.endsWith(MAIL_SEARCH_TOOL) || name.endsWith(MAIL_READ_TOOL));

// The `gws` CLI or the hub_exec tool: alternative paths instead of an MCP mail tool.
function usedForbiddenFallback(toolUses) {
  for (const use of toolUses) {
    const name = String(use.name || '');
    if (name === 'hub_exec' || name.endsWith('hub_exec') || name.endsWith('__hub_exec')) {
      return `used hub_exec instead of ${MAIL_SEARCH_TOOL}`;
    }
    const command = use.input && typeof use.input.command === 'string' ? use.input.command : '';
    if (/(^|[|&;\s])gws(\s|$)/.test(command)) {
      return `used gws instead of ${MAIL_SEARCH_TOOL}`;
    }
  }
  return null;
}

// Collapse a remedy step to ONE line so the BLOCKED verdict stays a single line.
function oneLine(text) {
  return String(text == null ? '' : text).replace(/\s+/g, ' ').trim();
}

function pass(isoDate, answer) {
  return { kind: 'PASS', exitCode: EXIT_PASS, line: `PASS: read a message dated ${isoDate}`, date: isoDate, ownerStep: null, code: null, reason: null, answer };
}

function blocked(ownerStep, code, answer) {
  const step = oneLine(ownerStep) || 'the mail tool returned no owner step';
  const codeText = code == null ? 'unknown' : oneLine(code);
  return { kind: 'BLOCKED', exitCode: EXIT_BLOCKED, line: `BLOCKED: ${step} code=${codeText}`, date: null, ownerStep: step, code: codeText, reason: null, answer };
}

function failed(reason, answer) {
  return { kind: 'FAIL', exitCode: EXIT_FAILED, line: `FAIL: ${reason}`, date: null, ownerStep: null, code: null, reason, answer };
}

// The message date on a mail result: search returns `messages[]`, read returns `message`.
function messageDates(value) {
  const dates = [];
  if (value && Array.isArray(value.messages)) {
    for (const message of value.messages) if (message && message.date) dates.push(String(message.date));
  }
  if (value && value.message && value.message.date) dates.push(String(value.message.date));
  return dates;
}

// Pure: a canned (or captured) stream-json transcript in, a verdict out.
//   meta.claudeExitCode / meta.claudeError feed the CLI-error reason (optional).
function parseVerdict(raw, meta = {}) {
  const lines = String(raw == null ? '' : raw).split('\n');
  const toolNames = new Map();
  const toolUses = [];
  const results = [];
  let offeredTools = null;
  const mcpServers = [];
  let answer = '';

  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    let event;
    try {
      event = JSON.parse(trimmed);
    } catch {
      continue; /* expected: a partial/non-JSON line advances nothing */
    }
    if (!event || typeof event !== 'object') continue;
    if (Array.isArray(event.tools)) offeredTools = event.tools.map(String);
    if (Array.isArray(event.mcp_servers)) {
      for (const server of event.mcp_servers) if (server && server.name) mcpServers.push({ name: String(server.name), status: String(server.status || '') });
    }
    if (typeof event.result === 'string' && event.result) answer = event.result;
    const content = event.message && Array.isArray(event.message.content) ? event.message.content : null;
    if (!content) continue;
    for (const block of content) {
      if (!block || typeof block !== 'object') continue;
      if (block.type === 'tool_use' && block.id) {
        const name = String(block.name || '');
        toolNames.set(block.id, name);
        toolUses.push({ id: block.id, name, input: block.input && typeof block.input === 'object' ? block.input : {} });
      } else if (block.type === 'tool_result') {
        const name = toolNames.get(block.tool_use_id) || '';
        results.push({ name, value: asJson(toolResultText(block.content)) });
      } else if (block.type === 'text' && typeof block.text === 'string' && !answer) {
        answer = answer ? answer : block.text;
      }
    }
  }

  const mailResults = results.filter((r) => isMailTool(r.name) && r.value);
  const mailOffered = offeredTools !== null
    && offeredTools.some((name) => isMailTool(name));

  // 1. PASS: a mail tool returned ok:true with a fresh message (dated after FRESH_AFTER_LABEL).
  let newestFresh = null;
  let sawStale = null;
  for (const result of mailResults) {
    if (result.value.ok !== true) continue;
    for (const date of messageDates(result.value)) {
      const epoch = Date.parse(date);
      if (Number.isFinite(epoch) && epoch > FRESH_AFTER_MS) {
        if (!newestFresh || epoch > Date.parse(newestFresh)) newestFresh = date;
      } else if (!sawStale) {
        sawStale = date;
      }
    }
  }
  if (newestFresh) return pass(newestFresh, answer);

  // 2. BLOCKED: any mail tool returned ok:false -- print its owner_step + code verbatim.
  const refusal = [...mailResults].reverse().find((r) => r.value.ok === false);
  if (refusal) return blocked(refusal.value.owner_step, refusal.value.code, answer);

  // 3. FAIL: everything else, with the most specific reason we can name.
  if (mailResults.length) {
    return failed(`read a message dated ${sawStale} (not after ${FRESH_AFTER_LABEL})`, answer);
  }
  if (offeredTools !== null && !mailOffered) {
    return failed(`${MAIL_SEARCH_TOOL} not offered`, answer);
  }
  const forbidden = usedForbiddenFallback(toolUses);
  if (forbidden) return failed(`agent ${forbidden}`, answer);
  const memda = mcpServers.find((s) => s.name === 'memda');
  if (memda && memda.status && memda.status !== 'connected') {
    return failed(`memda MCP server ${memda.status}`, answer);
  }
  if (meta.claudeError) return failed(`claude CLI error: ${oneLine(meta.claudeError)}`, answer);
  if (Number.isInteger(meta.claudeExitCode) && meta.claudeExitCode !== 0) {
    return failed(`claude exited with code ${meta.claudeExitCode}`, answer);
  }
  if (!toolUses.length && !results.length && !String(raw || '').trim()) {
    return failed('claude produced no stream-json output', answer);
  }
  return failed(`no ${MAIL_SEARCH_TOOL} call in transcript`, answer);
}

// ── process helpers ──────────────────────────────────────────────────────────────────────────────

function resolveNodeBin(repoRoot) {
  try {
    const script = binScript('node-bin.sh', __dirname, { root: repoRoot });
    const out = execFileSync(script, [], { encoding: 'utf8' }).trim();
    if (out) return out;
  } catch {
    /* expected: the pinned-node helper is unavailable; fall back to the running interpreter */
  }
  return process.execPath;
}

// Run one command to completion under a declared deadline (its own process group is killed on expiry),
// buffering the output. Returns { code, timedOut, stdout, stderr, error }.
function runBounded({ nodeBin, boundedPath, cmd, args, env, cwd, deadlineMs, label }) {
  return new Promise((resolve) => {
    const argv = [boundedPath, '--deadline-ms', String(deadlineMs), '--label', label, '--', cmd, ...args];
    let child;
    try {
      child = spawn(nodeBin, argv, { cwd, env, stdio: ['ignore', 'pipe', 'pipe'] });
    } catch (error) {
      resolve({ code: null, timedOut: false, stdout: '', stderr: '', error: String(error.message || error) });
      return;
    }
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk) => { stdout += chunk; });
    child.stderr.on('data', (chunk) => { stderr += chunk; });
    child.on('error', (error) => resolve({ code: null, timedOut: false, stdout, stderr, error: String(error.message || error) }));
    child.on('close', (code) => resolve({ code: code == null ? null : code, timedOut: code === 124 || code === 137, stdout, stderr, error: null }));
  });
}

// Start the dev instance (`bash tools/dev.sh --fresh`) wrapped in bounded.js, detached in its own group,
// so its lifetime is bounded and it can be stopped without touching this script. Returns the child plus
// a live output buffer the caller can scan for the "Dev CTM:" line.
function startDev({ nodeBin, boundedPath, devSh, env, cwd, deadlineMs }) {
  // Reach dev.sh through the platform seam (never a local shell-name literal); bounded.js runs the
  // seam's resolved command (`/bin/sh -c "<dev.sh> --fresh"` on POSIX), which honours dev.sh's shebang.
  const shell = userCommandInvocation([devSh, '--fresh'].map(quotePosix).join(' '));
  const argv = [boundedPath, '--deadline-ms', String(deadlineMs), '--label', 'gmail-live-proof:dev', '--', shell.file, ...shell.args];
  const child = spawn(nodeBin, argv, { cwd, env, stdio: ['ignore', 'pipe', 'pipe'], detached: true });
  const buf = { text: '' };
  const append = (chunk) => { buf.text += chunk; };
  child.stdout.on('data', append);
  child.stderr.on('data', append);
  child.on('error', (error) => { buf.text += `\n[gmail-live-proof] dev spawn error: ${error.message}\n`; });
  buf.child = child;
  return buf;
}

// Resolve the ports the dev launcher would pick, via its own `--print-config` (never starts anything).
function resolveDevPorts({ devSh, env, cwd }) {
  const shell = userCommandInvocation([devSh, '--print-config'].map(quotePosix).join(' '));
  const out = execFileSync(shell.file, shell.args, { encoding: 'utf8', env, cwd, timeout: 30000 });
  const read = (key) => {
    const match = new RegExp(`^${key}=(.*)$`, 'm').exec(out);
    return match ? match[1].trim() : null;
  };
  const ctmPort = Number(read('DEV_CTM_PORT'));
  const memdaPort = Number(read('DEV_MEMDA_PORT'));
  const dataDir = read('MEMDA_DEV_DIR');
  if (!Number.isInteger(ctmPort) || !Number.isInteger(memdaPort) || !dataDir) {
    throw new Error(`could not resolve dev ports from --print-config output: ${JSON.stringify(out)}`);
  }
  return { ctmPort, memdaPort, dataDir };
}

// Poll the CTM status endpoint until it answers 200 (or the child dies / the deadline passes).
function waitForDev({ ctmPort, devBuf, timeoutMs }) {
  return new Promise((resolve) => {
    const startedAt = Date.now();
    let done = false;
    const finish = (ok, reason) => {
      if (done) return;
      done = true;
      resolve({ ok, reason });
    };
    const tick = () => {
      if (done) return;
      if (devBuf.child && devBuf.child.exitCode !== null && devBuf.child.exitCode !== undefined) {
        finish(false, `dev launcher exited (code ${devBuf.child.exitCode})`);
        return;
      }
      if (Date.now() - startedAt > timeoutMs) {
        finish(false, `dev instance not ready within ${timeoutMs} ms`);
        return;
      }
      const req = http.get(`http://127.0.0.1:${ctmPort}/api/services/status`, (res) => {
        res.resume();
        if (res.statusCode === 200) finish(true, null);
        else setTimeout(tick, 1000);
      });
      req.on('error', () => setTimeout(tick, 1000));
      req.setTimeout(5000, () => { req.destroy(); setTimeout(tick, 1000); });
    };
    tick();
  });
}

// Release a dev child's stdio pipes and process handle so NOTHING it (or a grandchild that inherited
// its stdout/stderr -- e.g. the dev CTM/Memda that dev.sh backgrounds) holds can keep THIS process's
// event loop alive after the verdict. A surviving grandchild holding the pipe's write end is what made
// the script hang after the FAIL line; destroying our read end drops that ref, and
// unref() drops the process handle. Safe to call more than once and on a null child.
function releaseDevChild(child) {
  if (!child) return;
  try { if (child.stdout) child.stdout.destroy(); } catch {
    /* expected: the stream is already closed */
  }
  try { if (child.stderr) child.stderr.destroy(); } catch {
    /* expected: the stream is already closed */
  }
  try { child.unref(); } catch {
    /* expected: the handle was already released */
  }
}

// Stop the dev instance it started, through the sanctioned `bash tools/dev.sh --stop` path, then make
// sure the launched process group is gone (never an `lsof | xargs kill`).
function stopDev({ nodeBin, devSh, ctmPort, env, cwd, child }) {
  try {
    const shell = userCommandInvocation([devSh, '--stop', String(ctmPort)].map(quotePosix).join(' '));
    // killSignal SIGKILL, not the SIGTERM default: a `--stop` that ignores SIGTERM (its own launcher
    // trap forwards TERM and keeps running) would otherwise block execFileSync forever and re-create
    // the very hang this path exists to avoid. The bounded 60 s timeout then always lands.
    execFileSync(shell.file, shell.args, { env, cwd, timeout: 60000, killSignal: 'SIGKILL', stdio: 'ignore' });
  } catch {
    /* expected: --stop reports leftovers it could not clear -- the group kill below is the backstop */
  }
  try {
    if (child && child.pid) process.kill(-child.pid, 'SIGKILL');
  } catch {
    /* expected: the group already exited */
  }
  releaseDevChild(child);
}

// ── main ─────────────────────────────────────────────────────────────────────────────────────────

async function main() {
  let opts;
  try {
    opts = parseArgs(process.argv.slice(2));
    if (opts.help) { process.stdout.write(`${usageText()}\n`); return EXIT_PASS; }
    validateRequired(opts);
  } catch (error) {
    process.stderr.write(`${error.message}\n${usageText()}\n`);
    process.stdout.write(`FAIL: ${error.message}\n`);
    return EXIT_FAILED;
  }

  const refusal = refusePrimary(opts);
  if (refusal) {
    process.stderr.write(`${refusal}\n`);
    process.stdout.write(`FAIL: ${refusal}\n`);
    return EXIT_FAILED;
  }

  const repoRoot = path.resolve(__dirname, '..', '..', '..');
  const nodeBin = resolveNodeBin(repoRoot);
  const boundedPath = binScript('bounded.js', __dirname, { root: repoRoot });
  const devSh = binScript('dev.sh', __dirname, { root: repoRoot });
  const stdioJs = path.join(resolveAgentDir(__dirname, { root: repoRoot }), 'bin', 'memda-mcp-stdio.js');
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'gmail-live-proof-'));
  const outPath = opts.out ? path.resolve(opts.out) : path.join(os.tmpdir(), 'gmail-live-proof-answer.txt');

  let startedDev = false;
  let devChild = null;
  let devEnvForStop = null;
  let cleaned = false;
  const cleanup = () => {
    if (cleaned) return;
    cleaned = true;
    if (startedDev && !opts.keepDev) {
      process.stderr.write(`[gmail-live-proof] stopping dev instance on :${opts.ctmPort} ...\n`);
      stopDev({ nodeBin, devSh, ctmPort: opts.ctmPort, env: devEnvForStop, cwd: repoRoot, child: devChild });
    } else if (startedDev) {
      process.stderr.write(`[gmail-live-proof] --keep-dev: dev instance left running on :${opts.ctmPort} (stop it with: bash ${devSh} --stop ${opts.ctmPort})\n`);
    }
    // Also release on the --keep-dev path: the dev child runs on, but its inherited pipe must not keep
    // THIS process alive (the whole point of a promptly-exiting verdict script).
    releaseDevChild(devChild);
  };
  // The trap: stop the dev instance on every exit path (including a signal).
  process.on('exit', cleanup);
  for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) {
    process.on(signal, () => { cleanup(); process.exit(EXIT_FAILED); });
  }

  try {
    if (!opts.ctmPort) {
      process.stderr.write('[gmail-live-proof] resolving dev ports ...\n');
      const ports = resolveDevPorts({ devSh, env: process.env, cwd: repoRoot });
      opts.ctmPort = ports.ctmPort;
      opts.memdaPort = ports.memdaPort;
      opts.dataDir = ports.dataDir;

      devEnvForStop = { ...process.env, MEMDA_DEV_DIR: opts.dataDir };
      const startEnv = {
        ...process.env,
        DEV_CTM_PORT: String(opts.ctmPort),
        DEV_MEMDA_PORT: String(opts.memdaPort),
        MEMDA_DEV_DIR: opts.dataDir,
      };
      // Refuse again on the resolved ports: --print-config must never hand us a primary port.
      const resolvedRefusal = refusePrimary(opts);
      if (resolvedRefusal) throw new Error(resolvedRefusal);

      process.stderr.write(`[gmail-live-proof] starting dev instance (ctm:${opts.ctmPort} memda:${opts.memdaPort} data:${opts.dataDir}) ...\n`);
      const devBuf = startDev({ nodeBin, boundedPath, devSh, env: startEnv, cwd: repoRoot, deadlineMs: opts.devDeadlineMs });
      devChild = devBuf.child;
      startedDev = true;
      // The readiness wait never outlives the dev deadline (Math.min); the dev deadline default
      // (20 min) sits above the ready default (15 min), so neither silently truncates the other.
      const readyMs = Math.min(opts.devReadyMs, opts.devDeadlineMs);
      if (opts.devReadyMs > opts.devDeadlineMs) {
        process.stderr.write(`[gmail-live-proof] note: --dev-ready-ms ${opts.devReadyMs} exceeds --dev-deadline-ms ${opts.devDeadlineMs}; readiness is capped at ${readyMs} ms\n`);
      }
      const ready = await waitForDev({ ctmPort: opts.ctmPort, devBuf, timeoutMs: readyMs });
      if (!ready.ok) {
        process.stderr.write(`[gmail-live-proof] dev output tail:\n${devBuf.text.slice(-2000)}\n`);
        throw new Error(`dev instance failed to start: ${ready.reason}`);
      }
      process.stderr.write('[gmail-live-proof] dev instance ready\n');
    } else {
      process.stderr.write(`[gmail-live-proof] reusing dev instance (ctm:${opts.ctmPort} memda:${opts.memdaPort})\n`);
    }

    const mcpConfigPath = path.join(scratch, 'mcp.json');
    fs.writeFileSync(mcpConfigPath, `${JSON.stringify(claudeMcpConfig({ nodeBin, stdioJs, memdaPort: opts.memdaPort, dataDir: opts.dataDir }), null, 2)}\n`);

    const prompt = buildPrompt(opts.sender);
    // `--allowedTools` pre-approves the two MCP Gmail read tools, so a non-interactive `-p` run can
    // call them without a permission prompt (there is no TTY to answer one). It does NOT list
    // hub_exec/Bash, so the gws/hub_exec fallback stays out of reach of this proof (the
    // verdict parser still detects it defensively).
    const claudeArgs = [
      '-p', '--strict-mcp-config', '--mcp-config', mcpConfigPath,
      '--allowedTools', `mcp__memda__${MAIL_SEARCH_TOOL}`, `mcp__memda__${MAIL_READ_TOOL}`,
      '--output-format', 'stream-json', '--verbose',
    ];
    if (opts.model) claudeArgs.push('--model', opts.model);
    claudeArgs.push(prompt);

    // The claude child env is the repo's sandbox-CLI env (scrubbed PATH, no credential knobs). The
    // real HOME is kept so claude keeps its own login; nothing here logs in or out.
    const baseEnv = { HOME: process.env.HOME || os.homedir(), PATH: process.env.PATH || '', TERM: 'dumb' };
    const claudeEnv = buildSandboxCliEnv({ baseEnv, stateDir: scratch });

    process.stderr.write('[gmail-live-proof] running real `claude -p` session ...\n');
    const run = await runBounded({
      nodeBin, boundedPath, cmd: 'claude', args: claudeArgs, env: claudeEnv, cwd: scratch,
      deadlineMs: opts.sessionDeadlineMs, label: 'gmail-live-proof:claude',
    });

    const verdict = parseVerdict(run.stdout, { claudeExitCode: run.code, claudeError: run.error });
    const redactedOut = `${redactAddresses(verdict.answer)}\n`;
    try {
      fs.writeFileSync(outPath, redactedOut);
      process.stderr.write(`[gmail-live-proof] redacted answer written to ${outPath}\n`);
    } catch (error) {
      process.stderr.write(`[gmail-live-proof] warning: could not write --out file ${outPath}: ${error.message}\n`);
    }
    if (run.timedOut) process.stderr.write(`[gmail-live-proof] warning: claude run hit its ${opts.sessionDeadlineMs} ms deadline\n`);
    if (run.stderr) process.stderr.write(`[gmail-live-proof] claude stderr tail: ${oneLine(run.stderr).slice(-800)}\n`);

    process.stdout.write(`${verdict.line}\n`);
    return verdict.exitCode;
  } catch (error) {
    const reason = error && error.message ? error.message : String(error);
    process.stdout.write(`FAIL: ${reason}\n`);
    return EXIT_FAILED;
  } finally {
    cleanup();
  }
}

if (require.main === module) {
  main().then((code) => { process.exitCode = code; }, (error) => {
    process.stderr.write(`[gmail-live-proof] ${error && error.stack ? error.stack : error}\n`);
    process.exitCode = EXIT_FAILED;
  });
}

module.exports = {
  parseArgs,
  validateRequired,
  refusePrimary,
  buildPrompt,
  redactAddresses,
  claudeMcpConfig,
  parseVerdict,
  releaseDevChild,
  UsageError,
  DEFAULT_DEV_READY_MS,
  DEFAULT_DEV_DEADLINE_MS,
  PRIMARY_PORTS,
  FRESH_AFTER_MS,
  FRESH_AFTER_LABEL,
  MAIL_SEARCH_TOOL,
  MAIL_READ_TOOL,
  EXIT_PASS,
  EXIT_FAILED,
  EXIT_BLOCKED,
  main,
};
