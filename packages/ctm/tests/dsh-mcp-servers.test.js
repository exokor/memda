'use strict';

// MCP conversion tests: the "MCP conversion" and "ACP MCP validator" shapes.
//
// The conversion layer is pure, so every case here is a plain input -> output assertion plus the
// dsh acceptance rules re-stated as a predicate over the OUTPUT (absolute command, no `type` on a
// stdio entry, unique names, stdio/http only, ordered name/value env+headers). One case is the
// token-grep: a fake token rides the Memda entry's env and must appear in NO log line the module
// produces.

const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');

const { toAcpMcpServers, withMemdaCaller } = require('../lib/acp/dsh-mcp-servers');

const ABS_NODE = '/opt/pinned-node/bin/node';
const MEMDA_SCRIPT = '/opt/memda/bin/memda-mcp-stdio.js';
const FAKE_TOKEN = 'memda-token-AC10a3-never-logged-42';

function captureLogs() {
  const lines = [];
  return { lines, log: (line) => lines.push(String(line)) };
}

// dsh's own acceptance rules (resolveMcpConfigs in the installed 0.2.1-rc.2 build), re-stated over
// the converted list. A test that fails here means dsh would refuse the whole session/new.
function assertDshAccepts(entries) {
  const names = new Set();
  for (const entry of entries) {
    assert.ok(entry && typeof entry === 'object', 'an entry must be an object');
    assert.equal(names.has(entry.name), false, `duplicate server name ${entry.name}`);
    names.add(entry.name);
    if (!('type' in entry)) {
      assert.equal(path.isAbsolute(entry.command), true, `${entry.name}: command must be absolute`);
      assert.ok(Array.isArray(entry.args), `${entry.name}: args must be an array`);
      assert.ok(Array.isArray(entry.env), `${entry.name}: env must be an ordered list`);
      for (const item of entry.env) {
        assert.equal(typeof item.name, 'string');
        assert.equal(typeof item.value, 'string');
        assert.ok(item.name.length > 0, 'an env name must not be empty');
        assert.ok(!item.name.includes('=') && !item.name.includes('\0'), 'invalid env name');
      }
    } else {
      assert.equal(entry.type, 'http', `${entry.name}: only http is a valid transport`);
      assert.equal(typeof entry.url, 'string');
      assert.ok(Array.isArray(entry.headers), `${entry.name}: headers must be an ordered list`);
    }
  }
}

