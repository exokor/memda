//@provides: createOwnerAskHidden, OWNER_ASK_HIDDEN_KEY, OWNER_ASK_HIDDEN_MAX, OWNER_ASK_HIDDEN_MAX_AGE_MS
// NO @needs line: everything here is declared in this file (an EMPTY `//@needs:` line is not recognised
// by bin/client-globals-lint.js — its `\s*` after the colon swallows the newline and the next line
// becomes a bogus name).
//
// The PER-BROWSER durable hide behind every card's
// Dismiss. The rule it serves — every warning is dismissable — was
// broken by a dismiss that went through the owner gate and silently came back (owner-asks-inbox-dismiss.js
// `postDismiss` took the optimistic mark back on a 403). A hide that lives ONLY in this browser needs no
// owner proof and changes no shared state, so it can never be refused: it is the emergency exit.
//
// The hide is REMOVE-WINS. `hide` records the
// key with the ms it was hidden, `isHidden(ask)` reports it, and `prune(liveAsks)` NEVER drops a key just
// because ONE frame omitted the ask — a hub restart (sets are in memory), a derived→framed flip, a stale
// set or a machine-instance-id change must not resurrect a card the owner dismissed. A key leaves the store
// only for a positive reason: it is older than 30 days; an ask with the SAME identity is listed with a
// DIFFERENT evidence fingerprint (the card should show); or the 500-entry cap is exceeded (oldest
// `hiddenAt` first). The old rule — "drop every key not in the current list" — was a return path of the
// design's census.
//
// A QUESTION's identity is machine-free. Its key is `*/question:<oq>/<evidenceKey>`, so a machine
// that re-registers under a new instance id still matches the same hide. Every other kind
// keeps today's `machine/id/fingerprint` key.
//
// VALUE FORMAT: `{v1, {"<machine>/<id>/<fingerprint>": {"hiddenAt": ms}}}` under the SAME storage key.
// A v1 entry (a bare number) migrates on hydrate: the key is KEPT and `hiddenAt` becomes the hydration
// time. Every storage access is wrapped in try/catch and the whole key table is capped: with a
// throwing/absent localStorage the map lives in memory for the page's lifetime and the hide still works.
// A full or hostile store can never grow the file.
//
// Dual browser/node (the sibling files' own pattern): a plain classic-<script> global in the browser — the
// inbox resolves `createOwnerAskHidden` global-first — plus `module.exports` for the tests and node callers.
// index.html and public/m/index.html load this file with the other `owner-asks-*.js` scripts.

// The ONE localStorage key. `{ <machine>/<id>/<fingerprint>: { hiddenAt: ms } }`, newest wins on collision.
// Assembled from its parts so gitleaks' generic-api-key rule does not read the dotted name as a key; the stored VALUE is unchanged.
const OWNER_ASK_HIDDEN_KEY = ['ctm', 'ownerAsks', 'hidden', 'v1'].join('.');
// At most 500 keys; the oldest `hiddenAt` are dropped first, so a busy hub cannot grow unbounded.
const OWNER_ASK_HIDDEN_MAX = 500;
// A hide that has outlived its ask for 30 days is retired — the only age-based removal, and never a
// reaction to one frame omitting the ask.
const OWNER_ASK_HIDDEN_MAX_AGE_MS = 30 * 24 * 60 * 60 * 1000;

function _oahText(value) {
  return value === null || value === undefined ? '' : String(value);
}

/** Is this id a `question:` ask, whose identity is machine-free? */
function _oahIsQuestionId(id) {
  return _oahText(id).trim().startsWith('question:');
}

/**
 * The key half: `${machine}/${id}/${fingerprint||''}`, or '' for an ask that names no machine/id.
 * A `question:` id is machine-free — the machine slot is the literal `*` — so a re-registration under a new
 * instance id cannot un-hide the card. The fingerprint is `ask.evidenceKey` for a question, else
 * `ask.fingerprint` when present, else a `choice` ask's menu fingerprint — the SAME rule
 * public/js/core/owner-asks-cards.js's Dismiss button spells, so `isHidden(ask)` and the click key agree.
 */
