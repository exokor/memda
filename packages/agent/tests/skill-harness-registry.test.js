'use strict';
/**
 * Item A — pluggable skill harness registry.
 *
 * Tests:
 *   - register/deregister with prior restoration
 *   - validation rejects malformed harnesses
 *   - priority-based auto-selection (matches OpenClaw selectAgentHarness)
 *   - pinned selection by harnessId opt
 *   - fallback to default when pinned harness missing
 *   - candidate list includes both supported + unsupported harnesses
 *   - throws when no harness reports supported
 */
const { describe, it, beforeEach } = require('node:test');
const assert = require('node:assert');
const {
  registerSkillHarness,
  selectSkillHarness,
  listSkillHarnessCandidates,
  listRegisteredSkillHarnesses,
  clearSkillHarnessRegistry,
  ensureDefaultHarness,
} = require('../skills/skill-harness-registry');

const fakeSkill = { id: 'sk-1', name: 'fake', enabled: 1 };

function fakeHarness(id, opts = {}) {
  return {
    id,
    label: `Fake ${id}`,
    supports: () => ({
      supported: opts.supported !== false,
      priority: opts.priority ?? 0,
      reason: opts.reason,
    }),
    runAttempt: async () => ({ success: true, harness: id }),
  };
}

describe('skill harness registry', () => {
  beforeEach(() => {
    clearSkillHarnessRegistry();
  });

  it('register/deregister with prior restoration', () => {
    const dereg1 = registerSkillHarness(fakeHarness('a', { priority: 5 }));
    assert.deepStrictEqual(listRegisteredSkillHarnesses(), ['a']);
    const dereg2 = registerSkillHarness(fakeHarness('a', { priority: 10 }));
    // dereg2 should restore the priority-5 version
    dereg2();
    const sel = selectSkillHarness(fakeSkill);
    assert.strictEqual(sel.harness.id, 'a');
    // Candidates should reflect the restored priority
    const cands = listSkillHarnessCandidates(fakeSkill);
    assert.strictEqual(cands[0].priority, 5);
    dereg1();
    assert.deepStrictEqual(listRegisteredSkillHarnesses(), []);
  });

  it('validation rejects malformed harnesses', () => {
    assert.throws(() => registerSkillHarness(null));
    assert.throws(() => registerSkillHarness({}));
    assert.throws(() => registerSkillHarness({ id: '', supports: () => {}, runAttempt: () => {} }));
    assert.throws(() => registerSkillHarness({ id: 'x', supports: 'not fn', runAttempt: () => {} }));
    assert.throws(() => registerSkillHarness({ id: 'x', supports: () => {}, runAttempt: 'not fn' }));
  });

  it('priority-based auto-selection picks highest first', () => {
    registerSkillHarness(fakeHarness('low', { priority: 1 }));
    registerSkillHarness(fakeHarness('high', { priority: 10 }));
    registerSkillHarness(fakeHarness('mid', { priority: 5 }));
    const sel = selectSkillHarness(fakeSkill);
    assert.strictEqual(sel.harness.id, 'high');
    // ROUTING_REASONS.AUTO_PROVIDER_DEFAULT
    assert.strictEqual(sel.selectedReason, 'auto_provider_default');
  });

  it('pinned selection by harnessId opt', () => {
    registerSkillHarness(fakeHarness('default', { priority: 10 }));
    registerSkillHarness(fakeHarness('special', { priority: 1 }));
    const sel = selectSkillHarness(fakeSkill, { harnessId: 'special' });
    assert.strictEqual(sel.harness.id, 'special');
    // ROUTING_REASONS.PINNED
    assert.strictEqual(sel.selectedReason, 'pinned');
  });

  it('falls back to auto when pinned harness is not registered', () => {
    registerSkillHarness(fakeHarness('default', { priority: 0 }));
    const sel = selectSkillHarness(fakeSkill, { harnessId: 'nonexistent' });
    assert.strictEqual(sel.harness.id, 'default');
    // ROUTING_REASONS.FALLBACK
    assert.strictEqual(sel.selectedReason, 'fallback');
  });

  it('candidate list includes supported + unsupported, sorted', () => {
    registerSkillHarness(fakeHarness('yes-low', { priority: 1 }));
    registerSkillHarness(fakeHarness('no', { supported: false, reason: 'missing api key' }));
    registerSkillHarness(fakeHarness('yes-high', { priority: 10 }));
    const cands = listSkillHarnessCandidates(fakeSkill);
    assert.strictEqual(cands.length, 3);
    assert.strictEqual(cands[0].id, 'yes-high');
    assert.strictEqual(cands[1].id, 'yes-low');
    assert.strictEqual(cands[2].id, 'no');
    assert.strictEqual(cands[2].supported, false);
    assert.strictEqual(cands[2].reason, 'missing api key');
  });

  it('throws when no harness reports supported', () => {
    registerSkillHarness(fakeHarness('a', { supported: false }));
    registerSkillHarness(fakeHarness('b', { supported: false }));
    assert.throws(
      () => selectSkillHarness(fakeSkill),
      /No registered skill harness supports/,
    );
  });

  it('survives a supports() that throws', () => {
    registerSkillHarness({
      id: 'broken',
      label: 'broken',
      supports: () => { throw new Error('boom'); },
      runAttempt: async () => ({}),
    });
    registerSkillHarness(fakeHarness('working', { priority: 0 }));
    const cands = listSkillHarnessCandidates(fakeSkill);
    const broken = cands.find(c => c.id === 'broken');
    assert.strictEqual(broken.supported, false);
    assert.match(broken.reason, /supports\(\) threw/);
    // selection still works thanks to the working harness
    const sel = selectSkillHarness(fakeSkill);
    assert.strictEqual(sel.harness.id, 'working');
  });

  it('candidate list is empty when registry is empty', () => {
    const cands = listSkillHarnessCandidates(fakeSkill);
    assert.deepStrictEqual(cands, []);
  });

  it('default harness is registered from caller-provided run function', async () => {
    const runAttempt = async (skill) => ({ success: true, skill: skill.name });
    ensureDefaultHarness(runAttempt);
    const sel = selectSkillHarness(fakeSkill);
    assert.strictEqual(sel.harness.id, 'claude-tool-use');
    assert.deepStrictEqual(await sel.harness.runAttempt(fakeSkill, {}), { success: true, skill: 'fake' });
  });

  it('runAttempt is called with skill + opts', async () => {
    let captured = null;
    registerSkillHarness({
      id: 'capturing',
      label: 'cap',
      supports: () => ({ supported: true, priority: 100 }),
      runAttempt: async (skill, opts) => {
        captured = { skill, opts };
        return { ok: true };
      },
    });
    const sel = selectSkillHarness(fakeSkill, { decision_reason: 'manual' });
    const result = await sel.harness.runAttempt(fakeSkill, { decision_reason: 'manual' });
    assert.deepStrictEqual(result, { ok: true });
    assert.strictEqual(captured.skill.name, 'fake');
    assert.strictEqual(captured.opts.decision_reason, 'manual');
  });
});
