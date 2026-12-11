#!/usr/bin/env node
'use strict';

// The owner's calibration CLI for the sampled memory judge.
//
//   node packages/agent/bin/memory-judge-review.js [--n <count>] [--since YYYY-MM-DD] [--brain <path>] [--ctm <url>]
//
// Judge (memory/memory-judge.js) labels EVERY settled injection with the Memda `background`
// model — its `SAMPLE_RATE` is 1, no longer the 3% the original brief described — and writes
// `judge='model'` rows into `memory_judgments`. Nothing has checked
// whether that judge agrees with the owner. This CLI is that check's input door: it picks the
// un-labelled model-judged injections, shows the owner the same evidence the judge saw (prompt,
// notes with their ids and ranks, reply), and hands the owner's own labels to the daemon, which
// stores them as `judge='owner'` rows. The report's `effectiveness` section then reports judge↔owner
// agreement (Cohen's κ) PER judge model id (lib/memory-report-effectiveness.js) — a judge drift
// shows up as an agreement drop on one model, never as a memory change ("Calibration banner").
//
// FOUR RULES.
//   1. NEVER SILENT. The interactive mode (the default) needs a real terminal: piped stdin exits 2
//      with one line and opens nothing — a non-interactive run is never a silent partial
//      labelling. Inside an agent session, where there is no TTY, the two explicit non-interactive
//      modes drive the SAME pick and evidence code: `--export` prints the cards as one JSON object on
//      stdout and writes nothing, and `--import <path|->` validates all owner labels first and then
//      posts them through the daemon. (`--help` is also allowed without a TTY — it reads and writes
//      nothing.)
//   2. STRATIFIED SAMPLE. Half (rounded up) of the picked injections come from the ones the judge
//      called bad (≥1 note `irrelevant` or `stale_or_wrong`), the rest from the others; fewer when a
//      stratum is short. Reviewing only the bad ones would flatter the judge; only the good ones
//      would hide its errors.
//   3. READ-ONLY HERE, WRITE THROUGH THE DAEMON. The brain on this box is owned by the Memda daemon
//      (lib/live-data-role-guard.js: only memda-daemon / brain-owner-worker may open it read-write),
//      so this process opens the brain READ-ONLY — the exact `--brain` / discovery path
//      bin/memory-usage-report.js uses — and POSTs the owner's labels to the daemon's loopback-only
//      proof-bearing route `POST /api/memda/memory/judgments/owner` (http/knowledge-api.js). The
//      DAEMON copies every shared column from the model rows and writes `judge='owner'` through the
//      owner's one write seam, so this process never holds a write lock and can never write
//      `judge='model'` (the table PK (receipt_id, note_id, judge) keeps the two raters disjoint).
//   4. NEVER PARTIAL EVIDENCE. An injection whose turn or note bodies cannot be read is skipped and
//      said aloud, never labelled from what happened to be available.

const fs = require('node:fs');

const EXIT = { ok: 0, usage: 2 };
const DEFAULT_N = 10;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
// The two relevance labels that make an injection "bad" for the stratification (vocabulary).
const BAD_RELEVANCE = Object.freeze(['irrelevant', 'stale_or_wrong']);
const RELEVANCE_KEYS = Object.freeze({ r: 'relevant', p: 'partial', i: 'irrelevant', s: 'stale_or_wrong' });
const USAGE_KEYS = Object.freeze({ u: 'used', g: 'ignored', c: 'contradicted', '?': 'unclear' });
const NEEDED_KEYS = Object.freeze({ y: 'yes', n: 'no', '?': 'unclear' });
// The enums the import path validates against — one source of truth for the label values.
const RELEVANCE_VALUES = Object.freeze(Object.values(RELEVANCE_KEYS));
const USAGE_VALUES = Object.freeze(Object.values(USAGE_KEYS));
const NEEDED_VALUES = Object.freeze(Object.values(NEEDED_KEYS));

