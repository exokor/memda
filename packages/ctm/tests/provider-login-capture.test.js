'use strict';

// The two MEASURED vendor transcripts are the
// golden input; a vendor output change turns these red instead of blanking the card.
//
// Fixtures carry placeholders only (client id all-zero, 43-char `Ab1-_…` challenge/state)
// and example hosts that do NOT match lib/login-tripwire.js LOGIN_PATTERNS. No CLI runs here.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { stripAnsi } = require('../lib/login-tripwire');
const {
  CAPTURE_WINDOW_CHARS,
  isLoopbackUrl,
  loopbackPortOf,
  parseLoginOutput,
  createLoginCapture,
} = require('../lib/provider-login-capture');
const { ProviderLoginBroker } = require('../lib/provider-login-broker');

const FIXTURE_DIR = path.join(__dirname, 'fixtures', 'provider-login-output');
const claudeFixture = fs.readFileSync(path.join(FIXTURE_DIR, 'claude-2.1.309.txt'), 'utf8');
const codexFixture = fs.readFileSync(path.join(FIXTURE_DIR, 'codex-0.164.0.txt'), 'utf8');
const loopbackOnlyFixture = fs.readFileSync(path.join(FIXTURE_DIR, 'claude-loopback-only.txt'), 'utf8');

const MANUAL_URL = claudeFixture
  .split('\n')
  .map((line) => (/https:\/\/\S+\/oauth\/authorize\?\S+/.exec(line) || [])[0])
  .find((url) => url && !isLoopbackUrl(url));
const MANUAL_STATE = new URL(MANUAL_URL).searchParams.get('state');

