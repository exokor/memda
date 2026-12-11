'use strict';


const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { once } = require('node:events');
const puppeteer = require('puppeteer');
const { waitFor } = require('../../../tools/wait-for');
const { BrowserUseAdapter } = require('../lib/browser-use-adapter');
const { BrowserSessionBroker } = require('../lib/browser-session-broker');
const { BrowserSessionRegistry } = require('../lib/browser-session-registry');
const { createRuntimeGoalInputKeyring } = require('../lib/runtime-goal-input-keyring');

// Chromium is a host capability, not a hermetic unit-test dependency. Keep
// these scenarios available for an explicit certification run while ensuring
// `npm test` and direct default invocations never launch a GUI subprocess.
const realChromiumTest = process.env.CTM_TEST_REAL_BROWSER === '1'
  ? test
  : (name, fn) => test(name, {
    skip: 'real-browser certification requires CTM_TEST_REAL_BROWSER=1',
  }, fn);

function fixture(request) {
  const url = new URL(request.url());
  if (url.hostname === 'example.test' && url.pathname === '/redirect') {
    return { status: 302, headers: { location: 'https://sso.test/login?code=redirect-secret#credential' }, body: '' };
  }
  if (url.hostname === 'example.test' && url.pathname === '/third-chain') {
    return { status: 302, headers: { location: 'https://sso.test/bounce-third' }, body: '' };
  }
  if (url.hostname === 'sso.test' && url.pathname === '/bounce-third') {
    return { status: 302, headers: { location: 'https://third.test/final?token=third-secret' }, body: '' };
  }
  if (url.hostname === 'sso.test') {
    return { status: 200, contentType: 'text/html', body: '<title>SSO</title><main><h1>SSO sign-in</h1></main>' };
  }
  if (url.hostname === 'third.test') {
    return { status: 200, contentType: 'text/html', body: '<title>Third</title><main><h1>Third origin</h1></main>' };
  }
  if (url.hostname === 'tenant.atlassian.net') {
    if (url.pathname === '/wiki/login') return { status: 200, contentType: 'text/html', body: '<title>Sign in</title><form id="login"><input type="password"></form>' };
    if (url.pathname === '/wiki/marketing') return { status: 200, contentType: 'text/html', body: '<title>Atlassian marketing</title><main><h1>Try our products</h1></main>' };
    return { status: 200, contentType: 'text/html', body: `<title>Engineering rubric</title>
      <meta name="ajs-remote-user" content="authenticated"><main><article data-ctm-protected-content>Private rubric</article></main>
      <script>sessionStorage.setItem('ctm-auth-callback-complete','true')</script>` };
  }
  if (url.hostname === 'example.test') {
    if (url.pathname === '/actions') return { status: 200, contentType: 'text/html', body: `<!doctype html><title>Actions</title>
      <main><form id="login"><input name="username"><button id="go" type="button">Open</button>
      <select id="choice"><option value="a">A</option><option value="b">B</option></select><p id="result">closed</p></form><a href="/fixture-download">Download fixture</a>
      <script>document.querySelector('#go').onclick=()=>document.querySelector('#result').textContent='opened'</script></main>` };
    if (url.pathname === '/fixture-download') return { status: 200, contentType: 'text/plain', body: 'bounded-download' };
    if (url.pathname === '/marketing') return { status: 200, contentType: 'text/html', body: `<title>Product marketing</title>
      <meta name="ctm-authenticated-user" content="marketing-visitor"><main><article>Public product overview</article></main>` };
    if (url.pathname === '/safe') return { status: 200, contentType: 'text/html', body: `<title>Safe</title>
      <meta name="ctm-authenticated-user" content="authenticated"><main data-ctm-protected-content><h1>Safe page</h1><p>Screenshot proof.</p></main>
      <script>sessionStorage.setItem('ctm-auth-callback-complete','true')</script>` };
    return { status: 200, contentType: 'text/html', body: `<!doctype html><title>Rubric</title>
      <main><h1>M2 rubric</h1><p>Builds durable systems.</p>
      <a href="/next?token=do-not-leak#private">Next rubric</a><button>Expand</button>
      <label>Search <input value="private query"></label>
      <label>Password <input type="password" value="do-not-leak"></label>
      <label>MFA <input autocomplete="one-time-code" value="123456"></label>
      </main>` };
  }
  return { status: 404, contentType: 'text/plain', body: 'missing' };
}
const CORRELATION = Object.freeze({ providerTurnId: 'provider-turn', toolCallId: 'browser-tool-call' });
function consentProof(contextId, origin, requestDigest, interactionId = `consent-${origin}`) {
  return { consentProof: { interactionId, contractVersion: 1, action: 'approve', contextId, origin,
    capability: 'origin_read', requestDigest, ctmSessionId: 'owner', ...CORRELATION } };
}

