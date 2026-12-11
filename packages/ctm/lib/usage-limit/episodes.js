'use strict';

// The episode store and the clear-signal evaluator.
//
// An episode groups the sessions of one box + provider + account ref + limit kind + reset time.
// `episodeKeyOf` is the sha256 of the `|`-joined parts, with a missing part written as the literal
// `unknown`. Raw identity is never stored: callers pass an identity ref (an adapter's opaque hash),
// or nothing at all when the provider has no identity capability.
//
// Every fact for a session moves the session to its (possibly new) episode, so a session belongs to
// at most one open episode. `onChange` fires on every open, every member change and every clear.
//
// Clear signals, first wins: `reset` once now is past the reset plus a one-minute grace,
// `account_changed` when a re-probe reports a different ref for the episode's provider (never for an
// episode whose ref is `unknown`), and `owner` after the user presses "Resume all".

const crypto = require('node:crypto');

const UNKNOWN = 'unknown';

// A reset counts only once now is at least this far past the printed reset time.
const RESET_GRACE_MS = 60_000;

/**
 * An episode stops filtering placement once it has not been re-confirmed by a fresh fact
 * within this window. Exported so the store and the tests share the ONE number (a reviewer changing it
 * must re-read it). It arms no timer of its own — the window is evaluated lazily on read.
 */
const EPISODE_CONFIRM_MS = 30 * 60 * 1000;

function partOf(value) {
  if (value === undefined || value === null) return UNKNOWN;
  const text = String(value);
  return text.length > 0 ? text : UNKNOWN;
}

// The reset time is a finite millisecond epoch or nothing. A hook or screen that reports
// anything else (`NaN`, an infinity, a blank or unparseable string) stores as `null`, never as a
// non-finite number that arithmetic downstream would silently poison.
function finiteNumberOrNull(value) {
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  if (typeof value !== 'string' || value.trim() === '') return null;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : null;
}

/**
 * Episode key: sha256 hex of `machineId|providerId|identityRef|limitKind|resetsAtMs`, with a missing
 * part written as the literal `unknown`.
 * @param {{machineId?: string, providerId?: string, identityRef?: string, limitKind?: string, resetsAtMs?: number|null}} parts
 * @returns {string} hex digest
 */
function episodeKeyOf(parts) {
  const p = parts || {};
  const joined = [p.machineId, p.providerId, p.identityRef, p.limitKind, p.resetsAtMs]
    .map(partOf)
    .join('|');
  return crypto.createHash('sha256').update(joined).digest('hex');
}

function episodeView(episode) {
  return {
    key: episode.key,
    machineId: episode.machineId,
    providerId: episode.providerId,
    identityRef: episode.identityRef,
    limitKind: episode.limitKind,
    resetsAtMs: episode.resetsAtMs,
    resetText: episode.resetText,
    paidOptionOffered: episode.paidOptionOffered,
    source: episode.source,
    at: episode.at,
    // The last time a FRESH fact re-confirmed this episode, epoch ms. The public
    // `service.list()` reads it to drop an episode older than `EPISODE_CONFIRM_MS`.
    confirmedAt: episode.confirmedAt,
    sessions: Array.from(episode.members),
  };
}

/**
 * The facts a store event CARRIES about the session that caused it, ready for the
 * service's durable transition log — the session id, the fact's `source` ('screen'|'hook') and the
 * matched line's `lineIndex`/`lineHash`. The UI VERDICT is deliberately NOT here: it lives in the
 * wait path, not the fact, so the service adds it. Every field is the fact's own or null. PURE.
 * @param {string} ctmSessionId
 * @param {object} fact
 * @returns {{ctmSessionId: string, source: string|null, lineIndex: number|null, lineHash: string|null}}
 */
function triggerOf(ctmSessionId, fact) {
  const f = fact || {};
  return {
    ctmSessionId,
    source: typeof f.source === 'string' ? f.source : null,
    lineIndex: Number.isInteger(f.lineIndex) ? f.lineIndex : null,
    lineHash: typeof f.lineHash === 'string' ? f.lineHash : null,
  };
}

