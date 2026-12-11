'use strict';

// A terminal transport refusal carries its remedy, and the CLI renders it.
//
//   A `hub_bridge_not_on_reach` refusal — driven through the REAL hub dispatcher, the REAL pool
//          transport, and the REAL `bin/land.js#reportFailure` — names at least one runnable command
//          and its summary sentence.
//   The same for `integrator_unreachable` and for EVERY code in `lib/landing/forward.js`'s
//          TRANSIENT_DETAIL_CODES. That set is NOT exported, so it is read out of forward.js's SOURCE
//          here — the iteration is the point: a code added there fails this file until
//          `lib/landing/remedies.js` is given a remedy for it.
//   No existing refusal string changed: the code and message are byte-identical to the
//          pre-existing text, and a refusal with no remedy still prints today's exact `land: error: …` line.
//
// What is real: the hub dispatcher (`lib/hub-bridge.js handleRequest`), the pool transport
// (`createPoolTransport`), the remedies table, and `reportFailure` itself. What is faked is STATE
// only: the live reach-link row and the bridge body the hub would
// have produced (a caller-side stub), exactly as tests/hub-bridge-reach-kind.test.js and
// tests/landing-stranded-set.test.js do. No server, no port, no repo.

const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');

const hubBridge = require('../lib/hub-bridge');
const pool = require('../lib/landing/forward-pool-transport');
const remedies = require('../lib/landing/remedies');
const land = require('../bin/land.js');

const OP = 'landing.forward';
const MACHINE = 'box-instance-1';
const SESSION = 'box-session-1';
// The refusal text, spelled literally so any drift fails here. `lib/landing/forward.js:95`
// and `lib/hub-bridge-population-ops.js:61` match on the CODE; the integration tests pin the MESSAGE.
const ORIGINAL_MESSAGE = `machine ${MACHINE} is reached over a link; the hub bridge never rides a reach link`;

// `landing.forward` is registered in production by lib/landing/forward-op.js; this file drives the
// dispatcher directly, so a tier-'none' stub is what reaches the guard.
hubBridge.registerOp(OP, { tier: 'none', run: async () => ({ dispatched: true }) });

/** A fake live-link store: `live(id)` answers the one row this test set for that id (else null). */
function fakeStore(rows) {
  return { live: (id) => rows[id] || null };
}

function depsFor(rows) {
  return {
    selfIdentity: () => ({ instanceId: 'hub-instance-1', displayName: 'Hub Laptop' }),
    getMirrorSessionMachine: (id) => (id === SESSION ? { machineInstanceId: MACHINE } : null),
    getLinkStore: () => fakeStore(rows),
  };
}

/** ONE frame through the REAL `handleRequest` over a fake store; returns the sent body. */
async function dispatch(rows, link = { machineInstanceId: MACHINE, kind: 'control' }) {
  hubBridge._resetForTests();
  hubBridge.configure(depsFor(rows));
  const sent = [];
  const body = await hubBridge.handleRequest(
    link,
    { v: hubBridge.BRIDGE_VERSION, rid: 'rid-1', op: OP, callerSessionId: SESSION, args: {} },
    (frame) => sent.push(frame),
  );
  assert.equal(sent.length, 1, 'exactly one response frame is sent');
  return body;
}

/** A recorder that answers ONE canned reply (or a function of the request) — the stranded-set shape. */
function bridgeStub(reply) {
  const calls = [];
  return {
    calls,
    fn: async (request) => {
      calls.push(request);
      return typeof reply === 'function' ? reply(request) : reply;
    },
  };
}

/**
 * `bin/land.js#reportFailure`, in-process, with its two output streams captured. `reportFailure` is
 * synchronous, so the swap never spans an await (the runner's own report is written to stdout).
 */
function render(error, wantsJson = false) {
  const out = [];
  const err = [];
  const realOut = process.stdout.write;
  const realErr = process.stderr.write;
  process.stdout.write = (chunk) => { out.push(String(chunk)); return true; };
  process.stderr.write = (chunk) => { err.push(String(chunk)); return true; };
  try {
    return { status: land.reportFailure(error, wantsJson), stdout: out.join(''), stderr: err.join('') };
  } finally {
    process.stdout.write = realOut;
    process.stderr.write = realErr;
  }
}

