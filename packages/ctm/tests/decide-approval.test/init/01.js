'use strict';
const S = require('../state');
const loadTest = require('../parts/01-load-test');
const assert = require('node:assert');



// Tests for decideApproval() — the shared, side-effect-free auto-approval
// decision used by BOTH the Claude/Codex PTY path (handleApprovalCheck) and the
// Memda coding bridge (/api/permissions/memda-check). It must run the SAME
// cascade: dangerous-command blocklist -> permission rules -> learned rules ->
// per-clause heuristic risk -> goal-aligned verifier, returning allow/ask
// WITHOUT broadcasts, keystrokes, or DB writes.

{ const __split_t = require('node:test'); S.describe = __split_t.describe; S.it = __split_t.it; S.after = __split_t.after; S.afterEach = __split_t.afterEach; }


// The blocklist has no built-in patterns any more. These two user-authored
// patterns stand in for the deleted built-ins that most of this file's
// fixtures ('rm -rf /' and 'halt') used to exercise — every test below that
// expects `decidedBy === 'blocklist'` now depends on the caller having
// configured a rule that matches, exactly like a real user would in the
// Permission tab.
S.RM_ROOT_PATTERN = {
  // Recursive rm of / itself, of /tmp itself (top-level dir), or of any
  // target containing a dot-segment ('/tmp/../etc' resolves to /etc). This
  // is a deliberately narrow stand-in, NOT a reimplementation of the deleted
  // smart-rm target matcher — it only needs to satisfy this file's fixtures.
  source: 'rm\\s+-[a-zA-Z]*r[a-zA-Z]*\\s+(?:/(?:\\s|$)|/tmp(?:\\s|$)|\\S*\\.\\.\\/)',
  reason: 'rm targeting / or a top-level system path',
  category: 'destruction',
};
S.HALT_PATTERN = { source: '\\bhalt\\b', reason: 'halt', category: 'shutdown' };
S.DEFAULT_BLOCKLIST_CONFIG = { customPatterns: [S.RM_ROOT_PATTERN, S.HALT_PATTERN] };

// Mutable test state, read by the mocked db.
S.state = {
  settings: {
    approval_blocklist_enabled: true,
    approval_blocklist_config: S.DEFAULT_BLOCKLIST_CONFIG,
    auto_approval_verifier_enabled: false, // off by default → deterministic
  },
  permRules: [],
  approvalRules: [],
  decisionRows: [],
};

S.mockDb = {
  getSetting: (key, def) => (key in S.state.settings ? S.state.settings[key] : def),
  listPermRules: () => S.state.permRules,
  findApprovalRuleBySignature: () => null,
  listApprovalRules: () => S.state.approvalRules,
  addApprovalDecision: row => { S.state.decisionRows.push(row); return S.state.decisionRows.length; },
  incrementApprovalRuleMatch: () => {},
};

S.dbPath = S.__require.resolve('../db');
S.savedCache = S.__require.cache[S.dbPath];
S.__require.cache[S.dbPath] = { id: S.dbPath, filename: S.dbPath, loaded: true, exports: S.mockDb };

// This unit tier exercises the real parser/policy with deterministic time.
// Worker transport, real deadlines, and target enrichment are integration tests.
S.shellSemanticClientPath = S.__require.resolve('../workers/shell-semantic-client');
S.savedShellSemanticClientCache = S.__require.cache[S.shellSemanticClientPath];
S.realShellSemanticClient = S.__require(S.shellSemanticClientPath);
{ const __split_t = require('@memda/shared/shell-semantic-runner'); S.createShellSemanticAnalyzer = __split_t.createShellSemanticAnalyzer; }
// A tree-sitter Parser instance carries mutable internal state (incremental
// parse tree/cursor) across calls. This file exercises 800+ lines of
// benign AND deliberately malformed shell fixtures through the SAME
// analyzer wiring; reusing one Parser instance for the whole file made a
// test's pass/fail depend on what ran before it in file order (ORDER_DEPENDENT).
// Only the loaded Language (stateless, expensive to load) is cached —
// every call gets its own fresh Parser instance bound to it.
S.testLanguage = undefined;

{ const __split_t = S.createShellSemanticAnalyzer({
  loadParser: loadTest.loadTestParser,
  now: () => 0,
}); S.analyzeShellCommandForApproval = __split_t.analyzeShellStructure; }
S.__require.cache[S.shellSemanticClientPath] = {
  id: S.shellSemanticClientPath,
  filename: S.shellSemanticClientPath,
  loaded: true,
  exports: { ...S.realShellSemanticClient, analyzeShellCommandForApproval: S.analyzeShellCommandForApproval },
};

{ const __split_t = require('../../../approval-agent'); S.decideApproval = __split_t.decideApproval; S._splitShellClauses = __split_t._splitShellClauses; S.setApprovalRuleAuditRecorder = __split_t.setApprovalRuleAuditRecorder; S.handleApprovalCheck = __split_t.handleApprovalCheck; S.handleApprovalRescueCandidate = __split_t.handleApprovalRescueCandidate; S.getApprovalBlocklistPolicyRevision = __split_t.getApprovalBlocklistPolicyRevision; S.classifyBlockReason = __split_t.classifyBlockReason; S.setLifecyclePtyWriter = __split_t.setLifecyclePtyWriter; }
{ const __split_t = require('../../../lib/pty-approval-scheduler'); S._setApprovalClock = __split_t._setApprovalClock; }
{ const __split_t = require('../../helpers/fake-approval-clock'); S.createFakeApprovalClock = __split_t.createFakeApprovalClock; }
// The scheduler's delivery budget runs on a fake now/sleep pair (sleep advances the fake now),
// so no case waits on real time.
S._setApprovalClock(S.createFakeApprovalClock());
// See the identical comment in the other approval-*.test.js files -- this wires the fake
// ptyProcess.write mocks back up now that approval-agent.js no longer writes directly.
S.setLifecyclePtyWriter((session, data) => { if (session && session.ptyProcess && typeof session.ptyProcess.write === 'function') session.ptyProcess.write(data); });
{ const __split_t = require('../../../lib/approval-reason-codes'); S.isApprovalReason = __split_t.isApprovalReason; }
{ const __split_t = require('../../../lib/codex-approval-bridge'); S.parseCodexApprovalRequest = __split_t.parseCodexApprovalRequest; }
{ const __split_t = require('../../../lib/codex-approval-proxy-runtime'); S.decideCodexApprovalRequest = __split_t.decideCodexApprovalRequest; }

