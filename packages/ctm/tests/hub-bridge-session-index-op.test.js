'use strict';

// The op
// `session_index.transfer` — the ONE narrow, session-free and grant-free way for the daily
// session-index refresh (a launchd/systemd job, i.e. a process with NO CTM session) to move this
// machine's private session-id hash list to another pool machine and read that machine's union back.
//
// The contract under test is in lib/session-index-transfer-op.js. This file pins, at both the op and
// the lane level:
//
//   * the destination is DERIVED from the caller's authenticated machine identity, never from args —
//     so `../`, `/` and an absolute path in a caller-supplied name can only ever be IGNORED, and a
//     `put` lands atomically at inbox/<derived>.json, mode 0600, in a 0700 directory;
//   * an unpaired / identity-less caller, an oversize payload and every malformed document are TYPED
//     refusals that write nothing;
//   * `get_union` returns exactly outbox/union.json (a missing one is `not_found`) and cannot be
//     steered to another file;
//   * the op is machine-scoped, so the caller needs NO session, while `exec`/`fs.put` still do — and
//     it is tier `none`, so no owner grant is involved, while `fs.put` still asks for one;
//   * a `put` writes NO audit row that carries the file, a byte of it, or a hash.
//
// Env is set in before()/restored in after(), and every directory here is a fresh temp dir
// (never the real config home, never port 3456/3457 — no socket is opened anywhere in this file).

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const hubBridge = require('../lib/hub-bridge');
const box = require('../lib/hub-bridge-box');
const { registerHostOps } = require('../lib/hub-bridge-ops');
const sxt = require('../lib/session-index-transfer-op');

const MACHINE = 'box-instance-1';
const SESSION = 'box-session-1';
const GATE = path.join('ctm-memda', 'company-gate');
const sha256 = (buffer) => crypto.createHash('sha256').update(buffer).digest('hex');

let tmpRoot = '';
const tempDirs = [];
let savedEnv = null;

test.before(() => {
  savedEnv = {
    CTM_HUB_BRIDGE: process.env.CTM_HUB_BRIDGE,
    CTM_PEER_DIRECT: process.env.CTM_PEER_DIRECT,
    CTM_DATA_DIR: process.env.CTM_DATA_DIR,
  };
  tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-sxt-'));
  process.env.CTM_HUB_BRIDGE = '1';
  process.env.CTM_PEER_DIRECT = '1';
  process.env.CTM_DATA_DIR = tmpRoot;
});

test.after(() => {
  for (const [name, value] of Object.entries(savedEnv)) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  hubBridge._resetForTests();
  box._resetForTests();
  for (const dir of [tmpRoot, ...tempDirs]) {
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      // expected: the temp dir may already be gone — a cleanup failure is not a test failure
    }
  }
});

// --- fixtures -----------------------------------------------------------------------------------

/** A fresh, PRIVATE config home per test, so no test can read or write another's gate directory. */
function fixture() {
  // Rooted in os.tmpdir() (the sanctioned fixture pattern, and unit-tier-safe: the hermetic env
  // redirects tmpdir per child), never anywhere else.
  const cfg = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-sxt-cfg-'));
  tempDirs.push(cfg);
  const gate = path.join(cfg, GATE);
  return {
    cfg,
    gate,
    inbox: path.join(gate, 'inbox'),
    outbox: path.join(gate, 'outbox'),
    deps: { configHome: () => cfg },
    ctx: { machineInstanceId: MACHINE },
  };
}

/** The document tools/audit/build-session-index.js writes, with any field overridden. */
function indexDoc(overrides = {}) {
  return {
    schema: 'private-session-index/1',
    prefixLength: 8,
    hashes: ['a'.repeat(64), 'b'.repeat(64)],
    fullHashes: ['c'.repeat(64)],
    parts: [{ label: 'host-a1b2c3', refreshedAt: '2026-11-21T09:00:00Z' }],
    ...overrides,
  };
}

function indexBytes(overrides = {}) {
  return Buffer.from(JSON.stringify(indexDoc(overrides)));
}

/** The bytes of `inbox/<derived name>` for a machine, or null when there is nothing there. */
function inboxBytes(fx, machine = MACHINE) {
  try {
    return fs.readFileSync(path.join(fx.inbox, sxt.derivedIndexName(machine)));
  } catch {
    return null;
  }
}

/** Every file/dir below `dir`, sorted, `name/` for a directory — the test may list; the OP must not. */
function listTree(dir) {
  const out = [];
  const walk = (d, prefix) => {
    let names;
    try {
      names = fs.readdirSync(d);
    } catch {
      return;
    }
    for (const name of names.sort()) {
      const p = path.join(d, name);
      if (fs.lstatSync(p).isDirectory()) {
        out.push(`${prefix}${name}/`);
        walk(p, `${prefix}${name}/`);
      } else {
        out.push(`${prefix}${name}`);
      }
    }
  };
  walk(dir, '');
  return out;
}

/** The caller's own part file under the inbox (ONE per caller stem). */
function partPath(fx, machine = MACHINE) {
  return path.join(fx.inbox, `.sxt-${sxt.derivedIndexStem(machine)}.part`);
}

