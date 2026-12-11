'use strict';

// The on-disk location where bin/context-budget.js's
// measured floor is recorded per (cwd, profile), and the reader the read-only
// GET /api/context-budget route uses to serve it. Both sides import recordPathFor from
// here so they can never disagree on the path. Read-only for the server side --
// no secrets or prompt text live in the record; only the
// four fields the route returns.

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

function sha1(text) {
  return crypto.createHash('sha1').update(String(text), 'utf8').digest('hex');
}

// homeDir/.memda/context-budget/<sha1(cwd)>.<profile>.json
function recordPathFor({ homeDir, cwd, profile }) {
  const home = String(homeDir || '');
  const dir = path.join(home, '.memda', 'context-budget');
  const fileName = `${sha1(path.resolve(String(cwd || '')))}.${String(profile || 'core')}.json`;
  return path.join(dir, fileName);
}

// Returns { measured:false } for a missing or unparsable record, never throws.
function readContextBudgetRecord({ homeDir, cwd, profile }) {
  const recordPath = recordPathFor({ homeDir, cwd, profile });
  try {
    const raw = fs.readFileSync(recordPath, 'utf8');
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed.tokensEst !== 'number' || !Number.isFinite(parsed.tokensEst)) {
      return { measured: false };
    }
    return {
      measured: true,
      tokensEst: parsed.tokensEst,
      measuredAt: typeof parsed.measuredAt === 'number' ? parsed.measuredAt : null,
      profile: String(profile || 'core'),
      cwd: path.resolve(String(cwd || '')),
    };
  } catch {
    /* expected: no record written yet, or the file is unreadable/corrupt -- unmeasured */
    return { measured: false };
  }
}

module.exports = { recordPathFor, readContextBudgetRecord };
