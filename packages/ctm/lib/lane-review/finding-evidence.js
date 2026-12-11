'use strict';

// The EVIDENCE CHECK.
//
// The companion's rule ("every finding names its evidence kind, checked deterministically by CTM,
// downgraded — never refused") and the extension ("test_run/probe_run evidence is checked
// only when it cites a receipt CTM can look up") are ONE module, built once. A row's final kind is
// `reasoning` unless the declared kind passes its check; a failing check records ONE reason and downgrades
// the row — a downgrade NEVER refuses a verdict by itself (the refusal is decided elsewhere).
//
// PURE AND DEPENDENCY-FREE, INJECTED I/O. The only top-level requires are the shared work-ledger
// primitive (`TEST_EVIDENCE_RE`, node core, no I/O) and this package's constants. The store read and the
// code-line read are INJECTED (`ctx.lookupReceipts`, `ctx.fileLines`) — this module never requires
// `../storage/probe-receipt-store`, `../db` or an api-router, so it adds no reach edge from a hub. The caller owns
// the `CTM_PROBE_RECEIPT_EVIDENCE` read (`lib/lane-review/final-review-flag.js`) and hands it in as
// `ctx.receiptEvidence`; the default (no key) is the ON behaviour, matching `boolFlag(…, true)`.
//
// TWO MODES:
//   * ON  (default): `test_run`/`probe_run` are checked against the probe_receipts store — the six
//     lookups below; `code_read` uses the file:line check; `reasoning` needs nothing.
//   * OFF: `test_run`/`probe_run` are checked by the companion's REGEX rules (a test command + a result
//     token; a command + an observed output) and `code_read` by the file:line check — byte-for-byte the
//     companion's behaviour.
//
// FULL TEXT. The receipt-citation parse and the outcome claim read the finding's FULL text
// (`finding.fullText`, set non-enumerably by `parseFinalVerdict`), never the 300-char stored `text`, so a
// citation past character 300 is still found.

const { TEST_EVIDENCE_RE } = require('@memda/shared/work-ledger');
const {
  EVIDENCE_KINDS, UNSETTLEABLE_REASONS, RECEIPT_ID_RE, TRIED_MAX, EVIDENCE_MAX,
  DOOR_UNAVAILABLE, BUDGET_EXHAUSTED,
} = require('./constants');

