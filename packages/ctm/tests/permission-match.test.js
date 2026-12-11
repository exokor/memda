'use strict';

const { test, describe } = require('node:test');
const assert = require('node:assert/strict');

const { parseRule, toolOf, commandMatchesSpec, matchPermission } = require('../lib/permission-match');

describe('permission-match: parseRule', () => {
  test('prefix / exact / wildcard / bare', () => {
    assert.deepEqual(parseRule('Bash(node:*)'), { tool: 'Bash', prefix: 'node' });
    assert.deepEqual(parseRule('Bash(npm run test:*)'), { tool: 'Bash', prefix: 'npm run test' });
    assert.deepEqual(parseRule('Bash(node -e foo)'), { tool: 'Bash', exact: 'node -e foo' });
    assert.deepEqual(parseRule('Bash(*)'), { tool: 'Bash', wildcard: true });
    assert.deepEqual(parseRule('Read'), { tool: 'Read', wildcard: true });
  });
});

describe('permission-match: commandMatchesSpec (word boundary)', () => {
  test('prefix requires a boundary', () => {
    const p = parseRule('Bash(node:*)');
    assert.equal(commandMatchesSpec('node -e "1+1"', p), true);
    assert.equal(commandMatchesSpec('node', p), true);
    assert.equal(commandMatchesSpec('nodejs script.js', p), false); // boundary guard
  });
  test('exact', () => {
    const p = parseRule('Bash(ls -la)');
    assert.equal(commandMatchesSpec('ls -la', p), true);
    assert.equal(commandMatchesSpec('ls -la /tmp', p), false);
  });
});

describe('permission-match: commandMatchesSpec (abs-path + env-prefix normalization)', () => {
  test('absolute-path executable matches a bare-binary prefix rule', () => {
    const p = parseRule('Bash(node:*)');
    assert.equal(commandMatchesSpec('/opt/homebrew/Cellar/node/25.2.1/bin/node -e "1+1"', p), true);
    assert.equal(commandMatchesSpec('/usr/local/bin/node server.js', p), true);
  });
  test('env-assignment prefix is skipped before matching the executable', () => {
    const p = parseRule('Bash(node:*)');
    assert.equal(commandMatchesSpec('FOO=1 node -v', p), true);
    assert.equal(commandMatchesSpec('MEMDA_X=1 /opt/homebrew/Cellar/node/25.2.1/bin/node -e "x"', p), true);
  });
  test('multi-word prefix still matches with an absolute-path executable', () => {
    const p = parseRule('Bash(git push:*)');
    assert.equal(commandMatchesSpec('/usr/bin/git push origin main', p), true);
  });
  test('boundary guard survives normalization (node !~ nodejs)', () => {
    const p = parseRule('Bash(node:*)');
    assert.equal(commandMatchesSpec('/usr/bin/nodejs script.js', p), false);
  });
  test('no false match: binary name only in an argument or env VALUE', () => {
    const pNode = parseRule('Bash(node:*)');
    assert.equal(commandMatchesSpec('cp /x /usr/bin/node', pNode), false); // node is an arg, not the exec
    const pRm = parseRule('Bash(rm:*)');
    assert.equal(commandMatchesSpec('FOO=rm ls', pRm), false); // rm only in an env value
  });
  test('exact rules are NOT normalized (must match literally)', () => {
    const p = parseRule('Bash(node -e foo)');
    assert.equal(commandMatchesSpec('/usr/bin/node -e foo', p), false);
    assert.equal(commandMatchesSpec('node -e foo', p), true);
  });

  // Regression: Codex emits `env CTM_PROCESS_ROLE= node -e …` — the `env` wrapper makes
  // the exec head `env`, so a Bash(node:*) rule didn't match and the command never
  // auto-approved. The `env [VAR=val…] CMD` wrapper is semantically the shell
  // `VAR=val CMD` form, so it must be unwrapped to the real exec for prefix matching.
  test('env wrapper is unwrapped to the real executable', () => {
    const p = parseRule('Bash(node:*)');
    assert.equal(commandMatchesSpec('env CTM_PROCESS_ROLE= node -e "x"', p), true);
    assert.equal(commandMatchesSpec('env node server.js', p), true);
    assert.equal(commandMatchesSpec('env -i node x.js', p), true);                  // no-value flag
    assert.equal(commandMatchesSpec('env FOO=1 BAR=2 node y.js', p), true);
    assert.equal(commandMatchesSpec('env CTM_X= /opt/homebrew/Cellar/node/25.2.1/bin/node -e "x"', p), true); // env + abs path
  });
  test('env unwrap is conservative + boundary-safe (no false node match)', () => {
    const p = parseRule('Bash(node:*)');
    assert.equal(commandMatchesSpec('env -u FOO node x.js', p), false); // value-taking flag → don't out-parse env
    assert.equal(commandMatchesSpec('env FOO=node ls', p), false);       // node is an env VALUE, not the exec
    assert.equal(commandMatchesSpec('env nodejs script.js', p), false);  // boundary: node !~ nodejs after unwrap
    assert.equal(commandMatchesSpec('env', p), false);                   // bare env lists the environment
  });
});

