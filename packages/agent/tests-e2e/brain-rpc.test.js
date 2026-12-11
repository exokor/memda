'use strict';

// Phase 3 regressions: the skill-subprocess brain write RPC.
//  - lib/brain-rpc.js client: gating, fallback, permanent-disable semantics.
//  - workers/brain-owner-worker.js brainCall op: whitelist enforcement +
//    real execution through the single-writer thread.

const { describe, it, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const brainRpc = require('../lib/brain-rpc');

function startStubDaemon(handler) {
  return new Promise((resolve) => {
    const server = http.createServer(handler);
    server.listen(0, '127.0.0.1', () => resolve(server));
  });
}

describe('brain-rpc client', () => {
  const savedEnv = {};
  before(() => {
    for (const k of ['MEMDA_SKILL_DIR', 'MEMDA_PORT', 'MEMDA_API_TOKEN', 'MEMDA_SKILL_BRAIN_RPC']) {
      savedEnv[k] = process.env[k];
    }
  });
  after(() => {
    for (const [k, v] of Object.entries(savedEnv)) {
      if (v === undefined) delete process.env[k]; else process.env[k] = v;
    }
    brainRpc._resetForTests();
  });
  beforeEach(() => {
    brainRpc._resetForTests();
    delete process.env.MEMDA_SKILL_DIR;
    delete process.env.MEMDA_SKILL_BRAIN_RPC;
  });

  it('is disabled outside skill subprocesses and when flagged off', async () => {
    assert.equal(brainRpc.enabled(), false);
    const res = await brainRpc.call('setKv', ['k', 'v']);
    assert.equal(res.ok, false);
    assert.equal(res.skipped, true);

    process.env.MEMDA_SKILL_DIR = '/tmp/some-skill';
    assert.equal(brainRpc.enabled(), true);
    process.env.MEMDA_SKILL_BRAIN_RPC = '0';
    assert.equal(brainRpc.enabled(), false);
  });

  it('preserves direct ownership for a non-skill standalone caller', async () => {
    delete process.env.MEMDA_SKILL_DIR;
    delete process.env.MEMDA_BUNDLED_SKILL_NAME;
    let direct = 0;
    assert.equal(await brainRpc.callOrFallback('setKv', ['k', 'v'], () => { direct += 1; return 'direct'; }), 'direct');
    assert.equal(direct, 1);
  });

  it('routes calls to the daemon endpoint and returns the result', async () => {
    const seen = [];
    const server = await startStubDaemon((req, res) => {
      let body = '';
      req.on('data', (c) => { body += c; });
      req.on('end', () => {
        seen.push({ url: req.url, auth: req.headers.authorization, body: JSON.parse(body) });
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true, via: 'owner-worker', result: { id: 'x1', claimed: true } }));
      });
    });
    try {
      process.env.MEMDA_SKILL_DIR = '/tmp/some-skill';
      process.env.MEMDA_PORT = String(server.address().port);
      process.env.MEMDA_API_TOKEN = 'test-token';
      const res = await brainRpc.call('claimChannelMessageEvent', [{ channel: 'slack' }]);
      assert.equal(res.ok, true);
      assert.deepEqual(res.result, { id: 'x1', claimed: true });
      assert.equal(seen[0].url, '/api/memda/internal/brain-op');
      assert.equal(seen[0].auth, 'Bearer test-token');
      assert.equal(seen[0].body.method, 'claimChannelMessageEvent');
    } finally {
      server.close();
    }
  });

  it('permanently disables after 403 without replaying a direct write', async () => {
    const server = await startStubDaemon((req, res) => {
      res.writeHead(403, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: false, error: 'method not whitelisted' }));
    });
    try {
      process.env.MEMDA_SKILL_DIR = '/tmp/some-skill';
      process.env.MEMDA_PORT = String(server.address().port);
      const first = await brainRpc.call('rogueMethod', []);
      assert.equal(first.ok, false);
      assert.equal(brainRpc.enabled(), false); // no more attempts this process

      let fell = false;
      await assert.rejects(() => brainRpc.callOrFallback('rogueMethod', [], () => { fell = true; }), (error) => error.code === 'MEMDA_BRAIN_RPC_COMMIT_UNKNOWN' && error.outcome === 'commit_unknown');
      assert.equal(fell, false);
    } finally {
      server.close();
    }
  });

  it('disables after repeated connection failures without replaying an unknown write', async () => {
    process.env.MEMDA_SKILL_DIR = '/tmp/some-skill';
    process.env.MEMDA_PORT = '1'; // nothing listens here
    for (let i = 0; i < 3; i++) {
      const res = await brainRpc.call('setKv', ['k', 'v']);
      assert.equal(res.ok, false);
    }
    assert.equal(brainRpc.enabled(), false);
    let direct = 0;
    await assert.rejects(() => brainRpc.callOrFallback('setKv', ['k', 'v'], () => { direct += 1; }), (error) => error.code === 'MEMDA_BRAIN_RPC_COMMIT_UNKNOWN');
    assert.equal(direct, 0);
    assert.equal(await brainRpc.callOrFallback('setKv', ['k', 'v'], () => 'offline', { offlineOwner: true }), 'offline');
  });

  it('does not replay a mutation when the daemon commits then drops the acknowledgement', async () => {
    let mutations = 0;
    const server = await startStubDaemon((req) => { mutations += 1; req.socket.destroy(); });
    try {
      process.env.MEMDA_SKILL_DIR = '/tmp/some-skill';
      process.env.MEMDA_PORT = String(server.address().port);
      let direct = 0;
      await assert.rejects(() => brainRpc.callOrFallback('setKv', ['k', 'v'], () => { direct += 1; }), (error) => error.code === 'MEMDA_BRAIN_RPC_COMMIT_UNKNOWN' && error.outcome === 'commit_unknown');
      assert.equal(mutations, 1);
      assert.equal(direct, 0);
    } finally { server.close(); }
  });
});

describe('owner worker brainCall op (single-writer RPC backend)', () => {
  let tempDir = null;
  let client = null;

  before(async () => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-braincall-'));
    const { createBrainOwnerWorkerClient } = require('../lib/brain-owner-worker-client');
    client = createBrainOwnerWorkerClient({
      dbPath: path.join(tempDir, 'brain.db'),
      logger: { log: () => {}, warn: () => {}, error: () => {} },
    });
  });
  after(async () => {
    try { await client.close(); } catch {}
    if (tempDir) fs.rmSync(tempDir, { recursive: true, force: true });
  });

  it('executes whitelisted ledger writes through the worker thread', async () => {
    const ref = { channel: 'slack', conversationId: 'D0EXAMPLE01', threadId: 't1', messageId: 't1' };
    const claim = await client.brainCall('claimChannelMessageEvent', [ref]);
    assert.equal(claim.ok, true);
    assert.equal(claim.result.claimed, true);

    const dup = await client.brainCall('claimChannelMessageEvent', [ref]);
    assert.equal(dup.result.claimed, false);

    const done = await client.brainCall('completeChannelMessageEvent', [claim.result.id, { status: 'completed' }]);
    assert.equal(done.ok, true);
  });

  it('rejects non-whitelisted methods', async () => {
    await assert.rejects(
      () => client.brainCall('closeDb', []),
      /not whitelisted/,
    );
  });
});