// The regexes for the flag-OFF path (exported so a test pins them). RESULT_RE is the result
// token of a `test_run`; COMMAND_RE a backticked command or a `$ ` line; OUTPUT_RE an observed output
// marker (`→`, `->` or `output:`).
const RESULT_RE = /\b(pass|passed|fail|failed|ok|not ok)\b/i;
const COMMAND_RE = /`[^`]+`|(^|\s)\$ \S/;
const OUTPUT_RE = /→|->|\boutput:/i;
// The outcome a row CLAIMS about itself ("a claimed failure needs exit≠0 … a claimed pass needs
// exit=0 on all"). Read from the row's full text; a row that claims neither is not outcome-checked.
const CLAIM_FAIL_RE = /\b(fail|failed|failing|failure|not ok)\b/i;
const CLAIM_PASS_RE = /\b(pass|passed|passing|ok)\b/i;

/** A trimmed non-empty string — local, so this module keeps no peer require beyond the two above. */
function nonEmptyString(value) {
  return typeof value === 'string' && value.trim().length > 0;
}

/**
 * PURE: apply a raw verdict finding's / `doubts[]` row's OPTIONAL evidence fields onto `target`, or
 * refuse. `evidence_kind` outside `EVIDENCE_KINDS`, a non-string or over-`EVIDENCE_MAX` `evidence`, an
 * `unsettleable` outside `UNSETTLEABLE_REASONS`, or a non-string or over-`TRIED_MAX` `tried` is
 * `bad_finding` — never silently truncated. An ABSENT `evidence_kind` writes nothing (it parses as
 * `reasoning` at check time, the companion's backward-compatible default). Parsing is UNCONDITIONAL —
 * the `CTM_PROBE_RECEIPT_EVIDENCE` flag selects the CHECK (receipt vs regex), never the field parse.
 *
 * `unsettleable`/`tried` are gains on BOTH a finding and a `doubts[]` row. `evidence_kind` is the
 * gain on a `doubts[]` row and the companion's on a finding. The `evidence` CAP is the companion's
 * FINDING field (≤300, `EVIDENCE_MAX`): a `doubts[]` row's `evidence` is the parent's own required field
 * (uncapped, already validated by `./doubt-ledger.js`), so the caller passes `{evidence:false}` there and
 * this function leaves that field alone.
 *
 * @param {object} raw the block's raw finding / doubts[] row (already shape-checked by the door)
 * @param {object} target the object being built (mutated on success)
 * @param {{evidence?:boolean}} [opts] `evidence:false` skips the `evidence` field (a doubts[] row)
 * @returns {string} '' on success, else the door's refusal reason (`bad_finding`)
 */
function readEvidenceFields(raw, target, opts = {}) {
  if (raw.evidence_kind !== undefined && raw.evidence_kind !== null) {
    if (typeof raw.evidence_kind !== 'string' || !EVIDENCE_KINDS.includes(raw.evidence_kind)) return 'bad_finding';
    target.evidenceKind = raw.evidence_kind;
  }
  if (opts.evidence !== false && raw.evidence !== undefined && raw.evidence !== null) {
    if (typeof raw.evidence !== 'string') return 'bad_finding';
    if (raw.evidence.length > EVIDENCE_MAX) return 'bad_finding';
    target.evidence = raw.evidence;
  }
  if (raw.unsettleable !== undefined && raw.unsettleable !== null) {
    if (typeof raw.unsettleable !== 'string' || !UNSETTLEABLE_REASONS.includes(raw.unsettleable)) return 'bad_finding';
    target.unsettleable = raw.unsettleable;
  }
  if (raw.tried !== undefined && raw.tried !== null) {
    if (typeof raw.tried !== 'string') return 'bad_finding';
    if (raw.tried.length > TRIED_MAX) return 'bad_finding';
    target.tried = raw.tried;
  }
  // The reviewer's `behaviour` field: a factual claim that some input produces a wrong
  // result because of this finding. It DEFAULTS to true when omitted (a finding with no such field that names a wrong
  // behaviour is decisive), so only an explicit `false` — a naming/style/docs note — clears it; a
  // non-boolean is `bad_finding`. It rides the same field-parse path as the four evidence fields, so both are
  // validated in one place and a `doubts[]` row simply never carries it.
  if (raw.behaviour !== undefined && raw.behaviour !== null) {
    if (typeof raw.behaviour !== 'boolean') return 'bad_finding';
    target.behaviour = raw.behaviour;
  }
  return '';
}

/** Every distinct `PR-<12hex>`/`T<round>-<k>` id in `value` (`RECEIPT_ID_RE`). matchAll, never
 *  `.test()` — the shared pattern is GLOBAL and a stateful `lastIndex` would skip ids. */
function receiptIdsIn(value) {
  if (typeof value !== 'string' || !value) return [];
  return [...new Set([...value.matchAll(RECEIPT_ID_RE)].map((match) => match[1]))];
}

/** The text a row's citation parse and outcome claim read: the FULL finding text plus the
 *  `tried` and `evidence` fields, joined. Never the 300-char stored cap alone. */
function rowText(row) {
  if (!row || typeof row !== 'object') return '';
  const full = row.fullText === undefined || row.fullText === null ? row.text : row.fullText;
  return [row.tried, row.evidence, full].filter((value) => typeof value === 'string').join('\n');
}

/** The store read, made total: a lookup that is absent or THROWS (a missing/old `probe_receipts` table in a
 *  packaged runtime) answers an empty Map, so a cited id is `receipt_unknown` rather than an exception into
 *  the settle. Accepts a Map or a plain object from the seam. */
function safeLookup(lookup, ids) {
  try {
    const found = lookup(ids);
    if (found instanceof Map) return found;
    return new Map(Object.entries(found || {}));
  } catch {
    /* expected: an unreadable/absent receipt store means no receipt is verifiable, so the row downgrades (receipt_unknown) rather than throwing into the settle */
    return new Map();
  }
}

/** The `code_read` check: `file` + integer `line`, and (when `ctx.fileLines` is injected) the line exists
 *  at head or merge-base. Without the seam the location cannot be verified, so the row is NOT downgraded. */
function checkCodeRead(row, ctx) {
  if (!row || !nonEmptyString(row.file) || !Number.isInteger(row.line)) return 'no_location';
  if (typeof ctx.fileLines !== 'function') return null;
  const revs = ctx.reviewRevs && typeof ctx.reviewRevs === 'object' ? ctx.reviewRevs : {};
  for (const rev of [revs.head, revs.mergeBase]) {
    const count = rev === undefined || rev === null ? null : ctx.fileLines(rev, row.file);
    if (Number.isInteger(count) && count >= row.line) return null;
  }
  return 'location_not_found';
}

/** The numeric `exit_code` of a looked-up receipt, or `null` when it is absent or non-numeric.
 *  A `null`/non-numeric code is NEITHER a pass (`0`) nor a failure (≠0) — it satisfies no claim — so it can
 *  never be read as `Number(null) === 0` (a false pass). */
function exitCodeOf(receipt) {
  const code = receipt ? receipt.exit_code : undefined;
  return typeof code === 'number' && Number.isFinite(code) ? code : null;
}

/** The flag-OFF regex check for `test_run` (a test command + a result token) and `probe_run` (a command
 *  + an observed output). */
function checkRegex(row, kind) {
  const evidence = row && typeof row.evidence === 'string' ? row.evidence : '';
  if (kind === 'test_run') {
    if (!TEST_EVIDENCE_RE.test(evidence)) return 'no_test_command';
    if (!RESULT_RE.test(evidence)) return 'no_result';
    return null;
  }
  if (!COMMAND_RE.test(evidence)) return 'no_command';
  if (!OUTPUT_RE.test(evidence)) return 'no_output';
  return null;
}

/**
 * The receipt check for `test_run`/`probe_run` (flag ON). Every cited id must resolve, belong to
 * this lane, sit at this review's head or merge-base, match the row's claimed outcome, and at least
 * one cited PROBE receipt must have been requested by a reviewer. `T<round>-<k>` ids are CTM's own
 * receipts — trusted, never store-checked. The FIRST failing check wins, in the order listed.
 * @param {object} row
 * @param {object} ctx
 * @returns {string|null} the reason, or null
 */
function checkReceipt(row, ctx) {
  const ids = receiptIdsIn(rowText(row));
  if (!ids.length) return 'no_receipt';
  const prIds = ids.filter((id) => id.startsWith('PR-'));
  if (!prIds.length) return null; // only CTM (T-) receipts cited: trusted CTM evidence.
  const found = typeof ctx.lookupReceipts === 'function' ? safeLookup(ctx.lookupReceipts, prIds) : new Map();
  const lane = ctx.laneTicketId === undefined || ctx.laneTicketId === null ? null : String(ctx.laneTicketId);
  const revs = ctx.reviewRevs && typeof ctx.reviewRevs === 'object' ? ctx.reviewRevs : {};
  const revSet = new Set([revs.head, revs.mergeBase].filter((value) => nonEmptyString(value)));
  for (const id of prIds) {
    const receipt = found.get(id);
    if (!receipt) return 'receipt_unknown';
    if (lane !== null && String(receipt.lane_ticket_id || '') !== lane) return 'receipt_other_lane';
    if (revSet.size && !revSet.has(String(receipt.rev_sha || ''))) return 'receipt_stale_rev';
  }
  // outcome: a claimed failure needs a non-zero (or timed-out) receipt; a claimed pass needs
  // exit=0 on all. A row that claims neither outcome is not outcome-checked. A NULL / non-numeric
  // `exit_code` is NEITHER 0 nor ≠0 (`exitCodeOf` maps it to `null`), so it satisfies no claim and is a
  // mismatch — `Number(null) === 0` must never be read as a pass.
  const text = rowText(row);
  const claimedFailure = CLAIM_FAIL_RE.test(text);
  const claimedPass = !claimedFailure && CLAIM_PASS_RE.test(text);
  const exits = prIds.map((id) => exitCodeOf(found.get(id)));
  const timedOut = prIds.map((id) => Number(found.get(id).timed_out) === 1);
  if (claimedFailure && !exits.some((code, i) => (code !== null && code !== 0) || timedOut[i])) {
    return 'receipt_outcome_mismatch';
  }
  if (claimedPass && !exits.every((code, i) => code === 0 && !timedOut[i])) {
    return 'receipt_outcome_mismatch';
  }
  // attribution: a reviewer may not cite only the author's receipts. At least one cited probe
  // receipt must have been requested by a reviewer.
  if (!prIds.some((id) => String(found.get(id).requester_role || '') === 'reviewer')) return 'receipt_author_only';
  return null;
}

/**
 * PURE (except the injected seams): decide each row's final evidence kind. A row's declared
 * `evidenceKind` (default `reasoning`) is kept when its check passes and DOWNGRADED to `reasoning` with a
 * recorded reason otherwise. Never refuses, never throws, never mutates the input.
 *
 * @param {Array<object>} rows findings and/or `doubts[]` rows
 * @param {{lookupReceipts?:Function, laneTicketId?:string, reviewRevs?:{head?:string,mergeBase?:string},
 *          fileLines?:(rev:string, file:string) => number|null, receiptEvidence?:boolean}} ctx
 * @returns {Array<{id:string, evidence_kind_effective:string, evidence_downgraded:string|null}>}
 */
function checkFindingEvidence(rows, ctx = {}) {
  const list = Array.isArray(rows) ? rows : [];
  const context = ctx && typeof ctx === 'object' ? ctx : {};
  const receiptMode = context.receiptEvidence !== false;
  return list.map((row) => {
    const declared = row && EVIDENCE_KINDS.includes(row.evidenceKind) ? row.evidenceKind : 'reasoning';
    let reason = null;
    if (declared === 'code_read') reason = checkCodeRead(row, context);
    else if (declared === 'test_run' || declared === 'probe_run') {
      reason = receiptMode ? checkReceipt(row, context) : checkRegex(row, declared);
    }
    return {
      id: row && row.id !== undefined && row.id !== null ? String(row.id) : '',
      evidence_kind_effective: reason ? 'reasoning' : declared,
      evidence_downgraded: reason || null,
    };
  });
}

/**
 * Run `checkFindingEvidence` over a settled verdict's findings
 * AND its `doubts[]` rows, stamping each row with its effective kind, and return how many rows were
 * downgraded (the outcome writer reads the count). The I/O is the caller's INJECTED seams on `d`
 * (`lookupReceipts`, `fileLines`), so no hub gains an edge into lib/db or the api-router. Never throws,
 * never refuses: a missing seam just cannot verify a row.
 *
 * @param {object} d the resolved settle deps (`lookupReceipts`, `receiptEvidence`, optional `fileLines`)
 * @param {object} row the settled lane-review row (`ticketId`, `head`, `mergeBase`)
 * @param {object} parsed the parsed verdict (`findings`, optional `doubts`) — rows are stamped in place
 * @returns {number} the count of rows downgraded
 */
function applyEvidenceCheck(d, row, parsed) {
  const rows = [
    ...(Array.isArray(parsed && parsed.findings) ? parsed.findings : []),
    ...(Array.isArray(parsed && parsed.doubts) ? parsed.doubts : []),
  ];
  if (!rows.length) return 0;
  const results = checkFindingEvidence(rows, {
    lookupReceipts: d.lookupReceipts,
    laneTicketId: row.ticketId,
    reviewRevs: { head: row.head, mergeBase: row.mergeBase },
    receiptEvidence: d.receiptEvidence,
    ...(typeof d.fileLines === 'function' ? { fileLines: d.fileLines } : {}),
  });
  let count = 0;
  rows.forEach((target, index) => {
    const result = results[index] || { evidence_kind_effective: 'reasoning', evidence_downgraded: null };
    target.evidence_kind_effective = result.evidence_kind_effective;
    target.evidence_downgraded = result.evidence_downgraded;
    if (result.evidence_downgraded) count += 1;
  });
  return count;
}

/** The default receipt-store reader — the leaf `../storage/probe-receipt-store#lookupReceipts` over
 *  the core `db` handle the settle already holds, required LAZILY so this module's callers keep no eager
 *  storage edge (the reach lint has no headroom). A `db`-less caller answers an empty Map. */
