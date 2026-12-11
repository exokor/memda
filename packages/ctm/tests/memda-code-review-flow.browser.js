#!/usr/bin/env node
'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
const puppeteer = require('puppeteer');

const CONFIG = {
  baseUrl: process.env.CTM_BROWSER_BASE || 'http://127.0.0.1:4892',
  model: process.env.MEMDA_BROWSER_MODEL || 'example-provider:example-model',
  dataDir: process.env.MEMDA_DEV_DIR || '/tmp/memda-dev-4892',
  timeoutMs: Number(process.env.MEMDA_BROWSER_TIMEOUT_MS || 180000),
  screenshot: process.env.MEMDA_BROWSER_SCREENSHOT || '/tmp/memda-browser-review-4892.png',
};

function readToken() {
  if (process.env.CTM_TOKEN) return process.env.CTM_TOKEN;
  const configPath = path.join(CONFIG.dataDir, 'config.json');
  const config = JSON.parse(fs.readFileSync(configPath, 'utf8'));
  if (!config.token) throw new Error(`No token in ${configPath}`);
  return config.token;
}

function run(cmd, args, cwd) {
  const result = spawnSync(cmd, args, {
    cwd,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  if (result.status !== 0) {
    throw new Error(`${cmd} ${args.join(' ')} failed: ${result.stderr || result.stdout}`);
  }
  return result.stdout;
}

function createDirtyReviewRepo() {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-browser-review-'));
  run('git', ['init'], repo);
  fs.writeFileSync(path.join(repo, 'server.js'), [
    'function handleProfile(req, res) {',
    '  const profile = req.user && req.user.profile ? req.user.profile : {};',
    "  const name = profile.name || 'anonymous';",
    "  res.end('hello ' + name);",
    '}',
    '',
    'module.exports = { handleProfile };',
    '',
  ].join('\n'));
  fs.writeFileSync(path.join(repo, 'package.json'), [
    '{"scripts":{"test":"node --check server.js"}}',
    '',
  ].join('\n'));
  run('git', ['add', '.'], repo);
  run('git', ['-c', 'user.name=Memda Test', '-c', 'user.email=memda-test@example.com', 'commit', '-m', 'init'], repo);

  fs.writeFileSync(path.join(repo, 'server.js'), [
    'function handleProfile(req, res) {',
    '  const name = req.user.profile.name;',
    "  res.end('hello ' + name);",
    '}',
    '',
    'module.exports = { handleProfile };',
    '',
  ].join('\n'));
  return repo;
}

async function latestAssistantText(page, sessionId) {
  return page.evaluate((id) => {
    const session = window._ctmState && window._ctmState.sessions.get(id);
    const messages = session && session.memdaState && session.memdaState.messages || [];
    const assistant = messages.filter((m) => m.role === 'assistant').pop();
    return assistant ? assistant.content || '' : '';
  }, sessionId);
}

async function waitForMemdaSession(page, label) {
  const handle = await page.waitForFunction((targetLabel) => {
    const state = window._ctmState;
    if (!state || !state.sessions) return false;
    for (const [id, session] of state.sessions) {
      const meta = session && session.meta || {};
      if (meta.type === 'memda' && meta.label === targetLabel) return id;
    }
    return false;
  }, { timeout: 30000 }, label);
  return handle.jsonValue();
}

async function runTest() {
  const token = readToken();
  const repo = createDirtyReviewRepo();
  const label = `memda-browser-review-${Date.now()}`;
  const browser = await puppeteer.launch({
    headless: true,
    args: ['--no-sandbox', '--disable-setuid-sandbox'],
  });
  const page = await browser.newPage();
  await page.setViewport({ width: 1440, height: 900 });
  page.setDefaultTimeout(CONFIG.timeoutMs);

  const consoleLines = [];
  const consoleErrors = [];
  const httpErrors = [];
  const pageErrors = [];
  page.on('console', (msg) => {
    const line = `[browser:${msg.type()}] ${msg.text()}`;
    consoleLines.push(line);
    if (msg.type() === 'error') consoleErrors.push(line);
    if (/memda|error|failed/i.test(line)) console.log(line);
  });
  page.on('response', (res) => {
    if (res.status() >= 400) httpErrors.push({ status: res.status(), url: res.url() });
  });
  page.on('pageerror', (err) => {
    pageErrors.push(err.message);
    console.log(`[browser:pageerror] ${err.message}`);
  });

  try {
    const url = `${CONFIG.baseUrl}/index.html?token=${encodeURIComponent(token)}`;
    await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 30000 });
    await page.waitForFunction(() => {
      return window._ctmState && window._ctmState.ws && window._ctmState.ws.readyState === WebSocket.OPEN;
    }, { timeout: 30000 });
    await page.waitForFunction(() => {
      return typeof window.showNewSessionModal === 'function' &&
        typeof window.createSession === 'function' &&
        window.MemdaSession;
    }, { timeout: 30000 });

    await page.evaluate(() => window.showNewSessionModal());
    await page.click('#ns-cwd', { clickCount: 3 });
    await page.keyboard.type(repo);
    await page.click('#ns-label', { clickCount: 3 });
    await page.keyboard.type(label);
    await page.evaluate(() => window._selectAgentCard('memda:'));
    await page.click('#new-session-modal .btn.primary');

    const sessionId = await waitForMemdaSession(page, label);
    await page.waitForFunction((id) => {
      const session = window._ctmState.sessions.get(id);
      return session && document.querySelector(`#memda-session-${CSS.escape(id)} .memda-input`);
    }, { timeout: 30000 }, sessionId);

    await page.evaluate((id, model) => {
      window.activateTab(id);
      const session = window._ctmState.sessions.get(id);
      const ws = window.MemdaSession.getState(id);
      ws.selectedModel = model;
      ws.selectedModelLabel = model.split(':').pop();
      ws.selectedModelProvider = model.split(':')[0];
      if (session) session.memdaState = ws;
    }, sessionId, CONFIG.model);

    const inputSelector = `#memda-session-${sessionId} .memda-input`;
    await page.waitForSelector(inputSelector, { timeout: 30000 });
    await page.click(inputSelector);
    await page.keyboard.type('do a code review', { delay: 20 });
    const sendStart = Date.now();
    await page.keyboard.press('Enter');

    await page.waitForFunction((id) => {
      const session = window._ctmState.sessions.get(id);
      const ws = session && session.memdaState;
      if (!ws || ws.isGenerating) return false;
      return ws.messages.some((m) => m.role === 'assistant' && (m.content || '').trim().length > 0);
    }, { timeout: CONFIG.timeoutMs }, sessionId);

    const finalText = await latestAssistantText(page, sessionId);
    const elapsedMs = Date.now() - sendStart;
    const visibleText = await page.$eval(`#memda-messages-${sessionId}`, (el) => el.innerText);
    await page.screenshot({ path: CONFIG.screenshot, fullPage: false });

    if (!/server\.js|profile|req\.user|name/i.test(finalText)) {
      throw new Error(`Final review did not mention the dirty code. Final text:\n${finalText}`);
    }
    if (/^\s*(let me|i'?ll|i will)\s+(look|inspect|check|get|read)\b/i.test(finalText)) {
      throw new Error(`Final reply is still a preamble instead of a review:\n${finalText}`);
    }
    if (httpErrors.length > 0) {
      throw new Error(`Browser saw HTTP errors:\n${JSON.stringify(httpErrors.slice(0, 10), null, 2)}`);
    }
    if (consoleErrors.length > 0 || pageErrors.length > 0) {
      throw new Error(`Browser saw console/page errors:\n${JSON.stringify({ consoleErrors: consoleErrors.slice(0, 10), pageErrors }, null, 2)}`);
    }
    if (!visibleText.includes('do a code review')) {
      throw new Error('User prompt was not visibly rendered in the Memda session');
    }

    console.log(JSON.stringify({
      ok: true,
      baseUrl: CONFIG.baseUrl,
      model: CONFIG.model,
      sessionId,
      repo,
      screenshot: CONFIG.screenshot,
      elapsedMs,
      finalPreview: finalText.slice(0, 500),
    }, null, 2));
  } catch (err) {
    try { await page.screenshot({ path: CONFIG.screenshot, fullPage: true }); } catch (_) {}
    console.error(JSON.stringify({
      ok: false,
      baseUrl: CONFIG.baseUrl,
      model: CONFIG.model,
      repo,
      screenshot: CONFIG.screenshot,
      error: err && err.stack || String(err),
      httpErrors,
      consoleErrors,
      pageErrors,
      browserConsoleTail: consoleLines.slice(-25),
    }, null, 2));
    throw err;
  } finally {
    await browser.close();
    fs.rmSync(repo, { recursive: true, force: true });
  }
}

runTest().catch((err) => {
  console.error(JSON.stringify({
    ok: false,
    stage: 'startup',
    error: err && err.stack || String(err),
  }, null, 2));
  process.exit(1);
});
