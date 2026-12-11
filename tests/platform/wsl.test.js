'use strict';

// Seam test for packages/shared/platform/wsl.js. The /proc bytes are injected, so
// no real file is read and the same assertions hold on any host.

const test = require('node:test');
const assert = require('node:assert/strict');
const { isWsl, wslDefaultGateway } = require('../../packages/shared/platform/wsl.js');

const WSL_VERSION = 'Linux version 5.15.90.1-microsoft-standard-WSL2 (gcc)';
const ROUTE = 'Iface\tDestination\tGateway\tFlags\tRefCnt\tUse\tMetric\tMask\n'
  + 'eth0\t00000000\t0120A8C0\t0003\t0\t0\t0\t00000000\n';

function fakeFs(files) {
  return {
    readFileSync(file) {
      if (!(file in files)) {
        const error = new Error(`ENOENT ${file}`);
        error.code = 'ENOENT';
        throw error;
      }
      return files[file];
    },
  };
}

test('isWsl: the microsoft kernel banner marks WSL; a stock kernel or no /proc does not', () => {
  assert.equal(isWsl(fakeFs({ '/proc/version': WSL_VERSION })), true);
  assert.equal(isWsl(fakeFs({ '/proc/version': 'Linux version 6.1.0-generic (gcc)' })), false);
  assert.equal(isWsl(fakeFs({})), false, 'an unreadable /proc/version is not WSL and never throws');
});

test('wslDefaultGateway: parses the little-endian default-route gateway (callers gate on isWsl)', () => {
  assert.equal(wslDefaultGateway(fakeFs({ '/proc/net/route': ROUTE })), '192.168.32.1');
  assert.equal(wslDefaultGateway(fakeFs({ '/proc/net/route': ROUTE.split('\n')[0] + '\n' })), null, 'no default route -> null');
  assert.equal(wslDefaultGateway(fakeFs({})), null, 'no route file -> null, never throws');
});