S.after(() => {
  S._setApprovalClock(null);
  if (S.savedCache) S.__require.cache[S.dbPath] = S.savedCache;
  else delete S.__require.cache[S.dbPath];
  if (S.savedShellSemanticClientCache) S.__require.cache[S.shellSemanticClientPath] = S.savedShellSemanticClientCache;
  else delete S.__require.cache[S.shellSemanticClientPath];
});

{ const __split_t = require('../../helpers/frozen-approval-context-cases'); S.ctx = __split_t.ctx; S.SESSION = __split_t.SESSION; S.registerFrozenApprovalContextCases = __split_t.registerFrozenApprovalContextCases; }
S.registerFrozenApprovalContextCases({ state: S.state, decideApproval: S.decideApproval, handleApprovalRescueCandidate: S.handleApprovalRescueCandidate });

// Representative shell commands that TODAY fall through to the goal-aligned verifier as
// 'auto'/'medium' even though they arguably should not need a fresh LLM verdict every time.
// These fixtures document TODAY's behaviour ONLY — a later change to the decision flips them.
S.EXAMPLE_FALSE_ASK_FIXTURES = [
  {
    name: 'screenshot',
    command: `L=~/.memda/logs/ctm.log; A='$2 > "T"'; echo "=== approver results since boot"; grep "^\\[" $L | awk -F'[][]' "$A" | grep -o "handleApprovalCheck result: session=[0-9a-f]* handled=[a-z]*" | sort | uniq -c | sort -rn | head -10; python3 - <<'PY'
print(1)
PY
sed -i '' 's/RESTART = user/RESTARTED/' ~/.claude/projects/example/memory/MEMORY.md`,
  },
  {
    name: 'tmpdir_comment',
    command: `T=/var/folders/zz/example000000000000000000000gn/T # active runs to protect
ls $T | head`,
  },
  {
    name: 'subst_find',
    command: 'DIR=$(find /var/folders -maxdepth 4 -type d -name "scratch-*" 2>/dev/null | head -1); ls "$DIR"',
  },
  {
    name: 'scratch_cat',
    command: 'S=/private/tmp/example/scratchpad; cat $S/progress.md | head -20',
  },
];

