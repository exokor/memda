'use strict';

// Binding to anything but 127.0.0.1 refuses to start with a named error, exit
// code 78. Also covers start({host}) throwing the same named error in-process.

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { spawn } = require('node:child_process');

const proxy = require('../oauth-proxy');
const { pickPortNumber } = require('../tests/helpers/server-fixture');

const PROXY_SCRIPT = path.join(__dirname, '..', 'oauth-proxy.js');

describe('bind-loopback-only refusal', () => {
  it('start({host}) throws a named EBIND_NOT_LOOPBACK error for a non-loopback host', async () => {
    await assert.rejects(
      () => proxy.start({ port: 0, host: '0.0.0.0' }),
      (err) => {
        assert.equal(err.code, proxy.EBIND_NOT_LOOPBACK);
        return true;
      },
    );
  });

  it('CLI process exits 78 with a named error when OAUTH_PROXY_HOST is not 127.0.0.1', async () => {
    const port = await pickPortNumber();
    const child = spawn(process.execPath, [PROXY_SCRIPT], {
      cwd: path.join(__dirname, '..'),
      env: Object.assign({}, process.env, { OAUTH_PROXY_PORT: String(port), OAUTH_PROXY_HOST: '0.0.0.0' }),
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const stderrChunks = [];
    child.stderr.on('data', (c) => stderrChunks.push(c));
    const [code] = await new Promise((resolve) => {
      child.once('exit', (exitCode, signal) => resolve([exitCode, signal]));
    });
    assert.equal(code, 78);
    const stderr = Buffer.concat(stderrChunks).toString('utf8');
    assert.match(stderr, /EBIND_NOT_LOOPBACK/);
  });
});
