#!/usr/bin/env node
'use strict';

// First-run setup — auto-detects owner info and creates .env + config.
// No interactive prompts. API key and integrations are configured via the web UI.

const { execFileSync } = require('child_process');
const fs = require('fs');
const path = require('path');
const { atomicWriteFileSync } = require('../packages/ctm/atomic-write');
const {
  setupProviderHasRuntimeAccess,
} = require('../packages/ctm/lib/setup-provider-config');
// The repo root comes from the marker walk, never a `..` depth count.
const { resolveRepoRoot } = require('../packages/shared/repo-root');
// The ONE data-dir resolver (packages/ctm/lib/data-dir.js), never a second
// `HOME + '/.memda/data'` spelling.
const { getDataDir } = require('../packages/ctm/lib/data-dir');

const ROOT = resolveRepoRoot(__dirname);
// Evaluated per call so a skip/hermetic process reads and writes the same <dataDir>/.env as server.js.
function envFilePath() {
  return require('../packages/ctm/lib/env-file-path').resolveEnvFilePath({ repoRoot: ROOT, dataDir: require('../packages/ctm/lib/data-dir').getDataDir() });
}
// The agent package directory is PROBED, never required from a layout module: this file ships
// inside the packed create-memda payload, which carries neither `./lib-repo-layout.js` nor anything
// it reads, so a relative load of it fails the public runtime closure at `npm pack`
// (`relative load ./lib-repo-layout.js does not resolve to a contained payload file`), and adding
// the file to the payload would need closure/baseline rebinds. Self-contained instead: the two
// trees spell the directory differently -- the tools checkout keeps it at `memda`, the oss export
// carries it at `packages/agent` -- so take the spelling that exists under this root.
const MEMDA_DIR_CANDIDATES = [
  path.join(ROOT, 'memda'),
  path.join(ROOT, 'packages', 'agent'),
];
const MEMDA_DIR = MEMDA_DIR_CANDIDATES.find((dir) => fs.existsSync(dir)) || MEMDA_DIR_CANDIDATES[0];
const MEMDA_CONFIG_DEFAULT = path.join(MEMDA_DIR, 'memda-config.json');
// The first-run seed target: a mutable module binding (not a `const`) so a test can point the seed
// at a throwaway tree. The binding NAME stays MEMDA_CONFIG because the sliced-source fixture in
// packages/ctm/tests-integration/setup-network-config.test.js evaluates runIfNeeded against a
// scope whose global is exactly that name.
let MEMDA_CONFIG = MEMDA_CONFIG_DEFAULT;

/** Test seam: point the first-run config seed at another file (null/undefined restores the default). */
function _setConfigPathForTests(p) {
  MEMDA_CONFIG = p || MEMDA_CONFIG_DEFAULT;
}

function detectName() {
  try { return execFileSync('git', ['config', 'user.name'], { encoding: 'utf8' }).trim(); } catch {}
  // `-F` is the BSD/macOS "full name" flag: GNU coreutils `id` rejects it and prints
  // "id: invalid option -- 'F'" into the install log on Linux/WSL. Only ask for it where
  // it exists; macOS behaviour is unchanged, and elsewhere the login name is still used.
  if (process.platform === 'darwin') {
    try { return execFileSync('id', ['-F'], { encoding: 'utf8' }).trim(); } catch {}
  }
  return process.env.USER || 'Owner';
}

function detectTimezone() {
  try { return Intl.DateTimeFormat().resolvedOptions().timeZone; } catch {}
  return 'UTC';
}

/**
 * Returns true if setup was performed, false if already configured.
 */
