'use strict';
// The `land fix-request` verb — the OPERATOR's half of the fix-request channel.
//
// The channel already existed (a held FAIL writes `<landing root>/fix-requests/<id>.json`, a CTM tick
// acts on it) and `land status` printed how many are still open, but a person had no way to READ one or to say
// "this is done". Code reds fixed by their sessions could stay open for ever, so `land status`
// over-counted them and the `landing:code_red` attention never retired.
//
//   land fix-request list [--json]                       every request, newest by id, one line each
//   land fix-request close <id> --reason <text> [--fix-commit <sha>] [--json]  stamp `closed` on one request
//   land fix-request reopen <id> --reason <text> [--json]  clear `closed` so the request is open again
//
// `close` and `reopen` are the writers; both delegate to `fix-request.js` (`closeFixRequest` /
// `reopenFixRequest`, async, tmp+rename); neither deletes, and neither touches `session`/`notified`.
// `--fix-commit` is meaningful ONLY with a claim reason (`fixed`/`already_green`) —
// a free-text reason beside it used to fall through to an immediate administrative close,
// so the CLI now refuses that combination (`claim_reason_required`) rather than closing on the spot.
// The usage text lives HERE rather than in `lib/landing/cli-spec.js` (which `bin/land.js` sits at its
// file-size freeze beside): the dispatcher needs only the one `FLAG_SPECS` row plus its `case`, both in
// `bin/land.js`.
//
// The landing root is `<git common dir>/landing` — the same rule `bin/land.js#context` and
// `lib/landing/state.js` use, through the one CLI-side git reader (`lib/landing/git.js#commonDir`),
// never a second probe of this process's own.

const path = require('node:path');

const fixRequest = require('./fix-request');
// `commonDir`/`runGitRaw`/`gitFailed` are `lib/landing/git.js`'s — the ONE CLI-side git reader
// (`runGitRaw`, ledgered for main-thread-lint exactly as the other landing CLI modules are), so this verb
// resolves `<git common dir>/landing` the same way `bin/land.js#context` does and runs its at-revision
// ledger reads through the same reader.
const { commonDir, runGitRaw, gitFailed } = require('./git');
// The at-revision ledger reader a `quarantine_fix` close is decided by (`quarantineReaderAt`) — the
// ONE implementation the fixer tick and the release-close path already share, never a second copy here.
const fixLanded = require('./fix-landed');

/**
 * The `(args, { cwd }) -> stdout` runner `quarantineReaderAt` wants, over this module's own git
 * reader. `gitShowAt` (fix-landed.js) catches a THROW to `null`, so a path ABSENT from the revision must
 * be a non-zero exit here — reading it as an empty string would parse as a torn ledger and fail the whole
 * read closed.
 */
function runGitFor(cwd) {
  return (args, opts = {}) => {
    const dir = (opts && opts.cwd) || cwd;
    const res = runGitRaw(dir, args);
    if (res.status !== 0) throw gitFailed(dir, args, res);
    return res.stdout;
  };
}

const USAGE = [
  'usage:',
  '  land fix-request list [--json]',
  '  land fix-request close <id> --reason <text> [--fix-commit <sha>] [--json]',
  '  land fix-request reopen <id> --reason <text> [--json]',
  '',
  '  list    every fix request on disk (id, kind, reason, createdAt, session, notified, closed, provenBy)',
  '  close   stamp one request closed: { reason, by: "land", at }; refuses an already closed request.',
  `          A reason that CLAIMS the red is gone (${fixRequest.CLAIM_REASONS.join(' / ')}) is decided by a`,
  '          VERDICT, never by the claim itself: pass --fix-commit <sha> — the commit the fix landed — and',
  '          the newest {event:"verify"} row whose tip CONTAINS it decides. Still red there -> refused',
  '          (still_red). No such row yet -> the claim is recorded and the request stays OPEN (claimed).',
  '          Only a containing verdict that lists none of the identities writes closed.provenBy.',
  `          --fix-commit needs a claim reason (${fixRequest.CLAIM_REASONS.join(' / ')}); any other --reason`,
  '          given beside it is refused (claim_reason_required) and nothing is written — a close that',
  '          does not claim a fix is made WITHOUT --fix-commit.',
  '  reopen  clear a closed request\'s `closed` so it is open again: appends one',
  '          { at, by: "land", action: "reopen", reason, priorClosed } entry to the record\'s history[]',
  '          (append, never rewrite) and removes `closed`; refuses a request that is not closed (not_closed).',
].join('\n');

