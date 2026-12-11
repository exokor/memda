'use strict';

// The ONE mutation over the sharp-rise / pre-cap alerts — a browser dismissing a
// card it is showing.
//
//   POST /api/traffic/alert-dismiss { fingerprint } -> { ok, fingerprint }
//
// The dismissal is stored SERVER side (`lib/relay-traffic-alert.js`'s store, `<dataDir>/
// relay-traffic-dismissals.json`) so every browser on this machine agrees: dismissing in one tab
// hides the card in all of them, and after a reload. A dismissal only HIDES the card — it never
// changes the underlying traffic, the ledger or the log line that was already written.
//
// WIRING: `register()` alone is the whole wiring (the lib/api/egress.js idiom); its boot site is
// server/init/03.js (`S.relayTrafficAlertApi = require(...); S.relayTrafficAlertApi.register();`).
// Its auth row (lib/auth-rules/init/03.js) is an owner POST with `mutation: true`; the browser-origin
// gate and auth-matrix.json are regenerated from it.

const { registerApiRoutes } = require('../api-router');
const { getDismissalStore, getRelayTrafficSection } = require('../relay-traffic-alert');

const MAX_BODY_BYTES = 4 * 1024;
const MAX_FINGERPRINT_LENGTH = 400;

function _send(res, status, payload) {
  const text = JSON.stringify(payload === undefined ? {} : payload);
  res.writeHead(status, {
    'Content-Type': 'application/json',
    'Content-Length': Buffer.byteLength(text),
    'Cache-Control': 'no-store',
  });
  res.end(text);
}

// The lib/api/egress.js:312 idiom: this module's own bounded reader (nothing is injected at boot).
function _readJsonBody(req, limitBytes) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    let tooLarge = false;
    req.on('data', (chunk) => {
      if (tooLarge) return;
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk), 'utf8');
      size += buf.length;
      if (size > limitBytes) { tooLarge = true; chunks.length = 0; return; }
      chunks.push(buf);
    });
    req.on('end', () => {
      if (tooLarge) return reject(new Error('request_body_too_large'));
      const raw = Buffer.concat(chunks).toString('utf8');
      if (!raw.trim()) return resolve({});
      try { resolve(JSON.parse(raw)); } catch { reject(new Error('invalid_json_body')); }
    });
    req.on('error', (error) => reject(error));
  });
}

/**
 * A dismissal must ALSO hide the `traffic:<fingerprint>` card from the owner-asks inbox
 * frame — the SAME ledger every other dismissible kind uses (`lib/owner-asks.js` `dismiss()`), so the
 * inbox, the browser and the phone agree without a second rule. The outbox is reached lazily (the
 * lib/api/machine-pairing-requests.js:457 idiom) because it is boot-wired after this module loads; when
 * the lane is off there is no outbox, and the v1 store write below is unaffected.
 */
function _delegateDismiss(fingerprint) {
  try {
    const outbox = require('../owner-asks').activeOutbox();
    if (outbox && typeof outbox.dismiss === 'function') outbox.dismiss(`traffic:${fingerprint}`, '', '');
  } catch { /* expected: the owner-asks lane is best-effort — the v1 store write is authoritative for the response */ }
}

/** The current verdict's ratio/kind for a fingerprint, so a dismiss records what was on screen. */
function _verdictFor(fingerprint) {
  try {
    const section = getRelayTrafficSection();
    for (const verdict of [section.rise, section.pace]) {
      if (verdict && verdict.fingerprint === fingerprint) return verdict;
    }
  } catch { /* expected: no runner/recent verdict is "no ratio"; the fingerprint is still stored */ }
  return null;
}

async function _handleDismiss(req, res) {
  let body;
  try {
    body = await _readJsonBody(req, MAX_BODY_BYTES);
  } catch (error) {
    const code = error && error.message === 'request_body_too_large' ? 'request_body_too_large' : 'invalid_json_body';
    return _send(res, 400, { ok: false, error: code });
  }
  const fingerprint = body && typeof body.fingerprint === 'string' ? body.fingerprint.trim().slice(0, MAX_FINGERPRINT_LENGTH) : '';
  if (!fingerprint) return _send(res, 400, { ok: false, error: 'fingerprint_required' });
  const verdict = _verdictFor(fingerprint);
  try {
    getDismissalStore().dismiss(fingerprint, verdict ? verdict.ratio : null, verdict ? verdict.kind : '');
  } catch {
    return _send(res, 500, { ok: false, error: 'dismiss_failed' });
  }
  _delegateDismiss(fingerprint); // also leave the owner-asks inbox frame
  return _send(res, 200, { ok: true, fingerprint });
}

const ROUTES = [
  { method: 'POST', path: '/api/traffic/alert-dismiss', handler: (req, res) => _handleDismiss(req, res) },
];

function register() {
  registerApiRoutes('relay-traffic-alert', ROUTES);
}

module.exports = { register, _handleDismiss, MAX_FINGERPRINT_LENGTH };
