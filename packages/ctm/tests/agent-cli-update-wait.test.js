'use strict';
// While npm's
// reify step has the agent CLI retired aside, the launch sits behind a bounded, asynchronous wait
// (never a sync fs call, never a blocking sleep) and then re-plans exactly once. The wait is
// shared per bin, the deadline is overridable, and every outcome records one diagnostic row.

const { test, describe } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const {
  AGENT_CLI_UPDATE_WAIT_MS,
  AGENT_CLI_UPDATE_POLL_MS,
  LAUNCH_COMMAND_RETRY_WAIT_MS,
  agentCliUpdateWaitMs,
  agentCliPresent,
  waitForLaunchCommand,
  waitForAgentCliReturn,
  resolveAgentCliUpdate,
  runAgentCliUpdateHook,
  effectiveResumePreflight,
  revalidateAgentCliBlock,
} = require('../lib/agent-cli-update-wait');
const { isAgentCliAvailable } = require('../lib/agent-cli-cache');

function tempBin(name = 'claude') {
  // The runner points TMPDIR at a per-worker directory; create it if the host swept it.
  fs.mkdirSync(os.tmpdir(), { recursive: true });
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-agent-cli-wait-'));
  // The fixture dir name is arbitrary; avoiding the real layout segment keeps the oss export free of
  // a new literal spelling (tools/layout-literal-lint.js).
  const bin = path.join(root, 'fixture-cli');
  fs.mkdirSync(bin);
  return { root, bin, cacheFile: path.join(root, 'cache.json'), cliName: name };
}

function makeExecutable(dir, name) {
  const file = path.join(dir, name);
  fs.writeFileSync(file, '#!/bin/sh\nexit 0\n');
  fs.chmodSync(file, 0o755);
  return file;
}

function fakeClock(start = 0) {
  const clock = { t: start };
  return { clock, now: () => clock.t, sleep: async (ms) => { clock.t += ms; } };
}

