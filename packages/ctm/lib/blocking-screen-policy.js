'use strict';

//
// WHY THIS MODULE EXISTS. The folder-trust pre-write is hardened and CTM's OWN
// folder-trust dialog is answered. Both leave one gap: the REST of the blocking screens. An earlier
// incident showed the generic path — `block_code:'dialog'`, an EM ledger row at 10 min, the
// owner asked at 15 min — is only right for a dialog an EM can actually answer. A login screen, a
// settings-trust prompt, or a folder-trust screen whose policy answer failed has no EM answer at
// all, so the 15-min EM window is pure delay. This module is the ONE table that says, per
// blocking screen, who can answer it and when.
//
// The table is the contract. Every row is frozen; every kind names its `answer` and its
// `ownerAfterMs`:
//   * `policy`           — an answerer in POLICY_ANSWERERS types the key (every keystroke is audited),
//                          and POLICY_BACKSTOP_MS is the owner's BACKSTOP: if the answerer never
//                          settles the screen, the owner is asked rather than nobody;
//   * `owner`            — nobody but the owner can answer: the question opens at FIRST detection
//                          (`ownerAfterMs: 0`), not after the EM's 15-min window;
//   * `em_then_owner`    — the EM's key door runs first, the owner at LANE_DIALOG_OWNER_MS (15 min,
// unchanged).
//   * `usage_limit_flow` — lib/program/usage-limit-owner.js owns the ONE question per episode, and
//                          NO policy (or EM) ever presses the usage-credits option.
// `null` for `ownerAfterMs` therefore means "this step never asks; another flow owns it" and is legal
// ONLY for `usage_limit_flow` — the completeness meta-test fails any other row that carries it
// (a policy row with `null` was a never-stall hole of its own).
//
// THIS MODULE IS A LEAF, ON PURPOSE (test-reach fix). It requires `./env-flags` and
// NOTHING else. The classifier — the one part that needs the vendor detectors
// (lib/claude-trust-dialog.js, lib/input-readiness.js, workers/state-detectors/*,
// lib/usage-limit/adapters) — lives in lib/blocking-screen-classify.js, and only the wait path
// (server/parts/30-wait-state.js) requires it. lib/program/watchdog-lane-steps.js loads THIS file on
// every watchdog tick; when the detectors lived here, every test that loads the watchdog (and
// tests/claude-trust-dialog-answer.test.js) reached them too, pushing
// packages/ctm/lib/session-title-signals.js past 25 % of the test files and failing
// test-reach-lint's hubFilesOver25Pct ceiling. The table is readable without a detector, so the
// detectors moved out and the leaf stayed a leaf.
//
// `LANE_DIALOG_OWNER_MS` is INLINED below rather than required from lib/program/lane-dialog-owner.js:
// that module reaches lib/program/lane-key.js → lib/blocking-dialog.js → … → db.js, the exact heavy
// chain this split exists to keep out of the leaf. tests/blocking-screen-policy.test.js pins the
// copy to lane-dialog-owner's own export, so the two can never drift silently.
//
// PURE except for the flag read: the table is data in → row out.

const { boolFlag } = require('./env-flags');

/**
 * The `em_then_owner` window: 15 min, the pinned value (lib/program/lane-dialog-owner.js
 * #LANE_DIALOG_OWNER_MS), copied here so the leaf does not require that module's heavy closure.
 * MUST equal lane-dialog-owner's export; pinned by tests/blocking-screen-policy.test.js.
 * @type {number}
 */
const LANE_DIALOG_OWNER_MS = 15 * 60e3;

// The ONE flag for the whole policy. Default ON in source (`boolFlag(name, true)`), never via
// plist/.env. Off restores today's behaviour exactly: the generic `dialog` kind and the 15-min owner
// fallback for every screen.
// The name is also written as a LITERAL at both `boolFlag` call sites below (not only through this
// constant), because the stabilization registry authenticates a feature-flag surface by the literal a
// typed accessor is called with (`release/ownership-registry.json`, `feature-flag:CTM_BLOCKING_SCREEN_POLICY`).
const POLICY_FLAG = 'CTM_BLOCKING_SCREEN_POLICY';

// A `policy` row may NOT answer `null`. `null` reads as "this step never asks",
// so a policy answerer that never settles its screen — `CTM_CLAUDE_TRUST_DIALOG_ANSWER=0`, every
// viewport read failing (the answerer returns null and sets no marker), a non-claude agent type, or a
// path that never reaches the answerer at all — would leave the lane parked on that screen for ever,
// with nobody asked: the 81-minute incident again. POLICY_BACKSTOP_MS is the bound. A policy
// answer is capped at ≤60 s and the watchdog ticks every 60 s, so 2 min means the policy demonstrably had its
// chance; the owner question then opens and the lane cannot stall silently.
const POLICY_BACKSTOP_MS = 2 * 60e3;

