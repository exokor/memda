'use strict';

const PROVIDERS = new Set([
  'claude', 'claude-code', 'codex', 'gemini', 'opencode', 'cursor', 'shell', 'unknown',
]);
const PHASES = new Set([
  'preparing', 'spawning', 'loading', 'streaming', 'awaiting_user', 'ready', 'blocked', 'exited', 'cancelled',
]);
const TRANSITION_REASONS = new Set([
  'SPAWNED', 'PTY_BYTES', 'RENDERED_FRAME', 'VIEWPORT_SETTLED', 'BLOCKING_PROMPT', 'PROMPT_ANSWERED',
  'READY_SCREEN', 'NO_BYTE_DEADLINE', 'QUIET_DEADLINE', 'SAFETY_DEADLINE', 'PTY_EXIT', 'CANCEL',
]);
const FAILURE_REASONS = new Set([
  'no_provider_output', 'quiet_before_composer', 'resume_active_budget_exceeded', 'provider_exit',
  // CTM never got a readable terminal mirror, so the agent's readiness was never actually observed.
  'viewport_unreadable',
]);
const PROMPT_KINDS = new Set(['choice', 'approval', 'input', 'text', 'unknown']);
const REJECTION_REASONS = new Set([
  'session_not_found', 'stale_resume_generation', 'resume_prompt_not_active', 'stale_prompt',
  'invalid_prompt_navigation', 'choice_not_found', 'choice_verify_failed', 'session_not_live',
  'unknown',
]);
const STALE_SOURCES = new Set([
  ...TRANSITION_REASONS,
  'noByte-timer', 'quiet-timer', 'safety-timer', 'classify-timer',
  'viewport-classifier-start', 'viewport-classifier-finish',
  'viewport-classifier-superseded', 'viewport-classifier-epoch-superseded',
  'NO_BYTE_DEADLINE-capture', 'QUIET_DEADLINE-capture', 'SAFETY_DEADLINE-capture',
  'unknown',
]);

function label(value, allowed, fallback = 'unknown') {
  const text = String(value || fallback);
  return allowed.has(text) ? text : fallback;
}

function duration(value) {
  const numeric = Number(value);
  return Number.isFinite(numeric) ? Math.max(0, Math.round(numeric)) : 0;
}

function metric(name, properties) {
  return { name, properties };
}

function resumeTelemetryEvents(type, detail = {}) {
  if (type === 'resume-stale-event') {
    return [metric('ctm_resume_stale_event', {
      source: label(detail.source, STALE_SOURCES),
    })];
  }
  if (type === 'resume-prompt-rejected') {
    return [metric('ctm_resume_prompt_submit_rejected', {
      reason: label(detail.reason, REJECTION_REASONS),
      channel: detail.channel === 'navigation' ? 'navigation' : 'choice',
    })];
  }
  // Watchdog downgrade (mark, don't kill). Reuses the existing ctm_resume_watchdog_block
  // metric/reason taxonomy — `killed:false` is what distinguishes it from the legacy kill path.
  if (type === 'resume-stalled') {
    return [metric('ctm_resume_watchdog_block', {
      provider: label(detail.provider, PROVIDERS),
      reason: label(detail.code, FAILURE_REASONS),
      killed: false,
    })];
  }
  if (type !== 'resume-transition') return [];

  const provider = label(detail.provider, PROVIDERS);
  const from = label(detail.from, PHASES);
  const to = label(detail.to, PHASES);
  const reason = label(detail.reason, TRANSITION_REASONS);
  const promptKind = label(detail.promptKind, PROMPT_KINDS);
  const events = [metric('ctm_resume_transition', { provider, from, to, reason })];

  if (from === 'spawning' && to === 'loading' && reason === 'PTY_BYTES') {
    events.push(metric('ctm_resume_time_to_first_byte', {
      provider,
      duration_ms: duration(detail.firstByteMs),
    }));
  }
  // Fast-ready. Fires the moment a rendered-frame chunk (or first byte, for frame-detector-
  // less providers) clears _resumeLoading — this REPLACES ctm_resume_time_to_ready as the metric
  // the UI-facing gate is measured against; ctm_resume_time_to_ready still fires later at the
  // (now purely background) classifier READY_SCREEN.
  if ((from === 'spawning' || from === 'loading') && to === 'streaming' && reason === 'RENDERED_FRAME') {
    events.push(metric('ctm_resume_time_to_stream', {
      provider,
      duration_ms: duration(detail.elapsedMs),
    }));
  }
  if (to === 'awaiting_user') {
    events.push(metric('ctm_resume_time_to_prompt', {
      provider,
      prompt_kind: promptKind,
      duration_ms: duration(detail.elapsedMs),
    }));
  }
  if (from === 'awaiting_user' && to === 'loading') {
    events.push(metric('ctm_resume_awaiting_user', {
      provider,
      prompt_kind: promptKind,
      duration_ms: duration(detail.awaitingUserMs),
    }));
  }
  if (to === 'ready') {
    events.push(metric('ctm_resume_time_to_ready', {
      provider,
      duration_ms: duration(detail.elapsedMs),
    }));
  }
  if (to === 'blocked') {
    events.push(metric('ctm_resume_watchdog_block', {
      provider,
      reason: label(detail.failureReason, FAILURE_REASONS),
      killed: true,
    }));
  }
  return events;
}

module.exports = { resumeTelemetryEvents };