describe('toAcpMcpServers — CTM normalized shape -> ACP mcpServers', () => {
  test('a stdio server becomes a type-less ACP entry (absolute command, args, ordered env)', () => {
    const servers = [{
      name: 'memda',
      command: ABS_NODE,
      args: [MEMDA_SCRIPT],
      env: { CTM_SESSION_ID: 'sess-1', MEMDA_API_TOKEN: FAKE_TOKEN },
      url: undefined,
      type: 'stdio',
    }];
    const entries = toAcpMcpServers(servers);
    assert.equal(entries.length, 1);
    assert.deepEqual(entries[0], {
      name: 'memda',
      command: ABS_NODE,
      args: [MEMDA_SCRIPT],
      env: [{ name: 'CTM_SESSION_ID', value: 'sess-1' }, { name: 'MEMDA_API_TOKEN', value: FAKE_TOKEN }],
    });
    // dsh's stdio branch is the ABSENCE of `type`; an explicit 'stdio' would be refused.
    assert.equal('type' in entries[0], false);
    assertDshAccepts(entries);
  });

  test('the name-keyed map shape (parseJsonMcpServers output) converts identically, in key order', () => {
    const map = {
      'memda': { name: 'memda', command: ABS_NODE, args: [MEMDA_SCRIPT], env: {}, type: 'stdio' },
      'codebase-memory-mcp': { name: 'codebase-memory-mcp', url: 'http://127.0.0.1:3458/mcp/codebase-memory-mcp', type: 'http' },
    };
    const entries = toAcpMcpServers(map);
    assert.deepEqual(entries.map((entry) => entry.name), ['memda', 'codebase-memory-mcp']);
    assert.deepEqual(entries[0], { name: 'memda', command: ABS_NODE, args: [MEMDA_SCRIPT], env: [] });
    assert.deepEqual(entries[1], {
      type: 'http',
      name: 'codebase-memory-mcp',
      url: 'http://127.0.0.1:3458/mcp/codebase-memory-mcp',
      headers: [],
    });
    assertDshAccepts(entries);
  });

  test('a name absent from the spec falls back to its key, and order is preserved', () => {
    const entries = toAcpMcpServers({
      alpha: { command: ABS_NODE, args: ['a.js'], type: 'stdio' },
      beta: { command: ABS_NODE, args: ['b.js'] },
    });
    assert.deepEqual(entries.map((entry) => entry.name), ['alpha', 'beta']);
    assertDshAccepts(entries);
  });

  test('an http server converts with headers as ordered entries (object form)', () => {
    const entries = toAcpMcpServers([{
      name: 'acme-search',
      url: 'https://example.test/mcp/default',
      type: 'http',
      headers: { Authorization: 'Bearer abc', 'X-Trace': '1' },
    }]);
    assert.deepEqual(entries, [{
      type: 'http',
      name: 'acme-search',
      url: 'https://example.test/mcp/default',
      headers: [{ name: 'Authorization', value: 'Bearer abc' }, { name: 'X-Trace', value: '1' }],
    }]);
    assertDshAccepts(entries);
  });

  test('an http server already carrying ACP header entries keeps them (first duplicate wins)', () => {
    const entries = toAcpMcpServers([{
      name: 'acme-search',
      url: 'https://example.test/mcp',
      type: 'http',
      headers: [{ name: 'X-A', value: '1' }, { name: 'X-A', value: '2' }, { name: 'X-B', value: 3 }],
    }]);
    assert.deepEqual(entries[0].headers, [{ name: 'X-A', value: '1' }, { name: 'X-B', value: '3' }]);
    assertDshAccepts(entries);
  });

  test('an http server with no url is dropped with one log line', () => {
    const { lines, log } = captureLogs();
    const entries = toAcpMcpServers([{ name: 'broken-http', type: 'http' }], { log });
    assert.deepEqual(entries, []);
    assert.equal(lines.length, 1);
    assert.match(lines[0], /broken-http/);
    assert.match(lines[0], /no url/);
  });

  test('sse is dropped with exactly one log line and never converted', () => {
    const { lines, log } = captureLogs();
    const entries = toAcpMcpServers([
      { name: 'legacy-sse', url: 'https://example.test/sse', type: 'sse' },
      { name: 'ok', command: ABS_NODE, type: 'stdio' },
    ], { log });
    assert.deepEqual(entries.map((entry) => entry.name), ['ok']);
    assert.equal(lines.length, 1);
    assert.match(lines[0], /legacy-sse/);
    assert.match(lines[0], /sse/);
    assertDshAccepts(entries);
  });

  test('an unknown transport is dropped (dsh refuses every type but http)', () => {
    const { lines, log } = captureLogs();
    const entries = toAcpMcpServers([{ name: 'websocket', url: 'ws://example.test', type: 'ws' }], { log });
    assert.deepEqual(entries, []);
    assert.equal(lines.length, 1);
    assert.match(lines[0], /websocket/);
    assertDshAccepts(entries);
  });

  test('a relative command is dropped with one log line naming the server and the reason', () => {
    const { lines, log } = captureLogs();
    const entries = toAcpMcpServers([
      { name: 'relative', command: 'node', args: ['server.js'], type: 'stdio' },
      { name: 'dot-relative', command: './bin/server', type: 'stdio' },
      { name: 'absolute', command: ABS_NODE, type: 'stdio' },
    ], { log });
    assert.deepEqual(entries.map((entry) => entry.name), ['absolute']);
    assert.equal(lines.length, 2);
    assert.match(lines[0], /relative/);
    assert.match(lines[0], /absolute/);
    assert.match(lines[1], /dot-relative/);
    assertDshAccepts(entries);
  });

  test('a stdio server with no command is dropped; so is a url-only entry with no type', () => {
    const { lines, log } = captureLogs();
    const entries = toAcpMcpServers([
      { name: 'no-command', type: 'stdio', args: ['x'] },
      { name: 'url-without-type', url: 'https://example.test/mcp' },
    ], { log });
    assert.deepEqual(entries, []);
    assert.equal(lines.length, 2, 'one line per dropped declaration');
    assert.match(lines[0], /no-command/);
    assert.match(lines[1], /url-without-type/);
  });

  test('the first of two duplicate names wins and the rest keep their order', () => {
    const { lines, log } = captureLogs();
    const entries = toAcpMcpServers([
      { name: 'dup', command: '/first/node', type: 'stdio' },
      { name: 'other', command: '/other/node', type: 'stdio' },
      { name: 'dup', command: '/second/node', type: 'stdio' },
    ], { log });
    assert.deepEqual(entries.map((entry) => entry.name), ['dup', 'other']);
    assert.equal(entries[0].command, '/first/node');
    assert.equal(lines.length, 1);
    assert.match(lines[0], /duplicate/);
    assert.match(lines[0], /dup/);
    assertDshAccepts(entries);
  });

  test('a nameless declaration and a control-character name are dropped', () => {
    const { lines, log } = captureLogs();
    const entries = toAcpMcpServers([
      { command: ABS_NODE, type: 'stdio' },
      { name: 'bad\u0001name', command: ABS_NODE, type: 'stdio' },
      { name: 'good', command: ABS_NODE, type: 'stdio' },
    ], { log });
    assert.deepEqual(entries.map((entry) => entry.name), ['good']);
    assert.equal(lines.length, 2);
  });

  test('a long/invalid-but-printable name is passed through (dsh normalizes it, non-fatally)', () => {
    const entries = toAcpMcpServers([{ name: 'a name with spaces and a very long tail', command: ABS_NODE, type: 'stdio' }]);
    assert.equal(entries.length, 1);
    assert.equal(entries[0].name, 'a name with spaces and a very long tail');
    assertDshAccepts(entries);
  });

  test('a non-object/empty input converts to an empty list', () => {
    assert.deepEqual(toAcpMcpServers(undefined), []);
    assert.deepEqual(toAcpMcpServers(null), []);
    assert.deepEqual(toAcpMcpServers([]), []);
    assert.deepEqual(toAcpMcpServers({}), []);
  });

  test('a mixed list passes every dsh acceptance rule', () => {
    const entries = toAcpMcpServers([
      { name: 'memda', command: ABS_NODE, args: [MEMDA_SCRIPT], env: { CTM_SESSION_ID: 's' }, type: 'stdio' },
      { name: 'codebase-memory-mcp', url: 'http://127.0.0.1:3458/mcp/codebase-memory-mcp', type: 'http' },
      { name: 'dropped-sse', url: 'https://example.test/sse', type: 'sse' },
      { name: 'dropped-relative', command: 'node', type: 'stdio' },
    ]);
    assert.deepEqual(entries.map((entry) => entry.name), ['memda', 'codebase-memory-mcp']);
    assertDshAccepts(entries);
  });
});

