const crypto = require('crypto');
const brain = require('../brain');
const eventBus = require('../events/event-bus');
const parentBrainOwner = require('../lib/parent-brain-owner-client');
const { brainWrite } = require('./brain-write');
const memoryFileKnowledge = require('../adapters/memory-file-knowledge');
const { resolvePlacement } = require('../lib/derivation-home');
const { imessageIngestEnabled } = require('../adapters/imessage');
// The same path-free errno spelling the adapters record, used on an adapter-level failure.
const { errnoName } = require('../adapters/memory-file-adapter');

const OWNER_WRITE_TIMEOUT_MS = 90 * 1000;
// One commit per 200 rows: bounds the cross-process write-lock hold while still
// collapsing N lock acquisitions into N/200 (see runOnce's own comment below).
const INSERT_CHUNK = 200;

// One adapter may use at most this much of a tick. Past it the adapter is abandoned for the tick
// (it can no longer commit or checkpoint, see runOnce) and the loop moves on, so one hung source cannot
// eat the scheduler request's budget and get the whole ingest job killed.
const ADAPTER_TICK_CAP_MS = 30 * 1000;

// Abandoned adapter bodies that have not settled yet, keyed by checkpoint name. A body abandoned at the cap can
// still have a write in flight (a chunk insert, a reconcile edit, the final checkpoint) or a poll that ignores the
// abort signal; the next tick must not start the same adapter on top of it, so it skips the adapter until this
// entry is deleted by the body settling.
const _abandonedBodies = new Map();

// The last unreadable count logged per adapter, so the skip line is printed when the count
// CHANGES and not once per tick.
const _lastUnreadableCount = new Map();

// Emit exactly one `[ingest] <adapter> unreadable files: N (CODE=n, ...)` line when an adapter's
// unreadable count changes to a non-zero value. Adapters without an unreadable cursor (no cursorState /
// no unreadable_total) are silent.
function _logUnreadableChange(name, cursorFields) {
  const total = cursorFields ? cursorFields.unreadable_total : undefined;
  if (typeof total !== 'number') return;
  if (_lastUnreadableCount.get(name) === total) return;
  _lastUnreadableCount.set(name, total);
  if (total <= 0) return;
  const byCode = cursorFields.unreadable_by_code && typeof cursorFields.unreadable_by_code === 'object'
    ? cursorFields.unreadable_by_code
    : {};
  const detail = Object.entries(byCode).map(([code, count]) => `${code}=${count}`).join(', ');
  console.log(`[ingest] ${name} unreadable files: ${total} (${detail})`);
}

function checkpointName(adapter) {
  const name = adapter?.name || adapter?.constructor?.name || 'unknown';
  return `ingest:${name}`;
}

function newerTimestamp(a, b) {
  if (!a) return b || null;
  if (!b) return a;
  return b > a ? b : a;
}

// loop_checkpoints only has last_memory_at/metadata
// columns (brain.js upsertCheckpoint), so a cursor-based adapter's extra
// fields (max_rowid, last_rescan_at, db_path, health) live inside the JSON
// `metadata` column, not as top-level checkpoint columns. This unpacks that
// metadata back onto a plain object so adapter.loadCursor(checkpoint) can
// read checkpoint.max_rowid the same way it reads any other field.
function _checkpointCursorView(checkpointRow) {
  if (!checkpointRow) return {};
  let metadata = {};
  if (checkpointRow.metadata) {
    try {
      const parsed = JSON.parse(checkpointRow.metadata);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) metadata = parsed;
    } catch {
      /* expected: unparsable metadata just means no cursor fields to restore */
    }
  }
  return { ...metadata, last_memory_at: checkpointRow.last_memory_at || null };
}

