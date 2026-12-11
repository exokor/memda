'use strict';

// THE PHONE ORIGIN FOLLOWS THE COORDINATOR. A phone origin is a relay name (an alias row) that
// routes to exactly one tunnel of the account at a time. The machine that must hold it is
// the ASSIGNMENT'S COORDINATOR — `assignment.coordinatorIds[0]`, the reading every other consumer
// already uses — and nothing else ever claims.
//
// This module is the reconciler every CTM instance runs. It reads one thing (the population
// assignment) and, only on the coordinator, drives the relay client's two-step claim:
//
//   flag off                                        -> blocked/flag_off
//   coordinatorIds[0] !== self                       -> not_coordinator  (NEVER calls the relay)
//   relay not enrolled on self                        -> blocked/relay_not_enrolled
//   alias already targets self at epoch >= revision   -> held
//   else claim(slug, revision):
//       commit accepted                               -> claimed  (the next tick reports `held`)
//       no_certificate                                -> claiming/certificate_pending (retried)
//       alias_stale_epoch                             -> blocked + latched until the revision moves
// anything else -> blocked with the relay/client code
//
// THE CLAIM IS FENCED BY THE ASSIGNMENT REVISION. A stale epoch is not a transient
// failure to hammer: once the relay says the alias is AHEAD of this machine's authority
// the follow stops calling the relay at all until the assignment revision changes — a lower epoch
// can never win, so retrying would only spin.
//
// PREPARE, THEN COMMIT. The relay client owns the two steps and the client-side
// certificate gate: `alias claim` prepares, obtains THIS box's own certificate for the alias
// hostname, then commits, and it exits 0 only after the commit. `no_certificate` therefore means
// "prepared, not yet committed" — a state that converges on its own, never a visible failure.
//
// The relay client is the workspace package's own CLI, launched with that package's exact
// argument shape (`_spawnClient`: `<clientBin> ... --config
// <tunnel.json> --state <state.json> --policy <settings.json> --instance <id>`) and read through
// its documented exit contract (0 = committed, 2 = relay refusal + `{ok:false, code}`, 3 =
// no certificate + `{ok:false, code:'no_certificate'}`). The run goes through the boot-time spawn
// broker (lib/process-launch) so this 60 s reconciler never forks the multi-GB server on the main
// thread; see `createRelayClient` below.
//
// Every dependency (the assignment reader, this instance's id, the relay client, the policy reader,
// the clock, the logger) is injectable, so a test drives the whole rule table with a fake clock and
// a fake relay client and never spawns a process or reads a real file.

const path = require('node:path');
// The relay client is launched through the boot-time spawn broker (lib/process-launch), the
// repo-sanctioned main-thread launcher: on this 2-4 GB server a native fork from the main thread
// freezes typing, and in a process that never called `startBroker()` this is node's own `execFile`
// unchanged. Same argument shape the workspace package's own setup uses (`ctm-relay-client.js` +
// four explicit paths). The call below keeps its LITERAL name so bin/main-thread-lint.js keeps
// SEEING the launch site (an invisible launch is what that ledger exists to prevent).
const { execFile: launchThroughBroker } = require('./process-launch');

// Default ON in source (`!== '0'`), never via plist or.env. The one truthiness
// parser is lib/env-flags.js; the name is a constant, never a literal, so this read is not a second
// feature surface (the flag's own surface is the population/pull loop in lib/api/phone-auth.js).
const FLAG = 'CTM_RELAY_FOLLOWS_COORDINATOR';
// The relay client's bin override, the SAME flag the workspace package's setup honours.
const FLAG_CLIENT_BIN = 'CTM_RELAY_CLIENT_BIN';

// `slug = settings.phoneOrigin (the workspace package's policy field phoneOrigin, default 'mac'
// for this account)`. The relay policy file carries no `phoneOrigin` field today (see the module's
// report note); the documented default is used, named here once.
const DEFAULT_SLUG = 'mac';

// the pool STANDBY (`coordinatorIds[1]`) registers itself as the relay's STANDBY for the phone name
// when `CTM_RELAY_STANDBY_TAKEOVER` is on, so the relay edge can serve the name from it while the
// coordinator is offline past the relay grace. The flag is read ONLY through lib/env-flags.js (its
// own surface, `relayStandbyTakeoverEnabled()`); this module never reads `process.env` itself.
const STANDBY_FLAG = 'CTM_RELAY_STANDBY_TAKEOVER';

// The one-third-lifetime renewal window the box ACME loop uses (the runtime package's own `acme.js`
// `isDue`), expressed against the alias certificate's own expiry: a standby certificate inside this
// window (or absent) must be re-issued, and re-issuance is possible ONLY inside a standby
// prepare -> commit window. A real `notBefore` is not on the client state row, so the window is the
// conservative 30-day floor of the ~90-day lifetime's third — never narrower, so a renewal is never
// missed.
const STANDBY_RENEW_WINDOW_MS = 30 * 24 * 60 * 60 * 1000;

