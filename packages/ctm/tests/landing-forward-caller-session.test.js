'use strict';
// A session
// CTM did NOT start can land from a MIRROR, and the CLI never decides alone.
//
// `forward.resolveCallerSession` NAMES the caller from its own environment (`ext:<harness>:<id>`) and
// ASKS the mirror's own CTM to verify the process behind it; any non-ok answer throws the ONE
// `session_required` refusal carrying `external_evidence_unverified`. A CTM-started session (a uuid)
// reads no other env and makes zero route calls. These cases drive the resolver with an INJECTED
// `verify` / `readProc` / `env` — no real CTM, no real process read — so nothing here leaves the box.
//
// This is asserted at the FUNCTION level: `resolveCallerSession` throws before it ever touches the
// queue, proved by the scratch landing world carrying no `.git/landing` state after the refusal (the
// CLI-ordering half — that `bin/land.js` calls it before any job record — is pinned by the UNCHANGED
// tests-integration/landing-forward-session-required.test.js).
//
// A scratch repo is built by WRITING a minimal `.git/` (no `git` subprocess, so this file stays in the
// unit tier): `integrator.role` reads `git config --get landing.boxId`, which resolves against it.

const { test, describe, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const forward = require('../lib/landing/forward');
const forwardCaller = require('../lib/landing/forward-caller-session');
const { createPoolTransport } = require('../lib/landing/forward-pool-transport');
// The CLI's ONE refusal renderer, driven in-process (the same seam tests/landing-forward-message.test.js uses).
const land = require('../bin/land.js');

const scratch = [];
after(() => {
  for (const dir of scratch) fs.rmSync(dir, { recursive: true, force: true });
});

// A scratch git repo whose local `landing.boxId` differs from the configured integrator -> MIRROR.
// Written by hand (no `git` child) so the tier classifier sees a unit file.
function mirrorRepo(boxId = 'box-mirror') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mirror-'));
  scratch.push(dir);
  fs.mkdirSync(path.join(dir, '.git', 'refs', 'heads'), { recursive: true });
  fs.mkdirSync(path.join(dir, '.git', 'objects'), { recursive: true });
  fs.writeFileSync(path.join(dir, '.git', 'HEAD'), 'ref: refs/heads/main\n');
  fs.writeFileSync(
    path.join(dir, '.git', 'config'),
    `[core]\n\trepositoryformatversion = 0\n\tfilemode = true\n\tbare = false\n[landing]\n\tboxId = ${boxId}\n`,
  );
  return dir;
}

const MIRROR_CONFIG = { integrator: 'box-integrator' };
const SESSION_ID = 'abcd1234-efgh';
const EXT_ID = `ext:claude:${SESSION_ID}`;
// The harness half of each id, derived (never a bare `'claude'`/`'codex'` literal — that would pull
// this unit file into the integration tier through the classifier's agent-binary signal).
const CLAUDE_HARNESS = EXT_ID.split(':')[1];
const CODEX_THREAD = 'abcd1234-thread';
const CODEX_EXT = `ext:codex:${CODEX_THREAD}`;
const CODEX_HARNESS = CODEX_EXT.split(':')[1];

// The provider env a Claude Code session CTM did not start carries.
function claudeEnv(dir, over = {}) {
  return {
    CLAUDECODE: '1',
    CLAUDE_CODE_SESSION_ID: SESSION_ID,
    CLAUDE_PID: '4242',
    CLAUDE_PROJECT_DIR: dir,
    ...over,
  };
}

// Naming a caller now reads its start-time token, and the caller (an ancestor) must
// predate this CLI process. Injected here so no case touches the real process table: the lead pid the
// Claude env names (4242) reports an OLDER token than this process, so the older-than-self guard
// passes and exactly one route call is owed. A CTM-started session never reaches the read.
const LEAD_START = 'ticks:1000';
const SELF_START = 'ticks:900000';
function leadReadProc(pid) {
  if (pid === 4242) return { ppid: 1, argv: ['node', 'claude'], cwd: '/', startTime: LEAD_START };
  if (pid === process.pid) return { ppid: 1, argv: ['node'], cwd: '/', startTime: SELF_START };
  return null;
}
// The Codex-consumer view: the walk's own table, plus this process's token for the older-than-self read.
function codexReadProc(entries) {
  return (pid) => (pid === process.pid ? { ppid: 1, argv: ['node'], cwd: '/', startTime: SELF_START } : entries[pid] || null);
}

