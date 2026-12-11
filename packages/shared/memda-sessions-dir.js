'use strict';

const path = require('path');
const os = require('os');

// The single resolver for Memda's session transcript root,
// shared between packages/ctm/lib/memda-transcript.js and packages/agent/coding/workspace-replay.js
// (previously two verbatim-duplicated copies). A test context
// (CTM_NETWORK_GUARD_CONTEXT ending in `-tests`/`-e2e`) that reaches the final
// `~/.memda/sessions` fallback without an explicit override is the exact mechanism that could write
// a test transcript (mkdtemp cwds) into the user's live sessions dir — this throws instead of
// silently writing there.
//
// The agent's own root (packages/agent/session-files.js) resolves through
// agentSessionsDir below instead of `<data>/sessions` when it carries no pin, so an unpinned
// install's history lives exactly where CTM lists it. agentSessionReadRoots adds the
// pre-consolidation location as a READ-ONLY fallback for an install the migrator has not moved yet.

// This build's brand home dir name: the ONE literal the oss export renames, so the destination tree
// resolves its own home and the tools tree resolves this one — never a second spelling.
const HOME_DIR_NAME = '.memda';

function defaultSessionsDir(env = process.env) {
  if (env.MEMDA_SESSIONS_DIR) return env.MEMDA_SESSIONS_DIR;
  if (env.MEMDA_DEV_DIR) return path.join(env.MEMDA_DEV_DIR, 'sessions');
  if (env.MEMDA_DATA_DIR && env.MEMDA_DATA_DIR !== path.join(os.homedir(), HOME_DIR_NAME, 'data')) {
    return path.join(env.MEMDA_DATA_DIR, 'sessions');
  }
  const guardCtx = String(env.CTM_NETWORK_GUARD_CONTEXT || '');
  if (/-(tests|e2e)$/.test(guardCtx)) {
    const err = new Error('MEMDA_SESSIONS_DIR_REQUIRED_IN_TESTS: a test context reached the live Memda sessions dir without MEMDA_SESSIONS_DIR; use tests/helpers/temp-memda-sessions.js');
    err.code = 'MEMDA_SESSIONS_DIR_REQUIRED_IN_TESTS';
    throw err;
  }
  // CTM_DATA_DIR belongs to the task manager; Memda transcripts stay in Memda-owned storage.
  return path.join(os.homedir(), HOME_DIR_NAME, 'sessions');
}

// The AGENT's (packages/agent/session-files.js) session-transcript root. A pin wins, whatever its value:
// MEMDA_SESSION_DIR itself, else <MEMDA_DATA_DIR>/sessions — exactly what every install running
// today (pinned or flat) resolved before this chain existed, so it keeps resolving the same. With no
// pin the agent follows defaultSessionsDir above, so the transcripts it writes are the ones CTM
// lists; MEMDA_SESSIONS_DIR/MEMDA_DEV_DIR therefore steer the agent only when neither agent pin is
// set (they were ignored here before). The test-context guard above is inherited on purpose: an
// unpinned test context must throw here too rather than resolve (and write into) the live dir.
function agentSessionsDir(env = process.env) {
  if (env.MEMDA_SESSION_DIR) return env.MEMDA_SESSION_DIR;
  if (env.MEMDA_DATA_DIR) return path.join(env.MEMDA_DATA_DIR, 'sessions');
  return defaultSessionsDir(env);
}

// Every root an agent READ may consult, the current one first. <data>/sessions is the
// pre-consolidation unpinned location: an install with a pin already resolves there (or never used
// it), so the fallback exists only for an unpinned install the migrator has not moved yet — hiding
// those transcripts would lose history a listing or a title lookup should still show. WRITES never
// use this; resolveSessionFile stays pinned to agentSessionsDir.
function agentSessionReadRoots(env = process.env) {
  const root = agentSessionsDir(env);
  if (env.MEMDA_SESSION_DIR || env.MEMDA_DATA_DIR) return [root];
  const legacy = path.join(os.homedir(), HOME_DIR_NAME, 'data', 'sessions');
  return path.resolve(legacy) === path.resolve(root) ? [root] : [root, legacy];
}

module.exports = { defaultSessionsDir, agentSessionsDir, agentSessionReadRoots };
