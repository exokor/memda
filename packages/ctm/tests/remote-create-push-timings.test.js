'use strict';

// The hub's `[remote-create]` line gains the push's own sub-phases, and `haveTreeMs`, the O(1)
// presence probe, comes LAST.
//
// Before this, a forwarded create reported one `pushMs` for the whole skills/plugins push, so a
// create that spent most of its time inside push.js could not be split. `formatRemoteCreateLine`
// now appends `buildMs missingMs readMs uploadMs manifestMs haveTreeMs` AFTER `totalMs=` (nothing
// moves, nothing is renamed), read from `pushTimings` — the SAME `timings` object push.js measures
// and the caller copies off the push result. Absent/non-finite reads -1.
//
// `haveTreeMs` is last because the readers are: the pre-existing five stayed a contiguous, reader-
// greppable run, and a phase whose whole point is that it can SKIP the rest of the push reads best
// at the end — the position is chosen for the log line, not for the order the phases run in.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const http = require('node:http');

const { formatRemoteCreateLine, sendRemoteCreate } = require('../lib/remote-machine-create');

// Everything the line printed BEFORE this change, for one fixed field set. The prefix assertion below
// compares against this literal rather than against today's formatter, so a moved or renamed key
// fails here instead of silently agreeing with itself.
const BASE = {
  id: 'abcdef0123456789',
  machine: 'laptop-1',
  agent: 'claude',
  outcome: 'created',
  code: '',
  pushMs: 120,
  pushCode: '',
  timings: { connectMs: 1, helloMs: 2, acceptedMs: 3, replyMs: 4 },
  totalMs: 210,
};
const PREFIX = '[remote-create] id=abcdef01 machine=laptop-1 agent=claude outcome=created code=-'
  + ' pushMs=120 pushCode=- connectMs=1 helloMs=2 acceptedMs=3 replyMs=4 totalMs=210';

test('the five push sub-phases follow totalMs= in order', () => {
  const line = formatRemoteCreateLine({
    ...BASE,
    pushTimings: { buildMs: 1, missingMs: 2, readMs: 3, uploadMs: 4, manifestMs: 5, haveTreeMs: 6 },
  });
  assert.equal(line, `${PREFIX} buildMs=1 missingMs=2 readMs=3 uploadMs=4 manifestMs=5 haveTreeMs=6`);
});

test('without pushTimings all six print -1 and nothing else moves', () => {
  const line = formatRemoteCreateLine({ ...BASE });
  assert.equal(line, `${PREFIX} buildMs=-1 missingMs=-1 readMs=-1 uploadMs=-1 manifestMs=-1 haveTreeMs=-1`);
  assert.ok(line.startsWith(PREFIX), 'every pre-existing key keeps its position and spelling');
});

test('the pre-existing prefix is byte-identical to today\'s output for the same fields', () => {
  // Same fields, once with and once without the new argument: the prefix through `totalMs=` must be
  // identical, so the addition is strictly an append.
  const withTimings = formatRemoteCreateLine({ ...BASE, pushTimings: { buildMs: 9 } });
  const without = formatRemoteCreateLine({ ...BASE });
  assert.equal(withTimings.slice(0, PREFIX.length), PREFIX);
  assert.equal(without.slice(0, PREFIX.length), PREFIX);
  assert.equal(without, `${PREFIX} buildMs=-1 missingMs=-1 readMs=-1 uploadMs=-1 manifestMs=-1 haveTreeMs=-1`);
});

test('a partial, malformed or non-object pushTimings reads -1 per field', () => {
  const cases = [
    ['only buildMs present', { buildMs: 7 }, 'buildMs=7 missingMs=-1 readMs=-1 uploadMs=-1 manifestMs=-1 haveTreeMs=-1'],
    ['NaN', { buildMs: NaN, missingMs: Infinity, readMs: -3, uploadMs: 'nope' },
      'buildMs=-1 missingMs=-1 readMs=-1 uploadMs=-1 manifestMs=-1 haveTreeMs=-1'],
    ['rounded', { buildMs: 1.6, manifestMs: 0 },
      'buildMs=2 missingMs=-1 readMs=-1 uploadMs=-1 manifestMs=0 haveTreeMs=-1'],
  ];
  for (const [name, pushTimings, tail] of cases) {
    assert.equal(formatRemoteCreateLine({ ...BASE, pushTimings }), `${PREFIX} ${tail}`, name);
  }
  // A non-object (or null) is "no push ran", exactly like an absent one — never a throw.
  for (const pushTimings of [null, undefined, 'nope', 7, []]) {
    assert.equal(formatRemoteCreateLine({ ...BASE, pushTimings }),
      `${PREFIX} buildMs=-1 missingMs=-1 readMs=-1 uploadMs=-1 manifestMs=-1 haveTreeMs=-1`,
      `pushTimings=${JSON.stringify(pushTimings)}`);
  }
});

