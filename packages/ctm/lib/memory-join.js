'use strict';

// The HUB side of the join
// state machine — a member whose vector does not name the hub origin ('join_required') takes
// the hub's consistent snapshot in 4 MiB sha256-verified chunks and imports it, instead of idling.
//
//   advanceMemberJoin(member, ctx) -> { state, detail }
//   state ∈ 'seed_pending' | 'join_snapshot' | 'join_transfer' | 'join_import' | 'join_done'
//          | 'join_failed'
//
// (1) the hub takes a consistent snapshot of its own brain, (2) reads the snapshot's own
// vector, (3) ships it in 4 MiB chunks, (4) the member imports the replicated tables, (5) the
// member's vector becomes the snapshot's, so hub changes written during the transfer arrive through
// the ordinary feed. The vector travels FROM THE SNAPSHOT FILE, never the live DB.
//
// The per-member progress Map is MODULE state by design, exactly like memory-sync.js's backoff
// bookkeeping: a hub restart loses it and the transfer RESUMES from the member's own `received[]`
// (checkpoints on both sides) — never from the hub's memory. A member restart mid-import is
// Memda's job: this side only polls /join/status until it reads 'done' or 'failed'.

const fsp = require('node:fs/promises');
const { STORAGE_BRAND_HEADER, resolveStorageBrand, replyStorageBrandMismatch } = require('@memda/shared/storage-brand');
// Cost and scheduling contract: the process-wide encoded-byte budget the
// chunk leg reserves from. `ctx.bulkBudget` (tests) wins; otherwise the shared production singleton.
const sharedBulkBudget = require('./population-bulk-budget');
// `_memberRequest`'s `url` is a machine ROW url — an SSH-forward row
// (`http://<name>.localhost:<port>`) listens on this host's 127.0.0.1 but its name does not resolve
// on macOS (measured ENOTFOUND). Same rewrite as the three choke points; a pure leaf.
const { loopbackDialUrl } = require('./loopback-dial');

// The transfer chunk size. Shared with lib/api/memory-sync-routes.js — the sender writes at
// offset index*CHUNK_BYTES and the receiver reads at the same offset, so the two must never drift.
const CHUNK_BYTES = 4 * 1024 * 1024;
const DEFAULT_CHUNKS_PER_TICK = 32;
// A failed join is retried from step 1 after this long, never on every tick.
const FAILED_RETRY_MS = 60 * 60 * 1000;
const JOIN_ID_RE = /^[A-Za-z0-9._:-]{1,200}$/;
const DEFAULT_REQUEST_TIMEOUT_MS = 15_000;
// A provider brain id is a Memda home instance id — a DIFFERENT namespace from a CTM id, where an
// internal space is legitimate. Only padding is refused; JOIN_ID_RE must never be applied to it.
const MAX_PROVIDER_BRAIN_ID_LENGTH = 200;
// The fixed encoded-byte domain the join chunk leg reserves under.
const JOIN_BULK_DOMAIN = 'snapshot';

// The hub's LOCAL Memda join route (loopback + CTM token, like LOCAL_PATHS in memory-sync.js).
const SNAPSHOT_PATH = '/api/memda/sync/v2/join/snapshot';
// The member's CTM front routes: the hub dials the member's CTM, which forwards to its Memda.
const MEMBER_JOIN_PATHS = Object.freeze({
  chunk: '/api/sync/brain/v2/join/chunk',
  transfer: '/api/sync/brain/v2/join/transfer',
  import: '/api/sync/brain/v2/join/import',
  status: '/api/sync/brain/v2/join/status',
});

// instanceId -> { joinId, snapshot, phase, memberPath, imported, restarted, error, nextAttemptAt }.
const _progress = new Map();
// instanceId -> the in-flight advanceMemberJoin promise (one provider per recipient; two
// concurrent callers for the same recipient share ONE snapshot/chunk/import sequence).
const _inflight = new Map();
// instanceId -> the provider brain id pinned for this recipient. A pin is established at the first
// advance and is KEPT after a failure or a completed join, until the normal test reset (or a future
// explicit home migration) replaces it — a mid-flight target-URL change must not switch providers.
const _providerBindings = new Map();
// Bumped by the test reset. A late promise from a pre-reset advance may never write progress again.
let _generation = 0;

