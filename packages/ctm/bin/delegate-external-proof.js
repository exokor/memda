#!/usr/bin/env node
'use strict';

// The LIVE
// PROOF driver for delegation from leads CTM did not start.
//
// It runs a PLAIN `claude -p` lead (and, optionally, a plain `codex exec` lead) against a DEV
// CTM/Memda. Each lead is a normal CLI process, NOT started by CTM, with a scrubbed environment
// (so no CTM_*/MEMDA_*/CLAUDE*/CODEX* variable leaks in and the Memda MCP proxy falls back to the
// dev data dir's own `<data dir>/config.json` bearer). The lead delegates a trivial
// brief through the `memda` MCP server, waits with `memda_worker_wait`, and prints the results; this
// driver parses the lead's own transcript for those tool results, asks the dev CTM for the worker's
// `lead_posture`, and writes a receipt naming both worker ids, their `parent_ctm_session_id` values
// and the dev port. `<data dir>/config.json` is never written; no token is ever passed on a
// command line or written into the receipt (the proxy reads the file itself).
//
// The primary workbench (ports 3456/3457) is refused BEFORE anything is spawned, as is a
// data dir equal to `~/.memda/data`.
//
// usage:
//   node bin/delegate-external-proof.js --ctm-port <n> --memda-port <n> --data-dir <dir>
//        [--leads claude,codex] [--deadline-ms <ms>] [--out-dir <dir>]
//        [--codex-home <dir>] [--codex-sandbox workspace-write|danger-full-access]
//
// exit: 0 = every requested lead reached ok · 1 = a lead ran but did not reach ok or the
// run failed · 2 = usage/refusal (bad flag, missing required flag, or a primary-port / ~/.memda/data
// refusal -- nothing was spawned in that case).

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const { execFile, execFileSync } = require('node:child_process');

// The child env is built through the repo's ONE sandbox-CLI env builder: it rebuilds PATH from an
// allow-list and strips the credential knobs, and requiring it is what sanctions the real `claude` /
// `codex` invocations below (tools/real-cli-spawn-lint.js). The only env keys this driver hands it are
// the scrubbed base (HOME/PATH/TERM) -- never the caller's shell.
const { buildSandboxCliEnv } = require('@memda/shared/sandbox-cli-env');
// Every repo-root join for a renamed directory goes through the tree's own resolvers: the export
// renames this tree's `bin/` to `tools/` and `packages/agent/` to `packages/agent/`, so a literal segment
// would name a path the exported tree lacks (tools/repo-root-join-lint.js).
const { binScript, resolveAgentDir } = require('@memda/shared/repo-root');
const { linkFile } = require('@memda/shared/platform/link-primitives.js'); // POSIX symlink / win32 hardlink-or-copy choice

// The primary workbench ports: never contacted.
const PRIMARY_PORTS = Object.freeze([3456, 3457]);
const EXIT_OK = 0;
const EXIT_FAILED = 1;
const EXIT_USAGE = 2;
const DEFAULT_DEADLINE_MS = 25 * 60 * 1000;
// A lead's stream-json / --json transcript is buffered whole; a long lead can exceed node's 1 MiB
// default, so raise the cap (the run is already bounded by --deadline-ms and its process group).
const MAX_BUFFER = 64 * 1024 * 1024;
const LEAD_HARNESSES = Object.freeze(['claude', 'codex']);
const CODEX_SANDBOXES = Object.freeze(['workspace-write', 'danger-full-access']);
// The delegate result the trivial brief must produce: a started worker with an EXTERNAL parent.
const OK_EXECUTION_STATE = 'worker_started';
const OK_PARENT_RESOLUTION = 'external';
const OK_WAIT_STATUS = 'report_ready';
// The trivial brief the lead delegates (the worker writes one line into hello.txt and a report).
const LINE_PLACEHOLDER = 'live-proof-ok';

function usageText() {
  return [
    'usage: node bin/delegate-external-proof.js --ctm-port <n> --memda-port <n> --data-dir <dir>',
    '         [--leads claude,codex] [--deadline-ms <ms>] [--out-dir <dir>]',
    '         [--codex-home <dir>] [--codex-sandbox workspace-write|danger-full-access]',
  ].join('\n');
}

// ── arg parsing + refusals (pure) ────────────────────────────────────────────────────────────────

