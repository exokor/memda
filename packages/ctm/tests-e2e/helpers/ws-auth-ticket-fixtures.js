'use strict';

// Fixtures extracted from tests-e2e/ws-auth-ticket.test.js so the test file stays
// under the file-size cap. Moved verbatim; only require paths changed.

const http = require('node:http');
const WebSocket = require('ws');
const { waitFor } = require('../../../../tools/wait-for');

function ownerWireRequest(baseUrl, requestPath, { method = 'GET', headers = {}, body } = {}) {
  const target = new URL(baseUrl);
  const payload = body === undefined ? undefined : Buffer.from(
    typeof body === 'string' ? body : JSON.stringify(body),
  );
  return new Promise((resolve, reject) => {
    const request = http.request({
      hostname: target.hostname,
      port: Number(target.port),
      method,
      path: requestPath,
      headers: {
        ...(payload ? { 'content-type': 'application/json', 'content-length': String(payload.length) } : {}),
        ...headers,
      },
    }, (response) => {
      const chunks = [];
      response.on('data', (chunk) => chunks.push(Buffer.from(chunk)));
      response.on('end', () => resolve({
        status: response.statusCode || 0,
        headers: response.headers,
        text: Buffer.concat(chunks).toString('utf8'),
      }));
    });
    request.once('error', reject);
    if (payload) request.write(payload);
    request.end();
  });
}

function ownerWireJson(response) {
  try { return JSON.parse(response.text); } catch { return null; }
}

function cookiePair(setCookie, name) {
  const lines = Array.isArray(setCookie) ? setCookie : (setCookie ? [setCookie] : []);
  const line = lines.find((value) => value.startsWith(`${name}=`));
  return line ? line.split(';', 1)[0] : '';
}

function hasCookie(setCookie, name) {
  return !!cookiePair(setCookie, name);
}

function terminalClientInfo(hello) {
  return {
    type: 'client-info',
    terminalProtocol: Number(hello.terminalProtocol || hello.appVersion?.terminalProtocol || 0),
    assetEpoch: String(hello.appVersion?.assetEpoch || ''),
    surface: 'owner-wire-e2e',
  };
}

function flattenSnapshotData(value) {
  if (typeof value === 'string') return value;
  if (Array.isArray(value)) return value.map(flattenSnapshotData).join('');
  if (value && typeof value === 'object') {
    return Object.values(value).map(flattenSnapshotData).join('');
  }
  return '';
}

function requestTerminalSnapshot(ws, sessionId, text, label) {
  let cursor = ws.ownerWireMessages.length;
  const request = () => {
    if (ws.readyState !== WebSocket.OPEN) throw new Error(`${label}: terminal socket is closed`);
    ws.send(JSON.stringify({ type: 'snapshot', id: sessionId, cols: 120, rows: 30 }));
  };
  request();
  return waitFor(() => {
    let sawSnapshot = false;
    while (cursor < ws.ownerWireMessages.length) {
      const message = ws.ownerWireMessages[cursor++];
      if (message.type !== 'snapshot' || message.id !== sessionId) continue;
      sawSnapshot = true;
      if (flattenSnapshotData(message.data).includes(text)) return message;
    }
    if (ws.ownerWireFailure) throw ws.ownerWireFailure;
    if (sawSnapshot) request();
    return false;
  }, { intervalMs: 25, label }).catch((error) => {
    const types = ws.ownerWireMessages.reduce((counts, message) => {
      counts[message.type || 'unknown'] = (counts[message.type || 'unknown'] || 0) + 1;
      return counts;
    }, {});
    const snapshots = ws.ownerWireMessages
      .filter((message) => message.type === 'snapshot')
      .slice(-4)
      .map((message) => ({
        dataType: Array.isArray(message.data) ? 'array' : typeof message.data,
        dataLength: flattenSnapshotData(message.data).length,
        restoreSource: message.restoreSource || '',
        timedOut: message.timedOut === true,
        interim: message.interim === true,
      }));
    error.message += `; receivedTypes=${JSON.stringify(types)}; snapshotMeta=${JSON.stringify(snapshots)}`;
    throw error;
  });
}

module.exports = {
  ownerWireRequest,
  ownerWireJson,
  cookiePair,
  hasCookie,
  terminalClientInfo,
  flattenSnapshotData,
  requestTerminalSnapshot,
};
