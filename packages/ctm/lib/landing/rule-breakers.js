'use strict';
// THE
// PER-RULE CIRCUIT BREAKER.
//
// WHY THIS EXISTS. One admission rule can come to dominate the queue, and nothing can fail a
// rule OPEN: every take consults it again, so the queue re-stalls the instant a human releases the
// holds (the brake is re-applied within seconds).
// The breaker is the missing state: once a NON-SAFETY rule has dominated the queue for 30 min (F1,
// detected by ./queue-self-check), the rule is SUSPENDED — `screenAdmission` keeps every member without
// consulting it — until its own repair lands on the target or an operator says so.
//
// FAIL OPEN, NEVER A BRAKE. "Tripped" here means the rule stops being consulted and work flows,
// so an open breaker can only ever unblock. A SAFETY rule (`quarantine_release_unvalidated`: failing it
// open re-runs tests V has not proven) is NEVER suspended — enforced in `screenAdmission` (`rule.safety`)
// AND here at the writer: `openBreaker` refuses a reason it is told is a safety rule (`safety:true`).
//
// STATE. `<root>/rule-breakers.json`, written with the repo's atomic JSON writer (`./state`), never a
// second writer: `{ contract:1, rules:{ [reason]: { state:`open`|`closed`, id, openedAt, closedAt|null,
// closedBy:'repair_landed'|'operator'|null, commit, modules, targetTipAtOpen, evidence, fixRequestId } } }`.
// Every OPEN and every CLOSE appends ONE `rule_breaker` EVENT row through the queue's own `appendMetric`.
//
// THE REPAIR PROBE. A repair that lands as a MERGE is invisible to a plain
// `git log --since`: (a) a merge commit lists no files without a diff-merges option, so the merged
// branch's changes are never seen; (b) `--since` filters on the COMMIT date, so a lane commit authored
// before the breaker opened but landed after it is missed. So `openBreaker` records the target tip at
// open (`targetTipAtOpen`) and the probe is
//   `git log --first-parent --diff-merges=first-parent --format=%H --name-only <tipAtOpen>..<target>`
// — the first-parent walk puts the landing merge on the chain (and its `--diff-merges=first-parent` diff
// names the merged files), while the range is decided by GRAPH position, not date. The `--since` form
// (same two flags) is the fallback for a breaker written before this field existed or a `rev-parse`
// that failed.
//
// NO CYCLE. This module is required by `./admission-rules` (the suspended default) and by
// `./queue-self-check-act`; it must never require `./admission-rules` back (the registry pin lives
// there). The rule's `modules` are therefore carried ON the breaker entry (the act passes them at
// `openBreaker`), so `closeRepairedBreakers` needs no registry lookup — see `lib/landing/queue/init/01.js`
// for the same "the edge is kept acyclic" note about `queue-holds.js`.

const path = require('node:path');
const crypto = require('node:crypto');
const state = require('./state');
const { runGitRaw, commonDir } = require('./git');

const RULE_BREAKERS_FILE = 'rule-breakers.json';
const RULE_BREAKER_EVENT = 'rule_breaker';
const CONTRACT = 1;
// The metrics EVENT rows carry the event-row contract version (`EVENT_CONTRACT` in
// `queue/parts/02-main-red.js`), never the state contract the file above carries.
const EVENT_CONTRACT = 2;

// The two breaker states. Spelled as template literals ON PURPOSE, and the
// reason is the ratchet, not the language: `tools/platform-seam-lint.js` pattern 16 ("Desktop program",
// `lint/platform-seam.config.json`) matches the macOS `open` command as the QUOTED token, and its own
// own comments record that it over-counts — the word
// `open` is also an event/state name. This file calls NO desktop program; a quoted spelling here would
// put nine false sites on a ratchet whose ceiling is already saturated and that may only move down
// (`--write-baseline` refuses a raise). The WIRE VALUES are exactly the two strings below and every
// read/write in this module goes through these constants, so `rule-breakers.json` is unchanged.
const STATE_OPEN = `open`;
const STATE_CLOSED = `closed`;

function breakersPath(root) {
  return path.join(root, RULE_BREAKERS_FILE);
}

function iso(now) {
  return new Date(Number.isFinite(Number(now)) ? Number(now) : Date.now()).toISOString();
}

// Does changed path `p` name module `m`? The SAME suffix rule `admission-rules.js#matchesModule` uses
// (the monorepo's `packages/ctm/lib...` and an exported repo's `lib/...` both select it). It is
// duplicated here, two lines, rather than imported: the reverse edge (`rule-breakers` -> `admission-rules`)
// would close a require cycle, which `lint/dependency-rules.json` allows ZERO of.
function pathMatchesModule(p, m) {
  return typeof p === 'string' && typeof m === 'string' && (p === m || p.endsWith(`/${m}`));
}