/** The REAL transient set, read out of forward.js's source (it is not exported — see remedies.js). */
function realTransientCodes() {
  const source = fs.readFileSync(require.resolve('../lib/landing/forward'), 'utf8');
  const match = source.match(/const TRANSIENT_DETAIL_CODES = new Set\(\[([^\]]*)\]\)/);
  assert.ok(match, 'lib/landing/forward.js still declares TRANSIENT_DETAIL_CODES as a one-line Set literal');
  return match[1].split(',').map((entry) => entry.trim().replace(/^['"]|['"]$/g, '')).filter(Boolean);
}

/** The refusal a mirror's pool carrier throws for a bridge body — the production mapping, not a copy. */
function poolRefusal(body) {
  return pool.bridgeRefusal(body);
}

// ---------------------------------------------------------------------------------------------
// The session-plane reach refusal carries a runnable remedy, all the way to the CLI
// ---------------------------------------------------------------------------------------------

describe('hub_bridge_not_on_reach names its repair', () => {
  test('the hub payload gains linkKind and nextStep, and keeps code/message intact', async () => {
    const body = await dispatch({ [MACHINE]: { kind: 'grant' } });
    assert.equal(body.ok, false);
    assert.equal(body.error.code, 'hub_bridge_not_on_reach');
    assert.equal(body.error.message, ORIGINAL_MESSAGE, 'the message is byte-identical to the earlier text');
    assert.equal(body.error.linkKind, 'grant', 'the live row IS the session-plane leg');
    // A wrong-plane link does not heal by waiting, so this one is TERMINAL (unlike the 8
    // transient codes, whose remedy says the job parks and replays by itself).
    assert.equal(remedies.remedyClass('hub_bridge_not_on_reach'), 'terminal');
    assert.ok(body.error.nextStep, 'a terminal refusal must name its repair');
    assert.equal(typeof body.error.nextStep.summary, 'string');
    assert.ok(body.error.nextStep.commands.length >= 1);
  });

  test('a live row with NO kind reports linkKind grant (the back-compat rule, reach-links.js:176)', async () => {
    const body = await dispatch({ [MACHINE]: { egressUrl: 'http://reach.invalid', grantToken: 't' } });
    assert.equal(body.error.code, 'hub_bridge_not_on_reach');
    assert.equal(body.error.linkKind, 'grant');
  });

  test('the pool transport carries the remedy through, and reportFailure renders it', async () => {
    const body = await dispatch({ [MACHINE]: { kind: 'grant' } });
    const error = poolRefusal(body);
    // The typed refusal the forward lane sees: the transport code, the hub's reason in `detail`.
    assert.equal(error.code, pool.REFUSED_CODE);
    assert.equal(error.message, `hub_bridge_not_on_reach: ${ORIGINAL_MESSAGE}`);
    assert.equal(error.detail.code, 'hub_bridge_not_on_reach');
    assert.equal(error.detail.linkKind, 'grant', 'linkKind survives bridgeRefusal');
    assert.ok(error.detail.nextStep, 'nextStep survives bridgeRefusal');

    const summary = error.detail.nextStep.summary;
    const { status, stderr } = render(error, false);
    assert.equal(status, 1);
    // The existing line is untouched, and the remedy is printed under it.
    assert.ok(stderr.includes(`land: error: ${pool.REFUSED_CODE}: hub_bridge_not_on_reach: ${ORIGINAL_MESSAGE}`), stderr);
    assert.ok(stderr.includes(summary), 'the summary sentence is rendered');
    assert.ok(stderr.includes('land integrator status --check'), 'a runnable probe is rendered');
    assert.ok(stderr.includes('land import --repo <path> --bundle <file> --proofs <file> --from <box>'), 'the manual carry is rendered');

    // The key is the contract gains ONE optional key beside code/message.
    const json = render(error, true);
    const payload = JSON.parse(json.stdout);
    assert.equal(payload.ok, false);
    assert.equal(payload.error.code, pool.REFUSED_CODE);
    assert.equal(payload.error.message, `hub_bridge_not_on_reach: ${ORIGINAL_MESSAGE}`);
    assert.deepEqual(payload.error.nextStep, { summary, commands: error.detail.nextStep.commands });
  });

  test('the REAL pool transport probe surfaces the same remedy (createPoolTransport seam)', async () => {
    const body = await dispatch({ [MACHINE]: { kind: 'grant' } });
    const bridge = bridgeStub(body);
    const transport = pool.createPoolTransport({ machine: MACHINE, callerSessionId: SESSION, callBridge: bridge.fn });
    await assert.rejects(() => transport.probe({ repo: '/srv/integrator/tools' }), (error) => {
      assert.equal(error.code, pool.REFUSED_CODE);
      assert.equal(error.detail.code, 'hub_bridge_not_on_reach');
      assert.equal(error.detail.linkKind, 'grant');
      assert.ok(error.detail.nextStep.commands.length >= 1);
      return true;
    });
    assert.equal(bridge.calls.length, 1, 'one probe call, and no second path');
  });
});

// ---------------------------------------------------------------------------------------------
// Every transient code (the REAL set) and integrator_unreachable resolve to a remedy
// ---------------------------------------------------------------------------------------------

describe('the remedy table covers the real transient set', () => {
  test('remedies.js lists exactly the codes lib/landing/forward.js calls TRANSIENT', () => {
    const real = realTransientCodes().sort();
    assert.deepEqual([...remedies.TRANSIENT_REMEDY_CODES].sort(), real,
      'a code added to forward.js:95 must be given a remedy in lib/landing/remedies.js');
    assert.ok(real.length >= 8, 'the closed transient set is still eight codes');
  });

  // The iteration IS the assertion: a new code fails the equality above until it is classified.
  for (const code of realTransientCodes()) {
    test(`${code} — parks and replays, and renders a followable command`, () => {
      assert.equal(remedies.remedyClass(code), 'transient', 'a transient code is classified transient');
      const remedy = remedies.remedyFor(code);
      assert.ok(remedy, `${code} has a remedy`);
      assert.match(remedy.summary, /parked/, 'the summary says the job parks');
      assert.match(remedy.summary, /replays automatically/, 'and that it replays by itself');
      assert.ok(remedy.commands.length >= 1, 'and names at least one runnable command');

      const { status, stderr } = render(pool.refusal(code, 'the network went away'), false);
      assert.equal(status, 1);
      for (const command of remedy.commands) assert.ok(stderr.includes(command), `${command} is rendered`);
      assert.ok(stderr.includes(remedy.summary), 'the summary is rendered');
    });
  }

  test('integrator_unreachable — a configured-carrier refusal names the carrier to set', () => {
    assert.equal(remedies.remedyClass('integrator_unreachable'), 'terminal');
    const remedy = remedies.remedyFor('integrator_unreachable');
    assert.ok(remedy && remedy.commands.length >= 1);
    // The error `transportFor` throws carries no `nextStep` of its own (forward.js:163), so this is
    // the fallback path: the code alone must resolve.
    const error = Object.assign(new Error('this box is a mirror but has no target'), { code: 'integrator_unreachable' });
    const { stderr } = render(error, false);
    assert.ok(stderr.includes(remedy.summary), 'the summary is rendered');
    for (const command of remedy.commands) assert.ok(stderr.includes(command), `${command} is rendered`);
  });

  test('no remedy names a command bin/land.js cannot dispatch (nothing is invented)', () => {
    const source = fs.readFileSync(require.resolve('../bin/land.js'), 'utf8');
    const verbs = new Set([...source.matchAll(/case '([a-z][a-z-]*)':/g)].map((match) => match[1]));
    const codes = [...remedies.TRANSIENT_REMEDY_CODES, ...remedies.TERMINAL_REMEDY_CODES];
    for (const code of codes) {
      for (const command of remedies.remedyFor(code).commands) {
        const [first, second] = command.split(' ');
        // `land <verb> …` must be a dispatch case; `git config …` is the named config repair
        // forward.js:163's own message spells (it is not a land verb).
        if (first === 'git') {
          assert.equal(second, 'config', `${code}: "${command}" is the git-config repair, not a land verb`);
          continue;
        }
        assert.equal(first, 'land', `${code}: "${command}" is a land command`);
        assert.ok(verbs.has(second), `${code}: "${command}" — \`land ${second}\` is in bin/land.js's dispatch`);
      }
    }
    // The two flags the session-plane remedy leans on are real too (lib/landing/cli-spec.js:82).
    assert.ok(land.FLAG_SPECS.integrator.bool.includes('check'), 'land integrator status --check is a real flag');
  });
});

// ---------------------------------------------------------------------------------------------
// Nothing that was already printed changed
// ---------------------------------------------------------------------------------------------

describe('no existing refusal string changed', () => {
  test("a kind:'grant' refusal is byte-identical to the earlier code and message", async () => {
    const body = await dispatch({ [MACHINE]: { kind: 'grant' } });
    assert.equal(body.error.code, 'hub_bridge_not_on_reach');
    assert.equal(body.error.message, ORIGINAL_MESSAGE);
    const error = poolRefusal(body);
    assert.equal(error.code, 'forward_transport_refused');
    assert.equal(error.message, `hub_bridge_not_on_reach: ${ORIGINAL_MESSAGE}`);
  });

  test('a refusal with no remedy renders today\'s exact line, and no extra JSON key', () => {
    const error = Object.assign(new Error('the branch moved under us'), { code: 'forward_failed' });
    const human = render(error, false);
    assert.equal(human.status, 1);
    assert.equal(human.stderr, 'land: error: forward_failed: the branch moved under us\n');

    const json = render(error, true);
    assert.deepEqual(JSON.parse(json.stdout), {
      contract: 1,
      ok: false,
      error: { code: 'forward_failed', message: 'the branch moved under us' },
    });
  });

  test('an unknown detail code is not given a remedy (the open set stays open)', () => {
    assert.equal(remedies.remedyFor('not_a_real_code'), null);
    assert.equal(remedies.remedyClass('not_a_real_code'), null);
    const error = pool.refusal('not_a_real_code', 'something specific went wrong');
    const human = render(error, false);
    assert.equal(human.stderr, `land: error: forward_transport_refused: not_a_real_code: something specific went wrong\n`);
  });
});

// ---------------------------------------------------------------------------------------------
// The conflict refusal carries the base oid and an HONEST remedy. `refusalCarry` is the ONE builder the
// integrator's throw site (`lib/landing/submit.js`) and the mirror's relay
// (`lib/landing/forward.js#relayRefusal`) both call.
// ---------------------------------------------------------------------------------------------

describe('refusalCarry and the honest conflict remedy', () => {
  const BASE = 'a'.repeat(40);

  test('refusalCarry carries base/targetRef/remedy and always the three path arrays', () => {
    const carried = remedies.refusalCarry({
      paths: ['count.txt'], uncovered: ['count.txt'], covered: [],
      base: BASE, targetRef: 'refs/heads/main', remedy: { fetch: null, why: 'because' },
    });
    assert.deepEqual(carried, {
      paths: ['count.txt'], uncovered: ['count.txt'], covered: [],
      base: BASE, targetRef: 'refs/heads/main', remedy: { fetch: null, why: 'because' },
    });
  });

  test('a payload from an older integrator keeps its EXACT old shape — no base/targetRef/remedy keys', () => {
    const carried = remedies.refusalCarry({ paths: ['count.txt'], uncovered: ['count.txt'], covered: [] });
    assert.deepEqual(carried, { paths: ['count.txt'], uncovered: ['count.txt'], covered: [] });
    assert.ok(!('base' in carried) && !('targetRef' in carried) && !('remedy' in carried));
    // No payload at all is still a well-formed carry (three empty arrays), never a throw.
    assert.deepEqual(remedies.refusalCarry(null), { paths: [], uncovered: [], covered: [] });
  });

  test('conflictRemedy() is an honest negative: no fetch command, and it names the missing transport', () => {
    const remedy = remedies.conflictRemedy();
    assert.equal(remedy.fetch, null, 'there is no command that yields the base today — never fake one');
    assert.match(remedy.why, /forward op/);
    assert.match(remedy.why, /origin/);
    assert.notEqual(remedies.conflictRemedy(), remedy, 'a fresh object each call — no shared mutable state');
  });

  // The WIRE is the point: `land import --json` runs `reportFailure`, and the mirror's `relayRefusal`
  // consumes exactly this stdout (`forward.js#send` → `parsePayload(res.stdout)`). If the fields do not
  // survive THIS render, the cross-box half is inert no matter how right `refusalCarry` is.
  test('reportFailure puts base/targetRef/remedy on the wire, after the three path arrays', () => {
    const error = Object.assign(new Error('feature conflicts with main on count.txt'), {
      code: 'conflict_at_submit',
      paths: ['count.txt'], uncovered: ['count.txt'], covered: [],
      base: BASE, targetRef: 'refs/heads/main', remedy: remedies.conflictRemedy(),
    });
    const { status, stdout } = render(error, true);
    assert.equal(status, 3, 'a conflict_at_submit refusal keeps its own exit code');
    const payload = JSON.parse(stdout);
    assert.equal(payload.error, 'conflict_at_submit');
    assert.equal(payload.base, BASE, 'the base oid reaches the mirror');
    assert.equal(payload.targetRef, 'refs/heads/main');
    assert.deepEqual(payload.remedy, remedies.conflictRemedy(), 'the honest remedy reaches the mirror');
    // Existing keys keep their position; the fields are APPENDED, so a reader of the old shape sees
    // the same prefix. (`relayRefusal` reads by name, but a byte-stable payload is the contract.)
    assert.deepEqual(Object.keys(payload), [
      'contract', 'ok', 'error', 'message', 'paths', 'uncovered', 'covered', 'base', 'targetRef', 'remedy',
    ]);
  });

  test('a conflict_at_submit error with no base/ref/remedy renders today\'s EXACT payload', () => {
    const error = Object.assign(new Error('older integrator said nothing about a base'), {
      code: 'conflict_at_submit', paths: ['count.txt'], uncovered: ['count.txt'], covered: [],
    });
    const { status, stdout } = render(error, true);
    assert.equal(status, 3);
    assert.deepEqual(JSON.parse(stdout), {
      contract: 1,
      ok: false,
      error: 'conflict_at_submit',
      message: 'older integrator said nothing about a base',
      paths: ['count.txt'],
      uncovered: ['count.txt'],
      covered: [],
    });
  });
});
