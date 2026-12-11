#!/usr/bin/env node
'use strict';

// Dev-only: seed ONE long, synthetic (no private data) Claude-format session into a running
// `bash tools/dev.sh --fresh` instance, so its desktop Conv view can be screenshotted reproducibly.
//
//   node packages/ctm/bin/dev-seed-conversation.js --port <devCtmPort> [--turns 240] [--images 6]
//        [--title "conv-ux seed"] [--seed 1] [--data-dir /tmp/memda-dev-<port>]
//   → prints {"sessionId":…,"url":"http://localhost:<port>/index.html#session=<id>&view=conv"}
//
// Registration uses the instance's own paths, never a hand-built UI state:
//   1. WS `create` (server/init/08.js message handler → lib/session-create) with `cmd` = an idle
//      placeholder named `claude` under the dev data dir. An absolute cmd is kept verbatim by
//      lib/launch-plan-worker.js resolvePublishedCliCommand ('explicit-path'), so the real Claude
//      CLI is never started and no login can happen. The server writes the ctm_sessions row and
//      the agent_sessions row (agent_session_id = tab id, via the injected `--session-id`).
//   2. The Claude-Code-format JSONL is written under the DEV data dir, and the agent_sessions row's
//      jsonl_path/file_size/modified_at are filled in (the columns db upsertSession writes for an
//      imported transcript, server/api-prompts/part-03.js _upsertConversationImportMetadataOnly).
//   3. GET /api/session/messages?conversationContract=4 finds no rows yet and kicks the server's
//      own targeted import (lib/api/session-messages/parts/01-functions.js → _kickUiRowMissImport,
//      server/parts/21-api-session-2.js), which builds the conversation store + turn index.
// Guarded: refuses ports 3456/3457 and any data dir outside /tmp/memda-dev-*.

const fs = require('node:fs');
const path = require('node:path');
const zlib = require('node:zlib');
const crypto = require('node:crypto');
const http = require('node:http');

const DEFAULTS = Object.freeze({ turns: 240, images: 6, title: 'conv-ux seed', seed: 1 });
const PRIMARY_PORTS = new Set([3456, 3457]);
const DEV_DIR_PREFIX = '/tmp/memda-dev-';
const BASE_TIME_MS = Date.UTC(2026, 10, 2, 8, 30, 0); // fixed, so the transcript is reproducible
const MODEL = 'claude-sonnet-4-5-20250929';
const VERSION = '2.0.31';

// ── guard ────────────────────────────────────────────────────────────────────────────────────
function assertDevTarget({ port, dataDir }) {
  const p = Number(port);
  if (!Number.isInteger(p) || p < 1024 || p > 65535) throw new Error(`refusing: invalid port ${port}`);
  if (PRIMARY_PORTS.has(p)) throw new Error(`refusing: port ${p} is the primary CTM/Memda instance`);
  const dir = path.resolve(String(dataDir || ''));
  if (!dir.startsWith(DEV_DIR_PREFIX) || dir.length <= DEV_DIR_PREFIX.length || dir.includes('..')) {
    throw new Error(`refusing: data dir ${dir} is not a dev instance dir (${DEV_DIR_PREFIX}*)`);
  }
  return { port: p, dataDir: dir };
}