function makeReceiptLookup(db) {
  return (ids) => {
    if (!db) return new Map();
    return require('../storage/probe-receipt-store').lookupReceipts(db, ids);
  };
}

// ===================================================================================================
// The DECISIVE-BELIEF rules.
//
// Refuses a verdict whose decisive belief is UNCHECKED; a failure present at both
// merge-base and head is filed as an open question instead of a blocker; an unlabelled row renders as a
// doubt rather than letting it decide. PURE, and I/O only through the caller's injected seams
// (`ctx.lookupReceipts`, `ctx.getWorkerSession`) — this leaf requires nothing but `./constants` and the
// shared work-ledger primitive, so the door hub gains no reach edge (it is at its file-size cap, and
// every rule below is reached through ONE one-line call — `applyDecisiveRules`).
// ===================================================================================================

/** The two `check` values that DISMISS a doubt, i.e. the ones that let an approve stand. */
const DISMISSAL_CHECKS = Object.freeze(['handled_ok', 'not_a_gap']);
/** An ALREADY-qualified reviewer-doubt id (`R<round>.D<k>`) — the SAME shape `doubt-ledger.js`
 *  defines as `REVIEWER_DOUBT_RE`; duplicated here only to keep this module's import list unchanged. */
const QUALIFIED_DOUBT_RE = /^R\d+\.D\d+$/;