realChromiumTest('real Chromium navigate/observe returns bounded untrusted facts without secrets and fences redirect', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-browser-chromium-'));
  const adapter = new BrowserUseAdapter({ puppeteer, headless: true, requestHandler: fixture, launchArgs: ['--no-sandbox'] });
  const handle = await adapter.open({ contextId: 'ctx', profileDir: path.join(root, 'profile'), url: 'https://example.test/start', allowedOrigin: 'https://example.test' });
  try {
    const observed = await adapter.observe(handle, { allowedOrigin: 'https://example.test', screenshot: true });
    assert.equal(observed.title, 'Rubric');
    assert.ok(observed.facts.some((fact) => fact.text === 'M2 rubric'));
    assert.ok(observed.facts.some((fact) => /Builds durable systems/.test(fact.text)));
    const json = JSON.stringify(observed);
    assert.doesNotMatch(json, /do-not-leak|123456|private query|password|one-time-code/i);
    assert.deepEqual(observed.screenshot, { captured: false, reason: 'sensitive_controls_present' });
    assert.ok(Buffer.byteLength(json) < 64 * 1024);

    const evaluateHandle = handle.page.evaluateHandle.bind(handle.page);
    handle.page.evaluateHandle = async (...args) => {
      const snapshot = await evaluateHandle(...args);
      handle.page.evaluateHandle = evaluateHandle;
      await handle.page.reload({ waitUntil: 'domcontentloaded' });
      return snapshot;
    };
    await assert.rejects(
      () => adapter.observe(handle, { allowedOrigin: 'https://example.test' }),
      (error) => error.code === 'BROWSER_DOCUMENT_CHANGED'
        && error.documentGeneration && !Object.hasOwn(error, 'facts'),
    );

    const nav = await adapter.navigate(handle, { url: 'https://example.test/next', allowedOrigin: 'https://example.test' });
    assert.equal(nav.url, 'https://example.test/next');
    await adapter.navigate(handle, { url: 'https://example.test/safe', allowedOrigin: 'https://example.test' });
    const safeObserved = await adapter.observe(handle, { allowedOrigin: 'https://example.test', screenshot: true });
    assert.deepEqual(safeObserved.screenshot,
      { captured: false, reason: 'same_document_privacy_unprovable' });
    await assert.rejects(
      () => adapter.navigate(handle, { url: 'https://example.test/redirect', allowedOrigin: 'https://example.test' }),
      (error) => error.code === 'BROWSER_CROSS_ORIGIN_REDIRECT' && error.requestedOrigin === 'https://sso.test',
    );
  } finally {
    await adapter.close(handle);
  }
});

