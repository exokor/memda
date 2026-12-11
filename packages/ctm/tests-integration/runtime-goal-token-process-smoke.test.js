'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..');

const { waitFor } = require('../../../tools/wait-for');
const { testFetch } = require('../../../tools/test-http');
const { pickPortNumber } = require('../tests/helpers/server-fixture');

// KEEP, not SHARE_FIXTURE (tried and reverted): lib/runtime-goal-api.js's
// resolveRuntimeGoalToken() resolves `CTM_TOKEN || MEMDA_CTM_TOKEN || CTM_API_TOKEN` in
// that FIXED priority order. Setting all three aliases on one shared server process (to
// test "one server, three header variants") makes CTM_TOKEN's value the only one ever
// actually accepted — MEMDA_CTM_TOKEN's and CTM_API_TOKEN's own tokens both 401 against
// the real server (verified empirically: merging this way turned this red). Each alias's
// independent acceptance can only be proven with it as the ONLY alias set for that
// process's whole lifetime, so this keeps its own spawn per alias.
for (const [index, alias] of ['CTM_TOKEN', 'MEMDA_CTM_TOKEN', 'CTM_API_TOKEN'].entries()) {
  test(`real server accepts ${alias} for its internal goal API`, { timeout: 90_000 }, async (t) => {
    // A random base port collides under concurrent test-file execution, so lease each
    // child's ports from the fixture's scheduler-backed allocator instead. The old `+1`/`+2`
    // derivation off one random base only made sense for a literal base; pickPortNumber()
    // already guarantees distinct numbers within this process, so lease all three.
    const [port, memdaPort, oauthProxyPort] = await Promise.all([
      pickPortNumber(), pickPortNumber(), pickPortNumber(),
    ]);
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), `ctm-goal-token-${index}-`));
    const token = `token-${alias.toLowerCase()}-${port}`;
    const env = { ...process.env };
    delete env.CTM_TOKEN;
    delete env.MEMDA_CTM_TOKEN;
    delete env.CTM_API_TOKEN;
    Object.assign(env, {
      [alias]: token,
      CTM_PORT: String(port), MEMDA_PORT: String(memdaPort), OAUTH_PROXY_PORT: String(oauthProxyPort),
      CTM_DATA_DIR: dataDir, MEMDA_DATA_DIR: dataDir, CTM_HOST: '127.0.0.1',
      CTM_TLS_CERT: '', CTM_TLS_KEY: '', CTM_SKIP_DOTENV: '1', CTM_MANAGED_BY_LAUNCHD: '0',
      CTM_DEV_INSTANCE: '1', MEMDA_DISABLED: '1', MEMDA_SUPERVISOR_DISABLED: '1',
      CTM_DISABLE_UPDATE_CHECKS: '1',
    });
    const child = spawn(process.execPath, ['server.js'], { cwd: ROOT, env, stdio: 'ignore' });
    const exited = new Promise((resolve) => child.once('exit', (code, signal) => resolve({ code, signal })));
    // Terminal events, not timers: a server that dies ends the health wait at once, and a
    // test the runner cancels kills the child instead of orphaning it.
    const childGone = new AbortController();
    exited.then(({ code, signal }) => childGone.abort(new Error(`server exited (${code ?? signal}) before /api/health answered`)));
    const killOnCancel = () => child.kill('SIGKILL');
    t.signal.addEventListener('abort', killOnCancel, { once: true });
    try {
      await waitFor(async () => {
        try {
          return (await testFetch(`http://127.0.0.1:${port}/api/health`)).ok;
        } catch {
          return false; /* expected: connection refused until the server binds its port */
        }
      }, { intervalMs: 100, label: `${alias} server /api/health`, signal: childGone.signal });
      const response = await testFetch(`http://127.0.0.1:${port}/api/internal/runtime-goals/open`, {
        headers: { authorization: `Bearer ${token}`, 'x-ctm-session-id': `session-${index}` },
      });
      assert.equal(response.status, 200);
    } finally {
      if (child.exitCode == null && child.signalCode == null) child.kill('SIGTERM');
      await exited;
      t.signal.removeEventListener('abort', killOnCancel);
      fs.rmSync(dataDir, { recursive: true, force: true });
    }
  });
}
