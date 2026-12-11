'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const transcriptSource = require('./transcript-source');
const sessionHistory = require('./session-history');
const codexPaths = require('./codex-paths');
const { homeDir } = require('@memda/shared/platform/fs-path.js');

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const MAX_BYTES = 64 * 1024 * 1024;
const MAX_RECORDS = 200_000;
const MAX_DEPTH = 8;
const CHUNK = 64 * 1024;
// Pinned Codex 0.162.1 writes world_state records far larger than 1 MiB — the measured
// maximum is a few MB over a thousand rollouts — so a per-line bound of 1 MiB refused every
// rollout before the scanner ran. 8 MiB is well above that maximum; the prefix as a whole is
// bounded separately by MAX_BYTES (64 MiB), so this is a sanity limit, not the memory bound.
const MAX_LINE = 8 * 1024 * 1024;

// Resolve Codex's native history_base pointer by its rollout UUID. The pointer is a
// protocol identifier, never a path supplied by a client or journal.
function readNativeHistoryPrefix(filePath, { expectedThreadId, maxBytes = MAX_BYTES, signal, assertLive,
  storageRoots } = {}) {
  const roots = resolveRoots(storageRoots);
  if (!roots.length) return fail('native_history_storage_root_unavailable');
  const budget = { bytes: 0, records: 0 };
  const lineage = new Set();
  const visited = new Set();
  const read = (candidate, limit, depth) => {
    if (depth > MAX_DEPTH) return fail('native_history_lineage_too_deep');
    if (signal?.aborted) return fail('transition_cancelled');
    assertLive?.();
    let canonical;
    try { canonical = requireCanonical(candidate, roots); } catch { return fail('native_history_lineage_unavailable'); }
    if (visited.has(canonical)) return fail('native_history_lineage_cycle');
    visited.add(canonical);
    const stat = transcriptSource.statTranscriptSync(canonical);
    if (!stat.exists || stat.size <= 0) return fail('native_history_prefix_incomplete');
    const end = limit?.byteOffset ?? stat.size;
    if (!Number.isSafeInteger(end) || end <= 0 || end > stat.size) return fail('native_history_prefix_offset_invalid');
    if (budget.bytes + end > maxBytes) return fail('native_history_prefix_incomplete');
    const chunks = [];
    const hash = crypto.createHash('sha256');
    for (let offset = 0; offset < end; offset += CHUNK) {
      if (signal?.aborted) return fail('transition_cancelled');
      assertLive?.();
      const chunk = transcriptSource.readTranscriptRangeSync(canonical, offset, Math.min(end, offset + CHUNK), { maxBytes });
      chunks.push(chunk); hash.update(chunk); budget.bytes += chunk.length;
    }
    const bytes = Buffer.concat(chunks);
    if (bytes.length !== end || bytes[end - 1] !== 0x0a) return fail('native_history_prefix_boundary_invalid');
    const after = transcriptSource.statTranscriptSync(canonical);
    if (!after.exists || after.size < end || (!limit && after.size !== end)) return fail('native_history_prefix_changed');
    // Appends to an ancestor after the pointer are allowed. Re-read exactly the immutable
    // prefix to ensure it did not change while scanning, without binding its generation to
    // the mutable suffix or whole-file mtime.
    const checkHash = crypto.createHash('sha256');
    for (let offset = 0; offset < end; offset += CHUNK) {
      const chunk = transcriptSource.readTranscriptRangeSync(canonical, offset, Math.min(end, offset + CHUNK), { maxBytes });
      checkHash.update(chunk);
    }
    const digest = hash.digest('hex');
    if (checkHash.digest('hex') !== digest) return fail('native_history_prefix_changed');
    let text;
    try { text = new TextDecoder('utf-8', { fatal: true }).decode(bytes); }
    catch { return fail('native_history_prefix_utf8_invalid'); }
    const lines = text.split('\n'); lines.pop();
    const ownRecords = [];
    for (const line of lines) {
      if (!line || Buffer.byteLength(line, 'utf8') > MAX_LINE) return fail('native_history_prefix_record_invalid');
      let record;
      try { record = JSON.parse(line); } catch { return fail('native_history_prefix_record_invalid'); }
      if (!record || typeof record !== 'object' || Array.isArray(record)
          || (record.ordinal !== undefined && record.ordinal !== null
            && (!Number.isSafeInteger(record.ordinal) || record.ordinal < 0))) return fail('native_history_prefix_ordinal_invalid');
      ownRecords.push(record); budget.records += 1;
      if (budget.records > MAX_RECORDS) return fail('native_history_prefix_incomplete');
    }
    const hasOrdinal = ownRecords.map((record) => record.ordinal !== undefined && record.ordinal !== null);
    if (hasOrdinal.some(Boolean) && !hasOrdinal.every(Boolean)) return fail('native_history_prefix_ordinal_invalid');
    const ordinalsPresent = hasOrdinal.every(Boolean);
    if (limit && !ordinalsPresent) return fail('native_history_prefix_ordinal_invalid');
    if (ordinalsPresent) {
      for (let index = 1; index < ownRecords.length; index += 1) {
        if (ownRecords[index].ordinal !== ownRecords[index - 1].ordinal + 1) return fail('native_history_prefix_ordinal_invalid');
      }
      if (limit && (ownRecords.some((record) => record.ordinal >= limit.ordinalExclusive)
          || !ownRecords.length || ownRecords.at(-1).ordinal + 1 !== limit.ordinalExclusive)) {
        return fail('native_history_prefix_ordinal_invalid');
      }
    }
    const meta = ownRecords.find((record) => record.type === 'session_meta')?.payload;
    const logicalId = meta?.id;
    const rolloutId = sessionHistory.codexRolloutIdFromPath(canonical);
    if (!UUID.test(String(logicalId || '')) || !UUID.test(String(rolloutId || ''))) return fail('native_history_identity_invalid');
    lineage.add(logicalId.toLowerCase()); lineage.add(rolloutId.toLowerCase());
    if (depth === 0 && expectedThreadId && logicalId.toLowerCase() !== expectedThreadId.toLowerCase()) {
      return fail('native_history_identity_invalid');
    }
    const first = ownRecords[0];
    if (first?.type !== 'session_meta' || !first.payload || typeof first.payload !== 'object') {
      return fail('native_history_identity_invalid');
    }
    const logicalForkParent = first.payload.forked_from_id;
    if (logicalForkParent !== undefined && !UUID.test(String(logicalForkParent || ''))) {
      return fail('native_history_identity_invalid');
    }
    if (logicalForkParent && (!Number.isSafeInteger(first.payload.forked_from_ordinal_exclusive)
        || first.payload.forked_from_ordinal_exclusive < 0)) return fail('native_history_identity_invalid');
    if (logicalForkParent) lineage.add(logicalForkParent.toLowerCase());
    const historyBase = first.payload.history_base;
    let inherited = [];
    let ancestryDigests = [];
    if (historyBase !== undefined) {
      const allowed = ['thread_id', 'end_ordinal_exclusive', 'end_byte_offset'];
      if (!historyBase || typeof historyBase !== 'object' || Array.isArray(historyBase)
          || Object.keys(historyBase).some((key) => !allowed.includes(key))
          || !UUID.test(String(historyBase.thread_id || ''))
          || !Number.isSafeInteger(historyBase.end_ordinal_exclusive) || historyBase.end_ordinal_exclusive <= 0
          || !Number.isSafeInteger(historyBase.end_byte_offset) || historyBase.end_byte_offset <= 0
          || !logicalForkParent) {
        return fail('native_history_base_schema_unknown');
      }
      let parentPaths;
      try { parentPaths = findCanonicalRolloutsByFilenameId(historyBase.thread_id, roots); }
      catch { return fail('native_history_base_unavailable'); }
      if (parentPaths.length !== 1) return fail(parentPaths.length ? 'native_history_base_ambiguous' : 'native_history_base_unavailable');
      const parent = read(parentPaths[0], { byteOffset: historyBase.end_byte_offset,
        ordinalExclusive: historyBase.end_ordinal_exclusive }, depth + 1);
      if (!parent.ok) return parent;
      inherited = parent.records;
      ancestryDigests = parent.ancestryDigests;
      for (const id of parent.lineageIds) lineage.add(id);
    }
    return { ok: true, records: [...inherited, ...ownRecords], lineageIds: [...lineage],
      ancestryDigests: [...ancestryDigests, { rolloutId: rolloutId.toLowerCase(), ordinalExclusive: ordinalsPresent ? ownRecords.at(-1)?.ordinal + 1 : null,
        byteOffset: end, digest }], contentDigest: ancestryDigests.length === 0 ? digest : digestLineage([...ancestryDigests,
          { rolloutId: rolloutId.toLowerCase(), ordinalExclusive: ordinalsPresent ? ownRecords.at(-1)?.ordinal + 1 : null, byteOffset: end, digest }]),
      logicalThreadId: logicalId.toLowerCase(), rolloutId: rolloutId.toLowerCase(),
      forkedFromId: first.payload.forked_from_id || null };
  };
  const result = read(filePath, null, 0);
  return result.ok ? result : { ok: false, reason: result.reason };
}