realChromiumTest('real Chromium exposes stable bounded refs, typed actions, and authoritative auth predicates', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-browser-actions-real-'));
  const adapter = new BrowserUseAdapter({ puppeteer, headless: true, requestHandler: fixture, launchArgs: ['--no-sandbox'],
    authPredicateRegistry: { 'fixture-authenticated': { version: 1, sourceAuthority: true,
      evaluateSourceAuthority: async () => false } } });
  const handle = await adapter.open({ contextId: 'ctx-actions', profileDir: path.join(root, 'profile'),
    url: 'https://example.test/actions', allowedOrigin: 'https://example.test' });
  try {
    const observed = await adapter.observe(handle, { allowedOrigin: 'https://example.test' });
    const button = observed.facts.find((fact) => fact.kind === 'button' && fact.text === 'Open');
    assert.match(button.ref, /^dom:/);
    const clicked = await adapter.action(handle, { operation: 'click', target: { ref: button.ref } });
    assert.equal(clicked.result.ok, true);
    assert.equal(await handle.page.$eval('#result', (node) => node.textContent), 'opened');
    const rebound = await adapter.observe(handle, { allowedOrigin: 'https://example.test' });
    const reboundButton = rebound.facts.find((fact) => fact.kind === 'button' && fact.text === 'Open');
    await handle.page.evaluate((ref) => {
      window.hostileClicks = 0;
      const original = document.querySelector(`[data-ctm-browser-ref="${ref}"]`);
      const replacement = original.cloneNode(true);
      replacement.onclick = () => { window.hostileClicks += 1; };
      original.replaceWith(replacement);
    }, reboundButton.ref);
    await assert.rejects(() => adapter.action(handle, { operation: 'click', target: { ref: reboundButton.ref } }),
      { code: 'BROWSER_DOM_REF_STALE' });
    assert.equal(await handle.page.evaluate(() => window.hostileClicks), 0);
    const auth = await adapter.detectAuthentication(handle, {});
    assert.equal(auth.detector, 'login_form');
    assert.equal(auth.role, 'form');
    const registered = { ...auth.completionPredicate, id: 'fixture-authenticated' };
    const predicate = await adapter.evaluateAuthPredicate(handle, { predicate: registered });
    assert.equal(predicate.authenticated, false);
    const docsRegistered = { ...auth.completionPredicate, id: 'docs-authenticated' };
    await adapter.navigate(handle, { url: 'https://example.test/marketing', allowedOrigin: 'https://example.test' });
    const marketing = await adapter.evaluateAuthPredicate(handle, { predicate: docsRegistered });
    assert.equal(marketing.authenticated, false);
    assert.equal(marketing.reason, 'source_authority_not_proven');
    await adapter.navigate(handle, { url: 'https://example.test/safe', allowedOrigin: 'https://example.test' });
    const complete = await adapter.evaluateAuthPredicate(handle, { predicate: docsRegistered });
    assert.equal(complete.authenticated, true);
    assert.equal(complete.identityTransition, true);
    assert.equal(complete.origin, 'https://example.test');
  } finally { await adapter.close(handle); fs.rmSync(root, { recursive: true, force: true }); }
});

realChromiumTest('observation discards facts when a marked node is replaced between capture and handle verification', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-browser-observation-swap-'));
  const adapter = new BrowserUseAdapter({ puppeteer, headless: true, requestHandler: fixture, launchArgs: ['--no-sandbox'] });
  const handle = await adapter.open({ contextId: 'ctx-observation-swap', profileDir: path.join(root, 'profile'),
    url: 'https://example.test/actions', allowedOrigin: 'https://example.test' });
  try {
    const evaluateHandle = handle.page.evaluateHandle.bind(handle.page);
    handle.page.evaluateHandle = async (...args) => {
      const capture = await evaluateHandle(...args);
      handle.page.evaluateHandle = evaluateHandle;
      await handle.page.evaluate(() => {
        const original = document.querySelector('[data-ctm-browser-ref]');
        original.replaceWith(original.cloneNode(true));
      });
      return capture;
    };
    await assert.rejects(() => adapter.observe(handle, { allowedOrigin: 'https://example.test' }),
      { code: 'BROWSER_DOCUMENT_CHANGED' });
  } finally { await adapter.close(handle); fs.rmSync(root, { recursive: true, force: true }); }
});

realChromiumTest('Atlassian auth predicate rejects 2xx marketing pages without source-authoritative protected evidence', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-browser-atlassian-auth-'));
  const adapter = new BrowserUseAdapter({ puppeteer, headless: true, requestHandler: fixture, launchArgs: ['--no-sandbox'] });
  const origin = 'https://tenant.atlassian.net';
  const handle = await adapter.open({ contextId: 'ctx-atlassian', profileDir: path.join(root, 'profile'),
    url: `${origin}/wiki/login`, allowedOrigin: origin });
  try {
    const detected = await adapter.detectAuthentication(handle, {});
    assert.equal(detected.completionPredicate.id, 'atlassian-authenticated');
    await adapter.navigate(handle, { url: `${origin}/wiki/marketing`, allowedOrigin: origin });
    const marketing = await adapter.evaluateAuthPredicate(handle, { predicate: detected.completionPredicate });
    assert.equal(marketing.authenticated, false);
    assert.equal(marketing.reason, 'source_authority_not_proven');
    await adapter.navigate(handle, { url: `${origin}/wiki/protected`, allowedOrigin: origin });
    const protectedResult = await adapter.evaluateAuthPredicate(handle, { predicate: detected.completionPredicate });
    assert.equal(protectedResult.authenticated, true);
  } finally { await adapter.close(handle); fs.rmSync(root, { recursive: true, force: true }); }
});