/** Drive one `put` through the op in `chunkBytes`-sized chunks — exactly what the client does. */
async function putBytes(fx, bytes, { machine = MACHINE, chunkBytes = 1024 } = {}) {
  const uploadId = crypto.randomBytes(16).toString('hex');
  // Mirrors createSessionIndexClient.putBytes: an empty buffer still sends ONE 0-byte offset-0 chunk,
  // so the stem's active-upload claim is made before the commit — never a bulk-less commit.
  for (let offset = 0; offset < bytes.length || offset === 0; offset += chunkBytes) {
    const slice = bytes.subarray(offset, Math.min(bytes.length, offset + chunkBytes));
    const res = await sxt.runSessionIndexOp({
      action: 'put', stage: 'chunk', uploadId, offset, data: slice.toString('base64'), chunkSha256: sha256(slice),
    }, { machineInstanceId: machine }, fx.deps);
    assert.equal(res.ok, true, `chunk at ${offset} ran: ${JSON.stringify(res)}`);
    assert.equal(res.received, offset + slice.length);
    if (slice.length === 0) break;
  }
  return sxt.runSessionIndexOp({ action: 'put', stage: 'commit', uploadId, size: bytes.length }, { machineInstanceId: machine }, fx.deps);
}

/** Assert `promise` refuses with exactly `code` (never anything else). */
async function refuses(promise, code, label) {
  try {
    await promise;
    assert.fail(`${label}: expected a ${code} refusal, the call resolved`);
  } catch (error) {
    assert.equal(error.code, code, `${label}: ${error.message}`);
  }
}

// =============================================================================================
// The derived name — built from the caller's identity, and from nothing else
// =============================================================================================

test('the inbox file name is derived from the caller machine id, and nothing outside [A-Za-z0-9-] survives it', () => {
  assert.equal(sxt.derivedIndexName('bx-example02'), 'bx-example02.json');
  assert.equal(sxt.derivedIndexName('machine-A'), 'machine-A.json');
  assert.equal(sxt.derivedIndexStem('hub-instance-1'), 'hub-instance-1');

  // Every separator a caller might try is REPLACED, so the result is a single path component.
  for (const hostile of ['../../etc/passwd', '/etc/passwd', 'a/b', '..', './x', 'C:\\Windows\\evil', 'a\u0000b', 'x\ny']) {
    const stem = sxt.derivedIndexStem(hostile);
    assert.match(stem, /^[A-Za-z0-9-]+$/, `${hostile} -> ${stem}`);
    assert.ok(!stem.includes('/') && !stem.includes('\\') && !stem.includes('\u0000'), `${hostile} keeps no separator`);
    assert.equal(path.basename(path.join('/inbox', `${stem}.json`)), `${stem}.json`, `${hostile} stays one component`);
  }

  // An EMPTY id leaves nothing to name a file with: refused, never written as an empty or dot name.
  assert.throws(() => sxt.derivedIndexStem(''), (error) => error.code === 'caller_invalid');
  // A separator-only id is DIRTY, so it is sanitized and digested — never a path. The sanitized
  // prefix is all dashes, then the digest separator, then 12 hex chars.
  assert.match(sxt.derivedIndexStem('///'), /^----[0-9a-f]{12}$/);

  // A dirty id (a character outside [A-Za-z0-9-]) is the sanitized prefix + a 12-hex digest of
  // the FULL id, so two ids that sanitize alike still name two DIFFERENT files.
  assert.match(sxt.derivedIndexStem('a.b'), /^a-b-[0-9a-f]{12}$/);
  assert.notEqual(sxt.derivedIndexStem('a.b'), sxt.derivedIndexStem('a_b'));
  assert.notEqual(sxt.derivedIndexStem('a.b'), sxt.derivedIndexStem('a-b'));
  // ...while a CLEAN id is untouched, byte for byte.
  assert.equal(sxt.derivedIndexStem('bx-example02'), 'bx-example02');
  assert.equal(sxt.derivedIndexName('bx-example02'), 'bx-example02.json');

  // An over-long id is bounded (48 + 1 + 12), so no caller can build a path longer than the
  // filesystem allows — and two long ids sharing their first 64 characters still differ.
  assert.equal(sxt.derivedIndexStem('x'.repeat(500)).length, 61);
  assert.notEqual(sxt.derivedIndexStem('x'.repeat(500)), sxt.derivedIndexStem(`${'x'.repeat(500)}y`));
  assert.equal(sxt.derivedIndexStem('x'.repeat(64)), 'x'.repeat(64), 'a clean id AT the cap stays verbatim');

  // The config home is $XDG_CONFIG_HOME or ~/.config, and the gate sits under it.
  assert.equal(sxt.defaultConfigHome({ XDG_CONFIG_HOME: '/cfg' }, '/home/u'), '/cfg');
  assert.equal(sxt.defaultConfigHome({}, '/home/u'), path.join('/home/u', '.config'));
  assert.equal(sxt.defaultConfigHome({ XDG_CONFIG_HOME: '  ' }, '/home/u'), path.join('/home/u', '.config'));
  assert.deepEqual(sxt.sessionIndexDirs('/cfg'), {
    gate: path.join('/cfg', 'ctm-memda', 'company-gate'),
    inbox: path.join('/cfg', 'ctm-memda', 'company-gate', 'inbox'),
    outbox: path.join('/cfg', 'ctm-memda', 'company-gate', 'outbox'),
  });
});

// =============================================================================================
// The document rules — the grammar tools/audit/session-index-parts.js owns, re-implemented
// =============================================================================================