/** A blocking behaviour finding. `behaviour` DEFAULTS to true, so only an
 *  explicit `false` — naming, style, docs — makes a blocking finding non-decisive. */
function isDecisiveFinding(row) {
  return !!row && row.severity === 'blocking' && row.behaviour !== false;
}

/** A `doubts[]` row that dismisses a doubt (`handled_ok` / `not_a_gap`). */
function isDecisiveDoubt(row) {
  return !!row && DISMISSAL_CHECKS.includes(row.check);
}

/** Every decisive row of a settled verdict — (a) blocking behaviour findings then (b) dismissal
 *  `doubts[]` rows. A `fixed` finding is not decisive (it no longer decides anything). */
function decisiveRows(parsed) {
  const out = [];
  if (!parsed || typeof parsed !== 'object') return out;
  for (const row of Array.isArray(parsed.findings) ? parsed.findings : []) {
    if (row && row.status !== 'fixed' && isDecisiveFinding(row)) out.push(row);
  }
  for (const row of Array.isArray(parsed.doubts) ? parsed.doubts : []) if (isDecisiveDoubt(row)) out.push(row);
  return out;
}

/** The decisive rows that are UNCHECKED — final kind `reasoning` and no label of their own
 *  (`unsettleable`). These are the rows CTM must label (`door_unavailable` / `budget_exhausted`) or refuse. */
function uncheckedDecisiveRows(parsed) {
  return decisiveRows(parsed).filter((row) => row.evidence_kind_effective === 'reasoning' && !row.unsettleable);
}

