'use strict';

// The Permission "Add rule" box is ALLOW-first. The NL interpreter
// (classifyPermissionIntent) used to let the LLM decide allow-vs-deny, and the
// model over-DENIED scary-looking bare commands — typing "rm" produced a red
// Bash(rm:*) DENY ("which maps to blocking all bash remove commands"), same for
// "kill". _finalizePermIntent applies a deterministic allow-first correction:
// an LLM "deny" with no explicit negation word in the query is flipped to allow.

const { describe, it, after } = require('node:test');
const assert = require('node:assert');

// api-prompts requires ../db at load; inject a no-op mock so we never touch the
// live DB (same technique as approve-roundtrip.test.js).
const dbResolved = require.resolve('../db');
const savedCache = require.cache[dbResolved];
require.cache[dbResolved] = { id: dbResolved, filename: dbResolved, loaded: true, exports: {} };

const { _finalizePermIntent, _denyHinted } = require('../api-prompts');

after(() => {
  if (savedCache) require.cache[dbResolved] = savedCache;
  else delete require.cache[dbResolved];
});

describe('_denyHinted — explicit negation detection', () => {
  it('true for real negation words', () => {
    for (const q of ['no auto push', "don't allow rm", 'block kill', 'never sudo', 'deny git push', 'prevent rm', 'disable curl', 'stop the agent']) {
      assert.strictEqual(_denyHinted(q), true, q);
    }
  });
  it('false for bare commands (the bug class)', () => {
    for (const q of ['rm', 'kill', 'sudo', 'git push', 'rm -rf node_modules', 'npm install', 'pkill -f codex']) {
      assert.strictEqual(_denyHinted(q), false, q);
    }
  });
  it('does not trip on negation words embedded in flags', () => {
    assert.strictEqual(_denyHinted('git commit --no-verify'), false);
    assert.strictEqual(_denyHinted('stop-service start'), false);
  });
});

describe('_finalizePermIntent — allow-first correction', () => {
  it('flips an unhinted LLM "deny" to allow', () => {
    const out = _finalizePermIntent('rm', {
      listType: 'deny', rules: ['Bash(rm:*)'],
      explanation: 'The user explicitly requested rm, which maps to blocking all bash remove commands.',
    });
    assert.strictEqual(out.listType, 'allow');
    assert.deepStrictEqual(out.rules, ['Bash(rm:*)']);
    assert.match(out.explanation, /^Allow /);
    assert.doesNotMatch(out.explanation, /block/i);
    assert.deepStrictEqual(out.exceptions, []); // deny-only exceptions dropped on flip
  });

  it('flips bare "kill" → allow too', () => {
    const out = _finalizePermIntent('kill', { listType: 'deny', rules: ['Bash(kill:*)'] });
    assert.strictEqual(out.listType, 'allow');
  });

  it('keeps a genuine deny when the query is negated', () => {
    const out = _finalizePermIntent('no auto push', {
      listType: 'deny', rules: ['Bash(git push:*)'], explanation: 'Block git push.',
      exceptions: [{ type: 'path', value: '/tmp' }],
    });
    assert.strictEqual(out.listType, 'deny');
    assert.strictEqual(out.explanation, 'Block git push.');
    assert.strictEqual(out.exceptions.length, 1);
  });

  it('leaves an LLM "allow" untouched', () => {
    const out = _finalizePermIntent('allow npm install', { listType: 'allow', rules: ['Bash(npm install:*)'], explanation: 'Allow npm install.' });
    assert.strictEqual(out.listType, 'allow');
    assert.strictEqual(out.explanation, 'Allow npm install.');
  });

  it('synthesizes an allow explanation from the query when none/no rules', () => {
    const out = _finalizePermIntent('rm', { listType: 'deny', rules: [] });
    assert.strictEqual(out.listType, 'allow');
    assert.strictEqual(out.explanation, 'Allow rm.');
  });
});
