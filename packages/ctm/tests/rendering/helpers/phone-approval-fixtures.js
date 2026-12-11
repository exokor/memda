'use strict';

// The phone approval fixtures the mobile-pwa spec carried inline, extracted verbatim so the
// frozen spec can grow its recovery assertions without raising its file ceiling. Nothing here owns a
// page: callers pass the page in explicitly, exactly as the inline helpers did.

const { expect } = require('@playwright/test');
const { projectDirs } = require('../../../../../tools/lib-repo-layout');
const CTM_DIR = projectDirs().ctm;

// The one request id the phone approval cases answer.
const RECORDER_APPROVAL_ID = 'shadow:1791669946060:358:0123456789abcdef0123456789abcdef';
// A second standup card, used for a row the phone attempted before it had an immutable command.
const LEGACY_APPROVAL_SESSION = 'session-acf2legacy';
// The deleted "needs review" sentence is gone. A row with no frozen
// command is an honest not_delivered — that is the sentence CTMSendOutcome.notDispatched / the load-time
// migration store on the row, and the card shows that row's own line.
const NO_RECORD_TEXT = "This reply was saved before it was sent and can't be confirmed. Send it again or dismiss.";
// The card sentence for the server's `approval_unverified` refusal (approvalOutcomeMessage, whose wording
// now comes from public/m/delivery-status-copy.js). The fixture card names no machine, so this is the
// copy table's no-name form.
const APPROVAL_UNVERIFIED_TEXT = "CTM couldn't confirm the answer landed. Check the session.";

// Hook-park banner truth. The parked PreToolUse hook wait: the record
// carries the exact request; the banner states it and offers one Review action.
function hookParkApprovalWaitFixture(overrides = {}) {
  return {
    kind: 'approval',
    label: `node bin/run-test-suite.js ${CTM_DIR}/tests/x.test.js`,
    at: new Date().toISOString(),
    liveConfirmed: null,
    source: 'attention',
    actionable: null,
    approval: {
      surface: 'pending',
      requestId: 'hook:req-1',
      groupKey: 'g1',
      description: 'Run the approval test suite',
      command: `cd /tmp/w && node bin/run-test-suite.js ${CTM_DIR}/tests/x.test.js > .claude/delegation/run.log`,
      reason: 'Writes a protected path — needs review',
      reasonCode: 'protected_path_write',
      requester: 'general-purpose',
      expiresAt: Date.now() + 300000,
      kind: 'hook_park',
      respond: { approve: true, deny: true },
      ...overrides.approval,
    },
    ...Object.fromEntries(Object.entries(overrides).filter(([key]) => key !== 'approval')),
  };
}

// One-tap phone approval. The server's wait.approval.respond says which
// answers the phone can land; the banner renders exactly those, plus Details.
function respondCard(id, respond, { kind = 'pending_review', surface = 'pending', requestId = RECORDER_APPROVAL_ID } = {}) {
  return {
    id,
    title: id,
    agent: 'claude',
    provider: 'anthropic',
    lane: 'needs_user',
    lastActivity: new Date().toISOString(),
    status: 'waiting_input',
    actionKind: 'approval_needed',
    wait: hookParkApprovalWaitFixture({ approval: { kind, surface, requestId, respond } }),
  };
}

// Fix — the REAL server's relay answers HTTP 400 for a refused approval.respond. The same
// response clears the request, so the standup push removes the wait and the banner (and its
// #detail-control-status) goes away; the composer status must still carry the outcome.
async function removeApprovalWait(page, id) {
  await page.evaluate((sid) => window.__CTM_MOBILE_TEST__.handleWsMessage({
    type: 'session-activity',
    sessions: [{ id: sid, status: 'running', ts: Date.now(), verdictAt: Date.now() + 60_000, wait: null }],
  }), id);
}

