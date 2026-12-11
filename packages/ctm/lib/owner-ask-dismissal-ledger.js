'use strict';

// The hub's DURABLE dismissal
// ledger. A dismissal is the pair (question id, evidenceKey); this ledger is the tombstone set a hub
// keeps so a card the owner dismissed stays hidden on this hub — whatever the source of the item
// (local, framed, stale or derived) — until POSITIVE evidence retires it. It is written BEFORE
// the forward or the queue, so a dismiss made while the owning machine is unreachable is in force here
// at once.
//
// REMOVE-WINS, RETIRED ONLY ON EVIDENCE (adapting the CRDT 2P-Set tombstone):
//   (a) a LIVE frame from the entry's owning machine, received after `deliveredAt`, omits the id — the
//       row is closed at the source. An omission while UNDELIVERED, a stale set or a hub restart never
//       retires an entry.
//   (b) the same id is framed with a DIFFERENT evidenceKey — the card changed, so it shows.
//   (c) age over 90 days, or the cap of 2000 entries is exceeded (oldest delivered first, then oldest
//       undelivered).
//
// Only `question:` ids are recorded: the approval, grant, choice and access
// dismiss semantics are untouched.
//
// DI ONLY: `now`, `log`, `dataDir`, `writeFileAtomic`, `readFile` and `fileMode` are injected, so a
// unit test drives every rule with plain objects and no filesystem.

// The owner-only file mode, through the platform seam (tools/platform-seam-lint.js pattern 6).
const { OWNER_FILE_MODE } = require('@memda/shared/platform/secure-fs.js');

const DISMISSAL_LEDGER_FILE = 'owner-ask-dismissals.json';
const DISMISSAL_LEDGER_MAX = 2000;
const DISMISSAL_LEDGER_MAX_AGE_MS = 90 * 86400e3;
const QUESTION_PREFIX = 'question:';

function _text(value, max = 200) {
  return value === undefined || value === null ? '' : String(value).trim().slice(0, max);
}

/**
 * The hub dismissal ledger.
 *
 * @param {object} [deps]
 * @param {() => number} [deps.now] the clock (ms)
 * @param {(message: string) => void} [deps.log] the reporter
 * @param {string|null} [deps.dataDir] where to persist (`<dataDir>/owner-ask-dismissals.json`); absent = memory only
 * @param {(file: string, data: string, opts: object) => Promise<void>} [deps.writeFileAtomic] the atomic writer
 * @param {(file: string) => Promise<string|null>} [deps.readFile] the hydrate read
 * @param {number} [deps.fileMode] the owner-only mode (0600)
 * @param {number} [deps.maxEntries] cap
 * @param {number} [deps.maxAgeMs] age bound
 * @returns {{record: Function, isDismissed: Function, markDelivered: Function, undeliveredFor: Function,
 *   noteLiveFrame: Function, entries: Function, flush: Function, ready: Function}}
 */
