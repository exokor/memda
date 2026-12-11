'use strict';

// The READ-ONLY CHECK TOOL's parsers and its exit-code contract, with INJECTED command output so no
// real process is scanned and no socket is opened.
//
//   (unit half)  a clean input exits 0; a non-loopback listener owned by the instance tree exits
//                      1; an `-L`-only ssh job exits 0; an `-R` ssh job exits 1.
//
// @test-inputs: ../bin/outbound-only-check.js ../lib/data-dir.js

const test = require('node:test');
const assert = require('node:assert/strict');

const check = require('../bin/outbound-only-check');

// An injected `exec(cmd, args)` that returns canned output for the two reads the tool makes.
function fakeExec({ lsof = '', psTable = '', psArgs = '' } = {}) {
  return (cmd, args) => {
    if (cmd === 'lsof') return lsof;
    if (cmd === 'ps' && args.includes('pid=,ppid=')) return psTable;
    if (cmd === 'ps' && args.includes('pid=,args=')) return psArgs;
    if (cmd === 'ps' && args.includes('pid=,command=')) return ''; // the data-dir scan
    return '';
  };
}

/** A machine-self answer with the fact in force. */
const inForce = async () => ({ ok: true, status: 200, body: { ok: true, inForce: true, self: { outboundOnly: true } } });

// ── the pure parsers (shapes lsof/ps really emit) ────────────────────────────────────────────────

test('parseLsofListeners reads the NAME cell past the node column and skips the header', () => {
  const output = [
    'COMMAND   PID   USER   FD   TYPE             DEVICE SIZE/OFF NODE NAME',
    'node    12345 alice   23u  IPv4 0x1a2b3c4d5e6f      0t0  TCP 127.0.0.1:4456 (LISTEN)',
    'memda   12346 alice   19u  IPv6 0xdeadbeef          0t0  TCP [::1]:4457 (LISTEN)',
    '',
  ].join('\n');
  const rows = check.parseLsofListeners(output);
  assert.equal(rows.length, 2);
  assert.deepEqual(rows[0], { command: 'node', pid: 12345, name: '127.0.0.1:4456 (LISTEN)' });
  assert.deepEqual(rows[1], { command: 'memda', pid: 12346, name: '[::1]:4457 (LISTEN)' });
});

test('listenerIsLoopback accepts loopback spellings and rejects every off-host or wildcard bind', () => {
  for (const name of ['127.0.0.1:4456 (LISTEN)', '[::1]:4457 (LISTEN)', 'localhost:4456', '127.5.5.5:1']) {
    assert.equal(check.listenerIsLoopback(name), true, `${name} is loopback`);
  }
  for (const name of ['*:4456 (LISTEN)', '0.0.0.0:4456 (LISTEN)', '[::]:4456 (LISTEN)', '192.0.2.5:4456', 'example.invalid:1', 'not-an-address']) {
    assert.equal(check.listenerIsLoopback(name), false, `${name} is not loopback`);
  }
});

test('processTreePids walks the whole descendant tree and nothing else', () => {
  const rows = check.parseProcessTable('100 1\n101 100\n102 101\n200 1\n');
  const tree = check.processTreePids(100, rows);
  assert.deepEqual([...tree].sort((a, b) => a - b), [100, 101, 102]);
  assert.equal(tree.has(200), false, 'a sibling process is not in the tree');
});

test('parseSshForwards counts -R and -o RemoteForward, lists -L as info only', () => {
  const ps = [
    '300 ssh -N -R 8080:localhost:80 example.invalid',
    '301 ssh -N -L 9090:localhost:90 example.invalid',
    '302 ssh -o RemoteForward=7070:localhost:70 example.invalid',
    '303 ssh -o LocalForward=6060:localhost:60 example.invalid',
    '304 node server.js -R not-ssh',
    '',
  ].join('\n');
  const parsed = check.parseSshForwards(ps);
  assert.deepEqual(parsed.remote, [
    { pid: 300, forward: '8080:localhost:80' },
    { pid: 302, forward: '7070:localhost:70' },
  ]);
  assert.deepEqual(parsed.local, [
    { pid: 301, forward: '9090:localhost:90' },
    { pid: 303, forward: '6060:localhost:60' },
  ]);
});

test('parseTunnelProcesses matches the tunnel programs and the tailscale serve/funnel mode only', () => {
  const ps = [
    '400 cloudflared tunnel run x',
    '401 /usr/local/bin/ngrok http 8080',
    '402 devtunnel host -p 8080',
    '403 tailscale serve https / http://127.0.0.1:4456',
    '404 tailscale status',
    '405 node server.js',
    '',
  ].join('\n');
  const labels = check.parseTunnelProcesses(ps).map((row) => `${row.pid}:${row.label}`);
  assert.deepEqual(labels, ['400:cloudflared', '401:ngrok', '402:devtunnel', '403:tailscale serve/funnel']);
});

// ── the exit-code contract through `collect` ─────────────────────────────────────────────────────

const CLEAN_LSOF = [
  'COMMAND   PID USER FD TYPE DEVICE SIZE/OFF NODE NAME',
  'node    100 alice 23u IPv4 0x1 0t0 TCP 127.0.0.1:4456 (LISTEN)',
  'memda   101 alice 19u IPv6 0x2 0t0 TCP [::1]:4457 (LISTEN)',
].join('\n');
const TABLE = '100 1\n101 100\n';

