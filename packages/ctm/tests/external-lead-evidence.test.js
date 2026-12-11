'use strict';

// The ext: lead identity, its evidence verifier, the Claude posture reader, and the
// resolver swap. These are the module-level pins; the route/create seams are
// in tests/delegate-worker-external-lead.test.js.

const { test, describe, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const {
  EXTERNAL_LEAD_ID_RE,
  parseExternalLeadId,
  isLoopbackRemote,
  verifyExternalLeadEvidence,
  readExternalClaudePosture,
  resolveDelegateLead,
  defaultProc,
} = require('../lib/session-create/external-lead');
const { workerSandboxArgs } = require('../lib/session-create/worker-launch-sandbox');

const tempDirs = [];
function makeTempDir(prefix) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  tempDirs.push(dir);
  return dir;
}

after(() => {
  for (const dir of tempDirs) {
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* best-effort */ }
  }
});

// ── The one shape an external lead id can take ─────────────────────────────────────────────
describe('parseExternalLeadId', () => {
  test('accepts ext:<harness>:<id> for claude and codex with an 8+ char provider id', () => {
    assert.deepEqual(parseExternalLeadId('ext:claude:abcdefgh'), { harness: 'claude', providerId: 'abcdefgh' });
    assert.deepEqual(parseExternalLeadId('ext:codex:01929f00-1234'), { harness: 'codex', providerId: '01929f00-1234' });
    assert.equal(EXTERNAL_LEAD_ID_RE.test('ext:claude:abcdefgh'), true);
  });

  test('refuses a wrong harness, a short id, a leading dash and an extra colon', () => {
    assert.equal(parseExternalLeadId('ext:gemini:abcdefgh'), null, 'only claude|codex');
    assert.equal(parseExternalLeadId('ext:claude:abcdefg'), null, 'shorter than 8 is refused');
    assert.equal(parseExternalLeadId('ext:claude:-abcdefgh'), null, 'must start alphanumeric');
    assert.equal(parseExternalLeadId('claude:abcdefgh'), null);
    assert.equal(parseExternalLeadId(''), null);
    assert.equal(parseExternalLeadId(null), null);
  });
});

// ── loopback-only ──────────────────────────────────────────────────────────────────────────
describe('isLoopbackRemote', () => {
  test('true for the three loopback spellings, false for LAN/null', () => {
    for (const address of ['127.0.0.1', '::1', '::ffff:127.0.0.1']) {
      assert.equal(isLoopbackRemote({ socket: { remoteAddress: address } }), true, address);
    }
    assert.equal(isLoopbackRemote({ socket: { remoteAddress: '10.0.0.5' } }), false);
    assert.equal(isLoopbackRemote({ socket: {} }), false);
    assert.equal(isLoopbackRemote({}), false);
    assert.equal(isLoopbackRemote(null), false);
  });
});

// ── The evidence verifier, with an injected proc ───────────────────────────────────────────
// Every live read now carries a start-time token, and every claim must match it.
const START = 'ticks:900';
function fakeProc({ uid = 4242, cwd = '/lead', argv = ['node', 'claude', '-p'], ppid = 1, workerPids = [], startTime = START } = {}) {
  return {
    platform: 'linux',
    currentUserKey: () => uid,
    readProc: (pid) => (pid === 900 ? { uid, ppid, argv, cwd, startTime } : null),
    listWorkerPids: () => new Set(workerPids),
  };
}

