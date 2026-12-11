'use strict';

// The server-side composer for the usage-limit core. It owns NOTHING provider-specific — every
// provider branch lives behind `adapterFor(providerId)` — and no clock or timer of its own: the
// clock, the delay, the screen reader, the key writer, the guarded submit, the identity launcher and
// the label store are all injected by the server, so this module is pure composition and is drivable
// by a fake-deps unit test under a mock clock.
//
// Responsibilities:
// * `onScreenQuiet(session, screen, quietMs)` — the screen claim the wait path asks first.
//       A fact is taken only when the screen has been quiet for DIALOG_QUIET_MS, no turn has started
//       within that window, the adapter's `readUi` is not busy, and no hook fact outranks it.
// * `onHook(providerId, ctmSessionId, route, payload)` — hand the hook to the adapter's
//       `factFromHook` (a fact wins over any screen fact for the same session) or, for a documented
//       self-continue notification, `noteRecovered`.
//   * `onTurnStarted(ctmSessionId)` — the authoritative turn start: the session recovered, so it
//       leaves its episode, and any `observeTurn` waiter resolves true.
//   * `tick()` — the throttled sweep: only while an episode is open, at most once per TICK_MIN_MS,
// it re-probes identity (IDENTITY_POLL_MS per provider) and evaluates `clearSignalFor`,
// auto-resuming on `reset` / `account_changed` under their flags. `owner` never fires
//       here — it is the API's.
//   * `list()` / `resume(key, opts)` / `setLabel(ref, label)` — the HTTP API's three verbs.

const { createUsageLimitEpisodes, EPISODE_CONFIRM_MS } = require('./episodes');
const { createUsageLimitResumer, IDENTITY_POLL_MS } = require('./resumer');
const { adapterFor: defaultAdapterFor } = require('./adapters');
// This module requires NOTHING db-adjacent. The two heavy values it used to
// require are injected instead -- `dialogQuietMs` (lib/blocking-dialog.js#DIALOG_QUIET_MS, whose module
// reaches db.js) and `delay` (lib/agent-cli-update-wait.js#defaultSleep) -- so a test that requires
// this service does not drag the db/hub closure into its own reach.

/** The service's real `tick()` runs at most this often, even though the server calls it every 2.5 s. */
const TICK_MIN_MS = 15_000;
/** Where an account display label is stored: the EXISTING settings table, one row per identity ref. */
const LABEL_PREFIX = 'usage_limit.account_label.';
/** Bound on a display label and on the typed excerpt line. */
const LABEL_MAX_CHARS = 120;
const EXCERPT_MAX_CHARS = 160;
/** Bound on the cleared-key tombstones (a 409 `episode_cleared` only needs a recent window). */
const CLEARED_KEYS_MAX = 512;

// The provider's display name comes from the ADAPTER (`displayName`),
// never from a provider table in this generic core — the table moved out to the two adapters, so this
// module holds no provider spelling at all. A provider with no adapter (or no name) contributes
// nothing and the line falls back to the id itself.
function adapterDisplayName(providerId, resolveAdapter) {
  if (typeof resolveAdapter !== 'function' || typeof providerId !== 'string' || !providerId) return '';
  try {
    const adapter = resolveAdapter(providerId);
    return adapter && typeof adapter.displayName === 'string' ? adapter.displayName : '';
  } catch {
    // expected: a resolver that throws names no provider — the line falls back to the raw id
    return '';
  }
}

function limitKindWord(limitKind) {
  const kind = String(limitKind || '');
  if (kind === 'session' || kind === 'weekly' || kind === 'model') return `${kind} `;
  return '';
}

// The typed line: provider, limit kind and the printed reset phrase — NEVER a raw screen dump.
// `resetText` is the adapter's own parsed reset phrase; it is collapsed to one bounded line so a
// multi-line tail can never ride through. `resolveAdapter` defaults to the registry, so the exported
// helper keeps its one-argument call for a fact whose provider has an adapter.
function excerptLineOf(fact, resolveAdapter) {
  const resolve = typeof resolveAdapter === 'function' ? resolveAdapter : defaultAdapterFor;
  const providerId = fact && fact.providerId;
  const label = adapterDisplayName(providerId, resolve) || String(providerId || 'Provider');
  const kind = limitKindWord(fact && fact.limitKind);
  const reset = String((fact && fact.resetText) || '').replace(/\s+/g, ' ').trim().slice(0, EXCERPT_MAX_CHARS);
  return reset ? `${label} ${kind}limit · resets ${reset}` : `${label} ${kind}limit`;
}

// The documented hook payload spells the event `hook_event_name`; the camelCase
// spelling is accepted too, compared case-insensitively — the same tolerance
// lib/telemetry-receiver.js#claudeHookEventName applies, including a nested raw `payload.payload`
// blob. This is payload-SHAPE tolerance, not a provider branch: no provider id is named here.
function hookEventNameOf(payload) {
  if (!payload || typeof payload !== 'object') return '';
  const direct = String(payload.hook_event_name || payload.hookEventName || '').trim();
  if (direct) return direct.toLowerCase();
  const raw = payload.payload;
  if (!raw) return '';
  try {
    const parsed = typeof raw === 'string' ? JSON.parse(raw) : raw;
    return String((parsed && (parsed.hook_event_name || parsed.hookEventName)) || '').trim().toLowerCase();
  } catch {
    // expected: an unparseable raw payload names no event — it is not a turn start
    return '';
  }
}

/** Bound on the per-session view maps the GET serves; the oldest session is dropped past it. */
const SESSION_VIEW_MAX = 4096;

/** The resumer's screen reader.
 * The resumer re-reads the screen before every step and the adapter needs BOTH halves: the text the
 * detector reads (`_getHeadlessViewportText` — the same source the wait-state claim passes to
 * `onScreenQuiet`) AND the composer ROWS (`_getHeadlessRows`) that `readUi` needs to find an empty or
 * matching composer row. Serving `rows: null` and a stale idle buffer makes a composer read as
 * `unknown`/`draft_unreadable` and the main Claude flow (menu → Esc → composer → submit) stop after
 * Esc. The rows read is the same bounded ~900 ms read the claim makes
 * (server/parts/30-wait-state.js#USAGE_LIMIT_ROWS_TIMEOUT_MS); anything the mirror cannot answer is
 * left `null`, which the adapters read as "unreadable", never as an empty composer.
 * `getHeadless` is injected, so this module still requires nothing server- or db-adjacent and a unit
 * test drives it with a stub. The returned reader is ASYNC (the resumer awaits it).
 * @param {{getHeadless?: object, rowsTimeoutMs?: number}} [deps]
 * @returns {(session: {id?: string}) => Promise<{text: string, rows: Array|null}>}
 */
const READ_SCREEN_ROWS_TIMEOUT_MS = 900;
function buildReadScreen(deps) {
  const d = deps || {};
  const mirror = d.getHeadless || {};
  const rowsTimeoutMs = Number(d.rowsTimeoutMs) > 0 ? Number(d.rowsTimeoutMs) : READ_SCREEN_ROWS_TIMEOUT_MS;
  return async function readScreen(session) {
    const id = session && session.id;
    if (!id) return { text: '', rows: null };
    let text = '';
    if (typeof mirror._getHeadlessViewportText === 'function') {
      try {
        text = String((await mirror._getHeadlessViewportText(id)) || '');
      } catch {
        // expected: an unreadable mirror viewport reads as empty text — the rows still narrow the
        // adapter, and the adapter's own text rules are skipped on '' exactly as on a blank screen.
        text = '';
      }
    }
    let rows = null;
    if (typeof mirror._getHeadlessRows === 'function') {
      try {
        const read = await mirror._getHeadlessRows(id, rowsTimeoutMs);
        rows = Array.isArray(read) ? read : null;
      } catch {
        // expected: an unreadable mirror is `rows:null` — the adapter then answers on the text alone
        // (a null rows is "unreadable composer", never an empty one).
        rows = null;
      }
    }
    return { text, rows };
  };
}

