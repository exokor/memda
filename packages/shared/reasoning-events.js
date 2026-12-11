'use strict';

const AVAILABILITIES = new Set(['unknown', 'enabled', 'disabled', 'unsupported']);
const VISIBILITIES = new Set(['unknown', 'summary', 'raw', 'redacted', 'omitted']);
const SOURCES = new Set(['request_policy', 'provider', 'legacy']);
const EVIDENCE = new Set(['request', 'provider_block', 'model_step_finished']);

function enumValue(value, allowed, fallback) {
  const normalized = String(value == null ? '' : value).trim().toLowerCase();
  return allowed.has(normalized) ? normalized : fallback;
}

function nullableId(value) {
  const normalized = String(value == null ? '' : value).trim();
  return normalized || null;
}

function reasoningAvailabilityForEffort(effort, options = {}) {
  if (options.supported === false) return 'unsupported';
  if (effort == null || effort === '') return 'unknown';
  return String(effort).trim().toLowerCase() === 'off' ? 'disabled' : 'enabled';
}

function normalizeReasoningState(value = {}, defaults = {}) {
  const input = value && typeof value === 'object' ? value : {};
  const fallback = defaults && typeof defaults === 'object' ? defaults : {};
  return {
    availability: enumValue(input.availability ?? fallback.availability, AVAILABILITIES, 'unknown'),
    visibility: enumValue(input.visibility ?? fallback.visibility, VISIBILITIES, 'unknown'),
    effort: input.effort == null ? (fallback.effort == null ? null : String(fallback.effort)) : String(input.effort),
    source: enumValue(input.source ?? fallback.source, SOURCES, 'legacy'),
    messageId: nullableId(input.messageId ?? input.message_id ?? fallback.messageId),
    sectionId: nullableId(input.sectionId ?? input.section_id ?? fallback.sectionId),
  };
}

function createReasoningDelta(value = {}) {
  const visibility = enumValue(value.visibility, VISIBILITIES, 'unknown');
  if (visibility !== 'summary' && visibility !== 'raw') {
    throw new TypeError('Reasoning delta visibility must be summary or raw');
  }
  const messageId = nullableId(value.messageId ?? value.message_id);
  const sectionId = nullableId(value.sectionId ?? value.section_id);
  if (!messageId || !sectionId) throw new TypeError('Reasoning delta requires messageId and sectionId');
  const text = String(value.text == null ? '' : value.text);
  return {
    type: 'reasoning_delta',
    text,
    visibility,
    messageId,
    sectionId,
    data: { text, visibility, messageId, sectionId },
  };
}

function normalizeReasoningDelta(event = {}, defaults = {}) {
  const data = event.data && typeof event.data === 'object' ? event.data : {};
  const text = String(data.text ?? event.text ?? event.delta ?? '');
  return {
    type: 'reasoning_delta',
    text,
    visibility: enumValue(data.visibility ?? event.visibility ?? event.providerVisibility, VISIBILITIES, 'unknown'),
    messageId: nullableId(data.messageId ?? event.messageId ?? defaults.messageId),
    sectionId: nullableId(data.sectionId ?? event.sectionId ?? event.partId ?? defaults.sectionId),
    redacted: data.redacted === true || event.redacted === true,
  };
}

function createReasoningStateEvent(value = {}) {
  const evidence = enumValue(value.evidence, EVIDENCE, '');
  if (!evidence) throw new TypeError('Reasoning state evidence must be request, provider_block, or model_step_finished');
  const state = normalizeReasoningState(value, {
    source: evidence === 'request' ? 'request_policy' : 'provider',
  });
  const event = {
    type: 'reasoning_state',
    ...state,
    evidence,
  };
  event.data = { ...state, evidence };
  if (state.visibility === 'redacted') {
    event.data.text = '';
    event.data.redacted = true;
  }
  return event;
}

function normalizeReasoningStateEvent(event = {}, defaults = {}) {
  const data = event.data && typeof event.data === 'object' ? event.data : {};
  const evidence = enumValue(data.evidence ?? event.evidence, EVIDENCE, 'provider_block');
  const state = normalizeReasoningState({ ...event, ...data }, defaults);
  return { type: 'reasoning_state', ...state, evidence };
}

module.exports = {
  AVAILABILITIES,
  VISIBILITIES,
  SOURCES,
  EVIDENCE,
  reasoningAvailabilityForEffort,
  normalizeReasoningState,
  createReasoningDelta,
  normalizeReasoningDelta,
  createReasoningStateEvent,
  normalizeReasoningStateEvent,
};
