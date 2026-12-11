'use strict';

// A managed push owns durable admission until its synchronous Git child exits.

const path = require('path');
const state = require('./state');
const admission = require('./publication-admission');
const { landingError } = require('./git');

const AUTH_FIELDS = ['epochId', 'generation', 'certificateDigest', 'promotionToken'];
const INVALID_ARGUMENT = 'publication_invalid_argument';
const TARGET_MISMATCH = 'publication_target_mismatch';
const STATE_UNREADABLE = 'publication_state_unreadable';
const ASYNC_CALLBACK = 'publication_async_callback';

function invalid(detail) {
  return landingError(INVALID_ARGUMENT, detail);
}

function requireFunction(value, name) {
  if (typeof value !== 'function') {
    throw invalid(name + ' must be a function');
  }
}

function readStatus(result) {
  if (!result || typeof result !== 'object') return null;
  if (Number.isInteger(result.status)) return result.status;
  return null;
}

function readStdout(result) {
  if (!result) return '';
  const out = result.stdout;
  if (typeof out === 'string') return out;
  if (Buffer.isBuffer(out)) return out.toString('utf8');
  return '';
}

function resolveRoot(runGit, explicitRoot) {
  if (explicitRoot !== undefined && explicitRoot !== null) {
    if (typeof explicitRoot !== 'string' || !path.isAbsolute(explicitRoot)) {
      throw invalid('root must be an absolute path');
    }
    return path.resolve(explicitRoot);
  }
  const result = runGit(['rev-parse', '--path-format=absolute', '--git-common-dir']);
  if (readStatus(result) !== 0) {
    throw landingError(STATE_UNREADABLE, 'cannot resolve the git common dir');
  }
  const commonDir = readStdout(result).trim();
  if (commonDir.length === 0 || !path.isAbsolute(commonDir)) {
    throw landingError(STATE_UNREADABLE, 'the git common dir is not an absolute path');
  }
  return path.join(commonDir, 'landing');
}

function resolveRemoteUrl(runGit, remote) {
  if (typeof remote !== 'string' || remote.length === 0) {
    throw invalid('remote must be a non-empty string');
  }
  const result = runGit(['remote', 'get-url', '--push', '--all', remote]);
  if (readStatus(result) !== 0) {
    throw landingError(STATE_UNREADABLE, 'cannot read the push url for the remote');
  }
  const urls = readStdout(result)
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
  if (urls.length !== 1) {
    throw landingError(TARGET_MISMATCH, 'the remote must expose exactly one push url');
  }
  return urls[0];
}

function authValues(request) {
  const auth = {};
  for (const field of AUTH_FIELDS) {
    auth[field] = request[field] === undefined ? null : request[field];
  }
  return auth;
}

function buildAdmissionRequest(request, remoteUrl) {
  return Object.assign(
    {
      remote: request.remote,
      remoteUrl,
      remoteBranch: request.branch,
      sha: request.sha,
    },
    authValues(request)
  );
}

function buildExtraEnv(receipt, request) {
  return {
    LAND_PUBLICATION_TOKEN: receipt.token,
    LAND_PUBLICATION_AUTH: JSON.stringify(authValues(request)),
  };
}

function isThenable(value) {
  if (value === null || value === undefined) return false;
  const type = typeof value;
  if (type !== 'object' && type !== 'function') return false;
  return typeof value.then === 'function';
}

function attachCleanupError(primary, cleanupError) {
  try {
    if (primary !== null && (typeof primary === 'object' || typeof primary === 'function')) {
      primary.cleanupError = cleanupError;
    }
  } catch (error) {
    /* expected: a frozen primary cannot accept cleanup metadata; its original failure is rethrown */
  }
  return primary;
}

function runAdmittedPush(runGit, request, push) {
  requireFunction(runGit, 'runGit');
  requireFunction(push, 'push');
  if (request === null || typeof request !== 'object' || Array.isArray(request)) {
    throw invalid('request must be an object');
  }

  const root = resolveRoot(runGit, request.root);
  state.ensureDirs(root);
  const remoteUrl = resolveRemoteUrl(runGit, request.remote);

  const receipt = admission.admitPublish(root, buildAdmissionRequest(request, remoteUrl));
  const token = receipt.token;

  let result;
  let retainAdmission = false;
  try {
    result = push(receipt, buildExtraEnv(receipt, request));
    if (isThenable(result)) {
      // An unexpected async operation may still be publishing. Keep the record
      // until owner death/recovery; never claim it drained because the callback returned.
      retainAdmission = true;
      throw landingError(ASYNC_CALLBACK, 'the push callback must be synchronous');
    }
  } catch (primary) {
    if (!retainAdmission) {
      try { admission.releasePublish(root, token); }
      catch (cleanupError) { attachCleanupError(primary, cleanupError); }
    }
    throw primary;
  }
  admission.releasePublish(root, token);
  return result;
}

module.exports = { runAdmittedPush };