// Bound the re-opens of the relay's ACME window. A `certificate_pending` round may
// be re-prepared at most once every STANDBY_PENDING_RETRY_MS (2 min) and for at most
// STANDBY_PENDING_DEADLINE_MS (15 min) from its first attempt; after that the round settles
// `blocked/standby_certificate_failed` and stands down for a per-round backoff — 1 h, doubling to
// 12 h. It matters because while a standby window is open the relay edge steers EVERY `acme-tls/1`
// for the alias to the standby, so a window reopened every 60 s would starve the COORDINATOR's own
// renewal until its phone-name certificate expired. The two backoff numbers are the box ACME
// runtime's own (`acme.js:33-34`, `BACKOFF_MIN_MS`/`BACKOFF_MAX_MS`), mirrored
// here so this module stays free of the ACME runtime.
const STANDBY_PENDING_RETRY_MS = 2 * 60 * 1000;
const STANDBY_PENDING_DEADLINE_MS = 15 * 60 * 1000;
const STANDBY_FAILED_BACKOFF_MIN_MS = 1 * 60 * 60 * 1000;
const STANDBY_FAILED_BACKOFF_MAX_MS = 12 * 60 * 60 * 1000;

// The cadence: one minute, the same class as the relay job reconciler.
const FOLLOW_INTERVAL_MS = 60 * 1000;
const LIST_TIMEOUT_MS = 15 * 1000;
// A claim runs ACME issuance, so it gets the workspace package's own enrollment-class budget.
const CLAIM_TIMEOUT_MS = 120 * 1000;
// Both verbs answer with one small JSON line; a runaway client is refused rather than buffered.
const MAX_OUTPUT_BYTES = 1024 * 1024;

const SLUG_RE = /^[a-z0-9][a-z0-9-]{0,30}[a-z0-9]$/;

/** The relay client's default bin: the plugin's own CLI, resolved from this module's location. */
function defaultClientBin() {
  return path.join(__dirname, '..', '..', '..', 'plugins', 'relay', 'bin', 'ctm-relay-client.js');
}

function _flagEnabled(deps) {
  if (typeof deps.flagEnabled === 'function') return deps.flagEnabled() === true;
  return require('./env-flags').boolFlag(FLAG, true) === true;
}

function _clientBinOverride() {
  try {
    const value = require('./env-flags').strFlag(FLAG_CLIENT_BIN, '');
    return typeof value === 'string' && value ? value : '';
  } catch {
    return ''; // expected: no env-flags module (a bare fixture) means no override
  }
}

/**
 * The LAST relay
 * policy this process read, so a machine can state its phone-URL READINESS fact WITHOUT a file read on
 * the manifest path — the manifest is built synchronously (server/parts/47-refresh-session.js) and the
 * readiness builder (lib/phone-url-readiness.js) is sync by contract. It is set on EVERY tick: `_run`
 * reads the policy on EVERY machine, before the coordinator gate (`not_coordinator`), so a standby
 * that never claims still publishes an honest verdict. `undefined` means "never read" and reads as NOT
 * READY (fail-closed: never a guessed `ready`).
 */
let _lastPolicy;

/**
 * The relay policy row (plugins/relay `<dataDir>/relay/settings.json`), or null when unreadable.
 * The reader may answer synchronously or with a promise — the tick already awaits everything, and
 * an async reader keeps the file read off the main thread's sync-api ledger (main-thread-lint).
 */
async function _policy(deps) {
  let value = null;
  try {
    const raw = typeof deps.readPolicy === 'function' ? await deps.readPolicy() : null;
    value = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : null;
  } catch {
    value = null; // expected: an unreadable policy is "not enrolled", never a crash mid-tick
  }
  _lastPolicy = value;
  return value;
}

function _assignment(deps) {
  try {
    const value = typeof deps.readAssignment === 'function' ? deps.readAssignment() : null;
    return value && typeof value === 'object' ? value : null;
  } catch {
    return null; // expected: an unreadable assignment is "no coordinator", so nothing is claimed
  }
}

function _selfId(deps) {
  try {
    const source = deps.selfInstanceId;
    const value = typeof source === 'function' ? source() : source;
    return value === undefined || value === null ? '' : String(value);
  } catch {
    return ''; // expected: an unreadable identity claims nothing
  }
}

/** The coordinator id — the FIRST of `coordinatorIds`, '' when none is assigned. */
function _coordinatorId(assignment) {
  const ids = assignment && Array.isArray(assignment.coordinatorIds) ? assignment.coordinatorIds : [];
  if (!ids.length) return '';
  const first = ids[0];
  return typeof first === 'string' ? first : String(first || '');
}

