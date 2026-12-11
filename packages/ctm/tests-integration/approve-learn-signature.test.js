'use strict';

// Pending-tab Approve mints durable LOW-risk learned signature rules so the same
// command shape auto-approves next run (the prefix perm-rule can't express a
// parameterized command). Covers the promotion primitive `_learnSignatureRules`
// with an injected mock db — the HTTP handler wiring is verified end-to-end on
// /ctm-dev.

const { describe, it } = require('node:test');
const assert = require('node:assert');
const { _learnSignatureRules } = require('../api-prompts');

function mockDb() {
  const upserts = [];
  return { upserts, upsertApprovalRule: (r) => upserts.push(r) };
}

describe('_learnSignatureRules (approve → durable signature allow rule)', () => {
  it('creates one LOW-risk rule per distinct signature, keyed + matched by signature', async () => {
    const db = mockDb();
    const n = await _learnSignatureRules(
      ['dev_ctm_port=<num>; dev_memda_port=<num>', 'source <path>; sid=<id>'],
      { label: 'dev helpers', category: 'bash-command', source: 'approve_all' },
      db,
    );
    assert.strictEqual(n, 2);
    assert.strictEqual(db.upserts.length, 2);
    for (const r of db.upserts) {
      assert.strictEqual(r.riskLevel, 'low', 'must be low so it skips the verifier and actually auto-approves');
      assert.strictEqual(r.enabled, true);
      assert.strictEqual(r.autoLearnedSource, 'approve_all');
      assert.ok(r.commandSignature, 'carries the signature it matches on');
      assert.ok(r.pattern, 'carries an escaped pattern (unique upsert key)');
    }
    assert.strictEqual(db.upserts[0].commandSignature, 'dev_ctm_port=<num>; dev_memda_port=<num>');
  });

  it('escapes regex metacharacters in the pattern (signatures contain <, (, etc.)', async () => {
    const db = mockDb();
    await _learnSignatureRules(['p=<arg>; w=$((p+<num>))'], { source: 'approve_row' }, db);
    const { pattern } = db.upserts[0];
    // The escaped pattern must compile and match its own signature literally.
    assert.doesNotThrow(() => new RegExp(pattern));
    assert.ok(new RegExp(pattern).test('p=<arg>; w=$((p+<num>))'));
  });

  it('skips empty/blank signatures and tolerates a non-array', async () => {
    const db = mockDb();
    assert.strictEqual(await _learnSignatureRules(['', '  ', null], {}, db), 0);
    assert.strictEqual(await _learnSignatureRules(undefined, {}, db), 0);
    assert.strictEqual(db.upserts.length, 0);
  });
});