// ── deterministic PRNG (mulberry32) ──────────────────────────────────────────────────────────
function createRng(seed) {
  let a = (Number(seed) >>> 0) || 1;
  const next = () => {
    a = (a + 0x6D2B79F5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  const int = (lo, hi) => lo + Math.floor(next() * (hi - lo + 1));
  const pick = (arr) => arr[Math.floor(next() * arr.length)];
  const chance = (p) => next() < p;
  const hex = (n) => { let s = ''; for (let i = 0; i < n; i += 1) s += Math.floor(next() * 16).toString(16); return s; };
  const uuid = () => `${hex(8)}-${hex(4)}-4${hex(3)}-${'89ab'[int(0, 3)]}${hex(3)}-${hex(12)}`;
  return { next, int, pick, chance, hex, uuid };
}

// ── tiny PNG encoder (solid RGB) ─────────────────────────────────────────────────────────────
const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xEDB88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();
function crc32(buf) {
  let c = 0xFFFFFFFF;
  for (const b of buf) c = CRC_TABLE[(c ^ b) & 0xFF] ^ (c >>> 8);
  return (c ^ 0xFFFFFFFF) >>> 0;
}
function pngChunk(type, data) {
  const len = Buffer.alloc(4); len.writeUInt32BE(data.length);
  const body = Buffer.concat([Buffer.from(type, 'ascii'), data]);
  const crc = Buffer.alloc(4); crc.writeUInt32BE(crc32(body));
  return Buffer.concat([len, body, crc]);
}
function solidPng(width, height, [r, g, b]) {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0); ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; ihdr[9] = 2; ihdr[10] = 0; ihdr[11] = 0; ihdr[12] = 0; // 8-bit RGB
  const row = Buffer.alloc(1 + width * 3);
  for (let x = 0; x < width; x += 1) { row[1 + x * 3] = r; row[2 + x * 3] = g; row[3 + x * 3] = b; }
  const raw = Buffer.concat(Array.from({ length: height }, () => row));
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A]),
    pngChunk('IHDR', ihdr), pngChunk('IDAT', zlib.deflateSync(raw)), pngChunk('IEND', Buffer.alloc(0)),
  ]);
}

// ── synthetic text ───────────────────────────────────────────────────────────────────────────
const WORDS = ('the a renderer layout queue panel scroll gutter outline turn card pill badge timer cache index '
  + 'cursor page window margin border shadow theme contrast token spacing column header footer anchor '
  + 'button label tooltip handler event frame budget latency worker thread sample metric report draft '
  + 'review patch branch module helper fixture test check value state store record field limit offset '
  + 'please could we should then also maybe quickly carefully again later first next after before').split(' ');
const FILES = ['src/view/list.js', 'src/view/card.js', 'lib/pager.js', 'lib/format.js', 'css/layout.css',
  'tests/pager.test.js', 'docs/notes.md', 'src/store/index.js', 'bin/build.js', 'lib/clock.js'];
const TOOLS = ['Bash', 'Read', 'Edit', 'Grep', 'Glob', 'Write', 'Bash', 'Read'];
const IMAGE_COLOURS = [[66, 133, 244], [219, 68, 55], [244, 180, 0], [15, 157, 88], [171, 71, 188], [0, 172, 193],
  [255, 112, 67], [158, 157, 36]];

function sentence(rng, min = 6, max = 16) {
  const n = rng.int(min, max);
  const words = Array.from({ length: n }, () => rng.pick(WORDS));
  const s = words.join(' ');
  return s[0].toUpperCase() + s.slice(1) + rng.pick(['.', '.', '.', '?']);
}
function promptText(rng) {
  const lines = Array.from({ length: rng.int(1, 6) }, () => sentence(rng));
  if (rng.chance(0.3)) lines[0] = `**${lines[0].replace(/[.?]$/, '')}** — ${sentence(rng, 3, 6)}`;
  if (rng.chance(0.25)) lines.push(`Check \`${rng.pick(FILES)}\` around line ${rng.int(10, 900)}.`);
  if (rng.chance(0.15)) lines.push(`- ${sentence(rng, 3, 7)}`, `- ${sentence(rng, 3, 7)}`);
  return lines.join('\n');
}
function answerText(rng) {
  const parts = [Array.from({ length: rng.int(2, 4) }, () => sentence(rng)).join(' ')];
  parts.push(Array.from({ length: rng.int(2, 5) }, () => `- ${sentence(rng, 4, 10)}`).join('\n'));
  if (rng.chance(0.35)) {
    const name = rng.pick(['clamp', 'pageOf', 'formatTurn', 'nextCursor']);
    parts.push(['```js', `function ${name}(value, limit) {`, `  if (value > limit) return limit;`,
      `  return Math.max(0, value);`, '}', '```'].join('\n'));
  }
  if (rng.chance(0.5)) parts.push(Array.from({ length: rng.int(1, 3) }, () => sentence(rng)).join(' '));
  return parts.join('\n\n');
}
function toolCall(rng) {
  const name = rng.pick(TOOLS);
  const file = rng.pick(FILES);
  const failed = rng.chance(0.15);
  const input = name === 'Bash' ? { command: rng.pick(['npm test -- --grep pager', 'git status --short', `wc -l ${file}`, 'node bin/build.js --check']), description: sentence(rng, 3, 6) }
    : name === 'Read' ? { file_path: `/workspace/${file}` }
      : name === 'Edit' ? { file_path: `/workspace/${file}`, old_string: 'return value;', new_string: 'return clamp(value, limit);' }
        : name === 'Write' ? { file_path: `/workspace/${file}`, content: `${sentence(rng)}\n` }
          : { pattern: rng.pick(['pageOf', 'TODO', 'scrollTop', 'turnKey']), path: '/workspace/src' };
  const ok = name === 'Bash' ? Array.from({ length: rng.int(1, 6) }, () => sentence(rng, 3, 9)).join('\n')
    : name === 'Read' ? Array.from({ length: rng.int(3, 8) }, (_, i) => `${i + 1}\t${sentence(rng, 3, 8)}`).join('\n')
      : name === 'Grep' || name === 'Glob' ? Array.from({ length: rng.int(1, 4) }, () => `/workspace/${rng.pick(FILES)}`).join('\n')
        : `The file /workspace/${file} has been updated.`;
  const result = failed ? `Exit code 1\nError: ${sentence(rng, 4, 9)}` : ok;
  return { name, input, result, failed };
}