test('validateIndexDocument accepts a well-formed document and refuses every malformed one, value-free', () => {
  const good = indexBytes();
  assert.equal(sxt.validateIndexDocument(good).schema, 'private-session-index/1');

  const cases = [
    ['index_invalid', Buffer.from('{ not json')],
    ['index_invalid', Buffer.from('[1,2,3]')],
    ['index_invalid', Buffer.from('"a string"')],
    ['index_invalid', indexBytes({ extraKey: 'nope' })], // an extra top-level key
    ['index_invalid', Buffer.from(JSON.stringify({ schema: sxt.SESSION_INDEX_SCHEMA, prefixLength: 8, hashes: [], fullHashes: [] }))], // missing `parts`
    ['schema_invalid', indexBytes({ schema: 'private-session-index/2' })],
    ['prefix_invalid', indexBytes({ prefixLength: 7 })],
    ['hash_invalid', indexBytes({ hashes: ['A'.repeat(64)] })], // upper case is not 64-hex
    ['hash_invalid', indexBytes({ hashes: ['a'.repeat(63)] })],
    ['hash_invalid', indexBytes({ hashes: [42] })],
    ['hash_invalid', indexBytes({ fullHashes: ['zz'.repeat(32)] })],
    ['index_invalid', indexBytes({ hashes: 'nope' })],
    ['parts_invalid', indexBytes({ parts: [] })],
    ['parts_invalid', indexBytes({ parts: [{ label: 'a', refreshedAt: '2026-11-21T09:00:00Z' }, { label: 'b', refreshedAt: '2026-11-21T10:00:00Z' }] })],
    ['parts_invalid', indexBytes({ parts: [{ label: 'UPPER', refreshedAt: '2026-11-21T09:00:00Z' }] })],
    ['parts_invalid', indexBytes({ parts: [{ label: 'unrecorded', refreshedAt: '2026-11-21T09:00:00Z' }] })], // reserved legacy label
    ['parts_invalid', indexBytes({ parts: [{ label: 'ok', refreshedAt: '2026-11-21T09:00:00.123Z' }] })], // not second precision
    ['parts_invalid', indexBytes({ parts: [{ label: 'ok', refreshedAt: '2026-11-21 09:00:00' }] })],
    ['parts_invalid', indexBytes({ parts: [{ label: 'ok', refreshedAt: '2026-02-30T09:00:00Z' }] })], // calendar-invalid
    ['parts_invalid', indexBytes({ parts: [{ label: 'ok' }] })],
    ['parts_invalid', indexBytes({ parts: [{ label: 'ok', refreshedAt: '2026-11-21T09:00:00Z', extra: 1 }] })],
  ];
  for (const [code, bytes] of cases) {
    assert.throws(() => sxt.validateIndexDocument(bytes), (error) => error.code === code,
      `expected ${code} for ${bytes.toString('utf8').slice(0, 60)}`);
  }
  // No refusal message ever quotes a value from the document (a hash, a label, a byte of it).
  try {
    sxt.validateIndexDocument(indexBytes({ hashes: ['f'.repeat(64)] }));
    assert.fail('expected a refusal');
  } catch (error) {
    assert.ok(!error.message.includes('f'.repeat(64)), 'the refusal never echoes the offending hash');
  }
});

// =============================================================================================
// `put` — a paired caller's list lands atomically and privately
// =============================================================================================

test('a paired caller\'s put lands at inbox/<derived>.json, mode 0600 in a 0700 dir, atomically', async () => {
  const fx = fixture();
  const bytes = indexBytes();
  const res = await putBytes(fx, bytes);

  assert.equal(res.ok, true, JSON.stringify(res));
  assert.equal(res.name, `${MACHINE}.json`);
  assert.equal(res.bytes, bytes.length);

  const landed = path.join(fx.inbox, sxt.derivedIndexName(MACHINE));
  assert.deepEqual(fs.readFileSync(landed), bytes, 'the bytes on disk are exactly the caller\'s');
  assert.equal(fs.statSync(landed).mode & 0o777, 0o600, 'the file is 0600');
  assert.equal(fs.statSync(fx.inbox).mode & 0o777, 0o700, 'the inbox is 0700');
  // Atomic: no part file, no writeFileAtomic temp file survives the commit.
  assert.deepEqual(listTree(fx.gate), ['inbox/', `inbox/${MACHINE}.json`], 'only the final file is left behind');

  // A re-put of the SAME machine replaces its own file rather than accumulating one.
  const second = indexBytes({ hashes: ['d'.repeat(64)] });
  assert.equal((await putBytes(fx, second)).ok, true);
  assert.deepEqual(fs.readFileSync(landed), second);
  assert.deepEqual(listTree(fx.gate), ['inbox/', `inbox/${MACHINE}.json`]);

  // A 0-byte payload is not a document: the commit is refused and the previous list is untouched.
  await refuses(putBytes(fx, Buffer.alloc(0)), 'index_invalid', 'a 0-byte put');
  assert.deepEqual(fs.readFileSync(landed), second, 'the refusal left the previous list in place');
  assert.deepEqual(listTree(fx.gate), ['inbox/', `inbox/${MACHINE}.json`]);
});

test('a caller-supplied name/file/path is IGNORED — only the derived name is written, and nothing lands outside the inbox', async () => {
  const fx = fixture();
  const bytes = indexBytes();
  const outside = path.join(tmpRoot, 'escaped.json');
  const uploadId = crypto.randomBytes(16).toString('hex');
  // Every hostile field a caller could add; none of them names anything on the receiver.
  const hostile = {
    name: '../../escaped.json', file: outside, path: '/etc/passwd', filename: 'x', dir: '/tmp', target: 'y',
  };

  for (let offset = 0; offset < bytes.length; offset += 1024) {
    const slice = bytes.subarray(offset, Math.min(bytes.length, offset + 1024));
    const res = await sxt.runSessionIndexOp({
      action: 'put', stage: 'chunk', uploadId, offset, data: slice.toString('base64'), chunkSha256: sha256(slice), ...hostile,
    }, { machineInstanceId: MACHINE }, fx.deps);
    assert.equal(res.ok, true);
    assert.equal(res.name, `${MACHINE}.json`, 'the name is the DERIVED one, whatever the args said');
  }
  const commit = await sxt.runSessionIndexOp({
    action: 'put', stage: 'commit', uploadId, size: bytes.length, ...hostile,
  }, { machineInstanceId: MACHINE }, fx.deps);
  assert.equal(commit.ok, true);
  assert.equal(commit.name, `${MACHINE}.json`);

  assert.deepEqual(listTree(fx.gate), ['inbox/', `inbox/${MACHINE}.json`], 'nothing was written outside the inbox');
  assert.equal(fs.existsSync(outside), false, 'the caller-named path was never touched');
  // Nothing anywhere under the temp root beyond this test's own `cfg-*` fixture directories.
  assert.deepEqual(listTree(tmpRoot).filter((name) => !name.startsWith('cfg-')), [], 'no stray file was created');
});

