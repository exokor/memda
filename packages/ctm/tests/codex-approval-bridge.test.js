'use strict';

const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const b = require('../lib/codex-approval-bridge');

// every bridge response validates against fixtures generated (not hand-typed)
// from the Codex app-server schema — see bin/generate-codex-approval-fixtures.js and
// tests/fixtures/codex-app-server-0.150.1/*.json.
const FIXTURE_DIR = path.join(__dirname, 'fixtures', 'codex-app-server-0.150.1');
function loadFixture(typeName) {
  return JSON.parse(fs.readFileSync(path.join(FIXTURE_DIR, `${typeName}.json`), 'utf8'));
}
const REVIEW_DECISION = loadFixture('ReviewDecision');
const COMMAND_EXECUTION_DECISION = loadFixture('CommandExecutionApprovalDecision');

// Validates `value` (a JSON-RPC `decision` field's value) against a union fixture's
// parsed variants: either a bare string literal, or a single-key object whose key
// matches an object variant and whose inner value carries (at least) that variant's
// fields.
function assertMatchesUnionFixture(value, fixture, label) {
  const variants = fixture.parsed.variants;
  if (typeof value === 'string') {
    assert.ok(
      variants.some(v => v.type === 'literal' && v.value === value),
      `${label}: string "${value}" is not a literal variant of ${fixture.typeName} (${fixture.sourceFile}@${fixture.sourceCommit})`,
    );
    return;
  }
  assert.equal(typeof value, 'object');
  assert.ok(value && !Array.isArray(value));
  const keys = Object.keys(value);
  assert.equal(keys.length, 1, `${label}: object decision must have exactly one key, got ${JSON.stringify(keys)}`);
  const [key] = keys;
  const variant = variants.find(v => v.type === 'object' && v.key === key);
  assert.ok(variant, `${label}: "${key}" is not an object variant of ${fixture.typeName} (${fixture.sourceFile}@${fixture.sourceCommit})`);
  const inner = value[key];
  assert.equal(typeof inner, 'object');
  for (const field of variant.fields) {
    assert.ok(Object.prototype.hasOwnProperty.call(inner, field), `${label}: "${key}" is missing field "${field}" required by ${fixture.typeName}`);
  }
}