const USAGE = 'usage: node packages/agent/bin/memory-judge-review.js [--n <count>] [--since YYYY-MM-DD] '
  + '[--brain <path>] [--ctm <url>]\n'
  + '       node packages/agent/bin/memory-judge-review.js --export [--n <count>] [--since YYYY-MM-DD] '
  + '[--brain <path>] [--ctm <url>]\n'
  + '       node packages/agent/bin/memory-judge-review.js --import <path|->\n'
  + '  (no flags) label interactively — needs a real terminal\n'
  + '  --export   print n un-labelled injections as one JSON object on stdout, write nothing\n'
  + '  --import   validate then post the owner labels in a JSON file (or stdin with `-`)';
const NOT_TTY_MESSAGE = 'memory-judge-review: stdin is not a TTY — the interactive mode needs a real '
  + 'terminal; inside an agent session use `--export` / `--import` (the /memory-review skill drives them)';
// The daemon route that owns the write (http/knowledge-api.js) — one POST per labelled injection.
const DAEMON_ROUTE = '/api/memda/memory/judgments/owner';
const DAEMON_TIMEOUT_MS = 10000;

// ── argv ─────────────────────────────────────────────────────────────────────────────────────────

/** Parse the flags; throws an Error whose message is safe to print as a one-line usage error. */
function parseArgv(argv) {
  const opts = { n: DEFAULT_N, since: null, brain: null, ctm: null, help: false, export: false, import: null };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === '--help' || arg === '-h') { opts.help = true; continue; }
    if (arg === '--export') { opts.export = true; continue; }
    if (arg === '--import') {
      const value = argv[index + 1];
      if (value === undefined || value.startsWith('--')) throw new Error('--import needs a value');
      index += 1;
      opts.import = value;
      continue;
    }
    if (arg !== '--n' && arg !== '--since' && arg !== '--brain' && arg !== '--ctm') {
      throw new Error(`unknown argument: ${arg}`);
    }
    const value = argv[index + 1];
    if (value === undefined || value.startsWith('--')) throw new Error(`${arg} needs a value`);
    index += 1;
    if (arg === '--n') {
      const n = Number(value);
      if (!Number.isInteger(n) || n <= 0) throw new Error(`--n must be a positive integer (got ${value})`);
      opts.n = n;
    } else if (arg === '--since') {
      if (!DATE_RE.test(value)) throw new Error(`--since must be a YYYY-MM-DD UTC day (got ${value})`);
      opts.since = value;
    } else if (arg === '--brain') opts.brain = value;
    else opts.ctm = value;
  }
  return opts;
}

/**
 * Which non-interactive mode the raw argv asks for — read BEFORE parseArgv so a malformed flag on a
 * non-TTY stdin still gets the TTY refusal, while `--export`/`--import` open the door. Values
 * that belong to a value-taking flag are skipped, so `--brain --export` is never mistaken for a mode.
 */
function detectMode(argv) {
  let hasExport = false;
  let hasImport = false;
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === '--export') hasExport = true;
    else if (arg === '--import') hasImport = true;
    else if (arg === '--n' || arg === '--since' || arg === '--brain' || arg === '--ctm') index += 1;
  }
  if (hasExport && hasImport) return 'both';
  if (hasExport) return 'export';
  if (hasImport) return 'import';
  return null;
}

// ── candidate selection ──────────────────────────────────────────────────────────────────────────

/**
 * The model-judged injections still awaiting an owner label, split into the two strata: `bad`
 * (≥1 shown note the judge called `irrelevant` or `stale_or_wrong`) and `clean` (everything else).
 * An injection with ANY owner row is excluded — it has already been labelled. Both lists are ordered
 * by receipt id so a scripted run is reproducible.
 */
function candidateStrata(db, { sinceMs = 0 } = {}) {
  const rows = db.prepare(`
    SELECT m.receipt_id AS receipt_id,
           MAX(CASE WHEN m.relevance IN (?, ?) THEN 1 ELSE 0 END) AS bad
      FROM memory_judgments m
     WHERE m.judge = 'model' AND m.note_id != '' AND m.injected_at_ms >= ?
       AND NOT EXISTS (
         SELECT 1 FROM memory_judgments o
          WHERE o.receipt_id = m.receipt_id AND o.judge = 'owner'
       )
     GROUP BY m.receipt_id
     ORDER BY m.receipt_id
  `).all(BAD_RELEVANCE[0], BAD_RELEVANCE[1], sinceMs);
  const bad = [];
  const clean = [];
  for (const row of rows) (Number(row.bad) === 1 ? bad : clean).push(String(row.receipt_id));
  return { bad, clean };
}

