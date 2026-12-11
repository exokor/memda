'use strict';

// Instrumentation only: a CTM test file can exit
// non-zero with signal null, NO TAP plan (`tapAttribution: "no-plan"`) and
// EMPTY stderr; stdout stopped right after the second `[db-startup-check]` line, and a rerun
// passed (as did repeated runs under load afterwards). The cause is unknown and is
// NOT fixed here -- the census refuted most candidate sites and concluded the
// `node --test` parent itself probably died with its async stderr already lost.
// This preload exists only so the NEXT occurrence names the process that exited,
// its code, and any uncaught exception, instead of leaving an anonymous silent
// non-zero exit. It OBSERVES only: `uncaughtExceptionMonitor` is the one
// uncaught-exception hook Node guarantees does not alter crash behaviour (unlike
// `uncaughtException`, this file installs no handler that could swallow the
// throw), and the `exit` listener never calls process.exit or mutates the code,
// so every exit code, signal and stack trace is exactly what it would have been
// without this file. The writes are deliberately SYNCHRONOUS (`fs.writeSync(2)`
// rather than `process.stderr.write`): stderr to a pipe/file is asynchronous on
// POSIX, and `process.exit` / a thrown-and-uncaught error can end the process
// before a pending async write is flushed -- which is precisely the silent
// no-plan case this tripwire is here to report. Role scoping is REQUIRED: test
// files spawn their own `node` grandchildren that inherit NODE_OPTIONS and often
// assert their stderr exactly, so the tripwire stays silent unless this process
// is a `node --test` parent (execArgv carries `--test`) or one of its
// NODE_TEST_CONTEXT=child-v8 file children whose argv[1] is a `*.test.js` file.
const fs = require('node:fs');
const { isMainThread } = require('node:worker_threads');
const role = process.execArgv.includes('--test') ? 'node-test-parent'
  : (process.env.NODE_TEST_CONTEXT && /\.test\.[cm]?js$/.test(process.argv[1] || '')) ? 'test-file' : '';
if (isMainThread && role) {
  const line = (text) => {
    try { fs.writeSync(2, `[exit-tripwire] ${text} pid=${process.pid} ppid=${process.ppid} role=${role}\n`); }
    catch { /* expected: stderr fd already closed at exit; nothing else can report it */ }
  };
  process.on('uncaughtExceptionMonitor', (error, origin) => line(`uncaught origin=${origin} ${String((error && error.stack) || error).split('\n').slice(0, 6).join(' | ')}`));
  process.on('exit', (code) => { if (code !== 0) line(`exit code=${code}`); });
}
