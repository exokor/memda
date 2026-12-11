'use strict';

// The phone-image-refs feature, one file per the
// tests-integration count ratchet: the one-shot backfill CLI and the phone-send recorder. Each
// former file is its own describe scope, so its module bindings, its before/after (HOME and
// CTM_DATA_DIR swapped and restored, temp DB opened and closed) and its tests stay exactly as they were.

const { describe } = require('node:test');

describe('backfill-phone-image-refs CLI', () => {

// The one-shot
// backfill for prompts delivered before the recorder existed.
//
// The CLI is driven through its exported `run(argv, deps)` with the REAL db module (temp CTM_DATA_DIR)
// so a manifest really lands on disk, and an in-process fetch fixture so the paging contract
// (`limit`/`offset`, `has_more`/`next_offset`) is exercised through the CLI's injected `fetch` seam. The fixture
// derives each row's `image_refs` from the manifests actually on disk, which is what makes
// ("a second run records 0") a real idempotency proof rather than a restatement.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { Writable } = require('node:stream');

const tempDb = require('../tests/helpers/temp-db');
const { run, parseArgs, USAGE } = require('../bin/backfill-phone-image-refs');

const SID = '5e5543ff-5e55-4c13-8aa5-7e6a9caeb55c';
const SHA = '66263425'.padEnd(64, 'a');
const SHA2 = 'deadbeef'.padEnd(64, 'b');
const PNG_1X1 = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/p9sAAAAASUVORK5CYII=',
  'base64'
);
const T1 = Date.UTC(2026, 10, 8, 4, 1, 7, 866);
const T2 = Date.UTC(2026, 10, 8, 4, 5, 0, 0);

let tmpDir = null;
let db = null;
let imagesDir = '';
let fileA = '';
let fileB = '';
let previousHome;
let previousDataDir;

function manifestNames(sessionId = SID) {
  try {
    return fs.readdirSync(path.join(db.SESSION_IMAGES_DIR, sessionId)).filter((name) => name.endsWith('.json')).sort();
  } catch {
    return [];
  }
}

function collectingStream() {
  const chunks = [];
  const out = new Writable({ write(chunk, _enc, done) { chunks.push(String(chunk)); done(); } });
  out.text = () => chunks.join('');
  return out;
}

// One user row per line: the two REAL rows (a path-token send and a plain prompt), plus an
// assistant row that must be ignored. `pageSize` forces the paging loop over several HTTP requests.
function fixtureHandler({ rows, pageSize = 500, state }) {
  return (req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    state.requests.push({ path: url.pathname, id: url.searchParams.get('id'), limit: url.searchParams.get('limit'), offset: Number(url.searchParams.get('offset') || 0) });
    if (url.pathname !== '/api/session/messages') {
      res.writeHead(404, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ ok: false, error: 'not_found' }));
    }
    const offset = Number(url.searchParams.get('offset') || 0);
    const limit = Math.max(1, Math.min(Number(url.searchParams.get('limit') || pageSize), pageSize));
    const served = rows.map((row) => ({ ...row, image_refs: refsFor(row) }));
    const page = served.slice(offset, offset + limit);
    const hasMore = offset + page.length < served.length;
    res.writeHead(200, { 'Content-Type': 'application/json' });
    return res.end(JSON.stringify({
      ok: true,
      messages: page,
      total: served.length,
      has_more: hasMore,
      next_offset: hasMore ? offset + page.length : 0,
      source: 'transcript',
    }));
  };
}

// The fixture's stand-in for the server's own manifest join: a row carries image_refs exactly when a
// manifest for that submission instant exists on disk.
function refsFor(row) {
  const rowMs = new Date(row.timestamp).getTime();
  const refs = db.readSessionImageRefs(row.session_id || SID);
  const hit = refs.find((ref) => Math.abs(ref.submittedAtMs - rowMs) < 1500);
  if (!hit) return [];
  return hit.links.map((link) => ({ label: link.label, url: link.url }));
}

