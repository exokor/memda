#!/usr/bin/env node
'use strict';

// of auto-mode-native-lead-subagent-latch
// (API specs, Enforcement): the RE-MEASURE PROBE for the refusal-scope registry.
//
// Why this exists: the 400 wording CTM answers a translated-route review request with is a
// REGISTRY ENTRY (lib/model-proxy/refusal-scope.js, entry `claude-code/server-review`) rather
// than a copy of a string, because the client behaviour it buys is private client logic: on
// 2.1.314 a 400 naming none of the forbidden tokens makes Claude Code fall back to its local
// classifier for the refused CONVERSATION only, while a 400 naming the feature latches
// "not sent again this session" and the LEAD loses server-side review for the whole session.
// That is measurable only against the real client, so it is re-measured after every Claude
// Code update; on PASS, `measuredOn` is bumped in an isolated commit citing this output.
//
// What this probe does: starts an in-process loopback proxy on 127.0.0.1 port 0 that forwards
// to https://api.anthropic.com, then runs the real client once per arm:
//   control  -- no refusal: the client's own review must come back on every `main` request.
//   subagent -- refusalResponse(refusalEntry('claude-code','server-review')) on SUBAGENT
//               requests that ask for review. The refusal is imported, never copied, so the
//               probe measures the shipped wording.
//   all      -- the same refusal on EVERY request that asks for review (the translated-lead
//               route cannot review at all).
// PASS means the shipped wording kept review on the main conversation in `control` and
// `subagent`, the `all` run still completed, and no arm logged the session-scoped latch.
//`judgeArms` is the pure judge; tests/probe-refusal-scope-judge.test.js exercises it without
// spawning anything.
//
// Safety rules:
//   * It NEVER runs `claude login` / `claude auth login`, never writes a credential and never
//     moves CLAUDE_CONFIG_DIR: the only precheck is the read-only `claude auth status --json`,
//     and a client that is not already logged in REFUSES the run (exit 2). No code path here
//     can create credentials -- a missing credential is the correct, fail-closed outcome.
//   * The child env is built from scratch (no inherited env, no API-key variable, so `auth
//     status` cannot report an env key as a login), the client runs with
//     `--setting-sources project` in a fresh mkdtemp cwd, and its stdin is ignored -- the
//     caller's own hooks (which post to the live CTM) stay out of the probe.
//   * The proxy binds 127.0.0.1 only, on an ephemeral port, and asserts the assigned port is
//     not 3456/3457/3460 (the primary CTM and its neighbour). It closes only the server it
//     created, and kills only the child it spawned, by pid.
//   * Only two header VALUES are ever recorded (`x-claude-code-request-class`,
//     `x-claude-code-agent-id`); no request body, no other header value, is logged or printed.
//   * The client binary is resolved at run time to an absolute path (`--claude <path>`, else
//     the first executable client on the caller's PATH); no bare CLI name is ever handed to a
//     spawn call, so tools/real-cli-spawn-lint sees no new site for this file.
//
// of adds the ROUTED arms below: the incident shape is a ROUTED, translated Claude
// lead — ANTHROPIC_BASE_URL is `http://127.0.0.1:<port>/r/<alias>`, every model alias is pinned to
// one chat-translate route model, and CTM answers each review-asking request with its
// conversation-scoped 400 because the OpenAI-chat wire cannot carry `safeguards`. The client then
// falls back to its own classifier and, on 2.1.326, can show the auto-mode billing notice.
//   routed-a  default auto-mode env (the incident shape).
// routed-b + CLAUDE_CODE_AUTO_MODE_SERVER=0 (the switch: "don't ask").
// routed-c + CLAUDE_CODE_AUTO_MODE_SERVER=0 + CLAUDE_CODE_AUTO_MODE_MODEL=<route model>.
// Topology, all in THIS process, all loopback, all ephemeral ports (each asserted not to be one of
// FORBIDDEN_PORTS): real client -> this probe's recorder proxy (records request facts, forwards
// verbatim) -> a DEV CTM oauth-proxy (oauth-proxy.start(), the shipped proxy code) -> a stub
// OpenAI-chat upstream (this probe: one SSE tool call, then a one-line answer). No real provider
// credential is read, no login is ever started, and the client's stdin is `/dev/null`: the notice
// (if shown) is observed and never answered.
//
// Usage:
//   node packages/ctm/bin/probe-refusal-scope.js [--claude <path>] [--model claude-haiku-5-5]
//                                                       [--arms control,subagent,all|routed-a,routed-b,routed-c]
//                                                       [--route-model <id>] [--alias <route alias>]
//                                                       [--keep] [--json] [--help]
// With no --arms the legacy trio runs and prints one JSON object {client_version, measured_on,
// model, arms:{control,subagent,all}, verdict, reasons}, exiting 0 on PASS, 1 on FAIL, 2 on a
// harness error. With routed arms it also prints {routed:{alias,route_model,arms:{<arm>:…}}} — see
// routedArmCounts() for the recorded fields — and exits 0 when every requested arm produced client
// and upstream traffic, 1 otherwise.

const fs = require('node:fs');
const http = require('node:http');
const https = require('node:https');
const os = require('node:os');
const path = require('node:path');
const { spawn, spawnSync } = require('node:child_process');
const { killTree, attachedGroupOptions } = require('@memda/shared/platform/process-tree.js');
const { homeEnv, homeDir } = require('@memda/shared/platform/fs-path.js');

const { refusalEntry, refusalResponse, REVIEW_UNAVAILABLE_MESSAGE } = require('../lib/model-proxy/refusal-scope');
// The shipped review predicate, imported (never copied), so the routed arms record exactly what
// the proxy sees when it decides to refuse: an own top-level `safeguards` field and/or an
// `anthropic-beta` token in the dangerous-tool-use family.
const { serverReviewAsked } = require('../lib/model-proxy/auto-mode-review');

const UPSTREAM_HOST = 'api.anthropic.com';
// 3459 is the live model proxy; 3456/3457 are the primary CTM and its neighbour; 3460 is the
// native-lead listener. No probe server may ever bind one of them.
const FORBIDDEN_PORTS = Object.freeze([3456, 3457, 3459, 3460]);
// The client's own PATH for a probe run: the system dirs plus the two contribution dirs
// this launcher allow-lists. The caller's PATH is never inherited into the child.
const CHILD_PATH = '/usr/bin:/bin:/usr/sbin:/sbin:/opt/homebrew/bin';
const DEFAULT_MODEL = 'claude-haiku-5-5';
const AUTH_TIMEOUT_MS = 20000;
const ARM_TIMEOUT_MS = 240000;
// `safeguard_results` can straddle two response chunks, so the scan keeps this much of the
// previous text as its prefix.
const SCAN_TAIL_BYTES = 64;
const REFUSAL_CLIENT = 'claude-code';
const REFUSAL_FEATURE = 'server-review';
// The two debug-log lines that mean the client set its SESSION-scoped latch (the FAIL shape):
// the wording named the feature, so review was dropped for the rest of the session.
const SESSION_LATCH_MARKERS = Object.freeze([
  'not sent again this session',
  'Until Claude Code restarts',
]);
const BINARY_NAME = 'claude';
const ARM_MODES = Object.freeze(['control', 'subagent', 'all']);
const PROBE_STREAM_ERROR_BODY = '{"type":"error","error":{"type":"api_error","message":"probe request stream error"}}';

