'use strict';

// Connection store — the only writer of `connections`.
//
// ONE row per KIND (`slack`, `gmail`, `calendar`, `mcp_gateway`, `github`), migration 93
// (github's row arrives with migration 109).
// The row is the single authority for "is this integration connected?":
// before it, "connected" meant "a token file exists" (runtime/live-capabilities.js)
// or was simply unknown (jobs/job-runner.js's `requires_connection`). Callers that
// OBSERVE a real use — and the `connections` scheduler probe — report the outcome
// here, so jobs and capabilities read one record instead of re-deriving truth from
// credentials on disk.
//
// State machine (migration 93's CHECK): ok | degraded | reconnect_required |
// disabled | unknown. `unknown` is what a KIND WITH NO ROW reads as; it is never
// written (a probe always knows one of the four real states).
//
// Two rules the surface depends on:
//   - **never a token.** `detail_json` is narrow facts (`{team_id, user_id,
//     expires_at_ms}`, `{accounts: 2}`, `{port, servers, unhealthy}`). Any detail
//     carrying a key matching /token|secret|password/i — at ANY depth — is refused
//     with `connection_detail_secret`, which is what keeps the rule mechanical
//     rather than a reviewer's habit.
//   - **one inbox item per entry into `reconnect_required`.** A repeat of the same
//     state writes nothing (the human already has the card); the row is the truth,
//     the inbox item is the notification.
//   - **`last_ok_at_ms` is EVIDENCE, not a clock reading.** Slack/Gmail/Calendar/the
//     gateway prove reachability by being probed, so a good report stamps the reporting
//     `now`. `github` is inspected from local metadata only, so its proof is the
//     API verification it OBSERVED (`detail.lastCheckedAt`) — see observedGithubOkMs.
//     A github report additionally carries the metadata world's `detail.revision` COUNTER,
//     which is what makes a late report from an older world droppable (see githubDetailRevision).
//
// Every write is ONE transaction (the row upsert AND its inbox item commit
// together, so a crash cannot leave a `reconnect_required` row nobody was told
// about). Raw `FROM connections` SQL stays in this storage layer. Factory shape
// mirrors brain/approval-store.js and brain/job-store.js:
// `module.exports = ({ getDb }) => ({ ... })`.
//
// This module requires only a sibling store (inbox-store), never brain.js, so
// mounting it in brain.js at module scope cannot close a cycle.

const createInboxStoreModule = require('./inbox-store');

// Order is the surface's order (and listConnections' contract): Slack, Gmail, Calendar, GitHub,
// MCP gateway — the provider accounts first, the gateway process last.
const KINDS = Object.freeze(['slack', 'gmail', 'calendar', 'github', 'mcp_gateway']);
const STATES = Object.freeze(['ok', 'degraded', 'reconnect_required', 'disabled', 'unknown']);
const LABELS = Object.freeze({
  slack: 'Slack',
  gmail: 'Gmail',
  calendar: 'Calendar',
  github: 'GitHub',
  mcp_gateway: 'MCP gateway',
});

const ERROR_MAX = 500;

// The one observed-timestamp field a github report may carry (detail allowlist:
// `lastCheckedAt`), and the kind whose last-OK evidence comes from it rather than from the clock.
const GITHUB_OBSERVED_STAMP = 'lastCheckedAt';
const GITHUB_KIND = 'github';

/**
 * The API-verification instant a github `ok` report OBSERVED, in epoch ms, or null.
 *
 * The `connections` probe runs every five minutes, so its `now` is when the PROBE ran —
 * it is not proof that GitHub answered. The only proof a github report may carry is the stamp the
 * account store wrote (`detail.lastCheckedAt`), so that, and only that, may advance `last_ok_at_ms`.
 * A missing, unparseable, negative or FUTURE-dated stamp is not evidence and advances nothing, so a
 * scheduler tick can never manufacture a fresh reachability proof out of a credential file.
 */
function observedGithubOkMs(detail, at) {
  const raw = detail && typeof detail === 'object' ? detail[GITHUB_OBSERVED_STAMP] : null;
  if (typeof raw !== 'string' || raw === '') return null;
  const ms = Date.parse(raw);
  if (!Number.isFinite(ms) || ms < 0 || ms > at) return null;
  return ms;
}

/**
 * The metadata world's revision COUNTER a github report carries in `detail.revision`, or null when
 * it is absent or not a nonnegative integer.
 *
 * This is what lets the store recognise an OLDER observation arriving late — a report captured
 * at world revision N that lands after one captured at N+1 must not put the row back. It is a
 * counter, never a token, a capability or an authority, and it is compared only against the counter
 * of the row it would overwrite; when either side has no usable counter nothing is compared and the
 * report publishes exactly as before.
 */
