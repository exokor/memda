'use strict';

// packages/shared/platform/socket-peer.js — the per-platform entry checks. The full linux and darwin
// attribution cases (fake /proc, fake lsof/ps) live in the shared package's own socket-peer test;
// this file pins the platform branch every caller reaches first. No host state is read: the linux
// case stops at the fail-closed marker check before any /proc read.

const assert = require('node:assert/strict');
const { test } = require('node:test');

const { socketPeerChain } = require('../../packages/shared/platform/socket-peer.js');

test('socketPeerChain on win32 reports unsupported_platform without reading anything', async () => {
  const touched = [];
  const result = await socketPeerChain({
    clientPort: 49152,
    serverPort: 40100,
    platform: 'win32',
    markers: [],
    run: async () => { touched.push('run'); return { stdout: '' }; },
  });
  assert.deepEqual(result, { ok: false, reason: 'unsupported_platform' });
  assert.deepEqual(touched, []);
});

test('socketPeerChain on linux fails closed when the marker table is missing', async () => {
  const touched = [];
  const fsStub = {
    readFileSync() { touched.push('readFileSync'); return ''; },
    readdirSync() { touched.push('readdirSync'); return []; },
    readlinkSync() { touched.push('readlinkSync'); return ''; },
  };
  const result = await socketPeerChain({ clientPort: 49152, serverPort: 40100, platform: 'linux', fs: fsStub });
  assert.deepEqual(result, { ok: false, reason: 'lookup_failed' });
  assert.deepEqual(touched, []);
});

test('socketPeerChain on linux with no matching socket row reports socket_not_found', async () => {
  const fsStub = {
    readFileSync(file) {
      if (String(file).endsWith('/net/tcp') || String(file).endsWith('/net/tcp6')) {
        return '  sl  local_address rem_address   st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode\n';
      }
      throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
    },
    readdirSync() { return []; },
    readlinkSync() { throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' }); },
  };
  const result = await socketPeerChain({
    clientPort: 49152, serverPort: 40100, platform: 'linux', fs: fsStub, procRoot: '/proc', markers: [],
  });
  assert.deepEqual(result, { ok: false, reason: 'socket_not_found' });
});
