'use strict';

// The member reach report: every pool member's off-LAN origin, or the NAMED reason it
// has none and the literal fix.
//
// HERMETIC: os.tmpdir() only, no database, no socket, no clock. `status()` is driven through
// lib/hub-bridge-box.js's injected deps (the peer-direct flag, the own advertisement, the peer rows
// and the peer lane's dial history), so nothing here reads a real registry and no probe is ever
// kicked. The CLI is exercised IN-PROCESS through its exported `main()` — the binary carries no
// `child_process` require, so a spawn here would make this a unit-tier file that classifies as
// integration (bin/test-tier.config.json), and the source assertion below proves the read-only
// property (no socket module, no fetch) more directly than a spawn could.

const { test, describe, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const box = require('../lib/hub-bridge-box');
const access = require('../lib/machine-access-status');
const report = require('../../../tools/member-reach-report');
const { binScript } = require('@memda/shared/repo-root');

const T0 = 1_794_797_343_571;
const SELF_ORIGIN = 'https://box-b.relay.example.test';
// A synthetic policy-forbidden machine id. The real one is owner configuration
// (CTM_RELAY_FORBIDDEN_INSTANCES) and is deliberately NOT a literal anywhere in source.
const FORBIDDEN_ID = 'ctm-box-hub-3456';

let tmp = '';
let savedDataDir;
let savedPeerDirect;

before(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-member-reach-'));
  savedDataDir = process.env.CTM_DATA_DIR;
  savedPeerDirect = process.env.CTM_PEER_DIRECT;
  // Never at module top level — and the DEFAULT deps resolve to this dir too, so
  // no test can touch the real data dir.
  process.env.CTM_DATA_DIR = tmp;
});

after(() => {
  box._resetForTests();
  if (savedDataDir === undefined) delete process.env.CTM_DATA_DIR;
  else process.env.CTM_DATA_DIR = savedDataDir;
  if (savedPeerDirect === undefined) delete process.env.CTM_PEER_DIRECT;
  else process.env.CTM_PEER_DIRECT = savedPeerDirect;
  fs.rmSync(tmp, { recursive: true, force: true });
});

/** `status` deps: the temp data dir plus the reads, each pinned by the case under test. */
function configureBox(overrides = {}) {
  box._resetForTests();
  return box.configure({
    dataDir: tmp,
    now: () => T0,
    peerDirectEnabled: () => true,
    ownRelayOrigins: () => [SELF_ORIGIN],
    ownOriginVerified: () => ({ ok: true, at: T0, code: 'http_401' }),
    peerRows: () => [],
    peerStatus: () => [],
    reachForbiddenInstances: () => [FORBIDDEN_ID],
    ...overrides,
  });
}

/** A member row in the peer lane's db shape (`{instanceId, displayName, peer}`). */
function memberRow(instanceId, { displayName = '', relayOrigins, relayVerified } = {}) {
  const peer = relayOrigins === undefined && relayVerified === undefined ? undefined : {
    memberKey: 'k'.repeat(44),
    ...(relayOrigins === undefined ? {} : { relayOrigins }),
    ...(relayVerified === undefined ? {} : { relayVerified }),
  };
  return { instanceId, displayName, ...(peer ? { peer } : {}) };
}

// ---------------------------------------------------------------------------------------------
// reach.self
// ---------------------------------------------------------------------------------------------

describe('reach.self', () => {
  test('status().reach.self carries this machine\'s own tenant origin and its probe verdict', async () => {
    configureBox();
    const status = await box.status();
    assert.deepEqual(status.reach, {
      self: { origin: SELF_ORIGIN, verified: true, at: T0, code: 'http_401', reason: null, fix: null },
      members: [],
    }, 'the enrolled, verified machine: its own origin, the probe result, and no reason to report');
  });

  test('the verdict maps to the reason enum, and never leaves a reason without a fix', () => {
    const cases = [
      [{ selfOrigin: '', selfVerdict: null }, 'not_enrolled', /^tools\/relay-ops\.sh enroll --name \S+ --ssh <user@\S+>$/],
      [{ selfOrigin: SELF_ORIGIN, selfVerdict: null }, 'origin_unverified', /^tools\/relay-ops\.sh doctor --probe --name \S+$/],
      [{ selfOrigin: SELF_ORIGIN, selfVerdict: { ok: false, at: T0, code: 'probe_failed' } }, 'probe_failed', /^tools\/relay-ops\.sh doctor --probe --name \S+$/],
      [{ selfOrigin: SELF_ORIGIN, selfVerdict: { ok: true, at: T0, code: 'http_401' } }, null, null],
    ];
    for (const [input, reason, fix] of cases) {
      const { self } = access.reachReport({ selfIdentity: { instanceId: 'example-host-3456' }, ...input });
      assert.equal(self.reason, reason, `${JSON.stringify(input)} ⇒ reason ${reason}`);
      if (reason === null) {
        assert.equal(self.fix, null);
        assert.equal(self.verified, true);
      } else {
        assert.match(self.fix, fix, 'a non-null reason ALWAYS carries a literal fix');
      }
    }
    // A malformed verification stamp is "never verified", never a crash and never a `true`.
    const malformed = access.reachReport({ selfOrigin: SELF_ORIGIN, selfVerdict: { at: T0 } });
    assert.equal(malformed.self.verified, null);
    assert.equal(malformed.self.reason, 'origin_unverified');
    // A non-https or non-origin advertisement is not an origin at all.
    for (const bad of [['http://box-b.relay.example.test'], ['https://box-b.relay.example.test/api'], ['not-a-url'], [null], 'x']) {
      assert.equal(access.reachReport({ selfOrigin: bad }).self.origin, null, `${JSON.stringify(bad)} is not an origin`);
    }
  });
});