describe('verifyExternalLeadEvidence', () => {
  const dir = makeTempDir('ext-lead-');
  const id = 'ext:claude:abcdefgh1234';
  // The one claim shape this suite reuses; `start_time` rides it.
  const claim = (over = {}) => ({ harness: 'claude', pid: 900, cwd: dir, start_time: START, ...over });
  const good = () => ({ id, callerLead: claim(), proc: fakeProc({ cwd: dir }) });

  test('a well-formed, matching claim verifies and reports the lead', async () => {
    const result = await verifyExternalLeadEvidence(good());
    assert.equal(result.ok, true);
    assert.equal(result.lead.harness, 'claude');
    assert.equal(result.lead.pid, 900);
    assert.equal(result.lead.cwd, fs.realpathSync(dir));
    assert.deepEqual(result.lead.argv, ['node', 'claude', '-p']);
    assert.equal(result.lead.start_time, START, 'the verified lead carries the bound token');
  });

  test('each failure maps to caller_unresolved/external_evidence_unverified with its `failed`', async () => {
    // shape -> unreadable
    assert.equal((await verifyExternalLeadEvidence({ id, callerLead: claim({ harness: 'codex' }), proc: fakeProc({ cwd: dir }) })).failed, 'unreadable');
    assert.equal((await verifyExternalLeadEvidence({ id, callerLead: claim({ pid: 1 }), proc: fakeProc({ cwd: dir }) })).failed, 'unreadable', 'pid must be > 1');
    assert.equal((await verifyExternalLeadEvidence({ id, callerLead: claim({ cwd: 'relative' }), proc: fakeProc({ cwd: dir }) })).failed, 'unreadable', 'cwd must be absolute');
    // platform
    const win = { ...good(), proc: { ...fakeProc({ cwd: dir }), platform: 'win32' } };
    assert.equal((await verifyExternalLeadEvidence(win)).failed, 'platform_unsupported');
    // pid_dead
    const dead = await verifyExternalLeadEvidence({ id, callerLead: claim({ pid: 999 }), proc: fakeProc({ cwd: dir }) });
    assert.equal(dead.failed, 'pid_dead');
    // uid_mismatch
    assert.equal((await verifyExternalLeadEvidence({ id, callerLead: claim(), proc: { ...fakeProc({ cwd: dir }), currentUserKey: () => 9999 } })).failed, 'uid_mismatch');
    // start_time_unreadable (the claim names no token -- FAIL CLOSED)
    assert.equal((await verifyExternalLeadEvidence({ id, callerLead: claim({ start_time: undefined }), proc: fakeProc({ cwd: dir }) })).failed, 'start_time_unreadable');
    assert.equal((await verifyExternalLeadEvidence({ id, callerLead: claim({ start_time: null }), proc: fakeProc({ cwd: dir }) })).failed, 'start_time_unreadable');
    assert.equal((await verifyExternalLeadEvidence({ id, callerLead: claim({ start_time: '' }), proc: fakeProc({ cwd: dir }) })).failed, 'start_time_unreadable');
    // start_time_unreadable (the LIVE read cannot produce a token either -- FAIL CLOSED)
    assert.equal((await verifyExternalLeadEvidence({ id, callerLead: claim(), proc: fakeProc({ cwd: dir, startTime: null }) })).failed, 'start_time_unreadable');
    // start_time_mismatch (same pid, a different start time -- the pid-reuse case)
    assert.equal((await verifyExternalLeadEvidence({ id, callerLead: claim({ start_time: 'ticks:899' }), proc: fakeProc({ cwd: dir }) })).failed, 'start_time_mismatch');
    // harness_mismatch (argv says codex, id says claude)
    assert.equal((await verifyExternalLeadEvidence({ id, callerLead: claim(), proc: fakeProc({ cwd: dir, argv: ['node', 'codex', 'exec'] }) })).failed, 'harness_mismatch');
    // cwd_mismatch (process cwd != claimed cwd)
    assert.equal((await verifyExternalLeadEvidence({ id, callerLead: claim({ cwd: os.tmpdir() }), proc: fakeProc({ cwd: dir }) })).failed, 'cwd_mismatch');
    // unreadable (readProc throws)
    const throwing = { ...fakeProc({ cwd: dir }), readProc: () => { throw new Error('EACCES'); } };
    assert.equal((await verifyExternalLeadEvidence({ id, callerLead: claim(), proc: throwing })).failed, 'unreadable');
    // every failure keeps the shared code/reason
    const one = await verifyExternalLeadEvidence({ id, callerLead: claim({ pid: 999 }), proc: fakeProc({ cwd: dir }) });
    assert.equal(one.code, 'caller_unresolved');
    assert.equal(one.reason, 'external_evidence_unverified');
  });

  test('an ancestor pid that is a live worker -> worker_nesting_refused', async () => {
    const proc = {
      platform: 'linux',
      currentUserKey: () => 4242,
      // pid 900 -> ppid 500 (a worker) -> ppid 1
      readProc: (pid) => (pid === 900 ? { uid: 4242, ppid: 500, argv: ['node', 'claude'], cwd: dir, startTime: START } : { uid: 4242, ppid: 1, argv: ['bash'], cwd: '/' }),
      listWorkerPids: () => new Set([500]),
    };
    const result = await verifyExternalLeadEvidence({ id, callerLead: claim(), proc });
    assert.equal(result.ok, false);
    assert.equal(result.code, 'worker_nesting_refused');
  });

  test('the NAMED pid (not just an ancestor) that is a live worker -> worker_nesting_refused', async () => {
    const proc = {
      platform: 'linux',
      currentUserKey: () => 4242,
      // pid 900 is itself a live worker; its parent (ppid 1) is not. It carries the claim's start-time
      // token, so the start-time check passes and the nesting guard is what refuses.
      readProc: (pid) => (pid === 900 ? { uid: 4242, ppid: 1, argv: ['node', 'claude'], cwd: dir, startTime: START } : null),
      listWorkerPids: () => new Set([900]),
    };
    const result = await verifyExternalLeadEvidence({ id, callerLead: claim(), proc });
    assert.equal(result.ok, false);
    assert.equal(result.code, 'worker_nesting_refused');
  });

  test('the ancestor walk stops at a dead pid without failing the check', async () => {
    const proc = {
      platform: 'linux',
      currentUserKey: () => 4242,
      readProc: (pid) => (pid === 900 ? { uid: 4242, ppid: 700, argv: ['node', 'claude'], cwd: dir, startTime: START } : null),
      listWorkerPids: () => new Set(),
    };
    const result = await verifyExternalLeadEvidence({ id, callerLead: claim(), proc });
    assert.equal(result.ok, true);
  });
});

