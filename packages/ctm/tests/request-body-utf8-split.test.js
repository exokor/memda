'use strict';

// Regression: request-body readers used to do `raw += chunk` on Buffer chunks, i.e.
// `chunk.toString('utf8')` PER CHUNK. A multi-byte character split across two `data` events then
// became two U+FFFD (`"a��b"` for the NBSP `c2 a0` pair), so a JSON body parsed to the wrong string
// and its sha differed downstream (population history `history_entry_conflict`). Every reader now
// collects Buffers and decodes ONCE at `end`; this file feeds each reachable reader a body whose
// U+00A0 is split in the MIDDLE of its `c2 a0` bytes.
//
// Each exposed reader is exercised through the same VM extraction seam the other split tests use
// (tests/api-path-status-route.test.js): the module's own function source is lifted from the
// logical (composed) file and run with only the globals it needs.

const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter, once } = require('node:events');
const { PassThrough } = require('node:stream');
const vm = require('node:vm');

const { extractFunctionSource, readLogicalSource } = require('./helpers/source-slice.js');
const CTM_DIR = require('../../../tools/lib-repo-layout').projectDirs().ctm;

const NBSP = '\u00a0';
const SPLIT_TEXT = `héllo${NBSP}wörld`;

/** The UTF-8 bytes of a JSON body, plus an index sitting INSIDE the first `c2 a0` pair. */
function bodySplitInsideNbsp(json) {
  const buf = Buffer.from(json, 'utf8');
  const at = buf.indexOf(Buffer.from(NBSP, 'utf8'));
  assert.ok(at >= 0, 'fixture carries U+00A0');
  assert.equal(buf[at], 0xc2);
  assert.equal(buf[at + 1], 0xa0);
  return { bytes: buf, cut: at + 1 }; // split between c2 and a0
}

/** Lift a top-level `function <name>` out of a logical entry and run it with the given globals. */
function loadFunction(entryPath, name, globals = {}) {
  const source = readLogicalSource(`${CTM_DIR}/${entryPath}`);
  const text = extractFunctionSource(source, name, { kind: 'function' }).text;
  const sandbox = { Buffer, ...globals };
  vm.runInNewContext(`${text}\nthis.__fn = ${name};`, sandbox);
  return sandbox.__fn;
}

/** A minimal IncomingMessage stand-in: EventEmitters plus the fields the readers touch. */
function fakeRequest() {
  const req = new EventEmitter();
  req.destroyed = false;
  req.destroy = () => { req.destroyed = true; };
  return req;
}

/** Drive a promise-returning reader with two chunks that split the NBSP in half. */
async function readSplit(reader, json, opts) {
  const { bytes, cut } = bodySplitInsideNbsp(json);
  const req = fakeRequest();
  const pending = opts === undefined ? reader(req) : reader(req, opts);
  req.emit('data', bytes.subarray(0, cut));
  req.emit('data', bytes.subarray(cut));
  req.emit('end');
  return pending;
}

test('server readJsonRequestBody decodes a mid-character chunk split exactly', async () => {
  const readJsonRequestBody = loadFunction('server.js', 'readJsonRequestBody');
  const original = { text: SPLIT_TEXT };
  const parsed = await readSplit(readJsonRequestBody, JSON.stringify(original));
  assert.equal(parsed.text, SPLIT_TEXT);
  assert.ok(!parsed.text.includes('�'), 'no replacement character survives');
});

test('readJsonRequestBody still enforces the byte cap and empty-body contract', async () => {
  const readJsonRequestBody = loadFunction('server.js', 'readJsonRequestBody');
  const body = JSON.stringify({ text: SPLIT_TEXT });
  const over = await readSplit(readJsonRequestBody, body, { limitBytes: 4 }).then(
    () => 'resolved',
    (error) => error.message,
  );
  assert.equal(over, 'request_body_too_large');
  const emptyReq = fakeRequest();
  const empty = readJsonRequestBody(emptyReq);
  emptyReq.emit('data', Buffer.from('   '));
  emptyReq.emit('end');
  assert.deepEqual({ ...(await empty) }, {});
});

test('remote-machine-proxy _readRawBody decodes a mid-character chunk split exactly', async () => {
  const readRawBody = loadFunction('lib/remote-machine-proxy.js', '_readRawBody', {
    BODY_LIMIT_BYTES: 1024 * 1024,
  });
  const json = JSON.stringify({ text: SPLIT_TEXT });
  const raw = await readSplit(readRawBody, json);
  assert.equal(raw, json);
  assert.deepEqual(JSON.parse(raw), { text: SPLIT_TEXT });
});