/** The UI verdicts a limit FACT may be taken from, when an adapter declares none.
 * Makes `composer` a claim verdict too — a genuine limit "sits at its composer" with its message above
 * the prompt — so the default is the Claude Code adapter's own set, and the composer verdict is then
 * gated by position in `onScreenQuiet` (the message must be the LAST paragraph above the prompt row).
 * An adapter overrides the set with its own `blockingUiStates` (Codex declares `['composer']`).
 * A verdict in neither set (an unreadable / busy `unknown`) is never a claim screen.
 */
const DEFAULT_BLOCKING_UI_STATES = Object.freeze(['menu', 'waiting', 'stale', 'composer']);

/**
 * True when a limit fact may be taken from this `readUi` verdict. `ui.ui` must be a state the adapter
 * declares blocking; a missing verdict, or one the adapter does not declare, is never a claim.
 * @param {{blockingUiStates?: string[]}} adapter
 * @param {{ui?: string}|null} ui the adapter's `readUi` verdict
 * @returns {boolean}
 */
function claimVerdictAccepts(adapter, ui) {
  if (!ui || typeof ui.ui !== 'string') return false;
  const declared = adapter && adapter.blockingUiStates;
  const states = Array.isArray(declared) ? declared : DEFAULT_BLOCKING_UI_STATES;
  return states.includes(ui.ui);
}

/** The per-session view state the list serves beside `kind` — `sessions:[{ctmSessionId, kind, ui, state, skipReason}]`.
 * * `ui` is the LAST `readUi` verdict seen for the session — or null before any read.
 *   * `state`/`skipReason` are the last resumer outcome for that (session, episode):
 *     `waiting` while an attempt is draining, then `resumed` / `skipped` / `failed`; null before any
 *     resume.
 * A module-level factory (not a closure inside `createUsageLimitService`) so that function keeps its
 * own-line budget; both maps are bounded so a long-lived box cannot grow them without end, and a
 * cleared episode forgets its rows.
 */
function createSessionViews() {
  // sessionId -> the last `readUi` state (a string, or null when the read could not say).
  const uiBySession = new Map();
  // episodeKey -> Map(sessionId -> {state, skipReason}).
  const statesByEpisode = new Map();

  function trimMap(map) {
    while (map.size > SESSION_VIEW_MAX) {
      const oldest = map.keys().next().value;
      if (oldest === undefined) return;
      map.delete(oldest);
    }
  }

  // The resumer's own outcome names -> the four states. `self_continued` IS a resume (the
  // provider continued on its own); `unconfirmed` is a write with no fresh turn behind it, so it reads
  // as `failed` with the resumer's own reason.
  const STATE_OF_OUTCOME = { resumed: 'resumed', self_continued: 'resumed', skipped: 'skipped', unconfirmed: 'failed' };

  function rowsFor(episodeKey) {
    let rows = statesByEpisode.get(episodeKey);
    if (!rows) {
      rows = new Map();
      statesByEpisode.set(episodeKey, rows);
    }
    return rows;
  }

  return {
    /** Record the last `readUi` verdict for a session (null when the read could not say). */
    rememberUi(ctmSessionId, ui) {
      if (!ctmSessionId) return;
      const state = ui && typeof ui.ui === 'string' && ui.ui ? ui.ui : null;
      uiBySession.delete(ctmSessionId); // re-insert, so the bound drops the least-recently-seen first
      uiBySession.set(ctmSessionId, state);
      trimMap(uiBySession);
    },
    /** Mark every session of an episode as `waiting` — a "Resume all" drain has started. */
    beginAttempt(episodeKey, sessionIds) {
      if (!episodeKey) return;
      const rows = rowsFor(episodeKey);
      for (const sessionId of Array.isArray(sessionIds) ? sessionIds : []) {
        rows.set(sessionId, { state: 'waiting', skipReason: null });
      }
      trimMap(rows);
    },
    /** Fold one drained resumer result into the row for its session. */
    settle(episodeKey, result) {
      if (!episodeKey || !result || !result.ctmSessionId) return;
      const state = STATE_OF_OUTCOME[result.outcome] || 'failed';
      rowsFor(episodeKey).set(result.ctmSessionId, {
        state,
        skipReason: state === 'resumed' ? null : (result.reason || null),
      });
    },
    /** A failed drain marks every session of the episode `failed` with the given reason. */
    fail(episodeKey, sessionIds, reason) {
      if (!episodeKey) return;
      const rows = rowsFor(episodeKey);
      for (const sessionId of Array.isArray(sessionIds) ? sessionIds : []) {
        rows.set(sessionId, { state: 'failed', skipReason: reason || null });
      }
    },
    /** A cleared episode forgets its rows (the tombstones in the service keep the 409 answer). */
    forget(episodeKey) {
      statesByEpisode.delete(episodeKey);
    },
    /** a session that ended forgets its own UI verdict (the rows are per episode). */
    forgetSession(ctmSessionId) {
      if (ctmSessionId) uiBySession.delete(ctmSessionId);
    },
    /** The three view keys for one session row; nulls before any read / any resume. */
    viewFor(episodeKey, ctmSessionId) {
      const row = statesByEpisode.get(episodeKey)?.get(ctmSessionId) || null;
      return {
        ui: uiBySession.has(ctmSessionId) ? uiBySession.get(ctmSessionId) : null,
        state: row ? row.state : null,
        skipReason: row ? row.skipReason : null,
      };
    },
    /** Test seam: how many (session, episode) rows are held. */
    size() {
      return statesByEpisode.size;
    },
  };
}

/** The per-session screen-line freshness state and the one-shot `stale` guard, in
 * their own module-level factory (like `createSessionViews`) so `createUsageLimitService` keeps its
 * own-line budget. The tracker holds NO UI knowledge — the service decodes the adapter verdict and
 * hands it only the `{lineIndex, lineHash}` pair a session was last read at.
 */
function createScreenLineTracker() {
  // sessionId -> {lineIndex, lineHash} (the line the session was last read at);
  // episodeKey -> true (an episode already reported its one `stale` transition, re-armed by a fresh
  // fact). Both are bounded the same way `views` is: the oldest key is dropped past the cap.
  const lineBySession = new Map();
  const staleKeys = new Set();

  function trim(coll) {
    while (coll.size > SESSION_VIEW_MAX) {
      const oldest = coll.keys().next().value;
      if (oldest === undefined) return;
      coll.delete(oldest);
    }
  }

  return {
    /**
     * Is this screen fact NEW output for the session? A MODAL verdict (`menu`/`waiting`/`stale`) is
     * always fresh — a limit menu still on screen is a live limit. A `composer` verdict is fresh only
     * when its `{lineIndex, lineHash}` differs from the pair this SAME session last recorded (an
     * identical re-read is not fresh; an adapter predating the field keeps today's behaviour).
     */
    isFresh(ctmSessionId, fact, ui) {
      if (!ui || ui.ui !== 'composer') return true;
      if (!fact || typeof fact.lineIndex !== 'number') return true;
      const prev = lineBySession.get(ctmSessionId);
      if (!prev) return true;
      return prev.lineIndex !== fact.lineIndex || prev.lineHash !== fact.lineHash;
    },
    /** Record the line this read was taken from, so the next read can tell new output from a re-read. */
    remember(ctmSessionId, fact) {
      if (!fact || typeof fact.lineIndex !== 'number') return;
      lineBySession.delete(ctmSessionId); // re-insert, so the bound drops the least-recently-seen first
      lineBySession.set(ctmSessionId, { lineIndex: fact.lineIndex, lineHash: fact.lineHash });
      trim(lineBySession);
    },
    /** A session that ended forgets its own line pair. */
    forgetSession(ctmSessionId) {
      if (ctmSessionId) lineBySession.delete(ctmSessionId);
    },
    /** Has this episode already reported its one `stale` transition? */
    hasStale(key) {
      return staleKeys.has(key);
    },
    /** Remember that this episode reported `stale` (bounded, oldest-first). */
    markStale(key) {
      if (!key) return;
      staleKeys.add(key);
      trim(staleKeys);
    },
    /** A fresh fact (or a cleared episode) re-arms the one-shot. */
    rearm(key) {
      if (key) staleKeys.delete(key);
    },
  };
}

