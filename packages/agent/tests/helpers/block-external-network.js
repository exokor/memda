'use strict';

// Test guard: no request may leave the process. Replaces globalThis.fetch and
// http/https request+get with a function that throws `unexpected network call
// to <host>` for every non-loopback host (127.0.0.0/8, ::1, localhost stay
// allowed) and records the attempt. A test that needs a probe answer installs
// its own globalThis.fetch and restores it to THIS guard afterwards.
//
//   const guard = blockExternalNetwork();   // in before()
//   guard.attempts                          // [{ via, host }] blocked so far
//   guard.restore();                        // in after()

const http = require('node:http');
const https = require('node:https');

function hostOf(target) {
  if (target && typeof target === 'object' && !(target instanceof URL) && typeof target.url !== 'string' && typeof target.href !== 'string') {
    return String(target.hostname || target.host || 'localhost').replace(/:\d+$/, '');
  }
  const raw = target && typeof target === 'object' ? (target.url || target.href) : target;
  try { return new URL(String(raw)).hostname; } catch { return String(raw); } /* expected: an unparseable target is reported verbatim */
}

function isLoopback(host) {
  return host === 'localhost' || host === '::1' || host === '[::1]' || host.startsWith('127.');
}

function blockExternalNetwork() {
  const attempts = [];
  const restores = [];
  const check = (via, target) => {
    const host = hostOf(target);
    if (isLoopback(host)) return;
    attempts.push({ via, host });
    throw new Error(`unexpected network call to ${host}`);
  };

  const realFetch = globalThis.fetch;
  globalThis.fetch = async (target) => { check('fetch', target); return realFetch(target); };
  restores.push(() => { globalThis.fetch = realFetch; });
  for (const [name, mod] of [['http', http], ['https', https]]) {
    for (const method of ['request', 'get']) {
      const real = mod[method];
      mod[method] = function guarded(...args) {
        check(`${name}.${method}`, args[0]);
        return real.apply(this, args);
      };
      restores.push(() => { mod[method] = real; });
    }
  }
  return {
    attempts,
    restore() { while (restores.length) restores.pop()(); },
  };
}

module.exports = { blockExternalNetwork };
