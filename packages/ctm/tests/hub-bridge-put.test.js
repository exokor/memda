'use strict';

// The BOX-side driver of `fs.put` — CTM reads the source, slices it to fit the 256 KiB args
// cap and drives the target op through call(). Nothing here touches a hub: `call` is stubbed, the
// source roots are stubbed, and the clock is injected.
//
//   A 400,000-byte file goes as 3 chunks (163840 + 163840 + 72320) then one commit, and
//          EVERY call's args JSON is <= 262,144 bytes (measured, not assumed).
//   Confinement: outside the roots -> source_outside_roots with ZERO calls; a symlink
//          inside a root pointing outside -> source_outside_roots; a file under the session's own
//          stubbed cwd/worktree passes.
//   The 64 MiB cap refuses BEFORE any call (a sparse file, never 64 MiB written); a 0-byte
//          file is exactly one call — the commit — with bytes 0.
//   A refused chunk produces exactly ONE abort call and the returned envelope IS the refusal
//          (its code AND its extra fields, so the agent's approval hint still names the tier).
//   Also: the local refusals (source_required / source_not_absolute / source_not_found /
//         source_not_file / name_invalid), the overall put_deadline, and "never throws".
//
// FOLDED (test-file-count): tests/hub-bridge-put-op.test.js
// now lives here, verbatim, inside the `describe('hub-bridge-put-op.test.js')` at the bottom of this
// file -- only its `require`s were hoisted to the top and deduped. Neither file's tests changed.

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { createPutFileDriver } = require('../lib/hub-bridge-put');

const {
  createFsPutOp,
  PUT_CHUNK_BYTES,
  PUT_FILE_MAX_AGE_MS,
  PUT_MAX_BYTES,
  PUT_NAME_RE,
  PUT_PART_MAX_AGE_MS,
  PUT_SWEEP_MAX_UNLINKS,
  PUT_UPLOAD_ID_RE,
} = require('../lib/hub-bridge-put-op');

// The bridge's own args cap (lib/hub-bridge.js ARGS_MAX_BYTES) — restated here as the bound
// measures against, so this test fails if a chunk framing change ever outgrows the carrier.
const ARGS_MAX_BYTES = 256 * 1024;

const MACHINE = 'Hub Box';

let srcRoot = '';
let otherRoot = '';
let sessionDir = '';

test.before(() => {
  srcRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-hub-bridge-put-src-'));
  otherRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-hub-bridge-put-other-'));
  sessionDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-hub-bridge-put-session-'));
});

test.after(() => {
  for (const dir of [srcRoot, otherRoot, sessionDir]) fs.rmSync(dir, { recursive: true, force: true });
});

// ---------------------------------------------------------------------------------------------
// Harness
// ---------------------------------------------------------------------------------------------

function sha256(buffer) {
  return crypto.createHash('sha256').update(buffer).digest('hex');
}

/** A fresh file under `dir` with `content`; returns its absolute path. */
function writeSource(dir, name, content) {
  const file = path.join(dir, name);
  fs.writeFileSync(file, content);
  return file;
}

/** The default lane: every stage succeeds, the commit answering the target's own envelope. */
function okReply(options) {
  const { stage } = options.args;
  if (stage === 'commit') {
    return { ok: true, result: { path: `/target/hub-inbox/${options.args.name}`, bytes: options.args.size, sha256: options.args.sha256 } };
  }
  if (stage === 'abort') return { ok: true, result: { removed: true } };
  return { ok: true, result: { received: options.args.offset + Buffer.from(options.args.data, 'base64').length } };
}

/** A recording `call`: every request, in order, plus whatever the test wants it to answer. */
function recorder(handler = okReply) {
  const calls = [];
  const call = async (options) => {
    calls.push(options);
    return handler(options, calls.length);
  };
  return { calls, call };
}

/** The driver under test: the real fs, stubbed roots, an optional stubbed clock. */
function makeDriver({ call, getStartupTask, tmpRoots = () => [srcRoot], now, randomHex } = {}) {
  return createPutFileDriver({
    call,
    getStartupTask: getStartupTask || (() => null),
    tmpRoots,
    ...(now ? { now } : {}),
    ...(randomHex ? { randomHex } : {}),
  });
}

/** The stages of a recorded call list, in order. */
function stages(calls) {
  return calls.map((entry) => entry.args.stage);
}

// ---------------------------------------------------------------------------------------------
// Chunking and the args bound
// ---------------------------------------------------------------------------------------------

