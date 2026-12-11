'use strict';

// Per-file backoff for the transcript-store auto-import: a low-priority background importer
// must not spend every tick's worker time (and write-lock claims) re-slicing a file whose
// content yields nothing renderable. A large rollout can produce a long run of
// consecutive ingest slices logging inserted=0 (dedup/non-message lines) while interactive
// reads/writes queue behind the lock. Slices that yield no inserted rows on real bytes read
// earn an exponentially growing cooldown (the backlog still drains, just at low priority);
// any productive slice, reaching EOF, or observing a changed file generation
// resets the file to full speed.
//
// A slice that only accumulates the front of a huge JSONL line is not zero-yield
// backlog. It advanced the byte cursor toward the next complete record, so it must
// keep draining at normal priority instead of being pushed into cooldown.
//
// Pure + clock-injected so it is unit-testable in isolation (same pattern as
// lib/heavy-worker-fallback.js). State is per-process (the importer runs on one process —
// the db-owner worker, or main only when the worker is disabled).

const DEFAULT_BASE_MS = 15 * 1000;
const DEFAULT_MAX_MS = 10 * 60 * 1000;
const MAX_TRACKED_FILES = 500;

function createIngestCooldown({ baseMs, maxMs, now } = {}) {
  const base = Number.isFinite(Number(baseMs)) && Number(baseMs) > 0 ? Number(baseMs) : DEFAULT_BASE_MS;
  const cap = Math.max(base, Number.isFinite(Number(maxMs)) && Number(maxMs) > 0 ? Number(maxMs) : DEFAULT_MAX_MS);
  const clock = typeof now === 'function' ? now : Date.now;
  const files = new Map(); // filePath -> { strikes, until, sourceVersion }

  function _sourceVersion(value) {
    if (value == null || value === '') return '';
    if (typeof value !== 'object') return String(value);
    const size = Number(value.size);
    const mtime = value.mtimeMs ?? value.mtime ?? value.modifiedAt ?? '';
    const dev = value.dev ?? '';
    const ino = value.ino ?? '';
    return `${Number.isFinite(size) ? size : ''}:${String(mtime)}:${String(dev)}:${String(ino)}`;
  }

  function _prune() {
    if (files.size <= MAX_TRACKED_FILES) return;
    const t = clock();
    for (const [key, rec] of files) {
      if (rec.until <= t) files.delete(key);
      if (files.size <= MAX_TRACKED_FILES) break;
    }
    // Still over cap (all entries in active cooldown): drop oldest insertions.
    while (files.size > MAX_TRACKED_FILES) {
      files.delete(files.keys().next().value);
    }
  }

  function _strike(filePath, sourceVersion) {
    const rec = files.get(filePath) || { strikes: 0, until: 0, sourceVersion: '' };
    rec.strikes += 1;
    const cooldownMs = Math.min(cap, base * Math.pow(2, rec.strikes - 1));
    rec.until = clock() + cooldownMs;
    rec.sourceVersion = _sourceVersion(sourceVersion);
    files.set(filePath, rec);
    _prune();
    return { cooling: true, strikes: rec.strikes, cooldownMs };
  }

  return {
    // True while the observed file generation is cooling down. New bytes, a
    // rewrite, or inode replacement clears the stale strike immediately.
    shouldSkip(filePath, sourceVersion) {
      const rec = files.get(filePath);
      const currentVersion = _sourceVersion(sourceVersion);
      if (rec && currentVersion && rec.sourceVersion && currentVersion !== rec.sourceVersion) {
        files.delete(filePath);
        return false;
      }
      return !!(rec && rec.until > clock());
    },

    // Feed every ingest result. Zero-yield (bytes consumed, nothing inserted) → strike +
    // exponential cooldown; productive or fully-caught-up → reset. Returns the cooldown
    // decision so the caller can log the transition.
    recordResult(filePath, result, sourceVersion) {
      const inserted = Number(result?.inserted || 0);
      const bytesRead = Number(result?.bytesRead || 0);
      const partialLine = String(result?.partialLine || '');
      if (inserted > 0 || bytesRead <= 0 || partialLine) {
        files.delete(filePath);
        return { cooling: false, strikes: 0, cooldownMs: 0 };
      }
      return _strike(filePath, sourceVersion);
    },

    // An ingest attempt that THROWS never reaches recordResult (no result
    // object exists), so a broken/unsupported file would be retried every tick at
    // full priority forever. Feed the same strike+backoff ladder on throw so
    // backoff applies to failing files, not just zero-yield ones.
    recordFailure(filePath, sourceVersion) {
      return _strike(filePath, sourceVersion);
    },

    size() { return files.size; },
  };
}

module.exports = { createIngestCooldown, DEFAULT_BASE_MS, DEFAULT_MAX_MS };