// In-process fixture: `fetch` drives the same handler a server would, with no socket.
async function withServer(options) {
  const state = { requests: [] };
  const handler = fixtureHandler({ ...options, state });
  const fetch = async (url) => {
    const parsed = new URL(url);
    let status = 200;
    let body = '';
    handler({ url: parsed.pathname + parsed.search }, {
      writeHead: (code) => { status = code; },
      end: (text) => { body = String(text || ''); },
    });
    return { ok: status < 400, status, json: async () => JSON.parse(body) };
  };
  return {
    state,
    fetch,
    baseUrl: 'http://fixture.invalid',
    close: async () => {},
  };
}

test.before(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-backfill-phone-refs-'));
  previousHome = process.env.HOME;
  previousDataDir = process.env.CTM_DATA_DIR;
  process.env.HOME = tmpDir;
  process.env.CTM_DATA_DIR = tmpDir;
  delete require.cache[require.resolve('../db')];
  db = require('../db');
  tempDb.cloneDb(tmpDir, { name: 'task-manager.db', dbModule: db });
  imagesDir = db.DEFAULT_IMAGES_DIR;
  fs.mkdirSync(imagesDir, { recursive: true });
  fileA = path.join(imagesDir, `${SHA}.png`);
  fileB = path.join(imagesDir, `${SHA2}.png`);
  fs.writeFileSync(fileA, PNG_1X1);
  fs.writeFileSync(fileB, PNG_1X1);
});

test.after(() => {
  try { if (db) db.closeDb({ checkpointMode: 'NONE' }); } catch { /* HANDLE: teardown */ }
  if (previousHome === undefined) delete process.env.HOME; else process.env.HOME = previousHome;
  if (previousDataDir === undefined) delete process.env.CTM_DATA_DIR; else process.env.CTM_DATA_DIR = previousDataDir;
  try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch { /* HANDLE: teardown */ }
});

test('two user rows — one path token, one plain — record exactly one manifest', async () => {
  const fixture = await withServer({
    rows: [
      { role: 'assistant', text: 'sure', timestamp: new Date(T1 - 2000).toISOString() },
      { role: 'user', text: `x\n\n[Image #1: "${fileA}"]`, timestamp: new Date(T1).toISOString(), session_id: SID },
      { role: 'user', text: 'now do the plain one', timestamp: new Date(T1 + 60_000).toISOString(), session_id: SID },
    ],
  });
  try {
    const out = collectingStream();
    const code = await run(['--session', SID, '--base-url', fixture.baseUrl], { db, imagesDir, fetch: fixture.fetch, out });

    assert.equal(code, 0, 'a clean backfill exits 0');
    assert.match(out.text(), /\d{4}-\d{2}-\d{2}T[\d:.]+Z recorded=1 skipped=0\n/, 'one line per token row');
    assert.match(out.text(), /total recorded=1 skipped=0\n/);
    assert.equal(fixture.state.requests.length, 1, 'one page for three rows');
    assert.equal(fixture.state.requests[0].path, '/api/session/messages');
    assert.equal(fixture.state.requests[0].id, SID);
    assert.equal(fixture.state.requests[0].offset, 0);

    const names = manifestNames();
    assert.equal(names.length, 1, 'exactly one manifest on disk');
    const manifest = JSON.parse(fs.readFileSync(path.join(db.SESSION_IMAGES_DIR, SID, names[0]), 'utf8'));
    assert.equal(manifest.session_id, SID);
    assert.equal(manifest.links.length, 1);
    assert.equal(manifest.links[0].filename, `${SHA}.png`);
    assert.equal(path.basename(manifest.links[0].target), `${SHA}.png`);
    assert.equal(manifest.submitted_at, '20261108T040107866Z', 'the row timestamp is the submit instant');
  } finally {
    await fixture.close();
  }
});

test('a second run records nothing (the row now carries image_refs)', async () => {
  const rows = [
    { role: 'user', text: `[Image #1: "${fileA}"]`, timestamp: new Date(T1).toISOString(), session_id: SID },
    { role: 'user', text: 'plain, no image', timestamp: new Date(T1 + 60_000).toISOString(), session_id: SID },
  ];
  const fixture = await withServer({ rows });
  try {
    const first = collectingStream();
    assert.equal(await run(['--session', SID, '--base-url', fixture.baseUrl], { db, imagesDir, fetch: fixture.fetch, out: first }), 0);
    const before = manifestNames();
    assert.equal(before.length, 1);

    const second = collectingStream();
    assert.equal(await run(['--session', SID, '--base-url', fixture.baseUrl], { db, imagesDir, fetch: fixture.fetch, out: second }), 0);
    assert.match(second.text(), /recorded=0 skipped=1\n/, 'the row is seen and skipped, not re-recorded');
    assert.match(second.text(), /total recorded=0 skipped=1\n/);
    assert.deepEqual(manifestNames(), before, 'no second manifest for the same submission');
  } finally {
    await fixture.close();
  }
});