function createDismissalLedger(deps = {}) {
  const now = typeof deps.now === 'function' ? deps.now : () => Date.now();
  const log = typeof deps.log === 'function' ? deps.log : () => {};
  const dataDir = typeof deps.dataDir === 'string' && deps.dataDir ? deps.dataDir : null;
  const writeFileAtomic = typeof deps.writeFileAtomic === 'function' ? deps.writeFileAtomic : null;
  const readFile = typeof deps.readFile === 'function' ? deps.readFile : null;
  const fileMode = Number.isFinite(deps.fileMode) ? deps.fileMode : OWNER_FILE_MODE;
  const maxEntries = Number.isFinite(deps.maxEntries) ? deps.maxEntries : DISMISSAL_LEDGER_MAX;
  const maxAgeMs = Number.isFinite(deps.maxAgeMs) ? deps.maxAgeMs : DISMISSAL_LEDGER_MAX_AGE_MS;
  const persistEnabled = !!(dataDir && writeFileAtomic);

  // question id -> {machine,id,evidenceKey,at,deliveredAt}. A Map keeps insertion order for a
  // deterministic cap eviction among equal timestamps.
  const entries = new Map();
  let writing = null;
  let hydrating = null;

  function _at() {
    const at = Number(now());
    return Number.isFinite(at) ? Math.floor(at) : 0;
  }

  function _filePath() {
    return `${dataDir}/${DISMISSAL_LEDGER_FILE}`;
  }

  function _serialize() {
    return JSON.stringify({ v: 1, entries: [...entries.values()] });
  }

  function _persistSoon() {
    if (!persistEnabled) return;
    if (writing) return; // one write in flight; the settled state is re-read when it lands
    writing = Promise.resolve()
      .then(() => writeFileAtomic(_filePath(), _serialize(), { mode: fileMode }))
      .catch((error) => {
        // REPORT: a persist fault leaves the in-memory ledger authoritative for this process.
        log(`[owner-ask-dismissals] persist failed: ${(error && error.message) || error}`);
      })
      .then(() => { writing = null; });
  }

  /** Retire by age and by the cap (oldest delivered first, then oldest undelivered). */
  function _prune() {
    const at = _at();
    for (const [id, entry] of entries) {
      if (Number(entry.at) + maxAgeMs <= at) entries.delete(id);
    }
    while (entries.size > maxEntries) {
      let oldest = null;
      let oldestDelivered = null;
      for (const entry of entries.values()) {
        if (entry.deliveredAt) {
          if (oldestDelivered === null || Number(entry.deliveredAt) < Number(oldestDelivered.deliveredAt)) oldestDelivered = entry;
        } else if (oldest === null || Number(entry.at) < Number(oldest.at)) {
          oldest = entry;
        }
      }
      const victim = oldestDelivered || oldest;
      if (!victim) break;
      entries.delete(victim.id);
    }
  }

  function hydrate() {
    if (!persistEnabled || !readFile || hydrating) return hydrating;
    hydrating = Promise.resolve()
      .then(() => readFile(_filePath()))
      .then((raw) => {
        if (!raw) return;
        const parsed = JSON.parse(raw);
        const rows = Array.isArray(parsed && parsed.entries) ? parsed.entries : [];
        for (const row of rows) {
          const id = _text(row && row.id, 200);
          if (!id.startsWith(QUESTION_PREFIX)) continue;
          entries.set(id, {
            machine: _text(row.machine, 160),
            id,
            evidenceKey: _text(row.evidenceKey, 80),
            // The owner-assert captured at click time travels WITH the entry, so a dismissal the
            // frame later confirms can be enqueued into the outbox and delivered — never re-minted from a
            // request that no longer exists. Mode 0600, the same custody the outbox's own copy has.
            ownerAssert: _text(row.ownerAssert, 120),
            by: _text(row.by, 120),
            at: Number(row.at) || 0,
            deliveredAt: row.deliveredAt === undefined || row.deliveredAt === null ? null : Number(row.deliveredAt),
          });
        }
        _prune();
      })
      .catch((error) => {
        // REPORT: an unreadable/missing file is an empty ledger, never a boot failure.
        log(`[owner-ask-dismissals] hydrate skipped: ${(error && error.message) || error}`);
      });
    return hydrating;
  }

  /**
   * Record a dismissal. Idempotent per (id, evidenceKey) — a repeat creates nothing; a changed
   * evidenceKey REPLACES the entry (it is a new dismissal) and clears `deliveredAt`. Only `question:`
   * ids are recorded. Written before the caller forwards or queues.
   * @returns {{ok: boolean, created: boolean}}
   */
  function record({ machine, id, evidenceKey, at, ownerAssert, by } = {}) {
    const askId = _text(id, 200);
    if (!askId.startsWith(QUESTION_PREFIX)) return { ok: false, created: false };
    const key = _text(evidenceKey, 80);
    const existing = entries.get(askId);
    if (existing && existing.evidenceKey === key) return { ok: true, created: false };
    entries.set(askId, {
      machine: _text(machine, 160),
      id: askId,
      evidenceKey: key,
      ownerAssert: _text(ownerAssert, 120),
      by: _text(by, 120),
      at: Number.isFinite(Number(at)) ? Math.floor(Number(at)) : _at(),
      deliveredAt: null,
    });
    _prune();
    _persistSoon();
    return { ok: true, created: true };
  }

  /** Is this ask (id + evidenceKey) dismissed here? `''` matches `''`. */
  function isDismissed(ask) {
    const askId = _text(ask && ask.id, 200);
    if (!askId) return false;
    const entry = entries.get(askId);
    if (!entry) return false;
    return String(entry.evidenceKey) === _text(ask && ask.evidenceKey, 80);
  }

  /** A 2xx delivery (including the owner's `{changed:false}`) sets `deliveredAt`. */
  function markDelivered(id, evidenceKey, at) {
    const askId = _text(id, 200);
    const entry = entries.get(askId);
    if (!entry) return { ok: false };
    if (evidenceKey !== undefined && _text(evidenceKey, 80) !== entry.evidenceKey) return { ok: false };
    entry.deliveredAt = Number.isFinite(Number(at)) ? Math.floor(Number(at)) : _at();
    _persistSoon();
    return { ok: true };
  }

  /** The entries of `machine` not yet delivered — what a live frame reconciles into the outbox. */
  function undeliveredFor(machine) {
    const mid = _text(machine, 160);
    const out = [];
    for (const entry of entries.values()) {
      if (entry.deliveredAt || entry.machine !== mid) continue;
      out.push({ id: entry.id, evidenceKey: entry.evidenceKey, at: entry.at, ownerAssert: entry.ownerAssert, by: entry.by });
    }
    return out;
  }

  /**
   * Retire on POSITIVE evidence from a live frame — (a) an id this machine framed before and now
   * omits AFTER delivery, or (b) the same id framed with a different evidenceKey. A stale set never
   * calls this at all (the caller gates on liveness); an omission before delivery is kept.
   * @returns {{retired: number}}
   */
  function noteLiveFrame(machine, { asks, at } = {}) {
    const mid = _text(machine, 160);
    const listed = new Map();
    for (const ask of Array.isArray(asks) ? asks : []) {
      const id = _text(ask && ask.id, 200);
      if (id) listed.set(id, _text(ask && ask.evidenceKey, 80));
    }
    const seenAt = Number.isFinite(Number(at)) ? Math.floor(Number(at)) : _at();
    let retired = 0;
    for (const [id, entry] of [...entries]) {
      if (entry.machine !== mid) continue;
      if (listed.has(id)) {
        // (b): framed with a different key -> the card changed, it shows.
        if (listed.get(id) !== entry.evidenceKey) { entries.delete(id); retired += 1; }
        continue;
      }
      // (a): omitted. Only POSITIVE evidence — delivered, and this frame came after it.
      if (entry.deliveredAt && seenAt > Number(entry.deliveredAt)) { entries.delete(id); retired += 1; }
    }
    if (retired) _persistSoon();
    return { retired };
  }

  function entriesView() {
    return [...entries.values()].map((e) => ({ ...e }));
  }

  async function flush() {
    if (writing) await writing;
    if (persistEnabled) _persistSoon();
    if (writing) await writing;
  }

  function ready() {
    return hydrate() || Promise.resolve();
  }

  return Object.freeze({
    record, isDismissed, markDelivered, undeliveredFor, noteLiveFrame,
    entries: entriesView, flush, ready, maxEntries, maxAgeMs,
  });
}

module.exports = {
  createDismissalLedger,
  DISMISSAL_LEDGER_FILE,
  DISMISSAL_LEDGER_MAX,
  DISMISSAL_LEDGER_MAX_AGE_MS,
  QUESTION_PREFIX,
};
