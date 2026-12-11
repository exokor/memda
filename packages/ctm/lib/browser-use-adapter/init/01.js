'use strict';
const S = require('../state');
const functions1 = require('../parts/01-functions');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { killTree } = require('@memda/shared/platform/process-tree.js');
const NAVIGATION_TIMEOUT_MS = 30_000;
const MAX_FACTS = 100;
const MAX_FACT_TEXT = 500;
const MAX_TRAVERSED_NODES = 1_000;
const MAX_HREF_LENGTH = 2_048;
const MAX_CREDENTIALLESS_STATIC_REQUESTS = 64;
const MAX_CREDENTIALLESS_STATIC_ORIGINS = 8;






{ const __split_t = require('../../browser-session-broker'); S.normalizeBrowserUrl = __split_t.normalizeBrowserUrl; S.browserError = __split_t.browserError; }





S.MAX_FACT_TEXT_BYTES = 24 * 1024;

S.MAX_DOWNLOAD_BYTES = 16 * 1024 * 1024;


S.CREDENTIALLESS_STATIC_TYPES = new Set(['stylesheet', 'image', 'font']);
S.CREDENTIAL_HEADERS = new Set(['authorization', 'cookie', 'proxy-authorization']);
S.AUTH_PREDICATE_REGISTRY = Object.freeze({
  'docs-authenticated': { version: 1, sourceAuthority: true },
  'atlassian-authenticated': { version: 1, sourceAuthority: true },
});

// Chromium ChildProcesses whose group has been reaped, so the exit and close paths reap it once.
S.REAPED = new WeakSet();