/** The standby id — the SECOND of `coordinatorIds`, '' when none is assigned. */
function _standbyId(assignment) {
  const ids = assignment && Array.isArray(assignment.coordinatorIds) ? assignment.coordinatorIds : [];
  if (ids.length < 2) return '';
  const second = ids[1];
  return typeof second === 'string' ? second : String(second || '');
}

function _standbyFlagEnabled(deps) {
  if (typeof deps.standbyFlagEnabled === 'function') return deps.standbyFlagEnabled() === true;
  return require('./env-flags').relayStandbyTakeoverEnabled() === true;
}

/**
 * The standby FAILURE ladder: 1 h after the first spent round, doubling on each further
 * spent round, capped at 12 h — the same shape as the box ACME runtime's own order backoff.
 */
function _standbyBackoffMs(failures) {
  const n = Math.max(1, Number(failures) || 1);
  return Math.min(STANDBY_FAILED_BACKOFF_MIN_MS * 2 ** (n - 1), STANDBY_FAILED_BACKOFF_MAX_MS);
}

/**
 * Does this box already hold a FRESH certificate for `hostname`? The running client publishes the
 * alias certificate's expiry in its state file (`src/client.js#aliasStateRows` writes `certNotAfter`),
 * so the follow reads it rather than re-deriving anything; `deps.readClientState` is the test seam.
 * A missing/unreadable file, a row that is absent, or a non-finite expiry all read as DUE — a window
 * opened on the safe side is simply an order the CLI performs, never a validation the relay refuses.
 */
function _clientState(deps) {
  if (typeof deps.readClientState === 'function') {
    try {
      const value = deps.readClientState();
      return Promise.resolve(value && typeof value === 'object' ? value : null);
    } catch {
      return Promise.resolve(null); // expected: an unreadable state file is "no certificate known", never a crash
    }
  }
  try {
    const file = path.join(require('./data-dir').getDataDir(), 'relay', 'client', 'state.json');
    // Async: the follow tick runs on the main thread, and a sync read here is exactly what the
    // main-thread budget lint forbids. The tick already awaits everything.
    return Promise.resolve(require('node:fs').promises.readFile(file, 'utf8')).then(
      (text) => JSON.parse(text),
      () => null, // expected: absent on first boot (before the client ever wrote one)
    );
  } catch {
    return Promise.resolve(null); // expected: no data-dir module (a bare fixture) => no state to read
  }
}

/** True when `hostname`'s certificate is missing or inside its renewal window (see the constant). */
async function _certDue(deps, hostname, nowMs) {
  const state = await _clientState(deps);
  const rows = state && Array.isArray(state.aliases) ? state.aliases : [];
  const row = rows.find((item) => item && String(item.hostname || '').toLowerCase() === String(hostname || '').toLowerCase());
  if (!row) return true; // no row at all: this box holds no certificate for the name yet
  const notAfter = Number(row.certNotAfter);
  if (!Number.isFinite(notAfter)) return true; // present row, no certificate on disk
  return notAfter - nowMs <= STANDBY_RENEW_WINDOW_MS;
}

/** The alias slug: the policy file's `phoneOrigin`, else the documented default. */
function _slug(policy) {
  const raw = policy && typeof policy.phoneOrigin === 'string' ? policy.phoneOrigin.trim().toLowerCase() : '';
  return SLUG_RE.test(raw) ? raw : DEFAULT_SLUG;
}

/** `enabled === true` is enrolment: a box that never consented, or was turned Off, holds nothing. */
function _enrolled(policy) {
  return !!(policy && policy.enabled === true);
}

/** The `{ok:false, code}` a relay client returns, or '' — never a thrown shape. */
function _code(value) {
  if (!value || typeof value !== 'object') return '';
  return typeof value.code === 'string' && value.code ? value.code : '';
}

/** The alias row `GET /v1/aliases` reported for `slug`, or null. */
function _aliasFor(listed, slug) {
  const aliases = listed && Array.isArray(listed.aliases) ? listed.aliases : [];
  return aliases.find((row) => row && String(row.slug || '') === slug) || null;
}

/**
 * The follow reconciler.
 *
 * @param {{ readAssignment?:  => object|null
 *           selfInstanceId?: string|(() => string),
 *           relayClient?: { list: () => Promise<object>, claim: (slug: string, epoch: number) => Promise<object> },
 *           readPolicy?: () => object|null,
 *           flagEnabled?: () => boolean,
 *           now?: () => number,
 *           log?: (...parts: any[]) => void }} deps
 * @returns {{ tick: () => Promise<object>, status: () => object|null }}
 */