/**
 * Build an episode store.
 * @param {{now?: () => number, machineId?: string, onChange?: (event: {type: 'opened'|'member'|'confirmed'|'cleared', key: string, episode: object|null, trigger?: object}) => void}} options
 */
function createUsageLimitEpisodes(options) {
  const opts = options || {};
  const clock = typeof opts.now === 'function' ? opts.now : () => 0;
  const boxId = partOf(opts.machineId);
  const notify = typeof opts.onChange === 'function' ? opts.onChange : null;

  /** @type {Map<string, object>} */
  const episodes = new Map();
  /** @type {Map<string, string>} */
  const sessionEpisode = new Map();
  /** @type {Map<string, string>} */
  const latestIdentity = new Map();
  /** @type {Set<string>} */
  const ownerResumes = new Set();

  // `trigger` rides an event when a FACT caused it (an open or a join); it names
  // the session that produced the fact and the screen line it was read from, so the transition log can
  // write a row that answers "which session opened this episode". A departure / clear carries none.
  function fire(type, key, trigger) {
    if (!notify) return;
    notify({ type, key, episode: episodes.get(key) || null, ...(trigger ? { trigger } : {}) });
  }

  function dropSession(ctmSessionId) {
    const key = sessionEpisode.get(ctmSessionId);
    if (!key) return false;
    sessionEpisode.delete(ctmSessionId);
    const episode = episodes.get(key);
    if (!episode) return false;
    episode.members.delete(ctmSessionId);
    if (episode.members.size === 0) {
      episodes.delete(key);
      // The owner-resume flag is scoped to the episode; a cleared episode must not leave it behind,
      // or a later episode that happens to reuse the same key would look owner-requested.
      ownerResumes.delete(key);
      fire('cleared', key);
    } else {
      fire('member', key);
    }
    return true;
  }

  /**
   * Record a limit fact for a session. A session belongs to at most one open episode, so this moves
   * it off its previous episode (if any) and onto the fact's episode, creating that episode when new.
   *
   * The caller decides FRESHNESS (the store holds no UI knowledge). A fresh fact (a hook
   * fact, a modal verdict, or a composer read whose line moved) sets the episode's `confirmedAt` to now
   * and, for a re-confirm of the session's CURRENT episode, fires `confirmed`. A non-fresh fact still
   * returns the episode key — so the session's wait card keeps showing — but never refreshes the clock.
   *
   * @param {string} ctmSessionId
   * @param {object} fact LimitFact
   * @param {string|null} [identityRef]
   * @param {{fresh?: boolean}} [options] `fresh:false` marks a non-confirming re-read. Default true.
   * @returns {string|null} the episode key
   */
  function noteFact(ctmSessionId, fact, identityRef, options) {
    if (!ctmSessionId || !fact) return null;
    const fresh = !options || options.fresh !== false;
    const ref = partOf(identityRef);
    // Normalise the reset time once, then use it for BOTH the key and the stored value, so
    // `NaN`, `Infinity`, `''` and `null` all key as `unknown` and land in the same episode.
    const resetsAtMs = finiteNumberOrNull(fact.resetsAtMs);
    const key = episodeKeyOf({
      machineId: boxId,
      providerId: fact.providerId,
      identityRef: ref,
      limitKind: fact.limitKind,
      resetsAtMs,
    });
    const previous = sessionEpisode.get(ctmSessionId);
    if (previous === key) {
      // The session is already on this episode: a fresh re-read re-confirms it (one `confirmed` event);
      // an identical re-read (non-fresh) leaves the confirm clock untouched and fires nothing.
      const current = episodes.get(key);
      if (fresh && current) {
        current.confirmedAt = clock();
        fire('confirmed', key);
      }
      return key;
    }
    if (previous) dropSession(ctmSessionId);

    // The facts a durable transition row needs about the session that CAUSED it. The UI
    // verdict is not here (the store holds no UI knowledge) — the service adds it from the wait path's
    // own last read. A departure `member` / the final `cleared` carry no trigger: they are not facts.
    const trigger = triggerOf(ctmSessionId, fact);
    let episode = episodes.get(key);
    if (!episode) {
      episode = {
        key,
        machineId: boxId,
        providerId: partOf(fact.providerId),
        identityRef: ref,
        limitKind: partOf(fact.limitKind),
        resetsAtMs,
        resetText: typeof fact.resetText === 'string' ? fact.resetText : '',
        paidOptionOffered: fact.paidOptionOffered === true,
        source: fact.source || null,
        at: fact.at === undefined || fact.at === null ? clock() : Number(fact.at),
        // Opening IS the first confirmation; a fresh join refreshes it too.
        confirmedAt: clock(),
        members: new Set(),
      };
      episodes.set(key, episode);
      fire('opened', key, trigger);
    } else {
      // A NEW member re-confirms the
      // limit at ITS OWN fact time, so the episode's fact is never older than the newest evidence — a
      // success that landed just before this fact must not disprove what this session just re-confirmed.
      const factAt = fact.at === undefined || fact.at === null ? clock() : Number(fact.at);
      if (Number.isFinite(factAt)) episode.at = Math.max(episode.at, factAt);
      // A FRESH join also refreshes the confirmation timestamp the public list reads.
      if (fresh) episode.confirmedAt = clock();
      fire('member', key, trigger);
    }
    episode.members.add(ctmSessionId);
    sessionEpisode.set(ctmSessionId, key);
    return key;
  }

  /**
   * The session is no longer limited: drop it from its episode (which clears when no sessions remain).
   * @param {string} ctmSessionId
   */
  function noteRecovered(ctmSessionId) {
    dropSession(ctmSessionId);
  }

  /**
   * Record the latest identity ref observed for a provider (a re-probe). Used only by
   * `clearSignalFor` to detect an account change; it never stores raw identity.
   * @param {string} providerId
   * @param {string|null} identityRef
   */
  function noteIdentity(providerId, identityRef) {
    latestIdentity.set(partOf(providerId), partOf(identityRef));
  }

  /**
   * The user pressed "Resume all" for this episode (the `owner` clear signal).
   * @param {string} key
   */
  function noteOwnerResume(key) {
    if (key) ownerResumes.add(key);
  }

  /** @returns {object[]} every open episode */
  function list() {
    return Array.from(episodes.values()).map(episodeView);
  }

  /** @returns {object|null} the episode, or null when unknown/cleared */
  function get(key) {
    const episode = episodes.get(key);
    return episode ? episodeView(episode) : null;
  }

  /**
   * The first clear signal that applies to an episode, with its evidence, or null.
   * @param {string} key
   * @returns {{signal: 'reset'|'account_changed'|'owner', evidence: object}|null}
   */
  function clearSignalFor(key) {
    const episode = episodes.get(key);
    if (!episode) return null;
    const at = clock();
    if (episode.resetsAtMs !== null && at >= episode.resetsAtMs + RESET_GRACE_MS) {
      return { signal: 'reset', evidence: { resetsAtMs: episode.resetsAtMs, now: at } };
    }
    if (episode.identityRef !== UNKNOWN) {
      const latest = latestIdentity.get(episode.providerId);
      // A null/failed probe (`unknown`, a logged-out CLI) is not a change of account.
      if (latest && latest !== UNKNOWN && latest !== episode.identityRef) {
        return {
          signal: 'account_changed',
          evidence: { providerId: episode.providerId, from: episode.identityRef, to: latest },
        };
      }
    }
    if (ownerResumes.has(key)) return { signal: 'owner', evidence: { requestedBy: 'owner' } };
    return null;
  }

  return {
    noteFact,
    noteRecovered,
    noteIdentity,
    noteOwnerResume,
    list,
    get,
    clearSignalFor,
  };
}

module.exports = {
  episodeKeyOf,
  createUsageLimitEpisodes,
  UNKNOWN,
  RESET_GRACE_MS,
  EPISODE_CONFIRM_MS,
};