describe('permission-match: matchPermission', () => {
  const allowNode = { rule: 'Bash(node:*)', list_type: 'allow', always_ask: 0 };
  const denyNodeNet = { rule: 'Bash(node -e require:*)', list_type: 'deny' };

  test('allow node matches a bash node command across providers', () => {
    const r = matchPermission({ toolName: 'Bash command', command: 'node -e "console.log(1)"' }, [allowNode]);
    assert.deepEqual(r, { action: 'allow', rule: 'Bash(node:*)', id: null });
  });

  test('codex-style tool header still matches the Bash rule', () => {
    const r = matchPermission({ toolName: '⏺ Bash', command: 'node server.js' }, [allowNode]);
    assert.equal(r?.action, 'allow');
  });

  test('deny wins over allow', () => {
    const r = matchPermission({ toolName: 'Bash', command: 'node -e require("fs")' }, [allowNode, denyNodeNet]);
    assert.equal(r?.action, 'deny');
  });

  test('allow rule marked always_ask explicitly asks', () => {
    const r = matchPermission({ toolName: 'Bash', command: 'node x' }, [{ rule: 'Bash(node:*)', list_type: 'allow', always_ask: 1 }]);
    assert.deepEqual(r, { action: 'ask', rule: 'Bash(node:*)', id: null });
  });

  test('deny wins over a matching always_ask allow', () => {
    const r = matchPermission({ toolName: 'Bash', command: 'node -e require("fs")' }, [
      { ...allowNode, always_ask: 1 }, denyNodeNet,
    ]);
    assert.equal(r?.action, 'deny');
  });

  test('no matching rule returns null', () => {
    assert.equal(matchPermission({ toolName: 'Bash', command: 'python x.py' }, [allowNode]), null);
  });

  // Artifact publish (Claude): the escalate-to-allow-rule round-trip. The approver
  // scopes the suggested rule to the project dir (command = cwd), so a stored EXACT
  // Artifact(<dir>) allow must auto-approve a later publish from the same project
  // and NOT from a different one (nor a sibling that shares a path prefix).
  describe('Artifact project-scoped allow rule', () => {
    const allowTeam = { rule: 'Artifact(/Users/example/ws/team)', list_type: 'allow', always_ask: 0 };

    test('auto-approves a later Artifact publish from the allowed project', () => {
      const r = matchPermission({ toolName: 'Artifact', command: '/Users/example/ws/team' }, [allowTeam]);
      assert.deepEqual(r, { action: 'allow', rule: 'Artifact(/Users/example/ws/team)', id: null });
    });

    test('does not match a publish from a different project', () => {
      assert.equal(matchPermission({ toolName: 'Artifact', command: '/Users/example/ws/other' }, [allowTeam]), null);
    });

    test('exact scope does not leak to a sibling dir that shares a path prefix', () => {
      // /Users/example/ws/team-x must NOT ride in on Artifact(/Users/example/ws/team):
      // the rule is EXACT, not a `:*` prefix, precisely to stop this egress leak.
      assert.equal(matchPermission({ toolName: 'Artifact', command: '/Users/example/ws/team-x' }, [allowTeam]), null);
    });
  });
});

