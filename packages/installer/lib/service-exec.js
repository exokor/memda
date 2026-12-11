'use strict';

// The ONE place that
// decides whether a `systemctl`/`launchctl` command may reach the real service manager, plus the exec
// builders both callers share.
//
// Incident this file exists for: a unit test called `runMigrate({ verb: 'apply', homedir: <tmp> })`
// with no `exec` and no `sandbox`. The migrator's own default was `realExec`, so the quiesce step ran
// `systemctl --user stop ctm.service` and stopped a live production unit. Two rules, one
// module:
//
//   A service file reaches the real manager ONLY for the machine's own HOME and outside
//        `--sandbox`; otherwise it is refused unless CUTOVER_FAKE_SERVICE_BIN names a directory of
//        fakes, which are then invoked by absolute path.
//   A TRIPWIRE: inside a test process (`NODE_TEST_CONTEXT` set) the real manager is reachable for
//        the read-only verbs and nothing else, even when `realHome` is true -- so a future test that
//        wires the real exec gets an InstallError instead of a stopped host.
//
// `realMigrateExec` is the composition root's builder (the CLI's): the only caller that ever gets a
// real spawn. The migrator's own default is its local `recordingExec` (index.js), and lib/service.js
// is untouched: neither needs a require from here.

const nodeFs = require('node:fs');
const nodePath = require('node:path');
const nodeOs = require('node:os');
const nodeChild = require('node:child_process');
const { InstallError } = require('./layout');

// The basenames the guarded exec claims. A command whose basename is not in here is an ordinary
// program and runs through `run` unguarded.
const SERVICE_FILES = new Set(['systemctl', 'launchctl', 'systemd-run', 'schtasks']);
// The verbs that only READ the manager's state. Any other first non-`-` argument (`stop`, `start`,
// `restart`, `disable`, `enable`, `daemon-reload`, `bootout`, `bootstrap`, `/Create`, `/Run`,
// `/Delete`, ...) changes the machine, which is exactly what a test process must never do.
// `schtasks` spells its switches with a leading `/`, and `/Query` is its one read-only verb.
const READ_ONLY_VERBS = new Set(['is-active', 'is-enabled', 'show', 'status', 'list-units', 'print', 'list', 'is-system-running', '/Query']);

function realRun(file, args = [], opts = {}) {
  const r = nodeChild.spawnSync(file, args, { encoding: 'utf8', timeout: 30_000, ...opts });
  return { status: r.error ? 127 : r.status, stdout: r.stdout || '', stderr: r.stderr || '' };
}

// The plain spawnSync exec (the behaviour the migrator's own default had before): every
// non-service file the real exec is handed goes through here, unchanged.
function realExec(file, args = [], opts = {}) {
  const r = nodeChild.spawnSync(file, args, { encoding: 'utf8', timeout: 30_000, ...opts });
  return { status: r.error ? 127 : r.status, stdout: r.stdout || '', stderr: r.stderr || '' };
}

/**
 * Build the exec a service command goes through. `systemctl`/`launchctl` reach the real service
 * manager ONLY when the operator passed `--real-home` (or an equivalent, e.g. an injected HOME that
 * IS the machine's). Inside a sandbox they are refused unless CUTOVER_FAKE_SERVICE_BIN names a
 * directory holding a fake of the same basename, invoked by absolute path. Every other file runs
 * through the injected `run`.
 *
 * When this process is a test process (`env.NODE_TEST_CONTEXT`), a service file is refused
 * outright for every verb outside READ_ONLY_VERBS -- even with `realHome` true. The fix for a test that
 * needs a real user unit is CUTOVER_FAKE_SERVICE_BIN, never the real bus.
 */
function makeServiceExec({ env = process.env, realHome = false, run = realRun, fs = nodeFs } = {}) {
  const fakeBin = env && env.CUTOVER_FAKE_SERVICE_BIN;
  const testProcess = Boolean(env && env.NODE_TEST_CONTEXT);
  return (file, args = []) => {
    const base = nodePath.basename(file);
    if (!SERVICE_FILES.has(base)) return run(file, args);
    if (!realHome && !fakeBin) {
      throw new InstallError(`refusing to run ${base}: sandbox has no fake service manager; set CUTOVER_FAKE_SERVICE_BIN=<dir>`);
    }
    if (testProcess && !fakeBin) {
      // The verb is the first argument that is not a switch (`--user`, `-q`, ...).
      const verb = args.find((arg) => !String(arg).startsWith('-'));
      if (!READ_ONLY_VERBS.has(verb)) {
        throw new InstallError(`refusing to run ${base} ${verb} inside a test process; set CUTOVER_FAKE_SERVICE_BIN=<dir>`);
      }
    }
    if (realHome) return run(file, args);
    const fake = nodePath.join(fakeBin, base);
    if (!fs.existsSync(fake)) throw new InstallError(`CUTOVER_FAKE_SERVICE_BIN=${fakeBin} has no ${base}`);
    return run(fake, args);
  };
}

/**
 * The real exec the CLI hands the migrator (`runMigrate({ ..., exec })`). `realHome` is true only
 * when the run is not `--sandbox` AND the HOME it is allowed to change is this machine's own HOME --
 * an injected HOME means the run does not own the service, so `systemctl`/`launchctl` are refused
 * there. Every other file keeps the plain spawnSync behaviour (`realExec`).
 */
function realMigrateExec({ homedir, sandbox = false, env = process.env } = {}) {
  const home = nodePath.resolve(homedir ? String(homedir) : nodeOs.homedir());
  const realHome = sandbox !== true && home === nodePath.resolve(nodeOs.homedir());
  return makeServiceExec({ env, realHome, run: realExec });
}

module.exports = { makeServiceExec, realMigrateExec, SERVICE_FILES, READ_ONLY_VERBS, realRun, realExec };
