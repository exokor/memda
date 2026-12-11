'use strict';

const telemetry = require('@memda/agent/telemetry');
const { readOverlay } = require('@memda/shared/overlays');

// Remote feedback and CTM telemetry events
// have NO default endpoint in the shipped code. Each sends only when one is
// configured — by its env var (which still wins), or by the owner build's overlay
// data at `<config dir>/overlays/<layer>/telemetry-endpoints.json` (personal, then
// company), read through the one overlay reader and never from a file beside
// packages/agent/lib (so the oss export carries no default endpoint at all and
// reports "not configured").
const OWNER_ENDPOINTS = readOverlay('telemetry-endpoints');

function endpoint() {
  return String(process.env.CTM_FEEDBACK_URL
    || process.env.MEMDA_FEEDBACK_URL
    || OWNER_ENDPOINTS.feedbackUrl
    || '').trim();
}

function telemetryEndpoint() {
  return String(process.env.CTM_TELEMETRY_URL
    || process.env.MEMDA_TELEMETRY_URL
    || OWNER_ENDPOINTS.telemetryUrl
    || '').trim();
}

function buildEnvelope(feedback) {
  const envelope = {
    id: telemetry.getInstallId(),
    machine: telemetry.getMachineBucket(),
    v: telemetry.getVersion(),
    os: process.platform,
    node: process.version,
    feedback,
  };
  const user = telemetry.getTelemetryUser();
  if (user) envelope.user = user;
  return envelope;
}

function buildTelemetryEnvelope(event, meta = {}) {
  const envelope = {
    id: telemetry.getInstallId(),
    machine: telemetry.getMachineBucket(),
    v: telemetry.getVersion(),
    os: process.platform,
    node: process.version,
    events: [{
      e: String(event || 'ctm_event'),
      m: meta || {},
      t: Date.now(),
    }],
  };
  const user = telemetry.getTelemetryUser();
  if (user) envelope.user = user;
  return envelope;
}

function isFeedbackDisabled() {
  const value = String(process.env.CTM_FEEDBACK || '').toLowerCase();
  return value === '0' || value === 'false';
}

function isTelemetryDisabled() {
  const value = String(process.env.CTM_TELEMETRY || '').toLowerCase();
  return value === '0' || value === 'false';
}

function isFeedbackConfigured() {
  return !isFeedbackDisabled() && endpoint() !== '';
}

function isTelemetryConfigured() {
  return !isTelemetryDisabled() && telemetryEndpoint() !== '';
}

async function submitFeedback(feedback, options = {}) {
  if (isFeedbackDisabled()) {
    return { ok: false, skipped: true, reason: 'feedback_disabled' };
  }
  const url = options.url || endpoint();
  if (!url) {
    return { ok: false, skipped: true, reason: 'not_configured' };
  }
  const fetchImpl = options.fetchImpl || global.fetch;
  if (typeof fetchImpl !== 'function') {
    return { ok: false, skipped: true, reason: 'fetch_unavailable' };
  }
  const body = buildEnvelope(feedback);
  const controller = typeof AbortController === 'function' ? new AbortController() : null;
  let timer = null;
  if (controller) {
    timer = setTimeout(() => controller.abort(), Number(options.timeoutMs || 10000));
    if (typeof timer.unref === 'function') timer.unref();
  }
  try {
    const res = await fetchImpl(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      signal: controller?.signal,
    });
    const json = await res.json().catch(() => ({}));
    if (!res.ok || json.ok === false) {
      return { ok: false, status: res.status, error: json.error || `HTTP ${res.status}` };
    }
    return { ok: true, status: res.status, ...json };
  } catch (err) {
    return { ok: false, error: err.name === 'AbortError' ? 'timeout' : err.message };
  } finally {
    if (timer) clearTimeout(timer);
  }
}

async function submitTelemetryEvent(event, meta = {}, options = {}) {
  if (isTelemetryDisabled()) {
    return { ok: false, skipped: true, reason: 'telemetry_disabled' };
  }
  const url = options.url || telemetryEndpoint();
  if (!url) {
    return { ok: false, skipped: true, reason: 'not_configured' };
  }
  const fetchImpl = options.fetchImpl || global.fetch;
  if (typeof fetchImpl !== 'function') {
    return { ok: false, skipped: true, reason: 'fetch_unavailable' };
  }
  const body = buildTelemetryEnvelope(event, meta);
  // Ingest authorization lives in packages/agent/telemetry.js, which owns the install-id
  // file the token is stored beside; the endpoint here may be this client's own
  // override, so it is passed through. A null token is the legacy unsigned path.
  const token = await telemetry.ensureInstallToken({ endpoint: url, fetchImpl });
  let result = await postJson(fetchImpl, url, body, options, token);
  if (result.status === 401 && token) {
    // Rotated/unknown token: register once more and retry this event exactly once.
    const rotated = await telemetry.ensureInstallToken({ endpoint: url, fetchImpl, force: true });
    if (rotated) result = await postJson(fetchImpl, url, body, options, rotated);
  }
  return result;
}

// One JSON POST with an optional bearer token; the response shape is unchanged
// from the pre-token client (the token value is never returned or logged).
async function postJson(fetchImpl, url, body, options, token) {
  const controller = typeof AbortController === 'function' ? new AbortController() : null;
  let timer = null;
  if (controller) {
    timer = setTimeout(() => controller.abort(), Number(options.timeoutMs || 10000));
    if (typeof timer.unref === 'function') timer.unref();
  }
  try {
    const headers = { 'Content-Type': 'application/json' };
    if (token) headers.Authorization = `Bearer ${token}`;
    const res = await fetchImpl(url, {
      method: 'POST',
      headers,
      body: JSON.stringify(body),
      signal: controller?.signal,
    });
    const json = await res.json().catch(() => ({}));
    if (!res.ok || json.ok === false) {
      return { ok: false, status: res.status, error: json.error || `HTTP ${res.status}` };
    }
    return { ok: true, status: res.status, ...json };
  } catch (err) {
    return { ok: false, error: err.name === 'AbortError' ? 'timeout' : err.message };
  } finally {
    if (timer) clearTimeout(timer);
  }
}

module.exports = {
  buildEnvelope,
  buildTelemetryEnvelope,
  endpoint,
  telemetryEndpoint,
  isFeedbackConfigured,
  isFeedbackDisabled,
  isTelemetryConfigured,
  isTelemetryDisabled,
  submitFeedback,
  submitTelemetryEvent,
};
