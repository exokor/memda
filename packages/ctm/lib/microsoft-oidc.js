'use strict';

const MICROSOFT_ORIGIN = 'https://login.microsoftonline.com';
const CALLBACK_PATH = '/api/auth/microsoft/callback';
const GUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const MAX_STATE_OR_NONCE_LENGTH = 512;
const MAX_CALLBACK_URL_LENGTH = 8192;
const MAX_AUTHORIZATION_CODE_LENGTH = 4096;
const MAX_PKCE_VERIFIER_LENGTH = 128;
const MIN_PKCE_VERIFIER_LENGTH = 43;
const MAX_SESSION_STATE_LENGTH = 1024;
const CALLBACK_ERROR_FIELD_LIMITS = Object.freeze({
  error_description: 2048,
  error_uri: 2048,
  correlation_id: 128,
  trace_id: 128,
  suberror: 256,
  timestamp: 64,
});

function taggedError(code, retryable) {
  const message = code === 'owner_oidc_unavailable'
    ? 'Microsoft identity service is unavailable'
    : 'Microsoft sign-in response is invalid';
  const error = new Error(message);
  error.code = code;
  error.retryable = retryable;
  return error;
}

function invalidResponse() {
  return taggedError('owner_oidc_invalid_response', false);
}

function unavailable() {
  return taggedError('owner_oidc_unavailable', true);
}

function isFetchRequest(value) {
  const RequestCtor = globalThis.Request;
  return typeof RequestCtor === 'function' && value instanceof RequestCtor;
}

function isNonemptyBoundedString(value, maxLength) {
  return typeof value === 'string'
    && value.length > 0
    && value.length <= maxLength
    && value.trim().length > 0
    && value.trim() === value
    && !/[\u0000-\u001f\u007f-\u009f]/u.test(value);
}

function microsoftUrl(value) {
  let url;
  try {
    const requestUrl = isFetchRequest(value) ? value.url : value;
    url = new URL(value instanceof URL ? value.href : requestUrl);
  } catch {
    // HANDLE: endpoint URL failures are sanitized as invalid OIDC responses.
    throw invalidResponse();
  }
  if (url.protocol !== 'https:'
    || url.origin !== MICROSOFT_ORIGIN
    || url.username !== ''
    || url.password !== '') {
    throw invalidResponse();
  }
  return url;
}

function combineSignals(signals) {
  const present = signals.filter(Boolean);
  if (present.length === 0) return undefined;
  if (present.length === 1) return present[0];
  return AbortSignal.any(present);
}

function makeSafeFetch(fetchImpl, transportFailures, outerSignal) {
  return async (input, init = {}) => {
    microsoftUrl(input);
    const requestSignal = combineSignals([
      init.signal,
      isFetchRequest(input) ? input.signal : undefined,
      outerSignal,
    ]);
    const options = { ...init, redirect: 'error' };
    if (requestSignal) options.signal = requestSignal;

    let response;
    try {
      response = await fetchImpl(input, options);
    } catch (error) {
      // HANDLE: retain only a private marker so callers can classify transport failures.
      if (error && (typeof error === 'object' || typeof error === 'function')) transportFailures.add(error);
      throw error;
    }
    if (response && Number.isInteger(response.status) && response.status >= 500) {
      const error = new Error('Microsoft endpoint unavailable');
      transportFailures.add(error);
      throw error;
    }
    if (response && response.status >= 300 && response.status < 400) throw invalidResponse();
    return response;
  };
}

function transportError(error, transportFailures) {
  const seen = new Set();
  let current = error;
  for (let depth = 0; current && depth < 8 && !seen.has(current); depth += 1) {
    if (transportFailures.has(current) || current.name === 'AbortError' || current.name === 'TimeoutError') return true;
    seen.add(current);
    current = current.cause;
  }
  return false;
}

function validateConfig(config) {
  if (!config || typeof config !== 'object'
    || typeof config.tenantId !== 'string'
    || !GUID_PATTERN.test(config.tenantId)
    || typeof config.clientId !== 'string'
    || !GUID_PATTERN.test(config.clientId)
    || typeof config.instanceId !== 'string'
    || config.instanceId.length === 0
    || config.instanceId.length > 160
    || typeof config.clientSecret !== 'string'
    || config.clientSecret.length === 0) {
    throw invalidResponse();
  }
  const tenantId = config.tenantId.toLowerCase();
  const clientId = config.clientId.toLowerCase();
  const issuer = `${MICROSOFT_ORIGIN}/${tenantId}/v2.0`;
  if (config.issuer !== issuer) throw invalidResponse();

  let canonicalOrigin;
  try {
    const originUrl = new URL(config.canonicalOrigin);
    if (originUrl.protocol !== 'https:'
      || originUrl.username !== ''
      || originUrl.password !== ''
      || originUrl.pathname !== '/'
      || originUrl.search !== ''
      || originUrl.hash !== '') {
      throw invalidResponse();
    }
    canonicalOrigin = originUrl.origin;
  } catch (error) {
    // HANDLE: invalid adapter configuration is never exposed to the caller.
    if (error && error.code === 'owner_oidc_invalid_response') throw error;
    throw invalidResponse();
  }
  const redirectUri = `${canonicalOrigin}${CALLBACK_PATH}`;
  if (config.redirectUri !== redirectUri) throw invalidResponse();
  return { tenantId, clientId, issuer, canonicalOrigin, redirectUri };
}