test('the 8 MiB cap is enforced before anything is written (chunk and commit alike)', async () => {
  const fx = fixture();
  const cap = sxt.SESSION_INDEX_MAX_BYTES;

  // A chunk whose END would cross the cap: refused before the part file is even opened.
  await refuses(sxt.runSessionIndexOp({
    action: 'put', stage: 'chunk', uploadId: 'a'.repeat(32), offset: cap, data: 'AA==', chunkSha256: sha256(Buffer.from([0])),
  }, { machineInstanceId: MACHINE }, fx.deps), 'too_large', 'a chunk past the cap');
  // A commit that claims more than the cap.
  await refuses(sxt.runSessionIndexOp({
    action: 'put', stage: 'commit', uploadId: 'a'.repeat(32), size: cap + 1,
  }, { machineInstanceId: MACHINE }, fx.deps), 'too_large', 'a commit past the cap');

  assert.equal(fs.existsSync(fx.inbox), false, 'the refusal did not even create the inbox');
  assert.equal(fs.existsSync(path.join(fx.inbox, sxt.derivedIndexName(MACHINE))), false);
});

test('every malformed document is refused at commit and NOTHING is written', async () => {
  const bad = [
    ['index_invalid', Buffer.from('{ not json')],
    ['schema_invalid', indexBytes({ schema: 'nope/1' })],
    ['prefix_invalid', indexBytes({ prefixLength: 6 })],
    ['hash_invalid', indexBytes({ hashes: ['g'.repeat(64)] })],
    ['parts_invalid', indexBytes({ parts: [] })],
    ['parts_invalid', indexBytes({ parts: [{ label: 'a', refreshedAt: '2026-11-21T09:00:00Z' }, { label: 'b', refreshedAt: '2026-11-21T10:00:00Z' }] })],
    ['index_invalid', indexBytes({ surprise: true })],
  ];
  for (const [code, bytes] of bad) {
    const fx = fixture();
    await refuses(putBytes(fx, bytes), code, `put of a ${code} document`);
    assert.equal(inboxBytes(fx), null, `${code}: no list was written`);
    assert.deepEqual(listTree(fx.gate), ['inbox/'], `${code}: no part file survives`);
  }
});

// =============================================================================================
// `put` — the chunk protocol's own refusals, and abort
// =============================================================================================

test('the chunk protocol refuses a bad uploadId, a gapped or stale chunk and a bad hash; offset 0 replaces and abort removes the part', async () => {
  const fx = fixture();
  const ctx = { machineInstanceId: MACHINE };
  const chunk = (extra) => sxt.runSessionIndexOp({ action: 'put', stage: 'chunk', ...extra }, ctx, fx.deps);
  const id = 'b'.repeat(32);
  const first = Buffer.from('hello session index');

  await refuses(chunk({ uploadId: 'short', offset: 0, data: first.toString('base64'), chunkSha256: sha256(first) }), 'upload_invalid', 'a bad uploadId');
  await refuses(chunk({ uploadId: id, offset: 0, data: first.toString('base64'), chunkSha256: 'ff'.repeat(32) }), 'chunk_sha256_mismatch', 'a bad chunk hash');

  assert.equal((await chunk({ uploadId: id, offset: 0, data: first.toString('base64'), chunkSha256: sha256(first) })).ok, true);
  // An offset-0 chunk O_TRUNCs the part, so a replayed start is idempotent — it REPLACES, never
  // interleaves, and never leaves a second file behind.
  const replay = await chunk({ uploadId: id, offset: 0, data: first.toString('base64'), chunkSha256: sha256(first) });
  assert.equal(replay.ok, true, 'a replayed offset-0 chunk replaces the part, it is not refused');
  assert.equal(replay.received, first.length);
  // A gap: a continuation's offset must equal the part's on-disk size.
  await refuses(chunk({ uploadId: id, offset: first.length + 5, data: 'AA==', chunkSha256: sha256(Buffer.from([0])) }), 'offset_invalid', 'a gapped chunk');
  // A continuation whose uploadId is NOT the stem's active one (here the id was never staged).
  await refuses(chunk({ uploadId: 'c'.repeat(32), offset: 4, data: 'AA==', chunkSha256: sha256(Buffer.from([0])) }), 'upload_not_found', 'a continuation with a stale uploadId');

  // Commit mismatches: the claim must equal what is on disk.
  await refuses(sxt.runSessionIndexOp({ action: 'put', stage: 'commit', uploadId: id, size: first.length + 1 }, ctx, fx.deps), 'size_mismatch', 'a short commit');
  // The terminal refusal dropped the part AND its active-upload claim, so a commit with nothing on disk is upload_not_found.
  await refuses(sxt.runSessionIndexOp({ action: 'put', stage: 'commit', uploadId: id, size: first.length }, ctx, fx.deps), 'upload_not_found', 'a commit with no part');
  // A commit whose size matches but whose bytes are not a schema-valid document is refused too.
  assert.equal((await chunk({ uploadId: id, offset: 0, data: first.toString('base64'), chunkSha256: sha256(first) })).ok, true);
  await refuses(sxt.runSessionIndexOp({ action: 'put', stage: 'commit', uploadId: id, size: first.length }, ctx, fx.deps), 'index_invalid', 'a commit of non-JSON');

  // After a TERMINAL refusal (size_mismatch / index_invalid) the part is gone, so nothing half-written commits later.
  assert.deepEqual(listTree(fx.gate), ['inbox/']);

  // abort is best effort and names the caller's OWN active part only.
  const id2 = 'd'.repeat(32);
  assert.equal((await chunk({ uploadId: id2, offset: 0, data: first.toString('base64'), chunkSha256: sha256(first) })).ok, true);
  assert.equal(listTree(fx.gate).length, 2, 'the part exists');
  const aborted = await sxt.runSessionIndexOp({ action: 'put', stage: 'abort', uploadId: id2 }, ctx, fx.deps);
  assert.equal(aborted.ok, true);
  assert.equal(aborted.removed, true);
  assert.deepEqual(listTree(fx.gate), ['inbox/']);
  // An abort whose uploadId is not the stem's active one is upload_not_found — it can never remove
  // another upload's part (and after the abort above nothing is active anyway).
  await refuses(sxt.runSessionIndexOp({ action: 'put', stage: 'abort', uploadId: 'e'.repeat(32) }, ctx, fx.deps), 'upload_not_found', 'an abort of an inactive upload');
  assert.equal(fs.existsSync(partPath(fx)), false, 'the abort removed the part and left no other');

  // An unknown action or stage is a named refusal, never a silent no-op.
  await refuses(sxt.runSessionIndexOp({ action: 'wipe' }, ctx, fx.deps), 'action_invalid', 'an unknown action');
  await refuses(sxt.runSessionIndexOp({ action: 'put', stage: 'fsync' }, ctx, fx.deps), 'stage_invalid', 'an unknown stage');
});

