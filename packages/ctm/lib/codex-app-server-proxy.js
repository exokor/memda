'use strict';

const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const WebSocket = require('ws');
const { WebSocketServer } = WebSocket;
const bridge = require('./codex-approval-bridge');

const MAX_FRAME_BYTES = 1024 * 1024;
const MAX_PENDING_FRAMES = 128;

function pathWithin(candidate, root) {
  const relative = path.relative(path.resolve(root), path.resolve(candidate));
  return relative === '' || (!relative.startsWith(`..${path.sep}`) && relative !== '..' && !path.isAbsolute(relative));
}

function pathError(message) {
  const error = new Error(message);
  error.code = 'CTM_CODEX_PROXY_PATH_INVALID';
  return error;
}

function validatePaths(socketPath, upstreamSocketPath, allowedRoot) {
  for (const [label, value] of [['socketPath', socketPath], ['upstreamSocketPath', upstreamSocketPath]]) {
    if (!path.isAbsolute(String(value || ''))) throw pathError(`${label} must be absolute`);
    if (!pathWithin(value, allowedRoot)) throw pathError(`${label} must stay under allowedRoot`);
  }
  if (path.resolve(socketPath) === path.resolve(upstreamSocketPath)) {
    throw pathError('proxy and upstream sockets must differ');
  }
}

async function validateResolvedParents(socketPath, upstreamSocketPath, allowedRoot) {
  const root = await fs.promises.realpath(allowedRoot);
  for (const [label, value] of [['socketPath', socketPath], ['upstreamSocketPath', upstreamSocketPath]]) {
    const parent = await fs.promises.realpath(path.dirname(value));
    if (!pathWithin(parent, root)) {
      throw pathError(`${label} parent resolves outside allowedRoot`);
    }
  }
}

async function removeStaleSocket(socketPath) {
  let stat;
  try { stat = await fs.promises.lstat(socketPath); }
  catch (error) {
    if (error?.code === 'ENOENT') return;
    throw error;
  }
  if (!stat.isSocket()) throw pathError('refusing to replace a non-socket path');
  await fs.promises.unlink(socketPath);
}

function listen(server, socketPath) {
  return new Promise((resolve, reject) => {
    const onError = error => { server.off('listening', onListen); reject(error); };
    const onListen = () => { server.off('error', onError); resolve(); };
    server.once('error', onError);
    server.once('listening', onListen);
    server.listen(socketPath);
  });
}

