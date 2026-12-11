'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const {
  authorize,
  getHttpAuthRule,
  getWsAuthRule,
  listWsAuthRules,
} = require('../lib/auth-rules');
const loopback = {
  authenticated: true,
  isLoopback: true,
  scopes: new Set(['read', 'respond', 'create', 'admin', 'sync']),
  stepUpFresh: true,
};
const readRemote = {
  authenticated: true,
  isLoopback: false,
  scopes: new Set(['read']),
  stepUpFresh: false,
};
const respondRemote = {
  authenticated: true,
  isLoopback: false,
  scopes: new Set(['read', 'respond']),
  stepUpFresh: false,
};
const adminRemote = {
  authenticated: true,
  isLoopback: false,
  scopes: new Set(['admin', 'read', 'respond', 'create']),
  stepUpFresh: false,
};
const syncRemote = {
  authenticated: true,
  isLoopback: false,
  scopes: new Set(['sync']),
  stepUpFresh: false,
};
const freshRespondRemote = {
  authenticated: true,
  isLoopback: false,
  scopes: new Set(['read', 'respond']),
  stepUpFresh: true,
};
// lib/api/setup.js registers GET /api/setup/plugins (the plugin-host status + auth
// methods + tool-risk list) and GET /api/setup/detected-credentials (masked detector results).
// Neither matched a row — the setup GET regex's `detect-[^/]+` does not cover
// `detected-credentials` and nothing covers `plugins` — so a non-loopback caller got 403
// auth_rule_missing. Both carry the same read-only, non-mutating posture as their siblings.
test('the plugin-host read surfaces have explicit read rows', () => {
  for (const p of ['/api/setup/plugins', '/api/setup/detected-credentials']) {
    const rule = getHttpAuthRule('GET', p);
    assert.notEqual(rule, null, `${p} has no auth rule (403 auth_rule_missing for non-loopback)`);
    assert.equal(rule.scope, 'read', p);
    assert.equal(rule.mutation, false, p);
  }
});
test('HTTP registry classifies representative read/create/admin routes', () => {
  assert.equal(getHttpAuthRule('GET', '/api/services/status').scope, 'read');
  assert.equal(getHttpAuthRule('GET', '/api/path-suggest').scope, 'read');
  assert.equal(getHttpAuthRule('POST', '/api/path-status').scope, 'read');
  assert.equal(getHttpAuthRule('GET', '/api/instance/manifest').scope, 'read');
  assert.equal(getHttpAuthRule('GET', '/api/instance/manifest').stepUp, 'never');
  assert.equal(getHttpAuthRule('GET', '/api/instance/sync-status').scope, 'read');
  assert.equal(getHttpAuthRule('GET', '/api/instance/sync-status').stepUp, 'never');
  assert.equal(getHttpAuthRule('GET', '/api/instance/hosted-readiness').scope, 'read');
  assert.equal(getHttpAuthRule('GET', '/api/instance/workspace-bindings').scope, 'read');
  assert.equal(getHttpAuthRule('GET', '/api/instance/local-edge/status').scope, 'read');
  assert.equal(getHttpAuthRule('GET', '/api/instance/security-status').scope, 'read');
  assert.equal(getHttpAuthRule('GET', '/api/instance/deployment-plan').scope, 'read');
  assert.equal(getHttpAuthRule('GET', '/api/instance/update-gate').scope, 'read');
  assert.equal(getHttpAuthRule('GET', '/api/setup/network').scope, 'admin');
  assert.equal(getHttpAuthRule('GET', '/api/setup/network/microsoft-dev-tunnel/probe').scope, 'admin');
  assert.equal(getHttpAuthRule('POST', '/api/setup/network/tailscale-auto').scope, 'admin');
  assert.equal(getHttpAuthRule('POST', '/api/setup/network/tailscale-auto').stepUp, 'remote');
  assert.equal(getHttpAuthRule('POST', '/api/setup/network/cloudflare-auto').scope, 'admin');
  assert.equal(getHttpAuthRule('POST', '/api/setup/network/cloudflare-auto').stepUp, 'remote');
  assert.equal(getHttpAuthRule('GET', '/api/models/workflows').scope, 'read');
  assert.equal(getHttpAuthRule('PUT', '/api/models/workflows').scope, 'admin');
  assert.equal(getHttpAuthRule('PUT', '/api/models/workflows').stepUp, 'remote');
  assert.equal(getHttpAuthRule('POST', '/api/models/workflows/wf_test/runs').scope, 'admin');
  assert.equal(getHttpAuthRule('POST', '/api/models/workflow-runs/run_test/abort').stepUp, 'remote');
  assert.equal(getHttpAuthRule('GET', '/api/memda/repair/status').scope, 'read');
  assert.equal(getHttpAuthRule('POST', '/api/memda/repair/start').scope, 'admin');
  assert.equal(getHttpAuthRule('POST', '/api/memda/repair/start').mutation, true);
  assert.equal(getHttpAuthRule('POST', '/api/memda/repair/start').stepUp, 'remote');
  assert.equal(getHttpAuthRule('POST', '/api/memda/repair/dismiss').scope, 'admin');
  assert.equal(getHttpAuthRule('POST', '/api/setup/network/microsoft-dev-tunnel/start').scope, 'admin');
  assert.equal(getHttpAuthRule('POST', '/api/setup/network/microsoft-dev-tunnel/start').stepUp, 'remote');
  assert.equal(getHttpAuthRule('POST', '/api/setup/network/microsoft-dev-tunnel/login').scope, 'admin');
  assert.equal(getHttpAuthRule('POST', '/api/setup/network/microsoft-dev-tunnel/stop').scope, 'admin');
  assert.equal(getHttpAuthRule('POST', '/api/setup/network/microsoft-dev-tunnel/traffic/clear').scope, 'admin');
  assert.equal(getHttpAuthRule('POST', '/api/auth/device-claims').loopbackOnly, true);
  assert.equal(getHttpAuthRule('PATCH', '/api/auth/device-claims/claim-1').loopbackOnly, true);
  assert.equal(getHttpAuthRule('GET', '/api/auth/devices').loopbackOnly, true);
  assert.equal(getHttpAuthRule('POST', '/api/diagnostics/test/pairable-origins').loopbackOnly, true);
  assert.equal(getHttpAuthRule('DELETE', '/api/diagnostics/test/pairable-origins').loopbackOnly, true);
  assert.equal(getHttpAuthRule('POST', '/api/auth/device-duplicates/revoke').loopbackOnly, true);
  assert.equal(getHttpAuthRule('POST', '/api/auth/ws-ticket').scope, 'read');
  assert.equal(getHttpAuthRule('POST', '/api/auth/ws-ticket').stepUp, 'never');
  assert.equal(getHttpAuthRule('POST', '/api/auth/begin-step-up').stepUp, 'never');
  assert.equal(getHttpAuthRule('POST', '/api/auth/finish-step-up').stepUp, 'never');
  assert.equal(getHttpAuthRule('POST', '/api/auth/register-passkey').stepUp, 'remote');
  assert.equal(getHttpAuthRule('POST', '/api/auth/revoke-self').stepUp, 'remote');
  assert.equal(getHttpAuthRule('GET', '/api/push/vapid-public-key').scope, 'read');
  assert.equal(getHttpAuthRule('POST', '/api/push/subscribe').scope, 'respond');
  assert.equal(getHttpAuthRule('POST', '/api/push/subscribe').stepUp, 'remote');
  assert.equal(getHttpAuthRule('PUT', '/api/push/settings').stepUp, 'remote');
  assert.equal(getHttpAuthRule('GET', '/api/push/settings').scope, 'read');
  assert.equal(getHttpAuthRule('GET', '/api/phone/health').scope, 'read');
  assert.equal(getHttpAuthRule('GET', '/api/phone/health').stepUp, 'never');
  assert.equal(getHttpAuthRule('GET', '/api/phone/admin-health').scope, 'admin');
  assert.equal(getHttpAuthRule('GET', '/api/phone/admin-health').loopbackOnly, true);
  assert.equal(getHttpAuthRule('POST', '/api/push/test').scope, 'respond');
  assert.equal(getHttpAuthRule('DELETE', '/api/auth/devices/device-1').loopbackOnly, true);
  assert.equal(getHttpAuthRule('GET', '/api/auth/audit').loopbackOnly, true);
  assert.equal(getHttpAuthRule('GET', '/api/sessions/standup').scope, 'read');
  assert.equal(getHttpAuthRule('GET', '/api/session/prompts').scope, 'read');
  assert.equal(getHttpAuthRule('GET', '/api/session/prompts').stepUp, 'never');
  assert.equal(getHttpAuthRule('GET', '/api/session/message-content').scope, 'read');
  assert.equal(getHttpAuthRule('GET', '/api/session/message-content').stepUp, 'never');
  assert.equal(getHttpAuthRule('GET', '/api/session/runtime-diagnostics').scope, 'read');
  assert.equal(getHttpAuthRule('GET', '/api/session/runtime-diagnostics').stepUp, 'never');
  assert.equal(getHttpAuthRule('GET', '/api/diagnostics/terminal-activation'), null);
  assert.equal(getHttpAuthRule('GET', '/api/diagnostics/uploads').scope, 'read');
  assert.equal(getHttpAuthRule('GET', '/api/diagnostics/uploads').stepUp, 'never');
  // the frame-receipt exit
  // counters readout is a read, non-mutation, never-step-up rule -- same shape as uploads above.
  assert.equal(getHttpAuthRule('GET', '/api/diagnostics/receipt-exits').scope, 'read');
  assert.equal(getHttpAuthRule('GET', '/api/diagnostics/receipt-exits').stepUp, 'never');
  assert.equal(getHttpAuthRule('GET', '/api/diagnostics/perf-summary').scope, 'read');
  assert.equal(getHttpAuthRule('POST', '/api/diagnostics/test/db-owner-wedge').scope, 'write');
  assert.equal(getHttpAuthRule('POST', '/api/diagnostics/test/db-owner-wedge').loopbackOnly, true);
  // the image-ref row is session-scoped in its path (so it forwards for a MIRROR session) and carries the
  // peerControl flag; the singular /api/session/image-refs path has NO such row any more — it falls to
  // the /api/session/ catch-all (admin + remote step-up), which is not the old tuple.
  assert.equal(getHttpAuthRule('POST', '/api/sessions/ctm-1/image-refs').scope, 'respond');
  assert.equal(getHttpAuthRule('POST', '/api/sessions/ctm-1/image-refs').stepUp, 'never');
  assert.equal(getHttpAuthRule('POST', '/api/sessions/ctm-1/image-refs').peerControl, true);
  const legacyImageRefsRule = getHttpAuthRule('POST', '/api/session/image-refs');
  assert.equal(legacyImageRefsRule.scope, 'admin', 'the singular path is no longer the respond/no-step-up row');
  assert.equal(legacyImageRefsRule.stepUp, 'remote');
  assert.equal(!!legacyImageRefsRule.peerControl, false, 'the singular path is not a peerControl row');
  assert.equal(getHttpAuthRule('POST', '/api/sessions/ai-search').scope, 'read');
  assert.equal(getHttpAuthRule('GET', '/api/ctm/session-memory/search').scope, 'read');
  // the hub forwards a
  // session-memory read to the member that OWNS the session, so the two read GETs admit the peer
  // bearer; `health` reports the ANSWERING machine's own tables and stays unflagged — the old
  // combined regex is split, not widened. Scope/mutation/step-up are unchanged on all three.
  assert.equal(getHttpAuthRule('GET', '/api/ctm/session-memory/context').peerControl, true);
  assert.equal(getHttpAuthRule('GET', '/api/ctm/session-memory/search').peerControl, true);
  assert.equal(getHttpAuthRule('GET', '/api/ctm/session-memory/context').scope, 'read');
  assert.equal(getHttpAuthRule('GET', '/api/ctm/session-memory/search').scope, 'read');
  assert.equal(getHttpAuthRule('GET', '/api/ctm/session-memory/context').stepUp, 'never');
  assert.equal(getHttpAuthRule('GET', '/api/ctm/session-memory/context').mutation, false);
  const sessionMemoryHealth = getHttpAuthRule('GET', '/api/ctm/session-memory/health');
  assert.equal(sessionMemoryHealth.scope, 'read');
  assert.equal(sessionMemoryHealth.stepUp, 'never');
  assert.equal(!!sessionMemoryHealth.peerControl, false, 'health is not a peerControl row (split)');
  assert.equal(getHttpAuthRule('GET', '/api/sessions/ctm-1/messages/range').scope, 'read');
  assert.equal(getHttpAuthRule('GET', '/api/sessions/ctm-1/messages/range').stepUp, 'never');
  assert.equal(getHttpAuthRule('POST', '/api/ctm/session-memory/context-pack').scope, 'read');
  assert.equal(getHttpAuthRule('POST', '/api/ctm/session-memory/message-index/backfill').scope, 'admin');
  // usage-ledger read model: the session usage page and its raw call page are
  // plain reads; the local re-ingest trigger is an admin mutation that skips step-up.
  assert.equal(getHttpAuthRule('GET', '/api/sessions/s-1/usage').scope, 'read');
  assert.equal(getHttpAuthRule('GET', '/api/sessions/s-1/usage').mutation, false);
  assert.equal(getHttpAuthRule('GET', '/api/sessions/s-1/usage').stepUp, 'never');
  assert.equal(getHttpAuthRule('GET', '/api/sessions/s-1/usage/calls').scope, 'read');
  assert.equal(getHttpAuthRule('GET', '/api/sessions/s-1/usage/calls').mutation, false);
  assert.equal(getHttpAuthRule('GET', '/api/sessions/s-1/usage/calls').stepUp, 'never');
  assert.equal(getHttpAuthRule('POST', '/api/usage/backfill').scope, 'admin');
  assert.equal(getHttpAuthRule('POST', '/api/usage/backfill').mutation, true);
  assert.equal(getHttpAuthRule('POST', '/api/usage/backfill').stepUp, 'never');
  assert.equal(getHttpAuthRule('GET', '/api/skills/autocomplete').scope, 'read');
  assert.equal(getHttpAuthRule('GET', '/api/skills/resolve-intent').scope, 'read');
  assert.equal(getHttpAuthRule('POST', '/api/copilot/chat').scope, 'respond');
  assert.equal(getHttpAuthRule('POST', '/api/mobile/attachments/upload').scope, 'respond');
  assert.equal(getHttpAuthRule('POST', '/api/mobile/attachments/upload').stepUp, 'never');
  assert.equal(getHttpAuthRule('POST', '/api/queues').scope, 'respond');
  assert.equal(getHttpAuthRule('POST', '/api/queues').stepUp, 'never');
  assert.equal(getHttpAuthRule('POST', '/api/queues/session-running/next').scope, 'respond');
  assert.equal(getHttpAuthRule('POST', '/api/queues/session-running/next').stepUp, 'never');
  assert.equal(getHttpAuthRule('PUT', '/api/queue-draft/session-running').scope, 'respond');
  assert.equal(getHttpAuthRule('PUT', '/api/queue-draft/session-running').stepUp, 'never');
  assert.equal(getHttpAuthRule('GET', '/api/runtime/registry').scope, 'read');
  assert.equal(getHttpAuthRule('GET', '/api/runtime/context').scope, 'read');
  assert.equal(getHttpAuthRule('GET', '/api/runtime/lineage').scope, 'read');
  assert.equal(getHttpAuthRule('POST', '/api/runtime/dev/approvals').scope, 'admin');
  assert.equal(getHttpAuthRule('POST', '/api/runtime/dev/approvals').loopbackOnly, true);
  assert.equal(getHttpAuthRule('POST', '/api/runtime/dev/events').scope, 'admin');
  assert.equal(getHttpAuthRule('POST', '/api/runtime/dev/events').loopbackOnly, true);
  assert.equal(getHttpAuthRule('POST', '/api/prompts').scope, 'admin');
  assert.equal(getHttpAuthRule('POST', '/api/images/upload').scope, 'admin');
  assert.equal(getHttpAuthRule('POST', '/api/images/upload').stepUp, 'remote');
  assert.equal(getHttpAuthRule('POST', '/api/worktrees/create').scope, 'create');
  assert.equal(getHttpAuthRule('POST', '/api/sessions/source-1/best-of').scope, 'create');
  assert.equal(getHttpAuthRule('POST', '/api/sessions/source-1/best-of').stepUp, 'remote');
  assert.equal(getHttpAuthRule('GET', '/api/sessions/source-1/best-of').scope, 'read');
  assert.equal(getHttpAuthRule('GET', '/api/best-of/group-1').scope, 'read');
  assert.equal(getHttpAuthRule('POST', '/api/best-of/group-1/refresh').scope, 'read');
  assert.equal(getHttpAuthRule('POST', '/api/best-of/group-1/pick').scope, 'respond');
  assert.equal(getHttpAuthRule('POST', '/api/sessions/abc123/attention-dismiss').scope, 'respond');
  assert.equal(getHttpAuthRule('POST', '/api/sessions/abc123/attention-dismiss').stepUp, 'never');
  assert.equal(getHttpAuthRule('POST', '/api/sessions/abc123/interrupt').scope, 'respond');
  assert.equal(getHttpAuthRule('POST', '/api/sessions/abc123/interrupt').stepUp, 'remote');
  for (const action of ['workflow-match', 'workflow-route', 'workflow-outcome']) {
    assert.equal(getHttpAuthRule('POST', `/api/sessions/abc123/${action}`).scope, 'respond');
    assert.equal(getHttpAuthRule('POST', `/api/sessions/abc123/${action}`).stepUp, 'never');
  }
  assert.equal(getHttpAuthRule('GET', '/api/worktrees/create-jobs/11111111-2222-4333-8444-555555555555').scope, 'read');
  assert.equal(getHttpAuthRule('POST', '/api/worktrees/create-jobs/11111111-2222-4333-8444-555555555555/cancel').scope, 'admin');
  assert.equal(getHttpAuthRule('POST', '/api/sessions/rename').scope, 'respond');
  assert.equal(getHttpAuthRule('POST', '/api/sessions/rename').stepUp, 'never');
  assert.equal(getHttpAuthRule('POST', '/api/sessions/repoint').scope, 'admin');
  assert.equal(getHttpAuthRule('POST', '/api/sessions/repoint').stepUp, 'remote');
  assert.equal(getHttpAuthRule('POST', '/api/instance/update/apply').scope, 'admin');
  assert.equal(getHttpAuthRule('POST', '/api/instance/update/apply').stepUp, 'remote');
  assert.equal(getHttpAuthRule('POST', '/api/instance/migrate/import').scope, 'admin');
  assert.equal(getHttpAuthRule('POST', '/api/providers/codex/login').scope, 'admin');
  assert.equal(getHttpAuthRule('POST', '/api/providers/codex/login').stepUp, 'remote');
  // the code-return twin carries the same admin scope + remote step-up.
  assert.equal(getHttpAuthRule('POST', '/api/providers/claude/login/code').scope, 'admin');
  assert.equal(getHttpAuthRule('POST', '/api/providers/claude/login/code').stepUp, 'remote');
  assert.equal(getHttpAuthRule('GET', '/api/sync/outbox').scope, 'sync');
  assert.equal(getHttpAuthRule('GET', '/api/sync/outbox').stepUp, 'never');
  assert.equal(getHttpAuthRule('GET', '/api/sync/manifest').scope, 'sync');
  assert.equal(getHttpAuthRule('GET', '/api/sync/manifest').stepUp, 'never');
  assert.equal(getHttpAuthRule('POST', '/api/sync/outbox/ack').scope, 'sync');
  assert.equal(getHttpAuthRule('POST', '/api/sync/outbox/ack').stepUp, 'never');
  assert.equal(getHttpAuthRule('POST', '/api/sync/apply').scope, 'sync');
  assert.equal(getHttpAuthRule('POST', '/api/sync/apply').stepUp, 'never');
  assert.equal(getHttpAuthRule('POST', '/api/sync/purge').scope, 'sync');
  assert.equal(getHttpAuthRule('POST', '/api/sync/purge').stepUp, 'never');
  assert.equal(getHttpAuthRule('POST', '/api/sync/resync').scope, 'sync');
  assert.equal(getHttpAuthRule('POST', '/api/sync/resync').stepUp, 'never');
  assert.equal(getHttpAuthRule('POST', '/api/sync/handoff/session-1/accept').scope, 'admin');
  assert.equal(getHttpAuthRule('POST', '/api/sync/handoff/session-1/accept').stepUp, 'remote');
  assert.equal(getHttpAuthRule('POST', '/api/restart/ctm').scope, 'admin');
  assert.equal(getHttpAuthRule('POST', '/api/restart/ctm').stepUp, 'never');
  assert.equal(getHttpAuthRule('POST', '/api/restart/memda').stepUp, 'remote');
  assert.equal(getHttpAuthRule('POST', '/api/start/memda').stepUp, 'remote');
  assert.equal(getHttpAuthRule('POST', '/api/stop/memda').stepUp, 'remote');
});
test('HTTP registry classifies the lead-model switch like the WS model-change it replaces', () => {
  const wsRule = getWsAuthRule('model-change');
  const post = getHttpAuthRule('POST', '/api/sessions/s-1/lead-model');
  assert.equal(post.scope, wsRule.scope);
  assert.equal(post.mutation, true);
  assert.equal(post.stepUp, wsRule.stepUp);
  assert.equal(getHttpAuthRule('GET', '/api/sessions/s-1/lead-model/request').scope, 'read');
  const options = getHttpAuthRule('GET', '/api/sessions/s-1/lead-model/options'); // the Lead tab rows
  assert.equal(options.scope, 'read');
  assert.equal(options.mutation, false);
  assert.equal(authorize(readRemote, options).ok, true);
  assert.equal(getHttpAuthRule('POST', '/api/sessions/s-1/lead-model/options').scope, 'admin', 'only the GET is a plain read');
  const cancel = getHttpAuthRule('DELETE', '/api/sessions/s-1/lead-model/request');
  assert.equal(cancel.scope, 'admin');
  assert.equal(cancel.stepUp, 'remote');
  assert.equal(authorize(readRemote, post).code, 'insufficient_scope');
  assert.equal(authorize(readRemote, getHttpAuthRule('GET', '/api/sessions/s-1/lead-model/request')).ok, true);
});
test('HTTP registry gives delegate-prefs writes an explicit admin + step-up rule (a remote phone got 403 auth_rule_missing without one)', () => {
  const put = getHttpAuthRule('PUT', '/api/models/delegate-prefs');
  const del = getHttpAuthRule('DELETE', '/api/models/delegate-prefs/session%3As-1');
  const get = getHttpAuthRule('GET', '/api/models/delegate-prefs');
  for (const rule of [put, del]) {
    assert.ok(rule, 'a rule exists');
    assert.equal(rule.scope, 'admin');
    assert.equal(rule.mutation, true);
    assert.equal(rule.stepUp, 'remote');
    // the hub
    // forwards a write for a BOX-owned session to the box that owns it over the peer bearer, so both
    // write rows declare peerControl now — the flag is the ONLY change (the tuple above is unchanged).
    assert.equal(rule.peerControl, true, 'the box leg is reached by the hub\'s peer bearer');
  }
  assert.equal(getHttpAuthRule('DELETE', '/api/models/delegate-prefs/a/b'), null, 'only one scope key segment');
  assert.equal(get.scope, 'read');
  assert.equal(get.mutation, false);
  assert.equal(authorize(readRemote, get).ok, true);
  assert.equal(authorize(readRemote, put).code, 'insufficient_scope');
  // Step-up removed: a remote admin holding the row scope is authorized
  // without a passkey ceremony, and the retired options change nothing.
  const retired = { enforceStepUp: true };
  assert.equal(authorize(adminRemote, put, retired).ok, true, 'a remote admin no longer needs a step-up');
  assert.equal(authorize(adminRemote, del, retired).ok, true);
  assert.equal(authorize(adminRemote, put, {}).ok, true);
  assert.equal(authorize(loopback, put, retired).ok, true, 'the desktop (loopback) writes keep working');
  assert.equal(authorize(loopback, del, retired).ok, true);
});
test('the box-side delegate-prefs READ is its own peerControl row (above the /api/models catch-all)', () => {
  const read = getHttpAuthRule('GET', '/api/models/delegate-prefs');
  assert.ok(read, 'the box-side read row exists');
  assert.equal(read.path, '/api/models/delegate-prefs', 'an exact row, never the /^\\/api\\/models/ catch-all');
  assert.equal(read.scope, 'read');
  assert.equal(read.mutation, false);
  assert.equal(read.stepUp, 'never');
  assert.equal(read.peerControl, true, 'the box leg is reached by the hub\'s peer bearer');
  // The WRITE on the same path is the same admin + step-up remote row, now ALSO flagged:
  // forwards the write
  // for a box-owned session over the peer bearer, so its tuple is unchanged and only the flag is new.
  const put = getHttpAuthRule('PUT', '/api/models/delegate-prefs');
  assert.equal(put.scope, 'admin');
  assert.equal(put.mutation, true);
  assert.equal(put.stepUp, 'remote');
  assert.equal(put.peerControl, true, 'the write takes the same peer leg as the read above');
  // And the catch-all still answers nothing else in the family with a peer flag.
  assert.notEqual(getHttpAuthRule('GET', '/api/models/providers').peerControl, true);
});
test('request-id draft cancellation has the same finite authorization policy as attachment deletion', () => {
  const { getOwnerActionRule } = require('../lib/owner-action-manifest');
  const pathname = '/api/sessions/session-1/image-drafts';
  const rule = getHttpAuthRule('DELETE', pathname);
  assert.ok(rule, 'the existing request-id cancellation route needs an explicit rule');
  const attachmentRule = getHttpAuthRule('DELETE', pathname + '/attachment-1');
  for (const key of ['scope', 'mutation', 'stepUp', 'loopbackOnly', 'peerControl']) {
    assert.equal(rule[key], attachmentRule[key], key);
  }
  assert.equal(rule.scope, 'respond');
  assert.equal(rule.mutation, true);
  assert.equal(rule.stepUp, 'remote');
  const retired = { enforceStepUp: true };
  assert.equal(authorize({ authenticated: false }, rule, retired).code, 'unauthorized');
  assert.equal(authorize(readRemote, rule, retired).code, 'insufficient_scope');
  assert.equal(authorize(syncRemote, rule, retired).code, 'insufficient_scope');
  // Step-up removed: a scoped remote responder is authorized, no ceremony.
  assert.deepEqual(authorize(respondRemote, rule, retired), { ok: true });
  assert.deepEqual(authorize(freshRespondRemote, rule, retired), { ok: true });
  assert.deepEqual(authorize(loopback, rule, retired), { ok: true });
  assert.equal(getHttpAuthRule('DELETE', pathname + '/attachment-1/extra'), null);
  assert.equal(getHttpAuthRule('PATCH', pathname), null);
  const ownerRule = getOwnerActionRule({ method: 'DELETE', pathname });
  assert.ok(ownerRule, 'the owner-action registry must declare the same existing route');
  assert.equal(ownerRule.scope, 'respond');
  assert.equal(ownerRule.stepUp, getOwnerActionRule({ method: 'DELETE', pathname: pathname + '/attachment-1' }).stepUp);
  assert.equal(ownerRule.ownerAccess, 'human');
  assert.equal(ownerRule.localHumanException, false);
});
test('HTTP registry keeps permission hook helpers loopback-only', () => {
  const rule = getHttpAuthRule('POST', '/api/permissions/memda-check');
  assert.equal(rule.loopbackOnly, true);
  assert.equal(authorize(loopback, rule).ok, true);
  const decision = authorize(adminRemote, rule);
  assert.equal(decision.ok, false);
  assert.equal(decision.code, 'loopback_only');
});
test('HTTP registry protects canonical permission resolution as a stepped-up respond action', () => {
  const rule = getHttpAuthRule('POST', '/api/sessions/session-1/permissions/request-1/resolutions');
  assert.equal(rule.scope, 'respond');
  assert.equal(rule.stepUp, 'remote');
  assert.equal(authorize(readRemote, rule).code, 'insufficient_scope');
});
test('HTTP authorization enforces scopes and default-denies missing rules', () => {
  assert.equal(authorize(readRemote, getHttpAuthRule('GET', '/api/services/status')).ok, true);
  assert.equal(authorize(readRemote, getHttpAuthRule('POST', '/api/sessions/rename')).code, 'insufficient_scope');
  assert.equal(authorize(respondRemote, getHttpAuthRule('POST', '/api/sessions/rename'), { enforceStepUp: true }).ok, true);
  assert.equal(authorize(adminRemote, getHttpAuthRule('POST', '/api/sessions/rename')).ok, true);
  assert.equal(authorize(adminRemote, getHttpAuthRule('POST', '/api/restart/ctm'), { enforceStepUp: true }).ok, true);
  assert.equal(authorize(syncRemote, getHttpAuthRule('GET', '/api/sync/outbox'), { enforceStepUp: true }).ok, true);
  assert.equal(authorize(syncRemote, getHttpAuthRule('GET', '/api/sync/manifest'), { enforceStepUp: true }).ok, true);
  assert.equal(authorize(syncRemote, getHttpAuthRule('POST', '/api/sync/outbox/ack'), { enforceStepUp: true }).ok, true);
  assert.equal(authorize(syncRemote, getHttpAuthRule('POST', '/api/sync/apply'), { enforceStepUp: true }).ok, true);
  assert.equal(authorize(syncRemote, getHttpAuthRule('POST', '/api/sync/purge'), { enforceStepUp: true }).ok, true);
  assert.equal(authorize(syncRemote, getHttpAuthRule('GET', '/api/services/status')).code, 'insufficient_scope');
  assert.equal(authorize(adminRemote, getHttpAuthRule('POST', '/api/sync/apply'), { enforceStepUp: true }).code, 'insufficient_scope');
  assert.equal(authorize(adminRemote, getHttpAuthRule('GET', '/api/not-a-real-route')).code, 'auth_rule_missing');
});
test('WS registry classifies read and mutating messages', () => {
  assert.equal(getWsAuthRule('list').scope, 'read');
  assert.equal(getWsAuthRule('ping').scope, 'read');
  assert.equal(getWsAuthRule('ping').mutation, false);
  assert.equal(getWsAuthRule('subscribe-stream').scope, 'read');
  assert.equal(getWsAuthRule('subscribe-terminal-tail').scope, 'read');
  assert.equal(getWsAuthRule('snapshot').scope, 'read');
  assert.equal(getWsAuthRule('seed-part-ack'), null);
  assert.equal(getWsAuthRule('secondary-snapshot-retry').scope, 'read');
  assert.equal(getWsAuthRule('secondary-snapshot-retry').mutation, false);
  assert.equal(getWsAuthRule('memda-history-request').scope, 'read');
  assert.equal(getWsAuthRule('input').scope, 'respond');
  assert.equal(getWsAuthRule('interrupt-session').scope, 'respond');
  assert.equal(getWsAuthRule('interrupt-session').stepUp, 'remote');
  assert.equal(getWsAuthRule('create').scope, 'create');
  assert.equal(getWsAuthRule('resume-retry').scope, 'admin');
  assert.equal(getWsAuthRule('kill').scope, 'admin');
  // waking an EXISTING session is
  // reply-level — one act, one scope, desktop/phone parity with `session.activate`. The lifecycle
  // neighbours that change identity/launch state stay admin.
  assert.equal(getWsAuthRule('wake').scope, 'respond');
  assert.equal(getWsAuthRule('wake').mutation, true);
  assert.equal(getWsAuthRule('park').scope, 'admin');
  assert.equal(getWsAuthRule('pin').scope, 'admin');
  assert.equal(getWsAuthRule('prewarm').scope, 'admin');
  assert.equal(getWsAuthRule('model-change').scope, 'admin');
});
test('a respond device token wakes over WS; park/kill/model-change still refuse it', () => {
  // a read+respond token is admitted at the scope gate (the wake row keeps stepUp:'remote',
  // so the enforceStepUp path additionally wants freshness — asserted with a fresh token below).
  assert.equal(authorize(respondRemote, getWsAuthRule('wake')).ok, true);
  assert.equal(authorize(freshRespondRemote, getWsAuthRule('wake'), { enforceStepUp: true }).ok, true,
    'a read+respond token with a fresh step-up wakes under enforceStepUp');
  // …but the read-only token is refused, and the admin lifecycle neighbours still refuse respond.
  assert.equal(authorize(readRemote, getWsAuthRule('wake')).code, 'insufficient_scope');
  for (const type of ['park', 'kill', 'model-change']) {
    assert.equal(authorize(respondRemote, getWsAuthRule(type)).code, 'insufficient_scope',
      `${type} still refuses a respond token`);
    assert.equal(getWsAuthRule(type).scope, 'admin', `${type} keeps its admin scope`);
  }
  // A respond token also still cannot reach the caller-parameterised launch (`create`).
  assert.equal(getWsAuthRule('create').scope, 'create');
  assert.equal(authorize(respondRemote, getWsAuthRule('create')).code, 'insufficient_scope');
});
// the invariant behind the whole change. An act
// whose launch parameters come from the CALLER keeps `create`; an act that only revives an existing,
// already-stored session is reply-level (`≤ respond`). Encoded as an explicit list so the split is
// reviewable and can never silently drift.
test('invariant: reply-level wake acts are ≤ respond; caller-parameterised launches are = create', () => {
  const protocol = require('../lib/remote-relay-protocol');
  const PROTOCOL_SCOPE_RANK = ['read', 'respond', 'create', 'admin'];
  // The reply-level set: only an existing session id (+ carried text) ever reaches these handlers.
  // `wake` is the WS twin of the phone's `session.activate` (desktop/phone parity).
  for (const [label, scope] of [
    ['session.activate (phone envelope registry)', protocol.MESSAGE_REGISTRY['session.activate'].scope],
    ['wake (WS rule)', getWsAuthRule('wake').scope],
  ]) {
    assert.ok(PROTOCOL_SCOPE_RANK.indexOf(scope) <= PROTOCOL_SCOPE_RANK.indexOf('respond'),
      `${label} must be ≤ respond, got ${scope}`);
  }
  // The create set: every act whose launch parameters (cwd/cmd/args/model) come from the caller.
  assert.equal(protocol.MESSAGE_REGISTRY['session.activate'].scope, 'respond');
  assert.equal(getWsAuthRule('create').scope, 'create');
  for (const pathname of ['/api/sessions/resume', '/api/sessions/resume-deferred', '/api/sessions/attach']) {
    const rule = getHttpAuthRule('POST', pathname);
    assert.ok(rule, `POST ${pathname} has a rule row`);
    assert.equal(rule.scope, 'create', `POST ${pathname} keeps its create scope`);
  }
});
test('WS authorization lets read tokens watch but not mutate', () => {
  assert.equal(authorize(readRemote, getWsAuthRule('list')).ok, true);
  assert.equal(authorize(readRemote, getWsAuthRule('seed-part-ack')).code, 'auth_rule_missing');
  assert.equal(authorize(readRemote, getWsAuthRule('secondary-snapshot-retry')).ok, true);
  assert.equal(authorize(readRemote, getWsAuthRule('input')).code, 'insufficient_scope');
  assert.equal(authorize(respondRemote, getWsAuthRule('input')).ok, true);
  assert.equal(authorize(readRemote, getWsAuthRule('unknown')).code, 'auth_rule_missing');
});
// a WS refusal for a missing scope names the
// scope the rule required — the same additive field the HTTP envelope refusal carries — so the phone
// renders its copy from the server's answer instead of hard-coding one per verb. Driven through the
// SHIPPED emitter (server/parts/11-authorize-ws.js) with the rule lookup wired the way boot wires it
// (server/init/03.js assigns `S.getWsAuthRule`); nothing here is re-implemented.
test('a WS `insufficient_scope` refusal names the required scope, and only that code gains a field', () => {
  const S = require('../server/state');
  const wsOutbound = require('../server/parts/01-ws-outbound');
  const { _sendWsAuthFailure } = require('../server/parts/11-authorize-ws');
  const frames = [];
  const realSend = wsOutbound._wsSend;
  const realGetWsAuthRule = S.getWsAuthRule;
  wsOutbound._wsSend = (ws, raw) => { frames.push(JSON.parse(raw)); };
  S.getWsAuthRule = getWsAuthRule;
  try {
    // A scope refusal names the row's OWN scope: an admin row (`kill`)…
    _sendWsAuthFailure({}, { ok: false, status: 403, code: 'insufficient_scope' }, 'kill', 'S1');
    assert.deepEqual(frames[0], {
      type: 'auth-error',
      messageType: 'kill',
      code: 'insufficient_scope',
      required_scope: 'admin',
      id: 'S1',
    }, 'the frame carries the required scope beside the unchanged code/messageType/id');
    // …and a reply-level row (`input`) names `respond` — the field is the rule's scope, never a constant.
    _sendWsAuthFailure({}, { ok: false, status: 403, code: 'insufficient_scope' }, 'input', 'S2');
    assert.equal(frames[1].required_scope, 'respond');
    assert.equal(getWsAuthRule('input').scope, frames[1].required_scope);

    // Additive: every other refusal code keeps exactly its key set — no `required_scope` key.
    for (const code of ['forbidden', 'unauthorized', 'rate_limited', 'reach_scope', 'step_up_required', 'loopback_only']) {
      frames.length = 0;
      _sendWsAuthFailure({}, { ok: false, code }, 'kill', 'S3');
      assert.deepEqual(Object.keys(frames[0]).sort(), ['code', 'id', 'messageType', 'type'],
        `${code} gains no required_scope key`);
      assert.equal(frames[0].code, code);
    }

    // A refusal with no session in hand keeps its session-less shape (no `id` key at all)…
    frames.length = 0;
    _sendWsAuthFailure({}, { ok: false, code: 'insufficient_scope' }, 'kill');
    assert.deepEqual(frames[0], {
      type: 'auth-error', messageType: 'kill', code: 'insufficient_scope', required_scope: 'admin',
    });
    assert.equal(Object.prototype.hasOwnProperty.call(frames[0], 'id'), false);

    // …and a message type with no rule row cannot name a scope: the refusal stays exactly as it was.
    frames.length = 0;
    _sendWsAuthFailure({}, { ok: false, code: 'insufficient_scope' }, 'no-such-ws-type', 'S4');
    assert.deepEqual(frames[0], {
      type: 'auth-error', messageType: 'no-such-ws-type', code: 'insufficient_scope', id: 'S4',
    }, 'an unknown message type adds no required_scope');
  } finally {
    wsOutbound._wsSend = realSend;
    if (realGetWsAuthRule === undefined) delete S.getWsAuthRule; else S.getWsAuthRule = realGetWsAuthRule;
  }
});
test('owner manifest contains only reviewed exact HTTP and known WebSocket actions', () => {
  const { resolveOwnerAction, listOwnerActions, getOwnerActionRule } = require('../lib/owner-action-manifest');

  const read = resolveOwnerAction({ method: 'GET', pathname: '/api/services/status' });
  assert.deepEqual(
    { kind: read.kind, method: read.method, path: read.path, scope: read.scope, ownerAccess: read.ownerAccess },
    { kind: 'http', method: 'GET', path: '/api/services/status', scope: 'read', ownerAccess: 'human' },
  );
  assert.equal(resolveOwnerAction({ method: 'POST', pathname: '/api/services/status' }), null);
  assert.equal(resolveOwnerAction({ method: 'GET', pathname: '/api/services/status/extra' }), null);
  assert.equal(resolveOwnerAction({ method: 'GET', pathname: '/api/setup/network/future' }), null);
  assert.equal(resolveOwnerAction({ method: 'POST', pathname: '/api/setup/network/future' }), null);
  assert.equal(resolveOwnerAction({ method: 'GET', pathname: '/api/models/agent-versions' }).ownerAccess, 'human');
  assert.equal(resolveOwnerAction({ method: 'GET', pathname: '/api/models/future-internal-proxy' }), null);
  assert.equal(resolveOwnerAction({ method: 'POST', pathname: '/api/memda/chat' }).ownerAccess, 'human');
  // `/api/memda/tasks*` is gone with the legacy task engine; the Jobs
  // routes replace them in the manifest (POST /api/memda/jobs keeps the tasks
  // 'create' scope).
  assert.equal(resolveOwnerAction({ method: 'POST', pathname: '/api/memda/tasks' }), null);
  assert.equal(resolveOwnerAction({ method: 'POST', pathname: '/api/memda/jobs' }).ownerAccess, 'human');
  assert.equal(resolveOwnerAction({ method: 'POST', pathname: '/api/memda/jobs' }).scope, 'create');
  assert.equal(resolveOwnerAction({ method: 'PATCH', pathname: '/api/memda/jobs/job-1' }).scope, 'admin');
  // "Run now" keeps the respond scope the legacy `POST /api/memda/tasks/:id/stop`
  // route had (same admission class: force one run of already-configured work).
  const jobsRunNow = resolveOwnerAction({ method: 'POST', pathname: '/api/memda/jobs/job-1/run' });
  assert.equal(jobsRunNow.scope, 'respond');
  assert.equal(jobsRunNow.ownerAccess, 'human');
  const modelProxyFeed = resolveOwnerAction({ method: 'GET', pathname: '/api/memda/internal/model-proxy-providers' });
  assert.equal(modelProxyFeed.ownerAccess, 'internal');
  assert.equal(getOwnerActionRule({ method: 'GET', pathname: '/api/memda/internal/model-proxy-providers' }), null);
  assert.equal(resolveOwnerAction({ method: 'GET', pathname: '/api/auth/me' }).scope, 'read');
  assert.equal(resolveOwnerAction({ method: 'GET', pathname: '/api/auth/me' }).ownerAccess, 'human');
  assert.equal(resolveOwnerAction({ method: 'GET', pathname: '/api/auth/rules' }).scope, 'read');
  assert.equal(resolveOwnerAction({ method: 'GET', pathname: '/api/auth/rules' }).ownerAccess, 'human');
  assert.equal(getOwnerActionRule({ method: 'GET', pathname: '/api/auth/me' }).scope, 'read');
  assert.equal(getOwnerActionRule({ method: 'GET', pathname: '/api/auth/rules' }).scope, 'read');
  const permissionResolution = resolveOwnerAction({
    method: 'POST',
    pathname: '/api/sessions/session-1/permissions/request-1/resolutions',
  });
  assert.equal(permissionResolution.scope, 'respond');
  assert.equal(permissionResolution.ownerAccess, 'human');
  const nestedAsset = resolveOwnerAction({
    method: 'GET',
    pathname: `/api/reviews/file-preview-resource/${'a'.repeat(32)}/assets/css/main.css`,
  });
  assert.equal(nestedAsset.scope, 'read');
  assert.equal(nestedAsset.ownerAccess, 'human');
  assert.equal(Object.isFrozen(nestedAsset), true);
  const nestedAssetRule = getOwnerActionRule({ method: 'GET', pathname: nestedAsset.path });
  assert.equal(nestedAssetRule.id, nestedAsset.id);
  assert.equal(nestedAssetRule.actionId, nestedAsset.id);
  assert.equal(nestedAssetRule.path, nestedAsset.path);
  const assetEntry = listOwnerActions().find((entry) => entry.id === nestedAsset.id);
  assert.equal(assetEntry.pathShape, 'bounded-asset-tail');
  assert.equal(assetEntry.assetTailMaxSegments, 32);
  assert.equal(assetEntry.assetTailMaxBytes, 4096);

  const ws = resolveOwnerAction({ wsType: 'input' });
  assert.deepEqual({ kind: ws.kind, type: ws.type, scope: ws.scope, ownerAccess: ws.ownerAccess }, {
    kind: 'ws', type: 'input', scope: 'respond', ownerAccess: 'human',
  });
  assert.equal(resolveOwnerAction({ wsType: 'future-client-message' }), null);

  const ownerSession = resolveOwnerAction({ method: 'GET', pathname: '/api/auth/owner/session' });
  assert.equal(ownerSession.kind, 'http');
  assert.equal(ownerSession.scope, 'read');
  assert.equal(resolveOwnerAction({ method: 'POST', pathname: '/api/auth/owner/activity' }).scope, 'respond');
  assert.equal(resolveOwnerAction({ method: 'POST', pathname: '/api/auth/microsoft/logout' }).scope, 'admin');
  const ownerRule = getOwnerActionRule({ method: 'GET', pathname: '/api/auth/owner/session' });
  assert.equal(ownerRule.scope, 'read');
  assert.equal(ownerRule.id, ownerSession.id);
  assert.equal(ownerRule.actionId, ownerSession.id);

  const listed = listOwnerActions();
  assert.ok(listed.length > 100);
  const first = listed[0];
  assert.equal(Object.isFrozen(resolveOwnerAction({ method: 'GET', pathname: '/api/services/status' })), true);
  first.id = 'mutated-copy';
  assert.notEqual(listOwnerActions()[0].id, 'mutated-copy');
});
test('owner manifest rejects malformed, non-local, encoded-separator, and traversal paths', () => {
  const { resolveOwnerAction } = require('../lib/owner-action-manifest');
  const invalid = [
    '/api/services/status?admin=true',
    '/api/services/status#fragment',
    'https://localhost/api/services/status',
    '//user:pass@localhost/api/services/status',
    '/api/sessions/%2fetc/messages/range',
    '/api/sessions/%5Cetc/messages/range',
    '/api/sessions/%00/messages/range',
    '/api/sessions/%2/messages/range',
    '/api/sessions/../services/status',
    '/api/sessions/%2e%2e/services/status',
  ];
  for (const pathname of invalid) {
    assert.equal(resolveOwnerAction({ method: 'GET', pathname }), null, pathname);
  }
  const assetPath = `/api/reviews/file-preview-resource/${'a'.repeat(32)}/`;
  for (const pathname of [
    assetPath,
    '/api/reviews/file-preview-resource/not-a-resource/assets/css/main.css',
    `${assetPath}../secret.css`,
    `${assetPath}%2e%2e/secret.css`,
    `${assetPath}%252e%252e/secret.css`,
    `${assetPath}assets%2fsecret.css`,
    `${assetPath}assets%5csecret.css`,
    `${assetPath}assets%00.css`,
  ]) assert.equal(resolveOwnerAction({ method: 'GET', pathname }), null, pathname);
  const tooManyAssetSegments = Array.from({ length: 33 }, (_, index) => `s${index}`).join('/');
  assert.equal(resolveOwnerAction({ method: 'GET', pathname: assetPath + tooManyAssetSegments }), null);
  const tooManyAssetBytes = Array.from({ length: 17 }, () => 'x'.repeat(256)).join('/');
  assert.equal(resolveOwnerAction({ method: 'GET', pathname: assetPath + tooManyAssetBytes }), null);
  assert.equal(resolveOwnerAction({ method: 'POST', pathname: `${assetPath}assets/css/main.css` }), null);
  assert.equal(resolveOwnerAction({ method: 'GET', pathname: `/api/sessions/${'x'.repeat(257)}/messages/range` }), null);
  assert.equal(resolveOwnerAction({ method: 'TRACE', pathname: '/api/services/status' }), null);
});
test('owner manifest separates human local exceptions from internal producers and peer sync', () => {
  const { resolveOwnerAction, getOwnerActionRule } = require('../lib/owner-action-manifest');
  const humanExceptions = [
    ['GET', '/api/auth/devices'],
    ['GET', '/api/auth/pairing-requests'],
    ['POST', '/api/auth/device-claims'],
    ['GET', '/api/permissions/doctor'],
    ['GET', '/api/debug/clients'],
    ['GET', '/api/phone/admin-health'],
    ['POST', '/api/conversation/debt/redrive'],
  ];
  for (const [method, pathname] of humanExceptions) {
    const action = resolveOwnerAction({ method, pathname });
    assert.equal(action.kind, 'http', pathname);
    assert.equal(action.ownerAccess, 'human', pathname);
    assert.equal(action.localHumanException, true, pathname);
    assert.ok(getOwnerActionRule({ method, pathname }), pathname);
  }

  for (const pathname of [
    '/api/permissions/check',
    '/api/permissions/memda-check',
    '/api/permissions/memda-register',
    '/api/permissions/memda-record',
    '/api/internal/model-registry/changed',
    '/api/runtime/dev/approvals',
    '/v1/logs',
    '/api/otlp/v1/logs',
  ]) {
    const action = resolveOwnerAction({ method: 'POST', pathname });
    assert.equal(action.kind, 'http', pathname);
    assert.equal(action.ownerAccess, 'internal', pathname);
    assert.equal(getOwnerActionRule({ method: 'POST', pathname }), null, pathname);
  }
  assert.equal(resolveOwnerAction({ method: 'POST', pathname: '/api/diagnostics/test/block-main' }).ownerAccess, 'deny');
  assert.equal(getOwnerActionRule({ method: 'POST', pathname: '/api/diagnostics/test/block-main' }), null);
  assert.equal(resolveOwnerAction({ method: 'GET', pathname: '/api/sync/outbox' }).ownerAccess, 'internal');
  assert.equal(getOwnerActionRule({ method: 'GET', pathname: '/api/sync/outbox' }), null);
  assert.equal(resolveOwnerAction({ method: 'POST', pathname: '/api/sync/handoff/session-1/accept' }).ownerAccess, 'human');
  assert.equal(resolveOwnerAction({ method: 'POST', pathname: '/api/hook/claude/session-start' }), null);
  assert.equal(resolveOwnerAction({ method: 'POST', pathname: '/hook/codex/stop' }).ownerAccess, 'internal');

  for (const pathname of [
    '/api/auth/begin-step-up',
    '/api/auth/finish-step-up',
    '/api/auth/register-passkey',
    '/api/auth/revoke-self',
  ]) {
    assert.equal(resolveOwnerAction({ method: 'POST', pathname }), null, pathname);
  }
});
test('owner manifest covers finite delegated UI branches and denies unrecognized variants', () => {
  const { resolveOwnerAction, getOwnerActionRule } = require('../lib/owner-action-manifest');
  const humanActions = [
    ['GET', '/api/prompts', 'read'],
    ['PUT', '/api/prompts/42', 'admin'],
    ['POST', '/api/reviews', 'respond'],
    ['DELETE', '/api/hooks/hook-1', 'admin'],
    ['PUT', '/api/workspaces/workspace-1', 'admin'],
    ['DELETE', '/api/worktrees/worktree-1', 'admin'],
    ['POST', '/api/setup/network/microsoft-dev-tunnel/start', 'admin'],
    ['POST', '/api/setup/oauth-proxy/start', 'admin'],
    ['POST', '/api/setup/oauth-proxy/stop', 'admin'],
    ['GET', '/api/feedback/capabilities', 'read'],
    ['POST', '/api/memda/feedback/submit', 'admin'],
    ['POST', '/api/providers/codex/login', 'admin'],
    // the code-return route the Code Sign-in card POSTs to.
    ['POST', '/api/providers/claude/login/code', 'admin'],
    ['GET', '/api/memda/auth/flows/poll/flow-1', 'read'],
    ['GET', '/api/images/file/logo.svg', 'read'],
    ['GET', '/api/memda/backups', 'read'],
    ['POST', '/api/memda/backups', 'admin'],
    ['DELETE', '/api/memda/backups/backup-2026-10-09.tar', 'admin'],
    ['GET', '/api/diagnostics/client-health/ping', 'read'],
    ['POST', '/api/diagnostics/client-health', 'read'],
    ['POST', '/api/diagnostics/client-freeze', 'read'],
    ['POST', '/api/updates/telemetry', 'read'],
    ['PUT', '/api/memda/knowledge/fact-1', 'admin'],
    ['GET', '/api/memda/skills/search', 'read'],
    ['POST', '/api/models/workflow-runs/run-1/abort', 'admin'],
    // chat threads — the thread list is a read, minting a chat
    // thread is a create, and patching one (rename/pin/archive) is admin.
    ['GET', '/api/memda/chat/threads', 'read'],
    ['POST', '/api/memda/chat/threads', 'create'],
    ['PATCH', '/api/memda/chat/threads/thread-1', 'admin'],
    // Skills is a native view — the skill list is a read, reading
    // one execution's stored artifact is a read, and flipping `enabled` (the
    // only writable field a skill has) is admin.
    ['GET', '/api/memda/skills/claude-code', 'read'],
    ['GET', '/api/memda/skills/skill-1/executions/ex-1/artifact', 'read'],
    ['PATCH', '/api/memda/skills/skill-1', 'admin'],
    // the Memory surface reads its timeline and its conflict list;
    // the bulk conflict verdict WRITES knowledge rows (supersede/retract) and
    // answers pending questions, so it takes the same `admin` scope as PUT
    // /api/memda/knowledge/:id. Its three routes replace the legacy
    // GET /api/memda/timeline, GET /api/memda/questions and
    // POST /api/memda/questions/:questionId/answer, which are gone.
    ['GET', '/api/memda/memory/timeline', 'read'],
    ['GET', '/api/memda/memory/conflicts', 'read'],
    ['POST', '/api/memda/memory/conflicts', 'admin'],
    // the Listening product is deleted. The one route it leaves
    // behind is composer dictation's refine pass — a model call that rewrites the
    // dictation in place, so it takes the same `respond` scope as POST
    // /api/memda/chat. Every /api/memda/listening/* route is gone.
    ['POST', '/api/memda/dictation/refine', 'respond'],
  ];
  for (const [method, pathname, scope] of humanActions) {
    const action = resolveOwnerAction({ method, pathname });
    assert.equal(action.ownerAccess, 'human', method + ' ' + pathname);
    assert.equal(action.scope, scope, method + ' ' + pathname);
    assert.ok(getOwnerActionRule({ method, pathname }), method + ' ' + pathname);
  }

  for (const [method, pathname] of [
    ['POST', '/api/prompts/42/future-action'],
    ['POST', '/api/memda/skills/skill-1/future-action'],
    ['POST', '/api/models/workflow-runs/run-1/future-action'],
    ['GET', '/api/memda/internal/model-proxy-providers/future'],
    // dictation refine is POST-only, and the whole /api/memda/listening/*
    // family is deleted — a stale caller gets no manifest rule at all.
    ['GET', '/api/memda/dictation/refine'],
    ['POST', '/api/memda/listening/recordings'],
  ]) {
    assert.equal(resolveOwnerAction({ method, pathname }), null, method + ' ' + pathname);
  }
  for (const [method, pathname] of [
    ['GET', '/api/memda/telemetry/events'],
    ['POST', '/api/memda/feedback/ingest'],
    ['POST', '/api/memda/webhook'],
  ]) {
    const action = resolveOwnerAction({ method, pathname });
    assert.equal(action.ownerAccess, 'internal', method + ' ' + pathname);
    assert.equal(getOwnerActionRule({ method, pathname }), null, method + ' ' + pathname);
  }
});
test('owner manifest enumerates current desktop model, Memda, mobile, and usage actions', () => {
  const { resolveOwnerAction, listOwnerActions, getOwnerActionRule } = require('../lib/owner-action-manifest');
  const actions = [
    ['POST', '/api/sessions/session-1/lead-model', 'admin'],
    ['GET', '/api/sessions/session-1/lead-model/options', 'read'],
    ['GET', '/api/sessions/session-1/lead-model/request', 'read'],
    ['DELETE', '/api/sessions/session-1/lead-model/request', 'admin'],
    ['GET', '/api/sessions/delegate/parent', 'read'],
    ['GET', '/api/models/defaults', 'read'],
    ['GET', '/api/models/roles', 'read'],
    ['PUT', '/api/models/defaults', 'admin'],
    ['GET', '/api/models/providers', 'read'],
    ['POST', '/api/models/providers', 'admin'],
    ['DELETE', '/api/models/providers/provider-1', 'admin'],
    ['POST', '/api/models/test-connection', 'admin'],
    ['GET', '/api/models/registry', 'read'],
    ['POST', '/api/models/registry', 'admin'],
    ['GET', '/api/models/coding-catalog', 'read'],
    ['GET', '/api/models/coding-availability', 'read'],
    ['GET', '/api/models/detect-keys', 'admin'],
    ['POST', '/api/models/auto-setup', 'admin'],
    ['GET', '/api/models/ollama/models', 'read'],
    ['GET', '/api/models/ollama/library', 'read'],
    ['POST', '/api/models/ollama/pull', 'admin'],
    ['POST', '/api/models/ollama/delete', 'admin'],
    ['GET', '/api/models/local-runtime', 'read'],
    ['POST', '/api/models/local-runtime/toggle', 'admin'],
    ['GET', '/api/models/usage-summary', 'read'],
    ['GET', '/api/models/scorecard', 'read'],
    ['GET', '/api/models/scorecard/wins', 'read'],
    ['GET', '/api/models/scorecard/timeline', 'read'],
    ['GET', '/api/models/scorecard/examples', 'read'],
    ['GET', '/api/models/promotion-log', 'read'],
    ['GET', '/api/models/training-reviews', 'read'],
    ['PUT', '/api/models/training-reviews/review-1/verdict', 'admin'],
    ['GET', '/api/models/shadow-results/result-1', 'read'],
    ['PUT', '/api/models/shadow-results/result-1/reevaluate', 'admin'],
    ['GET', '/api/models/shadow-config', 'read'],
    ['PUT', '/api/models/shadow-config', 'admin'],
    ['GET', '/api/models/tier-defaults', 'read'],
    ['GET', '/api/models/gateways', 'read'],
    ['POST', '/api/models/portkey/sync', 'admin'],
    ['POST', '/api/models/gateways/portkey', 'admin'],
    ['DELETE', '/api/models/gateways/portkey', 'admin'],
    ['GET', '/api/models/gateways/portkey/gateway-1', 'read'],
    ['PATCH', '/api/models/gateways/portkey/gateway-1', 'admin'],
    ['DELETE', '/api/models/gateways/portkey/gateway-1', 'admin'],
    ['POST', '/api/models/gateways/portkey/gateway-1/probe', 'admin'],
    ['POST', '/api/models/gateways/portkey/integrations', 'admin'],
    ['DELETE', '/api/models/gateways/portkey/integrations/integration-1', 'admin'],
    ['POST', '/api/models/gateways/import/example-gateway', 'admin'],
    ['GET', '/api/models/identity', 'read'],
    ['GET', '/api/models/identity/pending', 'read'],
    ['POST', '/api/models/identity/rebuild', 'admin'],
    ['POST', '/api/models/identity/verify', 'admin'],
    ['GET', '/api/models/identity/verify/status', 'read'],
    ['POST', '/api/models/identity/registry-1/confirm', 'admin'],
    ['POST', '/api/models/identity/registry-1/reject', 'admin'],
    ['PUT', '/api/models/identity/identity-1/route-pref', 'admin'],
    ['GET', '/api/models/workflows', 'read'],
    ['POST', '/api/models/workflows/workflow-1/launch', 'admin'],
    ['GET', '/api/models/workflow-runs/run-1', 'read'],
    ['GET', '/api/models/delegate-prefs', 'read'],
    ['PUT', '/api/models/delegate-prefs', 'admin'],
    ['DELETE', '/api/models/delegate-prefs/default%3Acodex', 'admin'],
    ['GET', '/api/memda/gws/accounts', 'read'],
    ['GET', '/api/memda/gws/accounts/stream', 'read'],
    ['POST', '/api/memda/gws/accounts/add', 'admin'],
    ['GET', '/api/memda/gws/accounts/poll/flow-1', 'read'],
    ['POST', '/api/memda/gws/accounts/remove', 'admin'],
    ['POST', '/api/memda/gws/accounts/default', 'admin'],
    ['POST', '/api/memda/gws/accounts/reauth', 'admin'],
    ['POST', '/api/memda/gws/profiles/add', 'admin'],
    ['GET', '/api/usage/reporting', 'read'],
    ['POST', '/api/usage/reporting', 'admin'],
    ['GET', '/api/usage/budget-report', 'read'],
    ['GET', '/api/usage/export/export-1/download', 'read'],
    ['POST', '/api/mobile/attachments/upload', 'respond'],
    ['GET', '/api/memda/chat/history', 'read'],
    ['GET', '/api/memda/chat/branches', 'read'],
    ['POST', '/api/memda/chat/branch-state', 'respond'],
    ['GET', '/api/memda/coding/commands', 'read'],
    ['POST', '/api/memda/coding/steer', 'respond'],
    ['POST', '/api/memda/slack/auth', 'admin'],
    ['GET', '/api/remote/status', 'read'],
    // the System surface's three routes. The maintenance action keeps the
    // `admin` scope of its nearest siblings (`POST /api/memda/repair/rebuild-index`,
    // `POST /api/memda/dedup`, `POST /api/memda/repair/prune`) — it writes.
    ['GET', '/api/memda/system', 'read'],
    ['POST', '/api/memda/system/maintenance/rebuild-source-index', 'admin'],
    ['GET', '/api/memda/mcp/usage', 'read'],
    ['POST', '/api/memda/training/start', 'admin'],
    ['POST', '/api/memda/slack/repair-owner', 'admin'],
    ['GET', '/api/memda/export', 'read'],
    ['GET', '/api/memda/shadow/stats', 'read'],
    ['GET', '/api/queues/queue-1', 'read'],
    ['DELETE', '/api/queues/queue-1', 'admin'],
    ['POST', '/api/queues/queue-1/mode', 'admin'],
    ['POST', '/api/queues/queue-1/next', 'respond'],
    ['POST', '/api/queues/queue-1/pause', 'admin'],
    ['POST', '/api/queues/queue-1/remove', 'admin'],
    ['POST', '/api/queues/queue-1/reorder', 'admin'],
    ['POST', '/api/queues/queue-1/resume', 'admin'],
    ['POST', '/api/queues/queue-1/skip', 'admin'],
    ['POST', '/api/queues/queue-1/start', 'admin'],
    ['POST', '/api/queues/queue-1/stop', 'admin'],
  ];

  for (const [method, pathname, scope] of actions) {
    const input = { method, pathname };
    const action = resolveOwnerAction(input);
    assert.ok(action, method + ' ' + pathname);
    assert.deepEqual(
      [action.kind, action.method, action.path, action.scope, action.ownerAccess],
      ['http', method, pathname, scope, 'human'],
      method + ' ' + pathname,
    );
    assert.equal(Object.isFrozen(action), true, method + ' ' + pathname);
    const rule = getOwnerActionRule(input);
    assert.equal(rule.scope, scope, method + ' ' + pathname);
    assert.equal(rule.id, action.id, method + ' ' + pathname);
    assert.equal(rule.actionId, action.id, method + ' ' + pathname);
  }

  const phoneHealth = resolveOwnerAction({ method: 'GET', pathname: '/api/phone/health' });
  assert.equal(phoneHealth.scope, 'read');
  assert.equal(phoneHealth.ownerAccess, 'human');
  assert.equal(phoneHealth.localHumanException, false);

  for (const pathname of [
    '/api/auth/owner/status',
    '/api/auth/microsoft/start',
    '/api/auth/microsoft/callback',
  ]) {
    for (const method of ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD']) {
      assert.equal(resolveOwnerAction({ method, pathname }), null, method + ' ' + pathname);
    }
  }

  for (const [method, pathname] of [
    ['POST', '/api/models/defaults'],
    ['GET', '/api/models/roles/extra'],
    ['POST', '/api/models/gateways'],
    ['POST', '/api/models/coding-catalog'],
    ['GET', '/api/models/registry/future'],
    ['GET', '/api/models/providers/provider-1'],
    ['POST', '/api/models/detect-keys'],
    ['GET', '/api/models/ollama/pull'],
    ['POST', '/api/models/local-runtime'],
    ['GET', '/api/models/shadow-config/future'],
    ['POST', '/api/models/training-reviews/review-1/verdict'],
    ['GET', '/api/models/shadow-results/result-1/reevaluate'],
    ['DELETE', '/api/models/delegate-prefs'],
    ['PUT', '/api/models/delegate-prefs/default%3Acodex'],
    ['DELETE', '/api/models/delegate-prefs/default%3Acodex/extra'],
    ['POST', '/api/models/usage-ledger'],
    ['POST', '/api/models/gateways/portkey/discover'],
    ['GET', '/api/models/gateways/portkey/gateway-1/models'],
    ['POST', '/api/models/portkey/apply-all'],
    ['POST', '/api/models/portkey/disable-default'],
    ['GET', '/api/models/gateways/portkey/gateway-1/probe'],
    ['POST', '/api/models/gateways/portkey/gateway-1/future'],
    ['GET', '/api/models/identity/registry-1/confirm'],
    ['POST', '/api/models/identity/identity-1/route-pref'],
    ['GET', '/api/models/workflows/workflow-1/future'],
    ['GET', '/api/memda/gws/accounts/add'],
    ['POST', '/api/memda/gws/accounts/poll/flow-1'],
    ['GET', '/api/memda/gws/accounts/poll/flow-1/extra'],
    ['PUT', '/api/memda/gws/accounts/reauth'],
    ['POST', '/api/usage/reporting/future'],
    ['GET', '/api/usage/export/export-1/download/extra'],
    ['PUT', '/api/mobile/attachments/upload'],
    ['GET', '/api/mobile/attachments/upload/extra'],
    ['POST', '/api/memda/chat/history'],
    ['GET', '/api/memda/chat/history/extra'],
    ['POST', '/api/memda/chat/branches'],
    ['GET', '/api/memda/chat/branches/extra'],
    ['GET', '/api/memda/chat/branch-state'],
    ['GET', '/api/memda/coding/commands/extra'],
    ['GET', '/api/memda/coding/steer'],
    ['GET', '/api/memda/slack/auth'],
    ['POST', '/api/remote/status'],
    // `/api/memda/eval/models` is gone with http/eval-api.js; the System
    // routes are one method each, so the other methods must not resolve.
    ['POST', '/api/memda/system'],
    ['POST', '/api/memda/mcp/usage'],
    ['GET', '/api/memda/system/maintenance/rebuild-source-index'],
    ['GET', '/api/memda/training/start'],
    ['GET', '/api/memda/slack/repair-owner'],
    ['POST', '/api/memda/export'],
    ['POST', '/api/memda/shadow/stats'],
    ['POST', '/api/queues/queue-1/future-action'],
    ['GET', '/api/queues/queue-1/next'],
  ]) {
    assert.equal(resolveOwnerAction({ method, pathname }), null, method + ' ' + pathname);
  }

  for (const input of [
    { method: 'POST', pathname: '/api/models/facts/sync' },
    { method: 'POST', pathname: '/api/permissions/memda-register' },
  ]) {
    assert.equal(resolveOwnerAction(input).ownerAccess, 'internal');
    assert.equal(getOwnerActionRule(input), null);
  }

  const rolesAction = resolveOwnerAction({ method: 'GET', pathname: '/api/models/roles' });
  const rolesCopy = listOwnerActions().find((item) => item.id === rolesAction.id);
  assert.ok(rolesCopy);
  rolesCopy.scope = 'admin';
  assert.equal(resolveOwnerAction({ method: 'GET', pathname: '/api/models/roles' }).scope, 'read');
  assert.equal(listOwnerActions().find((item) => item.id === rolesAction.id).scope, 'read');
});
test('owner manifest exposes only the finite enabled remote relay envelope', () => {
  const { resolveOwnerAction, listOwnerActions, getOwnerActionRule } = require('../lib/owner-action-manifest');
  const expected = [
    ['instance.status', 'read'], ['sessions.list', 'read'], ['sessions.get', 'read'],
    ['memda.status', 'read'], ['session.send_message', 'respond'], ['session.activate', 'respond'],
    ['session.submit_input', 'respond'], ['session.cancel_stream', 'respond'],
    ['session.prompt_history', 'respond'], ['session.select_choice', 'respond'],
    ['memda.send_message', 'respond'], ['memda.set_model', 'respond'], ['approval.respond', 'respond'],
  ];
  const listed = listOwnerActions().filter((action) => action.kind === 'remote');
  assert.deepEqual(listed.map(({ type, scope, ownerAccess }) => [type, scope, ownerAccess]),
    expected.map(([type, scope]) => [type, scope, 'human']));
  for (const [type, scope] of expected) {
    const input = { remoteType: type };
    const action = resolveOwnerAction(input);
    const rule = getOwnerActionRule(input);
    assert.deepEqual([action.id, action.kind, action.type, action.scope, action.ownerAccess],
      [`remote:${type}`, 'remote', type, scope, 'human']);
    assert.equal(Object.isFrozen(action), true);
    assert.equal(Object.isFrozen(rule), true);
    assert.equal(rule.mutation, scope !== 'read');
    assert.equal(rule.stepUp, 'never');
    assert.equal(rule.loopbackOnly, false);
  }
  for (const type of ['sessions.subscribe', 'session.kill', 'session.close', 'network.setup_change', 'ctm.restart', 'future.owner.action']) {
    assert.equal(resolveOwnerAction({ remoteType: type }), null, type);
    assert.equal(getOwnerActionRule({ remoteType: type }), null, type);
  }
  for (const input of [
    { remoteType: 'instance.status', method: 'GET', pathname: '/api/remote/status' },
    { remoteType: 'instance.status', wsType: 'input' },
    { remoteType: 7 },
  ]) assert.equal(resolveOwnerAction(input), null);
});
test('owner manifest includes the two remote relay HTTP routes without weakening route authorization', () => {
  const { getOwnerActionRule } = require('../lib/owner-action-manifest');
  const messagePost = getOwnerActionRule({ method: 'POST', pathname: '/api/remote/messages' });
  const submissionGet = getOwnerActionRule({ method: 'GET', pathname: '/api/remote/submissions' });
  assert.equal(messagePost.scope, 'respond');
  assert.equal(messagePost.mutation, true);
  assert.equal(messagePost.stepUp, 'never');
  assert.equal(submissionGet.scope, 'read');
  assert.equal(submissionGet.mutation, false);
});
test('authorization no longer enforces a remote step-up (step-up removed)', () => {
  assert.equal(authorize(respondRemote, getWsAuthRule('input'), { enforceStepUp: true }).ok, true);
  assert.equal(authorize(freshRespondRemote, getWsAuthRule('input'), { enforceStepUp: true }).ok, true);
  assert.equal(authorize(respondRemote, getWsAuthRule('list'), { enforceStepUp: true }).ok, true);
  assert.equal(authorize(loopback, getWsAuthRule('input'), { enforceStepUp: true }).ok, true);
  assert.equal(authorize(freshRespondRemote, getHttpAuthRule('POST', '/api/auth/revoke-self'), { enforceStepUp: true }).ok, true);
  assert.equal(authorize(respondRemote, getHttpAuthRule('POST', '/api/auth/revoke-self'), { enforceStepUp: true }).ok, true);
  assert.equal(authorize(respondRemote, getHttpAuthRule('POST', '/api/mobile/attachments/upload'), { enforceStepUp: true }).ok, true);
  assert.equal(authorize(respondRemote, getHttpAuthRule('POST', '/api/sessions/ctm-1/image-refs'), { enforceStepUp: true }).ok, true);
  assert.equal(authorize(respondRemote, getHttpAuthRule('POST', '/api/queues'), { enforceStepUp: true }).ok, true);
  assert.equal(authorize(respondRemote, getHttpAuthRule('POST', '/api/queues/session-running/next'), { enforceStepUp: true }).ok, true);
  assert.equal(authorize(respondRemote, getHttpAuthRule('PUT', '/api/queue-draft/session-running'), { enforceStepUp: true }).ok, true);
  assert.equal(authorize(adminRemote, getHttpAuthRule('POST', '/api/runtime/dev/approvals'), { enforceStepUp: true }).code, 'loopback_only');
  assert.equal(authorize(adminRemote, getHttpAuthRule('POST', '/api/runtime/dev/events'), { enforceStepUp: true }).code, 'loopback_only');
  assert.equal(authorize(respondRemote, getHttpAuthRule('POST', '/api/images/upload'), { enforceStepUp: true }).code, 'insufficient_scope');
});
test('Go-Live wizard routes: GET is admin/no-step-up, POSTs inherit the trust-descending setup catch-all', () => {
  const golive = getHttpAuthRule('GET', '/api/setup/golive');
  assert.equal(golive.scope, 'admin');
  assert.equal(golive.stepUp, 'never');
  assert.equal(!!golive.loopbackOnly, false);

  for (const p of ['/api/setup/golive/step', '/api/setup/golive/skip', '/api/setup/golive/reset']) {
    const rule = getHttpAuthRule('POST', p);
    assert.equal(rule.scope, 'admin', `${p} scope`);
    assert.equal(rule.mutation, true, `${p} mutation`);
    assert.equal(rule.stepUp, 'remote', `${p} stepUp`);
    assert.equal(rule.bootstrapLocal, true, `${p} bootstrapLocal`);
  }
});
test('bootstrapLocal gate: trust-descending until a passkey exists', () => {
  const rule = getHttpAuthRule('POST', '/api/setup/golive/reset');
  assert.equal(rule.bootstrapLocal, true);

  // Zero passkeys + remote (not local/tailnet) -> denied, specific code.
  const remoteNoPasskey = authorize(adminRemote, rule, {
    enforceStepUp: true,
    zeroWebauthnCredentials: true,
    isLocalOrTailnet: false,
  });
  assert.equal(remoteNoPasskey.ok, false);
  assert.equal(remoteNoPasskey.code, 'bootstrap_local_required');
  assert.equal(remoteNoPasskey.status, 403);

  // Zero passkeys but the request itself is local/tailnet -> bootstrap gate
  // passes; falls through to the ordinary admin rule (step-up removed) and is admitted.
  const tailnetNoPasskey = authorize(adminRemote, rule, {
    enforceStepUp: true,
    zeroWebauthnCredentials: true,
    isLocalOrTailnet: true,
  });
  assert.equal(tailnetNoPasskey.ok, true);

  // Loopback is exempt from the bootstrap gate outright (already the
  // strongest trust level; matches loopbackOnly routes elsewhere).
  const loopbackNoPasskey = authorize(loopback, rule, {
    enforceStepUp: true,
    zeroWebauthnCredentials: true,
    isLocalOrTailnet: false,
  });
  assert.equal(loopbackNoPasskey.ok, true);

  // Once >=1 passkey exists (zeroWebauthnCredentials: false), the gate is a
  // no-op — remote admin + fresh step-up works from anywhere, unchanged.
  const remoteWithPasskeyStepUp = authorize({ ...adminRemote, stepUpFresh: true }, rule, {
    enforceStepUp: true,
    zeroWebauthnCredentials: false,
    isLocalOrTailnet: false,
  });
  assert.equal(remoteWithPasskeyStepUp.ok, true);
});