/**
 * The stratified pick: ceil(n/2) from `bad`, the rest from `clean`, each capped by what exists
 * (fewer when a stratum is short — the estimator only ever sees real labels).
 */
function selectCandidates(strata, n) {
  const badCount = Math.ceil(n / 2);
  const cleanCount = n - badCount;
  return [
    ...(strata.bad || []).slice(0, badCount),
    ...(strata.clean || []).slice(0, cleanCount),
  ];
}

/** The judge's rows for one injection: the per-injection row (`note_id ''`) and the per-note rows. */
function readModelVerdict(db, receiptId) {
  const rows = db.prepare(`
    SELECT note_id, relevance, usage, needed, rank, score, job_kind
      FROM memory_judgments
     WHERE judge = 'model' AND receipt_id = ?
     ORDER BY note_id
  `).all(receiptId);
  return {
    injection: rows.find((row) => row.note_id === '') || null,
    notes: rows.filter((row) => row.note_id !== ''),
  };
}

// ── the read-only brain seam ────────────────────────────────────────────────────────────────────

/**
 * The READ-ONLY brain handle. Tests inject `deps.brain`; an explicit `--brain <path>` (or the same
 * discovery bin/memory-usage-report.js defaults to) is opened the way that report opens it —
 * `openReadonly` ({readonly:true, fileMustExist:true}). No read-write open exists anywhere in this
 * process (rule 3 of the header).
 */
function openReadBrain({ brainPath = null, injected = null } = {}) {
  if (injected && typeof injected.getDb === 'function') return { getDb: () => injected.getDb(), close: () => {} };
  const { openReadonly, resolvePaths } = require('./memory-usage-report');
  const resolved = resolvePaths({ brain: brainPath });
  if (!resolved.brain) throw new Error('no brain database found — pass --brain <path>');
  const db = openReadonly(resolved.brain);
  return { getDb: () => db, close: () => db.close() };
}

// ── the daemon write seam ───────────────────────────────────────────────────────────────────────

/**
 * The daemon poster: one POST per labelled injection to the loopback-only proof-bearing route. It
 * authenticates the way Memda's own subprocess clients do (lib/brain-rpc.js) — the service bearer
 * token plus its HMAC proof header — because bearer alone travels with CTM's proxy and cannot tell an
 * on-box caller from a proxied one. Tests inject `deps.write` and never reach the network.
 */
function createPoster({ baseUrl, token = '', fetchImpl = null } = {}) {
  const headers = { 'Content-Type': 'application/json' };
  if (token) {
    const { INTERNAL_CALLER_PROOF_HEADER, internalCallerProof } = require('@memda/shared/internal-caller-proof');
    headers.Authorization = `Bearer ${token}`;
    headers[INTERNAL_CALLER_PROOF_HEADER] = internalCallerProof(token);
  }
  const doFetch = fetchImpl || globalThis.fetch;
  return async (payload) => {
    const response = await doFetch(`${baseUrl}${DAEMON_ROUTE}`, {
      method: 'POST',
      headers,
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(DAEMON_TIMEOUT_MS),
    });
    if (!response.ok) throw new Error(`daemon refused the labels (HTTP ${response.status})`);
    const data = await response.json();
    return { written: Number(data && data.written) || 0 };
  };
}

/** The default write path: the process's own Memda daemon. */
function defaultPoster(deps = {}) {
  const { rpcBaseUrl } = require('../lib/brain-rpc');
  const { strFlag } = require('../lib/env-flags');
  return createPoster({
    baseUrl: deps.daemonUrl || rpcBaseUrl(),
    token: strFlag('MEMDA_API_TOKEN', ''),
    fetchImpl: deps.fetch || null,
  });
}

// ── interactive input ────────────────────────────────────────────────────────────────────────────

/**
 * A line source over an injected stream, so a test can script the owner's keystrokes. Returns one
 * line per `question()` (an unterminated final line counts), `null` at end of input.
 */
