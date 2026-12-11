'use strict';

const { createExternalNetworkPolicy } = require('@memda/shared/network/external-network-guard');
const { autoInstall, downloadServer } = require('./lsp-servers');

function isLocalOnly(env = process.env) {
  return createExternalNetworkPolicy(env).mode === 'local-only';
}

async function resolveLspBinary(server, {
  env = process.env,
  isClosed = () => false,
  install = autoInstall,
  download = downloadServer,
} = {}) {
  if (isClosed()) return null;
  const existing = server.checkBinary ? server.checkBinary() : null;
  if (existing || isClosed() || isLocalOnly(env)) return existing || null;
  const installed = await install(server.id);
  if (installed || isClosed()) return isClosed() ? null : installed;
  const downloaded = await download(server.id);
  return isClosed() ? null : downloaded;
}

function initializationOptions(server, env = process.env) {
  const options = { ...(server.initialization || {}) };
  if (server.id === 'typescript' && isLocalOnly(env)) {
    options.disableAutomaticTypingAcquisition = true;
  }
  return options;
}

module.exports = { isLocalOnly, resolveLspBinary, initializationOptions };