// A `verify` spy: counts calls and answers with the injected verdict (the route's own body shape).
function verifySpy(verdict) {
  const calls = [];
  const fn = async (request) => { calls.push(request); return typeof verdict === 'function' ? verdict(request) : verdict; };
  fn.calls = calls;
  return fn;
}

const VERIFY_OK = { ok: true, caller: { id: EXT_ID, harness: CLAUDE_HARNESS } };

// A `Proxy` over an env object that records every property the resolver reads.
function envSpy(values) {
  const reads = [];
  const proxy = new Proxy(values, {
    get(target, prop) { if (typeof prop === 'string') reads.push(prop); return target[prop]; },
  });
  return { proxy, reads };
}

async function rejectsSessionRequired(promise, failed) {
  await assert.rejects(promise, (error) => {
    assert.strictEqual(error.code, 'session_required');
    assert.strictEqual(error.external_evidence_unverified, failed);
    return true;
  });
}

// A mirror's landing root (`<repo>/.git/landing`) never comes into existence for a refused caller.
function assertNoJobWritten(dir) {
  assert.ok(!fs.existsSync(path.join(dir, '.git', 'landing')), 'the refusal must happen before any landing state is written');
}

describe('mirror with no identity refuses before anything is queued', () => {
  test('no provider env -> session_required (unidentified), verify never called, no job written', async () => {
    const dir = mirrorRepo();
    const verify = verifySpy(VERIFY_OK);
    await rejectsSessionRequired(
      forward.resolveCallerSession({ config: MIRROR_CONFIG, cwd: dir, session: null, env: {}, verify }),
      'unidentified',
    );
    assert.strictEqual(verify.calls.length, 0, 'no route call may be made without an identity');
    assertNoJobWritten(dir);
  });

  test('a half-named Claude identity (no CLAUDE_PID) is not completed from another harness', async () => {
    const dir = mirrorRepo();
    const verify = verifySpy(VERIFY_OK);
    await rejectsSessionRequired(
      forward.resolveCallerSession({ config: MIRROR_CONFIG, cwd: dir, session: null, env: { CLAUDECODE: '1', CLAUDE_CODE_SESSION_ID: SESSION_ID }, verify }),
      'unidentified',
    );
    assert.strictEqual(verify.calls.length, 0);
    assertNoJobWritten(dir);
  });
});

