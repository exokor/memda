'use strict';

// Policy store — the only writer of `action_policies`.
//
// ONE record answers "may this capability act on this target without asking?".
// A row is `(capability, target_pattern, decision)` where `target_pattern` is an
// exact target, a `*` glob, or `'*'`. Turning the matching rule set into ONE
// decision (deny floor, then specificity exact > glob > `'*'`, ties between
// allow and ask at the same rank → ask) is actions/policy.js evaluatePolicy —
// deliberately NOT here, so the store stays a plain persistence layer and the
// decision table is unit-testable without a database.
//
// Raw `FROM action_policies` SQL stays in this storage layer, exactly like
// brain/inbox-store.js and brain/job-store.js. Factory shape mirrors those:
// `module.exports = ({ getDb }) => ({ ... })`.
//
// The capability/decision vocabularies live HERE rather than in actions/policy.js
// so the dependency arrow only ever points actions → brain (actions/policy.js
// re-exports both): the store is loaded by brain.js at module scope, and a
// module-scope require back into actions/ would make brain.js ← actions ← brain
// a load-order hazard.

const crypto = require('node:crypto');

// Migration 92's DDL carries no capability CHECK (its column comment
// is the vocabulary); the store is where it is enforced, and actions/policy.js
// re-exports it so the HTTP layer validates against the same list.
const CAPABILITIES = Object.freeze([
  'slack.post',
  'slack.reply',
  'mail.send',
  'mail.reply',
  'calendar.create',
  'reminder.create',
  'notification.push',
  'sms.send',
]);
const DECISIONS = Object.freeze(['allow', 'ask', 'deny']);

const PATTERN_MAX = 500;
const NOTE_MAX = 500;
const LIMIT_MIN = 1;
const LIMIT_MAX = 500;
const DEFAULT_LIST_LIMIT = 200;

function invalidPolicy(message) {
  const error = new Error(message);
  error.code = 'invalid_policy';
  return error;
}

function rowToPolicy(row) {
  if (!row) return null;
  return {
    id: row.id,
    capability: row.capability,
    target_pattern: row.target_pattern,
    decision: row.decision,
    note: row.note,
    expires_at_ms: row.expires_at_ms,
    created_at_ms: row.created_at_ms,
  };
}

function clampLimit(limit) {
  const n = Number(limit);
  if (!Number.isFinite(n)) return DEFAULT_LIST_LIMIT;
  return Math.min(LIMIT_MAX, Math.max(LIMIT_MIN, Math.trunc(n)));
}

// `expires_at_ms` is NULL for a standing rule. Anything else must be a finite
// instant; a string is refused rather than coerced, because "when does this rule
// stop applying" is not a place to guess.
function normalizeExpiry(value) {
  if (value == null) return null;
  const n = Number(value);
  if (!Number.isFinite(n)) throw invalidPolicy('expires_at_ms must be a finite epoch-ms number or null');
  return Math.trunc(n);
}

// Name matters: tests/brain-module-deps-closure.test.js only recognises factory
// deps when the factory matches /function create\w+Module({...})/ — the
// convention every brain/ module follows.
function createPolicyStoreModule({ getDb }) {
  const selectById = () => getDb().prepare('SELECT * FROM action_policies WHERE id = ?');
  const selectByTriple = () => getDb().prepare(
    'SELECT * FROM action_policies WHERE capability = ? AND target_pattern = ? AND decision = ?'
  );

  function createPolicy(input = {}, { now = Date.now } = {}) {
    const capability = String(input.capability == null ? '' : input.capability).trim();
    if (!CAPABILITIES.includes(capability)) {
      throw invalidPolicy(`capability must be one of ${CAPABILITIES.join(', ')} (got ${JSON.stringify(input.capability)})`);
    }
    const decision = String(input.decision == null ? '' : input.decision).trim();
    if (!DECISIONS.includes(decision)) {
      throw invalidPolicy(`decision must be one of ${DECISIONS.join(', ')} (got ${JSON.stringify(input.decision)})`);
    }
    const targetPattern = String(input.target_pattern == null ? '' : input.target_pattern).trim();
    if (targetPattern === '') throw invalidPolicy('target_pattern must be a non-empty string');
    if (targetPattern.length > PATTERN_MAX) throw invalidPolicy(`target_pattern must be at most ${PATTERN_MAX} characters`);
    const note = input.note == null ? '' : String(input.note);
    if (note.length > NOTE_MAX) throw invalidPolicy(`note must be at most ${NOTE_MAX} characters`);
    const expiresAtMs = normalizeExpiry(input.expires_at_ms);
    const at = typeof now === 'function' ? now() : now;

    // Re-stating the same rule is a no-op, not an error ("approve always"
    // ignored). The UNIQUE (capability, target_pattern, decision) constraint is
    // the arbiter, so two racing writers cannot both report a create.
    const id = 'pol_' + crypto.randomBytes(8).toString('hex');
    const result = getDb().prepare(`
      INSERT INTO action_policies
        (id, capability, target_pattern, decision, note, expires_at_ms, created_at_ms)
      VALUES
        (@id, @capability, @target_pattern, @decision, @note, @expires_at_ms, @created_at_ms)
      ON CONFLICT (capability, target_pattern, decision) DO NOTHING
    `).run({
      id,
      capability,
      target_pattern: targetPattern,
      decision,
      note,
      expires_at_ms: expiresAtMs,
      created_at_ms: at,
    });
    if (result.changes === 0) {
      return { policy: rowToPolicy(selectByTriple().get(capability, targetPattern, decision)), created: false };
    }
    return { policy: rowToPolicy(selectById().get(id)), created: true };
  }

  function getPolicy(id) {
    return rowToPolicy(selectById().get(String(id)));
  }

  /**
   * The rule set a policy evaluation reads. `now` filters out expired rules
   * (`expires_at_ms IS NULL` = standing, so it never expires); it is REQUIRED for
   * a decision read, because a rule that lapsed one millisecond ago must not
   * authorize anything.
   */
  function listPolicies({ capability = null, now = null, includeExpired = false, limit = null } = {}) {
    const conditions = [];
    const params = [];
    if (capability != null) {
      conditions.push('capability = ?');
      params.push(String(capability));
    }
    if (!includeExpired) {
      conditions.push('(expires_at_ms IS NULL OR expires_at_ms > ?)');
      params.push(Number.isFinite(Number(now)) ? Math.trunc(Number(now)) : Date.now());
    }
    const where = conditions.length ? `WHERE ${conditions.join(' AND ')}` : '';
    const size = limit == null ? DEFAULT_LIST_LIMIT : clampLimit(limit);
    const rows = getDb().prepare(`
      SELECT * FROM action_policies
      ${where}
      ORDER BY created_at_ms DESC, id DESC
      LIMIT ?
    `).all(...params, size);
    return rows.map(rowToPolicy);
  }

  function deletePolicy(id) {
    return getDb().prepare('DELETE FROM action_policies WHERE id = ?').run(String(id)).changes > 0;
  }

  return { createPolicy, getPolicy, listPolicies, deletePolicy };
}

module.exports = createPolicyStoreModule;
module.exports.CAPABILITIES = CAPABILITIES;
module.exports.DECISIONS = DECISIONS;
