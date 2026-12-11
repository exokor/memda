'use strict';

// This module is passed explicitly with Node's `--require` only to the browser-release CLI
// child.  It deliberately does not rely on NODE_OPTIONS, which would also reach unrelated
// operator roles and worker threads.
const path = require('node:path');
const { isMainThread } = require('node:worker_threads');
const { ensureRunWatchdog } = require('./run-watchdog');
const { resolveRenderGlobalTimeout } = require('../render-suite-budget');

function isReleaseCliProcess() {
  if (!isMainThread) return false;
  const cli = process.env.CTM_BROWSER_RELEASE_CLI;
  const invoked = process.argv[1];
  return typeof cli === 'string' && cli.length > 0 && typeof invoked === 'string'
    && path.resolve(invoked) === path.resolve(cli);
}

if (isReleaseCliProcess()) {
  const watchdog = ensureRunWatchdog(resolveRenderGlobalTimeout());
  if (!watchdog) throw new Error('[release-run-preload] failed to arm rendering run watchdog');
}

module.exports = { isReleaseCliProcess, resolveRenderGlobalTimeoutMs: (env) => resolveRenderGlobalTimeout({ env }) };