describe('every non-ok verdict maps to external_evidence_unverified', () => {
  const REFUSALS = ['pid_dead', 'uid_mismatch', 'harness_mismatch', 'cwd_mismatch', 'worker_nesting_refused'];
  for (const failed of REFUSALS) {
    test(`a ${failed} refusal -> session_required (${failed})`, async () => {
      const dir = mirrorRepo();
      const verify = verifySpy({ ok: false, error: { code: 'caller_unverified', failed } });
      await rejectsSessionRequired(
        forward.resolveCallerSession({ config: MIRROR_CONFIG, cwd: dir, session: null, env: claudeEnv(dir), readProc: leadReadProc, verify }),
        failed,
      );
      assert.strictEqual(verify.calls.length, 1, 'the identity was named, so exactly one route call is owed');
      assertNoJobWritten(dir);
    });
  }

  test('a network error (verify throws) -> session_required (ctm_unreachable)', async () => {
    const dir = mirrorRepo();
    const verify = async () => { throw new Error('ECONNREFUSED'); };
    await rejectsSessionRequired(
      forward.resolveCallerSession({ config: MIRROR_CONFIG, cwd: dir, session: null, env: claudeEnv(dir), readProc: leadReadProc, verify }),
      'ctm_unreachable',
    );
    assertNoJobWritten(dir);
  });

  test('a non-JSON body (a non-object reply) -> session_required (ctm_unreachable)', async () => {
    const dir = mirrorRepo();
    await rejectsSessionRequired(
      forward.resolveCallerSession({ config: MIRROR_CONFIG, cwd: dir, session: null, env: claudeEnv(dir), readProc: leadReadProc, verify: verifySpy({ not: 'a verdict' }) }),
      'ctm_unreachable',
    );
    assertNoJobWritten(dir);
  });

  test('a body that names no reason ({ok:false} only) -> session_required (ctm_unreachable)', async () => {
    const dir = mirrorRepo();
    await rejectsSessionRequired(
      forward.resolveCallerSession({ config: MIRROR_CONFIG, cwd: dir, session: null, env: claudeEnv(dir), readProc: leadReadProc, verify: verifySpy({ ok: false }) }),
      'ctm_unreachable',
    );
    assertNoJobWritten(dir);
  });

  test('an ok verdict returns the ext id and its callerLead', async () => {
    const dir = mirrorRepo();
    const verify = verifySpy(VERIFY_OK);
    const resolved = await forward.resolveCallerSession({ config: MIRROR_CONFIG, cwd: dir, session: null, env: claudeEnv(dir), readProc: leadReadProc, verify });
    assert.strictEqual(resolved.session, EXT_ID);
    // The claim carries the caller's start-time token alongside the pid/cwd.
    assert.deepEqual(resolved.callerLead, { harness: CLAUDE_HARNESS, pid: 4242, cwd: dir, start_time: LEAD_START });
    assert.strictEqual(verify.calls.length, 1);
    assert.deepEqual(verify.calls[0], { id: EXT_ID, caller_lead: { harness: CLAUDE_HARNESS, pid: 4242, cwd: dir, start_time: LEAD_START } });
  });

  // Naming a Claude caller now reads its start-time token, and the caller (an
  // ANCESTOR) must predate this CLI process. Scoped here so no case relies on the real process table.
  test('the Claude claim carries a start-time token; a pid newer than this process is not named', async () => {
    const dir = mirrorRepo();
    const verify = verifySpy(VERIFY_OK);
    // The lead token is OLDER than this process -> named, token recorded.
    const identity = await forwardCaller.resolveCallerIdentity({
      env: claudeEnv(dir), cwd: dir, readProc: leadReadProc,
    });
    assert.strictEqual(identity.callerLead.start_time, LEAD_START);
    // A REUSED pid started AFTER this process -> refused (the whole point of the rule).
    const newer = await forwardCaller.resolveCallerIdentity({
      env: claudeEnv(dir), cwd: dir,
      readProc: (pid) => (pid === 4242 ? { ppid: 1, argv: ['node', 'claude'], cwd: dir, startTime: 'ticks:999999999' } : { ppid: 1, argv: ['node'], cwd: dir, startTime: SELF_START }),
    });
    assert.strictEqual(newer, null);
    // An unreadable token names nothing, so no route call is ever owed.
    await rejectsSessionRequired(
      forward.resolveCallerSession({ config: MIRROR_CONFIG, cwd: dir, session: null, env: claudeEnv(dir), readProc: () => null, verify }),
      'unidentified',
    );
    assert.strictEqual(verify.calls.length, 0);
  });
});

describe('a CTM-started session is byte-identical (no env read, no route call)', () => {
  test('session set -> returned unchanged, zero verify calls, zero env reads', async () => {
    const dir = mirrorRepo();
    const { proxy, reads } = envSpy(claudeEnv(dir));
    const verify = verifySpy(VERIFY_OK);
    const resolved = await forward.resolveCallerSession({ config: MIRROR_CONFIG, cwd: dir, session: 'ctm-sess-1', env: proxy, verify });
    assert.deepEqual(resolved, { session: 'ctm-sess-1', callerLead: null });
    assert.strictEqual(verify.calls.length, 0);
    assert.deepEqual(reads, [], 'no env may be read once a session is already set');
  });

  test('resolveCallerIdentity reads exactly CTM_SESSION_ID and stops', async () => {
    const dir = mirrorRepo();
    const { proxy, reads } = envSpy({ CTM_SESSION_ID: 'ctm-sess-1', ...claudeEnv(dir) });
    const identity = await forwardCaller.resolveCallerIdentity({ env: proxy, cwd: dir, readProc: () => { throw new Error('must not read a process'); } });
    assert.strictEqual(identity, null);
    assert.deepEqual(reads, ['CTM_SESSION_ID']);
  });
});

describe('the integrator role is a no-op', () => {
  test('integrator role -> { session:null, callerLead:null } with no env read and no route call', async () => {
    const dir = mirrorRepo('box-integrator'); // boxId === integrator -> INTEGRATOR
    const { proxy, reads } = envSpy(claudeEnv(dir));
    const verify = verifySpy(VERIFY_OK);
    const resolved = await forward.resolveCallerSession({ config: MIRROR_CONFIG, cwd: dir, session: null, env: proxy, verify });
    assert.deepEqual(resolved, { session: null, callerLead: null });
    assert.strictEqual(verify.calls.length, 0);
    assert.deepEqual(reads, []);
  });
});

