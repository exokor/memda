#!/usr/bin/env node
'use strict';

// The pairing CLI.
//
//   ctm-machine-pair offer [--port <n>] [--json]
//
// Mints a pairing offer on the LOCAL CTM (`POST /api/machine-pairing/offers`) and prints the code,
// the expiry and the whole `ctmpair1:` pairing string, so a terminal user can pair a machine without
// opening the Machines page.
//
// IT NEVER PRINTS A TOKEN. The offer response carries a CODE (a single-use, TTL-bounded, 20^8-space
// secret) and nothing else secret; the pool token only ever travels member -> box. The response body
// is re-projected field by field rather than echoed, so a future response field can never leak
// through this CLI by accident.
//
// AUTH. The route is admin + step-up remote (lib/auth-rules.js), and a LOOPBACK request is already
// admin-scoped with no step-up (`hasScope`/`authorize`: loopback satisfies every scope and
// `stepUp === 'remote'` is skipped for loopback), so no cookie, bearer or device token is needed —
// this is the same posture every other loopback drivetool has. `--port` (or `CTM_PORT`, default
// 3456) is the only knob; the request always goes to 127.0.0.1 so it can never mint an offer on a
// remote machine.
//
// argv parsing only, no prompts: this is meant to be scriptable.
//
// `offer` is now an ALIAS of
// `ctm-pool invite`. The FILE stays — runbooks, muscle memory and this doc reference it — but the
// implementation (argv parsing, the loopback dial, the field-by-field projection, the exit codes)
// lives in bin/ctm-pool.js, so the two entry points cannot drift apart. Everything above still
// describes what `ctm-machine-pair offer` does; it is simply executed one level down.

const ctmPool = require('./ctm-pool');

function parseArgs(argv) {
  return ctmPool.parseArgs(['invite', ...(Array.isArray(argv) ? argv : [])]);
}

function usage(out) {
  out.write('usage: ctm-machine-pair offer [--port <n>] [--json]\n');
  out.write('\n');
  out.write('  offer      mint a pairing code on the local CTM and print it (alias of `ctm-pool invite`)\n');
  out.write('\n');
  out.write('  --port <n> CTM port (default: CTM_PORT, else 3456)\n');
  out.write('  --json     print the offer as JSON instead of a human report\n');
}

/**
 * Kept as the file's own name for the dial (its only caller is main below, but the export is part
 * of what this file has always offered). `127.0.0.1` is hard-coded on purpose — a pairing offer must
 * never be mintable on a machine other than the one this process is on — and it is now the SAME
 * dialer `ctm-pool` uses.
 */
function postLoopback(port, pathname, body) {
  return ctmPool.requestLoopback(port, 'POST', pathname, body);
}

async function main(argv, io, deps) {
  const args = Array.isArray(argv) ? argv.slice() : [];
  const command = args[0] || '';
  if (command === '--help' || command === '-h') {
    usage(io.out);
    return 0;
  }
  if (!command) {
    usage(io.err);
    return 2;
  }
  if (command !== 'offer') {
    io.err.write(`ctm-machine-pair: unknown command '${command}' — this file is the pairing alias; use \`ctm-pool ${command}\` for the full CLI\n`);
    usage(io.err);
    return 2;
  }
  args[0] = 'invite';
  return ctmPool.main(args, io, deps);
}

if (require.main === module) {
  main(process.argv.slice(2), { out: process.stdout, err: process.stderr })
    .then((code) => { process.exitCode = code; })
    .catch((error) => {
      process.stderr.write(`ctm-machine-pair: ${error && error.stack ? error.stack : error}\n`);
      process.exitCode = 1;
    });
}

module.exports = { parseArgs, postLoopback, main, usage };
