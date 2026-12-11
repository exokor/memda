'use strict';

function isValidLoopbackRedirectUri(value) {
  let redirect;
  try {
    redirect = new URL(value);
  } catch {
    return false;
  }
  if (redirect.protocol !== 'http:'
    || !['localhost', '127.0.0.1', '[::1]'].includes(redirect.hostname)
    || redirect.username
    || redirect.password
    || redirect.hash) {
    return false;
  }

  const explicitPort = value.match(/^http:\/\/(?:localhost|127\.0\.0\.1|\[::1\]):(\d+)(?:[/?]|$)/i);
  if (!explicitPort) return false;
  const port = Number(explicitPort[1]);
  return Number.isInteger(port) && port > 0 && port <= 65535;
}

function isCompleteBrowserAuthUrl(raw) {
  let parsed;
  try {
    parsed = new URL(raw);
  } catch {
    return false;
  }
  if (parsed.protocol !== 'https:'
    || parsed.hostname !== 'login.microsoftonline.com'
    || parsed.username
    || parsed.password
    || parsed.hash
    || !/^\/[^/]+\/oauth2(?:\/v2\.0)?\/authorize$/.test(parsed.pathname)) {
    return false;
  }

  const params = parsed.searchParams;
  const responseTypes = params.getAll('response_type');
  const clientIds = params.getAll('client_id');
  const redirectUris = params.getAll('redirect_uri');
  return responseTypes.length === 1
    && responseTypes[0] === 'code'
    && clientIds.length === 1
    && clientIds[0].length > 0
    && redirectUris.length === 1
    && redirectUris[0].length > 0
    && isValidLoopbackRedirectUri(redirectUris[0]);
}

module.exports = function parseDevTunnelBrowserAuthUrl(text) {
  const body = String(text || '');
  const candidatePattern = /https:\/\/[^\s'"]+/gi;
  let match;
  while ((match = candidatePattern.exec(body)) !== null) {
    const end = match.index + match[0].length;
    if (end >= body.length || !/[\s'"]/.test(body[end])) continue;
    if (isCompleteBrowserAuthUrl(match[0])) return match[0];
  }
  return '';
};
