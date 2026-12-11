'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');

const { resolveAuthContext } = require('../lib/auth-context');
const { authorize, getHttpAuthRule } = require('../lib/auth-rules');
const { pollSyncPeerOnce } = require('../lib/hosted-sync-worker');
const { createPromptPurgePeerAdapter } = require('../lib/prompt-purge-peer-adapter');
const promptPurgeStore = require('../lib/prompt-purge-store');
const { replaceConversationFixture } = require('../tests/helpers/conversation-row-fixture');

function bearerToken(req) {
  const header = String(req.headers.authorization || '');
  const match = header.match(/^Bearer\s+(.+)$/i);
  return match ? match[1] : '';
}

function readJson(req) {
  return new Promise((resolve, reject) => {
    let body = '';
    req.on('data', (chunk) => {
      body += chunk;
      if (body.length > 2 * 1024 * 1024) {
        reject(new Error('body_too_large'));
        req.destroy();
      }
    });
    req.on('end', () => {
      try {
        resolve(body ? JSON.parse(body) : {});
      } catch (err) {
        reject(err);
      }
    });
    req.on('error', reject);
  });
}

function sendJson(res, status, payload) {
  res.writeHead(status, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify(payload));
}

// Sync producers are gated on PEERS BEING CONFIGURED. `syncPeers` is the peer
// list this instance would push to; the retired CTM_HYBRID_SYNC_ENABLED flag is no longer read
// anywhere (an explicit '1' with no peers does nothing — see tests/instance-sync-status.test.js).
function loadDbInstance({ dataDir, instanceId, syncPeers }) {
  process.env.CTM_DATA_DIR = dataDir;
  process.env.CTM_INSTANCE_ID = instanceId;
  if (syncPeers) process.env.CTM_SYNC_PEERS = syncPeers;
  else delete process.env.CTM_SYNC_PEERS;
  delete require.cache[require.resolve('../db.js')];
  const db = require('../db.js');
  db.initDb();
  return db;
}

async function startSyncServer({ db, env }) {
  const server = http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url, 'http://127.0.0.1');
      const auth = resolveAuthContext(req, url, {
        env,
        config: {},
        getAuthToken: bearerToken,
        isLocalhost: () => false,
      });
      const rule = getHttpAuthRule(req.method, url.pathname);
      const decision = authorize(auth, rule, { enforceStepUp: true });
      if (!decision.ok) return sendJson(res, decision.status || 403, { ok: false, error: decision.code });

      if (req.method === 'GET' && url.pathname === '/api/sync/manifest') {
        return sendJson(res, 200, {
          ok: true,
          instanceId: env.CTM_INSTANCE_ID || '',
          promptPurgeSync: {
            generationAware: true,
            purgeAck: true,
            revocableEncryption: false,
          },
        });
      }
      if (req.method === 'GET' && url.pathname === '/api/sync/outbox') {
        const entries = db.listSyncOutbox({
          afterSeq: url.searchParams.get('after_seq'),
          limit: url.searchParams.get('limit') || 100,
          includeDelivered: url.searchParams.get('include_delivered') === '1',
        });
        return sendJson(res, 200, { ok: true, entries });
      }
      if (req.method === 'POST' && url.pathname === '/api/sync/outbox/ack') {
        const body = await readJson(req);
        const delivered = db.markSyncOutboxDeliveredThrough(body.throughSeq ?? body.through_seq, {
          peerInstanceId: req.headers['x-ctm-sync-peer'] || body.peerInstanceId || body.peer_instance_id || '',
        });
        return sendJson(res, 200, { ok: true, delivered });
      }
      if (req.method === 'POST' && url.pathname === '/api/sync/apply') {
        const body = await readJson(req);
        const result = db.applySyncEntries({
          sourceInstanceId: body.sourceInstanceId || body.source_instance_id,
          entries: body.entries,
          enforceContinuity: body.enforceContinuity ?? body.enforce_continuity,
        });
        return sendJson(res, 200, result);
      }
      if (req.method === 'POST' && url.pathname === '/api/sync/purge') {
        const body = await readJson(req);
        const result = db.applySyncPurgeCommand({
          sourceInstanceId: body.sourceInstanceId || body.source_instance_id,
          jobId: body.jobId || body.job_id,
          sessions: body.sessions,
        });
        return sendJson(res, 200, {
          ok: true,
          ...result,
          sourcePeerInstanceId: env.CTM_INSTANCE_ID || '',
        });
      }
      return sendJson(res, 404, { ok: false, error: 'not_found' });
    } catch (err) {
      return sendJson(res, 500, { ok: false, error: err.message || String(err) });
    }
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  return {
    url: `http://127.0.0.1:${address.port}`,
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}