test('the other lifted request-body readers decode a mid-character split exactly', async () => {
  const cases = [
    ['lib/api/egress.js', '_readJsonBody', { REQUEST_BODY_TOO_LARGE: 'request_body_too_large', INVALID_JSON_BODY: 'invalid_json_body' }],
    ['lib/api/brand-window-routes.js', '_readJsonBody', { _deps: undefined, REQUEST_BODY_TOO_LARGE: 'request_body_too_large', INVALID_JSON_BODY: 'invalid_json_body' }],
    ['lib/api/reach.js', '_defaultReadJson', {}],
    ['lib/ctm-session-context-api.js', 'readJsonBody', {}],
    // readJsonBody moved to lib/desktop-pairing-api.js (desktop owner proof); lib/mobile-auth-api.js re-exports it.
    ['lib/desktop-pairing-api.js', 'readJsonBody', {}],
    ['lib/api/worktrees.js', 'readUpdateApplyBody', {}],
    ['api-prompts.js', 'readBody', { tagRouteValidationError: (error, meta) => Object.assign(error, meta) }],
  ];
  for (const [entryPath, name, globals] of cases) {
    const reader = loadFunction(entryPath, name, globals);
    const result = await readSplit(reader, JSON.stringify({ text: SPLIT_TEXT }));
    // readUpdateApplyBody resolves the RAW string; the rest resolve the parsed payload (a vm-realm
    // object, so compare the value, not the prototype).
    const value = typeof result === 'string' ? JSON.parse(result) : result;
    assert.equal(value.text, SPLIT_TEXT, `${entryPath} ${name}`);
  }
});

test('callback-style readers (permissions, ingress) decode a mid-character split exactly', async () => {
  const collectBody = loadFunction('lib/api/permissions.js', 'collectBody');
  await new Promise((resolve, reject) => {
    const { bytes, cut } = bodySplitInsideNbsp(JSON.stringify({ text: SPLIT_TEXT }));
    const req = fakeRequest();
    collectBody(req, (body) => {
      try {
        assert.deepEqual(JSON.parse(body), { text: SPLIT_TEXT });
        resolve();
      } catch (error) { reject(error); }
    });
    req.emit('data', bytes.subarray(0, cut));
    req.emit('data', bytes.subarray(cut));
    req.emit('end');
  });

  const collectJsonBody = loadFunction('lib/api/ingress.js', 'collectJsonBody');
  await new Promise((resolve, reject) => {
    const { bytes, cut } = bodySplitInsideNbsp(JSON.stringify({ text: SPLIT_TEXT }));
    const req = fakeRequest();
    collectJsonBody(req, 1024 * 1024, (payload) => {
      try {
        // `payload` is a vm-realm object; compare the value, not the prototype.
        assert.equal(payload.text, SPLIT_TEXT);
        resolve();
      } catch (error) { reject(error); }
    });
    req.emit('data', bytes.subarray(0, cut));
    req.emit('data', bytes.subarray(cut));
    req.emit('end');
  });
});

test('hub-bridge-ops exec decodes stdout/stderr split mid-character', async () => {
  const { createExecOp } = require('../lib/hub-bridge-ops.js');
  const spawned = [];
  const op = createExecOp({
    platform: 'darwin',
    homedir: () => '/tmp',
    env: {},
    kill: () => {},
    fsPromises: { stat: async () => ({ isDirectory: () => true }) },
    spawn: () => {
      const child = new EventEmitter();
      child.pid = 4242;
      child.stdout = new PassThrough();
      child.stderr = new PassThrough();
      child.unref = () => {};
      spawned.push(child);
      return child;
    },
  });

  const pending = op.run({ command: 'say-hello', cwd: '/tmp' });
  while (spawned.length === 0) await new Promise((resolve) => setImmediate(resolve));
  const child = spawned[0];

  // Attach both end-listeners BEFORE ending either pipe (a listener attached after the awaited
  // other pipe's 'end' would miss the event and hang the test).
  const stdoutEnded = once(child.stdout, 'end');
  const stderrEnded = once(child.stderr, 'end');

  const outBytes = Buffer.from(SPLIT_TEXT, 'utf8');
  const outCut = outBytes.indexOf(Buffer.from(NBSP, 'utf8')) + 1;
  child.stdout.write(outBytes.subarray(0, outCut));
  child.stdout.write(outBytes.subarray(outCut));
  child.stdout.end();

  const errBytes = Buffer.from(`e${NBSP}f`, 'utf8');
  const errCut = errBytes.indexOf(Buffer.from(NBSP, 'utf8')) + 1;
  child.stderr.write(errBytes.subarray(0, errCut));
  child.stderr.write(errBytes.subarray(errCut));
  child.stderr.end();

  await stdoutEnded;
  await stderrEnded;
  child.emit('close', 0, null);

  const result = await pending;
  assert.equal(result.exit_code, 0);
  assert.equal(result.stdout, SPLIT_TEXT);
  assert.equal(result.stderr, `e${NBSP}f`);
  assert.equal(result.truncated, false);
});
