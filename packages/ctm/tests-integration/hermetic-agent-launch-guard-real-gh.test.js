'use strict';

// A bare `gh`
// that resolves OUTSIDE every trustedFixtureRoots() entry (tests/, packages/shared/sandbox-shims, tmpdir,
// /tmp, /var/folders) is refused under the hermetic suite. A stub `gh` staged under the user's
// cache stands in for "a real install", so the refusal is asserted on every host instead of
// depending on a probed gh install. It writes outside tmpdir, hence the integration tier.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');

const { classifyTestAgentLaunch } = require('../lib/hermetic-agent-launch-guard');

const hermetic = { CTM_TEST_AGENT_LAUNCH_DISABLED: '1' };

const realGhStubDirs = [];
test.after(() => {
  for (const dir of realGhStubDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});
function makeRealGhStubDir() {
  // os.userInfo().homedir (passwd), not os.homedir(): the hermetic launcher repoints HOME at a
  // fixture under tmpdir, which IS a trusted root.
  const parent = path.join(os.userInfo().homedir, '.cache', 'ctm-memda-test-results');
  fs.mkdirSync(parent, { recursive: true });
  const dir = fs.mkdtempSync(path.join(parent, 'gh-real-'));
  realGhStubDirs.push(dir);
  fs.writeFileSync(path.join(dir, 'gh'), '#!/bin/sh\nexit 97\n', { mode: 0o755 });
  return dir;
}

test('a bare gh resolving to a real install outside the fixture roots stays refused', () => {
  const realGhDir = makeRealGhStubDir();
  const env = { ...hermetic, PATH: realGhDir };
  const verdict = classifyTestAgentLaunch({ cmd: 'gh', args: ['auth', 'token'], env });
  assert.equal(verdict.allowed, false, `bare gh resolves to ${realGhDir}/gh`);
  assert.equal(verdict.reason, 'live_agent_launch_disabled');
  assert.equal(verdict.agentType, 'gh');
});