// The same push with a NEW request: the card now waits on another approval than the parked one.
async function pushApprovalWait(page, id, requestId) {
  await page.evaluate(({ sid, wait }) => window.__CTM_MOBILE_TEST__.handleWsMessage({
    type: 'session-activity',
    sessions: [{ id: sid, status: 'waiting_input', ts: Date.now(), verdictAt: Date.now() + 60_000, wait }],
  }), { sid: id, wait: hookParkApprovalWaitFixture({ approval: { requestId } }) });
}

// A row the phone attempted before it had an immutable command. It carries no `command`, so nothing
// may replay it: the load-time migration turns the deleted review state into an honest not_delivered
// The card explains it, and a repeat Approve answers with that same row.
function noCommandApprovalRow(sessionId, approvalId = RECORDER_APPROVAL_ID) {
  return {
    id: `phone_legacy_approval_${sessionId}`, type: 'approval.respond',
    body: { session_id: sessionId, approval_id: approvalId, decision: 'allow' },
    sessionId, text: 'Approve exact approval', actionKind: 'approval', actionKey: `${sessionId}:approval:allow`,
    attempts: 1, status: 'needs_attention', lastError: '',
  };
}

// The card and the composer carry this phone's own parked failure, never a queued sentence.
async function expectApprovalCardOutcome(page, text) {
  await expect(page.locator('#detail-control-status')).toHaveText(text);
  await expect(page.locator('#detail-control-status')).toHaveClass(/error/);
  await expect(page.locator('#detail-alert')).not.toContainText('queued on phone');
  await expect(page.locator('#composer-status')).toHaveText(text);
}

// A successful check drops the card's recovery control and reports the real, delivered outcome.
async function expectCardApprovalRecovered(page, entryId) {
  await expect(page.locator('#detail-control-status')).toHaveText('Approved.');
  await expect(page.locator('#detail-alert [data-remote-outbox-retry]')).toHaveCount(0);
  await expect.poll(() => page.evaluate((id) => window.__CTM_MOBILE_TEST__.remoteOutboxSnapshot()
    .entries.some((entry) => entry.id === id), entryId)).toBe(false);
}

// The legacy row is parked, explained on the card, and never replayed under a new command id. The
// explicit drain is the causal barrier — a replayed command would POST here.
async function expectNoCommandApprovalParked(page, apiRoutes) {
  await expect(page.locator('#detail-alert [data-remote-outbox-retry]')).toHaveCount(0);
  await expect(page.locator('#detail-alert .approval-recovery')).toContainText(NO_RECORD_TEXT);
  await page.locator('#detail-alert [data-detail-approval="approve"]').click();
  await expectApprovalCardOutcome(page, NO_RECORD_TEXT);
  await page.evaluate(() => window.__CTM_MOBILE_TEST__.drainRemoteOutbox());
  expect(apiRoutes.remoteMessages()).toBe(0);
  const entries = await page.evaluate(() => window.__CTM_MOBILE_TEST__.remoteOutboxSnapshot().entries);
  expect(entries).toHaveLength(1);
  expect(entries[0].command).toBeUndefined();
  expect(entries[0].status).toBe('not_delivered'); // migrated out of the deleted review state
}

async function captureApprovalRecoveryShot(page, testInfo) {
  const file = testInfo.outputPath('phone-approval-failure-recovery.png');
  await page.screenshot({ path: file });
  await testInfo.attach('phone-approval-failure-recovery', { path: file, contentType: 'image/png' });
}

module.exports = {
  RECORDER_APPROVAL_ID, LEGACY_APPROVAL_SESSION, NO_RECORD_TEXT, APPROVAL_UNVERIFIED_TEXT,
  hookParkApprovalWaitFixture, respondCard, removeApprovalWait, pushApprovalWait, noCommandApprovalRow,
  expectApprovalCardOutcome, expectCardApprovalRecovered,
  expectNoCommandApprovalParked, captureApprovalRecoveryShot,
};
