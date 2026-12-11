'use strict';

// The producer outbox intentionally lives beside the brain DB, while the brain
// owner remains the only destination writer.  The producer never opens the
// owner DB and a provider operation never waits for an owner acknowledgement.
//
// The producer's 5 s timer used to run the drain + orphan-recovery pass —
// synchronous SQLite I/O over the producer journal — on the daemon MAIN thread (a
// majority of the wedge-census records). With MEMDA_USAGE_DRAIN_WORKER on (default) the pass is
// dispatched as ONE `drainUsageJournal` owner call, so the main thread never opens the
// journal at all. The synchronous `enqueueObservations` stays on the caller's thread: its
// callers cannot await, and it is one autocommit INSERT.
const fs = require('node:fs');
const path = require('node:path');
const Database = require('better-sqlite3');
const { randomUUID } = require('node:crypto');
const { createUsageJournal } = require('@memda/shared/usage-journal');
const { boolFlag } = require('../lib/env-flags');
const procInfo = require('@memda/shared/platform/proc-info');
// The producer journal is a long-lived
// side DB; its cache_size comes from the ONE memory-profile primitive (sizes.sqliteCacheKib.sideDb).
const { getMemoryProfile } = require('@memda/shared/memory-profile');

let defaultDelivery = null;
const MAX_RECOVERY_FILES = 16;
const MAX_RECOVERY_ROWS = 100;
const MAX_RECOVERY_BYTES = 2 * 1024 * 1024;
// Process-wide: the recovery walk rotates across the journals
// visible to THIS process, so two producers in one process share the rotation.
const recoveryCursor = { value: 0 };
const OWNER_UNAVAILABLE_CODES = new Set(['MEMDA_BRAIN_OWNER_UNAVAILABLE', 'MEMDA_BRAIN_CALL_FORBIDDEN']);
const JOURNAL_NAME_RE = /^usage-(\d+)-[A-Za-z0-9._-]+\.sqlite$/;

// A PID alone is not liveness: PIDs restart from small numbers after every machine (or container)
// restart, so a dead producer's PID can name an unrelated live process and its journal then leaks for
// ever. A journal therefore records its owner's START TOKEN beside the pid -- something that changes per
// process lifetime -- and liveness is "the pid is alive AND it still has that start token". The token
// comes from the platform seam (packages/shared/platform/proc-info.js): on Linux the stat field 22 start time
// (clock ticks since boot) joined with the boot id, on darwin the lstart absolute start time. Both
// sides of a comparison come from the same kernel source, never from this process's own clock. null
// means "cannot tell" and is always read conservatively (alive). No token of ANOTHER pid is cached: a
// pid can be reused, and a stale token could then make a live owner look dead.
let bootId;
function withBootId(startTime) {
  if (!startTime) return null;
  if (bootId === undefined) bootId = procInfo.readBootIdSync();
  return bootId ? `${startTime}@${bootId}` : startTime;
}
function processStartTokenSync(pid) { return withBootId(procInfo.readProcessStartTimeSync(pid)); }
async function processStartToken(pid) { return withBootId(await procInfo.readProcessStartTime(pid)); }
let ownStartToken;
function selfStartToken() {
  if (ownStartToken === undefined) ownStartToken = processStartTokenSync(process.pid);
  return ownStartToken;
}
async function defaultAlive(pid, startToken = null, startTokenOf = processStartToken) {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); } catch (error) { if (error?.code === 'ESRCH') return false; }
  if (!startToken) return true;
  const current = await startTokenOf(pid);
  return current === null || current === startToken;
}
// The metadata `incarnation` carries `<producerId>#<start token>`: the producer id keeps every
// compare-and-set unique to one producer, and the token rides along for liveness. A journal written
// before tokens existed (no '#') falls back to the PID check alone. producerId cannot contain '#'.
function journalIncarnation(producerId, startToken) { return startToken ? `${producerId}#${startToken}` : String(producerId); }
function incarnationStartToken(incarnation) {
  const text = String(incarnation || '');
  const index = text.indexOf('#');
  return index < 0 ? null : (text.slice(index + 1) || null);
}
// Remove a finished journal: the caller has already CLOSED every handle (a clean close checkpoints and
// removes the -wal/-shm itself). Unlink the main file first, and only once it is gone remove any leftover
// sidecar -- never a -wal/-shm while its main file stays (that is how SQLite databases are corrupted).
function removeJournalFiles(file) {
  fs.rmSync(file, { force: true });
  for (const suffix of ['-wal', '-shm']) fs.rmSync(`${file}${suffix}`, { force: true });
}
// Rows that health/rejected reporting still needs: a journal holding any is never deleted.
function retainedJournalRows(db) {
  return db.prepare("SELECT COUNT(*) AS count FROM usage_journal_entries WHERE state IN ('pending','rejected_visible')").get().count;
}
function unwrap(value) { return value && typeof value === 'object' && Object.prototype.hasOwnProperty.call(value, 'result') ? value.result : value; }
function journalDirectory(dbPath) { return path.join(path.dirname(path.resolve(dbPath)), 'usage-journals'); }
function nowIso() { return new Date().toISOString(); }
function isOwnerUnavailable(error) { return !!error && OWNER_UNAVAILABLE_CODES.has(error.code); }
function safeJournalPath(directory, name) {
  const target = path.resolve(directory, name);
  if (!target.startsWith(`${path.resolve(directory)}${path.sep}`)) throw new Error('invalid usage journal path');
  return target;
}