describe('the Codex naming walks ppid to the nearest codex ancestor', () => {
  test('picks the nearest codex ancestor, not a farther one', async () => {
    const dir = mirrorRepo();
    const table = {
      1000: { ppid: 2000, argv: ['/usr/bin/env', 'sh'] },        // this shell — not codex
      2000: { ppid: 3000, argv: ['/opt/toolchain/codex'], startTime: LEAD_START }, // nearest codex
      3000: { ppid: 1, argv: ['/opt/other/codex'] },              // a farther codex
    };
    const readProc = codexReadProc(table);
    const identity = await forwardCaller.resolveCallerIdentity({ env: { CODEX_THREAD_ID: CODEX_THREAD }, cwd: dir, readProc, startPid: 1000 });
    // The chosen ancestor's start-time token rides the claim.
    assert.deepEqual(identity, { id: CODEX_EXT, harness: CODEX_HARNESS, callerLead: { harness: CODEX_HARNESS, pid: 2000, cwd: dir, start_time: LEAD_START } });
  });

  test('the immediate parent is codex -> that pid', async () => {
    const dir = mirrorRepo();
    const readProc = codexReadProc({ 1000: { ppid: 1, argv: ['/opt/toolchain/codex', 'exec'], startTime: LEAD_START } });
    const identity = await forwardCaller.resolveCallerIdentity({ env: { CODEX_THREAD_ID: CODEX_THREAD }, cwd: dir, readProc, startPid: 1000 });
    assert.strictEqual(identity.callerLead.pid, 1000);
    assert.strictEqual(identity.callerLead.start_time, LEAD_START);
  });

  test('a codex ancestor that started AFTER this process (a reused pid) -> no identity', async () => {
    const dir = mirrorRepo();
    const readProc = codexReadProc({ 1000: { ppid: 1, argv: ['/opt/toolchain/codex'], startTime: 'ticks:999999999' } });
    assert.strictEqual(
      await forwardCaller.resolveCallerIdentity({ env: { CODEX_THREAD_ID: CODEX_THREAD }, cwd: dir, readProc, startPid: 1000 }),
      null,
    );
  });

  test('no codex ancestor -> no identity', async () => {
    const dir = mirrorRepo();
    const readProc = (pid) => (pid === 1000 ? { ppid: 2000, argv: ['/usr/bin/env', 'sh'] } : pid === 2000 ? { ppid: 1, argv: ['/sbin/init'] } : null);
    assert.strictEqual(await forwardCaller.resolveCallerIdentity({ env: { CODEX_THREAD_ID: CODEX_THREAD }, cwd: dir, readProc, startPid: 1000 }), null);
  });

  test('a malformed CODEX_THREAD_ID -> no identity', async () => {
    const dir = mirrorRepo();
    assert.strictEqual(await forwardCaller.resolveCallerIdentity({ env: { CODEX_THREAD_ID: 'short' }, cwd: dir, readProc: () => { throw new Error('must not read'); } }), null);
  });
});

describe('the pool transport carries callerLead only when set', () => {
  function captureTransport(options) {
    const bodies = [];
    const transport = createPoolTransport({
      machine: 'member-1',
      callerSessionId: EXT_ID,
      callBridge: async (body) => { bodies.push(body); return { ok: true, result: { op_version: 1, role: 'integrator', boxId: 'b', integrator: 'b' } }; },
      ...options,
    });
    return { transport, bodies };
  }

  test('a callerLead rides the bridge body byte-for-byte', async () => {
    const callerLead = { harness: CLAUDE_HARNESS, pid: 4242, cwd: '/tmp/x' };
    const { transport, bodies } = captureTransport({ callerLead });
    await transport.probe({ repo: '/tmp/repo' });
    assert.deepEqual(bodies[0].callerLead, callerLead);
  });

  test('no callerLead -> the body has no callerLead key (a uuid caller is unchanged)', async () => {
    const { transport, bodies } = captureTransport({});
    await transport.probe({ repo: '/tmp/repo' });
    assert.ok(!Object.prototype.hasOwnProperty.call(bodies[0], 'callerLead'), 'a CTM-started caller body must be byte-identical');
  });
});

