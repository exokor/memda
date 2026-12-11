'use strict';

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { initParser, analyzeShellCommand } = require('../tools/shell-analyzer');

describe('destructive-ask analyzer', () => {
  before(async () => {
    await initParser();
  });

  it('rm escalates to a destructive ask, not a hard deny', async () => {
    const result = await analyzeShellCommand('rm -rf /tmp/x', '/tmp');
    assert.equal(result.denied, false);
    assert.equal(result.allowed, false);
    assert.equal(result.destructiveAsk, 'rm');
    assert.match(result.askReason, /destructive/);
  });

  it('sudo stays a hard, forbidden deny', async () => {
    const result = await analyzeShellCommand('sudo ls', '/tmp');
    assert.equal(result.denied, true);
    assert.match(result.reason, /forbidden/);
  });

  it('floor wins across clauses even after a destructive head', async () => {
    const result = await analyzeShellCommand('rm x && sudo y', '/tmp');
    assert.equal(result.denied, true);
  });

  it('destructive head is captured across a `;` clause chain', async () => {
    const result = await analyzeShellCommand('echo a; rm b', '/tmp');
    assert.equal(result.destructiveAsk, 'rm');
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

    it('rm is byte-identical to legacy hard-deny behavior', async () => {
      const result = await analyzeShellCommand('rm -rf /tmp/x', '/tmp');
      assert.equal(result.denied, true);
      assert.equal(result.reason, 'Denied: rm (destructive operation)');
      assert.equal(result.destructiveAsk, '');
    });
  });

  it('unlisted commands still produce the built-in-allowlist ask copy', async () => {
    const result = await analyzeShellCommand('definitely-unlisted-cmd foo', '/tmp');
    assert.match(result.askReason, /not in the built-in allowlist/);
    assert.equal(result.destructiveAsk, '');
  });

  it('mixed: destructive ask wins over an unlisted-command ask', async () => {
    const result = await analyzeShellCommand('rm x && definitely-unlisted-cmd y', '/tmp');
    assert.equal(result.destructiveAsk, 'rm');
    assert.match(result.askReason, /destructive/);
  });
});
