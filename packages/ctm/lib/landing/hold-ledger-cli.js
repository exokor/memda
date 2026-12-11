'use strict';
// The `land hold-ledger`
// verb — the RECEIVER-side writer of one program's hold entry in a repository's LANDING-ROOT ledger
// (`lib/landing/publication-hold-ledger.js`).
//
//   land hold-ledger record --repo <repo> --program <id> --held <true|false> [--at <iso>] [--reason <text>] --from <boxId> [--json]
//   land hold-ledger show   --repo <repo> [--json]
//
// WHY IT EXISTS. The ledger is written only from the CTM that HOSTS the program (the hold route, lane
// creation, the reseed tick). With one integrator per pool, a program whose home box is a MIRROR has no
// entry on the integrator box, so its forwarded jobs wait as `publication_hold_unverified` for ever.
// This verb is the integrator-side half of the fix: the home box ships its entry over the same
// purpose-scoped hub op a forward uses (`lib/landing/forward-op.js` stage `hold`), and the receiver runs
// THIS verb to write it here — one fixed argv, no shell, no caller-named path.
//
// THE HOME BINDING. The entry records `home:<from>`: the box that owns the program's hold. A
// later write for the same program from a different `from` is refused `hold_home_mismatch` and the entry
// is left untouched — so a program homed on the integrator itself cannot be yanked around by a mirror,
// and an un-identified (home absent) row is claimable by whoever writes it first.
//
// ASYNC FS ONLY. `resolveLandingRoot` reimplements git's `commondir` rule with `fs.promises` (no `git`
// child), so this verb is safe wherever it runs — including, eventually, in-process on CTM's loop.
//
// The usage text lives HERE rather than in `lib/landing/cli-spec.js`: `bin/land.js` sits at its
// file-size freeze beside it, so the dispatcher carries only the one `FLAG_SPECS` row plus its `case`.

const {
  LEDGER_FILENAME, readHoldLedger, resolveLandingRoot, writeHoldEntry,
} = require('./publication-hold-ledger');

const CONTRACT = 1;
// The id charset the caller-side `forward-op` also enforces: a program id and a box id are both opaque
// token-ish strings. Kept a superset of the id shapes in use so nothing real is refused.
const ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const REASON_MAX = 500;

const USAGE = [
  'usage:',
  '  land hold-ledger record --repo <repo> --program <id> --held <true|false> [--at <iso>] [--reason <text>] --from <boxId> [--json]',
  '  land hold-ledger show --repo <repo> [--json]',
  '',
  '  record  write one program\'s hold into <repo>\'s landing-root ledger (merges by program id)',
  '          --from names the box that OWNS the hold; a write from another box is refused',
  '          hold_home_mismatch and the entry is left as it was.',
  '  show    print the ledger (read-only).',
].join('\n');

/**
 * The sink a verb writes to: `opts.write` / `opts.writeErr` when the caller injects one, else the
 * process stream. A caller that needs to READ a verb's output injects a sink — it must never replace
 * `process.stdout.write`, which is the stream node's own test reporter writes its TAP/subtest
 * bookkeeping to (swallowing those writes makes the reporter mark a passing suite as failed).
 */
function sinkOf(opts, name, stream) {
  const injected = opts && opts[name];
  return typeof injected === 'function' ? injected : (text) => stream.write(text);
}

function emit(out, json, payload, lines) {
  if (json) {
    out(`${JSON.stringify(payload)}\n`);
    return;
  }
  for (const line of lines) out(`${line}\n`);
}

/** A non-empty option value, or ''. */
function valueOf(opts, name) {
  const value = opts && opts.values ? opts.values[name] : undefined;
  return value === undefined || value === null ? '' : String(value).trim();
}

/** The landing root `--repo` names, or `''` (a usage-level refusal, never a throw). */
async function rootOf(repo) {
  try {
    return (await resolveLandingRoot(repo)) || '';
  } catch {
    /* HANDLE: a repo this process cannot stat has no landing root — the caller prints the refusal */
    return '';
  }
}

/**
 * `land hold-ledger record …` — write ONE entry.
 *
 * Exit codes: 0 written · 1 refused (`hold_home_mismatch`, or a ledger that could not be written) ·
 * 2 usage (a missing/malformed option, or a `--repo` with no landing root).
 */