test('a refused/unconfirmed create keeps its own keys and still carries the six -1s', () => {
  // The refusal exits build the same line with `pushMs=-1` (no push was ever reached): the new
  // fields must not change how those read.
  const line = formatRemoteCreateLine({
    id: 'deadbeefcafe', machine: 'box-a', agent: 'codex', outcome: 'refused',
    code: 'machine_unreachable', pushMs: -1, pushCode: '-', timings: null, totalMs: -1,
  });
  assert.equal(line,
    '[remote-create] id=deadbeef machine=box-a agent=codex outcome=refused code=machine_unreachable'
    + ' pushMs=-1 pushCode=- connectMs=-1 helloMs=-1 acceptedMs=-1 replyMs=-1 totalMs=-1'
    + ' buildMs=-1 missingMs=-1 readMs=-1 uploadMs=-1 manifestMs=-1 haveTreeMs=-1');
});

test('a malformed field object never throws and still prints the full key set', () => {
  for (const fields of [undefined, null, 'nope', 42]) {
    const line = formatRemoteCreateLine(fields);
    assert.ok(line.startsWith('[remote-create] id=- machine=- agent=- outcome=- code=- pushMs=-1 pushCode=-'),
      `graceful for ${JSON.stringify(fields)}: ${line}`);
    assert.match(line, / totalMs=-1 buildMs=-1 missingMs=-1 readMs=-1 uploadMs=-1 manifestMs=-1 haveTreeMs=-1$/);
  }
});

// ---------------------------------------------------------------------------
// `haveTreeMs` is
// the LAST field — appended after the five earlier phases, never interleaved with them — so the log
// readers that grep `manifestMs=` keep matching, and a real push.js result object drops straight in.
// ---------------------------------------------------------------------------

test('haveTreeMs is appended LAST, and every pre-existing key keeps its exact position', () => {
  // The literal a reader greps today, produced by the earlier formatter, must still be a PREFIX of
  // the line: the addition is strictly an append.
  const BASE_LINE = `${PREFIX} buildMs=1 missingMs=2 readMs=3 uploadMs=4 manifestMs=5`;
  const line = formatRemoteCreateLine({ ...BASE, pushTimings: { buildMs: 1, missingMs: 2, readMs: 3, uploadMs: 4, manifestMs: 5 } });
  assert.equal(line, `${BASE_LINE} haveTreeMs=-1`, 'the five base phases are byte-identical, haveTreeMs follows');
  assert.equal(line.slice(0, BASE_LINE.length), BASE_LINE, 'and they are still a contiguous prefix');

  // The probe's own value rides the same slot — including the fast path, where it is the ONLY phase
  // that cost anything (everything else is a real 0 from push.js, not -1).
  const hit = formatRemoteCreateLine({
    ...BASE,
    pushTimings: { buildMs: 12, haveTreeMs: 3, missingMs: 0, readMs: 0, uploadMs: 0, manifestMs: 0 },
  });
  assert.equal(hit, `${PREFIX} buildMs=12 missingMs=0 readMs=0 uploadMs=0 manifestMs=0 haveTreeMs=3`);
  assert.match(hit, / manifestMs=0 haveTreeMs=3$/, 'the line ENDS with manifestMs=.. haveTreeMs=..');

  // A phase that is present but not a usable number reads -1 in its own slot only.
  const onlyManifest = `${PREFIX} buildMs=-1 missingMs=-1 readMs=-1 uploadMs=-1 manifestMs=5`;
  assert.equal(
    formatRemoteCreateLine({ ...BASE, pushTimings: { manifestMs: 5, haveTreeMs: NaN } }),
    `${onlyManifest} haveTreeMs=-1`,
    'a non-finite haveTreeMs is -1 and moves nothing else',
  );
  assert.equal(
    formatRemoteCreateLine({ ...BASE, pushTimings: { manifestMs: 5, haveTreeMs: 0 } }),
    `${onlyManifest} haveTreeMs=0`,
    'a real 0 is 0, never -1 (the fast path costs the probe and nothing else)',
  );
});