/** The public `list()` the HTTP API serves — the FRESH rows only (an episode not
 * re-confirmed within `confirmMs` is dropped and its one `stale` transition emitted through `changes`),
 * each row carrying the confirm clock and the per-session UI verdict. A module-level factory (like
 * `createSessionViews`) so `createUsageLimitService` keeps its own-line budget; it owns no state.
 * Never a raw identity ref: `accountKey` is the first-seen ordinal the reader already sees as
 * "Account N", and `providerLabel` is the ADAPTER's own `displayName` (the same reader
 * `excerptLineOf` uses) falling back to the provider id — generic, no branch. Eviction is LAZY here
 * (no timer); the store's OWN list (used by `tick()`) keeps stale episodes, so the reset-time
 * auto-resume still fires for a real limit left parked for days.
 * Each row carries `machineId` — the episode's OWN box id, straight off the store
 * (`episodes.js` stamps it from the instance identity). Placement's comparator resolves the candidate's
 * identity set from this, so a row whose box is unknown must be able to say `unknown` rather than be
 * silently read as the hub. Additive: `accountKey`/`accountLabel` keep their served shape.
 * Each row also carries `disprovedAtMs` — the provider's newest successful turn end when it
 * is LATER than the episode's own fact, else null — via the injected `disprovedAtFor(episode)` (the
 * composer's `createServedTurnLog` owns the served-time map and the flag). Additive: no key changes.
 * @param {{episodes: object, views: object, labels: object, changes: object, screenLines: object,
 *   now: () => number, adapterForFn: Function, kindOf: Function, confirmMs: number,
 *   disprovedAtFor?: (episode: object) => (number|null)}} deps
 */
function createPublicList(deps) {
  const { episodes, views, labels, changes, screenLines, now, adapterForFn, kindOf, confirmMs, disprovedAtFor } = deps;
  return function list() {
    const at = now();
    const fresh = [];
    for (const episode of episodes.list()) {
      const confirmedAt = Number.isFinite(episode.confirmedAt) ? episode.confirmedAt : at;
      if (at - confirmedAt > confirmMs) {
        // The first observation of a stale episode emits ONE `stale` notification; a later fresh fact
        // re-arms the one-shot (see `recordFact`).
        if (!screenLines.hasStale(episode.key)) {
          screenLines.markStale(episode.key);
          changes.notify({ type: 'stale', key: episode.key, episode });
        }
        continue; // stale: not in the public view (the store still holds it)
      }
      fresh.push(episode);
    }
    return fresh.map((episode) => ({
      key: episode.key,
      // the episode's own box id (`'unknown'` when the store had none) — see the note above.
      machineId: episode.machineId,
      providerId: episode.providerId,
      providerLabel: adapterDisplayName(episode.providerId, adapterForFn) || String(episode.providerId || ''),
      accountKey: labels.keyFor(episode.identityRef),
      accountLabel: labels.labelFor(episode.identityRef),
      limitKind: episode.limitKind,
      resetsAtMs: episode.resetsAtMs,
      resetDisplay: episode.resetText || '',
      // The confirm clock rides each row, so a caller (refusal evidence) can show
      // how old the episode's newest confirmation is.
      confirmedAt: episode.confirmedAt,
      confirmAgeMs: Math.max(0, at - (Number.isFinite(episode.confirmedAt) ? episode.confirmedAt : at)), // a backwards clock jump is age 0, never negative
      // the episode's own open time — the store's `at`, the clock of its first fact —
      // so a lane-create refusal can say how long the episode has been open (`ageMs`), not just how long
      // since its last confirmation. Additive; a non-finite store clock serves `null`, never an invented
      // age. The row-key pin and the identity fixtures carry it too.
      openedAt: Number.isFinite(episode.at) ? episode.at : null,
      // a later successful turn end means the box works for this provider now, so placement
      // stops filtering on this episode — but the episode itself stays listed for its member.
      disprovedAtMs: typeof disprovedAtFor === 'function' ? disprovedAtFor(episode) : null,
      // `ui`, `state` and `skipReason` ride each session row; all three are null
      // before any read / any resume, so a fresh episode never invents an outcome.
      sessions: episode.sessions.map((id) => ({ ctmSessionId: id, kind: kindOf(id), ...views.viewFor(episode.key, id) })),
    }));
  };
}

/** The thin lazy facade the composer calls `episodes.x(...)` through, so every call resolves the
 * episode store on FIRST USE — the store captures `machineId` at construction, which must not happen
 * before the boot wiring mints the instance identity. Seven one-line forwards, in a module-level factory
 * so `createUsageLimitService` keeps its own-line budget.
 * @param {() => object} getStore
 */
function lazyEpisodeFacade(getStore) {
  const forward = (name) => (...args) => getStore()[name](...args);
  return {
    noteFact: forward('noteFact'),
    noteRecovered: forward('noteRecovered'),
    noteIdentity: forward('noteIdentity'),
    noteOwnerResume: forward('noteOwnerResume'),
    list: forward('list'),
    get: forward('get'),
    clearSignalFor: forward('clearSignalFor'),
  };
}

/** the claim the wait path returns for a session sitting on a usage limit — the one
 * `session._blockingDialog` shape the lane/EM ledger row is built from. The episode's display facts are
 * normalised HERE (a non-string provider or kind is null, a non-finite reset is null), so the claim
 * never carries a raw screen value. PURE.
 * @param {string} episodeKey
 * @param {{providerId?:*, limitKind?:*, resetsAtMs?:*}} fact
 * @param {string} line
 */
function usageLimitClaim(episodeKey, fact, line) {
  return {
    dialogKind: 'usage_limit',
    episodeKey,
    providerId: fact.providerId === undefined || fact.providerId === null ? null : String(fact.providerId),
    limitKind: fact.limitKind === undefined || fact.limitKind === null ? null : String(fact.limitKind),
    resetsAtMs: Number.isFinite(Number(fact.resetsAtMs)) ? Number(fact.resetsAtMs) : null,
    line,
  };
}

/**
 * The one address shape a caller may still spell literally: the opaque identity hash itself (64 hex
 * chars). New callers address an account by its `accountKey` (see `keyFor`) — the hash is kept working
 * only so a client that already round-tripped one does not break.
 */
const IDENTITY_REF_RE = /^[0-9a-f]{64}$/i;

/** The ACCOUNT DISPLAY-LABEL bookkeeping, whole — the owner's own stored
 * label per identity ref (the EXISTING settings table, `LABEL_PREFIX`) plus first-seen numbering
 * ("Account 1/2/…") for the refs the owner never named. A module-level factory (like
 * `createSessionViews`) so `createUsageLimitService` keeps its own-line budget; no raw identity ref
 * ever leaves the module.
 * `list()` serves `accountKey` — the first-seen ordinal as a STRING (`'1'`, `'2'`, …), i.e. the
 * same order that produces "Account N" — and `set()` accepts that key, resolving it back to the ref
 * here. The raw hash is never served, so the rename control is addressable without disclosing an
 * identity. A caller that still holds a bare 64-hex hash keeps working (compatibility).
 * @param {{getSetting: Function|null, setSetting: Function|null, reportError: Function}} deps
 */