describe('parseCodexApprovalRequest — v2', () => {
  test('command execution → command/v2 with the display command', () => {
    const r = b.parseCodexApprovalRequest('item/commandExecution/requestApproval', {
      itemId: 'i', threadId: 't', turnId: 'u', command: 'npm test', cwd: '/project',
      reason: 'network access',
    });
    assert.equal(r.kind, 'command');
    assert.equal(r.protocol, 'v2');
    assert.equal(r.context.toolName, 'Bash command');
    assert.equal(r.context.command, 'npm test');
    assert.match(r.context.warning, /network access/);
    assert.equal(r.semanticCommand.sourceComplete, true);
  });

  test('command with only parsed actions → joins them', () => {
    const r = b.parseCodexApprovalRequest('item/commandExecution/requestApproval', {
      commandActions: [{ type: 'read', command: 'cat a' }, { type: 'search', cmd: 'grep b' }],
    });
    assert.match(r.context.command, /cat a/);
    assert.match(r.context.command, /grep b/);
    assert.equal(r.semanticCommand.sourceComplete, false);
  });

  test('whitespace command and relative cwd remain exact but incomplete', () => {
    const r = b.parseCodexApprovalRequest('item/commandExecution/requestApproval', {
      command: '   ', cwd: 'relative',
    });
    assert.equal(r.context.command, '   ');
    assert.equal(r.semanticCommand.sourceComplete, false);
  });

  test('managed network and execution-environment commands remain incomplete', () => {
    for (const extra of [
      { networkApprovalContext: { host: 'example.invalid', port: 443 } },
      { proposedNetworkAmendments: [{ host: 'example.invalid', action: 'allow' }] },
      { environmentId: 'remote-fixture' },
    ]) {
      const r = b.parseCodexApprovalRequest('item/commandExecution/requestApproval', {
        command: 'printf ok', cwd: '/project', ...extra,
      });
      assert.equal(r.semanticCommand.sourceComplete, false);
      assert.match(r.semanticCommand.reasonCode, /(?:network_context|execution_environment)_unmodeled/);
    }
  });

  test('file change → patch/v2', () => {
    const r = b.parseCodexApprovalRequest('item/fileChange/requestApproval', { grantRoot: '/proj' });
    assert.equal(r.kind, 'patch');
    assert.equal(r.protocol, 'v2');
    assert.match(r.context.command, /grant write access under \/proj/);
  });

  // item/permissions/requestApproval is a typed-response request Codex expects
  // {permissions, scope, strictAutoReview?} for (v2/PermissionsRequestApprovalResponse.ts —
  // see the fixture), not a {decision} envelope. Until a typed builder exists it is
  // classified 'interaction' so lib/codex-app-server-proxy.js's `kind !== 'interaction'`
  // gate never lets the proxy answer it — it is always forwarded raw to Codex.
  test('permissions → interaction, never a shell/patch decision', () => {
    const r = b.parseCodexApprovalRequest('item/permissions/requestApproval', { reason: 'escape sandbox' });
    assert.equal(r.kind, 'interaction');
    assert.equal(r.interactionType, 'permissions_request');
    assert.equal(r.protocol, 'v2');
  });

  test('permissions fixture confirms {permissions, scope} — never {decision}', () => {
    const fixture = loadFixture('PermissionsRequestApprovalResponse');
    const fieldNames = fixture.parsed.fields.map(f => f.name);
    assert.deepEqual(fieldNames, ['permissions', 'scope', 'strictAutoReview']);
    assert.ok(!fieldNames.includes('decision'));
  });

  test('command request preserves every 0.150.1 identity and amendment field', () => {
    const params = {
      itemId: 'item-1', threadId: 'thread-1', turnId: 'turn-1', approvalId: 'approval-1',
      startedAtMs: 1234, kind: 'writeStdin', command: 'npm test', cwd: '/project',
      environmentId: 'env-1', commandActions: [{ type: 'read', command: 'cat a' }],
      networkApprovalContext: { host: 'registry.example', port: 443 },
      proposedExecpolicyAmendment: { commandPrefix: ['npm', 'test'] },
      proposedNetworkAmendments: [{ host: 'registry.example', action: 'allow' }],
    };
    const r = b.parseCodexApprovalRequest('item/commandExecution/requestApproval', params);
    assert.deepEqual(r.request, {
      method: 'item/commandExecution/requestApproval',
      itemId: 'item-1', threadId: 'thread-1', turnId: 'turn-1', approvalId: 'approval-1',
      startedAtMs: 1234, kind: 'writeStdin', command: 'npm test', cwd: '/project',
      environmentId: 'env-1', commandActions: params.commandActions,
      networkApprovalContext: params.networkApprovalContext,
      proposedExecpolicyAmendment: params.proposedExecpolicyAmendment,
      proposedNetworkAmendments: params.proposedNetworkAmendments,
      grantRoot: '', requestedPermissions: [], reason: '',
    });
  });

  test('file and permissions requests preserve native grant/permission scope', () => {
    const file = b.parseCodexApprovalRequest('item/fileChange/requestApproval', {
      itemId: 'file-1', threadId: 'thread-1', turnId: 'turn-1', grantRoot: '/project/src',
      reason: 'write generated files',
    });
    assert.equal(file.request.grantRoot, '/project/src');
    assert.equal(file.request.itemId, 'file-1');

    const permissions = b.parseCodexApprovalRequest('item/permissions/requestApproval', {
      itemId: 'perm-1', threadId: 'thread-1', turnId: 'turn-1',
      requestedPermissions: [{ permission: 'network', scope: 'registry.example' }],
    });
    assert.deepEqual(permissions.request.requestedPermissions, [
      { permission: 'network', scope: 'registry.example' },
    ]);
  });

  test('tool input and MCP elicitation are typed interactions, never shell approvals', () => {
    const input = b.parseCodexApprovalRequest('item/tool/requestUserInput', {
      itemId: 'input-1', threadId: 'thread-1', turnId: 'turn-1', questions: [{ id: 'q1' }],
    });
    assert.equal(input.kind, 'interaction');
    assert.equal(input.interactionType, 'user_input');
    assert.deepEqual(input.request.questions, [{ id: 'q1' }]);
    assert.notEqual(input.context.toolName, 'Bash command');

    const elicitation = b.parseCodexApprovalRequest('mcpServer/elicitation/request', {
      serverName: 'docs', requestId: 'elicitation-1', message: 'Choose a document',
    });
    assert.equal(elicitation.kind, 'interaction');
    assert.equal(elicitation.interactionType, 'mcp_elicitation');
    assert.equal(elicitation.request.serverName, 'docs');
  });
});