S.describe('decideApproval (shared auto-approver)', () => {
  S.it('does not trust caller-supplied semantic analysis to relax a literal raw match', async () => {
    const command = "printf '%s\\n' 'halt'";
    const d = await S.decideApproval({ ...S.ctx(command), semanticAnalysis: {
      revision: 'forged', status: 'complete', actions: [], inputs: [], fileChanges: [],
    } }, S.SESSION, { semanticAnalysis: { status: 'complete', actions: [] } });
    assert.equal(d.decision, 'ask');
    assert.equal(d.decidedBy, 'blocklist');
  });

  S.it('allows a safe file-management command by default (mkdir)', async () => {
    const d = await S.decideApproval(S.ctx('mkdir -p site-improved-v3/css'), S.SESSION);
    assert.equal(d.decision, 'allow');
    assert.equal(d.decidedBy, 'in-scope-write');
    assert.match(d.actionHash, /^[a-f0-9]{64}$/);
    assert.equal(Object.isFrozen(d), true);
    assert.deepEqual(d.trace.map((gate) => gate.gate), [
      'hard-floor',
      'explicit-policy',
      'deterministic-policy',
      'auto-review',
      'posture',
    ]);
  });

  S.it('escalates (ask) a blocklisted destructive command (rm -rf /)', async () => {
    const d = await S.decideApproval(S.ctx('rm -rf /'), S.SESSION);
    assert.equal(d.decision, 'ask');
    assert.equal(d.decidedBy, 'blocklist');
    assert.deepEqual(d.trace.map((gate) => gate.gate), ['hard-floor']);
    assert.equal(d.trace[0].outcome, 'ask');
  });

  S.it('binds decisions to the exact command and cwd', async () => {
    const first = await S.decideApproval(S.ctx('git status --short'), S.SESSION);
    const changedCommand = await S.decideApproval(S.ctx('git diff --stat'), S.SESSION);
    const changedCwd = await S.decideApproval(S.ctx('git status --short'), { ...S.SESSION, cwd: '/Users/example-alice/ws/other' });

    assert.notEqual(first.actionHash, changedCommand.actionHash);
    assert.notEqual(first.actionHash, changedCwd.actionHash);
  });

  S.it('binds actionHash to exact argv when legacy display strings collide', async () => {
    const left = await S.decideApproval(
      { ...S.ctx('printf a b c'), argv: ['printf', 'a b', 'c'] }, S.SESSION,
    );
    const right = await S.decideApproval(
      { ...S.ctx('printf a b c'), argv: ['printf', 'a', 'b c'] }, S.SESSION,
    );
    assert.notEqual(left.actionHash, right.actionHash);
  });

  S.it('escalates a destructive clause hidden in a compound command (ls && rm -rf /)', async () => {
    const d = await S.decideApproval(S.ctx('ls -la && rm -rf /'), S.SESSION);
    assert.equal(d.decision, 'ask');
    assert.equal(d.decidedBy, 'blocklist');
  });

  S.it('classifies a read-only git status as low risk (baseline)', async () => {
    const d = await S.decideApproval(S.ctx('git status --short'), S.SESSION);
    assert.equal(d.decision, 'allow');
    assert.equal(d.riskLevel, 'low');
  });

  S.it('classifies `git -C <repo> status` as low risk — global options do not defeat read-only classification', async () => {
    // Matches Claude Code / Codex: `git -C <path> <sub>` is the same risk as
    // `git <sub>`. Before the fix this fell through as medium (unrecognized).
    const d = await S.decideApproval(S.ctx('git -C /Users/example-alice/ws/sample-repo status --short 2>&1 | head -40'), S.SESSION);
    assert.equal(d.decision, 'allow');
    assert.equal(d.riskLevel, 'low');
  });

  S.it('classifies `git --no-pager diff` as low risk', async () => {
    const d = await S.decideApproval(S.ctx('git --no-pager diff'), S.SESSION);
    assert.equal(d.riskLevel, 'low');
  });

  // A rule whose pattern is the bare 'bash command' header names no object, so
  // findMatchingRule refuses it. Before the fix it matched every Bash prompt and this path
  // only RECORDED a broad-rule observation; now the rule never matches, the decision is
  // the heuristic's own, and nothing is recorded.
  S.it('a bare-header Bash rule (311) no longer matches, so no broad-rule observation is recorded', async () => {
    const observations = [];
    S.state.approvalRules = [{
      id: 311,
      enabled: 1,
      pattern: 'bash command',
      command_signature: 'bash command',
      label: 'Broad Bash',
      risk_level: 'medium',
    }];
    S.setApprovalRuleAuditRecorder((sessionId, observation) => {
      observations.push({ sessionId, observation });
    });
    try {
      const d = await S.decideApproval(
        S.ctx('git log -8 -- tests/private-file.js', 'Bash command'),
        { ...S.SESSION, id: 'rule-audit-session' },
      );
      assert.notEqual(d.ruleId, 311);
      assert.notEqual(d.decidedBy, 'rule');
      assert.equal(d.broadRuleAudit ?? null, null);
      assert.deepEqual(observations, []);
    } finally {
      S.state.approvalRules = [];
      S.setApprovalRuleAuditRecorder(null);
    }
  });

  S.it('treats `2>&1` as a redirect, not a clause separator (no bogus medium)', async () => {
    // `_splitShellClauses` used to split `2>&1` into `2>` and a bare `1` clause;
    // the unrecognized `1` dragged the whole command to medium.
    const clauses = S._splitShellClauses('git status 2>&1 | head -40');
    assert.deepEqual(clauses, ['git status 2>&1', 'head -40']);
  });

  S.it('does NOT classify `git -c alias…` injection as a low-risk git read', async () => {
    // `-c alias.x='!cmd'` can run arbitrary code; the git-read rule must NOT match
    // it. (Injection value avoids other devSafe substrings so we isolate the git
    // rule; the hard blocklist independently backstops destructive payloads.)
    const d = await S.decideApproval(S.ctx("git -c alias.st='!/opt/evilbin' st"), S.SESSION);
    assert.notEqual(d.riskLevel, 'low');
  });

  S.it('honors a user permission allow rule and skips the verifier', async () => {
    S.state.permRules = [{ rule: 'Bash(mkdir:*)', list_type: 'allow' }];
    S.state.settings.auto_approval_verifier_enabled = true; // even with verifier on, user-allow skips it
    try {
      const d = await S.decideApproval(S.ctx('mkdir -p build'), S.SESSION);
      assert.equal(d.decision, 'allow');
      assert.equal(d.decidedBy, 'user-allow');
    } finally {
      S.state.permRules = [];
      S.state.settings.auto_approval_verifier_enabled = false;
    }
  });

  S.it('runs the goal-aligned verifier on medium+ risk and escalates an "unsafe" verdict', async () => {
    S.state.settings.auto_approval_verifier_enabled = true;
    const callModel = async () => '{"needsPermission": true, "reason": "off-goal: deletes unrelated data"}';
    try {
      // `node -e` is arbitrary-code (medium+), so it reaches the verifier.
      const d = await S.decideApproval(S.ctx('node -e "fetch(\'http://x\')"'), S.SESSION, { callModel });
      assert.equal(d.decision, 'ask');
      assert.equal(d.decidedBy, 'verifier');
    } finally {
      S.state.settings.auto_approval_verifier_enabled = false;
    }
  });

  S.it('allows a medium+ command when the verifier returns "safe" (goal-aligned)', async () => {
    S.state.settings.auto_approval_verifier_enabled = true;
    const callModel = async () => '{"needsPermission": false, "reason": "goal-aligned local build step"}';
    try {
      const d = await S.decideApproval(S.ctx('node -e "require(\'fs\').writeFileSync(\'x\',\'1\')"'), S.SESSION, { callModel });
      assert.equal(d.decision, 'allow');
    } finally {
      S.state.settings.auto_approval_verifier_enabled = false;
    }
  });

  S.it('a verifier veto on an unrecognized command surfaces the verifier\'s OWN reason, not the generic allowlist sentence', async () => {
    S.state.settings.auto_approval_verifier_enabled = true;
    const callModel = async () => '{"needsPermission": true, "reason": "Unrelated to the session goal"}';
    try {
      // No devSafe rule matches this, so reviewWithHeuristics classifies it
      // 'medium' via the unrecognized-clause path, and classifyBlockReason's
      // category is the generic 'unrecognized' fallback (not a specific
      // high-risk-pattern/arbitrary-code/find-exec category) — so the crisp
      // classifyBlockReason sentence must yield to the verifier's real reason.
      const d = await S.decideApproval(S.ctx('some-unknown-binary --flag'), S.SESSION, { callModel });
      assert.equal(d.decision, 'ask');
      assert.equal(d.decidedBy, 'verifier');
      assert.match(d.reason, /Unrelated to the session goal/);
      assert.doesNotMatch(d.reason, /Not on the safe-command allowlist/);
    } finally {
      S.state.settings.auto_approval_verifier_enabled = false;
    }
  });

  S.it('a verifier veto on a SPECIFIC block category (arbitrary code) keeps the crisp classifyBlockReason sentence', async () => {
    S.state.settings.auto_approval_verifier_enabled = true;
    const callModel = async () => '{"needsPermission": true, "reason": "off-goal: deletes unrelated data"}';
    try {
      const d = await S.decideApproval(S.ctx('node -e "1"'), S.SESSION, { callModel });
      assert.equal(d.decision, 'ask');
      assert.equal(d.decidedBy, 'verifier');
      assert.match(d.reason, /Runs arbitrary code/);
    } finally {
      S.state.settings.auto_approval_verifier_enabled = false;
    }
  });

  S.it('command made only of shell no-op builtins (`:`) allows WITHOUT ever calling the verifier', async () => {
    S.state.settings.auto_approval_verifier_enabled = true;
    // A throwing callModel alone proves nothing — the verifier swallows the
    // throw into 'unknown' and a medium command still allows. Count the calls.
    let verifierCalls = 0;
    const callModel = async () => { verifierCalls += 1; return '{"needsPermission": true, "reason": "off-goal"}'; };
    try {
      const d = await S.decideApproval(S.ctx(':'), S.SESSION, { callModel });
      assert.equal(d.decision, 'allow');
      assert.equal(d.riskLevel, 'low');
      assert.equal(verifierCalls, 0);
    } finally {
      S.state.settings.auto_approval_verifier_enabled = false;
    }
  });
});