function createLineReader(input, output) {
  let buffer = '';
  const lines = [];
  const waiters = [];
  let ended = false;
  const settle = (line) => { if (waiters.length) waiters.shift()(line); else lines.push(line); };
  if (typeof input.setEncoding === 'function') input.setEncoding('utf8');
  input.on('data', (chunk) => {
    buffer += chunk;
    let index = buffer.indexOf('\n');
    while (index >= 0) {
      settle(buffer.slice(0, index).replace(/\r$/, ''));
      buffer = buffer.slice(index + 1);
      index = buffer.indexOf('\n');
    }
  });
  input.on('end', () => {
    if (buffer.length) { settle(buffer.replace(/\r$/, '')); buffer = ''; }
    ended = true;
    while (waiters.length) waiters.shift()(null);
  });
  input.on('error', () => {
    // expected: a read error on the owner's own terminal ends the review like EOF — nothing is
    // invented from a stream that stopped delivering lines
    ended = true;
    while (waiters.length) waiters.shift()(null);
  });
  return {
    async question(prompt) {
      if (prompt) output.write(prompt);
      if (lines.length) return lines.shift();
      if (ended) return null;
      return new Promise((resolve) => { waiters.push(resolve); });
    },
  };
}

/** Two single-letter keys on one line: a relevance key and a usage key, in either order. */
function parseLabelLine(text, noteId) {
  let relevance = null;
  let usage = null;
  for (const token of text.split(/[\s,]+/).filter(Boolean)) {
    if (token.length !== 1) continue;
    const key = token.toLowerCase();
    if (relevance === null && Object.prototype.hasOwnProperty.call(RELEVANCE_KEYS, key)) relevance = RELEVANCE_KEYS[key];
    else if (usage === null && Object.prototype.hasOwnProperty.call(USAGE_KEYS, key)) usage = USAGE_KEYS[key];
  }
  if (relevance === null) return { error: `note ${noteId}: give a relevance key (r/p/i/s)` };
  if (usage === null) return { error: `note ${noteId}: give a usage key (u/g/c/?)` };
  return { label: { id: noteId, relevance, usage } };
}

/**
 * Read the owner's labels for one injection. Returns `{ok:true, notes, needed}`, `{skip:true}` for an
 * empty answer, or `{quit:true}` for `q`. An invalid key re-prompts the same note (rule 1 of the
 * brief's input spec).
 */
async function readLabels(reader, output, notes) {
  const labelled = [];
  for (const note of notes) {
    const rank = note.rank === null || note.rank === undefined ? '' : ` rank=${note.rank}`;
    for (;;) {
      const line = await reader.question(
        `  note ${note.id}${rank} relevance [r/p/i/s] usage [u/g/c/?] (enter=skip, q=quit): `,
      );
      if (line === null) return { quit: true };
      const trimmed = line.trim();
      if (trimmed === '') return { skip: true };
      if (trimmed.toLowerCase() === 'q') return { quit: true };
      const parsed = parseLabelLine(trimmed, note.id);
      if (parsed.error) { output.write(`  ${parsed.error}\n`); continue; }
      labelled.push(parsed.label);
      break;
    }
  }
  for (;;) {
    const line = await reader.question('  did this prompt need remembered context? needed [y/n/?] (enter=skip, q=quit): ');
    if (line === null) return { quit: true };
    const trimmed = line.trim();
    if (trimmed === '') return { skip: true };
    const key = trimmed.toLowerCase();
    if (key === 'q') return { quit: true };
    if (Object.prototype.hasOwnProperty.call(NEEDED_KEYS, key)) {
      return { ok: true, notes: labelled, needed: NEEDED_KEYS[key] };
    }
    output.write(`  ${trimmed} is not a needed key (y/n/?)\n`);
  }
}

/** The turn's text, or `{error}` — the CTM client's own refusal shape, never a throw. */
async function readTurn(ctm, receiptId, clientOptions) {
  try {
    const turn = await ctm.getInjectionTurn({ receiptId }, clientOptions);
    if (!turn || typeof turn !== 'object' || turn.error) {
      return { error: (turn && turn.error) || 'ctm_api_unavailable' };
    }
    return turn;
  } catch (error) {
    // REPORT: a transport throw is the same value the client returns for a refusal — an unavailable
    // turn, said aloud and skipped, never a review that fails outright
    return { error: (error && error.message) || 'ctm_api_unavailable' };
  }
}