describe('wait loop', () => {
  test('an access check that fails 3x then succeeds resolves ok after exactly 3 sleeps', async () => {
    const { bin } = tempBin();
    let calls = 0;
    const access = async () => { calls += 1; if (calls <= 3) throw new Error('ENOENT'); };
    const sleeps = [];
    const sleep = async (ms) => { sleeps.push(ms); };

    const result = await waitForAgentCliReturn('claude', { env: { PATH: bin }, extraBinDirs: [], access, sleep, now: () => 0 });

    assert.strictEqual(result.ok, true);
    assert.strictEqual(calls, 4, 'three failed polls plus the successful one');
    assert.deepStrictEqual(sleeps, [AGENT_CLI_UPDATE_POLL_MS, AGENT_CLI_UPDATE_POLL_MS, AGENT_CLI_UPDATE_POLL_MS]);
  });

  test('an always-failing check gives up at the deadline with waitedMs >= deadlineMs', async () => {
    const { bin } = tempBin();
    let calls = 0;
    const access = async () => { calls += 1; throw new Error('ENOENT'); };
    const { now, sleep } = fakeClock();

    const result = await waitForAgentCliReturn('claude', {
      env: { PATH: bin }, extraBinDirs: [], access, now, sleep, deadlineMs: 1000, pollMs: 250,
    });

    assert.strictEqual(result.ok, false);
    assert.ok(result.waitedMs >= 1000, `waitedMs=${result.waitedMs}`);
    assert.strictEqual(calls, 5, 'polls at 0/250/500/750/1000 ms');
  });

  test('two concurrent waiters for one bin poll no more than a single waiter', async () => {
    const single = tempBin();
    const singleAccess = async () => { single.calls = (single.calls || 0) + 1; throw new Error('ENOENT'); };
    const singleClock = fakeClock();
    await waitForAgentCliReturn('codex', { env: { PATH: single.bin }, extraBinDirs: [], access: singleAccess, now: singleClock.now, sleep: singleClock.sleep, deadlineMs: 1000, pollMs: 250 });

    const shared = tempBin();
    const sharedAccess = async () => { shared.calls = (shared.calls || 0) + 1; throw new Error('ENOENT'); };
    const sharedClock = fakeClock();
    const opts = { env: { PATH: shared.bin }, extraBinDirs: [], access: sharedAccess, now: sharedClock.now, sleep: sharedClock.sleep, deadlineMs: 1000, pollMs: 250 };
    const [a, b] = await Promise.all([waitForAgentCliReturn('claude', opts), waitForAgentCliReturn('claude', opts)]);

    assert.deepStrictEqual(a, b, 'concurrent callers get the same settled result');
    assert.strictEqual(a.ok, false);
    assert.strictEqual(shared.calls, single.calls, `shared=${shared.calls} single=${single.calls}`);
  });

  test('agentCliPresent: unknown agent types are false, and a present executable is true', async () => {
    const { bin } = tempBin();
    assert.strictEqual(await agentCliPresent('', { env: { PATH: bin }, extraBinDirs: [] }), false);
    assert.strictEqual(await agentCliPresent('claude', { env: { PATH: bin }, extraBinDirs: [] }), false);
    makeExecutable(bin, 'claude');
    assert.strictEqual(await agentCliPresent('claude', { env: { PATH: bin }, extraBinDirs: [] }), true);
    assert.strictEqual(await agentCliPresent('claude-code', { env: { PATH: bin }, extraBinDirs: [] }), true);
  });

  test('the env override wins only when it is a positive integer, and the default is 90 s', () => {
    const envName = 'CTM_AGENT_CLI_UPDATE_WAIT_MS';
    const before = process.env[envName];
    try {
      assert.strictEqual(AGENT_CLI_UPDATE_WAIT_MS, 90000);
      assert.strictEqual(agentCliUpdateWaitMs(), 90000, 'unset keeps the default');
      for (const garbage of ['abc', '0', '-1', '', '1.5']) {
        process.env[envName] = garbage;
        assert.strictEqual(agentCliUpdateWaitMs(), 90000, `${JSON.stringify(garbage)} keeps the default`);
      }
      process.env[envName] = '5000';
      assert.strictEqual(agentCliUpdateWaitMs(), 5000);
      assert.strictEqual(agentCliUpdateWaitMs({ [envName]: '250' }), 250, 'an injected env wins over process.env');
    } finally {
      if (before === undefined) delete process.env[envName]; else process.env[envName] = before;
    }
  });
});

