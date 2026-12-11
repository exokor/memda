'use strict';

// Backfill HISTORICAL labels with the classifiers the tree already ships.
//
// Two steps, both pure over INJECTED handles (the caller owns opening/closing — the same contract as
// memory/accepted-finals.js, whose scan this reuses):
//
//   ai_assisted     every owner-written `message_sent` / `email_sent` row gets the authorship
//                   verdict stamped into its OWN metadata: `ai_assisted` (boolean), `ai_overlap`
//                   (2 decimals) and `relabel_version`. The overlap index is built once, over the
//                   whole history (`sinceMs: 0`), sampled exactly as the live index is.
//   accepted_finals re-runs the accepted-final scan over a longer lookback so the voice
//                   pack gains the exemplars the 72 h live window never saw.
//
// Why a separate module at all: the classifier runs at READ time, so every row written before the
// classifier existed is unlabelled forever. This is the one-shot catch-up, and it is deliberately
// the only place in the tree that rewrites a historical `metadata` column — so it is also the only
// place that has to be able to undo itself.
//
// Revert ("one CLI, both directions"): `--apply` appends one JSON line per row it TOUCHES to
// `logPath` before the write — `{id, old_metadata}` for an ai_assisted update, `{id, inserted:true}`
// for an accepted-final row. `--revert <log>` replays that file in REVERSE and restores each row's
// metadata byte-for-byte (`null` stays `null`) and deletes exactly the rows it recorded. Replay is
// idempotent: a second revert restores nothing (0 changes) and deletes nothing.
//
// The router half (classifyJob v2 / classifyFollowUp v2 over stored episodes) stores NO
// labels at all — the dataset CLI rebuilds episodes from transcripts with the current classifiers —
// so this CLI only PRINTS that command (`router_hint`), never the tool path.

const fs = require('node:fs');

const aiShingleIndex = require('../lib/ai-shingle-index');
const { classifyAuthorship, AI_ASSISTED_OVERLAP_THRESHOLD } = require('../brain/agent-memory-evidence');
const { scanAcceptedFinals } = require('./accepted-finals');
const writingPack = require('./writing-pack');
// The definitions the `edit_pair_floor` step reuses instead of restating -- the ONE origin the
// guard floors and the floor itself, both from the guard's own module -- plus the prose-word counter
// the sentence units use (lib/exemplar-text.js `exemplarQuality`).
const { exemplarQuality } = require('../lib/exemplar-text');
const { MIN_SENTENCE_WORDS, EDIT_FLOOR_ORIGIN } = require('./writing-pairs');

const DAY_MS = 24 * 60 * 60 * 1000;
const RELABEL_VERSION = 'job-kind/v1';
const DEFAULT_BATCH_SIZE = 500;
const DEFAULT_ACCEPTED_WINDOW_DAYS = 365;
const DEFAULT_STEPS = Object.freeze(['ai_assisted', 'accepted_finals']);
// The provenance cleanup is deliberately NOT a default step — it is a one-shot the
// operator asks for by name (`--steps exemplar_dedupe`), never something a routine backfill runs.
// Adds the same kind of one-shot: `edit_pair_floor` revokes the fragment edit pairs already in
// the store (the guard in memory/writing-pairs.js only stops NEW ones).
const OPTIONAL_STEPS = Object.freeze(['exemplar_dedupe', 'edit_pair_floor']);
const KNOWN_STEPS = Object.freeze([...DEFAULT_STEPS, ...OPTIONAL_STEPS]);
// The index over the whole history: the same 4M-shingle ceiling as the live index, but a much
// larger row budget (the live one is scoped to 30 days / 200k rows).
const AI_INDEX_MAX_ROWS = 400 * 1000;
const ACCEPTED_FINALS_LIMIT = 100 * 1000;
const ROUTER_HINT = 'rebuild the router dataset with its dataset CLI (--out <dir>)';

// `memories.memory_type` values whose rows carry the OWNER's own words. `classifyAuthorship`
// still has the final say — a memda-chat row is an instruction, never prose.
const OWNER_MESSAGE_TYPES = Object.freeze(['message_sent', 'email_sent']);

