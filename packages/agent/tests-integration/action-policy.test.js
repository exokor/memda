'use strict';

// actions/policy.js — the target derivation
// and the decision table.
//
// The fixture is the real store on a real SQLite handle created by MIGRATIONS[92]
// (same approach as tests-integration/job-runner.test.js): the policy read is a
// plain indexed SELECT, so a fake handle would test nothing about the rule set the
// decision actually sees.
//
// In one line each: ANY matching deny wins; otherwise the most specific rank
// wins (exact 2 > glob 1 > '*' 0); a tie between allow and ask at the top rank
// asks; no matching rule asks. Silence is never permission.

const { describe, it, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const Database = require('better-sqlite3');

const createMigrationsModule = require('../brain/migrations.js');
const createPolicyStoreModule = require('../brain/policy-store.js');
const {
  CAPABILITY_FOR_TOOL,
  CAPABILITIES,
  targetForEnvelope,
  evaluatePolicy,
} = require('../actions/policy.js');

const noop = () => {};
const migrations = createMigrationsModule({
  backfillChatMessageParents: noop,
  backfillDefaultBenchmarkProvidersForDb: noop,
  backfillOllamaCodingModelCapabilitiesForDb: noop,
  detectRuleHostHygiene: () => null,
  pruneUnsupportedCloudModelRegistryRowsForDb: noop,
  sweepModelRegistryAnomalies: noop,
  ensureMemorySourceUniqueIndex: noop,
});

const NOW = Date.parse('2026-10-17T09:00:00Z');
const DAY = 24 * 60 * 60 * 1000;

let db;
let store;

function rule(capability, target_pattern, decision, { expires_at_ms = null, note = '' } = {}) {
  return store.createPolicy({ capability, target_pattern, decision, expires_at_ms, note }, { now: NOW }).policy;
}

function decide(capability, target, now = NOW) {
  return evaluatePolicy(db, { capability, target, now });
}

before(() => {
  db = new Database(':memory:');
  migrations.MIGRATIONS[92](db);
  store = createPolicyStoreModule({ getDb: () => db });
});

after(() => { db.close(); });

beforeEach(() => { db.exec('DELETE FROM action_policies'); });

describe('targetForEnvelope', () => {
  it('maps every capability to the target the policy rows and approvals are keyed by', () => {
    const cases = [
      ['slack.post', { channel: 'C0FIXTURE' }, 'C0FIXTURE'],
      ['slack.reply', { channel: 'C0FIXTURE' }, 'C0FIXTURE'],
      ['mail.send', { to: ['B@example.com', 'a@example.com'] }, 'a@example.com,b@example.com'],
      ['mail.reply', { messageId: 'gmail:user@example.com:abc' }, 'gmail:user@example.com:abc'],
      ['calendar.create', { calendarId: 'cal_fixture' }, 'cal_fixture'],
      ['calendar.create', { calendar: 'Fallback' }, 'Fallback'],
      ['calendar.create', {}, '*default*'],
      ['reminder.create', { list: 'Groceries' }, 'Groceries'],
      ['reminder.create', {}, '*default*'],
      ['notification.push', { device: 'local' }, 'local'],
      ['sms.send', { target: '+15550100' }, '+15550100'],
    ];
    for (const [capability, target, expected] of cases) {
      assert.equal(targetForEnvelope({ target }, capability), expected, `${capability} ${JSON.stringify(target)}`);
    }
  });

  it('sorts and lower-cases mail recipients so one recipient set is one target', () => {
    const forward = targetForEnvelope({ target: { to: ['Z@example.com', 'a@example.com'] } }, 'mail.send');
    const backward = targetForEnvelope({ target: { to: ['a@example.com', 'Z@example.com'] } }, 'mail.send');
    assert.equal(forward, 'a@example.com,z@example.com');
    assert.equal(forward, backward, 'recipient order must not fork one target into two rule sets');
  });

  it('covers every capability in CAPABILITY_FOR_TOOL and vice versa', () => {
    const fromTools = new Set(Object.values(CAPABILITY_FOR_TOOL));
    for (const capability of fromTools) assert.ok(CAPABILITIES.includes(capability), `${capability} is not a policy capability`);
    // slack.reply is a policy capability with no tool of its own (inbound replies
    // arrive as slack_send_message) — it must still be in the vocabulary.
    assert.ok(CAPABILITIES.includes('slack.reply'));
  });
});

describe('evaluatePolicy', () => {
  it('asks when no rule matches', () => {
    assert.deepEqual(decide('slack.post', 'C0FIXTURE'), { decision: 'ask', rule_id: null, matched: 0 });
  });

  it('allows on an exact match', () => {
    const row = rule('slack.post', 'C0FIXTURE', 'allow');
    assert.deepEqual(decide('slack.post', 'C0FIXTURE'), { decision: 'allow', rule_id: row.id, matched: 1 });
  });

  it('scopes rules by capability: a rule for another capability never applies', () => {
    rule('slack.post', 'C0FIXTURE', 'allow');
    assert.equal(decide('mail.send', 'C0FIXTURE').decision, 'ask');
  });

  it('applies the deny floor: a `*` deny beats an exact allow', () => {
    rule('slack.post', 'C0FIXTURE', 'allow');
    rule('slack.post', '*', 'deny');
    assert.equal(decide('slack.post', 'C0FIXTURE').decision, 'deny');
  });

  it('ranks exact over glob over `*`', () => {
    // allow is the narrowest rule for each target; the wider rule asks.
    rule('slack.post', 'C0FIXTURE', 'allow');
    rule('slack.post', 'C0FIX*', 'ask');
    rule('slack.post', '*', 'ask');
    assert.equal(decide('slack.post', 'C0FIXTURE').decision, 'allow', 'exact (2) wins over glob (1) and *');

    db.exec('DELETE FROM action_policies');
    rule('slack.post', 'C0FIX*', 'allow');
    rule('slack.post', '*', 'ask');
    assert.equal(decide('slack.post', 'C0FIXTURE').decision, 'allow', 'glob (1) wins over * (0)');
  });

  it('asks when allow and ask are tied at the top rank', () => {
    rule('slack.post', 'C0FIXTURE', 'allow');
    rule('slack.post', 'C0FIXTURE', 'ask');
    assert.equal(decide('slack.post', 'C0FIXTURE').decision, 'ask', 'the safe side of a disagreement wins');
  });

  it('ignores an expired rule and reports the rule that did apply', () => {
    rule('slack.post', 'C0LAPSED', 'allow', { expires_at_ms: NOW - 1 });
    assert.deepEqual(decide('slack.post', 'C0LAPSED'), { decision: 'ask', rule_id: null, matched: 0 });

    rule('slack.post', 'C0LIVE', 'allow', { expires_at_ms: NOW + DAY });
    assert.equal(decide('slack.post', 'C0LIVE').decision, 'allow');
    // The boundary: `expires_at_ms > now` — at exactly the expiry instant the rule
    // has stopped applying.
    assert.equal(decide('slack.post', 'C0LIVE', NOW + DAY).decision, 'ask');
    assert.equal(decide('slack.post', 'C0LIVE', NOW + DAY - 1).decision, 'allow');
  });

  it('matches globs with `*` as any run of characters', () => {
    rule('mail.send', '*@example.com', 'allow');
    assert.equal(decide('mail.send', 'a@example.com').decision, 'allow');
    assert.equal(decide('mail.send', 'a@example.org').decision, 'ask');
    // A glob is anchored: it must match the WHOLE target.
    rule('mail.send', 'a@*', 'allow');
    assert.equal(decide('mail.send', 'a@example.org').decision, 'allow');
    assert.equal(decide('mail.send', 'nota@example.org').decision, 'ask');
  });

  it('treats regex metacharacters in a pattern as literals', () => {
    rule('notification.push', 'local.v2', 'deny');
    assert.equal(decide('notification.push', 'local.v2').decision, 'deny');
    assert.equal(decide('notification.push', 'localxv2').decision, 'ask', '. must not act as a wildcard');
  });
});

// The store contract the decision table is built on (migration 92's
// `UNIQUE (capability, target_pattern, decision)`), pinned here because both
// surprises below are load-bearing:
//   - re-stating a rule is a no-op, so "approve always" twice is one row;
//   - the triple is unique REGARDLESS of expiry, so an expired row must be
//     deleted before the same rule can be restated (it is not silently revived,
//     and a POST that reports `created: false` has not moved the expiry).
describe('policy store: one row per (capability, target_pattern, decision)', () => {
  it('re-stating a rule reports created:false and keeps the original row', () => {
    const first = store.createPolicy({ capability: 'slack.post', target_pattern: 'C0FIXTURE', decision: 'allow', note: 'first' }, { now: NOW });
    assert.equal(first.created, true);
    const again = store.createPolicy({ capability: 'slack.post', target_pattern: 'C0FIXTURE', decision: 'allow', note: 'second' }, { now: NOW + 1000 });
    assert.equal(again.created, false);
    assert.equal(again.policy.id, first.policy.id);
    assert.equal(again.policy.note, 'first');
    assert.equal(store.listPolicies({ now: NOW }).length, 1);
  });

  it('an expired rule blocks its own restatement until it is deleted', () => {
    const lapsed = rule('slack.post', 'C0FIXTURE', 'allow', { expires_at_ms: NOW - 1 });
    assert.equal(decide('slack.post', 'C0FIXTURE').decision, 'ask');
    const restated = store.createPolicy({ capability: 'slack.post', target_pattern: 'C0FIXTURE', decision: 'allow', expires_at_ms: NOW + DAY }, { now: NOW });
    assert.equal(restated.created, false, 'the (capability, pattern, decision) triple already exists');
    assert.equal(decide('slack.post', 'C0FIXTURE').decision, 'ask', 'the stale expiry is not refreshed by a restatement');

    assert.equal(store.deletePolicy(lapsed.id), true);
    assert.equal(store.createPolicy({ capability: 'slack.post', target_pattern: 'C0FIXTURE', decision: 'allow', expires_at_ms: NOW + DAY }, { now: NOW }).created, true);
    assert.equal(decide('slack.post', 'C0FIXTURE').decision, 'allow');
  });
});