function createCodexUnixApprovalProxy(options = {}) {
  const socketPath = String(options.socketPath || '');
  const upstreamSocketPath = String(options.upstreamSocketPath || '');
  const allowedRoot = String(options.allowedRoot || path.dirname(socketPath));
  validatePaths(socketPath, upstreamSocketPath, allowedRoot);
  const mode = options.mode === 'canary' ? 'canary' : 'shadow';
  const decide = typeof options.decide === 'function' ? options.decide : async () => 'ask';
  const onEvent = typeof options.onEvent === 'function' ? options.onEvent : () => {};
  const pairs = new Set();
  let server = null;
  let wss = null;
  let started = false;
  let closing = false;

  function observe(event, request, decision = '') {
    try {
      onEvent({
        event,
        mode,
        method: String(request?.request?.method || ''),
        kind: String(request?.kind || ''),
        itemId: String(request?.request?.itemId || '').slice(0, 160),
        decision: String(decision || '').slice(0, 64),
      });
    } catch (error) { void error; }
  }

  function attach(front) {
    const upstream = new WebSocket(`ws+unix://${upstreamSocketPath}:/`, {
      maxPayload: MAX_FRAME_BYTES,
      perMessageDeflate: false,
    });
    const pair = { front, upstream, queue: [], queuedBytes: 0, upstreamChain: Promise.resolve() };
    pairs.add(pair);

    const closePair = () => {
      pairs.delete(pair);
      try { if (front.readyState < WebSocket.CLOSING) front.close(); } catch (error) { void error; }
      try { if (upstream.readyState < WebSocket.CLOSING) upstream.close(); } catch (error) { void error; }
    };
    front.once('close', closePair);
    front.once('error', closePair);
    upstream.once('close', closePair);
    upstream.once('error', closePair);

    upstream.once('open', () => {
      for (const frame of pair.queue) upstream.send(frame.data, { binary: frame.binary });
      pair.queue.length = 0;
      pair.queuedBytes = 0;
    });

    front.on('message', (data, binary) => {
      if (upstream.readyState === WebSocket.OPEN) {
        upstream.send(data, { binary });
        return;
      }
      const bytes = Buffer.byteLength(data);
      if (pair.queue.length >= MAX_PENDING_FRAMES || pair.queuedBytes + bytes > MAX_FRAME_BYTES) {
        closePair();
        return;
      }
      pair.queue.push({ data, binary });
      pair.queuedBytes += bytes;
    });

    upstream.on('message', (data, binary) => {
      pair.upstreamChain = pair.upstreamChain.then(async () => {
        if (!binary) {
          let message = null;
          try { message = JSON.parse(String(data)); } catch (error) { message = null; }
          if (message?.id != null && message.method) {
            const request = bridge.parseCodexApprovalRequest(message.method, message.params || {});
            if (request && request.kind !== 'interaction') {
              request.request = { ...request.request, rpcId: String(message.id) };
              observe('approval_observed', request);
              if (mode === 'canary') {
                try {
                  let verdict = await decide(request);
                  const payload = verdict && typeof verdict === 'object' ? verdict.payload || {} : {};
                  verdict = verdict && typeof verdict === 'object' ? verdict.decision : verdict;
                  if (['allow', 'allow_session', 'allow_execpolicy_amendment',
                    'apply_network_policy_amendment', 'deny', 'abort'].includes(verdict)) {
                    upstream.send(JSON.stringify({
                      id: message.id,
                      result: bridge.buildCodexApprovalResponse(verdict, request.protocol, payload),
                    }));
                    observe('approval_intercepted', request, verdict);
                    return;
                  }
                } catch (error) {
                  observe('approval_decision_unavailable', request, error?.code || 'decision_failed');
                }
              }
            }
          }
        }
        if (front.readyState === WebSocket.OPEN) front.send(data, { binary });
      }).catch(() => closePair());
    });
  }

  async function start() {
    if (started) return { socketPath, upstreamSocketPath, mode };
    await fs.promises.mkdir(path.dirname(socketPath), { recursive: true, mode: 0o700 });
    await validateResolvedParents(socketPath, upstreamSocketPath, allowedRoot);
    await removeStaleSocket(socketPath);
    server = http.createServer((_, response) => {
      response.writeHead(426, { 'content-type': 'text/plain' });
      response.end('WebSocket required');
    });
    wss = new WebSocketServer({ server, maxPayload: MAX_FRAME_BYTES, perMessageDeflate: false });
    wss.on('connection', attach);
    await listen(server, socketPath);
    await fs.promises.chmod(socketPath, 0o600);
    started = true;
    return { socketPath, upstreamSocketPath, mode };
  }

  async function close() {
    if (closing) return;
    closing = true;
    for (const pair of pairs) {
      try { pair.front.terminate(); } catch (error) { void error; }
      try { pair.upstream.terminate(); } catch (error) { void error; }
    }
    pairs.clear();
    if (wss) await new Promise(resolve => wss.close(() => resolve()));
    if (server) await new Promise(resolve => server.close(() => resolve()));
    await removeStaleSocket(socketPath);
    started = false;
  }

  return Object.freeze({ start, close, socketPath, upstreamSocketPath, mode });
}

module.exports = {
  MAX_FRAME_BYTES,
  MAX_PENDING_FRAMES,
  createCodexUnixApprovalProxy,
};
