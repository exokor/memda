'use strict';

// Lead-cost routing:
// the task card a lead fills on `memda_delegate_implementation` / `memda_resume_worker`. The lead
// describes the work; Memda validates and forwards it in the explicit body; CTM stores it in
// `launch_json.task`; the helper-rules hook copies it onto the outcome row.
//
// Dependency-free and pure: `normalizeTaskCard` throws a `task_invalid` Error (with `detail`
// naming the offending field) rather than coercing, and the MCP dispatch calls it BEFORE any CTM
// call, so a malformed card launches nothing. An absent card is never an error: the class falls
// back to the worker profile's default and the other fields stay null/empty.

const TASK_CLASSES = Object.freeze(['implement', 'test-fix', 'debug', 'explore', 'review', 'census', 'docs', 'measure']);
const TASK_SIZES = Object.freeze(['S', 'M', 'L']);
const TASK_RISKS = Object.freeze(['low', 'high']);

// Files ≤ 32 entries, each a repo-relative path of ≤ 512 chars; summary ≤ 120 chars.
const MAX_FILES = 32;
const MAX_FILE_CHARS = 512;
const MAX_SUMMARY_CHARS = 120;
// The five fields the card may carry — anything else is refused (the schema's additionalProperties:
// false, enforced a second time here so a non-MCP caller cannot smuggle keys in).
const CARD_KEYS = Object.freeze(['class', 'size', 'risk', 'files', 'summary']);

// Control characters never reach the card (a summary is one line the panel may render).
// eslint-disable-next-line no-control-regex
const CONTROL_CHARS_RE = /[\u0000-\u001f\u007f-\u009f]/g;

/** The one refusal shape: code `task_invalid`, `detail` naming the field, never a silent coercion. */
function _invalid(detail) {
  const error = new Error(`task_invalid: ${detail}`);
  error.code = 'task_invalid';
  error.detail = detail;
  return error;
}

/** The class a card-less call gets from the worker profile (review → explore, else implement). */
function defaultTaskClass(workerProfile) {
  return workerProfile === 'review' ? 'explore' : 'implement';
}

function _enumOrThrow(value, allowed, field) {
  if (typeof value !== 'string' || !allowed.includes(value)) throw _invalid(field);
  return value;
}

function _filesOrThrow(files) {
  if (!Array.isArray(files)) throw _invalid('files');
  if (files.length > MAX_FILES) throw _invalid('files');
  return files.map((entry) => {
    if (typeof entry !== 'string' || entry.length === 0 || entry.length > MAX_FILE_CHARS) throw _invalid('files');
    if (entry.startsWith('/')) throw _invalid('files');
    if (entry.split('/').includes('..')) throw _invalid('files');
    return entry;
  });
}

function _summaryOrThrow(summary) {
  if (typeof summary !== 'string') throw _invalid('summary');
  if (summary.length > MAX_SUMMARY_CHARS) throw _invalid('summary');
  return summary.replace(CONTROL_CHARS_RE, '');
}

/**
 * The one normalizer. Pure and total over its documented inputs — every malformed card is a
 * `task_invalid` throw, and an absent card is the profile default.
 * @param {object|null|undefined} task
 * @param {{workerProfile?:string}} [options]
 * @returns {{class:string, size:string|null, risk:string|null, files:string[], summary:string}}
 */
function normalizeTaskCard(task, { workerProfile } = {}) {
  if (task == null) {
    return { class: defaultTaskClass(workerProfile), size: null, risk: null, files: [], summary: '' };
  }
  if (typeof task !== 'object' || Array.isArray(task)) throw _invalid('task');
  for (const key of Object.keys(task)) {
    if (!CARD_KEYS.includes(key)) throw _invalid(key);
  }
  const klass = _enumOrThrow(task.class, TASK_CLASSES, 'class');
  const size = task.size == null ? null : _enumOrThrow(task.size, TASK_SIZES, 'size');
  const risk = task.risk == null ? null : _enumOrThrow(task.risk, TASK_RISKS, 'risk');
  const files = task.files == null ? [] : _filesOrThrow(task.files);
  const summary = task.summary == null ? '' : _summaryOrThrow(task.summary);
  return { class: klass, size, risk, files, summary };
}

module.exports = {
  CARD_KEYS,
  MAX_FILES,
  MAX_FILE_CHARS,
  MAX_SUMMARY_CHARS,
  TASK_CLASSES,
  TASK_RISKS,
  TASK_SIZES,
  defaultTaskClass,
  normalizeTaskCard,
};
