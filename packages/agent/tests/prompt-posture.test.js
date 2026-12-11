'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { buildEnvironmentPosture } = require('../coding/prompt-posture');

test('environment posture lists the actual write-contained shell roots', () => {
  const posture = buildEnvironmentPosture({
    projectRoot: '/work/repo',
    writableRoots: ['/work/repo', '/tmp', '/repo/.git/worktrees/feature', '/repo/.git'],
    sandbox: { enabled: true, backend: 'seatbelt', networkAllowed: true },
  });
  assert.match(posture, /Shell: OS-sandboxed \(seatbelt\)/);
  assert.match(posture, /writable roots: \/work\/repo, \/tmp, \/repo\/\.git\/worktrees\/feature, \/repo\/\.git/);
});
