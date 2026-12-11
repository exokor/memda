#!/usr/bin/env node
'use strict';

// The remote
// bench. One command that prints every hop of the hub↔box away path -- the rendezvous link, the
// request floor, the HTTP payload sizes with and without gzip, raw throughput, the WebSocket
// message mix, the box's own outbound counters, and the typing percentiles -- so each phase has
// a before/after number.
//
// READ-ONLY BY CONSTRUCTION: every HTTP probe is a GET, and the only WebSockets are two
// passive clients per target (the plain one and the `?caps=sessions-delta` one) that never call
// send(). Exit 0 unless a target is unreachable (then 2). Output is stable for diffing: the table
// prints one line per probe, and `--json` serializes every object with its keys sorted.
//
// Usage:
//   tools/remote-bench.js [--target URL ...] [--json] [--seconds N] [--typing-minutes M] [--help]
//
// Default targets: every `-L <port>:127.0.0.1:3456` forward found in this host's own ssh
// processes (`ps -axo command`), as http://localhost:<port>. With no forward and no --target the
// run stops with a usage error.
//
// Sections (a row group in the table, a key under `targets[]` in --json):
//   link       TCP+TLS connect to the rendezvous ($AWAY_PATH_HOME/server-url, else the `chisel
//              client` URL in this host's own ssh ProxyCommand), 5 samples, median
//   floor      GET /livez x20 on one keep-alive agent -> p50/p95
//   http       identity vs Accept-Encoding: gzip for the three heavy endpoints -> bytes, ms, coding
//   throughput GET /js/setup.js identity -> bytes/s
//   ws         one passive WS for N s: messages/payload bytes by type, socket.bytesRead delta,
//              negotiated extensions (permessage-deflate yes/no)
//   delta      one more passive WS for the same N s, declaring `?caps=sessions-delta`: delta frames,
//              payload bytes, upsert/patch rows and the row paths that actually moved
//   box        /api/diagnostics/event-loop wsOutbound byType/byLink delta over N s, plus the
//              full-`sessions` frames by cause x link (`sessionsFull`) and the catalog watch's
//              fetch/skip counters (`catalogWatch`)
//   typing     /api/diagnostics/perf-summary typing interactions: n/p50/p95 per session, last M min

const fs = require('node:fs');
const http = require('node:http');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const tls = require('node:tls');
const { execFileSync } = require('node:child_process');