function _string(value, max = 200) {
  if (typeof value === 'string') return value.trim().slice(0, max);
  return value == null ? '' : String(value).trim().slice(0, max);
}

function _nowOf(ctx = {}) {
  return typeof ctx.now === 'function' ? Number(ctx.now()) || Date.now() : Date.now();
}

function _chunkCount(bytes) {
  const size = Math.max(0, Number(bytes) || 0);
  return Math.max(1, Math.ceil(size / CHUNK_BYTES));
}

function _joinUrl(base, pathname) {
  return `${String(base).replace(/\/+$/, '')}${pathname}`;
}

// One local Memda call. requestJson resolves { status, json } for any answer and rejects only on a
// transport fault — the caller maps both (memory-sync.js's _memdaRequest shape).
async function _memdaRequest(memda, pathname, { method = 'GET', body = null } = {}) {
  try {
    const res = await memda.requestJson(pathname, body == null ? { method } : { method, body });
    return { status: Number(res && res.status) || 0, json: (res && res.json) || null };
  } catch (err) {
    return { status: 0, json: null, error: err?.message || String(err) };
  }
}

// One member request, with the AbortController + unref'd timer shape memory-sync.js uses so a hung
// member can never hold the tick open past the timeout. Never throws: a transport fault is reported
// as `{ status: 0 }` and mapped by the caller. Every request carries this node's
// storage brand, and a reply that does not carry the same brand (or is the member's own 409
// storage_brand_mismatch) comes back with `brandMismatch` set.
async function _memberRequest(fetchImpl, url, pathname, { method = 'GET', body = null, headers = {}, storageBrand, bulk = null, purpose = 'memory-join' } = {}) {
  const brand = resolveStorageBrand(storageBrand);
  // The fallback is the row-pinned fetch — a member's LAN https row is
  // self-signed, which plain global.fetch could never dial. An injected fetchImpl still wins.
  const fetchFn = fetchImpl || require('./peer-row-fetch').peerRowFetch;
  if (typeof fetchFn !== 'function') return { status: 0, json: null, error: 'fetch_unavailable' };
  // The deadline is created BEFORE the scheduler is asked: this one AbortController window covers the
  // queue wait, the fetch and the body read (no new timing flag, the existing 15 s cancellation
  // is what bounds `queue + fetch + body`).
  const controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
  const timer = controller ? setTimeout(() => controller.abort(), DEFAULT_REQUEST_TIMEOUT_MS) : null;
  if (timer && typeof timer.unref === 'function') timer.unref();
  try {
    const payload = body == null ? null : JSON.stringify(body);
    const send = async () => {
      // Dial a <name>.localhost forward row on loopback (lib/loopback-dial.js)
      const res = await fetchFn(loopbackDialUrl(_joinUrl(url, pathname)), {
        method,
        // The join snapshot dial declares its own bulk feature, so the sender guard names it.
        purpose,
        headers: {
          ...headers,
          [STORAGE_BRAND_HEADER]: brand,
          ...(payload ? { 'Content-Type': 'application/json' } : {}),
          Accept: 'application/json',
        },
        ...(payload ? { body: payload } : {}),
        signal: controller ? controller.signal : undefined,
      });
      let json = null;
      try { json = await res.json(); } catch { json = null; /* expected: a non-JSON body is degraded, mapped by the caller */ }
      const status = Number(res && res.status) || 0;
      const brandMismatch = replyStorageBrandMismatch(brand, { status, json, headers: res && res.headers });
      return { status, json, ...(brandMismatch ? { brandMismatch } : {}) };
    };
    // ONLY the bulk chunk leg declares itself to the shared budget. It charges the
    // ACTUAL outgoing encoded JSON body (base64 included) — never the raw 4 MiB read, and never a
    // clamp — so an indivisible chunk larger than the budget still runs, alone.
    if (bulk && bulk.budget && typeof bulk.budget.runBulk === 'function') {
      const bytes = payload == null ? 0 : Buffer.byteLength(payload, 'utf8');
      return await bulk.budget.runBulk(
        { peerId: bulk.peerId, domain: bulk.domain, bytes, signal: controller ? controller.signal : null },
        send,
      );
    }
    return await send();
  } catch (err) {
    return { status: 0, json: null, error: err?.message || String(err) };
  } finally {
    if (timer) clearTimeout(timer);
  }
}

