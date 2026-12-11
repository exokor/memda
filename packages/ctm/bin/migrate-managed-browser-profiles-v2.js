#!/usr/bin/env node
'use strict';

const { runCli, usage } = require('../lib/managed-browser-profile-migration-cli');

runCli(process.argv.slice(2)).catch((error) => {
  const code = String(error?.code || 'browser_profile_migration_failed').slice(0, 128);
  process.stderr.write(`[managed-browser-profile-migration] ${code}\n${usage()}\n`);
  process.exitCode = 1;
});
