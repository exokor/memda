'use strict';

const crypto = require('node:crypto');
const { browserError, normalizeBrowserUrl } = require('./browser-session-broker');

const TOKEN_PATTERN = /^[a-zA-Z0-9._:-]{1,256}$/;

function normalizeCdpBrowserUrl(value) {
  let parsed;
  try { parsed = new URL(String(value || '')); }
  catch { throw browserError('BROWSER_EXTERNAL_CONFIG_INVALID', 'external browser CDP URL is invalid', 500); }
  const loopback = ['127.0.0.1', 'localhost', '[::1]'].includes(parsed.hostname);
  if (!loopback || parsed.protocol !== 'http:' || parsed.username || parsed.password || parsed.search || parsed.hash) {
    throw browserError('BROWSER_EXTERNAL_CONFIG_INVALID', 'external browser CDP must use a credential-free loopback HTTP URL', 500);
  }
  return parsed.toString().replace(/\/$/, '');
}

function targetId(target) {
  const candidate = typeof target?._targetId === 'function' ? target._targetId() : target?._targetId;
  return String(candidate || target?._targetInfo?.targetId || '');
}

function createConfiguredCdpOneTabResolver({ browserURL, puppeteer = null } = {}) {
  const endpoint = normalizeCdpBrowserUrl(browserURL);
  const runtime = () => {
    if (puppeteer) return puppeteer;
    try { return require('puppeteer'); }
    catch { throw browserError('BROWSER_EXTERNAL_UNAVAILABLE', 'external browser CDP runtime is unavailable', 503); }
  };
  const applied = new Map();
  const revoked = new Set();

  const validate = ({ origin, attachmentToken, operationId }) => {
    const normalizedOrigin = normalizeBrowserUrl(`${String(origin || '').replace(/\/$/, '')}/`).origin;
    const token = String(attachmentToken || '').trim();
    const operation = String(operationId || '').trim();
    if (!TOKEN_PATTERN.test(token) || !TOKEN_PATTERN.test(operation)) {
      throw browserError('BROWSER_EXTERNAL_CONSENT_REQUIRED', 'explicit one-tab attachment is required', 409);
    }
    return { origin: normalizedOrigin, token, operation };
  };

  const attach = async ({ origin, attachmentToken, operationId }) => {
    const checked = validate({ origin, attachmentToken, operationId });
    let browser;
    try { browser = await runtime().connect({ browserURL: endpoint, defaultViewport: null }); }
    catch { throw browserError('BROWSER_EXTERNAL_UNAVAILABLE', 'external browser CDP attachment is unavailable', 503); }
    try {
      const target = browser.targets().find((candidate) => targetId(candidate) === checked.token
        && (!candidate.type || candidate.type() === 'page'));
      if (!target) throw browserError('BROWSER_EXTERNAL_INVALID', 'the explicitly selected browser tab is unavailable', 409);
      const page = await target.page();
      if (!page) throw browserError('BROWSER_EXTERNAL_INVALID', 'the explicitly selected browser tab is unavailable', 409);
      const actualOrigin = normalizeBrowserUrl(page.url()).origin;
      if (actualOrigin !== checked.origin) throw browserError('BROWSER_EXTERNAL_INVALID', 'the selected browser tab origin changed', 409);
      const opaqueTabHandle = `cdp_tab_${crypto.createHash('sha256').update(`${checked.token}\0${checked.origin}`).digest('hex')}`;
      const handle = { external: true, browser, page, allowedOrigins: new Set([checked.origin]),
        blockedOrigin: '', disconnected: false, opaqueTabHandle };
      browser.once?.('disconnected', () => { handle.disconnected = true; });
      const result = { origin: checked.origin, opaqueTabHandle, handle };
      applied.set(checked.operation, result);
      return result;
    } catch (error) {
      await browser.disconnect?.().catch?.(() => {});
      throw error;
    }
  };

  return {
    operationIdentity: 'opaque_idempotent',
    async prepareOneTab(input = {}) {
      const checked = validate(input);
      return { origin: checked.origin, attachmentToken: checked.token,
        preparedHandle: `cdp_target_${checked.token}`, attachOperationId: checked.operation };
    },
    async attachPrepared(input = {}) {
      const operationId = input.operationId || input.attachOperationId;
      if (String(input.preparedHandle || '') !== `cdp_target_${String(input.attachmentToken || '')}`) {
        throw browserError('BROWSER_EXTERNAL_INVALID', 'external browser prepared attachment is invalid', 409);
      }
      const replay = applied.get(String(operationId || ''));
      if (replay) return replay;
      return attach({ ...input, operationId });
    },
    async reconcilePreparedExternal(input = {}) {
      const operationId = String(input.operationId || input.attachOperationId || '');
      const replay = applied.get(operationId);
      if (replay && !replay.handle.disconnected) return { status: 'applied', ...replay };
      const reconstructed = await this.attachPrepared({ ...input, operationId });
      return { status: 'applied', ...reconstructed };
    },
    async revoke(input = {}) {
      const operationId = String(input.operationId || input.revokeOperationId || '');
      if (revoked.has(operationId)) return;
      await input.handle?.browser?.disconnect?.();
      if (operationId) revoked.add(operationId);
    },
    async reconcileRevokeExternal(input = {}) {
      const operationId = String(input.operationId || input.revokeOperationId || '');
      if (revoked.has(operationId) || !input.handle || input.handle.disconnected
        || input.handle.browser?.connected === false) return { status: 'applied' };
      return { status: 'not_applied' };
    },
  };
}

module.exports = { createConfiguredCdpOneTabResolver, normalizeCdpBrowserUrl };
