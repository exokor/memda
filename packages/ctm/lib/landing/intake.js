'use strict';
// A "queue intake closed" switch for a landing queue: the ONE reader of the freeze switch.
//
// New development happens in the open-source repository, so a landing queue that is
// being retired must stop ACCEPTING new work while everything already queued or running still lands.
// The switch is `git config` on the queue's OWN repository — never a checked-in file — so an operator
// flips it on the box without a commit, and a branch cannot weaken the policy that decides whether it
// lands:
//
//   landing.intake          `closed` closes intake; anything else / unset = open (today's behaviour).
//   landing.intakemessage   free text shown to a refused submitter.
//   landing.intakeallow     optional branch globs (space/comma separated, and/or `--get-all`) that are
//                           STILL accepted while closed, e.g. `land-quarantine*`.
//   landing.intakesince     ISO time intake was first observed closed. Optional: when unset, the
//                           FIRST reader (runner or submit) records the observation in the queue's own
//                           state dir (`<landing>/intake-since.json`, beside the queue's jobs) and
//                           clears it when intake reopens — nothing is ever hand-written into git
//                           config or into the queue's own refs/job files.
//
// `readIntake` is the whole read surface; `intakeRefusal` turns it into the typed refusal a submit
// throws; `lateJobRefusal` is the runner-admission twin (a job QUEUED after the switch, on a branch
// the allow list does not cover, is refused at the draw — so an old submitter binary cannot slip work
// into a frozen queue).
//
// NOT the branch-name glob helper: `train.js#globMatch` is git-PATHSPEC globbing, where `*` never
// crosses `/` (and `**` does). The branch semantics are spelled the other way — `*` matches any run
// of characters INCLUDING `/`, `?` exactly one — so a dedicated matcher is used here.

const fs = require('fs');
const path = require('path');
const { runGitRaw } = require('./git');
const state = require('./state');

const KEY_CLOSED = 'landing.intake';
const KEY_MESSAGE = 'landing.intakemessage';
const KEY_ALLOW = 'landing.intakeallow';
const KEY_SINCE = 'landing.intakesince';
const CLOSED_VALUE = 'closed';
const SINCE_FILENAME = 'intake-since.json';
// What every refusal says besides the operator's own `landing.intakemessage`: where the work should
// go instead. The open-source repository is the only place for new development.
const REDIRECT = 'This queue is closed to new work; land in the open-source repository instead.';

function configRaw(repoDir, args) {
  const res = runGitRaw(repoDir, ['config', ...args]);
  return res.status === 0 ? res.stdout : '';
}

// One scalar: the trim of `--get`, or null when unset/blank.
function configValue(repoDir, key) {
  const value = configRaw(repoDir, ['--get', key]).trim();
  return value || null;
}

// Every value `--get-all` returns, in order. A multi-line value cannot occur for a glob list; the
// reader splits the newline-delimited records and drops blanks.
function configValues(repoDir, key) {
  const raw = configRaw(repoDir, ['--get-all', key]);
  const out = [];
  for (const line of raw.split('\n')) {
    const value = line.trim();
    if (value) out.push(value);
  }
  return out;
}

// A branch glob is space- or comma-separated WITHIN a value, and a value may repeat (`--get-all`).
function splitAllow(values) {
  const out = [];
  for (const value of values) {
    for (const token of value.split(/[\s,]+/)) if (token) out.push(token);
  }
  return out;
}

// The branch glob: `*` = any run of characters INCLUDING `/`, `?` = exactly one character,
// anchored on the whole branch name. Regexes are memoized (one entry per distinct pattern).
const BRANCH_GLOB_CACHE = new Map();
function branchGlobMatch(pattern, branch) {
  if (typeof pattern !== 'string' || !pattern) return false;
  if (typeof branch !== 'string') return false;
  let re = BRANCH_GLOB_CACHE.get(pattern);
  if (!re) {
    let out = '^';
    for (const ch of pattern) {
      if (ch === '*') out += '.*';
      else if (ch === '?') out += '.';
      else out += ch.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    }
    re = new RegExp(`${out}$`);
    BRANCH_GLOB_CACHE.set(pattern, re);
  }
  return re.test(branch);
}

// The queue's own state dir (`<git-common-dir>/landing`) — the same root every other landing state
// file lives under, via `state.landingDir`. A directory that is not a git repository has none.
function sincePath(repoDir) {
  try {
    return path.join(state.landingDir(repoDir), SINCE_FILENAME);
  } catch (error) {
    /* expected: a caller outside a git repository has no queue state dir — `since` is then unknown */
    return null;
  }
}

function readSince(repoDir) {
  const file = sincePath(repoDir);
  if (!file) return null;
  try {
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
    return parsed && typeof parsed.since === 'string' && parsed.since ? parsed.since : null;
  } catch (error) {
    /* expected: intake has never been observed closed in this repository — no recorded `since` */
    return null;
  }
}

// First-observed-closed, written ONCE (mtime-free: the file is the record, not its timestamp). A
// writer that cannot persist the row still returns the honest observation of THIS call.
function recordSince(repoDir) {
  const existing = readSince(repoDir);
  if (existing) return existing;
  const since = new Date().toISOString();
  const file = sincePath(repoDir);
  if (!file) return since;
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, `${JSON.stringify({ contract: 1, since })}\n`);
  } catch (error) {
    /* REPORT: a queue state dir this process cannot write is a telemetry gap — the `since` returned
       here is still the honest first observation, and every later call re-reads the same absence */
    return since;
  }
  return since;
}

function clearSince(repoDir) {
  const file = sincePath(repoDir);
  if (!file) return;
  try {
    fs.rmSync(file, { force: true });
  } catch (error) {
    /* expected: rmSync with force cannot fail on an absent file, and any other error at worst leaves a
       stale `since` behind — it only widens the window in which a reopened queue reuses an old time,
       never blocking or refusing a call */
  }
}