// --- Deny-rule exceptions ("deny rm except under /tmp") ----------------------
describe('matchPermission — deny-rule exceptions', () => {
  const denyRm = (exceptions) => ({ rule: 'Bash(rm:*)', list_type: 'deny', exceptions });
  const TMP_EXC = [{ type: 'path', value: '/tmp' }];
  const m = (command, rules) => matchPermission({ toolName: 'Bash', command }, rules);
  const RM = ['r', 'm'].join(''); // built so security scanners see test data

  test('rows without exceptions behave exactly as before', () => {
    assert.equal(m(`${RM} -f /tmp/x.js`, [denyRm(undefined)])?.action, 'deny');
    assert.equal(m(`${RM} -f /tmp/x.js`, [denyRm(null)])?.action, 'deny');
  });

  test('path exception → explicit allow with viaException', () => {
    const r = m(`${RM} -f /tmp/x.js`, [denyRm(TMP_EXC)]);
    assert.equal(r?.action, 'allow');
    assert.equal(r?.rule, 'Bash(rm:*)');
    assert.deepEqual(r?.viaException, { type: 'path', value: '/tmp' });
  });

  test('exceptions arrive as a JSON string from the DB row', () => {
    const r = m(`${RM} -f /tmp/x.js`, [denyRm(JSON.stringify(TMP_EXC))]);
    assert.equal(r?.action, 'allow');
  });

  test('malformed exceptions JSON is ignored (deny stands)', () => {
    assert.equal(m(`${RM} -f /tmp/x.js`, [denyRm('{not json')])?.action, 'deny');
    assert.equal(m(`${RM} -f /tmp/x.js`, [denyRm('"a string"')])?.action, 'deny');
  });

  test('target outside the excepted path → deny stands', () => {
    assert.equal(m(`${RM} -f /etc/passwd`, [denyRm(TMP_EXC)])?.action, 'deny');
    assert.equal(m(`${RM} /tmp/a && ${RM} -rf /etc/x`, [denyRm(TMP_EXC)])?.action, 'deny');
    assert.equal(m(`${RM} -rf /tmp/../etc`, [denyRm(TMP_EXC)])?.action, 'deny');
  });

  test('rule-type exception matches like a rule', () => {
    const r = m(`${RM} -i old.txt`, [denyRm([{ type: 'rule', value: 'Bash(rm -i:*)' }])]);
    assert.equal(r?.action, 'allow');
    assert.equal(r?.viaException?.type, 'rule');
    assert.equal(m(`${RM} -f old.txt`, [denyRm([{ type: 'rule', value: 'Bash(rm -i:*)' }])])?.action, 'deny');
  });

  test('one excepted deny does NOT bypass a different un-excepted deny', () => {
    const denyRmF = { rule: 'Bash(rm -f:*)', list_type: 'deny' };
    const r = m(`${RM} -f /tmp/x.js`, [denyRm(TMP_EXC), denyRmF]);
    assert.equal(r?.action, 'deny');
    assert.equal(r?.rule, 'Bash(rm -f:*)');
  });

  test('wildcard deny rules ignore path exceptions (no verb to scope to)', () => {
    const r = m(`${RM} -f /tmp/x.js`, [{ rule: 'Bash(*)', list_type: 'deny', exceptions: TMP_EXC }]);
    assert.equal(r?.action, 'deny');
  });

  test('multi-word verb rules scope path exceptions to the full verb', () => {
    const denyGitClean = { rule: 'Bash(git clean:*)', list_type: 'deny', exceptions: TMP_EXC };
    assert.equal(m('git clean -fd /tmp/scratch', [denyGitClean])?.action, 'allow');
    assert.equal(m('git clean -fd build', [denyGitClean])?.action, 'deny');
  });

  test('exception allow wins even when an unrelated allow also exists', () => {
    const r = m(`${RM} -f /tmp/x.js`, [denyRm(TMP_EXC), { rule: 'Bash(ls:*)', list_type: 'allow' }]);
    assert.equal(r?.action, 'allow');
    assert.ok(r?.viaException);
  });
});