// The ONE read-write journal opener, shared by the producer's orphan walk and the
// owner-routed op below. `busy_timeout = 0` is deliberate: the other writer of this file is
// the producer's own synchronous enqueue, and a blocked writer must fail fast and retry on
// the next pass rather than hold a disk-bound transaction open (the very stall this change moves
// off the main thread). `fileMustExist` keeps a journal that vanished between readdir and
// open from being recreated as an empty, metadata-less file.
function openJournalReadWrite(file) {
  const db = new Database(file, { readonly: false, fileMustExist: true });
  db.pragma('busy_timeout = 0');
  return db;
}

// Bounded orphan adoption: only closed/dead producers are considered.  The
// metadata claim is a compare-and-set under SQLite's writer lock. A journal
// left with nothing to deliver or report is deleted; one with no schema (or
// no metadata row) whose creator is dead is garbage and deleted too. Shared by
// the in-process pass and the owner-routed op so both adopt exactly the same way.
async function recoverOrphansInDirectory({ directory, selfFilename, producerId, incarnation = journalIncarnation(producerId, selfStartToken()), record, processAlive = defaultAlive, now = nowIso, cursor, diagnostic = () => {} }) {
  const all = fs.readdirSync(directory).filter((name) => JOURNAL_NAME_RE.test(name)).sort();
  const start = all.length ? cursor.value % all.length : 0;
  cursor.value = (start + MAX_RECOVERY_FILES) % Math.max(1, all.length);
  const names = Array.from({ length: Math.min(MAX_RECOVERY_FILES, all.length) }, (_, index) => all[(start + index) % all.length]);
  let failures = 0;
  for (const name of names) {
    const candidate = safeJournalPath(directory, name);
    try { if (candidate === selfFilename || fs.lstatSync(candidate).isSymbolicLink()) continue; } catch { continue; /* expected: another recoverer removed the journal since readdir */ }
    let reader; let metadata = null; let schema = false; let retained = 0;
    try {
      reader = new Database(candidate, { readonly: true, fileMustExist: true });
      schema = Boolean(reader.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='usage_journal_metadata'").get());
      if (schema) {
        metadata = reader.prepare('SELECT * FROM usage_journal_metadata WHERE id=1').get() || null;
        if (!metadata && reader.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='usage_journal_entries'").get()) retained = retainedJournalRows(reader);
      }
    } catch (_) { failures += 1; continue; } finally { try { reader?.close(); } catch { diagnostic({ code: 'DELIVERY_FAILURE' }); } }
    if (!metadata) {
      // Garbage: a 0-byte file, a file with no journal schema, or one whose creator died before it wrote
      // its metadata row. The creator is the pid in the file name (nothing claims a journal with no
      // metadata), and a live creator may still be initializing it -- so only a dead one is collected.
      if (retained || await processAlive(Number(JOURNAL_NAME_RE.exec(name)[1]), null)) continue;
      try { removeJournalFiles(candidate); } catch (_) { failures += 1; diagnostic({ code: 'DELIVERY_FAILURE' }); }
      continue;
    }
    if (await processAlive(metadata.owner_pid, incarnationStartToken(metadata.incarnation))) continue;
    let other; let finished = false;
    try {
      other = openJournalReadWrite(candidate);
      const claimed = other.prepare('UPDATE usage_journal_metadata SET owner_pid=?,incarnation=?,claimed_by=?,claimed_at=? WHERE id=1 AND owner_pid=? AND incarnation=?').run(process.pid, incarnation, String(producerId), now(), metadata.owner_pid, metadata.incarnation);
      if (!claimed.changes) continue;
      const orphan = createUsageJournal(other, { owner: `memda:${metadata.producer_id}`, now });
      await orphan.drain(record, { limit: MAX_RECOVERY_ROWS, maxBytes: MAX_RECOVERY_BYTES, diagnostic });
      // A bounded pass may leave work.  Do not leave a live-owner marker on a
      // closed handle; a later pass in this process may reclaim it.
      if (orphan.health().pending) other.prepare('UPDATE usage_journal_metadata SET owner_pid=?,claimed_by=NULL WHERE id=1 AND owner_pid=? AND incarnation=?').run(-1, process.pid, incarnation);
      // Drained and nothing left that reporting reads: delete it. Until the unlink our claim stays on
      // it (owner_pid = this live process), so no other recoverer adopts it in between.
      else finished = retainedJournalRows(other) === 0;
    } catch (_) { failures += 1; diagnostic({ code: 'DELIVERY_FAILURE' }); } finally { try { other?.close(); } catch { finished = false; diagnostic({ code: 'DELIVERY_FAILURE' }); } }
    if (finished) { try { removeJournalFiles(candidate); } catch (_) { failures += 1; diagnostic({ code: 'DELIVERY_FAILURE' }); } }
  }
  return failures;
}

// Send ONE `drainUsageJournal` op to whichever brain owner
// THIS process can reach — the same two routes lib/brain-service.js#writeBrain (its
// non-embedded branches) and `_dispatchGatewayRouteSyncToOwner`
// (llm/portkey-sync.js) reach: the shared owner client first, then the runtime child's
// parent bridge. `writeBrain` itself cannot be used here — this module is required BY
// lib/brain-owner-worker-client/parts/01-unwrap-brain.js (`setSharedBrainOwnerClient`
// starts the default delivery), so requiring lib/brain-service.js or the
// brain-owner-worker-client entry from here closes a require cycle that
// tools/dependency-lint.js refuses at its 0-cycle baseline. The client package's generated
// state module is a leaf that holds the very binding `getSharedBrainOwnerClient()`
// returns, so that edge stays acyclic. `drainUsageJournal` is not a method of the isolated
// brain and not in writeBrain's EMBEDDED_CUSTOM_WRITES, so writeBrain's embedded branch is
// a no-op for this op and is deliberately not reproduced.
function _resolveUsageDrainOwner() {
  const shared = require('../lib/brain-owner-worker-client/state')._sharedClient;
  if (shared && typeof shared.brainCall === 'function') {
    return (payload) => shared.brainCall('drainUsageJournal', [payload]);
  }
  const parent = require('../lib/parent-brain-owner-client');
  if (typeof parent?.isAvailable === 'function' && parent.isAvailable()) {
    return (payload) => parent.request('brainCall', { method: 'drainUsageJournal', args: [payload] });
  }
  return null;
}

function dispatchUsageJournalDrainToOwner(payload) {
  const send = _resolveUsageDrainOwner();
  if (!send) {
    const error = new Error('Brain owner is unavailable; operation was not executed');
    error.code = 'MEMDA_BRAIN_OWNER_UNAVAILABLE';
    error.retryAfterMs = 500;
    return Promise.reject(error);
  }
  return Promise.resolve(send(payload)).then(unwrap);
}

// The producer journal's cache_size pragma, from the profile's sideDb (both classes
// -2000 KiB). `profile` is test-injectable; production omits it and takes the process profile.
function _producerCacheSizePragma(profile) {
  return `cache_size = ${(profile || getMemoryProfile()).sizes.sqliteCacheKib.sideDb}`;
}

function createProducerUsageDelivery({ dbPath, record, receiptSchemaVersion = 2, now = nowIso, producerId = randomUUID(), processAlive = defaultAlive, startToken = selfStartToken(), diagnostic = () => {}, intervalMs = 5000, autoStart = true, profile = null } = {}) {
  if (!dbPath || typeof record !== 'function') throw new TypeError('dbPath and record are required');
  if (!Number.isSafeInteger(intervalMs) || intervalMs < 1 || typeof producerId !== 'string' || !/^[A-Za-z0-9._-]{1,160}$/.test(producerId)) throw new TypeError('invalid usage delivery options');
  const directory = journalDirectory(dbPath); fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
  const filename = safeJournalPath(directory, `usage-${process.pid}-${producerId}.sqlite`);
  const db = new Database(filename); db.pragma('journal_mode = WAL'); db.pragma('synchronous = NORMAL'); db.pragma('busy_timeout = 0');
  // Pin the producer journal's cache_size to the profile's sideDb (both classes -2000
  // KiB); `profile` is test-injectable, production omits it and takes the process profile.
  db.pragma(_producerCacheSizePragma(profile));
  const journal = createUsageJournal(db, { owner: `memda:${producerId}`, receiptSchemaVersion, now });
  const incarnation = journalIncarnation(producerId, startToken);
  db.prepare('INSERT OR IGNORE INTO usage_journal_metadata (id,producer_id,owner_pid,incarnation) VALUES (1,?,?,?)').run(String(producerId), process.pid, incarnation);
  let timer = null; let closed = false; let draining = Promise.resolve(); let recovery = Promise.resolve(); let gaps = 0;
  // The flag is the only switch, and it is read per pass so a test can flip it.
  // Off (or flag on with no owner reachable — a bare unit process), today's in-process
  // path runs unchanged.
  const ownerRouted = () => boolFlag('MEMDA_USAGE_DRAIN_WORKER', true);
  const payload = (parts) => ({ journalPath: filename, producerId: String(producerId), receiptSchemaVersion, drain: true, recover: true, ...parts });
  const schedule = () => {
    if (closed || timer) return;
    timer = setTimeout(() => { timer = null; void drain().catch(() => { gaps += 1; diagnostic({ code: 'DELIVERY_FAILURE' }); }); void recoverOrphans().catch(() => { gaps += 1; diagnostic({ code: 'DELIVERY_FAILURE' }); }); }, intervalMs);
    timer.unref?.();
  };
  function localDrain() { return journal.drain(record, { limit: MAX_RECOVERY_ROWS, diagnostic }); }
  function runDrain() {
    if (!ownerRouted()) return localDrain();
    return dispatchUsageJournalDrainToOwner(payload({ drain: true, recover: false })).catch((error) => {
      // No owner client reachable in THIS process, or the op is not serviceable here:
      // fall back to today's in-process drain rather than losing rows (the fallback rule).
      if (isOwnerUnavailable(error)) return localDrain();
      throw error;
    });
  }
  async function drain() {
    if (closed) return journal.health();
    // null = "the local path ran, or the routed pass threw, so only the journal knows".
    // A value from a completed routed pass saves the main thread the journal read the
    // historical `finally` did on every tick (the synchronous I/O this change moves off main).
    let routedPending = null;
    const run = async () => {
      if (!ownerRouted()) return localDrain();
      const result = await runDrain();
      routedPending = !!(result && result.pending);
      return result;
    };
    draining = draining.then(run, run);
    try { return await draining; } finally { if (!closed && (routedPending === null ? journal.health().pending : routedPending)) schedule(); }
  }
  function enqueue(rows) {
    try { const receipt = journal.enqueueObservations(rows); void drain().catch(() => { gaps += 1; diagnostic({ code: 'DELIVERY_FAILURE' }); }); return receipt; }
    catch (_) { gaps += Array.isArray(rows) ? rows.length : 1; diagnostic({ code: 'USAGE_ACCOUNTING_REJECTED' }); return { accepted: 0, duplicates: 0, rejected: Array.isArray(rows) ? rows.length : 0 }; }
  }
  function health() { return { available: !closed, ...journal.health(), gaps }; }
  let closing = null;
  function close() {
    if (closing) return closing;
    closed = true;
    if (timer) { clearTimeout(timer); timer = null; }
    closing = (async () => {
      await Promise.all([draining.catch(() => { diagnostic({ code: 'DELIVERY_FAILURE' }); }), recovery.catch(() => { diagnostic({ code: 'DELIVERY_FAILURE' }); })]);
      // A stopped producer is recoverable even while its process remains alive.
      db.prepare('UPDATE usage_journal_metadata SET owner_pid=-1 WHERE id=1 AND owner_pid=? AND incarnation=?').run(process.pid, incarnation);
      db.close();
    })();
    return closing;
  }

  function localRecoverOrphans() {
    return recoverOrphansInDirectory({ directory, selfFilename: filename, producerId, incarnation, record, processAlive, now, cursor: recoveryCursor, diagnostic })
      .then((failures) => { gaps += failures; return { recovered: failures }; });
  }
  function workRecoverOrphans() {
    if (!ownerRouted()) return localRecoverOrphans();
    return dispatchUsageJournalDrainToOwner(payload({ drain: false, recover: true })).catch((error) => {
      if (isOwnerUnavailable(error)) return localRecoverOrphans();
      throw error;
    });
  }
  function recoverOrphans() {
    const task = recovery.then(workRecoverOrphans, workRecoverOrphans);
    // Keep a settled continuation internally so later manual recoveries are
    // still sequenced, while callers receive the original failure.
    recovery = task.catch(() => { diagnostic({ code: 'DELIVERY_FAILURE' }); });
    return task;
  }
  const delivery = { enqueueObservations: enqueue, drain, health, close, recoverOrphans, journalPath: filename };
  if (autoStart) { recovery = recoverOrphans().catch(() => { gaps += 1; }); schedule(); }
  return delivery;
}

// The producer journal's drain + orphan-recovery pass, run
// inside the process that holds the writable brain. Reached as the whitelisted
// `drainUsageJournal` owner call (workers/brain-owner-custom-calls.js). The payload is plain
// data: the producer journal path, its identity, and which halves of the pass to run. The
// op opens that one file, drains it with the owner's OWN record methods and returns the
// receipt, so the daemon's 5 s timer never performs the synchronous SQLite I/O itself.
const _ownerRecoveryCursor = { value: 0 };

async function runUsageJournalDrainOwnerCall(brain, payload = {}) {
  const { journalPath, producerId, receiptSchemaVersion = 2, drain = true, recover = true } = payload || {};
  if (!brain || typeof brain.recordUsageObservations !== 'function' || typeof brain.recordPricedUsageObservations !== 'function') {
    throw Object.assign(new Error('usage journal drain needs a brain with usage recording'), { code: 'MEMDA_BRAIN_CALL_FORBIDDEN' });
  }
  if (typeof journalPath !== 'string' || !journalPath) throw new TypeError('journalPath is required');
  if (typeof producerId !== 'string' || !/^[A-Za-z0-9._-]{1,160}$/.test(producerId)) throw new TypeError('invalid usage journal identity');
  if (!Number.isInteger(receiptSchemaVersion) || receiptSchemaVersion < 1) throw new TypeError('invalid receipt schema version');
  const directory = path.dirname(path.resolve(journalPath));
  const selfFilename = safeJournalPath(directory, path.basename(journalPath));
  const record = async (input) => (Array.isArray(input)
    ? brain.recordUsageObservations(input)
    : brain.recordPricedUsageObservations(input));
  if (!fs.existsSync(selfFilename)) return { delivered: 0, rejected: 0, pending: 0, recovered: 0 };
  const db = openJournalReadWrite(selfFilename); db.pragma('journal_mode = WAL'); db.pragma('synchronous = NORMAL');
  try {
    const journal = createUsageJournal(db, { owner: `memda:${producerId}`, receiptSchemaVersion, now: nowIso });
    const result = drain ? await journal.drain(record, { limit: MAX_RECOVERY_ROWS }) : { delivered: 0, rejected: 0, pending: journal.health().pending };
    const recovered = recover
      ? await recoverOrphansInDirectory({ directory, selfFilename, producerId, record, processAlive: defaultAlive, now: nowIso, cursor: _ownerRecoveryCursor })
      : 0;
    return { ...result, recovered };
  } finally { try { db.close(); } catch { /* expected: a failed close must not hide the drain result */ } }
}

function startDefaultUsageDelivery(client) {
  if (!client) { if (defaultDelivery) void defaultDelivery.close(); defaultDelivery = null; return null; }
  if (defaultDelivery?.client === client && defaultDelivery.dbPath === client.dbPath) return defaultDelivery;
  if (defaultDelivery) void defaultDelivery.close();
  let capabilities = null;
  try { defaultDelivery = createProducerUsageDelivery({ dbPath: client.dbPath, receiptSchemaVersion: 3, record: async (rows) => {
    if (!capabilities) {
      const candidate = unwrap(await client.brainCall('getUsageAccountingCapabilities', []));
      if (!candidate || !candidate.atomic_priced_usage || candidate.receipt_schema_version !== 3) throw Object.assign(new Error('usage owner incompatible'), { code: 'USAGE_OWNER_INCOMPATIBLE' });
      capabilities = candidate;
    }
    return unwrap(await client.brainCall(Array.isArray(rows) ? 'recordUsageObservations' : 'recordPricedUsageObservations', [rows]));
  } }); } catch (_) { return null; }
  defaultDelivery.client = client; defaultDelivery.dbPath = client.dbPath;
  return defaultDelivery;
}
function enqueueDefaultUsage(rows) { return defaultDelivery ? defaultDelivery.enqueueObservations(rows) : { accepted: 0, duplicates: 0, rejected: Array.isArray(rows) ? rows.length : 0, error: 'USAGE_OWNER_UNAVAILABLE' }; }
function usageDeliveryHealth() { return defaultDelivery ? defaultDelivery.health() : { available: false, pending: 0, bytes: 0, oldest_committed_at: null, rejected: 0, gaps: 0 }; }
function closeDefaultUsageDelivery() { if (!defaultDelivery) return Promise.resolve(); const closing = defaultDelivery.close(); defaultDelivery = null; return closing; }
module.exports = { createProducerUsageDelivery, _producerCacheSizePragma, startDefaultUsageDelivery, runUsageJournalDrainOwnerCall, enqueueDefaultUsage, usageDeliveryHealth, closeDefaultUsageDelivery, processStartToken, processStartTokenSync };