// ── transcript generator (pure) ──────────────────────────────────────────────────────────────
function generateTranscript(opts = {}) {
  const turns = Math.max(1, Math.floor(Number(opts.turns ?? DEFAULTS.turns)));
  const images = Math.max(0, Math.min(turns, Math.floor(Number(opts.images ?? DEFAULTS.images))));
  const sessionId = String(opts.sessionId || '00000000-0000-4000-8000-000000000000');
  const cwd = String(opts.cwd || '/workspace');
  const rng = createRng(opts.seed ?? DEFAULTS.seed);
  const imagePng = opts.imagePng || ((i) => solidPng(800, 500, IMAGE_COLOURS[i % IMAGE_COLOURS.length]));
  const imageTurns = new Set();
  while (imageTurns.size < images) imageTurns.add(rng.int(0, turns - 1));
  const compactTurns = new Set([0.3, 0.55, 0.8].map((f) => Math.floor(turns * f)).filter((t) => t > 0));
  const lines = [];
  const imagePrompts = [];
  const stats = { turns: 0, images: 0, compactions: 0, thinking: 0, toolCalls: 0, failedTools: 0, contextNotes: 0, durationsMs: [] };
  let parent = null;
  let now = BASE_TIME_MS;
  let imageNo = 0;
  const common = () => ({ isSidechain: false, userType: 'external', cwd, sessionId, version: VERSION, gitBranch: 'main' });
  const ts = (ms) => new Date(ms).toISOString();
  const push = (rec) => { const uuid = rng.uuid(); lines.push({ parentUuid: parent, ...common(), ...rec, uuid }); parent = uuid; return uuid; };
  const assistant = (at, content, stop = null) => push({
    type: 'assistant', timestamp: ts(at), requestId: `req_${rng.hex(24)}`,
    message: { model: MODEL, id: `msg_${rng.hex(24)}`, type: 'message', role: 'assistant', content, stop_reason: stop, stop_sequence: null,
      usage: { input_tokens: rng.int(3, 40), cache_creation_input_tokens: rng.int(0, 4000), cache_read_input_tokens: rng.int(10000, 150000), output_tokens: rng.int(20, 1800) } },
  });

  for (let t = 0; t < turns; t += 1) {
    if (compactTurns.has(t)) {
      const boundary = rng.uuid();
      lines.push({ parentUuid: null, logicalParentUuid: parent, ...common(), type: 'system', subtype: 'compact_boundary',
        content: 'Conversation compacted', isMeta: false, timestamp: ts(now), uuid: boundary, level: 'info',
        compactMetadata: { trigger: 'auto', preTokens: rng.int(150000, 190000) } });
      parent = boundary;
      push({ type: 'user', timestamp: ts(now + 1000), isVisibleInTranscriptOnly: true, isCompactSummary: true,
        message: { role: 'user', content: `This session is being continued from a previous conversation that ran out of context. The conversation is summarized below:\n\n${answerText(rng)}` } });
      stats.compactions += 1;
      now += 5000;
    }
    const start = now;
    const text = promptText(rng);
    if (imageTurns.has(t)) {
      imageNo += 1;
      const png = imagePng(imageNo - 1);
      const data = png.toString('base64');
      imagePrompts.push({ label: `[Image #${imageNo}]`, atMs: start, text: `[Image #${imageNo}] ${text}`, png });
      push({ type: 'user', timestamp: ts(start), message: { role: 'user', content: [
        { type: 'text', text: `[Image #${imageNo}] ${text}` },
        { type: 'image', source: { type: 'base64', media_type: 'image/png', data } }] } });
      stats.images += 1;
    } else {
      push({ type: 'user', timestamp: ts(start), message: { role: 'user', content: text } });
    }
    stats.turns += 1;
    if (rng.chance(0.25)) {
      for (let n = rng.int(1, 3); n > 0; n -= 1) {
        push({ type: 'user', isMeta: true, timestamp: ts(start + 200), message: { role: 'user', content:
          `<local-command-stdout>${sentence(rng, 4, 10)}</local-command-stdout>` } });
        stats.contextNotes += 1;
      }
    }
    // 5 s … 15 min, skewed short (log-uniform).
    const durationMs = Math.round(Math.exp(Math.log(5000) + rng.next() * (Math.log(900000) - Math.log(5000))));
    stats.durationsMs.push(durationMs);
    const steps = [];
    for (let k = rng.int(0, 5); k > 0; k -= 1) steps.push('thinking');
    for (let k = rng.int(0, 8); k > 0; k -= 1) steps.push('tool');
    for (let i = steps.length - 1; i > 0; i -= 1) { const j = rng.int(0, i); [steps[i], steps[j]] = [steps[j], steps[i]]; }
    steps.forEach((kind, i) => {
      const at = start + Math.round(((i + 1) / (steps.length + 1)) * durationMs);
      if (kind === 'thinking') {
        assistant(at, [{ type: 'thinking', thinking: Array.from({ length: rng.int(1, 4) }, () => sentence(rng)).join(' '), signature: rng.hex(32) }]);
        stats.thinking += 1;
        return;
      }
      const call = toolCall(rng);
      const id = `toolu_${rng.hex(24)}`;
      assistant(at, [{ type: 'tool_use', id, name: call.name, input: call.input }], 'tool_use');
      push({ type: 'user', timestamp: ts(at + 400), message: { role: 'user', content: [
        { tool_use_id: id, type: 'tool_result', content: call.result, ...(call.failed ? { is_error: true } : {}) }] },
      toolUseResult: call.failed ? `Error: ${call.result}` : { stdout: call.result, stderr: '', interrupted: false, isImage: false } });
      stats.toolCalls += 1;
      if (call.failed) stats.failedTools += 1;
    });
    assistant(start + durationMs, [{ type: 'text', text: answerText(rng) }], 'end_turn');
    now = start + durationMs + rng.int(20000, 1500000);
  }
  return { lines, stats, imagePrompts, endMs: now };
}