function parseArgs(argv) {
  const args = Array.isArray(argv) ? argv : [];
  const opts = {
    ctmPort: null,
    memdaPort: null,
    dataDir: null,
    leads: ['claude', 'codex'],
    deadlineMs: DEFAULT_DEADLINE_MS,
    outDir: null,
    codexHome: null,
    codexSandbox: 'workspace-write',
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
    if (arg === '--ctm-port') opts.ctmPort = intFlag('ctm-port', next());
    else if (arg === '--memda-port') opts.memdaPort = intFlag('memda-port', next());
    else if (arg === '--data-dir') opts.dataDir = next();
    else if (arg === '--leads') {
      const leads = String(next()).split(',').map((s) => s.trim()).filter(Boolean);
      if (!leads.length || leads.some((l) => !LEAD_HARNESSES.includes(l))) {
        throw new UsageError(`--leads must be a comma list of ${LEAD_HARNESSES.join('/')}`);
      }
      opts.leads = leads;
    } else if (arg === '--deadline-ms') opts.deadlineMs = intFlag('deadline-ms', next());
    else if (arg === '--out-dir') opts.outDir = next();
    else if (arg === '--codex-home') opts.codexHome = next();
    else if (arg === '--codex-sandbox') {
      const sandbox = next();
      if (!CODEX_SANDBOXES.includes(sandbox)) throw new UsageError(`--codex-sandbox must be ${CODEX_SANDBOXES.join('|')}`);
      opts.codexSandbox = sandbox;
    } else if (arg === '--help' || arg === '-h') opts.help = true;
    else throw new UsageError(`unknown argument: ${arg}`);
  }
  return opts;
}

class UsageError extends Error {}

// The refusal check. Pure -- it names the primary (or the protected data dir) and returns
// null when the target is safe. Called BEFORE any spawn.
function refusePrimary({ ctmPort, memdaPort, dataDir } = {}) {
  for (const port of [ctmPort, memdaPort]) {
    if (PRIMARY_PORTS.includes(port)) {
      return `refusing port ${port}: that is the primary CTM/Memda workbench (3456/3457), never a dev target`;
    }
  }
  if (typeof dataDir === 'string' && dataDir) {
    const resolved = path.resolve(dataDir);
    const protectedDir = path.join(os.homedir(), '.memda', 'data');
    if (resolved === path.resolve(protectedDir)) {
      return `refusing data dir ${resolved}: that is the live ~/.memda/data, never a dev data dir`;
    }
  }
  return null;
}

function validateRequired(opts) {
  const missing = [];
  if (opts.ctmPort === null) missing.push('--ctm-port');
  if (opts.memdaPort === null) missing.push('--memda-port');
  if (!opts.dataDir) missing.push('--data-dir');
  if (missing.length) throw new UsageError(`missing required flag(s): ${missing.join(', ')}`);
}

// ── transcript parsing (pure) ────────────────────────────────────────────────────────────────────