// The production chunk reader (the `readChunk` seam): a bounded read at an absolute offset. A short
// read is a hard error — a truncated chunk would assemble to a wrong sha256 on the member, not to a
// short file.
async function _readChunkDefault(filePath, offset, length) {
  const handle = await fsp.open(filePath, 'r');
  try {
    const buffer = Buffer.alloc(length);
    const { bytesRead } = await handle.read(buffer, 0, length, offset);
    if (bytesRead !== length) throw new Error(`short_read_${bytesRead}_of_${length}`);
    return buffer;
  } finally {
    try { await handle.close(); } catch { /* expected: a close fault must not mask the read verdict */ }
  }
}

// Every progress write is fenced by the generation the advance started in, so a promise that
// outlives a test reset can never refill the module state the reset just cleared.
function _setProgress(generation, instanceId, record) {
  if (generation !== _generation) return;
  _progress.set(instanceId, record);
}

function _deleteProgress(generation, instanceId) {
  if (generation !== _generation) return;
  _progress.delete(instanceId);
}

// `freshSnapshot` rides on the failed record so the retry after the backoff asks the hub's
// own Memda for a NEW snapshot instead of reusing the 6 h window's file the member already refused.
function _fail(generation, instanceId, nowMs, error, { freshSnapshot = false, providerBrainId = '' } = {}) {
  _setProgress(generation, instanceId, {
    phase: 'failed', error, nextAttemptAt: nowMs + FAILED_RETRY_MS, freshSnapshot, providerBrainId,
  });
  return { state: 'join_failed', detail: { error } };
}

/** A provider brain id: 1..200 characters, internal spaces allowed (a Memda home id), padding not. */
function _providerBrainIdOf(ctx) {
  const raw = ctx.providerBrainId === undefined ? ctx.localInstanceId : ctx.providerBrainId;
  if (typeof raw !== 'string') return '';
  if (raw.length === 0 || raw.length > MAX_PROVIDER_BRAIN_ID_LENGTH) return '';
  if (raw !== raw.trim()) return '';
  return raw;
}

function _providerConflict(pinned, requested) {
  return {
    state: 'join_failed',
    detail: { error: 'join_provider_conflict', providerBrainId: pinned, requestedProviderBrainId: requested },
  };
}

/**
 * Advance one member's join by one tick. Called by memory-sync.js's `syncMemberBrainOnce` exactly
 * where it used to answer the idle 'join_required' state.
 *
 * @param {{instanceId: string, urls?: string[], url?: string}} member
 * @param {object} ctx { localInstanceId, memda, fetchImpl, headers, memberUrl, now, chunksPerTick, readChunk,
 *                     storageBrand, bulkBudget, providerBrainId }  -> also state 'brand_mismatch'
 *                     with detail { mine, theirs }
 */
async function advanceMemberJoin(member = {}, ctx = {}) {
  try {
    return await _advanceSingleFlight(member, ctx);
  } catch (err) {
    // A member on another storage brand refused (or answered with another brand). Not
    // a join fault — no _fail record, no partial progress dropped; memory-sync backs the peer off.
    if (err && err.storageBrandMismatch) return { state: 'brand_mismatch', detail: err.storageBrandMismatch };
    throw err;
  }
}