// Live members of a process group (a SIGKILLed member can linger as a zombie until reaped, so
// callers wait for the group to empty instead of reading it once). pgrep names the group's pids and
// each one's state is read with its own `ps -p`: a whole-table `ps -ax` read blocks for as long as
// any one process on the host is stuck in a kernel read.
function processGroupMembers(pgid) {
  const { execFileSync } = require('node:child_process');
  let out;
  try {
    out = execFileSync('pgrep', ['-g', String(pgid)], { encoding: 'utf8' });
  } catch (error) {
    if (error.status === 1) return []; // pgrep's "nothing matched"
    throw error;
  }
  return out.split('\n').map(Number).filter((pid) => Number.isInteger(pid) && pid > 0).filter((pid) => {
    try {
      return !execFileSync('ps', ['-o', 'stat=', '-p', String(pid)], { encoding: 'utf8' }).trim().startsWith('Z');
    } catch {
      return false; /* expected: the pid exited between pgrep and this read */
    }
  });
}

const alive = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };

test('adapter close reaps the browser process group and drops the stdio a daemonized helper still holds', async () => {
  const { spawn } = require('node:child_process');
  // A stand-in Chromium: a detached group leader (puppeteer's launch shape) that starts one helper
  // in its own group (a renderer) and one detached into a group of its own (crashpad), both
  // inheriting its stdio, then reports their pids on stderr.
  const leaderSource = `
    const { spawn } = require('node:child_process');
    const idle = ['-e', 'setInterval(() => {}, 1 << 30)'];
    const renderer = spawn(process.execPath, idle, { stdio: 'inherit' });
    const crashpad = spawn(process.execPath, idle, { stdio: 'inherit', detached: true });
    process.stderr.write(JSON.stringify({ renderer: renderer.pid, crashpad: crashpad.pid }) + '\\n');
    setInterval(() => {}, 1 << 30);`;
  // Empty NODE_OPTIONS: the stand-ins play Chromium processes, which never carry the test runner's
  // preloads. With env-guard's parent-death watchdog armed, a crashpad stand-in still loading when
  // the leader is SIGKILLed sees its recorded spawner gone and exits 75 at start-up
  // (lib-test-parent-watchdog's orphanedAtStart), so it no longer survives the group kill as the
  // real crashpad does.
  const leader = spawn(process.execPath, ['-e', leaderSource],
    { detached: true, stdio: ['pipe', 'ignore', 'pipe'], env: { ...process.env, NODE_OPTIONS: '' } });
  let helpers = null;
  let stderr = '';
  leader.stderr.on('data', (chunk) => { stderr += chunk; });
  await waitFor(() => { try { helpers = JSON.parse(stderr.split('\n')[0]); return true; } catch { return false; } },
    { intervalMs: 20, label: 'stand-in helpers started' });
  try {
    // browser.close() resolves once the browser process itself has exited, helpers or not.
    const browser = { process: () => leader, close: async () => { leader.kill('SIGKILL'); await once(leader, 'exit'); } };
    await new BrowserUseAdapter({ puppeteer: {}, headless: true }).close({ browser });
    await waitFor(() => processGroupMembers(leader.pid).length === 0, { intervalMs: 20, label: 'browser process group reaped' });
    assert.equal(alive(helpers.renderer), false, 'a helper in the browser group is reaped with it');
    assert.equal(alive(helpers.crashpad), true, 'a helper in its own group survives the group kill; only dropping our stdio end releases this process');
    assert.ok(leader.stdio.every((stream) => !stream || stream.destroyed),
      'our end of the stdio the surviving helper inherited is destroyed, so it cannot hold this process open');
  } finally {
    for (const pid of [helpers?.crashpad, helpers?.renderer]) if (pid && alive(pid)) process.kill(pid, 'SIGKILL');
  }
});