function createPhoneOriginFollow(deps = {}) {
  const now = typeof deps.now === 'function' ? deps.now : () => Date.now();
  const log = typeof deps.log === 'function' ? deps.log : () => {};
  const relay = deps.relayClient || null;

  let last = null;
  let inFlight = null;
  // The assignment revision an `alias_stale_epoch` was seen at: while it is unchanged, a
  // lower epoch can never win, so the relay is not called at all.
  let staleRevision = null;
  // The assignment revision a standby REGISTRATION was refused at. Same latch shape
  // as `staleRevision` — a lower/again epoch cannot win, so the relay is not called at the same
  // revision; the next assignment write releases it. This is what bounds a refusal to at most one
  // write per revision (never a retry storm).
  let standbyLatch = null; // { revision, code } — a refusal a same-revision retry cannot win
  // The current standby CERTIFICATE round — one per assignment revision, cleared on
  // a `standby_held` success or a revision change. `firstAt`/`lastAttemptAt` bound the window
  // re-opens (`STANDBY_PENDING_RETRY_MS`, `STANDBY_PENDING_DEADLINE_MS`); `failures`/`standDownUntil`
  // are the failure ladder. It is opened only by a `certificate_pending` result, so a plain relay
  // error keeps today's per-tick retry.
  let standbyRound = null; // { revision, hostname, firstAt, lastAttemptAt, failures, standDownUntil }
  // The current (state, reason) episode: `since` is what makes one break ONE alert.
  let episodeKey = null;
  let episodeSince = 0;

  function _settle(partial) {
    const at = Number(now()) || 0;
    const key = `${partial.state}:${partial.reason || ''}`;
    if (key !== episodeKey) {
      episodeKey = key;
      episodeSince = at;
    }
    // `checkedAt` is the WALL-CLOCK time of this tick, in ISO form, beside the epoch `at`. A
    // reader on another machine cannot apply its own clock to `at` (the two boxes' clocks differ), but
    // an ISO stamp travels as a fact, so `phoneOriginFact` below can say "last checked 4m ago".
    last = { ...partial, at, checkedAt: at > 0 ? new Date(at).toISOString() : null, since: episodeSince };
    return last;
  }

  async function _run() {
    if (!_flagEnabled(deps)) return { state: 'blocked', reason: 'flag_off' };

    const assignment = _assignment(deps);
    const self = _selfId(deps);
    const coordinator = _coordinatorId(assignment);
    const policy = await _policy(deps);
    const slug = _slug(policy);

    // The flagged STANDBY (coordinatorIds[1]) registers itself as the relay's
    // standby for the phone name. It NEVER claims — the coordinator keeps the target — and with the
    // flag off, or self not the standby, this is byte-for-byte the previous path below.
    const standbyId = _standbyId(assignment);
    if (standbyId && standbyId === self && coordinator !== self && _standbyFlagEnabled(deps)) {
      return _runStandby(deps, policy, slug, assignment);
    }

    // Every other machine reports and calls NOTHING. Never a relay round trip off the
    // coordinator — not even the read.
    if (!self || coordinator !== self) return { state: 'not_coordinator', slug };

    if (!_enrolled(policy)) return { state: 'blocked', reason: 'relay_not_enrolled', slug };

    const revision = Number(assignment && assignment.revision) || 0;

    // Latched — the alias is ahead of this machine's authority, and a retry at the same
    // revision cannot win. The next assignment write (a new revision) releases it.
    if (staleRevision !== null && staleRevision === revision) {
      return { state: 'blocked', reason: 'alias_stale_epoch', slug, epoch: revision };
    }

    if (!relay || typeof relay.list !== 'function' || typeof relay.claim !== 'function') {
      return { state: 'blocked', reason: 'relay_unavailable', slug, epoch: revision };
    }

    let listed = null;
    try {
      listed = await relay.list();
    } catch (error) {
      log('[phone-origin-follow] alias list failed:', String((error && error.message) || error));
      return { state: 'blocked', reason: 'relay_unreachable', slug, epoch: revision };
    }
    if (!listed || listed.ok === false) {
      return { state: 'blocked', reason: _code(listed) || 'relay_error', slug, epoch: revision };
    }

    const alias = _aliasFor(listed, slug);
    if (alias && alias.role === 'target' && Number(alias.epoch) >= revision) {
      return { state: 'held', slug, epoch: Number(alias.epoch), hostname: alias.hostname };
    }

    let claim = null;
    try {
      claim = await relay.claim(slug, revision);
    } catch (error) {
      log('[phone-origin-follow] alias claim failed:', String((error && error.message) || error));
      return { state: 'blocked', reason: 'relay_unreachable', slug, epoch: revision };
    }
    if (claim && claim.ok === true) {
      return { state: 'claimed', slug, epoch: revision, hostname: claim.hostname };
    }

    const code = _code(claim) || 'claim_failed';
    // Prepared, certificate not yet here — the phone still reaches the CURRENT target, and
    // the running client issues its own alias certificate on its 60 s refresh, so the next tick
    // normally commits. NOT a visible failure.
    if (code === 'no_certificate') {
      return { state: 'claiming', reason: 'certificate_pending', slug, epoch: revision, hostname: claim && claim.hostname };
    }
    if (code === 'alias_stale_epoch') {
      staleRevision = revision;
      return { state: 'blocked', reason: 'alias_stale_epoch', slug, epoch: revision };
    }
    return { state: 'blocked', reason: code, slug, epoch: revision };
  }

  /**
   * ONE tick of the flagged pool STANDBY. It never claims and never moves the
   * alias target/epoch — it only registers (or re-registers, when its own certificate is due) as the
   * relay's standby for the phone name, so the edge can serve the name from it while the coordinator
   * is offline past the relay grace. The state table is fixed:
   *
   *   not enrolled                              -> blocked/relay_not_enrolled (no relay call)
   *   standby disabled on the alias             -> standby_off/standby_not_enabled (no write)
   *   alias epoch !== this revision             -> standby_waiting/standby_epoch_mismatch (no write)
   *   held + certificate not due                 -> standby_held / standby_serving (no write)
   *   else `alias standby <slug> --epoch <rev>` -> standby_held, or blocked with the relay code
   *
   * Exit 3 `no_certificate` (the ENGINE has not written the pair yet) -> standby_claiming/
   * certificate_pending, retried on the next tick — never latched. The relay refusals
   * `standby_not_enabled`/`alias_stale_epoch`/`standby_epoch_ahead` LATCH until the assignment
   * revision moves, so a refusal costs at most one write per revision.
   *
   * A `certificate_pending` round is BOUNDED — re-prepared at most once every
   * STANDBY_PENDING_RETRY_MS (2 min) and for at most STANDBY_PENDING_DEADLINE_MS (15 min), then
   * settled `blocked/standby_certificate_failed` and stood down for a 1 h→12 h ladder (reset on a
   * `standby_held` success or a revision change). A held-cert renewal uses the same bound.
   */
  async function _runStandby(deps_, policy, slug, assignment) {
    if (!_enrolled(policy)) return { state: 'blocked', reason: 'relay_not_enrolled', slug };
    const revision = Number(assignment && assignment.revision) || 0;
    const at = now();

    // A revision change discards the round (and its ladder): the new revision is a fresh authority.
    if (standbyRound && standbyRound.revision !== revision) standbyRound = null;

    if (standbyLatch !== null && standbyLatch.revision === revision) {
      return { state: 'blocked', reason: standbyLatch.code, slug, epoch: revision };
    }

    if (!relay || typeof relay.list !== 'function' || typeof relay.standby !== 'function') {
      return { state: 'blocked', reason: 'relay_unavailable', slug, epoch: revision };
    }

    let listed = null;
    try {
      listed = await relay.list();
    } catch (error) {
      log('[phone-origin-follow] standby alias list failed:', String((error && error.message) || error));
      return { state: 'blocked', reason: 'relay_unreachable', slug, epoch: revision };
    }
    if (!listed || listed.ok === false) {
      return { state: 'blocked', reason: _code(listed) || 'relay_error', slug, epoch: revision };
    }

    const alias = _aliasFor(listed, slug);
    const hostname = alias && typeof alias.hostname === 'string' ? alias.hostname : null;
    // The owner has not enabled standby on the alias: nothing to register, and no write.
    if (!alias || alias.standbyEnabled !== true) {
      return { state: 'standby_off', reason: 'standby_not_enabled', slug, hostname, epoch: revision };
    }
    // The coordinator has not claimed at this revision yet: a registration made now would be fenced
    // at the OLD epoch, so it is deferred to the next tick (no write).
    if (Number(alias.epoch) !== revision) {
      return { state: 'standby_waiting', reason: 'standby_epoch_mismatch', slug, hostname, epoch: revision };
    }
    // Already the registered standby with a certificate that is not due: report, do not write.
    const certDue = await _certDue(deps_, hostname, at);
    if (alias.standby === 'held' && !certDue) {
      standbyRound = null; // a healthy held state clears any certificate round
      const serving = alias.servingStandby === true;
      return {
        state: serving ? 'standby_serving' : 'standby_held',
        slug,
        hostname,
        epoch: revision,
        servingStandby: serving,
      };
    }

    // Bound the re-opens of the relay ACME window. Only a certificate round is bounded
    // a plain relay error below leaves `standbyRound` null and keeps today's per-tick retry. While
    // rate-limited or stood down, `standby` is NOT run, so the window is not reopened.
    if (standbyRound) {
      if (at < standbyRound.standDownUntil) {
        return { state: 'blocked', reason: 'standby_certificate_failed', slug, hostname, epoch: revision };
      }
      if (standbyRound.standDownUntil > 0) {
        // The stand-down elapsed: a NEW attempt round begins now, keeping the failure ladder.
        standbyRound = { revision, hostname, firstAt: at, lastAttemptAt: 0, failures: standbyRound.failures, standDownUntil: 0 };
      } else if (at - standbyRound.lastAttemptAt < STANDBY_PENDING_RETRY_MS) {
        // Too soon to re-open: report the episode without another write.
        return { state: 'standby_claiming', reason: 'certificate_pending', slug, hostname, epoch: revision };
      } else if (at - standbyRound.firstAt >= STANDBY_PENDING_DEADLINE_MS) {
        // The round is spent: settle and stand down (no write).
        const failures = standbyRound.failures + 1;
        standbyRound = { ...standbyRound, failures, standDownUntil: at + _standbyBackoffMs(failures) };
        return { state: 'blocked', reason: 'standby_certificate_failed', slug, hostname, epoch: revision };
      }
    }

    let registered = null;
    try {
      registered = await relay.standby(slug, revision);
    } catch (error) {
      log('[phone-origin-follow] standby register failed:', String((error && error.message) || error));
      return { state: 'blocked', reason: 'relay_unreachable', slug, hostname, epoch: revision };
    }
    if (registered && registered.ok === true) {
      standbyRound = null; // a success clears the round (and its ladder)
      return {
        state: 'standby_held',
        slug,
        hostname: typeof registered.hostname === 'string' ? registered.hostname : hostname,
        epoch: revision,
      };
    }
    const code = _code(registered) || 'standby_failed';
    // Exit 3 `no_certificate`: the window is open and the ENGINE is ordering the certificate in
    // its own process (it holds the `acme-tls/1` challenge the edge routes here). This is a
    // transient convergence, not a refusal, so it never latches — it opens (or advances) the
    // certificate round, whose re-opens are bounded above.
    if (code === 'no_certificate') {
      if (!standbyRound || standbyRound.revision !== revision) {
        standbyRound = { revision, hostname, firstAt: at, lastAttemptAt: at, failures: 0, standDownUntil: 0 };
      } else {
        standbyRound = { ...standbyRound, lastAttemptAt: at };
      }
      return { state: 'standby_claiming', reason: 'certificate_pending', slug, hostname, epoch: revision };
    }
    // A refusal a same-revision retry cannot win latches until the revision moves.
    if (code === 'standby_not_enabled' || code === 'alias_stale_epoch' || code === 'standby_epoch_ahead') {
      standbyLatch = { revision, code };
    }
    return { state: 'blocked', reason: code, slug, hostname, epoch: revision };
  }

  /** One pass. Single-flight (a slow claim is never doubled) and never rejects mid-timer. */
  function tick() {
    if (inFlight) return inFlight;
    inFlight = _run()
      .catch((error) => {
        log('[phone-origin-follow] tick failed:', String((error && error.message) || error));
        return { state: 'blocked', reason: 'error' };
      })
      .then((partial) => _settle(partial))
      .finally(() => { inFlight = null; });
    return inFlight;
  }

  function status() {
    return last;
  }

  return { tick, status };
}