function asJson(value) {
  if (value && typeof value === 'object') return value;
  if (typeof value === 'string') {
    const text = value.trim();
    if (!text) return null;
    try {
      const parsed = JSON.parse(text);
      return parsed && typeof parsed === 'object' ? parsed : null;
    } catch {
      return null; /* expected: a non-JSON tool result carries no delegate/wait payload */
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

// Claude `--output-format stream-json`: one JSON event per line. Tool results come back as `user`
// events whose message.content holds `tool_result` blocks; the `tool_use` block (carrying the tool
// name) rides an earlier `assistant` event, so ids are mapped first.
function parseClaudeTranscript(raw) {
  const toolNames = new Map();
  const results = [];
  for (const line of String(raw || '').split('\n')) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    let event;
    try {
      event = JSON.parse(trimmed);
    } catch {
      continue; /* expected: a partial/non-JSON line advances nothing */
    }
    const content = event && event.message && Array.isArray(event.message.content) ? event.message.content : null;
    if (!content) continue;
    for (const block of content) {
      if (!block || typeof block !== 'object') continue;
      if (block.type === 'tool_use' && block.id) toolNames.set(block.id, String(block.name || ''));
      else if (block.type === 'tool_result') {
        results.push({ name: toolNames.get(block.tool_use_id) || '', value: asJson(toolResultText(block.content)) });
      }
    }
  }
  return selectResults(results);
}

// Codex `exec --json`: `item.completed` events whose item is an `mcp_tool_call`. The result carries
// `content[].text` and/or `structured_content`.
function codexToolValue(result) {
  if (!result || typeof result !== 'object') return null;
  if (result.structured_content && typeof result.structured_content === 'object') return result.structured_content;
  if (Array.isArray(result.content)) {
    const text = result.content.map((block) => (block && typeof block.text === 'string' ? block.text : '')).join('\n');
    const parsed = asJson(text);
    if (parsed) return parsed;
  }
  return asJson(result);
}

function parseCodexTranscript(raw) {
  const results = [];
  for (const line of String(raw || '').split('\n')) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    let event;
    try {
      event = JSON.parse(trimmed);
    } catch {
      continue; /* expected: a partial/non-JSON line advances nothing */
    }
    if (!event || event.type !== 'item.completed' || !event.item || event.item.type !== 'mcp_tool_call') continue;
    results.push({ name: String(event.item.tool || event.item.name || ''), value: codexToolValue(event.item.result) });
  }
  return selectResults(results);
}

// Pick the delegate result and the LAST wait result out of the tool results, preferring the tool
// name and falling back to the result shape (so a transcript that lost the assistant tool_use event
// still yields an answer).
function selectResults(results) {
  const named = (needle) => results.filter((r) => r.name.includes(needle));
  const delegateNamed = named('memda_delegate_implementation');
  const waitNamed = named('memda_worker_wait');
  const delegate = (delegateNamed.find((r) => r.value) || results.find((r) => r.value && r.value.execution_state) || null);
  const wait = (waitNamed.length ? waitNamed[waitNamed.length - 1] : null)
    || [...results].reverse().find((r) => r.value && typeof r.value.status === 'string')
    || null;
  return { delegate: delegate ? delegate.value : null, wait: wait ? wait.value : null };
}

// One lead is ok iff it started a worker under an EXTERNAL parent, the wait reached
// report_ready, and the report file the wait named actually exists.
function okVerdict(entry) {
  const delegate = (entry && entry.delegate) || null;
  const wait = (entry && entry.wait) || null;
  return Boolean(delegate)
    && delegate.execution_state === OK_EXECUTION_STATE
    && delegate.parent_resolution === OK_PARENT_RESOLUTION
    && Boolean(wait)
    && wait.status === OK_WAIT_STATUS
    && entry.report_file_exists === true;
}

// ── recipe construction (pure helpers) ───────────────────────────────────────────────────────────

function trivialBriefText(line) {
  return [
    '# Trivial live-proof brief',
    '',
    '## Objective',
    `Create the file \`hello.txt\` in the current directory containing exactly the line \`${line}\`.`,
    '',
    '## Files owned',
    '- `hello.txt`',
    '',
    '## Acceptance criteria',
    `- \`cat hello.txt\` prints \`${line}\`.`,
    '',
    '## Exact commands to run',
    '```sh',
    'cat hello.txt',
    '```',
    '',
    '## Out of scope',
    'Everything else.',
    '',
    '## Report path',
    '`{{report_path}}`',
    'Write exactly one line: done.',
    '',
  ].join('\n');
}

function leadPrompt({ briefPath, cwd }) {
  return [
    'Step 1: call the memda MCP tool memda_delegate_implementation with '
      + `{"brief_path":${JSON.stringify(briefPath)},"cwd":${JSON.stringify(cwd)},"agent":"claude","worker_profile":"implementation"} `
      + '(do NOT pass model or route). '
      + 'Step 2: if it returned a ctm_session_id, call the memda MCP tool memda_worker_wait with '
      + '{"ctm_session_id":"<that id>"} and repeat the wait until the status is terminal '
      + '(report_ready, failed or exited). Then print, verbatim, the full JSON of the delegate result '
      + 'and of the final wait result. Do nothing else; do not run shell commands and do not start sub-agents.',
  ].join('');
}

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

// The Codex home the lead runs under: a config.toml pointing at the same dev Memda MCP server plus
// a trusted project for the scratch dir, and an auth.json symlink to the real ~/.codex/auth.json.
function codexConfigToml({ nodeBin, stdioJs, memdaPort, dataDir, scratch }) {
  return [
    '[mcp_servers."memda"]',
    `command = ${JSON.stringify(nodeBin)}`,
    `args = [${JSON.stringify(stdioJs)}]`,
    'tool_timeout_sec = 600',
    'startup_timeout_sec = 60',
    `env = { MEMDA_PORT = ${JSON.stringify(String(memdaPort))}, MEMDA_DATA_DIR = ${JSON.stringify(dataDir)} }`,
    '',
    `[projects.${JSON.stringify(scratch)}]`,
    'trust_level = "trusted"',
    '',
  ].join('\n');
}

// Merge the proof's two tables into an existing config.toml: every other line is kept, and only the
// `[mcp_servers."memda"]` table and this scratch dir's `[projects."<scratch>"]` table are replaced
// (or appended). A table runs from its header to the next `[` header line.
function mergeCodexConfigToml(existing, ours) {
  const headerOf = (line) => (/^\s*\[/.test(line) ? line.trim() : null);
  const oursLines = String(ours).split('\n');
  const replaced = new Set(oursLines.map(headerOf).filter(Boolean));
  const kept = [];
  let skipping = false;
  for (const line of String(existing || '').split('\n')) {
    const header = headerOf(line);
    if (header) skipping = replaced.has(header);
    if (!skipping) kept.push(line);
  }
  while (kept.length && kept[kept.length - 1].trim() === '') kept.pop();
  return (kept.length ? `${kept.join('\n')}\n\n` : '') + ours;
}

// The Codex home a lead must use so the dev CTM can read its rollout: tools/dev.sh exports
// CODEX_HOME=<data dir>/codex for the dev CTM, and CTM reads a Codex lead's rollout from its OWN
// CODEX_HOME (lib/codex-paths.js codexHome). Returns { dir, shared }.
function defaultCodexHome(dataDir, existsSync = fs.existsSync) {
  const dir = path.join(dataDir, 'codex');
  return existsSync(dir) ? { dir, shared: true } : { dir: null, shared: false };
}

// ── process helpers ──────────────────────────────────────────────────────────────────────────────

// The pinned node, from the repo's own tools/node-bin.sh, falling back to this process's node. The
// script is executed DIRECTLY (its own `#!/bin/bash` shebang picks the interpreter), so this file
// carries no POSIX shell literal of its own -- that choice belongs to the script header and the
// packages/shared/platform/ seam, never to a caller (platform-seam-lint pattern 11, the "shell" seam).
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

// Run one lead to completion under a deadline, killing its whole process group on expiry. execFile
// (never spawn/fork) keeps this a plain dev tool: no process-role stabilization surface is declared.
function runLead({ file, argv, cwd, env, deadlineMs }) {
  return new Promise((resolve) => {
    let settled = false;
    let timedOut = false;
    let timer = null;
    const finish = (payload) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      resolve(payload);
    };
    let child;
    try {
      child = execFile(file, argv, { cwd, env, maxBuffer: MAX_BUFFER, detached: true }, (error, stdout, stderr) => {
        finish({
          code: error && typeof error.code === 'number' ? error.code : (error ? null : 0),
          timedOut,
          stdout: stdout || '',
          stderr: stderr || '',
          error: error ? String(error.message || error) : null,
        });
      });
    } catch (error) {
      finish({ code: null, timedOut: false, stdout: '', stderr: '', error: String(error.message || error) });
      return;
    }
    // execFile opens a stdin pipe; ending it gives the child EOF (the /dev/null the recipe wants),
    // so a CLI that would otherwise wait on stdin proceeds.
    if (child.stdin && typeof child.stdin.end === 'function') child.stdin.end();
    /* deadline-exempt: this is the caller's whole-run budget (--deadline-ms); on expiry it kills the child's process group -- not an independently invented inner wait */
    timer = setTimeout(() => {
      if (settled) return;
      timedOut = true;
      try {
        if (child.pid) process.kill(-child.pid, 'SIGKILL'); // the child's own process group
      } catch {
        try { child.kill('SIGKILL'); } catch { /* expected: the group is already gone */ }
      }
    }, deadlineMs);
  });
}

function httpGetJson(url, token) {
  return new Promise((resolve) => {
    const req = http.get(url, { headers: token ? { Authorization: `Bearer ${token}` } : {} }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        try {
          resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));
        } catch {
          resolve(null); /* expected: a non-JSON body leaves no posture */
        }
      });
    });
    req.on('error', () => resolve(null));
    req.setTimeout(15000, () => { req.destroy(); resolve(null); }); /* deadline-exempt: a bounded HTTP read for one dev status lookup, not a recovery/retry timer */
  });
}

