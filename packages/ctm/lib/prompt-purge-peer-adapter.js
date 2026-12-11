'use strict';

const crypto = require('node:crypto');
const { parseSyncPeers } = require('./hosted-sync-worker');

function _text(value, max = 1000) {
  return String(value || '').trim().slice(0, max);
}

function _tokenMap(raw = '') {
  const map = new Map();
  const value = _text(raw, 10000);
  if (!value) return map;
  if (value.startsWith('{')) {
    try {
      for (const [id, token] of Object.entries(JSON.parse(value))) map.set(_text(id, 160), _text(token));
      return map;
    } catch {}
  }
  for (const item of value.split(',')) {
    const [id, ...token] = item.split('=');
    if (_text(id, 160) && _text(token.join('='))) map.set(_text(id, 160), _text(token.join('=')));
  }
  return map;
}

function _headers(env) {
  const localId = _text(env.CTM_INSTANCE_ID || env.CTM_INSTANCE_TAG || env.HOSTNAME, 160);
  const token = _text(env.CTM_SYNC_PEER_TOKEN)
    || _text(_tokenMap(env.CTM_SYNC_PEER_TOKENS).get(localId));
  if (!localId || !token) throw new Error('sync_peer_identity_required');
  return {
    Authorization: `Bearer ${token}`,
    'X-CTM-Sync-Peer': localId,
    'Content-Type': 'application/json',
    Accept: 'application/json',
  };
}

async function _json(fetchImpl, url, options = {}) {
  // Review round 2 (item 1): the manifest/purge dials carry the env peer credential (X-CTM-Sync-Peer)
  // and go through `global.fetch`, not lib/peer-transport.js's seam — sign each over its own
  // method/path/bytes here (a no-op for an already-signed or credential-less request).
  const signedHeaders = require('./peer-sign')
    .signOutboundPeerHeaders({ url, method: options.method || 'GET', headers: options.headers, body: options.body }).headers;
  const response = await fetchImpl(url, { ...options, headers: signedHeaders });
  const body = await response.json().catch(() => ({}));
  if (!response.ok || body.ok === false) {
    const error = new Error(body.error || `peer_http_${response.status}`);
    error.status = response.status;
    throw error;
  }
  return body;
}

function createPromptPurgePeerAdapter(options = {}) {
  const env = options.env || process.env;
  const fetchImpl = options.fetch || global.fetch;
  const dbWorker = options.dbWorker;
  // A reach peer is session-plane only — the purge fan-out never dials /api/sync/*
  // over a link. CTM_SYNC_PEERS never names one, so this drops only an injected reach peer.
  const peers = (options.peers || parseSyncPeers(env)).filter((peer) => {
    const id = _text(peer && (peer.instanceId || peer.instance_id), 160);
    if (!id) return true;
    try {
      return !require('./reach-links').getLinkStore().live(id);
    } catch {
      return true; // expected: no reach-link store ⇒ nothing is reached over a link
    }
  });
  if (typeof fetchImpl !== 'function') throw new TypeError('peer purge fetch adapter required');
  if (typeof dbWorker !== 'function') throw new TypeError('peer purge DB owner adapter required');

  async function capabilities() {
    if (!peers.length) return [];
    const headers = _headers(env);
    return Promise.all(peers.map(async (peer) => {
      try {
        const manifest = await _json(fetchImpl, `${peer.url}/api/sync/manifest`, { headers });
        const instanceId = _text(manifest.instanceId || manifest.identity?.instanceId || peer.instanceId, 160);
        const capability = manifest.promptPurgeSync || {};
        return {
          instanceId,
          online: true,
          generationAware: capability.generationAware === true,
          purgeAck: capability.purgeAck === true,
          revocableEncryption: capability.revocableEncryption === true,
        };
      } catch {
        return {
          instanceId: _text(peer.instanceId, 160),
          online: false,
          generationAware: false,
          purgeAck: false,
          revocableEncryption: false,
        };
      }
    }));
  }

  async function purge({ ctmGenerations = {}, jobId }) {
    if (!peers.length) return { verified: true, peers: 0 };
    const headers = _headers(env);
    const sourceInstanceId = _text(env.CTM_INSTANCE_ID || env.CTM_INSTANCE_TAG || env.HOSTNAME, 160);
    const sessions = Object.entries(ctmGenerations).map(([sessionId, contentGeneration]) => ({
      sessionId,
      contentGeneration: Number(contentGeneration),
    }));
    for (const peer of peers) {
      const response = await _json(fetchImpl, `${peer.url}/api/sync/purge`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ sourceInstanceId, jobId, sessions }),
      });
      const returned = response.sessionGenerations || response.session_generations || {};
      const exact = sessions.every((item) => Number(returned[item.sessionId]) === item.contentGeneration);
      if (!response.verified || !exact) throw new Error('peer_purge_ack_mismatch');
      const peerId = _text(response.sourcePeerInstanceId || response.peerInstanceId || peer.instanceId || peer.url, 1000);
      await dbWorker('recordPromptPurgePeerAck', {
        jobId,
        peerInstanceId: peerId,
        contentGeneration: Math.max(...sessions.map((item) => item.contentGeneration)),
        phase: 'verified',
      }, { priority: 'low' });
    }
    return { verified: true, peers: peers.length };
  }

  async function verify({ ctmGenerations = {}, jobId }) {
    if (!peers.length) return { absent: true, peers: 0 };
    const acks = await dbWorker('listPromptPurgePeerAcks', { jobId }, { priority: 'low' });
    const expectedGeneration = Math.max(...Object.values(ctmGenerations).map(Number));
    const expectedHashes = peers.map((peer) => crypto.createHash('sha256')
      .update(_text(peer.instanceId || peer.url, 1000)).digest('base64url'));
    const byHash = new Map((acks || []).map((ack) => [ack.peerInstanceHash, ack]));
    const absent = expectedHashes.every((hash) => {
      const ack = byHash.get(hash);
      return ack?.phase === 'verified' && Number(ack.contentGeneration) >= expectedGeneration;
    });
    return { absent, peers: peers.length };
  }

  return { capabilities, peers, purge, verify };
}

module.exports = { createPromptPurgePeerAdapter };