const BENCH_VERSION = 1;
const DEFAULT_SECONDS = 20;
const DEFAULT_TYPING_MINUTES = 10;
const REQUEST_TIMEOUT_MS = 15_000;
const CONNECT_TIMEOUT_MS = 10_000;
const LINK_SAMPLES = 5;
const FLOOR_SAMPLES = 20;
const MAX_BOX_TYPES = 16;
const LIVEZ_PATH = '/livez';
const EVENT_LOOP_PATH = '/api/diagnostics/event-loop';
const PERF_SUMMARY_PATH = '/api/diagnostics/perf-summary';
const THROUGHPUT_PATH = '/js/setup.js';
// The capability query the delta probe declares; the box upgrades it to the
// `sessions-delta` stream instead of the full list.
const DELTA_CAPS_QUERY = '/?caps=sessions-delta';
const MAX_DELTA_PATHS = 10;
const HTTP_PATHS = Object.freeze([
  '/api/recent-sessions?limit=50',
  '/api/services/status',
  '/api/fleet/status',
]);
// The hub's own ssh LocalForward shape (away-path): `ssh -N -L 3566:127.0.0.1:3456 <box>`.
const SOCKET_FORWARD_RE = /-L\s*(\d{1,5}):127\.0\.0\.1:3456(?![\d.])/g;
// Off-LAN the hub reaches the box through ssh's ProxyCommand
// (`chisel client --max-retry-count 1 … https://host stdio:127.0.0.1:2202`), so the forward's own
// command line carries the rendezvous URL when there is no `server-url` file.
const CHISEL_CLIENT_RE = /\bchisel\s+client\b/;
const HTTP_URL_RE = /(https?:\/\/[^\s'"`]+)/;

// `ws` lives in the packages/ctm install (the repo root has no node_modules of its own), so
// this is a LITERAL relative specifier -- a computed `require(require.resolve(name, { paths }))`
// would be an undeclared dynamic require for tools/dynamic-require-lint.js.
function loadWebSocket() {
  return require('../node_modules/ws');
}

// --- small pure helpers ------------------------------------------------------------------------

function elapsedMs(startNs) {
  return Number(process.hrtime.bigint() - startNs) / 1e6;
}

// Nearest-rank, the same form lib/typing-interaction-trace.js:150 uses: ceil(n*p)-1.
function percentile(values, pct) {
  if (!values.length) return 0;
  const sorted = values.slice().sort((a, b) => a - b);
  return sorted[Math.max(0, Math.ceil(sorted.length * pct) - 1)];
}

function median(values) {
  return percentile(values, 0.5);
}

function round(value, digits = 1) {
  const factor = 10 ** digits;
  return Math.round(Number(value) * factor) / factor;
}

// The timer stays REFERENCED: this sleep is the bench's own awaited work (probeBox's window), and
// after the WS probe closes it is the only live handle -- an unref'd timer let the event loop drain
// mid-run, so the CLI exited 0 having printed nothing.
function sleepMs(ms) {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

// "the --json output is stable (keys sorted)" -- every object is emitted with its keys in
// sorted order, so two runs diff cleanly and a new field never reshuffles the document.
function stableStringify(value, indent = 2, depth = 0) {
  const pad = ' '.repeat(indent * depth);
  const padInner = ' '.repeat(indent * (depth + 1));
  if (Array.isArray(value)) {
    if (!value.length) return '[]';
    const items = value.map((item) => padInner + stableStringify(item, indent, depth + 1));
    return `[\n${items.join(',\n')}\n${pad}]`;
  }
  if (value && typeof value === 'object') {
    const keys = Object.keys(value).sort();
    if (!keys.length) return '{}';
    const items = keys.map((key) => `${padInner}${JSON.stringify(key)}: ${stableStringify(value[key], indent, depth + 1)}`);
    return `{\n${items.join(',\n')}\n${pad}}`;
  }
  return JSON.stringify(value === undefined ? null : value);
}

function usageText() {
  return [
    'usage: tools/remote-bench.js [--target URL ...] [--json] [--seconds N] [--typing-minutes M] [--help]',
    '',
    'Read-only away-path bench: GET requests plus two passive WebSockets per target (ws + delta), never a POST.',
    'Without --target, every `-L <port>:127.0.0.1:3456` ssh forward on this host is used.',
    'Exit 0 always, except 2 when a target is unreachable.',
  ].join('\n');
}

// --- arguments and targets ---------------------------------------------------------------------

function parseArgs(argv) {
  const args = {
    targets: [],
    json: false,
    seconds: DEFAULT_SECONDS,
    typingMinutes: DEFAULT_TYPING_MINUTES,
    help: false,
    error: '',
  };
  const next = (index, flag) => {
    const value = argv[index + 1];
    if (value === undefined) args.error = `${flag} needs a value`;
    return value;
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = String(argv[i]);
    if (arg === '--help' || arg === '-h') args.help = true;
    else if (arg === '--json') args.json = true;
    else if (arg === '--target') { const v = next(i, arg); if (v !== undefined) { args.targets.push(v); i += 1; } }
    else if (arg.startsWith('--target=')) args.targets.push(arg.slice('--target='.length));
    else if (arg === '--seconds') { const v = next(i, arg); if (v !== undefined) { args.seconds = Number(v); i += 1; } }
    else if (arg.startsWith('--seconds=')) args.seconds = Number(arg.slice('--seconds='.length));
    else if (arg === '--typing-minutes') { const v = next(i, arg); if (v !== undefined) { args.typingMinutes = Number(v); i += 1; } }
    else if (arg.startsWith('--typing-minutes=')) args.typingMinutes = Number(arg.slice('--typing-minutes='.length));
    else if (!args.error) args.error = `unknown argument '${arg}'`;
  }
  if (!args.error && !(Number.isFinite(args.seconds) && args.seconds > 0)) {
    args.error = `--seconds must be a positive number (got '${args.seconds}')`;
  }
  if (!args.error && !(Number.isFinite(args.typingMinutes) && args.typingMinutes >= 0)) {
    args.error = `--typing-minutes must be zero or a positive number (got '${args.typingMinutes}')`;
  }
  return args;
}

// Pure over the ps text (the test injects its own), so the default-target rule is unit-testable.
function parseTargetsFromPs(psOutput) {
  const targets = [];
  const seen = new Set();
  for (const line of String(psOutput || '').split('\n')) {
    if (!/\bssh\b/.test(line)) continue;
    SOCKET_FORWARD_RE.lastIndex = 0;
    let match;
    while ((match = SOCKET_FORWARD_RE.exec(line)) !== null) {
      const port = match[1];
      if (seen.has(port)) continue;
      seen.add(port);
      targets.push(`http://localhost:${port}`);
    }
  }
  return targets;
}

// Pure over the same ps text as parseTargetsFromPs. Returns '' when no `chisel client` line
// names an http(s) URL, so the caller reports the link as skipped instead of probing `undefined`.
function rendezvousUrlFromPs(psOutput) {
  for (const line of String(psOutput || '').split('\n')) {
    if (!CHISEL_CLIENT_RE.test(line)) continue;
    const match = line.match(HTTP_URL_RE);
    if (match) return match[1];
  }
  return '';
}

function readPsOutput() {
  try {
    return execFileSync('ps', ['-axo', 'command'], { encoding: 'utf8', timeout: CONNECT_TIMEOUT_MS, maxBuffer: 16 * 1024 * 1024 });
  } catch (error) {
    // HANDLE: no ps means no default targets; the caller then requires --target and says so.
    return `ps unavailable: ${error.message}`;
  }
}

function awayPathHome() {
  const configured = String(process.env.AWAY_PATH_HOME || '').trim();
  return configured || path.join(os.homedir(), '.config', 'ctm-away-path');
}

function readRendezvousUrl(home = awayPathHome()) {
  const file = path.join(home, 'server-url');
  try {
    return fs.readFileSync(file, 'utf8').trim();
  } catch {
    /* expected: no deploy-fly server-url on this host yet -- the link section reports it as skipped */
    return '';
  }
}

// --- link: TCP + TLS to the rendezvous ---------------------------------------------------------

function timedConnect(connector, timeoutMs) {
  return new Promise((resolve) => {
    const started = process.hrtime.bigint();
    let settled = false;
    const settle = (value) => {
      if (settled) return;
      settled = true;
      resolve(value);
    };
    let socket;
    try {
      socket = connector(
        () => settle({ ok: true, ms: elapsedMs(started) }),
        (error) => settle({ ok: false, error: String(error?.code || error?.message || error) }),
      );
    } catch (error) {
      // REPORT: a connector that throws synchronously (bad address) is a sample failure, not a crash.
      settle({ ok: false, error: String(error?.message || error) });
      return;
    }
    socket.setTimeout(timeoutMs, () => {
      settle({ ok: false, error: 'timeout' });
      socket.destroy();
    });
  });
}

async function probeRendezvous(serverUrl, options = {}) {
  const samples = Math.max(1, Number(options.samples) || LINK_SAMPLES);
  const timeoutMs = Number(options.timeoutMs) || CONNECT_TIMEOUT_MS;
  let parsed;
  try {
    parsed = new URL(String(serverUrl));
  } catch {
    /* expected: a malformed server-url is reported, not thrown -- the bench still measures targets */
    return { url: String(serverUrl), samples: 0, tcpMs: [], tlsMs: [], tcpMedianMs: null, tlsMedianMs: null, error: 'invalid server-url' };
  }
  const secure = parsed.protocol === 'https:' || parsed.protocol === 'wss:';
  const port = Number(parsed.port || (secure ? 443 : 80));
  const tcpMs = [];
  const tlsMs = [];
  let error = '';
  for (let i = 0; i < samples; i += 1) {
    const tcp = await timedConnect((onConnect, onError) => {
      const socket = net.connect({ host: parsed.hostname, port });
      socket.once('connect', onConnect);
      socket.once('error', onError);
      return socket;
    }, timeoutMs);
    if (tcp.ok) tcpMs.push(round(tcp.ms, 1));
    else if (!error) error = `tcp: ${tcp.error}`;
    if (!secure) continue;
    const tlsSample = await timedConnect((onConnect, onError) => {
      const socket = tls.connect({ host: parsed.hostname, port, servername: parsed.hostname });
      socket.once('secureConnect', onConnect);
      socket.once('error', onError);
      return socket;
    }, timeoutMs);
    if (tlsSample.ok) tlsMs.push(round(tlsSample.ms, 1));
    else if (!error) error = `tls: ${tlsSample.error}`;
  }
  return {
    url: parsed.origin,
    host: parsed.hostname,
    port,
    samples,
    tcpMs,
    tlsMs,
    tcpMedianMs: tcpMs.length ? median(tcpMs) : null,
    tlsMedianMs: tlsMs.length ? median(tlsMs) : null,
    error,
  };
}

// --- HTTP probes --------------------------------------------------------------------------------

function rawGet(target, requestPath, options = {}) {
  return new Promise((resolve) => {
    const base = new URL(target);
    const url = new URL(requestPath, base);
    const started = process.hrtime.bigint();
    const request = http.request({
      host: url.hostname,
      port: Number(url.port || 80),
      path: `${url.pathname}${url.search}`,
      method: 'GET',
      headers: options.headers || {},
      agent: options.agent,
      timeout: Number(options.timeoutMs) || REQUEST_TIMEOUT_MS,
    }, (response) => {
      const chunks = [];
      response.on('data', (chunk) => chunks.push(chunk));
      response.on('end', () => resolve({
        ok: true,
        status: Number(response.statusCode) || 0,
        headers: response.headers,
        body: Buffer.concat(chunks),
        ms: elapsedMs(started),
      }));
      response.on('error', (error) => resolve({ ok: false, error: String(error?.code || error?.message || error), ms: elapsedMs(started) }));
    });
    request.on('timeout', () => request.destroy(new Error('request timed out')));
    request.on('error', (error) => resolve({ ok: false, error: String(error?.code || error?.message || error), ms: elapsedMs(started) }));
    request.end();
  });
}

function codingOf(response) {
  const value = response?.headers?.['content-encoding'];
  return value ? String(value) : '';
}

async function probeFloor(target, agent, options = {}) {
  const samples = Number(options.samples) || FLOOR_SAMPLES;
  const durations = [];
  const statuses = {};
  for (let i = 0; i < samples; i += 1) {
    const response = await rawGet(target, LIVEZ_PATH, { agent });
    if (!response.ok) {
      return { path: LIVEZ_PATH, n: durations.length, p50Ms: null, p95Ms: null, minMs: null, maxMs: null, statuses, error: response.error };
    }
    durations.push(round(response.ms, 1));
    statuses[String(response.status)] = (statuses[String(response.status)] || 0) + 1;
  }
  return {
    path: LIVEZ_PATH,
    n: durations.length,
    p50Ms: percentile(durations, 0.5),
    p95Ms: percentile(durations, 0.95),
    minMs: durations.length ? Math.min(...durations) : null,
    maxMs: durations.length ? Math.max(...durations) : null,
    statuses,
    error: '',
  };
}

async function probeHttpPayloads(target, agent) {
  const rows = [];
  for (const requestPath of HTTP_PATHS) {
    const identity = await rawGet(target, requestPath, { agent });
    const gzip = await rawGet(target, requestPath, { agent, headers: { 'Accept-Encoding': 'gzip' } });
    const identityBytes = identity.ok ? identity.body.length : null;
    const gzipBytes = gzip.ok ? gzip.body.length : null;
    rows.push({
      path: requestPath,
      identity: {
        status: identity.ok ? identity.status : 0,
        bytes: identityBytes,
        ms: identity.ok ? round(identity.ms, 1) : null,
        contentEncoding: codingOf(identity),
        error: identity.error || '',
      },
      gzip: {
        status: gzip.ok ? gzip.status : 0,
        bytes: gzipBytes,
        ms: gzip.ok ? round(gzip.ms, 1) : null,
        contentEncoding: codingOf(gzip),
        error: gzip.error || '',
      },
      ratio: identityBytes && gzipBytes ? round(identityBytes / gzipBytes, 2) : null,
    });
  }
  return rows;
}

async function probeThroughput(target, agent) {
  const response = await rawGet(target, THROUGHPUT_PATH, { agent });
  if (!response.ok) {
    return { path: THROUGHPUT_PATH, bytes: null, ms: null, bytesPerSecond: null, error: response.error };
  }
  const bytes = response.body.length;
  const ms = response.ms;
  return {
    path: THROUGHPUT_PATH,
    bytes,
    ms: round(ms, 1),
    bytesPerSecond: ms > 0 ? Math.round(bytes / (ms / 1000)) : null,
    error: '',
  };
}

// --- ws: one passive client ---------------------------------------------------------------------

function socketBytesRead(client) {
  // ws keeps the underlying net.Socket on `_socket`; its bytesRead is the wire counter
  // (payload bytes are the decoded/INFLATED size, wire bytes the deflated size).
  return Number(client && client._socket && client._socket.bytesRead) || 0;
}

function wsMessageType(data) {
  const text = Buffer.isBuffer(data) ? data.toString('utf8') : String(data);
  try {
    const parsed = JSON.parse(text);
    return String((parsed && (parsed.type || parsed.t)) || 'unknown');
  } catch {
    /* expected: a non-JSON frame -> counted under its own type, never dropped from the tally */
    return 'unparseable';
  }
}

function wsPayloadBytes(data) {
  if (Buffer.isBuffer(data)) return data.length;
  if (data instanceof ArrayBuffer) return data.byteLength;
  return Buffer.byteLength(String(data));
}

async function collectWs(target, options = {}) {
  const seconds = Number(options.seconds) || DEFAULT_SECONDS;
  const sleep = options.sleep || sleepMs;
  const wsUrl = String(options.wsUrl || target).replace(/^http/, 'ws');
  const byType = new Map();
  const empty = {
    seconds,
    url: wsUrl,
    opened: false,
    messages: 0,
    payloadBytes: 0,
    wireBytes: 0,
    extensions: '',
    byType: {},
    error: '',
  };
  const passive = openPassiveClient(wsUrl, options, (data) => {
    const type = wsMessageType(data);
    const bytes = wsPayloadBytes(data);
    const record = byType.get(type) || { messages: 0, payloadBytes: 0 };
    record.messages += 1;
    record.payloadBytes += bytes;
    byType.set(type, record);
  });
  const timedOut = await awaitPassiveOpen(passive, sleep);
  if (timedOut) {
    return { ...empty, error: passive.state.error || 'ws open timed out' };
  }
  if (!passive.state.opened || passive.state.error) {
    return { ...empty, error: passive.state.error || 'ws never opened' };
  }
  await sleep(seconds * 1000);
  const wireBytes = Math.max(0, socketBytesRead(passive.client) - passive.state.wireStart);
  const extensions = String(passive.client.extensions || '');
  const tally = {
    seconds,
    url: wsUrl,
    opened: true,
    messages: 0,
    payloadBytes: 0,
    wireBytes,
    extensions,
    byType: {},
    error: passive.state.error,
  };
  for (const [type, record] of [...byType.entries()].sort((a, b) => (b[1].payloadBytes - a[1].payloadBytes) || a[0].localeCompare(b[0]))) {
    tally.byType[type] = { messages: record.messages, payloadBytes: record.payloadBytes };
    tally.messages += record.messages;
    tally.payloadBytes += record.payloadBytes;
  }
  try { passive.client.close(); } catch { /* expected: the socket may already be closing -- the window is over */ }
  return tally;
}

// --- delta: a second passive client that declares `sessions-delta` -----------------

// Everything the two passive probes share: one client, a promise that settles on open/error/close,
// a wire-byte baseline, and the message callback. Neither probe ever calls send().
function openPassiveClient(wsUrl, options, onMessage) {
  const client = options.wsFactory ? options.wsFactory(wsUrl) : new (loadWebSocket())(wsUrl);
  const state = { opened: false, error: '', wireStart: 0 };
  const openedPromise = new Promise((resolve) => {
    let settled = false;
    const settle = () => {
      if (settled) return;
      settled = true;
      resolve();
    };
    client.on('open', () => {
      state.opened = true;
      state.wireStart = socketBytesRead(client);
      settle();
    });
    client.on('message', (data) => onMessage(data));
    client.on('error', (err) => {
      state.error = String(err?.message || err);
      settle();
    });
    client.on('close', () => {
      if (!state.opened && !state.error) state.error = 'closed before open';
      settle();
    });
  });
  return { client, state, openedPromise };
}

async function awaitPassiveOpen(passive, sleep) {
  const timedOut = await Promise.race([passive.openedPromise.then(() => false), sleep(REQUEST_TIMEOUT_MS).then(() => true)]);
  if (timedOut) {
    // HANDLE: an open that never arrives is reported; the socket is dropped, no retry loop.
    try { passive.client.terminate(); } catch { /* expected: already gone */ }
  }
  return timedOut;
}

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

// Leaves compare by value; object keys are compared order-insensitively, because a row is
// re-serialized per frame and key order is not part of what a viewer sees.
function sameLeaf(previous, next) {
  if (previous === next) return true;
  if (typeof previous !== 'object' || typeof next !== 'object' || previous === null || next === null) return false;
  return stableStringify(previous) === stableStringify(next);
}

// Which row paths moved between two whole rows. Plain objects are recursed into;
// arrays, primitives and null are leaves (a changed array is reported whole), and a path is the
// object keys joined with '.'. The diff runs on both rows as received -- it never reads a clock.
function changedPaths(previous, next, prefix = '', out = []) {
  if (!isPlainObject(previous) || !isPlainObject(next)) {
    if (!sameLeaf(previous, next)) out.push(prefix);
    return out;
  }
  for (const key of new Set([...Object.keys(previous), ...Object.keys(next)])) {
    const path = prefix ? `${prefix}.${key}` : key;
    if (!Object.prototype.hasOwnProperty.call(previous, key) || !Object.prototype.hasOwnProperty.call(next, key)) {
      out.push(path);
      continue;
    }
    changedPaths(previous[key], next[key], path, out);
  }
  return out;
}

function asArray(value) {
  return Array.isArray(value) ? value : [];
}

// An array path (wire form) prints as its dotted name; a string path is already one.
function deltaPathName(path) {
  if (Array.isArray(path)) return path.join('.');
  return typeof path === 'string' ? path : '';
}

// The rows a delta is diffed against: the first `sessions` frame of the window, then the newest row
// seen for that id (an upsert carries the whole row, so the next delta diffs against it).
function keepSessionRows(rows, frame) {
  if (rows.size) return;
  for (const row of asArray(frame?.sessions)) {
    const id = String(row?.id ?? '');
    if (id) rows.set(id, row);
  }
}

// ONE extra passive socket per target for the same window, declaring the `sessions-delta`
// capability. Counts every delta frame and its payload bytes, the `upsert`/`patch` rows, and the
// row paths that moved -- the census, made repeatable.
async function collectDelta(target, options = {}) {
  const seconds = Number(options.seconds) || DEFAULT_SECONDS;
  const sleep = options.sleep || sleepMs;
  const wsUrl = `${String(options.deltaUrl || target).replace(/\/+$/, '').replace(/^http/, 'ws')}${DELTA_CAPS_QUERY}`;
  const rows = new Map();
  const pathCounts = new Map();
  let deltas = 0;
  let bytes = 0;
  let upsertRows = 0;
  let patchRows = 0;
  const countPath = (path) => {
    const name = deltaPathName(path);
    if (name) pathCounts.set(name, (pathCounts.get(name) || 0) + 1);
  };
  const empty = {
    seconds,
    url: wsUrl,
    opened: false,
    deltas: 0,
    bytes: 0,
    upsertRows: 0,
    patchRows: 0,
    meanDeltaBytes: 0,
    topPaths: [],
    error: '',
  };
  const passive = openPassiveClient(wsUrl, options, (data) => {
    const parsed = parseJson(data);
    if (!parsed.ok) return;
    const frame = parsed.value;
    const type = String(frame?.type || frame?.t || '');
    if (type === 'sessions') {
      keepSessionRows(rows, frame);
      return;
    }
    if (type !== 'sessions-delta') return;
    deltas += 1;
    bytes += wsPayloadBytes(data);
    for (const row of asArray(frame?.upsert)) {
      upsertRows += 1;
      const id = String(row?.id ?? '');
      const previous = rows.get(id);
      if (previous !== undefined) for (const path of changedPaths(previous, row)) countPath(path);
      if (id) rows.set(id, row);
    }
    // Adds `patch: [{id, set:[[path, value]...], unset:[path...]}]`; an older box sends none.
    for (const patch of asArray(frame?.patch)) {
      patchRows += 1;
      for (const entry of asArray(patch?.set)) countPath(Array.isArray(entry) ? entry[0] : '');
      for (const path of asArray(patch?.unset)) countPath(path);
    }
  });
  const timedOut = await awaitPassiveOpen(passive, sleep);
  if (timedOut) {
    return { ...empty, error: passive.state.error || 'delta ws open timed out' };
  }
  if (!passive.state.opened || passive.state.error) {
    return { ...empty, error: passive.state.error || 'delta ws never opened' };
  }
  await sleep(seconds * 1000);
  const topPaths = [...pathCounts.entries()]
    .sort((a, b) => (b[1] - a[1]) || a[0].localeCompare(b[0]))
    .slice(0, MAX_DELTA_PATHS)
    .map(([path, count]) => ({ path, count }));
  const tally = {
    seconds,
    url: wsUrl,
    opened: true,
    deltas,
    bytes,
    upsertRows,
    patchRows,
    meanDeltaBytes: deltas ? Math.round(bytes / deltas) : 0,
    topPaths,
    error: '',
  };
  try { passive.client.close(); } catch { /* expected: the socket may already be closing -- the window is over */ }
  return tally;
}

// --- box: two event-loop reads, N seconds apart -------------------------------------------------

function byTypeDelta(before, after) {
  const index = (payload) => {
    const rows = Array.isArray(payload?.wsOutbound?.byType) ? payload.wsOutbound.byType : [];
    return new Map(rows.map((row) => [String(row?.type || ''), { messages: Number(row?.messages) || 0, bytes: Number(row?.bytes) || 0 }]));
  };
  const from = index(before);
  const to = index(after);
  const out = [];
  let reset = false;
  for (const [type, record] of to) {
    const start = from.get(type) || { messages: 0, bytes: 0 };
    const messages = record.messages - start.messages;
    const bytes = record.bytes - start.bytes;
    if (messages < 0 || bytes < 0) reset = true;
    if (messages <= 0) continue;
    out.push({ type, messages, bytes });
  }
  out.sort((a, b) => (b.bytes - a.bytes) || a.type.localeCompare(b.type));
  return { rows: out.slice(0, MAX_BOX_TYPES), reset };
}

function byLinkDelta(before, after) {
  const from = (before?.wsOutbound?.byLink && typeof before.wsOutbound.byLink === 'object') ? before.wsOutbound.byLink : null;
  const to = (after?.wsOutbound?.byLink && typeof after.wsOutbound.byLink === 'object') ? after.wsOutbound.byLink : null;
  if (!from || !to) return null;
  const rows = Object.keys(to).sort().map((link) => ({
    link,
    messages: (Number(to[link]?.messages) || 0) - (Number(from[link]?.messages) || 0),
    bytes: (Number(to[link]?.bytes) || 0) - (Number(from[link]?.bytes) || 0),
  }));
  return rows;
}

// The full-`sessions` frames the
// box emitted, split by CAUSE ('list-reply' = the hub asked for the list, 'broadcast' = the box
// pushed it, 'restore' = the boot-restore variant) and by link. This is the number the report
// exists to move: a steady-state `list-reply peer-control` of 0 means the hub stopped re-pulling.
// Null (never an empty list) when either read has no sessionsFull -- an older server's field is
// absent, and "absent" must not read as "zero traffic".
function sessionsFullDelta(before, after) {
  const from = asRecord(before?.wsOutbound?.sessionsFull);
  const to = asRecord(after?.wsOutbound?.sessionsFull);
  if (!from || !to) return null;
  const rows = [];
  for (const cause of Object.keys(to).sort()) {
    for (const link of Object.keys(asRecord(to[cause]) || {}).sort()) {
      const start = asRecord(from[cause]?.[link]) || {};
      const messages = (Number(to[cause][link]?.messages) || 0) - (Number(start.messages) || 0);
      const bytes = (Number(to[cause][link]?.bytes) || 0) - (Number(start.bytes) || 0);
      if (messages === 0 && bytes === 0) continue;
      rows.push({ cause, link, messages, bytes });
    }
  }
  return rows;
}

// The hub catalog watch's counters (fetches per trigger, sweep/mesh skips) as a
// before/after delta. Same rule as sessionsFullDelta: a null on either side (an older server has no
// catalogWatch, or the module is absent) yields null, not a fabricated zero.
function catalogWatchDelta(before, after) {
  const from = asRecord(before?.catalogWatch);
  const to = asRecord(after?.catalogWatch);
  if (!from || !to) return null;
  const rows = [];
  for (const kind of ['fetches', 'skipped']) {
    const toCounts = asRecord(to[kind]) || {};
    const fromCounts = asRecord(from[kind]) || {};
    for (const trigger of Object.keys(toCounts).sort()) {
      const n = (Number(toCounts[trigger]) || 0) - (Number(fromCounts[trigger]) || 0);
      if (n === 0) continue;
      rows.push({ kind, trigger, n });
    }
  }
  return rows;
}

// A plain object or nothing: an array, a string or a missing field is "not present" (the callers
// above turn that into null rather than into zeroes).
function asRecord(value) {
  return value && typeof value === 'object' && !Array.isArray(value) ? value : null;
}

async function probeBox(target, options = {}) {
  const seconds = Number(options.seconds) || DEFAULT_SECONDS;
  const sleep = options.sleep || sleepMs;
  const empty = (error) => ({ seconds, byType: [], byLink: null, sessionsFull: null, catalogWatch: null, sinceMs: null, error });
  const before = await rawGet(target, EVENT_LOOP_PATH);
  if (!before.ok) return empty(before.error);
  const beforeJson = parseJson(before.body);
  if (!beforeJson.ok) return empty(`event-loop: ${beforeJson.error}`);
  await sleep(seconds * 1000);
  const after = await rawGet(target, EVENT_LOOP_PATH);
  if (!after.ok) return empty(after.error);
  const afterJson = parseJson(after.body);
  if (!afterJson.ok) return empty(`event-loop: ${afterJson.error}`);
  const delta = byTypeDelta(beforeJson.value, afterJson.value);
  return {
    seconds,
    byType: delta.rows,
    byLink: byLinkDelta(beforeJson.value, afterJson.value),
    sessionsFull: sessionsFullDelta(beforeJson.value, afterJson.value),
    catalogWatch: catalogWatchDelta(beforeJson.value, afterJson.value),
    sinceMs: Number(afterJson.value?.wsOutbound?.sinceMs) || null,
    reset: delta.reset,
    error: '',
  };
}

function parseJson(buffer) {
  try {
    return { ok: true, value: JSON.parse(Buffer.isBuffer(buffer) ? buffer.toString('utf8') : String(buffer)) };
  } catch (error) {
    // HANDLE: a non-JSON body is reported as this probe's error; the run continues.
    return { ok: false, error: `invalid JSON (${error.message})` };
  }
}

// --- typing: perf-summary rather than the DB ----------------------------------------------------

// Key-to-paint, the same quantity lib/typing-interaction-trace.js:382 prices: painted - browser
// keydown. `startedAt` is the fallback when a row has no explicit browser-keydown stamp.
function typingKtpMs(row) {
  const paintedAt = Number(row?.stages?.painted?.at);
  const keydownAt = Number(row?.stages?.['browser-keydown']?.at ?? row?.startedAt);
  if (!Number.isFinite(paintedAt) || !Number.isFinite(keydownAt)) return null;
  return { paintedAt, ktpMs: Math.max(0, paintedAt - keydownAt) };
}

function typingRollups(summary, options = {}) {
  const minutes = Number.isFinite(options.minutes) ? Number(options.minutes) : DEFAULT_TYPING_MINUTES;
  const now = Number(options.now) || Date.now();
  const interactions = Array.isArray(summary?.typingInteractions?.interactions) ? summary.typingInteractions.interactions : [];
  const cutoff = minutes > 0 ? now - minutes * 60_000 : -Infinity;
  const bySession = new Map();
  let matched = 0;
  for (const row of interactions) {
    const ktp = typingKtpMs(row);
    if (!ktp || ktp.paintedAt < cutoff) continue;
    matched += 1;
    const sessionId = String(row?.sessionId || row?.ctmSessionId || 'unknown');
    const provider = String(row?.agentType || 'unknown');
    const key = `${sessionId}\u0000${provider}`;
    const bucket = bySession.get(key) || { sessionId, provider, samples: [] };
    bucket.samples.push(ktp.ktpMs);
    bySession.set(key, bucket);
  }
  const sessions = [...bySession.values()]
    .map((bucket) => ({
      sessionId: bucket.sessionId,
      provider: bucket.provider,
      n: bucket.samples.length,
      p50Ms: percentile(bucket.samples, 0.5),
      p95Ms: percentile(bucket.samples, 0.95),
      maxMs: Math.max(...bucket.samples),
    }))
    .sort((a, b) => a.sessionId.localeCompare(b.sessionId) || a.provider.localeCompare(b.provider));
  return {
    minutes,
    interactions: matched,
    retained: interactions.length,
    sessions,
    providers: summary?.typingInteractions?.providers || {},
  };
}

async function probeTyping(target, options = {}) {
  const minutes = Number.isFinite(options.minutes) ? Number(options.minutes) : DEFAULT_TYPING_MINUTES;
  const response = await rawGet(target, PERF_SUMMARY_PATH);
  if (!response.ok) return { minutes, interactions: 0, sessions: [], providers: {}, error: response.error };
  const parsed = parseJson(response.body);
  if (!parsed.ok) return { minutes, interactions: 0, sessions: [], providers: {}, error: `perf-summary: ${parsed.error}` };
  return { ...typingRollups(parsed.value, { minutes, now: options.now }), error: '' };
}

// --- one target ---------------------------------------------------------------------------------

async function benchTarget(target, options = {}) {
  const agent = new http.Agent({ keepAlive: true, maxSockets: 1 });
  const result = { target, reachable: true, error: '' };
  try {
    result.floor = await probeFloor(target, agent, { samples: options.floorSamples });
    if (result.floor.error && result.floor.n === 0) {
      result.reachable = false;
      result.error = `unreachable: ${result.floor.error}`;
      return result;
    }
    result.http = await probeHttpPayloads(target, agent);
    result.throughput = await probeThroughput(target, agent);
    result.ws = await collectWs(target, options);
    result.delta = await collectDelta(target, options);
    result.box = await probeBox(target, options);
    result.typing = await probeTyping(target, { minutes: options.typingMinutes, now: options.now });
  } finally {
    agent.destroy();
  }
  return result;
}

// --- table --------------------------------------------------------------------------------------

function ms(value) {
  return value === null || value === undefined ? 'n/a' : `${round(value, 1)} ms`;
}

function bytes(value) {
  return value === null || value === undefined ? 'n/a' : `${value} B`;
}

function renderTable(result) {
  const lines = [];
  lines.push(`[remote-bench] ${result.startedAt} seconds=${result.options.seconds} typing-minutes=${result.options.typingMinutes}`);
  const link = result.link;
  // `skipped` is tested FIRST -- a link object that was never probed has no tcpMedianMs, so
  // testing the median first printed `rendezvous undefined` for every skipped link.
  if (link && link.skipped) {
    lines.push(`link            skipped: ${link.skipped}`);
  } else if (link && !link.error && link.tcpMedianMs !== null) {
    lines.push(`link            rendezvous ${link.url} tcp ${ms(link.tcpMedianMs)} tls ${link.tlsMedianMs === null ? 'n/a' : ms(link.tlsMedianMs)} (median of ${link.samples})`);
  } else {
    lines.push(`link            unreachable: ${link ? link.error || 'no samples' : 'not probed'}`);
  }
  for (const target of result.targets) {
    lines.push(`target          ${target.target}${target.reachable ? '' : `  UNREACHABLE: ${target.error}`}`);
    if (target.floor) {
      lines.push(`floor           GET ${target.floor.path} n ${target.floor.n} p50 ${ms(target.floor.p50Ms)} p95 ${ms(target.floor.p95Ms)}${target.floor.error ? ` error ${target.floor.error}` : ''}`);
    }
    for (const row of target.http || []) {
      const gzip = row.gzip.contentEncoding ? row.gzip.contentEncoding : 'none';
      lines.push(`http            GET ${row.path} identity ${bytes(row.identity.bytes)} ${ms(row.identity.ms)} | gzip ${bytes(row.gzip.bytes)} ${ms(row.gzip.ms)} enc ${gzip} | ${row.ratio === null ? 'n/a' : `${row.ratio}x`}`);
    }
    if (target.throughput) {
      lines.push(`throughput      GET ${target.throughput.path} ${bytes(target.throughput.bytes)} ${ms(target.throughput.ms)} ${target.throughput.bytesPerSecond === null ? 'n/a' : `${target.throughput.bytesPerSecond} B/s`}`);
    }
    if (target.ws) {
      lines.push(`ws              messages ${target.ws.messages} payload ${bytes(target.ws.payloadBytes)} wire ${bytes(target.ws.wireBytes)} extensions ${target.ws.extensions || 'none'}${target.ws.error ? ` error ${target.ws.error}` : ''}`);
      for (const [type, record] of Object.entries(target.ws.byType || {})) {
        lines.push(`ws.type         ${type} msgs ${record.messages} payload ${bytes(record.payloadBytes)}`);
      }
    }
    if (target.delta) {
      lines.push(`delta           deltas ${target.delta.deltas} bytes ${bytes(target.delta.bytes)} mean ${bytes(target.delta.meanDeltaBytes)} upserts ${target.delta.upsertRows} patches ${target.delta.patchRows}${target.delta.error ? ` error ${target.delta.error}` : ''}`);
      for (const row of target.delta.topPaths || []) {
        lines.push(`delta.path      ${row.path} count ${row.count}`);
      }
      if (!(target.delta.topPaths || []).length && !target.delta.error) {
        lines.push(`delta           no changed row paths in ${target.delta.seconds}s`);
      }
    }
    if (target.box) {
      for (const row of target.box.byType || []) {
        lines.push(`box             byType ${row.type} msgs ${row.messages} bytes ${row.bytes}`);
      }
      for (const row of target.box.byLink || []) {
        lines.push(`box             byLink ${row.link} msgs ${row.messages} bytes ${row.bytes}`);
      }
      // The full `sessions` frames by cause: a steady state reads `list-reply peer-control`
      // here and expects 0 once the hub stops re-pulling a box whose stream is current.
      for (const row of target.box.sessionsFull || []) {
        lines.push(`box             sessionsFull ${row.cause} ${row.link} msgs ${row.messages} bytes ${row.bytes}`);
      }
      // The hub side of the same question, off the SAME endpoint (the counters live where the
      // catalog watch runs): how many catalog fetches per trigger, and how many sweeps skipped.
      for (const row of target.box.catalogWatch || []) {
        lines.push(`hub             catalogWatch ${row.kind} ${row.trigger} ${row.n}`);
      }
      if (target.box.error) lines.push(`box             error ${target.box.error}`);
      if (!(target.box.byType || []).length && !target.box.error) lines.push(`box             no outbound traffic in ${target.box.seconds}s`);
    }
    if (target.typing) {
      for (const session of target.typing.sessions || []) {
        lines.push(`typing          ${session.sessionId} ${session.provider} n ${session.n} p50 ${ms(session.p50Ms)} p95 ${ms(session.p95Ms)}`);
      }
      if (target.typing.error) lines.push(`typing          error ${target.typing.error}`);
      if (!(target.typing.sessions || []).length && !target.typing.error) {
        lines.push(`typing          no typing interactions in the last ${target.typing.minutes} min (retained ${target.typing.retained ?? 0})`);
      }
    }
  }
  return lines;
}

// --- driver -------------------------------------------------------------------------------------

async function runBench(options = {}) {
  const argv = options.argv || [];
  const parsed = parseArgs(argv);
  if (parsed.error) {
    return { exitCode: 2, lines: [usageText(), `[remote-bench] ${parsed.error}`], result: null };
  }
  if (parsed.help) {
    return { exitCode: 0, lines: [usageText()], result: null };
  }
  const psOutput = options.psOutput !== undefined ? options.psOutput : readPsOutput();
  const targets = parsed.targets.length ? parsed.targets : parseTargetsFromPs(psOutput);
  if (!targets.length) {
    return {
      exitCode: 2,
      lines: [
        usageText(),
        '[remote-bench] no --target given and no `-L <port>:127.0.0.1:3456` ssh forward found on this host',
      ],
      result: null,
    };
  }
  // The file wins; a hub that only has an ssh `ProxyCommand chisel client … https://host`
  // falls back to that URL, and only with neither is the link row skipped.
  const serverUrl = options.serverUrl !== undefined
    ? options.serverUrl
    : (readRendezvousUrl() || rendezvousUrlFromPs(psOutput));
  const link = serverUrl
    ? await (options.rendezvousProbe || probeRendezvous)(serverUrl, { samples: LINK_SAMPLES })
    : { skipped: `no server-url under ${awayPathHome()} and no chisel client in ps` };
  const benchOptions = {
    seconds: parsed.seconds,
    typingMinutes: parsed.typingMinutes,
    sleep: options.sleep,
    wsFactory: options.wsFactory,
    floorSamples: options.floorSamples,
    now: options.now,
  };
  const results = [];
  for (const target of targets) {
    results.push(await benchTarget(target, benchOptions));
  }
  const result = {
    bench: { version: BENCH_VERSION, startedAt: new Date().toISOString() },
    startedAt: new Date().toISOString(),
    options: { seconds: parsed.seconds, typingMinutes: parsed.typingMinutes, targets },
    link,
    targets: results,
  };
  result.exitCode = results.some((entry) => !entry.reachable) ? 2 : 0;
  const lines = parsed.json ? [stableStringify(result)] : renderTable(result);
  return { exitCode: result.exitCode, lines, result };
}

async function main(argv = process.argv.slice(2), deps = {}) {
  const run = await runBench({ argv, ...deps });
  process.stdout.write(`${run.lines.join('\n')}\n`);
  process.exitCode = run.exitCode;
  return run;
}

if (require.main === module) {
  main().catch((error) => {
    process.stderr.write(`remote-bench: fatal: ${error && error.stack ? error.stack : error}\n`);
    process.exitCode = 2;
  });
}

module.exports = {
  awayPathHome,
  benchTarget,
  catalogWatchDelta,
  collectDelta,
  collectWs,
  main,
  parseArgs,
  parseTargetsFromPs,
  probeRendezvous,
  rendezvousUrlFromPs,
  renderTable,
  runBench,
  sessionsFullDelta,
  sleepMs,
  stableStringify,
  typingRollups,
  usageText,
};