/** The probe door's state for one reviewer session. `'available'` / `'unavailable'` /
 *  `'exhausted'` are CTM facts; `null` means CTM CANNOT TELL — nothing is then labelled and nothing is
 *  refused, because a verdict is never refused on a fact CTM cannot prove (rule — never
 *  stall). The facts, in order: an EXPLICIT `ctx.probeDoor` string or `ctx.probeBudgetExhausted` (the
 *  seam a caller/producer may hand the settle), else the launch record — the reviewer worker row's
 *  `launch_json.probeDoor`, which is `{mounted:true}`, `{mounted:false, reason}` for a door CTM could not
 *  mount (`harness_without_mcp` / `mint_failed`), or ABSENT when `CTM_PROBE_DOOR=0` never recorded one
 *  (also `null`). Read through the caller's INJECTED `ctx.getWorkerSession`, so this leaf never requires
 *  lib/db; an unreadable row or an unparseable `launch_json` is `null` too.
 *  @returns {'available'|'unavailable'|'exhausted'|null} */
function probeDoorState(ctx, workerCtmSessionId) {
  if (ctx && ctx.probeBudgetExhausted === true) return 'exhausted';
  const explicit = ctx && ctx.probeDoor;
  if (explicit === 'available' || explicit === 'unavailable' || explicit === 'exhausted') return explicit;
  const get = ctx && ctx.getWorkerSession;
  if (typeof get !== 'function' || !workerCtmSessionId) return null;
  let workerRow = null;
  try {
    workerRow = get(workerCtmSessionId) || null;
  } catch {
    /* expected: an unreadable worker row means the door fact is unknown, so nothing is labelled or refused */
    return null;
  }
  const raw = workerRow ? workerRow.launch_json : null;
  if (typeof raw !== 'string' || !raw) return null;
  let door;
  try {
    const recipe = JSON.parse(raw);
    door = recipe && typeof recipe === 'object' ? recipe.probeDoor : null;
  } catch {
    /* expected: a malformed launch_json is "no door fact" — the settle labels and refuses nothing rather than throwing */
    return null;
  }
  if (!door || typeof door !== 'object') return null;
  return door.mounted === true ? 'available' : 'unavailable';
}

/**
 * CTM's OWN label for this review, or `null` — `budget_exhausted` when the round's probe
 * budget was spent, `door_unavailable` when the probe door was not mounted for this reviewer. An UNKNOWN
 * door fact is NOT labelled: CTM marks a row only for a fact it holds (the rule "CTM itself sets
 * door_unavailable and budget_exhausted").
 * @param {object} ctx the settle deps (`probeDoor` / `probeBudgetExhausted` / `getWorkerSession`)
 * @param {string} workerCtmSessionId the reviewer session the verdict came from
 * @returns {string|null}
 */
function ctmDoorLabel(ctx, workerCtmSessionId) {
  const state = probeDoorState(ctx, workerCtmSessionId);
  if (state === 'exhausted') return BUDGET_EXHAUSTED;
  return state === 'unavailable' ? DOOR_UNAVAILABLE : null;
}

/**
 * Stamp CTM's own label on every decisive UNCHECKED row that carries none, so the row renders
 * `unchecked: <reason>` (never silently deciding) even when the refusal is disabled. A row that already
 * carries a model label is left alone — the model's reason is the more specific one.
 * @returns {number} how many rows CTM labelled
 */
function labelUncheckedRows(parsed, label) {
  if (!label) return 0;
  let count = 0;
  for (const row of uncheckedDecisiveRows(parsed)) {
    if (row.unsettleable) continue;
    row.unsettleable = label;
    count += 1;
  }
  return count;
}

/** The reason the refusal fires for this verdict, or `''`. Fires only when CTM PROVES the
 *  door was available to this reviewer (`doorAvailable === true`) and at least one decisive BLOCKING
 *  finding is unchecked. A reasoning dismissal doubt is deliberately NOT refused here:
 *  the reviewer-doubts rule routes it to an R doubt so the landing gate holds — refusing it would make that
 *  path unreachable. `enabled=false` (`CTM_UNCHECKED_DECISIVE_REFUSAL=0`) is the kill switch: the rows
 *  keep every label and downgrade they carry, and nothing is refused. */
function decisiveRefusalReason(parsed, doorAvailable, enabled = true) {
  if (enabled === false || doorAvailable !== true) return '';
  return uncheckedDecisiveRows(parsed).some((row) => row.severity === 'blocking') ? 'unchecked_decisive' : '';
}

/** The identity of the REQUEST a receipt recorded — what ran. Both receipts of a differential probe
 *  carry the same identity, so "the same request at merge_base" is decidable without trusting prose. */
function receiptRequestKey(receipt) {
  return String(receipt.script_sha256 || receipt.files_json || '');
}