/** The contract table, verbatim, plus the backstop above on its two `policy` rows. Frozen: no caller may mutate a row. */
const BLOCKING_SCREEN_POLICY = Object.freeze({
  folder_trust: Object.freeze({ answer: 'policy', ownerAfterMs: POLICY_BACKSTOP_MS }), // server/parts/13-remote-terminal.js
  folder_trust_foreign: Object.freeze({ answer: 'owner', ownerAfterMs: 0 }),
  folder_trust_policy_failed: Object.freeze({ answer: 'owner', ownerAfterMs: 0 }),
  settings_trust: Object.freeze({ answer: 'owner', ownerAfterMs: 0 }),
  login: Object.freeze({ answer: 'owner', ownerAfterMs: 0 }),
  auto_mode_notice: Object.freeze({ answer: 'policy', ownerAfterMs: POLICY_BACKSTOP_MS }), // existing 13-remote-terminal.js:607
  outside_read: Object.freeze({ answer: 'em_then_owner', ownerAfterMs: LANE_DIALOG_OWNER_MS }), // seeded; if it shows anyway
  // The ONE row that legitimately answers `null`: lib/program/usage-limit-owner.js owns the single
  // question per usage-limit episode (`usage_limit_flow`), so this step must never add a second one —
  // and the menu is never keyed at all. Every other row must be a finite number.
  usage_limit: Object.freeze({ answer: 'usage_limit_flow', ownerAfterMs: null }),
  model_switch: Object.freeze({ answer: 'em_then_owner', ownerAfterMs: LANE_DIALOG_OWNER_MS }),
  hooks_review: Object.freeze({ answer: 'em_then_owner', ownerAfterMs: LANE_DIALOG_OWNER_MS }),
  dialog: Object.freeze({ answer: 'em_then_owner', ownerAfterMs: LANE_DIALOG_OWNER_MS }), // generic fallback
});

// `session._blockingScreenPolicyFailed.reason` → kind. A path the session does
// NOT trust, or CTM's own home directory, is a FOREIGN folder — no policy may answer it (owner).
// Every other refusal reason, and an `unverified` answer, is a POLICY FAILURE (owner) — CTM tried
// and could not, so the human takes over.
const FOLDER_TRUST_FOREIGN_REASONS = Object.freeze(['path_not_trusted', 'home_dir']);

/** The keystroke-allowlist registry: every answerer a `policy` row names. */
const POLICY_ANSWERERS = Object.freeze([
  Object.freeze({
    name: '_maybeAnswerClaudeFolderTrust',
    kind: 'folder_trust',
    source: 'packages/ctm/server/parts/13-remote-terminal.js',
    // Down off CANCEL, then Enter only after a fresh read proves the caret is on confirm.
    writes: Object.freeze(['\x1b[B', '\r']),
    enterGuard: 'confirm',
    labels: Object.freeze(['claude-trust-dialog-down', 'claude-trust-dialog-confirm']),
  }),
  Object.freeze({
    name: '_maybeAutoContinueAutoModeNotice',
    kind: 'auto_mode_notice',
    source: 'packages/ctm/server/parts/13-remote-terminal.js',
    // The existing notice answer (unchanged): one Enter, only after the same fingerprint repaints.
    writes: Object.freeze(['\r']),
    enterGuard: 'fingerprint',
    labels: Object.freeze(['auto-mode-notice-continue']),
  }),
]);

/**
 * The contract row for `kind`, or the generic `dialog` row for an unknown kind. Returns the FROZEN row.
 * @param {string} kind
 * @returns {{answer:string, ownerAfterMs:(number|null)}}
 */
function blockingScreenPolicy(kind) {
  return BLOCKING_SCREEN_POLICY[String(kind || '')] || BLOCKING_SCREEN_POLICY.dialog;
}

/**
 * Wiring: the owner-question threshold for a kind, AFTER the flag. With `CTM_BLOCKING_SCREEN_POLICY`
 * off (or unset to a falsy spelling) this is `LANE_DIALOG_OWNER_MS` for EVERY kind — today's behaviour.
 * `null` is legal for the ONE `usage_limit_flow` row: lib/program/usage-limit-owner.js owns
 * that episode's single question, and every other row is a finite number — a policy row is bounded
 * by POLICY_BACKSTOP_MS, never by "nobody".
 * @param {string} kind
 * @returns {number|null}
 */
function blockingScreenOwnerAfterMs(kind) {
  if (!boolFlag('CTM_BLOCKING_SCREEN_POLICY', true)) return LANE_DIALOG_OWNER_MS;
  return blockingScreenPolicy(kind).ownerAfterMs;
}

/** The flag, read at call time (never cached), so an operator who sets it before boot is honoured. */
function blockingScreenPolicyEnabled() {
  return boolFlag('CTM_BLOCKING_SCREEN_POLICY', true);
}

module.exports = {
  POLICY_FLAG,
  POLICY_BACKSTOP_MS,
  LANE_DIALOG_OWNER_MS,
  BLOCKING_SCREEN_POLICY,
  POLICY_ANSWERERS,
  FOLDER_TRUST_FOREIGN_REASONS,
  blockingScreenPolicy,
  blockingScreenOwnerAfterMs,
  blockingScreenPolicyEnabled,
};
