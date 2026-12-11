'use strict';

// Host-identity access rule: ONLY the primary CTM instance may touch the
// developer's real machine identity (macOS keychain credentials, the login
// shell's env, tunnel CLIs such as devtunnel/tailscale/cloudflared, and the
// hosted relay). Any non-primary instance (node --test, hermetic test server,
// /ctm-dev dev instance) must behave as if the keychain has no entry, the shell
// env has no value, the tunnel CLIs are not installed and the relay is not
// contacted. Injected fakes (options.execFile / options.spawn / opts.fetch) are
// never affected: only the real-process / real-network defaults are gated.
//
// Do not require this module from ctm-boot-lifecycle or
// hermetic-agent-launch-guard (it depends on both).

const { EventEmitter } = require('events');
const { PassThrough } = require('stream');
const { isPrimaryInstance } = require('./ctm-boot-lifecycle');
const { isHermeticTestEnv } = require('./hermetic-agent-launch-guard');

function hostIdentityAccessAllowed({ env = process.env, configDir = null } = {}) {
  return isPrimaryInstance({ env, configDir }) && !isHermeticTestEnv(env);
}

function notInstalledError(file) {
  const err = new Error(`spawn ${file} ENOENT`);
  err.code = 'ENOENT';
  err.errno = -2;
  err.syscall = `spawn ${file}`;
  err.path = file;
  return err;
}

// Same shape Node gives for a missing binary: a child with no pid that emits
// an async 'error' (ENOENT). stdout/stderr are real, already-ended streams (like a
// piped-stdio child), so callers can attach 'data' listeners; no exit/close is emitted.
function missingBinaryChild(file) {
  const child = new EventEmitter();
  child.pid = undefined;
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();
  child.kill = () => false;
  child.unref = () => {};
  process.nextTick(() => {
    child.stdout.end();
    child.stderr.end();
    child.emit('error', notInstalledError(file));
  });
  return child;
}

module.exports = { hostIdentityAccessAllowed, notInstalledError, missingBinaryChild };