// =============================================================================================
// ONE part file per caller stem (bounded disk), and the stale-upload rule
// =============================================================================================

test('two offset-0 starts from different uploadIds leave EXACTLY ONE part file, and the stale id is refused', async () => {
  const fx = fixture();
  const ctx = { machineInstanceId: MACHINE };
  const part = partPath(fx);
  const chunk = (extra) => sxt.runSessionIndexOp({ action: 'put', stage: 'chunk', ...extra }, ctx, fx.deps);
  const docA = indexBytes({ hashes: ['1'.repeat(64)] });
  const docB = indexBytes({ hashes: ['2'.repeat(64)] });
  const idA = '1'.repeat(32);
  const idB = '2'.repeat(32);

  // Start "A": an offset-0 chunk from an uploadId the machine later abandons (it never commits).
  assert.equal((await chunk({ uploadId: idA, offset: 0, data: docA.toString('base64'), chunkSha256: sha256(docA) })).ok, true);
  assert.deepEqual(fs.readFileSync(part), docA, 'A owns the one part file');

  // A DIFFERENT upload starts at offset 0: it REPLACES A's part in place — no second file accumulates.
  assert.equal((await chunk({ uploadId: idB, offset: 0, data: docB.toString('base64'), chunkSha256: sha256(docB) })).ok, true);
  assert.deepEqual(listTree(fx.gate), ['inbox/', 'inbox/.sxt-box-instance-1.part'], 'exactly one part file survives');
  assert.deepEqual(fs.readFileSync(part), docB, 'the newest upload owns the single part');

  // The abandoned id can no longer ADVANCE, commit or abort that part — every stage is upload_not_found
  // (only a fresh offset-0 start, i.e. a brand-new upload, may claim the stem again).
  await refuses(chunk({ uploadId: idA, offset: docA.length, data: 'AA==', chunkSha256: sha256(Buffer.from([0])) }), 'upload_not_found', 'A continues after being replaced');
  await refuses(sxt.runSessionIndexOp({ action: 'put', stage: 'commit', uploadId: idA, size: docA.length }, ctx, fx.deps), 'upload_not_found', 'A commits after B replaced it');
  await refuses(sxt.runSessionIndexOp({ action: 'put', stage: 'abort', uploadId: idA }, ctx, fx.deps), 'upload_not_found', 'A aborts after B replaced it');
  assert.deepEqual(fs.readFileSync(part), docB, 'A\'s refusals never touched B\'s part');

  // ...while the ACTIVE id B still works end to end.
  const committed = await sxt.runSessionIndexOp({ action: 'put', stage: 'commit', uploadId: idB, size: docB.length }, ctx, fx.deps);
  assert.equal(committed.ok, true, JSON.stringify(committed));
  assert.deepEqual(fs.readFileSync(path.join(fx.inbox, sxt.derivedIndexName(MACHINE))), docB);
  assert.deepEqual(listTree(fx.gate), ['inbox/', `inbox/${MACHINE}.json`], 'only the final file is left behind');
});

// =============================================================================================
// A symlinked (or non-directory) inbox path is refused before anything is written
// =============================================================================================

test('a symlinked inbox is refused with write_failed and nothing is written through it', async (t) => {
  const fx = fixture();
  const ctx = { machineInstanceId: MACHINE };
  fs.mkdirSync(fx.gate, { recursive: true });
  // Plant a symlink where the inbox must be, pointing at a directory the op must never write into.
  const elsewhere = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-sxt-elsewhere-'));
  tempDirs.push(elsewhere);
  try {
    fs.symlinkSync(elsewhere, fx.inbox, 'dir');
  } catch (error) {
    if (error && (error.code === 'EPERM' || error.code === 'ENOTSUP')) {
      t.skip(`this platform forbids the symlink fixture (${error.code})`);
      return;
    }
    throw error;
  }

  const bytes = indexBytes();
  await refuses(putBytes(fx, bytes), 'write_failed', 'a put through a symlinked inbox');
  assert.deepEqual(fs.readdirSync(elsewhere), [], 'the symlink target stayed empty');
  assert.equal(fs.existsSync(path.join(elsewhere, sxt.derivedIndexName(MACHINE))), false);

  // A plain FILE at the inbox path is refused the same way (never treated as a directory).
  const fx2 = fixture();
  fs.mkdirSync(fx2.gate, { recursive: true });
  fs.writeFileSync(fx2.inbox, Buffer.from('not a directory'));
  await refuses(putBytes(fx2, bytes), 'write_failed', 'a put over a non-directory inbox');
  assert.equal(fs.readFileSync(fx2.inbox, 'utf8'), 'not a directory', 'the blocking file was not overwritten');
});

