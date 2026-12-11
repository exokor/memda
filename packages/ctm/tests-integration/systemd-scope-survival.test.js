'use strict';

// REAL systemd.
// A fixture runs as a transient user service (KillMode=control-group), forks 20 detached children that it moves
// into their own scopes plus 1 it leaves alone, then the unit is stopped. Moved children must survive; the
// unmoved one must die. Everything this test creates is uniquely named per run and removed in after().
const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');

// The test runner scrubs the environment; the systemd client tools need the user runtime dir to find the bus.
const UID_ = typeof process.getuid === 'function' ? process.getuid() : 0;
const ENV = { ...process.env, XDG_RUNTIME_DIR: process.env.XDG_RUNTIME_DIR || `/run/user/${UID_}` };
const sh = (cmd, args, opts = {}) => spawnSync(cmd, args, { encoding: 'utf8', env: ENV, ...opts });

const RUN = crypto.randomBytes(4).toString('hex');
const UNIT = `ctm-test-scope-${RUN}`;
const LABEL = `sstest-${RUN}`; // scope units are ctm-host-sstest-<rand>-<pid>.scope, never a real ctm-host-pool/host name
const MOVED = 20;

function userManagerUsable() {
  if (process.platform !== 'linux') return false;
  const r = sh('systemctl', ['--user', 'is-system-running']);
  return r.status === 0 || /running|degraded/.test(String(r.stdout));
}
const SKIP = userManagerUsable() ? false : 'linux-only: needs systemd-run --user and a running user manager (also skips on Linux without one)';

const alive = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };
const { waitFor: pollUntil } = require('../../../tools/wait-for.js');
// Resolves truthy/falsy instead of rejecting, so assertions carry their own message.
const waitFor = (fn, ms) => pollUntil(fn, { label: 'systemd-scope-survival', ...(ms ? { timeoutMs: ms } : {}) }).then(() => true, () => false);
const units = (pattern) => sh('systemctl', ['--user', 'list-units', '--all', '--no-legend', '--plain', pattern]).stdout.trim();

describe('systemd scope survival (real systemd)', { skip: SKIP }, () => {
  let dir; let movedPids = []; let plainPid = 0;

  before(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-scope-survival-'));
    const fixture = path.join(dir, 'fixture.js');
    fs.writeFileSync(fixture, `
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const { moveToOwnScope } = require(${JSON.stringify(path.join(__dirname, '..', 'lib', 'systemd-scope.js'))});
const mk = () => { const c = spawn(process.execPath, ['-e', 'setInterval(()=>{},1000)'], { detached: true, stdio: 'ignore' }); c.unref(); return c.pid; };
(async () => {
  const moved = Array.from({ length: ${MOVED} }, mk);
  const plain = mk();
  const results = await Promise.all(moved.map((pid) => moveToOwnScope(pid, { label: ${JSON.stringify(LABEL)} })));
  fs.writeFileSync(${JSON.stringify(path.join(dir, 'pids.json'))}, JSON.stringify({ moved, plain, results }));
  setInterval(() => {}, 1000);
})();
`);
  });

  after(() => {
    for (const pid of movedPids) { try { process.kill(pid, 'SIGKILL'); } catch { /* expected: already gone */ } }
    if (plainPid) { try { process.kill(plainPid, 'SIGKILL'); } catch { /* expected: already gone */ } }
    sh('systemctl', ['--user', 'stop', UNIT]);
    sh('systemctl', ['--user', 'reset-failed', UNIT]);
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
  });

  it('a scope-moved child survives systemctl --user stop of its spawning unit; an unmoved sibling dies', async () => {
    const run = sh('systemd-run', ['--user', `--unit=${UNIT}`, '--collect', '--quiet', '-p', 'KillMode=control-group',
      process.execPath, path.join(dir, 'fixture.js')]);
    assert.equal(run.status, 0, run.stderr);
    const pidsFile = path.join(dir, 'pids.json');
    assert.ok(await waitFor(() => fs.existsSync(pidsFile)), 'fixture wrote pids');
    const info = JSON.parse(fs.readFileSync(pidsFile, 'utf8'));
    movedPids = info.moved; plainPid = info.plain;
    assert.deepEqual(info.results.filter((r) => !r.moved), [], 'every move succeeded');
    assert.equal(new Set(info.results.map((r) => r.unit)).size, MOVED, 'unit names are unique per pid');
    for (const pid of [...info.moved, info.plain]) assert.ok(alive(pid), `pid ${pid} alive before stop`);

    const stop = sh('systemctl', ['--user', 'stop', UNIT]);
    assert.equal(stop.status, 0, stop.stderr);
    assert.ok(await waitFor(() => !alive(info.plain)), 'unmoved child was reaped with the unit');
    for (const pid of info.moved) assert.ok(alive(pid), `moved pid ${pid} survived the unit stop`);

    for (const pid of info.moved) process.kill(pid, 'SIGKILL');
    assert.ok(await waitFor(() => info.moved.every((p) => !alive(p))), 'moved children killed');
    assert.ok(await waitFor(() => units(`ctm-host-${LABEL}-*`) === '', 5000), `scopes collected: ${units(`ctm-host-${LABEL}-*`)}`);
    assert.equal(units(`${UNIT}*`), '', 'test unit gone');
  });
});