// --- the relay client adapter (the plugin CLI, over its documented exit contract) -----------------

/**
 * The relay client the follow drives: the workspace package's own CLI,
 * `ctm-relay-client.js` (or `CTM_RELAY_CLIENT_BIN`).
 *
 * @param {{ dataDir?: string, clientBin?: string, execPath?: string, instanceId?: string,
 *           configPath?: string, statePath?: string, policyPath?: string,
 *           spawn?: Function, listTimeoutMs?: number, claimTimeoutMs?: number }} options
 * @returns {{ list: () => Promise<object>, claim: (slug: string, epoch: number) => Promise<object> }}
 */
function createRelayClient(options = {}) {
  const dataDir = options.dataDir || require('./data-dir').getDataDir();
  // The launcher is a `let` bound to the literal call name below (never an `*Impl` alias), so the
  // launch site stays visible to bin/main-thread-lint.js; a test replaces it through `options`.
  let execFile = launchThroughBroker;
  if (typeof options.execFile === 'function') execFile = options.execFile;
  const execPath = options.execPath || process.execPath;
  const clientBin = options.clientBin || _clientBinOverride() || defaultClientBin();
  const configPath = options.configPath || path.join(dataDir, 'relay', 'client', 'tunnel.json');
  const statePath = options.statePath || path.join(dataDir, 'relay', 'client', 'state.json');
  const policyPath = options.policyPath || path.join(dataDir, 'relay', 'settings.json');
  const instanceId = options.instanceId ? String(options.instanceId) : '';
  const listTimeoutMs = Number.isFinite(options.listTimeoutMs) ? options.listTimeoutMs : LIST_TIMEOUT_MS;
  const claimTimeoutMs = Number.isFinite(options.claimTimeoutMs) ? options.claimTimeoutMs : CLAIM_TIMEOUT_MS;

  // The plugin's `_spawnClient` argument shape (01-relay-usage.js): the four explicit paths, so a
  // spawned client can never silently read the primary's ~/.ctm-relay.
  function _argv(args) {
    const argv = [...args];
    argv.push('--config', configPath, '--state', statePath, '--policy', policyPath);
    if (instanceId) argv.push('--instance', instanceId);
    return argv;
  }

  /**
   * One bounded child run. Resolves (never rejects) with the exit code and both streams: a spawn
   * failure, a max-buffer overflow or the deadline all resolve as a refusal, so a tick can always
   * report a state.
   */
  function _runChild(args, timeoutMs) {
    return new Promise((resolve) => {
      let done = false;
      const finish = (result) => {
        if (done) return;
        done = true;
        resolve(result);
      };
      try {
        execFile(
          execPath,
          [clientBin, ..._argv(args)],
          { timeout: timeoutMs, killSignal: 'SIGKILL', maxBuffer: MAX_OUTPUT_BYTES, encoding: 'utf8' },
          (error, stdout, stderr) => {
            finish({
              code: error ? (Number.isInteger(error.code) ? error.code : null) : 0,
              stdout: stdout === undefined || stdout === null ? '' : String(stdout),
              stderr: String(stderr || (error && error.stderr) || ''),
              timedOut: Boolean(error && (error.killed || error.signal === 'SIGKILL' || error.signal === 'SIGTERM')),
            });
          },
        );
      } catch (error) {
        finish({ code: null, stdout: '', stderr: String((error && error.message) || error) });
      }
    });
  }

  // The CLI prints exactly one JSON line on success; a failure is `{ok:false, code, ...}` (exit 2)
  // or `{ok:false, code:'no_certificate', ...}` (exit 3).
  function _parse(text) {
    const line = String(text || '').trim().split('\n').map((item) => item.trim()).filter(Boolean).pop();
    if (!line) return null;
    try {
      const parsed = JSON.parse(line);
      return parsed && typeof parsed === 'object' ? parsed : null;
    } catch {
      return null; // expected: a non-JSON line is a client failure, reported as one
    }
  }

  async function list() {
    const result = await _runChild(['alias', 'list'], listTimeoutMs);
    const parsed = _parse(result.stdout);
    if (result.timedOut) return { ok: false, code: 'relay_timeout' };
    if (result.code !== 0) return { ok: false, code: _code(parsed) || 'alias_list_failed' };
    if (!parsed) return { ok: false, code: 'alias_list_unreadable' };
    return { ok: true, ...parsed };
  }

  async function claim(slug, epoch) {
    const result = await _runChild(['alias', 'claim', String(slug), '--epoch', String(epoch)], claimTimeoutMs);
    const parsed = _parse(result.stdout);
    if (result.timedOut) return { ok: false, code: 'relay_timeout' };
    // Exit 3 is the client-side certificate gate: the claim is prepared, not committed.
    if (result.code === 3) return { ok: false, code: _code(parsed) || 'no_certificate', ...(parsed || {}) };
    if (result.code !== 0) return { ok: false, code: _code(parsed) || 'alias_claim_failed' };
    if (!parsed) return { ok: false, code: 'alias_claim_unreadable' };
    return { ok: true, ...parsed };
  }

  // The standby registration. Same exit contract as `claim` (0 registered, 2 relay
  // refusal + `{ok:false, code}`, 3 no certificate + `{ok:false, code:'no_certificate'}` — the CLI
  // withdraws the pending window itself before exiting 3). It never moves the alias target.
  async function standby(slug, epoch) {
    const result = await _runChild(['alias', 'standby', String(slug), '--epoch', String(epoch)], claimTimeoutMs);
    const parsed = _parse(result.stdout);
    if (result.timedOut) return { ok: false, code: 'relay_timeout' };
    if (result.code === 3) return { ok: false, code: _code(parsed) || 'no_certificate', ...(parsed || {}) };
    if (result.code !== 0) return { ok: false, code: _code(parsed) || 'alias_standby_failed' };
    if (!parsed) return { ok: false, code: 'alias_standby_unreadable' };
    return { ok: true, ...parsed };
  }

  return { list, claim, standby };
}

