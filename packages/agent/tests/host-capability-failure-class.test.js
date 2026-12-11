'use strict';

// `FailureClass.HOST_CAPABILITY` — stop blaming the model for the host.
//
// Covers:
//   A tool result carrying failure_class:'host_capability_unavailable'
//          (and the 'browser_not_installed' variant) classifies as
//          FailureClass.HOST_CAPABILITY, never 'tool_runtime'.
//   A permission-shaped failure still classifies TOOL_PERMISSION, and
//          an ordinary error still classifies TOOL_RUNTIME (no regression).
//   Event-reconciler does not count a HOST_CAPABILITY event as a work
//          failure, and the gap is still reported (as `capabilityGaps`).
//   An LSP server marked `_broken` is reflected as `lsp.<id>` with
//          state 'unavailable' in knownCapabilities().

const test = require('node:test');
const { before, after } = require('node:test');
const assert = require('node:assert/strict');

const {
  EventName,
  EventStatus,
  FailureClass,
  Confidence,
  classifyToolFailure,
  createLaneEvent,
} = require('../coding/lane-events');
const { reconcileEvents } = require('../coding/event-reconciler');

// host-capabilities.js snapshots MEMDA_CAPABILITY_TRUTH into a top-level
// const at require time, so this must be set BEFORE the first (lazy)
// `require('../coding/host-capabilities')` below, and restored after --
// per house rules, never set at module top level. The failure class needs capability
// truth deterministically ON regardless of ambient environment, since a
// disabled host reports every capability 'available' unconditionally.
let _originalCapabilityTruthEnv;
before(() => {
  _originalCapabilityTruthEnv = process.env.MEMDA_CAPABILITY_TRUTH;
  delete process.env.MEMDA_CAPABILITY_TRUTH;
});
after(() => {
  if (_originalCapabilityTruthEnv === undefined) delete process.env.MEMDA_CAPABILITY_TRUTH;
  else process.env.MEMDA_CAPABILITY_TRUTH = _originalCapabilityTruthEnv;
});

// ── tool-result failure classes ──────────────────────────────────────

test('host_capability_unavailable tool result classifies as HOST_CAPABILITY, not tool_runtime', () => {
  const result = { ok: false, error: 'chrome unusable', failure_class: 'host_capability_unavailable' };
  const cls = classifyToolFailure(result, new Error('chrome unusable'));
  assert.equal(cls, FailureClass.HOST_CAPABILITY);
  assert.notEqual(cls, FailureClass.TOOL_RUNTIME);
});

test('browser_not_installed tool result classifies as HOST_CAPABILITY, not tool_runtime', () => {
  const result = { ok: false, error: 'no browser found', failure_class: 'browser_not_installed' };
  const cls = classifyToolFailure(result);
  assert.equal(cls, FailureClass.HOST_CAPABILITY);
  assert.notEqual(cls, FailureClass.TOOL_RUNTIME);
});

test('a lane event built from a host_capability_unavailable result carries failureClass host_capability', () => {
  const result = { ok: false, error: 'chrome unusable', failure_class: 'host_capability_unavailable' };
  const event = createLaneEvent({
    name: EventName.TOOL_FAILED,
    sessionId: 's1',
    reason: result.error,
    failureClass: classifyToolFailure(result, new Error(result.error)),
  });
  assert.equal(event.failureClass, FailureClass.HOST_CAPABILITY);
  assert.equal(event.status, EventStatus.BLOCKED);
});

// One-line revert that makes the host-capability case fail: change the rule-1 branch in
// classifyToolFailure() (packages/agent/coding/lane-events.js) from
//   `if (HOST_CAPABILITY_RESULT_CLASSES.has(failureClassValue)) return FailureClass.HOST_CAPABILITY;`
// to
//   `if (false) return FailureClass.HOST_CAPABILITY;`
// (or simply delete that branch) -- both host-capability tests above then observe
// FailureClass.TOOL_RUNTIME instead and fail.

// ── the no-regression case ──────────────────────────────────────────────────

test("a permission-shaped error still classifies TOOL_PERMISSION", () => {
  const cls = classifyToolFailure(null, new Error('Permission denied: user declined'));
  assert.equal(cls, FailureClass.TOOL_PERMISSION);
});