// ── Hardening: an unreadable worker-pid read is `unreadable`, never an empty set ────
// `listWorkerPids` used to swallow a throwing read into an empty set, silently disabling the
// nesting guard (fail open). It now propagates every throw and refuses a deps with no enumerator at all.
describe('hardening: _listWorkerPids never fails open', () => {
  const id = 'ext:claude:abcdefgh1234';
  // The start-time token rides every claim/proc pair here: these cases pin the
  // nesting guard, so each must clear the start_time check first.
  const ST = 'ticks:1';

  test('a throwing listLiveWorkerSessions propagates out of listWorkerPids and reads as unreadable', async () => {
    const deps = { getSession: () => null, dbModule: { listLiveWorkerSessions: () => { throw new Error('EACCES'); } } };
    // The real reader propagates the throw (no empty-set fallback)...
    assert.throws(() => defaultProc(deps).listWorkerPids(), /EACCES/);
    // ...and the verifier maps ANY throwing listWorkerPids() to caller_unresolved/external_evidence_unverified.
    const proc = {
      platform: 'linux',
      currentUserKey: () => 4242,
      readProc: (pid) => (pid === 900 ? { uid: 4242, ppid: 1, argv: ['node', 'claude'], cwd: process.cwd(), startTime: ST } : null),
      listWorkerPids: () => defaultProc(deps).listWorkerPids(),
    };
    const result = await verifyExternalLeadEvidence({ id, callerLead: { harness: 'claude', pid: 900, cwd: process.cwd(), start_time: ST }, proc });
    assert.equal(result.ok, false);
    assert.equal(result.code, 'caller_unresolved');
    assert.equal(result.reason, 'external_evidence_unverified');
    assert.equal(result.failed, 'unreadable');
  });

  test('a throwing getSession also propagates and reads as unreadable', async () => {
    const deps = { getSession: () => { throw new Error('core db closed'); }, dbModule: { listLiveWorkerSessions: () => [{ ctm_session_id: 'w-1' }] } };
    assert.throws(() => defaultProc(deps).listWorkerPids(), /core db closed/);
    const proc = {
      platform: 'linux', currentUserKey: () => 4242,
      readProc: (pid) => (pid === 900 ? { uid: 4242, ppid: 1, argv: ['node', 'claude'], cwd: process.cwd(), startTime: ST } : null),
      listWorkerPids: () => defaultProc(deps).listWorkerPids(),
    };
    assert.equal((await verifyExternalLeadEvidence({ id, callerLead: { harness: 'claude', pid: 900, cwd: process.cwd(), start_time: ST }, proc })).failed, 'unreadable');
  });

  test('a deps with no worker-session enumerator at all throws (no enumerator = unreadable)', async () => {
    for (const deps of [undefined, {}, { dbModule: {} }, { listSessions: 'not a function' }]) {
      assert.throws(() => defaultProc(deps).listWorkerPids(), /no worker-session enumerator/, JSON.stringify(deps));
    }
    const proc = {
      platform: 'linux', currentUserKey: () => 4242,
      readProc: (pid) => (pid === 900 ? { uid: 4242, ppid: 1, argv: ['node', 'claude'], cwd: process.cwd(), startTime: ST } : null),
      listWorkerPids: () => defaultProc({ dbModule: {} }).listWorkerPids(),
    };
    assert.equal((await verifyExternalLeadEvidence({ id, callerLead: { harness: 'claude', pid: 900, cwd: process.cwd(), start_time: ST }, proc })).failed, 'unreadable');
  });

  test('_listWorkerPids reads a live worker row through the REAL defaultProc (its session pid is collected)', () => {
    // The test process's own PARENT is a real live pid; a worker row whose live session carries that
    // pid must land in the set the walk compares against (`getSession(id).pid`).
    const deps = {
      getSession: (sid) => (sid === 'w-1' ? { pid: process.ppid } : null),
      dbModule: { listLiveWorkerSessions: () => [{ ctm_session_id: 'w-1' }] },
    };
    const pids = defaultProc(deps).listWorkerPids();
    assert.ok(pids instanceof Set, 'listWorkerPids returns a Set');
    assert.ok(pids.has(process.ppid), 'the live worker session pid is collected');
    // A listSessions enumerator that reports an agentRole worker is collected too.
    const viaList = defaultProc({ listSessions: () => [{ id: 'w-2', pid: process.ppid, agentRole: 'worker' }], dbModule: {} }).listWorkerPids();
    assert.ok(viaList.has(process.ppid));
  });

  test('a worker pid that is the lead process\'s OWN parent -> worker_nesting_refused (real pid chain)', async () => {
    // The runner argv names no harness, so this reaches step (e) through an injected proc whose argv
    // is faked while the pid CHAIN is real: lead = this process, its parent = the live worker.
    const proc = {
      platform: 'linux',
      currentUserKey: () => process.getuid(),
      readProc: (pid) => (pid === process.pid
        ? { uid: process.getuid(), ppid: process.ppid, argv: ['node', 'claude'], cwd: process.cwd(), startTime: ST }
        : { uid: process.getuid(), ppid: 1, argv: ['init'], cwd: '/' }),
      listWorkerPids: () => new Set([process.ppid]),
    };
    const result = await verifyExternalLeadEvidence({ id, callerLead: { harness: 'claude', pid: process.pid, cwd: process.cwd(), start_time: ST }, proc });
    assert.equal(result.ok, false);
    assert.equal(result.code, 'worker_nesting_refused');
  });
});

