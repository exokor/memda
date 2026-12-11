#!/usr/bin/env node
'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

const testEnv = require('./lib-test-env');

const NETWORK_CLASSES = Object.freeze([
  'local-only',
  'allowlist',
  'package-network',
  'platform-service',
]);
const SIMPLE_RESOURCE_CLASSES = new Set([
  'pure',
  'filesystem',
  'local-server',
  'fixed-port',
  'browser',
  'package-network',
  'platform-service',
]);
// MEMDA_CORE_DIR names a core CODE checkout, never state: a destination that
// resolves core components from its pinned core checkout needs it on every explicit-file run.
const SAFE_BASE_ENV_KEYS = new Set([
  'PATH', 'LANG', 'LC_ALL', 'LC_CTYPE', 'TZ', 'TERM', 'COLORTERM',
  'TMPDIR', 'TMP', 'TEMP', 'CI', 'NO_COLOR', 'FORCE_COLOR', 'NODE_PATH',
  'MEMDA_CORE_DIR',
]);

function isResourceClass(value) {
  return SIMPLE_RESOURCE_CLASSES.has(value)
    || /^sqlite-writer:[A-Za-z0-9._/-]+$/.test(String(value || ''));
}

function normalizeResourceClasses(resources = ['pure']) {
  const normalized = [...new Set((resources.length ? resources : ['pure']).map(String))];
  for (const resource of normalized) {
    if (!isResourceClass(resource)) throw new Error(`unknown test resource class: ${resource}`);
  }
  if (normalized.includes('pure') && normalized.length > 1) {
    throw new Error('test resource class pure cannot be combined with stateful resources');
  }
  return normalized;
}

function explicitBaseEnv(baseEnv = process.env, { runLiveE2e = false } = {}) {
  const env = {};
  for (const [key, value] of Object.entries(baseEnv || {})) {
    if (value === undefined) continue;
    const liveCredential = runLiveE2e && (
      testEnv.PROVIDER_ENV_KEYS.includes(key)
      || key.endsWith('_BASE_URL')
      || key.startsWith('ANTHROPIC_CUSTOM_HEADERS')
    );
    if (SAFE_BASE_ENV_KEYS.has(key) || /^(?:CTM|MEMDA)_TEST_/.test(key) || liveCredential) {
      env[key] = String(value);
    }
  }
  return env;
}

function safeFixtureId(project, file, attempt) {
  const digest = crypto.createHash('sha256')
    .update(`${project}\0${file}\0${attempt}`)
    .digest('hex')
    .slice(0, 16);
  return `fixture-${project}-${digest}-a${attempt}`;
}

