// packages/agent/tests/permission-rules.test.js
const { describe, it } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { wildcardMatch, evaluate, loadUserRules, merge,
        loadPermissionRuleLayers, DEFAULT_RULES, AGENT_RULES } = require('../tools/permission-rules');

describe('wildcardMatch', () => {
  it('should match exact strings', () => {
    assert.strictEqual(wildcardMatch('bash', 'bash'), true);
  });

  it('should match * as wildcard', () => {
    assert.strictEqual(wildcardMatch('git push origin', 'git push *'), true);
  });

  it('should match ** as any depth', () => {
    assert.strictEqual(wildcardMatch('/home/user/project/src/index.js', '/home/user/project/**'), true);
  });

  it('should match *.ext patterns', () => {
    assert.strictEqual(wildcardMatch('.env', '*.env'), true);
    assert.strictEqual(wildcardMatch('.env.local', '*.env.*'), true);
    assert.strictEqual(wildcardMatch('.env.example', '*.env.example'), true);
  });

  it('should not match when pattern differs', () => {
    assert.strictEqual(wildcardMatch('bash', 'edit'), false);
    assert.strictEqual(wildcardMatch('.env', '*.txt'), false);
  });

  it('should match bare * against anything', () => {
    assert.strictEqual(wildcardMatch('anything', '*'), true);
    assert.strictEqual(wildcardMatch('', '*'), true);
  });
});

describe('evaluate', () => {
  it('should return last matching rule', () => {
    const rules = [
      { permission: 'bash', pattern: '*', action: 'ask' },
      { permission: 'bash', pattern: 'git status *', action: 'allow' },
    ];
    const result = evaluate('bash', 'git status --short', rules);
    assert.strictEqual(result.action, 'allow');
  });

  it('should return ask when no rule matches', () => {
    const result = evaluate('bash', 'unknown-cmd', []);
    assert.strictEqual(result.action, 'ask');
  });

  it('should support multiple rulesets with last-wins', () => {
    const defaults = [{ permission: 'bash', pattern: '*', action: 'ask' }];
    const agent = [{ permission: 'bash', pattern: 'git *', action: 'allow' }];
    const user = [{ permission: 'bash', pattern: 'git push *', action: 'deny' }];
    // git push should be denied (user overrides agent)
    const result = evaluate('bash', 'git push origin main', defaults, agent, user);
    assert.strictEqual(result.action, 'deny');
  });

  it('should allow .env.example while asking for .env', () => {
    const rules = [
      { permission: 'read', pattern: '*', action: 'allow' },
      { permission: 'read', pattern: '*.env', action: 'ask' },
      { permission: 'read', pattern: '*.env.*', action: 'ask' },
      { permission: 'read', pattern: '*.env.example', action: 'allow' },
    ];
    assert.strictEqual(evaluate('read', '.env', rules).action, 'ask');
    assert.strictEqual(evaluate('read', '.env.local', rules).action, 'ask');
    assert.strictEqual(evaluate('read', '.env.example', rules).action, 'allow');
  });
});

describe('merge', () => {
  it('should flatten rulesets in order', () => {
    const a = [{ permission: 'bash', pattern: '*', action: 'ask' }];
    const b = [{ permission: 'bash', pattern: 'ls *', action: 'allow' }];
    const merged = merge(a, b);
    assert.strictEqual(merged.length, 2);
    assert.strictEqual(merged[0].action, 'ask');
    assert.strictEqual(merged[1].action, 'allow');
  });
});

describe('DEFAULT_RULES', () => {
  it('should deny destructive commands', () => {
    const result = evaluate('bash', 'rm -rf /', DEFAULT_RULES);
    assert.strictEqual(result.action, 'deny');
  });

  it('should allow common read-only commands', () => {
    const result = evaluate('bash', 'ls *', DEFAULT_RULES);
    assert.strictEqual(result.action, 'allow');
  });

  it('should ask for sensitive files on write', () => {
    const result = evaluate('edit', '*.env', DEFAULT_RULES);
    assert.strictEqual(result.action, 'ask');
  });
});

describe('AGENT_RULES', () => {
  it('should have plan mode rules that deny edits', () => {
    assert.ok(AGENT_RULES.plan);
    const result = evaluate('edit', '*', DEFAULT_RULES, AGENT_RULES.plan);
    assert.strictEqual(result.action, 'deny');
  });

  it('should have build mode rules that allow edits', () => {
    assert.ok(AGENT_RULES.build);
    const result = evaluate('edit', '*.js', DEFAULT_RULES, AGENT_RULES.build);
    assert.strictEqual(result.action, 'allow');
  });
});

describe('loadUserRules', () => {
  it('should return empty array when no config file exists', () => {
    const rules = loadUserRules('/nonexistent/path');
    assert.deepStrictEqual(rules, []);
  });
});

describe('layered permission rule files', () => {
  it('loads user and project files as independent layers', () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-rule-home-'));
    const project = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-rule-project-'));
    const previous = process.env.HOME;
    process.env.HOME = home;
    try {
      fs.mkdirSync(path.join(home, '.memda'), { recursive: true });
      fs.mkdirSync(path.join(project, '.memda'), { recursive: true });
      fs.writeFileSync(path.join(home, '.memda', 'permissions.json'), JSON.stringify({ bash: { 'gws *': 'allow' } }));
      fs.writeFileSync(path.join(project, '.memda', 'permissions.json'), JSON.stringify({ bash: { 'gws *': 'deny' } }));
      const layers = loadPermissionRuleLayers(project);
      assert.strictEqual(layers.userRules[0].action, 'allow');
      assert.strictEqual(layers.projectRules[0].action, 'deny');
      assert.ok(layers.signature.includes('permissions.json'));
    } finally {
      if (previous === undefined) delete process.env.HOME;
      else process.env.HOME = previous;
      fs.rmSync(home, { recursive: true, force: true });
      fs.rmSync(project, { recursive: true, force: true });
    }
  });
});

