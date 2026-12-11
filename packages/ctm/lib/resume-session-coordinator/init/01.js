'use strict';
const S = require('../state');
const recordClassify = require('../parts/01-record-classify');
const createResume = require('../parts/02-create-resume');



{ const __split_t = require('../../resume-attempt-state'); S.RESUME_EVENT = __split_t.RESUME_EVENT; S.RESUME_PHASE = __split_t.RESUME_PHASE; S.createResumeAttempt = __split_t.createResumeAttempt; S.normalizeGeneration = __split_t.normalizeGeneration; S.reduceResumeAttempt = __split_t.reduceResumeAttempt; S.serializeResumeAttempt = __split_t.serializeResumeAttempt; S.shouldVacatePrompt = __split_t.shouldVacatePrompt; }
{ const __split_t = require('../../resume-viewport-classifier'); S.classifyResumeViewport = __split_t.classifyResumeViewport; S.viewportFingerprint = __split_t.viewportFingerprint; }
{ const __split_t = require('../../resume-interstitial'); S.predictResumeInterstitial = __split_t.predictResumeInterstitial; }
{ const __split_t = require('../../resume-evidence-probe'); S.PROBE_RESPONSE_WINDOW_MS = __split_t.PROBE_RESPONSE_WINDOW_MS; S.evidenceProbeDecision = __split_t.evidenceProbeDecision; S.resumeEvidenceProbeEnabled = __split_t.resumeEvidenceProbeEnabled; S.resumeProbeEscalationEnabled = __split_t.resumeProbeEscalationEnabled; S.resumeProbeTelemetryEnabled = __split_t.resumeProbeTelemetryEnabled; }
{ const __split_t = require('../../input-readiness'); S.detectCodexStartupDialog = __split_t.detectCodexStartupDialog; S.inputReadinessDecision = __split_t.inputReadinessDecision; }


// Hard ceiling on classify-retry backoff attempts. Past this, an
// unknown/unreadable viewport stops re-arming the shared 'classify' timer slot and the quiet/safety
// watchdogs become the sole backstop, so a permanently unreadable mirror cannot hot-loop forever.


// How long an attempt may keep deferring because the mirror cannot be read (or is mid-write)
// before it is admitted through the ceiling event instead (resolveQuietDeadline).
// This is deliberately a TIME budget, not a poll count: the live quiet interval is
// RESUME_FIRSTFRAME_MS = 120s, so "six more polls" would have meant twelve MINUTES — worse than the
// 600s ceiling it exists to pre-empt. 45s is past any real mirror hiccup and far inside the ceiling.


S.__module.exports = { createResumeSessionCoordinator: createResume.createResumeSessionCoordinator, recordClassifyMiss: recordClassify.recordClassifyMiss };