// (pre-dating brainWrite): this module already routes every write
// through parentBrainOwner when an owner process exists (parentBrainOwner.
// insertMemoryBatch/upsertCheckpoint — dedicated, already-atomic owner RPCs,
// not the generic 'brainCall'/BRAIN_CALL_WHITELIST seam brainWrite() uses).
// The two call sites below only run in the ELSE branch, i.e. only when NO
// owner is available to route to — which means this very process holds the
// brain read-write (there is nothing else it could mean: a readonly worker
// always has an owner to route to). Direct dispatch here is bracket-notation
// (`brain[method](...)`, the same dispatch brainWrite() itself uses) so it
// carries the same "already proven safe by construction" contract without
// duplicating brainWrite's canWrite()/parentBrainOwner branching this file
// already does one layer up.
function _directWrite(method, ...args) {
  return brain[method](...args);
}

async function insertMemoryBatch(memories) {
  const list = Array.isArray(memories) ? memories : [];
  if (!list.length) return { ok: true, seen: 0, inserted: 0, results: [] };
  if (parentBrainOwner.isAvailable()) {
    return await parentBrainOwner.insertMemoryBatch(list, { timeoutMs: OWNER_WRITE_TIMEOUT_MS });
  }
  const results = [];
  let inserted = 0;
  // `list` is whatever the caller harvested — one transaction around ALL
  // of it is a write-lock hold proportional to the batch (a long write-lock hold class).
  // runOnce below already chunks its own inserts at 200; the batch entry point must too,
  // because parentBrainOwner-unavailable callers reach it with the whole poll result.
  // One brainWrite call per INSERT_CHUNK-sized chunk (was one local
  // runChunkedWriteTransaction) — same per-chunk commit shape, now via
  // loops/brain-custom-writes.js's ingestInsertMemoryBatch, reachable both directly
  // (this branch, already proven RW-only per the header comment above) and via the
  // owner without changing this call site.
  for (let start = 0; start < list.length; start += INSERT_CHUNK) {
    const chunk = list.slice(start, start + INSERT_CHUNK);
    const chunkResults = await brainWrite('ingestInsertMemoryBatch', chunk);
    for (const result of chunkResults) {
      results.push(result || null);
      if (result) inserted += 1;
    }
  }
  return { ok: true, seen: list.length, inserted, results };
}

async function upsertCheckpoint(loopName, data) {
  if (parentBrainOwner.isAvailable()) {
    return await parentBrainOwner.upsertCheckpoint(loopName, data || {}, { timeoutMs: OWNER_WRITE_TIMEOUT_MS });
  }
  _directWrite('upsertCheckpoint', loopName, data || {});
  return { ok: true, loopName };
}

function _addVerdictCounts(total, add) {
  for (const k of Object.keys(total)) total[k] += add?.[k] || 0;
}

// The ONE row a native derivation may run against: the row the store ACTUALLY holds, read back after the
// insert committed. A derivation is never keyed on a guessed insertion payload — if the just-committed
// source row cannot be read back, the derivation did NOT happen. A fixed, typed failure keeps the adapter
// error path honest (cursor un-advanced, same source id re-offered next tick) instead of resolving as
// success and marking the note permanently un-derived. The marker is content-free: the caller's log line
// names the adapter, never the row's source/file identity.
function _nativeSourceUnavailable() {
  const error = new Error('native_source_unavailable');
  error.name = 'NativeSourceUnavailableError';
  error.code = 'MEMDA_NATIVE_SOURCE_UNAVAILABLE';
  return error;
}

function _storedNativeRow(source, sourceId) {
  const stored = memoryFileKnowledge.lookupMemory(source, sourceId);
  if (!stored) throw _nativeSourceUnavailable();
  return stored;
}