// The two `SHA`-ish columns `land status` prints stay aligned; a value the record does not carry is
// spelled `-` rather than left empty, so a column never silently shifts.
function show(value, fallback = '-') {
  return value === undefined || value === null || value === '' ? fallback : String(value);
}

function sessionOf(request) {
  const session = request && request.session;
  return session && session.id ? `${show(session.id)} (${show(session.op, 'op')})` : '-';
}

// The close stamp, spelled so a PROVEN fix is never read as an unproven one: `provenBy` names
// the later run that observed the identities green, `unproven` is a claim with nothing behind it, and a
// close for any other reason (`fence_advanced`, `not_integrator:<id>`, a withdrawal) says neither.
function closedFor(request) {
  const closed = request && request.closed;
  if (!closed) return 'open';
  const stamp = `closed ${show(closed.by)} @ ${show(closed.at)}`;
  if (closed.provenBy) return `${stamp} proven=${show(closed.provenBy.verdict)} by ${show(closed.provenBy.run)} @ ${show(closed.provenBy.at)}`;
  if (closed.proven === false) return `${stamp} unproven`;
  return stamp;
}

/**
 * "This request's red was CONFIRMED by its own verify's end settle" — the fact the reason column now
 * surfaces. A streamed request is minted PROVISIONAL (`stream-red.js` writes `reason:'provisional_stream'`
 * and `provisional.confirmed:false`); the settle that sees the same unit red calls `promote`, which flips
 * `provisional.confirmed` to true. The stored `reason` is NEVER rewritten (it names how the request came to
 * exist), so the marker is a READ of the record, exactly like `closedFor` below. Pure.
 */
function confirmedOf(request) {
  return Boolean(request && request.provisional && request.provisional.confirmed === true);
}

/** One request, one line: enough to tell two reds apart without opening the file. */
function lineFor(request) {
  const reason = show(request && request.reason, '-');
  return [
    show(request && request.id),
    show(request && request.kind),
    // `provisional_stream(confirmed)` is the ONE read of the settle's confirmation: a provisional request
    // the settle never confirmed reads `provisional_stream`, and `finishRun` closes it at run end.
    confirmedOf(request) ? `${reason}(confirmed)` : reason,
    show(request && request.createdAt),
    `session=${sessionOf(request)}`,
    `notified=${show(request && request.notified && request.notified.at)}`,
    closedFor(request),
  ].join('  ');
}

// `--json` prints the records (the file IS the contract) with the ONE derived column `lineFor` shows
// beside them: `confirmed`. The record on disk is never rewritten — this is the read-side view that makes
// the plain and JSON forms agree about a request the settle confirmed.
function printRequests(requests, json) {
  if (json) {
    process.stdout.write(`${JSON.stringify(requests.map((request) => ({ ...request, confirmed: confirmedOf(request) })), null, 2)}\n`);
    return;
  }
  if (!requests.length) {
    process.stdout.write('fix-request: none\n');
    return;
  }
  process.stdout.write(`${requests.map(lineFor).join('\n')}\n`);
}