function emptyTransitions() {
  return {
    'unset→true': 0,
    'unset→false': 0,
    'true→false': 0,
    'false→true': 0,
    unchanged: 0,
  };
}

// Stored metadata is caller/legacy data. A value that parses to an object is merged with; NULL/empty
// means "no metadata yet"; anything else (a bare string, a JSON array, a number) is UNPARSEABLE and
// the row is skipped rather than silently replaced — losing a foreign metadata blob is not a
// relabelling.
function parseMetadataObject(raw) {
  if (raw === null || raw === undefined) return { ok: true, value: {} };
  if (typeof raw === 'object') return { ok: true, value: { ...raw } };
  const text = String(raw);
  if (!text.trim()) return { ok: true, value: {} };
  try {
    const parsed = JSON.parse(text);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return { ok: true, value: parsed };
    return { ok: false, value: null }; // a JSON scalar/array is not a metadata object
  } catch {
    return { ok: false, value: null }; // expected: a non-JSON blob is never overwritten
  }
}

// The write seam. `updateMetadata` (the brain's own `updateMemoryMetadata`, injected by the CLI) is
// preferred so an applied change replicates through the brain like any other memory edit; without it
// the fallback is a parameterized UPDATE of `metadata` ONLY. A NULL restore always takes the direct
// path: the brain helper JSON-encodes its argument, so it cannot write SQL NULL back byte-for-byte.
function metadataWriter(brainDb, updateMetadata) {
  let direct = null;
  const directStmt = () => {
    if (!direct) direct = brainDb.prepare('UPDATE memories SET metadata = ? WHERE id = ?');
    return direct;
  };
  const write = (id, text) => {
    if (text === null) return directStmt().run(null, id);
    if (typeof updateMetadata === 'function') return updateMetadata(id, text);
    return directStmt().run(text, id);
  };
  return { write, source: typeof updateMetadata === 'function' ? 'brain.updateMemoryMetadata' : 'parameterized-update' };
}

function openAppendLog(logPath) {
  return fs.openSync(logPath, 'a');
}

// --- step 1: ai_assisted ------------------------------------------------------------------------

function runAiAssistedStep({ brainDb, ctmDb, nowMs, apply, logFd, batchSize, updateMetadata }) {
  const transitions = emptyTransitions();
  const out = { scanned: 0, transitions, truncated: false, written: 0, skipped_unparseable: 0 };

  const index = ctmDb && typeof ctmDb.prepare === 'function'
    ? aiShingleIndex.buildAiShingleIndex({ db: ctmDb, sinceMs: 0, nowMs, maxRows: AI_INDEX_MAX_ROWS })
    : null;
  out.truncated = Boolean(index && index.truncated);

  const { write } = metadataWriter(brainDb, updateMetadata);
  const page = brainDb.prepare(
    `SELECT id, source, memory_type, direction, content, metadata
       FROM memories
      WHERE memory_type IN ('message_sent', 'email_sent')
        AND id > ?
      ORDER BY id
      LIMIT ?`,
  );

  let cursor = '';
  // Paged on `id` so a real brain's history never has to sit in memory all at once: one page is
  // exactly one transaction, and the `id > cursor` predicate keeps the scan stable under writes.
  for (;;) {
    const batch = page.all(cursor, batchSize);
    if (!batch.length) break;
    cursor = String(batch[batch.length - 1].id);
    const pending = [];
    for (const row of batch) {
      out.scanned += 1;
      const { author, ai_assisted } = classifyAuthorship(row, { aiShingleIndex: index });
      if (author !== 'owner') continue; // Only the owner's own words carry the flag
      const parsed = parseMetadataObject(row.metadata);
      if (!parsed.ok) {
        out.skipped_unparseable += 1;
        continue;
      }
      const oldMeta = parsed.value;
      const previous = typeof oldMeta.ai_assisted === 'boolean' ? oldMeta.ai_assisted : 'unset';
      const next = {
        ...oldMeta,
        ai_assisted,
        ai_overlap: Number(indexOverlap(index, row.content).toFixed(2)),
        relabel_version: RELABEL_VERSION,
      };
      const nextText = JSON.stringify(next);
      if (previous === ai_assisted && nextText === String(row.metadata ?? '')) {
        transitions.unchanged += 1; // already stamped with this exact verdict
        continue;
      }
      if (previous === 'unset') transitions[ai_assisted ? 'unset→true' : 'unset→false'] += 1;
      else if (previous !== ai_assisted) transitions[ai_assisted ? 'false→true' : 'true→false'] += 1;
      else transitions.unchanged += 1;
      pending.push({ id: row.id, oldMetadata: row.metadata === null || row.metadata === undefined ? null : String(row.metadata), nextText });
    }
    if (!pending.length) continue;
    if (!apply) continue;
    if (logFd !== null) {
      for (const item of pending) {
        fs.writeSync(logFd, `${JSON.stringify({ id: item.id, old_metadata: item.oldMetadata })}\n`);
      }
    }
    brainDb.transaction(() => {
      for (const item of pending) write(item.id, item.nextText);
    })();
    out.written += pending.length;
  }

  return out;
}