// Native lifecycle: one native note (re-)derives its knowledge row, or — when the note is no longer an
// eligible typed user/feedback note (its type was edited to project/untyped, its descriptor removed) —
// retracts the knowledge it previously derived.
//
// The derivation is deliberately NOT wrapped in a catch-and-return-{} swallow: both the
// derivation and the retraction run before this tick's checkpoint, and a failure has to reach the adapter's
// error path so the cursor does not advance and the same source id is re-offered next tick (design
// "checkpoint advances only after callbacks complete"). The old swallow let an unchanged-file upgrade
// callback resolve even though its knowledge derivation failed, so the adapter recorded the source as
// upgraded and the note never retried — a silent, permanent loss of a structured note.
//
// Every native call site resolves its row through _storedNativeRow() first, so `memory` is never null here;
// the guard is a defensive no-op, not a "nothing to derive" success path.
async function _nativeNoteKnowledge(memory, verdicts) {
  if (!memory) return;
  if (memoryFileKnowledge.isEligibleNativeNote(memory)) {
    _addVerdictCounts(verdicts, await memoryFileKnowledge.recordMemoryFileKnowledge(memory));
    return;
  }
  const retracted = await memoryFileKnowledge.retractMemoryFileKnowledge(memory);
  if (retracted) verdicts.retracted += retracted;
}

class AdapterAbandonedError extends Error {
  constructor(name, capMs) {
    super(`ingest adapter ${name} abandoned after ${capMs}ms`);
    this.name = 'AdapterAbandonedError';
    this.code = 'MEMDA_INGEST_ADAPTER_ABANDONED';
  }
}

function _adapterName(adapter) {
  return adapter.name || adapter.constructor?.name || 'unknown';
}

// One placement probe per ingest tick decides whether the
// iMessage adapter is active (the predicate lives with the adapter — adapters/imessage.js
// `imessageIngestEnabled`). Every other adapter is host-local and runs everywhere.
async function _activeAdapters(adapters, opts) {
  const placement = opts.placement || await resolvePlacement();
  const list = Array.isArray(adapters) ? adapters : [];
  return list.filter((adapter) => (
    _adapterName(adapter) !== 'imessage' || imessageIngestEnabled(placement)
  ));
}

// The repository list the stamp step proves against, read from the
// same authenticated CTM client every other memory call uses (`_ctmDelegateCall` → base URL + the
// runtime bearer). ONE read per adapter tick. The default client is resolved lazily so this loop
// carries no import-time dependency on the client and a test can inject its own reader.
const MEMORY_REPOSITORIES_TIMEOUT_MS = 1000;

function _defaultMemoryRepositories() {
  const { agentMemoryRepositories } = require('../memory/ctm-context-client');
  return agentMemoryRepositories({ timeoutMs: MEMORY_REPOSITORIES_TIMEOUT_MS });
}

// The stamp step for one native adapter tick.
//
// CTM UNREACHABLE (or an answer that is not a repository list) is a TYPED failure and is recorded as
// such: the stamp step is then NOT run at all, so this tick stamps nothing and removes nothing
// — "could not ask" is never read as "nothing is registered". A stamping failure is likewise
// contained: the derivations above already committed and the cursor must advance, so the tick reports
// the counts it has instead of failing the adapter.
async function _stampNativeProofs(readRepositories) {
  // Defensive: an adapter reached outside runOnce still gets the production reader rather than a crash.
  const listed = await (typeof readRepositories === 'function' ? readRepositories : _repositoryReader(null))();
  if (!listed || listed.ok !== true) {
    return { stamped: 0, unstamped: 0, unchanged: 0, refused: { ctm_unavailable: 1 } };
  }
  try {
    return await memoryFileKnowledge.stampNativeProofs({ repositories: listed.repositories });
  } catch (err) {
    // HANDLE: a stamping failure must not fail the adapter (the derivations committed and the cursor
    // must advance); it is reported with its fixed reason and retried on the next tick.
    console.error('[ingest] native proof stamping failed:', (err && err.message) || 'stamp_failed');
    return { stamped: 0, unstamped: 0, unchanged: 0, refused: { stamp_failed: 1 } };
  }
}