// ── main ─────────────────────────────────────────────────────────────────────────────────────────

function readToken(dataDir) {
  try {
    const parsed = JSON.parse(fs.readFileSync(path.join(dataDir, 'config.json'), 'utf8'));
    return typeof parsed.token === 'string' ? parsed.token : '';
  } catch {
    return ''; /* expected: no/unreadable config.json -> no bearer for the status read */
  }
}

async function runOneLead({ harness, opts, repoRoot, nodeBin, stdioJs, token }) {
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'delegate-ext-proof-'));
  execFileSync('git', ['init', '-q'], { cwd: scratch });
  const briefPath = path.join(scratch, 'brief.md');
  fs.writeFileSync(briefPath, trivialBriefText(LINE_PLACEHOLDER));
  const prompt = leadPrompt({ briefPath, cwd: scratch });

  const baseEnv = { HOME: process.env.HOME || os.homedir(), PATH: process.env.PATH || '', TERM: 'dumb' };
  const leadEnv = buildSandboxCliEnv({ baseEnv, stateDir: scratch });

  let transcript = '';
  let argv;
  let env = leadEnv;
  let codexHomeUsed = null;
  if (harness === 'claude') {
    const mcpConfigPath = path.join(scratch, 'mcp.json');
    fs.writeFileSync(mcpConfigPath, JSON.stringify(claudeMcpConfig({ nodeBin, stdioJs, memdaPort: opts.memdaPort, dataDir: opts.dataDir }), null, 2));
    argv = [
      '-p', '--strict-mcp-config', '--mcp-config', mcpConfigPath,
      '--allowedTools', 'mcp__memda__memda_delegate_implementation mcp__memda__memda_worker_wait mcp__memda__memda_worker_status',
      '--output-format', 'stream-json', '--verbose', prompt,
    ];
  } else {
    let codexHome = opts.codexHome ? path.resolve(opts.codexHome) : defaultCodexHome(opts.dataDir).dir;
    if (!codexHome) {
      codexHome = fs.mkdtempSync(path.join(scratch, 'codex-home-'));
      process.stderr.write(`[delegate-external-proof] warning: ${path.join(opts.dataDir, 'codex')} does not exist; the dev CTM will not see this lead's rollout, so its posture reads as confined (no_turn_context)\n`);
    }
    codexHomeUsed = codexHome;
    fs.mkdirSync(codexHome, { recursive: true });
    const configPath = path.join(codexHome, 'config.toml');
    const existingConfig = fs.existsSync(configPath) ? fs.readFileSync(configPath, 'utf8') : '';
    fs.writeFileSync(configPath, mergeCodexConfigToml(existingConfig, codexConfigToml({ nodeBin, stdioJs, memdaPort: opts.memdaPort, dataDir: opts.dataDir, scratch })));
    const realAuth = path.join(os.homedir(), '.codex', 'auth.json');
    const leadAuth = path.join(codexHome, 'auth.json');
    try {
      if (fs.existsSync(realAuth) && !fs.existsSync(leadAuth)) linkFile(realAuth, leadAuth);
    } catch {
      /* expected: an existing link or a missing real auth file is not fatal to the recipe */
    }
    env = { ...leadEnv, CODEX_HOME: codexHome };
    argv = ['exec', '-s', opts.codexSandbox, '--skip-git-repo-check', '--json', prompt];
  }

  const result = await runLead({ file: harness === 'claude' ? 'claude' : 'codex', argv, cwd: scratch, env, deadlineMs: opts.deadlineMs });
  transcript = result.stdout;
  const parsed = harness === 'claude' ? parseClaudeTranscript(transcript) : parseCodexTranscript(transcript);

  const wait = parsed.wait || null;
  const reportPath = wait && typeof wait.report_path === 'string' ? wait.report_path : null;
  const reportFileExists = reportPath ? fs.existsSync(reportPath) : false;
  const helloPath = path.join(scratch, 'hello.txt');
  const helloTxt = fs.existsSync(helloPath) ? fs.readFileSync(helloPath, 'utf8') : null;

  let leadPosture = null;
  const workerId = parsed.delegate && parsed.delegate.ctm_session_id ? String(parsed.delegate.ctm_session_id) : null;
  if (workerId) {
    const status = await httpGetJson(
      `http://127.0.0.1:${opts.ctmPort}/api/sessions/${encodeURIComponent(workerId)}/worker-status`,
      token,
    );
    leadPosture = status && status.lead_posture ? status.lead_posture : null;
  }

  const entry = {
    harness,
    ...(harness === 'codex' ? { codex_sandbox: opts.codexSandbox, codex_home: codexHomeUsed } : {}),
    delegate: parsed.delegate ? {
      execution_state: parsed.delegate.execution_state ?? null,
      ctm_session_id: parsed.delegate.ctm_session_id ?? null,
      parent_ctm_session_id: parsed.delegate.parent_ctm_session_id ?? null,
      parent_resolution: parsed.delegate.parent_resolution ?? null,
      route: parsed.delegate.route ?? null,
      model: parsed.delegate.model ?? null,
    } : null,
    wait: wait ? {
      status: wait.status ?? null,
      woke_on: wait.woke_on ?? null,
      report_path: wait.report_path ?? null,
      failure: wait.failure ?? null,
    } : null,
    report_file_exists: reportFileExists,
    hello_txt: helloTxt,
    lead_posture: leadPosture,
    lead_exit: { code: result.code, timed_out: result.timedOut, error: result.error },
    scratch_dir: scratch,
  };
  entry.ok = okVerdict(entry);
  return entry;
}