function createAccountLabels({ getSetting, setSetting, reportError }) {
  // identityRef -> its 1-based first-seen position (the "Account N" a reader sees).
  const accountIndex = new Map();

  /** Remember a ref's first-seen position (`unknown` is not an account). */
  function remember(ref) {
    if (!ref || ref === 'unknown' || accountIndex.has(ref)) return;
    accountIndex.set(ref, accountIndex.size + 1);
  }

  /** The ref's first-seen ordinal as a string ('' for `unknown`/absent — an unaddressable account). */
  function keyFor(ref) {
    if (!ref || ref === 'unknown') return '';
    remember(ref); // a key is only ever minted by a served row, so mint it here rather than require order
    const index = accountIndex.get(ref);
    return index === undefined ? '' : String(index);
  }

  /** The ref an already-minted `accountKey` names, or '' when no served row ever used that ordinal. */
  function refForKey(key) {
    const index = Number(key);
    if (!Number.isInteger(index) || index <= 0) return '';
    for (const [ref, position] of accountIndex) {
      if (position === index) return ref;
    }
    return '';
  }

  /** Resolve a caller's address — an `accountKey` first, else a bare identity hash — to a ref, or ''. */
  function resolveAddress(address) {
    const raw = String(address == null ? '' : address).trim();
    if (!raw) return '';
    const byKey = refForKey(raw);
    if (byKey) return byKey;
    return IDENTITY_REF_RE.test(raw) ? raw : '';
  }

  /** The owner's stored label for a ref, or '' when there is none / it is unreadable. */
  function readLabel(identityRef) {
    if (!getSetting) return '';
    try {
      const value = getSetting(LABEL_PREFIX + identityRef, '');
      return typeof value === 'string' ? value : '';
    } catch (error) {
      // REPORT-worthy but non-fatal: an unreadable label row falls back to the numeric name.
      reportError('usage-limit:label-read', error, { identityRef });
      return '';
    }
  }

  /** The display label for a ref: the owner's own, else "Account N" in first-seen order. */
  function labelFor(identityRef) {
    if (!identityRef || identityRef === 'unknown') return 'Unknown account';
    const custom = readLabel(identityRef);
    if (custom) return custom;
    remember(identityRef);
    return `Account ${accountIndex.get(identityRef)}`;
  }

  /** Store a display label for the account a caller ADDRESSES (an `accountKey`, else a bare hash). */
  function set(address, label) {
    // A missing/blank address is a malformed request (the route's own `[^/]+` capture cannot supply
    // one); a non-blank address that resolves to nothing is an UNKNOWN ACCOUNT, which is a 404.
    if (address === undefined || address === null || String(address).trim() === '') {
      return { ok: false, status: 400, code: 'identity_ref_required' };
    }
    const identityRef = resolveAddress(address);
    if (!identityRef) return { ok: false, status: 404, code: 'account_not_found' };
    const clean = String(label == null ? '' : label).replace(/\s+/g, ' ').trim().slice(0, LABEL_MAX_CHARS);
    try {
      if (setSetting) setSetting(LABEL_PREFIX + identityRef, clean);
    } catch (error) {
      // REPORT: the label write failed — the caller must see it rather than a silent success.
      return { ok: false, status: 500, code: 'label_write_failed', message: (error && error.message) || 'label write failed' };
    }
    return { ok: true, label: clean };
  }

  return { remember, readLabel, labelFor, keyFor, refForKey, set };
}

/** the episode-change FAN-OUT, whole — the subscriber registry, the per-episode clear
 * signal and the notify loop. A module-level factory (like `createSessionViews`) so
 * `createUsageLimitService` keeps its own-line budget.
 * The service's private store `onChange` feeds `notify` AFTER its own bookkeeping, so a subscriber can
 * never change what the store records — it only observes `opened` / `member` / `cleared`. A `cleared`
 * event is enriched with the signal LAST ASKED FOR the episode (`reset` / `account_changed` / `owner`,
 * else `unknown`), because the owner question's close note names WHY the episode ended.
 * @param {Function|null} reportError the service's REPORT sink (`(context, error, meta) => void`)
 */
function createEpisodeChangeHub(reportError) {
  const subscribers = new Set();
  // episodeKey -> the clear signal last asked for that episode.
  const lastClearSignalByKey = new Map();

  /** Fan a store event out to the subscribers, never letting one throw into the store. */
  function notify(event) {
    if (!event || !subscribers.size) return;
    const enriched = event.type === 'cleared'
      ? { ...event, signal: lastClearSignalByKey.get(event.key) || 'unknown' }
      : event;
    for (const fn of Array.from(subscribers)) {
      try {
        fn(enriched);
      } catch (error) {
        // REPORT: a subscriber that throws must never fail the store write that raised the event.
        reportError('usage-limit:episode-change', error, { type: event.type, key: event.key });
      }
    }
  }

  return {
    notify,
    /** the caller asked for `signal` on this episode — remembered for its `cleared` event. */
    noteSignal(key, signal) {
      lastClearSignalByKey.set(key, signal);
    },
    /** Subscribe to the fan-out; returns the unsubscribe function. A non-function is a no-op. */
    subscribe(fn) {
      if (typeof fn !== 'function') return () => {};
      subscribers.add(fn);
      return () => { subscribers.delete(fn); };
    },
  };
}

/** the one `session_diagnostics.event` a durable episode transition writes.
 */
const TRANSITION_EVENT = 'usage-limit-episode';
/** the `session_id` a `stale` / `cleared` row falls back to when the episode names no
 * member. The `session_diagnostics.session_id` column has no FOREIGN KEY (lib/db), so a sentinel is
 * legal — the literal is deliberately not a session id.
 */
const TRANSITION_FALLBACK_SESSION = 'usage-limit';

/** the episode lifecycle log — the console line per `opened` / `cleared` AND, new in the
 * DURABLE row per transition written through the injected `recordDiagnostic(sessionId, event, details)`.
 * The row is what makes a later incident answerable from the database instead of a code reading:
 * after a restart nobody can tell which session opened an episode. It is evidence, NOT state — the
 * store itself is still in-memory, by intent.
 * An episode `cleared` event carries `episode: null` by construction (the store fires it after the
 * episode is deleted), so the display facts are remembered from the `opened` / `member` events under the
 * episode key — NEVER an identity ref, an account key/label, an email or raw screen text.
 * `lineHash` is a hash, so it is safe.
 * The store fires `opened` / an inserting `member` BEFORE it adds the member and a departing `member`
 * (and the final `cleared`) AFTER it removes one, so the raw set size is one short on the way in and
 * exact on the way out (lib/program/usage-limit-owner.js notes the same ordering). The count below is
 * reconciled against the last remembered one, so it is right on both.
 * Only `opened` / `member` / `stale` / `cleared` write a row — NOT `confirmed`, which fires on every
 * re-read of a still-open modal (i.e. every tick on a limit menu) and would spam the table.
 * A module-level factory (like `createEpisodeChangeHub`) so `createUsageLimitService` keeps its own-line
 * budget. `log` is the caller's logger (`log.info`), or nothing at all — an absent logger logs nothing.
 * A missing `recordDiagnostic` (a unit test) writes no rows; a THROWING writer is REPORTed, never thrown
 * into the store write that raised the event.
 * @param {{info?: Function}|null} log
 * @param {{recordDiagnostic?: Function|null, reportError?: Function|null, views?: object|null}} [deps]
 */