// ---------------------------------------------------------------------------
// The create dial
// (`sendRemoteCreate`) passes a `proxyEnv:{}` agent ONLY while an env proxy is active; with none it
// passes NO `agent` key at all — the pre-change dial, byte for byte (the OWNER HARD REQUIREMENT).
// The real ws-dial half is in tests-integration/box-peer-direct.test.js; the
// reach-dialer attach half is in tests/reach-dialer-link-watch.test.js.
// ---------------------------------------------------------------------------

const EGRESS_PROXY_KEYS = ['NODE_USE_ENV_PROXY', 'HTTPS_PROXY', 'HTTP_PROXY', 'https_proxy', 'http_proxy', 'NO_PROXY', 'no_proxy'];

/** Run `fn` with `values` overlaid on the 7 proxy env keys, restoring the exact bytes afterwards. */
async function withEgressEnv(values, fn) {
  const saved = new Map();
  for (const key of EGRESS_PROXY_KEYS) {
    saved.set(key, Object.prototype.hasOwnProperty.call(process.env, key) ? process.env[key] : null);
  }
  try {
    for (const key of EGRESS_PROXY_KEYS) delete process.env[key];
    for (const [key, value] of Object.entries(values)) process.env[key] = value;
    return await fn();
  } finally {
    for (const [key, value] of saved) {
      if (value === null) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

/** The measured shape of an active env proxy: the switch AND a proxy URL, NO_PROXY empty. */
function activeEgressEnv(proxyPort) {
  return {
    NODE_USE_ENV_PROXY: '1',
    HTTPS_PROXY: `http://127.0.0.1:${proxyPort}`,
    HTTP_PROXY: `http://127.0.0.1:${proxyPort}`,
    NO_PROXY: '',
  };
}

class EgressFakeWs extends EventEmitter {
  constructor(url, options) {
    super();
    this.url = url;
    this.options = options;
    EgressFakeWs.instances.push(this);
  }

  ping() {}

  close() {}

  terminate() {}
}
EgressFakeWs.instances = [];

/** Dial one create through a fake socket and report the options object the dial built. */
async function captureCreateDialOptions() {
  EgressFakeWs.instances = [];
  const pending = sendRemoteCreate({
    machineUrl: 'http://127.0.0.1:1',
    payload: { id: 'create-1' },
    deps: {
      WebSocket: EgressFakeWs,
      authHeaders: () => ({ authorization: 'Bearer ctmtest' }),
      machineRow: () => null,
      // No `timeoutMs`: `setTimeoutFn` returns a non-timer, so no real deadline is ever armed (and
      // no production deadline is shrunk — tools/test-timing-lint.js TM-6).
      setTimeoutFn: () => 1,
      clearTimeoutFn: () => {},
    },
  });
  // The promise executor runs synchronously, so the socket exists before the call returns.
  const socket = EgressFakeWs.instances[0];
  assert.ok(socket, 'the create dial constructed a socket');
  const options = socket.options;
  setImmediate(() => socket.emit('close'));
  const result = await pending;
  assert.equal(result.ok, false, 'the fake socket never answers');
  assert.equal(EgressFakeWs.instances.length, 1);
  return options;
}

test('remote-machine-create inactive: the create dial passes NO `agent` option', async () => {
  const options = await withEgressEnv({}, captureCreateDialOptions);
  assert.equal(Object.prototype.hasOwnProperty.call(options, 'agent'), false);
});

test('remote-machine-create active: the create dial passes a proxyEnv:{} agent (0 proxy hits)', async () => {
  const options = await withEgressEnv(activeEgressEnv(9992), captureCreateDialOptions);
  assert.ok(options.agent instanceof http.Agent);
  assert.deepEqual(options.agent.options.proxyEnv, {});
});
