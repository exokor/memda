'use strict';

// Rehydrated Memda errors were rendering the raw stored text verbatim
// (no card, no disclosure, no action). This file previously PINNED that defect (it
// asserted the verbatim-substring, no-card rendering was correct). It is
// rewritten here to assert the new contract:
//   - a structured providerError renders as a card with
//     title + plain-language body + remediation action, raw payload only
//     inside a collapsed <details>;
//   - a legacy row with no providerError but an old raw-JSON "Details: {…}"
//     tail gets that tail relocated into <details> too;
//   - a legacy row with no providerError and no raw-JSON tail — the
//     overwhelming majority of existing history — renders exactly as it
//     did before this change (compatibility floor);
//   - every interpolated provider string is HTML-escaped, and raw
//     JSON never appears outside a <details> block.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const path = require('path');

if (typeof globalThis.escHtml !== 'function') {
  globalThis.escHtml = (value) => String(value == null ? '' : value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

const rendererPath = path.resolve(__dirname, '../public/js/message-renderer.js');
delete require.cache[rendererPath];
const MR = require(rendererPath);

test('rehydrated entitlement error renders a card with cause + action, fully escaped', () => {
  const message = {
    role: 'system',
    text: '[Memda error] Anthropic (claude-fable-5): The provider rejected the request as invalid.',
    timestamp: '2026-08-05T12:00:00.000Z',
    metadata: {
      partType: 'error',
      code: 'AI_PROVIDER_ERROR',
      providerError: {
        code: 'AI_PROVIDER_ERROR',
        signatureCode: 'MODEL_REQUIRES_DATA_RETENTION',
        title: 'Model requires data retention <script>alert(1)</script>',
        userMessage: 'Anthropic (claude-fable-5): your organization or workspace must have data retention enabled. "quoted" & <b>bold</b>',
        rawMessage: '{"error":{"message":"anthropic error: data retention required","type":"invalid_request_error"}}',
        remediation: {
          label: 'Open Anthropic Console <b>now</b>',
          url: 'https://console.anthropic.com/settings/workspaces',
        },
      },
    },
  };
  const stripped = message.text;

  assert.equal(MR.classifyMessage(message, stripped, false), 'memda-error');

  const html = MR.renderReviewMsg(message, 0);

  // Card structure present.
  assert.match(html, /memda-error-msg/);
  assert.match(html, /memda-error-title/);
  assert.match(html, /memda-error-body/);
  assert.match(html, /memda-error-details/);
  assert.match(html, /memda-error-actions/);
  assert.match(html, /Memda Error/);

  // Plain-language cause is present (escaped).
  assert.match(html, /your organization or workspace must have data retention enabled/);

  // Action control present, pointing at the remediation URL.
  assert.match(html, /href="https:\/\/console\.anthropic\.com\/settings\/workspaces"/);
  assert.match(html, /Open Anthropic Console &lt;b&gt;now&lt;\/b&gt;/);

  // No unescaped HTML from provider-controlled strings anywhere.
  assert.doesNotMatch(html, /<script>/);
  assert.doesNotMatch(html, /<b>bold<\/b>/);
  assert.match(html, /&lt;script&gt;alert\(1\)&lt;\/script&gt;/);
  assert.match(html, /&lt;b&gt;bold&lt;\/b&gt;/);
  assert.match(html, /&quot;quoted&quot;/);

  // The raw JSON only ever appears inside the <details> block.
  const detailsIdx = html.indexOf('memda-error-details');
  const rawJsonIdx = html.indexOf('&quot;error&quot;');
  assert.ok(rawJsonIdx > detailsIdx, 'raw JSON must appear after the <details> marker, not before it as primary text');
  const beforeDetails = html.slice(0, detailsIdx);
  assert.doesNotMatch(beforeDetails, /\{&quot;error&quot;/, 'raw JSON must not appear as primary text before <details>');
});

// The remediation link renders as a trusted-looking action button inside our own
// chrome, and providerError is PERSISTED data — so a stored row pointing it at an
// arbitrary host would be a convincing phishing link. A scheme-only check ("is it
// https?") is not enough; the host must be on an allowlist. Flagged by security
// review of the first cut of this change.
test('remediation links are restricted to an allowlisted host — no open redirect', () => {
  const build = (url) => ({
    role: 'system',
    text: '[Memda error] Provider failed.',
    timestamp: '2026-08-05T12:00:00.000Z',
    metadata: {
      partType: 'error',
      providerError: {
        title: 'Model not enabled for this account',
        userMessage: 'This model requires 30-day data retention.',
        rawMessage: '',
        remediation: { label: 'Open Anthropic Console', url },
      },
    },
  });

  const allowed = ['https://console.anthropic.com/settings/workspaces', '/setup.html'];
  for (const url of allowed) {
    const html = MR.renderReviewMsg(build(url), 0, 'memda-error');
    assert.ok(/memda-error-actions/.test(html), `${url} should render an action`);
  }

  const blocked = [
    'https://evil.example.com/phish',
    '//evil.example.com/phish',
    'javascript:alert(1)',
    'http://console.anthropic.com/x',          // downgraded scheme
    'https://console.anthropic.com.evil.com/x', // suffix look-alike
    'not a url',
  ];
  for (const url of blocked) {
    const html = MR.renderReviewMsg(build(url), 0, 'memda-error');
    assert.ok(!/memda-error-actions/.test(html), `${url} must not render an action button`);
    assert.ok(!html.includes('evil.example.com'), `${url} must not appear in the output`);
    assert.ok(!html.includes('evil.com'), `${url} must not appear in the output`);
    assert.ok(!/href="javascript:/i.test(html), `${url} must never become an href`);
  }
});

test('legacy row with a raw-JSON "Details:" tail relocates it into <details>, never as primary text', () => {
  const rawMessage = '{"error":{"message":"anthropic error: data retention required"},"provider":"anthropic"}';
  const message = {
    role: 'system',
    text: `[Memda error] Anthropic (claude-fable-5): The provider rejected the request as invalid. Details: ${rawMessage}`,
    timestamp: '2026-05-01T00:00:00.000Z',
  };
  const stripped = message.text;

  assert.equal(MR.classifyMessage(message, stripped, false), 'memda-error');

  const html = MR.renderReviewMsg(message, 0);

  assert.match(html, /memda-error-msg/);
  assert.match(html, /memda-error-details/);

  const bodyMatch = html.match(/memda-error-body">([^<]*)</);
  assert.ok(bodyMatch, 'expected a memda-error-body element');
  assert.doesNotMatch(bodyMatch[1], /error/i, 'the primary body text must not contain the raw JSON');

  const detailsIdx = html.indexOf('memda-error-details');
  const rawJsonIdx = html.indexOf('&quot;error&quot;');
  assert.ok(rawJsonIdx > detailsIdx, 'raw JSON must be relocated after the <details> marker');
});

test('a legacy row with no providerError and no raw-JSON tail renders exactly as before (compatibility floor)', () => {
  const message = {
    role: 'system',
    text: '[Memda error] Attachments not supported on provider "moonshot". Switch providers.',
    timestamp: '2026-05-01T00:00:00.000Z',
  };
  const stripped = message.text;

  assert.equal(MR.classifyMessage(message, stripped, false), 'memda-error');

  const html = MR.renderReviewMsg(message, 0);
  assert.match(html, /memda-error-msg/);
  assert.match(html, /Memda Error/);
  assert.match(html, /moonshot/);
  // No structured card markup — this is the plain pre-existing rendering.
  assert.doesNotMatch(html, /memda-error-title/);
  assert.doesNotMatch(html, /memda-error-details/);
  assert.doesNotMatch(html, /memda-error-actions/);
});