test('a clean input (loopback listeners only) exits 0', async () => {
  const report = await check.collect({
    port: 4456,
    exec: fakeExec({ lsof: CLEAN_LSOF, psTable: TABLE, psArgs: '100 node server.js\n101 memda\n' }),
    httpGet: inForce,
  });
  assert.equal(report.refused, false);
  assert.deepEqual(report.counts, { listeners: 0, remoteForwards: 0, tunnels: 0 });
  assert.equal(report.exitCode, 0);
  assert.equal(report.inForce, true, 'the in-force state is read from the loopback machine-self');
});

test('a non-loopback listener owned by the instance tree exits 1', async () => {
  const lsof = `${CLEAN_LSOF}\nnode    100 alice 24u IPv4 0x3 0t0 TCP 192.0.2.5:8080 (LISTEN)`;
  const report = await check.collect({
    port: 4456,
    exec: fakeExec({ lsof, psTable: TABLE, psArgs: '100 node server.js\n' }),
    httpGet: inForce,
  });
  assert.equal(report.counts.listeners, 1);
  assert.equal(report.exitCode, 1);
});

test('a non-loopback listener NOT in the instance tree is info only (exits 0)', async () => {
  const lsof = `${CLEAN_LSOF}\nother   999 bob 5u IPv4 0x4 0t0 TCP 192.0.2.9:9999 (LISTEN)`;
  const report = await check.collect({
    port: 4456,
    exec: fakeExec({ lsof, psTable: TABLE, psArgs: '100 node server.js\n' }),
    httpGet: inForce,
  });
  assert.equal(report.counts.listeners, 0);
  assert.equal(report.sections.listeners.foreign.length, 1);
  assert.equal(report.exitCode, 0);
});

test('an ssh job with only -L exits 0; one with -R exits 1', async () => {
  const localOnly = await check.collect({
    port: 4456,
    exec: fakeExec({ lsof: CLEAN_LSOF, psTable: TABLE, psArgs: '100 node server.js\n300 ssh -N -L 9090:localhost:90 example.invalid\n' }),
    httpGet: inForce,
  });
  assert.equal(localOnly.counts.remoteForwards, 0);
  assert.equal(localOnly.exitCode, 0);

  const remote = await check.collect({
    port: 4456,
    exec: fakeExec({ lsof: CLEAN_LSOF, psTable: TABLE, psArgs: '100 node server.js\n300 ssh -N -R 8080:localhost:80 example.invalid\n' }),
    httpGet: inForce,
  });
  assert.equal(remote.counts.remoteForwards, 1);
  assert.equal(remote.exitCode, 1);
});

test('a tunnel process exits 1', async () => {
  const report = await check.collect({
    port: 4456,
    exec: fakeExec({ lsof: CLEAN_LSOF, psTable: TABLE, psArgs: '100 node server.js\n400 cloudflared tunnel run x\n' }),
    httpGet: inForce,
  });
  assert.equal(report.counts.tunnels, 1);
  assert.equal(report.exitCode, 1);
});

// ── failure paths of the calls this tool added ───────────────────────────────────────────────────

test('a throwing exec reads as empty (never a failed check)', async () => {
  const report = await check.collect({
    port: 4456,
    exec: () => { throw new Error('boom'); },
    httpGet: async () => { throw new Error('boom'); },
  });
  assert.deepEqual(report.counts, { listeners: 0, remoteForwards: 0, tunnels: 0 });
  assert.equal(report.exitCode, 0);
  assert.equal(report.sections.machineSelf.read, false, 'an unreadable machine-self is "not read", not an exception');
});

test('an unreadable machine-self leaves inForce false and the table still renders', async () => {
  const report = await check.collect({
    port: 4456,
    exec: fakeExec({ lsof: CLEAN_LSOF, psTable: TABLE, psArgs: '' }),
    httpGet: async () => ({ ok: false, error: 'timeout' }),
  });
  assert.equal(report.inForce, false);
  assert.equal(report.sections.machineSelf.error, 'timeout');
  const text = check.renderTable(report);
  assert.match(text, /machine-self not read/);
  assert.match(text, /READ-ONLY/);
});

test('the primary ports 3456/3457 are refused unless --primary is passed', async () => {
  for (const port of [3456, 3457]) {
    const report = await check.collect({ port, exec: fakeExec({}), httpGet: inForce });
    assert.equal(report.refused, true, `port ${port} is refused`);
    assert.equal(report.exitCode, 1);
  }
});

test('--primary lifts the refusal for a read-only look at the live primary', async () => {
  const args = check.parseArgs(['--port', '3456', '--primary']);
  assert.equal(args.primary, true);
  assert.equal(check.parseArgs(['--port', '3456']).primary, false, 'off by default');
  const report = await check.collect({
    port: 3456,
    primary: true,
    exec: fakeExec({ lsof: CLEAN_LSOF.replace(/4456/g, '3456').replace(/4457/g, '3457'), psTable: TABLE, psArgs: '100 node server.js\n101 memda\n' }),
    httpGet: inForce,
  });
  assert.equal(report.refused, false);
  assert.equal(report.exitCode, 0);
  assert.equal(report.inForce, true);
});

test('--json prints the report and --port parses', () => {
  const args = check.parseArgs(['--port', '4456', '--json', '--timeout-ms', '900']);
  assert.equal(args.port, 4456);
  assert.equal(args.json, true);
  assert.equal(args.timeoutMs, 900);
});