function createTestFixture({
  project,
  runRoot,
  file,
  attempt = 1,
  baseEnv = process.env,
  runLiveE2e = false,
  networkClass = 'local-only',
  networkAllowlist = [],
  resourceClasses = ['pure'],
  reservedPorts = [],
  runId,
} = {}) {
  if (project !== 'ctm' && project !== 'memda' && project !== 'root') throw new Error(`test fixture project must be ctm, memda, or root, got ${project}`);
  if (!runRoot) throw new Error('test fixture runRoot is required');
  if (!file) throw new Error('test fixture file is required');
  if (!NETWORK_CLASSES.includes(networkClass)) throw new Error(`unknown test network class: ${networkClass}`);
  const resources = normalizeResourceClasses(resourceClasses);
  let allowedHosts = Array.isArray(networkAllowlist)
    ? networkAllowlist.map(String)
    : String(networkAllowlist || '').split(',');
  allowedHosts = [...new Set(allowedHosts.map((host) => host.trim()).filter(Boolean))];
  if (networkClass === 'package-network' && !allowedHosts.length) allowedHosts = ['registry.npmjs.org'];
  if ((networkClass === 'allowlist' || networkClass === 'platform-service') && !allowedHosts.length) {
    throw new Error(`test network class ${networkClass} requires an explicit host allowlist`);
  }
  const ports = [...new Set(reservedPorts.map(Number))];
  if (ports.some((port) => !Number.isSafeInteger(port) || port < 1 || port > 65535)) {
    throw new Error('reserved ports must be integers in [1, 65535]');
  }

  const id = safeFixtureId(project, file, attempt);
  const root = path.join(path.resolve(runRoot), id);
  if (fs.existsSync(root)) throw new Error(`test fixture already exists: ${root}`);
  const paths = {
    home: path.join(root, 'home'),
    ctmDataDir: path.join(root, 'ctm-data'),
    memdaDataDir: path.join(root, 'memda-data'),
    resultsDir: path.join(root, 'results'),
    timingsDir: path.join(root, 'timings'),
    ledgersDir: path.join(root, 'ledgers'),
    gitConfig: path.join(root, 'gitconfig'),
    resultFile: path.join(root, 'results', 'result.json'),
    timingFile: path.join(root, 'timings', 'timing.json'),
    // File-event diet: no heartbeat FILE any more -- the
    // launcher's 5s tick only updates in-memory state now (see
    // tools/test-process-launcher.js's heartbeatTimer). Nothing else references
    // this path (grepped both projects' tests before removing it).
    flakyLedger: path.join(root, 'ledgers', 'flaky-ledger.jsonl'),
    quarantineStreaks: path.join(root, 'ledgers', 'quarantine-streaks.json'),
    restartLedger: path.join(root, 'ledgers', 'restart-ledger.jsonl'),
    parkJournal: path.join(root, 'ledgers', 'park-journal.jsonl'),
  };
  fs.mkdirSync(root, { recursive: true });
  for (const key of ['home', 'ctmDataDir', 'memdaDataDir', 'resultsDir', 'timingsDir', 'ledgersDir']) {
    fs.mkdirSync(paths[key], { recursive: true });
  }
  fs.writeFileSync(paths.gitConfig, '[user]\n\tname = Test Fixture\n\temail = test-fixture@invalid\n');

  const env = testEnv.buildHermeticTestEnv({
    project,
    runLiveE2e,
    tmpRoot: root,
    baseEnv: explicitBaseEnv(baseEnv, { runLiveE2e }),
    runId: runId || id,
  });
  env.HOME = paths.home;
  env.CTM_DATA_DIR = paths.ctmDataDir;
  // The CTM env guard is deliberately inherited by descendants. This explicit
  // seam tells it the directory came from the fixture authority, not from the
  // live primary, so it preserves both project data-dir declarations.
  env.CTM_TEST_CHILD_DATA_DIR = paths.ctmDataDir;
  env.CTM_DB_PATH = path.join(paths.ctmDataDir, 'ctm.db');
  env.MEMDA_DATA_DIR = paths.memdaDataDir;
  env.GIT_CONFIG_GLOBAL = paths.gitConfig;
  env.CTM_TEST_RESULT_PATH = paths.resultFile;
  env.MEMDA_TEST_RESULT_PATH = paths.resultFile;
  env.CTM_TEST_TIMING_PATH = paths.timingFile;
  env.MEMDA_TEST_TIMING_PATH = paths.timingFile;
  env.CTM_TEST_FLAKY_LEDGER_PATH = paths.flakyLedger;
  env.MEMDA_TEST_FLAKY_LEDGER_PATH = paths.flakyLedger;
  env.CTM_TEST_QUARANTINE_STREAKS_PATH = paths.quarantineStreaks;
  env.MEMDA_TEST_QUARANTINE_STREAKS_PATH = paths.quarantineStreaks;
  env.CTM_PARK_JOURNAL_PATH = paths.parkJournal;
  env.CTM_RESTART_LEDGER_PATH = paths.restartLedger;
  env.CTM_TEST_NETWORK_CLASS = networkClass;
  env.CTM_TEST_RESOURCE_CLASSES = resources.join(',');
  env.CTM_TEST_RESERVED_PORTS = ports.join(',');
  env.CTM_NETWORK_MODE = networkClass === 'local-only' ? 'local-only' : 'allowlist';
  env.CTM_NETWORK_GUARD_CONTEXT = runLiveE2e ? `${project}-e2e` : `${project}-tests`;
  if (allowedHosts.length) env.CTM_NETWORK_ALLOWLIST = allowedHosts.join(',');

  let cleaned = false;
  return Object.freeze({
    id,
    project,
    root,
    file,
    attempt,
    paths: Object.freeze(paths),
    env: Object.freeze(env),
    networkClass,
    resourceClasses: Object.freeze(resources),
    reservedPorts: Object.freeze(ports),
    cleanup() {
      const alreadyClean = cleaned;
      const failure = (caught) => {
        let error;
        try { error = String(caught?.message ?? caught); } catch {
          error = 'fixture cleanup failed (unformattable thrown value)';
        }
        return { ok: false, removed: false, alreadyClean, root, error };
      };
      // Once absence is verified, this object no longer owns a later lifetime
      // at the same path. Failed removals remain owned and retryable.
      if (!cleaned) {
        try { fs.rmSync(root, { recursive: true, force: true }); } catch (caught) {
          return failure(caught);
        }
      }
      try {
        fs.lstatSync(root);
        return { ok: false, removed: false, alreadyClean, root };
      } catch (caught) {
        try {
          if (caught?.code === 'ENOENT') {
            cleaned = true;
            return { ok: true, removed: true, alreadyClean, root };
          }
        } catch {
          return failure(caught);
        }
        return failure(caught);
      }
    },
  });
}

module.exports = {
  NETWORK_CLASSES,
  SIMPLE_RESOURCE_CLASSES,
  createTestFixture,
  explicitBaseEnv,
  isResourceClass,
  normalizeResourceClasses,
};
