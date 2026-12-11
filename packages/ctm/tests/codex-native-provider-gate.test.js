'use strict';

// Tests for the Codex native-provider gate.
//
// The gate exists because Codex 0.163's `thread/resume` injects the THREAD'S stored provider into
// its config load ("Model provider `ctm-lead` not found" -> exit 1). So the two pure decisions these
// cases pin are: (1) which provider a native resume would load, in the authority order Codex itself
// uses (state DB row -> rollout session_meta -> built-in default), and (2) whether that provider is
// one a native config load resolves (Codex's built-ins ∪ the user `[model_providers]` table).

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const gate = require('../lib/session-create/codex-native-provider-gate');
const codexConfigGuard = require('../lib/codex-config-guard');

const THREAD_ID = '5e55844f-5e55-735c-8f83-661e0b492d83';

// A throwaway HOME with `.codex/state_5.sqlite` (the threads table Codex itself resumes through)
// and, when `rolloutProvider` is given, a one-line rollout whose session_meta names a provider.
function makeHome({ stateProvider = null, rolloutProvider = null, rolloutPath = null } = {}) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-codex-provider-gate-'));
  const codexHome = path.join(home, '.codex');
  fs.mkdirSync(codexHome, { recursive: true });
  let rollout = rolloutPath;
  if (rolloutProvider !== null) {
    rollout = rollout || path.join(codexHome, 'sessions', '2026', '01', '01', `rollout-2026-01-01T00-00-00-${THREAD_ID}.jsonl`);
    fs.mkdirSync(path.dirname(rollout), { recursive: true });
    fs.writeFileSync(rollout, JSON.stringify({
      timestamp: '2026-01-01T00:00:00.000Z', type: 'session_meta',
      payload: { id: THREAD_ID, model_provider: rolloutProvider, model: 'gpt-5-codex', cwd: home },
    }) + '\n');
  }
  if (stateProvider !== null) {
    const Database = require('better-sqlite3');
    const db = new Database(path.join(codexHome, 'state_5.sqlite'));
    db.exec('CREATE TABLE threads(id TEXT PRIMARY KEY, model TEXT, model_provider TEXT NOT NULL, rollout_path TEXT, updated_at INTEGER, source TEXT)');
    db.prepare('INSERT INTO threads (id, model, model_provider, rollout_path, updated_at, source) VALUES (?, ?, ?, ?, ?, ?)')
      .run(THREAD_ID, 'gpt-5-codex', stateProvider, rollout || null, Date.now(), 'cli');
    db.close();
  }
  return { home, codexHome, rollout };
}

function cleanup(dir) {
  try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* expected: best-effort temp cleanup */ }
}

test('the provider read order is state DB row, then rollout line 1, then the openai default', () => {
  // State row present -> it wins, even when the rollout disagrees (the row can name a
  // different provider than the rollout's line 1).
  const withState = makeHome({ stateProvider: 'ctm-lead', rolloutProvider: 'vendor-relay-x' });
  try {
    const read = gate.readCodexThreadProvider({ threadId: THREAD_ID, codexHome: withState.codexHome });
    assert.deepEqual(read, { provider: 'ctm-lead', source: 'state_db', rolloutPath: withState.rollout });
  } finally { cleanup(withState.home); }

  // No state row -> the rollout's session_meta.model_provider.
  const rolloutOnly = makeHome({ rolloutProvider: 'vendor-relay-x' });
  try {
    const read = gate.readCodexThreadProvider({
      threadId: THREAD_ID, codexHome: rolloutOnly.codexHome, rolloutPath: rolloutOnly.rollout,
    });
    assert.deepEqual(read, { provider: 'vendor-relay-x', source: 'rollout', rolloutPath: rolloutOnly.rollout });
  } finally { cleanup(rolloutOnly.home); }

  // Neither -> Codex's own default.
  const empty = makeHome({});
  try {
    const read = gate.readCodexThreadProvider({ threadId: THREAD_ID, codexHome: empty.codexHome });
    assert.deepEqual(read, { provider: 'openai', source: 'default', rolloutPath: null });
  } finally { cleanup(empty.home); }

  // A thread id that is not a thread (Codex validates the uuid shape) is never a state hit.
  const notAThread = makeHome({ stateProvider: 'ctm-lead' });
  try {
    const read = gate.readCodexThreadProvider({ threadId: 'not-a-uuid', codexHome: notAThread.codexHome });
    assert.deepEqual(read, { provider: 'openai', source: 'default', rolloutPath: null });
  } finally { cleanup(notAThread.home); }
});

test('the native set is Codex built-ins plus the user [model_providers] table', () => {
  const home = makeHome({});
  try {
    const codexHome = home.codexHome;
    const classify = (provider) => gate.classifyCodexThreadProvider({ provider, source: 'state_db', codexHome });

    // Built-ins (codex-rs/core/src/config/mod.rs built_in_model_providers()).
    for (const provider of gate.NATIVE_BUILTIN_PROVIDERS) {
      assert.equal(classify(provider).native, true, `${provider} is a Codex built-in provider`);
    }
    // CTM's gateway ids are NOT built-ins: a native spawn would exit 1 on these.
    for (const provider of ['ctm-lead', 'ctm-worker', 'vendor-relay-x']) {
      assert.equal(classify(provider).native, false, `${provider} is not resolvable by a native config load`);
    }
    // An empty/missing config.toml declares nothing (and never throws).
    assert.deepEqual(classify('openai').configProviders, []);

    fs.writeFileSync(path.join(codexHome, 'config.toml'), [
      '[model_providers.mine]',
      'name = "Mine"',
      'base_url = "https://example.invalid/v1"',
      '',
      '[model_providers.mine.http_headers]',
      'x-extra = "1"',
      '',
      '[model_providers."spaced.id"]',
      'name = "Spaced"',
      '',
      '[mcp_servers.codex_apps]', // a different top-level table is never a provider
      'startup_timeout_sec = 20',
      '',
    ].join('\n'));
    assert.deepEqual(codexConfigGuard.readModelProviderKeys(codexHome), ['mine', 'spaced.id']);
    assert.equal(classify('mine').native, true, 'a user-defined provider is legitimately native');
    assert.equal(classify('spaced.id').native, true, 'quoted provider keys unquote');
    assert.equal(classify('codex_apps').native, false, 'an mcp_servers table is not a provider');
    assert.equal(classify('').native, false, 'no provider id is never native');
    assert.deepEqual(classify('mine').configProviders, ['mine', 'spaced.id']);
  } finally { cleanup(home.home); }
});

test('an unreadable or malformed config.toml degrades to the built-in set only', () => {
  const missing = makeHome({});
  try {
    assert.deepEqual(codexConfigGuard.readModelProviderKeys(path.join(missing.home, 'nope')), []);
    assert.deepEqual(codexConfigGuard.readModelProviderKeys(null), []);
    assert.equal(gate.classifyCodexThreadProvider({ provider: 'mine', codexHome: missing.codexHome }).native, false);
    assert.equal(gate.classifyCodexThreadProvider({ provider: 'openai', codexHome: missing.codexHome }).native, true);
  } finally { cleanup(missing.home); }
});
