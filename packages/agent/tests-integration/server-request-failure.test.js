'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const fixture = path.resolve(__dirname, '..', 'tests', 'fixtures', 'server-request-failure-child.js');

for (const mode of ['before_headers', 'after_headers']) {
  test(`real HTTP socket terminates when the MCP handler rejects ${mode.replace('_', ' ')}`, () => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), `memda-server-failure-${mode}-`));
    try {
      // spawnSync's timeout is the test's own subprocess boundary (an
      // existing option of the call under test, not a product default or a
      // node:test `{ timeout }`): booting a real HTTP server child cold can
      // legitimately take well over 5s on a saturated host, and spawnSync
      // kills the child and reports status:null on that budget — the exact
      // `null !== 0` failure this file was seeing under load. Raised well
      // past what a busy host needs; a genuine hang still fails loudly via
      // the file-level runner timeout.
      const child = spawnSync(process.execPath, [fixture, mode], {
        cwd: path.resolve(__dirname, '..'),
        encoding: 'utf8',
        timeout: 30000,
        env: { ...process.env, MEMDA_DATA_DIR: dataDir },
      });
      assert.equal(child.status, 0, child.stderr || child.stdout);
      const payload = JSON.parse(child.stdout.trim().split('\n').at(-1));
      assert.deepEqual(payload.unhandled, []);
      // Structural proof, not a wall-clock budget — see
      // tests/fixtures/server-request-failure-child.js and
      // mcp-cold-start-http.test.js for the same fix: assert the real
      // foreground sync-IO tripwire's own verdict instead of an elapsed-ms
      // budget a cold server boot can blow through without ever tripping it.
      assert.equal(payload.tripwireViolations, 0, `${mode} tripped the foreground sync-IO tripwire (took ${payload.result.elapsedMs}ms)`);
      if (mode === 'before_headers') {
        assert.equal(payload.result.statusCode, 500);
        assert.equal(JSON.parse(payload.result.raw).code, 'MEMDA_HTTP_HANDLER_FAILED');
        assert.equal(payload.result.terminal, 'end');
      } else {
        assert.equal(payload.result.statusCode, 200);
        assert.ok(['aborted', 'error'].includes(payload.result.terminal));
      }
    } finally {
      fs.rmSync(dataDir, { recursive: true, force: true });
    }
  });
}
