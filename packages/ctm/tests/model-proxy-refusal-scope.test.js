'use strict';

// the refusal-scope registry. The wording CTM answers an unsupported translated
// review request with is MEASURED client behaviour, so it lives in exactly one
// place (lib/model-proxy/refusal-scope.js) with the evidence and the re-measure
// command recorded beside it. These are the pure contracts plus the meta-tests
// that keep a second copy of the message from creeping back in.

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const refusalScope = require('../lib/model-proxy/refusal-scope');
const autoModeReview = require('../lib/model-proxy/auto-mode-review');

const REPO_ROOT = path.resolve(__dirname, '..', '..', '..');
const MODEL_PROXY_DIR = path.resolve(__dirname, '..', 'lib', 'model-proxy');

const OLD_MESSAGE_TEXT = 'unsupported by this translated route';
const REMOVED_CONSTANT = 'SAFEGUARDS_UNSUPPORTED_MESSAGE';

function listJsFiles(dir) {
  const out = [];
  for (const name of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, name.name);
    if (name.isDirectory()) out.push(...listJsFiles(full));
    else if (name.isFile() && name.name.endsWith('.js')) out.push(full);
  }
  return out;
}

// Scoped console.warn capture, restored in a finally so a failure never silences warnings.
function withConsoleWarnSpy(fn) {
  const original = console.warn;
  const lines = [];
  console.warn = (...args) => { lines.push(args.join(' ')); };
  try {
    return fn(lines);
  } finally {
    console.warn = original;
  }
}

describe('refusal-scope registry — pure contracts', () => {
  it('refusalEntry() returns the frozen claude-code/server-review entry, and null for anything else', () => {
    const entry = refusalScope.refusalEntry('claude-code', 'server-review');
    assert.ok(entry, 'the entry the refusal site adopts must exist');
    assert.equal(Object.isFrozen(entry), true);
    assert.equal(entry.id, 'claude-code/server-review');
    assert.equal(refusalScope.refusalEntry('codex', 'server-review'), null);
    assert.equal(refusalScope.refusalEntry('claude-code', 'other'), null);
    assert.equal(refusalScope.refusalEntry(), null);
  });

  it('refusalResponse() returns the exact fixed envelope, as fresh objects each call', () => {
    const entry = refusalScope.refusalEntry('claude-code', 'server-review');
    assert.deepEqual(refusalScope.refusalResponse(entry), {
      status: 400,
      body: {
        type: 'error',
        error: { type: 'invalid_request_error', message: refusalScope.REVIEW_UNAVAILABLE_MESSAGE },
      },
    });
    const first = refusalScope.refusalResponse(entry);
    const second = refusalScope.refusalResponse(entry);
    assert.notEqual(first, second, 'a caller may mutate its copy');
    assert.notEqual(first.body, second.body);
    assert.notEqual(first.body.error, second.body.error);
    assert.equal(refusalScope.refusalResponse(null), null);
  });

  it('unsupportedSafeguards() answers with the registry message, on chat-translate only', () => {
    const body = { model: 'x', messages: [{ role: 'user', content: 'hi' }], safeguards: {} };
    const refusal = autoModeReview.unsupportedSafeguards(body, 'chat-translate');
    assert.deepEqual(refusal.body.error.message, refusalScope.REVIEW_UNAVAILABLE_MESSAGE);
    assert.equal(autoModeReview.unsupportedSafeguards(body, 'passthrough'), null);
    assert.equal(autoModeReview.unsupportedSafeguards({ model: 'x' }, 'chat-translate'), null);
  });

  it('a beta-only request (no safeguards field) is refused identically when it asks for the review', () => {
    const betaOnly = { model: 'x', messages: [] };
    for (const headers of [
      { 'anthropic-beta': 'dangerous-tool-use-2026-09-03' },
      { 'Anthropic-Beta': 'other, dangerous-tool-use-2026-09-03' },
    ]) {
      const refusal = autoModeReview.unsupportedSafeguards(betaOnly, 'chat-translate', headers);
      assert.deepEqual(refusal, refusalScope.refusalResponse(refusalScope.refusalEntry('claude-code', 'server-review')));
    }
    // The beta alone on a non-translated transport never negotiates.
    assert.equal(autoModeReview.unsupportedSafeguards(betaOnly, 'anthropic', { 'anthropic-beta': 'dangerous-tool-use-2026-09-03' }), null);
  });

  it('clientVersion() reads only the version capture, from a user-agent header in any case', () => {
    const entry = refusalScope.refusalEntry('claude-code', 'server-review');
    assert.equal(refusalScope.clientVersion(entry, { 'user-agent': 'claude-cli/2.1.314 (external, cli)' }), '2.1.314');
    assert.equal(refusalScope.clientVersion(entry, { 'User-Agent': 'claude-cli/2.1.399 (external, cli)' }), '2.1.399');
    // Hostile suffix: only the version capture is ever returned.
    assert.equal(refusalScope.clientVersion(entry, { 'user-agent': 'claude-cli/2.1.314<script>' }), '2.1.314');
    // Non-Claude agents, a missing header and a non-object map yield no version.
    assert.equal(refusalScope.clientVersion(entry, { 'user-agent': 'curl/8.0' }), null);
    assert.equal(refusalScope.clientVersion(entry, {}), null);
    assert.equal(refusalScope.clientVersion(entry, null), null);
  });

  it('scopeVerification() is verified / unverified / unknown, and warnIfUnverified warns exactly once', () => {
    const entry = refusalScope.refusalEntry('claude-code', 'server-review');

    // Measured version: verified, and never a warning.
    withConsoleWarnSpy((lines) => {
      assert.equal(refusalScope.scopeVerification(entry, '2.1.314'), 'verified');
      refusalScope.warnIfUnverified(entry, '2.1.314');
      assert.deepEqual(lines, []);
    });

    // No version at all: unknown, no warning.
    withConsoleWarnSpy((lines) => {
      assert.equal(refusalScope.scopeVerification(entry, null), 'unknown');
      assert.equal(refusalScope.scopeVerification(entry, undefined), 'unknown');
      refusalScope.warnIfUnverified(entry, null);
      assert.deepEqual(lines, []);
    });

    // Drifted version: unverified, and two calls warn exactly once (once per (id, version)).
    withConsoleWarnSpy((lines) => {
      assert.equal(refusalScope.scopeVerification(entry, '2.1.399'), 'unverified');
      refusalScope.warnIfUnverified(entry, '2.1.399');
      refusalScope.warnIfUnverified(entry, '2.1.399');
      assert.equal(lines.length, 1, 'exactly one warning per (entry.id, version) per process');
      assert.equal(lines[0],
        '[model-proxy] refusal_scope_unverified entry=claude-code/server-review client_version=2.1.399'
        + ' measured_on=2.1.314 reprobe="node packages/ctm/bin/probe-refusal-scope.js"');
    });
  });

  it('the warn set is bounded — it stops warning past the tracked-version cap', () => {
    // A synthetic entry: warnIfUnverified only reads id/measuredOn/reprobe, so this exercises the
    // bound without touching the registry's real entry. The set is process-global, so the count is
    // asserted as "at most the cap" plus "stable once the cap is reached", never an exact number.
    const synthetic = { id: 'test/bound', measuredOn: '1.0.0', reprobe: 'node x.js' };
    withConsoleWarnSpy((lines) => {
      for (let i = 0; i < 200; i += 1) refusalScope.warnIfUnverified(synthetic, `9.9.${i}`);
      assert.ok(lines.length >= 63, `it warns for the tracked versions (${lines.length})`);
      assert.ok(lines.length <= 64, `it never warns more than the tracked-version cap (${lines.length})`);
      const capped = lines.length;
      // Past the cap nothing more is warned, even for a version never seen before.
      refusalScope.warnIfUnverified(synthetic, '10.0.0');
      assert.equal(lines.length, capped, 'past the cap a brand-new version warns nothing');
      // Re-warning any already-processed version is silent (the once-set is still real).
      refusalScope.warnIfUnverified(synthetic, '9.9.0');
      assert.equal(lines.length, capped);
    });
  });
});