test("result.requires_permission === true still classifies TOOL_PERMISSION", () => {
  const result = { ok: false, error: 'blocked', requires_permission: true };
  const cls = classifyToolFailure(result, new Error('blocked'));
  assert.equal(cls, FailureClass.TOOL_PERMISSION);
});

test("an ordinary error (no failure_class, no permission wording) still classifies TOOL_RUNTIME", () => {
  const cls = classifyToolFailure(null, new Error('ENOENT: no such file or directory'));
  assert.equal(cls, FailureClass.TOOL_RUNTIME);
});

test("a result with no failure_class and no err falls through to TOOL_RUNTIME", () => {
  const cls = classifyToolFailure({ ok: false, error: 'boom' });
  assert.equal(cls, FailureClass.TOOL_RUNTIME);
});

// ── capability gaps in event reconciliation ──────────────────────────

test('a HOST_CAPABILITY event is not counted as a work failure, but is reported as a capability gap', () => {
  const hostCapEvent = createLaneEvent({
    id: 'hc-1',
    seq: 1,
    name: EventName.TOOL_FAILED,
    sessionId: 's1',
    failureClass: FailureClass.HOST_CAPABILITY,
    reason: 'chrome unusable',
    confidence: Confidence.HIGH,
  });
  const ordinaryFailure = createLaneEvent({
    id: 'tr-1',
    seq: 2,
    name: EventName.TOOL_FAILED,
    sessionId: 's1',
    failureClass: FailureClass.TOOL_RUNTIME,
    reason: 'boom',
    confidence: Confidence.HIGH,
  });

  const state = reconcileEvents([hostCapEvent, ordinaryFailure]);

  // Half 1: not counted as a work failure.
  assert.equal(state.failures.some((e) => e.id === 'hc-1'), false);
  // The ordinary failure is unaffected -- still counted.
  assert.equal(state.failures.some((e) => e.id === 'tr-1'), true);

  // Half 2: the gap is not lost -- it is reported separately.
  assert.equal(Array.isArray(state.capabilityGaps), true);
  assert.equal(state.capabilityGaps.some((e) => e.id === 'hc-1'), true);
  assert.equal(state.capabilityGaps.some((e) => e.id === 'tr-1'), false);
});

// ── LSP capability reporting ───────────────────────────────────────

test('an LSP server marked _broken is reflected as lsp.<id> unavailable in knownCapabilities()', async () => {
  // Required lazily, same as production call sites, so this test exercises
  // the real lazy-require wiring between lsp-client.js and
  // host-capabilities.js rather than a mock of it.
  const { LSPManager } = require('../tools/lsp-client');
  const { SERVERS } = require('../tools/lsp-servers');
  const hostCapabilities = require('../coding/host-capabilities');

  const server = SERVERS.typescript;
  assert.ok(server, 'lsp-servers.js should define a typescript server');
  const capabilityId = `lsp.${server.id}`;

  // Sanity: before marking broken, the capability is not unavailable.
  const before = await hostCapabilities.getCapability(capabilityId, { force: true });
  assert.equal(before.state, 'available');

  const mgr = new LSPManager({ cwd: '/tmp' });
  const key = `${server.id}:/tmp`;
  assert.equal(mgr._broken.has(key), false);

  // Exercise the single reporting hook exactly as every `_spawnClient()`
  // call site now does (see packages/agent/tools/lsp-client.js _markBroken()).
  mgr._markBroken(server, key);

  // _markBroken's own capability refresh is fire-and-forget (by design --
  // it must never block LSP spawn logic), so force+await the same refresh
  // here directly rather than racing that background promise.
  await hostCapabilities.getCapability(capabilityId, { force: true });

  // `_broken`'s existing skip logic is untouched.
  assert.equal(mgr._broken.has(key), true);

  const known = hostCapabilities.knownCapabilities();
  const entry = known.find((c) => c.id === capabilityId);
  assert.ok(entry, `${capabilityId} should be a known capability`);
  assert.equal(entry.verdict.state, 'unavailable');

  const { isLspServerBroken } = require('../tools/lsp-client');
  assert.equal(isLspServerBroken(server.id), true);
});

// ── the GitHub host-capability rule ──────────────────────────
//
// The GitHub read family RETURNS `{ok:false, error:{code,message}}` (github/tools.js) and also
// carries `failure_class:'host_capability_unavailable'` for the host codes. The rule below is the
// classifier the stream-processor asks, and it is deliberately narrower than the shared one: it
// answers ONLY for the six exact GitHub tool names, and ONLY from a TYPED code — so it works on a
// bare envelope that carries no `failure_class`, and a generic error string can never qualify.