// BashArity tests
const { bashArityPrefix } = require('../tools/shell-analyzer');

describe('BashArity', () => {
  it('should return 1-token prefix for simple commands', () => {
    assert.deepStrictEqual(bashArityPrefix(['ls', '-la']), ['ls']);
    assert.deepStrictEqual(bashArityPrefix(['cat', 'file.txt']), ['cat']);
    assert.deepStrictEqual(bashArityPrefix(['rm', '-rf', '/']), ['rm']);
  });

  it('should return 2-token prefix for git subcommands', () => {
    assert.deepStrictEqual(bashArityPrefix(['git', 'push', '--force', 'origin']), ['git', 'push']);
    assert.deepStrictEqual(bashArityPrefix(['git', 'checkout', 'main']), ['git', 'checkout']);
  });

  it('should return 3-token prefix for npm run', () => {
    assert.deepStrictEqual(bashArityPrefix(['npm', 'run', 'dev']), ['npm', 'run', 'dev']);
  });

  it('should return 3-token prefix for docker compose', () => {
    assert.deepStrictEqual(bashArityPrefix(['docker', 'compose', 'up', '-d']), ['docker', 'compose', 'up']);
  });

  it('should return whole input for unknown commands', () => {
    assert.deepStrictEqual(bashArityPrefix(['mycustomtool']), ['mycustomtool']);
  });

  it('should handle empty input', () => {
    assert.deepStrictEqual(bashArityPrefix([]), []);
  });

  it('should generate permission pattern from tokens', () => {
    // git push --force origin main -> "git push *"
    const tokens = ['git', 'push', '--force', 'origin', 'main'];
    const prefix = bashArityPrefix(tokens);
    const pattern = prefix.join(' ') + ' *';
    assert.strictEqual(pattern, 'git push *');
  });
});

// Integrated permission checker tests
const { checkPermission, configure, permissionRuleLayersForRoot } = require('../tools/permission-checker');

describe('checkPermission (integrated)', () => {
  it('reloads file rules by root and mtime without a daemon restart', () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-rule-reload-home-'));
    const projectA = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-rule-reload-a-'));
    const projectB = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-rule-reload-b-'));
    const previous = process.env.HOME;
    process.env.HOME = home;
    try {
      fs.mkdirSync(path.join(projectA, '.memda'), { recursive: true });
      fs.mkdirSync(path.join(projectB, '.memda'), { recursive: true });
      const fileA = path.join(projectA, '.memda', 'permissions.json');
      fs.writeFileSync(fileA, JSON.stringify({ bash: { 'gws *': 'allow' } }));
      fs.writeFileSync(path.join(projectB, '.memda', 'permissions.json'), JSON.stringify({ bash: { 'gws *': 'deny' } }));
      assert.strictEqual(permissionRuleLayersForRoot(projectA).projectRules[0].action, 'allow');
      assert.strictEqual(permissionRuleLayersForRoot(projectB).projectRules[0].action, 'deny');
      fs.writeFileSync(fileA, JSON.stringify({ bash: { 'gws *': 'ask', 'gws admin *': 'deny' } }));
      const future = new Date(Date.now() + 2000);
      fs.utimesSync(fileA, future, future);
      assert.strictEqual(permissionRuleLayersForRoot(projectA).projectRules.at(-1).action, 'deny');
    } finally {
      configure({});
      if (previous === undefined) delete process.env.HOME;
      else process.env.HOME = previous;
      fs.rmSync(home, { recursive: true, force: true });
      fs.rmSync(projectA, { recursive: true, force: true });
      fs.rmSync(projectB, { recursive: true, force: true });
    }
  });

  it('should use wildcard rules for bash commands', async () => {
    // git status should be allowed by default rules
    const result = await checkPermission({
      tool: 'run_shell', command: 'git status', commandTokens: ['git', 'status'],
    });
    assert.strictEqual(result.decision, 'allow');
  });

  it('should ask for git push via BashArity rules', async () => {
    const result = await checkPermission({
      tool: 'run_shell', command: 'git push origin main',
      commandTokens: ['git', 'push', 'origin', 'main'],
    });
    assert.strictEqual(result.decision, 'ask');
  });

  it('should ask (not hard-deny) for destructive commands', async () => {
    // Destructive heads (rm, kill, chmod, ...) escalate to an explicit ask —
    // only the immutable floor (sudo, su, dd, ...) is a hard deny. See
    // tests/destructive-ask-rules.test.js for the full behavior matrix.
    const result = await checkPermission({
      tool: 'run_shell', command: 'rm -rf /',
      commandTokens: ['rm', '-rf', '/'],
    });
    assert.strictEqual(result.decision, 'ask');
    assert.strictEqual(result.source, 'destructive');
  });

  it('should hard-deny floor commands', async () => {
    const result = await checkPermission({
      tool: 'run_shell', command: 'sudo rm -rf /',
      commandTokens: ['sudo', 'rm', '-rf', '/'],
    });
    assert.strictEqual(result.decision, 'deny');
    assert.strictEqual(result.source, 'denylist');
  });

  it('should respect agent mode rules', async () => {
    // Plan mode: edits denied
    const result = await checkPermission({
      tool: 'write_file', command: 'src/index.js', mode: 'plan',
    });
    assert.strictEqual(result.decision, 'deny');
  });

  it('should support legacy (command, args) without commandTokens', async () => {
    const result = await checkPermission({
      tool: 'run_shell', command: 'ls',
    });
    assert.strictEqual(result.decision, 'allow');
  });
});