function validateServerMetadata(metadata, issuer) {
  if (!metadata || metadata.issuer !== issuer) throw invalidResponse();
  for (const endpoint of ['authorization_endpoint', 'token_endpoint', 'jwks_uri']) {
    if (typeof metadata[endpoint] !== 'string') throw invalidResponse();
    microsoftUrl(metadata[endpoint]);
  }
}

function parseCallback(callbackUrl, expectedRedirectUri, state, expectedIssuer) {
  if (typeof callbackUrl !== 'string' && !(callbackUrl instanceof URL)) throw invalidResponse();
  const raw = callbackUrl instanceof URL ? callbackUrl.href : callbackUrl;
  if (raw.length === 0 || raw.length > MAX_CALLBACK_URL_LENGTH) throw invalidResponse();
  let url;
  try {
    url = new URL(raw);
  } catch (error) {
    // HANDLE: malformed callback URLs are tagged without preserving their contents.
    throw invalidResponse();
  }
  if (url.hash !== '' || url.username !== '' || url.password !== '') throw invalidResponse();
  const expected = new URL(expectedRedirectUri);
  if (url.origin !== expected.origin || url.pathname !== expected.pathname) throw invalidResponse();

  const parameters = new Map();
  for (const [key, value] of url.searchParams) {
    const allowed = key === 'code'
      || key === 'state'
      || key === 'error'
      || key === 'session_state'
      || key === 'iss'
      || Object.hasOwn(CALLBACK_ERROR_FIELD_LIMITS, key);
    if (!allowed || parameters.has(key)) throw invalidResponse();
    parameters.set(key, value);
  }
  if (parameters.has('iss') && parameters.get('iss') !== expectedIssuer) throw invalidResponse();
  if (parameters.has('session_state') && !isNonemptyBoundedString(parameters.get('session_state'), MAX_SESSION_STATE_LENGTH)) {
    throw invalidResponse();
  }
  const callbackState = parameters.get('state');
  if (!isNonemptyBoundedString(callbackState, MAX_STATE_OR_NONCE_LENGTH) || callbackState !== state) throw invalidResponse();
  if (parameters.has('error')) {
    if (parameters.has('code') || !isNonemptyBoundedString(parameters.get('error'), 256)) throw invalidResponse();
    for (const [key, maxLength] of Object.entries(CALLBACK_ERROR_FIELD_LIMITS)) {
      if (parameters.has(key) && parameters.get(key).length > maxLength) throw invalidResponse();
    }
    throw invalidResponse();
  }
  if (Object.keys(CALLBACK_ERROR_FIELD_LIMITS).some((key) => parameters.has(key))) throw invalidResponse();
  const code = parameters.get('code');
  if (!isNonemptyBoundedString(code, MAX_AUTHORIZATION_CODE_LENGTH)) throw invalidResponse();
  return url;
}

function validateTransaction({ state, nonce, codeVerifier }) {
  if (!isNonemptyBoundedString(state, MAX_STATE_OR_NONCE_LENGTH)
    || !isNonemptyBoundedString(nonce, MAX_STATE_OR_NONCE_LENGTH)
    || typeof codeVerifier !== 'string'
    || codeVerifier.length < MIN_PKCE_VERIFIER_LENGTH
    || codeVerifier.length > MAX_PKCE_VERIFIER_LENGTH
    || !/^[A-Za-z0-9._~-]+$/u.test(codeVerifier)) {
    throw invalidResponse();
  }
}

function validateClaims(claims, { issuer, tenantId, clientId }) {
  if (!claims || typeof claims !== 'object'
    || claims.iss !== issuer
    || !(claims.aud === clientId || Array.isArray(claims.aud) && claims.aud.includes(clientId))
    || claims.tid !== tenantId
    || !isNonemptyBoundedString(claims.sub, 256)) {
    throw invalidResponse();
  }
}

function displayLabelFromClaims(claims) {
  for (const value of [claims.name, claims.preferred_username]) {
    if (typeof value !== 'string') continue;
    const label = value.replace(/[\u0000-\u001f\u007f-\u009f]/gu, '').trim();
    if (label.length > 0) return Array.from(label).slice(0, 120).join('');
  }
  return 'Microsoft owner';
}

