'use strict';

// Timestamps daemon console output. Before this, `[memda] ...`
// console lines had no timestamp or pid, so a post-mortem correlating them
// against the (now instance-scoped) crash log or lifecycle journal had to
// guess at ordering. Installed ONLY for the memda-daemon role (see agent.js
// boot) — CTM-embedded Memda, tests, and one-shot CLI runs stay clean.

const METHODS = ['log', 'warn', 'error'];
const INSTALLED_KEY = Symbol.for('memda.console-timestamp.installed');

function timestampsEnabled(env = process.env) {
  return env.MEMDA_LOG_TIMESTAMPS !== '0';
}

// Idempotent: a second call (or a second require of this module — Symbol.for
// uses the global symbol registry, so this is idempotent even across
// separate module instances) is a no-op. Preserves format-string args
// (console.log('%s died', name)) by prepending the prefix as a new first
// argument rather than concatenating into the format string.
function installConsoleTimestampPrefix({ target = console, env = process.env, pid = process.pid } = {}) {
  if (!timestampsEnabled(env)) return false;
  if (target[INSTALLED_KEY]) return false;

  const originals = {};
  for (const method of METHODS) {
    originals[method] = target[method].bind(target);
  }

  for (const method of METHODS) {
    target[method] = (...args) => {
      originals[method](`[${new Date().toISOString()}] [${pid}]`, ...args);
    };
  }

  Object.defineProperty(target, INSTALLED_KEY, { value: true, configurable: false, enumerable: false });
  return true;
}

module.exports = { installConsoleTimestampPrefix, timestampsEnabled, INSTALLED_KEY };
