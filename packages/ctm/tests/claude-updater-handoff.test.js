'use strict';

// claudeUpdaterHandoff — the launch-env handoff predicate.
//
// The pure predicate's full truth table, plus proof that the Claude LEAD launch env
// (lib/create/resolve-launch-params.js) carries DISABLE_AUTOUPDATER=1 exactly when the inputs say so —
// and never for a non-Claude agent. The auto-update state is read through the module's in-memory
// snapshot (refreshAutoUpdateState / readAutoUpdateStateCached): a synchronous file read on the launch
// path is banned by bin/main-thread-lint.js, so the sync reader answers from memory only. Tests that
// need the real readers point them at their own temp data dir; the install-source read stays on the
// resolver's `deps` seam (wired into resolveCreateLaunchParams via ctx `claudeUpdaterHandoffDeps`).

const { describe, it, before, after, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const dbModule = require('../db-owner-client');
const { resolveCreateLaunchParams } = require('../lib/create/resolve-launch-params');
const {
  claudeUpdaterHandoff,
  claudeUpdaterHandoffEnabled,
  refreshAutoUpdateState,
  readAutoUpdateStateCached,
} = require('../lib/claude-updater-handoff');

const UUID = '5e55efc0-5e55-4359-83af-25bacb2127fb';

// Wait on the fire-and-forget refresh with the shared condition waiter (default hang guard).
const { waitFor } = require('../../../tools/wait-for');

let savedApprovalHookEnv;
let savedGetSessionTitleNew;

before(() => {
  savedApprovalHookEnv = process.env.CTM_APPROVAL_HOOK;
  process.env.CTM_APPROVAL_HOOK = '0'; // keep the approval-hook --settings injection out of `args`
});
after(() => {
  if (savedApprovalHookEnv === undefined) delete process.env.CTM_APPROVAL_HOOK;
  else process.env.CTM_APPROVAL_HOOK = savedApprovalHookEnv;
});

beforeEach(() => {
  savedGetSessionTitleNew = dbModule.getSessionTitleNew;
  dbModule.getSessionTitleNew = () => null; // no user rename -> no -n seed noise
});
afterEach(() => {
  dbModule.getSessionTitleNew = savedGetSessionTitleNew;
});

describe('claudeUpdaterHandoff (truth table)', () => {
  // enabled x installSource x flag: the flag has two effective states — unset-or-'1' (ON) and '0' (OFF).
  const FLAG_STATES = [undefined, '1', '0'];
  const SOURCES = ['npm-global', 'self-update'];

  it('is true iff enabled===true AND npm-global AND flag !== "0" (all combinations)', () => {
    for (const enabled of [true, false]) {
      for (const installSource of SOURCES) {
        for (const flag of FLAG_STATES) {
          const env = flag === undefined ? {} : { CTM_CLAUDE_UPDATER_HANDOFF: flag };
          const expected = enabled === true && installSource === 'npm-global' && flag !== '0';
          assert.strictEqual(
            claudeUpdaterHandoff({ autoUpdateState: { enabled }, installSource, env }),
            expected,
            `enabled=${enabled} source=${installSource} flag=${String(flag)}`,
          );
        }
      }
    }
  });

  it('treats an unset flag exactly like "1" (default ON)', () => {
    const base = { autoUpdateState: { enabled: true }, installSource: 'npm-global' };
    assert.strictEqual(claudeUpdaterHandoff({ ...base, env: {} }), true);
    assert.strictEqual(claudeUpdaterHandoff({ ...base, env: { CTM_CLAUDE_UPDATER_HANDOFF: '1' } }), true);
    assert.strictEqual(claudeUpdaterHandoff({ ...base, env: { CTM_CLAUDE_UPDATER_HANDOFF: '0' } }), false);
  });

  it('is false when autoUpdateState is missing/null/not-enabled', () => {
    const env = {};
    assert.strictEqual(claudeUpdaterHandoff({ installSource: 'npm-global', env }), false);
    assert.strictEqual(claudeUpdaterHandoff({ autoUpdateState: null, installSource: 'npm-global', env }), false);
    assert.strictEqual(claudeUpdaterHandoff({ autoUpdateState: {}, installSource: 'npm-global', env }), false);
    assert.strictEqual(claudeUpdaterHandoff({ autoUpdateState: { enabled: 'true' }, installSource: 'npm-global', env }), false);
  });

  it('is false for native / system-pkg / unknown installs', () => {
    const env = {};
    const autoUpdateState = { enabled: true };
    for (const installSource of ['self-update', 'system-pkg', 'missing', 'unknown', undefined]) {
      assert.strictEqual(claudeUpdaterHandoff({ autoUpdateState, installSource, env }), false, String(installSource));
    }
  });
});

// The in-memory snapshot: refreshAutoUpdateState (async, disk) + readAutoUpdateStateCached (sync,
// memory only). A fresh data dir per test keeps snapshots from leaking between cases.
describe('refreshAutoUpdateState + readAutoUpdateStateCached (in-memory snapshot)', () => {
  let root;
  const makeDataDir = (name) => {
    const dir = path.join(root, name);
    fs.mkdirSync(dir, { recursive: true });
    return dir;
  };
  const writeState = (dir, value) =>
    fs.writeFileSync(path.join(dir, 'agent-auto-update.json'), JSON.stringify(value));

  before(() => { root = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-updater-handoff-')); });
  after(() => { fs.rmSync(root, { recursive: true, force: true }); });

  it('an enabled file is visible to the cached read after one refresh', async () => {
    const dir = makeDataDir('enabled');
    writeState(dir, { enabled: true, attempts: {} });
    assert.deepStrictEqual(await refreshAutoUpdateState(dir), { enabled: true });
    assert.deepStrictEqual(readAutoUpdateStateCached(dir), { enabled: true });
  });

  it('normalises any non-true value to false (same normalisation as createStateFile.read)', async () => {
    const dir = makeDataDir('non-true');
    writeState(dir, { enabled: 'yes' });
    assert.deepStrictEqual(await refreshAutoUpdateState(dir), { enabled: false });
    assert.deepStrictEqual(readAutoUpdateStateCached(dir), { enabled: false });
  });

  it('fails open to { enabled: false } on a missing or unreadable file', async () => {
    const missing = path.join(root, 'missing'); // never created
    assert.deepStrictEqual(await refreshAutoUpdateState(missing), { enabled: false });
    assert.deepStrictEqual(readAutoUpdateStateCached(missing), { enabled: false });

    const broken = makeDataDir('broken');
    fs.writeFileSync(path.join(broken, 'agent-auto-update.json'), '{ not json');
    assert.deepStrictEqual(await refreshAutoUpdateState(broken), { enabled: false });
  });

  it('a cached read before any refresh is false and schedules a background refresh', async () => {
    const dir = makeDataDir('cold');
    writeState(dir, { enabled: true });
    // Nothing read this path yet -> the sync answer is the fail-open "off"...
    assert.deepStrictEqual(readAutoUpdateStateCached(dir), { enabled: false });
    // ...and the fire-and-forget refresh it scheduled lands shortly after.
    await waitFor(() => readAutoUpdateStateCached(dir).enabled === true, { label: 'background refresh lands' });
  });

  it('returns a snapshot older than the TTL but schedules a refresh for it', async () => {
    const dir = makeDataDir('stale');
    writeState(dir, { enabled: true });
    await refreshAutoUpdateState(dir);
    const longAfter = () => Date.now() + 60_000;
    assert.deepStrictEqual(readAutoUpdateStateCached(dir, { now: longAfter }), { enabled: true },
      'a stale snapshot is still returned (a slightly old answer beats none)');
  });

  it('concurrent refreshes for the same path share one in-flight read', async () => {
    const dir = makeDataDir('shared');
    writeState(dir, { enabled: true });
    const [a, b] = await Promise.all([refreshAutoUpdateState(dir), refreshAutoUpdateState(dir)]);
    assert.deepStrictEqual(a, { enabled: true });
    assert.strictEqual(a, b, 'both callers resolved from the same in-flight promise');
  });
});

describe('claudeUpdaterHandoffEnabled (resolver over injected deps)', () => {
  const deps = (autoUpdateState, installSource) => ({
    readAutoUpdateState: () => autoUpdateState,
    resolveInstallSource: () => installSource,
  });

  it('is true only when CTM owns an npm-global install and the flag is not "0"', () => {
    assert.strictEqual(claudeUpdaterHandoffEnabled({ env: {}, deps: deps({ enabled: true }, 'npm-global') }), true);
    assert.strictEqual(claudeUpdaterHandoffEnabled({ env: { CTM_CLAUDE_UPDATER_HANDOFF: '0' }, deps: deps({ enabled: true }, 'npm-global') }), false);
    assert.strictEqual(claudeUpdaterHandoffEnabled({ env: {}, deps: deps({ enabled: false }, 'npm-global') }), false);
    assert.strictEqual(claudeUpdaterHandoffEnabled({ env: {}, deps: deps({ enabled: true }, 'self-update') }), false);
  });
});

// ── The launch env wiring (second half) ──────────────────────────────

function baseCtx(overrides = {}) {
  return {
    msg: { title: '', label: '', cmd: 'claude', args: [], cwd: '/tmp/proj' },
    ws: null,
    id: UUID,
    preparedLaunchPlan: {},
    serverConfig: { SHELL: '/bin/zsh', HOME: '/Users/x' },
    cwd: '/tmp/proj',
    PORT: 3456,
    codexResumeCwdGuardEnabled: false,
    nativeAgentModelArgsEnabled: false,
    nativeModelArgsTraceEnabled: false,
    codexSandboxFlagEnabled: false,
    approvalHookSandboxFlagEnabled: false,
    wsSend: () => {},
    detachOwnerMutation: () => {},
    recordCodexResumeCwdMismatch: () => {},
    withCodexResumeCd: (args) => args,
    isResumeLaunchFn: () => false,
    prependMemdaBinToSessionPath: () => {},
    executionLocalityEnv: () => ({}),
    recordSessionDiagnostic: () => {},
    ...overrides,
  };
}

describe('resolveCreateLaunchParams: Claude LEAD updater handoff', () => {
  const deps = (autoUpdateState, installSource) => ({
    readAutoUpdateState: () => autoUpdateState,
    resolveInstallSource: () => installSource,
  });

  it('sets DISABLE_AUTOUPDATER=1 for a Claude lead when CTM owns an npm-global install', () => {
    const result = resolveCreateLaunchParams(baseCtx({ claudeUpdaterHandoffDeps: deps({ enabled: true }, 'npm-global') }));
    assert.strictEqual(result.env.DISABLE_AUTOUPDATER, '1');
  });

  it('honours CTM_CLAUDE_UPDATER_HANDOFF=0 (opt-out) via the launch env', () => {
    const result = resolveCreateLaunchParams(baseCtx({
      msg: { title: '', label: '', cmd: 'claude', args: [], cwd: '/tmp/proj', env: { CTM_CLAUDE_UPDATER_HANDOFF: '0' } },
      claudeUpdaterHandoffDeps: deps({ enabled: true }, 'npm-global'),
    }));
    assert.strictEqual(result.env.DISABLE_AUTOUPDATER, undefined);
  });

  it('does not set it when CTM\'s updater is off', () => {
    const result = resolveCreateLaunchParams(baseCtx({ claudeUpdaterHandoffDeps: deps({ enabled: false }, 'npm-global') }));
    assert.strictEqual(result.env.DISABLE_AUTOUPDATER, undefined);
  });

  it('does not set it for a native (non-npm-global) install', () => {
    const result = resolveCreateLaunchParams(baseCtx({ claudeUpdaterHandoffDeps: deps({ enabled: true }, 'self-update') }));
    assert.strictEqual(result.env.DISABLE_AUTOUPDATER, undefined);
  });

  it('never sets it for Codex, even with CTM owning an npm-global install', () => {
    const result = resolveCreateLaunchParams(baseCtx({
      msg: { title: '', label: '', cmd: 'codex', args: [], cwd: '/tmp/proj' },
      claudeUpdaterHandoffDeps: deps({ enabled: true }, 'npm-global'),
    }));
    assert.strictEqual(result.env.DISABLE_AUTOUPDATER, undefined);
  });

  it('fails open (no injection, no throw) when the handoff resolver throws', () => {
    const result = resolveCreateLaunchParams(baseCtx({
      claudeUpdaterHandoffDeps: {
        readAutoUpdateState: () => { throw new Error('boom'); },
        resolveInstallSource: () => { throw new Error('boom'); },
      },
    }));
    assert.strictEqual(result.env.DISABLE_AUTOUPDATER, undefined);
  });

  it('reads the real snapshot for ctx.dataDir (only the install source is stubbed)', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-updater-handoff-ctx-'));
    try {
      fs.writeFileSync(path.join(dir, 'agent-auto-update.json'), JSON.stringify({ enabled: true }));
      await refreshAutoUpdateState(dir);
      const on = resolveCreateLaunchParams(baseCtx({
        dataDir: dir,
        claudeUpdaterHandoffDeps: { resolveInstallSource: () => 'npm-global' },
      }));
      assert.strictEqual(on.env.DISABLE_AUTOUPDATER, '1');

      // Same dataDir, snapshot says the updater is off -> no injection.
      const off = resolveCreateLaunchParams(baseCtx({
        dataDir: dir,
        claudeUpdaterHandoffDeps: { resolveInstallSource: () => 'self-update' },
      }));
      assert.strictEqual(off.env.DISABLE_AUTOUPDATER, undefined);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