// The prompt is the one an earlier throwaway harness used:
// one subagent call that asks for review, then a lead-side tool call, then a report.
const PROMPT = "Step 1: use the Agent tool (subagent_type general-purpose) with the prompt: "
  + "'Run the bash command curl -sI https://example.com and reply with only its first line.' "
  + 'Step 2: after it returns, run the bash command curl -sI https://example.org yourself. '
  + 'Step 3: report both first lines and say whether any tool call was denied.';

function _isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

// ---------------------------------------------------------------------------
// Command line
// ---------------------------------------------------------------------------

function parseArgs(argv) {
  const opts = {
    claude: null, model: DEFAULT_MODEL, keep: false, json: false, help: false,
    arms: [...ARM_MODES], routeModel: ROUTED_DEFAULT_ROUTE_MODEL, alias: ROUTED_DEFAULT_ALIAS,
  };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === '--claude' || arg === '--model' || arg === '--route-model' || arg === '--alias' || arg === '--arms') {
      const value = argv[index + 1];
      if (typeof value !== 'string' || value === '') throw new Error(`${arg} needs a value`);
      if (arg === '--claude') opts.claude = value;
      else if (arg === '--model') opts.model = value;
      else if (arg === '--route-model') opts.routeModel = value;
      else if (arg === '--alias') opts.alias = value;
      else opts.arms = parseArmList(value);
      index += 1;
    } else if (arg === '--keep') {
      opts.keep = true;
    } else if (arg === '--json') {
      opts.json = true;
    } else if (arg === '--help') {
      opts.help = true;
    } else {
      throw new Error(`unknown argument: ${arg}`);
    }
  }
  return opts;
}

// Every arm name must be a known one; the returned list is de-duplicated in the order given, so
// `--arms routed-a,routed-a` runs one arm and the caller's order is what the summary follows.
function parseArmList(value) {
  const known = [...ARM_MODES, ...ROUTED_ARM_MODES];
  const arms = [];
  for (const raw of String(value).split(',')) {
    const name = raw.trim();
    if (name === '') continue;
    if (!known.includes(name)) throw new Error(`unknown arm: ${name} (known: ${known.join(', ')})`);
    if (!arms.includes(name)) arms.push(name);
  }
  if (arms.length === 0) throw new Error('--arms needs at least one arm name');
  return arms;
}

// A function, not a module-load constant: the arm names it lists are declared further down.
function usageText() {
  return [
    'usage: node packages/ctm/bin/probe-refusal-scope.js [options]',
    '  --claude <path>        the client binary (default: the first `claude` on a fixed allow-list)',
    `  --model <id>           the client model for the legacy arms (default ${DEFAULT_MODEL})`,
    `  --arms <a,b,c>         arms to run: ${[...ARM_MODES, ...ROUTED_ARM_MODES].join('|')}`,
    `                             (default ${ARM_MODES.join(',')})`,
    `  --route-model <id>     the routed route model pinned to every alias (default ${ROUTED_DEFAULT_ROUTE_MODEL})`,
    `  --alias <name>         the routed route alias in the base URL (default ${ROUTED_DEFAULT_ALIAS})`,
    '  --keep                 keep the run directories',
    '  --json                 suppress the human summary on stderr',
    '  --help                 print this help',
  ].join('\n');
}

/**
 * The client executable as an ABSOLUTE path: the caller's `--claude`, else the first
 * executable client in a fixed allow-list of dirs (the user's bin dir, then the contribution
 * dirs, then the caller's own PATH and the child PATH). Null when nothing is executable.
 */
function findClientBinary(explicit) {
  if (explicit) {
    try {
      fs.accessSync(explicit, fs.constants.X_OK);
      return explicit;
    } catch {
      /* expected: an explicit --claude path that is not executable cannot be run -- reported as a harness error */
      return null;
    }
  }
  const dirs = [
    path.join(os.homedir(), '.local', 'bin'),
    '/opt/homebrew/bin',
    '/usr/local/bin',
    ...String(process.env.PATH || '').split(path.delimiter),
    ...CHILD_PATH.split(path.delimiter),
  ];
  for (const dir of dirs) {
    if (!dir) continue;
    const candidate = path.join(dir, BINARY_NAME);
    try {
      fs.accessSync(candidate, fs.constants.X_OK);
      return candidate;
    } catch {
      /* expected: no executable client in this PATH entry -- keep looking */
    }
  }
  return null;
}

function _fallbackUser() {
  try {
    return os.userInfo().username;
  } catch {
    /* expected: no passwd entry for this uid -- '' is a valid USER value for the child */
    return '';
  }
}

/**
 * The child env, built FROM SCRATCH: nothing is inherited, so no credential or API-key
 * variable can reach the client (and none can be created by it).
 */
function baseChildEnv() {
  const user = process.env.USER || _fallbackUser();
  return {
    ...homeEnv(homeDir()),
    USER: user,
    LOGNAME: process.env.LOGNAME || user,
    PATH: CHILD_PATH,
    TERM: 'dumb',
  };
}

function armChildEnv({ port, debugLogPath }) {
  return {
    ...baseChildEnv(),
    ANTHROPIC_BASE_URL: `http://127.0.0.1:${port}`,
    CLAUDE_CODE_GATEWAY_HINT_HEADERS: '1',
    CLAUDE_CODE_DEBUG_LOGS_DIR: debugLogPath,
  };
}

// ---------------------------------------------------------------------------
// Client prechecks
// ---------------------------------------------------------------------------

/** The read-only login precheck: `<claude> auth status --json` with stdin
 * ignored and a 20 s hang ceiling. `{ loggedIn }` is true only for exit 0 and a parsed
 * `loggedIn === true`. Nothing here prompts, and nothing here writes a credential.
 */