S.BrowserUseAdapter = class BrowserUseAdapter {
  constructor({
    puppeteer = null,
    headless = false,
    executablePath,
    launchArgs = [],
    requestHandler = null,
    navigationTimeoutMs = NAVIGATION_TIMEOUT_MS,
    externalAttachmentResolver = null,
    authPredicateRegistry = {},
    logger = console,
  } = {}) {
    this.puppeteer = puppeteer;
    this.headless = headless;
    this.executablePath = executablePath;
    this.launchArgs = [...launchArgs];
    this.requestHandler = typeof requestHandler === 'function' ? requestHandler : null;
    this.navigationTimeoutMs = Math.max(1000, Number(navigationTimeoutMs) || NAVIGATION_TIMEOUT_MS);
    this.externalAttachmentResolver = externalAttachmentResolver;
    this.authPredicateRegistry = { ...S.AUTH_PREDICATE_REGISTRY, ...authPredicateRegistry };
    this.logger = logger;
  }

  _runtime() {
    if (this.puppeteer) return this.puppeteer;
    try { return require('puppeteer'); }
    catch { throw S.browserError('BROWSER_RUNTIME_UNAVAILABLE', 'managed browser runtime is unavailable', 503); }
  }

  async open({ contextId, profileDir, url, allowedOrigin, allowedOrigins = [], restore = true }) {
    S.normalizeBrowserUrl(url);
    const profile = path.resolve(profileDir);
    await fs.promises.mkdir(profile, { recursive: true, mode: 0o700 });
    let browser;
    try {
      browser = await this._runtime().launch({
        headless: this.headless,
        userDataDir: profile,
        env: functions1.chromiumChildEnvironment(),
        ...(this.executablePath ? { executablePath: this.executablePath } : {}),
        args: this.launchArgs,
        defaultViewport: { width: 1280, height: 900 },
      });
    } catch {
      throw S.browserError('BROWSER_RUNTIME_UNAVAILABLE', 'managed browser runtime is unavailable', 503);
    }
    try {
      const pages = await browser.pages();
      const page = pages[0] || await browser.newPage();
      const handle = { contextId, browser, page,
        allowedOrigins: new Set([allowedOrigin, ...allowedOrigins].filter(Boolean)),
        blockedOrigin: '', disconnected: false, lastMainResponseStatus: 0 };
      browser.once('disconnected', () => { handle.disconnected = true; });
      // A browser lost without close() (crash, external kill) leaves the same helpers behind. Reap on
      // the main process's exit, never on 'disconnected': the CDP socket drops while Chromium is still
      // shutting down, and killing its group then loses storage it has not flushed yet.
      const child = typeof browser.process === 'function' ? browser.process() : null;
      child?.once?.('exit', () => this._reapBrowserProcess(child, 'browser-exit'));
      page.on('response', (response) => {
        try {
          const request = response.request();
          if (request.isNavigationRequest() && request.frame() === page.mainFrame()) {
            handle.lastMainResponseStatus = Number(response.status()) || 0;
          }
        } catch (error) { this._reportFailure('response-status', error); }
      });
      await this._installRequestFence(handle);
      // A command reservation opens blank and lets navigate() perform the sole
      // externally visible effect. Recovery instead restores the last durable URL.
      if (restore) await this._goto(handle, url, [...handle.allowedOrigins]);
      handle.documentGeneration = await this._documentGeneration(handle);
      return handle;
    } catch (error) {
      await this._closeBrowser(browser, 'open-cleanup');
      throw error;
    }
  }

  async _installRequestFence(handle) {
    if (handle.requestFenceInstalled) return;
    handle.credentiallessStaticRequests = 0;
    handle.credentiallessStaticOrigins = new Set();
    await handle.page.setRequestInterception(true);
    handle.page.on('request', async (request) => {
      if (request.isInterceptResolutionHandled?.()) return;
      let origin = '';
      try { origin = S.normalizeBrowserUrl(request.url()).origin; }
      catch (error) { origin = ''; }
      const mainDocument = request.isNavigationRequest?.() === true
        && request.frame?.() === handle.page.mainFrame();
      if (mainDocument && origin && handle.allowedOrigins.has(origin)) {
        handle.credentiallessStaticRequests = 0;
        handle.credentiallessStaticOrigins.clear();
      }
      if (!origin || !handle.allowedOrigins.has(origin)) {
        if (mainDocument && origin) handle.blockedOrigin = origin;
        const resourceType = String(request.resourceType?.() || '');
        const method = String(request.method?.() || 'GET').toUpperCase();
        const staticOriginAdmitted = origin && method === 'GET' && S.CREDENTIALLESS_STATIC_TYPES.has(resourceType)
          && handle.credentiallessStaticRequests < MAX_CREDENTIALLESS_STATIC_REQUESTS
          && (handle.credentiallessStaticOrigins.has(origin)
            || handle.credentiallessStaticOrigins.size < MAX_CREDENTIALLESS_STATIC_ORIGINS);
        if (!staticOriginAdmitted) {
          return request.abort('blockedbyclient').catch((error) => this._reportFailure('request-abort', error));
        }
        handle.credentiallessStaticRequests += 1;
        handle.credentiallessStaticOrigins.add(origin);
        const headers = Object.fromEntries(Object.entries(request.headers?.() || {})
          .filter(([name]) => !S.CREDENTIAL_HEADERS.has(String(name).toLowerCase())));
        return request.continue({ headers }).catch((error) => this._reportFailure('credentialless-static-continue', error));
      }
      if (this.requestHandler) {
        try {
          const response = await this.requestHandler(request);
          if (response) return request.respond(response).catch((error) => this._reportFailure('request-respond', error));
        } catch (error) {
          this._reportFailure('request-handler', error);
          return request.abort('failed').catch((abortError) => this._reportFailure('request-handler-abort', abortError));
        }
      }
      return request.continue().catch((error) => this._reportFailure('request-continue', error));
    });
    handle.requestFenceInstalled = true;
  }

  _assertLive(handle) {
    if (!this.isLive(handle)) {
      throw S.browserError('BROWSER_PROCESS_LOST', 'managed browser process is unavailable', 503);
    }
  }

  isLive(handle) {
    return Boolean(handle && !handle.disconnected && handle.browser?.connected && !handle.page?.isClosed?.());
  }

  async _goto(handle, url, allowedOrigins) {
    this._assertLive(handle);
    const target = S.normalizeBrowserUrl(url);
    const granted = new Set(Array.isArray(allowedOrigins) ? allowedOrigins : [allowedOrigins]);
    if (!granted.has(target.origin)) throw S.browserError('BROWSER_ORIGIN_GRANT_REQUIRED', 'browser origin is not authorized', 409, { origin: target.origin });
    handle.allowedOrigins = granted;
    handle.blockedOrigin = '';
    try {
      const response = await handle.page.goto(target.url, { waitUntil: 'domcontentloaded', timeout: this.navigationTimeoutMs });
      if (response) handle.lastMainResponseStatus = Number(response.status()) || 0;
    } catch (error) {
      if (handle.blockedOrigin) {
        const blocked = S.browserError('BROWSER_CROSS_ORIGIN_REDIRECT', 'cross-origin redirect was suspended', 409);
        blocked.requestedOrigin = handle.blockedOrigin;
        throw blocked;
      }
      if (/timeout/i.test(String(error?.message || ''))) throw S.browserError('BROWSER_NAVIGATION_TIMEOUT', 'browser navigation timed out', 504);
      throw S.browserError('BROWSER_NAVIGATION_FAILED', 'browser navigation failed', 502);
    }
    const final = S.normalizeBrowserUrl(handle.page.url());
    if (!granted.has(final.origin)) {
      const blocked = S.browserError('BROWSER_CROSS_ORIGIN_REDIRECT', 'cross-origin redirect was suspended', 409);
      blocked.requestedOrigin = final.origin;
      throw blocked;
    }
    return final;
  }

  async navigate(handle, { url, allowedOrigin, allowedOrigins = [allowedOrigin] }) {
    const final = await this._goto(handle, url, allowedOrigins);
    handle.documentGeneration = await this._documentGeneration(handle);
    return { url: final.url, title: String(await handle.page.title()).slice(0, 512),
      documentGeneration: handle.documentGeneration };
  }

  async observe(handle, { allowedOrigin, allowedOrigins = [], screenshot = false } = {}) {
    this._assertLive(handle);
    const current = S.normalizeBrowserUrl(handle.page.url());
    const granted = new Set([allowedOrigin, ...allowedOrigins].filter(Boolean));
    handle.allowedOrigins = granted;
    if (!granted.has(current.origin)) throw S.browserError('BROWSER_ORIGIN_GRANT_REQUIRED', 'browser origin is not authorized', 409, { origin: current.origin });
    const documentGenerationBefore = await this._documentGeneration(handle);
    const captureWithHandles = typeof handle.page.evaluateHandle === 'function';
    const capture = await handle.page[captureWithHandles ? 'evaluateHandle' : 'evaluate'](({ maxFacts, maxText, maxNodes, maxTextBytes, maxHref }) => {
      const sensitiveSelector = [
        'input[type="password"]', '[autocomplete="current-password"]', '[autocomplete="new-password"]',
        '[autocomplete="one-time-code"]', '[data-sensitive]', '[aria-label*="password" i]', '[aria-label*="passcode" i]',
      ].join(',');
      const visible = (element) => {
        const style = getComputedStyle(element);
        const rect = element.getBoundingClientRect();
        return style.visibility !== 'hidden' && style.display !== 'none' && rect.width > 0 && rect.height > 0;
      };
      const isSensitive = (element) => Boolean(element.matches(sensitiveSelector) || element.closest(sensitiveSelector));
      const safeHref = (value) => {
        const raw = String(value || '');
        if (!raw || raw.length > maxHref) return '';
        const href = new URL(raw, document.baseURI);
        href.username = '';
        href.password = '';
        href.search = '';
        href.hash = '';
        return href.href.length <= maxHref ? href.href : href.origin;
      };
      const facts = [];
      const elements = [];
      const encoder = new TextEncoder();
      let traversed = 0;
      let textBytes = 0;
      let hasSensitiveControls = false;
      let hasEnteredValues = false;
      const directText = (element) => {
        let text = '';
        for (let child = element.firstChild; child && text.length < maxText; child = child.nextSibling) {
          if (child.nodeType !== Node.TEXT_NODE) continue;
          text += ` ${String(child.nodeValue || '').slice(0, maxText - text.length)}`;
        }
        return text.replace(/\s+/g, ' ').trim().slice(0, maxText);
      };
      const add = (kind, element, extra = {}) => {
        if (facts.length >= maxFacts || !visible(element) || isSensitive(element)) return;
        let text = directText(element);
        while (text && textBytes + encoder.encode(text).byteLength > maxTextBytes) text = text.slice(0, Math.floor(text.length / 2));
        if (!text) return;
        textBytes += encoder.encode(text).byteLength;
        const actionable = ['a', 'button', 'input', 'textarea', 'select'].includes(String(element.tagName || '').toLowerCase())
          || element.getAttribute('role') === 'button';
        const ref = actionable ? `dom:${traversed}` : '';
        if (ref) element.setAttribute('data-ctm-browser-ref', ref);
        const fingerprint = ref ? [String(element.tagName || '').toLowerCase(), String(element.getAttribute('type') || ''),
          String(element.getAttribute('role') || ''), text, String(element.getAttribute('href') || '')].join('|') : '';
        if (ref) elements.push(element);
        facts.push({ kind, text, ...(ref ? { ref, _fingerprint: fingerprint } : {}), ...extra });
      };
      const root = document.body || document.documentElement;
      const walker = document.createTreeWalker(root, NodeFilter.SHOW_ELEMENT);
      let element = root;
      while (element && traversed < maxNodes && facts.length < maxFacts && textBytes < maxTextBytes) {
        traversed += 1;
        const tag = String(element.tagName || '').toLowerCase();
        const sensitive = isSensitive(element);
        if (sensitive) hasSensitiveControls = true;
        if (['input', 'textarea', 'select'].includes(tag) && String(element.value || '').length > 0) hasEnteredValues = true;
        if (!sensitive) {
          if (/^h[1-6]$/.test(tag)) add('heading', element, { level: Number(tag.slice(1)) });
          else if (['p', 'li', 'td', 'th', 'blockquote'].includes(tag)) add('text', element);
          else if (tag === 'a' && element.hasAttribute('href')) {
            const href = safeHref(element.getAttribute('href'));
            add('link', element, href ? { href } : {});
          } else if (tag === 'button' || element.getAttribute('role') === 'button') add('button', element);
          else if (['input', 'textarea'].includes(tag)) add('textbox', element);
          else if (tag === 'select') add('select', element);
        }
        element = walker.nextNode();
      }
      const inspectionIncomplete = Boolean(element);
      return { snapshot: { title: document.title.slice(0, 512), facts, hasSensitiveControls, hasEnteredValues,
        inspectionIncomplete }, elements };
    }, { maxFacts: MAX_FACTS, maxText: MAX_FACT_TEXT, maxNodes: MAX_TRAVERSED_NODES,
      maxTextBytes: S.MAX_FACT_TEXT_BYTES, maxHref: MAX_HREF_LENGTH });
    const documentGeneration = await this._documentGeneration(handle);
    if (documentGeneration !== documentGenerationBefore) {
      if (captureWithHandles) await capture.dispose().catch((error) => this._reportFailure('changed-capture-dispose', error));
      throw this._documentChanged(handle, documentGeneration);
    }
    let snapshot;
    const capturedHandles = [];
    if (captureWithHandles) {
      const captureProperties = await capture.getProperties();
      snapshot = await captureProperties.get('snapshot').jsonValue();
      const elementProperties = await captureProperties.get('elements').getProperties();
      for (const [index, value] of [...elementProperties.entries()].sort((a, b) => Number(a[0]) - Number(b[0]))) {
        if (!/^\d+$/.test(index)) continue;
        const element = value.asElement();
        if (element) capturedHandles.push(element);
      }
    } else snapshot = capture.snapshot;
    if (handle.domHandles) {
      await Promise.all([...handle.domHandles.values()].map((element) => element.dispose()
        .catch((error) => this._reportFailure('dom-handle-dispose', error))));
    }
    handle.domHandles = new Map();
    const actionableFacts = snapshot.facts.filter((fact) => fact.ref);
    if (captureWithHandles && capturedHandles.length !== actionableFacts.length) {
      await Promise.all(capturedHandles.map((element) => element.dispose().catch((error) => this._reportFailure('mismatch-dom-handle-dispose', error))));
      await capture.dispose().catch((error) => this._reportFailure('mismatch-capture-dispose', error));
      throw this._documentChanged(handle, documentGeneration);
    }
    for (let index = 0; index < capturedHandles.length; index += 1) {
      const fact = actionableFacts[index];
      const element = capturedHandles[index];
      const verified = await element.evaluate((node) => {
        let text = '';
        for (let child = node.firstChild; child && text.length < 500; child = child.nextSibling) {
          if (child.nodeType === Node.TEXT_NODE) text += ` ${String(child.nodeValue || '').slice(0, 500 - text.length)}`;
        }
        text = text.replace(/\s+/g, ' ').trim().slice(0, 500);
        return { connected: node.isConnected, ref: node.getAttribute('data-ctm-browser-ref'),
          fingerprint: [String(node.tagName || '').toLowerCase(), String(node.getAttribute('type') || ''),
            String(node.getAttribute('role') || ''), text, String(node.getAttribute('href') || '')].join('|') };
      });
      if (!verified.connected || verified.ref !== fact.ref || verified.fingerprint !== fact._fingerprint) {
        await Promise.all(capturedHandles.map((item) => item.dispose().catch((error) => this._reportFailure('invalid-dom-handle-dispose', error))));
        await capture.dispose().catch((error) => this._reportFailure('invalid-capture-dispose', error));
        throw this._documentChanged(handle, documentGeneration);
      }
      handle.domHandles.set(fact.ref, element);
    }
    if (captureWithHandles) await capture.dispose().catch((error) => this._reportFailure('capture-dispose', error));
    snapshot.facts = snapshot.facts.map(({ _fingerprint, ...fact }) => fact);
    const blockedOrigin = String(handle.blockedOrigin || '');
    handle.blockedOrigin = '';
    const result = { url: current.url, title: snapshot.title, facts: snapshot.facts, documentGeneration,
      ...(blockedOrigin ? { blockedOrigin } : {}) };
    if (screenshot) {
      if (snapshot.hasSensitiveControls || snapshot.hasEnteredValues || snapshot.inspectionIncomplete) {
        result.screenshot = {
          captured: false,
          reason: snapshot.hasSensitiveControls ? 'sensitive_controls_present'
            : (snapshot.hasEnteredValues ? 'entered_values_present' : 'inspection_incomplete'),
        };
      } else result.screenshot = { captured: false, reason: 'same_document_privacy_unprovable' };
    }
    return result;
  }

  async detectAuthentication(handle, { includePredicate = true } = {}) {
    this._assertLive(handle);
    const result = await handle.page.evaluate(() => {
      const visible = (element) => {
        const style = getComputedStyle(element); const rect = element.getBoundingClientRect();
        return style.display !== 'none' && style.visibility !== 'hidden' && rect.width > 0 && rect.height > 0;
      };
      const login = document.querySelector('input[type="password"], input[autocomplete="current-password"], form[id*="login" i], form[action*="login" i]');
      if (login && visible(login)) return { detector: 'login_form', role: 'form',
        boundaryKey: [login.tagName, login.id, login.getAttribute('name'), login.getAttribute('action')].map((v) => String(v || '').slice(0, 128)).join('|') };
      const captcha = document.querySelector('iframe[src*="captcha" i], [data-sitekey]');
      if (captcha && visible(captcha)) return { detector: 'captcha' };
      return null;
    });
    const current = S.normalizeBrowserUrl(handle.page.url());
    const generation = await this._documentGeneration(handle);
    const status = Number(handle.lastMainResponseStatus || 200);
    let evidence = result;
    if (!evidence && [401, 403].includes(status)) evidence = { detector: 'http_challenge', status };
    const title = String(await handle.page.title()).slice(0, 256);
    if (!evidence && /\b(sso|login|signin|auth)\b/i.test(new URL(current.url).pathname)
      && /\b(sso|log[ -]?in|sign[ -]?in|authenticate)\b/i.test(title)) {
      evidence = { detector: 'sso_redirect', origin: current.origin };
    }
    if (!evidence) return { detector: 'none', status, documentGeneration: generation };
    const boundaryKey = String(evidence.boundaryKey || '');
    delete evidence.boundaryKey;
    const targetFingerprint = crypto.createHash('sha256').update(JSON.stringify({
      detector: evidence.detector, role: evidence.role || '', origin: current.origin,
      boundary: boundaryKey,
    })).digest('hex');
    if (!includePredicate) return { ...evidence, targetFingerprint, status, documentGeneration: generation };
    const id = /atlassian/i.test(new URL(current.url).hostname) ? 'atlassian-authenticated' : 'docs-authenticated';
    return { ...evidence, status, documentGeneration: generation, completionPredicate: {
      id, version: 1, expectedOrigin: current.origin, targetFingerprint,
      beforeDocumentGeneration: generation, beforeStatus: status,
    } };
  }

  async evaluateAuthPredicate(handle, { predicate } = {}) {
    this._assertLive(handle);
    const current = S.normalizeBrowserUrl(handle.page.url());
    const registered = this.authPredicateRegistry[String(predicate?.id || '')];
    if (!registered || registered.sourceAuthority !== true
      || Number(predicate.version) !== registered.version || predicate.expectedOrigin !== current.origin) {
      throw S.browserError('BROWSER_AUTH_PREDICATE_INVALID', 'authentication completion predicate is not registered', 400);
    }
    if (!/^[a-f0-9]{64}$/.test(String(predicate.targetFingerprint || ''))
      || typeof predicate.beforeDocumentGeneration !== 'string' || !predicate.beforeDocumentGeneration
      || !Number.isSafeInteger(predicate.beforeStatus)) {
      throw S.browserError('BROWSER_AUTH_PREDICATE_INVALID', 'authentication completion predicate is incomplete', 400);
    }
    const boundary = await this.detectAuthentication(handle, { includePredicate: false });
    const documentGeneration = await this._documentGeneration(handle);
    const status = Number(handle.lastMainResponseStatus || 200);
    const targetAbsent = boundary.detector === 'none' || boundary.targetFingerprint !== predicate.targetFingerprint;
    const identityTransition = targetAbsent
      && (documentGeneration !== predicate.beforeDocumentGeneration || status !== predicate.beforeStatus)
      && status >= 200 && status < 400;
    const sourceAuthority = typeof registered.evaluateSourceAuthority === 'function'
        ? await registered.evaluateSourceAuthority(handle, { predicate: { ...predicate }, current: { ...current }, status })
        : await handle.page.evaluate(() => {
        const identity = Boolean(document.querySelector('[data-authenticated-user], [data-testid*="avatar" i], [data-testid*="profile" i], [aria-label*="account menu" i]')
          || document.querySelector('meta[name="ajs-remote-user"], meta[name="ctm-authenticated-user"]')?.getAttribute('content'));
        const protectedContent = Boolean(document.querySelector('[data-ctm-protected-content], [data-testid*="content" i], main article'));
        const session = /(?:^|;\s*)(?:cloud\.session\.token|atlassian\.xsrf\.token|tenant\.session)=/i.test(document.cookie)
          || sessionStorage.getItem('ctm-auth-callback-complete') === 'true';
        const hostile = /\b(error|not found|sign[ -]?in|log[ -]?in|marketing)\b/i.test(document.title)
          || Boolean(document.querySelector('[data-testid*="error" i], [role="alert"]'));
        return identity && protectedContent && session && !hostile;
        });
    const authenticated = boundary.detector === 'none' && identityTransition && sourceAuthority;
    return { authenticated, identityTransition,
      reason: boundary.detector !== 'none' ? 'login_wall_present'
        : (!identityTransition ? 'identity_not_changed'
          : (sourceAuthority ? 'authenticated_identity_transition' : 'source_authority_not_proven')),
      origin: current.origin, documentGeneration, status };
  }

  async action(handle, input = {}) {
    this._assertLive(handle);
    const before = await this._documentGeneration(handle);
    const ref = String(input.target?.ref || '');
    const element = handle.domHandles?.get(ref);
    if (!element) throw S.browserError('BROWSER_DOM_REF_STALE', 'browser DOM reference is stale', 409);
    const classification = await element.evaluate((node, targetRef) => {
      if (!node.isConnected || node.getAttribute('data-ctm-browser-ref') !== targetRef) return null;
      const sensitive = Boolean(node.matches('input[type="password"], [autocomplete="current-password"], [autocomplete="new-password"], [autocomplete="one-time-code"], [data-sensitive]')
        || node.closest('[data-sensitive]'));
      const label = String(node.textContent || node.getAttribute('aria-label') || '').replace(/\s+/g, ' ').trim().slice(0, 128);
      const type = String(node.getAttribute('type') || '').toLowerCase();
      const consequential = (node.tagName === 'BUTTON' && type !== 'button')
        || /\b(submit|publish|send|purchase|buy|delete|remove|permission|invite|approve)\b/i.test(label);
      return { sensitive, consequential };
    }, ref);
    if (!classification) throw S.browserError('BROWSER_DOM_REF_STALE', 'browser DOM reference is stale', 409);
    if (classification.sensitive) throw S.browserError('BROWSER_SENSITIVE_INPUT_FORBIDDEN', 'agent access to sensitive authentication controls is forbidden', 409);
    if (classification.consequential && input.consequentialApproved !== true) {
      throw S.browserError('BROWSER_ACTION_APPROVAL_REQUIRED', 'consequential browser action requires explicit approval', 409);
    }
    const currentNode = async () => element.evaluate((node, targetRef) => node.isConnected
      && node.getAttribute('data-ctm-browser-ref') === targetRef, ref);
    if (!await currentNode()) throw S.browserError('BROWSER_DOM_REF_STALE', 'browser DOM reference is stale', 409);
    if (input.operation === 'click') await element.click();
    else if (input.operation === 'type') {
      await element.focus();
      await handle.page.keyboard.type(String(input.text || ''), { delay: 0 });
    } else if (input.operation === 'select') await element.select(...input.values);
    else if (input.operation === 'scroll') await handle.page.evaluate((deltaY) => window.scrollBy(0, deltaY), input.deltaY);
    else if (input.operation === 'waitFor') await handle.page.waitForFunction((node, targetRef) => node.isConnected
      && node.getAttribute('data-ctm-browser-ref') === targetRef
      && getComputedStyle(node).visibility !== 'hidden' && getComputedStyle(node).display !== 'none',
    { timeout: input.timeoutMs }, element, ref);
    else if (input.operation === 'upload') {
      await element.uploadFile(...input.paths);
    } else if (input.operation === 'download') {
      const expectedHref = await element.evaluate((node) => node.href || '');
      const expected = S.normalizeBrowserUrl(expectedHref);
      if (!handle.allowedOrigins.has(expected.origin)) {
        throw S.browserError('BROWSER_ORIGIN_GRANT_REQUIRED', 'browser download origin is not authorized', 409, { origin: expected.origin });
      }
      const responsePromise = handle.page.waitForResponse((response) => response.url() === expected.url,
        { timeout: this.navigationTimeoutMs });
      await element.click();
      let response;
      try { response = await responsePromise; }
      catch { throw S.browserError('BROWSER_NAVIGATION_TIMEOUT', 'browser download timed out', 504); }
      const declared = Number(response.headers()['content-length']);
      if (Number.isFinite(declared) && declared > S.MAX_DOWNLOAD_BYTES) {
        throw S.browserError('BROWSER_DOWNLOAD_LIMIT', 'browser download exceeds the allowed size', 413);
      }
      const bytes = await response.buffer();
      if (bytes.length > S.MAX_DOWNLOAD_BYTES) throw S.browserError('BROWSER_DOWNLOAD_LIMIT', 'browser download exceeds the allowed size', 413);
      const after = await this._documentGeneration(handle);
      const current = S.normalizeBrowserUrl(handle.page.url());
      return { url: current.url, documentGeneration: after, result: { bytes: bytes.length,
        sha256: crypto.createHash('sha256').update(bytes).digest('hex'),
        mimeType: String(response.headers()['content-type'] || 'application/octet-stream').slice(0, 128) } };
    } else throw S.browserError('BROWSER_ACTION_INVALID', 'browser action is invalid', 400);
    const after = await this._documentGeneration(handle);
    const current = S.normalizeBrowserUrl(handle.page.url());
    return { url: current.url, documentGeneration: after, result: { ok: true, documentChanged: after !== before } };
  }

  async prepareExternal({ origin, attachmentToken, operationId } = {}) {
    if (this.externalAttachmentResolver?.operationIdentity !== 'opaque_idempotent'
      || !this.externalAttachmentResolver?.prepareOneTab || !this.externalAttachmentResolver?.attachPrepared
      || !this.externalAttachmentResolver?.reconcilePreparedExternal) {
      throw S.browserError('BROWSER_EXTERNAL_UNAVAILABLE', 'external browser attachment is unavailable', 503);
    }
    const normalized = S.normalizeBrowserUrl(`${String(origin || '').replace(/\/$/, '')}/`).origin;
    const token = String(attachmentToken || '').trim();
    const opaqueOperationId = String(operationId || '').trim();
    if (!token || token.length > 512) throw S.browserError('BROWSER_EXTERNAL_CONSENT_REQUIRED', 'explicit one-tab attachment is required', 409);
    if (!opaqueOperationId || opaqueOperationId.length > 512) throw S.browserError('BROWSER_IDEMPOTENCY_KEY_REQUIRED',
      'external browser operation identity is required', 400);
    const prepared = await this.externalAttachmentResolver.prepareOneTab({ origin: normalized, attachmentToken: token,
      operationId: opaqueOperationId });
    if (!prepared?.preparedHandle || prepared.origin !== normalized) {
      throw S.browserError('BROWSER_EXTERNAL_INVALID', 'external browser attachment origin could not be fenced', 502);
    }
    return { origin: normalized, attachmentToken: token, preparedHandle: String(prepared.preparedHandle).slice(0, 512),
      attachOperationId: opaqueOperationId };
  }

  async _secureExternalHandle(handle, origin) {
    if (!handle || typeof handle !== 'object' || !handle.page
      || typeof handle.page.setRequestInterception !== 'function'
      || typeof handle.page.on !== 'function' || typeof handle.page.mainFrame !== 'function') {
      throw S.browserError('BROWSER_EXTERNAL_INVALID', 'external browser attachment cannot enforce its origin fence', 502);
    }
    handle.allowedOrigins = new Set([origin]);
    try { await this._installRequestFence(handle); }
    catch (error) {
      if (error?.code === 'BROWSER_EXTERNAL_INVALID') throw error;
      throw S.browserError('BROWSER_EXTERNAL_INVALID', 'external browser attachment cannot enforce its origin fence', 502);
    }
  }

  async attachPreparedExternal({ origin, attachmentToken, preparedHandle, attachOperationId } = {}) {
    if (!this.externalAttachmentResolver?.attachPrepared) {
      throw S.browserError('BROWSER_EXTERNAL_UNAVAILABLE', 'external browser attachment is unavailable', 503);
    }
    const normalized = S.normalizeBrowserUrl(`${String(origin || '').replace(/\/$/, '')}/`).origin;
    const result = await this.externalAttachmentResolver.attachPrepared({ origin: normalized,
      attachmentToken, preparedHandle, operationId: attachOperationId });
    if (!result?.opaqueTabHandle || result.origin !== normalized || !result.handle) {
      throw S.browserError('BROWSER_EXTERNAL_INVALID', 'external browser attachment is invalid', 502);
    }
    await this._secureExternalHandle(result.handle, normalized);
    return { opaqueTabHandle: String(result.opaqueTabHandle).slice(0, 512), origin: normalized, handle: result.handle };
  }

  async attachExternal(input = {}) {
    return this.attachPreparedExternal(await this.prepareExternal(input));
  }

  async reconcilePreparedExternal({ origin, attachmentToken, preparedHandle, attachOperationId } = {}) {
    if (!this.externalAttachmentResolver?.reconcilePreparedExternal) {
      throw S.browserError('BROWSER_EXTERNAL_UNAVAILABLE', 'external browser reconciliation is unavailable', 503);
    }
    const normalized = S.normalizeBrowserUrl(`${String(origin || '').replace(/\/$/, '')}/`).origin;
    const result = await this.externalAttachmentResolver.reconcilePreparedExternal({ origin: normalized,
      attachmentToken, preparedHandle, operationId: attachOperationId });
    if (!['applied', 'not_applied', 'indeterminate'].includes(result?.status)) {
      throw S.browserError('BROWSER_EXTERNAL_INVALID', 'external browser reconciliation result is invalid', 502);
    }
    if (result.status !== 'applied') return { status: result.status };
    if (!result.opaqueTabHandle || result.origin !== normalized || !result.handle) {
      throw S.browserError('BROWSER_EXTERNAL_INVALID', 'external browser reconciliation result is invalid', 502);
    }
    await this._secureExternalHandle(result.handle, normalized);
    return { status: 'applied', origin: normalized, opaqueTabHandle: String(result.opaqueTabHandle).slice(0, 512),
      handle: result.handle };
  }

  async recoverExternal({ origin, attachmentToken, preparedHandle, opaqueTabHandle, attachOperationId } = {}) {
    if (this.externalAttachmentResolver?.reconcilePreparedExternal) {
      const reconciled = await this.reconcilePreparedExternal({ origin, attachmentToken, preparedHandle, attachOperationId });
      if (reconciled.status === 'applied' && reconciled.opaqueTabHandle === opaqueTabHandle) return reconciled.handle;
      throw S.browserError('BROWSER_EXTERNAL_UNAVAILABLE', 'external browser recovery is unavailable', 503);
    }
    const normalized = S.normalizeBrowserUrl(`${String(origin || '').replace(/\/$/, '')}/`).origin;
    const result = await this.externalAttachmentResolver.reattach({ origin: normalized, attachmentToken,
      preparedHandle, opaqueTabHandle });
    if (!result?.handle || result.origin !== normalized || result.opaqueTabHandle !== opaqueTabHandle) {
      throw S.browserError('BROWSER_EXTERNAL_INVALID', 'external browser recovery is invalid', 502);
    }
    await this._secureExternalHandle(result.handle, normalized);
    return result.handle;
  }

  async revokeExternal(target = {}) {
    if (this.externalAttachmentResolver?.operationIdentity !== 'opaque_idempotent'
      || !this.externalAttachmentResolver?.revoke) {
      throw S.browserError('BROWSER_EXTERNAL_UNAVAILABLE', 'external browser attachment is unavailable', 503);
    }
    await this.externalAttachmentResolver.revoke({ ...target, operationId: target.revokeOperationId });
  }

  async reconcileRevokeExternal(target = {}) {
    if (!this.externalAttachmentResolver?.reconcileRevokeExternal) {
      throw S.browserError('BROWSER_EXTERNAL_UNAVAILABLE', 'external browser revocation reconciliation is unavailable', 503);
    }
    const result = await this.externalAttachmentResolver.reconcileRevokeExternal({ ...target,
      operationId: target.revokeOperationId });
    if (!['applied', 'not_applied', 'indeterminate'].includes(result?.status)) {
      throw S.browserError('BROWSER_EXTERNAL_INVALID', 'external browser revocation reconciliation result is invalid', 502);
    }
    return { status: result.status };
  }

  async _documentGeneration(handle) {
    try {
      const session = await handle.page.createCDPSession();
      try {
        const tree = await session.send('Page.getFrameTree');
        const frame = tree?.frameTree?.frame || {};
        const generation = `${String(frame.id || '')}:${String(frame.loaderId || '')}`;
        if (!frame.id || !frame.loaderId) throw new Error('missing loader identity');
        return generation;
      } finally {
        await session.detach().catch((error) => {
          if (handle.browser?.connected) this._reportFailure('cdp-session-detach', error);
        });
      }
    } catch {
      throw S.browserError('BROWSER_DOCUMENT_GENERATION_UNAVAILABLE', 'managed browser document identity is unavailable', 503);
    }
  }

  _documentChanged(handle, documentGeneration) {
    const changed = S.browserError('BROWSER_DOCUMENT_CHANGED', 'page changed while browser facts were captured', 409);
    changed.documentGeneration = documentGeneration;
    try { changed.currentUrl = S.normalizeBrowserUrl(handle.page.url()).url; }
    catch (error) { changed.currentUrl = ''; }
    return changed;
  }

  async close(handle) {
    if (!handle?.browser) return;
    await this._closeBrowser(handle.browser, 'browser-close');
    handle.disconnected = true;
  }

  // browser.close() returns once Chromium's browser process exits, but its renderer/GPU helpers
  // can outlive it (puppeteer launches Chromium detached, so they share its process group), and
  // its crashpad handler daemonizes into a group of its own still holding the stdio Chromium
  // inherited. Either one keeps this process's end of that stdio open: orphaned helpers pile up
  // and a Node process that should exit never does. Reap the group, then drop our end.
  async _closeBrowser(browser, operation) {
    const child = typeof browser.process === 'function' ? browser.process() : null;
    await browser.close().catch((error) => this._reportFailure(operation, error));
    this._reapBrowserProcess(child, operation);
  }

  _reapBrowserProcess(child, operation) {
    if (!child || S.REAPED.has(child)) return;
    S.REAPED.add(child);
    if (Number.isSafeInteger(child.pid) && child.pid > 0) {
      // ESRCH: the group is already empty. EPERM: macOS refuses a group whose members are all zombies
      // (every member here is this user's Chromium, so it is never a foreign process).
      // The stop is the platform seam's tree kill -- POSIX group `-pid` then pid, win32 `taskkill /T /F`.
      killTree(child.pid, { signal: 'SIGKILL', platform: S._platform }).then(
        (result) => { if (!result.ok && result.code !== 'ESRCH' && result.code !== 'EPERM') this._reportFailure(`${operation}-group`, result.code); },
        () => { /* expected: the seam never rejects */ },
      );
    }
    for (const stream of child?.stdio || []) stream?.destroy?.();
  }

  _reportFailure(operation, error) {
    const kind = String(error?.code || error?.name || 'unknown').slice(0, 128);
    this.logger?.warn?.(`[browser-use-adapter] ${operation} failed (${kind})`);
  }
};

S.__module.exports = {
  BrowserUseAdapter: S.BrowserUseAdapter,
  MAX_BROWSER_OBSERVATION_FACTS: MAX_FACTS,
  MAX_BROWSER_FACT_TEXT: MAX_FACT_TEXT,
  MAX_CREDENTIALLESS_STATIC_REQUESTS,
  MAX_CREDENTIALLESS_STATIC_ORIGINS,
};