S.describe('decideApproval — Codex structured semantic evidence', () => {
  let rpcSequence = 0;
  const request = (command, extra = {}) => {
    const parsed = S.parseCodexApprovalRequest('item/commandExecution/requestApproval', {
      itemId: `item-${++rpcSequence}`, command, cwd: S.SESSION.cwd, ...extra,
    });
    parsed.request = { ...parsed.request, rpcId: `rpc-${rpcSequence}` };
    return parsed;
  };
  const throughProxy = (parsed, approvalAgent = { decideApproval: S.decideApproval }) => (
    S.decideCodexApprovalRequest({
      request: parsed, approvalAgent: { getApprovalBlocklistPolicyRevision: S.getApprovalBlocklistPolicyRevision, ...approvalAgent }, session: { ...S.SESSION, id: 'structured-session' },
      sessionId: 'structured-session', runtimeBinding: 'structured-session:7',
    })
  );

  // NOTE: the old version of this test also asserted that 'printf %s halt'
  // (halt as a printf ARGUMENT, not an executable) reached the permission
  // rule instead of the blocklist — that relied on the built-in-only "proven
  // inert argument" softening (workers/approval-blocklist.js's deleted
  // `_provenInertMatch`/`_plainLiteralUtility`). User custom patterns are
  // explicitly raw-text (see approval-blocklist.js header) and get no such
  // softening, so a custom 'halt' pattern blocks 'printf %s halt' too — that
  // half of the scenario can no longer be expressed with the new design and
  // is intentionally dropped here. The half that's still meaningful (an
  // actual `halt` invocation aborts) is kept.
  S.it('executable halt aborts', async () => {
    assert.equal(await throughProxy(request('halt')), 'abort');
  });

  S.it('v2 canonical shell argv is statically decoded before semantic policy', async () => {
    // NOTE: the old version of this test decoded 'printf %s halt' for the
    // "allow" leg, proving the decoded script was policy-checked rather than
    // the outer /bin/bash -lc wrapper AND that literal 'halt' text was
    // recognized as inert. Only the decode-correctness half survives here —
    // the inert-argument softening it also exercised no longer exists for
    // user patterns (see note on the previous test), so the "allow" leg now
    // uses a command with no dangerous substring at all.
    const canonical = S.parseCodexApprovalRequest('execCommandApproval', {
      command: ['/bin/bash', '-lc', 'echo hi'], cwd: S.SESSION.cwd,
    }).semanticCommand.canonicalCommand;
    let verdict;
    assert.equal(await throughProxy(request(canonical), {
      decideApproval: async (...args) => {
        verdict = await S.decideApproval(...args);
        return verdict;
      },
    }), 'allow');
    assert.notEqual(verdict.decidedBy, 'blocklist');
    assert.notEqual(verdict.decidedBy, 'policy');
    assert.ok(verdict.trace.some(entry => entry.gate === 'explicit-policy'));
    const dangerous = S.parseCodexApprovalRequest('execCommandApproval', {
      command: ['/bin/bash', '-lc', 'halt'], cwd: S.SESSION.cwd,
    }).semanticCommand.canonicalCommand;
    assert.equal(await throughProxy(request(dangerous)), 'abort');
  });

  S.it('v2 unwrap rejects nonstandard shell paths and launch wrappers', async () => {
    for (const argv of [
      ['/tmp/bash', '-lc', "printf '%s' 'halt'"],
      ['env', '-C', '/tmp', '/bin/bash', '-lc', "printf '%s' 'halt'"],
    ]) {
      const canonical = S.parseCodexApprovalRequest('execCommandApproval', {
        command: argv, cwd: S.SESSION.cwd,
      }).semanticCommand.canonicalCommand;
      let verdict;
      assert.equal(await throughProxy(request(canonical), {
        decideApproval: async (...args) => {
          verdict = await S.decideApproval(...args);
          return verdict;
        },
      }), 'ask', canonical);
      assert.equal(verdict.decidedBy, 'policy', canonical);
      assert.match(verdict.reasonCode, /(?:canonical_shell_argv_unsupported|opaque_execution_wrapper)/);
    }
  });

  S.it('canonical wrappers preserve custom raw denies and exceptions in invocation space', async () => {
    const canonical = S.parseCodexApprovalRequest('execCommandApproval', {
      command: ['/bin/bash', '-lc', 'printf hello'], cwd: S.SESSION.cwd,
    }).semanticCommand.canonicalCommand;
    S.state.settings.approval_blocklist_config = {
      customPatterns: [{ source: '^/bin/bash', reason: 'explicit raw shell deny' }],
    };
    try {
      assert.equal(await throughProxy(request(canonical)), 'abort');
      S.state.settings.approval_blocklist_config.exceptions = [
        { source: '^/bin/bash', reason: 'explicit raw shell exception' },
      ];
      assert.equal(await throughProxy(request(canonical)), 'allow');
    } finally {
      S.state.settings.approval_blocklist_config = S.DEFAULT_BLOCKLIST_CONFIG;
    }
  });

  S.it('legacy exact argv preserves joined raw wrapper rules and exceptions', async () => {
    const legacy = S.parseCodexApprovalRequest('execCommandApproval', {
      callId: 'call-legacy-wrapper',
      command: ['/bin/bash', '-lc', 'printf hello'], cwd: S.SESSION.cwd,
    });
    legacy.request = { ...legacy.request, rpcId: 'rpc-legacy-wrapper' };
    S.state.settings.approval_blocklist_config = {
      customPatterns: [{ source: '^/bin/bash -lc printf', reason: 'legacy raw shell deny' }],
    };
    try {
      assert.equal(await throughProxy(legacy), 'abort');
      S.state.settings.approval_blocklist_config.exceptions = [
        { source: '^/bin/bash -lc printf', reason: 'legacy raw shell exception' },
      ];
      assert.equal(await throughProxy(legacy), 'allow');
    } finally {
      S.state.settings.approval_blocklist_config = S.DEFAULT_BLOCKLIST_CONFIG;
    }
  });

  S.it('legacy exact argv still blocks dangerous inner actions', async () => {
    const dangerous = S.parseCodexApprovalRequest('execCommandApproval', {
      callId: 'call-legacy-dangerous',
      command: ['/bin/bash', '-lc', 'halt'], cwd: S.SESSION.cwd,
    });
    dangerous.request = { ...dangerous.request, rpcId: 'rpc-legacy-dangerous' };
    assert.equal(await throughProxy(dangerous), 'abort');
  });

  S.it('missing commandActions-only and unsupported structured analysis ask, never abort', async () => {
    const missing = request(undefined, {
      commandActions: [{ type: 'read', command: 'halt' }],
    });
    assert.equal(await throughProxy(missing), 'ask');
    S.state.settings.approval_blocklist_enabled = false;
    try {
      assert.equal(await throughProxy(missing), 'ask');
    } finally {
      S.state.settings.approval_blocklist_enabled = true;
    }
    assert.equal(await throughProxy(request('eval halt')), 'ask');
  });

  S.it('managed network and nonlocal environment requests ask, never auto-accept or abort', async () => {
    for (const extra of [
      { networkApprovalContext: { host: 'example.invalid', port: 443 } },
      { environmentId: 'remote-fixture' },
    ]) {
      let verdict;
      assert.equal(await throughProxy(request('printf ok', extra), {
        decideApproval: async (...args) => {
          verdict = await S.decideApproval(...args);
          return verdict;
        },
      }), 'ask');
      assert.equal(verdict.decidedBy, 'policy');
      assert.match(verdict.reasonCode, /(?:network_context|execution_environment)_unmodeled/);
    }
  });

});