// `ai_overlap` is the same measure the live classifier computes (share of the text's sampled
// shingles present in the index); an unavailable index scores 0, never NaN.
function indexOverlap(index, content) {
  if (!index || typeof index.overlap !== 'function') return 0;
  const value = Number(index.overlap(content));
  return Number.isFinite(value) ? value : 0;
}

// --- step 2: accepted_finals --------------------------------------------------------------------

async function runAcceptedFinalsStep({
  brainDb, ctmDb, nowMs, apply, logFd, acceptedWindowDays, selfDmChannel = null,
}) {
  const scan = await scanAcceptedFinals({
    brainDb,
    ctmDb,
    nowMs,
    windowMs: acceptedWindowDays * DAY_MS,
    limit: ACCEPTED_FINALS_LIMIT,
    dryRun: !apply,
    // The owner's Slack self-DM is instruction, not voice, and the caller resolved it.
    selfDmChannel,
  });
  const recordedIds = Array.isArray(scan.recorded) ? scan.recorded.map((id) => String(id)) : [];
  // The scan also writes edit/correction writing pairs; they are inserts too, so they are logged
  // and `--revert` removes them like the exemplars (the backfill must be able to undo itself).
  const pairIds = Array.isArray(scan.pair_ids) ? scan.pair_ids.map((id) => String(id)) : [];
  if (apply && logFd !== null) {
    for (const id of recordedIds) fs.writeSync(logFd, `${JSON.stringify({ id, inserted: true })}\n`);
    for (const id of pairIds) fs.writeSync(logFd, `${JSON.stringify({ id, inserted: true, kind: 'writing_pair' })}\n`);
  }
  return {
    scanned: Number(scan.scanned) || 0,
    matched: Number(scan.matched) || 0,
    recorded: recordedIds.length,
    recorded_ids: recordedIds,
    skipped: Number(scan.skipped) || 0,
    // One exemplar per draft_ref. `draft_ref_taken` counts the candidates a better
    // (or equal) sibling already owned; `superseded` counts the stored rows this run replaced.
    draft_ref_taken: Number(scan.draft_ref_taken) || 0,
    superseded: Number(scan.superseded) || 0,
    edit_pairs: Number(scan.edit_pairs) || 0,
    correction_pairs: Number(scan.correction_pairs) || 0,
    pair_ids: pairIds,
  };
}

// --- step 3: exemplar_dedupe ------------------------------------------------------