// ONE repository read per ingest tick, memoized and shared by every native adapter that runs in
// it: the answer is identical for all of them, and a tick that cannot reach CTM must not retry per
// adapter. The returned reader never throws — it answers `{ ok: false, reason }`, which the stamp step
// turns into a counted refusal and no write at all.
function _repositoryReader(fetchRepositories) {
  const fetchOnce = typeof fetchRepositories === 'function' ? fetchRepositories : _defaultMemoryRepositories;
  let pending = null;
  return function readRepositories() {
    if (!pending) {
      pending = (async () => {
        try {
          const answer = await fetchOnce();
          if (!answer || typeof answer !== 'object' || !Array.isArray(answer.repositories)) {
            console.error('[ingest] native proof repository list unavailable: ctm_repositories_invalid');
            return { ok: false, reason: 'ctm_unavailable' };
          }
          return { ok: true, repositories: answer.repositories };
        } catch (err) {
          // HANDLE: an unreachable/refused CTM index is this tick's typed failure — counted, never
          // thrown into the adapter's error path (which would hold the cursor back) and never read as
          // "nothing is registered".
          console.error(`[ingest] native proof repository list unavailable: ${(err && err.code) || 'ctm_repositories_unavailable'}`);
          return { ok: false, reason: 'ctm_unavailable' };
        }
      })();
    }
    return pending;
  };
}