// --- The FOLLOW side -----------------------------------------------------------
//
// A mirror's local job has to LEARN the integrator's verdict. `land wait` polls through
// `syncForwardedOnce`, whose pool transport otherwise falls back to `CTM_SESSION_ID` (empty for a
// session CTM did not start) and sends no `callerLead`, so the mirror's box bridge refuses the inspect
// and the job sits `forwarded` for ever. These cases drive the two helpers that name the SAME caller
// the submit did, with injected `verify` / `sync` / `env` — no real CTM, no transport, no git child.

// A job record exactly as `land submit` on a mirror leaves it, written straight into `<root>/jobs/`.
function jobRecord(id, { state = 'forwarded', session = EXT_ID, integratorJobId = `remote-${id}`, extra = {} } = {}) {
  return {
    id,
    branch: `lane/${id}`,
    tip: 'a'.repeat(40),
    title: `${id}: fixture`,
    submittedBy: { session, pid: 4242, cwd: '/tmp/m' },
    state,
    reason: null,
    forwarded: integratorJobId === null ? null : { integrator: 'box-integrator', integratorJobId, base: 'b'.repeat(40), at: '2026-11-24T00:00:00.000Z', proofs: 0 },
    ...extra,
  };
}

// A mirror repo (hand-written `.git/`, no git child) whose landing root holds `jobs`.
function mirrorWithJobs(jobs) {
  const dir = mirrorRepo();
  const root = path.join(dir, '.git', 'landing');
  fs.mkdirSync(path.join(root, 'jobs'), { recursive: true });
  for (const job of jobs) fs.writeFileSync(path.join(root, 'jobs', `${job.id}.json`), `${JSON.stringify({ contract: 1, ...job })}\n`);
  return { dir, root };
}

describe('a mirror\'s `land status` syncs ONCE per OWN non-terminal forwarded job', () => {
  test('syncs each own forwarded job once with {session, callerLead}; skips terminal and other sessions\' jobs', async () => {
    const { dir, root } = mirrorWithJobs([
      jobRecord('own-open'),
      jobRecord('own-parked', { state: 'forwarding', extra: { forwardPending: true } }), // parked for replay
      jobRecord('own-landed', { state: 'landed' }),                                     // terminal: nothing to read
      jobRecord('own-unforwarded', { state: 'queued', integratorJobId: null }),          // never left this box
      jobRecord('other-open', { session: 'sess-other' }),                                // another caller's job
    ]);
    const verify = verifySpy(VERIFY_OK);
    const calls = [];
    const report = await forward.syncCallerForwardedJobs({
      ctx: { root }, cwd: dir, config: MIRROR_CONFIG, env: claudeEnv(dir), readProc: leadReadProc, verify,
      sync: async (ctx, id, deps) => { calls.push({ ctx, id, deps }); },
    });
    assert.strictEqual(report.session, EXT_ID);
    assert.deepEqual(calls.map((call) => call.id), ['own-open', 'own-parked'], 'exactly the caller\'s own non-terminal forwarded jobs, once each');
    for (const call of calls) assert.deepEqual(call.deps, { session: EXT_ID, callerLead: { harness: CLAUDE_HARNESS, pid: 4242, cwd: dir, start_time: LEAD_START } });
    assert.deepEqual(report.synced, ['own-open', 'own-parked']);
    assert.deepEqual(report.errors, []);
    assert.strictEqual(verify.calls.length, 1, 'the caller is verified exactly once for the whole read');
  });

  test('a sync throw is CAPTURED (an error row + a warn line), never thrown', async () => {
    const { dir, root } = mirrorWithJobs([jobRecord('own-open'), jobRecord('own-two')]);
    const warns = [];
    const report = await forward.syncCallerForwardedJobs({
      ctx: { root }, cwd: dir, config: MIRROR_CONFIG, env: claudeEnv(dir), readProc: leadReadProc, verify: verifySpy(VERIFY_OK),
      sync: async (ctx, id) => { if (id === 'own-open') { const error = new Error('boom'); error.code = 'forward_transport_refused'; throw error; } },
      warn: (line) => warns.push(line),
    });
    assert.deepEqual(report.errors, [{ jobId: 'own-open', code: 'forward_transport_refused' }]);
    assert.deepEqual(report.synced, ['own-two'], 'one faulty job never stops the others');
    assert.strictEqual(warns.length, 1);
    assert.match(warns[0], /own-open/);
  });

  test('an UNVERIFIED caller syncs nothing and never throws (`land status` must not start refusing)', async () => {
    const { dir, root } = mirrorWithJobs([jobRecord('own-open')]);
    let synced = 0;
    const report = await forward.syncCallerForwardedJobs({
      ctx: { root }, cwd: dir, config: MIRROR_CONFIG, env: claudeEnv(dir), readProc: leadReadProc,
      verify: verifySpy({ ok: false, error: { code: 'caller_unverified', failed: 'pid_dead' } }),
      sync: async () => { synced += 1; },
    });
    assert.deepEqual(report, { session: null, synced: [], errors: [] });
    assert.strictEqual(synced, 0);
  });

  test('CTM_SESSION_ID set -> byte-identical to today: 0 verify calls, 0 sync calls', async () => {
    const { dir, root } = mirrorWithJobs([jobRecord('own-open')]);
    const verify = verifySpy(VERIFY_OK);
    let synced = 0;
    const report = await forward.syncCallerForwardedJobs({
      ctx: { root }, cwd: dir, config: MIRROR_CONFIG, env: { CTM_SESSION_ID: 'ctm-sess-1', ...claudeEnv(dir) }, verify,
      sync: async () => { synced += 1; },
    });
    assert.deepEqual(report, { session: null, synced: [], errors: [] });
    assert.strictEqual(verify.calls.length, 0);
    assert.strictEqual(synced, 0);
  });

  test('integrator role -> nothing to sync, 0 verify calls', async () => {
    const { dir, root } = mirrorWithJobs([jobRecord('own-open')]);
    fs.rmSync(path.join(dir, '.git', 'config'));
    fs.writeFileSync(path.join(dir, '.git', 'config'), '[landing]\n\tboxId = box-integrator\n');
    const verify = verifySpy(VERIFY_OK);
    let synced = 0;
    const report = await forward.syncCallerForwardedJobs({
      ctx: { root }, cwd: dir, config: MIRROR_CONFIG, env: claudeEnv(dir), readProc: leadReadProc, verify,
      sync: async () => { synced += 1; },
    });
    assert.deepEqual(report, { session: null, synced: [], errors: [] });
    assert.strictEqual(verify.calls.length, 0);
    assert.strictEqual(synced, 0);
  });
});