test('two hosted instances sync prompt create, update, and delete over peer HTTP', async () => {
  const savedEnv = {
    CTM_DATA_DIR: process.env.CTM_DATA_DIR,
    CTM_INSTANCE_ID: process.env.CTM_INSTANCE_ID,
    CTM_SYNC_PEERS: process.env.CTM_SYNC_PEERS,
    CTM_SYNC_PROMPTS_ENABLED: process.env.CTM_SYNC_PROMPTS_ENABLED,
    CTM_SYNC_FOLDERS_ENABLED: process.env.CTM_SYNC_FOLDERS_ENABLED,
    CTM_SYNC_SESSIONS_ENABLED: process.env.CTM_SYNC_SESSIONS_ENABLED,
    CTM_SYNC_COMPLETED_SESSIONS_ENABLED: process.env.CTM_SYNC_COMPLETED_SESSIONS_ENABLED,
    CTM_SYNC_PEER_TOKEN: process.env.CTM_SYNC_PEER_TOKEN,
    CTM_SYNC_PEER_ALLOWLIST: process.env.CTM_SYNC_PEER_ALLOWLIST,
  };
  // The peer list that turns sync producers on. The URLs are never dialled by this
  // test: dbA/dbB are driven directly, and the emulated peers are the two ephemeral servers.
  const PEER_CONFIG = 'instance-a=http://127.0.0.1:9,instance-b=http://127.0.0.1:9';
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-hosted-sync-e2e-'));
  const dirA = path.join(root, 'a');
  const dirB = path.join(root, 'b');
  fs.mkdirSync(dirA);
  fs.mkdirSync(dirB);

  let dbA;
  let dbB;
  let serverA;
  let serverB;
  try {
    process.env.CTM_SYNC_PROMPTS_ENABLED = '1';
    process.env.CTM_SYNC_FOLDERS_ENABLED = '1';
    process.env.CTM_SYNC_SESSIONS_ENABLED = '1';
    process.env.CTM_SYNC_COMPLETED_SESSIONS_ENABLED = '1';
    dbA = loadDbInstance({ dataDir: dirA, instanceId: 'instance-a', syncPeers: PEER_CONFIG });
    const folderA = dbA.createFolder({ name: 'A folder', color: '#123456' });
    const promptA = dbA.createPrompt({ title: 'A prompt', content: 'create body', folder_id: folderA });
    dbA.addStartupTask('session-a-running', 'A running session', 'bash', ['-lc', 'sleep 60'], dirA);

    dbB = loadDbInstance({ dataDir: dirB, instanceId: 'instance-b', syncPeers: '' });
    const localFolderB = dbB.createFolder({ name: 'local folder' });
    const localPromptB = dbB.createPrompt({ title: 'local prompt', content: 'local body', folder_id: localFolderB });

    const token = 'sync-peer-secret';
    serverA = await startSyncServer({
      db: dbA,
      env: { CTM_INSTANCE_ID: 'instance-a', CTM_SYNC_PEER_TOKEN: token, CTM_SYNC_PEER_ALLOWLIST: 'instance-b' },
    });
    serverB = await startSyncServer({
      db: dbB,
      env: { CTM_INSTANCE_ID: 'instance-b', CTM_SYNC_PEER_TOKEN: token, CTM_SYNC_PEER_ALLOWLIST: 'instance-a' },
    });
    assert.ok(serverB.url, 'second ephemeral server should be running');

    const peerEnv = { CTM_SYNC_PEER_TOKEN: token, CTM_INSTANCE_ID: 'instance-b' };
    const first = await pollSyncPeerOnce({
      peer: { instanceId: 'instance-a', url: serverA.url },
      db: dbB,
      fetch,
      env: peerEnv,
    });
    assert.equal(first.ok, true);
    assert.equal(first.applied, 3);
    assert.ok(first.acked >= 3);

    const mappedFolder = dbB.dbFor('sync_id_map').prepare(`
      SELECT local_entity_id
      FROM sync_id_map
      WHERE entity_type = 'folder' AND origin_instance_id = 'instance-a' AND origin_entity_id = ?
    `).get(String(folderA));
    const mappedPrompt = dbB.dbFor('sync_id_map').prepare(`
      SELECT local_entity_id
      FROM sync_id_map
      WHERE entity_type = 'prompt' AND origin_instance_id = 'instance-a' AND origin_entity_id = ?
    `).get(String(promptA));
    assert.ok(mappedFolder);
    assert.ok(mappedPrompt);
    assert.notEqual(Number(mappedFolder.local_entity_id), folderA);
    assert.notEqual(Number(mappedPrompt.local_entity_id), promptA);

    const promptOnB = dbB.dbFor('prompts').prepare('SELECT * FROM prompts WHERE id = ?').get(Number(mappedPrompt.local_entity_id));
    assert.equal(promptOnB.title, 'A prompt');
    assert.equal(promptOnB.content, 'create body');
    assert.equal(promptOnB.folder_id, Number(mappedFolder.local_entity_id));
    assert.equal(promptOnB.origin_instance_id, 'instance-a');
    assert.equal(promptOnB.current_owner_instance_id, 'instance-a');

    process.env.CTM_INSTANCE_ID = 'instance-b';
    process.env.CTM_SYNC_PEERS = PEER_CONFIG;
    process.env.CTM_SYNC_PROMPTS_ENABLED = '1';
    const beforeMirrorPromptEdit = dbB.getHostedSyncSchemaStatus().outbox.lastOutboundSeq;
    dbB.updatePrompt(Number(mappedPrompt.local_entity_id), { content: 'local mirror edit should not fork' });
    dbB.autoTagAllPrompts();
    const mirrorPromptEntries = dbB.listSyncOutbox({ afterSeq: beforeMirrorPromptEdit, includeDelivered: true });
    assert.equal(mirrorPromptEntries.some((entry) => entry.entityType === 'prompt' && entry.entityId === String(mappedPrompt.local_entity_id)), false);

    assert.equal(dbB.getStartupTask('session-a-running'), null);
    const mirroredTask = dbB.getStartupTask('session-a-running', { includeParked: true, includeRemoteOwned: true });
    assert.equal(mirroredTask.status, 'parked');
    assert.equal(mirroredTask.park_reason, 'remote-mirror');
    assert.equal(mirroredTask.current_owner_instance_id, 'instance-a');

    const beforeMirrorExit = dbB.getHostedSyncSchemaStatus().outbox.lastOutboundSeq;
    process.env.CTM_INSTANCE_ID = 'instance-b';
    process.env.CTM_SYNC_PEERS = PEER_CONFIG;
    process.env.CTM_SYNC_SESSIONS_ENABLED = '1';
    process.env.CTM_SYNC_COMPLETED_SESSIONS_ENABLED = '1';
    dbB.markStartupTaskExited('session-a-running');
    const mirrorExitEntries = dbB.listSyncOutbox({ afterSeq: beforeMirrorExit, includeDelivered: true });
    assert.equal(mirrorExitEntries.some((entry) => entry.entityType === 'ctm_session' && entry.entityId === 'session-a-running'), false);
    process.env.CTM_INSTANCE_ID = 'instance-a';
    assert.equal(dbA.getStartupTask('session-a-running').status, 'running');

    process.env.CTM_INSTANCE_ID = 'instance-a';
    process.env.CTM_SYNC_PEERS = PEER_CONFIG;
    dbA.updatePrompt(promptA, { content: 'updated body' });
    process.env.CTM_INSTANCE_ID = 'instance-b';
    const second = await pollSyncPeerOnce({
      peer: { instanceId: 'instance-a', url: serverA.url },
      db: dbB,
      fetch,
      env: peerEnv,
    });
    assert.equal(second.ok, true);
    assert.equal(second.applied, 1);
    assert.equal(
      dbB.dbFor('prompts').prepare('SELECT content FROM prompts WHERE id = ?').get(Number(mappedPrompt.local_entity_id)).content,
      'updated body'
    );

    const sourceMessageId = 'purge-source-' + crypto.randomUUID();
    // v23: the purge closure's source message ids resolve to v2 items by
    // provider_message_digest (sha256 of the message uuid).
    replaceConversationFixture(dbA, 'session-a-running', [
      { role: 'user', text: 'peer purge secret', timestamp: '2026-07-09T10:00:00.000Z', uuid: sourceMessageId },
    ]);
    const closure = {
      sourceMessageIds: [sourceMessageId],
      turns: [],
      attempts: [],
      sessions: [],
      ctmSessionIds: ['session-a-running'],
      impact: { versions: 1 },
    };
    const purgeKey = crypto.randomBytes(32);
    const intent = promptPurgeStore.createPurgeIntent(dbA.getDb(), closure, { masterKey: purgeKey });
    const job = promptPurgeStore.startPurgeJob(dbA.getDb(), intent.intentId, {
      masterKey: purgeKey,
      ifMatch: intent.generationEtag,
      idempotencyKey: 'two-instance-peer-purge',
    });
    const fencedGenerations = promptPurgeStore.fencePurgeJob(
      dbA.getDb(), job.jobId, { masterKey: purgeKey },
    );
    // resolveDb: dbA.dbFor — this test runs two independent db.js module instances
    // (dbA/dbB) in one process, so the injected resolver must be dbA's own, not
    // whichever instance happens to be the live require.cache entry.
    promptPurgeStore.purgeCtmPromptFamily(dbA.getDb(), job.jobId, { masterKey: purgeKey, resolveDb: dbA.dbFor });
    assert.equal(promptPurgeStore.verifyCtmPromptFamilyAbsent(
      dbA.getDb(), job.jobId, { masterKey: purgeKey, resolveDb: dbA.dbFor },
    ).absent, true);

    const peerAdapter = createPromptPurgePeerAdapter({
      env: {
        CTM_INSTANCE_ID: 'instance-a',
        CTM_SYNC_PEER_TOKEN: token,
      },
      peers: [{ instanceId: 'instance-b', url: serverB.url }],
      fetch,
      dbWorker: async (op, payload) => {
        if (op === 'recordPromptPurgePeerAck') {
          return promptPurgeStore.recordPurgePeerAck(dbA.getDb(), payload);
        }
        if (op === 'listPromptPurgePeerAcks') {
          return promptPurgeStore.listPurgePeerAcks(dbA.getDb(), payload.jobId);
        }
        throw new Error('unexpected peer purge DB operation: ' + op);
      },
    });
    assert.deepEqual(await peerAdapter.capabilities(), [{
      instanceId: 'instance-b',
      online: true,
      generationAware: true,
      purgeAck: true,
      revocableEncryption: false,
    }], 'offline deletion remains unqualified until revocable at-rest keys exist');
    assert.equal((await peerAdapter.purge({
      jobId: job.jobId,
      ctmGenerations: fencedGenerations,
    })).verified, true);
    assert.equal((await peerAdapter.verify({
      jobId: job.jobId,
      ctmGenerations: fencedGenerations,
    })).absent, true);
    assert.equal(
      dbB.getStartupTask('session-a-running', { includeParked: true, includeRemoteOwned: true }),
      null,
    );

    const staleReplay = dbB.applySyncEntries({
      sourceInstanceId: 'instance-a',
      entries: [{
        seq: 1000,
        operationId: 'stale-after-peer-purge',
        entityType: 'ctm_session',
        entityId: 'session-a-running',
        contentGeneration: 1,
        op: 'upsert',
        payload: {
          sessionId: 'session-a-running',
          contentGeneration: 1,
          task: { label: 'must not resurrect' },
        },
        originInstanceId: 'instance-a',
        currentOwnerInstanceId: 'instance-a',
      }],
    });
    assert.equal(staleReplay.ok, false);
    assert.equal(staleReplay.conflict.reason, 'content_generation_stale');
    promptPurgeStore.finalizePurgeJob(dbA.getDb(), job.jobId);
    assert.equal(dbA.getDb().prepare(
      'SELECT COUNT(*) AS n FROM conversation_purge_peer_acks WHERE job_id=?',
    ).get(job.jobId).n, 0);
    assert.equal(dbA.getDb().prepare(
      'SELECT COUNT(*) AS n FROM conversation_purge_jobs WHERE job_id=?',
    ).get(job.jobId).n, 0);

    process.env.CTM_INSTANCE_ID = 'instance-a';
    dbA.deletePrompt(promptA);
    process.env.CTM_INSTANCE_ID = 'instance-b';
    const third = await pollSyncPeerOnce({
      peer: { instanceId: 'instance-a', url: serverA.url },
      db: dbB,
      fetch,
      env: peerEnv,
    });
    assert.equal(third.ok, true);
    assert.equal(third.applied, 1);
    assert.equal(
      dbB.dbFor('prompts').prepare('SELECT COUNT(*) AS n FROM prompts WHERE id = ?').get(Number(mappedPrompt.local_entity_id)).n,
      0
    );
    assert.equal(
      dbB.dbFor('prompts').prepare('SELECT COUNT(*) AS n FROM prompts WHERE id = ?').get(localPromptB).n,
      1
    );

    const replayEntries = dbA.listSyncOutbox({ afterSeq: 0, includeDelivered: true });
    const replay = dbB.applySyncEntries({
      sourceInstanceId: 'instance-a',
      entries: replayEntries,
      enforceContinuity: true,
    });
    assert.equal(replay.ok, true);
    assert.equal(replay.applied, 0);
    assert.equal(
      dbB.dbFor('prompts').prepare('SELECT COUNT(*) AS n FROM prompts WHERE origin_instance_id = ?').get('instance-a').n,
      0
    );
  } finally {
    if (serverA) await serverA.close();
    if (serverB) await serverB.close();
    try { dbA?.closeDb?.(); } catch {}
    try { dbB?.closeDb?.(); } catch {}
    for (const [key, value] of Object.entries(savedEnv)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    delete require.cache[require.resolve('../db.js')];
    fs.rmSync(root, { recursive: true, force: true });
  }
});