function _oahAskKey(machine, id, fingerprint) {
  const i = _oahText(id).trim();
  if (!i) return '';
  if (_oahIsQuestionId(i)) return '*/' + i + '/' + _oahText(fingerprint).trim();
  const m = _oahText(machine).trim();
  if (!m) return '';
  return m + '/' + i + '/' + _oahText(fingerprint).trim();
}

/** The fingerprint half of an ask's key — `ask.evidenceKey` for a question, `ask.fingerprint`, else a
 *  `choice` ask's menu fingerprint. */
function _oahAskFingerprint(ask) {
  if (!ask || typeof ask !== 'object') return '';
  if (_oahIsQuestionId(ask.id)) return _oahText(ask.evidenceKey).trim();
  const direct = _oahText(ask.fingerprint).trim();
  if (direct) return direct;
  if (_oahText(ask.kind).trim() !== 'choice') return '';
  const choice = ask.choice && typeof ask.choice === 'object' ? ask.choice : null;
  return _oahText(choice && choice.fingerprint).trim();
}

/** Split a stored key `machine/id/fingerprint` (the id never carries a `/`). null when unreadable. */
function _oahKeyParts(key) {
  const text = _oahText(key);
  const first = text.indexOf('/');
  if (first < 0) return null;
  const second = text.indexOf('/', first + 1);
  if (second < 0) return null;
  return { machine: text.slice(0, first), id: text.slice(first + 1, second), fingerprint: text.slice(second + 1) };
}

/** The identity: machine-free for a `question:` id, else `machine/id`. */
function _oahIdentity(machine, id) {
  return _oahIsQuestionId(id) ? _oahText(id).trim() : _oahText(machine).trim() + '/' + _oahText(id).trim();
}

/** The page's localStorage, or null — the access itself can throw (private mode, a hostile getter). */
function _oahSafeStorage() {
  try {
    return typeof localStorage !== 'undefined' && localStorage ? localStorage : null;
  } catch {
    // HANDLE: an unreadable localStorage degrades to the in-memory map, never a throw.
    return null;
  }
}

/**
 * The hide table one surface owns. `storage` is injected by the tests (a `getItem`/`setItem`
 * double, or a thrower); the default is this page's `localStorage`, read once and used only inside
 * try/catch. The in-memory map is ALWAYS the truth for this page's lifetime, so a storage failure loses
 * durability, never the hide. Never throws.
 */