test('a 400,000-byte file is 3 chunks (163840 + 163840 + 72320) then one commit, all inside the args cap', async () => {
  const content = crypto.randomBytes(400_000);
  const sourcePath = writeSource(srcRoot, 'ac1a.bin', content);
  const uploadId = 'c0ffee'.repeat(5) + 'ab'; // 32 hex chars, the required shape
  const { calls, call } = recorder();

  const result = await makeDriver({ call, randomHex: () => uploadId }).putFile({
    callerSessionId: 'sess-ac1a',
    sourcePath,
    machine: MACHINE,
  });

  assert.equal(result.ok, true, JSON.stringify(result));
  assert.deepEqual(stages(calls), ['chunk', 'chunk', 'chunk', 'commit'], 'three chunks, then the commit');
  assert.deepEqual(calls.map((entry) => entry.args.offset).filter((value) => value !== undefined), [0, 163_840, 327_680], 'offsets are contiguous');
  assert.deepEqual(
    calls.slice(0, 3).map((entry) => Buffer.from(entry.args.data, 'base64').length),
    [163_840, 163_840, 72_320],
    'the slices are 160 KiB, 160 KiB, then the tail',
  );
  // Every slice really carries the source's bytes, in order, with its own digest.
  const sent = Buffer.concat(calls.slice(0, 3).map((entry) => Buffer.from(entry.args.data, 'base64')));
  assert.deepEqual(sent, content, 'the chunks reassemble to the file, byte for byte');
  for (const entry of calls.slice(0, 3)) {
    assert.equal(entry.args.chunkSha256, sha256(Buffer.from(entry.args.data, 'base64')), 'each chunk carries its own sha256');
    assert.equal(entry.args.name, 'ac1a.bin');
    assert.equal(entry.args.uploadId, uploadId, 'one upload id for the whole put');
  }
  // The bound: every request this driver makes must fit the bridge's args carrier.
  for (const entry of calls) {
    const size = Buffer.byteLength(JSON.stringify(entry.args), 'utf8');
    assert.ok(size <= ARGS_MAX_BYTES, `${entry.args.stage} args is ${size} B, over the ${ARGS_MAX_BYTES} B cap`);
  }
  assert.deepEqual(calls[3].args, {
    stage: 'commit',
    uploadId,
    name: 'ac1a.bin',
    size: 400_000,
    sha256: sha256(content),
    overwrite: false,
  });
  // Every call travels the same lane, naming the same caller/op/machine.
  for (const entry of calls) {
    assert.equal(entry.op, 'fs.put');
    assert.equal(entry.callerSessionId, 'sess-ac1a');
    assert.equal(entry.machine, MACHINE);
    assert.ok(Number(entry.deadlineMs) > 0 && Number(entry.deadlineMs) <= 30_000, `a chunk deadline is bounded: ${entry.deadlineMs}`);
  }
  assert.deepEqual(result.result, {
    path: '/target/hub-inbox/ac1a.bin',
    bytes: 400_000,
    sha256: sha256(content),
    machine: MACHINE,
    chunks: 3,
  });
});

// ---------------------------------------------------------------------------------------------
// Source confinement
// ---------------------------------------------------------------------------------------------