/**
 * Read the switch from the TARGET repository's git config.
 *
 * @param {string} repoDir the repository whose landing queue is being submitted to (for a forward
 *   import, the integrator repo).
 * @param {{record?:boolean}} [options] `record` (default true) persists the first-observed-closed time
 *   in the queue's own state dir and clears it when intake reopens. A pure read (`land status
 *   --read-only`) passes `{ record: false }`.
 * @returns {{closed:boolean, message:string|null, allow:string[], since:string|null}}
 */
function readIntake(repoDir, options = {}) {
  const record = options.record !== false;
  const closed = configValue(repoDir, KEY_CLOSED) === CLOSED_VALUE;
  const message = configValue(repoDir, KEY_MESSAGE);
  const allow = splitAllow(configValues(repoDir, KEY_ALLOW));
  if (!closed) {
    if (record) clearSince(repoDir);
    return { closed: false, message, allow, since: null };
  }
  const configured = configValue(repoDir, KEY_SINCE);
  const since = configured || (record ? recordSince(repoDir) : readSince(repoDir));
  return { closed: true, message, allow, since };
}

// The one sentence a refusal carries: the operator's own message (if set) followed by the redirect
// that is ALWAYS present.
function refusalMessage(intake) {
  const custom = intake && typeof intake.message === 'string' ? intake.message.trim() : '';
  return custom ? `${custom} ${REDIRECT}` : REDIRECT;
}

/**
 * The typed refusal for a submit of `branch`, or null when intake admits it.
 * Codes a caller can assert on: `intake_closed`.
 */
function intakeRefusal(intake, branch) {
  if (!intake || !intake.closed) return null;
  if (typeof branch === 'string' && intake.allow.some((pattern) => branchGlobMatch(pattern, branch))) return null;
  return { code: 'intake_closed', message: refusalMessage(intake) };
}

/**
 * The runner-admission twin. A job whose `timestamps.queued` is AFTER `since`, whose branch
 * the allow list does not cover, is late — refused at the draw. A job queued BEFORE the switch (or
 * with no measurable boundary) is never refused here, so already-queued work still lands.
 */
function lateJobRefusal(intake, job) {
  const refusal = intakeRefusal(intake, job && job.branch);
  if (!refusal) return null;
  const queued = job && job.timestamps && job.timestamps.queued;
  if (!intake.since || !queued) return null;
  const queuedMs = Date.parse(queued);
  const sinceMs = Date.parse(intake.since);
  if (!Number.isFinite(queuedMs) || !Number.isFinite(sinceMs)) return null;
  return queuedMs > sinceMs ? refusal : null;
}

/**
 * The runner's `intake_suppressed` rows — the automatic auto-quarantine / auto-regenerate writes
 * it held back while intake was closed (`never-block-settle.js`), each naming the fix request it left
 * OPEN. Read straight from the append-only metrics stream (`<landing root>/metrics/<day>.jsonl`, one JSON
 * object per line) so `land status` needs no async read; a missing directory, a torn line or an
 * unreadable file is simply "nothing recorded here".
 */
function suppressedRows(root) {
  if (!root) return [];
  const dir = path.join(root, 'metrics');
  let names;
  try {
    names = fs.readdirSync(dir);
  } catch (error) {
    /* expected: a queue that has recorded no metric has no `metrics/` directory */
    return [];
  }
  const rows = [];
  for (const name of names) {
    if (!name.endsWith('.jsonl')) continue;
    let text;
    try {
      text = fs.readFileSync(path.join(dir, name), 'utf8');
    } catch (error) {
      /* expected: the file vanished between readdir and read (a rotation or a test cleanup) */
      continue;
    }
    for (const line of text.split('\n')) {
      if (!line.trim()) continue;
      let row;
      try {
        row = JSON.parse(line);
      } catch (error) {
        /* expected: a torn trailing line in the append-only metrics stream */
        continue;
      }
      if (row && row.event === 'intake_suppressed') rows.push(row);
    }
  }
  return rows;
}

/**
 * The `land status` surface. An OPEN (or absent) queue contributes NOTHING — an empty array —
 * so a repository that never used the switch prints exactly what it printed before it existed. A
 * closed queue prints the switch and its allow globs.
 *
 * While closed, the automatic writes the runner held back (`options.root` — the queue's landing
 * root) are named too, with the fix requests left open. Rows older than the current closure window
 * (`intake.since`) are left out, so a reopened-then-reclosed queue counts only what this closure held.
 */
function statusLines(intake, options = {}) {
  if (!intake || !intake.closed) return [];
  const lines = [`intake: closed (since ${intake.since || 'unknown'})`];
  const suppressed = suppressedRows(options.root).filter((row) => !intake.since || !row.at || row.at >= intake.since);
  if (suppressed.length) {
    const ids = [...new Set(suppressed.map((row) => row.fixRequest).filter(Boolean))];
    lines.push(`intake: closed — suppressed ${suppressed.length} auto-quarantine/regenerate write(s); fix-requests left open: ${ids.length ? ids.join(', ') : 'none named'}`);
  }
  if (Array.isArray(intake.allow) && intake.allow.length) lines.push(`intake allow: ${intake.allow.join(' ')}`);
  return lines;
}

module.exports = {
  KEY_CLOSED,
  KEY_MESSAGE,
  KEY_ALLOW,
  KEY_SINCE,
  SINCE_FILENAME,
  REDIRECT,
  branchGlobMatch,
  readIntake,
  intakeRefusal,
  lateJobRefusal,
  suppressedRows,
  statusLines,
};
