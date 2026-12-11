'use strict';
// No CTM test child may dial the primary. A landing child that talks to the machine's
// own CTM over loopback uses the address lib/landing/forward-pool-transport.js#resolveApiBaseUrl
// answers; with nothing exported that is http://127.0.0.1:3456, the live workbench (and the
// repo-trust read adds one more such call in bin/land.js). tools/lib-test-env.js#buildHermeticTestEnv
// strips every *_BASE_URL from a test child and then points CTM_API_BASE_URL at a refusing port, so a
// stray read fails closed. A test that spawns its own child with a loopback fake sets that child's
// address itself.

const { test } = require('node:test');
const assert = require('node:assert/strict');

test('with NO address exported the resolver answers the LIVE primary — the exact hazard this file pins', () => {
  const { resolveApiBaseUrl } = require('../lib/landing/forward-pool-transport');
  const saved = {
    CTM_API_BASE_URL: process.env.CTM_API_BASE_URL,
    CTM_SESSION_MEMORY_API_BASE_URL: process.env.CTM_SESSION_MEMORY_API_BASE_URL,
    CTM_BASE_URL: process.env.CTM_BASE_URL,
    CTM_PORT: process.env.CTM_PORT,
    DEV_CTM_PORT: process.env.DEV_CTM_PORT,
  };
  try {
    for (const key of Object.keys(saved)) delete process.env[key];
    // The production resolver's own default: an unset address is 127.0.0.1:3456, the user's running
    // workbench. That is why tools/lib-test-env.js defaults every CTM test child to a refusing port (the
    // next two cases).
    assert.strictEqual(resolveApiBaseUrl(), `http://127.0.0.1:3456`);
  } finally {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
});

test('the hermetic CTM test env defaults the CTM address to a refusing port, replaces an inherited one, and Memda stays address-less', () => {
  const { buildHermeticTestEnv } = require('../../../tools/lib-test-env');
  const fs = require('node:fs');
  const os = require('node:os');
  const path = require('node:path');
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-env-default-'));
  try {
    const ctm = buildHermeticTestEnv({ project: 'ctm', baseEnv: { PATH: process.env.PATH }, tmpRoot });
    assert.strictEqual(ctm.CTM_API_BASE_URL, 'http://127.0.0.1:1');
    // An inherited address (e.g. the developer shell's CTM) never reaches a test child: the
    // builder strips every *_BASE_URL and then applies the refusing default.
    const inherited = buildHermeticTestEnv({ project: 'ctm', baseEnv: { PATH: process.env.PATH, CTM_API_BASE_URL: 'http://127.0.0.1:3456' }, tmpRoot });
    assert.strictEqual(inherited.CTM_API_BASE_URL, 'http://127.0.0.1:1');
    const agentProject = require('../../../tools/lib-repo-layout').NAME_TO_PROJECT.get('@memda/agent'); // the agent project id, from the layout table
    const memda = buildHermeticTestEnv({ project: agentProject, baseEnv: { PATH: process.env.PATH }, tmpRoot });
    assert.strictEqual(memda.CTM_API_BASE_URL, undefined);
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('this test child itself cannot resolve the primary: its CTM address is set and is not 3456/3457', () => {
  const { resolveApiBaseUrl } = require('../lib/landing/forward-pool-transport');
  const resolved = resolveApiBaseUrl();
  assert.doesNotMatch(resolved, /:(3456|3457)(\/|$)/, `a CTM test child resolved ${resolved}`);
});