async function record(opts, json, out, err) {
  const repo = valueOf(opts, 'repo');
  const programId = valueOf(opts, 'program');
  const heldRaw = valueOf(opts, 'held');
  const at = valueOf(opts, 'at');
  const reason = opts && opts.values && opts.values.reason !== undefined ? String(opts.values.reason) : '';
  const from = valueOf(opts, 'from');

  if (!repo) { err(`hold-ledger: record needs --repo <repo>\n${USAGE}\n`); return 2; }
  if (!ID_RE.test(programId)) { err(`hold-ledger: --program must be a program id (got ${JSON.stringify(programId)})\n`); return 2; }
  if (heldRaw !== 'true' && heldRaw !== 'false') { err(`hold-ledger: --held must be true or false (got ${JSON.stringify(heldRaw)})\n`); return 2; }
  if (at && Number.isNaN(Date.parse(at))) { err(`hold-ledger: --at must be an ISO date (got ${JSON.stringify(at)})\n`); return 2; }
  if (reason.length > REASON_MAX) { err(`hold-ledger: --reason is longer than ${REASON_MAX} characters\n`); return 2; }
  if (!ID_RE.test(from)) { err(`hold-ledger: --from must be the owning box id (got ${JSON.stringify(from)})\n`); return 2; }

  const root = await rootOf(repo);
  if (!root) { err(`hold-ledger: ${repo} has no landing root (not a git checkout?)\n`); return 2; }
  const held = heldRaw === 'true';
  const written = await writeHoldEntry(root, programId, {
    held,
    at: at || null,
    reason,
    by: `forward:${from}`,
    home: from,
  }, { requireHome: from, home: from });

  if (written.ok) {
    // `rev` is the ledger document's NEW revision — the sender mirrors it into its own
    // `integrator.rev` so a reader can prove which write the integrator acknowledged.
    emit(out, json, {
      contract: CONTRACT, ok: true, program: programId, held, home: from, at: at || null, reason, path: written.path,
      ...(Number.isInteger(written.rev) ? { rev: written.rev } : {}),
    }, [`hold-ledger: ${programId} held=${held} home=${from} (${written.path})`]);
    return 0;
  }
  const error = written.error || 'ledger_write_failed';
  emit(out, json, { contract: CONTRACT, ok: false, error, program: programId, home: written.home || null }, [`hold-ledger: ${error} ${programId} (home=${written.home || '?'})`]);
  return 1;
}

/**
 * `land hold-ledger show …` — the read-only evidence view.
 *
 * Exit codes: 0 always when the ledger parsed (even empty) · 2 usage (no `--repo` / no landing root).
 */
async function show(opts, json, out, err) {
  const repo = valueOf(opts, 'repo');
  if (!repo) { err(`hold-ledger: show needs --repo <repo>\n${USAGE}\n`); return 2; }
  const root = await rootOf(repo);
  if (!root) { err(`hold-ledger: ${repo} has no landing root (not a git checkout?)\n`); return 2; }
  const ledger = await readHoldLedger(root);
  const programs = ledger.programs || {};
  const payload = { contract: CONTRACT, ok: ledger.ok === true, path: `${root}/${LEDGER_FILENAME}`, programs };
  const lines = Object.keys(programs).sort().map((id) => {
    const entry = programs[id] || {};
    return `hold-ledger: ${id} held=${entry.held === true} home=${entry.home || '-'} at=${entry.at || '-'} reason=${entry.reason || ''} by=${entry.by || ''}`;
  });
  emit(out, json, payload, lines.length ? lines : ['hold-ledger: (empty)']);
  return 0;
}

/**
 * `land hold-ledger <record|show> …`. Reads the caller's already-parsed opts (`{flags, values,
 * positionals}`) — the same shape every verb in bin/land.js hands its command function.
 *
 * @param {{flags: Set<string>, values: object, positionals: string[], write?: Function, writeErr?: Function}} opts
 * @param {string} cwd
 * @returns {Promise<number>}
 */
async function cmdHoldLedger(opts, cwd) {
  void cwd;
  const out = sinkOf(opts, 'write', process.stdout);
  const err = sinkOf(opts, 'writeErr', process.stderr);
  const json = Boolean(opts && opts.flags && opts.flags.has('json'));
  const subcommand = Array.isArray(opts && opts.positionals) ? opts.positionals[0] : '';
  if (!subcommand || subcommand === 'help' || subcommand === '--help' || subcommand === '-h') {
    out(`${USAGE}\n`);
    return subcommand ? 0 : 2;
  }
  if (subcommand === 'record') return record(opts, json, out, err);
  if (subcommand === 'show') return show(opts, json, out, err);
  err(`hold-ledger: unknown subcommand ${JSON.stringify(subcommand)}\n${USAGE}\n`);
  return 2;
}

module.exports = { USAGE, CONTRACT, ID_RE, REASON_MAX, cmdHoldLedger, record, show };
