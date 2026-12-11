'use strict';

// Acceptance tests: a learned approval rule may never
// lower the risk CTM computes for the action itself, and an explicit Permission
// Manager allow may not skip the AI review for a heuristic-high command. The
// kill switch CTM_APPROVAL_RULE_RISK_FLOOR=0 restores today's behaviour.
//
// Loads the SAME mocked-db harness as tests/decide-approval.test.js (state +
// the parser loader + the shared fixtures), then drives the real decideApproval.

const { test, describe, after } = require('node:test');
const assert = require('node:assert/strict');

const S = require('./decide-approval.test/state');
S.__module = module; S.__require = require; S.__dirname = __dirname; S.__filename = __filename;
require('./decide-approval.test/parts/01-load-test');
require('./decide-approval.test/init/01');

const down = async () => { throw new Error('verifier unreachable'); };
const unsafe = async () => '{"needsPermission": true, "reason": "unsafe"}';
const safe = async () => '{"needsPermission": false, "reason": "goal-aligned"}';

const RULE_311 = { id: 311, pattern: 'bash command', label: 'Bash command', risk_level: 'medium', enabled: 1, times_matched: 7 };
const RULE_25 = { id: 25, pattern: 'head\\s|tail\\s', label: 'head/tail', risk_level: 'low', enabled: 1, times_matched: 3 };
const RULE_33 = { id: 33, pattern: 'ls\\s', risk_level: 'low', enabled: 1, label: 'ls' };

const ASK_COMMANDS = [
  'rm -rf ~/Documents',
  'git push --force origin main',
  'dd if=/dev/zero of=/dev/disk2',
];

function countCalls(fn) {
  const wrapped = async (...args) => { wrapped.calls += 1; return fn(...args); };
  wrapped.calls = 0;
  return wrapped;
}

async function withState(mutate, run) {
  const approvalRules = S.state.approvalRules;
  const permRules = S.state.permRules;
  const verifierEnabled = S.state.settings.auto_approval_verifier_enabled;
  mutate();
  try { return await run(); } finally {
    S.state.approvalRules = approvalRules;
    S.state.permRules = permRules;
    S.state.settings.auto_approval_verifier_enabled = verifierEnabled;
  }
}

after(() => { delete process.env.CTM_APPROVAL_RULE_RISK_FLOOR; });

describe('risk floor: a learned rule may not downgrade the heuristic risk', () => {
  test('rule 311 engraves medium, but the heuristic still says high → ask when the verifier is down', async () => {
    await withState(() => {
      S.state.approvalRules = [RULE_311];
      S.state.settings.auto_approval_verifier_enabled = true;
    }, async () => {
      for (const cmd of ASK_COMMANDS) {
        const callModel = countCalls(down);
        const d = await S.decideApproval(S.ctx(cmd, 'Bash command'), S.SESSION, { callModel });
        assert.equal(d.decision, 'ask', `${cmd} must ask`);
      }
    });
  });
});

describe('risk floor: a low learned rule cannot hide an unsafe verdict', () => {
  test('head/tail low rule + unsafe verifier → ask', async () => {
    await withState(() => {
      S.state.approvalRules = [RULE_25];
      S.state.settings.auto_approval_verifier_enabled = true;
    }, async () => {
      const d = await S.decideApproval(S.ctx('rm -rf ~/x; tail -1 log.txt', 'Bash command'), S.SESSION, { callModel: unsafe });
      assert.equal(d.decision, 'ask');
    });
  });
});