/** Did the same request FAIL the same way at BOTH revs? Requires a head receipt and a merge_base
 *  receipt with the same request identity, each failing (exit ≠ 0 or timed out), AND the same failure:
 *  a timed-out run counts only as matching another timed-out run, otherwise the two exit codes must be
 *  equal. The stored `output_sha256` is deliberately NOT compared — the stored output carries the
 *  harness's own per-run lines (`[slot-broker] …`, `[bounded] start … pgid=4242`, `elapsedMs=17`), so
 *  two runs of the same request essentially never share a digest and digest equality would make the open-question rule dead
 *  in production. */
function failsAtBothRevs(receipts) {
  const failed = (receipt) => {
    const code = exitCodeOf(receipt);
    return (code !== null && code !== 0) || Number(receipt.timed_out) === 1;
  };
  // "Fails the same way": a timeout matches only a timeout; otherwise the exit codes must be identical.
  const sameFailure = (a, b) => {
    const aTimedOut = Number(a.timed_out) === 1;
    const bTimedOut = Number(b.timed_out) === 1;
    if (aTimedOut || bTimedOut) return aTimedOut && bTimedOut;
    return exitCodeOf(a) === exitCodeOf(b);
  };
  const heads = receipts.filter((receipt) => receipt && receipt.rev_label === 'head' && failed(receipt));
  const bases = receipts.filter((receipt) => receipt && receipt.rev_label === 'merge_base' && failed(receipt));
  return heads.some((head) => bases.some((base) => receiptRequestKey(base) === receiptRequestKey(head)
    && sameFailure(head, base)));
}

/**
 * FILE base-and-head behaviour as an open question. A blocking finding whose CITED
 * receipts show the same request failing the same way at head AND at merge_base is behaviour the base
 * already had, so it is not evidence that THIS change introduced it: without a `basis` (the task/done-
 * criterion line that asks to fix it — the parent's field, reused) it is moved out of `findings` into
 * `parsed.openQuestions` as `kind:'preexisting'`. A finding that carries a `basis` — an
 * asked-for behaviour, possibly incompletely fixed — STAYS blocking. Needs receipts: an unresolvable or
 * absent citation demotes nothing.
 * @returns {number} how many findings were demoted
 */
function demotePreexisting(parsed, ctx) {
  const findings = parsed && Array.isArray(parsed.findings) ? parsed.findings : [];
  if (!findings.length || !ctx || typeof ctx.lookupReceipts !== 'function') return 0;
  const candidates = findings.filter((finding) => isDecisiveFinding(finding) && !nonEmptyString(finding.basis));
  const ids = [...new Set(candidates.flatMap((finding) => receiptIdsIn(rowText(finding)))
    .filter((id) => id.startsWith('PR-')))];
  if (!ids.length) return 0;
  const found = safeLookup(ctx.lookupReceipts, ids);
  const demoted = candidates.filter((finding) => failsAtBothRevs(
    receiptIdsIn(rowText(finding)).filter((id) => id.startsWith('PR-')).map((id) => found.get(id)).filter(Boolean),
  ));
  if (!demoted.length) return 0;
  if (!Array.isArray(parsed.openQuestions)) parsed.openQuestions = [];
  for (const finding of demoted) {
    parsed.findings.splice(parsed.findings.indexOf(finding), 1);
    parsed.openQuestions.push({
      id: `Q${parsed.openQuestions.length + 1}`, kind: 'preexisting', text: finding.text,
      ...(nonEmptyString(finding.file) ? { file: finding.file } : {}),
      ...(Number.isInteger(finding.line) ? { line: finding.line } : {}),
    });
  }
  return demoted.length;
}

/**
 * The REVIEWER DOUBTS an approve opens — one per `doubts[]`
 * row that DISMISSES a doubt (`handled_ok` / `not_a_gap`, `isDecisiveDoubt`) whose FINAL evidence kind
 * is `reasoning` (`evidence_kind_effective`, stamped by {@link applyEvidenceCheck}). An unchecked
 * dismissal is the basis on which an approve stands, so it becomes an R doubt the landing gate holds
 * until closed ("an unchecked dismissal on an approve becomes a doubt"). A checked dismissal
 * (a passing `test_run`/`probe_run`/`code_read`) opens nothing; a non-dismissal (`real_gap`) is an RC.
 *
 * PURE. Only an APPROVE carries R doubts this way; a `request_changes` verdict's doubts are its own
 * findings (its doubts come from `open_questions[]`, not here). An UNQUALIFIED row id
 * is qualified here as `R<round>.<row id>`, so the gate, the notice and the closure row
 * all name the SAME string and a closure can never miss its doubt.
 *
 * A row whose id is ALREADY qualified (`R<k>.D<n>`) closes an EARLIER round's doubt — it is never
 * a new doubt of this round (this round's own doubts are the ones CTM labels). Counting it here would
 * make every closing round re-open the very doubt it just closed, and the landing gate could never be
 * cleared (the exact wedge the rule forbids). So already-qualified ids are skipped; the door's settle
 * records their closure instead (`doubt-ledger.js#storeDoubtClosures`).
 *
 * @param {object} parsed the settled verdict (`verdict`, `doubts[]` already evidence-stamped)
 * @param {number} round the review's round
 * @returns {Array<{id:string, check:string, text:string}>}
 */