function createEpisodeTransitionLog(log, deps) {
  const d = deps || {};
  const info = log && typeof log.info === 'function' ? (line) => log.info(line) : null;
  const record = typeof d.recordDiagnostic === 'function' ? d.recordDiagnostic : null;
  const reportError = typeof d.reportError === 'function' ? d.reportError : null;
  // The per-session UI-verdict reader (the wait path's last `readUi`); null when unreadable, never invented.
  const viewStore = d.views && typeof d.views.viewFor === 'function' ? d.views : null;
  // episodeKey -> {providerId, limitKind, resetsAtMs, memberCount, sessionId} as last observed.
  const factsByKey = new Map();

  function writeLine(transition, facts) {
    if (!info) return;
    info(`[usage-limit] episode ${transition} provider=${facts.providerId} kind=${facts.limitKind} `
      + `resetsAtMs=${facts.resetsAtMs === null ? 'null' : facts.resetsAtMs} members=${facts.memberCount} signal=${facts.signal}`);
  }

  // ONE durable row per transition, through the injected session-diagnostics writer.
  function writeRow(sessionId, details) {
    if (!record) return;
    try {
      record(sessionId, TRANSITION_EVENT, details);
    } catch (error) {
      // REPORT: a diagnostics sink that throws must never fail the episode write it observes.
      if (reportError) reportError('usage-limit:transition-row', error, { type: details && details.type });
    }
  }

  // the verdict a row carries. The wait path recorded the session's LAST `readUi` verdict,
  // so a SCREEN fact carries it; a HOOK fact was read off a payload with no screen at all, so its verdict
  // is null — never an invented one. PURE.
  function verdictOf(episodeKey, trigger) {
    if (!viewStore || !trigger || trigger.source === 'hook' || !trigger.ctmSessionId) return null;
    const ui = viewStore.viewFor(episodeKey, trigger.ctmSessionId).ui;
    return typeof ui === 'string' && ui ? ui : null;
  }

  // The trigger-derived fields of a row; every one is null for a `stale`/`cleared` transition (no
  // trigger), so the row SHAPE is constant across types. PURE.
  function triggerFields(episodeKey, trigger) {
    return {
      source: trigger && typeof trigger.source === 'string' ? trigger.source : null,
      verdict: verdictOf(episodeKey, trigger),
      lineIndex: trigger && Number.isInteger(trigger.lineIndex) ? trigger.lineIndex : null,
      lineHash: trigger && typeof trigger.lineHash === 'string' ? trigger.lineHash : null,
    };
  }

  /** The row body: the twelve contracted keys, no identity ref, account key/label or email. PURE. */
  function rowOf(type, episodeKey, facts, signal, sessionId, trigger) {
    return {
      type,
      episodeKey,
      providerId: facts.providerId,
      limitKind: facts.limitKind,
      resetsAtMs: facts.resetsAtMs,
      memberCount: facts.memberCount,
      signal,
      triggerSessionId: sessionId,
      ...triggerFields(episodeKey, trigger),
    };
  }

  // the session a `stale`/`cleared` row names — the episode's first remaining member, else
  // the first session the episode ever held, else the literal sentinel. PURE.
  function memberSessionOf(episode, remembered) {
    const sessions = episode && Array.isArray(episode.sessions) ? episode.sessions : [];
    return (sessions.length && sessions[0]) || remembered || TRANSITION_FALLBACK_SESSION;
  }

  const EMPTY_FACTS = { providerId: '', limitKind: '', resetsAtMs: null, memberCount: 0, sessionId: null };

  return {
    /** Fold one store change into the log: remember the display facts, log a line and write one row. */
    observe(event) {
      if (!event || !event.key) return;
      if (event.type === 'cleared') {
        const remembered = factsByKey.get(event.key) || null;
        factsByKey.delete(event.key);
        const facts = remembered || EMPTY_FACTS;
        // The hub's signal is the clear signal LAST ASKED FOR; an episode whose member simply recovered
        // was never asked for one (`unknown`) and reads as `no_members` here.
        const signal = event.signal && event.signal !== 'unknown' ? String(event.signal) : 'no_members';
        const sessionId = memberSessionOf(event.episode, facts.sessionId);
        writeLine('cleared', { ...facts, signal });
        writeRow(sessionId, rowOf('cleared', event.key, facts, signal, sessionId, null));
        return;
      }
      if (event.type === 'stale') {
        const facts = factsByKey.get(event.key) || EMPTY_FACTS;
        const sessionId = memberSessionOf(event.episode, facts.sessionId);
        writeRow(sessionId, rowOf('stale', event.key, facts, 'stale', sessionId, null));
        return;
      }
      if (event.type !== 'opened' && event.type !== 'member') return; // `confirmed` never writes
      const episode = event.episode;
      if (!episode) return;
      const size = episode.members instanceof Set ? episode.members.size : 0;
      const before = factsByKey.get(event.key);
      // `size` equals the prior count on an insert (the member is not added yet) and is one less on a
      // departure (it is already removed), so `+1` only when nothing left.
      const memberCount = before && size < before.memberCount ? size : size + 1;
      const trigger = event.trigger || null;
      const facts = {
        providerId: String(episode.providerId || ''),
        limitKind: String(episode.limitKind || ''),
        resetsAtMs: Number.isFinite(Number(episode.resetsAtMs)) ? Number(episode.resetsAtMs) : null,
        memberCount,
        // The episode's FIRST session, for a later `stale`/`cleared` row (a cleared event has no episode).
        sessionId: (before && before.sessionId) || (trigger && trigger.ctmSessionId) || null,
      };
      factsByKey.set(event.key, facts);
      // Only a JOIN carries a trigger (the store attaches one in `noteFact`); the departure `member`
      // event carries none and writes no row — its membership change is folded into `memberCount`.
      if (event.type === 'opened') {
        writeLine('opened', { ...facts, signal: 'opened' });
        writeRow(facts.sessionId || TRANSITION_FALLBACK_SESSION, rowOf('opened', event.key, facts, null, facts.sessionId, trigger));
      } else if (trigger) {
        writeRow(trigger.ctmSessionId || TRANSITION_FALLBACK_SESSION, rowOf('member', event.key, facts, null, trigger.ctmSessionId, trigger));
      }
    },
  };
}

/** is the served-disproves behaviour on? The registered flag (`lib/env-flags.js`) reads
 * default ON; a flags object that predates it (a unit-test stub) also reads ON, so the composer never
 * throws on an older injection. One module-level line keeps `createUsageLimitService` inside its budget.
 */
function servedDisprovesOn(flags) {
  return typeof flags.usageLimitServedDisprovesEnabled === 'function'
    ? flags.usageLimitServedDisprovesEnabled() === true
    : true;
}

/** the provider's last successful turn end when it is LATER than the episode's own fact —
 * the evidence that disproves a stale episode for placement — else null. A served time at or before the
 * fact disproves nothing, and an unreadable time (NaN/Infinity) is never `> at`.
 * @param {{at?: number}} episode a store row
 * @param {number|undefined} servedAtMs the provider's newest `lastServedAtByProvider` value
 */
function disprovedAtMsOf(episode, servedAtMs) {
  const served = Number(servedAtMs);
  const at = Number(episode && episode.at);
  return Number.isFinite(served) && served > at ? served : null;
}

/** the per-provider "newest successful turn end on this box" evidence — `note(providerId,
 * atMs)` records a turn `Stop` (never a `StopFailure`) — and the reader that turns it into a served row's
 * `disprovedAtMs` (`null` unless the flag is on AND the success is LATER than the episode's own fact).
 * Module-level (this file's factory pattern) so `createUsageLimitService` keeps its own-line budget.
 * @param {object} flags lib/env-flags reader (usageLimitServedDisprovesEnabled)
 * @returns {{note: (providerId: string, atMs: number) => void, disprovedAtFor: (episode: object) => (number|null)}}
 */
function createServedTurnLog(flags) {
  const lastServedAtByProvider = new Map();
  return {
    note(providerId, atMs) { lastServedAtByProvider.set(providerId, atMs); },
    disprovedAtFor: (episode) => (servedDisprovesOn(flags)
      ? disprovedAtMsOf(episode, lastServedAtByProvider.get(episode.providerId))
      : null),
  };
}

/** wire the lifecycle log onto the episode-change fan-out, so a `cleared` line carries the
 * clear signal the hub enriched. A module-level helper so the composer keeps its own-line budget.
 */
function wireEpisodeTransitionLog(changes, log, deps) {
  const transitions = createEpisodeTransitionLog(log, deps);
  changes.subscribe((event) => transitions.observe(event));
}

/** the transition log's deps, built in ONE module-level call so
 * `createUsageLimitService` changes only its single wiring line. `recordDiagnostic` is the server's
 * `session_diagnostics` writer (`wsOutbound.recordSessionDiagnostic`, server/init/03.js); `reportError`
 * is the service's REPORT sink; `views` is the per-session UI-verdict store the wait path already
 * records into (`views.viewFor(...).ui`), so a screen fact's verdict rides through and a hook fact's is
 * null. PURE.
 * @param {object} d the composer deps
 * @param {Function|null} reportError
 * @param {object} views
 */
function episodeTransitionDeps(d, reportError, views) {
  return {
    recordDiagnostic: typeof d.recordDiagnostic === 'function' ? d.recordDiagnostic : null,
    reportError,
    views,
  };
}

/**
 * The three injected values this factory has no sensible default for: the flag reader, the quiet
 * bound and the registered sleep. Validated HERE, outside the composer, so `createUsageLimitService`
 * keeps its own-line budget while a missing injection still fails loudly.
 * @param {object} d
 * @returns {{flags: object, dialogQuietMs: number, delay: (ms: number) => Promise<void>}}
 */
function requireInjectedDeps(d) {
  const flags = d.flags;
  if (!flags || typeof flags.usageLimitEnabled !== 'function') {
    throw new TypeError('createUsageLimitService requires a flags module (lib/env-flags)');
  }
  const dialogQuietMs = Number(d.dialogQuietMs);
  if (!(dialogQuietMs > 0)) {
    throw new TypeError('createUsageLimitService requires dialogQuietMs (lib/blocking-dialog.js#DIALOG_QUIET_MS)');
  }
  if (typeof d.delay !== 'function') {
    throw new TypeError('createUsageLimitService requires delay (lib/agent-cli-update-wait.js#defaultSleep)');
  }
  return { flags, dialogQuietMs, delay: d.delay };
}

