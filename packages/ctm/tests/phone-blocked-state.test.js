'use strict';
// @test-inputs: ../public/m/phone-blocked-state.js ../public/m/app.js ../public/m/reachability-notice.js ../public/m/index.html

// The phone blocked-state copy truth test: the eight kinds below,
// plus the incident inputs that pin each one.
//
// The incident this pins: on 2026-11-23 the phone's private-scope preparation read answered 503 (the
// coordinator had stalled), state.authActionReason was EMPTY, and the page said "This phone is not
// paired with this computer yet." while the phone was paired (the incident). The first fix pinned the wrong
// behaviour first — `mobileAuthEmptyStateHtml('', …)` returned the not-paired copy — and the same
// commit flips it: the classifier reads the EVIDENCE (reason, scope code, http status), so an empty
// reason is never a pairing verdict, and the not-paired sentence lives only in the module.
//
// The classifier is required as a real module (never a source-text stand-in); the two source
// assertions pin that app.js cannot re-grow its own copy or its own dangling roster host.

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');

const ROOT = path.join(__dirname, '..');
const APP_SOURCE = fs.readFileSync(path.join(ROOT, 'public', 'm', 'app.js'), 'utf8');
const INDEX_SOURCE = fs.readFileSync(path.join(ROOT, 'public', 'm', 'index.html'), 'utf8');
const blocked = require('../public/m/phone-blocked-state');
globalThis.CTMReachabilityNotice = require('../public/m/reachability-notice');

const NOT_PAIRED_SENTENCE = 'This phone is not paired with this computer yet.';
const SELF = 'instance-self-0001';
const INCIDENT = {
  authActionReason: '', privateScopeError: 'private_scope_auth_unavailable', httpStatus: 503,
  transientAuth: null, authenticated: true, online: true, host: 'coord.relay.example.test', machineName: 'coord-box',
};
const verdictFor = (overrides) => blocked.classifyPhoneBlockedState(Object.assign({}, INCIDENT, overrides));

// ── Classifier table: one row per kind, first-match-wins, evidence named per row ──────────────
const TABLE = [
  { name: 'offline (navigator.onLine === false)', evidence: { online: false }, kind: 'offline', chip: 'Offline', actions: ['retry'] },
  { name: 'unreachable (no HTTP status at all)', evidence: { httpStatus: 0, transientAuth: { transport: true } }, kind: 'unreachable', chip: "Can't reach", actions: ['retry'] },
  { name: 'unreachable (a 5xx answer)', evidence: { httpStatus: 500 }, kind: 'unreachable', chip: "Can't reach", actions: ['retry'] },
  { name: 'restarting (503 + machine_restarting)', evidence: { httpStatus: 503, privateScopeError: 'machine_restarting' }, kind: 'restarting', chip: 'Restarting', actions: ['retry'] },
  { name: 'locked (ip_locked)', evidence: { httpStatus: 429, authActionReason: 'ip_locked' }, kind: 'locked', chip: 'Locked', actions: ['retry'] },
  { name: 'not_paired (missing_token)', evidence: { httpStatus: 401, authActionReason: 'missing_token' }, kind: 'not_paired', chip: 'Sign in', actions: ['pair', 'retry'] },
  { name: 'not_paired (unauthorized, dashed spelling normalised)', evidence: { httpStatus: 401, authActionReason: 'missing-token' }, kind: 'not_paired', chip: 'Sign in', actions: ['pair', 'retry'] },
  { name: 'signed_out (token_revoked)', evidence: { httpStatus: 401, authActionReason: 'token_revoked' }, kind: 'signed_out', chip: 'Sign in', actions: ['retry'] },
  { name: 'signed_out (device_token_lookup_failed)', evidence: { httpStatus: 401, authActionReason: 'device_token_lookup_failed' }, kind: 'signed_out', chip: 'Sign in', actions: ['retry'] },
  { name: 'identity_changed (instance_changed)', evidence: { httpStatus: 200, privateScopeError: 'instance_changed', authenticated: true }, kind: 'identity_changed', chip: 'Paused', actions: ['retry'] },
  { name: 'paused (unknown code, authenticated)', evidence: { httpStatus: 200, privateScopeError: 'private_scope_hash_unavailable', authenticated: true }, kind: 'paused', chip: 'Paused', actions: ['retry'] },
  { name: 'paused (a held transient auth failure keeps the reconnecting copy)', evidence: { httpStatus: 503, authActionReason: 'device_token_lookup_failed', transientAuth: { transport: false } }, kind: 'paused', chip: 'Retrying', actions: ['retry'] },
  { name: 'paused (no evidence at all is never not_paired)', evidence: { httpStatus: NaN }, kind: 'paused', chip: 'Paused', actions: ['retry'] },
];