async function createMicrosoftOidcAdapter(config, {
  fetch = globalThis.fetch,
  now = Date.now,
  loadClient = () => import('openid-client'),
} = {}) {
  const normalized = validateConfig(config);
  if (typeof fetch !== 'function' || typeof now !== 'function' || typeof loadClient !== 'function') throw invalidResponse();

  const transportFailures = new WeakSet();
  const discoveryFetch = makeSafeFetch(fetch, transportFailures);
  let client;
  let discovered;
  try {
    client = await loadClient();
    if (!client || typeof client.discovery !== 'function'
      || typeof client.enableNonRepudiationChecks !== 'function'
      || typeof client.authorizationCodeGrant !== 'function'
      || typeof client.buildAuthorizationUrl !== 'function'
      || typeof client.Configuration !== 'function'
      || typeof client.customFetch !== 'symbol') {
      throw invalidResponse();
    }
    discovered = await client.discovery(
      new URL(normalized.issuer),
      normalized.clientId,
      { client_secret: config.clientSecret, id_token_signed_response_alg: 'RS256' },
      undefined,
      { timeout: 10, [client.customFetch]: discoveryFetch },
    );
  } catch (error) {
    // HANDLE: discovery failures are returned as sanitized transport or protocol tags.
    if (error && error.code === 'owner_oidc_invalid_response') throw error;
    if (error && error.code === 'ERR_MODULE_NOT_FOUND') throw unavailable();
    if (transportError(error, transportFailures)) throw unavailable();
    throw invalidResponse();
  }

  let serverMetadata;
  let clientMetadata;
  try {
    serverMetadata = { ...discovered.serverMetadata() };
    validateServerMetadata(serverMetadata, normalized.issuer);
    clientMetadata = { ...discovered.clientMetadata() };
    if (clientMetadata.id_token_signed_response_alg !== 'RS256') throw invalidResponse();
    discovered.timeout = 10;
    discovered[client.customFetch] = discoveryFetch;
    client.enableNonRepudiationChecks(discovered);
  } catch (error) {
    // HANDLE: malformed or unsupported discovery metadata is a generic protocol error.
    if (error && error.code === 'owner_oidc_invalid_response') throw error;
    throw invalidResponse();
  }

  function authorizationUrl({ state, nonce, codeChallenge } = {}) {
    validateTransaction({ state, nonce, codeVerifier: 'a'.repeat(MIN_PKCE_VERIFIER_LENGTH) });
    if (typeof codeChallenge !== 'string' || !/^[A-Za-z0-9_-]{43}$/u.test(codeChallenge)) throw invalidResponse();
    try {
      return client.buildAuthorizationUrl(discovered, {
        redirect_uri: normalized.redirectUri,
        response_type: 'code',
        response_mode: 'query',
        scope: 'openid profile',
        state,
        nonce,
        code_challenge: codeChallenge,
        code_challenge_method: 'S256',
      }).href;
    } catch (error) {
      // HANDLE: authorization URL errors are sanitized and never contain transaction data.
      throw invalidResponse();
    }
  }

  async function redeemCallback({ callbackUrl, state, nonce, codeVerifier, signal } = {}) {
    validateTransaction({ state, nonce, codeVerifier });
    const callback = parseCallback(callbackUrl, normalized.redirectUri, state, normalized.issuer);

    let tokens;
    let claims;
    try {
      const callConfiguration = new client.Configuration(serverMetadata, normalized.clientId, clientMetadata);
      callConfiguration.timeout = 10;
      callConfiguration[client.customFetch] = makeSafeFetch(fetch, transportFailures, signal);
      client.enableNonRepudiationChecks(callConfiguration);
      tokens = await client.authorizationCodeGrant(callConfiguration, callback, {
        expectedState: state,
        expectedNonce: nonce,
        pkceCodeVerifier: codeVerifier,
        idTokenExpected: true,
      });
      claims = typeof tokens.claims === 'function' ? tokens.claims() : null;
      validateClaims(claims, normalized);
    } catch (error) {
      // HANDLE: protocol and claim failures are sanitized; only marked I/O failures are retryable.
      if (error && error.code === 'owner_oidc_invalid_response') throw error;
      if (transportError(error, transportFailures)) throw unavailable();
      throw invalidResponse();
    }

    let authenticatedAt;
    try {
      authenticatedAt = Number.isFinite(claims.auth_time) && claims.auth_time > 0
        ? claims.auth_time * 1000
        : now();
    } catch {
      // HANDLE: a caller-supplied clock cannot leak arbitrary errors from the adapter.
      throw invalidResponse();
    }
    if (!Number.isFinite(authenticatedAt)) throw invalidResponse();
    return {
      issuer: normalized.issuer,
      subject: claims.sub,
      tenantId: normalized.tenantId,
      clientId: normalized.clientId,
      authenticatedAt,
      displayLabel: displayLabelFromClaims(claims),
    };
  }

  return { authorizationUrl, redeemCallback };
}

module.exports = { createMicrosoftOidcAdapter };
