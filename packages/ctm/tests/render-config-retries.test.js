'use strict';

// The render lane
// must not silently retry. Root `retries: 0` plus `failOnFlakyTests: true` means a spec
// that only passes on a second attempt fails the run instead of being reported green.
// The one sanctioned rerun is tools/test-render-lane.js's explicit `--last-failed` pass,
// which records FLAKY evidence; this test guards the config that makes a bare retry
// impossible. A per-project `retries` is a second, easy-to-miss way to reintroduce one,
// so every project is checked too, including `use.retries`.

const test = require('node:test');
const assert = require('node:assert/strict');

const config = require('./rendering/playwright.config.js');

test('render config: root retries are 0 and a retry-only pass fails the run', () => {
  assert.equal(config.retries, 0,
    'root retries must be 0 — a retry-only pass hides flakiness');
  assert.equal(config.failOnFlakyTests, true,
    'failOnFlakyTests must be true so a test that passes only on a retry exits non-zero');
});

test('render config: no project reintroduces retries', () => {
  assert.ok(Array.isArray(config.projects) && config.projects.length > 0,
    'config.projects must be a non-empty array');

  for (const project of config.projects) {
    const name = project && project.name ? project.name : '<unnamed project>';

    const projectRetries = project ? project.retries : undefined;
    assert.ok(projectRetries === undefined || projectRetries === 0,
      `project "${name}" sets retries=${projectRetries}; only 0 (or inherited) is allowed`);

    const useRetries = project && project.use ? project.use.retries : undefined;
    assert.ok(useRetries === undefined || useRetries === 0,
      `project "${name}" sets use.retries=${useRetries}; only 0 (or inherited) is allowed`);
  }
});
