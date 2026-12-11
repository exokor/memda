'use strict';

// End-to-end (no server, isolated in-memory db): the whole reason this work
// exists — a user approves a parameterized dev command ONCE from the Pending
// queue, and the NEXT run (different ports / SID) auto-approves instead of
// re-escalating. Exercises the real chain: normalizeCommandSignature →
// _learnSignatureRules (mints the rule) → decideApproval → findMatchingRule
// (matches by signature) → allow. The user-authored blocklist stays the
// hard floor throughout.

const { describe, it, after } = require('node:test');
const assert = require('node:assert');

const rules = new Map(); // commandSignature -> stored rule row
const state = {
  settings: {
    approval_blocklist_enabled: true,
    approval_blocklist_config: null,
    auto_approval_verifier_enabled: false, // deterministic: no LLM in the loop
  },
};
const mockDb = {
  getSetting: (k, d) => (k in state.settings ? state.settings[k] : d),
  listPermRules: () => [],
  listApprovalRules: () => [...rules.values()],
  findApprovalRuleBySignature: (sig) => rules.get(sig) || null,
  upsertApprovalRule: (r) => { rules.set(r.commandSignature, { id: rules.size + 1, ...r, risk_level: r.riskLevel }); },
  addApprovalDecision: () => 1,
  incrementApprovalRuleMatch: () => {},
};

// Inject the mock as the shared db module BEFORE loading approval-agent/api-prompts.
const dbResolved = require.resolve('../db');
const savedCache = require.cache[dbResolved];
require.cache[dbResolved] = { id: dbResolved, filename: dbResolved, loaded: true, exports: mockDb };

const agent = require('../approval-agent');
const { _learnSignatureRules } = require('../api-prompts');

after(() => {
  if (savedCache) require.cache[dbResolved] = savedCache;
  else delete require.cache[dbResolved];
});

const decide = (command) => agent.decideApproval(
  { toolName: 'Bash command', command, warning: '', fullContext: command },
  { title: 'dev session' },
);

describe('approve-once-then-auto-approve round trip', () => {
  it('approving a dev-port command makes the next (different-port) run auto-approve', async () => {
    rules.clear();
    const sig = agent.normalizeCommandSignature('Bash command', 'DEV_CTM_PORT=4856; DEV_MEMDA_PORT=4857');
    const created = await _learnSignatureRules([sig], { label: 'dev ports', source: 'approve_all' }, mockDb);
    assert.strictEqual(created, 1);

    const next = await decide('DEV_CTM_PORT=4900; DEV_MEMDA_PORT=4901');
    assert.strictEqual(next.decision, 'allow');
    assert.strictEqual(next.decidedBy, 'rule');
    assert.strictEqual(next.riskLevel, 'low');
  });

  it('approving a source-with-SID command sticks across a new session SID', async () => {
    rules.clear();
    const sig = agent.normalizeCommandSignature('Bash command', 'source /tmp/dev_ports.txt; SID=5e55c96e-5e55-4f81-8acb-42ebad612c27');
    await _learnSignatureRules([sig], { label: 'source dev_ports', source: 'approve_all' }, mockDb);

    const next = await decide('source /tmp/dev_ports.txt; SID=99887766-aabb-ccdd-eeff-001122334455');
    assert.strictEqual(next.decision, 'allow');
    assert.strictEqual(next.decidedBy, 'rule');
  });

  it('the blocklist floor still wins — a learned rule never auto-approves rm -rf /', async () => {
    rules.clear();
    // Built-in blocklist patterns were removed —
    // the blocklist is now 100% user-authored, so this test seeds ONE
    // user-authored pattern (as a real user would via the Permission tab)
    // to prove the floor still runs before learned rules.
    state.settings.approval_blocklist_config = {
      customPatterns: [
        { source: 'rm\\s+-rf\\s+/', reason: 'user: recursive root delete' },
      ],
    };
    try {
      // Even if a (broad) signature rule somehow matched, blocklist runs first.
      await _learnSignatureRules([agent.normalizeCommandSignature('Bash command', 'rm -rf <path>')], { source: 'approve_all' }, mockDb);
      const danger = await decide('rm -rf /');
      assert.strictEqual(danger.decision, 'ask');
      assert.strictEqual(danger.decidedBy, 'blocklist');
    } finally {
      state.settings.approval_blocklist_config = null;
    }
  });

  it('an un-approved command still escalates (no blanket allow)', async () => {
    rules.clear();
    // A genuinely-unknown binary with no learned rule must NOT auto-approve.
    const d = await decide('sips -Z 400 a.jpg --out b.jpg');
    assert.notStrictEqual(d.decidedBy, 'rule');
  });
});