// Deny rules carrying ALLOW exceptions ("deny rm everywhere except under /tmp").
// A matching exception is an explicit allow (user-allow strength: verifier
// skipped); the blocklist still runs first and is never bypassed by it.
S.describe('decideApproval — deny-rule path exceptions', () => {
  const RM = ['r', 'm'].join(''); // test data, not a live command
  const denyRmExceptTmp = { rule: 'Bash(rm:*)', list_type: 'deny', exceptions: [{ type: 'path', value: '/tmp' }] };

  S.it('rm of a file under /tmp → explicit allow via the exception', async () => {
    S.state.permRules = [denyRmExceptTmp];
    try {
      const d = await S.decideApproval(S.ctx(`${RM} -f /tmp/scratch-file.js`), S.SESSION);
      assert.equal(d.decision, 'allow');
      assert.equal(d.decidedBy, 'user-allow');
      assert.match(d.reason, /excepted/i);
    } finally { S.state.permRules = []; }
  });

  S.it('rm outside /tmp → the deny stands (ask, user-deny)', async () => {
    S.state.permRules = [denyRmExceptTmp];
    try {
      const d = await S.decideApproval(S.ctx(`${RM} -f /Users/example-alice/ws/proj/file.js`), S.SESSION);
      assert.equal(d.decision, 'ask');
      assert.equal(d.decidedBy, 'user-deny');
    } finally { S.state.permRules = []; }
  });

  S.it('a second clause escaping /tmp defeats the exception', async () => {
    S.state.permRules = [denyRmExceptTmp];
    try {
      const d = await S.decideApproval(S.ctx(`${RM} /tmp/a && ${RM} -f /Users/example-alice/x`), S.SESSION);
      assert.equal(d.decision, 'ask');
      assert.equal(d.decidedBy, 'user-deny');
    } finally { S.state.permRules = []; }
  });

  S.it('dot-segment trick defeats the exception (blocklist catches it first)', async () => {
    S.state.permRules = [denyRmExceptTmp];
    try {
      const d = await S.decideApproval(S.ctx(`${RM} -rf /tmp/../etc`), S.SESSION);
      assert.equal(d.decision, 'ask');
      assert.equal(d.decidedBy, 'blocklist'); // smart rm matcher refuses dot-segments
    } finally { S.state.permRules = []; }
  });

  S.it('dot-segment still denied with the blocklist disabled (user-deny)', async () => {
    S.state.permRules = [denyRmExceptTmp];
    S.state.settings.approval_blocklist_enabled = false;
    try {
      const d = await S.decideApproval(S.ctx(`${RM} -rf /tmp/../etc`), S.SESSION);
      assert.equal(d.decision, 'ask');
      assert.equal(d.decidedBy, 'user-deny');
    } finally {
      S.state.permRules = [];
      S.state.settings.approval_blocklist_enabled = true;
    }
  });

  S.it('the blocklist floor is NOT bypassed by a rule exception (rm of /tmp itself)', async () => {
    S.state.permRules = [denyRmExceptTmp];
    try {
      const d = await S.decideApproval(S.ctx(`${RM} -rf /tmp`), S.SESSION);
      assert.equal(d.decision, 'ask');
      assert.equal(d.decidedBy, 'blocklist'); // top-level dir = blocklist root-class
    } finally { S.state.permRules = []; }
  });

  S.it('other verbs work the same way (deny chmod except /tmp)', async () => {
    S.state.permRules = [{ rule: 'Bash(chmod:*)', list_type: 'deny', exceptions: [{ type: 'path', value: '/tmp' }] }];
    try {
      const ok = await S.decideApproval(S.ctx('chmod -R 755 /tmp/build'), S.SESSION);
      assert.equal(ok.decision, 'allow');
      assert.equal(ok.decidedBy, 'user-allow');
      const bad = await S.decideApproval(S.ctx('chmod 600 /Users/example-alice/.ssh/config'), S.SESSION);
      assert.equal(bad.decision, 'ask');
      assert.equal(bad.decidedBy, 'user-deny');
    } finally { S.state.permRules = []; }
  });
});