/**
 * ONE provider per snapshot/recipient, and one in-flight advance per
 * recipient. The provider is the caller's brain-home identity (`ctx.providerBrainId`, else
 * `ctx.localInstanceId`) — deliberately never anything derived from the member URL, so a changed
 * target address cannot switch the provider of a transfer that is already running. Two concurrent
 * callers for the same recipient share the SAME promise (one snapshot, one chunk sequence, one
 * import); a caller naming a DIFFERENT provider while this recipient is in flight or still bound
 * is refused with `join_provider_conflict` and changes nothing.
 */
async function _advanceSingleFlight(member, ctx) {
  const instanceId = _string(member.instanceId);
  const providerBrainId = _providerBrainIdOf(ctx);
  // Without a recipient or a provider identity there is nothing to pin: fall through unchanged (the
  // production caller always supplies both — the hub's own brain id rides on ctx.localInstanceId).
  if (!instanceId || !providerBrainId) return _advanceMemberJoin(member, ctx, _generation, providerBrainId);

  const running = _inflight.get(instanceId);
  if (running) {
    if (running.providerBrainId !== providerBrainId) return _providerConflict(running.providerBrainId, providerBrainId);
    return running.promise;
  }
  const pinned = _providerBindings.get(instanceId) || '';
  if (pinned && pinned !== providerBrainId) return _providerConflict(pinned, providerBrainId);
  if (!pinned) _providerBindings.set(instanceId, providerBrainId);

  const generation = _generation;
  const promise = _advanceMemberJoin(member, ctx, generation, providerBrainId);
  _inflight.set(instanceId, { providerBrainId, promise });
  try {
    return await promise;
  } finally {
    const current = _inflight.get(instanceId);
    if (current && current.promise === promise) _inflight.delete(instanceId);
  }
}