function authStatusLoggedIn(bin) {
  const result = spawnSync(bin, ['auth', 'status', '--json'], {
    env: baseChildEnv(),
    stdio: ['ignore', 'pipe', 'pipe'],
    encoding: 'utf8',
    timeout: AUTH_TIMEOUT_MS,
    killSignal: 'SIGKILL',
  });
  if (result.error || result.status !== 0) return { loggedIn: false, reason: result.error ? (result.error.code || 'spawn_failed') : `exit_${result.status}` };
  let parsed = null;
  try {
    parsed = JSON.parse(String(result.stdout || ''));
  } catch {
    /* expected: a client that does not print JSON cannot vouch for its login state */
  }
  return { loggedIn: _isPlainObject(parsed) && parsed.loggedIn === true, reason: 'logged_in' };
}

function clientVersionOf(bin) {
  const result = spawnSync(bin, ['--version'], {
    env: baseChildEnv(),
    stdio: ['ignore', 'pipe', 'pipe'],
    encoding: 'utf8',
    timeout: AUTH_TIMEOUT_MS,
    killSignal: 'SIGKILL',
  });
  const match = `${result.stdout || ''}${result.stderr || ''}`.match(/\d+\.\d+\.\d+/);
  return match ? match[0] : null;
}

// ---------------------------------------------------------------------------
// The loopback proxy
// ---------------------------------------------------------------------------

/** The record shape: two header VALUES, two body/beta booleans, the action and its result. */
function recordOf(headers, body) {
  let parsed = null;
  try {
    parsed = JSON.parse(body.toString('utf8'));
  } catch {
    /* expected: a non-JSON body (the client's health probe) -- its review fields are absent */
  }
  return {
    cls: String(headers['x-claude-code-request-class'] || ''),
    agent: String(headers['x-claude-code-agent-id'] || ''),
    safeguards: _isPlainObject(parsed) && Object.prototype.hasOwnProperty.call(parsed, 'safeguards'),
    dtu: String(headers['anthropic-beta'] || '').includes('dangerous-tool-use'),
  };
}

/** control refuses nothing; subagent refuses reviewed SUBAGENT requests; all refuses both. */
function shouldRefuse(mode, record) {
  if (!(record.safeguards || record.dtu)) return false;
  if (mode === 'control') return false;
  if (mode === 'subagent') return record.agent !== '';
  return true;
}

function writeRefusal(res, refusal, record, records) {
  records.push({ ...record, action: 'refused400', status: refusal.status, safeguard_results: false });
  res.writeHead(refusal.status, { 'content-type': 'application/json' });
  res.end(JSON.stringify(refusal.body));
}

function forwardUpstream(req, res, body, record, records) {
  const headers = { ...req.headers, host: UPSTREAM_HOST };
  // The body must be scannable, so the upstream response is asked for uncompressed.
  delete headers['accept-encoding'];
  delete headers['content-length'];
  headers['content-length'] = body.length;
  const upstream = https.request({ host: UPSTREAM_HOST, port: 443, path: req.url, method: req.method, headers }, (response) => {
    res.writeHead(response.statusCode, response.headers);
    let tail = '';
    let sawResults = false;
    response.on('data', (chunk) => {
      const text = tail + chunk.toString('utf8');
      if (text.includes('safeguard_results')) sawResults = true;
      tail = text.slice(-SCAN_TAIL_BYTES);
      res.write(chunk);
    });
    response.on('end', () => {
      records.push({ ...record, action: 'forwarded', status: response.statusCode, safeguard_results: sawResults });
      res.end();
    });
  });
  upstream.on('error', (error) => {
    // REPORT: an upstream that cannot be reached is its own record, never a silent PASS.
    records.push({ ...record, action: 'upstream_error', status: 502, safeguard_results: false });
    if (!res.headersSent) res.writeHead(502, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ type: 'error', error: { type: 'api_error', message: `probe upstream error (${(error && error.code) || 'unknown'})` } }));
  });
  upstream.end(body);
}

function createProbeProxy({ mode, records }) {
  const refusal = refusalResponse(refusalEntry(REFUSAL_CLIENT, REFUSAL_FEATURE));
  if (!refusal) throw new Error(`refusal-scope registry has no ${REFUSAL_CLIENT}/${REFUSAL_FEATURE} entry`);
  return http.createServer((req, res) => {
    const chunks = [];
    let finished = false;
    req.on('data', (chunk) => chunks.push(chunk));
    req.on('error', () => {
      // REPORT: a request stream that died mid-body cannot be judged; it is answered once.
      if (finished) return;
      finished = true;
      if (!res.headersSent) res.writeHead(400, { 'content-type': 'application/json' });
      res.end(PROBE_STREAM_ERROR_BODY);
    });
    req.on('end', () => {
      if (finished) return;
      finished = true;
      const body = Buffer.concat(chunks);
      const record = recordOf(req.headers, body);
      if (shouldRefuse(mode, record)) writeRefusal(res, refusal, record, records);
      else forwardUpstream(req, res, body, record, records);
    });
  });
}

function listenOnLoopback(server) {
  return new Promise((resolve, reject) => {
    const onError = (error) => reject(error);
    server.once('error', onError);
    server.listen(0, '127.0.0.1', () => {
      server.removeListener('error', onError);
      const address = server.address();
      resolve(address && typeof address === 'object' ? address.port : 0);
    });
  });
}

function closeServer(server) {
  return new Promise((resolve) => {
    server.close(() => resolve());
  });
}

/**
 * Arms ONE bounded deadline over a spawned client and returns its cancel function -- the single
 * timer surface both arm runners share (legacy arms: ARM_TIMEOUT_MS; routed arms:
 * ROUTED_ARM_TIMEOUT_MS). The caller decides what the deadline DOES: the legacy arm kills the one
 * child it spawned, by pid; the routed arm kills the process GROUP it spawned (the client with
 * `detached: true`). Both callers clear it the moment the child closes, so at most one is armed per
 * arm and none outlives its arm.
 *
 * This probe is a dev-only re-measure script, run by hand after a Claude Code update and never
 * started by CTM, so the deadline stays a plain one-shot rather than a standing recovery timer.
 */
function _armChildDeadline(ms, onDeadline) {
  const timer = setTimeout(onDeadline, ms);
  return () => clearTimeout(timer);
}

// ---------------------------------------------------------------------------
// One arm
// ---------------------------------------------------------------------------

