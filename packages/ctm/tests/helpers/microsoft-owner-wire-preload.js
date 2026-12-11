'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const Module = require('node:module');
const path = require('node:path');
const { isMainThread } = require('node:worker_threads');

const serverEntry = path.resolve(__dirname, '../../server.js');
if (!isMainThread || path.resolve(String(process.argv[1] || '')) !== serverEntry
  || process.env.CTM_OWNER_WIRE_ENABLED !== '1') {
  return;
}

const traceFile = process.env.CTM_OWNER_WIRE_TRACE_FILE;
const oidcModuleFile = path.resolve(String(process.env.CTM_OWNER_WIRE_OIDC_MODULE || ''));
const privateKeyFile = process.env.CTM_OWNER_WIRE_PRIVATE_KEY_FILE;
const tenantId = process.env.CTM_OWNER_WIRE_TENANT_ID;
const clientId = process.env.CTM_OWNER_WIRE_CLIENT_ID;
const subjects = JSON.parse(process.env.CTM_OWNER_WIRE_SUBJECTS || '[]');
const issuer = `https://login.microsoftonline.com/${tenantId}/v2.0`;
const tokenEndpoint = `https://login.microsoftonline.com/${tenantId}/oauth2/v2.0/token`;
const discovery = {
  issuer,
  authorization_endpoint: `https://login.microsoftonline.com/${tenantId}/oauth2/v2.0/authorize`,
  token_endpoint: tokenEndpoint,
  jwks_uri: 'https://login.microsoftonline.com/common/discovery/v2.0/keys',
  response_types_supported: ['code'],
  subject_types_supported: ['public'],
  id_token_signing_alg_values_supported: ['RS256'],
  token_endpoint_auth_methods_supported: ['client_secret_post'],
};

const privateKey = fs.readFileSync(privateKeyFile, 'utf8');
const publicJwk = crypto.createPublicKey(privateKey).export({ format: 'jwk' });
const trace = {
  preloadLoaded: true,
  adapterWrapped: false,
  authorizationRequests: [],
  tokenExchanges: [],
  providerRequests: [],
};
const codeTransactions = new Map();

function persistTrace() {
  const temporary = `${traceFile}.${process.pid}.tmp`;
  fs.writeFileSync(temporary, JSON.stringify(trace), { mode: 0o600 });
  fs.renameSync(temporary, traceFile);
}

function isRequest(value) {
  return typeof globalThis.Request === 'function' && value instanceof globalThis.Request;
}

async function requestParts(input, init = {}) {
  const requestInput = isRequest(input);
  const url = new URL(requestInput ? input.url : input instanceof URL ? input.href : String(input));
  let body = init.body;
  if (body === undefined && requestInput) body = await input.clone().text();
  if (body !== undefined && typeof body !== 'string') body = String(body);
  return {
    url,
    method: String(init.method || (requestInput ? input.method : 'GET')).toUpperCase(),
    body: body || '',
  };
}

function signedIdToken(transaction) {
  const nowSeconds = Math.floor(Date.now() / 1000);
  const header = Buffer.from(JSON.stringify({ alg: 'RS256', typ: 'JWT', kid: 'owner-wire-signing-key' })).toString('base64url');
  const claims = {
    iss: issuer,
    aud: clientId,
    tid: tenantId,
    sub: transaction.subject,
    nonce: transaction.nonce,
    iat: nowSeconds,
    exp: nowSeconds + 300,
    name: 'Microsoft Owner Wire Fixture',
    preferred_username: 'owner-wire-fixture@example.invalid',
  };
  const payload = Buffer.from(JSON.stringify(claims)).toString('base64url');
  const signed = `${header}.${payload}`;
  const signature = crypto.sign('RSA-SHA256', Buffer.from(signed), privateKey).toString('base64url');
  return `${signed}.${signature}`;
}

async function fakeMicrosoftFetch(input, init = {}) {
  const request = await requestParts(input, init);
  const url = request.url;
  if (url.protocol !== 'https:' || url.hostname !== 'login.microsoftonline.com') {
    throw new Error('owner wire fixture refused a non-Microsoft provider URL');
  }

  if (url.pathname.endsWith('/.well-known/openid-configuration')) {
    trace.providerRequests.push({ kind: 'discovery', method: request.method, path: url.pathname });
    persistTrace();
    return Response.json(discovery);
  }
  if (url.href === discovery.jwks_uri) {
    trace.providerRequests.push({ kind: 'jwks', method: request.method, path: url.pathname });
    persistTrace();
    return Response.json({
      keys: [{ ...publicJwk, use: 'sig', alg: 'RS256', kid: 'owner-wire-signing-key' }],
    });
  }
  if (url.href === tokenEndpoint) {
    const parameters = new URLSearchParams(request.body);
    const code = parameters.get('code') || '';
    const transaction = codeTransactions.get(code);
    const verifier = parameters.get('code_verifier') || '';
    const actualChallenge = crypto.createHash('sha256').update(verifier).digest('base64url');
    const pkceVerified = !!transaction && actualChallenge === transaction.challenge;
    trace.providerRequests.push({ kind: 'token', method: request.method, path: url.pathname });
    trace.tokenExchanges.push({ code, pkceVerified, clientSecretPresent: !!parameters.get('client_secret') });
    persistTrace();
    if (!transaction || !pkceVerified) {
      return Response.json({ error: 'invalid_grant' }, { status: 400 });
    }
    return Response.json({
      access_token: 'owner-wire-discarded-access-token',
      token_type: 'Bearer',
      expires_in: 3600,
      id_token: signedIdToken(transaction),
    });
  }
  throw new Error('owner wire fixture refused an unknown Microsoft provider endpoint');
}

const originalLoad = Module._load;
Module._load = function ownerWireModuleLoad(request, parent, isMain) {
  const loaded = originalLoad.call(this, request, parent, isMain);
  if (!parent?.filename || Module._resolveFilename(request, parent) !== oidcModuleFile
    || typeof loaded?.createMicrosoftOidcAdapter !== 'function') {
    return loaded;
  }
  trace.adapterWrapped = true;
  persistTrace();
  const originalCreate = loaded.createMicrosoftOidcAdapter;
  return {
    ...loaded,
    createMicrosoftOidcAdapter: async (config, options = {}) => {
      const adapter = await originalCreate(config, { ...options, fetch: fakeMicrosoftFetch });
      return {
        ...adapter,
        authorizationUrl(input = {}) {
          const authorizationUrl = adapter.authorizationUrl(input);
          const index = trace.authorizationRequests.length;
          const code = `owner-wire-code-${index + 1}`;
          const transaction = {
            code,
            state: input.state,
            nonce: input.nonce,
            challenge: input.codeChallenge,
            subject: String(subjects[index] || 'wire-owner-subject'),
            authorizationUrl,
          };
          codeTransactions.set(code, transaction);
          trace.authorizationRequests.push({
            code,
            state: transaction.state,
            nonce: transaction.nonce,
            challenge: transaction.challenge,
            authorizationUrl,
          });
          persistTrace();
          return authorizationUrl;
        },
        async redeemCallback(input = {}) {
          const code = new URL(input.callbackUrl).searchParams.get('code') || '';
          const transaction = codeTransactions.get(code);
          if (!transaction || input.state !== transaction.state || input.nonce !== transaction.nonce) {
            throw new Error('owner wire fixture callback does not match its authorization transaction');
          }
          return adapter.redeemCallback(input);
        },
      };
    },
  };
};

persistTrace();