test('the paging cursor walks every page and records each token row once', async () => {
  const sid = 'paging-session';
  const fixture = await withServer({
    pageSize: 2,
    rows: [
      { role: 'user', text: `[Image #1: "${fileA}"]`, timestamp: new Date(T1).toISOString(), session_id: sid },
      { role: 'user', text: 'plain', timestamp: new Date(T1 + 1000).toISOString(), session_id: sid },
      { role: 'user', text: `[Image #1: "${fileB}"]`, timestamp: new Date(T2).toISOString(), session_id: sid },
    ],
  });
  try {
    const out = collectingStream();
    assert.equal(await run(['--session', sid, '--base-url', fixture.baseUrl], { db, imagesDir, fetch: fixture.fetch, out }), 0);
    assert.deepEqual(fixture.state.requests.map((request) => request.offset), [0, 2], 'the cursor advances through both pages');
    assert.equal(manifestNames(sid).length, 2, 'one manifest per token row');
    assert.match(out.text(), /total recorded=2 skipped=0\n/);
  } finally {
    await fixture.close();
  }
});

test('--dry-run reports the work and writes nothing', async () => {
  const sid = 'dry-run-session';
  const fixture = await withServer({
    rows: [{ role: 'user', text: `[Image #1: "${fileB}"]`, timestamp: new Date(T2).toISOString(), session_id: sid }],
  });
  try {
    const out = collectingStream();
    const code = await run(['--session', sid, '--base-url', fixture.baseUrl, '--dry-run'], { db, imagesDir, fetch: fixture.fetch, out });
    assert.equal(code, 0);
    assert.match(out.text(), /recorded=1 skipped=0\n/);
    assert.match(out.text(), /total recorded=1 skipped=0 \(dry-run: nothing written\)\n/);
    assert.deepEqual(manifestNames(sid), [], 'no manifest directory is created');
  } finally {
    await fixture.close();
  }
});

test('an unreachable base url fails loudly rather than reporting a clean backfill', async () => {
  const out = collectingStream();
  const refused = async () => { throw Object.assign(new TypeError('fetch failed'), { cause: { code: 'ECONNREFUSED' } }); };
  await assert.rejects(
    () => run(['--session', SID, '--base-url', 'http://127.0.0.1:9'], { db, imagesDir, fetch: refused, out }),
    /fetch failed|ECONNREFUSED/i,
  );
});

test('argv contract: --session/--base-url are required and unknown flags throw', async () => {
  await assert.rejects(() => run(['--base-url', 'http://127.0.0.1:1'], { db, imagesDir }), /--session is required/);
  await assert.rejects(() => run(['--session', SID], { db, imagesDir }), /--base-url is required/);
  await assert.rejects(() => run(['--session', SID, '--base-url', 'http://x', '--nope'], { db, imagesDir }), /unknown argument: --nope/);
  assert.deepEqual(parseArgs(['--session', 's', '--base-url', 'u', '--dry-run', '--db', '/tmp/x.db']), {
    session: 's', baseUrl: 'u', dbPath: '/tmp/x.db', dryRun: true, help: false,
  });
  const out = collectingStream();
  assert.equal(await run(['--help'], { out }), 0);
  assert.equal(out.text(), `${USAGE}\n`);
});
});

