'use strict';

// Durable queue state. Callers hold test-slot-broker's .admission lock while
// using this module, so an atomic rename is sufficient to prevent torn reads.
const fs = require('node:fs');
const path = require('node:path');
// The shared disk codec. tools/test-broker-context.js is already a pinned
// fixture file (tools/test-broker-protocol.js REQUIRED_FILES), so this adds no copy-list entry.
const { encodeBrokerRecord, decodeBrokerRecord, brokerFormatNewer, brokerFormatNewerError } = require('./test-broker-context');

const FILE = '.admission-queue.json';

// 'host-load' is the token tools/host-load.js takes for a whole
// `deflake.sh --load` campaign, so at most one load campaign runs per host.
const EXCLUSIVE_TOKENS = new Set(['browser', 'platform-service', 'package-network', 'host-load']);
// with-test-slots.js resolves a
// bare `--exclusive browser` request into a per-worktree token
// `browser@<8-char sha1 hex of process.cwd()>` so two worktrees' render lanes can
// hold the `browser` resource concurrently while one worktree still serialises its
// own render phases against its own token. Prefix-matched here, not added to the
// fixed EXCLUSIVE_TOKENS set, since the hash suffix varies per worktree.
// This is the single authority for the token grammar; test-slot-broker.js imports it.
const BROWSER_WORKTREE_TOKEN_RE = /^browser@[0-9a-f]{8}$/;

function isValidExclusiveToken(token) {
  return EXCLUSIVE_TOKENS.has(token) || BROWSER_WORKTREE_TOKEN_RE.test(token);
}

function queuePath(dir) { return path.join(dir, FILE); }

// The queue a broker directory with NO queue file reads as. A fresh object per
// call (callers mutate what they read), exactly as the old inline literal was.
function emptyQueue() { return { version: 1, nextTicket: 1, requests: [] }; }

// The one framing for every failed queue read, so a corrupt file fails closed
// identically wherever it is read.
function corruptQueueError(error) {
  const failure = new Error(`HostSlotBroker: admission queue is unreadable: ${error.message}`);
  // A newer broker format keeps its own name (BROKER_FORMAT_NEWER): it still fails closed, but
  // the reader is told to rebase rather than that the ledger is corrupt.
  failure.code = error && error.code === 'BROKER_FORMAT_NEWER' ? 'BROKER_FORMAT_NEWER' : 'TEST_RESOURCE_ADMISSION_QUEUE_CORRUPT';
  return failure;
}

// Validation (unchanged rules) for one already-read queue text.
function parseQueue(raw) {
  // The queue a reader validates is the LOGICAL queue inside the wire envelope.
  // An unsupported/malformed/unknown-kind envelope decodes to null and fails the SAME
  // schema check a foreign-version file always failed -- the queue is never reset, and an
  // older parser (which insists on a top-level version) refuses before it can scan, reap or
  // allocate from the shared ledger, so mixed versions cannot under-count RAM.
  const value = JSON.parse(raw);
  const newer = brokerFormatNewer(value);
  if (newer !== null) throw brokerFormatNewerError(newer, 'queue');
  const parsed = decodeBrokerRecord(value, 'queue');
  if (!parsed || parsed.version !== 1 || !Number.isSafeInteger(parsed.nextTicket) || !Array.isArray(parsed.requests)) throw new Error('invalid queue schema');
  if (parsed.nextTicket < 1) throw new Error('invalid queue counter');
  const ids = new Set(); const tickets = new Set(); let maxTicket = 0;
  for (const item of parsed.requests) {
    const exclusiveValid = item.exclusive === null || item.exclusive === undefined || isValidExclusiveToken(item.exclusive);
    // `role` is OPTIONAL and additive -- a row written before this field existed (or by
    // a session/nightly broker, where it is a literal null) is still a valid row, and the policy
    // reads both as "no role". A malformed value is refused like any other malformed field.
    const roleValid = item.role === undefined || item.role === null || typeof item.role === 'string';
    if (!item || typeof item.id !== 'string' || !item.id || ids.has(item.id) || !Number.isSafeInteger(item.ticket) || item.ticket < 1 || tickets.has(item.ticket) || !['REQUESTED', 'RUNNING'].includes(item.state) || typeof item.tenantId !== 'string' || !item.tenantId || typeof item.runId !== 'string' || !item.runId || !item.resource || !Number.isSafeInteger(item.resource.cpuSlots) || item.resource.cpuSlots < 1 || !Number.isSafeInteger(item.resource.memoryBytes) || item.resource.memoryBytes < 1 || !Number.isInteger(item.pid) || item.pid < 1 || !Number.isInteger(item.bypasses) || item.bypasses < 0 || !Number.isInteger(item.bypassAllowance) || item.bypassAllowance < 1 || typeof item.protected !== 'boolean' || !exclusiveValid || !roleValid) throw new Error('invalid queue request');
    ids.add(item.id); tickets.add(item.ticket);
    maxTicket = Math.max(maxTicket, item.ticket);
  }
  if (parsed.nextTicket <= maxTicket) throw new Error('invalid queue counter');
  return parsed;
}

