'use strict';

const { Readable } = require('node:stream');
const api = require('../../api-prompts');
const { createTerminalDraftPublisher } = require('../../lib/terminal-draft-publication');

function call(pathname, { method = 'GET', body = null, headers = {} } = {}) {
  return new Promise((resolve) => {
    const req = body == null ? Readable.from([]) : Readable.from([body]);
    req.method = method;
    req.headers = headers;
    const responseHeaders = {};
    const res = {
      status: 0,
      setHeader(name, value) { responseHeaders[name] = value; },
      // Mirrors http.ServerResponse (names are case-insensitive): routeError reads
      // getHeader('Retry-After') to keep a route's own setHeader('Retry-After', ...) instead of
      // clobbering it with its 503 default. Without getHeader the stub reported every header
      // absent, so a route-set value was invisible to that guard.
      getHeader(name) {
        const wanted = String(name).toLowerCase();
        for (const key of Object.keys(responseHeaders)) {
          if (key.toLowerCase() === wanted) return responseHeaders[key];
        }
        return undefined;
      },
      writeHead(status, nextHeaders) { this.status = status; Object.assign(responseHeaders, nextHeaders || {}); },
      end(value) {
        const raw = value || Buffer.alloc(0);
        const contentType = responseHeaders['Content-Type'] || responseHeaders['content-type'] || '';
        resolve({ status: this.status, headers: responseHeaders,
          body: contentType.includes('application/json') ? JSON.parse(String(raw)) : raw });
      },
    };
    api.handlePromptApi(req, res, new URL('http://ctm.test' + pathname));
  });
}

function callAbortedUpload(pathname) {
  return new Promise((resolve) => {
    const req = new Readable({ read() {} });
    req.method = 'POST';
    req.headers = { 'content-type': 'image/png' };
    const res = {
      status: 0,
      headers: {},
      setHeader(name, value) { this.headers[name] = value; },
      writeHead(status, headers) { this.status = status; Object.assign(this.headers, headers || {}); },
      end(value) { resolve({ status: this.status, body: value ? JSON.parse(String(value)) : {} }); },
    };
    api.handlePromptApi(req, res, new URL('http://ctm.test' + pathname));
    req.push(Buffer.from('partial-image'));
    req.emit('aborted');
    req.push(null);
  });
}

function draftReceipt(overrides = {}) {
  const attachmentId = overrides.attachmentId || 'att-1';
  const sessionId = overrides.sessionId || 's';
  const revision = overrides.revision == null ? 1 : overrides.revision;
  return {
    attachmentId,
    sessionId,
    ownerHostId: 'host-local',
    clientRequestId: 'paste-1',
    deliveryAttemptId: 'attempt-1',
    submittedInputId: '',
    stateVersion: 2,
    revision,
    etag: `"terminal-draft-${attachmentId}-${revision}"`,
    state: 'attached',
    provider: 'codex',
    mode: 'token',
    ordinal: 11,
    providerOrdinal: 11,
    providerLabel: '11',
    deliveryConfirmed: true,
    deliveryConfirmedAt: '2026-10-14T00:00:01.000Z',
    stateReason: '',
    mimeType: 'image/png',
    previewUrl: `/api/sessions/${sessionId}/image-drafts/${attachmentId}/content?v=${revision}`,
    editable: false,
    createdAt: '2026-10-14T00:00:00.000Z',
    updatedAt: '2026-10-14T00:00:01.000Z',
    ...overrides,
  };
}

function makePublisherHarness() {
  const messages = [];
  const publisher = createTerminalDraftPublisher({
    transport: ({ message }) => messages.push(message),
    now: () => 1_700_000_000_000,
  });
  return { publisher, messages, publish: (request) => publisher.publish(request) };
}

module.exports = { call, callAbortedUpload, draftReceipt, makePublisherHarness };