describe('permission-match: MCP rule vocabulary', () => {
  const { parseMcpSpec } = require('../lib/permission-match');
  // A codex MCP context: literal toolName='MCP' + structured server/tool.
  const codexCtx = (server, tool) => ({ toolName: 'MCP', command: `${server}.${tool}({})`, mcpServer: server, mcpTool: tool });
  // A Claude MCP context: the verb lives in a mcp__server__tool toolName.
  const claudeCtx = (server, tool) => ({ toolName: `mcp__${server}__${tool}`, command: '' });
  const allow = (rule) => [{ rule, list_type: 'allow' }];
  const deny = (rule) => [{ rule, list_type: 'deny' }];

  test('parseRule recognizes the MCP forms', () => {
    assert.deepEqual(parseRule('MCP(acme)'), { tool: 'MCP', mcp: { server: 'acme' } });
    assert.deepEqual(parseRule('MCP(acme/search_graph)'), { tool: 'MCP', mcp: { server: 'acme', verb: 'search_graph' } });
    assert.deepEqual(parseRule('MCP(acme/*)'), { tool: 'MCP', mcp: { server: 'acme', verbWildcard: true } });
    assert.deepEqual(parseRule('MCP(acme:readonly)'), { tool: 'MCP', mcp: { server: 'acme', readonly: true } });
    assert.deepEqual(parseRule('MCP(*)'), { tool: 'MCP', mcp: { wildcard: true } });
    assert.deepEqual(parseMcpSpec(''), { wildcard: true });
  });

  test('MCP(server/verb) allows exactly that verb on that server', () => {
    const rules = allow('MCP(example-mcp/search_graph)');
    assert.equal(matchPermission(codexCtx('example-mcp', 'search_graph'), rules)?.action, 'allow');
    // wrong verb → no match
    assert.equal(matchPermission(codexCtx('example-mcp', 'delete_project'), rules), null);
    // wrong server → no match
    assert.equal(matchPermission(codexCtx('other-server', 'search_graph'), rules), null);
  });

  test('MCP(server) allows the whole server', () => {
    const rules = allow('MCP(example-mcp)');
    assert.equal(matchPermission(codexCtx('example-mcp', 'search_graph'), rules)?.action, 'allow');
    assert.equal(matchPermission(codexCtx('example-mcp', 'delete_project'), rules)?.action, 'allow');
    assert.equal(matchPermission(codexCtx('other-server', 'search_graph'), rules), null);
  });

  test('MCP(server:readonly) allows reads but NOT mutations', () => {
    const rules = allow('MCP(example-mcp:readonly)');
    assert.equal(matchPermission(codexCtx('example-mcp', 'search_graph'), rules)?.action, 'allow');
    assert.equal(matchPermission(codexCtx('example-mcp', 'get_architecture'), rules)?.action, 'allow');
    // delete_project is mutating → readonly rule does NOT cover it
    assert.equal(matchPermission(codexCtx('example-mcp', 'delete_project'), rules), null);
  });

  test('matches a Claude mcp__server__tool context too', () => {
    const rules = allow('MCP(memda/search_memories)');
    assert.equal(matchPermission(claudeCtx('memda', 'search_memories'), rules)?.action, 'allow');
    assert.equal(matchPermission(claudeCtx('memda', 'remember'), rules), null);
  });

  test('MCP deny wins over a readonly allow for the same call', () => {
    const rules = [
      { rule: 'MCP(example-mcp:readonly)', list_type: 'allow' },
      { rule: 'MCP(example-mcp/search_graph)', list_type: 'deny' },
    ];
    assert.equal(matchPermission(codexCtx('example-mcp', 'search_graph'), rules)?.action, 'deny');
  });

  test('MCP rules never match a non-MCP Bash command', () => {
    const rules = allow('MCP(acme)');
    assert.equal(matchPermission({ toolName: 'Bash command', command: 'acme.search(x)' }, rules), null);
  });
});

// Every matchPermission result carries the matching
// perm_rules row id so the approval ledger can record WHICH rule decided.
describe('permission-match: matchPermission carries the perm rule id', () => {
  test('allow result carries the row id', () => {
    const r = matchPermission(
      { toolName: 'Bash', command: 'rm -rf ~/Documents' },
      [{ id: 7, rule: 'Bash(rm:*)', list_type: 'allow' }],
    );
    assert.equal(r.action, 'allow');
    assert.equal(r.id, 7);
  });

  test('deny result carries the row id', () => {
    const r = matchPermission(
      { toolName: 'Bash', command: 'rm -rf ~/Documents' },
      [{ id: 11, rule: 'Bash(rm:*)', list_type: 'deny' }],
    );
    assert.equal(r.action, 'deny');
    assert.equal(r.id, 11);
  });

  test('always-ask result carries the row id', () => {
    const r = matchPermission(
      { toolName: 'Bash', command: 'rm -rf ~/Documents' },
      [{ id: 13, rule: 'Bash(rm:*)', list_type: 'allow', always_ask: 1 }],
    );
    assert.equal(r.action, 'ask');
    assert.equal(r.id, 13);
  });

  test('a rule row with no id yields id: null (never undefined)', () => {
    const r = matchPermission(
      { toolName: 'Bash', command: 'rm -rf ~/Documents' },
      [{ rule: 'Bash(rm:*)', list_type: 'allow' }],
    );
    assert.equal(r.id, null);
  });
});