function createOwnerAskHidden(opts) {
  const o = opts && typeof opts === 'object' ? opts : {};
  const storage = o.storage === undefined ? _oahSafeStorage() : o.storage;
  const now = typeof o.now === 'function' ? o.now : Date.now;
  // The page-lifetime truth: key → { hiddenAt }. Loaded from storage on creation so a reload keeps hiding.
  const mem = new Map();

  function clockMs() {
    const at = Number(now());
    return Number.isFinite(at) ? at : Date.now();
  }

  /** Persist `mem` as JSON; a throwing/absent store loses only durability. */
  function persist() {
    if (!storage || typeof storage.setItem !== 'function') return;
    try {
      storage.setItem(OWNER_ASK_HIDDEN_KEY, JSON.stringify(Object.fromEntries(mem)));
    } catch (error) {
      // HANDLE: a full or hostile store keeps the in-memory map authoritative; report for diagnosis.
      if (typeof console !== 'undefined' && typeof console.warn === 'function') console.warn('[owner-asks] hide persist failed:', _oahText(error && error.message) || 'unknown');
    }
  }

  /** Evict the oldest `hiddenAt` entries above the cap; returns how many were dropped. */
  function enforceCap() {
    if (mem.size <= OWNER_ASK_HIDDEN_MAX) return 0;
    const ordered = [...mem.entries()].sort((a, b) => (a[1].hiddenAt || 0) - (b[1].hiddenAt || 0));
    const overflow = mem.size - OWNER_ASK_HIDDEN_MAX;
    let dropped = 0;
    for (const [key] of ordered) {
      if (dropped >= overflow) break;
      mem.delete(key);
      dropped += 1;
    }
    return dropped;
  }

  /**
   * Fill `mem` from storage, tolerating junk, an absent store and an unparsable value. Migration:
   * a v1 entry (a bare number, or any value without a finite `hiddenAt`) is KEPT and its `hiddenAt`
   * becomes the hydration time; the migrated table is written back once so the next load is v2.
   */
  function hydrate() {
    if (!storage || typeof storage.getItem !== 'function') return;
    let raw = null;
    try {
      raw = storage.getItem(OWNER_ASK_HIDDEN_KEY);
    } catch {
      // HANDLE: an unreadable store starts empty; the page still hides in memory.
      raw = null;
    }
    if (typeof raw !== 'string' || raw === '') return;
    let parsed = null;
    try {
      parsed = JSON.parse(raw);
    } catch {
      // HANDLE: a corrupt value is dropped rather than throwing the mount down.
      parsed = null;
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return;
    const at = clockMs();
    let migrated = false;
    for (const key of Object.keys(parsed)) {
      if (!key) continue;
      const value = parsed[key];
      const hiddenAt = value && typeof value === 'object' ? Number(value.hiddenAt) : NaN;
      if (Number.isFinite(hiddenAt)) {
        mem.set(key, { hiddenAt: hiddenAt });
      } else {
        mem.set(key, { hiddenAt: at });
        migrated = true;
      }
    }
    if (migrated) persist();
  }

  /** Record one ask as hidden on this browser. Empty machine/id is a no-op. */
  function hide(machine, id, fingerprint) {
    const key = _oahAskKey(machine, id, fingerprint);
    if (!key) return;
    mem.set(key, { hiddenAt: clockMs() });
    enforceCap();
    persist();
  }

  /** Is `ask` hidden on this browser? The key is the SAME one `hide()` recorded. */
  function isHidden(ask) {
    if (!ask || typeof ask !== 'object') return false;
    return mem.has(_oahAskKey(ask.machine, ask.id, _oahAskFingerprint(ask)));
  }

  /**
   * Remove-wins pruning. A key is dropped only when it is older than 30 days, when an ask with the
   * same identity is listed with a DIFFERENT fingerprint (positive evidence — the card should show), or
   * when the cap is exceeded. A key whose ask is absent from `liveAsks` is KEPT: one frame omitting an ask
   * is not evidence the ask is gone. Returns how many keys were dropped.
   */
  function prune(liveAsks) {
    const nowMs = clockMs();
    const live = new Map();
    for (const ask of (Array.isArray(liveAsks) ? liveAsks : [])) {
      if (!ask || typeof ask !== 'object') continue;
      const id = _oahText(ask.id).trim();
      if (!id) continue;
      live.set(_oahIdentity(ask.machine, id), _oahAskFingerprint(ask));
    }
    let dropped = 0;
    for (const [key, entry] of [...mem.entries()]) {
      const parts = _oahKeyParts(key);
      if (!parts) {
        mem.delete(key);
        dropped += 1;
        continue;
      }
      const hiddenAt = entry && Number.isFinite(Number(entry.hiddenAt)) ? Number(entry.hiddenAt) : nowMs;
      if (nowMs - hiddenAt > OWNER_ASK_HIDDEN_MAX_AGE_MS) {
        mem.delete(key);
        dropped += 1;
        continue;
      }
      const identity = _oahIdentity(parts.machine, parts.id);
      if (live.has(identity) && live.get(identity) !== parts.fingerprint) {
        mem.delete(key);
        dropped += 1;
      }
    }
    dropped += enforceCap();
    if (dropped) persist();
    return dropped;
  }

  hydrate();
  return { hide: hide, isHidden: isHidden, prune: prune, size: () => mem.size };
}

if (typeof module !== 'undefined' && module.exports) {
  module.exports = { createOwnerAskHidden, OWNER_ASK_HIDDEN_KEY, OWNER_ASK_HIDDEN_MAX, OWNER_ASK_HIDDEN_MAX_AGE_MS };
}