test('a source outside every root is source_outside_roots with ZERO calls', async () => {
  const sourcePath = writeSource(otherRoot, 'outside.txt', 'not mine\n');
  const { calls, call } = recorder();

  const result = await makeDriver({ call }).putFile({ callerSessionId: 'sess-ac1b', sourcePath });

  assert.equal(result.ok, false);
  assert.equal(result.error.code, 'source_outside_roots');
  assert.match(result.error.message, /is outside the caller session's roots/);
  assert.deepEqual(calls, [], 'nothing was sent for a refused source');
});

test('a symlink INSIDE a root that points outside it is source_outside_roots (realpath, not the path spelled)', async () => {
  const target = writeSource(otherRoot, 'secret.txt', 'ssh key\n');
  const link = path.join(srcRoot, 'link-to-secret.txt');
  fs.rmSync(link, { force: true });
  fs.symlinkSync(target, link);
  const { calls, call } = recorder();

  const result = await makeDriver({ call }).putFile({ callerSessionId: 'sess-ac1b', sourcePath: link });

  assert.equal(result.ok, false);
  assert.equal(result.error.code, 'source_outside_roots', 'the link resolves to the target, which is outside');
  assert.deepEqual(calls, []);
});

test('a file under the caller session\'s own stubbed cwd (or worktree_path) passes', async () => {
  const sourcePath = writeSource(sessionDir, 'in-session.txt', 'mine\n');
  for (const task of [{ cwd: sessionDir }, { cwd: '/nowhere', worktree_path: sessionDir }]) {
    const { calls, call } = recorder();
    const result = await makeDriver({ call, getStartupTask: () => task, tmpRoots: () => [] })
      .putFile({ callerSessionId: 'sess-ac1b', sourcePath });
    assert.equal(result.ok, true, `${JSON.stringify(task)}: ${JSON.stringify(result)}`);
    assert.deepEqual(stages(calls), ['chunk', 'commit'], 'the file was sent');
  }
  // A session row that throws is "no session roots", not a local failure: the temp roots still apply.
  const throwing = recorder();
  const viaTmp = await makeDriver({ call: throwing.call, getStartupTask: () => { throw new Error('no row'); } })
    .putFile({ callerSessionId: 'sess-ac1b', sourcePath: writeSource(srcRoot, 'in-tmp.txt', 'mine\n') });
  assert.equal(viaTmp.ok, true, JSON.stringify(viaTmp));
  assert.equal(throwing.calls.length, 2);
});

test('the local source refusals are named and send nothing', async () => {
  const { calls, call } = recorder();
  const driver = makeDriver({ call });

  const missing = await driver.putFile({ callerSessionId: 's', sourcePath: path.join(srcRoot, 'does-not-exist.bin') });
  assert.equal(missing.error.code, 'source_not_found');
  const blank = await driver.putFile({ callerSessionId: 's', sourcePath: '' });
  assert.equal(blank.error.code, 'source_required');
  const relative = await driver.putFile({ callerSessionId: 's', sourcePath: 'src/file.bin' });
  assert.equal(relative.error.code, 'source_not_absolute');
  const directory = await driver.putFile({ callerSessionId: 's', sourcePath: srcRoot });
  assert.equal(directory.error.code, 'source_not_file');
  assert.deepEqual(calls, [], 'not one refusal reached the lane');
});

// ---------------------------------------------------------------------------------------------
// The cap, and the empty file
// ---------------------------------------------------------------------------------------------

test('PUT_MAX_BYTES + 1 bytes is source_too_large with zero calls (checked before any read)', async () => {
  const sourcePath = path.join(srcRoot, 'sparse-too-big.bin');
  const handle = fs.openSync(sourcePath, 'w');
  fs.ftruncateSync(handle, PUT_MAX_BYTES + 1); // sparse: no 64 MiB is ever written
  fs.closeSync(handle);
  const { calls, call } = recorder();

  const result = await makeDriver({ call }).putFile({ callerSessionId: 'sess-ac1c', sourcePath });

  assert.equal(result.ok, false);
  assert.equal(result.error.code, 'source_too_large');
  assert.match(result.error.message, new RegExp(String(PUT_MAX_BYTES)));
  assert.deepEqual(calls, [], 'the cap is refused before a byte is hashed or sent');
  assert.equal(fs.statSync(sourcePath).size, PUT_MAX_BYTES + 1, 'the fixture really is one byte over the cap');
});

test('a 0-byte file is exactly one call — the commit — and reports bytes 0', async () => {
  const sourcePath = writeSource(srcRoot, 'empty.bin', '');
  const { calls, call } = recorder();

  const result = await makeDriver({ call }).putFile({ callerSessionId: 'sess-ac1c', sourcePath, machine: MACHINE });

  assert.equal(result.ok, true, JSON.stringify(result));
  assert.deepEqual(stages(calls), ['commit'], 'an empty file has no chunk');
  assert.equal(calls[0].args.size, 0);
  assert.equal(calls[0].args.sha256, sha256(Buffer.alloc(0)), 'the digest of nothing');
  assert.equal(result.result.bytes, 0);
  assert.equal(result.result.chunks, 0);
});

// ---------------------------------------------------------------------------------------------
// One abort, and the FIRST error comes back untouched
// ---------------------------------------------------------------------------------------------

test('a refused chunk sends exactly ONE abort and returns that refusal (code and tier preserved)', async () => {
  const content = crypto.randomBytes(400_000);
  const sourcePath = writeSource(srcRoot, 'ac1d.bin', content);
  let chunk = null;
  const refuseFirstChunk = { ok: false, error: { code: 'hub_grant_required', tier: 'exec', pendingId: 'pending-1', message: 'approve exec for this session' } };
  const { calls, call } = recorder((options) => {
    if (options.args.stage === 'chunk' && options.args.offset === 0) {
      chunk = options;
      return refuseFirstChunk;
    }
    return okReply(options);
  });

  const result = await makeDriver({ call }).putFile({ callerSessionId: 'sess-ac1d', sourcePath, machine: MACHINE });

  assert.deepEqual(stages(calls), ['chunk', 'abort'], 'the first refusal stops the loop and one abort follows');
  assert.deepEqual(result, refuseFirstChunk, 'the refusal comes back unchanged, extra fields and all');
  assert.equal(result.error.tier, 'exec');
  assert.equal(result.error.pendingId, 'pending-1');
  assert.deepEqual(calls[1].args, { stage: 'abort', uploadId: chunk.args.uploadId, name: 'ac1d.bin' });
  assert.equal(calls[1].callerSessionId, 'sess-ac1d');
  assert.equal(calls[1].machine, MACHINE);
});

test('a refused COMMIT is the same shape — one abort, the commit\'s own error back', async () => {
  const sourcePath = writeSource(srcRoot, 'ac1d-commit.bin', crypto.randomBytes(1000));
  const refused = { ok: false, error: { code: 'dest_exists', message: 'a file already exists at the destination' } };
  const { calls, call } = recorder((options) => (options.args.stage === 'commit' ? refused : okReply(options)));

  const result = await makeDriver({ call }).putFile({ callerSessionId: 'sess-ac1d', sourcePath });

  assert.deepEqual(stages(calls), ['chunk', 'commit', 'abort']);
  assert.deepEqual(result, refused);
});

test('an abort that itself fails is swallowed — the first refusal is still the answer', async () => {
  const sourcePath = writeSource(srcRoot, 'ac1d-abort-boom.bin', crypto.randomBytes(1000));
  const refused = { ok: false, error: { code: 'hub_unreachable', message: 'deadline' } };
  const { calls, call } = recorder((options) => {
    if (options.args.stage === 'abort') throw new Error('socket gone');
    return refused;
  });

  const result = await makeDriver({ call }).putFile({ callerSessionId: 'sess-ac1d', sourcePath });

  assert.deepEqual(stages(calls), ['chunk', 'abort']);
  assert.deepEqual(result, refused, 'a failed abort never replaces the first error');
});

// ---------------------------------------------------------------------------------------------
// The remaining local behaviour
// ---------------------------------------------------------------------------------------------

test('name defaults to the source basename, and a name that is not a plain file name is refused locally', async () => {
  const sourcePath = writeSource(srcRoot, 'report-2026-11-07.tar.gz', crypto.randomBytes(2048));
  const ok = recorder();
  const sent = await makeDriver({ call: ok.call }).putFile({ callerSessionId: 's', sourcePath });
  assert.equal(sent.ok, true, JSON.stringify(sent));
  assert.equal(ok.calls[0].args.name, 'report-2026-11-07.tar.gz', 'the basename is the default name');
  assert.equal(sent.result.path, '/target/hub-inbox/report-2026-11-07.tar.gz');

  for (const name of ['../evil', 'a/b', '.hidden', 'x..y']) {
    const { calls, call } = recorder();
    const result = await makeDriver({ call }).putFile({ callerSessionId: 's', sourcePath, name });
    assert.equal(result.error.code, 'name_invalid', `${name} must be refused`);
    assert.deepEqual(calls, [], `${name} was never sent`);
  }
});

test('the put\'s own deadline is a named put_deadline (after one best-effort abort), never a hang', async () => {
  const sourcePath = writeSource(srcRoot, 'deadline.bin', crypto.randomBytes(4096));

  // A clock that stands still: the put fits its budget and commits.
  const fresh = recorder();
  const okResult = await makeDriver({ call: fresh.call, now: () => 1_000_000 }).putFile({
    callerSessionId: 'sess-deadline',
    sourcePath,
    deadlineMs: 1000,
  });
  assert.equal(okResult.ok, true, JSON.stringify(okResult));

  // The FIRST now() is the start clock; every later read is past the deadline, so the loop refuses
  // before the first chunk and the one owed abort is the only call.
  const expired = recorder();
  let reads = 0;
  const expiredResult = await makeDriver({ call: expired.call, now: () => (reads++ === 0 ? 0 : 10_000_000) }).putFile({
    callerSessionId: 'sess-deadline',
    sourcePath,
    deadlineMs: 1000,
  });
  assert.equal(expiredResult.ok, false);
  assert.equal(expiredResult.error.code, 'put_deadline');
  assert.match(expiredResult.error.message, /exceeded its 1000 ms deadline/);
  assert.deepEqual(stages(expired.calls), ['abort'], 'no chunk was sent, and the upload is aborted');
  assert.equal(expired.calls[0].args.name, 'deadline.bin');
});

test('putFile never throws — a call() that rejects is a named hub_unreachable', async () => {
  const sourcePath = writeSource(srcRoot, 'boom.bin', crypto.randomBytes(512));
  const result = await makeDriver({ call: async () => { throw new Error('lane boom'); } })
    .putFile({ callerSessionId: 's', sourcePath });

  assert.equal(result.ok, false);
  assert.equal(result.error.code, 'hub_unreachable');
  assert.match(result.error.message, /lane boom/);
  // An unconfigured driver (no call at all) is the same named refusal, never a TypeError.
  const unwired = await makeDriver({}).putFile({ callerSessionId: 's', sourcePath });
  assert.deepEqual(unwired, { ok: false, error: { code: 'hub_unreachable', message: 'bridge_not_wired' } });
});

test('machine rides the result as passed (or empty) and is never invented', async () => {
  const sourcePath = writeSource(srcRoot, 'machine.bin', crypto.randomBytes(16));
  const plain = recorder();
  const noMachine = await makeDriver({ call: plain.call }).putFile({ callerSessionId: 's', sourcePath });
  assert.equal(noMachine.result.machine, '');
  assert.equal(plain.calls[0].machine, '', 'the lane sees the same empty machine');
});

// =============================================================================================
// Folded from tests/hub-bridge-put-op.test.js (verbatim; only the wrapper is new)
// =============================================================================================

// The TARGET op
// `fs.put` — a box hands this machine a file in chunks and it lands in CTM's own inbox.
//
//   Chunk -> chunk -> commit writes the exact bytes; path/bytes/sha256 come back; 0o600 / 0o700.
//   Every target-side refusal has a test: the code is asserted AND nothing was left
//          behind (no final file; no part file for size_mismatch / sha256_mismatch).
//   Bad names (../x, a/b, .hidden, x..y, 129 chars) are name_invalid; every ASCII byte outside
//          [A-Za-z0-9._-] is name_invalid and creates nothing outside the session dir.
//   A directory at the final name is dest_is_directory even with overwrite:true; an existing
//          file is dest_exists, and is replaced with overwrite:true.
//   The offset-0 chunk sweeps stale parts (>1 h) and stale inbox files (>7 d), keeps a young
//          part, never follows a symlink, and stops at PUT_SWEEP_MAX_UNLINKS.
//   Meta  4 concurrent 2 MiB uploads all commit with the right hash; a replayed chunk is refused and
//         does not corrupt its upload.
//
// Hermetic: the op takes an injected dataDir (one temp dir per file) and an injected clock. No DB,
// no server, no port, no process.env — the inbox path is derived, never read from the environment.
// Each test writes into its OWN caller session's directory, so "nothing was left behind" is an
// exact assertion rather than a guess about what ran before it.

test.describe('hub-bridge-put-op.test.js', () => {
// A synthetic uuid-shaped session id (never a real one), so the case proves the filter keeps a uuid intact.
const SESSION = '0192f0c2-1a2b-7c3d-8e4f-5a6b7c8d9e0f';
const CTX = { callerSessionId: SESSION };

let dataDir = '';
let nowMs = 0;

test.before(() => {
  dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-hub-bridge-put-op-'));
  nowMs = Date.now();
});

test.after(() => {
  fs.rmSync(dataDir, { recursive: true, force: true });
});

// ---------------------------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------------------------

function makeOp(overrides = {}) {
  return createFsPutOp({ dataDir: () => dataDir, now: () => nowMs, ...overrides });
}

/** A caller session private to one test: its inbox is empty until that test creates something. */
function ctxFor(tag) {
  return { callerSessionId: `session-${tag}` };
}

function inbox(session = SESSION) {
  return path.join(dataDir, 'hub-inbox', session);
}

function partPathFor(session, id) {
  return path.join(inbox(session), `.put-${id}.part`);
}

function sha256(buffer) {
  return crypto.createHash('sha256').update(buffer).digest('hex');
}

/** A valid upload id from a seed: exactly the 32 lowercase hex characters the op accepts. */
function uploadId(seed) {
  return sha256(Buffer.from(String(seed))).slice(0, 32);
}

function chunkArgs(id, name, offset, bytes) {
  return { stage: 'chunk', uploadId: id, name, offset, data: bytes.toString('base64'), chunkSha256: sha256(bytes) };
}

function commitArgs(id, name, size, digest, overwrite) {
  return { stage: 'commit', uploadId: id, name, size, sha256: digest, ...(overwrite === undefined ? {} : { overwrite }) };
}

function slices(bytes, size = PUT_CHUNK_BYTES) {
  const out = [];
  for (let offset = 0; offset < bytes.length; offset += size) {
    out.push({ offset, bytes: bytes.subarray(offset, offset + size) });
  }
  return out;
}

/** The full driver sequence for one file: every chunk in order, then the commit. */
async function putAll(op, id, name, bytes, ctx = CTX) {
  for (const slice of slices(bytes)) await op.run(chunkArgs(id, name, slice.offset, slice.bytes), ctx);
  return op.run(commitArgs(id, name, bytes.length, sha256(bytes)), ctx);
}

/** Assert the run refuses with `code` — the lane's whole error contract is the code. */
async function refuses(run, code) {
  await assert.rejects(run, (error) => {
    assert.equal(error.code, code, `expected ${code}, got ${error.code}: ${error.message}`);
    return true;
  });
}

function assertMissing(target) {
  const kind = fs.existsSync(target) ? 'exists' : 'was not created';
  assert.equal(fs.existsSync(target), false, `${target} must not exist (${kind})`);
}

function partFilesIn(session) {
  return fs.readdirSync(inbox(session)).filter((name) => name.startsWith('.put-')).sort();
}

/** Every path under `root`, relative, sorted — for "nothing was created" assertions. */
function tree(root) {
  if (!fs.existsSync(root)) return [];
  const out = [];
  const walk = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : 1))) {
      const full = path.join(dir, entry.name);
      out.push(path.relative(root, full));
      if (entry.isDirectory()) walk(full);
    }
  };
  walk(root);
  return out;
}