describe('phone send records the session-image manifest', () => {

// The phone door must record the SAME
// session-image manifest the desktop composer records, for BOTH delivery lanes.
//
// The handler under test is lifted OUT of the shipped module source (balanced-brace slice, no
// reimplementation) and run in a vm with the module's own `_deps` seam, exactly like
// tests/remote-sessions-acp-send.test.js. The manifest writer, the manifest reader and the
// session-scoped GET handler are the REAL modules — only the delivery seams are stubs — so the last
// test proves the three pieces compose (write → read → serve) rather than restating each in isolation.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const { Writable } = require('node:stream');

const { maskStringsAndComments } = require('../tests/helpers/source-slice');
const { isAcpSession } = require('../lib/session-transport');
const { extractHostImagePathRefs } = require('../lib/prompt-image-path-refs');
const tempDb = require('../tests/helpers/temp-db');
const { readSessionImageRefsFromDir } = require('../lib/session-image-ref-reader');
const { imageRefsByPromptKey, attachSessionImageRefs } = require('../lib/session-image-refs');
const { configure: configureImageServe, handleSessionImageServe } = require('../lib/api/session-images');

const ROOT = path.join(__dirname, '..');
const MODULE_SOURCE = require('../tests/helpers/source-slice').readLogicalSource(require('node:path').resolve(path.join(ROOT, 'lib', 'api', 'remote-sessions.js')));

const SID = '5e5543ff-5e55-4c13-8aa5-7e6a9caeb55c';
const SHA = '66263425'.padEnd(64, 'a');
const PNG_1X1 = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/p9sAAAAASUVORK5CYII=',
  'base64'
);

// ── source slicing (the handler is an object-property arrow; the recorder is a function declaration) ──

function sliceHandler(source, name) {
  const masked = maskStringsAndComments(source);
  const at = masked.indexOf(`${name}: async (`);
  assert.ok(at >= 0, `${name} must still be an object-property async arrow`);
  let depth = 0;
  let index = masked.indexOf('(', at);
  for (; index < masked.length; index += 1) {
    if (masked[index] === '(') depth += 1;
    else if (masked[index] === ')') { depth -= 1; if (depth === 0) break; }
  }
  const bodyOpen = masked.indexOf('{', index);
  assert.ok(bodyOpen > index, `${name} must have a block body`);
  depth = 0;
  for (index = bodyOpen; index < masked.length; index += 1) {
    if (masked[index] === '{') depth += 1;
    else if (masked[index] === '}') { depth -= 1; if (depth === 0) break; }
  }
  return source.slice(at, index + 1);
}

function sliceFunctionDeclaration(source, name) {
  const masked = maskStringsAndComments(source);
  const at = masked.indexOf(`async function ${name}(`);
  assert.ok(at >= 0, `${name} must still be an async function declaration`);
  let depth = 0;
  let index = masked.indexOf('{', at);
  for (; index < masked.length; index += 1) {
    if (masked[index] === '{') depth += 1;
    else if (masked[index] === '}') { depth -= 1; if (depth === 0) break; }
  }
  return source.slice(at, index + 1);
}

function ptySession(extra = {}) {
  return { id: 'sess-pty', type: 'claude', status: 'running', ptyProcess: { pid: 4242 }, ...extra };
}

function liveAcpSession(extra = {}) {
  return {
    id: 'sess-acp',
    type: 'dsh',
    transport: 'acp',
    agentType: 'dsh',
    status: 'running',
    _acpProcess: Object.freeze({ acpSessionId: 'acp-1' }),
    agentCapabilities: { input: { send: true, attachments: true } },
    ...extra,
  };
}

// deps:
//   dbModule     the manifest writer the handler is given (a real fresh db module, or a double)
//   terminal     the PTY lane's result object
//   acp          the ACP lane's result object
function loadSend({ sessions, dbModule, terminal, acp }) {
  const calls = { terminal: [], acp: [], humanSubmit: [], warns: [] };
  const context = {
    req: { ctmAuth: { deviceId: 'device-phone' } },
    isAcpSession,
    // The module-level `require` binding the recorder closes over is not a vm global; hand the
    // sandbox the REAL parser (the only production name the sliced recorder needs).
    extractHostImagePathRefs,
    console: { warn: (...args) => calls.warns.push(args.map((v) => String(v)).join(' ')) },
    // The handler also fires the provenance observer (never awaited, never changes the
    // verdict); this file pins the image-manifest recorder, so the observer is a no-op here.
    _recordPhoneForwardProvenance: () => {},
    _sendRemoteTerminalSubmission: (req, sessionId, text, options) => {
      calls.terminal.push({ sessionId, text, options });
      return terminal === undefined
        ? { ok: true, delivered: true, submission_id: options.messageId, submission_status: 'received' }
        : terminal;
    },
    _deps: {
      sessions,
      isAcpSession,
      dbModule,
      _isLiveTerminalSession: (session) => Boolean(session && session.ptyProcess
        && session.status !== 'exited' && session.status !== 'closed'),
      _createRemoteSubmissionRecord: async (sessionId, text, options) => ({ message_id: options && options.messageId }),
      emitHumanSubmit: (sessionId) => { calls.humanSubmit.push(sessionId); },
      deliverAcpSubmission: async (args) => {
        calls.acp.push(args);
        return acp === undefined ? { ok: true, status: 'sent', signal: 'durable_row', source: args.source } : acp;
      },
    },
  };
  vm.createContext(context);
  vm.runInContext(sliceFunctionDeclaration(MODULE_SOURCE, '_recordPhonePromptImageRefs'), context);
  const realRecorder = context._recordPhonePromptImageRefs;
  context._recordPhonePromptImageRefs = (...args) => {
    const promise = realRecorder(...args);
    pending.push(promise);
    return promise;
  };
  const sliced = sliceHandler(MODULE_SOURCE, 'sendSessionMessage');
  const arrow = sliced.slice(sliced.indexOf('async'));
  vm.runInContext(`this.send = ${arrow};`, context);
  return { send: context.send, calls };
}

// ── real manifest plumbing (temp CTM_DATA_DIR + a fresh db module, the pattern
//    tests-integration/session-image-refs.test.js uses) ──

let tmpDir = null;
let db = null;
let imagesDir = '';
let outsideFile = '';
let previousHome;
let previousDataDir;

function manifestNames(sessionId) {
  try {
    return fs.readdirSync(path.join(db.SESSION_IMAGES_DIR, sessionId)).filter((name) => name.endsWith('.json')).sort();
  } catch {
    return [];
  }
}

function readManifest(sessionId) {
  const names = manifestNames(sessionId);
  assert.equal(names.length, 1, `exactly one manifest for ${sessionId}`);
  return JSON.parse(fs.readFileSync(path.join(db.SESSION_IMAGES_DIR, sessionId, names[0]), 'utf8'));
}


// The recorder is fire-and-forget ON PURPOSE, so `send()` resolves before the manifest work
// finishes. Every recorder call made through the sliced handler is tracked in `pending`; `drain()`
// awaits exactly those promises — no sleeps, and a negative assertion can never pass vacuously.
let pending = [];
async function drain() {
  while (pending.length) await Promise.all(pending.splice(0));
}

test.before(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-phone-send-refs-'));
  previousHome = process.env.HOME;
  previousDataDir = process.env.CTM_DATA_DIR;
  process.env.HOME = tmpDir;
  process.env.CTM_DATA_DIR = tmpDir;
  delete require.cache[require.resolve('../db')];
  db = require('../db');
  tempDb.cloneDb(tmpDir, { name: 'task-manager.db', dbModule: db });
  imagesDir = db.DEFAULT_IMAGES_DIR;
  fs.mkdirSync(imagesDir, { recursive: true });
  fs.writeFileSync(path.join(imagesDir, `${SHA}.png`), PNG_1X1);
  fs.writeFileSync(path.join(imagesDir, `${'a'.repeat(32)}.png`), PNG_1X1);
  fs.writeFileSync(path.join(imagesDir, `${'b'.repeat(32)}.png`), PNG_1X1);
  outsideFile = path.join(tmpDir, 'outside.png');
  fs.writeFileSync(outsideFile, PNG_1X1);
});

