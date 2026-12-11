'use strict';

function _values(...inputs) {
  return inputs.flatMap((input) => Array.isArray(input) ? input : [input])
    .filter((value) => value !== undefined && value !== null)
    .map((value) => String(value).trim())
    .filter(Boolean);
}

function dedupeSamplesById(samples = []) {
  const deduped = new Map();
  for (const sample of samples) {
    if (!sample || !String(sample.id || '').trim()) continue;
    const existing = deduped.get(sample.id);
    const target = existing || sample;
    const sourceIds = new Set(_values(
      existing?.source_message_ids,
      existing?.source_message_id,
      sample.source_message_ids,
      sample.source_message_id,
    ));
    const sessionIds = new Set(_values(
      existing?.source_session_ids,
      existing?.session_id,
      sample.source_session_ids,
      sample.session_id,
    ));
    if (!existing) deduped.set(sample.id, target);
    if (sourceIds.size) target.source_message_ids = Array.from(sourceIds).sort();
    if (sessionIds.size) target.source_session_ids = Array.from(sessionIds).sort();
  }
  return Array.from(deduped.values());
}

module.exports = { dedupeSamplesById };