// ---------------------------------------------------------------------------------------------
// The op's shape and its constants
// ---------------------------------------------------------------------------------------------

test('fs.put is tier exec and carries the standard constants', () => {
  assert.equal(createFsPutOp({}).tier, 'exec');
  assert.equal(PUT_CHUNK_BYTES, 160 * 1024);
  assert.equal(PUT_MAX_BYTES, 64 * 1024 * 1024);
  assert.equal(PUT_PART_MAX_AGE_MS, 60 * 60 * 1000);
  assert.equal(PUT_FILE_MAX_AGE_MS, 7 * 24 * 60 * 60 * 1000);
  assert.equal(PUT_SWEEP_MAX_UNLINKS, 500);
  assert.equal(PUT_NAME_RE.test('a'), true);
  assert.equal(PUT_NAME_RE.test('a'.repeat(128)), true);
  assert.equal(PUT_NAME_RE.test('a'.repeat(129)), false);
  assert.equal(PUT_NAME_RE.test('.hidden'), false);
  assert.equal(PUT_UPLOAD_ID_RE.test('0123456789abcdef0123456789abcdef'), true);
  assert.equal(PUT_UPLOAD_ID_RE.test('0123456789ABCDEF0123456789abcdef'), false);
  // A SUCCESSFUL chunk is the one unaudited run; commits, aborts and every failure are written.
  const op = createFsPutOp({});
  assert.equal(op.audit({ stage: 'chunk' }, { ok: true }), false);
  assert.equal(op.audit({ stage: 'chunk' }, { ok: false, error: { code: 'offset_mismatch' } }), true);
  assert.equal(op.audit({ stage: 'commit' }, { ok: true }), true);
  assert.equal(op.audit({ stage: 'abort' }, { ok: true }), true);
  assert.equal(op.audit(undefined, { ok: true }), true);
});