test.after(() => {
  try { if (db) db.closeDb({ checkpointMode: 'NONE' }); } catch { /* HANDLE: teardown */ }
  if (previousHome === undefined) delete process.env.HOME; else process.env.HOME = previousHome;
  if (previousDataDir === undefined) delete process.env.CTM_DATA_DIR; else process.env.CTM_DATA_DIR = previousDataDir;
  try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch { /* HANDLE: teardown */ }
});

test('a PTY-lane phone send records exactly one manifest that names the stored file', async () => {
  const sessions = new Map([['pty-1', ptySession({ id: 'pty-1' })]]);
  const { send, calls } = loadSend({ sessions, dbModule: db });
  const text = `x\n\n[Image #1: "${path.join(imagesDir, `${SHA}.png`)}"]`;

  const startedAt = Date.now();
  const result = await send('pty-1', text, {}, { id: 'msg-pty' });
  const deliveredAt = Date.now();

  assert.equal(result.ok, true, 'delivery still succeeds');
  assert.deepEqual(calls.humanSubmit, ['pty-1'], 'the human-submit signal is unchanged');

  await drain();
  const manifest = (manifestNames('pty-1').length ? readManifest('pty-1') : null);
  assert.ok(manifest, 'the manifest lands without the reply waiting for it');
  assert.equal(manifest.links.length, 1, 'one image, one link');
  assert.equal(manifest.links[0].filename, `${SHA}.png`);
  assert.equal(path.basename(manifest.links[0].target), `${SHA}.png`, 'the link points at the stored file');

  const submittedMs = Date.UTC(
    +manifest.submitted_at.slice(0, 4), +manifest.submitted_at.slice(4, 6) - 1, +manifest.submitted_at.slice(6, 8),
    +manifest.submitted_at.slice(9, 11), +manifest.submitted_at.slice(11, 13), +manifest.submitted_at.slice(13, 15),
    +manifest.submitted_at.slice(15, 18),
  );
  assert.ok(submittedMs >= startedAt - 1000, 'submitted_at is the send instant, not a later write');
  assert.ok(submittedMs <= deliveredAt, 'submitted_at is not after delivery');
});