// ---------------------------------------------------------------------------------------------
// The member rows
// ---------------------------------------------------------------------------------------------

describe('the members', () => {
  test('a member row with no origin reports not_enrolled and a fix naming relay-ops.sh enroll', async () => {
    configureBox({ peerRows: () => [memberRow('ctm-box-b-3456', { displayName: 'box-b', relayOrigins: [] })] });
    const [member] = (await box.status()).reach.members;
    assert.equal(member.instanceId, 'ctm-box-b-3456');
    assert.equal(member.displayName, 'box-b');
    assert.equal(member.origin, null);
    assert.equal(member.reason, 'not_enrolled');
    assert.match(member.fix, /^tools\/relay-ops\.sh enroll --name box-b --ssh <user@box-b>$/);
  });

  test('a policy-forbidden member reports the policy notice sentence, not "not enrolled"', async () => {
    configureBox({ peerRows: () => [memberRow(FORBIDDEN_ID, { displayName: 'box-hub', relayOrigins: [] })] });
    const [member] = (await box.status()).reach.members;
    assert.equal(member.reason, access.REACH_REASON_RELAY_FORBIDDEN);
    assert.equal(member.reason, 'relay_forbidden_by_policy');
    assert.equal(member.fix, access.REACH_FIX_FORBIDDEN, 'the ONE definition of the sentence');
    // (Ruling): the exact notice text.
    assert.equal(member.fix, 'none — reachable only on the LAN by policy (no relay on this machine)');
    // Policy forbids relay software on this machine, so the fix must not tell anyone to enroll
    // it (an enroll command is exactly the wrong next step this row exists to prevent).
    assert.doesNotMatch(member.fix, /relay-ops\.sh|enroll/, 'no relay-ops verb on a policy-forbidden row');
  });

  test('a member SELF-reporting relayForbidden is forbidden with no reader env', async () => {
    // Ruling: the machine itself is the source of truth — its own row carries
    // `peer.relayForbidden: true`, and the reader's CTM_RELAY_FORBIDDEN_INSTANCES is EMPTY here.
    configureBox({
      reachForbiddenInstances: () => [], // reader declares nothing
      peerRows: () => [{
        instanceId: 'ctm-corplaptop-1',
        displayName: 'Corp Laptop',
        peer: { memberKey: 'k'.repeat(44), relayOrigins: [], relayForbidden: true },
      }],
    });
    const [member] = (await box.status()).reach.members;
    assert.equal(member.reason, 'relay_forbidden_by_policy', 'the self-report alone names the refusal');
    assert.equal(member.fix, access.REACH_FIX_FORBIDDEN, 'and carries the ONE notice sentence');
    assert.doesNotMatch(member.fix, /relay-ops\.sh|enroll/);

    // Ruling: an ORIGIN wins — a self-reporting machine that is reachable off-LAN is NOT forbidden.
    configureBox({
      reachForbiddenInstances: () => [],
      peerRows: () => [{
        instanceId: 'ctm-corplaptop-1',
        displayName: 'Corp Laptop',
        peer: {
          memberKey: 'k'.repeat(44),
          relayOrigins: ['https://corplaptop.r.memda.sh'],
          relayVerified: { ok: true, at: T0, code: 'http_401' },
          relayForbidden: true,
        },
      }],
    });
    const [reachable] = (await box.status()).reach.members;
    assert.equal(reachable.origin, 'https://corplaptop.r.memda.sh');
    assert.equal(reachable.verified, true);
    assert.equal(reachable.reason, null, 'origin wins over the forbidden self-report');
    assert.equal(reachable.fix, null);

    // Neither source says forbidden ⇒ today's not_enrolled + enroll fix.
    configureBox({
      reachForbiddenInstances: () => [],
      peerRows: () => [memberRow('ctm-free-3456', { displayName: 'free', relayOrigins: [] })],
    });
    const [free] = (await box.status()).reach.members;
    assert.equal(free.reason, 'not_enrolled');
    assert.match(free.fix, /^tools\/relay-ops\.sh enroll --name free --ssh <user@free>$/);
  });

  test('an advertised origin is reported with its stored stamp and the peer lane\'s lastOkAt', async () => {
    const relay = 'https://box-b.r.test';
    configureBox({
      peerRows: () => [memberRow('ctm-box-b-3456', {
        displayName: 'box-b',
        relayOrigins: [relay],
        relayVerified: { ok: true, at: T0, code: 'http_401' },
      })],
      peerStatus: () => ([{
        instanceId: 'ctm-box-b-3456',
        candidates: [{ kind: 'lan', url: 'https://192.0.2.9:3456', lastOkAt: T0 - 5 }, { kind: 'relay', url: relay, lastOkAt: T0 }],
      }]),
    });
    const [member] = (await box.status()).reach.members;
    assert.equal(member.origin, relay);
    assert.equal(member.verified, true);
    assert.equal(member.lastOkAt, T0, 'the RELAY candidate this process dialled — never the LAN one');
    assert.equal(member.reason, null);
    assert.equal(member.fix, null);
  });

  test('every member with no origin carries a non-empty reason AND fix; bad input is reported', async () => {
    configureBox({
      peerRows: () => [
        memberRow('ctm-enrolled-3456', { relayOrigins: ['https://a.r.memda.sh'], relayVerified: { ok: false, at: T0, code: 'probe_failed' } }),
        memberRow('ctm-unstamped-3456', { relayOrigins: ['https://b.r.memda.sh'] }),
        memberRow('ctm-garbled-3456', { relayOrigins: ['http://not-https.example', 'nonsense'] }),
        memberRow('ctm-plain-3456', { relayOrigins: [] }),
        memberRow(FORBIDDEN_ID, { relayOrigins: [] }),
        { displayName: 'nameless' }, // an unreadable row: reported, never thrown over
        null,
      ],
    });
    const { reach } = await box.status();
    assert.equal(reach.members.length, 7, 'a row this process cannot read is still a row');
    for (const member of reach.members) {
      if (member.origin === null) {
        assert.ok(member.reason, `${member.instanceId} has no origin, so it must name a reason`);
        assert.ok(member.fix, `${member.instanceId} names a reason, so it must carry a fix`);
      }
    }
    const byId = new Map(reach.members.map((m) => [m.instanceId, m]));
    assert.equal(byId.get('ctm-enrolled-3456').reason, 'probe_failed', 'an origin that failed its probe is named');
    assert.equal(byId.get('ctm-enrolled-3456').verified, false);
    assert.equal(byId.get('ctm-unstamped-3456').reason, 'origin_unverified');
    assert.equal(byId.get('ctm-unstamped-3456').verified, null);
    assert.equal(byId.get('ctm-garbled-3456').reason, 'enrollment_outcome_unknown', 'it advertised, and nothing usable survived');
    assert.equal(byId.get('ctm-plain-3456').reason, 'not_enrolled');
    assert.equal(byId.get('').reason, 'no_origin_known', 'the degrade for a missing row/key');
  });
});