// ── registration against a running dev instance ──────────────────────────────────────────────
const FAKE_AGENT = `#!/usr/bin/env node
'use strict';
// conv-seed placeholder: stands in for the agent CLI of a seeded dev session. Talks to no model,
// starts no login, ignores its arguments and input, and idles until the session is closed.
process.stdout.write('conv-seed placeholder agent (idle)\\r\\n');
process.stdin.on('data', () => {});
process.stdin.resume();
setInterval(() => {}, 1 << 30);
`;

function wsCreate({ port, id, cmd, cwd, timeoutMs = 30000 }) {
  const { TERMINAL_PROTOCOL_EPOCH } = require('../lib/client-build-info');
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}/`);
    const timer = setTimeout(() => { try { ws.close(); } catch { /* expected: closing a socket that never opened */ } reject(new Error('create timed out')); }, timeoutMs);
    ws.onopen = () => {
      ws.send(JSON.stringify({ type: 'client-info', terminalProtocol: TERMINAL_PROTOCOL_EPOCH, surface: 'desktop' }));
      ws.send(JSON.stringify({ type: 'create', id, cmd, args: [], cwd, cols: 120, rows: 30 }));
    };
    ws.onmessage = (ev) => {
      let msg;
      try { msg = JSON.parse(ev.data); } catch { return; /* expected: a non-JSON frame is not for us */ }
      if (msg.id !== id) return;
      if (msg.type === 'created') { clearTimeout(timer); ws.close(); resolve(msg); }
      else if (msg.type === 'error') { clearTimeout(timer); ws.close(); reject(new Error(`create refused: ${msg.code || ''} ${msg.message || ''}`)); }
    };
    ws.onerror = (e) => { clearTimeout(timer); reject(new Error(`ws error: ${e.message || 'connect failed'}`)); };
  });
}

function httpJson(port, method, urlPath, body, contentType = 'application/json') {
  return new Promise((resolve, reject) => {
    const data = Buffer.isBuffer(body) ? body : (body ? JSON.stringify(body) : null);
    const req = http.request({ host: '127.0.0.1', port, path: urlPath, method, timeout: 15000,
      headers: data ? { 'content-type': contentType, 'content-length': Buffer.byteLength(data) } : {} }, (res) => {
      let raw = '';
      res.on('data', (c) => { raw += c; });
      res.on('end', () => { let json = null; try { json = JSON.parse(raw); } catch { /* expected: non-JSON body */ } resolve({ status: res.statusCode, json }); });
    });
    req.on('timeout', () => req.destroy(new Error('http timeout')));
    req.on('error', reject);
    if (data) req.write(data);
    req.end();
  });
}

function linkTranscript({ dataDir, sessionId, jsonlPath, cwd }) {
  const Database = require('better-sqlite3');
  const stat = fs.statSync(jsonlPath);
  // agent_sessions is a core-domain table: core.db after the domain split, the base file before it.
  for (const file of ['core.db', 'task-manager.db']) {
    const dbPath = path.join(dataDir, file);
    if (!fs.existsSync(dbPath)) continue;
    const db = new Database(dbPath);
    try {
      db.pragma('busy_timeout = 10000');
      const has = db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='agent_sessions'").get();
      if (!has) continue;
      const res = db.prepare(`UPDATE agent_sessions SET jsonl_path = ?, file_size = ?, modified_at = ?, project_path = ?
        WHERE agent_session_id = ? AND ctm_session_id = ?`).run(jsonlPath, stat.size, stat.mtime.toISOString(), cwd, sessionId, sessionId);
      if (res.changes === 1) return dbPath;
    } finally { db.close(); }
  }
  throw new Error(`no agent_sessions row for ${sessionId} in ${dataDir}`);
}

// The desktop composer's own two calls (public/index.html: /api/images/upload, then
// /api/sessions/<id>/image-refs): store the PNG, then record the per-submission manifest the
// v4 page joins back onto the prompt by timestamp (lib/session-image-refs.js).
async function recordImages(port, sessionId, imagePrompts) {
  let recorded = 0;
  for (const [i, img] of imagePrompts.entries()) {
    const name = `conv-seed-${i + 1}.png`;
    const up = await httpJson(port, 'POST', `/api/images/upload?prompt_id=0&filename=${name}`, img.png, 'image/png');
    if (up.status !== 201 || !up.json) throw new Error(`image upload refused: ${up.status}`);
    const ref = await httpJson(port, 'POST', `/api/sessions/${encodeURIComponent(sessionId)}/image-refs`, {
      sessionId, submittedAt: img.atMs, promptText: img.text,
      images: [{ id: up.json.id || null, label: img.label, filename: up.json.filename, path: up.json.path, url: up.json.url }],
    });
    if (ref.status !== 200 || !ref.json || !(ref.json.links || []).length) throw new Error(`image-refs refused: ${ref.status} ${JSON.stringify(ref.json)}`);
    recorded += 1;
  }
  return recorded;
}

async function waitForTurns(port, sessionId, deadlineMs) {
  const q = `/api/session/messages?id=${encodeURIComponent(sessionId)}&mode=turns&conversationContract=4&limit=20`;
  const until = Date.now() + deadlineMs;
  let last = null;
  while (Date.now() < until) {
    last = await httpJson(port, 'GET', q).catch((e) => ({ status: 0, json: { error: e.message } }));
    if (last.status === 200 && last.json && JSON.stringify(last.json).includes('"turnId"')) return last.json;
    await new Promise((r) => setTimeout(r, 1000));
  }
  throw new Error(`conversation not readable after ${deadlineMs} ms (last ${last && last.status})`);
}

function parseArgs(argv) {
  const o = { ...DEFAULTS, port: null, dataDir: null, sessionId: null };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    const v = () => { if (argv[i + 1] === undefined) throw new Error(`missing value for ${a}`); i += 1; return argv[i]; };
    if (a === '--port') o.port = Number(v());
    else if (a === '--turns') o.turns = Number(v());
    else if (a === '--images') o.images = Number(v());
    else if (a === '--title') o.title = v();
    else if (a === '--seed') o.seed = Number(v());
    else if (a === '--data-dir') o.dataDir = v();
    else if (a === '--session-id') o.sessionId = v();
    else throw new Error(`unknown argument: ${a}`);
  }
  if (!o.port) throw new Error('usage: dev-seed-conversation.js --port <devCtmPort> [--turns N] [--images N] [--title T] [--seed N] [--data-dir DIR]');
  o.dataDir = o.dataDir || `${DEV_DIR_PREFIX}${o.port}`;
  return o;
}

async function main(argv = process.argv.slice(2)) {
  const opts = parseArgs(argv);
  const { port, dataDir } = assertDevTarget(opts);
  if (!fs.existsSync(path.join(dataDir, 'core.db')) && !fs.existsSync(path.join(dataDir, 'task-manager.db'))) {
    throw new Error(`refusing: ${dataDir} holds no CTM database (is the dev instance on :${port} running?)`);
  }
  const sessionId = opts.sessionId || crypto.randomUUID();
  const root = path.join(dataDir, 'conv-seed');
  const cwd = path.join(root, 'workspace', sessionId.slice(0, 8));
  const agent = path.join(root, 'bin', 'claude');
  const jsonlPath = path.join(root, 'projects', cwd.replace(/[^A-Za-z0-9]/g, '-'), `${sessionId}.jsonl`);
  for (const d of [cwd, path.dirname(agent), path.dirname(jsonlPath)]) fs.mkdirSync(d, { recursive: true });
  fs.writeFileSync(agent, FAKE_AGENT, { mode: 0o755 });

  const { lines, stats, imagePrompts } = generateTranscript({ turns: opts.turns, images: opts.images, seed: opts.seed, sessionId, cwd });
  fs.writeFileSync(jsonlPath, lines.map((l) => JSON.stringify(l)).join('\n') + '\n');

  await wsCreate({ port, id: sessionId, cmd: agent, cwd });
  // The server persists the identity rows just after `created`; wait for them (bounded).
  let dbPath = null;
  for (let attempt = 0; !dbPath; attempt += 1) {
    try { dbPath = linkTranscript({ dataDir, sessionId, jsonlPath, cwd }); } catch (error) {
      if (attempt >= 60) throw error;
      await new Promise((r) => setTimeout(r, 500));
    }
  }
  await httpJson(port, 'POST', '/api/sessions/rename', { sessionId, title: opts.title }).catch(() => null /* expected: the rename is cosmetic; the seeded session works untitled */);
  stats.imagesRecorded = await recordImages(port, sessionId, imagePrompts);
  await waitForTurns(port, sessionId, 180000);
  const url = `http://localhost:${port}/index.html#session=${sessionId}&view=conv`;
  process.stderr.write(`[dev-seed] ${JSON.stringify({ jsonlPath, dbPath, stats: { ...stats, durationsMs: undefined } })}\n`);
  process.stdout.write(`${JSON.stringify({ sessionId, url })}\n`);
  return { sessionId, url };
}

if (require.main === module) {
  main().catch((error) => { process.stderr.write(`[dev-seed] ${error.message}\n`); process.exit(1); });
}

module.exports = { assertDevTarget, createRng, solidPng, generateTranscript, parseArgs, DEFAULTS };