/**
 * `land fix-request <list|close|reopen> [id] [--reason <text>] [--fix-commit <sha>] [--json]`. Positionals
 * are the subcommand and, for `close`/`reopen`, the id (the CLI's own `parseArgs` collects them;
 * `--reason`/`--fix-commit`/`--json` are its flags).
 *
 * Exit codes: 0 for a list, a successful close or a reopen, or `--help`; 2 for a usage error (including
 * the `claim_reason_required` refusal for `--fix-commit` beside a non-claim `--reason`); 1 for a
 * request that is not there, is already closed, or (for `reopen`) is not closed.
 *
 * @param {{flags: Set<string>, values: object, positionals: string[]}} opts
 * @param {string} cwd
 * @returns {Promise<number>}
 */
async function cmdFixRequest(opts, cwd) {
  const json = Boolean(opts && opts.flags && opts.flags.has('json'));
  const [subcommand, id] = Array.isArray(opts && opts.positionals) ? opts.positionals : [];
  if (!subcommand || subcommand === 'help' || subcommand === '--help' || subcommand === '-h') {
    process.stdout.write(`${USAGE}\n`);
    return subcommand ? 0 : 2;
  }
  let root = '';
  let repoRoot = '';
  try {
    const common = commonDir(cwd);
    root = path.join(common, 'landing');
    // `<git common dir>/landing` -> the checkout that owns the ledgers is the common dir's parent, which
    // is exactly the default `readActiveQuarantineEntriesAt` derives (`<root>/..`'s parent). Named here so
    // the at-revision `git show` reads run in a real checkout.
    repoRoot = path.dirname(common);
  } catch (error) {
    /* HANDLE: a cwd that is not a git repository has no landing root to read — this is a user-facing
       verb, so the answer is the message below, never a stack trace */
    void error;
    root = '';
    repoRoot = '';
  }
  if (!root) {
    process.stderr.write('fix-request: no landing root (not a git repository?)\n');
    return 1;
  }
  if (subcommand === 'list') {
    printRequests(await fixRequest.readFixRequests(root), json);
    return 0;
  }
  // `reopen` clears the closed state of one request (see `reopenFixRequest`).
  if (subcommand === 'reopen') {
    const reopenReason = opts && opts.values ? opts.values.reason : undefined;
    if (!id) {
      process.stderr.write(`fix-request: reopen needs a request id\n${USAGE}\n`);
      return 2;
    }
    if (reopenReason === undefined || reopenReason === null || reopenReason === '') {
      process.stderr.write(`fix-request: reopen needs --reason <text>\n${USAGE}\n`);
      return 2;
    }
    const result = await fixRequest.reopenFixRequest(root, String(id), { reason: String(reopenReason), by: 'land' });
    // The `--json` path echoes the result object (`ok` is processable-ness, `code` the outcome).
    if (json) process.stdout.write(`${JSON.stringify(result)}\n`);
    if (result.code === 'reopened') {
      if (!json) process.stdout.write(`fix-request: reopened ${result.id} (${result.reason})\n`);
      return 0;
    }
    // `not_closed` (the request is already open) and `not_found` are both exit 1 — nothing was written.
    if (!json) process.stderr.write(`fix-request: ${result.code} ${id}\n`);
    return 1;
  }
  if (subcommand !== 'close') {
    process.stderr.write(`fix-request: unknown subcommand ${JSON.stringify(subcommand)}\n${USAGE}\n`);
    return 2;
  }
  const reason = opts && opts.values ? opts.values.reason : undefined;
  if (!id) {
    process.stderr.write(`fix-request: close needs a request id\n${USAGE}\n`);
    return 2;
  }
  if (reason === undefined || reason === null || reason === '') {
    process.stderr.write(`fix-request: close needs --reason <text>\n${USAGE}\n`);
    return 2;
  }
  // The commit the claim says fixed the red. `closeFixRequest` proves the claim with
  // `git merge-base --is-ancestor <fixCommit> <verdict tip>`, so a close with no commit can never be
  // proven — it is always `claimed`, which is exactly the honest answer for "I have not said what fixed it".
  const fixCommit = opts && opts.values ? opts.values['fix-commit'] : undefined;
  // `close <id> --reason <free text> --fix-commit <sha>` used to fall
  // through `closeFixRequest`'s non-claim branch and write an immediate `closed {by:'land'}` — an
  // administrative close the operator never asked for, on a request whose red was not proven gone. A
  // `--fix-commit` is meaningful only with a CLAIM reason (the verifier decides it), so anything else is
  // refused here, before the store is touched, and nothing is written. A close that does NOT claim a fix
  // is made (and still works) WITHOUT `--fix-commit`.
  if (fixCommit !== undefined && fixCommit !== null && !fixRequest.isClaimReason(reason)) {
    const refusal = {
      ok: false,
      code: 'claim_reason_required',
      id: String(id),
      reason: String(reason),
      allowed: [...fixRequest.CLAIM_REASONS],
    };
    if (json) process.stdout.write(`${JSON.stringify(refusal)}\n`);
    process.stderr.write(
      `fix-request: claim_reason_required ${id}: --fix-commit needs a claim reason (${fixRequest.CLAIM_REASONS.join(' / ')})`
      + `, got ${JSON.stringify(String(reason))} — nothing was written; drop --fix-commit for an administrative close\n`,
    );
    return 2;
  }
  const result = await fixRequest.closeFixRequest(root, String(id), {
    reason: String(reason),
    by: 'land',
    ...(fixCommit === undefined || fixCommit === null ? {} : { fixCommit: String(fixCommit) }),
    // A `quarantine_fix` claim is decided on the PROVING VERDICT'S OWN tip, read
    // through git. Without this reader the ledger read fails closed (`known:false` counts as "still
    // quarantined") and the verb can never close one, however green the verdict — the failure this
    // fixes. Every other kind ignores it (`quarantineClaimUnproven` returns false for a non-quarantine).
    repoRoot,
    readActiveAt: fixLanded.quarantineReaderAt(root, repoRoot, runGitFor(repoRoot)),
  });
  // The `--json` path is a faithful echo of the result object: `ok` is processable-ness, `code`/`state`
  // is the outcome, and the two are not the same question.
  if (json) process.stdout.write(`${JSON.stringify(result)}\n`);
  // Branch on `code`/`state`, NEVER on `ok` alone — `ok:true` does not mean "closed". The
  // old `if (result.ok) … result.closed.reason` THREW (`TypeError: Cannot read properties of undefined`)
  // on a `claimed` result, because a claimed close carries no `closed`.
  if (result.code === 'closed') {
    if (!json) process.stdout.write(`fix-request: closed ${result.id} (${result.closed.reason})\n`);
    return 0;
  }
  if (result.state === 'claimed') {
    // Nothing was written and the request STAYS OPEN — it is waiting for a verdict, not for a
    // retry — so the claim is named with the commit it is waiting on and this is not reported as a close.
    if (!json) {
      const waiting = show(result.claimed && result.claimed.fixCommit, '(none: --fix-commit was not given)');
      process.stdout.write(
        `fix-request: claimed ${id} — the claim is recorded in this reply only and the request stays`
        + ` OPEN pending a verdict naming fix commit ${waiting}; nothing was written\n`,
      );
    }
    return 1;
  }
  if (!json) {
    // A `fixed`/`already_green` claim the newest containing verdict contradicts says WHICH
    // identities are still red, so the operator knows what has to go green before the claim can be made.
    if (result.code === 'still_red') {
      process.stderr.write(`fix-request: still_red ${id}: the newest verdict on a tip containing ${
        show(result.claimed && result.claimed.fixCommit, '(unknown commit)')
      } still reports ${
        (Array.isArray(result.red) ? result.red : []).map((key) => JSON.stringify(key)).join(', ')
      } — not closed\n`);
    } else {
      process.stderr.write(`fix-request: ${result.code} ${id}\n`);
    }
  }
  return 1;
}

module.exports = { USAGE, cmdFixRequest, lineFor, closedFor, runGitFor };