function githubDetailRevision(detail) {
  const value = detail && typeof detail === 'object' ? detail.revision : null;
  return Number.isInteger(value) && value >= 0 ? value : null;
}

// `detail_json` — "e.g. {team_id, user_id, expires_at_ms} — never a token".
const SECRET_KEY = /token|secret|password/i;

function invalid(message, code = 'invalid_connection') {
  const error = new Error(message);
  error.code = code;
  return error;
}

function assertKind(kind) {
  if (!KINDS.includes(kind)) {
    throw invalid(`kind must be one of ${KINDS.join(', ')} (got ${JSON.stringify(kind)})`, 'invalid_connection_kind');
  }
}

function assertState(state) {
  if (!STATES.includes(state)) {
    throw invalid(`state must be one of ${STATES.join(', ')} (got ${JSON.stringify(state)})`, 'invalid_connection_state');
  }
}

function labelFor(kind) {
  return LABELS[kind] || kind;
}

/**
 * Depth-first scan for a credential-looking key. Arrays are walked too, because
 * `{accounts: [{access_token: ...}]}` is the exact shape a caller would reach for
 * while trying to be helpful. The path is reported so the refusal names the key.
 */
function findSecretKey(value, path = '') {
  if (Array.isArray(value)) {
    for (let index = 0; index < value.length; index += 1) {
      const found = findSecretKey(value[index], `${path}[${index}]`);
      if (found) return found;
    }
    return null;
  }
  if (!value || typeof value !== 'object') return null;
  for (const [key, child] of Object.entries(value)) {
    const childPath = path ? `${path}.${key}` : key;
    if (SECRET_KEY.test(key)) return childPath;
    const found = findSecretKey(child, childPath);
    if (found) return found;
  }
  return null;
}

function assertNoSecrets(detail) {
  const found = findSecretKey(detail);
  if (found) {
    throw invalid(
      `connection detail must never carry a credential-looking key (${found})`,
      'connection_detail_secret'
    );
  }
}