// ---------------------------------------------------------------------------------------------
// The happy path
// ---------------------------------------------------------------------------------------------

test('chunk -> chunk -> commit lands the exact bytes in <dataDir>/hub-inbox/<session>/<name>', async () => {
  const op = makeOp();
  const bytes = crypto.randomBytes(PUT_CHUNK_BYTES + 4321);
  const id = uploadId('ac-0a');
  const name = 'relay-review-20261107-verify.tar.gz';
  const parts = slices(bytes);
  assert.equal(parts.length, 2, 'the fixture is two chunks');

  const first = await op.run(chunkArgs(id, name, 0, parts[0].bytes), CTX);
  assert.deepEqual(first, { received: parts[0].bytes.length });
  // mid-upload the bytes are ONLY under the part name.
  assert.equal(fs.existsSync(partPathFor(SESSION, id)), true);
  assertMissing(path.join(inbox(SESSION), name));

  const second = await op.run(chunkArgs(id, name, parts[1].offset, parts[1].bytes), CTX);
  assert.deepEqual(second, { received: bytes.length });

  const result = await op.run(commitArgs(id, name, bytes.length, sha256(bytes)), CTX);
  assert.equal(result.path, path.join(dataDir, 'hub-inbox', SESSION, name));
  assert.equal(result.bytes, bytes.length);
  assert.equal(result.sha256, sha256(bytes));
  assert.deepEqual(fs.readFileSync(result.path), bytes, 'the file on disk is byte-identical to the input');
  assert.equal(fs.statSync(result.path).mode & 0o777, 0o600, 'final files are 0o600');
  assert.equal(fs.statSync(path.dirname(result.path)).mode & 0o777, 0o700, 'the inbox dir is 0o700');
  assertMissing(partPathFor(SESSION, id));
  assert.deepEqual(partFilesIn(SESSION), [], 'the part file became the final file');
});

test('an empty file is one commit with no chunk', async () => {
  const op = makeOp();
  const ctx = ctxFor('empty');
  const id = uploadId('ac-0a-empty');
  const name = 'empty.txt';
  const result = await op.run(commitArgs(id, name, 0, sha256(Buffer.alloc(0))), ctx);
  assert.equal(result.bytes, 0);
  assert.equal(result.path, path.join(inbox(ctx.callerSessionId), name));
  assert.equal(fs.readFileSync(result.path).length, 0);
  assert.equal(fs.statSync(result.path).mode & 0o777, 0o600);
  assert.deepEqual(partFilesIn(ctx.callerSessionId), []);
});