// ── (Claude): posture from the lead's own settings layers ────────────────────────────────────
describe('readExternalClaudePosture', () => {
  function writeSettings(dir, rel, value) {
    const file = path.join(dir, rel);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, typeof value === 'string' ? value : JSON.stringify(value));
    return file;
  }

  test('sandbox.enabled === true -> workspace-write/off', async () => {
    const dir = makeTempDir('posture-on-');
    writeSettings(dir, '.claude/settings.json', { sandbox: { enabled: true } });
    const posture = await readExternalClaudePosture({ cwd: dir, argv: [], home: dir, platform: 'linux' });
    assert.equal(posture.source, 'external_claude_settings');
    assert.equal(posture.sandbox, 'workspace-write');
    assert.equal(posture.network, 'off');
    assert.deepEqual(posture.writableRoots, []);
  });

  test('a present-but-unreadable layer -> unknown_default/settings_unreadable', async () => {
    const dir = makeTempDir('posture-bad-');
    writeSettings(dir, '.claude/settings.json', 'not json {');
    const posture = await readExternalClaudePosture({ cwd: dir, argv: [], home: dir, platform: 'linux' });
    assert.equal(posture.source, 'unknown_default');
    assert.equal(posture.sandbox, 'workspace-write');
    assert.equal(posture.network, 'off');
    assert.equal(posture.reason, 'settings_unreadable');
  });

  test('no layer -> none/on (parity with an unsandboxed CTM Claude lead)', async () => {
    const dir = makeTempDir('posture-none-');
    const posture = await readExternalClaudePosture({ cwd: dir, argv: [], home: dir, platform: 'linux' });
    assert.equal(posture.source, 'external_claude_settings');
    assert.equal(posture.sandbox, 'none');
    assert.equal(posture.network, 'on');
  });

  test('the --settings argv value is read (inline JSON and a file path)', async () => {
    const dir = makeTempDir('posture-argv-');
    const inline = await readExternalClaudePosture({ cwd: dir, argv: ['claude', '--settings', '{"sandbox":{"enabled":true}}'], home: dir, platform: 'linux' });
    assert.equal(inline.sandbox, 'workspace-write');
    const file = writeSettings(dir, 'custom.json', { sandbox: { enabled: true } });
    const fromFile = await readExternalClaudePosture({ cwd: dir, argv: ['claude', '--settings', file], home: dir, platform: 'linux' });
    assert.equal(fromFile.sandbox, 'workspace-write');
  });

  test('the local settings layer also counts', async () => {
    const dir = makeTempDir('posture-local-');
    writeSettings(dir, '.claude/settings.local.json', { sandbox: { enabled: true } });
    const posture = await readExternalClaudePosture({ cwd: dir, argv: [], home: dir, platform: 'linux' });
    assert.equal(posture.sandbox, 'workspace-write');
  });
});

