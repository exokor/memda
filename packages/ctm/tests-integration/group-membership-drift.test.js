'use strict';

// Group membership is derived from test source by tools/classify-test-groups.js (not
// checked in); tests/test-groups.json carries only the caps. Every concurrency
// group a test file derives into must have a cap there.

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const { classifyProject, SCREEN_GROUPS } = require('../../../tools/classify-test-groups.js');

const PROJECT_ROOT = path.resolve(__dirname, '..');
const CONFIG_PATH = path.join(PROJECT_ROOT, 'tests', 'test-groups.json');

test('every concurrency group a test file derives into has a maxConcurrent cap defined (screen groups exempt)', () => {
  const config = JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf8'));
  const referenced = new Set();
  for (const groups of Object.values(classifyProject(PROJECT_ROOT))) {
    for (const g of groups) referenced.add(g);
  }
  for (const name of referenced) {
    // Screen groups (process-global, ws-router-singleton) exclude a file from
    // unit-tier bundling; they cap nothing and carry no maxConcurrent by design.
    if (SCREEN_GROUPS.includes(name)) continue;
    assert.ok(
      config.groups?.[name] && typeof config.groups[name].maxConcurrent === 'number',
      `group "${name}" is derived for a test file but has no maxConcurrent cap in "groups"`,
    );
  }
});
