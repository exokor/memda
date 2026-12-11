'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  buildReviewThreadConfig,
  parseReviewFindings,
  mergeReviewFindings,
} = require('../coding/review-thread');

test('review thread config is locked down', () => {
  const cfg = buildReviewThreadConfig({ cwd: '/tmp/project' });
  assert.equal(cfg.headless, true);
  assert.equal(cfg.permissionPolicy, 'deny-writes');
  assert.ok(!cfg.tools.includes('edit_file'));
});

test('parseReviewFindings tolerates fenced/embedded JSON and normalizes the strict findings schema', () => {
  const parsed = parseReviewFindings('```json\n{"pass":false,"findings":[{"title":"Null crash","body":"Guard the value","priority":"P1","confidence":0.7,"file":"a.js","line_range":{"start":4,"end":6}}]}\n```');
  assert.equal(parsed.pass, false);
  assert.equal(parsed.severity, 'blocker');
  assert.deepEqual(parsed.findings[0], {
    title: 'Null crash', body: 'Guard the value', priority: 'P1', confidence: 0.7,
    file: 'a.js', line_range: { start: 4, end: 6 },
  });

  const array = parseReviewFindings('review: [{"message":"legacy issue","severity":"high","confidence_score":0.8,"line":9}] thanks');
  assert.equal(array.findings[0].priority, 'P1');
  assert.deepEqual(array.findings[0].line_range, { start: 9, end: 9 });

  const prose = parseReviewFindings('This diff may miss a null check.');
  assert.equal(prose.pass, true);
  assert.equal(prose.parseError, 'reviewer_returned_non_json');
  assert.deepEqual(prose.findings, [], 'malformed prose must not be invented as a weak finding');
});

test('mergeReviewFindings blocks on high confidence P1', () => {
  const merged = mergeReviewFindings({ findings: [{ priority: 'P1', confidence: 0.6, title: 'Bug', body: 'bug' }] });
  assert.equal(merged.pass, false);
});
