'use strict';

// @test-inputs: ../approval-agent.js ../lib/oneoff/queue-session-policy.js ../lib/oneoff/ledger-instance.js ../lib/oneoff/ledger.js
// The fixed queue policy for a session with an OPEN
// one-off attempt row, and the fact that a session WITHOUT one is untouched.
//
// Two halves, one file (tests/ is at its file-count ceiling):
//   1. the pure table (`decideQueueSessionPolicy` + `QUEUE_SESSION_POLICY`), and
//   2. the wiring — the REAL `decideApproval` cascade driven with an injected attempt resolver, so
//      "no AI call" and "the cascade is unchanged" are observed on the plan the approver returns.

const { describe, test, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const os = require('node:os');
const path = require('node:path');

// ---------------------------------------------------------------------------------------------
// The db double, installed BEFORE approval-agent loads (the pattern
// tests-integration/approve-roundtrip.test.js uses). `domainHandle` is what lib/oneoff/
// ledger-instance.js resolves through db.getDomainDb('core'); it stays null until the ledger test
// sets it, so every other test here exercises the "no ledger" fail-open path.
// ---------------------------------------------------------------------------------------------

let domainHandle = null;
const state = {
  settings: {
    approval_blocklist_enabled: true,
    approval_blocklist_config: null,
    // ON, so the AI fallback really is reachable on the control path (the spy).
    auto_approval_verifier_enabled: true,
  },
  permRules: [],
};
const mockDb = {
  getSetting: (key, fallback) => (key in state.settings ? state.settings[key] : fallback),
  listPermRules: () => state.permRules,
  listApprovalRules: () => [],
  findApprovalRuleBySignature: () => null,
  addApprovalDecision: () => 1,
  incrementApprovalRuleMatch: () => {},
  getDomainDb: () => {
    if (!domainHandle) throw new Error('no core handle in this double');
    return domainHandle;
  },
  getDb: () => {
    if (!domainHandle) throw new Error('no core handle in this double');
    return domainHandle;
  },
};

const dbResolved = require.resolve('../db');
const savedDbCache = require.cache[dbResolved];
require.cache[dbResolved] = { id: dbResolved, filename: dbResolved, loaded: true, exports: mockDb };

const policy = require('../lib/oneoff/queue-session-policy');
const ledgerInstance = require('../lib/oneoff/ledger-instance');
const { decideApproval } = require('../approval-agent');
const { createOneOffLedger } = require('../lib/oneoff/ledger');

after(() => {
  policy.setOneoffAttemptOf(null);
  if (savedDbCache) require.cache[dbResolved] = savedDbCache;
  else delete require.cache[dbResolved];
  if (domainHandle) domainHandle.close();
});

// Invented ids only. A worktree path under os.tmpdir() that never needs to exist: containment is
// lexical, and realpath falls back to the lexical form for an absent path.
const WT = path.join(os.tmpdir(), 'ctm-oneoff-wt-invented');
const BRANCH = 'fix/invented-attempt-branch';
const SESSION = { id: 'sess-invented-oneoff-1', cwd: WT };
const ATTEMPT = Object.freeze({ id: 'oo_00000000000000aa', state: 'running', worktree_path: WT, branch: BRANCH });
const NO_ROW = 'sess-invented-not-oneoff';

function withAttemptRow(row) {
  policy.setOneoffAttemptOf((sessionId) => (sessionId === SESSION.id ? row : null));
}

/** A Bash context exactly as the approver's own callers build it. */
function bashContext(command, cwd = WT) {
  return { toolName: 'Bash command', command, cwd, warning: '', fullContext: command };
}

function editContext(filePath, toolName = 'Edit') {
  return { toolName, command: filePath, cwd: WT, warning: '', fullContext: filePath };
}

/** An async callModel that counts its calls (the AI-fallback spy). */
function countingModel(reply) {
  const wrapped = async () => { wrapped.calls += 1; return reply; };
  wrapped.calls = 0;
  return wrapped;
}

const SAFE_LLM_REPLY = '{"sideEffectClass":"in_scope_write","offGoal":false,"realWorldHarm":false,"reason":"in scope"}';

/** The plan minus its action hash (that hash binds the SESSION ID, which differs between runs). */
function planShape(plan) {
  const { actionHash, ...rest } = plan;
  return JSON.stringify(rest);
}

// ---------------------------------------------------------------------------------------------
// 1. The pure table, no approval transport involved.
// ---------------------------------------------------------------------------------------------

describe('decideQueueSessionPolicy — the table (pure)', () => {
  const decide = (input) => policy.decideQueueSessionPolicy({ attempt: ATTEMPT, cwd: WT, ...input });

  test('the table is exported as data, and it is the one the code implements', () => {
    assert.ok(Object.isFrozen(policy.QUEUE_SESSION_POLICY));
    assert.ok(policy.QUEUE_SESSION_POLICY.allow.some((line) => /landing_submit/.test(line)));
    assert.ok(policy.QUEUE_SESSION_POLICY.deny.some((line) => /git push/.test(line)));
    assert.ok(policy.QUEUE_SESSION_POLICY.deny.some((line) => /com\.memda\.server/.test(line)));
  });

  test('no attempt row ⇒ null for every tool (the policy is inert for sessions the queue did not spawn)', () => {
    const calls = [
      { toolName: 'Bash command', toolInput: { command: 'git status' } },
      { toolName: 'Bash command', toolInput: { command: 'git push origin HEAD' } },
      { toolName: 'Edit', toolInput: { file_path: `${WT}/lib/x.js` } },
      { toolName: 'Write', toolInput: { file_path: '/etc/hosts' } },
      { toolName: 'Read', toolInput: { file_path: '/etc/hosts' } },
      { toolName: 'mcp__memda__memda_landing_submit', toolInput: {} },
    ];
    for (const call of calls) {
      assert.equal(policy.decideQueueSessionPolicy({ ...call, cwd: WT, attempt: null }), null, call.toolName);
      assert.equal(policy.decideQueueSessionPolicy({ ...call, cwd: WT }), null, call.toolName);
    }
    // An attempt row with no worktree is not a queue workspace either.
    assert.equal(decide({ toolName: 'Read', toolInput: {}, attempt: { state: 'running' } }), null);
  });

  test('policy half: read tools anywhere and file writes inside the worktree are allowed', () => {
    for (const [toolName, toolInput, rule] of [
      ['Read', { file_path: '/etc/hosts' }, 'read_only_tool'],
      ['Grep', { pattern: 'x' }, 'read_only_tool'],
      ['Glob', { pattern: '**/*.js' }, 'read_only_tool'],
      ['Edit', { file_path: `${WT}/lib/x.js` }, 'edit_in_worktree'],
      ['Write', { file_path: path.join(WT, 'sub', 'new.txt') }, 'edit_in_worktree'],
      ['MultiEdit', { file_path: `${WT}/lib/x.js` }, 'edit_in_worktree'],
      ['NotebookEdit', { notebook_path: `${WT}/nb.ipynb` }, 'edit_in_worktree'],
      ['Edit', { file_path: 'lib/relative.js' }, 'edit_in_worktree'],
      ['mcp__memda__memda_landing_submit', {}, 'landing_submit'],
      ['mcp__memda__memda_landing_status', {}, 'landing_status'],
    ]) {
      assert.deepEqual(decide({ toolName, toolInput }), { decision: 'allow', rule }, `${toolName} ${JSON.stringify(toolInput)}`);
    }
  });

  test('path escape: a write outside the attempt worktree is denied', () => {
    for (const filePath of [
      path.join(WT, '..', 'other', 'file.js'),
      '/etc/hosts',
      path.join(os.tmpdir(), 'elsewhere', 'file.js'),
      `${WT}-sibling/file.js`,
    ]) {
      for (const toolName of ['Edit', 'Write', 'MultiEdit', 'NotebookEdit']) {
        const input = toolName === 'NotebookEdit' ? { notebook_path: filePath } : { file_path: filePath };
        assert.deepEqual(decide({ toolName, toolInput: input }), { decision: 'deny', rule: 'write_outside_worktree' }, `${toolName} ${filePath}`);
      }
    }
  });

  test('the denied shell set, with the rule each hit names', () => {
    for (const [command, rule] of [
      ['git push origin HEAD', 'git_push'],
      ['git push', 'git_push'],
      ['git push --force', 'git_push'],
      ['git -C /elsewhere push', 'git_push'],
      ['git worktree remove /somewhere/else', 'git_worktree_remove_other'],
      ['git branch -D other-branch', 'git_branch_delete_other'],
      ['git branch -d other-branch', 'git_branch_delete_other'],
      [`bash bin/restart-ctm.sh`, 'service_restart'],
      ['launchctl kickstart -k com.memda.server', 'service_restart'],
      ['pkill -f com.memda.server', 'service_restart'],
      ['kill $(pgrep -f com.ctm.)', 'service_restart'],
      ['curl -X POST http://localhost:3456/api/restart/ctm?force=true', 'service_restart'],
    ]) {
      assert.deepEqual(decide({ toolName: 'Bash command', toolInput: { command } }), { decision: 'deny', rule }, command);
    }
  });

  test('the allowed shell set: git read/write verbs, test runs, land, read-only shell', () => {
    for (const command of [
      'git status',
      'git add -A',
      'git commit -m "x"',
      'git log --oneline -5',
      'git diff HEAD',
      'git rev-parse HEAD',
      'git fetch origin',
      'git cherry-pick abc123',
      'npm test',
      'node bin/run-test-suite.js tests/x.test.js',
      'node --test tests/x.test.js',
      'node bin/land.js submit',
      'node bin/land.js status',
      'ls -la',
      'cat package.json',
      'grep -rn queue lib/oneoff',
      'sed -n 1,20p lib/oneoff/ledger.js',
      'head -20 file.txt',
      'tail -20 file.txt',
      'find . -name "*.js"',
      'wc -l file.txt',
      'git status && npm test',
      'ls | wc -l',
      'cat file.txt > out.txt',
    ]) {
      assert.deepEqual(decide({ toolName: 'Bash command', toolInput: { command } }), { decision: 'allow', rule: 'bash_in_worktree' }, command);
    }
    // The deny row is "a worktree/branch that is NOT its own" — its OWN worktree/branch is not
    // denied, and the allow list is closed, so it falls through to the existing cascade.
    assert.equal(decide({ toolName: 'Bash command', toolInput: { command: `git worktree remove ${WT}` } }), null);
    assert.equal(decide({ toolName: 'Bash command', toolInput: { command: `git branch -D ${BRANCH}` } }), null);
  });

  test('compound: deny wins over an allowed neighbour; an unknown segment falls through', () => {
    assert.deepEqual(decide({ toolName: 'Bash command', toolInput: { command: 'git add -A && git push' } }), { decision: 'deny', rule: 'git_push' });
    assert.deepEqual(decide({ toolName: 'Bash command', toolInput: { command: 'git status; git push origin main' } }), { decision: 'deny', rule: 'git_push' });
    assert.deepEqual(decide({ toolName: 'Bash command', toolInput: { command: 'ls | grep x && git push' } }), { decision: 'deny', rule: 'git_push' });
    // ANY segment outside the table ⇒ no opinion (null), never a partial allow.
    assert.equal(decide({ toolName: 'Bash command', toolInput: { command: 'curl http://x' } }), null);
    assert.equal(decide({ toolName: 'Bash command', toolInput: { command: 'git status && curl http://x' } }), null);
    assert.equal(decide({ toolName: 'Bash command', toolInput: { command: 'rm -rf build' } }), null);
    assert.equal(decide({ toolName: 'Bash command', toolInput: { command: 'find . -delete' } }), null);
    assert.equal(decide({ toolName: 'Bash command', toolInput: { command: 'sed s/a/b/ file.txt' } }), null);
    assert.equal(decide({ toolName: 'Bash command', toolInput: { command: 'git status > /etc/out' } }), null);
  });

  test('a whole-clause command substitution is judged, and no unvetted substitution is ever allowed', () => {
    // `X=$(git push)` IS a push: the splitter hands the assignment's own inner command over.
    assert.deepEqual(decide({ toolName: 'Bash command', toolInput: { command: 'X=$(git push)' } }), { decision: 'deny', rule: 'git_push' });
    // A substitution inside an ARGUMENT is never blessed (null → the existing cascade decides), so a
    // hidden command can never be allowed by this policy — only left to the cascade that ran before it.
    assert.equal(decide({ toolName: 'Bash command', toolInput: { command: 'echo "$(git push)"' } }), null);
    assert.equal(decide({ toolName: 'Bash command', toolInput: { command: 'git status "$(curl http://x)"' } }), null);
    assert.equal(decide({ toolName: 'Bash command', toolInput: { command: 'git commit -m "$(git push)"' } }), null);
    // A substitution the repo's own read-only judge VETS is not unvetted — the read-only inner
    // command stays allowed (lib/approval-clause-policy.js#hasUnvettedEmbeddedSubstitution).
    assert.deepEqual(decide({ toolName: 'Bash command', toolInput: { command: 'git status $(git rev-parse HEAD)' } }), { decision: 'allow', rule: 'bash_in_worktree' });
    // A commit message that MENTIONS a push is a commit, not a push.
    assert.deepEqual(
      decide({ toolName: 'Bash command', toolInput: { command: 'git commit -m "fix: never git push from here"' } }),
      { decision: 'allow', rule: 'bash_in_worktree' },
    );
    const heredoc = "git commit -F - <<'EOF'\nfix: git push stays manual\nEOF";
    assert.deepEqual(decide({ toolName: 'Bash command', toolInput: { command: heredoc } }), { decision: 'allow', rule: 'bash_in_worktree' });
  });

  test('the cwd must be inside the worktree for anything the allow list covers', () => {
    const outside = path.join(os.tmpdir(), 'somewhere-else');
    assert.equal(decide({ toolName: 'Bash command', cwd: outside, toolInput: { command: 'git status' } }), null);
    // A subdirectory of the worktree is still inside it.
    assert.deepEqual(decide({ toolName: 'Bash command', cwd: path.join(WT, 'sub'), toolInput: { command: 'git status' } }), { decision: 'allow', rule: 'bash_in_worktree' });
    // A deny rule is unqualified: it holds whatever the cwd is.
    assert.deepEqual(decide({ toolName: 'Bash command', cwd: outside, toolInput: { command: 'git push' } }), { decision: 'deny', rule: 'git_push' });
  });

  test('tools the table says nothing about fall through (null)', () => {
    for (const toolName of ['WebFetch', 'Task', 'TodoWrite', 'mcp__memda__memda_delegate_implementation', 'Skill']) {
      assert.equal(decide({ toolName, toolInput: { command: 'x' } }), null, toolName);
    }
    assert.equal(decide({ toolName: 'Write', toolInput: {} }), null, 'a write with no target has no opinion');
    assert.equal(decide({ toolName: 'Bash command', toolInput: { command: '   ' } }), null);
  });

  test('the gate result shape and its reason carry the rule (`queue_policy:<rule>`)', () => {
    withAttemptRow(ATTEMPT);
    const allow = policy.queueSessionPolicyGate({ context: editContext(`${WT}/lib/x.js`), session: SESSION, envelope: { sessionId: SESSION.id } });
    assert.equal(allow.decision, 'allow');
    assert.equal(allow.terminal, true);
    assert.equal(allow.decidedBy, 'queue_policy');
    assert.equal(allow.riskLevel, 'low');
    assert.equal(allow.reason, 'queue_policy:edit_in_worktree');
    assert.equal(allow.queuePolicyRule, 'edit_in_worktree');
    const deny = policy.queueSessionPolicyGate({ context: bashContext('git push origin HEAD'), session: SESSION, envelope: { sessionId: SESSION.id } });
    assert.equal(deny.decision, 'deny');
    assert.equal(deny.terminal, true);
    assert.equal(deny.decidedBy, 'queue_policy');
    assert.equal(deny.reason, 'queue_policy:git_push');
    // No row / no opinion ⇒ pass-through.
    assert.equal(policy.queueSessionPolicyGate({ context: bashContext('git push'), session: { id: NO_ROW, cwd: WT }, envelope: { sessionId: NO_ROW } }), null);
    assert.equal(policy.queueSessionPolicyGate({ context: bashContext('curl http://x'), session: SESSION, envelope: { sessionId: SESSION.id } }), null);
    assert.equal(policy.queueSessionPolicyGate({}), null);
  });

  test('a terminal (non-open) ledger state is not a queue attempt any more', () => {
    withAttemptRow({ ...ATTEMPT, state: 'landed' });
    assert.equal(policy.queueSessionPolicyGate({ context: bashContext('git push'), session: SESSION, envelope: { sessionId: SESSION.id } }), null);
    withAttemptRow({ ...ATTEMPT, state: 'reaped' });
    assert.equal(policy.oneoffAttemptOf(SESSION.id).state, 'reaped');
    assert.equal(policy.queueSessionPolicyGate({ context: bashContext('git push'), session: SESSION, envelope: { sessionId: SESSION.id } }), null);
    policy.setOneoffAttemptOf(null);
  });
});

// ---------------------------------------------------------------------------------------------
// 2. lib/oneoff/ledger-instance.js — the production resolver, over a REAL ledger (in-memory db).
// ---------------------------------------------------------------------------------------------

describe('ledger-instance — the production attempt resolver', () => {
  const Database = require('better-sqlite3');
  let db = null;
  let ledger = null;

  beforeEach(() => {
    if (db) return;
    db = new Database(':memory:');
    domainHandle = db;
    ledger = createOneOffLedger({ db });
  });

  test('an OPEN row for a session is returned; a terminal row, an unknown session and a blank id are null', () => {
    const open = ledger.intent({ family: 'red_fixer', workKind: 'fix_request' });
    ledger.bind(open.id, { ctmSessionId: 'sess-invented-open', worktreePath: WT, branch: BRANCH });
    const row = ledgerInstance.attemptOf('sess-invented-open');
    assert.equal(row.id, open.id);
    assert.equal(row.worktree_path, WT);
    assert.equal(row.state, 'running');
    assert.equal(ledgerInstance.attemptOf('sess-invented-unknown'), null);
    assert.equal(ledgerInstance.attemptOf(''), null);
    assert.equal(ledgerInstance.attemptOf(null), null);
    // A terminal row is not "open" — its approvals belong to the human cascade again.
    ledger.end(open.id, { state: 'landed', reason: 'test' });
    assert.equal(ledgerInstance.attemptOf('sess-invented-open'), null);
    // `ending` is still live.
    const second = ledger.intent({ family: 'red_fixer', workKind: 'fix_request' });
    ledger.bind(second.id, { ctmSessionId: 'sess-invented-ending', worktreePath: WT, branch: BRANCH });
    ledger.beginEnd(second.id, { why: 'work item closed' });
    assert.equal(ledgerInstance.attemptOf('sess-invented-ending').state, 'ending');
  });
});

// ---------------------------------------------------------------------------------------------
// 3. The wiring: the REAL decideApproval cascade.
// ---------------------------------------------------------------------------------------------

describe('decideApproval — the queue policy is the decider for a ledger session', () => {
  beforeEach(() => policy.setOneoffAttemptOf(null));
  after(() => policy.setOneoffAttemptOf(null));

  test('an Edit inside the worktree is allowed by queue_policy — no AI call, no escalation', async () => {
    withAttemptRow(ATTEMPT);
    const callModel = countingModel(SAFE_LLM_REPLY);
    const plan = await decideApproval(editContext(`${WT}/lib/x.js`), SESSION, { callModel, sessionId: SESSION.id });
    assert.equal(plan.decision, 'allow');
    assert.equal(plan.decidedBy, 'queue_policy');
    assert.equal(plan.reason, 'queue_policy:edit_in_worktree');
    assert.equal(plan.riskLevel, 'low');
    assert.equal(callModel.calls, 0, 'the AI fallback was never consulted');
    // The queue policy is applied BY the explicit-policy gate, and its verdict is terminal:
    // no gate below it ran — no permission rule, no heuristic, no AI review, no card.
    assert.deepEqual(plan.trace.map((entry) => entry.gate), ['hard-floor', 'explicit-policy']);
    const [decider] = plan.trace.slice(1);
    assert.equal(decider.source, 'queue_policy');
    assert.equal(decider.reason, 'queue_policy:edit_in_worktree');
    assert.equal(decider.outcome, 'allow');
  });

  test('a ledger session asking `git push origin HEAD` is denied by queue_policy:git_push', async () => {
    withAttemptRow(ATTEMPT);
    const callModel = countingModel(SAFE_LLM_REPLY);
    const plan = await decideApproval(bashContext('git push origin HEAD'), SESSION, { callModel, sessionId: SESSION.id });
    assert.equal(plan.decision, 'deny');
    assert.equal(plan.reason, 'queue_policy:git_push');
    assert.equal(plan.decidedBy, 'queue_policy');
    assert.equal(callModel.calls, 0, 'the AI fallback is never asked about a denied push');
    assert.deepEqual(plan.trace.map((entry) => entry.gate), ['hard-floor', 'explicit-policy']);
    assert.equal(plan.trace[1].source, 'queue_policy');
  });

  test('control: the SAME request from a session with no ledger row reaches the existing path', async () => {
    withAttemptRow(ATTEMPT); // only SESSION.id has a row
    const otherSession = { id: NO_ROW, cwd: WT };
    const withRow = await decideApproval(bashContext('git push origin HEAD'), SESSION, { callModel: countingModel(SAFE_LLM_REPLY), sessionId: SESSION.id });
    const callModel = countingModel(SAFE_LLM_REPLY);
    const noRow = await decideApproval(bashContext('git push origin HEAD'), otherSession, { callModel, sessionId: NO_ROW });
    assert.equal(noRow.decidedBy === 'queue_policy', false);
    assert.notEqual(noRow.reason, withRow.reason);
    assert.ok(callModel.calls >= 1, 'the existing cascade still runs (the AI fallback was consulted)');
    // Byte-for-byte the earlier plan: the same request with the flag off, ledger row present.
    const previous = process.env.CTM_ONEOFF_QUEUE_POLICY;
    try {
      process.env.CTM_ONEOFF_QUEUE_POLICY = '0';
      const flagOff = await decideApproval(bashContext('git push origin HEAD'), SESSION, { callModel: countingModel(SAFE_LLM_REPLY), sessionId: SESSION.id });
      assert.equal(planShape(flagOff), planShape(noRow), 'no-row === flag-off: the policy is exactly inert');
    } finally {
      if (previous === undefined) delete process.env.CTM_ONEOFF_QUEUE_POLICY;
      else process.env.CTM_ONEOFF_QUEUE_POLICY = previous;
    }
  });

  test('compound through the cascade: deny, allow, and fall-through', async () => {
    withAttemptRow(ATTEMPT);
    const denied = await decideApproval(bashContext('git add -A && git push'), SESSION, { callModel: countingModel(SAFE_LLM_REPLY), sessionId: SESSION.id });
    assert.equal(denied.decision, 'deny');
    assert.equal(denied.reason, 'queue_policy:git_push');
    const allowed = await decideApproval(bashContext('git status && npm test'), SESSION, { callModel: countingModel(SAFE_LLM_REPLY), sessionId: SESSION.id });
    assert.equal(allowed.decision, 'allow');
    assert.equal(allowed.decidedBy, 'queue_policy');
    assert.equal(allowed.reason, 'queue_policy:bash_in_worktree');
    const control = await decideApproval(bashContext('curl http://x'), { id: NO_ROW, cwd: WT }, { callModel: countingModel(SAFE_LLM_REPLY), sessionId: NO_ROW });
    const fellThrough = await decideApproval(bashContext('curl http://x'), SESSION, { callModel: countingModel(SAFE_LLM_REPLY), sessionId: SESSION.id });
    assert.equal(fellThrough.decidedBy === 'queue_policy', false);
    assert.equal(planShape(fellThrough), planShape(control), 'an unknown command is the unchanged cascade');
  });

  test('a write outside the worktree is denied through the cascade', async () => {
    withAttemptRow(ATTEMPT);
    const plan = await decideApproval(editContext(path.join(WT, '..', 'other', 'file.js')), SESSION, { callModel: countingModel(SAFE_LLM_REPLY), sessionId: SESSION.id });
    assert.equal(plan.decision, 'deny');
    assert.equal(plan.reason, 'queue_policy:write_outside_worktree');
  });

  test('the flag (CTM_ONEOFF_QUEUE_POLICY=0) restores the earlier cascade for a ledger session', async () => {
    withAttemptRow(ATTEMPT);
    const previous = process.env.CTM_ONEOFF_QUEUE_POLICY;
    try {
      process.env.CTM_ONEOFF_QUEUE_POLICY = '0';
      const edited = await decideApproval(editContext(`${WT}/lib/x.js`), SESSION, { callModel: countingModel(SAFE_LLM_REPLY), sessionId: SESSION.id });
      assert.equal(edited.decidedBy === 'queue_policy', false);
    } finally {
      if (previous === undefined) delete process.env.CTM_ONEOFF_QUEUE_POLICY;
      else process.env.CTM_ONEOFF_QUEUE_POLICY = previous;
    }
  });
});