describe('parseCodexApprovalRequest — legacy', () => {
  test('execCommandApproval → command/legacy with argv safely serialized', () => {
    const r = b.parseCodexApprovalRequest('execCommandApproval', {
      conversationId: 'c', callId: 'k', command: ['printf', '%s', 'two words', "it's"], cwd: '/p',
    });
    assert.equal(r.kind, 'command');
    assert.equal(r.protocol, 'legacy');
    assert.equal(r.context.command, "printf %s two words it's");
    assert.equal(r.semanticCommand.canonicalCommand, "printf %s 'two words' 'it'\"'\"'s'");
    assert.equal(r.semanticCommand.analysisCommand, "printf %s 'two words' 'it'\"'\"'s'");
    assert.deepEqual(r.semanticCommand.argv, ['printf', '%s', 'two words', "it's"]);
    assert.equal(r.semanticCommand.sourceComplete, true);
  });

  test('legacy exact shell argv analyzes the script but stays bound to the whole invocation', () => {
    const r = b.parseCodexApprovalRequest('execCommandApproval', {
      command: ['/bin/zsh', '-lc', "printf '%s' 'halt'"], cwd: '/project',
    });
    assert.equal(r.semanticCommand.command, r.context.command);
    assert.equal(r.semanticCommand.analysisCommand, "printf '%s' 'halt'");
    assert.equal(r.semanticCommand.shellDialect, 'zsh');
    assert.equal(r.semanticEvidence, undefined);
  });

  test('legacy non-string argv and relative cwd cannot claim completeness', () => {
    const nonString = b.parseCodexApprovalRequest('execCommandApproval', {
      command: ['printf', 7], cwd: '/project',
    });
    assert.equal(nonString.semanticCommand.sourceComplete, false);
    const relative = b.parseCodexApprovalRequest('execCommandApproval', {
      command: ['printf', 'ok'], cwd: 'project',
    });
    assert.equal(relative.semanticCommand.sourceComplete, false);
  });

  test('applyPatchApproval → patch/legacy listing files', () => {
    const r = b.parseCodexApprovalRequest('applyPatchApproval', {
      conversationId: 'c', callId: 'k', fileChanges: { '/a.js': { type: 'update' }, '/b.js': { type: 'add' } },
    });
    assert.equal(r.kind, 'patch');
    assert.equal(r.protocol, 'legacy');
    assert.match(r.context.command, /a\.js/);
    assert.match(r.context.command, /b\.js/);
  });

  test('non-approval method → null', () => {
    assert.equal(b.parseCodexApprovalRequest('thread/started', {}), null);
    assert.equal(b.parseCodexApprovalRequest('item/started', {}), null);
  });
});