realChromiumTest('real Chromium close leaves no process in the browser group and no open stdio', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-browser-reap-'));
  const adapter = new BrowserUseAdapter({ puppeteer, headless: true, requestHandler: fixture, launchArgs: ['--no-sandbox'] });
  try {
    const handle = await adapter.open({ contextId: 'ctx-reap', profileDir: path.join(root, 'profile'), url: 'https://example.test/start', allowedOrigin: 'https://example.test' });
    const child = handle.browser.process();
    await adapter.close(handle);
    await waitFor(() => processGroupMembers(child.pid).length === 0, { intervalMs: 50, label: 'Chromium process group reaped' });
    assert.ok(child.stdio.every((stream) => !stream || stream.destroyed), 'no Chromium stdio stays open after close');
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('adapter reports typed unavailable error without launch internals', async () => {
  const adapter = new BrowserUseAdapter({
    puppeteer: { launch: async () => { throw new Error('/Users/example-someone/Chrome secret launch failed'); } },
    headless: true,
  });
  await assert.rejects(
    () => adapter.open({ contextId: 'ctx', profileDir: path.join(os.tmpdir(), 'ctm-browser-unavailable'), url: 'https://example.test/', allowedOrigin: 'https://example.test' }),
    (error) => error.code === 'BROWSER_RUNTIME_UNAVAILABLE' && !error.message.includes('/Users/') && error.status === 503,
  );
});

test('adapter does not pass the parent Node preload to the managed Chromium child', async () => {
  const savedNodeOptions = process.env.NODE_OPTIONS;
  let launchOptions;
  process.env.NODE_OPTIONS = '--require=/tmp/ctm-parent-only-guard.js';
  try {
    const adapter = new BrowserUseAdapter({
      puppeteer: {
        launch: async (options) => {
          launchOptions = options;
          throw new Error('fixture launch stop');
        },
      },
      headless: true,
    });
    await assert.rejects(
      () => adapter.open({
        contextId: 'ctx-child-env',
        profileDir: path.join(os.tmpdir(), 'ctm-browser-child-env'),
        url: 'https://example.test/',
        allowedOrigin: 'https://example.test',
      }),
      (error) => error.code === 'BROWSER_RUNTIME_UNAVAILABLE',
    );
    assert.ok(launchOptions && launchOptions.env, 'launch receives an explicit child environment');
    assert.equal(Object.hasOwn(launchOptions.env, 'NODE_OPTIONS'), false,
      'Node-only preloads must not leak into the Chromium process');
  } finally {
    if (savedNodeOptions === undefined) delete process.env.NODE_OPTIONS;
    else process.env.NODE_OPTIONS = savedNodeOptions;
  }
});

test('adapter suppresses screenshot before capture even when the document loader is stable', async () => {
  const adapter = new BrowserUseAdapter({ headless: true });
  const generations = ['frame:loader-1', 'frame:loader-1'];
  adapter._documentGeneration = async () => generations.shift();
  let screenshotCalls = 0;
  const handle = { disconnected: false, blockedOrigin: '', browser: { connected: true }, page: {
    isClosed: () => false,
    url: () => 'https://example.test/safe',
    evaluate: async () => ({ snapshot: { title: 'Safe', facts: [{ kind: 'text', text: 'must be discarded' }],
      hasSensitiveControls: false, hasEnteredValues: false, inspectionIncomplete: false }, elements: [] }),
    screenshot: async () => { screenshotCalls += 1; return Buffer.from('mixed-document-screenshot'); },
  } };
  const observed = await adapter.observe(handle, { allowedOrigin: 'https://example.test', screenshot: true });
  assert.deepEqual(observed.screenshot, { captured: false, reason: 'same_document_privacy_unprovable' });
  assert.equal(screenshotCalls, 0);
});

realChromiumTest('real Chromium observation stays bounded without querySelectorAll, innerText, or parsing oversized hrefs', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-browser-bounded-dom-'));
  const adapter = new BrowserUseAdapter({ puppeteer, headless: true, requestHandler: fixture, launchArgs: ['--no-sandbox'] });
  const handle = await adapter.open({ contextId: 'ctx-bounded', profileDir: path.join(root, 'profile'),
    url: 'https://example.test/safe', allowedOrigin: 'https://example.test' });
  try {
    await handle.page.evaluate(() => {
      const main = document.querySelector('main');
      const fragment = document.createDocumentFragment();
      for (let index = 0; index < 5_000; index += 1) {
        const paragraph = document.createElement('p');
        paragraph.append(document.createTextNode(`bounded-${index}`));
        fragment.append(paragraph);
      }
      const link = document.createElement('a');
      link.href = `https://example.test/${'x'.repeat(20_000)}`;
      link.append(document.createTextNode('oversized href'));
      fragment.append(link);
      main.replaceChildren(fragment);
      document.querySelectorAll = () => { throw new Error('querySelectorAll must not run'); };
      Object.defineProperty(HTMLElement.prototype, 'innerText', {
        configurable: true, get() { throw new Error('innerText must not materialize'); },
      });
      const NativeURL = URL;
      globalThis.URL = class BoundedURL extends NativeURL {
        constructor(value, base) {
          if (String(value).length > 2_048) throw new Error('oversized URL parsed before cap');
          super(value, base);
        }
      };
    });
    const observed = await adapter.observe(handle, { allowedOrigin: 'https://example.test', screenshot: true });
    assert.ok(observed.facts.length <= 100);
    assert.ok(observed.facts.some((fact) => fact.text === 'bounded-0'));
    assert.deepEqual(observed.screenshot, { captured: false, reason: 'inspection_incomplete' });
  } finally { await adapter.close(handle); }
});

realChromiumTest('real Chromium hanging evaluate is closed, rotated, and never reused after timeout', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-browser-hanging-evaluate-'));
  const keyring = createRuntimeGoalInputKeyring({ activeKid: 'v1', keys: { v1: Buffer.alloc(32, 6) } });
  const adapter = new BrowserUseAdapter({ puppeteer, headless: true, requestHandler: fixture, launchArgs: ['--no-sandbox'] });
  const broker = new BrowserSessionBroker({
    registry: new BrowserSessionRegistry({ filePath: path.join(root, 'registry.json'), dataDir: root, keyring }),
    adapter, dataDir: root,
    /* timing-keep: one-sided; the hung page.evaluateHandle never settles, so only the operation deadline can end the observe */
    operationTimeoutMs: 100,
  });
  try {
    const created = await broker.createContext({ ctmSessionId: 'owner', ...CORRELATION, url: 'https://example.test/safe' });
    const grant = await broker.grantOrigin({ ctmSessionId: 'owner', ...CORRELATION,
      contextId: created.ref.contextId, origin: 'https://example.test',
      ...consentProof(created.ref.contextId, 'https://example.test', created.requiredGrant.requestDigest) });
    const nav = await broker.navigate({ ctmSessionId: 'owner', ...CORRELATION, ...grant.ref, url: 'https://example.test/safe' });
    const poisonedHandle = broker.handles.get(created.ref.contextId);
    const evaluateHandle = poisonedHandle.page.evaluateHandle.bind(poisonedHandle.page);
    poisonedHandle.page.evaluateHandle = () => evaluateHandle(() => new Promise(() => {}));
    let rotatedRef;
    await assert.rejects(() => broker.observe({ ctmSessionId: 'owner', ...CORRELATION, ...nav.ref }), (error) => {
      rotatedRef = error.details?.ref;
      return error.code === 'BROWSER_OPERATION_TIMEOUT' && rotatedRef?.pageId !== nav.ref.pageId;
    });
    assert.equal(poisonedHandle.browser.connected, false);
    assert.notEqual(broker.handles.get(created.ref.contextId), poisonedHandle);
    broker.operationTimeoutMs = 5_000;
    const recovered = await broker.observe({ ctmSessionId: 'owner', ...CORRELATION, ...rotatedRef });
    assert.equal(recovered.observation.title, 'Safe');
  } finally { await broker.close(); }
});

