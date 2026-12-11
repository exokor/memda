'use strict';

// The task card the lead fills on `memda_delegate_implementation` /
// `memda_resume_worker`. Memda normalises it with its own `normalizeTaskCard` and
// forwards `task`, `route_reason` and `route_source` in the delegate body; CTM re-checks the
// shape here DEFENSIVELY -- a malformed card must refuse before any token, worker row or
// process exists, exactly like `effort`.
//
// Deliberately pure and side-effect-free (no DB, no fs, no crypto): the whole module is a
// shape check the create path and the resume path both call before their first side effect.
// DelegateError is the one production error type -- imported from proxy-route-readiness.js
// (which has no requires of its own), the same class delegate-worker.js re-exports.
const { DelegateError } = require('./proxy-route-readiness');

const TASK_CLASSES = ['implement', 'test-fix', 'debug', 'explore', 'review', 'census', 'docs', 'measure'];
const TASK_SIZES = ['S', 'M', 'L'];
const TASK_RISKS = ['low', 'high'];

const MAX_FILES = 32;
const MAX_FILE_PATH_CHARS = 512;
const MAX_SUMMARY_CHARS = 120;

// Control characters never belong in a stored summary (they survive JSON but break logs,
// terminals and any downstream table cell). C0 (U+0000..U+001F) plus DEL/U+007F.
const CONTROL_CHARS_RE = /[\u0000-\u001f\u007f]/g;

function _invalid(message) {
  return new DelegateError('task_invalid', 400, message);
}

/**
 * Validate and normalise a delegate task card.
 *
 * @param {object|null|undefined} task  the caller's card: { class, size, risk, files?, summary? }
 * @param {object} [opts]
 * @param {string} [opts.workerProfile]  'implementation' | 'review' | ... -- chooses the default class
 * @returns {{ class: string, size: string|null, risk: string|null, files: string[], summary: string }}
 * @throws {DelegateError} task_invalid (400) for any malformed field
 */
function checkTaskCard(task, { workerProfile } = {}) {
  const defaultClass = workerProfile === 'review' ? 'explore' : 'implement';
  if (task === undefined || task === null) {
    return { class: defaultClass, size: null, risk: null, files: [], summary: '' };
  }
  if (typeof task !== 'object' || Array.isArray(task)) {
    throw _invalid('task: must be an object');
  }

  if (typeof task.class !== 'string' || !TASK_CLASSES.includes(task.class)) {
    throw _invalid(`task.class: must be one of ${TASK_CLASSES.join(', ')}`);
  }
  const taskClass = task.class;

  if (task.size !== undefined && task.size !== null && !TASK_SIZES.includes(task.size)) {
    throw _invalid(`task.size: must be one of ${TASK_SIZES.join(', ')} or null`);
  }
  const size = task.size === undefined ? null : task.size;

  if (task.risk !== undefined && task.risk !== null && !TASK_RISKS.includes(task.risk)) {
    throw _invalid(`task.risk: must be one of ${TASK_RISKS.join(', ')} or null`);
  }
  const risk = task.risk === undefined ? null : task.risk;

  let files = [];
  if (task.files !== undefined && task.files !== null) {
    if (!Array.isArray(task.files)) throw _invalid('task.files: must be an array of repo-relative paths');
    if (task.files.length > MAX_FILES) throw _invalid(`task.files: at most ${MAX_FILES} entries`);
    files = task.files.map((entry) => {
      if (typeof entry !== 'string') throw _invalid('task.files: every entry must be a string');
      if (entry.length > MAX_FILE_PATH_CHARS) throw _invalid(`task.files: an entry exceeds ${MAX_FILE_PATH_CHARS} characters`);
      if (entry.startsWith('/')) throw _invalid('task.files: entries must be repo-relative, not absolute');
      if (entry.split('/').includes('..')) throw _invalid('task.files: entries must not contain a ".." segment');
      return entry;
    });
  }

  let summary = '';
  if (task.summary !== undefined && task.summary !== null) {
    if (typeof task.summary !== 'string') throw _invalid('task.summary: must be a string');
    summary = task.summary.replace(CONTROL_CHARS_RE, '');
    if (summary.length > MAX_SUMMARY_CHARS) throw _invalid(`task.summary: at most ${MAX_SUMMARY_CHARS} characters`);
  }

  return { class: taskClass, size, risk, files, summary };
}

module.exports = { TASK_CLASSES, TASK_SIZES, TASK_RISKS, MAX_FILES, MAX_FILE_PATH_CHARS, MAX_SUMMARY_CHARS, checkTaskCard };