test('abort: removes the part file, and reports false when there is none to remove', async () => {
  const op = makeOp();
  const ctx = ctxFor('abort');
  const id = uploadId('abort');
  const name = 'aborted.bin';
  await op.run(chunkArgs(id, name, 0, Buffer.from('half a file')), ctx);
  assert.equal(fs.existsSync(partPathFor(ctx.callerSessionId, id)), true);

  assert.deepEqual(await op.run({ stage: 'abort', uploadId: id, name }, ctx), { removed: true });
  assertMissing(partPathFor(ctx.callerSessionId, id));
  assertMissing(path.join(inbox(ctx.callerSessionId), name));
  assert.deepEqual(await op.run({ stage: 'abort', uploadId: id, name }, ctx), { removed: false });
});

// ---------------------------------------------------------------------------------------------
// Every target-side refusal, with nothing left behind
// ---------------------------------------------------------------------------------------------

test('stage_invalid / upload_id_invalid / name_invalid / caller_invalid refuse before any write', async () => {
  const op = makeOp();
  const ctx = ctxFor('refusals');
  const before = tree(dataDir);
  const id = uploadId('refusals');
  const payload = Buffer.from('payload');

  await refuses(() => op.run({ stage: 'purge', uploadId: id, name: 'x.bin' }, ctx), 'stage_invalid');
  await refuses(() => op.run(chunkArgs('NOT-HEX', 'x.bin', 0, payload), ctx), 'upload_id_invalid');
  await refuses(() => op.run(chunkArgs(id, '../escape.bin', 0, payload), ctx), 'name_invalid');
  await refuses(() => op.run(chunkArgs(id, 'x.bin', 0, payload), { callerSessionId: '!!!' }), 'caller_invalid');
  await refuses(() => op.run(chunkArgs(id, 'x.bin', 0, payload), {}), 'caller_invalid');
  // The same contract holds on the other two stages ('***' is filtered to nothing; '-' is allowed).
  await refuses(() => op.run(commitArgs(id, 'x.bin', 0, sha256(Buffer.alloc(0))), { callerSessionId: '***' }), 'caller_invalid');
  await refuses(() => op.run({ stage: 'abort', uploadId: 'nope', name: 'x.bin' }, ctx), 'upload_id_invalid');
  await refuses(() => op.run({ stage: 'abort', uploadId: id, name: '../x' }, ctx), 'name_invalid');

  assert.deepEqual(tree(dataDir), before, 'a refused call created nothing at all');
  assertMissing(inbox(ctx.callerSessionId));
});

test('chunk_sha256_mismatch writes nothing', async () => {
  const op = makeOp();
  const ctx = ctxFor('chunk-sha');
  const id = uploadId('chunk-sha');
  const name = 'tampered.bin';
  const args = chunkArgs(id, name, 0, Buffer.from('the real bytes'));
  args.chunkSha256 = sha256(Buffer.from('something else'));
  await refuses(() => op.run(args, ctx), 'chunk_sha256_mismatch');
  assertMissing(inbox(ctx.callerSessionId));
});

test('put_too_large is checked BEFORE a byte is written', async () => {
  const op = makeOp();
  const ctx = ctxFor('too-large');
  const id = uploadId('too-large');
  const name = 'huge.bin';
  // A chunk that would end past 64 MiB at an offset with no part file at all: the CAP is what
  // refuses it, never the missing part.
  await refuses(() => op.run(chunkArgs(id, name, PUT_MAX_BYTES, Buffer.from('x')), ctx), 'put_too_large');
  await refuses(() => op.run(chunkArgs(id, name, PUT_MAX_BYTES - 1, Buffer.from('xy')), ctx), 'put_too_large');
  assertMissing(inbox(ctx.callerSessionId));
});

test('upload_exists (a second offset 0 for one upload) and upload_not_found (no part at all)', async () => {
  const op = makeOp();
  const ctx = ctxFor('exists');
  const id = uploadId('exists');
  const name = 'once.bin';
  await op.run(chunkArgs(id, name, 0, Buffer.from('first')), ctx);
  await refuses(() => op.run(chunkArgs(id, name, 0, Buffer.from('first')), ctx), 'upload_exists');
  await refuses(() => op.run(chunkArgs(uploadId('missing'), 'never.bin', 10, Buffer.from('x')), ctx), 'upload_not_found');
  // A commit with no part and a non-zero size is the same refusal.
  await refuses(() => op.run(commitArgs(uploadId('missing'), 'never.bin', 5, sha256(Buffer.from('xxxxx'))), ctx), 'upload_not_found');

  assertMissing(path.join(inbox(ctx.callerSessionId), name));
  assert.deepEqual(partFilesIn(ctx.callerSessionId), [`.put-${id}.part`], 'the refused calls did not disturb the upload');
});

test('offset_mismatch on a gapped or replayed chunk, and the upload still commits afterwards', async () => {
  const op = makeOp();
  const ctx = ctxFor('offset');
  const id = uploadId('offset');
  const name = 'ordered.bin';
  const head = Buffer.from('0123456789');
  const tail = Buffer.from('abcdefghij');
  await op.run(chunkArgs(id, name, 0, head), ctx);
  await refuses(() => op.run(chunkArgs(id, name, head.length - 1, tail), ctx), 'offset_mismatch');
  await refuses(() => op.run(chunkArgs(id, name, head.length + 1, tail), ctx), 'offset_mismatch');
  assert.equal(fs.readFileSync(partPathFor(ctx.callerSessionId, id), 'utf8'), '0123456789', 'the refused chunk wrote nothing');
  assertMissing(path.join(inbox(ctx.callerSessionId), name), 'a refused chunk never creates the final file');

  await op.run(chunkArgs(id, name, head.length, tail), ctx);
  const bytes = Buffer.concat([head, tail]);
  const result = await op.run(commitArgs(id, name, bytes.length, sha256(bytes)), ctx);
  assert.equal(result.path, path.join(inbox(ctx.callerSessionId), name));
  assert.deepEqual(fs.readFileSync(result.path), bytes);
  assert.deepEqual(partFilesIn(ctx.callerSessionId), []);
});