describe('resolveAgentCliUpdate', () => {
  const updatingPreflight = {
    ok: false,
    code: 'agent_cli_updating',
    deterministic: false,
    resumeId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
    agentType: 'claude',
    retiredSibling: '/tmp/bin/.claude-ab12CD34',
    message: 'Cannot resume claude session aaaaaaaa: The claude CLI ("claude") is being reinstalled on this host (/tmp/bin/.claude-ab12CD34 is npm\'s in-flight copy).',
  };
  const updatingPlan = { agentType: 'claude', blockReason: { code: 'agent_cli_updating', message: 'updating' } };

  test('a plan that is not an in-flight block is untouched — nothing is waited on, run or recorded', async () => {
    const result = await resolveAgentCliUpdate({
      plan: { agentType: 'claude', blockReason: { code: 'missing_claude_transcript' } },
      preflight: updatingPreflight,
      site: 'create',
      sessionId: 's1',
      rerun: async () => { throw new Error('rerun must not run'); },
      record: () => { throw new Error('record must not run'); },
    });

    assert.deepStrictEqual(result, { handled: false });
  });

  test('when the CLI came back the plan is re-run once and the wait is recorded with ok:true', async () => {
    const { bin } = tempBin();
    makeExecutable(bin, 'claude');
    const rerunCalls = [];
    const records = [];
    const rerunResult = { status: 'prepared', plan: { blockReason: null } };

    const result = await resolveAgentCliUpdate({
      plan: updatingPlan,
      preflight: updatingPreflight,
      site: 'create',
      sessionId: 'session-a',
      rerun: async (plan) => { rerunCalls.push(plan); return rerunResult; },
      record: (id, event, details) => records.push([id, event, details]),
      env: { PATH: bin },
      extraBinDirs: [],
    });

    assert.strictEqual(result.handled, true);
    assert.strictEqual(result.result, rerunResult);
    assert.strictEqual(result.preflightOverride, undefined);
    assert.deepStrictEqual(rerunCalls, [updatingPlan], 'exactly one re-plan, with the original plan');
    assert.strictEqual(records.length, 1);
    assert.strictEqual(records[0][0], 'session-a');
    assert.strictEqual(records[0][1], 'agent-cli-update-wait');
    assert.strictEqual(records[0][2].ok, true);
    assert.strictEqual(records[0][2].site, 'create');
    assert.strictEqual(records[0][2].bin, 'claude');
    assert.strictEqual(records[0][2].retiredSibling, updatingPreflight.retiredSibling);
  });

  test('a timed-out wait never re-plans and hands back the deterministic not-found preflight', async () => {
    const { bin } = tempBin();
    const records = [];
    let reran = false;

    const result = await resolveAgentCliUpdate({
      plan: updatingPlan,
      preflight: updatingPreflight,
      site: 'deferred',
      sessionId: 'session-b',
      rerun: async () => { reran = true; return { status: 'prepared', plan: {} }; },
      record: (id, event, details) => records.push([id, event, details]),
      env: { PATH: bin },
      extraBinDirs: [],
      deadlineMs: 0,
    });

    assert.strictEqual(reran, false);
    assert.strictEqual(result.handled, true);
    assert.strictEqual(result.result, null);
    assert.strictEqual(result.preflightOverride.code, 'agent_cli_not_found');
    assert.strictEqual(result.preflightOverride.deterministic, true);
    assert.strictEqual(result.preflightOverride.resumeId, updatingPreflight.resumeId);
    assert.doesNotMatch(result.preflightOverride.message, /being reinstalled/);
    assert.match(result.preflightOverride.message, /was not found on this host after waiting for a reinstall to finish\./);
    assert.strictEqual(records.length, 1);
    assert.strictEqual(records[0][2].ok, false);
    assert.strictEqual(records[0][2].site, 'deferred');
  });

  test('a re-plan that is STILL updating yields the deterministic override and never waits twice', async () => {
    const { bin } = tempBin();
    makeExecutable(bin, 'claude');
    let accessCalls = 0;
    const access = async (file, mode) => { accessCalls += 1; return fs.promises.access(file, mode); };
    let rerunCalls = 0;
    const reblocked = {
      status: 'prepared',
      plan: { agentType: 'claude', blockReason: { code: 'agent_cli_updating' }, resume: { preflight: updatingPreflight } },
    };

    const result = await resolveAgentCliUpdate({
      plan: updatingPlan,
      preflight: updatingPreflight,
      site: 'create',
      sessionId: 'session-c',
      rerun: async () => { rerunCalls += 1; return reblocked; },
      record: () => {},
      env: { PATH: bin },
      extraBinDirs: [],
      access,
    });

    assert.strictEqual(rerunCalls, 1, 'the re-plan runs exactly once');
    assert.strictEqual(result.handled, true);
    assert.strictEqual(result.result, reblocked);
    assert.strictEqual(result.preflightOverride.code, 'agent_cli_not_found');
    assert.strictEqual(result.preflightOverride.deterministic, true);
    assert.doesNotMatch(result.preflightOverride.message, /being reinstalled/);
    assert.strictEqual(accessCalls, 1, 'a second wait would have polled again');
  });

  test('a throwing diagnostic recorder cannot change the resume outcome', async () => {
    const { bin } = tempBin();
    makeExecutable(bin, 'claude');
    const rerunResult = { status: 'prepared', plan: { blockReason: null } };
    const result = await resolveAgentCliUpdate({
      plan: updatingPlan,
      preflight: updatingPreflight,
      site: 'create',
      sessionId: 'session-d',
      rerun: async () => rerunResult,
      record: () => { throw new Error('diagnostic store unavailable'); },
      env: { PATH: bin },
      extraBinDirs: [],
    });

    assert.strictEqual(result.handled, true);
    assert.strictEqual(result.result, rerunResult);
  });
});