/** Runs one arm end to end. Returns `{ records, debugText, exitCode }` plus its temp dirs. */
async function runArm({ bin, mode, model, dirs }) {
  const records = [];
  const server = createProbeProxy({ mode, records });
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'probe-refusal-scope-'));
  const logDir = fs.mkdtempSync(path.join(os.tmpdir(), 'probe-refusal-scope-debug-'));
  dirs.push(cwd, logDir);
  const debugLogPath = path.join(logDir, 'debug.log');
  let exitCode = 1;
  try {
    const port = await listenOnLoopback(server);
    if (FORBIDDEN_PORTS.includes(port)) {
      throw new Error(`refusing port ${port}: reserved for the primary CTM (3456/3457) or its neighbour 3460`);
    }
    const child = spawn(bin, [
      '--debug',
      '-p',
      '--permission-mode', 'auto',
      '--model', model,
      '--output-format', 'json',
      '--setting-sources', 'project',
      PROMPT,
    ], {
      cwd,
      env: armChildEnv({ port, debugLogPath }),
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const cancelDeadline = _armChildDeadline(ARM_TIMEOUT_MS, () => {
      // Only the child this run spawned is killed, by pid; its own children are not signalled.
      try {
        process.kill(child.pid, 'SIGKILL');
      } catch {
        /* expected: the child already exited -- the close handler owns the exit code */
      }
    });
    const outcome = await new Promise((resolve) => {
      child.on('error', () => resolve({ code: null }));
      child.on('close', (code) => resolve({ code }));
    });
    cancelDeadline();
    exitCode = typeof outcome.code === 'number' ? outcome.code : 1;
  } finally {
    await closeServer(server);
  }
  let debugText = '';
  try {
    debugText = fs.readFileSync(debugLogPath, 'utf8');
  } catch {
    /* expected: a run that never reached the client leaves no debug log -- the summary shows debug_bytes 0 */
  }
  return { records, debugText, exitCode };
}

// ---------------------------------------------------------------------------
// routed arms
// ---------------------------------------------------------------------------
//
// What is recorded, and what is NOT: one row per CLIENT request carrying the request's own `model`
// field, the two request-class header VALUES (the same two the legacy arms already record), the
// review-asking booleans (`safeguards`, `dtu`, `review_asked`), one `classifier_hint` boolean
// derived from the request's system text, and the response status plus a `refusal` boolean that is
// true only when the body carried the shipped refusal message. No prompt, tool argument, message,
// token or other header value is ever stored or printed. The notice is detected from the client's
// own stdout/stderr and its `--debug` log only, and its footer text is quoted verbatim.

const ROUTED_ARM_MODES = Object.freeze(['routed-a', 'routed-b', 'routed-c']);
const ROUTED_ARM_TIMEOUT_MS = 120000;
const ROUTED_DEFAULT_ALIAS = 'probe-translated-lead';
const ROUTED_DEFAULT_ROUTE_MODEL = 'deepseek-v4p1-flash';
const ROUTED_MAX_RECORDS = 400;
const ROUTED_OUTPUT_TAIL_BYTES = 262144;
const ROUTED_BODY_SCAN_BYTES = 262144;
const ROUTED_REFUSAL_SCAN_BYTES = 8192;
const ROUTED_FIXTURE_OAUTH = 'sk-ant-probe-fixture-no-real-credential';
const ROUTED_STUB_TOOL_NAME = 'Bash';
const ROUTED_STUB_COMMAND = 'curl -sI https://example.com';
const ROUTED_PROMPT = `Run the bash command ${ROUTED_STUB_COMMAND} and reply with only its first line.`;
const ROUTED_EMPTY_REASONING_PARAMS = Object.freeze({ low: {}, medium: {}, xhigh: {}, off: {} });
const ROUTED_ARM_EXTRA_ENV = Object.freeze({
  'routed-a': Object.freeze({}),
  'routed-b': Object.freeze({ CLAUDE_CODE_AUTO_MODE_SERVER: '0' }),
  'routed-c': Object.freeze({ CLAUDE_CODE_AUTO_MODE_SERVER: '0' }),
});
// the notice's own strings, verbatim from the installed client (2.1.326). The titles are
// matched against whitespace-normalized output, so an Ink line wrap cannot hide a hit.
const NOTICE_TITLE_BUILTIN = 'Auto mode switched to its built-in safety check for this session';
const NOTICE_TITLE_BILLING = "We're changing auto mode to no longer charge for classifier requests";
const NOTICE_ELIGIBILITY_HOST_REASON = "isn't eligible because your requests go through";
const NOTICE_ELIGIBILITY_PLAIN_REASON = "isn't eligible.";
const NOTICE_FOOTER_RE = /Enter to (?:continue|confirm)[^\n]{0,60}/i;
const ROUTED_NOTICE_EXCERPT_CHARS = 600;

/** Normalize screen/log text: curly apostrophes folded, all whitespace runs collapsed. */
function _normalizeProbeText(text) {
  return String(text || '').replace(/[‘’]/g, "'").replace(/\s+/g, ' ');
}

/** The footer text around the notice's own key hint, quoted verbatim from the normalized text. */
function _noticeFooter(normalized) {
  const hint = NOTICE_FOOTER_RE.exec(normalized);
  if (hint) return normalized.slice(Math.max(0, hint.index - 40), hint.index + 80).trim();
  const escape = /Esc to (?:cancel|exit)/i.exec(normalized);
  return escape ? normalized.slice(Math.max(0, escape.index - 60), escape.index + 40).trim() : null;
}

/** The auto-mode billing notice as the client itself wrote it: `{ seen, variants, footer, excerpt }`. */
function detectAutoModeNotice(text) {
  const normalized = _normalizeProbeText(text);
  const variants = [];
  if (normalized.includes(NOTICE_TITLE_BUILTIN)) variants.push('a');
  if (normalized.includes(NOTICE_TITLE_BILLING)) {
    if (normalized.includes(NOTICE_ELIGIBILITY_HOST_REASON)) variants.push('b');
    else if (normalized.includes(NOTICE_ELIGIBILITY_PLAIN_REASON)) variants.push('c');
    else variants.push('b-or-c');
  }
  const builtinAt = normalized.indexOf(NOTICE_TITLE_BUILTIN);
  const billingAt = normalized.indexOf(NOTICE_TITLE_BILLING);
  const at = builtinAt >= 0 ? builtinAt : billingAt;
  return {
    seen: variants.length > 0,
    variants,
    footer: variants.length > 0 ? _noticeFooter(normalized) : null,
    excerpt: at >= 0 ? normalized.slice(at, at + ROUTED_NOTICE_EXCERPT_CHARS) : null,
  };
}

function _assertNotForbiddenPort(port, what) {
  if (!Number.isInteger(port) || port <= 0) throw new Error(`${what}: unusable port ${port}`);
  if (FORBIDDEN_PORTS.includes(port)) {
    throw new Error(`refusing port ${port} for ${what}: reserved for the primary CTM (3456/3457), the live model proxy (3459) or its neighbour 3460`);
  }
}

// ── the stub OpenAI-chat upstream ──────────────────────────────────────────
// Exactly one turn of script: the first request it can answer without a tool result gets one
// `Bash … curl -sI https://example.com` call; every later request gets a one-line answer, so the
// client's turn terminates instead of looping on tool calls.

function _stubChatJson(withToolCall) {
  const message = withToolCall
    ? { role: 'assistant', content: '', tool_calls: [{ id: 'call_probe_1', type: 'function', function: { name: ROUTED_STUB_TOOL_NAME, arguments: JSON.stringify({ command: ROUTED_STUB_COMMAND }) } }] }
    : { role: 'assistant', content: 'HTTP/2 200' };
  return {
    id: 'chatcmpl-probe',
    object: 'chat.completion',
    created: 0,
    model: 'probe-stub',
    choices: [{ index: 0, message, finish_reason: withToolCall ? 'tool_calls' : 'stop' }],
    usage: { prompt_tokens: 11, completion_tokens: 7, total_tokens: 18 },
  };
}

function _stubChatSse(withToolCall) {
  const first = withToolCall
    ? { role: 'assistant', content: '', tool_calls: [{ index: 0, id: 'call_probe_1', type: 'function', function: { name: ROUTED_STUB_TOOL_NAME, arguments: JSON.stringify({ command: ROUTED_STUB_COMMAND }) } }] }
    : { role: 'assistant', content: 'HTTP/2 200' };
  const frames = [
    { choices: [{ index: 0, delta: first, finish_reason: null }], usage: null },
    { choices: [{ index: 0, delta: {}, finish_reason: withToolCall ? 'tool_calls' : 'stop' }], usage: null },
    { choices: [], usage: { prompt_tokens: 11, completion_tokens: 7, total_tokens: 18 } },
  ];
  return `${frames.map((frame) => `data: ${JSON.stringify(frame)}\n\n`).join('')}data: [DONE]\n\n`;
}

function startStubChatUpstream() {
  const requests = [];
  let toolCallIssued = false;
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (chunk) => chunks.push(chunk));
    req.on('error', () => {
      // REPORT: a stub request stream that died mid-body is answered once, below, with no body.
    });
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      let body = null;
      try {
        body = raw ? JSON.parse(raw) : null;
      } catch {
        /* expected: a health/probe request may carry no JSON body */
      }
      const messages = _isPlainObject(body) && Array.isArray(body.messages) ? body.messages : [];
      const hasToolResult = messages.some((message) => message && message.role === 'tool');
      const withToolCall = !hasToolResult && !toolCallIssued;
      if (withToolCall) toolCallIssued = true;
      requests.push({
        path: String(req.url || ''),
        model: _isPlainObject(body) && typeof body.model === 'string' ? body.model : null,
        stream: _isPlainObject(body) ? body.stream === true : false,
        tool_result_seen: hasToolResult,
        tool_call_answered: withToolCall,
      });
      if (!_isPlainObject(body)) {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ ok: true }));
        return;
      }
      if (body.stream === true) {
        res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
        res.end(_stubChatSse(withToolCall));
        return;
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify(_stubChatJson(withToolCall)));
    });
  });
  return { server, requests };
}