// The backfill can store two exemplars from ONE assistant draft — the same edited draft reached
// two recipients, and the two copies are unrelated by text. Provenance is the only honest key, so per
// draft_ref the highest `edit_diff.overlap` survives and ties go to the EARLIEST timestamp. Nothing is
// deleted: the losers get `metadata.revoked_at`, through the SAME metadata writer and append log as the
// ai_assisted step, so `--revert <log>` restores them.
function collectExemplarDedupe(brainDb) {
  let rows = [];
  try {
    rows = brainDb.prepare(
      `SELECT id, metadata FROM memories
        WHERE source = ? AND memory_type = ?
        ORDER BY timestamp ASC, id ASC`,
    ).all(writingPack.VOICE_SOURCE, writingPack.EXEMPLAR_TYPE);
  } catch {
    return { groups: 0, revocations: [] }; // expected: a brain without the memories table (bootstrap)
  }
  const groups = new Map();
  for (const row of rows) {
    const parsed = parseMetadataObject(row.metadata);
    if (!parsed.ok) continue; // a metadata blob we cannot read is never rewritten
    const meta = parsed.value;
    if (meta.revoked_at) continue; // already revoked: not a live member of the group
    const draftRef = meta.draft_ref === null || meta.draft_ref === undefined || meta.draft_ref === ''
      ? null
      : String(meta.draft_ref);
    if (!draftRef) continue;
    const list = groups.get(draftRef) || [];
    list.push({ id: String(row.id), meta, oldMetadata: row.metadata === null || row.metadata === undefined ? null : String(row.metadata) });
    groups.set(draftRef, list);
  }
  const revocations = [];
  for (const list of groups.values()) {
    if (list.length < 2) continue;
    let winner = list[0]; // rows arrive in timestamp order, so a tie keeps the earliest
    for (const entry of list) {
      const best = Number(winner.meta.edit_diff && winner.meta.edit_diff.overlap);
      const next = Number(entry.meta.edit_diff && entry.meta.edit_diff.overlap);
      if ((Number.isFinite(next) ? next : -1) > (Number.isFinite(best) ? best : -1)) winner = entry;
    }
    for (const entry of list) {
      if (entry.id === winner.id) continue;
      revocations.push(entry);
    }
  }
  return { groups: groups.size, revocations };
}

function runExemplarDedupeStep({ brainDb, nowMs, apply, logFd, updateMetadata }) {
  const { groups, revocations } = collectExemplarDedupe(brainDb);
  if (!apply || !revocations.length) return { groups, revoke: revocations.length };
  if (logFd !== null) {
    for (const item of revocations) {
      fs.writeSync(logFd, `${JSON.stringify({ id: item.id, old_metadata: item.oldMetadata })}\n`);
    }
  }
  const { write } = metadataWriter(brainDb, updateMetadata);
  const revokedAt = new Date(nowMs).toISOString();
  brainDb.transaction(() => {
    for (const item of revocations) {
      write(item.id, JSON.stringify({ ...item.meta, revoked_at: revokedAt }));
    }
  })();
  return { groups, revoke: revocations.length };
}

// --- step 4: edit_pair_floor --------------------------------------------------------------

// A real edit pair is SENTENCE scale, but the store drifted — some
// stored `origin:'edit'` rows were sentence fragments rather than whole sentences — and because
// REAL_EDIT_ORIGINS are served FIRST (`writing-pair-order.js` `orderPairs`) every fragment crowds out
// a whole-sentence pair. This is the one-shot catch-up for rows written before the guard existed
// (`recordEditPair` now refuses `too_short`): the fragments get `metadata.revoked_at` through the
// SAME writer and append log as the other steps, so `--revert <log>` restores them, and NOTHING is
// deleted. The read path already ignores a revoked row — `selectPairs` filters on
// `json_extract(metadata, '$.revoked_at') IS NULL` (memory/writing-pairs.js:875, inside selectPairs).
//
// The floor is the guard's own: an `origin:'edit'` row whose stored `content` — that is the owner's
// `after` side — is under `MIN_SENTENCE_WORDS` prose words, counted with the sentence units' counter.
// A `correction` row is EXEMPT (`EDIT_FLOOR_ORIGIN`), for the reason recordEditPair documents: its
// content is a span the owner quoted, so a short one is their own wording. Synthetic rows are built
// INSIDE the 6-40 window and are left alone, and so is any row that is already revoked.
function collectEditPairFloor(brainDb) {
  let rows = [];
  try {
    rows = brainDb.prepare(
      `SELECT id, content, metadata FROM memories
        WHERE source = ? AND memory_type = ?
        ORDER BY timestamp ASC, id ASC`,
    ).all(writingPack.VOICE_SOURCE, writingPack.PAIR_TYPE);
  } catch {
    return { scanned: 0, revocations: [] }; // expected: a brain without the memories table (bootstrap)
  }
  const revocations = [];
  for (const row of rows) {
    const parsed = parseMetadataObject(row.metadata);
    if (!parsed.ok) continue; // a metadata blob we cannot read is never rewritten
    const meta = parsed.value;
    if (meta.revoked_at) continue; // already revoked: not a live row
    if (meta.origin !== EDIT_FLOOR_ORIGIN) continue; // correction spans and synthetic pairs are exempt
    if (exemplarQuality(String(row.content ?? '')).prose_words >= MIN_SENTENCE_WORDS) continue;
    revocations.push({
      id: String(row.id),
      meta,
      oldMetadata: row.metadata === null || row.metadata === undefined ? null : String(row.metadata),
    });
  }
  return { scanned: rows.length, revocations };
}

