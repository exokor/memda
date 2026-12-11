'use strict';

// The explicit Settings value
// `machines.sshAgentSocket` wins over env/launchd/XDG discovery for `POST /api/machines/ssh-add`.
//
// CTM stores Settings rows in its OWN DB (`db.getSetting`), not in a JSON file, so the seam this unit
// suite drives is lib/ssh-agent-socket.js#resolveAgentSocket's `settingsSocket` — the setting's VALUE,
// handed in by whoever owns the db seam. The route-level wiring (route -> cloud-add -> resolver) is
// pinned in tests-integration/api-machines.test/init/02.js; here we pin the resolver's ORDER and its
// QUALIFICATION rule with no real agent and no real ssh (every exec goes through the injected seam, and
// the fs is a synthetic socket map — no listener is opened, nothing is launched on the host).

const test = require('node:test');
const assert = require('node:assert/strict');
const realFs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { resolveAgentSocket } = require('../lib/ssh-agent-socket');

/**
 * A fake launcher (the ONE exec seam): dispatches by command and records every call. Any command with
 * no handler is one failed probe (`ssh-add -l` disqualifies, the platform manager probe returns '').
 */
function makeFakeExec(handlers, calls) {
  return (cmd, args, options, cb) => {
    calls.push({ cmd, args, options });
    const handler = handlers[cmd];
    if (!handler) return cb(Object.assign(new Error(`unexpected exec: ${cmd}`), { code: 1 }), '', '');
    const result = handler(args, options) || {};
    if (result.error) return cb(Object.assign(new Error('failed'), result.error), result.stdout || '', result.stderr || '');
    return cb(null, result.stdout || '', result.stderr || '');
  };
}

/**
 * A promises-shaped fs whose `stat` reports a synthetic unix socket for the paths in `sockets` and
 * delegates everything else to the real promises API. A test that sets `only` closes the fs to
 * everything outside `sockets`, so a live agent on the machine running the suite cannot change a verdict.
 */
function makeFakeFs(sockets, { only = false } = {}) {
  return {
    ...realFs.promises,
    async stat(p, ...rest) {
      if (Object.prototype.hasOwnProperty.call(sockets, p)) {
        return { isSocket: () => sockets[p].isSocket, uid: sockets[p].uid, mode: 0o140777 };
      }
      if (only) {
        const missing = new Error(`ENOENT: no such file or directory, stat '${p}'`);
        missing.code = 'ENOENT';
        throw missing; // expected: this test's fs holds no other agent — the module must see absence
      }
      return realFs.promises.stat(p, ...rest);
    },
  };
}

/** A temp dir whose owner id is THIS process's user — the "CTM user" a candidate socket must belong to. */
function tempOwnerUid() {
  const dir = realFs.mkdtempSync(path.join(os.tmpdir(), 'ctm-agent-socket-'));
  return { dir, uid: realFs.statSync(dir).uid };
}

test('a qualifying Settings socket wins over a DIFFERENT qualifying SSH_AUTH_SOCK', async () => {
  const { dir, uid } = tempOwnerUid();
  const calls = [];
  const execFile = makeFakeExec({ 'ssh-add': () => ({ stdout: '' }) }, calls);
  const fs = makeFakeFs({
    '/run/settings.sock': { isSocket: true, uid },
    '/run/env.sock': { isSocket: true, uid },
  }, { only: true });
  try {
    const resolved = await resolveAgentSocket({
      env: { SSH_AUTH_SOCK: '/run/env.sock' }, platform: 'linux', settingsSocket: '/run/settings.sock', fs, execFile,
    });
    assert.deepEqual(resolved, { socket: '/run/settings.sock', source: 'settings' },
      'the explicit Settings value wins over env');
    assert.equal(calls.filter((call) => call.cmd === 'ssh-add').length, 1, 'only the winner is probed with ssh-add');
    assert.equal(calls.find((call) => call.cmd === 'ssh-add').options.env.SSH_AUTH_SOCK, '/run/settings.sock',
      'the settings socket is the one ssh-add lists identities against');
  } finally {
    realFs.rmSync(dir, { recursive: true, force: true });
  }
});