function runIfNeeded() {
  // Resolve ONCE per creation operation. The canonical target is what gets created and
  // atomically replaced — never a second, differently-resolved name (and never a link that the
  // rename would replace with a regular file).
  const envPath = envFilePath();
  if (fs.existsSync(envPath)) return false;

  const ownerName = detectName().replace(/[\r\n=]/g, '').trim().slice(0, 200);
  const timezone = detectTimezone();
  const nameParts = ownerName.split(/\s+/);

  // Write .env
  const envLines = [
    `# Memda configuration — generated ${new Date().toISOString().split('T')[0]}`,
    `# Configure API key and integrations at http://localhost:3456/setup`,
    '',
    `MEMDA_OWNER_NAME=${ownerName}`,
    '# ANTHROPIC_API_KEY=sk-ant-...',
    // The FRESH-INSTALL marker. This file is only ever CREATED here (the
    // existsSync guard above), so an existing install never receives the line — CTM's boot seed
    // (lib/repo-trust-first-run.js) turns repo trust on exactly once, on a genuinely fresh data dir.
    '# Repo trust is seeded ON at first boot. A dev/test CTM sets CTM_REPO_TRUST_FIRST_RUN=0.',
    'CTM_REPO_TRUST_FIRST_RUN=1',
  ];
  atomicWriteFileSync(envPath, envLines.join('\n') + '\n', { mode: 0o600 });

  // Set in current process
  process.env.MEMDA_OWNER_NAME = ownerName;
  // The fresh-install marker must reach THIS boot too: server/init/01.js read the (then missing) .env
  // before this function created it. A launcher's explicit value (dev/test opt-out `0`) wins.
  if (!process.env.CTM_REPO_TRUST_FIRST_RUN) process.env.CTM_REPO_TRUST_FIRST_RUN = '1';

  // Write memda-config.json if missing
  if (!fs.existsSync(MEMDA_CONFIG)) {
    const config = {
      owner: {
        name: ownerName,
        first_name: nameParts[0],
        last_name: nameParts.slice(1).join(' '),
        timezone,
      },
      adapters: { ctm: { enabled: true }, slack: { enabled: false } },
      intervals: { ingest_ms: 60000, think_ms: 120000 },
    };
    try {
      fs.mkdirSync(path.dirname(MEMDA_CONFIG), { recursive: true });
      fs.writeFileSync(MEMDA_CONFIG, JSON.stringify(config, null, 2) + '\n', { mode: 0o600 });
    } catch (error) {
      // HANDLE: the seed is best-effort. A read-only code dir (a read-only install, or a sandbox
      // whose egress guard refuses the write) must not throw out of runIfNeeded -- a throw here
      // aborted packages/ctm/server/init/12.js, left S.rootPromptFlow unset (init/14.js) and
      // crashed init/08.js's boot sweep. .env is already written; the setup page can write the
      // config later.
      console.warn(`[setup] could not seed ${MEMDA_CONFIG}: ${error && error.code} ${error && error.message}; continuing without it (the setup page can write it later)`);
    }
  }

  // Create data directory (the ONE data-dir resolver; `HOME + '/.memda/data'` used to be
  // spelled here, and `path.join(undefined, …)` throws on Windows where HOME is unset).
  const dataDir = getDataDir();
  fs.mkdirSync(dataDir, { recursive: true });

  console.log(`[setup] First-run setup complete. Owner: ${ownerName}`);
  console.log(`[setup] Finish setup at http://localhost:3456/setup`);
  return true;
}

/** Returns true if setup is needed (no API key configured anywhere). Cached after first check. */
let _needsSetupCache = undefined;

function parseEnvFile(content) {
  const out = {};
  for (const line of String(content || '').split('\n')) {
    const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/);
    if (!m) continue;
    out[m[1]] = m[2].replace(/^['"]|['"]$/g, '');
  }
  return out;
}

function readEnvFile() {
  // Resolve BEFORE the read fallback and use that one path for both the presence check and
  // the read, so a typed invalid-link refusal escapes instead of being caught by the parse
  // fallback (which would report "no configuration" for a configuration that is actually broken).
  const envPath = envFilePath();
  if (!fs.existsSync(envPath)) return {};
  try { return parseEnvFile(fs.readFileSync(envPath, 'utf8')); }
  catch { return {}; }
}

function readBrainProviderState(env) {
  try {
    const brain = require('../packages/agent/brain');
    if (typeof brain.getDb === 'function') brain.getDb();
    const provider = brain.getKv?.('memda_provider') || env.MEMDA_PROVIDER || 'anthropic';
    const row = brain.getDb().prepare(
      'SELECT api_key_encrypted, auth_method FROM model_providers WHERE type = ? AND enabled = 1 ORDER BY updated_at DESC LIMIT 1'
    ).get(provider);
    return {
      provider,
      authMethod: row?.auth_method || brain.getProviderAuthMethod?.(provider) || env.MEMDA_AUTH_METHOD || '',
      hasStoredKey: !!row?.api_key_encrypted,
    };
  } catch {
    return null;
  }
}

function needsSetup() {
  if (_needsSetupCache !== undefined) return _needsSetupCache;
  if (!fs.existsSync(envFilePath())) {
    const provider = process.env.MEMDA_PROVIDER || 'anthropic';
    _needsSetupCache = !setupProviderHasRuntimeAccess({
      type: provider,
      env: process.env,
      authMethod: process.env.MEMDA_AUTH_METHOD || '',
      hasStoredKey: false,
    });
    return _needsSetupCache;
  }
  const fileEnv = readEnvFile();
  const env = { ...fileEnv, ...process.env };
  const dbState = readBrainProviderState(env);
  const provider = dbState?.provider || env.MEMDA_PROVIDER || 'anthropic';
  const authMethod = dbState?.authMethod || env.MEMDA_AUTH_METHOD || '';
  const hasStoredKey = !!dbState?.hasStoredKey;
  _needsSetupCache = !setupProviderHasRuntimeAccess({ type: provider, env, authMethod, hasStoredKey });
  return _needsSetupCache;
}

/** Call after saving API key to clear the needsSetup cache. */
function clearSetupCache() { _needsSetupCache = undefined; }

module.exports = { runIfNeeded, needsSetup, clearSetupCache, _setConfigPathForTests };

if (require.main === module) {
  const ran = runIfNeeded();
  if (!ran) console.log('Already configured.');
}
