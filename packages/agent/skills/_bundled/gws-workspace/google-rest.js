'use strict';

// Transport.
//
// A token-level HTTPS client for Google Workspace REST APIs. Gmail and Calendar
// tool calls use this instead of exec'ing the `gws` CLI, so a machine that holds
// a shared account but no `gws` binary can still read and send mail.
// The sync job in run.js reuses it.
//
// Response handling mirrors the previous in-file `_googleWorkspaceApiRequest`:
// JSON parse on success, a size cap, a single timeout, and the error text
// `Google Workspace API <code>: <detail>` for non-2xx.

const https = require('https');

const GMAIL_BASE = 'https://gmail.googleapis.com/gmail/v1';
const CALENDAR_BASE = 'https://www.googleapis.com/calendar/v3';
const DRIVE_BASE = 'https://www.googleapis.com/drive/v3';

function _buildUrl(url, query) {
  const keys = query ? Object.keys(query) : [];
  if (!keys.length) return url;
  const target = new URL(String(url));
  for (const key of keys) {
    const value = query[key];
    if (value === undefined || value === null) continue;
    if (Array.isArray(value)) {
      for (const item of value) target.searchParams.append(key, item);
    } else {
      target.searchParams.append(key, value);
    }
  }
  return target;
}

// googleRestRequest({ token, method='GET', url, query={}, body=null, timeout=30000,
//                     maxBuffer=20*1024*1024, responseType='json', headers={} })
//   -> Promise<object | {buffer, contentType, statusCode}>
// query: scalar or array values; arrays repeat the key. body: object -> JSON
// (Content-Type application/json, Content-Length set); string/Buffer sent as is.
// Non-2xx rejects with Error(`Google Workspace API ${code}: ${detail}`).
function googleRestRequest({
  token,
  method = 'GET',
  url,
  query = {},
  body = null,
  timeout = 30000,
  maxBuffer = 20 * 1024 * 1024,
  responseType = 'json',
  headers = {},
} = {}) {
  const target = _buildUrl(url, query);
  const requestHeaders = {
    Authorization: `Bearer ${token}`,
    Accept: responseType === 'json' ? 'application/json' : '*/*',
    ...headers,
  };
  let payload = null;
  if (body !== null && body !== undefined) {
    if (typeof body === 'string' || Buffer.isBuffer(body)) {
      payload = body;
    } else {
      payload = JSON.stringify(body);
      if (!requestHeaders['Content-Type'] && !requestHeaders['content-type']) {
        requestHeaders['Content-Type'] = 'application/json';
      }
    }
    requestHeaders['Content-Length'] = Buffer.byteLength(payload);
  }
  return new Promise((resolve, reject) => {
    const req = https.request(target, { method, headers: requestHeaders }, (res) => {
      const chunks = [];
      let total = 0;
      res.on('data', (chunk) => {
        total += chunk.length;
        if (total > maxBuffer) {
          req.destroy(new Error(`Google Workspace response exceeded ${maxBuffer} bytes`));
          return;
        }
        chunks.push(chunk);
      });
      res.on('end', () => {
        const buffer = Buffer.concat(chunks);
        if (res.statusCode < 200 || res.statusCode >= 300) {
          let detail = buffer.toString('utf8').slice(0, 1000);
          try {
            const parsed = JSON.parse(detail);
            detail = parsed?.error?.message || parsed?.error_description || detail;
          } catch { /* expected: JSON.parse of a non-2xx Google Workspace error body — HTML or plain-text error pages are not JSON; the raw 1000-char slice stays in detail and is surfaced in the rejection below */ }
          reject(new Error(`Google Workspace API ${res.statusCode}: ${detail}`));
          return;
        }
        if (responseType === 'buffer') {
          resolve({ buffer, contentType: res.headers['content-type'] || '', statusCode: res.statusCode });
          return;
        }
        const text = buffer.toString('utf8');
        try {
          resolve(text ? JSON.parse(text) : {});
        } catch (err) {
          reject(new Error(`Google Workspace API returned invalid JSON: ${err.message}`));
        }
      });
    });
    req.on('error', reject);
    req.setTimeout(timeout, () => req.destroy(new Error(`Google Workspace API timed out after ${timeout}ms`)));
    if (payload !== null) req.write(payload);
    req.end();
  });
}

module.exports = { googleRestRequest, GMAIL_BASE, CALENDAR_BASE, DRIVE_BASE };