// The mechanism against the real filesystem: reproduce npm's own rename sequence in a real
// temp dir — the executable moves aside to `.claude-<8 chars>`, then moves back 300 ms later.
test('meta: the real rename sequence reads as updating, then the wait resolves once the binary is back', async () => {
  const { bin, cacheFile } = tempBin();
  const cli = makeExecutable(bin, 'claude');
  const retired = path.join(bin, '.claude-ab12CD34');
  fs.renameSync(cli, retired);
  const restoreTimer = setTimeout(() => {
    try { fs.renameSync(retired, cli); } catch (error) { console.error('[test] rename back failed:', error.message); }
  }, 300);

  try {
    const during = isAgentCliAvailable('claude', { cacheFile, env: { PATH: bin }, extraBinDirs: [], now: 1000 });
    assert.strictEqual(during.code, 'agent_cli_updating');
    assert.strictEqual(during.retiredSibling, retired);

    const waited = await waitForAgentCliReturn('claude', { env: { PATH: bin }, extraBinDirs: [] });

    assert.strictEqual(waited.ok, true);
    assert.ok(waited.waitedMs >= 250, `waitedMs=${waited.waitedMs}`);
    assert.ok(waited.waitedMs <= 2000, `waitedMs=${waited.waitedMs}`);
  } finally {
    clearTimeout(restoreTimer);
    fs.rmSync(path.dirname(bin), { recursive: true, force: true });
  }
});