function runEditPairFloorStep({ brainDb, nowMs, apply, logFd, updateMetadata }) {
  const { scanned, revocations } = collectEditPairFloor(brainDb);
  if (!apply || !revocations.length) return { scanned, revoke: revocations.length };
  if (logFd !== null) {
    for (const item of revocations) {
      fs.writeSync(logFd, `${JSON.stringify({ id: item.id, old_metadata: item.oldMetadata })}\n`);
    }
  }
  const { write } = metadataWriter(brainDb, updateMetadata);
  const revokedAt = new Date(nowMs).toISOString();
  brainDb.transaction(() => {
    for (const item of revocations) {
      write(item.id, JSON.stringify({ ...item.meta, revoked_at: revokedAt }));
    }
  })();
  return { scanned, revoke: revocations.length };
}

// --- revert -------------------------------------------------------------------------------------

function readRevertLog(logPath) {
  const text = fs.readFileSync(logPath, 'utf8');
  const entries = [];
  let malformed = 0;
  for (const line of text.split('\n')) {
    if (!line.trim()) continue;
    try {
      const parsed = JSON.parse(line);
      if (parsed && typeof parsed === 'object' && parsed.id !== undefined) entries.push(parsed);
      else malformed += 1;
    } catch {
      malformed += 1; // expected: a torn final line (a killed apply) is reported, not fatal
    }
  }
  return { entries, malformed };
}

function runRevert({ brainDb, logPath, updateMetadata }) {
  const { entries, malformed } = readRevertLog(logPath);
  const { write } = metadataWriter(brainDb, updateMetadata);
  // Delete is scoped to exactly what the scan can insert, so a re-used id can never take
  // an unrelated memory row with it.
  const remove = brainDb.prepare(
    `DELETE FROM memories
      WHERE id = ? AND source = ? AND memory_type = ?
        AND json_extract(metadata, '$.origin') = 'accepted_final'`,
  );
  // The edit/correction writing pairs the scan inserts, scoped the same way.
  const removePair = brainDb.prepare(
    `DELETE FROM memories
      WHERE id = ? AND source = ? AND memory_type = 'writing_pair'
        AND json_extract(metadata, '$.origin') IN ('edit', 'correction')`,
  );
  const out = { entries: entries.length, malformed, restored: 0, deleted: 0 };
  for (let i = entries.length - 1; i >= 0; i -= 1) {
    const entry = entries[i];
    if (entry.inserted === true) {
      const result = entry.kind === 'writing_pair'
        ? removePair.run(String(entry.id), writingPack.VOICE_SOURCE)
        : remove.run(String(entry.id), writingPack.VOICE_SOURCE, writingPack.EXEMPLAR_TYPE);
      if (result && result.changes) out.deleted += 1;
      continue;
    }
    if (!Object.prototype.hasOwnProperty.call(entry, 'old_metadata')) continue;
    const value = entry.old_metadata === null || entry.old_metadata === undefined ? null : String(entry.old_metadata);
    const current = brainDb.prepare('SELECT metadata FROM memories WHERE id = ?').get(String(entry.id));
    if (!current) continue; // the row is gone: nothing to restore
    const currentValue = current.metadata === null || current.metadata === undefined ? null : String(current.metadata);
    if (currentValue === value) continue; // already restored -> idempotent
    write(String(entry.id), value);
    out.restored += 1;
  }
  return out;
}