test('size_mismatch and sha256_mismatch unlink the part file and leave no final file', async () => {
  const op = makeOp();
  const ctx = ctxFor('commit');
  const bytes = Buffer.from('a committed payload');

  const sizeId = uploadId('size-mismatch');
  const sizeName = 'sized.bin';
  await op.run(chunkArgs(sizeId, sizeName, 0, bytes), ctx);
  await refuses(() => op.run(commitArgs(sizeId, sizeName, bytes.length + 1, sha256(bytes)), ctx), 'size_mismatch');
  assertMissing(partPathFor(ctx.callerSessionId, sizeId));
  assertMissing(path.join(inbox(ctx.callerSessionId), sizeName));

  const shaId = uploadId('sha-mismatch');
  const shaName = 'hashed.bin';
  await op.run(chunkArgs(shaId, shaName, 0, bytes), ctx);
  await refuses(() => op.run(commitArgs(shaId, shaName, bytes.length, sha256(Buffer.from('other bytes!!!'))), ctx), 'sha256_mismatch');
  assertMissing(partPathFor(ctx.callerSessionId, shaId));
  assertMissing(path.join(inbox(ctx.callerSessionId), shaName));
  assert.deepEqual(partFilesIn(ctx.callerSessionId), [], 'both refused commits cleaned up after themselves');
});

// ---------------------------------------------------------------------------------------------
// The name is a basename, and every byte outside the class is refused
// ---------------------------------------------------------------------------------------------

test('../x, a/b, .hidden, x..y and a 129-character name are name_invalid', async () => {
  const op = makeOp();
  const ctx = ctxFor('names');
  const id = uploadId('names');
  const payload = Buffer.from('x');
  for (const name of ['../x', 'a/b', '.hidden', 'x..y', 'x'.repeat(129), '', 'a b', 'a\\b']) {
    await refuses(() => op.run(chunkArgs(id, name, 0, payload), ctx), 'name_invalid');
  }
  assertMissing(inbox(ctx.callerSessionId));
});

test('meta (traversal): every ASCII byte outside [A-Za-z0-9._-] in a name is name_invalid and creates nothing', async () => {
  const op = makeOp();
  const ctx = ctxFor('traversal');
  const id = uploadId('traversal');
  const before = tree(dataDir);
  let allowed = 0;
  let offending = 0;
  for (let code = 0; code <= 0x7f; code += 1) {
    const name = `a${String.fromCharCode(code)}b`;
    if (PUT_NAME_RE.test(name) && !name.includes('..')) {
      allowed += 1;
      continue; // an admitted byte in the middle of a name (A-Z a-z 0-9 . _ -)
    }
    offending += 1;
    await refuses(() => op.run(chunkArgs(id, name, 0, Buffer.from('bytes')), ctx), 'name_invalid');
    await refuses(() => op.run(commitArgs(id, name, 5, sha256(Buffer.from('bytes'))), ctx), 'name_invalid');
  }
  assert.equal(allowed, 65, 'exactly A-Z a-z 0-9 . _ - may sit inside a name');
  assert.equal(offending, 0x80 - 65, 'every other ASCII byte was refused');
  assert.deepEqual(tree(dataDir), before, 'nothing was created outside the session dir (or inside it)');
  assertMissing(inbox(ctx.callerSessionId));
});

// ---------------------------------------------------------------------------------------------
// The destination is never silently replaced
// ---------------------------------------------------------------------------------------------

test('an existing file is dest_exists, and is replaced with overwrite:true', async () => {
  const op = makeOp();
  const ctx = ctxFor('dest');
  const name = 'artifact.bin';
  const first = Buffer.from('the first version');
  await putAll(op, uploadId('dest-1'), name, first, ctx);

  const second = Buffer.from('the second, longer version');
  const secondId = uploadId('dest-2');
  for (const slice of slices(second)) await op.run(chunkArgs(secondId, name, slice.offset, slice.bytes), ctx);
  await refuses(() => op.run(commitArgs(secondId, name, second.length, sha256(second)), ctx), 'dest_exists');
  assertMissing(partPathFor(ctx.callerSessionId, secondId), 'the refused commit cleaned up its part');
  assert.deepEqual(fs.readFileSync(path.join(inbox(ctx.callerSessionId), name)), first, 'the existing file is untouched');

  // The driver retries the same upload with overwrite: true — a fresh offset-0 chunk recreates the part.
  await op.run(chunkArgs(secondId, name, 0, second), ctx);
  const replaced = await op.run(commitArgs(secondId, name, second.length, sha256(second), true), ctx);
  assert.equal(replaced.path, path.join(inbox(ctx.callerSessionId), name));
  assert.deepEqual(fs.readFileSync(replaced.path), second);
});

test('a directory at the final name is dest_is_directory — even with overwrite:true', async () => {
  const op = makeOp();
  const ctx = ctxFor('dir');
  const name = 'a-directory';
  fs.mkdirSync(path.join(inbox(ctx.callerSessionId), name), { recursive: true, mode: 0o700 });
  const bytes = Buffer.from('never lands');
  for (const overwrite of [undefined, true]) {
    const id = uploadId(`dir-${String(overwrite)}`);
    await op.run(chunkArgs(id, name, 0, bytes), ctx);
    await refuses(() => op.run(commitArgs(id, name, bytes.length, sha256(bytes), overwrite), ctx), 'dest_is_directory');
    assertMissing(partPathFor(ctx.callerSessionId, id));
  }
  assert.equal(fs.statSync(path.join(inbox(ctx.callerSessionId), name)).isDirectory(), true, 'the directory survived');
});