// =============================================================================================
// `get_union` — exactly union.json, and nothing else
// =============================================================================================

test('get_union returns exactly outbox/union.json, not_found when absent, and cannot be steered', async () => {
  const fx = fixture();
  const ctx = { machineInstanceId: MACHINE };

  // Absent -> a TYPED not_found, never an empty success and never another file.
  await refuses(sxt.runSessionIndexOp({ action: 'get_union' }, ctx, fx.deps), 'not_found', 'get_union with no union.json');

  fs.mkdirSync(fx.outbox, { recursive: true });
  const union = indexBytes({ hashes: ['e'.repeat(64)] });
  fs.writeFileSync(path.join(fx.outbox, sxt.SESSION_INDEX_UNION_FILE), union);
  // A decoy beside it: a caller asking for `file`/`path` must never reach it.
  fs.writeFileSync(path.join(fx.outbox, 'decoy.json'), Buffer.from('{"schema":"private-session-index/1"}'));

  const res = await sxt.runSessionIndexOp({ action: 'get_union' }, ctx, fx.deps);
  assert.equal(res.ok, true);
  assert.deepEqual(Buffer.from(res.data, 'base64'), union, 'exactly union.json, byte for byte');
  assert.equal(res.total, union.length);
  assert.equal(res.eof, true);

  // Steering attempts: every hostile field is ignored, the answer is still union.json.
  const steered = await sxt.runSessionIndexOp({
    action: 'get_union', file: '../../etc/passwd', path: '/etc/passwd', name: 'decoy.json', filePath: 'decoy.json',
  }, ctx, fx.deps);
  assert.deepEqual(Buffer.from(steered.data, 'base64'), union);

  // Bounded slices: offset/length only ever slide WITHIN the one file.
  const whole = await sxt.runSessionIndexOp({ action: 'get_union', offset: 0, length: 10 }, ctx, fx.deps);
  assert.deepEqual(Buffer.from(whole.data, 'base64'), union.subarray(0, 10));
  assert.equal(whole.eof, false);
  const tail = await sxt.runSessionIndexOp({ action: 'get_union', offset: 10, length: sxt.SESSION_INDEX_READ_CHUNK_BYTES }, ctx, fx.deps);
  assert.deepEqual(Buffer.from(tail.data, 'base64'), union.subarray(10));
  assert.equal(tail.eof, true);
  // The bounds are enforced: a length above the slice cap or an offset past the end is refused.
  await refuses(sxt.runSessionIndexOp({ action: 'get_union', length: sxt.SESSION_INDEX_READ_CHUNK_BYTES + 1 }, ctx, fx.deps), 'length_invalid', 'an over-long slice');
  await refuses(sxt.runSessionIndexOp({ action: 'get_union', offset: union.length + 1 }, ctx, fx.deps), 'offset_invalid', 'an offset past the end');
});

// =============================================================================================
// Pairing — an identity-less caller is refused for EVERY action
// =============================================================================================

test('an unpaired / identity-less caller is refused with caller_invalid, for every action', async () => {
  const fx = fixture();
  fs.mkdirSync(fx.outbox, { recursive: true });
  fs.writeFileSync(path.join(fx.outbox, sxt.SESSION_INDEX_UNION_FILE), indexBytes());
  const args = [
    { action: 'put', stage: 'chunk', uploadId: 'a'.repeat(32), offset: 0, data: '', chunkSha256: sha256(Buffer.alloc(0)) },
    { action: 'put', stage: 'commit', uploadId: 'a'.repeat(32), size: 0 },
    { action: 'put', stage: 'abort', uploadId: 'a'.repeat(32) },
    { action: 'get_union' },
  ];
  for (const ctx of [{}, { machineInstanceId: '' }, { machineInstanceId: null }]) {
    for (const a of args) {
      await refuses(sxt.runSessionIndexOp(a, ctx, fx.deps), 'caller_invalid', `${a.action}/${a.stage || ''} without an identity`);
    }
  }
  assert.equal(fs.existsSync(fx.inbox), false, 'an unpaired caller created nothing');
});

// =============================================================================================
// The lanes — no session on the caller, no grant on the target (this op ONLY)
// =============================================================================================

/** The hub-side deps: identity, an ownership map, a clock and a capturing audit sink. */
function hubDeps(overrides = {}) {
  let t = 1000;
  return {
    selfIdentity: () => ({ instanceId: 'hub-instance-1', displayName: 'Hub Laptop' }),
    getMirrorSessionMachine: (id) => (id === SESSION ? { machineInstanceId: MACHINE, machineName: 'Box A' } : null),
    now: () => { t += 1; return t; },
    ...overrides,
  };
}

function linkFor(machineInstanceId = MACHINE) {
  return { machineInstanceId, kind: 'control' };
}

function recorder() {
  const frames = [];
  return { frames, send: (f) => frames.push(f) };
}

function requestFor(overrides = {}) {
  return { type: 'hub-bridge-request', v: 1, rid: 'rid-1', callerSessionId: SESSION, op: 'ping', args: {}, deadlineMs: 30000, ...overrides };
}