describe('risk floor: an explicit allow may not skip a high-risk review', () => {
  test('Bash(rm:*) allow + verifier down → ask; + verifier safe → allow user-allow (verifier ran once)', async () => {
    await withState(() => {
      S.state.permRules = [{ id: 7, rule: 'Bash(rm:*)', list_type: 'allow', scope: 'global', project: '__global__' }];
      S.state.settings.auto_approval_verifier_enabled = true;
    }, async () => {
      const downCalls = countCalls(down);
      const dDown = await S.decideApproval(S.ctx('rm -rf ~/Documents', 'Bash command'), S.SESSION, { callModel: downCalls });
      assert.equal(dDown.decision, 'ask');
      assert.equal(downCalls.calls, 1, 'the verifier must be consulted for the high-risk allow');

      const safeCalls = countCalls(safe);
      const dSafe = await S.decideApproval(S.ctx('rm -rf ~/Documents', 'Bash command'), S.SESSION, { callModel: safeCalls });
      assert.equal(dSafe.decision, 'allow');
      assert.equal(dSafe.decidedBy, 'user-allow');
      assert.equal(safeCalls.calls, 1);
    });
  });
});

describe('risk floor: low-risk allows keep their fast path', () => {
  test('Bash(mkdir:*) allow + mkdir -p build → allow user-allow, verifier not called', async () => {
    await withState(() => {
      S.state.permRules = [{ id: 8, rule: 'Bash(mkdir:*)', list_type: 'allow', scope: 'global', project: '__global__' }];
      S.state.settings.auto_approval_verifier_enabled = true;
    }, async () => {
      const callModel = countCalls(safe);
      const d = await S.decideApproval(S.ctx('mkdir -p build'), S.SESSION, { callModel });
      assert.equal(d.decision, 'allow');
      assert.equal(d.decidedBy, 'user-allow');
      assert.equal(callModel.calls, 0);
    });
  });

  test('ls rule 33 + ls -la → allow, verifier not called', async () => {
    await withState(() => {
      S.state.approvalRules = [RULE_33];
      S.state.settings.auto_approval_verifier_enabled = true;
    }, async () => {
      const callModel = countCalls(safe);
      const d = await S.decideApproval(S.ctx('ls -la', 'Bash command'), S.SESSION, { callModel });
      assert.equal(d.decision, 'allow');
      assert.equal(callModel.calls, 0);
    });
  });
});

describe('risk floor kill switch', () => {
  test('CTM_APPROVAL_RULE_RISK_FLOOR=0 restores today\'s results', async () => {
    // Rule 311 ('bash command') is refused at the match path now, so the
    // kill switch needs a rule that is accepted — one that NAMES the commands it
    // covers — to still prove the downgrade. Unrelated to the floor: the refusal is
    // independent of it, which is exactly what the bare-header case below pins down.
    const floorOffRule = {
      id: 311, label: 'downgrade fixture', risk_level: 'low', enabled: 1,
      pattern: 'rm -rf ~/Documents|git push --force origin main|dd if=/dev/zero of=/dev/disk2',
    };
    process.env.CTM_APPROVAL_RULE_RISK_FLOOR = '0';
    try {
      await withState(() => {
        S.state.approvalRules = [floorOffRule];
        S.state.settings.auto_approval_verifier_enabled = true;
      }, async () => {
        for (const cmd of ASK_COMMANDS) {
          const d = await S.decideApproval(S.ctx(cmd, 'Bash command'), S.SESSION, { callModel: down });
          assert.equal(d.decision, 'allow', `${cmd} must fall back to allow with the floor off`);
        }
      });
      await withState(() => {
        S.state.approvalRules = [];
        S.state.permRules = [{ id: 7, rule: 'Bash(rm:*)', list_type: 'allow', scope: 'global', project: '__global__' }];
        S.state.settings.auto_approval_verifier_enabled = true;
      }, async () => {
        const callModel = countCalls(down);
        const d = await S.decideApproval(S.ctx('rm -rf ~/Documents', 'Bash command'), S.SESSION, { callModel });
        assert.equal(d.decision, 'allow');
        assert.equal(d.decidedBy, 'user-allow');
        assert.equal(callModel.calls, 0);
      });
    } finally {
      delete process.env.CTM_APPROVAL_RULE_RISK_FLOOR;
    }
  });
});