// ---------------------------------------------------------------------------------------------
// The CLI is read-only, and the peer-direct flag cannot change that
// ---------------------------------------------------------------------------------------------

/** Run `fn` with process.stdout.write captured; returns `{ code, out, err }`. */
function runMain(argv) {
  const out = [];
  const err = [];
  const realOut = process.stdout.write;
  const realErr = process.stderr.write;
  process.stdout.write = (chunk) => { out.push(String(chunk)); return true; };
  process.stderr.write = (chunk) => { err.push(String(chunk)); return true; };
  try {
    return { code: report.main(argv), out: out.join(''), err: err.join('') };
  } finally {
    process.stdout.write = realOut;
    process.stderr.write = realErr;
  }
}

describe('tools/member-reach-report.js', () => {
  test('no socket, no write, exit 0 with an empty pool, and self is the only line', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'member-reach-empty-'));
    const fetched = [];
    const writes = [];
    const realFetch = globalThis.fetch;
    const realWriteFile = fs.writeFileSync;
    const realAppendFile = fs.appendFileSync;
    globalThis.fetch = (...args) => { fetched.push(args); throw new Error('the report must open no socket'); };
    fs.writeFileSync = (...args) => { writes.push(args); throw new Error('the report must write nothing'); };
    fs.appendFileSync = (...args) => { writes.push(args); throw new Error('the report must write nothing'); };
    let result = null;
    try {
      result = runMain(['--data-dir', dir]);
    } finally {
      globalThis.fetch = realFetch;
      fs.writeFileSync = realWriteFile;
      fs.appendFileSync = realAppendFile;
      fs.rmSync(dir, { recursive: true, force: true });
    }
    assert.equal(result.code, 0, 'the report always exits 0');
    assert.equal(result.err, '', 'no usage error, no warning on the happy path');
    assert.equal(fetched.length, 0, 'a fetch/fetch spy stays at ZERO: the report never dials');
    assert.equal(writes.length, 0, 'an fs-write spy stays at ZERO: the report writes nothing');
    const lines = result.out.trimEnd().split('\n');
    assert.equal(lines.length, 1, 'an empty pool prints self only');
    assert.match(lines[0], /^self\s+—\s+verified=unknown\s+at=—\s+reason=not_enrolled\s+fix=tools\/relay-ops\.sh enroll /);
  });

  test('--json is valid JSON in the `reach` shape', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'member-reach-json-'));
    let result = null;
    try {
      result = runMain(['--data-dir', dir, '--json']);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
    assert.equal(result.code, 0);
    const parsed = JSON.parse(result.out); // throws (fails the test) if it is not valid JSON
    assert.deepEqual(Object.keys(parsed).sort(), ['members', 'self'], 'the block IS the `reach` key');
    assert.deepEqual(Object.keys(parsed.self).sort(), ['at', 'code', 'fix', 'origin', 'reason', 'verified']);
    assert.deepEqual(parsed.members, []);
    assert.equal(parsed.self.verified, null, 'no probe has run in this process, so the verdict is null');
  });

  test('the report reads no socket module and calls no fetch (source contract)', () => {
    const source = fs.readFileSync(binScript('member-reach-report.js', __dirname), 'utf8');
    assert.doesNotMatch(source, /require\(\s*['"]node:(?:net|http|https|http2|dns|tls)['"]\s*\)/, 'no socket/network module');
    assert.doesNotMatch(source, /(^|[^.\w])fetch\s*\(/m, 'no fetch call');
    assert.match(source, /readOnly: true/, 'the one database read is READ-ONLY');
    assert.doesNotMatch(source, /POLICY_FORBIDDEN_RELAY_INSTANCE_IDS\s*=\s*Object\.freeze/, 'the allowlist is never restated');
  });

  test('CTM_PEER_DIRECT=0 carries no `reach` key and the CLI prints only self', async () => {
    process.env.CTM_PEER_DIRECT = '0';
    try {
      // DEFAULT deps on purpose: this is the flag path itself, and with the lane off nothing is read.
      box.configure({ dataDir: tmp, now: () => T0 });
      const status = await box.status();
      assert.equal(Object.prototype.hasOwnProperty.call(status, 'reach'), false, 'no `reach` key at all');
      // A pool file and rows exist on disk, yet the CLI must still print self only.
      fs.writeFileSync(path.join(tmp, 'machine-pool.json'), JSON.stringify({ members: ['ctm-box-b-3456'] }));
      const result = runMain(['--data-dir', tmp]);
      assert.equal(result.code, 0);
      assert.equal(result.out.trimEnd().split('\n').length, 1, 'the CLI prints only self');
    } finally {
      fs.rmSync(path.join(tmp, 'machine-pool.json'), { force: true });
      if (savedPeerDirect === undefined) delete process.env.CTM_PEER_DIRECT;
      else process.env.CTM_PEER_DIRECT = savedPeerDirect;
    }
  });

  test('an unknown argument is a usage error, and the default data dir rule is the cited one', () => {
    assert.equal(runMain(['--nope']).code, 2);
    assert.equal(report.defaultDataDir({ CTM_DATA_DIR: '/tmp/ctm-x' }), path.resolve('/tmp/ctm-x'));
    assert.equal(report.defaultDataDir({ MEMDA_DATA_DIR: '/tmp/memda-x' }), path.resolve('/tmp/memda-x'));
    assert.equal(report.defaultDataDir({}), path.resolve(os.homedir(), '.memda', 'data'));
  });

  test('presence: nothing to report ⇒ NO `reach` key; a member row ⇒ the key', async () => {
    // A standalone install outside any pool, with no relay origin: the body is the pre-feature body.
    configureBox({ ownRelayOrigins: () => [], peerRows: () => [] });
    assert.equal(Object.prototype.hasOwnProperty.call(await box.status(), 'reach'), false);
    // A member row is exactly the state that names it: the key appears, and the row is reported.
    configureBox({ ownRelayOrigins: () => [], peerRows: () => [memberRow('ctm-box-b-3456', { relayOrigins: [] })] });
    const reach = (await box.status()).reach;
    assert.equal(reach.members.length, 1);
    assert.equal(reach.self.origin, null, 'self is still reported, with its own reason');
    assert.equal(reach.self.reason, 'not_enrolled');
  });
});