// One adapter's tick: poll, insert, exchange pairs, reconcile, checkpoint.
// `guard` throws once runOnce has abandoned this adapter for the tick. It runs immediately before every
// commit point, so a poll that finally resolves after the abandonment writes no memory chunk, no exchange
// pair, no reconcile edit and no checkpoint. `signal` aborts at the same moment, for adapters that honour it.
// `tally` is this adapter's contribution to the tick; runOnce discards it when the adapter was abandoned.
async function _ingestOneAdapter(adapter, { guard, signal, tally, repositories }) {
  const adapterCheckpointName = checkpointName(adapter);
  const adapterCheckpoint = brain.getCheckpoint(adapterCheckpointName);
  const since = adapterCheckpoint?.last_memory_at || null;
  let adapterIngested = 0;
  const adapterVerdicts = { added: 0, confirmed: 0, superseded: 0, retracted: 0 };
  let adapterLatestTimestamp = since;
  tally.since = since;

  // Give a cursor-based adapter (e.g. imessage) its
  // saved cursor before polling, and let it read the raw checkpoint so it
  // can pull cursor fields out of `metadata` itself. Adapters without
  // loadCursor/cursorState (ctm, slack) are unaffected -- the extra ctx
  // arg is simply ignored by their poll(since) signature.
  if (typeof adapter.loadCursor === 'function') {
    adapter.loadCursor(_checkpointCursorView(adapterCheckpoint));
  }

  let pollCompleted = false;
  try {
    const memories = await adapter.poll(since, { checkpoint: adapterCheckpoint || null, signal });
    pollCompleted = true;
    guard(); // abandoned while polling: nothing below may run
    // Insert in chunked transactions instead of N individually-locked INSERTs. One
    // INSERT per message means N cross-process write-lock acquisitions per poll;
    // wrapping ALL of them in a single transaction would swing the other way and hold
    // the lock for the whole batch (the harvest lock-hold class). Chunking bounds the
    // hold while still collapsing N lock acquisitions into N/CHUNK. High-importance
    // events are emitted AFTER each chunk commits, never from inside the transaction.
    for (let i = 0; i < memories.length; i += INSERT_CHUNK) {
      guard();
      const slice = memories.slice(i, i + INSERT_CHUNK);
      const highImportance = [];
      for (const mem of slice) {
        adapterLatestTimestamp = newerTimestamp(adapterLatestTimestamp, mem.timestamp);
        tally.latestTimestamp = newerTimestamp(tally.latestTimestamp, mem.timestamp);
      }
      const batchResult = await insertMemoryBatch(slice);
      const results = Array.isArray(batchResult?.results) ? batchResult.results : [];
      const isNative = memoryFileKnowledge.NATIVE_SOURCES.has(adapter.name);
      for (let j = 0; j < slice.length; j++) {
        const mem = slice[j];
        const result = results[j] || null;
        if (result) {
          tally.ingested++;
          adapterIngested++;
          if (mem.importance >= 0.8 || mem.memory_type === 'message_received') {
            highImportance.push({ id: result?.id, content: (mem.content || '').slice(0, 200) });
          }
        }
        // Derive (or re-derive) knowledge for EVERY polled native source, whether or not this
        // pass inserted the raw row. A retry tick re-polls a file whose raw memory is already stored, so the
        // insert dedupes to null; keying derivation on `result` would leave the note permanently un-derived.
        // The row is read back from the store (never a guessed insertion payload) and the strict, awaited
        // call is INSIDE this adapter's try, so a failure reaches the adapter error path BEFORE the
        // checkpoint below is written and the same source id is re-offered next tick.
        if (isNative) await _nativeNoteKnowledge(_storedNativeRow(mem.source, mem.source_id), adapterVerdicts);
      }
      guard();
      for (const h of highImportance) eventBus.emitHighImportance(h.id, h.content);
    }
    // After inserting individual memories, create exchange pairs for conversational sources
    guard();
    if (memories.length >= 2) {
      try {
        const { chunkExchanges } = require('../extraction/exchange-chunker');
        const byChannel = {};
        for (const mem of memories) {
          // Only chunk conversational sources (slack, chat, email)
          if (!mem.direction || mem.direction === 'none') continue;
          const ch = mem.source_channel || mem.source || 'default';
          if (!byChannel[ch]) byChannel[ch] = [];
          byChannel[ch].push(mem);
        }
        for (const [channel, msgs] of Object.entries(byChannel)) {
          if (msgs.length < 2) continue;
          const formatted = msgs.map(m => ({
            role: m.direction === 'outbound' ? 'user' : 'assistant',
            content: m.content,
            timestamp: m.timestamp,
            source_id: m.source_id,
          }));
          const exchanges = chunkExchanges(formatted);
          const exchangeMemories = [];
          for (let i = 0; i < exchanges.length; i++) {
            // Key on the pair's own two messages so a sliding poll window cannot re-mint the id.
            const pair = exchanges[i].source_ids || [];
            const exchangeSourceId = pair.length === 2
              ? `exchange-${crypto.createHash('sha256').update(`${pair[0]}|${pair[1]}`).digest('hex').slice(0, 24)}`
              : `exchange-${crypto.createHash('sha256').update(`${msgs[0].source_id}|${msgs[msgs.length - 1].source_id}`).digest('hex').slice(0, 24)}-${i}`;
            exchangeMemories.push({
              source: msgs[0].source || 'exchange',
              source_id: exchangeSourceId,
              source_channel: channel,
              memory_type: 'exchange',
              direction: 'exchange',
              content: exchanges[i].content,
              timestamp: exchanges[i].timestamp,
              importance: 0.6,
            });
          }
          guard();
          await insertMemoryBatch(exchangeMemories);
        }
      } catch (e) {
        if (e instanceof AdapterAbandonedError) throw e; // not an exchange failure: the adapter lost its tick
        console.error('[ingest] Exchange chunking failed:', e.message);
      }
    }
    // Edits/unsends re-scan runs after poll/insert/
    // exchange-chunking but BEFORE this tick's checkpoint upsert, so reconcile's
    // own last_rescan_at bump (read back below via cursorState()) persists in the
    // same tick. reconcile() never inserts a memory row -- it only tombstones or
    // rewrites an existing row by source_id -- so exchange chunking above is
    // unaffected (a reconcile tick never duplicates exchange rows).
    if (typeof adapter.reconcile === 'function') {
      guard();
      await adapter.reconcile({
        tombstone: async (source, sourceId) => {
          guard();
          // The memory id is read BEFORE the tombstone write; its memory-file knowledge is retracted with it.
          const gone = memoryFileKnowledge.NATIVE_SOURCES.has(adapter.name) ? memoryFileKnowledge.lookupMemory(source, sourceId) : null;
          const tombstoned = await brainWrite('ingestTombstoneMemory', source, sourceId);
          if (gone) await memoryFileKnowledge.retractMemoryFileKnowledge(gone);
          return tombstoned;
        },
        updateContent: async (source, sourceId, content, metadataPatch) => {
          guard();
          const written = await brainWrite('ingestUpdateMemoryContent', source, sourceId, content, metadataPatch);
          // Same strict read-back as the poll path: an unreadable stored row is a typed failure, not a
          // "nothing to derive" success, so the cursor stays put and this source id is re-offered.
          if (memoryFileKnowledge.NATIVE_SOURCES.has(adapter.name)) await _nativeNoteKnowledge(_storedNativeRow(source, sourceId), adapterVerdicts);
          return written;
        },
      });
    }

    // Merge cursorState() (max_rowid, last_rescan_at,
    // db_path, health) into the same metadata JSON blob every tick -- this
    // upsertCheckpoint call already runs unconditionally regardless of
    // memories.length, so a tick that only skips rows (tapbacks, OTPs,
    // unsends) still persists the advanced cursor.
    const cursorFields = typeof adapter.cursorState === 'function' ? adapter.cursorState() : {};
    // The local proof stamp for this native adapter's rows, taken BEFORE the
    // checkpoint so the abandonment guard still covers it and a late-resolving body can never stamp
    // after its tick was abandoned. Its counts join the verdict line below.
    let stampCounts = null;
    if (memoryFileKnowledge.NATIVE_SOURCES.has(adapter.name)) {
      guard();
      stampCounts = await _stampNativeProofs(repositories);
      guard();
    }
    guard(); // the checkpoint is the last write of the adapter's tick and the only one that may never land late
    await upsertCheckpoint(adapterCheckpointName, {
      last_memory_at: adapterLatestTimestamp,
      metadata: JSON.stringify({
        adapter: adapter.name || adapter.constructor?.name || 'unknown',
        memories_ingested: adapterIngested,
        memories_seen: memories.length,
        ...cursorFields,
      }),
    });
    if (memoryFileKnowledge.NATIVE_SOURCES.has(adapter.name)) {
      console.log(`[ingest] ${adapter.name} knowledge verdicts: ${JSON.stringify({ ...adapterVerdicts, stamps: stampCounts })}`);
    }
    _logUnreadableChange(adapter.name, cursorFields);
    return {
      memoriesIngested: adapterIngested,
      memoriesSeen: memories.length,
      lastMemoryAt: adapterLatestTimestamp,
      ...(memoryFileKnowledge.NATIVE_SOURCES.has(adapter.name)
        ? { knowledgeVerdicts: adapterVerdicts, nativeProofStamps: stampCounts } : {}),
    };
  } catch (err) {
    if (err instanceof AdapterAbandonedError) throw err; // runOnce already moved on; it reports the abandonment once
    console.error(`[ingest] Adapter ${adapter.name} failed:`, err.message);
    // An adapter that cannot even READ its source — the throw arrives before poll() returns,
    // e.g. an unreadable root — gets an error row of its own, so the report shows WHY without reading logs.
    // A failure AFTER this adapter's own scan completed (a derivation or write failure) is the
    // "the cursor must not advance" case: it must leave the adapter checkpoint exactly as it was, so it
    // writes no row. The existing metadata is preserved (a failed pass must not drop the cursor), the
    // errno name is stored (never the message), and last_memory_at is left unchanged. The write is
    // best-effort: failing to record it must not mask the original adapter error or abort the tick.
    if (!pollCompleted) {
      const prior = brain.getCheckpoint(adapterCheckpointName);
      let priorMetadata = {};
      if (prior && prior.metadata) {
        try {
          const parsed = JSON.parse(prior.metadata);
          if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) priorMetadata = parsed;
        } catch {
          priorMetadata = {}; // expected: unparsable prior metadata -> start a fresh error row
        }
      }
      await upsertCheckpoint(adapterCheckpointName, {
        last_memory_at: prior?.last_memory_at || null,
        metadata: JSON.stringify({
          ...priorMetadata,
          adapter: adapter.name || adapter.constructor?.name || 'unknown',
          error_code: errnoName(err),
          failed_at: new Date().toISOString(),
        }),
      }).catch((writeErr) => {
        console.error(`[ingest] Adapter ${adapter.name} failure checkpoint write failed:`, writeErr.message); // REPORT
      });
    }
    return {
      error: err.message,
      lastMemoryAt: adapterLatestTimestamp,
    };
  }
}