// ── The resolver swap ─────────────────────────────────────────────────────────────────────
describe('resolveDelegateLead', () => {
  const base = (deps, input) => (input === 'ctm-live' ? { parent_ctm_session_id: 'ctm-live', parent_resolution: 'live' } : { parent_ctm_session_id: '', parent_resolution: 'unresolved' });

  test('returns the base resolver answer when it resolves', () => {
    assert.deepEqual(resolveDelegateLead({}, 'ctm-live', base), { parent_ctm_session_id: 'ctm-live', parent_resolution: 'live' });
  });

  test('an ext: id that the base resolver cannot resolve becomes external', () => {
    assert.deepEqual(resolveDelegateLead({}, 'ext:codex:01929f00-abcd', base), { parent_ctm_session_id: 'ext:codex:01929f00-abcd', parent_resolution: 'external' });
  });

  test('anything else stays unresolved', () => {
    assert.deepEqual(resolveDelegateLead({}, 'no-such-id', base), { parent_ctm_session_id: '', parent_resolution: 'unresolved' });
    assert.deepEqual(resolveDelegateLead({}, 'ext:gemini:abcdefgh', base), { parent_ctm_session_id: '', parent_resolution: 'unresolved' });
  });
});

// ── The default proc against a real live process (linux/darwin) ─────────────────────────────
// The runner's own process IS a real, live, same-uid process, so defaultProc's real reader (/proc on
// linux, `ps` + `lsof` on darwin) is exercised end to end with no `node:child_process` (this file
// must classify as unit tier -- tier-placement-lint: a spawning test is e2e).
describe('defaultProc against the real live process', () => {
  test('reads uid, cwd and argv for a live pid and refuses a forged claim (a missing pid never reads live)', async (t) => {
    if (process.platform !== 'linux' && process.platform !== 'darwin') { t.skip('linux/darwin only'); return; }
    const proc = defaultProc({ getSession: () => null, dbModule: {} });
    const info = await proc.readProc(process.pid);
    assert.ok(info, 'the default proc reads a real live process');
    assert.equal(info.uid, process.getuid());
    assert.equal(fs.realpathSync(info.cwd), fs.realpathSync(process.cwd()));
    assert.ok(Array.isArray(info.argv) && info.argv.length >= 1 && info.argv[0].length > 0, 'argv is read');
    assert.match(info.startTime, /^(ticks|lstart):\d+$/, 'the live read carries a start-time token');

    // A claim about this real process that names a cwd it provably does not have is refused by the
    // real read. The claim's start_time is the REAL token, so it clears the start-time check and
    // the refusal is argv/cwd-dependent (harness_mismatch when the runner's argv names no harness,
    // cwd_mismatch when it does) -- both prove the real process was read and the forged claim rejected.
    const wrong = await verifyExternalLeadEvidence({
      id: 'ext:claude:abcdefgh1234',
      callerLead: { harness: 'claude', pid: process.pid, cwd: makeTempDir('ext-t5-wrong-'), start_time: info.startTime },
      proc,
    });
    assert.equal(wrong.ok, false);
    assert.ok(['harness_mismatch', 'cwd_mismatch'].includes(wrong.failed), `failed=${wrong.failed}`);

    // The runner's PARENT is a different real, live, same-uid process: reading it proves the
    // platform reader handles a pid other than our own (uid/argv/cwd all come from /proc or ps+lsof).
    const parent = await proc.readProc(process.ppid).catch(() => null);
    assert.ok(parent, 'the default proc reads a different live process (the runner parent)');
    assert.equal(parent.uid, process.getuid());
    assert.ok(typeof parent.cwd === 'string' && path.isAbsolute(parent.cwd), 'the parent cwd is an absolute path');
    assert.ok(Array.isArray(parent.argv) && parent.argv.length >= 1, 'the parent argv is read');

    // A pid that is not live reads as null (the verifier maps that to pid_dead) -- never a silent
    // live read. 0x7ffffff0 is above the default pid_max, so /proc has no such entry.
    const missing = await proc.readProc(0x7ffffff0).catch(() => null);
    assert.equal(missing, null, 'a missing pid reads as null');
  });
});