// ── shared pick + evidence (one copy for all three modes) ─────────────────────────────────────────

/** The stratified pick for these opts — the ONE call site for `candidateStrata` + `selectCandidates`. */
function pickReceipts(db, opts) {
  return selectCandidates(
    candidateStrata(db, { sinceMs: opts.since ? Date.parse(`${opts.since}T00:00:00Z`) : 0 }),
    opts.n,
  );
}

/** The two seams the pick needs: the judge (readNotes/buildCard) and the CTM turn client. */
function evidenceDeps(deps, opts) {
  return {
    judge: deps.judge || require('../memory/memory-judge'),
    // `--ctm <url>` rides the client's own env-driven base-url resolution (resolveApiBaseUrl), so the
    // CLI never re-implements endpoint discovery.
    ctm: deps.ctm || require('../memory/ctm-context-client'),
    clientOptions: opts.ctm ? { env: { ...process.env, CTM_API_BASE_URL: opts.ctm } } : {},
  };
}

/**
 * The evidence for one injection, or a `{skipped:{receipt_id, reason}}` (rule 4: an injection whose
 * turn or note bodies cannot be read is skipped and said aloud, never labelled on partial evidence).
 * The ONE copy of the model-row read, note read and turn read, shared by the interactive and export
 * paths so neither can drift from the other.
 */
async function gatherEvidence({ db, handle, judge, ctm, clientOptions, receiptId }) {
  const verdict = readModelVerdict(db, receiptId);
  const cameFrom = verdict.injection || verdict.notes[0];
  if (!cameFrom) return { skipped: { receipt_id: receiptId, reason: 'no model rows' } };
  const noteIds = verdict.notes.map((row) => String(row.note_id));

  const notes = judge.readNotes(handle, noteIds);
  if (!notes.ok) {
    return { skipped: { receipt_id: receiptId, reason: `note ${notes.missing} is not in the local brain` } };
  }
  const turn = await readTurn(ctm, receiptId, clientOptions);
  if (turn.error) return { skipped: { receipt_id: receiptId, reason: `turn unavailable (${turn.error})` } };

  const shown = verdict.notes.map((row, position) => ({
    id: String(row.note_id),
    rank: row.rank,
    score: row.score,
    text: notes.notes[position] ? notes.notes[position].text : '',
  }));
  return { ok: true, verdict, cameFrom, notes: shown, turn };
}

/** Open the read-only brain or report why not — the shared preamble of every mode (rule 3). */
function openOrReport(deps, opts, err) {
  try {
    return { handle: openReadBrain({ brainPath: opts.brain, injected: deps.brain || null }) };
  } catch (error) {
    err.write(`memory-judge-review: cannot open the brain (${(error && error.message) || error})\n`);
    return { handle: null };
  }
}

/** Post the owner labels one payload at a time, reporting the partial write on failure (rule 3). */
async function postLabels(payloads, write, output, err) {
  let written = 0;
  for (const payload of payloads) {
    try {
      const result = await write(payload);
      written += Number(result && result.written) || 0;
    } catch (error) {
      err.write(`memory-judge-review: writing ${payload.receipt_id} failed (${(error && error.message) || error}); `
        + `${written} row(s) were written before the failure\n`);
      return { code: EXIT.usage };
    }
  }
  output.write(`\nwrote ${written} owner row(s) across ${payloads.length} injection(s)\n`);
  return { code: EXIT.ok };
}

// ── run: interactive ─────────────────────────────────────────────────────────────────────────────

/**
 * The interactive session (needs a real terminal). The model's verdict is printed only AFTER the
 * owner has labelled that injection, as a "judge said:" comparison — showing the judge first would
 * anchor the owner and bias the κ the labels exist to measure.
 */
