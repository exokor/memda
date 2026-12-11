'use strict';
const S = require('../state');
const functions1 = require('../parts/01-functions');
const DEFAULT_RECONCILE_MS = 1000;
const DEFAULT_ACK_WINDOW_MS = 8000;
const DEFAULT_MAX_ACK_RETRIES = 1;
const UNCONFIRM_CEILING_MS = 120_000;
const BLIND_RECHECK_MS = 5_000;
const RETRO_CONFIRM_MS = 300_000;
const DEFAULT_AGE_ALARM_MS = 10000;



// Server-side image-delivery reconciler.
//
// Owns the per-session "ready draft -> attached" lifecycle from SERVER truth instead of a
// client's local xterm mirror: readiness is computed from the provider
// status bus + restore runtime (see computeReadiness), acknowledgement is computed from the
// server's own headless mirror (see composerProbe dependency, backed by the
// `composer-probe` op in lib/headless-term-service.js), and every non-terminal draft gets a
// deadline and a deterministic transition on expiry via a level-triggered tick —
// event nudges PLUS a timer while any session has non-terminal drafts, no busy loop when
// idle (Kubernetes-controller-style reconciliation, not edge-triggered callbacks).
//
// This module is pure I/O-orchestration around two testable pure functions:
//   computeReadiness(signals)     -- session-level readiness + wait reason
//   planSessionTick(params)       -- the full state x event x deadline decision table
// Both take/return plain objects so the state machine can be table-tested without touching
// any timers, workers, or the media store.

{ const __split_t = require('../../terminal-image-orchestration'); S.composerReadyForImage = __split_t.composerReadyForImage; }
{ const __split_t = require('../../terminal-image-token-ack'); S.detectAddedToken = __split_t.detectAddedToken; }
{ const __split_t = require('../../terminal-draft-publication'); S.createDraftPublicationHook = __split_t.createDraftPublicationHook; }







// Any draft sitting in a non-terminal state (ready/wait or
// delivery_pending/ack) this long gets ONE age-alarm diagnostic + console.warn, deduped per
// attachment per threshold crossing (see onAgeAlarm below) -- "no absorbing states"
// needs an OBSERVABLE floor, not just a correctness one.


S.WAIT_REASONS = ['provider_busy', 'approval_open', 'choice_open', 'restoring', 'resuming', 'ack_blind', 'composer_unknown', 'none'];

S.__module.exports = {
  createImageDeliveryReconciler: functions1.createImageDeliveryReconciler,
  computeReadiness: functions1.computeReadiness,
  planSessionTick: functions1.planSessionTick,
  probeEvidence: functions1.probeEvidence,
  WAIT_REASONS: S.WAIT_REASONS,
  DEFAULT_RECONCILE_MS,
  DEFAULT_ACK_WINDOW_MS,
  DEFAULT_MAX_ACK_RETRIES,
  DEFAULT_AGE_ALARM_MS,
  UNCONFIRM_CEILING_MS,
  BLIND_RECHECK_MS,
  RETRO_CONFIRM_MS,
};