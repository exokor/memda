'use strict';

// The CLASSIFIER half of
// the blocking-screen policy, split out of lib/blocking-screen-policy.js by the test-reach fix.
//
// WHY IT IS ITS OWN MODULE. The classifier is the only part that needs the vendor DETECTORS:
// the folder-trust reader (lib/claude-trust-dialog.js), the startup-dialog reader
// (lib/input-readiness.js), the provider detectors (workers/state-detectors/*) and the usage-limit
// adapter registry (lib/usage-limit/adapters). Every one of those is a heavy subtree, and the ONLY
// production caller is the wait path (server/parts/30-wait-state.js) — which already requires the
// adapter registry and the dialog readers for its own reasons.
//
// lib/blocking-screen-policy.js is the LEAF the rest needs — the contract table, the per-kind
// owner threshold, POLICY_ANSWERERS, FOLDER_TRUST_FOREIGN_REASONS — and it is required by
// lib/program/watchdog-lane-steps.js, which the program watchdog loads on every tick. Keeping the
// detectors in the leaf made every file in the leaf's closure reachable from every test that loads
// the watchdog (and from tests/claude-trust-dialog-answer.test.js), which pushed
// packages/ctm/lib/session-title-signals.js past 25 % of the test files and failed
// test-reach-lint's hubFilesOver25Pct ceiling. The table does not need a detector to be readable, so
// the detectors live here and the leaf stays a leaf.
//
// PURE: `classifyBlockingScreen` is text-in → kind-out (the only impure read is `adapterFor`, which
// is a lookup, and the detectors themselves, which are pure), so the wait path and the watchdog can
// never disagree about a screen's kind.

const { detectClaudeFolderTrustDialog, trustDialogNextStep } = require('./claude-trust-dialog');
const { detectClaudeStartupDialog } = require('./input-readiness');
const { getStateDetector } = require('../workers/state-detectors');
const { isCodexHookReview } = require('../workers/state-detectors/codex');
const { adapterFor } = require('./usage-limit/adapters');
// The leaf: the reason enum the folder-trust family is decided with (never a forked path check).
const { FOLDER_TRUST_FOREIGN_REASONS } = require('./blocking-screen-policy');

/** The `detectWaitingInput` REASON for a provider, or '' — a throwing detector names no dialog. */
function _waitingReason(providerId, text) {
  try {
    return String(getStateDetector(providerId)?.detectWaitingInput?.(text)?.reason || '');
  } catch {
    return ''; // REPORT-free: an unknown/partial detector is "no reason", never a throw (mirrors lib/wait-state.js)
  }
}

/** The usage-limit MENU, through the adapter's own `readUi` (the detector for this row). */
function _isUsageLimitScreen(providerId, text) {
  const adapter = adapterFor(providerId);
  if (!adapter || typeof adapter.readUi !== 'function') return false;
  try {
    return adapter.readUi({ text, rows: null }).ui === 'menu';
  } catch {
    return false; // expected: a provider whose adapter cannot read the text is "not a limit screen"
  }
}

/** The auto-mode billing notice, through the Claude detector's own matcher. */
function _isAutoModeNotice(providerId, text) {
  try {
    const detect = getStateDetector(providerId)?.detectAutoModeBillingNotice;
    return typeof detect === 'function' ? !!detect(text) : false;
  } catch {
    return false; // expected: no notice detector on this provider is "not a notice"
  }
}

/** The provider-native `/model` picker ("Select model"), through the Claude detector's own matcher. */
function _isModelSwitch(providerId, text) {
  try {
    const detect = getStateDetector(providerId)?.detectInteractionOwnership;
    return typeof detect === 'function' ? detect(text)?.type === 'settings-selector' : false;
  } catch {
    return false; // expected: a provider with no settings selector is "not a model switch"
  }
}

function _foreignReason(reason) {
  return FOLDER_TRUST_FOREIGN_REASONS.includes(String(reason || ''));
}

/**
 * The folder-trust FAMILY. A trust screen with a recorded policy failure is the foreign
 * or the failed variant (`session._blockingScreenPolicyFailed`); a trust screen with no marker
 * yet is the `folder_trust` policy tier. When no marker is present but the caller supplies the
 * session's trust-covered dirs, the decision is asked directly — never a forked path check.
 * @returns {'folder_trust'|'folder_trust_foreign'|'folder_trust_policy_failed'|null}
 */
function _folderTrustKind(text, a) {
  const hit = detectClaudeFolderTrustDialog(text);
  if (!hit) return null;
  const failed = a.policyFailed && typeof a.policyFailed === 'object' ? a.policyFailed : null;
  if (failed) return _foreignReason(failed.reason) ? 'folder_trust_foreign' : 'folder_trust_policy_failed';
  if (Array.isArray(a.trustedDirs) && a.trustedDirs.length) {
    const step = trustDialogNextStep({ hit, trustedDirs: a.trustedDirs, homeDir: a.homeDir });
    if (step.action === 'refuse') {
      return _foreignReason(step.reason) ? 'folder_trust_foreign' : 'folder_trust_policy_failed';
    }
  }
  return 'folder_trust';
}

/**
 * The ONE classifier for every blocking screen. Order (first match wins):
 *   usage_limit → folder_trust family → settings_trust → login → model_switch → hooks_review →
 *   outside_read → auto_mode_notice → dialog.
 * The `auto_mode_notice` row is recognised here so the table is total; in the wait path it is claimed
 * earlier (lib/wait-state.js returns `kind:'notice'` before the dialog detectors run).
 * @param {{providerId?:string, screenText?:string, policyFailed?:{reason?:string}|null,
 *   trustedDirs?:string[], homeDir?:string}} [a]
 * @returns {string} a key of BLOCKING_SCREEN_POLICY
 */
function classifyBlockingScreen(a = {}) {
  const text = String(a.screenText == null ? '' : a.screenText);
  const providerId = a.providerId ? String(a.providerId) : '';
  if (!text.trim()) return 'dialog';
  if (_isUsageLimitScreen(providerId, text)) return 'usage_limit';
  const folderKind = _folderTrustKind(text, a);
  if (folderKind) return folderKind;
  if (/Yes, I trust these settings/i.test(text)) return 'settings_trust';
  if (detectClaudeStartupDialog(text).kind === 'login') return 'login';
  if (_isModelSwitch(providerId, text)) return 'model_switch';
  if (isCodexHookReview(text)) return 'hooks_review';
  if (_waitingReason(providerId, text) === 'outside_read') return 'outside_read';
  if (_isAutoModeNotice(providerId, text)) return 'auto_mode_notice';
  return 'dialog';
}

module.exports = {
  classifyBlockingScreen,
};