function parseDetail(json) {
  if (typeof json !== 'string' || json === '') return {};
  try {
    const parsed = JSON.parse(json);
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch (_error) {
    // expected: detail_json written by an older/external writer may be malformed;
    // the row is still readable, so the detail degrades to {} rather than making
    // the whole connections read throw.
    return {};
  }
}

function rowToConnection(row) {
  if (!row) return null;
  return {
    kind: row.kind,
    state: row.state,
    last_ok_at_ms: row.last_ok_at_ms,
    last_error: row.last_error,
    last_error_at_ms: row.last_error_at_ms,
    detail: parseDetail(row.detail_json),
    updated_at_ms: row.updated_at_ms,
  };
}

/** The shape a KIND WITH NO ROW reads as — 'unknown' is never stored. */
function unknownConnection(kind) {
  return {
    kind,
    state: 'unknown',
    last_ok_at_ms: null,
    last_error: null,
    last_error_at_ms: null,
    detail: {},
    updated_at_ms: null,
  };
}

function truncate(value, max) {
  const text = String(value == null ? '' : value);
  if (text.length <= max) return text;
  return text.slice(0, max - 1) + '…';
}

// A clock value crossing the owner IPC boundary must be a NUMBER, never a
// function (a function in the arguments throws DataCloneError in
// `child_process`'s structured-clone serializer). A caller that hands one over
// gets an error rather than a value the owner cannot read.
function epochMs(value, label = 'now') {
  const raw = typeof value === 'function' ? value() : value;
  const ms = Math.trunc(Number(raw == null ? Date.now() : raw));
  if (!Number.isFinite(ms)) throw invalid(`${label} must be a finite epoch-ms number`);
  return ms;
}

// Name matters: tests/brain-module-deps-closure.test.js only recognises factory
// deps when the factory matches /function create\w+Module({...})/.
function createConnectionStoreModule({ getDb }) {
  const selectByKind = () => getDb().prepare('SELECT * FROM connections WHERE kind = ?');
  const selectAll = () => getDb().prepare(
    "SELECT * FROM connections WHERE kind IN ('slack','gmail','calendar','github','mcp_gateway') ORDER BY kind ASC"
  );

  /** The row, or `{kind, state: 'unknown'}` when this kind has never been probed. */
  function getConnection(kind) {
    assertKind(kind);
    return rowToConnection(selectByKind().get(kind)) || unknownConnection(kind);
  }

  /** All five kinds, in surface order, missing kinds filled with 'unknown'. */
  function listConnections() {
    const byKind = new Map(selectAll().all().map((row) => [row.kind, rowToConnection(row)]));
    return KINDS.map((kind) => byKind.get(kind) || unknownConnection(kind));
  }

  /**
   * The report path ("callers also report `connections.report(kind, outcome)`
   * on real use"). One transaction: the row upsert, and — on the transition INTO
   * `reconnect_required` — exactly one `connection` inbox item.
   *
   * `transitioned_to` is the new state when it differs from the previous state
   * (no row = 'unknown'), else null. That single return value is what makes "one
   * item per entry" observable to the caller and to tests.
   */
  function reportConnection(kind, { state, error = null, detail = {}, now = Date.now } = {}) {
    assertKind(kind);
    assertState(state);
    if (state === 'unknown') {
      // 'unknown' is a READ state (no row), never a written one — a probe that
      // could not tell says 'degraded' with its error, so the row stays a fact.
      throw invalid("state 'unknown' is a read state and cannot be reported", 'invalid_connection_state');
    }
    if (detail == null || typeof detail !== 'object' || Array.isArray(detail)) {
      throw invalid('detail must be an object');
    }
    assertNoSecrets(detail);
    const at = epochMs(now, 'now');
    // Github's last-OK proof is the API verification the report OBSERVED; every other kind
    // keeps taking it from the reporting clock, exactly as before.
    const observed = kind === GITHUB_KIND ? observedGithubOkMs(detail, at) : null;

    const db = getDb();
    return db.transaction(() => {
      const previous = rowToConnection(selectByKind().get(kind));
      // Github only: an OLDER observed world arriving late is not news. Its report is dropped
      // whole — no state, no detail, no last-OK proof, no `updated_at_ms` bump and no notification —
      // and the row the caller already has is handed straight back with no transition. Nothing
      // about the other kinds changes: they have no metadata revision, so nothing is compared.
      if (kind === GITHUB_KIND && previous) {
        const incoming = githubDetailRevision(detail);
        const existing = githubDetailRevision(previous.detail);
        if (incoming != null && existing != null && incoming < existing) {
          return { row: previous, transitioned_to: null };
        }
      }
      const previousState = previous ? previous.state : 'unknown';
      const transitionedTo = previousState === state ? null : state;
      const errorText = error == null || error === '' ? null : truncate(error, ERROR_MAX);
      // The value handed to the upsert is the evidence THIS report carries: `null` means "no new
      // proof", which the ON CONFLICT clause below leaves the stored value for. A stale github
      // observation (older than the stored proof) keeps the newer one, so last_ok never moves
      // backwards; `updated_at_ms` still records when the report landed.
      const previousOk = previous && Number.isFinite(previous.last_ok_at_ms) ? previous.last_ok_at_ms : null;
      const okEvidence = state !== 'ok' ? null
        : (kind !== GITHUB_KIND ? at
          : (observed == null ? null : (previousOk == null ? observed : Math.max(previousOk, observed))));

      db.prepare(`
        INSERT INTO connections
          (kind, state, last_ok_at_ms, last_error, last_error_at_ms, detail_json, updated_at_ms)
        VALUES
          (@kind, @state, @last_ok_at_ms, @last_error, @last_error_at_ms, @detail_json, @updated_at_ms)
        ON CONFLICT (kind) DO UPDATE SET
          state = excluded.state,
          last_ok_at_ms = COALESCE(excluded.last_ok_at_ms, connections.last_ok_at_ms),
          last_error = excluded.last_error,
          last_error_at_ms = excluded.last_error_at_ms,
          detail_json = excluded.detail_json,
          updated_at_ms = excluded.updated_at_ms
      `).run({
        kind,
        state,
        // last_ok_at_ms only advances on a good report — a failure must not
        // erase when the connection last worked.
        last_ok_at_ms: okEvidence,
        last_error: errorText,
        // A non-ok report with an error stamps when it happened; every other
        // report clears both, so the row never shows a stale error beside 'ok'.
        last_error_at_ms: state !== 'ok' && errorText !== null ? at : null,
        detail_json: JSON.stringify(detail),
        updated_at_ms: at,
      });

      if (transitionedTo === 'reconnect_required') {
        createInboxStoreModule({ getDb }).addInboxItem({
          kind: 'connection',
          title: `${labelFor(kind)} needs reconnecting`,
          body: errorText || '',
          sourceRef: `connection:${kind}`,
          dedupeKey: `connection:${kind}:${at}`,
          payload: { kind },
        }, { now: () => at });
      }

      return { row: getConnection(kind), transitioned_to: transitionedTo };
    })();
  }

  return { getConnection, listConnections, reportConnection };
}

module.exports = createConnectionStoreModule;
module.exports.KINDS = KINDS;
module.exports.STATES = STATES;
module.exports.LABELS = LABELS;
