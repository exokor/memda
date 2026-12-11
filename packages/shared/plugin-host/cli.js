#!/usr/bin/env node
'use strict';

// Tiny CLI over the plugin host for shell callers (tools/dev.sh) and humans.
//
//   node packages/shared/plugin-host/cli.js status [--expect id,id] [--json]
//   node packages/shared/plugin-host/cli.js config-path        # the one config file the host reads
//   node packages/shared/plugin-host/cli.js dev-allowlist       # comma list of plugin dev-egress hosts
//
// `status` prints the JSON `loadPlugins()` returns and exits 0. With `--expect a,b` it exits 3 when
// any named plugin is not active, listing the missing ones on stderr, so a caller can wait for a
// restart to bring a plugin up. `--json` is accepted as the explicit spelling of the default output.
// `dev-allowlist` always exits 0 (an empty line when no plugins are configured) so a broken plugin can
// never block a dev launch; failures go to stderr.

const host = require('./index');

function parseStatusArgs(argv) {
  let expect = null;
  let json = false;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--json') json = true;
    else if (arg === '--expect') expect = splitIds(argv[i + 1]);
    else if (arg.startsWith('--expect=')) expect = splitIds(arg.slice('--expect='.length));
  }
  return { expect, json };
}

function splitIds(value) {
  return String(value || '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
}

function main(argv) {
  const command = argv[0] || 'status';
  const quietLogger = { log() {}, warn: (...a) => console.error(...a), error: (...a) => console.error(...a) };

  if (command === 'config-path') {
    // The one file the host reads for its plugin list; no loading, no side effects.
    process.stdout.write(`${host.defaultConfigPath()}\n`);
    return 0;
  }

  const status = host.loadPlugins({ host: 'cli', logger: quietLogger });
  if (command === 'dev-allowlist') {
    process.stdout.write(`${host.listDevAllowlist().join(',')}\n`);
    return 0;
  }
  if (command === 'status') {
    const { expect } = parseStatusArgs(argv.slice(1));
    if (expect && expect.length) {
      const active = new Set(status.plugins.filter((p) => p.status === 'active').map((p) => p.id));
      const missing = expect.filter((id) => !active.has(id));
      if (missing.length) {
        process.stdout.write(`${JSON.stringify(status, null, 2)}\n`);
        process.stderr.write(`expected plugin(s) not active: ${missing.join(', ')}\n`);
        return 3;
      }
    }
    process.stdout.write(`${JSON.stringify(status, null, 2)}\n`);
    return 0;
  }
  console.error(`usage: cli.js [status [--expect id,id] [--json]|config-path|dev-allowlist]`);
  return 2;
}

if (require.main === module) process.exitCode = main(process.argv.slice(2));

module.exports = { main };