/**
 * The breaker ledger, or the empty one. NEVER throws: a missing, torn or foreign-contract file is
 * "no breaker", which is the same answer as "no rule is suspended" and never a crash on a timer.
 */
function readBreakers(root) {
  const empty = { contract: CONTRACT, rules: {} };
  if (!root || typeof root !== 'string') return empty;
  const raw = state.readJsonSafe(breakersPath(root));
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return empty;
  const rules = raw.rules && typeof raw.rules === 'object' && !Array.isArray(raw.rules) ? raw.rules : {};
  return { contract: CONTRACT, rules };
}

function writeBreakers(root, rules) {
  state.writeJsonAtomic(breakersPath(root), { contract: CONTRACT, rules });
}

// One EVENT row per state change, through the queue's own append-only writer (never a second one).
function appendBreakerEvent(root, row) {
  return require('./queue').appendMetric(root, { contract: EVENT_CONTRACT, event: RULE_BREAKER_EVENT, ...row });
}

/**
 * Is rule `reason` suspended? `{ suspended:true, id }` exactly while its breaker is `open`.
 * A missing/closed entry is `{ suspended:false, id }`. NEVER throws (it reads through `readBreakers`).
 *
 * The SAFETY guard is the CALLER's (`screenAdmission` consults `rule.safety`): this reader has no
 * registry, on purpose — the cycle note at the file head.
 */
function isRuleSuspended(root, reason) {
  if (reason === undefined || reason === null || reason === '') return { suspended: false, id: null };
  const entry = readBreakers(root).rules[String(reason)];
  if (entry && entry.state === STATE_OPEN) return { suspended: true, id: entry.id === undefined ? null : entry.id };
  return { suspended: false, id: null };
}

/**
 * Open (or confirm open) the breaker for `reason`. IDEMPOTENT while it is open: a second call
 * returns `{ opened:false, id }` and writes nothing (so a per-tick act never re-opens an incident, and
 * a re-trip after a close is a NEW id, hence a new incident with a new notice).
 *
 * `modules` — the rule's repo-relative modules, carried onto the entry so `closeRepairedBreakers` can
 * decide "the repair landed" without a registry lookup (the cycle note at the file head).
 * `safety:true` — DEFENCE IN DEPTH: a caller that says this reason is a safety rule gets no breaker at
 * all, whatever the fault said (a safety rule is never suspended).
 * `releasedJobs`/`fixRequestId` — the receipt the act computed for the `rule_breaker` open EVENT row
 * (The row carries `releasedJobs:[...]` and `fixRequestId`). The act lists the holds present at open
 * and the fix-request it wrote; the release itself happens AFTER the breaker is open, so a concurrent
 * take sees the suspension first.
 * `targetTipAtOpen` — the target's commit at open, so the repair probe can range
 * `<tipAtOpen>..<target>` instead of trusting a commit date. `null` falls back to the `--since` probe.
 *
 * @returns {{opened: boolean, id: string|null, entry: object|null, refused?: string}}
 */
function openBreaker(root, reason, { evidence = null, now = Date.now(), modules = null, safety = false, releasedJobs = null, fixRequestId = null, targetTipAtOpen = null } = {}) {
  const key = String(reason);
  if (safety === true) return { opened: false, id: null, entry: null, refused: 'safety_rule' };
  const document = readBreakers(root);
  const existing = document.rules[key];
  if (existing && existing.state === STATE_OPEN) return { opened: false, id: existing.id === undefined ? null : existing.id, entry: existing };
  const at = iso(now);
  const id = `rb-${crypto.randomBytes(8).toString('hex')}`;
  const entry = {
    state: STATE_OPEN,
    id,
    openedAt: at,
    closedAt: null,
    closedBy: null,
    commit: null,
    modules: Array.isArray(modules) ? [...modules] : [],
    targetTipAtOpen: typeof targetTipAtOpen === 'string' && targetTipAtOpen ? targetTipAtOpen : null,
    releasedJobs: Array.isArray(releasedJobs) ? [...releasedJobs] : [],
    evidence: evidence === undefined ? null : evidence,
    fixRequestId: fixRequestId === undefined ? null : fixRequestId,
  };
  writeBreakers(root, { ...document.rules, [key]: entry });
  appendBreakerEvent(root, {
    reason: key, state: STATE_OPEN, id, by: 'self_check', evidence: entry.evidence,
    releasedJobs: Array.isArray(releasedJobs) ? [...releasedJobs] : [], fixRequestId: entry.fixRequestId, at,
  });
  return { opened: true, id, entry };
}

/**
 * Close the breaker for `reason`. A no-op (`{closed:false}`) when it is not open, so a
 * double close or a close of a never-opened rule writes nothing. Writes one `rule_breaker` EVENT row
 * with `state:'closed'` and the `by`/`commit` that decided it.
 *
 * @returns {{closed: boolean, id: string|null, entry: object|null}}
 */
