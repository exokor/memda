'use strict';

// Codex app-server JSON-RPC client (driven mode).
//
// Spawns `codex app-server` and drives a conversation over newline-delimited JSON-RPC
// stdio, answering the server-initiated approval requests through the shared
// decideApproval cascade (via codex-approval-bridge) instead of PTY-scraping the TUI.
// This is the engine for a future CTM-driven-Codex session type; the message framing,
// id correlation, and approval dispatch are testable without a real process via the
// `transport` injection.
//
// Validated against codex-cli 0.132.0 (see docs/codex-app-server-approvals.md).
//
// UNWIRED: no non-test code requires this module — session creation goes through
// lib/codex-app-server-proxy.js's shadow/canary proxy instead. Kept ("never
// delete lib/codex-app-server-client.js" — only remove it if a future rollout
// decision confirms the proxy client fully supersedes it). This module has no env
// flags of its own, so there is nothing to register in lib/feature-manifest.js for
// this note; tests/codex-readiness-flag.test.js asserts the "no non-test requirer"
// half of this claim so a stray production `require` here is caught.

const { spawn } = require('child_process');
const { spawnNdjsonTransport } = require('./acp/ndjson-stdio-transport');
const bridge = require('./codex-approval-bridge');

// A transport is { write(jsonString), onLine(cb), close() }. The default spawns codex;
// tests inject a fake one to drive the client deterministically. The framing itself moved
// to lib/acp/ndjson-stdio-transport.js so the ACP client shares one implementation.
function spawnCodexTransport(o = {}) {
  const t = spawnNdjsonTransport({
    command: o.command || 'codex',
    args: o.args || ['app-server'],
    cwd: o.cwd,
    env: o.env,
    spawnFn: o.spawnFn || spawn,
  });
  return {
    write: t.write,
    onLine: t.onLine,
    close: () => t.kill(),
    _child: t._child,
  };
}

// decide(context, kind) → Promise<'allow'|'deny'|'abort'>. onItem/onNotification get the
// streamed turn/item events (the UI surface). onApproval (optional) is notified of each
// approval request + resolution for logging/telemetry.
function createCodexAppServerClient({
  transport, decide, onItem, onNotification, onApproval, onInteraction,
  forwardServerRequest, log = () => {},
} = {}) {
  if (!transport) throw new Error('createCodexAppServerClient: transport required');
  let nextId = 1;
  const pending = new Map(); // id → { resolve, reject }
  const serverRequests = new Map(); // server request id → parsed request identity

  const send = (obj) => transport.write(JSON.stringify(obj));
  function request(method, params) {
    const id = nextId++;
    return new Promise((resolve, reject) => {
      pending.set(id, { resolve, reject });
      send({ id, method, params: params || {} });
    });
  }
  function respond(id, result) { send({ id, result }); }
  function respondError(id, code, message) {
    send({ id, error: { code, message } });
  }

  async function handleMessage(msg) {
    if (!msg || typeof msg !== 'object') return;
    // 1) a response to one of OUR requests
    if (msg.id != null && (Object.prototype.hasOwnProperty.call(msg, 'result') || msg.error) && pending.has(msg.id)) {
      const p = pending.get(msg.id); pending.delete(msg.id);
      if (msg.error) p.reject(Object.assign(new Error(msg.error.message || 'rpc error'), { rpc: msg.error }));
      else p.resolve(msg.result);
      return;
    }
    // 2) a SERVER-initiated request (id + method) — approvals live here
    if (msg.id != null && msg.method) {
      const appr = bridge.parseCodexApprovalRequest(msg.method, msg.params || {});
      if (appr) {
        if (appr.kind === 'interaction') {
          if (typeof onInteraction !== 'function') {
            respondError(msg.id, -32601, `Unsupported interaction request: ${msg.method}`);
            return;
          }
          try { respond(msg.id, await onInteraction(appr)); }
          catch (error) { respondError(msg.id, -32000, error?.message || 'Interaction handler failed'); }
          return;
        }
        let decision = 'deny';
        try { decision = (await decide(appr.context, appr.kind)) || 'deny'; }
        catch (e) { decision = 'deny'; log('[codex-client] decide() threw, denying:', e.message); }
        respond(msg.id, bridge.buildCodexApprovalResponse(decision, appr.protocol));
        serverRequests.set(msg.id, appr);
        if (onApproval) {
          try {
            onApproval({
              phase: 'requested', method: msg.method, kind: appr.kind,
              decision, context: appr.context, request: appr.request,
            });
          } catch (error) { log('[codex-client] approval observer failed:', error?.message || 'unknown'); }
        }
        return;
      }
      if (typeof forwardServerRequest === 'function') {
        try {
          respond(msg.id, await forwardServerRequest({
            id: msg.id, method: msg.method, params: msg.params || {},
          }));
        } catch (error) {
          respondError(msg.id, -32000, error?.message || 'Native request forwarding failed');
        }
        return;
      }
      respondError(msg.id, -32601, `Unsupported server request: ${msg.method}`);
      return;
    }
    // 3) a notification (method, no id)
    if (msg.method) {
      if (msg.method === 'serverRequest/resolved' || msg.method === 'item/completed') {
        const requestId = msg.params?.requestId;
        let entry = requestId == null ? null : serverRequests.get(requestId);
        let entryId = requestId;
        if (!entry && msg.params?.itemId) {
          for (const [candidateId, candidate] of serverRequests) {
            if (candidate.request?.itemId === msg.params.itemId) {
              entry = candidate;
              entryId = candidateId;
              break;
            }
          }
        }
        if (entry) {
          serverRequests.delete(entryId);
          if (onApproval) {
            try {
              onApproval({
                phase: 'resolved', method: entry.request.method, kind: entry.kind,
                request: entry.request,
                resolution: msg.params?.resolution || msg.params?.status || 'cleared',
                providerItemStatus: msg.params?.status || '',
              });
            } catch (error) { log('[codex-client] resolution observer failed:', error?.message || 'unknown'); }
          }
        }
      }
      if (/^item\//.test(msg.method)) { if (onItem) { try { onItem(msg.method, msg.params); } catch (error) { void error; } } }
      else if (onNotification) { try { onNotification(msg.method, msg.params); } catch (error) { void error; } }
    }
  }

  transport.onLine((line) => {
    let msg; try { msg = JSON.parse(line); } catch { return; }
    handleMessage(msg);
  });

  async function initialize(clientInfo = { name: 'ctm', version: '1.0.0' }) {
    const result = await request('initialize', { clientInfo });
    send({ method: 'initialized', params: {} }); // notification, no id
    return result;
  }
  // Route approvals to us (approvalsReviewer:user) and ask on request; workspace-write
  // sandbox so the agent runs contained by default. Caller may override any field.
  function startThread(opts = {}) {
    return request('thread/start', {
      approvalPolicy: 'on-request', approvalsReviewer: 'user', sandbox: 'workspace-write',
      ...opts,
    });
  }
  function startTurn(threadId, input, opts = {}) {
    const inp = typeof input === 'string' ? [{ type: 'text', text: input }] : input;
    return request('turn/start', { threadId, input: inp, ...opts });
  }

  return {
    initialize, startThread, startTurn, request,
    close: () => transport.close(),
    // exposed for unit tests
    _handleMessage: handleMessage,
  };
}

module.exports = { createCodexAppServerClient, spawnCodexTransport };
