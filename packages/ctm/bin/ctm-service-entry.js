#!/usr/bin/env node
'use strict';

require('@memda/shared/network/external-network-guard').armExternalNetworkGuardFromEnv();

const fs = require('node:fs');
// The repo root comes from the marker walk, never a `..` depth count.
const { resolveRepoRoot } = require('@memda/shared/repo-root');
const {
  buildConversationStorageServiceLog,
  runConversationStorageServiceEntry,
} = require('./conversation-storage-service-entry-lib');

function loadDotEnv() {
  if (process.env.CTM_SKIP_DOTENV === '1') return;
  // Resolve the SAME canonical owner as server.js's own dotenv loader instead of reading
  // the raw install-root path. This runs before runConversationStorageServiceEntry() below, so a
  // managed .env that is dangling/looped/divergent refuses here — before the conversation store
  // migration can touch any database — and the typed refusal cannot be swallowed by the read
  // fallback underneath (the resolver call sits outside this try/catch). CTM_SKIP_DOTENV still
  // returns above, so a skip process reads no repo file at all.
  const { resolveEnvFilePath } = require('../lib/env-file-path');
  const envPath = resolveEnvFilePath({
    repoRoot: resolveRepoRoot(__dirname),
    dataDir: require('../lib/data-dir').getDataDir(),
  });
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

let migrationPassed = false;
try {
  loadDotEnv();
  // Create the product home (`<HOME>/.memda`) 0700 as the first statement that can touch it, so its
  // mode never depends on which module happens to create it first. See packages/shared/product-home-dir.js.
  require('@memda/shared/product-home-dir').ensureProductHomeDir({});
  // Pin SQLite's temp-file directory inside the data home BEFORE the conversation-store migration --
  // and the server it starts -- opens its first database, and before either spawns a child (a child
  // inherits the variable). The data home is the one lib/data-dir.js already resolves, the same
  // directory CTM's databases live in. See packages/shared/sqlite-tmpdir.js for why this exists.
  require('@memda/shared/sqlite-tmpdir').pinSqliteTempDir({
    dataDir: require('../lib/data-dir').getDataDir(),
  });
  // A crash that bypasses CTM's own uncaughtException handler still leaves its full stack behind
  // (e.g. a stackless "Maximum call stack size exceeded" exit). Never throws.
  {
    const crashReport = require('../lib/fatal-crash-report');
    crashReport.armFatalCrashReport({ dir: crashReport.defaultReportDir(require('../lib/data-dir').getDataDir()) });
  }
  const result = runConversationStorageServiceEntry({
    startServer() {
      migrationPassed = true;
      require('../server');
    },
  });
  process.stdout.write(`[conversation-storage-migration] ${JSON.stringify(
    buildConversationStorageServiceLog(result),
  )}\n`);
} catch (error) {
  const scope = migrationPassed ? 'ctm-startup' : 'conversation-storage-migration';
  const code = String(error?.code || (migrationPassed ? 'ctm_startup_failed' : 'conversation_migration_failed'));
  const message = String(error?.message || '').split('\n', 1)[0].slice(0, 500);
  const shadow = error?.shadow ? ` shadow=${JSON.stringify(error.shadow)}` : '';
  process.stderr.write(`[${scope}] ${code}${message ? `: ${message}` : ''}${shadow}\n`);
  process.exitCode = migrationPassed ? 1 : 78;
}