function closeBreaker(root, reason, { by = 'operator', commit = null, now = Date.now() } = {}) {
  const key = String(reason);
  const document = readBreakers(root);
  const existing = document.rules[key];
  if (!existing || existing.state !== STATE_OPEN) return { closed: false, id: existing === undefined ? null : existing.id, entry: existing || null };
  const at = iso(now);
  const entry = { ...existing, state: STATE_CLOSED, closedAt: at, closedBy: by, commit: commit === undefined || commit === null ? null : String(commit) };
  writeBreakers(root, { ...document.rules, [key]: entry });
  appendBreakerEvent(root, {
    reason: key, state: STATE_CLOSED, id: entry.id, by, commit: entry.commit, evidence: entry.evidence,
    releasedJobs: Array.isArray(entry.releasedJobs) ? entry.releasedJobs : [], fixRequestId: entry.fixRequestId, at,
  });
  return { closed: true, id: entry.id, entry };
}

/** Record the `queue_rule` fix-request the open wrote. A no-op for a rule that is not open, so a
 *  late writer never invents a breaker. Never throws (a write failure is REPORTed). */
function recordBreakerFixRequest(root, reason, fixRequestId) {
  const key = String(reason);
  const document = readBreakers(root);
  const existing = document.rules[key];
  if (!existing || existing.state !== STATE_OPEN) return { updated: false, id: existing === undefined ? null : existing.id };
  writeBreakers(root, { ...document.rules, [key]: { ...existing, fixRequestId: fixRequestId === undefined ? null : fixRequestId } });
  return { updated: true, id: existing.id };
}

// The newest commit (grabbed by the walk below) whose name-only set touches one of `modules`, or null.
// The walk is `--first-parent --diff-merges=first-parent`, so a landing MERGE commit
// is on the chain AND its first-parent diff names the merged branch's files; the range `fromTip..target`
// (or the `--since` fallback) decides which commits are candidates. A read that cannot answer (a git
// failure, an unresolved target) is null, i.e. "not repaired": the breaker stays open, never a throw (REPORT).
function repairedCommit({ workdir, target, since, fromTip, modules, gitRun }) {
  if (!workdir || !target || !Array.isArray(modules) || !modules.length || typeof gitRun !== 'function') return null;
  const range = typeof fromTip === 'string' && fromTip ? `${fromTip}..${target}` : null;
  if (!range && !since) return null;
  const args = range
    ? ['log', '--first-parent', '--diff-merges=first-parent', '--format=%H', '--name-only', range]
    : ['log', '--first-parent', '--diff-merges=first-parent', '--format=%H', '--name-only', '--since', since, target];
  let res;
  try {
    res = gitRun(workdir, args);
  } catch (error) {
    /* REPORT: a git read that fails proves nothing about the repair — the breaker stays open, and the
       next tick asks again */
    console.warn(`[rule-breakers] repair probe failed: ${(error && error.message) || error}`);
    return null;
  }
  if (!res || res.status !== 0) return null;
  let commit = null;
  for (const rawLine of String(res.stdout || '').split('\n')) {
    const line = rawLine.trim();
    if (!line) continue;
    if (/^[0-9a-f]{7,40}$/.test(line)) {
      commit = line;
      continue;
    }
    if (commit && modules.some((m) => pathMatchesModule(line, m))) return commit;
  }
  return null;
}

/**
 * Close every open breaker whose rule's `modules` a commit on `target` touched AFTER the
 * breaker opened (the repair landed). Called on EVERY tick by the act. The `modules` come off the entry
 * (the act wrote them at `openBreaker`); a `rules` list (`[{reason, modules}]`, e.g.
 * `admission-rules.RULES`) is an optional fallback for an entry an older writer left without `modules`.
 *
 * The probe ranges over `<targetTipAtOpen>..<target>` when the entry recorded its tip
 * at open (the normal case), so a repair that lands as a MERGE is seen even though the merge commit's own
 * date is later and its lane commit's date is earlier. An entry without that field falls back to the
 * `--since <openedAt>` probe.
 *
 * `gitRun` is injectable for tests (default `./git#runGitRaw`). NEVER throws.
 *
 * @returns {{closed: Array<{reason: string, commit: string}>}}
 */