test('a Settings socket that does not qualify is skipped; SSH_AUTH_SOCK is then the qualifier', async () => {
  const { dir, uid } = tempOwnerUid();
  const calls = [];
  const execFile = makeFakeExec({ 'ssh-add': () => ({ stdout: '' }) }, calls);
  // The settings path exists but is NOT a socket (a regular file), so it never qualifies.
  const fs = makeFakeFs({ '/run/env.sock': { isSocket: true, uid } }, { only: true });
  try {
    const resolved = await resolveAgentSocket({
      env: { SSH_AUTH_SOCK: '/run/env.sock' }, platform: 'linux', settingsSocket: '/run/not-a-socket', fs, execFile,
    });
    assert.deepEqual(resolved, { socket: '/run/env.sock', source: 'env' });
  } finally {
    realFs.rmSync(dir, { recursive: true, force: true });
  }
});

test('an EMPTY Settings value means unset — SSH_AUTH_SOCK wins (fallback)', async () => {
  const { dir, uid } = tempOwnerUid();
  const calls = [];
  const execFile = makeFakeExec({ 'ssh-add': () => ({ stdout: '' }) }, calls);
  const fs = makeFakeFs({ '/run/env.sock': { isSocket: true, uid } }, { only: true });
  try {
    const resolved = await resolveAgentSocket({
      env: { SSH_AUTH_SOCK: '/run/env.sock' }, platform: 'linux', settingsSocket: '', fs, execFile,
    });
    assert.deepEqual(resolved, { socket: '/run/env.sock', source: 'env' }, 'an empty setting is unset — env wins');

    // The setting omitted entirely is the same thing (the seam's default).
    const omitted = await resolveAgentSocket({
      env: { SSH_AUTH_SOCK: '/run/env.sock' }, platform: 'linux', fs, execFile,
    });
    assert.deepEqual(omitted, { socket: '/run/env.sock', source: 'env' });
  } finally {
    realFs.rmSync(dir, { recursive: true, force: true });
  }
});

test('a Settings socket that does not qualify is NAMED in `tried` when nothing else qualifies', async () => {
  const { dir } = tempOwnerUid();
  const calls = [];
  const execFile = makeFakeExec({ 'ssh-add': () => ({ stdout: '' }) }, calls);
  // Nothing in the fs is a socket, and no env candidate, so the refusal must name the settings path.
  const fs = makeFakeFs({}, { only: true });
  try {
    const resolved = await resolveAgentSocket({
      env: {}, platform: 'linux', settingsSocket: '/run/missing.sock', fs, execFile,
    });
    assert.equal(resolved.socket, null);
    assert.equal(resolved.tried[0], '/run/missing.sock', 'the refusal names the Settings socket FIRST');
    assert.ok(resolved.tried.includes('/run/missing.sock'));
  } finally {
    realFs.rmSync(dir, { recursive: true, force: true });
  }
});

test('`ssh-add -l` exiting 1 (reachable, no keys) still qualifies the Settings socket', async () => {
  const { dir, uid } = tempOwnerUid();
  const calls = [];
  const execFile = makeFakeExec({ 'ssh-add': () => ({ error: { code: 1 } }) }, calls);
  const fs = makeFakeFs({ '/run/settings.sock': { isSocket: true, uid } }, { only: true });
  try {
    const resolved = await resolveAgentSocket({
      env: {}, platform: 'linux', settingsSocket: '/run/settings.sock', fs, execFile,
    });
    assert.deepEqual(resolved, { socket: '/run/settings.sock', source: 'settings' });
    assert.deepEqual(calls.find((call) => call.cmd === 'ssh-add').args, ['-l'], 'only `ssh-add -l` runs — identities are listed, never read');
  } finally {
    realFs.rmSync(dir, { recursive: true, force: true });
  }
});

test('`settingsPath` still reads machines.sshAgentSocket out of a Settings JSON', async () => {
  const { dir, uid } = tempOwnerUid();
  const settingsPath = path.join(dir, 'settings.json');
  realFs.writeFileSync(settingsPath, JSON.stringify({ machines: { sshAgentSocket: '/run/from-file.sock' } }));
  const calls = [];
  const execFile = makeFakeExec({ 'ssh-add': () => ({ stdout: '' }) }, calls);
  const fs = makeFakeFs({ '/run/from-file.sock': { isSocket: true, uid } }, { only: true });
  try {
    const resolved = await resolveAgentSocket({
      env: {}, platform: 'linux', settingsPath, fs, execFile,
    });
    assert.deepEqual(resolved, { socket: '/run/from-file.sock', source: 'settings' });
  } finally {
    realFs.rmSync(dir, { recursive: true, force: true });
  }
});