/** Compose the usage-limit service from injected server deps.
 * @param {{
 *   now?: () => number,
 * machineId?: string|(() => string), // a getter is allowed: the id is read on first use
 *   timeZone?: string,
 *   flags: object,                   // lib/env-flags (usageLimitEnabled / usageLimitAutoResetEnabled / …)
 *   dialogQuietMs: number,           // lib/blocking-dialog.js#DIALOG_QUIET_MS (injected: see the note above)
 *   delay: (ms: number) => Promise<void>,  // lib/agent-cli-update-wait.js#defaultSleep (injected)
 *   adapterFor?: (providerId: string) => object|null,
 *   getSession: (id: string) => object|null,
 *   // The server's read is async (mirror text + composer rows, buildReadScreen); it is awaited.
 *   readScreen: (session: object) => {text: string, rows: Array|null} | Promise<{text: string, rows: Array|null}>,
 *   writeKey: (id: string, key: 'esc'|'enter') => void,
 *   submitPrompt: (id: string, text: string) => void,
 *   ownerHoldOf?: (id: string) => number|null,
 *   restoreSession?: (id: string) => Promise<void>,
 *   waitRepaint?: (id: string, ms: number) => Promise<void>,
 *   providerOf: (session: object) => string|null,
 *   kindOf?: (id: string) => 'coordinator'|'lane'|'worker'|'other',
 *   runCommand?: Function,           // the ledgered execFile-shaped launcher, for probeIdentity
 *   env?: object,
 *   getSetting?: (key: string, fallback: any) => any,
 *   setSetting?: (key: string, value: any) => void,
 *   report?: (context: string, error: Error, meta?: object) => void,  // the server's error sink
 * log?: {info: (line: string) => void}, // the episode lifecycle log; console when absent
 *   recordDiagnostic?: (sessionId: string, event: string, details: object) => void, // the server's
 *   // session_diagnostics writer (wsOutbound.recordSessionDiagnostic): ONE durable
 *   // row per `opened`/`member`/`stale`/`cleared` transition; absent (tests) writes no rows.
 * }} deps
 */
