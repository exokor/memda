'use strict';

// Shared poll/reconcile mechanics for adapters that mirror a set of Markdown files into memories.
// A subclass supplies scan() -> [{ source_id, memory, content_sha }]: the full desired state.
// poll() emits files whose source_id has no recorded sha (new); reconcile() rewrites files whose sha
// changed (updateContent) and tombstones recorded files that disappeared. insertMemoryBatch dedupes
// on (source, source_id) and never updates, so edits MUST go through reconcile.

const AdapterBase = require('./adapter-base');

// The deterministic native import gets a VERSIONED, BOUNDED derivation
// upgrade. Files whose content hash already matches the recorded one are re-derived at most
// MAX_UPGRADE_PER_PASS per pass through the existing updateContent callback, in a stable source-id
// order, resumable from the last completed id after an interruption. The cursor stays backward
// compatible: a cursor written before the marker existed recorded `shas` and no version, so it is
// version 1 and simply owes the upgrade once. A brand new adapter (or a first-ever empty checkpoint)
// has no legacy state to upgrade, so it starts at the current version.
//
// 3 = the stored body bound rose to
// RAW_MAX (brain/agent-memory-native.js BODY_MAX = RAW_MAX), so unchanged files are re-offered
// once and rows cut by the old bound heal as successors (adapters/memory-file-knowledge.js
// _staleStoredBound). Bump this whenever a derivation change must reach rows already derived.
const KNOWLEDGE_POLICY_VERSION = 3;
const MAX_UPGRADE_PER_PASS = 64;

// At most this many distinct errno names are broken out in cursorState(); the rest are summed under
// 'OTHER' so one pathological root cannot bloat every checkpoint row.
const MAX_UNREADABLE_CODES = 8;

// A stable, path-free name for the reason a memory file could not be read. Prefer the
// POSIX/syscall code (`EACCES`, `EIO`, ...); fall back to the numeric errno (`ERRNO_11` for the observed
// cloud-placeholder failure); otherwise 'UNKNOWN'. NEVER error.message — it can carry a path.
function errnoName(error) {
  if (error && typeof error.code === 'string' && error.code) return error.code;
  if (error && typeof error.errno === 'number' && Number.isFinite(error.errno)) return `ERRNO_${Math.abs(error.errno)}`;
  return 'UNKNOWN';
}

class MemoryFileAdapter extends AdapterBase {
  constructor(name) {
    super(name);
    this._shas = {};
    this._current = [];
    this._fresh = new Set();
    this._policyVersion = KNOWLEDGE_POLICY_VERSION;
    this._upgradeAfter = '';
    // Source ids skipped THIS pass because their file could not be read, mapped to the
    // errno name. Cleared at the top of every poll(); read by reconcile() so a skipped file is never
    // mistaken for a deletion, and summarised by cursorState() for the checkpoint.
    this._unreadable = new Map();
  }

  // Record that `sourceId` could not be read this pass (counted; never a deletion).
  _noteUnreadable(sourceId, error) {
    this._unreadable.set(sourceId, errnoName(error));
  }

  _resetUnreadable() {
    this._unreadable = new Map();
  }

  // Reconciliation reads this before tombstoning: a recorded id whose file was skipped this pass
  // keeps its row. A recorded id genuinely absent from disk is still tombstoned.
  isUnreadable(sourceId) {
    return this._unreadable.has(sourceId);
  }

  // { unreadable_total, unreadable_by_code } — the shape merged into loop_checkpoints metadata by
  // loops/ingest.js. At most MAX_UNREADABLE_CODES codes are broken out; the remainder sum under 'OTHER'.
  _unreadableState() {
    const counts = new Map();
    for (const code of this._unreadable.values()) counts.set(code, (counts.get(code) || 0) + 1);
    const ordered = [...counts.entries()].sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
    const unreadable_by_code = {};
    let other = 0;
    ordered.forEach(([code, n], index) => {
      if (index < MAX_UNREADABLE_CODES) unreadable_by_code[code] = n;
      else other += n;
    });
    if (other) unreadable_by_code.OTHER = other;
    return { unreadable_total: this._unreadable.size, unreadable_by_code };
  }

  loadCursor(view) {
    const shas = view && view.shas;
    this._shas = shas && typeof shas === 'object' && !Array.isArray(shas) ? { ...shas } : {};
    const version = view && Number(view.knowledge_policy_version);
    if (Number.isFinite(version) && version >= 1) {
      this._policyVersion = Math.floor(version);
    } else {
      // No version marker: a cursor that had already recorded source revisions predates the upgrade
      // and owes it once; a cursor with nothing recorded is a brand new import and owes nothing.
      this._policyVersion = Object.keys(this._shas).length ? 1 : KNOWLEDGE_POLICY_VERSION;
    }
    this._upgradeAfter = view && typeof view.knowledge_upgrade_after === 'string' ? view.knowledge_upgrade_after : '';
  }

