'use strict';
const S = require('../state');
const RESOLVE_MAX_HOSTS = 3;
const RESOLVE_PER_HOST_TIMEOUT_MS = 5000;



// The host part of a base URL, for a log line, a card face and an attempt row
// ("gateway.example.internal"). Never the path, never the key.
function portkeyDisplayHost(baseUrl) {
  const raw = String(baseUrl || '').trim();
  if (!raw) return '';
  try {
    return new URL(raw).host;
  } catch {
    return raw; /* expected: a legacy/hand-edited base_url that is not a parseable URL is shown verbatim */
  }
}

// "the row's base_url counts as user-set" — unless it is exactly the
// public default, which never proves the user typed it: a blank-URL create
// persists `defaultPortkeyBaseUrl()` verbatim (http/model-gateways.js).
// Demoting it only once the 033 flag was up meant
// the FIRST resolution of such a row probed the default first, a self-hosted
// key got 401 there, and the loop stopped on `key_rejected` before the sibling
// that would have won. The default is still appended last as candidate 3.
function _isUserSetBaseUrl(ownBaseUrl) {
  const raw = String(ownBaseUrl || '').trim();
  if (!raw) return false;
  let ownKey;
  try {
    ownKey = S.portkeyHostKey(raw);
  } catch {
    return false; /* expected: a non-https base_url is never a candidate at all */
  }
  return ownKey !== S.portkeyHostKey(S.defaultPortkeyBaseUrl());
}

function _portkeyGatewayRows(brainApi) {
  return (brainApi.listModelProviders?.() || []).filter(S.isPortkeyGatewayCredentialRow);
}

// The closed allow-list, in order, deduped by portkeyHostKey, non-https
// dropped, capped at maxHosts. Nothing else, ever — a future candidate source
// has to be added HERE and to the guard test in
// tests-integration/portkey-resolve.test.js, which is the review trigger.
function candidateHostsFor({ brainApi, gatewayId, ownBaseUrl, maxHosts = RESOLVE_MAX_HOSTS } = {}) {
  const byHostKey = new Map();
  const add = (value) => {
    const raw = String(value || '').trim();
    if (!raw || byHostKey.size >= maxHosts) return;
    let hostKey = '';
    try {
      hostKey = S.portkeyHostKey(raw);
    } catch {
      return; /* expected: a non-https or malformed base_url is not a candidate */
    }
    if (!byHostKey.has(hostKey)) byHostKey.set(hostKey, raw);
  };

  if (_isUserSetBaseUrl(ownBaseUrl)) add(ownBaseUrl);
  for (const row of _portkeyGatewayRows(brainApi)) {
    if (row.id === gatewayId) continue;
    add(row.base_url || row.baseUrl);
  }
  add(S.defaultPortkeyBaseUrl());
  return Array.from(byHostKey.values());
}

// Verdict table. `status` is the HTTP status of the ONE probe request
// (null/0 = no HTTP answer at all: DNS, TLS, connect, abort).
function classifyProbe({ status, code } = {}) {
  const httpStatus = Number(status) || 0;
  const errorCode = String(code || '');
  if (httpStatus === 200) return 'win';
  if (!httpStatus) return 'unreachable';
  if (httpStatus === 403 && errorCode === '033') return 'wrong_host';
  if (httpStatus === 403 && errorCode === 'AB03') return 'key_limited';
  // 401, any other 403, and every other HTTP status (including a 3xx, which
  // `redirect: 'manual'` surfaces here instead of following it) are facts
  // about the KEY, not about the host.
  return 'key_rejected';
}

function setGatewayCredentialWriter(fn) {
  S._credentialWriter = typeof fn === 'function' ? fn : null;
}

function _persistWinningBaseUrl(brainApi, { gatewayId, existing, baseUrl }) {
  if (!S._credentialWriter) {
    // Loud, not silent: a win that cannot be persisted must never pass unnoticed.
    // Only reachable if some process runs the resolver
    // without ever loading http/model-gateways.js.
    console.warn(`[portkey-resolve] no gateway credential writer registered — base_url for ${gatewayId} not persisted`);
    return false;
  }
  S._credentialWriter(brainApi, {
    gatewayId,
    existing,
    label: '',                 // keep the row's existing name
    bodyApiKey: '',            // keep the row's existing key
    body: { baseUrl },         // the ONLY field this write changes
    enabled: 1,
  });
  return true;
}