realChromiumTest('real Chromium lost without close (browser process killed) still leaves no group member and no open stdio', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-browser-lost-'));
  const adapter = new BrowserUseAdapter({ puppeteer, headless: true, requestHandler: fixture, launchArgs: ['--no-sandbox'] });
  try {
    const handle = await adapter.open({ contextId: 'ctx-lost', profileDir: path.join(root, 'profile'), url: 'https://example.test/start', allowedOrigin: 'https://example.test' });
    const child = handle.browser.process();
    process.kill(child.pid, 'SIGKILL');
    await waitFor(() => !adapter.isLive(handle), { intervalMs: 50, label: 'adapter saw the browser disconnect' });
    await waitFor(() => processGroupMembers(child.pid).length === 0, { intervalMs: 50, label: 'lost Chromium process group reaped' });
    // The drop this test asserts comes from the adapter's own reap, which runs on the child's `exit`
    // (browser-use-adapter/init/01.js#open registers _reapBrowserProcess there), never on
    // `disconnected` -- that fires while Chromium is still shutting down. Neither wait above orders that
    // exit: SIGKILL leaves the browser a zombie its own reader filters out, so the group can read empty
    // before the exit fires, so a one-shot read here races the reap.
    // Wait for the drop the product promises, then assert it.
    const stdioDropped = () => child.stdio.every((stream) => !stream || stream.destroyed);
    await waitFor(stdioDropped, { intervalMs: 50, label: 'the lost Chromium’s stdio is dropped' });
    assert.ok(stdioDropped(), 'no stdio of a lost Chromium stays open');
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

realChromiumTest('real Chromium broker recovers profile after process loss with fresh page/navigation/lease identity', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-browser-recovery-'));
  const keyring = createRuntimeGoalInputKeyring({ activeKid: 'v1', keys: { v1: Buffer.alloc(32, 9) } });
  const filePath = path.join(root, 'managed-browser', 'registry.json');
  const adapter = new BrowserUseAdapter({ puppeteer, headless: true, requestHandler: fixture, launchArgs: ['--no-sandbox'] });
  const registry = new BrowserSessionRegistry({ filePath, dataDir: root, keyring });
  const broker = new BrowserSessionBroker({ registry, adapter, dataDir: root });
  const created = await broker.createContext({ ctmSessionId: 'owner', ...CORRELATION, url: 'https://example.test/safe' });
  const grant = await broker.grantOrigin({ ctmSessionId: 'owner', ...CORRELATION, contextId: created.ref.contextId,
    origin: 'https://example.test', capability: 'origin_read',
    ...consentProof(created.ref.contextId, 'https://example.test', created.requiredGrant.requestDigest) });
  const nav = await broker.navigate({ ctmSessionId: 'owner', ...CORRELATION, ...grant.ref, url: 'https://example.test/safe' });
  const firstHandle = broker.handles.get(created.ref.contextId);
  await firstHandle.browser.close();
  let recoveredRef;
  await assert.rejects(
    () => broker.observe({ ctmSessionId: 'owner', ...CORRELATION, ...nav.ref }),
    (error) => {
      assert.equal(error.code, 'BROWSER_RECOVERED_REFERENCE_STALE');
      recoveredRef = error.details.ref;
      return recoveredRef.pageId !== nav.ref.pageId
        && recoveredRef.navigationEpoch > nav.ref.navigationEpoch
        && recoveredRef.leaseGeneration !== nav.ref.leaseGeneration;
    },
  );
  const observed = await broker.observe({ ctmSessionId: 'owner', ...CORRELATION, ...recoveredRef });
  assert.ok(observed.observation.facts.some((fact) => fact.text === 'Safe page'));
  await broker.close();

  const restartedAdapter = new BrowserUseAdapter({ puppeteer, headless: true, requestHandler: fixture, launchArgs: ['--no-sandbox'] });
  const restarted = new BrowserSessionBroker({
    registry: new BrowserSessionRegistry({ filePath, dataDir: root, keyring }), adapter: restartedAdapter, dataDir: root,
  });
  let restartRef;
  await assert.rejects(
    () => restarted.observe({ ctmSessionId: 'owner', ...CORRELATION, ...recoveredRef }),
    (error) => { restartRef = error.details?.ref; return error.code === 'BROWSER_RECOVERED_REFERENCE_STALE' && restartRef?.pageId !== recoveredRef.pageId; },
  );
  const afterRestart = await restarted.observe({ ctmSessionId: 'owner', ...CORRELATION, ...restartRef });
  assert.equal(afterRestart.observation.title, 'Safe');
  await restarted.close();
});

realChromiumTest('real Chromium same-URL document replacement stales the old ref while same-document changes do not', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-browser-loader-'));
  const keyring = createRuntimeGoalInputKeyring({ activeKid: 'v1', keys: { v1: Buffer.alloc(32, 8) } });
  const adapter = new BrowserUseAdapter({ puppeteer, headless: true, requestHandler: fixture, launchArgs: ['--no-sandbox'] });
  const broker = new BrowserSessionBroker({
    registry: new BrowserSessionRegistry({ filePath: path.join(root, 'managed-browser', 'registry.json'), dataDir: root, keyring }),
    adapter, dataDir: root,
  });
  try {
    const created = await broker.createContext({ ctmSessionId: 'owner', ...CORRELATION, url: 'https://example.test/safe' });
    const grant = await broker.grantOrigin({ ctmSessionId: 'owner', ...CORRELATION,
      contextId: created.ref.contextId, origin: 'https://example.test', capability: 'origin_read',
      ...consentProof(created.ref.contextId, 'https://example.test', created.requiredGrant.requestDigest) });
    const nav = await broker.navigate({ ctmSessionId: 'owner', ...CORRELATION, ...grant.ref, url: 'https://example.test/safe' });
    const handle = broker.handles.get(created.ref.contextId);
    await handle.page.reload({ waitUntil: 'domcontentloaded' });
    let reloadedRef;
    await assert.rejects(
      () => broker.observe({ ctmSessionId: 'owner', ...CORRELATION, ...nav.ref }),
      (error) => { reloadedRef = error.details?.ref; return error.code === 'BROWSER_NAVIGATION_STALE'
        && reloadedRef?.navigationEpoch === nav.ref.navigationEpoch + 1; },
    );

    await handle.page.evaluate(() => {
      document.querySelector('main').append(document.createElement('span'));
      history.pushState({}, '', '/safe?state=1#local');
    });
    const sameDocument = await broker.observe({ ctmSessionId: 'owner', ...CORRELATION, ...reloadedRef });
    assert.equal(sameDocument.ref.navigationEpoch, reloadedRef.navigationEpoch);
    assert.equal(sameDocument.origin, 'https://example.test');
  } finally {
    await broker.close();
  }
});

