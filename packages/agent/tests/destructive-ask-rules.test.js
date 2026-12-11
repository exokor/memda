'use strict';

// Kernel verdicts for destructive shell heads.
//
// Behavior (flag MEMDA_SHELL_DESTRUCTIVE_ASK on, the default):
// - SHELL_FORBIDDEN_FLOOR heads (sudo, su, dd, ...) are an immutable hard deny —
//   no rule layer can ever approve them.
// - SHELL_DESTRUCTIVE_ASK heads (rm, kill, chmod, ...) default to 'ask' — an
//   explicit user/project rule layer may TIGHTEN that to 'deny', but an
//   'allow' rule must never loosen it to 'allow'.
// - persistAlwaysRule() must refuse to mint a durable auto-allow rule for a
//   destructive/floor head, and findAlways() must never surface one even if
//   it somehow ended up in the store (pre-existing KV rows).
// Flag off: byte-identical legacy behavior (every listed head is a hard deny).

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');

const { checkPermission, evaluateBashClauses, configure } = require('../tools/permission-checker');
const { DEFAULT_RULES } = require('../tools/permission-rules');
const { PermissionRulesStore, clearMemoryRules } = require('../coding/permission-rules-store');

describe('destructive-ask kernel verdicts', () => {
  before(() => {
    configure({ ctmUrl: '', ctmToken: '' });
  });

  it('`rm -rf x` asks for approval, not a hard deny', async () => {
    const res = await checkPermission({
      tool: 'run_shell',
      command: 'rm -rf x',
      commandTokens: ['rm', '-rf', 'x'],
    });
    assert.equal(res.decision, 'ask');
    assert.equal(res.source, 'destructive');
    assert.deepEqual(res.approvalOptions, ['allow_once', 'deny']);
  });

  it('a resolved absolute `rm` executable keeps the destructive ask', async () => {
    const res = await checkPermission({
      tool: 'run_shell',
      command: '/bin/rm -rf x',
      commandTokens: ['/bin/rm', '-rf', 'x'],
      commandClauses: [['/bin/rm', '-rf', 'x']],
    });
    assert.equal(res.decision, 'ask');
    assert.equal(res.source, 'destructive');
    assert.equal(res.class, 'destructive_ask');
  });

  it('an absolute allowlisted executable keeps the allow verdict in the legacy token-only path', async () => {
    const res = await checkPermission({
      tool: 'run_shell',
      command: '/bin/ls -la',
      commandTokens: ['/bin/ls', '-la'],
    });
    assert.equal(res.decision, 'allow');
  });

  it('`sudo ls` is a hard, forbidden deny', async () => {
    const res = await checkPermission({
      tool: 'run_shell',
      command: 'sudo ls',
      commandTokens: ['sudo', 'ls'],
    });
    assert.equal(res.decision, 'deny');
    assert.equal(res.source, 'denylist');
  });

  it('persistAlwaysRule refuses a destructive head, and a pre-existing stored row is never surfaced by findAlways', () => {
    clearMemoryRules();
    const store = new PermissionRulesStore();
    const projectRoot = '/tmp/destructive-ask-rules-test';

    // The "always" reply path must refuse to persist an auto-allow rule for rm.
    const result = store.persistAlwaysRule({
      scope: 'project',
      projectRoot,
      permission: 'bash',
      tool: 'run_shell',
      tokens: ['rm', '-rf', 'x'],
    });
    assert.equal(result.refused, true);
    assert.equal(result.reason, 'destructive-head');
    assert.equal(store.findAlways({ projectRoot, permission: 'bash', pattern: 'rm *', tool: 'run_shell' }), null);

    // Defense in depth: even a rule that got into the store some other way
    // (e.g. persisted before this guard existed) must never be returned.
    store.addAlways({ projectRoot, permission: 'bash', pattern: 'rm *', tool: 'run_shell' });
    const found = store.findAlways({ projectRoot, permission: 'bash', pattern: 'rm *', tool: 'run_shell' });
    assert.equal(found, null, 'a hand-inserted rm rule must not be returned by findAlways');
  });

  it('a layer rule `bash / rm * -> allow` does not flip the verdict (still ask)', () => {
    // Mirrors the layered-rules fixture pattern used by shell-policy-layers.test.js:
    // pass a raw layers array [base, user, project] directly to evaluateBashClauses.
    const layers = [DEFAULT_RULES, [], [{ permission: 'bash', pattern: 'rm *', action: 'allow' }]];
    const r = evaluateBashClauses([['rm', '-rf', 'x']], layers);
    assert.equal(r.action, 'ask');
    assert.equal(r.source, 'destructive');
  });

  it('Tightening: a layer rule `bash / rm * -> deny` DOES tighten the verdict to deny', () => {
    const layers = [DEFAULT_RULES, [], [{ permission: 'bash', pattern: 'rm *', action: 'deny' }]];
    const r = evaluateBashClauses([['rm', '-rf', 'x']], layers);
    assert.equal(r.action, 'deny');
  });

  describe('flag off (MEMDA_SHELL_DESTRUCTIVE_ASK=0)', () => {
    let previousFlag;

    before(() => {
      previousFlag = process.env.MEMDA_SHELL_DESTRUCTIVE_ASK;
      process.env.MEMDA_SHELL_DESTRUCTIVE_ASK = '0';
    });

    after(() => {
      if (previousFlag === undefined) delete process.env.MEMDA_SHELL_DESTRUCTIVE_ASK;
      else process.env.MEMDA_SHELL_DESTRUCTIVE_ASK = previousFlag;
    });

    it('rm is a hard deny (byte-identical legacy behavior)', async () => {
      const res = await checkPermission({
        tool: 'run_shell',
        command: 'rm -rf x',
        commandTokens: ['rm', '-rf', 'x'],
      });
      assert.equal(res.decision, 'deny');
      assert.equal(res.source, 'denylist');
    });
  });
});