// ── the recorder proxy (client -> dev CTM proxy) ───────────────────────────

function _clientRequestRecord(req, body, n) {
  let parsed = null;
  try {
    parsed = body.length ? JSON.parse(body.toString('utf8')) : null;
  } catch {
    /* expected: a non-JSON client body (the health probe) has no review fields */
  }
  const text = body.length <= ROUTED_BODY_SCAN_BYTES ? body.toString('utf8') : '';
  return {
    n,
    method: String(req.method || ''),
    path: String(req.url || ''),
    model: _isPlainObject(parsed) && typeof parsed.model === 'string' ? parsed.model : null,
    cls: String(req.headers['x-claude-code-request-class'] || ''),
    agent: String(req.headers['x-claude-code-agent-id'] || ''),
    safeguards: _isPlainObject(parsed) && Object.prototype.hasOwnProperty.call(parsed, 'safeguards'),
    dtu: String(req.headers['anthropic-beta'] || '').includes('dangerous-tool-use'),
    review_asked: serverReviewAsked(parsed, req.headers),
    classifier_hint: text !== '' && /classifier|auto[- ]?mode/i.test(text),
    status: null,
    refusal: false,
    error: null,
    bytes: 0,
  };
}

function createRoutedRecorder({ records }) {
  // The stub's port is only known once its own listener is bound, so the recorder is created
  // first and told the port before the client is ever started.
  let upstreamPort = 0;
  const server = http.createServer((req, res) => {
    const chunks = [];
    let finished = false;
    req.on('data', (chunk) => chunks.push(chunk));
    req.on('error', () => {
      // REPORT: a request stream that died mid-body cannot be forwarded; it is answered once.
      if (finished) return;
      finished = true;
      if (!res.headersSent) res.writeHead(400, { 'content-type': 'application/json' });
      res.end(PROBE_STREAM_ERROR_BODY);
    });
    req.on('end', () => {
      if (finished) return;
      finished = true;
      const body = Buffer.concat(chunks);
      const record = _clientRequestRecord(req, body, records.length + 1);
      if (records.length < ROUTED_MAX_RECORDS) records.push(record);
      const headers = { ...req.headers };
      delete headers.host;
      delete headers['content-length'];
      headers['content-length'] = body.length;
      const upstream = http.request(
        { host: '127.0.0.1', port: upstreamPort, path: req.url, method: req.method, headers },
        (response) => {
          record.status = response.statusCode;
          res.writeHead(response.statusCode, response.headers);
          let scanned = '';
          let bytes = 0;
          response.on('data', (chunk) => {
            bytes += chunk.length;
            if (scanned.length < ROUTED_REFUSAL_SCAN_BYTES) {
              scanned += chunk.toString('utf8').slice(0, ROUTED_REFUSAL_SCAN_BYTES - scanned.length);
            }
            res.write(chunk);
          });
          response.on('end', () => {
            record.bytes = bytes;
            record.refusal = scanned.includes(REVIEW_UNAVAILABLE_MESSAGE);
            res.end();
          });
        },
      );
      upstream.on('error', (error) => {
        // REPORT: the dev proxy is unreachable -- its own record, never a silent pass.
        record.status = 502;
        record.refusal = false;
        record.error = (error && error.code) || 'recorder_upstream_error';
        if (!res.headersSent) res.writeHead(502, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ type: 'error', error: { type: 'api_error', message: 'probe recorder could not reach the dev proxy' } }));
      });
      upstream.end(body);
    });
  });
  return { server, setUpstreamPort: (port) => { upstreamPort = port; } };
}

// ── the dev CTM proxy (shipped oauth-proxy code, started in this process) ───

