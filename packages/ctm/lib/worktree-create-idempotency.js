'use strict';

const REQUEST_ID_RE = /^[A-Za-z0-9_-]{8,128}$/;

function normalizeRequestId(value) {
  const requestId = String(value || '').trim();
  return REQUEST_ID_RE.test(requestId) ? requestId : '';
}

function sameCreateInputs(job, params) {
  return String(job.cwd || '') === String(params.cwd || '')
    && String(job.name || '') === String(params.name || '')
    && String(job.namespace || '') === String(params.namespace || '')
    && String(job.baseBranch || '') === String(params.baseBranch || '');
}

function findReusableJob(jobs, params) {
  const requestId = normalizeRequestId(params && params.requestId);
  if (!requestId || !jobs || typeof jobs.values !== 'function') return null;
  for (const job of jobs.values()) {
    if (!job || job.requestId !== requestId) continue;
    if (sameCreateInputs(job, params)) return job;
    const error = new Error('This worktree create request id was already used with different inputs.');
    error.code = 'WORKTREE_CREATE_REQUEST_CONFLICT';
    error.statusCode = 409;
    throw error;
  }
  return null;
}

module.exports = {
  normalizeRequestId,
  findReusableJob,
};