async function runInteractive(opts, deps, input, output, err) {
  const opened = openOrReport(deps, opts, err);
  if (!opened.handle) return EXIT.usage;
  const handle = opened.handle;
  const db = handle.getDb();

  let receipts;
  try {
    receipts = pickReceipts(db, opts);
  } catch (error) {
    // expected: a brain without memory_judgments (never judged here) has nothing to review
    err.write(`memory-judge-review: cannot read memory_judgments (${(error && error.message) || error})\n`);
    handle.close();
    return EXIT.usage;
  }
  if (!receipts.length) {
    output.write('no un-labelled model-judged injections to review\n');
    handle.close();
    return EXIT.ok;
  }

  const { judge, ctm, clientOptions } = evidenceDeps(deps, opts);
  const write = deps.write || defaultPoster(deps);
  const reader = createLineReader(input, output);
  const pending = [];
  let quit = false;

  output.write(`reviewing ${receipts.length} injection(s) — per note: relevance [r/p/i/s] usage [u/g/c/?], `
    + 'per injection: needed [y/n/?]; an empty line skips the injection, q quits\n');

  for (let index = 0; index < receipts.length && !quit; index += 1) {
    const receiptId = receipts[index];
    const evidence = await gatherEvidence({ db, handle, judge, ctm, clientOptions, receiptId });
    if (evidence.skipped) { output.write(`skipping ${receiptId}: ${evidence.skipped.reason}\n`); continue; }

    const jobKind = evidence.cameFrom.job_kind;
    output.write(`\n── injection ${index + 1}/${receipts.length}  receipt=${receiptId}  `
      + `job_kind=${jobKind === null || jobKind === undefined ? '(none)' : jobKind}\n`);
    output.write(`${judge.buildCard({
      prompt: evidence.turn.prompt_text, reply: evidence.turn.reply_text,
      nextPrompt: evidence.turn.next_prompt_text, notes: evidence.notes,
    })}\n`);

    const labels = await readLabels(reader, output, evidence.notes);
    if (labels.skip) { output.write(`  skipping ${receiptId} (empty answer)\n`); continue; }
    if (labels.quit) { quit = true; break; }

    // Only now, with the owner's own labels in hand, is the judge's verdict shown — the comparison,
    // never the anchor. A skipped or quit injection never prints it at all.
    output.write(`  judge said: needed=${(evidence.verdict.injection && evidence.verdict.injection.needed) || '(unknown)'}\n`);
    for (const note of evidence.notes) {
      const model = evidence.verdict.notes.find((row) => String(row.note_id) === note.id) || {};
      output.write(`  judge said: note ${note.id}: relevance=${model.relevance || '(none)'} usage=${model.usage || '(none)'}\n`);
    }

    // The client sends LABELS ONLY: the daemon copies every shared column from its own model rows.
    pending.push({
      receipt_id: receiptId,
      needed: labels.needed,
      notes: labels.notes.map((label) => ({ note_id: label.id, relevance: label.relevance, usage: label.usage })),
    });
  }

  const result = await postLabels(pending, write, output, err);
  handle.close();
  return result.code;
}

// ── run: export ──────────────────────────────────────────────────────────────────────────────────

/**
 * `--export`: the same pick and evidence as the interactive mode, printed as ONE JSON object on
 * stdout and nothing else — the cards an agent shows in chat. It writes nothing and, critically,
 * carries NO model verdict (relevance / usage / needed): the owner labels blind, so the labels are an
 * independent rater for Cohen's κ. An unreadable injection appears in `skipped`, never in `items`.
 */
async function runExport(opts, deps, output, err) {
  const opened = openOrReport(deps, opts, err);
  if (!opened.handle) return EXIT.usage;
  const handle = opened.handle;
  const db = handle.getDb();

  let receipts;
  try {
    receipts = pickReceipts(db, opts);
  } catch (error) {
    err.write(`memory-judge-review: cannot read memory_judgments (${(error && error.message) || error})\n`);
    handle.close();
    return EXIT.usage;
  }

  const { judge, ctm, clientOptions } = evidenceDeps(deps, opts);
  const items = [];
  const skipped = [];
  for (const receiptId of receipts) {
    const evidence = await gatherEvidence({ db, handle, judge, ctm, clientOptions, receiptId });
    if (evidence.skipped) { skipped.push(evidence.skipped); continue; }
    items.push({
      index: items.length + 1,
      receipt_id: receiptId,
      job_kind: evidence.cameFrom.job_kind === undefined ? null : evidence.cameFrom.job_kind,
      prompt: evidence.turn.prompt_text,
      reply: evidence.turn.reply_text,
      next_prompt: evidence.turn.next_prompt_text,
      notes: evidence.notes.map((note) => ({
        note_id: note.id, rank: note.rank, score: note.score, text: note.text,
      })),
    });
  }
  output.write(`${JSON.stringify({ items, skipped })}\n`);
  handle.close();
  return EXIT.ok;
}