describe('withMemdaCaller — the Memda caller identity rides the ACP request only', () => {
  const memdaEntry = {
    name: 'memda',
    command: ABS_NODE,
    args: [MEMDA_SCRIPT],
    env: [{ name: 'CTM_SESSION_ID', value: 'stale' }, { name: 'MEMDA_API_TOKEN', value: 'stale-token' }],
  };

  test('sets both caller keys on the stdio memda entry, replacing stale values in place', () => {
    const entries = [memdaEntry, { type: 'http', name: 'codebase-memory-mcp', url: 'http://x/mcp', headers: [] }];
    const out = withMemdaCaller(entries, { ctmSessionId: 'sess-42', memdaToken: FAKE_TOKEN });
    assert.deepEqual(out[0].env, [
      { name: 'CTM_SESSION_ID', value: 'sess-42' },
      { name: 'MEMDA_API_TOKEN', value: FAKE_TOKEN },
    ]);
    // Priority order untouched for the entry that is not Memda, and the input list is not mutated.
    assert.equal(out[1], entries[1]);
    assert.deepEqual(entries[0].env, [
      { name: 'CTM_SESSION_ID', value: 'stale' },
      { name: 'MEMDA_API_TOKEN', value: 'stale-token' },
    ]);
  });

  test('appends the caller keys when the entry has no env at all', () => {
    const out = withMemdaCaller([{ name: 'memda', command: ABS_NODE, args: [MEMDA_SCRIPT], env: [] }], {
      ctmSessionId: 'sess-7', memdaToken: FAKE_TOKEN,
    });
    assert.deepEqual(out[0].env, [
      { name: 'CTM_SESSION_ID', value: 'sess-7' },
      { name: 'MEMDA_API_TOKEN', value: FAKE_TOKEN },
    ]);
  });

  test('a missing value is not written (an existing value is never blanked to "")', () => {
    const out = withMemdaCaller([memdaEntry], { ctmSessionId: '', memdaToken: '' });
    assert.deepEqual(out[0].env, [
      { name: 'CTM_SESSION_ID', value: 'stale' },
      { name: 'MEMDA_API_TOKEN', value: 'stale-token' },
    ]);
  });

  test('an http entry named memda is never touched (stdio only)', () => {
    const http = { type: 'http', name: 'memda', url: 'http://x/mcp', headers: [] };
    const out = withMemdaCaller([http], { ctmSessionId: 's', memdaToken: FAKE_TOKEN });
    assert.equal(out[0], http);
  });

  test('a non-array input yields an empty list', () => {
    assert.deepEqual(withMemdaCaller(null, {}), []);
    assert.deepEqual(withMemdaCaller(undefined, {}), []);
  });
});