// The two seams both call sites share (prepared.js `site:'create'`, 55-set-deferred.js
// `site:'deferred'`): one rule for which preflight the block branch must use, and one re-check for
// the replay short-circuit. Kept here so neither call site re-types the rule.
describe('shared seams', () => {
  const planPreflight = { ok: false, code: 'agent_cli_updating', deterministic: false, message: 'plan-preflight' };
  const rungPreflight = { ok: false, code: 'missing_claude_transcript', deterministic: true, message: 'rung-preflight' };
  const rePlannedPreflight = { ok: false, code: 'launch_rollout_index_pending', deterministic: false, message: 'replanned-preflight' };
  const overridePreflight = { ok: false, code: 'agent_cli_not_found', deterministic: true, message: 'override-preflight' };
  const plan = { resume: { preflight: planPreflight } };

  test('effectiveResumePreflight: the wait override always wins', () => {
    assert.strictEqual(effectiveResumePreflight({ cliHook: { handled: true, preflightOverride: overridePreflight }, rungHook: { restored: true }, plan }), overridePreflight);
    assert.strictEqual(effectiveResumePreflight({ cliHook: { handled: true, result: { plan }, preflightOverride: overridePreflight }, rungHook: {}, plan }), overridePreflight);
  });

  test('effectiveResumePreflight: a re-planned plan reports its OWN preflight (rung restore or CLI re-plan)', () => {
    const replanned = { resume: { preflight: rePlannedPreflight } };
    assert.strictEqual(effectiveResumePreflight({ cliHook: { handled: false }, rungHook: { restored: true }, plan: replanned }), rePlannedPreflight);
    assert.strictEqual(effectiveResumePreflight({ cliHook: { handled: true, result: { plan: replanned } }, rungHook: {}, plan: replanned }), rePlannedPreflight);
  });

  test('effectiveResumePreflight: otherwise the rung hook\'s own preflight, then the plan\'s', () => {
    assert.strictEqual(effectiveResumePreflight({ cliHook: { handled: false }, rungHook: { preflight: rungPreflight }, plan }), rungPreflight);
    assert.strictEqual(effectiveResumePreflight({ cliHook: null, rungHook: null, plan }), planPreflight);
    assert.strictEqual(effectiveResumePreflight({}), undefined);
  });

  test('runAgentCliUpdateHook: one call yields the re-planned result, staleness and the effective preflight', async () => {
    const { bin } = tempBin();
    makeExecutable(bin, 'claude');
    const rerunResult = { status: 'prepared', plan: { resume: { preflight: rePlannedPreflight } } };
    const hook = await runAgentCliUpdateHook({
      plan: { agentType: 'claude', blockReason: { code: 'agent_cli_updating' } },
      rungHook: { preflight: rungPreflight },
      site: 'create',
      sessionId: 'sess-seam',
      rerun: async () => rerunResult,
      record: () => {},
      env: { PATH: bin },
      extraBinDirs: [],
    });

    assert.strictEqual(hook.stale, false);
    assert.strictEqual(hook.result, rerunResult);
    assert.strictEqual(hook.preflight, rePlannedPreflight);
  });

  test('runAgentCliUpdateHook: an untouched plan passes through with the caller\'s own preflight', async () => {
    const hook = await runAgentCliUpdateHook({
      plan: { agentType: 'claude', blockReason: { code: 'missing_claude_transcript' }, resume: { preflight: planPreflight } },
      rungHook: { preflight: rungPreflight },
      site: 'deferred',
      sessionId: 'sess-none',
      rerun: async () => { throw new Error('rerun must not run'); },
      record: () => { throw new Error('record must not run'); },
    });

    assert.deepStrictEqual(hook, { stale: false, result: null, preflight: rungPreflight });
  });

  test('revalidateAgentCliBlock: a foreign code never consults presence and never clears', async () => {
    const calls = [];
    const cleared = await revalidateAgentCliBlock({
      blockedInfo: { code: 'missing_claude_transcript' },
      agentType: 'claude',
      sessionId: 'sess-x',
      clear: (id) => calls.push(['clear', id]),
      record: (...args) => calls.push(['record', ...args]),
      present: async () => { calls.push(['present']); return true; },
    });

    assert.strictEqual(cleared, false);
    assert.deepStrictEqual(calls, [], 'nothing at all is called for another code');
  });

  test('revalidateAgentCliBlock: a still-absent CLI keeps the block and records nothing', async () => {
    const calls = [];
    const cleared = await revalidateAgentCliBlock({
      blockedInfo: { code: 'agent_cli_not_found' },
      agentType: 'claude',
      sessionId: 'sess-y',
      clear: (id) => calls.push(['clear', id]),
      record: (...args) => calls.push(['record', ...args]),
      present: async (agentType) => { calls.push(['present', agentType]); return false; },
    });

    assert.strictEqual(cleared, false);
    assert.deepStrictEqual(calls, [['present', 'claude']]);
  });

  test('revalidateAgentCliBlock: a present CLI clears the block and records the revalidation once', async () => {
    const calls = [];
    const cleared = await revalidateAgentCliBlock({
      blockedInfo: { code: 'agent_cli_not_found' },
      agentType: 'codex',
      sessionId: 'sess-z',
      clear: (id) => calls.push(['clear', id]),
      record: (...args) => calls.push(['record', ...args]),
      present: async (agentType) => { calls.push(['present', agentType]); return true; },
    });

    assert.strictEqual(cleared, true);
    assert.deepStrictEqual(calls, [
      ['present', 'codex'],
      ['clear', 'sess-z'],
      ['record', 'sess-z', 'resume-blocked-revalidated', { code: 'agent_cli_not_found', reason: 'agent_cli_present' }],
    ]);
  });

  test('revalidateAgentCliBlock: a throwing recorder still reports the block as cleared', async () => {
    const cleared = await revalidateAgentCliBlock({
      blockedInfo: { code: 'agent_cli_not_found' },
      agentType: 'claude',
      sessionId: 'sess-w',
      clear: () => {},
      record: () => { throw new Error('diagnostic store unavailable'); },
      present: async () => true,
    });

    assert.strictEqual(cleared, true);
  });

  test('revalidateAgentCliBlock: no blocked info at all is a no-op', async () => {
    assert.strictEqual(await revalidateAgentCliBlock({ blockedInfo: null, present: async () => true }), false);
    assert.strictEqual(await revalidateAgentCliBlock(), false);
  });
});