  cursorState() {
    return {
      shas: { ...this._shas },
      knowledge_policy_version: this._policyVersion,
      knowledge_upgrade_after: this._upgradeAfter,
      ...this._unreadableState(),
    };
  }

  // A subclass keeps a memory whose source entry aged out of the scan window (journal entries).
  shouldTombstone() { return true; }

  // Optional subclass hook (shared agent memory): may a previously recorded `sourceId` that the latest
  // scan did not return be treated as a real deletion? `undefined` — the default, and every adapter that
  // does not override it — keeps the historical rule below: an empty scan is read as "the root vanished",
  // never as "every memory was deleted". An adapter that can tell a readable-but-empty root from a missing
  // one answers true/false per id (adapters/codex-memory.js, whose layouts are independent).
  isAuthoritativelyAbsent() { return undefined; }

  async poll() {
    this._resetUnreadable();
    this._current = this.scan();
    const fresh = [];
    this._fresh = new Set();
    for (const item of this._current) {
      if (this._shas[item.source_id] === undefined) {
        fresh.push(item.memory);
        this._shas[item.source_id] = item.content_sha;
        // Recorded for the FIRST time in this pass: it is imported by the current code, so it never
        // owes a derivation upgrade (see the bounded upgrade pass in reconcile()).
        this._fresh.add(item.source_id);
      }
    }
    return fresh;
  }

  async reconcile({ tombstone, updateContent } = {}) {
    let updated = 0;
    let tombstoned = 0;
    const rederived = new Set();
    const present = new Set();
    for (const item of this._current) {
      present.add(item.source_id);
      if (this._shas[item.source_id] === item.content_sha) continue;
      if (typeof updateContent === 'function') {
        await updateContent(this.name, item.source_id, item.memory.content, JSON.parse(item.memory.metadata));
        updated += 1;
        rederived.add(item.source_id);
      }
      this._shas[item.source_id] = item.content_sha;
    }
    // An empty scan against a non-empty cursor means the root vanished (unmounted, moved), not that
    // every memory was deleted: never mass-tombstone on it. A subclass that knows per source id whether
    // its own root was read this pass (isAuthoritativelyAbsent) replaces that blanket rule with the
    // per-root truth, so a readable-but-empty root still removes its genuinely deleted last file.
    const scanEmpty = this._current.length === 0;
    for (const sourceId of Object.keys(this._shas)) {
      if (present.has(sourceId) || !this.shouldTombstone(sourceId)) continue;
      // A file skipped because it could not be read is never a deletion. Its row survives until a
      // later pass reads it (or it genuinely disappears).
      if (this.isUnreadable(sourceId)) continue;
      const authorised = this.isAuthoritativelyAbsent(sourceId);
      if (authorised === undefined ? scanEmpty : !authorised) continue;
      if (typeof tombstone === 'function') {
        await tombstone(this.name, sourceId);
        tombstoned += 1;
      }
      delete this._shas[sourceId];
    }
    // The bounded upgrade pass. Only UNCHANGED files are re-derived — a file that the pass
    // above already re-recorded, or that this pass recorded for the first time, is not billed twice —
    // in a stable source-id order, and the checkpoint advances only after each callback RETURNS. If the
    // pass ends early (the 64-file budget, or a throw that rejects this reconcile), the cursor keeps the
    // last completed id and the next pass resumes exactly there; the version marker is set only once the
    // whole window has been walked.
    if (this._policyVersion < KNOWLEDGE_POLICY_VERSION && typeof updateContent === 'function') {
      const byId = new Map(this._current.map((item) => [item.source_id, item]));
      const pending = [...byId.keys()]
        .filter((sourceId) => !rederived.has(sourceId) && !this._fresh.has(sourceId))
        .filter((sourceId) => this._shas[sourceId] === byId.get(sourceId).content_sha)
        .filter((sourceId) => sourceId > this._upgradeAfter)
        .sort();
      for (const sourceId of pending.slice(0, MAX_UPGRADE_PER_PASS)) {
        const item = byId.get(sourceId);
        await updateContent(this.name, item.source_id, item.memory.content, JSON.parse(item.memory.metadata));
        this._upgradeAfter = sourceId;
      }
      if (pending.length <= MAX_UPGRADE_PER_PASS) {
        this._policyVersion = KNOWLEDGE_POLICY_VERSION;
        this._upgradeAfter = '';
      }
    }
    return { updated, tombstoned, scanned: this._current.length };
  }
}

module.exports = MemoryFileAdapter;
// Shared with loops/ingest.js so a failing adapter's checkpoint carries the same errno spelling.
module.exports.errnoName = errnoName;
// The current derivation-policy version, so a test can assert against the constant instead of a
// literal that the next bump would break (the legacy/incomplete-window sentinel is 1 and stays literal).
module.exports.KNOWLEDGE_POLICY_VERSION = KNOWLEDGE_POLICY_VERSION;