// ---------------------------------------------------------------------------------------------
// The sweep
// ---------------------------------------------------------------------------------------------

test('the offset-0 chunk sweeps a 2-hour-old part and an 8-day-old file, keeps a 30-minute-old part', async () => {
  const op = makeOp();
  const ctx = ctxFor('sweep-trigger');
  const other = 'sweep-victim-session';
  const otherDir = inbox(other);
  fs.mkdirSync(otherDir, { recursive: true, mode: 0o700 });
  const stalePart = partPathFor(other, uploadId('stale'));
  const youngPart = partPathFor(other, uploadId('young'));
  const staleFile = path.join(otherDir, 'old-artifact.bin');
  const freshFile = path.join(otherDir, 'fresh-artifact.bin');
  for (const file of [stalePart, youngPart, staleFile, freshFile]) fs.writeFileSync(file, 'payload');
  const ago = (ms) => (nowMs - ms) / 1000;
  fs.utimesSync(stalePart, ago(2 * 60 * 60 * 1000), ago(2 * 60 * 60 * 1000));
  fs.utimesSync(youngPart, ago(30 * 60 * 1000), ago(30 * 60 * 1000));
  fs.utimesSync(staleFile, ago(8 * 24 * 60 * 60 * 1000), ago(8 * 24 * 60 * 60 * 1000));
  fs.utimesSync(freshFile, ago(60 * 1000), ago(60 * 1000));

  // A symlink is never followed: the file it points at lives OUTSIDE the inbox and must survive.
  const precious = path.join(dataDir, 'precious.txt');
  fs.writeFileSync(precious, 'do not unlink me');
  const linkPart = partPathFor(other, uploadId('link'));
  const linkFile = path.join(otherDir, 'link-artifact.bin');
  fs.symlinkSync(precious, linkPart);
  fs.symlinkSync(precious, linkFile);

  const id = uploadId('sweep-trigger');
  await op.run(chunkArgs(id, 'trigger.bin', 0, Buffer.from('trigger')), ctx);

  assertMissing(stalePart);
  assertMissing(staleFile);
  assert.equal(fs.existsSync(youngPart), true, 'a 30-minute-old part is inside the 1-hour window');
  assert.equal(fs.existsSync(freshFile), true, 'a 1-minute-old file is inside the 7-day window');
  assert.equal(fs.existsSync(precious), true, 'a symlink in the inbox never reaches its target');
  assert.equal(fs.existsSync(linkPart), true, 'a link is not a regular file, so it is not unlinked');
  assert.equal(fs.existsSync(linkFile), true);
  assert.equal(fs.existsSync(partPathFor(ctx.callerSessionId, id)), true, 'the triggering upload\'s own part is untouched');
});

test('one sweep unlinks at most PUT_SWEEP_MAX_UNLINKS stale files', async () => {
  const op = makeOp();
  const ctx = ctxFor('sweep-bound-trigger');
  const session = 'sweep-bound-victim';
  const dir = inbox(session);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const old = (nowMs - PUT_FILE_MAX_AGE_MS - 60 * 60 * 1000) / 1000;
  for (let i = 0; i < PUT_SWEEP_MAX_UNLINKS + 2; i += 1) {
    const file = path.join(dir, `stale-${String(i).padStart(4, '0')}.bin`);
    fs.writeFileSync(file, 'x');
    fs.utimesSync(file, old, old);
  }

  await op.run(chunkArgs(uploadId('sweep-bound'), 'trigger.bin', 0, Buffer.from('trigger')), ctx);

  const left = fs.readdirSync(dir).filter((name) => name.startsWith('stale-'));
  assert.equal(left.length, 2, `the sweep stops at ${PUT_SWEEP_MAX_UNLINKS} unlinks`);
});

// ---------------------------------------------------------------------------------------------
// Meta-test (abuse) — concurrency and a replayed chunk
// ---------------------------------------------------------------------------------------------

test('meta (abuse): 4 concurrent 2 MiB uploads commit with the right hash; a replayed chunk does not corrupt its upload', async () => {
  const op = makeOp();
  const ctx = ctxFor('abuse');
  const buffers = [0, 1, 2, 3].map((i) => crypto.randomBytes(2 * 1024 * 1024));
  const ids = buffers.map((_, i) => uploadId(`abuse-${i}`));
  const names = buffers.map((_, i) => `abuse-${i}.bin`);

  const runs = buffers.map(async (bytes, i) => {
    const parts = slices(bytes);
    for (let k = 0; k < parts.length; k += 1) {
      if (i === 0 && k === 1) {
        // Replay chunk 0 at offset 0, and a chunk at a stale offset: both are refusals, and neither
        // may disturb the bytes already in that upload's part file.
        await refuses(() => op.run(chunkArgs(ids[0], names[0], 0, parts[0].bytes), ctx), 'upload_exists');
        await refuses(() => op.run(chunkArgs(ids[0], names[0], 1, parts[0].bytes), ctx), 'offset_mismatch');
      }
      await op.run(chunkArgs(ids[i], names[i], parts[k].offset, parts[k].bytes), ctx);
    }
    return op.run(commitArgs(ids[i], names[i], bytes.length, sha256(bytes)), ctx);
  });

  const results = await Promise.all(runs);
  results.forEach((result, i) => {
    assert.equal(result.bytes, buffers[i].length, `upload ${i} committed its whole size`);
    assert.equal(result.sha256, sha256(buffers[i]), `upload ${i} committed the right hash`);
    assert.deepEqual(fs.readFileSync(result.path), buffers[i], `upload ${i} is byte-identical`);
  });
  for (const id of ids) assertMissing(partPathFor(ctx.callerSessionId, id));
  assert.deepEqual(partFilesIn(ctx.callerSessionId), [], 'every part file became a final file');
});
});