// ── The never-looser meta-test ──────────────────────────────────────────────────────────────
// For every lead posture × worker profile × harness, the worker's sandbox (from the REAL
// workerSandboxArgs) is never wider than the lead's: writable <= writable, network <= network,
// and any allowed-domains set is a subset of the lead's.
describe('a worker is never looser than its ext: lead', () => {
  const POSTURES = {
    'read-only': { source: 'codex_turn_context', sandbox: 'read-only', network: 'off', allowedDomains: null, cwd: '/w', writableRoots: [] },
    'workspace-write-off': { source: 'codex_turn_context', sandbox: 'workspace-write', network: 'off', allowedDomains: null, cwd: '/w', writableRoots: ['/w'] },
    'workspace-write-on-domains': { source: 'codex_turn_context', sandbox: 'workspace-write', network: 'on', allowedDomains: ['example.com'], cwd: '/w', writableRoots: [] },
    none: { source: 'ctm_launch', sandbox: 'none', network: 'on', allowedDomains: null, cwd: '/w', writableRoots: [] },
    unknown_default: { source: 'unknown_default', sandbox: 'workspace-write', network: 'off', allowedDomains: null, cwd: '/w', reason: 'no_turn_context', writableRoots: [] },
  };
  const leadWritable = (p) => (p.sandbox === 'read-only' ? 0 : (p.sandbox === 'workspace-write' ? 1 : 2));
  const leadNetwork = (p) => (p.network === 'on' ? 1 : 0);

  function workerLevel(harness, posture) {
    let worker;
    try { worker = workerSandboxArgs({ harness: harness === 'claude' ? 'claude-code' : 'codex-cli', leadPosture: posture }); }
    catch { return null; } // a refusal
    if (harness === 'claude') {
      const block = worker.claudeSettingsSandbox;
      if (!block) return { writable: 2, network: 1, domains: null };
      const domains = block.network && Array.isArray(block.network.allowedDomains) ? block.network.allowedDomains : [];
      return { writable: 1, network: domains.length ? 1 : 0, domains };
    }
    if (!worker.codexArgs.length) return { writable: 2, network: 1, domains: null };
    const network = worker.codexArgs.some((arg) => arg.endsWith('network_access=true')) ? 1 : 0;
    return { writable: 1, network, domains: null };
  }

  for (const [name, posture] of Object.entries(POSTURES)) {
    for (const profile of ['implementation', 'review']) {
      for (const harness of ['claude', 'codex']) {
        test(`${name} × ${profile} × ${harness}`, () => {
          const worker = workerLevel(harness, posture);
          if (posture.sandbox === 'read-only') {
            assert.equal(worker, null, 'a read-only lead refuses every worker');
            return;
          }
          assert.ok(worker.writable <= leadWritable(posture), 'writable never exceeds the lead');
          assert.ok(worker.network <= leadNetwork(posture), 'network never exceeds the lead');
          const leadDomains = Array.isArray(posture.allowedDomains) ? posture.allowedDomains : null;
          if (worker.domains && leadDomains) {
            assert.ok(worker.domains.every((d) => leadDomains.includes(d)), 'worker domains are a subset of the lead’s');
          } else if (worker.domains && worker.domains.length) {
            assert.fail('the worker allows domains the lead did not');
          }
          void profile;
        });
      }
    }
  }
});

// ── Forged evidence is refused ─────────────────────────────────────────────────────────────
describe('forged evidence', () => {
  const dir = makeTempDir('ext-forge-');
  test('an unrelated pid, cwd "/" and a harness disagreeing with the id are all refused', async () => {
    const proc = fakeProc({ cwd: dir });
    assert.equal((await verifyExternalLeadEvidence({ id: 'ext:claude:abcdefgh1234', callerLead: { harness: 'claude', pid: 777, cwd: dir }, proc })).ok, false, 'unrelated pid');
    assert.equal((await verifyExternalLeadEvidence({ id: 'ext:claude:abcdefgh1234', callerLead: { harness: 'claude', pid: 900, cwd: '/' }, proc })).ok, false, 'cwd /');
    assert.equal((await verifyExternalLeadEvidence({ id: 'ext:codex:abcdefgh1234', callerLead: { harness: 'claude', pid: 900, cwd: dir }, proc })).ok, false, 'harness disagrees with the id');
  });
});

// Keep the module-level require path pinned (a later refactor that moves the module fails here).
test('module wiring: the module path still exports the seam', () => {
  assert.equal(typeof require('../lib/session-create/external-lead').verifyExternalLeadEvidence, 'function');
});