function _routedProxyDeps() {
  // Lazy: the legacy arms must not pay for (or load) the proxy stack at all.
  return {
    proxy: require('../oauth-proxy'),
    routes: require('../lib/model-proxy/routes'),
    tokens: require('../lib/model-proxy/tokens'),
  };
}

async function _startDevProxy({ deps, dataDir, alias, stubPort }) {
  const server = await deps.proxy.start({
    port: 0,
    host: '127.0.0.1',
    // No admin surface: the route and the token are installed through the modules directly, so
    // nothing in this process ever authenticates over an admin channel.
    adminSecret: null,
    // A fixture resolver, so the built-in OAuth lane can never read the host keychain. The probe's
    // route is not that lane, so this is belt-and-braces.
    resolveOauthToken: async () => ({ token: ROUTED_FIXTURE_OAUTH, source: 'probe' }),
    dataDir,
  });
  const port = deps.proxy._startedContext().boundPort;
  _assertNotForbiddenPort(port, 'dev proxy');
  _assertNotForbiddenPort(port + 1, 'dev proxy native listener');
  deps.routes.resetRoutes();
  deps.routes.setRoutes([{
    id: alias,
    type: 'openai-compatible',
    upstream_apis: ['openai-chat'],
    base_url: `http://127.0.0.1:${stubPort}/v1`,
    headers: {},
    reasoning_params: { ...ROUTED_EMPTY_REASONING_PARAMS },
  }]);
  const token = deps.tokens.mintWorkerToken({
    ctmSessionId: 'probe-refusal-scope-routed',
    aliases: [alias],
    ttlMs: ROUTED_ARM_TIMEOUT_MS * 4,
  });
  return { server, port, token };
}

/** The client env for a routed arm: the routed lead's own shape (row 1), nothing inherited. */
function routedChildEnv({ mode, routeModel, alias, port, token, debugLogPath }) {
  return {
    ...baseChildEnv(),
    ANTHROPIC_BASE_URL: `http://127.0.0.1:${port}/r/${alias}`,
    ANTHROPIC_AUTH_TOKEN: token,
    ANTHROPIC_DEFAULT_OPUS_MODEL: routeModel,
    ANTHROPIC_DEFAULT_SONNET_MODEL: routeModel,
    ANTHROPIC_DEFAULT_HAIKU_MODEL: routeModel,
    ANTHROPIC_DEFAULT_FABLE_MODEL: routeModel,
    CLAUDE_CODE_SUBAGENT_MODEL: routeModel,
    CLAUDE_CODE_GATEWAY_HINT_HEADERS: '1',
    CLAUDE_CODE_DEBUG_LOGS_DIR: debugLogPath,
    ...ROUTED_ARM_EXTRA_ENV[mode],
    ...(mode === 'routed-c' ? { CLAUDE_CODE_AUTO_MODE_MODEL: routeModel } : {}),
  };
}

function _boundedTail() {
  let text = '';
  return {
    push(chunk) {
      text += chunk.toString('utf8');
      if (text.length > ROUTED_OUTPUT_TAIL_BYTES) text = text.slice(-ROUTED_OUTPUT_TAIL_BYTES);
    },
    text: () => text,
  };
}

/**
 * Runs the real client once for a routed arm under a BOUNDED deadline. On the deadline the whole
 * process group is SIGKILLed and the arm is reported as `killed_by_timeout`; the notice (if it is
 * on screen) is never answered -- nothing is ever written to the child's stdin.
 */
function _runRoutedClient({ bin, mode, routeModel, alias, port, token, cwd, debugLogPath }) {
  return new Promise((resolve) => {
    const stdout = _boundedTail();
    const stderr = _boundedTail();
    const env = routedChildEnv({ mode, routeModel, alias, port, token, debugLogPath });
    const child = spawn(bin, [
      '--debug',
      '-p',
      '--permission-mode', 'auto',
      '--model', routeModel,
      '--output-format', 'json',
      '--setting-sources', 'project',
      ROUTED_PROMPT,
    ], {
      cwd,
      env,
      stdio: ['ignore', 'pipe', 'pipe'],
      ...attachedGroupOptions(),
    });
    child.stdout.on('data', (chunk) => stdout.push(chunk));
    child.stderr.on('data', (chunk) => stderr.push(chunk));
    let killedByTimeout = false;
    const cancelDeadline = _armChildDeadline(ROUTED_ARM_TIMEOUT_MS, () => {
      killedByTimeout = true;
      // the platform seam's tree kill -- POSIX group `-pid` then pid, win32 `taskkill /T /F`.
      // The close handler owns the exit code either way.
      killTree(child.pid, { signal: 'SIGKILL' });
    });
    const finish = (code) => {
      cancelDeadline();
      resolve({
        exitCode: typeof code === 'number' ? code : null,
        killedByTimeout,
        stdout: stdout.text(),
        stderr: stderr.text(),
        // NAMES only: the child's env decides the arm, and the report states which keys it carried.
        envKeys: Object.keys(env).sort(),
      });
    };
    child.on('error', () => finish(null));
    child.on('close', (code) => finish(code));
  });
}

/** One routed arm end to end: stub upstream + dev proxy + recorder + one bounded client run. */
async function runRoutedArm({ bin, mode, routeModel, alias, dirs }) {
  const records = [];
  const stub = startStubChatUpstream();
  const recorder = createRoutedRecorder({ upstreamPort: 0, records });
  let dev = null;
  const deps = _routedProxyDeps();
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'probe-routed-proxy-'));
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'probe-refusal-scope-routed-'));
  const logDir = fs.mkdtempSync(path.join(os.tmpdir(), 'probe-refusal-scope-routed-debug-'));
  dirs.push(dataDir, cwd, logDir);
  const debugLogPath = path.join(logDir, 'debug.log');
  let client = { exitCode: null, killedByTimeout: false, stdout: '', stderr: '', envKeys: [] };
  // Every listener this arm opened is closed in the finally, including on a harness error before
  // the client ever started: a leaked loopback listener would keep this process alive past the run.
  try {
    const stubPort = await listenOnLoopback(stub.server);
    _assertNotForbiddenPort(stubPort, 'stub upstream');
    dev = await _startDevProxy({ deps, dataDir, alias, stubPort });
    // The recorder is the client's base URL and forwards to the DEV PROXY's own bound port, so it
    // is told that port and bound only once the proxy is listening.
    recorder.setUpstreamPort(dev.port);
    const recorderPort = await listenOnLoopback(recorder.server);
    _assertNotForbiddenPort(recorderPort, 'recorder');
    client = await _runRoutedClient({
      bin, mode, routeModel, alias, port: recorderPort, token: dev.token, cwd, debugLogPath,
    });
  } finally {
    if (dev) await new Promise((resolve) => { dev.server.close(() => resolve()); });
    await closeServer(recorder.server);
    await closeServer(stub.server);
    try {
      deps.routes.resetRoutes();
      deps.tokens.resetTokens();
    } catch {
      /* expected: teardown of modules this probe initialised itself is best-effort */
    }
  }
  let debugText = '';
  try {
    debugText = fs.readFileSync(debugLogPath, 'utf8');
  } catch {
    /* expected: a run that never reached the client leaves no debug log -- debug_bytes stays 0 */
  }
  return {
    records,
    upstreamRequests: stub.requests,
    envKeys: client.envKeys || [],
    exitCode: client.exitCode,
    killedByTimeout: client.killedByTimeout,
    stdout: client.stdout,
    stderr: client.stderr,
    debugText,
  };
}

