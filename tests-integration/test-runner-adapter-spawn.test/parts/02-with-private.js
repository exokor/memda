'use strict';
const S = require('../state');
const path = require('node:path');




// tools/lint-parallel.js main() reads process.env directly (the frozen contract adds no env seam), so
// a private world is installed EXPLICITLY: CTM_TEST_BROKER_DIR keeps every context/registry write
// inside the fixture, and the ambient context/protocol/PARENT-registry variables are dropped so a
// real gate run's identity can never be joined by a fixture. console.log is captured for the
// caller's own PASS/FAIL report; every global is restored unconditionally.
async function withPrivateLintEnv({ tmpRoot, reservation }, body) {
  const saved = new Map();
  const set = (key, value) => {
    saved.set(key, process.env[key]);
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  };
  set(S.DESCRIPTOR_ENV, reservation);
  set('CTM_TEST_BROKER_DIR', path.join(tmpRoot, 'broker'));
  set(S.CONTEXT_ENV, undefined);
  set(S.PROTOCOL_ENV, undefined);
  set(S.PARENT_PROCESS_REGISTRY_ENV, undefined);
  const savedExitCode = process.exitCode;
  const savedLog = console.log;
  const lines = [];
  console.log = (...args) => { lines.push(args.join(' ')); };
  try {
    return await body(lines);
  } finally {
    console.log = savedLog;
    process.exitCode = savedExitCode;
    for (const [key, value] of saved) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}


// A tiny real workload script: it proves it ran (and reports the reservation it received) and then
// exits with the requested code. It also reports its OWN pid, which is what makes "this native child
// is really closed" an independent observation instead of an inference. `longLived` keeps running
// until the fixture's cooperative `releaseFile` appears (so a RED run can always drain it) or, if no
// release file is given, until the caller's OWN cancellation policy terminates it.
function lintScriptArgv(marker, exitCode, { longLived = false, releaseFile = null } = {}) {
  const report = `require('fs').writeFileSync(${JSON.stringify(marker)}, JSON.stringify({ pid: process.pid, reservation: process.env[${JSON.stringify(S.DESCRIPTOR_ENV)}] || null }));`;
  let body = `${report} process.exitCode = ${exitCode};`;
  if (longLived) {
    body = releaseFile
      // The report doubles as the caller's READY gate, so it is written from `onReady` -- i.e. only
      // once the fixture's buffered control channel really exists -- never merely before some watcher
      // was constructed. The release itself arrives over the owned pipe.
      ? `${S.WATCH_CONTROL_SOURCE} watchControl(${JSON.stringify(releaseFile)}, () => process.exit(${exitCode}), () => { ${report} });`
      // Keep-alive only (no synchronization at all): this fixture is terminated by the caller's own
      // cancellation policy, exactly as before.
      : `${report} setInterval(() => {}, 1000);`;
  }
  return [process.execPath, '-e', body];
}
exports.withPrivateLintEnv = withPrivateLintEnv;
exports.lintScriptArgv = lintScriptArgv;