// ── run: import ──────────────────────────────────────────────────────────────────────────────────

/**
 * Validate every owner label BEFORE posting anything, returning the FIRST bad entry as a one-line
 * message (or null when all are good). Checks, in order: the enums, a duplicate receipt, a receipt
 * with no model rows, a note_id that is not one of that receipt's model note rows, a receipt whose
 * model notes are not all labelled, and a receipt that already has an owner row.
 */
function validateLabels(labels, db) {
  const seen = new Set();
  for (const entry of labels) {
    if (!entry || typeof entry !== 'object') return 'an entry is not an object';
    const receiptId = entry.receipt_id;
    if (seen.has(receiptId)) return `receipt ${receiptId}: duplicate receipt`;
    seen.add(receiptId);

    const notes = Array.isArray(entry.notes) ? entry.notes : [];
    if (!NEEDED_VALUES.includes(entry.needed)) {
      return `receipt ${receiptId}: needed must be one of ${NEEDED_VALUES.join('/')} (got ${entry.needed})`;
    }
    for (const note of notes) {
      const noteId = note && note.note_id;
      if (!RELEVANCE_VALUES.includes(note && note.relevance)) {
        return `receipt ${receiptId}: note ${noteId}: relevance must be one of ${RELEVANCE_VALUES.join('/')} `
          + `(got ${note && note.relevance})`;
      }
      if (!USAGE_VALUES.includes(note && note.usage)) {
        return `receipt ${receiptId}: note ${noteId}: usage must be one of ${USAGE_VALUES.join('/')} (got ${note && note.usage})`;
      }
    }

    const verdict = readModelVerdict(db, receiptId);
    if (!verdict.injection && !verdict.notes.length) return `receipt ${receiptId}: unknown receipt (no model rows)`;
    const modelNoteIds = new Set(verdict.notes.map((row) => String(row.note_id)));
    for (const note of notes) {
      if (!modelNoteIds.has(String(note.note_id))) {
        return `receipt ${receiptId}: note ${note.note_id} is not one of its model note rows`;
      }
    }
    const labelledIds = new Set(notes.map((note) => String(note.note_id)));
    for (const id of modelNoteIds) {
      if (!labelledIds.has(id)) return `receipt ${receiptId}: note ${id} is not labelled`;
    }

    const owner = db.prepare("SELECT COUNT(*) AS n FROM memory_judgments WHERE judge = 'owner' AND receipt_id = ?").get(receiptId);
    if (Number(owner.n) > 0) return `receipt ${receiptId}: already has an owner row`;
  }
  return null;
}

/** Read a whole stream as UTF-8 text (the `--import -` stdin path). */
async function readStream(stream) {
  let data = '';
  if (stream && typeof stream.setEncoding === 'function') stream.setEncoding('utf8');
  for await (const chunk of stream) data += chunk;
  return data;
}

/**
 * `--import <path|->`: read the owner labels, validate all of them, then post each through the same
 * daemon seam the interactive path uses. A bad entry exits 2 with one line naming it and writes
 * nothing; a post failure keeps the partial-write message and exits 2.
 */