// --- the process's active follow (the Machines-page read) ------------------------------------------
//
// The follow is built at boot (lib/api/phone-auth.js#bootPhoneAuth) and read by GET /api/machines
// (`lib/api/machines/parts/01-self-hub.js`) as `selfHub.phoneOrigin`. The holder lives HERE, not in
// phone-auth, so the Machines read pulls neither the db nor the owner-channel surface into its
// require path.

let _active = null;

/** Boot seam: publish the process's follow reconciler. */
function setActiveFollow(follow) {
  _active = follow && typeof follow.status === 'function' ? follow : null;
  return _active;
}

/** The active follow's `status()`, or null when no follow is wired (a pre-boot read). */
function activePhoneOriginStatus() {
  try {
    return _active ? _active.status() : null;
  } catch {
    return null; // expected: a status read must never fail the Machines page
  }
}

/**
 * The LAST relay policy this process read — `null` when the policy file was unreadable, and
 * `undefined` when no tick has read one yet. The readiness builder (lib/phone-url-readiness.js) turns
 * this into this machine's `{ready, reason}` verdict through `_enrolled` below, so the readiness fact
 * and the follow's own `relay_not_enrolled` answer can never drift.
 */
function activePhoneOriginPolicy() {
  return _lastPolicy;
}

// --- the compact FLEET FACT (
//
// The follow's own verdict is rich and local (`{state, reason?, slug?, epoch?, hostname?, at, since
// checkedAt}`) and only ever tells THIS machine's story: on every non-coordinator it is
// `not_coordinator`, so nothing is visible. carries the verdict as one COMPACT fact through the
// existing per-machine channel (the instance manifest's `hub` block, read by every hub), so the
// coordinator's card on every hub can say "Phone URL <host> → <machine>" or the plain-words
// reason it is stuck.
//
// `phoneOriginFact(status, nowMs, machineId)` is that ONE builder: pure, total, and the same shape
// the client renderer (`public/js/machine-phone-origin.js#renderPhoneOriginLine`, re-exported by
// public/js/machine-access-shared.js) consumes. `null` in
// ⇒ `null` out: "no verdict" is a fact, never a guessed state. `checkedAt` is ISO (see `_settle`) so
// a reader on another box can age it against its own clock; a stamp that is missing OR unparsable
// falls back to the tick's epoch `at`, then to `nowMs`, so a fact never carries a clock the client
// cannot read.
function phoneOriginFact(status, nowMs, machineId) {
  const s = status && typeof status === 'object' ? status : null;
  if (!s) return null;
  const state = typeof s.state === 'string' ? s.state.trim() : '';
  if (!state) return null;
  const epoch = Number(s.epoch);
  const at = Number(s.at);
  let checkedAt = typeof s.checkedAt === 'string' && Number.isFinite(Date.parse(s.checkedAt)) ? s.checkedAt : null;
  if (!checkedAt) {
    const stamp = Number.isFinite(at) && at > 0 ? at : (Number.isFinite(Number(nowMs)) ? Number(nowMs) : 0);
    checkedAt = stamp > 0 ? new Date(stamp).toISOString() : null;
  }
  return {
    state: state.slice(0, 40),
    slug: typeof s.slug === 'string' && s.slug ? s.slug.slice(0, 64) : null,
    hostname: typeof s.hostname === 'string' && s.hostname ? s.hostname.slice(0, 255) : null,
    epoch: Number.isFinite(epoch) && epoch >= 0 ? epoch : null,
    reason: typeof s.reason === 'string' && s.reason ? s.reason.slice(0, 64) : null,
    checkedAt,
    machineId: machineId === undefined || machineId === null ? '' : String(machineId).slice(0, 160),
    // True when this box is SERVING the phone URL as the pool
    // standby right now. A boolean and nothing else; the four standby STATES travel in `state`.
    servingStandby: s.servingStandby === true,
  };
}

module.exports = {
  createPhoneOriginFollow,
  createRelayClient,
  setActiveFollow,
  activePhoneOriginStatus,
  // The readiness builder reuses the follow's OWN enrollment test (never re-derives it) and the
  // policy it last read, so "is this machine ready to hold the phone URL?" and "is it enrolled?" are
  // the same question answered once.
  _enrolled,
  activePhoneOriginPolicy,
  phoneOriginFact,
  defaultClientBin,
  FLAG,
  FLAG_CLIENT_BIN,
  STANDBY_FLAG,
  DEFAULT_SLUG,
  _standbyId,
  _certDue,
  STANDBY_RENEW_WINDOW_MS,
  FOLLOW_INTERVAL_MS,
  LIST_TIMEOUT_MS,
  CLAIM_TIMEOUT_MS,
};