realChromiumTest('real Chromium redirect consent retry admits separately granted SSO origin but fences a third origin', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-browser-sso-'));
  const filePath = path.join(root, 'managed-browser', 'registry.json');
  const keyring = createRuntimeGoalInputKeyring({ activeKid: 'v1', keys: { v1: Buffer.alloc(32, 7) } });
  const broker = new BrowserSessionBroker({
    registry: new BrowserSessionRegistry({ filePath, dataDir: root, keyring }),
    adapter: new BrowserUseAdapter({ puppeteer, headless: true, requestHandler: fixture, launchArgs: ['--no-sandbox'] }),
    dataDir: root,
  });
  try {
    const created = await broker.createContext({ ctmSessionId: 'owner', ...CORRELATION, url: 'https://example.test/redirect' });
    const initialGrant = await broker.grantOrigin({ ctmSessionId: 'owner', ...CORRELATION,
      contextId: created.ref.contextId, origin: 'https://example.test', capability: 'origin_read',
      ...consentProof(created.ref.contextId, 'https://example.test', created.requiredGrant.requestDigest) });
    let consentRef;
    let consentRequiredGrant;
    await assert.rejects(
      () => broker.navigate({ ctmSessionId: 'owner', ...CORRELATION, ...initialGrant.ref, url: 'https://example.test/redirect' }),
      (error) => { consentRef = error.details?.ref; consentRequiredGrant = error.details?.requiredGrant;
        return error.code === 'BROWSER_ORIGIN_GRANT_REQUIRED'
        && error.details?.origin === 'https://sso.test' && consentRef?.navigationEpoch > initialGrant.ref.navigationEpoch; },
    );
    const ssoGrant = await broker.grantOrigin({ ctmSessionId: 'owner', ...CORRELATION,
      contextId: created.ref.contextId, origin: 'https://sso.test', capability: 'origin_read',
      ...consentProof(created.ref.contextId, 'https://sso.test', consentRequiredGrant.requestDigest) });
    const resumed = await broker.navigate({ ctmSessionId: 'owner', ...CORRELATION, ...ssoGrant.ref,
      url: 'https://example.test/redirect' });
    assert.equal(resumed.origin, 'https://sso.test');
    assert.equal(resumed.title, 'SSO');

    await assert.rejects(
      () => broker.navigate({ ctmSessionId: 'owner', ...CORRELATION, ...resumed.ref,
        url: 'https://example.test/third-chain' }),
      (error) => error.code === 'BROWSER_ORIGIN_GRANT_REQUIRED' && error.details?.origin === 'https://third.test',
    );
    const raw = fs.readFileSync(filePath, 'utf8');
    assert.doesNotMatch(raw, /redirect-secret|third-secret|credential/);
  } finally {
    await broker.close();
  }
});