// `opts.adapterCapMs` is the per-adapter time cap (default ADAPTER_TICK_CAP_MS; tests inject a short one).
async function runOnce(adapters, opts = {}) {
  const legacyCheckpoint = brain.getCheckpoint('ingest');
  let memoriesIngested = 0;
  let latestTimestamp = legacyCheckpoint?.last_memory_at || null;
  const adapterResults = {};
  const capMs = Number(opts.adapterCapMs) > 0 ? Number(opts.adapterCapMs) : ADAPTER_TICK_CAP_MS;
  // One placement probe per ingest tick decides the iMessage adapter's
  // activity; every other adapter is unaffected (host-local ingest runs everywhere).
  const activeAdapters = await _activeAdapters(adapters, opts);
  // ONE repository read for the whole tick, whatever native adapters it runs.
  const readRepositories = _repositoryReader(opts.memoryRepositories);

  for (const adapter of activeAdapters) {
    const name = _adapterName(adapter);
    const inFlightKey = checkpointName(adapter);
    if (_abandonedBodies.has(inFlightKey)) {
      console.error(`[ingest] Adapter ${name} skipped: its abandoned run from an earlier tick is still in flight`);
      adapterResults[name] = { error: 'previous run still in flight', lastMemoryAt: brain.getCheckpoint(inFlightKey)?.last_memory_at || null };
      continue;
    }
    let abandoned = false;
    const controller = new AbortController();
    const guard = () => { if (abandoned) throw new AdapterAbandonedError(name, capMs); };
    const tally = { ingested: 0, latestTimestamp: null, since: null };
    let capTimer = null;
    const cap = new Promise((resolve) => {
      capTimer = setTimeout(() => {
        abandoned = true;
        controller.abort();
        resolve({ abandoned: true });
      }, capMs);
      capTimer.unref?.();
    });
    // The body's own promise is always settled-handled here, so a late rejection after abandonment is not unhandled.
    const body = _ingestOneAdapter(adapter, {
      guard,
      signal: controller.signal,
      tally,
      // The tick's ONE memoized repository reader (accepted by an adapter, never fetched per adapter).
      repositories: readRepositories,
    })
      .then((result) => ({ result }), (error) => ({ error }));
    const outcome = await Promise.race([body, cap]);
    clearTimeout(capTimer);
    if (outcome.abandoned || outcome.error instanceof AdapterAbandonedError) {
      _abandonedBodies.set(inFlightKey, body);
      body.then(() => { if (_abandonedBodies.get(inFlightKey) === body) _abandonedBodies.delete(inFlightKey); });
      console.error(`[ingest] Adapter ${name} abandoned for this tick after ${capMs}ms; continuing with the next adapter`);
      adapterResults[name] = { error: `abandoned after ${capMs}ms`, lastMemoryAt: tally.since };
      continue;
    }
    memoriesIngested += tally.ingested;
    latestTimestamp = newerTimestamp(latestTimestamp, tally.latestTimestamp);
    if (outcome.error) throw outcome.error; // _ingestOneAdapter handles adapter failures itself; anything here is a bug
    adapterResults[name] = outcome.result;
  }

  await upsertCheckpoint('ingest', {
    last_memory_at: latestTimestamp,
    metadata: JSON.stringify({ memories_ingested: memoriesIngested, adapters: adapterResults }),
  });

  return { memoriesIngested };
}

module.exports = { checkpointName, runOnce, ADAPTER_TICK_CAP_MS };
