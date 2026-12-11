'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert');

const ctx = (command, toolName = 'Bash') => ({ toolName, command, warning: '', fullContext: command });
const SESSION = { title: 'Generate an improved website under ~/ws/sl-web', cwd: '/Users/example-alice/ws/sl-web' };

function registerFrozenApprovalContextCases({ state, decideApproval, handleApprovalRescueCandidate }) {
  // Frozen-provider-context regressions.
  describe('approval preflight — frozen provider context', () => {
    const { classifyProviderInteraction, setApprovalRunOp } = require('../../approval-agent');
    const verifierWasEnabled = state.settings.auto_approval_verifier_enabled;
    const GOAL = 'Improve landing queue efficiency and integrate verified work into local main.';
    const CMD = [
      'git status --short',
      "rg '^\\[test-gate\\] (PASS|FAIL|VERDICT|total:|host:)' /tmp/queue-commit-2.log | tail -12",
      'PATH="$(dirname "$(bash tools/node-bin.sh)"):$PATH" node packages/ctm/bin/land.js submit --branch queue-sync-claim --title \'Coalesce identical sync jobs and settle every batch member\' --json',
    ].join('\n');
    function nativeScreen(command) {
      return [
        'Would you like to run the following command?',
        'Environment: Local',
        'Reason: May I submit the validated sync commit to the managed landing queue for integration into main?',
        '$ ' + command,
        '› 1. Yes, proceed (y)',
        '  2. No, and tell Codex what to do differently (esc)',
        'Press enter to confirm or esc to cancel',
      ].join('\n');
    }
    function safeJson() {
      return JSON.stringify({ sideEffectClass: 'in_scope_write', offGoal: false, realWorldHarm: false, reason: 'fixture' });
    }
    it('A: the canonical session goal reaches the verifier and the frozen evidence is untouched', async () => {
      const originalLog = console.log; const logs = [], calls = [];
      const session = Object.freeze({ id: 'frozen-native-goal', cwd: '/tmp/approval-project', title: 'Queue efficiency' });
      const classified = classifyProviderInteraction(nativeScreen(CMD), 'codex');
      const contextBefore = Object.getOwnPropertyDescriptors(classified.context);
      const promptIdBefore = classified.interaction.promptId; const digestBefore = classified.interaction.approval.actionDigest;
      let ops = 0, result;
      assert.strictEqual(classified.valid, true);
      assert.strictEqual(classified.context.command, CMD);
      assert.ok(Object.isFrozen(classified.context));
      try {
        state.settings.auto_approval_verifier_enabled = true;
        setApprovalRunOp(async (op, { sessionId }) => {
          assert.strictEqual(op, 'readSessionUserPrompts');
          assert.strictEqual(sessionId, session.id);
          ops += 1;
          return [{ text: GOAL }];
        });
        console.log = (...args) => logs.push(args.map((value) => String(value)).join(' '));
        result = await decideApproval(classified.context, session, {
          sessionId: session.id,
          callModel: async (prompt, options) => {
            calls.push({ prompt, system: options && options.system });
            return prompt.includes(GOAL) && prompt.includes(session.cwd)
              ? safeJson()
              : JSON.stringify({ sideEffectClass: 'out_of_scope_write', offGoal: false, realWorldHarm: true, reason: 'fixture: missing goal' });
          },
        });
      } finally {
        console.log = originalLog;
        setApprovalRunOp(null);
        state.settings.auto_approval_verifier_enabled = verifierWasEnabled;
      }
      assert.deepStrictEqual([ops, calls.length], [1, 1], 'the canonical session read must run exactly once');
      assert.ok(calls[0].prompt.includes(GOAL) && calls[0].prompt.includes(session.cwd), 'prompt must carry the session goal and cwd');
      assert.ok(String(calls[0].system).includes('GOAL-ALIGNMENT'), 'system prompt must carry GOAL-ALIGNMENT');
      assert.strictEqual(result.decision, 'allow');
      assert.ok(logs.join('\n').includes('session=' + session.id.slice(0, 8)), 'verifier log must name the session (first 8)');
      assert.deepStrictEqual(Object.getOwnPropertyDescriptors(classified.context), contextBefore);
      assert.strictEqual(classified.interaction.promptId, promptIdBefore);
      assert.strictEqual(classified.interaction.approval.actionDigest, digestBefore);
    });
    it('B: a frozen supplied sessionContext is respected without reading the session store', async () => {
      const ops = [], calls = [];
      const session = Object.freeze({ id: 'frozen-supplied-context', cwd: '/tmp/supplied' });
      const classified = classifyProviderInteraction(nativeScreen(CMD), 'codex');
      const supplied = Object.freeze({ goal: 'supplied exact goal', cwd: '/tmp/supplied', goalSource: 'memda_prompt' });
      const context = Object.freeze({ ...classified.context, sessionContext: supplied });
      const before = Object.getOwnPropertyDescriptors(context);
      let result;
      try {
        state.settings.auto_approval_verifier_enabled = true;
        setApprovalRunOp(async (op) => { ops.push(op); return []; });
        result = await decideApproval(context, session, {
          sessionId: session.id,
          callModel: async (prompt, options) => { calls.push({ prompt, system: options && options.system }); return safeJson(); },
        });
      } finally {
        setApprovalRunOp(null);
        state.settings.auto_approval_verifier_enabled = verifierWasEnabled;
      }
      assert.deepStrictEqual([ops.length, calls.length], [0, 1], 'a supplied sessionContext must not read the session store');
      assert.ok(calls[0].prompt.includes('supplied exact goal') && calls[0].prompt.includes('/tmp/supplied'), 'prompt must carry the supplied goal and cwd');
      assert.strictEqual(result.decision, 'allow');
      assert.deepStrictEqual(Object.getOwnPropertyDescriptors(context), before);
    });
    it('C: a harmful verdict still asks, and an explicit policy decision never consults the model', async () => {
      const classified = classifyProviderInteraction(nativeScreen(CMD), 'codex'); const cwd = '/tmp/approval-project';
      try {
        state.settings.auto_approval_verifier_enabled = true;
        setApprovalRunOp(async () => []);
        const harmfulCalls = [];
        const unsafe = await decideApproval(classified.context, Object.freeze({ id: 'frozen-harmful-verdict', cwd }), {
          sessionId: 'frozen-harmful-verdict',
          callModel: async (prompt) => {
            harmfulCalls.push(prompt);
            return JSON.stringify({ sideEffectClass: 'out_of_scope_write', offGoal: false, realWorldHarm: true, reason: 'fixture' });
          },
        });
        assert.strictEqual(harmfulCalls.length, 1);
        assert.strictEqual(unsafe.decision, 'ask', 'a harmful verdict must ask');
        for (const action of ['deny', 'ask']) {
          const policyCalls = [];
          const policy = await decideApproval(classified.context, Object.freeze({ id: 'frozen-policy-' + action, cwd }), {
            sessionId: 'frozen-policy-' + action,
            explicitPolicy: { action, rule: 'test policy' },
            callModel: async (prompt) => { policyCalls.push(prompt); return safeJson(); },
          });
          assert.strictEqual(policyCalls.length, 0, 'explicit policy ' + action + ' must not consult the model');
          assert.strictEqual(policy.decision, action);
        }
      } finally {
        setApprovalRunOp(null);
        state.settings.auto_approval_verifier_enabled = verifierWasEnabled;
      }
    });
    it('D: two concurrent frozen contexts stay isolated through the injected verifier', async () => {
      const calls = [], sessions = [
        Object.freeze({ id: 'frozen-parallel-a', cwd: '/tmp/approval-project-a', goalSource: 'memda_prompt', goal: 'Coalesce identical sync jobs so no duplicate gate run is queued.' }),
        Object.freeze({ id: 'frozen-parallel-b', cwd: '/tmp/approval-project-b', goalSource: 'memda_prompt', goal: 'Settle every batch member before the landing queue advances.' }),
      ];
      const commands = ['bash scripts/reconcile-landing-queue.sh --apply', 'node scripts/settle-batch-members.mjs --since 24h'];
      const contexts = commands.map((command) => {
        const classified = classifyProviderInteraction(nativeScreen(command), 'codex');
        assert.strictEqual(classified.valid, true);
        assert.ok(Object.isFrozen(classified.context));
        return classified.context;
      });
      const contextsBefore = contexts.map((context) => Object.getOwnPropertyDescriptors(context));
      let arrived = 0, release, results;
      const barrier = new Promise((resolve) => { release = resolve; });
      try {
        state.settings.auto_approval_verifier_enabled = true;
        setApprovalRunOp(async () => []);
        const callModel = async (prompt) => {
          calls.push(prompt);
          arrived += 1;
          if (arrived === sessions.length) release();
          await barrier;
          return safeJson();
        };
        results = await Promise.all(
          sessions.map((session, index) => decideApproval(contexts[index], session, { sessionId: session.id, callModel })),
        );
      } finally {
        setApprovalRunOp(null);
        state.settings.auto_approval_verifier_enabled = verifierWasEnabled;
      }
      sessions.forEach((session, index) => {
        const mine = calls.filter((prompt) => prompt.includes(session.goal));
        const other = sessions[(index + 1) % sessions.length];
        assert.strictEqual(mine.length, 1, 'exactly one verifier prompt may carry ' + session.id);
        assert.ok(mine[0].includes(session.cwd) && !mine[0].includes(other.goal) && !mine[0].includes(other.cwd), 'prompt must carry only its own goal and cwd');
        assert.strictEqual(results[index].decision, 'allow');
      });
      contexts.forEach((context, index) => assert.deepStrictEqual(Object.getOwnPropertyDescriptors(context), contextsBefore[index]));
    });
    it('E: rescue passes the session goal to its injected second verifier and honors a veto', async () => {
      const writes = [];
      const verifierCalls = [];
      let reviewCalls = 0;
      const session = {
        id: 'frozen-rescue-goal',
        cwd: '/tmp/approval-project',
        goalSource: 'memda_prompt',
        goal: GOAL,
        ptyProcess: { write(data) { writes.push(data); } },
      };
      const classified = classifyProviderInteraction(nativeScreen(CMD), 'codex');
      assert.strictEqual(classified.valid, true);
      assert.ok(Object.isFrozen(classified.context));
      let result;
      try {
        state.settings.auto_approval_verifier_enabled = true;
        setApprovalRunOp(async () => []);
        result = await handleApprovalRescueCandidate(session.id, session, nativeScreen(CMD), () => {}, 'codex', null, {}, {
          callModel: async (prompt, { task }) => {
            if (task === 'approval-rescue') {
              reviewCalls += 1;
              return JSON.stringify({ safeToTry: true, missType: 'structural_gate_miss', reasoning: 'fixture', ruleLabel: 'Approval', ruleDescription: 'fixture', shouldWarnUser: false });
            }
            if (task === 'approval-verify') {
              verifierCalls.push(prompt);
              return JSON.stringify({ sideEffectClass: 'destructive', offGoal: false, realWorldHarm: true, reason: 'fixture veto' });
            }
            throw new Error('unexpected verifier task ' + task);
          },
        });
      } finally {
        setApprovalRunOp(null);
        state.settings.auto_approval_verifier_enabled = verifierWasEnabled;
      }
      assert.strictEqual(reviewCalls, 1, 'the rescue reviewer runs exactly once');
      assert.strictEqual(verifierCalls.length, 1, 'the rescue second verifier must run exactly once');
      assert.ok(verifierCalls[0].includes(GOAL), 'verifier prompt must carry the session goal');
      assert.ok(verifierCalls[0].includes(session.cwd), 'verifier prompt must carry the session cwd');
      assert.strictEqual(result.reason, 'verifier-blocked');
      assert.strictEqual(result.handled, true);
      assert.deepStrictEqual(writes, [], 'a vetoed rescue must not write to the pty');
    });
  });
}

module.exports = { ctx, SESSION, registerFrozenApprovalContextCases };