function requireCanonical(filePath, roots) {
  const info = transcriptSource.statTranscriptSync(filePath);
  if (!info.exists) throw new Error('missing');
  const canonical = fs.realpathSync.native(filePath);
  if (!inCodexRoot(canonical, roots)) throw new Error('outside');
  return canonical;
}

function resolveRoots(storageRoots) {
  const explicitReceiptRoots = Array.isArray(storageRoots);
  const candidates = explicitReceiptRoots ? storageRoots : codexPaths.codexSessionSearchRoots(homeDir());
  const roots = [];
  for (const candidate of candidates) {
    if (typeof candidate !== 'string' || !path.isAbsolute(candidate)) continue;
    const resolved = codexPaths.resolveCodexSessionsRoot({ configuredPath: candidate });
    if (resolved.validationStatus !== 'validated' || !resolved.canonicalPath) continue;
    if (explicitReceiptRoots && resolved.canonicalPath !== candidate) continue;
    roots.push(resolved.canonicalPath);
  }
  return [...new Set(roots)];
}

function findCanonicalRolloutsByFilenameId(threadId, storageRoots) {
  const wanted = String(threadId || '').toLowerCase();
  if (!UUID.test(wanted)) return [];
  const roots = resolveRoots(storageRoots);
  if (!roots.length) return [];
  const found = new Set();
  let visitedEntries = 0;
  for (const root of roots) {
    const stack = [{ dir: root, depth: 0 }];
    while (stack.length) {
      const { dir, depth } = stack.pop();
      if (depth > 32) throw Object.assign(new Error('native history directory depth exceeded'), { code: 'native_history_lineage_unavailable' });
      let entries;
      try { entries = fs.readdirSync(dir, { withFileTypes: true }); }
      catch (error) {
        throw Object.assign(new Error('native history directory could not be enumerated'), {
          code: error?.code === 'ENOENT' ? 'native_history_lineage_changed' : 'native_history_lineage_unavailable',
        });
      }
      visitedEntries += entries.length;
      if (visitedEntries > 250_000) throw Object.assign(new Error('native history directory scan bound exceeded'), { code: 'native_history_lineage_unavailable' });
      for (const entry of entries) {
        const candidate = path.join(dir, entry.name);
        if (entry.isDirectory()) { stack.push({ dir: candidate, depth: depth + 1 }); continue; }
        if (!entry.isFile() || sessionHistory.codexRolloutIdFromPath(candidate).toLowerCase() !== wanted) continue;
        // Codex rust-v0.163.0 rollout/src/compression.rs should_skip_compressed_sibling: one rollout is
        // one physical file, and a `.jsonl.zst` is hidden while its plain `.jsonl` exists (Codex
        // compresses an idle thread, then appends to a re-materialized plain file beside the stale copy).
        if (candidate.endsWith('.jsonl.zst') && transcriptSource.statTranscriptSync(candidate.slice(0, -'.zst'.length)).exists) continue;
        const info = transcriptSource.statTranscriptSync(candidate);
        if (!info.exists) throw Object.assign(new Error('native history candidate changed during lookup'), { code: 'native_history_lineage_changed' });
        let canonical;
        try { canonical = fs.realpathSync.native(candidate); }
        catch (error) {
          if (error?.code === 'ENOENT') continue;
          throw Object.assign(new Error('native history candidate could not be canonicalized'), { code: 'native_history_lineage_unavailable' });
        }
        if (inCodexRoot(canonical, roots)) found.add(canonical);
      }
    }
  }
  return [...found].sort();
}

function inCodexRoot(filePath, storageRoots) {
  return resolveRoots(storageRoots).some((root) => {
    const validated = codexPaths.resolveCodexSessionsRoot({ configuredPath: root });
    if (validated.validationStatus !== 'validated' || !validated.canonicalPath) return false;
    const relative = path.relative(validated.canonicalPath, filePath);
    return relative && !path.isAbsolute(relative) && relative !== '..' && !relative.startsWith(`..${path.sep}`);
  });
}

function fail(reason) { return { ok: false, reason }; }
function digestLineage(entries) { return crypto.createHash('sha256').update(JSON.stringify(entries)).digest('hex'); }

module.exports = { readNativeHistoryPrefix, findCanonicalRolloutsByFilenameId };