// the `presence-beat` row admits ONLY an owner door. It is deliberately non-peerControl and non-mutating,
// so the machine principal's credential (`sync` + `peer-control`, the sync-peer bearer) is refused
// `insufficient_scope` while every owner door — loopback, owner session, the phone's non-loopback
// device token — passes. This is the ws-message-rule half of; the socket-level half (a
// machine-principal socket creating no surface) lives in tests/owner-presence-runtime.test.js.
test('presence-beat is refused for a machine principal and admitted for every owner door', () => {
  const rule = getWsAuthRule('presence-beat');
  assert.notEqual(rule, null, 'presence-beat has an auth rule');
  assert.equal(rule.scope, 'respond');
  assert.equal(rule.mutation, false, 'a beat only refreshes the sender\'s own surface — not a mutation');
  assert.equal(rule.stepUp, 'never');

  const ownerSession = {
    authenticated: true, isLoopback: false, source: 'microsoft-owner-session',
    principal: { kind: 'owner' }, scopes: new Set(['read', 'respond']), stepUpFresh: false,
  };
  const ownerPhone = {
    authenticated: true, isLoopback: false, source: 'device-token',
    scopes: new Set(['read', 'respond']), stepUpFresh: false,
  };

  assert.equal(authorize(loopback, rule, { enforceStepUp: true }).ok, true, 'loopback owner door');
  assert.equal(authorize(ownerSession, rule, { enforceStepUp: true }).ok, true, 'owner session door');
  assert.equal(authorize(ownerPhone, rule, { enforceStepUp: true }).ok, true, 'phone device-token door');
  assert.equal(authorize(readRemote, rule).code, 'insufficient_scope', 'a read-only token cannot report presence');

  // The machine-principal credential never reaches this row (no respond scope, and the row is not
  // peerControl, so the peer-control bearer is not admitted either).
  const syncPeer = {
    authenticated: true, isLoopback: false, source: 'sync-peer-token',
    scopes: new Set(['sync', 'peer-control']), stepUpFresh: false,
  };
  assert.equal(authorize(syncPeer, rule, { enforceStepUp: true }).code, 'insufficient_scope');
  const machinePrincipal = {
    authenticated: true, isLoopback: false, source: 'machine-pool-token',
    scopes: new Set(['sync', 'peer-control']), stepUpFresh: false,
  };
  assert.equal(authorize(machinePrincipal, rule, { enforceStepUp: true }).code, 'insufficient_scope',
    'the machine-pool credential carries sync+peer-control, never respond — and the row is not peerControl, so the peer-control bearer is not admitted either');
});