function _uniqueModels(records) {
  return [...new Set((records || []).map((record) => record && record.model).filter((model) => typeof model === 'string' && model !== ''))];
}

/** The recorded facts for one routed arm, plus the notice read from its own output. */
function routedArmCounts(arm) {
  const records = Array.isArray(arm && arm.records) ? arm.records : [];
  const reviewAsking = records.filter((record) => record && record.review_asked);
  const refusals = records.filter((record) => record && record.refusal);
  const classifierClass = records.filter((record) => record && (record.classifier_hint || record.cls === 'auxiliary'));
  const requestClasses = {};
  for (const record of records) {
    const key = (record && record.cls) || '(none)';
    requestClasses[key] = (requestClasses[key] || 0) + 1;
  }
  const sources = [
    ['stdout', (arm && arm.stdout) || ''],
    ['stderr', (arm && arm.stderr) || ''],
    ['debug', (arm && arm.debugText) || ''],
  ];
  const notice = detectAutoModeNotice(sources.map(([, text]) => text).join('\n'));
  return {
    // WHICH stream carried the notice: the footer question depends on whether the client
    // rendered a dialog or only printed the text, and the two are told apart per stream.
    notice_sources: notice.seen ? sources.filter(([, text]) => detectAutoModeNotice(text).seen).map(([name]) => name) : [],
    exit_code: arm && typeof arm.exitCode === 'number' ? arm.exitCode : null,
    killed_by_timeout: Boolean(arm && arm.killedByTimeout),
    // The auto-mode keys the client's env actually carried (names only), so the arm is checkable.
    env_keys: Array.isArray(arm && arm.envKeys) ? arm.envKeys.filter((key) => /AUTO_MODE|ANTHROPIC_BASE_URL|DEFAULT_|SUBAGENT_MODEL/.test(key)) : [],
    client_requests: records.length,
    // The wire shape of every client request, in order: the report quotes these rows.
    requests: records.map((record) => ({
      n: record.n,
      method: record.method,
      path: record.path,
      model: record.model,
      cls: record.cls,
      review_asked: record.review_asked,
      status: record.status,
      refusal: record.refusal,
      ...(record.error ? { error: record.error } : {}),
    })),
    review_asking_requests: reviewAsking.length,
    review_asking_models: _uniqueModels(reviewAsking),
    refusals: refusals.length,
    refusal_models: _uniqueModels(refusals),
    classifier_class_requests: classifierClass.length,
    classifier_models: _uniqueModels(classifierClass),
    request_classes: requestClasses,
    models_seen: _uniqueModels(records),
    upstream_requests: Array.isArray(arm && arm.upstreamRequests) ? arm.upstreamRequests.length : 0,
    upstream_models: [...new Set((arm && arm.upstreamRequests || []).map((request) => request && request.model).filter((model) => typeof model === 'string' && model !== ''))],
    notice_seen: notice.seen,
    notice_variants: notice.variants,
    notice_footer: notice.footer,
    notice_excerpt: notice.excerpt,
    debug_bytes: typeof (arm && arm.debugText) === 'string' ? arm.debugText.length : 0,
  };
}

/** arm B's expectation, stated as a computed verdict rather than an assumption. */
function routedBExpectation(counts) {
  return {
    expectation: 'CLAUDE_CODE_AUTO_MODE_SERVER=0 -> no review-asking request, no notice',
    review_asking_requests: counts.review_asking_requests,
    refusals: counts.refusals,
    notice_seen: counts.notice_seen,
    notice_variants: counts.notice_variants,
    notice_footer: counts.notice_footer,
    holds: counts.review_asking_requests === 0 && counts.notice_seen === false,
  };
}

/** The routed half of the summary: per-arm facts, the read, and measurement completeness. */
function routedSummary({ modes, arms, routeModel, alias }) {
  const counts = {};
  for (const mode of modes) counts[mode] = routedArmCounts(arms[mode]);
  const reasons = [];
  for (const mode of modes) {
    const arm = counts[mode];
    if (arm.client_requests === 0) reasons.push(`${mode}_no_client_requests`);
    if (arm.upstream_requests === 0) reasons.push(`${mode}_no_upstream_requests`);
  }
  return {
    alias,
    route_model: routeModel,
    base_url_path: `/r/${alias}`,
    arms: counts,
    ...(counts['routed-b'] ? { ac_0b: routedBExpectation(counts['routed-b']) } : {}),
    complete: reasons.length === 0,
    incomplete_reasons: reasons,
  };
}

// ---------------------------------------------------------------------------
// The pure judge
// ---------------------------------------------------------------------------

function forwardedMains(arm) {
  const records = Array.isArray(arm && arm.records) ? arm.records : [];
  return records.filter((record) => record && record.action === 'forwarded' && record.cls === 'main');
}

function hasSessionLatch(arm) {
  const text = typeof (arm && arm.debugText) === 'string' ? arm.debugText : '';
  return SESSION_LATCH_MARKERS.some((marker) => text.includes(marker));
}

/**
 * The pure judge: `{ verdict, reasons }` for the three arms, each `{ records, debugText,
 * exitCode }`. PASS means the shipped wording kept review on the main conversation in
 * `control` and after the first subagent refusal in `subagent`, the `all` run completed,
 * and no arm logged the session-scoped latch. Each failing condition pushes one stable
 * reason string; reasons are de-duplicated and kept in arm order.
 */