// handleApprovalCheck must return { handled, reasonCode } on EVERY path — never a bare
// boolean — and reasonCode must always be a key of the closed enum in
// lib/approval-reason-codes.js. Each test below drives one named early exit.
S.describe('handleApprovalCheck — reasoned returns', () => {
  function makeSession() {
    const writes = [];
    return { writes, ptyProcess: { write: d => writes.push(d) } };
  }

  // Synthetic Claude Code Bash approval prompt (same shape as
  // tests/approval-blocklist-gate.test.js's fixture).
  function bashApprovalText(command) {
    return [
      '',
      '  Bash',
      `  ${command}`,
      '',
      '  Run this command',
      '',
      'Do you want to proceed?',
      '❯ 1. Yes',
      '  2. Yes, and don\'t ask again for Bash commands in this session',
      '  3. No, and tell Claude what to do differently (esc)',
      '',
    ].join('\n');
  }
  const CLAUDE_IDLE_COMPOSER = [
    '› Improve documentation in @filename',
    '',
    'auto mode on · shift+tab to cycle · ? for shortcuts',
  ].join('\n');

  S.afterEach(() => {
    S.state.permRules = [];
    S.state.approvalRules = [];
    S.state.decisionRows = [];
    S.state.settings.approval_blocklist_enabled = true;
  });

  S.it('every return carries a reasonCode that is a key of the closed enum, never a bare boolean', async () => {
    const text = bashApprovalText('ls /tmp');
    const result = await S.handleApprovalCheck('sess-shape', makeSession(), text, () => {}, 'claude-code', null, {
      snapshotProvider: async () => text,
      verifySnapshotProvider: async () => CLAUDE_IDLE_COMPOSER,
      verifyDelayMs: 1,
      scheduleTimeoutMs: 1000,
    });
    assert.equal(typeof result, 'object');
    assert.equal(typeof result.handled, 'boolean');
    assert.equal(S.isApprovalReason(result.reasonCode), true, `reasonCode "${result.reasonCode}" is not in the closed enum`);
  });

  S.it('invalid classification -> { handled:false, reasonCode:"provider_not_approved" }', async () => {
    const result = await S.handleApprovalCheck(
      'sess-invalid', makeSession(), 'this is not an approval prompt at all', () => {}, 'claude-code', null,
    );
    assert.deepEqual(result.handled, false);
    assert.equal(result.reasonCode, 'provider_not_approved');
  });

  S.it('dedupe (same prompt fingerprint within the window) -> { handled:false, reasonCode:"dedup_window" }', async () => {
    // A blocklist-triggered escalation is fast and deterministic (no scheduling).
    const text = bashApprovalText('rm -rf /');
    const session = makeSession();
    const first = await S.handleApprovalCheck('sess-dedup', session, text, () => {}, 'claude-code', null);
    assert.equal(first.handled, true); // escalated

    const second = await S.handleApprovalCheck('sess-dedup', session, text, () => {}, 'claude-code', null);
    assert.equal(second.handled, false);
    assert.equal(second.reasonCode, 'dedup_window');
  });

  S.it('policy re-evaluation bypasses only the same-prompt dedup and fences a stale expected revision', async () => {
    const text = bashApprovalText('rm -rf /');
    const session = makeSession();
    const revision = S.getApprovalBlocklistPolicyRevision();
    const first = await S.handleApprovalCheck('sess-policy-recheck', session, text, () => {}, 'claude-code', null);
    assert.equal(first.reasonCode, 'policy_ask');
    const rechecked = await S.handleApprovalCheck('sess-policy-recheck', session, text, () => {}, 'claude-code', null, {
      policyReevaluation: true,
      expectedBlocklistPolicyRevision: revision,
    });
    assert.equal(rechecked.reasonCode, 'policy_ask');
    const stale = await S.handleApprovalCheck('sess-policy-recheck', session, text, () => {}, 'claude-code', null, {
      policyReevaluation: true,
      expectedBlocklistPolicyRevision: 'stale-policy-revision',
    });
    assert.equal(stale.handled, false);
    assert.equal(stale.reasonCode, 'revalidation_mismatch');
    assert.deepEqual(session.writes, []);
  });

  S.it('the breaker (replaces the earlier latch) -> { handled:false, reasonCode:"breaker_open" } on the next detection', async () => {
    const text = bashApprovalText('ls /tmp');
    const session = makeSession();
    const options = {
      snapshotProvider: async () => text,
      verifySnapshotProvider: async () => 'provider changed to an unknown screen',
      verifyDelayMs: 1,
      scheduleTimeoutMs: 1000,
    };
    const first = await S.handleApprovalCheck('sess-latch', session, text, () => {}, 'claude-code', null, options);
    assert.equal(first.handled, false);
    assert.notEqual(first.reasonCode, 'breaker_open', 'the FIRST failed transition is not itself a latch hit');

    const second = await S.handleApprovalCheck('sess-latch', session, text, () => {}, 'claude-code', null, options);
    assert.equal(second.handled, false);
    assert.equal(second.reasonCode, 'breaker_open');
  });

  S.it('escalation (ask, not a deny rule) -> { handled:true, reasonCode:"policy_ask" }', async () => {
    const text = bashApprovalText('rm -rf /'); // blocklist: decidedBy='blocklist', decision='ask'
    const events = [];
    const result = await S.handleApprovalCheck('sess-ask', makeSession(), text, (sid, session, event) => events.push(event), 'claude-code', null);
    assert.equal(result.handled, true);
    assert.equal(result.reasonCode, 'policy_ask');
    assert.equal(S.state.decisionRows.at(-1).reasonCode, 'policy_ask');
    assert.equal(events.find(event => event.type === 'approval-decision').reasonCode, 'policy_ask');
    assert.match(S.state.decisionRows.at(-1).actionHash, /^[a-f0-9]{32,64}$/);
  });

  S.it('approval-decision carries the kernel semantic role for raw custom rules', async () => {
    S.state.settings.approval_blocklist_config = {
      customPatterns: [{ source: 'frobnicate', reason: 'custom raw rule' }],
    };
    const events = [];
    await S.handleApprovalCheck('sess-custom-role', makeSession(), bashApprovalText('frobnicate file'), (sid, sess, event) => events.push(event), 'claude-code', null);
    assert.match(events.at(-1).semanticRole, /^raw_/);
    S.state.settings.approval_blocklist_config = S.DEFAULT_BLOCKLIST_CONFIG;
  });

  S.it('rescue path uses the same helper and ignores forged semantic analysis', async () => {
    const command = "printf '%s\\n' 'halt'";
    const result = await S.handleApprovalRescueCandidate(
      'sess-rescue-forged', makeSession(), bashApprovalText(command), () => {},
      'claude-code', null, {}, {
        semanticAnalysis: { status: 'complete', actions: [], inputs: [], fileChanges: [] },
      },
    );
    assert.equal(result.handled, true);
    assert.equal(result.decidedBy, 'blocklist');
    assert.equal(result.reasonCode, 'policy_deny');
    assert.match(result.blocklistPolicyRevision, /^[a-f0-9]{64}$/);
  });

  for (const policyCase of [
    { name: 'global deny', rule: { list_type: 'deny' }, actor: 'user-deny' },
    { name: 'session deny', rule: { list_type: 'deny', scope: 'session' }, actor: 'user-deny' },
    { name: 'always ask', rule: { list_type: 'allow', always_ask: 1 }, actor: 'permission-rules' },
  ]) {
    S.it(`rescue preserves ${policyCase.name} before any delivery`, async () => {
      const sessionId = `rescue-static-${policyCase.name.replaceAll(' ', '-')}`;
      S.state.permRules = [{ rule: 'Bash(ls:*)', project: sessionId, ...policyCase.rule }];
      const session = makeSession();
      const text = bashApprovalText('ls /tmp');
      let samples = 0;
      const result = await S.handleApprovalRescueCandidate(
        sessionId, session, text, () => {}, 'claude-code', null, {}, {
          snapshotProvider: async () => { samples += 1; return text; },
          verifySnapshotProvider: async () => CLAUDE_IDLE_COMPOSER,
          verifyDelayMs: 1,
          scheduleTimeoutMs: 1000,
        },
      );
      assert.deepEqual(session.writes, []);
      assert.equal(samples, 0, 'explicit review must stop before delivery preflight');
      assert.equal(result.decidedBy, policyCase.actor);
      assert.equal(result.reasonCode, 'policy_ask');
    });
  }

  // Both tests below reach the "explicit allow" branch of handleApprovalRescueCandidate,
  // which falls through to reviewApprovalRescueCandidate's AI-rescue reviewer when no
  // deny/ask rule short-circuits first. Every OTHER handleApprovalRescueCandidate call in
  // this file is denied/asked before reaching that reviewer (see 'rescue path uses the
  // same helper...' above: blocklist-denied) or supplies its own callModel via decideApproval
  // — these two didn't, so `options.callModel || callBackgroundLlm` (approval-agent.js
  // reviewApprovalRescueCandidate) defaulted to the REAL production callBackgroundLlm,
  // which posts to the real Memda endpoint (lib/memda-client.js, 127.0.0.1:3457) with a
  // 50s abort deadline (timeoutMs 45000 + 5000). Under host load this real round trip
  // exceeded the test-suite's 32s stall-detector, misreported as EXIT-HANG (bin/hang-brief
  // diagnostic — a live TCP socket to :3457 was still open/referenced at hang time). Stub
  // callModel like every other AI-reviewed test in this file does, so the assertions stay
  // deterministic and the file never dials out.
  const rescueCallModel = async () => JSON.stringify({
    safeToTry: true,
    missType: 'structural_gate_miss',
    reasoning: 'test stub — deterministic rescue review',
    ruleLabel: 'Approval',
    ruleDescription: 'test stub',
    shouldWarnUser: false,
  });

  S.it('an explicit allow retains useful rescue delivery', async () => {
    S.state.permRules = [{ rule: 'Bash(ls:*)', list_type: 'allow' }];
    const session = makeSession();
    const text = bashApprovalText('ls /tmp');
    await S.handleApprovalRescueCandidate(
      'rescue-static-allow', session, text, () => {}, 'claude-code', null, {}, {
        snapshotProvider: async () => text,
        verifySnapshotProvider: async () => CLAUDE_IDLE_COMPOSER,
        verifyDelayMs: 1,
        scheduleTimeoutMs: 1000,
        callModel: rescueCallModel,
      },
    );
    assert.equal(session.writes.length, 1);
  });

  S.it('rescue delivery fences the policy revision captured before preflight', async () => {
    const text = bashApprovalText('ls /tmp');
    const session = makeSession();
    let samples = 0;
    const result = await S.handleApprovalRescueCandidate(
      'sess-rescue-policy-race', session, text, () => {}, 'claude-code', null, {}, {
        snapshotProvider: async () => {
          samples += 1;
          S.state.settings.approval_blocklist_config = {
            customPatterns: [{ source: 'never-match-this-command', reason: 'revision change' }],
          };
          return text;
        },
        verifySnapshotProvider: async () => CLAUDE_IDLE_COMPOSER,
        verifyDelayMs: 1,
        scheduleTimeoutMs: 1000,
        callModel: rescueCallModel,
      },
    );
    S.state.settings.approval_blocklist_config = S.DEFAULT_BLOCKLIST_CONFIG;
    assert.ok(samples >= 1);
    assert.equal(result.handled, false);
    assert.deepEqual(session.writes, []);
  });

  S.it('escalation (denied by a user-deny rule) -> { handled:true, reasonCode:"policy_deny" }', async () => {
    S.state.permRules = [{ rule: 'Bash(chmod:*)', list_type: 'deny', exceptions: [{ type: 'path', value: '/tmp' }] }];
    const text = bashApprovalText('chmod 600 /Users/example-alice/.ssh/config');
    const result = await S.handleApprovalCheck('sess-deny', makeSession(), text, () => {}, 'claude-code', null);
    assert.equal(result.handled, true);
    assert.equal(result.reasonCode, 'policy_deny');
  });

  S.it('a matching always-ask permission rule terminally asks', async () => {
    S.state.permRules = [{ rule: 'Bash(ls:*)', list_type: 'allow', scope: 'global', project: '__global__', always_ask: 1 }];
    const decision = await S.decideApproval(S.ctx('ls /tmp'), S.SESSION);
    assert.equal(decision.decision, 'ask');
    assert.equal(decision.decidedBy, 'permission-rules');
  });

  S.it('permission rule changes during queued preflight refuse before writing', async () => {
    const cases = [
      {
        name: 'new deny', command: 'ls /tmp',
        before: [],
        after: [{ rule: 'Bash(ls:*)', list_type: 'deny', scope: 'global', project: '__global__' }],
      },
      {
        name: 'allow removal', command: 'chmod 600 /tmp/file',
        before: [{ rule: 'Bash(chmod:*)', list_type: 'allow', scope: 'global', project: '__global__' }],
        after: [],
      },
      {
        name: 'always ask', command: 'ls /tmp',
        before: [{ rule: 'Bash(ls:*)', list_type: 'allow', scope: 'global', project: '__global__', always_ask: 0 }],
        after: [{ rule: 'Bash(ls:*)', list_type: 'allow', scope: 'global', project: '__global__', always_ask: 1 }],
      },
    ];
    for (const entry of cases) {
      S.state.permRules = entry.before;
      const text = bashApprovalText(entry.command);
      const session = makeSession();
      let changed = false;
      const result = await S.handleApprovalCheck(`sess-rule-race-${entry.name}`, session, text, () => {}, 'claude-code', null, {
        snapshotProvider: async () => {
          if (!changed) { changed = true; S.state.permRules = entry.after; }
          return text;
        },
        verifySnapshotProvider: async () => CLAUDE_IDLE_COMPOSER,
        verifyDelayMs: 1,
        scheduleTimeoutMs: 500,
      });
      assert.equal(result.handled, false, entry.name);
      assert.deepEqual(session.writes, [], entry.name);
    }
  });

  S.it('executed and verified -> { handled:true, reasonCode:"same_prompt" }', async () => {
    const text = bashApprovalText('ls /tmp');
    const session = makeSession();
    const result = await S.handleApprovalCheck('sess-verified', session, text, () => {}, 'claude-code', null, {
      snapshotProvider: async () => text,
      verifySnapshotProvider: async () => CLAUDE_IDLE_COMPOSER,
      verifyDelayMs: 1,
      scheduleTimeoutMs: 1000,
    });
    assert.equal(result.handled, true);
    assert.equal(result.reasonCode, 'same_prompt');
    assert.deepEqual(session.writes, ['1\r']);
  });

  S.it('verified policy re-evaluation stamps both prompt identity and provider action digest', async () => {
    const text = bashApprovalText('ls /tmp');
    const session = makeSession();
    const result = await S.handleApprovalCheck('sess-verified-recheck', session, text, () => {}, 'claude-code', null, {
      policyReevaluation: true,
      expectedBlocklistPolicyRevision: S.getApprovalBlocklistPolicyRevision(),
      snapshotProvider: async () => text,
      verifySnapshotProvider: async () => CLAUDE_IDLE_COMPOSER,
      verifyDelayMs: 1,
      scheduleTimeoutMs: 1000,
    });
    assert.equal(result.handled, true);
    const admitted = require('../../../approval-agent').classifyProviderInteraction(text, 'claude-code');
    assert.equal(S.state.decisionRows.at(-1).permissionContextId, admitted.interaction.promptId);
    assert.equal(S.state.decisionRows.at(-1).actionHash, admitted.interaction.approval.actionDigest);
  });

  S.it('executed but not verified (sent, unresolved) -> reasonCode:"transition_unverified" and the breaker opens', async () => {
    const text = bashApprovalText('ls /tmp');
    const session = makeSession();
    const result = await S.handleApprovalCheck('sess-not-verified', session, text, () => {}, 'claude-code', null, {
      snapshotProvider: async () => text,
      verifySnapshotProvider: async () => 'provider changed to an unknown screen',
      verifyDelayMs: 1,
      scheduleTimeoutMs: 1000,
    });
    assert.equal(result.handled, false);
    assert.equal(S.isApprovalReason(result.reasonCode), true);
    assert.equal(result.reasonCode, 'transition_unverified');
  });
});

