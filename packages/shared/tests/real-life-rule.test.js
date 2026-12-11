'use strict';

// packages/shared/tests/real-life-rule.test.js — the ONE source of the owner's standing
// "no real-life examples" rule. Pure data plus two renderers; no I/O, no env mutation left
// behind. The rule's own strings are the only prose these tests compare against.

const { test } = require('node:test');
const assert = require('node:assert/strict');

const rule = require('../real-life-rule');

test('the rule carries the pinned id, title and the eight lines, frozen', () => {
  assert.equal(rule.REAL_LIFE_RULE_ID, 'no-real-life-examples/1');
  assert.equal(rule.REAL_LIFE_RULE_TITLE, 'Standing rule (high priority): no real-life examples');
  assert.equal(rule.REAL_LIFE_RULE_LINES.length, 8, 'eight line(s) of rule text');
  assert.ok(Object.isFrozen(rule.REAL_LIFE_RULE_LINES), 'the line list is frozen');
  assert.equal(rule.BLOCK_BEGIN, '<!-- real-life-rule:begin -->');
  assert.equal(rule.BLOCK_END, '<!-- real-life-rule:end -->');
});

test('realLifeRuleEnabled is on by default and only CTM_REAL_LIFE_RULE=0 turns it off', () => {
  assert.equal(rule.realLifeRuleEnabled({}), true, 'unset is on');
  assert.equal(rule.realLifeRuleEnabled({ CTM_REAL_LIFE_RULE: '1' }), true);
  assert.equal(rule.realLifeRuleEnabled({ CTM_REAL_LIFE_RULE: 'yes' }), true, 'anything but 0 is on');
  assert.equal(rule.realLifeRuleEnabled({ CTM_REAL_LIFE_RULE: '0' }), false, 'exactly "0" is off');
});

test('renderRealLifeRule prefixes the configured heading and never duplicates the lines', () => {
  const lines = rule.renderRealLifeRule().split('\n');
  assert.equal(lines[0], `## ${rule.REAL_LIFE_RULE_TITLE}`, 'the default heading is "## "');
  assert.deepEqual(lines.slice(1), [...rule.REAL_LIFE_RULE_LINES], 'the body is the lines, in order');

  const bare = rule.renderRealLifeRule({ heading: '' }).split('\n');
  assert.equal(bare[0], rule.REAL_LIFE_RULE_TITLE, 'an empty heading starts at the title');
  assert.equal(bare[0].startsWith('#'), false, 'no markdown heading marker leaks in');
  assert.deepEqual(bare.slice(1), [...rule.REAL_LIFE_RULE_LINES]);
});

test('renderRealLifeRuleBlock wraps the rendered rule between the two markers', () => {
  const block = rule.renderRealLifeRuleBlock();
  const lines = block.split('\n');
  assert.equal(lines[0], rule.BLOCK_BEGIN);
  assert.equal(lines.at(-1), rule.BLOCK_END);
  assert.equal(block, [rule.BLOCK_BEGIN, rule.renderRealLifeRule(), rule.BLOCK_END].join('\n'));
  assert.equal(lines.filter((line) => line === rule.BLOCK_BEGIN).length, 1, 'one begin marker');
  assert.equal(lines.filter((line) => line === rule.BLOCK_END).length, 1, 'one end marker');
});