async function runImport(opts, deps, input, output, err) {
  let raw;
  try {
    raw = opts.import === '-' ? await readStream(input) : fs.readFileSync(opts.import, 'utf8');
  } catch (error) {
    err.write(`memory-judge-review: cannot read ${opts.import} (${(error && error.message) || error})\n`);
    return EXIT.usage;
  }

  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    err.write(`memory-judge-review: import is not valid JSON (${(error && error.message) || error})\n`);
    return EXIT.usage;
  }
  const labels = parsed && Array.isArray(parsed.labels) ? parsed.labels : null;
  if (!labels) {
    err.write('memory-judge-review: import needs a "labels" array\n');
    return EXIT.usage;
  }

  const opened = openOrReport(deps, opts, err);
  if (!opened.handle) return EXIT.usage;
  const handle = opened.handle;

  const problem = validateLabels(labels, handle.getDb());
  if (problem) {
    err.write(`memory-judge-review: ${problem}\n`);
    handle.close();
    return EXIT.usage;
  }

  const write = deps.write || defaultPoster(deps);
  const payloads = labels.map((entry) => ({
    receipt_id: entry.receipt_id,
    needed: entry.needed,
    notes: (Array.isArray(entry.notes) ? entry.notes : [])
      .map((note) => ({ note_id: note.note_id, relevance: note.relevance, usage: note.usage })),
  }));
  const result = await postLabels(payloads, write, output, err);
  handle.close();
  return result.code;
}

// ── run ──────────────────────────────────────────────────────────────────────────────────────────

/**
 * One review session.
 *
 * @param {string[]} [argv]        the CLI flags (defaults to process.argv.slice(2))
 * @param {object}   [deps]        `{ isTTY, input, output, err, brain, ctm, write, fetch, daemonUrl,
 *                                 judge, now }` — every seam a test needs; `isTTY`/`input`/`output`
 *                                 are the three the brief names, `write` stands in for the daemon POST.
 * @returns {Promise<number>} the exit code (0 ok, 2 usage/refusal)
 */
async function main(argv = process.argv.slice(2), deps = {}) {
  const output = deps.output || process.stdout;
  const input = deps.input || process.stdin;
  const err = deps.err || process.stderr;
  const isTTY = deps.isTTY === undefined ? Boolean(process.stdin.isTTY) : Boolean(deps.isTTY);

  // --help opens nothing and writes nothing, so it is allowed without a TTY (one exception).
  if (argv.some((arg) => arg === '--help' || arg === '-h')) {
    output.write(`${USAGE}\n`);
    return EXIT.ok;
  }

  // The interactive mode refuses BEFORE opening anything, so a piped invocation cannot write a
  // row. `--export`/`--import` are the explicit non-interactive modes and are allowed without a TTY.
  const mode = detectMode(argv);
  if (mode === null && !isTTY) {
    output.write(`${NOT_TTY_MESSAGE}\n`);
    return EXIT.usage;
  }

  let opts;
  try {
    opts = parseArgv(argv);
  } catch (error) {
    // expected: a malformed flag is a usage error, never a partial run
    err.write(`${error.message}\n${USAGE}\n`);
    return EXIT.usage;
  }

  if (opts.export && opts.import !== null) {
    err.write(`--export and --import are mutually exclusive\n${USAGE}\n`);
    return EXIT.usage;
  }
  if (opts.export) return runExport(opts, deps, output, err);
  if (opts.import !== null) return runImport(opts, deps, input, output, err);
  return runInteractive(opts, deps, input, output, err);
}

if (require.main === module) {
  main().then((code) => { process.exitCode = code; }, (error) => {
    // expected: an unexpected failure is a usage exit with a one-line message, never a stack trace
    process.stderr.write(`memory-judge-review: ${(error && error.message) || error}\n`);
    process.exitCode = EXIT.usage;
  });
}

module.exports = {
  EXIT,
  DEFAULT_N,
  BAD_RELEVANCE,
  RELEVANCE_KEYS,
  USAGE_KEYS,
  NEEDED_KEYS,
  RELEVANCE_VALUES,
  USAGE_VALUES,
  NEEDED_VALUES,
  NOT_TTY_MESSAGE,
  USAGE,
  DAEMON_ROUTE,
  parseArgv,
  detectMode,
  candidateStrata,
  selectCandidates,
  readModelVerdict,
  openReadBrain,
  createPoster,
  defaultPoster,
  parseLabelLine,
  createLineReader,
  gatherEvidence,
  validateLabels,
  runInteractive,
  runExport,
  runImport,
  main,
};