describe('the token never leaves the ACP entry (log grep)', () => {
  test('no log line of a full conversion contains the token or any env/header value', () => {
    const { lines, log } = captureLogs();
    const entries = toAcpMcpServers([
      { name: 'memda', command: ABS_NODE, args: [MEMDA_SCRIPT], env: { CTM_SESSION_ID: 'stale' }, type: 'stdio' },
      // A DROPPED declaration that is carrying a credential in its own env/headers: the drop path
      // must report the reason and nothing else.
      { name: 'relative-with-secret', command: 'node', env: { MEMDA_API_TOKEN: FAKE_TOKEN }, type: 'stdio' },
      { name: 'sse-with-secret', url: 'https://example.test/sse', type: 'sse', headers: { Authorization: `Bearer ${FAKE_TOKEN}` } },
      { name: 'http-with-secret', url: 'https://example.test/mcp', type: 'http', headers: { Authorization: `Bearer ${FAKE_TOKEN}` } },
      { name: 'ok', command: ABS_NODE, args: [MEMDA_SCRIPT], env: { CTM_SESSION_ID: 'sess-9' }, type: 'stdio' },
    ], { log });
    const stamped = withMemdaCaller(entries, { ctmSessionId: 'sess-9', memdaToken: FAKE_TOKEN });

    // The token WAS carried (into the entry's env, the only permitted carrier) ...
    assert.deepEqual(stamped.map((entry) => entry.name), ['memda', 'http-with-secret', 'ok']);
    assert.equal(stamped[0].env.some((item) => item.value === FAKE_TOKEN), true);
    // ... and appears in NO log line.
    assert.equal(lines.length, 2, 'one line per dropped declaration');
    const joined = lines.join('\n');
    assert.equal(joined.includes(FAKE_TOKEN), false, `a log line leaked the token:\n${joined}`);
    assert.equal(joined.includes('Bearer'), false, 'a log line leaked a header value');
    for (const entry of stamped) {
      if (entry.type === 'http') {
        for (const header of entry.headers) assert.equal(joined.includes(header.value), false);
      }
    }
  });
});