// The read side of the no-op-write guard. `json` is byte-for-byte
// the string writeQueue() serializes for this queue -- the ENCODED envelope for a file
// that already holds one (so a read-modify-write cycle that changed nothing compares
// equal and skips the tmp+rename entirely), and the canonical FLAT form for a legacy
// flat file, which writeQueue's encoded form never equals (so that file is upgraded
// exactly once).
//
// A MISSING queue file has no on-disk json to compare equal to (the empty queue is
// not on disk), so it reports json = null and the next write still creates the file
// -- exactly the earlier behaviour. Corrupt/unreadable content throws the same
// coded error readQueue() always threw (this function IS readQueue's implementation).
function readQueueWithJson(dir, fsImpl = fs) {
  let raw;
  try {
    raw = fsImpl.readFileSync(queuePath(dir), 'utf8');
  } catch (error) {
    if (error && error.code === 'ENOENT') return { queue: emptyQueue(), json: null };
    throw corruptQueueError(error);
  }
  let queue;
  try {
    queue = parseQueue(raw);
  } catch (error) {
    throw corruptQueueError(error);
  }
  // The token is the canonical form of WHAT IS ON DISK, so that
  // writeQueue() -- which always serializes the ENCODED envelope -- compares like with like.
  //  * a legacy FLAT file's token is the canonical FLAT serialization, which the encoded
  //    form can never equal: the very next write performs the ONE-TIME format upgrade even
  //    when the logical queue did not change (an upgrade that is never lost because the
  //    guard fired first);
  //  * an already-ENCODED file's token is the canonical ENCODED serialization, so a real
  //    no-op stays a no-op (no tmp file, no rename).
  // The extra parse is of the bounded queue this call just validated, and an unknown or
  // malformed envelope has already thrown above -- it is never treated as flat, and never
  // reset. `json` is null (unchanged) for a missing file.
  const onDisk = JSON.parse(raw);
  const encodedOnDisk = Object.prototype.hasOwnProperty.call(onDisk, 'brokerRecordVersion');
  return { queue, json: encodedOnDisk ? JSON.stringify(encodeBrokerRecord(queue, 'queue')) : JSON.stringify(queue) };
}

function readQueue(dir, fsImpl = fs) {
  return readQueueWithJson(dir, fsImpl).queue;
}

// Returns false (writing nothing at all: no mkdir, no tmp, no rename) when the
// serialized queue is identical to `previousJson` -- the shape every broker
// read-modify-write site passes from readQueueWithJson(). true means the write ran.
function writeQueue(dir, queue, fsImpl = fs, { previousJson } = {}) {
  const json = JSON.stringify(encodeBrokerRecord(queue, 'queue'));
  if (json === previousJson) return false;
  fsImpl.mkdirSync(dir, { recursive: true });
  const tmp = `${queuePath(dir)}.${process.pid}.${Math.random().toString(16).slice(2)}.tmp`;
  try {
    fsImpl.writeFileSync(tmp, json);
    fsImpl.renameSync(tmp, queuePath(dir));
  } finally {
    try { fsImpl.rmSync(tmp, { force: true }); } catch { /* expected: rename won */ }
  }
  return true;
}

module.exports = { FILE, queuePath, readQueue, readQueueWithJson, writeQueue, isValidExclusiveToken };