describe('refusal-scope meta-tests', () => {
  it('every message states the refusal without naming a session-wide token', () => {
    for (const entry of refusalScope.REFUSAL_SCOPE_ENTRIES) {
      const lower = entry.message.toLowerCase();
      for (const token of entry.forbiddenTokens) {
        assert.equal(lower.includes(token.toLowerCase()), false,
          `${entry.id}: message must not contain the session-wide token ${JSON.stringify(token)}`);
      }
      assert.match(entry.message, /cannot/, `${entry.id}: the message still states the refusal`);
      assert.ok(entry.message.includes('review_unavailable_on_route'), `${entry.id}: the stable code is present`);
    }
  });

  it('the old constant and the old message text exist nowhere in the proxy source', () => {
    const files = [...listJsFiles(MODEL_PROXY_DIR), path.resolve(__dirname, '..', 'oauth-proxy.js')];
    assert.ok(files.length > 1, 'the scan must cover the model-proxy leaves and oauth-proxy.js');
    for (const file of files) {
      const source = fs.readFileSync(file, 'utf8');
      const rel = path.relative(REPO_ROOT, file);
      assert.equal(source.includes(REMOVED_CONSTANT), false, `${rel} must not mention ${REMOVED_CONSTANT}`);
      assert.equal(source.includes(OLD_MESSAGE_TEXT), false, `${rel} must not carry the old message text`);
    }
  });

  it('every entry records its measured version, scope and a reprobe script that exists', () => {
    for (const entry of refusalScope.REFUSAL_SCOPE_ENTRIES) {
      assert.match(entry.measuredOn, /^\d+\.\d+\.\d+$/, `${entry.id}: measuredOn is a version`);
      assert.equal(typeof entry.scope === 'string' && entry.scope.length > 0, true, `${entry.id}: scope is named`);
      assert.equal(typeof entry.reprobe === 'string' && entry.reprobe.length > 0, true, `${entry.id}: reprobe is named`);
      const scriptPath = entry.reprobe.split(/\s+/).pop();
      const absolute = path.resolve(REPO_ROOT, scriptPath);
      assert.equal(fs.existsSync(absolute) && fs.statSync(absolute).isFile(), true,
        `${entry.id}: reprobe script ${scriptPath} exists`);
    }
  });
});