function reviewerDoubtRows(parsed, round) {
  if (!parsed || parsed.verdict !== 'approve') return [];
  const out = [];
  for (const row of Array.isArray(parsed.doubts) ? parsed.doubts : []) {
    if (!isDecisiveDoubt(row) || row.evidence_kind_effective !== 'reasoning') continue;
    // An already-qualified id is an earlier round's doubt being CLOSED, not a new one (see the note above).
    // ONE spelling of the id shape: `doubt-ledger.js#REVIEWER_DOUBT_RE`.
    if (QUALIFIED_DOUBT_RE.test(String(row.id))) continue;
    const body = String(row.evidence === null || row.evidence === undefined ? '' : row.evidence);
    out.push({
      id: `R${Number.isFinite(Number(round)) ? Number(round) : 1}.${row.id}`,
      check: String(row.check),
      text: `[doubt·${row.check}] ${body.length > EVIDENCE_MAX ? body.slice(0, EVIDENCE_MAX) : body}`,
    });
  }
  return out;
}

/** The reviewer doubts an approve opens, as the two `lane_final_reviews` facts the
 *  settle persists (`doubts_open` count + `reviewer_doubt_ids` JSON). `enabled === false`
 *  (`CTM_REVIEWER_DOUBTS=0`) writes 0/NULL — the flag-off settle is exactly today's.
 *
 *  `enabled` is the AND of the reviewer-doubt flag and the DOUBT-LEDGER flag (`CTM_REVIEW_DOUBT_LEDGER`,
 *  read by the caller — `final-review.js` passes `reviewerDoubtsEnabled() && d.doubtLedgerEnabled !==
 *  false`). With the doubt ledger off no ledger source is collected (`ctx.ledgerSources` is null), so no
 *  side file names an R id and `doubt-ledger.js#reReviewDoubtIds` never re-reviews: a non-zero
 *  `doubts_open` there would leave `final_review_doubts_open` refusing a tip with no reviewer launch that
 *  can close it — the wedge the rule forbids. Doubts are therefore OPENED only when the ledger is on. */
function reviewerDoubtCounts(parsed, round, enabled = true) {
  if (enabled === false) return { doubtsOpen: 0, reviewerDoubtIds: null };
  const rows = reviewerDoubtRows(parsed, round);
  return { doubtsOpen: rows.length, reviewerDoubtIds: rows.length ? JSON.stringify(rows.map((row) => row.id)) : null };
}

/** The reason a reasoning-kind row is rendered `unchecked: <reason>` — the row's own
 *  `unsettleable` label, else why its declared kind was downgraded, else the kind itself. */
function uncheckedLabel(row) {
  if (!row) return 'reasoning';
  return row.unsettleable || row.evidence_downgraded || 'reasoning';
}

/** Does this row belong under "Doubts to test" — reasoning-kind AND carrying a
 *  reason (a label or a downgrade)? A reasoning row with NEITHER keeps today's rendering: it is refused by
 *  the decisive-refusal rule whenever the door was available, and when it was not the correction bytes stay as they were. */
function isUncheckedRow(row) {
  return !!row && row.evidence_kind_effective === 'reasoning' && !!(row.unsettleable || row.evidence_downgraded);
}

/** One `openQuestions[]` row as the correction text lists it — `Q1 [preexisting] file:line — text`
 *  (`(no file)` when the reviewer named none). ONE spelling, so the renderer cannot drift. */
function openQuestionLine(question) {
  const where = nonEmptyString(question && question.file)
    ? `${question.file}${Number.isInteger(question.line) ? ':' + question.line : ''}`
    : '(no file)';
  return `${question.id} [${question.kind}] ${where} — ${question.text}`;
}

/**
 * The ONE call the settle makes after `applyEvidenceCheck`. In order:
 *   (1) label CTM's door state on every unlabelled decisive row;
 *   (2) file base-and-head behaviour as `openQuestions` (BEFORE the refusal, so a demoted finding
 *       can no longer trigger it);
 *   (3) decide the refusal, which the settle turns into `settleInvalid(…, reason, …)`.
 * A flag-off (`d.uncheckedDecisiveRefusal === false`) refuses nothing while still labelling. Every
 * injected seam is OPTIONAL, so a caller that wires none of them (the settle shape without these rules) labels
 * nothing, demotes nothing and refuses nothing — byte-for-byte today's behaviour.
 * @returns {{reason:string, labelled:number, demoted:number, door:('available'|'unavailable'|'exhausted'|null)}}
 */
function applyDecisiveRules(d, row, parsed, workerCtmSessionId) {
  const door = probeDoorState(d, workerCtmSessionId);
  const labelled = labelUncheckedRows(parsed, ctmDoorLabel(d, workerCtmSessionId));
  // Needs the receipt store, so it is active exactly where the receipt check is (`receiptEvidence`
  // !== false); with the receipt flag off nothing is demoted and the correction bytes are unchanged.
  const demoted = d && d.receiptEvidence === false ? 0 : demotePreexisting(parsed, d);
  return {
    reason: decisiveRefusalReason(parsed, door === 'available', d ? d.uncheckedDecisiveRefusal : true),
    labelled, demoted, door,
  };
}

