'use strict';

// THE COMPACT BOARD — the pure half, plus its ONE flag read.
//
// Board compact mode is one line per lane, only lanes with `needs_em` expanded.
// Rulings render as `id+version+hash` after the first read (`rulings_seen_version` already
// exists on `program_members`).
//
// WHY THE LINE, AND WHY IT IS A STRING. The EM reads the board every turn (a large program can
// serialise a lot of lane rows, most of them quiet). A quiet lane needs ONE fact — "which lane, what
// stage, is its hand-in checkable, how far through its criteria" — and nothing else; a lane that needs
// the EM needs the whole row, because that is the row the EM acts on. So `lanes` in compact mode is a
// MIXED array: a STRING for every quiet lane (`typeof entry === 'string'`), the FULL ROW OBJECT — the
// very object the full board carries, `reports[]` included — for every lane whose latest ledger fact is
// `needs_em:true`. Nothing is summarised away for the lanes the EM must act on.
//
// PURITY. Everything here is pure: no db, no clock, no I/O, no store imports. The board reads the rows
// (lib/program/board.js) and hands them in, so this module's answer is a function of its arguments and
// the test can pin the line, the ratio and the hash without a database or a port.
//
// THE RULING HASH. `rulingHash(words)` is sha256 over the ruling's VERBATIM text, first 16 hex chars.
// The hash exists so a reader that is already at the current version — the delivery path moved its
// `rulings_seen_version` when the words reached it — can see WHICH ruling changed without re-reading
// 61 bodies on every board call. The words themselves are never lost: they are what the
// `ruling.changed` delivery carried, and the watermark is the proof that session saw them. (The hash
// covers the words only; `id` and `version` are already in the rendered row.)

const crypto = require('node:crypto');
const { boolFlag, registerFlag } = require('../env-flags');

/** What separates the fields of one lane line, in the field list's own order. */
const LANE_LINE_SEPARATOR = ' · ';
/** The hash is an IDENTIFIER for a reader that has already seen the words — 16 hex chars
 *  (64 bits) is far past "two rulings of one scope collide" and short enough to keep the board small. */
const RULING_HASH_CHARS = 16;

// The flag goes through lib/env-flags.js (tools/flag-lint.js refuses a new raw `process.env.CTM_*` read
// outside it) and is taken at CALL time — never memoized at module load — so a test can flip it
// per-process and a long-lived server picks up what the operator set before boot.
//
// WHY THIS MODULE OWNS THE READ (the convention is one `*-flag.js` leaf per flag): the
// switch turns on three things that are one feature — the lane `reports[]` history, the ruling hashes
// and the compact projection — and all three are read from lib/program/board.js. Keeping the read
// beside the pure helpers it gates leaves one file for the whole board half.
registerFlag('CTM_PROGRAM_BOARD_COMPACT', {
  kind: 'bool',
  default: true,
  desc: 'the board gains '
    + 'the lane\'s last 5 reports, the lane\'s latest progress-ledger fact (needs_em/needs_em_reason), '
    + 'the program\'s ledger block, rulings rendered as {id,version,hash} for a reader already at the '
    + 'current version, and memda_program_board({compact:true}) — one line per lane with needs_em lanes '
    + 'expanded. 0 restores the pre-change board exactly: no reports[], no needs_em keys, no ledger '
    + 'block, rulings verbatim on every call, and compact is ignored.',
});

/** The switch. True (the source default) = the board's compact surface is ON. */
function boardCompactEnabled() {
  return boolFlag('CTM_PROGRAM_BOARD_COMPACT', true);
}

/**
 * The ruling's identity for a reader that is already at the current version — sha256 over
 * the VERBATIM words, first {@link RULING_HASH_CHARS} hex chars. Never throws: an absent/odd value is
 * hashed as the empty string rather than failing the EM's board.
 * @param {unknown} textVerbatim the ruling's `text_verbatim`
 * @returns {string}
 */
function rulingHash(textVerbatim) {
  const text = textVerbatim === undefined || textVerbatim === null ? '' : String(textVerbatim);
  return crypto.createHash('sha256').update(text, 'utf8').digest('hex').slice(0, RULING_HASH_CHARS);
}

/**
 * The evidence record in ONE token, for the line ("evidence verdict — landed + verifier green, or
 * a push target"). The vocabulary is deliberately small and the precedence is the strength of the
 * claim, weakest last:
 *
 *   `job <id> <state>`  the lane named a landing job (the record's REQUIRED path); ` UNVERIFIED` is
 *                       appended while `unverified_ready` stands, i.e. while no job the lane named has LANDED
 *                       — so a named job is not mistaken for a verified hand-in
 *   `on main`           the tip is on main
 *   `verifier green`    the post-merge verifier's own verdict
 *   `declared`          the record is NOT empty and not unverified — a push target or another reading
 *                       this one token does not name (the full row carries the whole record)
 *   `UNVERIFIED`        a `ready` with nothing checkable behind it (the one token the EM
 *                       must not miss)
 *   `no evidence`       no reader answered at all (`stale`) or the lane has no record
 *
 * @param {object|null|undefined} evidence the lane row's `evidence` record, or nothing
 * @returns {string}
 */