test('the op is machine-scoped: an EMPTY caller session runs it, while fs.put still needs one', async () => {
  const fx = fixture();
  hubBridge._resetForTests();
  hubBridge.configure(hubDeps());
  registerHostOps(hubBridge, { dataDir: () => tmpRoot, configHome: () => fx.cfg });

  // Machine-scoped: no caller session, and it RUNS (its own refusal is `not_found` — no union yet —
  // which proves the handler was reached, not the caller-session guard).
  const { frames, send } = recorder();
  await hubBridge.handleRequest(linkFor(), requestFor({ op: 'session_index.transfer', callerSessionId: '', args: { action: 'get_union' } }), send);
  assert.equal(frames[0].ok, false);
  assert.equal(frames[0].error.code, 'not_found', 'the machine-scoped op ran with no caller session');

  // A NON-machine-scoped op with the same empty session is still refused exactly as before.
  frames.length = 0;
  await hubBridge.handleRequest(linkFor(), requestFor({ op: 'fs.put', callerSessionId: '', args: {} }), send);
  assert.equal(frames[0].ok, false);
  assert.equal(frames[0].error.code, 'caller_session_not_on_machine', 'fs.put keeps its caller-session proof');

  // A link that names no machine identifies nobody: refused for the machine-scoped op too.
  frames.length = 0;
  await hubBridge.handleRequest({ kind: 'control' }, requestFor({ op: 'session_index.transfer', callerSessionId: '', args: { action: 'get_union' } }), send);
  assert.equal(frames[0].error.code, 'bad_request');
});

test('the op is tier none: it needs no grant, while fs.put still asks for one', async () => {
  const fx = fixture();
  fs.mkdirSync(fx.outbox, { recursive: true });
  fs.writeFileSync(path.join(fx.outbox, sxt.SESSION_INDEX_UNION_FILE), indexBytes());
  const decisions = [];
  hubBridge._resetForTests();
  hubBridge.configure(hubDeps({
    decide: (req) => { decisions.push(req); return req.tier === 'none' ? { allow: true } : { allow: false, code: 'hub_grant_required', pendingId: 'ask-7' }; },
  }));
  registerHostOps(hubBridge, { dataDir: () => tmpRoot, configHome: () => fx.cfg });

  const { frames, send } = recorder();
  await hubBridge.handleRequest(linkFor(), requestFor({ op: 'session_index.transfer', args: { action: 'get_union' } }), send);
  assert.equal(frames[0].ok, true, `the tier-none op ran ungated: ${JSON.stringify(frames[0])}`);
  assert.equal(Buffer.from(frames[0].result.data, 'base64').length, indexBytes().length);
  assert.deepEqual(decisions, [], 'no access decision is ever consulted for a tier-none op');

  // The tier-`exec` file op in the SAME dispatcher still raises the ask.
  frames.length = 0;
  await hubBridge.handleRequest(linkFor(), requestFor({ op: 'fs.put', args: { stage: 'chunk', uploadId: 'a'.repeat(32), name: 'x.bin', offset: 0, data: 'AA==', chunkSha256: 'ff'.repeat(32) } }), send);
  assert.equal(frames[0].ok, false);
  assert.equal(frames[0].error.code, 'hub_grant_required');
  assert.equal(decisions.length, 1, 'fs.put DID consult the decision');
});

test('the caller\'s LOCAL-ORIGIN lane runs relay.session_index.transfer with NO session proof, while exec still needs one', async () => {
  const localCalls = [];
  const sessionCalls = [];
  box._resetForTests();
  box.configure({
    isCoordinator: () => true, // no peer lane; hubs.length === 0 below, so the local-origin lane runs
    peerRows: () => [],
    selfIdentity: () => ({ instanceId: 'machine-A', displayName: 'Box A' }),
    localMembers: () => [{ instanceId: 'machine-B', displayName: 'Box B' }],
    // This machine holds NO such session — the very proof the local-origin lane normally demands.
    localSession: async (id) => { sessionCalls.push(id); return null; },
    runLocalOp: async (op, args, ctx) => { localCalls.push({ op, args, ctx }); return { ok: true, result: { via: 'local' } }; },
  });

  const ok = await box.call({ callerSessionId: '', op: 'session_index.transfer', machine: 'Box B', args: { action: 'get_union' }, deadlineMs: 5000 });
  assert.deepEqual(ok, { ok: true, result: { via: 'local' } });
  assert.equal(localCalls.length, 1, 'the local-origin lane ran the relay form');
  assert.equal(localCalls[0].op, 'relay.session_index.transfer');
  assert.deepEqual(localCalls[0].args, { target: 'machine-B', args: { action: 'get_union' } });
  assert.equal(localCalls[0].ctx.via, 'local-origin');
  assert.equal(localCalls[0].ctx.callerSessionId, '');
  assert.deepEqual(sessionCalls, [], 'a machine-scoped op never consults localSession');

  // The same launchd caller's `exec` keeps today's refusal — its proof cannot exist.
  const refused = await box.call({ callerSessionId: '', op: 'exec', machine: 'Box B', args: { command: 'true' }, deadlineMs: 5000 });
  assert.equal(refused.ok, false);
  assert.equal(refused.error.code, 'caller_session_not_on_machine');
  assert.equal(localCalls.length, 1, 'nothing ran');
  assert.deepEqual(sessionCalls, [''], 'exec DID ask for the session proof');
});

// =============================================================================================
// A put logs nothing and audits no content and no hash
// =============================================================================================

