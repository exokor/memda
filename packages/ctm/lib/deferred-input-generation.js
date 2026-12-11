'use strict';

function normalizeGeneration(value) {
  return Math.max(1, Math.floor(Number(value) || 1));
}

function enqueueDeferredInput(queue, data, generation, metadata = {}) {
  const next = Array.isArray(queue) ? queue.slice() : [];
  next.push({ data: String(data || ''), generation: normalizeGeneration(generation), ...(metadata || {}) });
  return next;
}

function drainDeferredInputs(queue, generation) {
  const target = normalizeGeneration(generation);
  const data = [];
  const entries = [];
  const stale = [];
  for (const entry of Array.isArray(queue) ? queue : []) {
    if (typeof entry === 'string') {
      data.push(entry);
      entries.push({ data: entry, generation: target });
      continue;
    }
    const normalized = {
      ...entry,
      data: String(entry?.data || ''),
      generation: normalizeGeneration(entry?.generation),
    };
    if (normalized.generation === target) {
      data.push(normalized.data);
      entries.push(normalized);
    }
    else stale.push(normalized);
  }
  return { data, entries, stale };
}

module.exports = { drainDeferredInputs, enqueueDeferredInput };