test('the ACP lane records its manifest too', async () => {
  const sessions = new Map([['acp-1', liveAcpSession({ id: 'acp-1' })]]);
  const { send } = loadSend({ sessions, dbModule: db });
  const text = `[Image #1: "${path.join(imagesDir, `${SHA}.png`)}"]`;

  const result = await send('acp-1', text, {}, { id: 'msg-acp' });
  assert.equal(result.ok, true);
  await drain();
  const manifest = (manifestNames('acp-1').length ? readManifest('acp-1') : null);
  assert.ok(manifest);
  assert.equal(manifest.links.length, 1);
  assert.equal(manifest.links[0].filename, `${SHA}.png`);
});

test('a manifest-backed upload (images row) still resolves to the stored file', async () => {
  // The realistic phone case: the bytes were stored by saveImage, so the prompt path IS the images
  // row's file_path and the manifest's `filename` is the original upload name while the SERVED name
  // — the one the url carries — is the row's content-addressed basename.
  const image = await db.saveImage(0, PNG_1X1, 'IMG_0001.png', 'image/png');
  const sessions = new Map([['pty-2', ptySession({ id: 'pty-2' })]]);
  const { send } = loadSend({ sessions, dbModule: db });
  await send('pty-2', `[Image #1: "${image.path}"]`, {}, { id: 'msg-pty-2' });

  await drain();
  const manifest = (manifestNames('pty-2').length ? readManifest('pty-2') : null);
  assert.ok(manifest);
  assert.equal(manifest.links.length, 1);
  assert.equal(path.basename(manifest.links[0].target), path.basename(image.path), 'the link resolves to the stored bytes');

  const refs = await readSessionImageRefsFromDir(db.SESSION_IMAGES_DIR, 'pty-2');
  assert.equal(refs.length, 1);
  assert.equal(refs[0].links[0].url, `/api/sessions/pty-2/images/${path.basename(image.path)}`);
});

test('a refused delivery writes nothing', async () => {
  const sessions = new Map([['pty-3', ptySession({ id: 'pty-3' })]]);
  const { send, calls } = loadSend({
    sessions,
    dbModule: db,
    terminal: { ok: false, error: 'session_not_live', message: 'not accepting input' },
  });
  const result = await send('pty-3', `[Image #1: "${path.join(imagesDir, `${SHA}.png`)}"]`, {}, { id: 'msg-refused' });

  assert.equal(result.ok, false, 'the refusal is returned verbatim');
  assert.deepEqual(calls.humanSubmit, [], 'no human-submit for a refused message');
  await drain();
  assert.deepEqual(manifestNames('pty-3'), [], 'never a manifest for a turn that never ran');
});