// A launch command that is momentarily unresolvable (an agent CLI auto-update swaps its symlink away)
// is detected BEFORE spawning: node-pty does not throw for it (the forked child prints `execvp(3)
// failed` and exits 1), so a caller that only watches onExit silently loses the lane. This resolves
// the command, waits once (~2 s), re-resolves, and reports a still-missing command so the caller's
// EXISTING spawn-failed catch surfaces a real launch failure.
describe('waitForLaunchCommand (auto-update window)', () => {
  test('a command that resolves now is ok with NO sleep at all', async () => {
    const sleeps = [];
    const result = await waitForLaunchCommand('/opt/cli/fake-cli', { PATH: '/nowhere' }, {
      exists: (file) => file === '/opt/cli/fake-cli',
      sleep: (ms) => { sleeps.push(ms); return Promise.resolve(); },
    });
    assert.deepEqual(result, { ok: true });
    assert.deepEqual(sleeps, [], 'a resolved command must never wait');
  });

  test('missing on the first check, present on the second: ok after exactly one retry wait', async () => {
    const sleeps = [];
    const checked = [];
    const result = await waitForLaunchCommand('/opt/cli/fake-cli', {}, {
      exists: (file) => { checked.push(file); return checked.length > 1; },
      sleep: (ms) => { sleeps.push(ms); return Promise.resolve(); },
    });
    assert.equal(result.ok, true);
    assert.equal(checked.length, 2, 'exactly one re-check');
    assert.deepEqual(sleeps, [LAUNCH_COMMAND_RETRY_WAIT_MS], 'the wait is the module default (2 s)');
    assert.ok(Number.isFinite(result.waitedMs));
  });

  test('still missing after the wait: ok:false with the launch-command detail, never a second wait', async () => {
    const sleeps = [];
    const result = await waitForLaunchCommand('/opt/cli/fake-cli', {}, {
      exists: () => false,
      sleep: (ms) => { sleeps.push(ms); return Promise.resolve(); },
    });
    assert.equal(result.ok, false);
    assert.equal(result.detail, 'launch command not found: /opt/cli/fake-cli');
    assert.deepEqual(sleeps, [LAUNCH_COMMAND_RETRY_WAIT_MS], 'one wait, then report — no loop');
  });

  test('a bare name is looked up on env.PATH, and falls back to process.env.PATH', async () => {
    const seen = [];
    const onPath = await waitForLaunchCommand('fake-cli', { PATH: ['/one', '/two'].join(path.delimiter) }, {
      exists: (file) => { seen.push(file); return file === path.join('/two', 'fake-cli'); },
      sleep: () => { throw new Error('must not sleep'); },
    });
    assert.equal(onPath.ok, true);
    assert.deepEqual(seen, [path.join('/one', 'fake-cli'), path.join('/two', 'fake-cli')], 'PATH order, first hit wins');

    const fallback = [];
    const noPathEnv = await waitForLaunchCommand('fake-cli', {}, {
      exists: (file) => { fallback.push(file); return true; },
      sleep: () => { throw new Error('must not sleep'); },
    });
    assert.equal(noPathEnv.ok, true);
    const hostPath = String(process.env.PATH || '').split(path.delimiter).filter((dir) => dir.length > 0);
    assert.deepEqual(fallback, hostPath.length ? [path.join(hostPath[0], 'fake-cli')] : []);
  });

  test('the default predicate is the real X_OK check: the running node binary resolves, a non-executable file does not', async () => {
    // No injected `exists`: this drives the module's own fs.promises.access(X_OK) predicate against paths
    // that already exist on the host, so the test needs no temp directory of its own.
    assert.deepEqual(await waitForLaunchCommand(process.execPath, {}), { ok: true }, 'X_OK on the running node binary');

    // This test file exists (git mode 0644) but has no execute bit, so X_OK — not F_OK — is what rejects it.
    const sleeps = [];
    const notExecutable = await waitForLaunchCommand(__filename, {}, {
      sleep: (ms) => { sleeps.push(ms); return Promise.resolve(); },
    });
    assert.equal(notExecutable.ok, false, 'an existing but non-executable file is not a launch command');
    assert.equal(notExecutable.detail, `launch command not found: ${__filename}`);
    assert.deepEqual(sleeps, [LAUNCH_COMMAND_RETRY_WAIT_MS]);
  });
});