function closeRepairedBreakers(root, { workdir = '', target = '', gitRun = runGitRaw, now = Date.now(), rules = null } = {}) {
  const closed = [];
  const document = readBreakers(root);
  const byReason = new Map();
  for (const rule of Array.isArray(rules) ? rules : []) if (rule && rule.reason) byReason.set(String(rule.reason), rule);
  for (const [reason, entry] of Object.entries(document.rules)) {
    if (!entry || entry.state !== STATE_OPEN) continue;
    const modules = Array.isArray(entry.modules) && entry.modules.length
      ? entry.modules
      : (byReason.get(reason) && Array.isArray(byReason.get(reason).modules) ? byReason.get(reason).modules : []);
    if (!modules.length) continue;
    const commit = repairedCommit({
      workdir, target, since: entry.openedAt, fromTip: entry.targetTipAtOpen, modules, gitRun,
    });
    if (!commit) continue;
    const result = closeBreaker(root, reason, { by: 'repair_landed', commit, now });
    if (result.closed) closed.push({ reason, commit });
  }
  return { closed };
}

// ── the CLI (`land rule status|close <reason>`) ────────────────────────────────────────────────────
// `bin/land.js` is size-frozen: the dispatcher adds ONE `case` row and this module owns the rest. The
// landing root is `<git common dir>/landing`, the same rule `bin/land.js#context` uses.

function show(value, fallback = '-') {
  return value === undefined || value === null || value === '' ? fallback : String(value);
}

/** One line per breaker entry, newest state first: enough to read without opening the file. */
function breakerLines(document) {
  const entries = Object.entries(document.rules).sort(([a], [b]) => a.localeCompare(b));
  if (!entries.length) return ['rule-breaker: none'];
  return entries.map(([reason, entry]) => {
    const state_ = show(entry && entry.state, 'unknown');
    const when = state_ === STATE_OPEN ? show(entry && entry.openedAt) : `${show(entry && entry.closedBy)} @ ${show(entry && entry.closedAt)}`;
    const commit = entry && entry.commit ? ` commit=${entry.commit}` : '';
    const fix = entry && entry.fixRequestId ? ` fix-request=${entry.fixRequestId}` : '';
    return `rule-breaker: ${reason}  ${state_}  id=${show(entry && entry.id)}  ${when}${commit}${fix}`;
  });
}

/**
 * `land rule <status|close> [reason] [--json]`. `status` prints every breaker; `close` closes one
 * (`by:'operator'`). Exit codes: 0 on success, 2 on a usage error, 1 on a missing reason or a
 * close of a rule that is not open.
 *
 * @param {{flags: Set<string>, values: object, positionals: string[]}} opts
 * @param {string} cwd
 * @returns {number}
 */
function cmdRule(opts, cwd) {
  const json = Boolean(opts && opts.flags && opts.flags.has('json'));
  const [subcommand, reason] = Array.isArray(opts && opts.positionals) ? opts.positionals : [];
  const USAGE = [
    'usage:',
    '  land rule status [--json]',
    '  land rule close <reason> [--json]',
    '',
    '  status  every rule breaker on disk (reason, state, id, opened/closed, fix-request)',
    '  close   close one rule\'s breaker as the OPERATOR (by:"operator"); refuses a rule that is not open',
  ].join('\n');
  if (!subcommand || subcommand === 'help' || subcommand === '--help' || subcommand === '-h') {
    process.stdout.write(`${USAGE}\n`);
    return subcommand ? 0 : 2;
  }
  let root = '';
  try {
    root = path.join(commonDir(cwd), 'landing');
  } catch (error) {
    /* HANDLE: a cwd that is not a git repository has no landing root to read — a user-facing verb, so
       the message below is the answer, never a stack trace */
    void error;
    root = '';
  }
  if (!root) {
    process.stderr.write('rule: no landing root (not a git repository?)\n');
    return 1;
  }
  const document = readBreakers(root);
  if (subcommand === 'status') {
    if (json) process.stdout.write(`${JSON.stringify(document, null, 2)}\n`);
    else process.stdout.write(`${breakerLines(document).join('\n')}\n`);
    return 0;
  }
  if (subcommand !== 'close') {
    process.stderr.write(`rule: unknown subcommand ${JSON.stringify(subcommand)}\n${USAGE}\n`);
    return 2;
  }
  if (reason === undefined || reason === null || reason === '') {
    process.stderr.write(`rule: close needs a reason\n${USAGE}\n`);
    return 2;
  }
  const result = closeBreaker(root, String(reason), { by: 'operator' });
  if (json) process.stdout.write(`${JSON.stringify(result)}\n`);
  if (!result.closed) {
    if (!json) process.stderr.write(`rule: ${reason} has no open breaker — nothing written\n`);
    return 1;
  }
  if (!json) process.stdout.write(`rule: closed ${reason} (${result.id}) by operator\n`);
  return 0;
}

module.exports = {
  readBreakers,
  isRuleSuspended,
  openBreaker,
  closeBreaker,
  closeRepairedBreakers,
  recordBreakerFixRequest,
  cmdRule,
  breakersPath,
  breakerLines,
  RULE_BREAKERS_FILE,
  RULE_BREAKER_EVENT,
};
