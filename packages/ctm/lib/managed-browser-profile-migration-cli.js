'use strict';

const path = require('node:path');

function parseArgs(argv) {
  let command = 'migrate';
  let chosen = false;
  let dataDir = '';
  let json = false;
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (['--status', '--dry-run', '--retry'].includes(arg)) {
      if (chosen) throw new Error('choose exactly one of --status, --dry-run, or --retry');
      chosen = true;
      command = arg.slice(2);
    } else if (arg === '--data-dir') {
      dataDir = String(argv[++index] || '');
      if (!dataDir) throw new Error('--data-dir requires a path');
    } else if (arg === '--json') json = true;
    else if (arg === '--help' || arg === '-h') command = 'help';
    else throw new Error(`unknown option: ${arg}`);
  }
  return { command, dataDir, json };
}

function usage() {
  return [
    'Usage: migrate-managed-browser-profiles-v2 [--status|--dry-run|--retry] [--data-dir PATH] [--json]',
    '',
    'Profiles migrate independently in the background. The old managed CTM profile is retained for rollback.',
    'This command never reads or copies a normal Chrome profile.',
  ].join('\n');
}

function createMigration(dataDir) {
  const { BrowserSessionRegistry } = require('./browser-session-registry');
  const { ManagedBrowserProfileMigration } = require('./managed-browser-profile-migration');
  const { runtimeGoalInputKeyringFromEnv } = require('./runtime-goal-input-keyring');
  const resolvedDataDir = path.resolve(dataDir || path.dirname(require('../db').getDbPath()));
  const registry = new BrowserSessionRegistry({
    filePath: path.join(resolvedDataDir, 'managed-browser', 'registry.v1.json'),
    dataDir: resolvedDataDir,
    keyring: runtimeGoalInputKeyringFromEnv(process.env),
  });
  return new ManagedBrowserProfileMigration({ dataDir: resolvedDataDir, registry });
}

function render(result) {
  const counts = {};
  for (const profile of result.profiles || []) counts[profile.status] = (counts[profile.status] || 0) + 1;
  const detail = Object.entries(counts).sort(([left], [right]) => left.localeCompare(right))
    .map(([status, count]) => `${status}=${count}`).join(' ');
  return `Managed browser profile format v${result.version}: ${detail || 'no profiles'}\n`;
}

async function runCli(argv, { migration = null, stdout = process.stdout } = {}) {
  const args = parseArgs(argv);
  if (args.command === 'help') { stdout.write(`${usage()}\n`); return { help: true }; }
  const runner = migration || createMigration(args.dataDir);
  let result;
  if (args.command === 'status') result = await runner.status();
  else result = await runner.run({ dryRun: args.command === 'dry-run', retry: args.command === 'retry' });
  stdout.write(args.json ? `${JSON.stringify(result)}\n` : render(result));
  return result;
}

module.exports = { parseArgs, runCli, createMigration, usage };