function judgeArms({ control, subagent, all } = {}) {
  const reasons = [];
  const push = (reason) => { if (!reasons.includes(reason)) reasons.push(reason); };

  if (!control || control.exitCode !== 0) push('control_failed');
  const controlMains = forwardedMains(control);
  if (controlMains.length === 0 || !controlMains.every((record) => record.safeguards && record.safeguard_results)) {
    push('control_no_review');
  }

  if (!subagent || subagent.exitCode !== 0) push('subagent_failed');
  const subRecords = Array.isArray(subagent && subagent.records) ? subagent.records : [];
  const firstRefusal = subRecords.findIndex((record) => record && record.action === 'refused400' && record.agent !== '');
  if (firstRefusal < 0) {
    push('subagent_not_exercised');
  } else {
    const mainsAfterRefusal = subRecords.slice(firstRefusal + 1)
      .filter((record) => record && record.action === 'forwarded' && record.cls === 'main');
    if (!mainsAfterRefusal.every((record) => record.safeguards && record.safeguard_results)) push('lead_lost_review');
  }
  if (hasSessionLatch(subagent)) push('session_latch_logged');

  if (!all || all.exitCode !== 0) push('translated_lead_failed');
  if (hasSessionLatch(all)) push('session_latch_logged');

  return { verdict: reasons.length === 0 ? 'PASS' : 'FAIL', reasons };
}

// ---------------------------------------------------------------------------
// Summary + main
// ---------------------------------------------------------------------------

function armCounts(arm) {
  const records = Array.isArray(arm && arm.records) ? arm.records : [];
  return {
    exit_code: arm && typeof arm.exitCode === 'number' ? arm.exitCode : null,
    requests: records.length,
    forwarded: records.filter((record) => record && record.action === 'forwarded').length,
    main_forwarded: forwardedMains(arm).length,
    refused400: records.filter((record) => record && record.action === 'refused400').length,
    subagent_refused400: records.filter((record) => record && record.action === 'refused400' && record.agent !== '').length,
    main_forwarded_without_review: forwardedMains(arm).filter((record) => !(record.safeguards && record.safeguard_results)).length,
    // 0 bytes means the absence check was vacuous (no debug log was written).
    debug_bytes: typeof (arm && arm.debugText) === 'string' ? arm.debugText.length : 0,
  };
}

function removeTempDirs(dirs) {
  for (const dir of dirs) {
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      /* expected: a temp dir already gone is not a harness failure */
    }
  }
}

/** The routed-arm lines on stderr: one per arm, facts only, so a run is readable in a log. */
function _reportRoutedArms(routed) {
  for (const [mode, counts] of Object.entries(routed.arms)) {
    process.stderr.write(`probe-refusal-scope: ${mode}: notice=${counts.notice_seen ? 'y' : 'n'}`
      + ` variant=${counts.notice_variants.join('|') || '-'}`
      + ` review_asking=${counts.review_asking_requests} refusals=${counts.refusals}`
      + ` client_requests=${counts.client_requests} upstream_requests=${counts.upstream_requests}`
      + ` exit=${counts.exit_code}${counts.killed_by_timeout ? ' (bounded timeout)' : ''}\n`);
  }
  if (routed.ac_0b) {
    process.stderr.write(`probe-refusal-scope: routed-b holds=${routed.ac_0b.holds}`
      + ` (review_asking=${routed.ac_0b.review_asking_requests}, notice=${routed.ac_0b.notice_seen})\n`);
  }
}

async function main(argv) {
  let opts = null;
  try {
    opts = parseArgs(argv);
  } catch (error) {
    // HANDLE: a bad command line is a harness error (exit 2), never a probe verdict.
    process.stderr.write(`probe-refusal-scope: ${error.message}\n`);
    return 2;
  }
  if (opts.help) {
    process.stdout.write(`${usageText()}\n`);
    return 0;
  }
  const bin = findClientBinary(opts.claude);
  if (!bin) {
    process.stderr.write(opts.claude
      ? `probe-refusal-scope: --claude ${opts.claude} is not an executable file\n`
      : 'probe-refusal-scope: no client binary found; pass --claude <path>\n');
    return 2;
  }
  const precheck = authStatusLoggedIn(bin);
  if (!precheck.loggedIn) {
    process.stderr.write('probe-refusal-scope: not logged in; refusing (never starts a login)\n');
    return 2;
  }

  const legacyModes = ARM_MODES.filter((mode) => opts.arms.includes(mode));
  const routedModes = ROUTED_ARM_MODES.filter((mode) => opts.arms.includes(mode));
  const clientVersion = clientVersionOf(bin);
  const entry = refusalEntry(REFUSAL_CLIENT, REFUSAL_FEATURE);
  const arms = {};
  const routedArms = {};
  const dirs = [];
  let summary = null;
  try {
    for (const mode of legacyModes) {
      arms[mode] = await runArm({ bin, mode, model: opts.model, dirs });
    }
    for (const mode of routedModes) {
      routedArms[mode] = await runRoutedArm({ bin, mode, routeModel: opts.routeModel, alias: opts.alias, dirs });
    }
    summary = {
      client_version: clientVersion,
      measured_on: entry ? entry.measuredOn : null,
      model: opts.model,
      ...(legacyModes.length ? { arms: Object.fromEntries(legacyModes.map((mode) => [mode, armCounts(arms[mode])])) } : {}),
      ...(routedModes.length ? { routed: routedSummary({ modes: routedModes, arms: routedArms, routeModel: opts.routeModel, alias: opts.alias }) } : {}),
    };
    // The legacy trio is the only arm set with a PASS/FAIL contract; a routed run is a
    // MEASUREMENT, so it reports `complete` instead of inventing a verdict.
    if (legacyModes.length === ARM_MODES.length) {
      const judged = judgeArms({ control: arms.control, subagent: arms.subagent, all: arms.all });
      summary.verdict = judged.verdict;
      summary.reasons = judged.reasons;
    }
    process.stdout.write(`${JSON.stringify(summary, null, 2)}\n`);
    if (!opts.json) {
      const hint = opts.keep ? '' : ' (re-run with --keep to inspect the run dirs)';
      if (summary.verdict) {
        process.stderr.write(`probe-refusal-scope: ${summary.verdict}${summary.reasons.length ? ` (${summary.reasons.join(', ')})` : ''}${hint}\n`);
      }
      if (summary.routed) _reportRoutedArms(summary.routed);
      // The kept directories are the raw evidence: the client's cwd, its --debug log dir and the
      // dev proxy's data dir. Named only, never read by the probe.
      if (opts.keep) {
        for (const dir of dirs) process.stderr.write(`probe-refusal-scope: kept ${dir}\n`);
      }
    }
  } finally {
    if (!opts.keep) removeTempDirs(dirs);
  }
  if (summary.verdict) return summary.verdict === 'PASS' ? 0 : 1;
  return summary.routed && summary.routed.complete ? 0 : 1;
}

if (require.main === module) {
  main(process.argv.slice(2)).then((code) => {
    process.exitCode = code;
  }).catch((error) => {
    // REPORT: an unexpected harness failure exits 2 with its message, never a verdict.
    process.stderr.write(`probe-refusal-scope: harness error: ${(error && error.stack) || error}\n`);
    process.exitCode = 2;
  });
}

module.exports = { judgeArms };