describe('buildCodexApprovalResponse', () => {
  test('v2 vocabulary (camelCase)', () => {
    assert.deepEqual(b.buildCodexApprovalResponse('allow', 'v2'), { decision: 'accept' });
    assert.deepEqual(b.buildCodexApprovalResponse('deny', 'v2'), { decision: 'decline' });
    assert.deepEqual(b.buildCodexApprovalResponse('abort', 'v2'), { decision: 'cancel' });
  });

  // legacy 'deny' must be the ReviewDecision object variant {denied:{rejection}},
  // never the bare string 'denied' — a bare string is not a valid ReviewDecision.
  test('legacy vocabulary (snake_case); deny nests {denied:{rejection}} per ReviewDecision.ts', () => {
    assert.deepEqual(b.buildCodexApprovalResponse('allow', 'legacy'), { decision: 'approved' });
    assert.deepEqual(b.buildCodexApprovalResponse('abort', 'legacy'), { decision: 'abort' });
    const denied = b.buildCodexApprovalResponse('deny', 'legacy');
    assert.equal(typeof denied.decision, 'object');
    assert.equal(typeof denied.decision.denied.rejection, 'string');
    assert.ok(denied.decision.denied.rejection.length > 0);

    const withReason = b.buildCodexApprovalResponse('deny', 'legacy', { reason: 'blocked by policy' });
    assert.equal(withReason.decision.denied.rejection, 'blocked by policy');
  });

  test('unknown decision falls back to deny in the right vocabulary', () => {
    assert.deepEqual(b.buildCodexApprovalResponse('weird', 'v2'), { decision: 'decline' });
    const denied = b.buildCodexApprovalResponse('weird', 'legacy');
    assert.equal(typeof denied.decision, 'object');
    assert.equal(typeof denied.decision.denied.rejection, 'string');
  });

  // the v2 amendment decisions must nest the amendment under the SAME key as the
  // decision, with a snake_case inner field — not a sibling camelCase field next to
  // `decision` (the pre-bug silently dropped the amendment payload on the wire).
  test('v2 native persistence/amendment decisions nest snake_case per CommandExecutionApprovalDecision.ts', () => {
    assert.deepEqual(b.buildCodexApprovalResponse('allow_session', 'v2'), {
      decision: 'acceptForSession',
    });
    assert.deepEqual(b.buildCodexApprovalResponse('allow_execpolicy_amendment', 'v2', {
      execpolicyAmendment: { commandPrefix: ['npm', 'test'] },
    }), {
      decision: { acceptWithExecpolicyAmendment: { execpolicy_amendment: { commandPrefix: ['npm', 'test'] } } },
    });
    assert.deepEqual(b.buildCodexApprovalResponse('apply_network_policy_amendment', 'v2', {
      networkPolicyAmendment: { host: 'registry.example', action: 'allow' },
    }), {
      decision: { applyNetworkPolicyAmendment: { network_policy_amendment: { host: 'registry.example', action: 'allow' } } },
    });
  });

  // every terminal decision buildCodexApprovalResponse can produce, in both
  // protocols, validates against the schema-derived fixtures.
  describe('— every response validates against the schema-derived fixtures', () => {
    test('legacy responses validate against ReviewDecision.ts', () => {
      for (const decision of ['allow', 'deny', 'abort', 'weird']) {
        const { decision: value } = b.buildCodexApprovalResponse(decision, 'legacy', { reason: 'r' });
        assertMatchesUnionFixture(value, REVIEW_DECISION, `legacy/${decision}`);
      }
    });

    test('v2 responses validate against CommandExecutionApprovalDecision.ts', () => {
      const cases = [
        ['allow', {}],
        ['allow_session', {}],
        ['deny', {}],
        ['abort', {}],
        ['weird', {}],
        ['allow_execpolicy_amendment', { execpolicyAmendment: { commandPrefix: ['npm', 'test'] } }],
        ['apply_network_policy_amendment', { networkPolicyAmendment: { host: 'h', action: 'allow' } }],
      ];
      for (const [decision, payload] of cases) {
        const { decision: value } = b.buildCodexApprovalResponse(decision, 'v2', payload);
        assertMatchesUnionFixture(value, COMMAND_EXECUTION_DECISION, `v2/${decision}`);
      }
    });
  });
});

describe('decisionFromVerdict', () => {
  test('allow verdict → allow', () => {
    assert.equal(b.decisionFromVerdict({ decision: 'allow', decidedBy: 'auto' }), 'allow');
  });
  test('blocklist ask → abort (interrupt the dangerous turn)', () => {
    assert.equal(b.decisionFromVerdict({ decision: 'ask', decidedBy: 'blocklist' }), 'abort');
  });
  test('other ask → deny (let the agent try an alternative)', () => {
    assert.equal(b.decisionFromVerdict({ decision: 'ask', decidedBy: 'verifier' }), 'deny');
  });
});
