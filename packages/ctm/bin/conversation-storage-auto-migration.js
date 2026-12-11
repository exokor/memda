#!/usr/bin/env node
'use strict';

const fs = require('node:fs');
const path = require('node:path');
// The repo root comes from the marker walk, never a `..` depth count.
const { resolveRepoRoot } = require('@memda/shared/repo-root');
const { runAutomaticConversationMigration } = require('./conversation-storage-auto-migration-lib');
const {
  migrationSkipResult,
  resolveAutomaticConversationMigrationOptions,
} = require('./conversation-storage-service-entry-lib');

function loadDotEnv() {
  if (process.env.CTM_SKIP_DOTENV === '1') return;
  const envPath = path.join(resolveRepoRoot(__dirname), '.env');
  let source = '';
  try { source = fs.readFileSync(envPath, 'utf8'); } catch { return; }
  for (const line of source.split('\n')) {
    const match = line.match(/^\s*([^#=]+?)\s*=\s*(.*?)\s*$/);
    if (!match || process.env[match[1]]) continue;
    let value = match[2];
    if (value.length >= 2 && ((value.startsWith('"') && value.endsWith('"'))
      || (value.startsWith("'") && value.endsWith("'")))) value = value.slice(1, -1);
    process.env[match[1]] = value;
  }
}

function main() {
  loadDotEnv();
  const skipped = migrationSkipResult(process.env);
  if (skipped) {
    process.stdout.write(`${JSON.stringify(skipped)}\n`);
    return;
  }
  const result = runAutomaticConversationMigration(
    resolveAutomaticConversationMigrationOptions(process.env),
  );
  process.stdout.write(`${JSON.stringify(result)}\n`);
}

try { main(); }
catch (error) {
  process.stderr.write(`[conversation-storage-migration] ${String(error?.code || 'conversation_migration_failed')}\n`);
  process.exitCode = 1;
}