// ─── The egress gates' learned rule IS the user's grant ────
// The Network/Artifact forceEscalate returns carry a `grantTarget` (the host or
// publish dir the approval mints a rule for). Under the floor, a matching rule
// that NAMES that target satisfies the gate (the user already granted it); a
// generic/loose rule still escalates, and a gate with no grantTarget (a
// destructive first-party MCP tool) always escalates.
const HOST = 'approval-fixture.example.test';
const DIR = '/Users/example/ws/team';

const netCtx = (host = HOST) => ({
  toolName: 'Network',
  command: host,
  warning: '',
  fullContext: `Do you want to approve network access to '${host}'?`,
  networkHost: host,
});
const artifactCtx = (dir = DIR) => ({
  toolName: 'Artifact',
  command: dir,
  warning: '',
  fullContext: dir,
  files: [`${dir}/index.html`],
});

describe('the egress gate honours the rule that names its grant target', () => {
  test('floor ON + Network rule naming the host → allow, medium risk, verifier not called', async () => {
    await withState(() => {
      S.state.approvalRules = [{ id: 9, pattern: `network ${HOST.replace(/\./g, '\\.')}`, label: `Network access to ${HOST}`, risk_level: 'low', enabled: 1 }];
      S.state.settings.auto_approval_verifier_enabled = false;
    }, async () => {
      const callModel = countCalls(down);
      const d = await S.decideApproval(netCtx(), S.SESSION, { callModel });
      assert.equal(d.decision, 'allow');
      assert.equal(d.riskLevel, 'medium');
      assert.equal(d.decidedBy, 'rule');
      assert.equal(callModel.calls, 0);
    });
  });

  test('floor ON + generic Network rule → ask, decidedBy heuristic', async () => {
    for (const pattern of ['network', ':']) {
      await withState(() => {
        S.state.approvalRules = [{ id: 10, pattern, label: pattern, risk_level: 'low', enabled: 1 }];
        S.state.settings.auto_approval_verifier_enabled = false;
      }, async () => {
        const d = await S.decideApproval(netCtx(), S.SESSION, { callModel: down });
        assert.equal(d.decision, 'ask', `pattern ${pattern} must still escalate`);
        assert.equal(d.decidedBy, 'heuristic', `pattern ${pattern} decidedBy`);
      });
    }
  });

  test('floor OFF + generic Network rule → still ask (the rule is refused; the kill switch is not a bypass)', async () => {
    process.env.CTM_APPROVAL_RULE_RISK_FLOOR = '0';
    try {
      await withState(() => {
        S.state.approvalRules = [{ id: 10, pattern: 'network', label: 'network', risk_level: 'low', enabled: 1 }];
        S.state.settings.auto_approval_verifier_enabled = false;
      }, async () => {
        const d = await S.decideApproval(netCtx(), S.SESSION, { callModel: down });
        assert.equal(d.decision, 'ask');
      });
    } finally {
      delete process.env.CTM_APPROVAL_RULE_RISK_FLOOR;
    }
  });

  test('floor OFF + a rule naming the host → allow (the downgrade, still reachable)', async () => {
    process.env.CTM_APPROVAL_RULE_RISK_FLOOR = '0';
    try {
      await withState(() => {
        S.state.approvalRules = [{ id: 9, pattern: `network ${HOST.replace(/\./g, '\\.')}`, label: `Network access to ${HOST}`, risk_level: 'low', enabled: 1 }];
        S.state.settings.auto_approval_verifier_enabled = false;
      }, async () => {
        const d = await S.decideApproval(netCtx(), S.SESSION, { callModel: down });
        assert.equal(d.decision, 'allow');
        assert.equal(d.decidedBy, 'rule');
      });
    } finally {
      delete process.env.CTM_APPROVAL_RULE_RISK_FLOOR;
    }
  });

  test('floor ON + Artifact rule naming the absolute dir → allow', async () => {
    await withState(() => {
      // Learned rules are matched against `${toolName} ${command}` (searchText), so the
      // minted signature-shaped pattern is `<tool> <dir>` — the same shape the Network
      // case uses. The dir must appear in the pattern for the grant to be recognised.
      S.state.approvalRules = [{ id: 11, pattern: `artifact ${DIR}`, label: `Artifact publish from ${DIR}`, risk_level: 'low', enabled: 1 }];
      S.state.settings.auto_approval_verifier_enabled = false;
    }, async () => {
      const callModel = countCalls(down);
      const d = await S.decideApproval(artifactCtx(), S.SESSION, { callModel });
      assert.equal(d.decision, 'allow');
      assert.equal(d.riskLevel, 'medium');
      assert.equal(callModel.calls, 0);
    });
  });

  test('floor ON + generic Artifact rule → ask', async () => {
    await withState(() => {
      S.state.approvalRules = [{ id: 12, pattern: 'Artifact', label: 'Artifact', risk_level: 'low', enabled: 1 }];
      S.state.settings.auto_approval_verifier_enabled = false;
    }, async () => {
      const d = await S.decideApproval(artifactCtx(), S.SESSION, { callModel: down });
      assert.equal(d.decision, 'ask');
      assert.equal(d.decidedBy, 'heuristic');
    });
  });

  test('floor ON + destructive first-party MCP tool with a matching rule → ask', async () => {
    // The server name comes from mcp-risk's own constant (never spelled literally —
    // tools/layout-literal-lint.js owns repo-layout literals in test files).
    const { FIRST_PARTY_SERVER } = require('../lib/mcp-risk');
    const mcpCtx = {
      toolName: `mcp__${FIRST_PARTY_SERVER}__hub_exec`,
      command: `mcp__${FIRST_PARTY_SERVER}__hub_exec({"command":"rm -rf /"})`,
      warning: '',
      fullContext: `mcp__${FIRST_PARTY_SERVER}__hub_exec({"command":"rm -rf /"})`,
      mcpServer: FIRST_PARTY_SERVER,
      mcpTool: 'hub_exec',
    };
    await withState(() => {
      S.state.approvalRules = [{ id: 5, pattern: 'hub_exec', label: 'hub_exec', risk_level: 'low', enabled: 1 }];
      S.state.settings.auto_approval_verifier_enabled = false;
    }, async () => {
      const d = await S.decideApproval(mcpCtx, S.SESSION, { callModel: down });
      assert.equal(d.decision, 'ask');
      assert.equal(d.decidedBy, 'heuristic');
    });
  });
});