test('a throwing recorder leaves the delivery verdict identical and logs one line', async () => {
  const sessions = new Map([['pty-4', ptySession({ id: 'pty-4' })]]);
  const own = { ok: true, delivered: true, submission_id: 'msg-boom' };
  const rejections = [];
  const onRejection = (reason) => rejections.push(reason);
  process.on('unhandledRejection', onRejection);
  try {
    const { send, calls } = loadSend({
      sessions,
      terminal: own,
      dbModule: {
        DEFAULT_IMAGES_DIR: imagesDir,
        recordSessionImageRefs: async () => { throw Object.assign(new Error('boom'), { code: 'E_BOOM' }); },
      },
    });
    const result = await send('pty-4', `[Image #1: "${path.join(imagesDir, `${SHA}.png`)}"]`, {}, { id: 'msg-boom' });
    await drain();

    assert.equal(result, own, 'the reply is the delivery object, untouched');
    assert.equal(calls.warns.length, 1, 'exactly one diagnostic');
    assert.match(calls.warns[0], /^\[img-refs\] phone-send session=pty-4 error=E_BOOM$/);
    assert.deepEqual(rejections, [], 'the failure is reported, never thrown into the void');
  } finally {
    process.removeListener('unhandledRejection', onRejection);
  }
});

test('entry-point census: both delivery lanes record, right after their human-submit signal', () => {
  const handler = sliceHandler(MODULE_SOURCE, 'sendSessionMessage');
  const submits = [...handler.matchAll(/_deps\.emitHumanSubmit\(sessionId\)/g)].map((match) => match.index);
  const records = [...handler.matchAll(/_recordPhonePromptImageRefs\(/g)].map((match) => match.index);

  assert.equal(submits.length, 2, 'the handler still has exactly two accepted-delivery lanes');
  assert.equal(records.length, 2, 'a new lane without the recorder call fails this census');
  for (let lane = 0; lane < submits.length; lane += 1) {
    assert.ok(records[lane] > submits[lane], `lane ${lane + 1} records after emitHumanSubmit`);
    assert.ok(records[lane] - submits[lane] < 200, `lane ${lane + 1} records in the same breath`);
  }
  assert.equal(/\bawait\s+_recordPhonePromptImageRefs\(/.test(handler), false, 'the reply never waits for the manifest');

  const submittedAt = handler.indexOf('const submittedAt = Date.now();');
  assert.ok(submittedAt > 0, 'the send instant is captured');
  assert.ok(submittedAt < handler.indexOf('_deps.sessions.get(sessionId)'), 'captured at handler entry, before any work');
});

test('a prompt with no image token never reaches the recorder', async () => {
  const sessions = new Map([['pty-5', ptySession({ id: 'pty-5' })]]);
  const records = [];
  const { send } = loadSend({
    sessions,
    dbModule: { DEFAULT_IMAGES_DIR: imagesDir, recordSessionImageRefs: async (data) => { records.push(data); } },
  });
  await send('pty-5', 'plain prompt, no attachment [Image] here', {}, { id: 'msg-plain' });
  await send('pty-5', `[Image #1: "${path.join(imagesDir, 'missing.png')}"]`, {}, { id: 'msg-missing' });
  await send('pty-5', `[Image #1: "${outsideFile}"]`, {}, { id: 'msg-outside' });
  await drain();

  assert.deepEqual(records, [], 'no token / no in-store file / an outside path: nothing recorded');
});

test('Meta: phone send → manifest → reader → conversation join yields the session-scoped url', async () => {
  const sid = 'c0de001c-meta';
  const sessions = new Map([[sid, ptySession({ id: sid })]]);
  const { send } = loadSend({ sessions, dbModule: db });
  const storePath = path.join(imagesDir, `${SHA}.png`);
  const text = `look\n\n[Image #1: "${storePath}"]`;

  const sentAt = Date.now();
  await send(sid, text, {}, { id: 'msg-meta' });
  await drain();

  const refs = await readSessionImageRefsFromDir(db.SESSION_IMAGES_DIR, sid);
  assert.equal(refs.length, 1);
  const servedUrl = `/api/sessions/${sid}/images/${SHA}.png`;
  assert.equal(refs[0].links[0].url, servedUrl);

  // The transcript row lands ~1.0 s after the send: the join must still find it.
  const rowAt = sentAt + 1014;
  const byKey = imageRefsByPromptKey([{ stableKey: 'k-meta', text, createdAtMs: rowAt }], refs);
  assert.equal(byKey.get('k-meta').length, 1);
  assert.equal(byKey.get('k-meta')[0].url, servedUrl);
  assert.equal(byKey.get('k-meta')[0].label, '[Image #1]');
  assert.equal(byKey.get('k-meta')[0].filename, `${SHA}.png`);

  const attached = attachSessionImageRefs([{ role: 'user', text, timestamp: new Date(rowAt).toISOString() }], refs);
  assert.equal(attached[0].image_refs[0].url, servedUrl);

  // …and the session-scoped GET the url names serves those bytes (the manifest authorises them).
  configureImageServe({ sessionIdRe: /^[A-Za-z0-9._-]+$/, imagesDir, sessionImagesDir: db.SESSION_IMAGES_DIR });
  const chunks = [];
  const res = new Writable({ write(chunk, _enc, done) { chunks.push(chunk); done(); } });
  res.writeHead = (status, headers) => { res.statusCode = status; res.headers = headers; };
  let ended = false;
  res.on('finish', () => { ended = true; });
  await handleSessionImageServe({ method: 'GET' }, res, sid, `${SHA}.png`);
  assert.equal(res.statusCode, 200, 'the recorded name is servable');
  assert.equal(res.headers['Content-Type'], 'image/png');
  assert.equal(Number(res.headers['Content-Length']), PNG_1X1.length);
  assert.equal(Buffer.concat(chunks).length, PNG_1X1.length);
  assert.equal(ended, true);
});

test('Meta abuse: a huge prompt stays bounded, records ≤ token count and never leaves the store', async () => {
  const sessions = new Map([['pty-6', ptySession({ id: 'pty-6' })]]);
  const records = [];
  const { send, calls } = loadSend({
    sessions,
    dbModule: { DEFAULT_IMAGES_DIR: imagesDir, recordSessionImageRefs: async (data) => { records.push(data); } },
  });

  // A 10 000-token prompt is above the 256 KiB scan cap, so it degrades to "no refs" — bounded,
  // never more refs than tokens, and nothing outside the store is ever stat-ed.
  const many = [];
  for (let index = 0; index < 10000; index += 1) {
    many.push(`[Image #${index + 1}: "${path.join(imagesDir, `${SHA}.png`)}"]`);
  }
  await send('pty-6', many.join(' '), {}, { id: 'msg-many' });
  await drain();
  assert.ok(records.length <= 1, 'at most one manifest attempt for the send');
  if (records.length) {
    assert.ok(records[0].images.length <= 10000, 'never more refs than tokens');
    for (const ref of records[0].images) {
      assert.equal(path.dirname(ref.path), imagesDir, 'the reader never stats outside the images dir');
    }
  }

  // Below the cap the same shape resolves — three real files plus one outside path, repeated: the
  // outside path never appears, and the three files de-duplicate to three refs.
  records.length = 0;
  const below = [];
  for (let index = 0; index < 60; index += 1) {
    below.push(`[Image #${index + 1}: "${path.join(imagesDir, `${SHA}.png`)}"]`);
    below.push(`[Image #${index + 1}: "${path.join(imagesDir, 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa.png')}"]`);
    below.push(`[Image #${index + 1}: "${path.join(imagesDir, 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb.png')}"]`);
    below.push(`[Image #${index + 1}: "${outsideFile}"]`);
  }
  await send('pty-6', below.join(' '), {}, { id: 'msg-below' });
  await drain();
  assert.equal(records.length, 1, 'one manifest attempt for the send');
  assert.equal(records[0].images.length, 3, 'three in-store files, however many times referenced');
  for (const ref of records[0].images) {
    assert.equal(path.dirname(ref.path), imagesDir, 'the reader never stats outside the images dir');
  }

  // A 50 MB prompt is skipped whole (boundedMatch) — no refs, and no recorder call at all.
  records.length = 0;
  calls.warns.length = 0;
  await send('pty-6', 'z'.repeat(50 * 1024 * 1024), {}, { id: 'msg-huge' });
  await drain();
  assert.deepEqual(records, [], 'a past-cap prompt records nothing');
  assert.deepEqual(calls.warns, [], 'and is not an error');
});
});