async function _advanceMemberJoin(member, ctx, generation, providerBrainId) {
  const instanceId = _string(member.instanceId);
  const memda = ctx.memda;
  const fetchImpl = ctx.fetchImpl || require('./peer-row-fetch').peerRowFetch; // row-pinned fallback
  const headers = ctx.headers || {};
  const memberUrl = _string(ctx.memberUrl, 1000);
  const localInstanceId = _string(ctx.localInstanceId);
  const chunksPerTick = Math.max(1, Number(ctx.chunksPerTick) || DEFAULT_CHUNKS_PER_TICK);
  const readChunk = typeof ctx.readChunk === 'function' ? ctx.readChunk : _readChunkDefault;
  const nowMs = _nowOf(ctx);
  const storageBrand = resolveStorageBrand(ctx.storageBrand);
  const bulk = (ctx.bulkBudget && typeof ctx.bulkBudget.runBulk === 'function') ? ctx.bulkBudget : sharedBulkBudget;
  const dial = async (pathname, options) => {
    const res = await _memberRequest(fetchImpl, memberUrl, pathname, { ...options, storageBrand });
    if (res.brandMismatch) throw Object.assign(new Error(res.brandMismatch.error), { storageBrandMismatch: res.brandMismatch });
    return res;
  };

  if (!instanceId) return { state: 'join_failed', detail: { error: 'member_instance_required' } };
  if (!memberUrl) return { state: 'join_failed', detail: { error: 'member_has_no_url' } };
  if (!memda || typeof memda.requestJson !== 'function') return { state: 'join_failed', detail: { error: 'memda_client_missing' } };

  let p = _progress.get(instanceId) || null;
  let fresh = false;
  // A failed join is retried from step 1 only after the 1 h backoff.
  if (p && p.phase === 'failed') {
    if (nowMs < p.nextAttemptAt) return { state: 'join_failed', detail: { error: p.error, retryAt: p.nextAttemptAt } };
    // The member refused the previous snapshot — remember to ask for a fresh one.
    fresh = p.freshSnapshot === true;
    _deleteProgress(generation, instanceId);
    p = null;
  }

  // 1. snapshot — once per joinId. 409 clock_seed_pending (the hub's own clock walk is not
  // done) parks the member for the next tick with no partial state. A retry after a refused import
  // carries {fresh:true} so createJoinSnapshot skips the 6 h reuse instead of re-offering the same file.
  if (!p) {
    const snap = await _memdaRequest(memda, SNAPSHOT_PATH, { method: 'POST', body: fresh ? { fresh: true } : {} });
    if (snap.status === 409) return { state: 'seed_pending', detail: { error: 'clock_seed_pending' } };
    if (snap.status === 0 || !snap.json || snap.status < 200 || snap.status >= 300) {
      return { state: 'join_snapshot', detail: { error: snap.error || `snapshot_http_${snap.status}` } };
    }
    const joinId = _string(snap.json.joinId, 200);
    const snapshotPath = _string(snap.json.path, 1000);
    const bytes = Number(snap.json.bytes);
    if (!JOIN_ID_RE.test(joinId) || !snapshotPath || !Number.isFinite(bytes) || bytes < 0) {
      return { state: 'join_snapshot', detail: { error: 'snapshot_bad_reply' } };
    }
    p = {
      joinId,
      snapshot: { path: snapshotPath, bytes, sha256: _string(snap.json.sha256, 64), vector: (snap.json.vector && typeof snap.json.vector === 'object') ? snap.json.vector : {} },
      phase: 'transfer',
      memberPath: '',
      imported: false,
      restarted: false,
      // The provider this recipient's join is pinned to, for the life of the join (and beyond
      // it — a failed or completed join keeps the binding until the explicit reset/migration).
      providerBrainId,
    };
    _setProgress(generation, instanceId, p);
  }

  // 2. transfer — ask the member what it already holds (resume after a hub restart), then send
  // up to `chunksPerTick` missing chunks in index order.
  if (p.phase === 'transfer') {
    const transfer = await dial(`${MEMBER_JOIN_PATHS.transfer}?joinId=${encodeURIComponent(p.joinId)}`, { method: 'GET', headers });
    if (transfer.status === 0) return { state: 'join_transfer', detail: { error: transfer.error || 'member_unreachable' } };
    if (transfer.status < 200 || transfer.status >= 300 || !transfer.json) {
      return { state: 'join_transfer', detail: { error: `transfer_http_${transfer.status}` } };
    }
    const declared = Number(transfer.json.total);
    const total = Number.isInteger(declared) && declared > 0 ? declared : _chunkCount(p.snapshot.bytes);
    if (transfer.json.complete === true && _string(transfer.json.path, 1000)) {
      p.memberPath = _string(transfer.json.path, 1000);
      p.phase = 'import';
    } else {
      const received = new Set((Array.isArray(transfer.json.received) ? transfer.json.received : []).map(Number).filter((n) => Number.isInteger(n) && n >= 0));
      let sent = 0;
      for (let index = 0; index < total && sent < chunksPerTick; index += 1) {
        if (received.has(index)) continue;
        const offset = index * CHUNK_BYTES;
        const length = Math.min(CHUNK_BYTES, p.snapshot.bytes - offset);
        if (length <= 0) continue;
        let data;
        try {
          data = await readChunk(p.snapshot.path, offset, length, ctx);
        } catch (err) {
          return { state: 'join_transfer', detail: { error: `snapshot_read_failed: ${err?.message || String(err)}` } };
        }
        if (!Buffer.isBuffer(data) || data.length !== length) {
          return { state: 'join_transfer', detail: { error: `snapshot_chunk_short_${index}` } };
        }
        const res = await dial(MEMBER_JOIN_PATHS.chunk, {
          method: 'POST',
          headers,
          // The one bulk leg this side originates. The recipient is the member id, the domain
          // is the fixed 'snapshot' bulk domain, and the charge is the encoded JSON body actually
          // written (base64 included) — an indivisible 4 MiB chunk is > the 1 MiB budget and runs
          // alone rather than being refused or clamped.
          bulk: { budget: bulk, peerId: instanceId, domain: JOIN_BULK_DOMAIN },
          body: {
            joinId: p.joinId,
            index,
            total,
            chunkBytes: length,
            fileBytes: p.snapshot.bytes,
            fileSha256: p.snapshot.sha256,
            dataBase64: data.toString('base64'),
          },
        });
        sent += 1;
        if (res.status === 507 || (res.json && res.json.error === 'insufficient_storage')) {
          return _fail(generation, instanceId, nowMs, 'insufficient_storage', { providerBrainId });
        }
        if (res.status === 422 || (res.json && res.json.error === 'sha256_mismatch')) {
          // The member deleted its .part + sidecar; restart the transfer from 0 exactly once.
          if (!p.restarted) {
            p.restarted = true;
            p.memberPath = '';
            return { state: 'join_transfer', detail: { error: 'sha256_mismatch', restarted: true } };
          }
          return _fail(generation, instanceId, nowMs, 'sha256_mismatch', { providerBrainId });
        }
        if (res.status === 0) return { state: 'join_transfer', detail: { error: res.error || 'member_unreachable' } };
        if (res.status < 200 || res.status >= 300 || !res.json) {
          return { state: 'join_transfer', detail: { error: `chunk_http_${res.status}` } };
        }
        if (res.json.complete === true && _string(res.json.path, 1000)) {
          p.memberPath = _string(res.json.path, 1000);
          p.phase = 'import';
          break;
        }
      }
      if (p.phase !== 'import') return { state: 'join_transfer', detail: { sent, total } };
    }
  }

  // 3. import + 4. poll — the member hands the file to its own brain owner; this side only
  // drives and observes. The import POST is issued at most once per joinId.
  if (p.phase === 'import') {
    if (!p.imported) {
      if (!p.memberPath) {
        const again = await dial(`${MEMBER_JOIN_PATHS.transfer}?joinId=${encodeURIComponent(p.joinId)}`, { method: 'GET', headers });
        const path = _string(again.json && again.json.path, 1000);
        if (again.status >= 200 && again.status < 300 && again.json && again.json.complete === true && path) {
          p.memberPath = path;
        } else {
          p.phase = 'transfer';
          return { state: 'join_transfer', detail: { error: 'member_path_missing' } };
        }
      }
      const posted = await dial(MEMBER_JOIN_PATHS.import, {
        method: 'POST',
        headers,
        body: { joinId: p.joinId, path: p.memberPath, sha256: p.snapshot.sha256, homeInstanceId: localInstanceId },
      });
      if (posted.status === 0) return { state: 'join_import', detail: { error: posted.error || 'member_unreachable' } };
      // 409 join_in_progress: a previous tick's import is already running — poll it, never re-post.
      if (posted.status === 409) p.imported = true;
      // A 4xx import reply is terminal for THIS attempt — fail with the status + the member's own
      // error code instead of re-POSTing the same refused import on every round with no backoff.
      else if (posted.status >= 400 && posted.status < 500) {
        return _fail(generation, instanceId, nowMs, `import_http_${posted.status}:${_string(posted.json && posted.json.error, 160)}`, { providerBrainId });
      // 5xx / odd replies stay non-terminal — a member restart or a transient fault is retried next tick.
      } else if (posted.status < 200 || posted.status >= 300 || !posted.json) {
        return { state: 'join_import', detail: { error: `import_http_${posted.status}` } };
      // A 2xx whose state is 'failed' means the member cannot resume THIS snapshot — ask for a
      // fresh one on the retry instead of polling a file it has already refused.
      } else if (_string(posted.json.state, 40) === 'failed') {
        return _fail(generation, instanceId, nowMs, 'member_join_not_resumable', { freshSnapshot: true, providerBrainId });
      } else p.imported = true;
    }
    const status = await dial(MEMBER_JOIN_PATHS.status, { method: 'GET', headers });
    if (status.status === 0) return { state: 'join_import', detail: { error: status.error || 'member_unreachable' } };
    if (status.status < 200 || status.status >= 300 || !status.json) {
      return { state: 'join_import', detail: { error: `status_http_${status.status}` } };
    }
    const memberState = _string(status.json.state, 40);
    if (memberState === 'done') {
      _deleteProgress(generation, instanceId);
      return {
        state: 'join_done',
        detail: {
          joinId: p.joinId,
          memberPath: p.memberPath,
          imported: Number(status.json.imported) || 0,
          rekeyed: Number(status.json.rekeyed) || 0,
          vector: p.snapshot.vector,
        },
      };
    }
    if (memberState === 'failed') return _fail(generation, instanceId, nowMs, _string(status.json.error, 200) || 'join_import_failed', { providerBrainId });
    return { state: 'join_import', detail: { joinId: p.joinId, memberState: memberState || 'none' } };
  }

  return { state: 'join_failed', detail: { error: 'join_phase_unknown' } };
}

