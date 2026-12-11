'use strict';
// @test-inputs: ../lib/landing/ ../bin/land.js
// Exercise the real production lint, including its synthetic negative controls.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { analyseSource, collectSites, ALLOWED_LEGACY } = require('../bin/landing-transition-lint');

test('the scanner finds the state-writing sites in the files it claims to read', () => {
  const sites = collectSites();
  // 2026-11-11 census: batch-runner ×2, queue-batches ×2, queue-holds ×1, queue-priority ×1, queue ×4.
  // The floor is a floor, not the exact number: a new legitimate write may move it up, but it may not
  // silently fall (a renamed writer would otherwise turn this guard into a no-op that always passes).
  assert.ok(
    sites.length >= 8,
    `expected the known writers to be visible, found ${sites.length}: ${JSON.stringify(sites)}`,
  );
  for (const file of ['lib/landing/queue-holds.js', 'lib/landing/queue-batches.js', 'lib/landing/queue.js', 'lib/landing/batch-runner.js']) {
    assert.ok(sites.some((site) => site.file === file), `no site found in ${file}: ${JSON.stringify(sites)}`);
  }
});

test('every landing state write is accompanied by a transition or hold record', () => {
  const sites = collectSites();
  const allowed = new Set(ALLOWED_LEGACY.map((entry) => entry.key));
  const offenders = sites
    .filter((site) => !site.justified && !allowed.has(site.key))
    .map((site) => `${site.file}:${site.line} ${site.writer}(...) in ${site.key.split('#')[1]} — no appendTransition/holdJob/releaseHold/appendMetric`);

  assert.deepEqual(
    offenders,
    [],
    `landing state writes with no recorded reason:\n  ${offenders.join('\n  ')}\n\n`
    + 'Either call one of the recorders in the same function, or add an ALLOWED_LEGACY entry with a '
    + 'one-line reason (an exemption is a diagnosis, never a silence).',
  );
});

test('no ALLOWED_LEGACY entry is stale — an exemption is retired with the code it excused', () => {
  const sites = collectSites();
  const live = new Set(sites.map((site) => site.key));
  const stale = ALLOWED_LEGACY.filter((entry) => !live.has(entry.key)).map((entry) => `${entry.key} (${entry.why})`);
  assert.deepEqual(stale, [], `ALLOWED_LEGACY entries that no longer match a site:\n  ${stale.join('\n  ')}`);
});

test('the scanner itself is honest — a synthetic unjustified write is reported', () => {
  // The guard's own red case, so a future refactor of the walk cannot make it pass vacuously.
  const unjustified = analyseSource('synthetic.js', [
    'function write() {',
    "  writeJob(root, { ...job, state: 'queued' });",
    '}',
  ].join('\n'));
  assert.equal(unjustified.length, 1, JSON.stringify(unjustified));
  assert.equal(unjustified[0].justified, false);
  assert.equal(unjustified[0].key, 'synthetic.js#write');

  const justified = analyseSource('synthetic.js', [
    'function write() {',
    "  writeJob(root, { ...job, state: 'queued' });",
    "  appendTransition(root, { jobId: job.id, from: 'in_progress', to: 'queued', reason: 'r' });",
    '}',
  ].join('\n'));
  assert.equal(justified.length, 1);
  assert.equal(justified[0].justified, true, 'a recorder called AFTER the write still justifies it');

  // A recorder buried in a NESTED closure does not excuse the outer write.
  const nested = analyseSource('synthetic.js', [
    'function write() {',
    "  writeJob(root, { ...job, state: 'queued' });",
    '  return () => appendMetric(root, {});',
    '}',
  ].join('\n'));
  assert.equal(nested[0].justified, false, 'only a recorder this function calls itself counts');

  // The two-step shape is a site as well — `const next = {...job, state}; writeJob(root, next)` — and
  // so is its member-assignment twin, which is how `takeNextBatch` requeues.
  const twoStep = analyseSource('synthetic.js', [
    'function w() {',
    "  const next = { ...job, state: 'queued' };",
    '  writeJob(root, next);',
    '}',
  ].join('\n'));
  assert.equal(twoStep.length, 1, JSON.stringify(twoStep));
  assert.equal(twoStep[0].justified, false);
  assert.equal(twoStep[0].key, 'synthetic.js#w');

  const member = analyseSource('synthetic.js', [
    'function m(jobsById, id) {',
    "  jobsById[id] = { ...jobsById[id], state: 'queued' };",
    '  writeJob(root, jobsById[id]);',
    '}',
  ].join('\n'));
  assert.equal(member.length, 1, JSON.stringify(member));
  assert.equal(member[0].justified, false);

  // A write with no `state` property is not a state write at all.
  const preview = analyseSource('synthetic.js', "function p() { updateJob(root, id, { conflictPreview: next }); }");
  assert.deepEqual(preview, []);
  const unrelated = analyseSource('synthetic.js', [
    'function q() {',
    '  const next = { conflictPreview: null, timestamps: {} };',
    '  writeJob(root, next);',
    '}',
  ].join('\n'));
  assert.deepEqual(unrelated, []);

  // A `finishJob` (the terminal write, which appends its own row) is not this rule's business.
  const terminal = analyseSource('synthetic.js', "function f() { finishJob(root, id, { state: 'landed' }); }");
  assert.deepEqual(terminal, [], 'finishJob* writes its own metric row and is out of scope');
});