const {
  githubHostCapabilityCode,
  isGithubHostCapabilityFailure,
  GITHUB_TOOL_NAMES,
  GITHUB_HOST_CAPABILITY_CODES,
} = require('../github/capabilities');

const GITHUB_TOOL_NAMES_UNDER_TEST = [
  'memda_github_accounts', 'memda_github_read', 'memda_github_search',
  'github_accounts', 'github_read', 'github_search',
];

test('every exact GitHub tool name classifies each host code from a bare result envelope', () => {
  assert.deepEqual([...GITHUB_TOOL_NAMES].sort(), [...GITHUB_TOOL_NAMES_UNDER_TEST].sort());
  for (const name of GITHUB_TOOL_NAMES_UNDER_TEST) {
    for (const code of GITHUB_HOST_CAPABILITY_CODES) {
      assert.equal(
        githubHostCapabilityCode(name, { ok: false, error: { code, message: 'fixed' } }, null),
        code,
        `${name} + ${code}`,
      );
      assert.equal(isGithubHostCapabilityFailure(name, { ok: false, error: { code } }, null), true);
    }
  }
});

test('a THROWN GitHub host error carries its code on err.code', () => {
  for (const code of GITHUB_HOST_CAPABILITY_CODES) {
    const thrown = Object.assign(new Error('raw child output that must never be classified by text'), { code });
    assert.equal(githubHostCapabilityCode('github_read', null, thrown), code);
  }
});

test('resource, scope, identity and caller codes are NOT host signals', () => {
  for (const code of [
    'repo_forbidden', 'scope_required', 'resource_not_found',
    'account_required', 'account_unknown', 'account_disabled', 'account_machine_mismatch',
    'reconnect_required', 'github_config_conflict', 'invalid_argument', 'ok',
  ]) {
    assert.equal(
      githubHostCapabilityCode('github_read', { ok: false, error: { code, message: 'x' } }, null),
      null,
      `${code} must stay a resource/identity/caller failure, never a host failure`,
    );
  }
});

test('a generic error string never qualifies — the code must be TYPED', () => {
  // A string `error` field is the ordinary soft-failure shape; it is not a typed code.
  assert.equal(githubHostCapabilityCode('github_read', { ok: false, error: 'cli_missing' }, null), null);
  // ...and a message that merely MENTIONS the code is never matched by regex.
  assert.equal(githubHostCapabilityCode('github_read', null, new Error('cli_missing: no native gh qualified')), null);
  assert.equal(githubHostCapabilityCode('github_read', { ok: false, error: { code: 'CLI_MISSING' } }, null), null);
  assert.equal(githubHostCapabilityCode('github_read', { ok: false, error: { code: 42 } }, null), null);
});

test('a non-GitHub tool never classifies, whatever code it carries', () => {
  for (const name of ['browser_screenshot', 'read_file', 'github_read_extra', 'memda_github', '']) {
    assert.equal(githubHostCapabilityCode(name, { ok: false, error: { code: 'cli_missing' } }, null), null, name);
    assert.equal(isGithubHostCapabilityFailure(name, { ok: false, error: { code: 'cli_missing' } }, null), false, name);
  }
});

test('the GitHub rule is ADDITIVE — it never widens the shared classifier', () => {
  // The bare envelope carries no failure_class, so the shared classifier still says TOOL_RUNTIME:
  // that is exactly why stream-processor.js asks the GitHub classifier instead of loosening this.
  assert.equal(
    classifyToolFailure({ ok: false, error: { code: 'cli_missing', message: 'x' } }, null),
    FailureClass.TOOL_RUNTIME,
  );
  // And the shape github/tools.js really emits for a host code is classified as HOST_CAPABILITY by
  // both paths, so the two agree wherever both apply.
  const emitted = { ok: false, error: { code: 'cli_missing', message: 'x' }, failure_class: 'host_capability_unavailable' };
  assert.equal(classifyToolFailure(emitted, null), FailureClass.HOST_CAPABILITY);
  assert.equal(githubHostCapabilityCode('github_read', emitted, null), 'cli_missing');
});