async function main() {
  let opts;
  try {
    opts = parseArgs(process.argv.slice(2));
    if (opts.help) { process.stdout.write(`${usageText()}\n`); return EXIT_OK; }
    validateRequired(opts);
  } catch (error) {
    process.stderr.write(`${error.message}\n${usageText()}\n`);
    return EXIT_USAGE;
  }

  // Refuse the primary and the live data dir BEFORE spawning anything.
  const refusal = refusePrimary(opts);
  if (refusal) {
    process.stderr.write(`${refusal}\n`);
    return EXIT_USAGE;
  }

  const repoRoot = path.resolve(__dirname, '..', '..', '..');
  const nodeBin = resolveNodeBin(repoRoot);
  const stdioJs = path.join(resolveAgentDir(__dirname, { root: repoRoot }), 'bin', 'memda-mcp-stdio.js');
  const token = readToken(opts.dataDir);

  const leads = [];
  for (const harness of opts.leads) {
    process.stdout.write(`[delegate-external-proof] running ${harness} lead against ctm:${opts.ctmPort} memda:${opts.memdaPort} ...\n`);
    const entry = await runOneLead({ harness, opts, repoRoot, nodeBin, stdioJs, token });
    leads.push(entry);
    process.stdout.write(`[delegate-external-proof] ${harness} lead: ok=${entry.ok}\n`);
  }

  const outDir = opts.outDir ? path.resolve(opts.outDir) : fs.mkdtempSync(path.join(os.tmpdir(), 'delegate-ext-receipt-'));
  fs.mkdirSync(outDir, { recursive: true });
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const receiptPath = path.join(outDir, `delegate-external-proof-${stamp}.json`);
  const ok = leads.length > 0 && leads.every((lead) => lead.ok === true);
  const receipt = {
    v: 1,
    ctm_port: opts.ctmPort,
    memda_port: opts.memdaPort,
    data_dir: path.resolve(opts.dataDir),
    at: new Date().toISOString(),
    leads,
    ok,
  };
  fs.writeFileSync(receiptPath, `${JSON.stringify(receipt, null, 2)}\n`);
  process.stdout.write(`[delegate-external-proof] receipt: ${receiptPath}\n`);
  process.stdout.write(`[delegate-external-proof] ok=${ok}\n`);
  return ok ? EXIT_OK : EXIT_FAILED;
}

if (require.main === module) {
  main().then((code) => { process.exitCode = code; }, (error) => {
    process.stderr.write(`[delegate-external-proof] ${error && error.stack ? error.stack : error}\n`);
    process.exitCode = EXIT_FAILED;
  });
}

module.exports = {
  parseArgs,
  refusePrimary,
  validateRequired,
  parseClaudeTranscript,
  parseCodexTranscript,
  selectResults,
  okVerdict,
  trivialBriefText,
  leadPrompt,
  claudeMcpConfig,
  codexConfigToml,
  mergeCodexConfigToml,
  defaultCodexHome,
  UsageError,
  PRIMARY_PORTS,
  LINE_PLACEHOLDER,
  EXIT_OK,
  EXIT_FAILED,
  EXIT_USAGE,
  main,
};