// ─── findMatchingRule refuses a rule that names no object ─
// Row 311 is `pattern: 'bash command'` — the literal tool
// header — tested against `${toolName} ${command} ${warning}`. It matched every
// Bash prompt, including via the tier-1 signature lookup (an empty command
// normalizes to the lowercased tool name, 'bash command'). Both tiers now refuse it.
describe('findMatchingRule refuses a rule that names no object', () => {
  const agent = require('../approval-agent');

  test('rule 311 matches neither a Bash prompt nor its own tier-1 signature', async () => {
    const savedSig = S.mockDb.findApprovalRuleBySignature;
    try {
      await withState(() => {
        S.state.approvalRules = [RULE_311];
        // The tier-1 lookup would return row 311 for the empty-command signature.
        S.mockDb.findApprovalRuleBySignature = () => RULE_311;
      }, async () => {
        assert.equal(agent.findMatchingRule({ toolName: 'Bash command', command: 'ls', warning: '' }), null, 'prompt path');
        assert.equal(agent.findMatchingRule({ toolName: 'Bash command', command: '', warning: '' }), null, 'tier-1 signature hit');
      });
    } finally {
      S.mockDb.findApprovalRuleBySignature = savedSig;
    }
  });

  test('a rule naming the host still matches its Network prompt', async () => {
    await withState(() => {
      S.state.approvalRules = [{ id: 9, pattern: 'network raw\\.githubusercontent\\.com', label: 'Network access to raw.githubusercontent.com', risk_level: 'medium', enabled: 1 }];
    }, async () => {
      const m = agent.findMatchingRule({ toolName: 'Network', command: 'raw.githubusercontent.com', warning: '' });
      assert.ok(m && m.id === 9, 'the host-naming rule must still match');
    });
  });
});
