'use strict';

// Review bases reach `git diff` from the review routes' `base` query value. A value
// that git would parse as an option (`--output=<file>`, `-O<file>`, …) must never get
// there, so every caller-supplied ref goes through this module:
//
//  - the review sentinels are mapped explicitly by their callers ('' = working tree,
//    '--staged', '--uncommitted', '--vs-main', 'HEAD');
//  - any other value must not start with '-' and may only use a conservative ref
//    alphabet (letters, digits and `._/-~^@{}`);
//  - a value that passes is resolved with `git rev-parse --verify --quiet
//    --end-of-options <value>^{commit}`, and only the resulting full object id is
//    handed to `git diff` (which also gets `--end-of-options` before revisions).
//    `HEAD` and a full object id already name one revision and cannot be read as an
//    option, so they pass through without that extra spawn (the default review base
//    and the registry's badge polling call with exactly these).

const { tagRouteValidationError } = require('./route-error');

const REVIEW_BASE_SENTINELS = Object.freeze(['', 'HEAD', '--staged', '--uncommitted', '--vs-main']);
const REVIEW_REF_PATTERN = /^[A-Za-z0-9._/~^@{}-]+$/;
const MAX_REVIEW_REF_LENGTH = 256;
const OBJECT_ID_PATTERN = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;

function invalidReviewBase(message) {
  return tagRouteValidationError(new Error(message), { code: 'CTM_INVALID_REVIEW_BASE', status: 400 });
}

// Throws (HTTP 400 when it reaches a route) unless `ref` is a plausible git revision.
function assertReviewRefShape(ref) {
  const value = typeof ref === 'string' ? ref : '';
  if (!value) throw invalidReviewBase('review base is required');
  if (value.startsWith('-')) throw invalidReviewBase('review base must not start with "-"');
  if (value.length > MAX_REVIEW_REF_LENGTH || !REVIEW_REF_PATTERN.test(value)) {
    throw invalidReviewBase('review base contains characters that are not allowed in a ref');
  }
  return value;
}

// The review routes' `base` parameter: one of the sentinels, or a ref-shaped value.
function assertReviewBase(base) {
  const value = typeof base === 'string' ? base : '';
  if (REVIEW_BASE_SENTINELS.includes(value)) return value;
  return assertReviewRefShape(value);
}

// Resolve a caller-supplied ref to the full id of the commit it names. `gitSafe(cwd,
// args)` runs git and returns trimmed stdout, or null on failure.
async function resolveReviewCommit(gitSafe, cwd, ref) {
  const value = assertReviewRefShape(ref);
  if (value === 'HEAD' || OBJECT_ID_PATTERN.test(value)) return value;
  const out = await gitSafe(cwd, ['rev-parse', '--verify', '--quiet', '--end-of-options', `${value}^{commit}`]);
  const sha = String(out || '').trim().split('\n').pop();
  if (!OBJECT_ID_PATTERN.test(sha)) throw invalidReviewBase(`unknown review base: ${value}`);
  return sha;
}

module.exports = {
  REVIEW_BASE_SENTINELS,
  assertReviewBase,
  assertReviewRefShape,
  resolveReviewCommit,
};