// ===================================================================================================
// The REVIEW-TIME COUNTS that
// settle persists on `lane_final_reviews` so the lane outcome row can aggregate them per lane.
//
// WHY THEY ARE COMPUTED HERE AND NOT RE-DERIVED AT OUTCOME TIME. Three of the four inputs exist ONLY
// in memory at settle: the EFFECTIVE evidence kind (`evidence_kind_effective`, stamped in place by
// `applyEvidenceCheck`), CTM's door label (`unsettleable`, stamped by `applyDecisiveRules`), and the
// finding's UNTRUNCATED text (`fullText`, non-enumerable, NEVER stored). The stored
// `lane_review_findings.text` is capped at FINDINGS_TEXT_MAX (300), so a citation past the cap is
// invisible to a later re-parse; a count computed then would silently read low. The lane worktree is
// gone by lane end, so the settle is the last place the whole verdict exists.
// ===================================================================================================

/** A BLOCKING finding that still decides — the rows `rcUncheckedOnly` looks at. */
function isBlockingFinding(row) {
  return !!row && row.severity === 'blocking' && row.status !== 'fixed';
}

/**
 * The four counts recorded on the review row at settle. PURE — nothing is read but the
 * settled `parsed` verdict and the `applyDecisiveRules` result, both already in the caller's hand.
 *
 *   * `probeReceiptsCited` — the DISTINCT `PR-<12hex>` receipt ids the verdict cites across its
 *     findings AND its `doubts[]` rows. Read from `rowText` (full text + `tried` + `evidence`), never
 *     the 300-char stored `text` alone. `T<round>-<k>` ids are CTM's own and not counted.
 *   * `decisiveUnchecked` — how many decisive rows CTM had to label (`decisive.labelled`).
 *   * `rcUncheckedOnly` — 1 for a `request_changes` verdict with at least one blocking finding whose
 *     every blocking (non-`fixed`) finding is unchecked (final kind `reasoning`), else 0 — the
 *     measurement ("should an unchecked-only RC count toward T4"). A verdict with NO blocking finding
 *     is 0, not a vacuous 1: there was nothing unchecked to decide it.
 *   * `evidenceDowngraded` — how many rows `applyEvidenceCheck` stamped with a downgrade reason.
 *
 * @param {object} parsed the settled verdict (`findings`, optional `doubts`, `verdict`) — rows already stamped
 * @param {{labelled?:number}} [decisive] the `applyDecisiveRules` result
 * @returns {{probeReceiptsCited:number, decisiveUnchecked:number, rcUncheckedOnly:number, evidenceDowngraded:number}}
 */
function reviewEvidenceCounts(parsed, decisive) {
  const findings = parsed && Array.isArray(parsed.findings) ? parsed.findings : [];
  const doubts = parsed && Array.isArray(parsed.doubts) ? parsed.doubts : [];
  const rows = [...findings, ...doubts];
  const cited = new Set();
  for (const row of rows) for (const id of receiptIdsIn(rowText(row))) if (id.startsWith('PR-')) cited.add(id);
  const blocking = findings.filter(isBlockingFinding);
  const uncheckedOnly = !!parsed && parsed.verdict === 'request_changes' && blocking.length > 0
    && blocking.every((row) => row.evidence_kind_effective === 'reasoning');
  return {
    probeReceiptsCited: cited.size,
    decisiveUnchecked: decisive && Number.isFinite(Number(decisive.labelled)) ? Number(decisive.labelled) : 0,
    rcUncheckedOnly: uncheckedOnly ? 1 : 0,
    evidenceDowngraded: rows.filter((row) => row && row.evidence_downgraded).length,
  };
}

module.exports = {
  checkFindingEvidence,
  readEvidenceFields,
  receiptIdsIn,
  rowText,
  applyEvidenceCheck,
  makeReceiptLookup,
  // The four review-time counts the settle persists on `lane_final_reviews`.
  reviewEvidenceCounts,
  // The decisive-belief rules — the settle's ONE entry point plus the renderer's three.
  applyDecisiveRules,
  decisiveRows,
  uncheckedDecisiveRows,
  probeDoorState,
  ctmDoorLabel,
  labelUncheckedRows,
  decisiveRefusalReason,
  demotePreexisting,
  failsAtBothRevs,
  uncheckedLabel,
  isUncheckedRow,
  openQuestionLine,
  // The reviewer doubts an approve opens from its reasoning-kind dismissals.
  reviewerDoubtRows,
  reviewerDoubtCounts,
  DISMISSAL_CHECKS,
  RESULT_RE,
  COMMAND_RE,
  OUTPUT_RE,
};