test('a put writes no audit row carrying the list or a hash, and the op itself logs nothing', async () => {
  const fx = fixture();
  const audits = [];
  hubBridge._resetForTests();
  hubBridge.configure(hubDeps({ audit: (entry) => audits.push(entry) }));
  registerHostOps(hubBridge, { dataDir: () => tmpRoot, configHome: () => fx.cfg });

  const ctx = { machineInstanceId: MACHINE, callerSessionId: '', via: 'relay:hub-1' };
  const doc = indexDoc();
  const bytes = Buffer.from(JSON.stringify(doc));
  const id = crypto.randomBytes(16).toString('hex');

  const logged = [];
  const spies = ['log', 'info', 'warn', 'error', 'debug'];
  const originals = spies.map((name) => console[name]);
  for (const name of spies) console[name] = (...a) => logged.push([name, ...a]);
  try {
    for (let offset = 0; offset < bytes.length; offset += 512) {
      const slice = bytes.subarray(offset, Math.min(bytes.length, offset + 512));
      const res = await hubBridge.runLocalOp('session_index.transfer', {
        action: 'put', stage: 'chunk', uploadId: id, offset, data: slice.toString('base64'), chunkSha256: sha256(slice),
      }, ctx);
      assert.equal(res.ok, true);
    }
    assert.deepEqual(audits, [], 'a chunk stage is never audited (its args carry the list)');

    const commit = await hubBridge.runLocalOp('session_index.transfer', { action: 'put', stage: 'commit', uploadId: id, size: bytes.length }, ctx);
    assert.equal(commit.ok, true, JSON.stringify(commit));

    // One row for the whole put: op, action, machine id, byte count, verdict — and nothing else.
    assert.equal(audits.length, 1, 'exactly one row for the put (the commit)');
    const row = audits[0];
    assert.equal(row.op, 'session_index.transfer');
    assert.equal(row.tier, 'none');
    assert.equal(row.machineId, MACHINE);
    assert.equal(row.ok, true);
    assert.equal(row.code, '');
    assert.deepEqual(row.args, { action: 'put', stage: 'commit', uploadId: id, size: bytes.length },
      'the row carries the action and the byte count — no hash, no content');

    // The whole audit trail (and the console) is free of the document, its bytes and every hash in it.
    const trail = JSON.stringify(audits);
    for (const hash of [...doc.hashes, ...doc.fullHashes]) assert.ok(!trail.includes(hash), 'no hash in the audit trail');
    assert.ok(!trail.includes(bytes.toString('base64').slice(0, 32)), 'no content in the audit trail');
    assert.deepEqual(logged, [], 'the op logs nothing at all');
  } finally {
    spies.forEach((name, i) => { console[name] = originals[i]; });
  }
});

// =============================================================================================
// The session-less client — it never reads CTM_SESSION_ID
// =============================================================================================

test('the caller-side client sends callerSessionId:"" and no bearer, and works with NO CTM_SESSION_ID set', async () => {
  const calls = [];
  const client = sxt.createSessionIndexClient({
    machine: 'Box B',
    baseUrl: 'http://127.0.0.1:9999',
    fetchImpl: async (url, init) => {
      calls.push({ url, init });
      return { ok: true, status: 200, text: async () => JSON.stringify({ ok: true, result: { ok: true, name: `${MACHINE}.json`, bytes: 3 } }) };
    },
  });
  assert.equal(typeof sxt.createSessionIndexClient({ machine: 'x' }).getUnion, 'function');

  // The whole call runs with CTM_SESSION_ID ABSENT from the environment (set/restore, never a
  // module-level write) — a launchd job has no such variable, and the client must not need one.
  const savedSessionId = process.env.CTM_SESSION_ID;
  delete process.env.CTM_SESSION_ID;
  try {
    const res = await client.putBytes(Buffer.from('abc'));
    assert.equal(res.ok, true);
    assert.equal(res.name, `${MACHINE}.json`);
    assert.equal(calls.length, 2, 'one chunk + one commit for a 3-byte list');
    const sent = JSON.parse(calls[0].init.body);
    assert.equal(sent.callerSessionId, '', 'the client is session-less by construction');
    assert.equal(sent.op, 'session_index.transfer');
    assert.equal(sent.machine, 'Box B');
    assert.equal(sent.args.action, 'put');
    assert.equal(sent.args.stage, 'chunk');
    assert.equal(sent.args.offset, 0);
    assert.equal(calls[0].init.method, 'POST');
    assert.ok(calls[0].url.endsWith('/api/hub-bridge/call'), calls[0].url);
    assert.equal(Object.keys(calls[0].init.headers).some((h) => /authorization/i.test(h)), false, 'no bearer on loopback');
    const committed = JSON.parse(calls[1].init.body);
    assert.equal(committed.args.stage, 'commit');
    assert.equal(committed.args.size, 3);
    assert.equal(committed.args.sha256, undefined, 'no whole-document hash is sent (or audited)');
  } finally {
    if (savedSessionId === undefined) delete process.env.CTM_SESSION_ID;
    else process.env.CTM_SESSION_ID = savedSessionId;
  }

  // A refusal is re-thrown as ONE error carrying the lane's own code — never a silent {}.
  const refusing = sxt.createSessionIndexClient({
    machine: 'Box B',
    fetchImpl: async () => ({ ok: false, status: 200, text: async () => JSON.stringify({ ok: false, error: { code: 'not_found', message: 'no union' } }) }),
  });
  await refuses(refusing.getUnion(), 'not_found', 'the client surfaces the refusal code');

  // A missing machine is refused at construction, never sent as an empty target.
  assert.throws(() => sxt.createSessionIndexClient({}), (error) => error.code === 'machine_required');
  assert.equal(sxt.resolveSessionIndexBaseUrl({ CTM_PORT: '4321' }), 'http://127.0.0.1:4321');
  assert.equal(sxt.resolveSessionIndexBaseUrl({ CTM_BASE_URL: 'http://127.0.0.1:7777/' }), 'http://127.0.0.1:7777');
});
