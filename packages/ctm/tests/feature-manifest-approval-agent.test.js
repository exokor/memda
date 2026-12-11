'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');

const ROOT = path.resolve(__dirname, '..');
const generator = fs.readFileSync(path.join(ROOT, '..', '..', 'tools', 'generate-feature-manifest.js'), 'utf8');
const approvalAgent = fs.readFileSync(path.join(ROOT, 'approval-agent.js'), 'utf8');
const { FEATURES } = require('../lib/feature-manifest');

test('manifest generator explicitly includes the top-level approval-agent production root', () => {
  assert.match(generator, /additionalRoots:\s*\['approval-agent\.js'\]/);
  assert.match(generator, /\[\.\.\.lintConfig\.roots, \.\.\.\(project\.additionalRoots \|\| \[\]\)\]/);
});

test('every raw CTM_APPROVAL environment read in approval-agent is registered in the generated manifest', () => {
  const approvalFlags = new Set(Array.from(
    approvalAgent.matchAll(/process\.env\.(CTM_APPROVAL_[A-Z0-9_]+)/g),
    (match) => match[1],
  ));
  assert.ok(approvalFlags.size > 0, 'approval-agent must expose raw approval flags for this regression to be meaningful');
  const registered = new Set(FEATURES.map((feature) => feature.env));
  assert.deepEqual(
    [...approvalFlags].filter((flag) => !registered.has(flag)),
    [],
    'approval-agent raw reads must be generated into the CTM manifest',
  );
});
