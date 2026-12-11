'use strict';

const { SourceIngestContext, collectIngestRecords } = require('../sources/base');
const { PRIVACY_CLASS_ORDER, RECORD_TYPES, privacyClassAllows } = require('../sources/record-types');
const sourceRegistry = require('../sources/registry');
const { ensureBuiltinSourceAdapters } = require('../sources/builtin');
const { indexMemory } = require('./source-indexer');
const { brainWrite } = require('../loops/brain-write');

const CODING_SESSION_ADAPTERS = new Set([
  'claude-code-jsonl',
  'codex-jsonl',
  'gemini-jsonl',
  'opencode-jsonl',
  'memda-jsonl',
]);

// CTM is the only code that parses coding transcripts, so these
// adapters no longer ingest through Memda (their parsers stay in sources/ for read-only callers).
function isRetiredCodingAdapter(adapterId) {
  return CODING_SESSION_ADAPTERS.has(adapterId);
}

function assertNotRetiredCodingAdapter(adapterId) {
  if (!isRetiredCodingAdapter(adapterId)) return;
  throw Object.assign(
    new Error('coding transcripts reach the brain through the CTM change feed'),
    { code: 'CODING_SESSION_INGEST_RETIRED' },
  );
}

// SessionIngestService is constructor-injected (tests pass a
// fake `{ brain: fakeBrain }`) — brainWrite() always resolves the REAL brain
// singleton (loops/brain-write.js hardcodes `require('../brain')`), so route
// through it only when `this.brain` IS that real singleton (always true in
// production, where the caller either omits `brain` — defaulting here to the
// same require — or explicitly threads the real module through).
const _realBrain = require('../brain');
function _write(brain, method, ...args) {
  return brain === _realBrain ? brainWrite(method, ...args) : brain[method](...args);
}

function createSessionIngestService({ brain = null, registry = sourceRegistry } = {}) {
  return new SessionIngestService({ brain, registry });
}

class SessionIngestService {
  constructor({ brain = null, registry = sourceRegistry } = {}) {
    this.brain = brain || require('../brain');
    this.registry = registry;
    ensureBuiltinSourceAdapters();
  }

  async ingestSource(sourceRef, { privacyFloor = null, dryRun = false } = {}) {
    assertNotRetiredCodingAdapter(sourceRef.adapterId);
    const adapter = this.registry.instantiate(sourceRef.adapterId);
    if (!adapter) throw new Error(`Unknown source adapter: ${sourceRef.adapterId}`);

    const context = new SourceIngestContext();
    const { records, diagnostics, source } = await collectIngestRecords(adapter, sourceRef, { context });
    const result = {
      adapterId: adapter.schema.adapterId,
      sourceId: source.sourceId,
      records: records.length,
      memoryRecords: 0,
      inserted: 0,
      corrected: 0,
      indexed: 0,
      skipped: 0,
      rejected: 0,
      diagnostics,
      dryRun,
    };

    for (const record of records) {
      if (record.type !== RECORD_TYPES.MEMORY_RECORD) continue;
      result.memoryRecords += 1;
      if (!privacyClassAllows({ recordClass: record.privacyClass, floor: privacyFloor })) {
        result.rejected += 1;
        result.diagnostics.push({
          level: 'warn',
          message: `Rejected ${record.itemId} above privacy floor ${privacyFloor}`,
          sourceId: record.sourceId,
          itemId: record.itemId,
        });
        continue;
      }
      if (dryRun) continue;
      const memory = toBrainMemory(record, adapter.schema.adapterId);
      const downgrade = this._privacyDowngrade(memory, record);
      if (downgrade) {
        result.rejected += 1;
        result.diagnostics.push({
          level: 'warn',
          message: downgrade,
          sourceId: record.sourceId,
          itemId: record.itemId,
        });
        continue;
      }
      const inserted = await _write(this.brain, 'insertMemory', memory);
      if (inserted) {
        result.inserted += 1;
        try {
          indexMemory({ ...memory, id: inserted.id }, { brain: this.brain });
          result.indexed += 1;
        } catch (err) {
          result.diagnostics.push({
            level: 'warn',
            message: `Indexing failed for ${record.itemId}: ${err.message}`,
            sourceId: record.sourceId,
            itemId: record.itemId,
          });
        }
      } else {
        result.skipped += 1;
      }
    }

    this._auditSourceIngest(result);
    return result;
  }

  _privacyDowngrade(memory, record) {
    if (!this.brain || typeof this.brain.getDb !== 'function') return null;
    try {
      const existing = this.brain.getDb().prepare(
        'SELECT metadata FROM memories WHERE source = ? AND source_id = ?'
      ).get(memory.source, memory.source_id);
      if (!existing) return null;
      const metadata = JSON.parse(existing.metadata || '{}');
      const previous = metadata.privacyClass || '';
      const next = record.privacyClass || '';
      if (!previous || !next) return null;
      const previousRank = PRIVACY_CLASS_ORDER.indexOf(previous);
      const nextRank = PRIVACY_CLASS_ORDER.indexOf(next);
      if (previousRank >= 0 && nextRank >= 0 && nextRank < previousRank) {
        return `Rejected privacy downgrade for ${memory.source_id}: ${previous} -> ${next}`;
      }
    } catch (error) {
      // REPORT: the prior-privacy lookup (missing `memories` table on an
      // unmigrated brain, or unparseable metadata JSON) failed, so this guard
      // could not run for this record. Returning null below lets the write
      // proceed as before, but a silently un-run privacy check must be visible.
      console.warn(`[session-ingest] privacy-downgrade check unavailable for ${memory.source_id}: ${error?.message || error}`);
    }
    return null;
  }

  _auditSourceIngest(result) {
    if (!this.brain || typeof this.brain.logWrite !== 'function' || result.dryRun) return;
    try {
      this.brain.logWrite('source_ingest', 'memories', {
        id: result.sourceId,
        source: result.adapterId,
        subject: `inserted:${result.inserted};indexed:${result.indexed};rejected:${result.rejected}`,
      });
    } catch (error) {
      // REPORT: logWrite appends the ingest audit row; a failure (DB busy or
      // closed under us) loses that audit entry while the ingest itself has
      // already committed and its result is returned to the caller unchanged.
      console.warn(`[session-ingest] audit log-write failed for ${result.sourceId}: ${error?.message || error}`);
    }
  }
}

function toBrainMemory(record, adapterId) {
  const metadata = {
    ...(record.metadata || {}),
    adapterId,
    sourceId: record.sourceId,
    sourceFile: record.sourceFile,
    itemId: record.itemId,
    role: record.role || '',
    transforms: record.transforms || [],
    ingestMode: record.ingestMode || '',
    privacyClass: record.privacyClass || '',
  };
  return {
    source: adapterId,
    source_id: `${record.sourceId}:${record.itemId}`,
    source_channel: metadata.cwd || metadata.sessionId || '',
    memory_type: record.memoryType,
    direction: directionForRole(record.role),
    participants: metadata.participants || '',
    subject: metadata.gitBranch || metadata.cwd || record.sourceId,
    content: record.content,
    content_raw: record.contentRaw || record.content,
    metadata: JSON.stringify(metadata),
    importance: 0.55,
    timestamp: record.timestamp,
  };
}

function directionForRole(role) {
  if (role === 'user') return 'outbound';
  if (role === 'assistant' || role === 'tool') return 'observed';
  if (role === 'exchange') return 'exchange';
  return 'observed';
}

module.exports = {
  SessionIngestService,
  assertNotRetiredCodingAdapter,
  isRetiredCodingAdapter,
  createSessionIngestService,
  toBrainMemory,
};
