#!/usr/bin/env node
'use strict';

// Report-only sweep over the env-flags registry (lib/env-flags.js). Prints
// registered flags past their `expires` date and registered-but-never-set
// flags. Always exits 0 — this is an inventory tool, not a gate.
//
// Usage: node tools/flag-sweep.js --report [--env-flags <path-to-lib/env-flags.js>]
//
// The registry is only populated by modules that have actually been
// require()'d, so this script requires the project's own entry points
// (server.js / db.js for packages/ctm; index.js-equivalent for
// memda) via --require before reporting, OR simply requires the given
// lib/env-flags.js path directly for a snapshot of whatever has already
// been registered by the caller's own require chain.

const path = require('node:path');

function option(args, name) {
  const index = args.indexOf(name);
  return index >= 0 ? args[index + 1] : null;
}

function main() {
  const args = process.argv.slice(2);
  const envFlagsPath = option(args, '--env-flags') || path.resolve(process.cwd(), 'lib/env-flags.js');
  const requires = args.filter((_, i) => args[i - 1] === '--require');

  for (const req of requires) {
    try {
      require(path.resolve(process.cwd(), req));
    } catch (error) {
      process.stdout.write(`[flag-sweep] warning: could not require ${req}: ${error.message}\n`);
    }
  }

  let envFlags;
  try {
    envFlags = require(envFlagsPath);
  } catch (error) {
    process.stdout.write(`[flag-sweep] could not load env-flags module at ${envFlagsPath}: ${error.message}\n`);
    return;
  }

  const flags = typeof envFlags.listFlags === 'function' ? envFlags.listFlags() : [];
  process.stdout.write(`[flag-sweep] ${flags.length} registered flag(s)\n`);

  const now = new Date();
  const expired = flags.filter(f => f.expires && new Date(f.expires) < now);
  const neverSet = flags.filter(f => !f.isSet);

  process.stdout.write('  expired:\n');
  for (const f of expired) {
    process.stdout.write(`    ${f.name} (expired ${f.expires}, owner=${f.owner || '?'}) — ${f.desc || ''}\n`);
  }
  if (!expired.length) process.stdout.write('    (none)\n');

  process.stdout.write('  registered but never set:\n');
  for (const f of neverSet) {
    process.stdout.write(`    ${f.name} (default=${JSON.stringify(f.default)}, owner=${f.owner || '?'}) — ${f.desc || ''}\n`);
  }
  if (!neverSet.length) process.stdout.write('    (none)\n');
}

main();
process.exitCode = 0;
