'use strict';

// Live status prompt dismissal: the dismissal is a server
// setting, so it survives a restart of the same data dir. The server child runs under a temporary
// HOME so /api/otel/status and the boot prune can never read or write the user's real agent configs.

const { test, before, after } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { startServer } = require('../tests/helpers/server-fixture');
const { testFetch } = require('../../../tools/test-http');

let tmp;
let dataDir;
let home;
let server;

async function boot(port) {
  return startServer({ dataDir, port, env: { HOME: home } });
}
async function post(pathname, body) {
  const res = await testFetch(`${server.url}${pathname}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: typeof body === 'string' ? body : JSON.stringify(body),
  });
  return { status: res.status, json: await res.json().catch(() => null) };
}
async function status() {
  return (await testFetch(`${server.url}/api/otel/status`)).json();
}

before(async () => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-otel-dismiss-'));
  dataDir = path.join(tmp, 'data');
  home = path.join(tmp, 'home');
  fs.mkdirSync(dataDir, { recursive: true });
  fs.mkdirSync(home, { recursive: true });
  server = await boot();
});
after(async () => {
  if (server) await server.stop();
  fs.rmSync(tmp, { recursive: true, force: true });
});

test('/api/otel/status carries the structural shape and an empty dismissed list', async () => {
  const s = await status();
  assert.deepStrictEqual(s.dismissed, []);
  assert.strictEqual(s.port, server.port);
  const claude = s.agents['claude-code'];
  assert.strictEqual(claude.installed, false);
  assert.strictEqual(claude.state, 'missing');
  assert.ok(Array.isArray(claude.missing) && claude.missing.length > 0);
  assert.ok(Array.isArray(claude.extra));
  assert.strictEqual(claude.mode, 'hooks');
  // Nothing was received on this fresh instance, so no record evidence is claimed.
  for (const a of [claude, s.agents.codex]) {
    assert.strictEqual(a.configured, false);
    assert.strictEqual(a.last_record_at, null);
    assert.strictEqual(a.records_24h, 0);
  }
  const cursor = s.agents.cursor;
  assert.strictEqual(cursor.state, 'missing');
  assert.strictEqual(cursor.installed, false);
  assert.strictEqual(cursor.mode, 'hooks');
  assert.ok(Array.isArray(cursor.missing) && cursor.missing.length > 0);
});

test('dismiss persists across a server restart; unknown ids are dropped; dismissed:false removes', async () => {
  const r = await post('/api/otel/prompt-dismiss', { agents: ['claude-code', 'codex', 'no-such-agent'], dismissed: true });
  assert.strictEqual(r.status, 200);
  assert.deepStrictEqual(r.json, { ok: true, dismissed: ['claude-code', 'codex'] });
  // Idempotent: a repeat does not duplicate.
  const again = await post('/api/otel/prompt-dismiss', { agents: ['claude-code'], dismissed: true });
  assert.deepStrictEqual(again.json.dismissed, ['claude-code', 'codex']);
  assert.deepStrictEqual((await status()).dismissed, ['claude-code', 'codex']);

  const port = server.port;
  await server.stop();
  server = await boot(port);
  assert.deepStrictEqual((await status()).dismissed, ['claude-code', 'codex'], 'survives the restart');

  const removed = await post('/api/otel/prompt-dismiss', { agents: ['codex'], dismissed: false });
  assert.deepStrictEqual(removed.json, { ok: true, dismissed: ['claude-code'] });
  assert.deepStrictEqual((await status()).dismissed, ['claude-code']);
});

test('dismiss: a non-array agents is a 400', async () => {
  const r = await post('/api/otel/prompt-dismiss', { agents: 'claude-code', dismissed: true });
  assert.strictEqual(r.status, 400);
  assert.strictEqual(r.json.ok, false);
});

test('install: the response carries the recomputed status and ok follows it', async () => {
  // Under the temporary HOME: install writes the plan, status recomputes to installed.
  const res = await testFetch(`${server.url}/api/otel/install?agent=claude-code`, { method: 'POST' });
  const j = await res.json();
  assert.strictEqual(j.ok, true);
  assert.strictEqual(j.status.state, 'installed');
  assert.ok(fs.existsSync(path.join(home, '.claude', 'settings.json')), 'wrote under the temp HOME');
  assert.ok(!fs.readFileSync(path.join(home, '.claude', 'settings.json'), 'utf8').includes('__ctmMarker'));
  assert.strictEqual((await status()).agents['claude-code'].installed, true);
});