/**
 * The backfill. Pure over the injected handles; the caller opens/closes both.
 *
 * @param {{brainDb?:object, ctmDb?:object, nowMs?:number, mode?:'dry-run'|'apply'|'revert',
 *   revertLog?:string, logPath?:string, batchSize?:number, steps?:string[],
 *   acceptedWindowDays?:number, updateMetadata?:Function, selfDmChannel?:string|null}} [options]
 */
async function runRelabelBackfill(options = {}) {
  const {
    brainDb = null,
    ctmDb = null,
    nowMs = Date.now(),
    mode = 'dry-run',
    revertLog = null,
    logPath = null,
    batchSize = DEFAULT_BATCH_SIZE,
    steps = DEFAULT_STEPS,
    acceptedWindowDays = DEFAULT_ACCEPTED_WINDOW_DAYS,
    updateMetadata = null,
    // The owner's Slack self-DM, resolved by the caller (this module never reads env).
    selfDmChannel = null,
  } = options;

  if (!brainDb || typeof brainDb.prepare !== 'function') {
    return { mode, steps: {}, logPath: null, router_hint: ROUTER_HINT, error: 'brain_unavailable' };
  }

  const requested = [...new Set((Array.isArray(steps) ? steps : DEFAULT_STEPS).map((step) => String(step).trim()))]
    .filter((step) => KNOWN_STEPS.includes(step));

  if (mode === 'revert') {
    const source = revertLog || logPath;
    if (!source) return { mode, steps: {}, logPath: null, router_hint: ROUTER_HINT, error: 'revert_log_required' };
    const reverted = runRevert({ brainDb, logPath: source, updateMetadata });
    return { mode, steps: {}, logPath: source, reverted, router_hint: ROUTER_HINT };
  }

  const apply = mode === 'apply';
  if (apply && !logPath) {
    return { mode, steps: {}, logPath: null, router_hint: ROUTER_HINT, error: 'log_required' };
  }
  const logFd = apply ? openAppendLog(logPath) : null;
  const summary = {};
  try {
    if (requested.includes('ai_assisted')) {
      summary.ai_assisted = runAiAssistedStep({
        brainDb, ctmDb, nowMs, apply, logFd, batchSize, updateMetadata,
      });
    }
    if (requested.includes('accepted_finals')) {
      summary.accepted_finals = await runAcceptedFinalsStep({
        brainDb, ctmDb, nowMs, apply, logFd, acceptedWindowDays, selfDmChannel,
      });
    }
    if (requested.includes('exemplar_dedupe')) {
      summary.exemplar_dedupe = runExemplarDedupeStep({
        brainDb, nowMs, apply, logFd, updateMetadata,
      });
    }
    if (requested.includes('edit_pair_floor')) {
      summary.edit_pair_floor = runEditPairFloorStep({
        brainDb, nowMs, apply, logFd, updateMetadata,
      });
    }
  } finally {
    if (logFd !== null) {
      try { fs.closeSync(logFd); } catch { /* expected: an already-closed descriptor on an error path */ }
    }
  }

  return { mode, steps: summary, logPath: apply ? logPath : null, router_hint: ROUTER_HINT };
}

module.exports = {
  runRelabelBackfill,
  parseMetadataObject,
  indexOverlap,
  collectExemplarDedupe,
  collectEditPairFloor,
  RELABEL_VERSION,
  OPTIONAL_STEPS,
  KNOWN_STEPS,
  ROUTER_HINT,
  DEFAULT_BATCH_SIZE,
  DEFAULT_ACCEPTED_WINDOW_DAYS,
  DEFAULT_STEPS,
  AI_INDEX_MAX_ROWS,
  ACCEPTED_FINALS_LIMIT,
  AI_ASSISTED_OVERLAP_THRESHOLD,
  OWNER_MESSAGE_TYPES,
};