// ONE request per host, so `perHostTimeoutMs` really is the per-HOST
// budget — `timeoutMs` bounds a single request, and a paging host would
// otherwise multiply it by the page count. One page of one model is enough to
// classify the host (200 vs 033 vs AB03 vs 401); the models themselves are
// the post-win scoped sync's job, not the probe's.
async function _probeHost({ baseUrl, apiKey, fetchImpl, perHostTimeoutMs }) {
  try {
    return await S.listPortkeyCatalogModels({
      baseUrl,
      apiKey,
      fetchFn: fetchImpl,
      timeoutMs: perHostTimeoutMs,
      pageSize: 1,
      maxPages: 1,
      // Never follow a redirect — the second request would carry the key
      // to a host outside the allow-list.
      fetchInit: { redirect: 'manual' },
    });
  } catch (err) {
    // The only throw here is the normalizer's on a non-https base URL; a
    // transport failure already comes back as { ok:false, status:0 }.
    return { ok: false, status: 0, code: '', message: err && err.message ? err.message : String(err) };
  }
}

/**
 * Resolve which allow-listed host this gateway's key belongs to.
 * Never throws for an operational outcome; see startResolution for the
 * coalescing + key_scope.resolution bookkeeping around it.
 */
async function resolvePortkeyGatewayHost({
  brainApi,
  gatewayId,
  reason,
  now = () => new Date(),
  fetchImpl = fetch,
  perHostTimeoutMs = RESOLVE_PER_HOST_TIMEOUT_MS,
  maxHosts = RESOLVE_MAX_HOSTS,
  onSettled = null,
} = {}) {
  const attempts = [];
  const nowIso = () => new Date(now()).toISOString();
  const settle = (status, extra = {}) => {
    const result = { status, chosen_host: null, changed_base_url: false, synced: false, attempts, ...extra };
    // List every host this run actually
    // tried and what it got back — hosts only, never keys — so a boot pass
    // that loses to a later sync pass is diagnosable from the log alone.
    const verdicts = attempts
      .map((attempt) => `${portkeyDisplayHost(attempt.host)}:${attempt.verdict}:${attempt.status ?? ''}:${attempt.code || ''}`)
      .join(',');
    console.log(`[portkey-resolve] ${reason} gateway=${gatewayId} status=${result.status} host=${result.chosen_host ? portkeyDisplayHost(result.chosen_host) : '-'} attempts=${attempts.length} verdicts=${verdicts}`);
    // When this runs under startResolution, `onSettled` is
    // called by _runResolution AFTER the key_scope.resolution record is
    // persisted — a census callback that reads the row must not see the
    // record from the run BEFORE this one. A direct caller (no
    // startResolution) has no record to wait for, so it is called here.
    if (typeof onSettled === 'function') onSettled(result);
    return result;
  };

  const row = S.readGatewayRow(brainApi, gatewayId);
  // `undefined` means this brain cannot read a row with its key — the run
  // cannot probe anything, which is the same nothing-to-do as a missing row.
  if (!row || !S.isPortkeyGatewayCredentialRow(row)) return settle('stale');
  if (row.enabled === 0 || row.enabled === false) return settle('skipped_disabled');

  const guardResult = { warnings: [] };
  const isStale = S.makeStaleRunGuard(brainApi, row, guardResult);
  const apiKey = row.api_key_encrypted || row.apiKeyEncrypted || '';
  const hosts = candidateHostsFor({ brainApi, gatewayId, ownBaseUrl: row.base_url || row.baseUrl, maxHosts });

  let winner = null;
  let stopVerdict = 'unreachable';
  let lastProbe = null;
  for (const host of hosts) {
    if (isStale()) return settle('stale');
    const startedMs = Date.now();
    const probe = await _probeHost({ baseUrl: host, apiKey, fetchImpl, perHostTimeoutMs });
    // listPortkeyCatalogModels's success shape carries no status (it pages and
    // merges), so a successful read IS the 200 the verdict table keys off.
    const status = probe.ok ? 200 : (probe.status || 0);
    const code = probe.ok ? '' : String(probe.code || '');
    const verdict = classifyProbe({ status, code });
    attempts.push({ host, verdict, status: status || null, code, ms: Date.now() - startedMs, at: nowIso() });
    lastProbe = probe;
    stopVerdict = verdict;
    if (verdict === 'win') { winner = host; break; }
    // A host that ACCEPTED the key (AB03: "your key cannot list"), and a host
    // that REJECTED it, are both facts about the key — trying the next host
    // would only spend the key somewhere else for no new information.
    if (verdict === 'key_limited' || verdict === 'key_rejected') break;
  }

  if (isStale()) return settle('stale');

  const at = nowIso();
  if (winner) {
    const normalized = S.normalizePortkeyBaseUrl(winner);
    let currentKey = '';
    try {
      currentKey = S.portkeyHostKey(row.base_url || row.baseUrl || '');
    } catch {
      currentKey = ''; /* expected: a malformed stored base_url never equals the winner */
    }
    let changedBaseUrl = false;
    if (currentKey !== S.portkeyHostKey(normalized)) {
      changedBaseUrl = _persistWinningBaseUrl(brainApi, { gatewayId, existing: row, baseUrl: normalized });
    }
    // Only a probe result clears this flag — the PATCH route no longer
    // clears it on input.
    brainApi.setKv?.(`portkey_gateway:${gatewayId}:needs_data_plane_url`, '');
    S.writeKeyScope(brainApi, gatewayId, { can_list_catalog: true, code: '', last_error: null }, at);
    await S.syncPortkeyGateways({ brainApi, gatewayId, fetchFn: fetchImpl, fromResolver: true });
    return settle('win', { chosen_host: normalized, changed_base_url: changedBaseUrl, synced: true });
  }

  const allWrongHost = attempts.length > 0 && attempts.every((attempt) => attempt.verdict === 'wrong_host');
  const status = allWrongHost ? 'needs_data_plane_url' : stopVerdict;
  // The kv flag is a claim about the HOST, so only a conclusive host
  // verdict may move it — a win clears it (above), every allow-listed host
  // answering 033 sets it. A run that reached no host at all (all
  // `unreachable`), or that ended on a fact about the KEY, leaves the
  // operator's existing flag exactly as it was: a network outage must not
  // erase "we still have not found your data plane".
  if (allWrongHost) brainApi.setKv?.(`portkey_gateway:${gatewayId}:needs_data_plane_url`, '1');
  const lastAttempt = attempts[attempts.length - 1] || null;
  // What the run actually learned about the KEY.
  //  * key_rejected — the host answered 401 (or a 403 that is not 033/AB03):
  //    this credential cannot list anything, on either plane, which is what
  //    classifyGatewayState's `credential_rejected` reads.
  //  * key_limited (AB03) — the host ACCEPTED the key and refused only the
  //    listing. The per-slug data-plane fallback inside the scoped sync can
  //    still land models, so the sync runs (the host is NOT changed: this
  //    host already works).
  const scopePatch = {
    can_list_catalog: false,
    code: lastAttempt ? lastAttempt.code : '',
    last_error: S.portkeyPlaneError('data', lastProbe, at),
  };
  if (status === 'key_rejected') {
    scopePatch.can_list_providers = false;
    // Ruling: key_rejected is conclusive and outranks the host
    // question — a bad key means the host was never really tested, so the
    // card should say "Key rejected", not "Which gateway URL". Clearing the
    // flag here is safe even under that rule (a network-outage run never reaches
    // key_rejected: it has no host answer to classify as a key fact).
    brainApi.setKv?.(`portkey_gateway:${gatewayId}:needs_data_plane_url`, '');
  }
  S.writeKeyScope(brainApi, gatewayId, scopePatch, at);
  if (status === 'key_limited') {
    await S.syncPortkeyGateways({ brainApi, gatewayId, fetchFn: fetchImpl, fromResolver: true });
    return settle(status, { synced: true });
  }
  return settle(status);
}
exports.portkeyDisplayHost = portkeyDisplayHost;
exports._isUserSetBaseUrl = _isUserSetBaseUrl;
exports._portkeyGatewayRows = _portkeyGatewayRows;
exports.candidateHostsFor = candidateHostsFor;
exports.classifyProbe = classifyProbe;
exports.setGatewayCredentialWriter = setGatewayCredentialWriter;
exports._persistWinningBaseUrl = _persistWinningBaseUrl;
exports._probeHost = _probeHost;
exports.resolvePortkeyGatewayHost = resolvePortkeyGatewayHost;