function createUsageLimitService(deps) {
  const d = deps || {};
  const now = typeof d.now === 'function' ? d.now : () => Date.now();
  const { flags, dialogQuietMs, delay } = requireInjectedDeps(d);
  const adapterForFn = typeof d.adapterFor === 'function' ? d.adapterFor : defaultAdapterFor;
  const getSession = typeof d.getSession === 'function' ? d.getSession : () => null;
  const readScreenForSession = typeof d.readScreen === 'function' ? d.readScreen : () => ({ text: '', rows: null });
  const providerOfSession = typeof d.providerOf === 'function' ? d.providerOf : () => null;
  const kindOf = typeof d.kindOf === 'function' ? d.kindOf : () => 'other';
  const runCommand = typeof d.runCommand === 'function' ? d.runCommand : null;
  const probeEnv = d.env;
  const getSetting = typeof d.getSetting === 'function' ? d.getSetting : null;
  const setSetting = typeof d.setSetting === 'function' ? d.setSetting : null;
  const timeZone = d.timeZone || Intl.DateTimeFormat().resolvedOptions().timeZone;
  // The REPORT sink (S.errorSink in production; absent in a unit test): every `// REPORT:` routes here.
  const report = typeof d.report === 'function' ? d.report : null;

  function reportError(context, error, meta) {
    if (!report) return;
    try {
      report(context, error, meta);
    } catch {
      /* expected: a reporting sink that throws must never fail the sweep it is reporting on */
    }
  }

  // Sessions that produced a HOOK fact: a hook fact outranks a screen fact for the same turn,
  // so a screen read is refused for them until the next turn start clears the flag.
  const hookFactSessions = new Set();
  // The freshness state + one-shot `stale` guard, in their own factory.
  const screenLines = createScreenLineTracker();
  // The last authoritative turn start per session (the "no turn started since the screen went quiet" rule).
  const lastTurnStartAt = new Map();
  // observeTurn waiters: sessionId -> Set<resolveTrue>.
  const turnWaiters = new Map();
  // Identity ref per provider id (an opaque hash; the raw identity never reaches this module).
  const identityRefByProvider = new Map();
  const lastProbeAtByProvider = new Map();
  const probeInFlight = new Set();
  // per-provider `Stop` evidence + its `disprovedAtMs` reader, in a module-level factory.
  const servedTurns = createServedTurnLog(flags);
  // the account display labels, in their own factory (see `createAccountLabels`).
  const labels = createAccountLabels({ getSetting, setSetting, reportError });
  // At most one in-flight `resumeEpisode` per episode key (resume_in_progress).
  const resumingEpisodes = new Set();
  // Tombstones so a cleared key answers 409 episode_cleared, not 404 episode_not_found.
  const clearedKeys = new Set();
  let lastTickAt = 0;
  // The per-session view rows the list serves beside `kind`.
  const views = createSessionViews();
  // the episode-change fan-out (owner questions + per-episode clear signal), own factory.
  const changes = createEpisodeChangeHub(reportError);
  // the lifecycle log rides the same fan-out AND writes one durable session_diagnostics row per transition (recordDiagnostic; views supplies the screen fact's verdict).
  wireEpisodeTransitionLog(changes, d.log && typeof d.log.info === 'function' ? d.log : console, episodeTransitionDeps(d, reportError, views));

  function noteClearedKey(key) {
    clearedKeys.add(key);
    if (clearedKeys.size > CLEARED_KEYS_MAX) {
      const oldest = clearedKeys.values().next().value;
      if (oldest !== undefined) clearedKeys.delete(oldest);
    }
  }

  // The box's own machine id is part of every episode key, captured ONCE by the episode store and
  // resolved lazily on FIRST USE (the boot wiring mints the identity after this service is built).
  const machineIdOf = typeof d.machineId === 'function' ? d.machineId : () => d.machineId;
  let _episodes = null;

  function store() {
    if (!_episodes) {
      _episodes = createUsageLimitEpisodes({
        now,
        machineId: machineIdOf(),
        onChange: (event) => {
          if (!event) return;
          // A `cleared` event carries `episode: null` by construction (the store fires it after the
          // episode is deleted), so it must be handled BEFORE the episode guard -- otherwise the
          // tombstone is never written and a cleared key answers 404 instead of 409 episode_cleared.
          if (event.type === 'cleared') {
            if (event.key) {
              noteClearedKey(event.key);
              views.forget(event.key); // a cleared episode forgets its per-session view rows
              screenLines.rearm(event.key); // a gone episode forgets its one-shot `stale` flag
            }
            changes.notify(event);
            return;
          }
          if (!event.episode) return;
          const providerId = event.episode.providerId;
          if (event.type === 'opened') {
            // A fresh episode re-probes identity on the NEXT tick, so account_changed is seen promptly.
            lastProbeAtByProvider.delete(providerId);
            if (identityRefByProvider.has(providerId)) {
              // Keep the cached ref, but make sure the first-seen order knows it.
              labels.remember(identityRefByProvider.get(providerId));
            }
          }
          changes.notify(event);
        },
      });
    }
    return _episodes;
  }
  // A thin lazy facade so every `episodes.x(...)` call below resolves the store on first use.
  const episodes = lazyEpisodeFacade(() => store());

  function identityRefOfProvider(providerId) {
    const ref = identityRefByProvider.get(providerId);
    return ref === undefined ? null : ref;
  }

  // Record a fact on the episodes store under the provider's currently-known identity ref. Returns
  // the episode key, or null when the store refused it. `opts.fresh === false` marks a non-confirming
  // re-read: the store keeps the episode but does not move its confirm clock.
  function recordFact(ctmSessionId, fact, source, opts) {
    const fresh = !opts || opts.fresh !== false;
    const ref = identityRefOfProvider(fact.providerId);
    if (ref) labels.remember(ref);
    const key = episodes.noteFact(ctmSessionId, fact, ref, { fresh });
    // A FRESH fact on an episode already reported `stale` re-arms the one-shot, so a
    // re-confirmed episode that later lapses reports `stale` exactly once more.
    if (key && fresh) screenLines.rearm(key);
    if (source === 'hook') hookFactSessions.add(ctmSessionId);
    return key;
  }

  /** the wait path asks this FIRST, before the generic dialog/lane-menu paths. Returns the
   * typed fact (`{dialogKind:'usage_limit', episodeKey, line}`) or null, in which case the
   * session keeps today's generic path byte-for-byte.
   * @param {{id: string}} session
   * @param {{text: string, rows: Array|null}} screen
   * @param {number} quietMs ms since the session last produced output
   */
  function onScreenQuiet(session, screen, quietMs) {
    if (!flags.usageLimitEnabled()) return null;
    const sessionId = session && session.id;
    if (!sessionId) return null;
    const quiet = Number(quietMs);
    if (!(quiet >= dialogQuietMs)) return null;
    // A hook fact already claimed this session's turn — a screen repaint must not overwrite it.
    if (hookFactSessions.has(sessionId)) return null;
    // The screen must not have been preceded by a turn start inside the quiet window.
    const startedAt = lastTurnStartAt.get(sessionId);
    if (startedAt !== undefined && now() - startedAt < quiet) return null;

    const adapter = adapterForFn(providerOfSession(session));
    if (!adapter || typeof adapter.readUi !== 'function' || typeof adapter.factFromScreen !== 'function') return null;

    let ui = null;
    try {
      ui = adapter.readUi(screen);
    } catch (error) {
      // REPORT: an adapter that throws on a screen reads as "no honest verdict" — never a fact.
      reportError('usage-limit:read-ui', error, { sessionId });
      return null;
    }
    // "readUi is not busy": the adapters fold both a running turn and an unreadable screen into
    // `unknown`, which is the one state a fact is never taken from.
    // The wait path is where the session's UI verdict is seen, so record it here — including an
    // `unknown` — and the list can serve the last-honest read without a second one.
    views.rememberUi(sessionId, ui);
    // a claim requires a verdict the adapter declares as blocking. A verdict it does not
    // declare (an unreadable / busy `unknown`) is never a claim screen. A `composer` verdict the adapter
    // DOES declare is admitted here and then gated by POSITION below — the limit message must be the
    // last paragraph above the prompt row — so a stale limit line still in the tail opens no episode.
    if (!claimVerdictAccepts(adapter, ui)) return null;

    let fact = null;
    try {
      fact = adapter.factFromScreen(screen, now(), { timeZone });
    } catch (error) {
      // REPORT: a fact-from-screen that throws is not a fact.
      reportError('usage-limit:fact-from-screen', error, { sessionId });
      return null;
    }
    if (!fact) return null;
    // A `composer` verdict is a claim ONLY when the limit message is the LAST
    // paragraph above the composer prompt row (`fact.lastParagraph`, decided purely by the adapter). A
    // genuine limit "sits at its composer" with its message directly above the prompt (a past
    // evidence), so a composer claim is kept; a STALE line has newer output painted below it, so the
    // message is no longer the last paragraph and is not evidence of the current state. The adapter
    // reports the verdict; a positive "not the last paragraph" (`lastParagraph === false`) is what
    // refuses the claim — an adapter that predates the field keeps today's behaviour. Line freshness
    // over time is the screen-line tracker's job — a repeated read of the same screen still re-confirms the same
    // episode, which is what keeps a real limit's wait card alive across ticks.
    if (ui.ui === 'composer' && fact.lastParagraph === false) return null;
    // A composer re-read of the SAME line is not new output, so it re-confirms the
    // wait card (the claim is still returned) but does NOT refresh the episode's confirm clock.
    const fresh = screenLines.isFresh(sessionId, fact, ui);
    screenLines.remember(sessionId, fact);
    const episodeKey = recordFact(sessionId, fact, 'screen', { fresh });
    if (!episodeKey) return null;
    // the claim carries the episode's own display facts (see `usageLimitClaim`), so the
    // wait path can put them on `session._blockingDialog` without a second lookup.
    return usageLimitClaim(episodeKey, fact, excerptLineOf(fact, adapterForFn));
  }

  /** hand a hook payload to the provider's adapter. A `factFromHook` fact wins over a screen
   * fact for the same session; a `selfContinueFromHook` notification means the session continued on
   * its own and has recovered.
   * @returns {{episodeKey?: string, line?: string, recovered?: boolean}|null}
   */
  function onHook(providerId, ctmSessionId, route, payload) {
    if (!flags.usageLimitEnabled()) return null;
    if (!ctmSessionId) return null;
    const adapter = adapterForFn(providerId);
    if (!adapter) return null;
    if (typeof adapter.factFromHook === 'function') {
      let fact = null;
      try {
        fact = adapter.factFromHook({ route, payload, at: now() }, { timeZone });
      } catch (error) {
        // REPORT: a hook payload the adapter cannot read is not a fact.
        reportError('usage-limit:fact-from-hook', error, { providerId, ctmSessionId, route });
        fact = null;
      }
      if (fact) {
        const episodeKey = recordFact(ctmSessionId, fact, 'hook');
        return { episodeKey, line: excerptLineOf(fact, adapterForFn) };
      }
    }
    if (typeof adapter.selfContinueFromHook === 'function') {
      let self = false;
      try {
        self = adapter.selfContinueFromHook({ route, payload }) === true;
      } catch (error) {
        // REPORT: an unreadable self-continue verdict is not evidence of a self-continue.
        reportError('usage-limit:self-continue-hook', error, { providerId, ctmSessionId, route });
        self = false;
      }
      if (self) {
        episodes.noteRecovered(ctmSessionId);
        hookFactSessions.delete(ctmSessionId);
        return { recovered: true };
      }
    }
    return null;
  }

  /** The authoritative turn start: the session recovered, and any `observeTurn` waiter resolves. */
  function onTurnStarted(ctmSessionId) {
    if (!ctmSessionId) return;
    episodes.noteRecovered(ctmSessionId);
    hookFactSessions.delete(ctmSessionId);
    lastTurnStartAt.set(ctmSessionId, now());
    const waiters = turnWaiters.get(ctmSessionId);
    if (waiters) {
      turnWaiters.delete(ctmSessionId);
      for (const resolve of waiters) resolve(true);
    }
  }

  /** a CTM session that ended leaves its usage-limit episode (the store drops the
   * member, deleting the episode when it was the last one), and every per-session map is forgotten.
   * Called once from `_destroySession`; it arms no timer and never throws.
   */
  function onSessionEnd(ctmSessionId) {
    if (!ctmSessionId) return;
    episodes.noteRecovered(ctmSessionId);
    hookFactSessions.delete(ctmSessionId);
    screenLines.forgetSession(ctmSessionId);
    lastTurnStartAt.delete(ctmSessionId);
    views.forgetSession(ctmSessionId);
  }

  /** The ONE hook entry point -- the ingress cluster owns no
   * routing of its own, it only forwards the payload it already receives (lib/api/ingress.js keeps a
   * one-line guarded call at each of its two hook sites). `providerId` is the caller's seam label
   * (`claude-code`, `codex`): this module asks `adapterFor(providerId)` and treats a null adapter as
   * "not ours", so a provider with no adapter is untouched. A missing `ctm_id` is not our
   * session (the hooks ride sessions CTM launched) and a turn START is the authoritative recovery
   * signal. Best-effort by contract: the service never throws into the hook it rides.
   * The event name is read through `hookEventNameOf` (`hook_event_name`/`hookEventName`, case-
   * insensitive), so a hook table spelling the field either way reaches the turn-start rule.
   * @returns {{episodeKey?: string, line?: string, recovered?: boolean}|null}
   */
  function observeHook(providerId, route, payload) {
    const ctmSessionId = payload && typeof payload.ctm_id === 'string' ? payload.ctm_id : '';
    if (!ctmSessionId) return null;
    const eventName = hookEventNameOf(payload);
    if (eventName === 'userpromptsubmit') {
      onTurnStarted(ctmSessionId);
      return { recovered: true };
    }
    // a successful turn end (`Stop`, never `StopFailure`) is the newest served evidence.
    if (eventName === 'stop') servedTurns.note(providerId, now());
    return onHook(providerId, ctmSessionId, route, payload);
  }

  /**
   * Resolve true on the next authoritative turn start for `id`, else false after `ms`. The timeout
   * rides the SAME injected `delay` the resumer uses (one registered timer call site in production),
   * so a unit test with a fake delay leaves no real timer pending.
   * @returns {Promise<boolean>}
   */
  function observeTurn(id, ms) {
    if (!id) return Promise.resolve(false);
    return new Promise((resolve) => {
      let settled = false;
      const finish = (value) => {
        if (settled) return;
        settled = true;
        const waiters = turnWaiters.get(id);
        if (waiters) {
          waiters.delete(finish);
          if (waiters.size === 0) turnWaiters.delete(id);
        }
        resolve(value);
      };
      let waiters = turnWaiters.get(id);
      if (!waiters) {
        waiters = new Set();
        turnWaiters.set(id, waiters);
      }
      waiters.add(finish);
      delay(Math.max(0, Number(ms) || 0)).then(() => finish(false));
    });
  }

  function sessionsOfEpisode(key) {
    const episode = episodes.get(key);
    return episode ? episode.sessions : [];
  }

  // The resumer's own screen read is the other place a session's UI verdict is seen. Recording it
  // here (one extra `readUi` on a read the resumer was making anyway; `readUi` is a pure parse) keeps
  // the served `ui` honest for a session the wait path has not looked at since.
  function recordScreenUi(ctmSessionId, session, screen) {
    const adapter = adapterForFn(providerOfSession(session));
    if (!adapter || typeof adapter.readUi !== 'function') return;
    try {
      views.rememberUi(ctmSessionId, adapter.readUi(screen));
    } catch (error) {
      // REPORT: a read that throws leaves the last honest verdict in place — never invents one.
      reportError('usage-limit:read-ui-record', error, { ctmSessionId });
    }
  }

  const resumer = createUsageLimitResumer({
    readScreen: async (id) => {
      const session = getSession(id);
      const screen = session ? await readScreenForSession(session) : { text: '', rows: null };
      recordScreenUi(id, session, screen);
      return screen;
    },
    writeKey: d.writeKey,
    submitPrompt: d.submitPrompt,
    now,
    delay,
    ownerHoldOf: d.ownerHoldOf,
    restoreSession: d.restoreSession,
    waitRepaint: d.waitRepaint,
    observeTurn,
    adapterFor: adapterForFn,
    providerOf: (id) => {
      const session = getSession(id);
      return session ? providerOfSession(session) : null;
    },
    kindOf,
    sessionsOfEpisode,
  });

  // One identity probe per provider, at most once per IDENTITY_POLL_MS, only while an episode for
  // that provider is open. The probe result feeds the store's `noteIdentity` (account_changed).
  function maybeProbeIdentity(providerId, at) {
    const adapter = adapterForFn(providerId);
    if (!adapter || typeof adapter.probeIdentity !== 'function') return;
    const last = lastProbeAtByProvider.get(providerId);
    if (last !== undefined && at - last < IDENTITY_POLL_MS) return;
    if (probeInFlight.has(providerId)) return;
    lastProbeAtByProvider.set(providerId, at);
    probeInFlight.add(providerId);
    Promise.resolve()
      .then(() => adapter.probeIdentity({ runCommand, env: probeEnv }))
      .then((result) => {
        const ref = result && typeof result.identityRef === 'string' ? result.identityRef : null;
        identityRefByProvider.set(providerId, ref);
        labels.remember(ref);
        episodes.noteIdentity(providerId, ref);
      })
      .catch(() => {
        // expected: a failed probe is not an answer — account_changed simply does not fire on it
        // (the store already treats a null/absent ref as "not a change").
        identityRefByProvider.set(providerId, null);
        episodes.noteIdentity(providerId, null);
      })
      .finally(() => probeInFlight.delete(providerId));
  }

  /**
   * The throttled sweep: nothing with no open episode, and at most one real run per TICK_MIN_MS.
   */
  function tick() {
    if (!flags.usageLimitEnabled()) return;
    const open = episodes.list();
    if (open.length === 0) return;
    const at = now();
    if (at - lastTickAt < TICK_MIN_MS) return;
    lastTickAt = at;

    const providers = new Set(open.map((episode) => episode.providerId));
    for (const providerId of providers) maybeProbeIdentity(providerId, at);

    for (const episode of open) {
      const signal = episodes.clearSignalFor(episode.key);
      if (!signal) continue;
      if (signal.signal === 'owner') continue; // the API's alone
      if (signal.signal === 'reset' && !flags.usageLimitAutoResetEnabled()) continue;
      if (signal.signal === 'account_changed' && !flags.usageLimitAutoAccountEnabled()) continue;
      // Fire-and-forget: `tick()` is synchronous (it rides the reconcile timer) but `resume` is async, so
      // the rejection is caught here rather than surfacing as an unhandled rejection off a timer.
      const pending = resume(episode.key, { signal: signal.signal, requestedBy: 'auto' });
      if (pending && typeof pending.catch === 'function') {
        pending.catch((error) => reportError('usage-limit:auto-resume', error, { episodeKey: episode.key, providerId: episode.providerId }));
      }
    }
  }

  /** "Resume all" for one episode. Refusals: 404 episode_not_found · 409 episode_cleared ·
   * 409 resume_in_progress.
   * @returns {Promise<{ok: boolean, status?: number, code?: string, episodeKey?: string, results?: object[]}>}
   */
  async function resume(key, opts) {
    const options = opts || {};
    const signal = options.signal === undefined ? 'owner' : options.signal;
    const episode = episodes.get(key);
    if (!episode) {
      if (clearedKeys.has(key)) return { ok: false, status: 409, code: 'episode_cleared' };
      return { ok: false, status: 404, code: 'episode_not_found' };
    }
    if (resumingEpisodes.has(key)) return { ok: false, status: 409, code: 'resume_in_progress' };
    // remember WHY this episode is being resumed, so its later `cleared` event can say.
    changes.noteSignal(key, signal);
    if (signal === 'owner') episodes.noteOwnerResume(key);
    resumingEpisodes.add(key);
    // Every member reads `waiting` while the drain runs, then each result folds into its row.
    const members = Array.isArray(episode.sessions) ? episode.sessions.slice() : [];
    views.beginAttempt(key, members);
    try {
      const result = await resumer.resumeEpisode(key, { signal, requestedBy: options.requestedBy });
      for (const one of result.results || []) views.settle(key, one);
      return { ok: true, episodeKey: key, results: result.results };
    } catch (error) {
      // RETHROW: the drain failed as a whole — record it on every member row, then let the caller see it.
      views.fail(key, members, (error && error.code) || 'resume_failed');
      throw error;
    } finally {
      resumingEpisodes.delete(key);
    }
  }

  // The public list view — fresh rows only, the confirm clock on each — in its own factory.
  const list = createPublicList({ episodes, views, labels, changes, screenLines, now, adapterForFn, kindOf, confirmMs: EPISODE_CONFIRM_MS, disprovedAtFor: servedTurns.disprovedAtFor });

  // subscribe to episode `opened` / `member` / `cleared` events (a `cleared` event
  // also carries `signal`). Returns an unsubscribe function; an unknown argument is a no-op.
  // (`createEpisodeChangeHub` owns the registry; this is only the service's own name for it.)
  const onEpisodeChange = (fn) => changes.subscribe(fn);

  return {
    onScreenQuiet,
    onHook,
    observeHook,
    onTurnStarted,
    onSessionEnd,
    observeTurn,
    tick,
    resume,
    list,
    setLabel: labels.set,
    onEpisodeChange,
    // Test seams.
    _episodes: episodes,
    _excerptLineOf: excerptLineOf,
  };
}

module.exports = {
  createUsageLimitService,
  createSessionViews,
  createScreenLineTracker,
  createPublicList,
  createEpisodeChangeHub,
  createEpisodeTransitionLog,
  episodeTransitionDeps,
  createAccountLabels,
  lazyEpisodeFacade,
  claimVerdictAccepts,
  usageLimitClaim,
  buildReadScreen,
  excerptLineOf,
  DEFAULT_BLOCKING_UI_STATES,
  READ_SCREEN_ROWS_TIMEOUT_MS,
  TICK_MIN_MS,
  LABEL_PREFIX,
  LABEL_MAX_CHARS,
  EXCERPT_MAX_CHARS,
  TRANSITION_EVENT,
  TRANSITION_FALLBACK_SESSION,
};
