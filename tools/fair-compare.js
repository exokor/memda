#!/usr/bin/env node
'use strict';

// Fair-compare harness dispatcher: `fair-compare <cmd> [flags]`.
//
// A dispatcher ONLY — it resolves `packages/ctm/bin/lib/fair-compare/cmd-<cmd>.js`, calls its
// `run(argv, io)`, prints the returned JSON on stdout and exits with the returned exitCode.

// Static command table: one literal require per `cmd-*.js`, so the dispatcher keeps a single
// statically analyzable entry point (dynamic-require-lint). Adding a command means adding a row.
const COMMANDS = {
  cleanup: () => require('../packages/ctm/bin/lib/fair-compare/cmd-cleanup.js'),
  dryrun: () => require('../packages/ctm/bin/lib/fair-compare/cmd-dryrun.js'),
  freeze: () => require('../packages/ctm/bin/lib/fair-compare/cmd-freeze.js'),
  grade: () => require('../packages/ctm/bin/lib/fair-compare/cmd-grade.js'),
  prepare: () => require('../packages/ctm/bin/lib/fair-compare/cmd-prepare.js'),
  probe: () => require('../packages/ctm/bin/lib/fair-compare/cmd-probe.js'),
  recost: () => require('../packages/ctm/bin/lib/fair-compare/cmd-recost.js'),
  report: () => require('../packages/ctm/bin/lib/fair-compare/cmd-report.js'),
  'run-em': () => require('../packages/ctm/bin/lib/fair-compare/cmd-run-em.js'),
  run: () => require('../packages/ctm/bin/lib/fair-compare/cmd-run.js'),
};

function listCommands() {
  return Object.keys(COMMANDS).sort();
}

function emit(json) {
  process.stdout.write(`${JSON.stringify(json)}\n`);
}

async function main(argv) {
  const cmd = argv[0];
  const rest = argv.slice(1);
  const commands = listCommands();

  if (!cmd || cmd === '--help' || cmd === '-h') {
    emit({ ok: false, error: 'unknown_command', commands });
    return 2;
  }

  const load = COMMANDS[cmd];
  if (!load || !commands.includes(cmd)) {
    emit({ ok: false, error: 'unknown_command', commands });
    return 2;
  }

  const mod = load();
  if (!mod || typeof mod.run !== 'function') {
    emit({ ok: false, error: `command_not_runnable: ${cmd}` });
    return 1;
  }

  const io = { stdout: process.stdout, stderr: process.stderr };
  const result = await mod.run(rest, io);
  emit(result.json);
  return Number.isInteger(result.exitCode) ? result.exitCode : 0;
}

main(process.argv.slice(2))
  .then((code) => {
    process.exitCode = code;
  })
  .catch((err) => {
    emit({ ok: false, error: (err && err.message) || String(err) });
    process.exitCode = 1;
  });