/**
 * Test seam: forget every member's join progress, provider binding and in-flight advance (module
 * state survives a process). The generation bump is what makes the reset SAFE: a promise from an
 * advance that started before the reset can no longer write progress afterwards.
 */
function _resetMemberJoinStateForTests() {
  _generation += 1;
  _progress.clear();
  _inflight.clear();
  _providerBindings.clear();
}

/** Observability/test seam: the raw per-member progress record (never mutated by callers). */
function memberJoinProgress(instanceId) {
  const p = _progress.get(_string(instanceId));
  return p ? { ...p } : null;
}

/**
 * Global join-in-flight signal (runbook `join_in_flight`): is ANY member join running on THIS
 * node right now? The per-recipient reader above answers "how far has this member got"; this one
 * answers the node-global question the brand window's precondition needs. Pure read: no new state,
 * no timer, no counter, no mutation, and it is safe at any time (module load, mid-join, or after
 * `_resetMemberJoinStateForTests`) — it cannot throw.
 *
 * PREDICATE: `_inflight.size > 0` — the single field it reads is `_inflight` (:59),
 * `instanceId -> { providerBrainId, promise }`: a member join is "running" exactly while an
 * `advanceMemberJoin` call for some recipient is still executing. `_advanceSingleFlight` populates
 * that entry (:249) before its promise is observable by the caller, and removes it in its own
 * `finally` (:252-255), so the signal's lifetime IS the advance's lifetime — it turns false the
 * moment the advance settles, in every state the advance can return.
 *
 * Deliberately NOT counted: a `_progress` entry (:56) whose phase is non-terminal ('transfer' /
 * 'import'). That phase records where the join PROTOCOL stands, not whether anything is executing —
 * memory-sync drives one advance per tick, so a multi-tick transfer parks there between ticks with
 * nothing running, and nothing clears a parked entry except a completed join, a terminal failure or
 * the test reset. Counting it would report `true` for a parked join whose driver has gone away
 * (member dropped from configuration, sync disabled) — i.e. `true` for the rest of the process's
 * life, the exact "true forever" failure this reader must not have.
 *
 * `_generation` (:65): `_resetMemberJoinStateForTests` (:461-466) clears `_inflight`, so a reset
 * mid-advance makes this false immediately (and it stays false). A late promise from a pre-reset
 * advance cannot resurrect it: `_advanceSingleFlight` only ever DELETES the entry it stored, and only
 * while that entry is still the current one (:253-254) — it never adds one back — and the progress
 * writers are generation-fenced too (`_setProgress`/`_deleteProgress`, :167-175).
 *
 * @returns {boolean} true iff at least one member join is executing on this node.
 */
function anyJoinInFlight() {
  return _inflight.size > 0;
}

module.exports = {
  advanceMemberJoin,
  memberJoinProgress,
  anyJoinInFlight,
  _resetMemberJoinStateForTests,
  CHUNK_BYTES,
  MEMBER_JOIN_PATHS,
  SNAPSHOT_PATH,
  FAILED_RETRY_MS,
  JOIN_ID_RE,
  JOIN_BULK_DOMAIN,
  MAX_PROVIDER_BRAIN_ID_LENGTH,
};
