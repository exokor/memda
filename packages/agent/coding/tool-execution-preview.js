'use strict';

function previewInput(input) {
  return previewJson(input, 2000);
}

function previewResult(result) {
  return previewJson(result, 4000);
}

function previewJson(value, max) {
  try {
    const json = JSON.stringify(value);
    if (!json || json.length <= max) return value;
    return { preview: `${json.slice(0, Math.max(0, max - 24))}\n[preview truncated]`, truncated: true };
  } catch {
    return String(value);
  }
}

module.exports = { previewInput, previewResult };