S.describe('live false-ask fixtures (documenting TODAY\'s behaviour; the later change flips these to allow)', () => {
  const ALLOW_RULES = [
    'Bash(grep:*)', 'Bash(awk:*)', 'Bash(echo:*)', 'Bash(head:*)', 'Bash(python3:*)',
    'Bash(sed:*)', 'Bash(ls:*)', 'Bash(cat:*)', 'Bash(find:*)',
  ].map((rule) => ({ rule, list_type: 'allow', scope: 'global', project: '__global__' }));

  // All four fixtures now decide 'allow' with ZERO verifier calls — either every exec
  // clause matches a per-clause user allow rule (decidedBy 'user-allow') or the whole
  // command is made of read-only clauses (decidedBy 'read-only'). The verifier spy
  // proves it is never consulted for any of them.
  for (const fixture of S.EXAMPLE_FALSE_ASK_FIXTURES) {
    S.it(`"${fixture.name}" is decided allow with the verifier never consulted`, async () => {
      S.state.permRules = ALLOW_RULES;
      S.state.settings.auto_approval_verifier_enabled = true;
      let verifierCalls = 0;
      const callModel = async () => { verifierCalls += 1; return '{"needsPermission": false, "reason": "looks safe"}'; };
      try {
        const d = await S.decideApproval(S.ctx(fixture.command), S.SESSION, { callModel });
        assert.equal(d.decision, 'allow');
        assert.ok(['user-allow', 'read-only'].includes(d.decidedBy), `unexpected decidedBy: ${d.decidedBy}`);
        assert.equal(verifierCalls, 0);
      } finally {
        S.state.permRules = [];
        S.state.settings.auto_approval_verifier_enabled = false;
      }
    });
  }
});