let configDir = null;
test.before(() => { configDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-login-capture-')); });
test.after(() => { if (configDir) fs.rmSync(configDir, { recursive: true, force: true }); });

// ── The Claude transcript ───────────────────────────────────────────

test('the Claude 2.1.309 transcript yields the printed manual URL, its state, "paste" and the loopback port', () => {
  const parsed = parseLoginOutput(stripAnsi(claudeFixture), 'claude');
  assert.ok(MANUAL_URL, 'the fixture must carry a non-loopback authorize URL');
  assert.equal(parsed.verificationUrl, MANUAL_URL, 'byte-exact the CLI-printed URL');
  assert.equal(parsed.state, MANUAL_STATE);
  assert.equal(parsed.state.length, 43);
  assert.equal(parsed.codeEntry, 'paste');
  // The fixture keeps the OLD shim echo line, whose redirect_uri is the automatic loopback one.
  assert.equal(parsed.callbackPort, 49531);
  assert.equal(parsed.userCode, '');
  // The loopback URL must never have become the link.
  assert.equal(parsed.verificationUrl.includes('localhost'), false);
  assert.equal(parsed.verificationUrl.includes('127.0.0.1'), false);
});

// ── The Codex transcript ────────────────────────────────────────────

test('the Codex 0.164.0 device transcript yields the device URL, the one-time code and "browser"', () => {
  const parsed = parseLoginOutput(stripAnsi(codexFixture), 'codex');
  assert.equal(parsed.verificationUrl, 'https://auth.example.test/codex/device');
  assert.ok(parsed.verificationUrl.endsWith('/codex/device'));
  assert.equal(parsed.userCode, 'A12B-CD3EF');
  assert.equal(parsed.codeEntry, 'browser');
  assert.equal(parsed.state, '');
  assert.equal(parsed.callbackPort, null);
});

// ── A loopback-only stream is port evidence, never a link ───────────

test('the loopback-only transcript yields no link, the port, and no code-entry mode', () => {
  const parsed = parseLoginOutput(stripAnsi(loopbackOnlyFixture), 'claude');
  assert.equal(parsed.verificationUrl, '');
  assert.equal(parsed.callbackPort, 49531);
  assert.equal(parsed.codeEntry, '');
  assert.equal(parsed.state, '');
  assert.equal(parsed.userCode, '');

  assert.equal(isLoopbackUrl('http://localhost:49531/callback'), true);
  assert.equal(isLoopbackUrl('http://127.0.0.1:8080/callback'), true);
  assert.equal(isLoopbackUrl('http://[::1]:8080/callback'), true);
  assert.equal(isLoopbackUrl('https://claude.example.test/oauth/authorize?redirect_uri=http%3A%2F%2Flocalhost%3A49531%2Fcallback'), true);
  assert.equal(isLoopbackUrl('https://claude.example.test/oauth/authorize?redirect_uri=https%3A%2F%2Fplatform.example.test%2Fcallback'), false);
  assert.equal(isLoopbackUrl('not a url'), false);
  assert.equal(loopbackPortOf('http://localhost:49531/callback'), 49531);
  assert.equal(loopbackPortOf('https://claude.example.test/oauth/authorize?redirect_uri=http%3A%2F%2Flocalhost%3A49531%2Fcallback'), 49531);
  assert.equal(loopbackPortOf('https://claude.example.test/oauth/authorize'), null);
});

// ── OSC-8 / CSI / CR wrapping and chunk splits ──────────────────────

test('an OSC-8-wrapped, colour-coded, CRLF URL split across three chunks is captured exactly once', () => {
  assert.equal(CAPTURE_WINDOW_CHARS, 8192);
  const wrapped = `\x1b[32mOpening browser to sign in…\x1b[0m\r\n`
    + `\x1b]8;;${MANUAL_URL}\x1b\\If the browser didn't open, visit: ${MANUAL_URL}\x1b]8;;\x1b\\\r\n`
    + `\x1b[2mPaste code here if prompted >\x1b[0m`;

  // Split inside the URL itself (twice), so no chunk boundary can hide the match.
  const urlAt = wrapped.indexOf(MANUAL_URL);
  const chunks = [wrapped.slice(0, urlAt + 12), wrapped.slice(urlAt + 12, urlAt + 60), wrapped.slice(urlAt + 60)];
  assert.ok(chunks[0].length < wrapped.length);

  const updates = [];
  const capture = createLoginCapture({ providerId: 'claude', onUpdate: (fields) => updates.push(fields) });
  for (const chunk of chunks) capture.feed(chunk);

  assert.equal(updates.length, 1, 'one onUpdate for the feed that completed the URL');
  assert.equal(updates[0].verificationUrl, MANUAL_URL);
  assert.equal(updates[0].codeEntry, 'paste');
  assert.equal(capture.snapshot().verificationUrl, MANUAL_URL);
  assert.equal(capture.snapshot().state, MANUAL_STATE);
});

test('a chunk stream longer than the window after the URL never loses a frozen field', () => {
  const updates = [];
  const capture = createLoginCapture({ providerId: 'claude', onUpdate: (fields) => updates.push(fields) });
  capture.feed(`If the browser didn't open, visit: ${MANUAL_URL}\r\n`);
  assert.equal(capture.snapshot().verificationUrl, MANUAL_URL);

  capture.feed('x'.repeat(CAPTURE_WINDOW_CHARS + 1024));
  assert.equal(capture.snapshot().verificationUrl, MANUAL_URL, 'the URL stays frozen after it scrolls out of the window');
  assert.equal(capture.snapshot().state, MANUAL_STATE);
  assert.equal(capture.snapshot().codeEntry, 'paste');
  // The window keeps what it can (bounded), and no later feed re-reports the frozen field.
  assert.equal(updates.filter((f) => f.verificationUrl).length, 1);
});

test('a Codex one-time code split across two chunks is never frozen as its first half', () => {
  const codeAt = codexFixture.indexOf('A12B-CD3EF');
  assert.ok(codeAt > 0);
  const updates = [];
  const capture = createLoginCapture({ providerId: 'codex', onUpdate: (fields) => updates.push(fields) });
  capture.feed(codexFixture.slice(0, codeAt + 6));        // "…A12B-C" ends the chunk
  assert.equal(capture.snapshot().userCode, '', 'a code that ends at the window edge is not complete yet');
  capture.feed(codexFixture.slice(codeAt + 6));
  assert.equal(capture.snapshot().userCode, 'A12B-CD3EF');
  assert.equal(updates.filter((f) => f.userCode).length, 1);
  assert.equal(updates.find((f) => f.userCode).userCode, 'A12B-CD3EF');
});

test('createLoginCapture: a seed is parsed synchronously and a Buffer chunk is accepted', () => {
  const seeded = createLoginCapture({ providerId: 'codex', seed: codexFixture });
  assert.equal(seeded.snapshot().userCode, 'A12B-CD3EF');
  assert.equal(seeded.snapshot().codeEntry, 'browser');

  const buffered = createLoginCapture({ providerId: 'claude' });
  buffered.feed(Buffer.from(`visit: ${MANUAL_URL}\n`, 'utf8'));
  assert.equal(buffered.snapshot().verificationUrl, MANUAL_URL);
});

// ── (broker half): _savedFlow uses the sink for the port only ────────

test('_savedFlow gives a loopback sink row the port only, and never fabricates a flow from it', () => {
  const broker = new ProviderLoginBroker({ configDir, env: { HOME: configDir }, probeAll: async () => ({}) });
  const loopbackRow = {
    url: 'https://claude.example.test/oauth/authorize?code=true&redirect_uri=http%3A%2F%2Flocalhost%3A49531%2Fcallback',
    at: '2026-10-25T00:00:00.000Z',
  };
  const persisted = {
    flow: {
      id: 'claude-1',
      sessionId: 'sess-1',
      status: 'running',
      verificationUrl: '',
      userCode: '',
      startedAt: '2026-10-25T00:00:00.000Z',
    },
  };
  const flow = broker._savedFlow('claude', persisted, loopbackRow);
  assert.equal(flow.verificationUrl, '');
  assert.equal(flow.callbackPort, 49531);
  assert.equal(flow.status, 'running', 'a loopback row alone must not promote a flow');
  assert.equal(flow.verificationUrlSource, '');
  assert.equal(flow.codeEntry, '');
  assert.equal(flow.state, '');

  assert.equal(broker._savedFlow('claude', {}, loopbackRow), null, 'no persisted flow + loopback row must not fabricate one');

  // A non-loopback sink row keeps today's back-fill for a flow the capture has not filled in.
  const backfill = broker._savedFlow('codex', { flow: { ...persisted.flow, status: 'running' } }, {
    url: 'https://auth.example.test/codex/device',
    at: '2026-10-25T00:00:01.000Z',
  });
  assert.equal(backfill.verificationUrl, 'https://auth.example.test/codex/device');
  assert.equal(backfill.status, 'awaiting_user');
  assert.equal(backfill.verificationUrlSource, '', 'only the capture marks cli-print');
});