for (const row of TABLE) {
  test(`${row.name} classifies as ${row.kind} with chip "${row.chip}"`, () => {
    const verdict = verdictFor(row.evidence);
    assert.equal(verdict.kind, row.kind);
    assert.equal(verdict.chip, row.chip);
    assert.deepEqual(verdict.actions, row.actions);
    assert.equal(typeof verdict.title, 'string');
    assert.equal(typeof verdict.detail, 'string');
    assert.equal(typeof verdict.code, 'string');
  });
}

test('the eight kinds are all reachable', () => {
  const kinds = new Set(TABLE.map((row) => verdictFor(row.evidence).kind));
  assert.deepEqual([...kinds].sort(), ['identity_changed', 'locked', 'not_paired', 'offline', 'paused', 'restarting', 'signed_out', 'unreachable']);
});

// ── The flip: the incident inputs ───────────────────────────────────────────────────
test('the incident inputs render "Can\'t reach coord-box" and chip "Can\'t reach", never "not paired"', () => {
  const verdict = blocked.classifyPhoneBlockedState(INCIDENT);
  assert.equal(verdict.kind, 'unreachable');
  assert.equal(verdict.chip, "Can't reach");
  const html = blocked.renderPhoneBlockedCard(verdict, { esc: (value) => String(value == null ? '' : value) });
  assert.match(html, /Can&#39;t reach|Can't reach/);
  assert.ok(html.includes('coord-box'), 'the card names the machine that did not answer');
  assert.ok(html.includes('coord.relay.example.test'), 'and the origin behind it');
  assert.ok(!html.includes('not paired'), 'an empty reason is never a pairing verdict (flipped)');
  assert.ok(!html.includes(NOT_PAIRED_SENTENCE), 'the not-paired sentence is not reachable from this evidence');
  assert.match(html, /data-phone-blocked-kind="unreachable"/);
});

test('an empty reason with no scope evidence is paused, and never "not paired"', () => {
  const verdict = verdictFor({ authActionReason: '', privateScopeError: '', httpStatus: NaN });
  assert.equal(verdict.kind, 'paused');
  assert.ok(!blocked.renderPhoneBlockedCard(verdict, {}).includes(NOT_PAIRED_SENTENCE));
});

// ── Paired only from a server-stated missing-token code ─────────────────────────────────────
test('missing_token is the ONLY route to the not-paired card, and it offers Pair this phone', () => {
  for (const reason of ['missing_token', 'missing-token', 'unauthorized', 'auth_required']) {
    const html = blocked.renderPhoneBlockedCard(verdictFor({ authActionReason: reason, privateScopeError: '', httpStatus: 401 }), { esc: (v) => String(v) });
    assert.ok(html.includes(NOT_PAIRED_SENTENCE), `${reason} gets the plain message`);
    assert.match(html, /<button class="primary-action compact" type="button" data-mobile-auth-action="pair">Pair this phone<\/button>/);
    assert.match(html, /data-private-scope-retry/);
    assert.match(html, /Retry identity check/);
    assert.doesNotMatch(html, /token/i, `${reason}: the phone-facing copy stays plain`);
  }
  // Every other kind keeps the Pair button out of the card (only a token error means "get a new token").
  for (const evidence of [{ authActionReason: 'token_revoked', httpStatus: 401 }, { authActionReason: 'ip_locked', httpStatus: 429 }, INCIDENT]) {
    const html = blocked.renderPhoneBlockedCard(verdictFor(evidence), {});
    assert.doesNotMatch(html, /data-mobile-auth-action="pair"/);
  }
});

// ── The roster renders INSIDE the card, and #pool-from-banner keeps only ?poolFrom ────
const ROSTER = '<div class="pool-failover-list" role="status"><ul class="pool-origin-rows"><li class="pool-origin-row" data-origin="https://laptop.example.test"><span class="pool-origin-name">Laptop member</span></li></ul></div>';

test('the failover roster is placed inside .phone-blocked-card', () => {
  const html = blocked.renderPhoneBlockedCard(verdictFor({}), { esc: (v) => String(v), rosterHtml: ROSTER });
  assert.ok(html.includes(ROSTER), 'the roster markup is carried verbatim (it is escaped by pool-failover.js)');
  assert.match(html, /<div class="phone-blocked-roster" data-phone-blocked-roster>[\s\S]*pool-origin-row[\s\S]*<\/div><\/div>$/);
  // No roster ⇒ no empty host.
  assert.doesNotMatch(blocked.renderPhoneBlockedCard(verdictFor({}), {}), /data-phone-blocked-roster/);
});

test('app.js stores the roster in state and never writes the #pool-from-banner host', () => {
  assert.match(APP_SOURCE, /state\.poolFailoverHtml = String\(html \|\| ''\);/);
  assert.doesNotMatch(APP_SOURCE, /pool-failover-list':\s*\$\('pool-from-banner'\)/, 'the dangling mount id + in-flow fallback is gone');
  const mount = APP_SOURCE.slice(APP_SOURCE.indexOf('function mountPhonePoolOriginsList'), APP_SOURCE.indexOf('function showPhonePoolFromBanner'));
  assert.doesNotMatch(mount, /pool-from-banner/, 'the roster no longer touches the arrival-banner host');
});

// ── Source assertion: app.js cannot re-grow the not-paired sentence ─────────────────────────────
test('the not-paired sentence lives only in the classifier module', () => {
  assert.ok(!APP_SOURCE.includes(NOT_PAIRED_SENTENCE), 'public/m/app.js no longer contains the literal');
  const moduleSource = fs.readFileSync(path.join(ROOT, 'public', 'm', 'phone-blocked-state.js'), 'utf8');
  assert.ok(moduleSource.includes(NOT_PAIRED_SENTENCE), 'the module owns it');
});

test('app.js reads its missing-token vocabulary and its empty-state renderer from the module', () => {
  assert.match(APP_SOURCE, /const MISSING_AUTH_CODES = globalThis\.CTMPhoneBlockedState\.MISSING_AUTH_CODES;/);
  assert.match(APP_SOURCE, /mobileAuthEmptyStateHtml\(verdict\) \{\s*return globalThis\.CTMPhoneBlockedState\.renderPhoneBlockedCard\(verdict,/);
  assert.equal(blocked.MISSING_AUTH_CODES.has('missing_token'), true);
});

test('public/m/index.html loads the module before app.js', () => {
  const moduleTag = INDEX_SOURCE.indexOf('src="/m/phone-blocked-state.js');
  const appTag = INDEX_SOURCE.indexOf('src="/m/app.js');
  assert.ok(moduleTag > 0 && appTag > 0 && moduleTag < appTag, 'phone-blocked-state.js precedes app.js');
});

// ── The ONE place an ACTION's refusal is judged — never the page recovery ─
test('noteActionAuthRefusal verifies only an OWN-origin 401 — never a relayed one, never a 403', () => {
  const calls = [];
  const deps = { selfInstanceId: SELF, verifyOnce: () => calls.push('verify') };
  assert.equal(blocked.noteActionAuthRefusal({ status: 401, payload: { answeredBy: SELF } }, deps), 'verifying');
  assert.equal(blocked.noteActionAuthRefusal({ status: 401, payload: {} }, deps), 'verifying', 'an absent answeredBy is this origin');
  assert.equal(blocked.noteActionAuthRefusal({ status: 401, payload: { answeredBy: 'instance-other-0003' } }, deps), 'relayed');
  assert.equal(blocked.noteActionAuthRefusal({ status: 403, payload: { error: 'owner_required', answeredBy: SELF } }, deps), 'ignored');
  assert.equal(blocked.noteActionAuthRefusal({ status: 502, payload: { error: 'owner_refused_relay' } }, deps), 'ignored');
  assert.deepEqual(calls, ['verify', 'verify'], 'exactly the two own-origin 401s verified');
});

test('noteActionAuthRefusal is a pure judge — a missing verifyOnce or deps never throws', () => {
  assert.equal(blocked.noteActionAuthRefusal({ status: 401, payload: {} }), 'verifying');
  assert.equal(blocked.noteActionAuthRefusal({ status: 401, payload: {} }, { selfInstanceId: SELF }), 'verifying');
  assert.equal(blocked.noteActionAuthRefusal(null, null), 'ignored');
  assert.equal(typeof blocked.noteActionAuthRefusal, 'function', 'exported on the module (and thus window.CTMPhoneBlockedState)');
});

// ── The relay-refusal evidence (edgeCheck) and the copy it selects ──────────────────────
const TRANSPORT = { httpStatus: 0, transientAuth: { transport: true } };
const OLD_UNREACHABLE_DETAIL = 'This computer or its relay connection is offline. Saved sessions and queued actions were not opened or sent.';
const esc = (value) => String(value == null ? '' : value);

test('edge_answers classifies as relay_refused and renders the relay-refusal card', () => {
  const verdict = verdictFor(Object.assign({ edgeCheck: 'edge_answers' }, TRANSPORT));
  assert.equal(verdict.kind, 'relay_refused');
  assert.equal(verdict.chip, 'Relay refused');
  assert.equal(verdict.title, 'The relay is refusing connections to coord-box');
  assert.deepEqual(verdict.actions, ['retry']);
  assert.equal(verdict.code, 'private_scope_auth_unavailable', 'the code falls back to the scope code');
  assert.equal(verdict.detail,
    "The relay service is up, but it reset this phone's connection to this computer's address. The computer is probably still running — this usually means the relay's data allowance is used up, or the relay is limiting this address. Saved sessions and queued actions were not opened or sent.");

  const html = blocked.renderPhoneBlockedCard(verdict, { esc });
  assert.match(html, /data-phone-blocked-kind="relay_refused"/);
  assert.ok(html.includes('The relay is refusing connections to coord-box'), 'the card names the machine the relay refused');
  assert.ok(html.includes("The relay service is up, but it reset this phone's connection"), 'the detail states the relay fact');
  assert.match(html, /data-private-scope-retry/, 'the one retry hook is offered');
  assert.match(html, /Try again/);
  // The card must ride the reachability notice's OWN notice markup (an .empty-state), not the
  // module's generic fallback card — `data-phone-blocked-kind` alone is on the wrapper either way.
  assert.match(html, /<div class="empty-state">/, 'the relay-refusal card is drawn by reachability-notice.js');
  assert.doesNotMatch(html, /phone-blocked-title/, 'never the module fallback card');
  assert.ok(!html.includes('This phone is not paired'), 'a relay refusal is never a pairing verdict');
});

test('edge_answers with an auth reason carries that reason as the code', () => {
  const verdict = verdictFor(Object.assign({ authActionReason: 'device_token_lookup_failed' }, TRANSPORT, { edgeCheck: 'edge_answers' }));
  assert.equal(verdict.kind, 'relay_refused');
  assert.equal(verdict.code, 'device_token_lookup_failed');
});

test('edge_silent keeps the unreachable kind/title with the relay-silent detail', () => {
  const verdict = verdictFor(Object.assign({ edgeCheck: 'edge_silent' }, TRANSPORT));
  assert.equal(verdict.kind, 'unreachable');
  assert.equal(verdict.chip, "Can't reach");
  assert.equal(verdict.title, "Can't reach coord-box");
  assert.equal(verdict.detail,
    "This phone can't reach the relay service at all. Check this phone's internet connection. Saved sessions and queued actions were not opened or sent.");
  const html = blocked.renderPhoneBlockedCard(verdict, { esc });
  assert.ok(html.includes("This phone can't reach the relay service at all."));
  assert.match(html, /data-phone-blocked-kind="unreachable"/);
});

test('absent, skipped and pending edgeCheck keep today\'s unreachable copy exactly', () => {
  for (const edgeCheck of [undefined, null, 'skipped', 'pending']) {
    const verdict = verdictFor(Object.assign({ edgeCheck }, TRANSPORT));
    assert.equal(verdict.kind, 'unreachable', `edgeCheck=${String(edgeCheck)}`);
    assert.equal(verdict.chip, "Can't reach", `edgeCheck=${String(edgeCheck)}`);
    assert.equal(verdict.detail, OLD_UNREACHABLE_DETAIL, `edgeCheck=${String(edgeCheck)}`);
    const html = blocked.renderPhoneBlockedCard(verdict, { esc });
    assert.ok(html.includes(OLD_UNREACHABLE_DETAIL), `edgeCheck=${String(edgeCheck)}: the old detail is rendered verbatim`);
    assert.ok(!html.includes('relay service is up'), `edgeCheck=${String(edgeCheck)}: no relay-refusal copy`);
    assert.ok(!html.includes("can't reach the relay service"), `edgeCheck=${String(edgeCheck)}: no relay-silent copy`);
  }
});

test('the 5xx branch and the restarting sub-branch ignore edgeCheck', () => {
  const five = verdictFor({ httpStatus: 500, transientAuth: null, edgeCheck: 'edge_answers' });
  assert.equal(five.kind, 'unreachable');
  assert.equal(five.detail, OLD_UNREACHABLE_DETAIL);

  const restarting = verdictFor(Object.assign({ privateScopeError: 'machine_restarting', edgeCheck: 'edge_answers' }, TRANSPORT));
  assert.equal(restarting.kind, 'restarting');
  assert.equal(restarting.detail, 'Reconnecting automatically. Your pairing is kept.');
});

test('a relay_refused verdict with no reachability module still renders a card', () => {
  const verdict = verdictFor(Object.assign({ edgeCheck: 'edge_answers' }, TRANSPORT));
  const saved = globalThis.CTMReachabilityNotice;
  try {
    delete globalThis.CTMReachabilityNotice;
    const html = blocked.renderPhoneBlockedCard(verdict, { esc });
    assert.match(html, /data-phone-blocked-kind="relay_refused"/);
    assert.ok(html.includes(verdict.title), 'the verdict title is the fallback');
    assert.ok(html.includes(verdict.detail));
  } finally {
    globalThis.CTMReachabilityNotice = saved;
  }
});

// ── wiring: app.js hands the classifier the probe, once per episode ───────────────────────────
test('wiring: app.js passes edgeCheck and arms the module probe on a transport hold', () => {
  assert.match(APP_SOURCE, /edgeCheck: state\.edgeCheck/, 'the verdict evidence carries the probe verdict');
  assert.match(APP_SOURCE, /if \(state\.transientAuth\.transport\) globalThis\.CTMReachabilityNotice\?\.armEdgeCheckOnTransportFailure\?\.\(/, 'a transport hold arms the module probe');
  assert.match(APP_SOURCE, /state\.edgeCheck = null;/, 'a read that succeeded ends the episode');
});