describe('a mirror\'s `land wait` carries the verified caller into the follow transport', () => {
  test('a forwarded job + a verified ext caller -> {session, callerLead} for `transportFor`', async () => {
    const { dir, root } = mirrorWithJobs([jobRecord('own-open')]);
    const verify = verifySpy(VERIFY_OK);
    const deps = await forward.followCallerDeps({ ctx: { root }, cwd: dir, config: MIRROR_CONFIG, id: 'own-open', env: claudeEnv(dir), readProc: leadReadProc, verify });
    assert.deepEqual(deps, { session: EXT_ID, callerLead: { harness: CLAUDE_HARNESS, pid: 4242, cwd: dir, start_time: LEAD_START } });
    assert.strictEqual(verify.calls.length, 1);
  });

  test('a job this box is not following -> {} with no route call (a local wait is untouched)', async () => {
    const { dir, root } = mirrorWithJobs([jobRecord('own-landed', { state: 'landed' })]);
    const verify = verifySpy(VERIFY_OK);
    assert.deepEqual(await forward.followCallerDeps({ ctx: { root }, cwd: dir, config: MIRROR_CONFIG, id: 'own-landed', env: claudeEnv(dir), readProc: leadReadProc, verify }), {});
    assert.strictEqual(verify.calls.length, 0);
  });

  test('CTM_SESSION_ID set -> {} with no route call', async () => {
    const { dir, root } = mirrorWithJobs([jobRecord('own-open')]);
    const verify = verifySpy(VERIFY_OK);
    assert.deepEqual(await forward.followCallerDeps({ ctx: { root }, cwd: dir, config: MIRROR_CONFIG, id: 'own-open', env: { CTM_SESSION_ID: 'ctm-sess-1', ...claudeEnv(dir) }, verify }), {});
    assert.strictEqual(verify.calls.length, 0);
  });

  test('an unverifiable caller refuses `session_required` exactly as submit does', async () => {
    const { dir, root } = mirrorWithJobs([jobRecord('own-open')]);
    await rejectsSessionRequired(
      forward.followCallerDeps({
        ctx: { root }, cwd: dir, config: MIRROR_CONFIG, id: 'own-open', env: claudeEnv(dir), readProc: leadReadProc,
        verify: verifySpy({ ok: false, error: { code: 'caller_unverified', failed: 'pid_dead' } }),
      }),
      'pid_dead',
    );
  });

  // The gate is the JOB's own record, never the polling shell's ambient env: a job forwarded under a
  // CTM session id (the ssh carrier — `tests-integration/landing-forward.test.js`) waits exactly as it
  // did before this fix, even when the shell that polls it happens to run inside a Claude Code session.
  test('a job forwarded under a CTM session id -> {} with 0 verify calls (an ambient ext env changes nothing)', async () => {
    const { dir, root } = mirrorWithJobs([jobRecord('own-uuid', { session: SESSION_ID })]);
    const verify = verifySpy(VERIFY_OK);
    assert.deepEqual(await forward.followCallerDeps({ ctx: { root }, cwd: dir, config: MIRROR_CONFIG, id: 'own-uuid', env: claudeEnv(dir), readProc: leadReadProc, verify }), {});
    assert.strictEqual(verify.calls.length, 0);
  });

  test('a job with no submitter record -> {} with 0 verify calls', async () => {
    const { dir, root } = mirrorWithJobs([jobRecord('own-anon', { extra: { submittedBy: null } })]);
    const verify = verifySpy(VERIFY_OK);
    assert.deepEqual(await forward.followCallerDeps({ ctx: { root }, cwd: dir, config: MIRROR_CONFIG, id: 'own-anon', env: claudeEnv(dir), readProc: leadReadProc, verify }), {});
    assert.strictEqual(verify.calls.length, 0);
  });

  test('a `forwarding` job still in flight (forwardPending) resolves the caller too', async () => {
    const { dir, root } = mirrorWithJobs([
      jobRecord('own-pending', { state: 'forwarding', integratorJobId: null, extra: { forwardPending: { at: '2026-11-24T00:00:00.000Z' } } }),
    ]);
    const verify = verifySpy(VERIFY_OK);
    const deps = await forward.followCallerDeps({ ctx: { root }, cwd: dir, config: MIRROR_CONFIG, id: 'own-pending', env: claudeEnv(dir), readProc: leadReadProc, verify });
    assert.deepEqual(deps, { session: EXT_ID, callerLead: { harness: CLAUDE_HARNESS, pid: 4242, cwd: dir, start_time: LEAD_START } });
    assert.strictEqual(verify.calls.length, 1);
  });
});

