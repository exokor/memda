'use strict';

// The one flag for the
// "machine pool made easy" program, `CTM_POOL_EASY`, default ON in source.
//
// It gates exactly two things:
//   * the new owner-readable `GET /api/pool/status` (404 `pool_easy_disabled` when off);
//   * the Machines-page pool member list (desktop + phone).
//
// It deliberately does NOT gate the bug fixes: those are correct at either setting, so a switch
// that restored the old row-deleting Leave would restore the bug it fixed. The `hasPool` predicate
// and the Leave row-deletion fix stay ungated.
//
// Registered through lib/env-flags.js so the raw `process.env.CTM_POOL_EASY` read lives in exactly
// one place (tools/flag-lint.js) and the truthiness parser is the shared one.

const { boolFlag, registerFlag } = require('./env-flags');

registerFlag('CTM_POOL_EASY', {
  kind: 'bool',
  default: true,
  expires: null,
  desc: 'Machine pool made easy: the owner-readable GET /api/pool/status and the Machines-page pool member list; 0 answers that route 404 pool_easy_disabled and hides the list',
});

/** True unless `CTM_POOL_EASY` is set to a falsy token. Default ON. */
function poolEasyEnabled() {
  return boolFlag('CTM_POOL_EASY', true);
}

module.exports = {
  poolEasyEnabled,
};
