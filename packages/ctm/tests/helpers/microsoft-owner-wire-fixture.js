'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { waitFor } = require('../../../../tools/wait-for');

const PERSONAL_TENANT_ID = '9188040d-6c67-4c5b-b112-36a304b66dad';
const CLIENT_ID = '11111111-2222-4333-8444-555555555555';
const FIXTURE_ORIGIN = 'https://microsoft-owner-wire.test';
const FIXTURE_HOST = new URL(FIXTURE_ORIGIN).hostname;

function writePrivateFile(filename, contents) {
  const descriptor = fs.openSync(filename, 'wx', 0o600);
  try {
    fs.writeFileSync(descriptor, contents, 'utf8');
    fs.fchmodSync(descriptor, 0o600);
  } finally {
    fs.closeSync(descriptor);
  }
}

function readTrace(filename) {
  try {
    return JSON.parse(fs.readFileSync(filename, 'utf8'));
  } catch {
    return null;
  }
}

function createMicrosoftOwnerWireFixture({ dataDir, subjects = [] } = {}) {
  if (typeof dataDir !== 'string' || !path.isAbsolute(dataDir)) {
    throw new TypeError('Microsoft owner wire fixture requires an absolute temporary data directory');
  }
  const keyPair = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
  const privateKeyFile = path.join(dataDir, 'owner-wire-signing-key.pem');
  const secretFile = path.join(dataDir, 'owner-wire-client-secret.txt');
  const traceFile = path.join(dataDir, 'owner-wire-oidc-trace.json');
  const preloadFile = path.join(__dirname, 'microsoft-owner-wire-preload.js');
  const oidcModuleFile = path.resolve(__dirname, '../../lib/microsoft-oidc.js');
  const secret = crypto.randomBytes(32).toString('base64url');

  writePrivateFile(privateKeyFile, keyPair.privateKey.export({ type: 'pkcs8', format: 'pem' }));
  writePrivateFile(secretFile, `${secret}\n`);
  fs.writeFileSync(traceFile, JSON.stringify({
    preloadLoaded: false,
    adapterWrapped: false,
    authorizationRequests: [],
    tokenExchanges: [],
    providerRequests: [],
  }), { mode: 0o600, flag: 'wx' });
  fs.chmodSync(traceFile, 0o600);

  const preloadOption = `--require=${JSON.stringify(preloadFile)}`;
  const nodeOptions = [process.env.NODE_OPTIONS, preloadOption].filter(Boolean).join(' ');
  const serverEnv = {
    HOME: dataDir,
    CTM_DISABLE_UPDATE_CHECKS: '1',
    CTM_DISABLE_MS_TUNNEL_RECOVERY: '1',
    CTM_AUTH_TRUST_TEST_REMOTE_HEADER: '1',
    CTM_AUTH_TEST_TOKENS: JSON.stringify({
      'wire-phone-token': { label: 'owner-wire-env-scoped-admin', scopes: ['admin'] },
    }),
    CTM_ALLOWED_ORIGINS: FIXTURE_ORIGIN,
    CTM_CANONICAL_PUBLIC_ORIGIN: FIXTURE_ORIGIN,
    CTM_MICROSOFT_ACCOUNT_TYPE: 'personal',
    CTM_MICROSOFT_TENANT_ID: PERSONAL_TENANT_ID,
    CTM_MICROSOFT_CLIENT_ID: CLIENT_ID,
    CTM_MICROSOFT_CLIENT_SECRET_FILE: secretFile,
    CTM_OWNER_WIRE_ENABLED: '1',
    CTM_OWNER_WIRE_PRIVATE_KEY_FILE: privateKeyFile,
    CTM_OWNER_WIRE_TRACE_FILE: traceFile,
    CTM_OWNER_WIRE_OIDC_MODULE: oidcModuleFile,
    CTM_OWNER_WIRE_SUBJECTS: JSON.stringify(subjects),
    CTM_OWNER_WIRE_TENANT_ID: PERSONAL_TENANT_ID,
    CTM_OWNER_WIRE_CLIENT_ID: CLIENT_ID,
    CTM_OWNER_WIRE_ORIGIN: FIXTURE_ORIGIN,
    NODE_OPTIONS: nodeOptions,
    MEMDA_DISABLED: '1',
  };

  function currentTrace() {
    return readTrace(traceFile);
  }

  async function waitForPreload() {
    await waitFor(() => currentTrace()?.adapterWrapped === true, {
      intervalMs: 25,
      label: 'Microsoft owner OIDC preload wraps the real adapter',
    });
  }

  async function waitForAuthorization(index) {
    let authorization;
    await waitFor(() => {
      authorization = currentTrace()?.authorizationRequests?.[index];
      return authorization || false;
    }, {
      intervalMs: 25,
      label: `Microsoft owner authorization transaction ${index + 1}`,
    });
    return authorization;
  }

  async function waitForTokenExchange(code) {
    let exchange;
    await waitFor(() => {
      exchange = currentTrace()?.tokenExchanges?.find((item) => item.code === code);
      return exchange || false;
    }, {
      intervalMs: 25,
      label: 'Microsoft owner PKCE token exchange',
    });
    return exchange;
  }

  return Object.freeze({
    dataDir,
    host: FIXTURE_HOST,
    origin: FIXTURE_ORIGIN,
    serverEnv,
    waitForPreload,
    waitForAuthorization,
    waitForTokenExchange,
    readTrace: currentTrace,
  });
}

module.exports = { createMicrosoftOwnerWireFixture };