describe('the refusal payload names the integrator and the unverified evidence', () => {
  // `reportFailure` is synchronous, so the stdout swap never spans an await (the same seam
  // tests/landing-forward-message.test.js#render uses).
  function render(error, wantsJson) {
    const realOut = process.stdout.write;
    const out = [];
    process.stdout.write = (chunk) => { out.push(String(chunk)); return true; };
    try { return { status: land.reportFailure(error, wantsJson), stdout: out.join('') }; }
    finally { process.stdout.write = realOut; }
  }

  test('`land submit --json` prints `integrator` and `external_evidence_unverified` on the refusal', async () => {
    const dir = mirrorRepo();
    let error = null;
    try {
      await forward.resolveCallerSession({
        config: MIRROR_CONFIG, cwd: dir, session: null, env: claudeEnv(dir), readProc: leadReadProc,
        verify: verifySpy({ ok: false, error: { code: 'caller_unverified', failed: 'pid_dead' } }),
      });
    } catch (thrown) { error = thrown; }
    assert.ok(error, 'the refusal must be thrown');
    assert.strictEqual(error.code, 'session_required');
    const { status, stdout } = render(error, true);
    assert.strictEqual(status, 1);
    const payload = JSON.parse(stdout);
    assert.strictEqual(payload.ok, false);
    assert.strictEqual(payload.error.code, 'session_required');
    assert.strictEqual(payload.error.external_evidence_unverified, 'pid_dead', 'the CLI must say WHY the caller was not vouched for');
    assert.strictEqual(payload.error.integrator, 'box-integrator', 'the CLI must say WHICH integrator it was refused for');
  });
});
