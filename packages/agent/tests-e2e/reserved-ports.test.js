'use strict';

const { test, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const net = require('node:net');

const RESERVED_PORTS_PATH = require.resolve('../tests/helpers/reserved-ports');

let originalEnv;

before(() => {
  originalEnv = process.env.CTM_TEST_RESERVED_PORTS;
});

after(() => {
  if (originalEnv === undefined) delete process.env.CTM_TEST_RESERVED_PORTS;
  else process.env.CTM_TEST_RESERVED_PORTS = originalEnv;
});

// Each test needs a fresh module instance so the internal `_usedPorts` Set
// (module-scope state) doesn't leak between cases.
function freshHelper() {
  delete require.cache[RESERVED_PORTS_PATH];
  // eslint-disable-next-line global-require
  return require('../tests/helpers/reserved-ports');
}

beforeEach(() => {
  delete process.env.CTM_TEST_RESERVED_PORTS;
});

test('reservedPorts() parses CTM_TEST_RESERVED_PORTS, dropping blanks/non-integers/non-positive', () => {
  process.env.CTM_TEST_RESERVED_PORTS = '5001, 5002,not-a-number,0,-3, ,5003';
  const { reservedPorts } = freshHelper();
  assert.deepEqual(reservedPorts(), [5001, 5002, 5003]);
});

test('pickPort() prefers a leased port and never binds one -- server is null, and a used lease is not reused', async () => {
  process.env.CTM_TEST_RESERVED_PORTS = '5010,5011';
  const { pickPort } = freshHelper();

  const first = await pickPort();
  assert.equal(first.port, 5010);
  assert.equal(first.server, null, 'a leased port must never be bound by the helper itself');

  const second = await pickPort();
  assert.equal(second.port, 5011, 'the already-used lease (5010) must not be handed out again');
  assert.equal(second.server, null);
});

test('pickPort() falls back to an OS ephemeral bind and hands back the LIVE listening server (no probe-then-close gap)', async () => {
  // No CTM_TEST_RESERVED_PORTS set (cleared in beforeEach) -- forces the
  // bind-and-hand-back fallback path.
  const { pickPort, pickPortNumber } = freshHelper();

  const { port, server } = await pickPort();
  assert.ok(Number.isInteger(port) && port > 0);
  assert.ok(server instanceof net.Server);
  assert.equal(server.address().port, port, 'the handle returned must already be listening on the reported port');
  await new Promise((resolve, reject) => server.close((err) => (err ? reject(err) : resolve())));

  // pickPortNumber() is the number-only convenience wrapper: it must close
  // the server it opened on the caller's behalf and still report the same
  // port that was live a moment ago.
  const numberOnly = await pickPortNumber();
  assert.ok(Number.isInteger(numberOnly) && numberOnly > 0);
  // The port must be free again immediately -- pickPortNumber() closed it.
  await new Promise((resolve, reject) => {
    const probe = net.createServer();
    probe.once('error', reject);
    probe.listen(numberOnly, '127.0.0.1', () => {
      probe.close(() => resolve());
    });
  });
});