function evidenceVerdict(evidence) {
  const record = evidence && typeof evidence === 'object' ? evidence : null;
  if (!record) return 'no evidence';
  const jobs = Array.isArray(record.jobs) ? record.jobs : [];
  const job = jobs.length ? jobs[0] : null;
  if (job) {
    const state = job.state ? ` ${String(job.state)}` : '';
    const unverified = record.unverified_ready === true ? ' UNVERIFIED' : '';
    return `job ${String(job.id)}${state}${unverified}`;
  }
  if (record.on_main === true) return 'on main';
  if (record.verifier && record.verifier.state === 'green') return 'verifier green';
  if (record.unverified_ready === true) return 'UNVERIFIED';
  if (record.stale === true) return 'no evidence';
  return 'declared';
}

/**
 * The definition of done in three characters: how many of the lane's criteria the newest mapping
 * calls met, over how many the EM wrote (`met:null` counts as not met — it is unreported, and the line
 * is a count, not a verdict). `null` when the lane has no criteria at all (or the criteria surface is
 * off), which `laneLine` renders as `none` rather than as a misleading `0/0`.
 * @param {object|null|undefined} row a board lane row
 * @returns {string|null}
 */
function criteriaProgress(row) {
  const criteria = row && Array.isArray(row.criteria) ? row.criteria : [];
  if (!criteria.length) return null;
  const met = criteria.filter((criterion) => criterion && criterion.met === true).length;
  return `${met}/${criteria.length}`;
}

/**
 * ONE LINE for a quiet lane, in the field list's own order: `slug · stage · evidence verdict ·
 * criteria met/total · needs_em reason`. The `needs_em` segment appears only when the lane's latest
 * ledger fact carries a reason, so a quiet line stays short and the token keeps its meaning.
 *
 * @param {object} row a board lane row
 * @param {{needs_em?:boolean, reason?:string|null}|null} [fact] the lane's latest `program.ledger` fact
 * @returns {string}
 */
function laneLine(row, fact) {
  const lane = row && typeof row === 'object' ? row : {};
  const stage = lane.stage && typeof lane.stage === 'object' ? String(lane.stage.stage || '') : '';
  const parts = [
    String(lane.slug || lane.ticket_id || ''),
    stage || 'unknown',
    evidenceVerdict(lane.evidence),
    `criteria ${criteriaProgress(lane) || 'none'}`,
  ];
  const reason = fact && fact.reason ? String(fact.reason) : null;
  if (reason) parts.push(`needs_em ${reason}`);
  return parts.join(LANE_LINE_SEPARATOR);
}

/**
 * The program-level follow-up line a compact board carries — `followups: N open` — or
 * `null` when there is nothing open (a zero is not a line worth spending on a compact board). PURE:
 * it takes the count the board already computed (`board.followups_open`).
 * @param {number} openCount
 * @returns {string|null}
 */
function followupsLine(openCount) {
  const count = Number(openCount);
  return Number.isFinite(count) && count > 0 ? `followups: ${count} open` : null;
}

/**
 * The projection of a FULL board: the same object, `compact:true`, and `lanes` where every quiet
 * lane is its one line and every lane whose latest ledger fact is `needs_em:true` is its full row.
 * PURE — the caller has already read the rows and the facts.
 *
 * When the program has open follow-ups the compact board also carries `followups_line`
 * (`followups: N open`) — one program-level line, derived from the count the full board already
 * computed, so a compact reader sees the pending-next backlog without the rows themselves.
 *
 * @param {object} board `buildBoard`'s answer
 * @param {Map<string, object>|Object<string, object>} factsByTicket the latest `program.ledger`
 *   payload's per-lane facts, keyed by ticket id
 * @returns {object}
 */
function compactBoard(board, factsByTicket) {
  const facts = factsByTicket instanceof Map ? factsByTicket : new Map(Object.entries(factsByTicket || {}));
  const source = board && Array.isArray(board.lanes) ? board.lanes : [];
  const lanes = source.map((row) => {
    const fact = facts.get(String(row && row.ticket_id)) || null;
    return fact && fact.needs_em === true ? row : laneLine(row, fact);
  });
  const out = { ...board, compact: true, lanes };
  const line = followupsLine(board && board.followups_open);
  if (line) out.followups_line = line;
  return out;
}

module.exports = {
  boardCompactEnabled,
  rulingHash,
  evidenceVerdict,
  criteriaProgress,
  laneLine,
  followupsLine,
  compactBoard,
  LANE_LINE_SEPARATOR,
  RULING_HASH_CHARS,
};
