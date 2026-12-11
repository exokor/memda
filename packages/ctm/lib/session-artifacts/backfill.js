'use strict';

// The session-artifact BACKFILL. Sessions ingested before the ledger existed have no rows, but
// their transcripts are still on disk beside the database. This module re-parses each stored transcript
// through the SAME adapter path the live ingest uses (messagesToDurableItems with the artifact sink),
// then recomputes the session's rows FROM SCRATCH inside one transaction — so running it twice yields
// byte-identical rows, and --dry-run writes nothing.
//
// It never writes through the conversation store: the ledger is a separate table keyed by
// (session_id, artifact_key), and the only writer is lib/storage/session-artifacts-store.js.

const transcriptStore = require('../transcript-store');
const { messagesToDurableItems, humanTurnIdForMessage } = require('../conversation-provider-adapters');
const {
  recordArtifactRefs,
  recordToolRowRefs,
  deleteSessionArtifacts,
} = require('../storage/session-artifacts-store');

function transcriptFilesForSession(db, sessionId) {
  try {
    return db.prepare(
      'SELECT jsonl_path, provider FROM transcript_files WHERE ctm_session_id=? ORDER BY jsonl_path',
    ).all(String(sessionId || ''));
  } catch { /* expected: a database without transcript_files has no stored transcripts to re-parse */ return []; }
}

// A parse run numbers the rows it saw (kept AND dropped) from 1, so two files of one session both
// count from 1 and their refs would cross-attribute. Shift each file's ordinals past the previous
// file's highest, so a ref still lands on the nearest kept row AT OR BEFORE it in the session's file
// order. Mutates the fresh parse result in place and returns the file's highest ordinal.
function _shiftRowOrdinals(parsed, base) {
  let max = 0;
  const shift = (row) => {
    if (!row || !Number.isFinite(Number(row.rowOrdinal))) return;
    const shifted = Number(row.rowOrdinal) + base;
    row.rowOrdinal = shifted;
    if (shifted > max) max = shifted;
  };
  for (const message of Array.isArray(parsed.messages) ? parsed.messages : []) shift(message);
  for (const ref of Array.isArray(parsed.artifactRefs) ? parsed.artifactRefs : []) shift(ref);
  return max;
}

// The default reader: re-parse every stored transcript file for the session through the ingest parser.
// `collectArtifactRefs` makes the parser report the artifact references the tool rows it DROPS named
// (the same harvest the live ingest lane runs); `sink`, when given, receives them so the caller can
// attribute them to a turn through the ingest-side `recordToolRowRefs` rule.
function defaultReadMessages(db, sessionId, sink) {
  const messages = [];
  let ordinalBase = 0;
  for (const file of transcriptFilesForSession(db, sessionId)) {
    let parsed;
    try {
      parsed = transcriptStore.parseTranscriptTail({
        filePath: file.jsonl_path, provider: file.provider, db, collectArtifactRefs: true,
      });
    } catch (error) {
      // A transcript that has since been deleted (or moved) carries no reference we can recover; the
      // remaining files still contribute. Anything else is reported and rethrown.
      if (/ENOENT/.test(String(error && error.message))) continue;
      console.error(`[session-artifacts-backfill] parse failed for ${file.jsonl_path}: ${error && error.message}`);
      throw error;
    }
    if (!parsed) continue;
    ordinalBase = _shiftRowOrdinals(parsed, ordinalBase);
    if (Array.isArray(parsed.messages)) messages.push(...parsed.messages);
    if (sink && Array.isArray(parsed.artifactRefs)) sink.artifactRefs.push(...parsed.artifactRefs);
  }
  return messages;
}

// Both sources of refs in one walk: the adapter sink harvests from the rows the items list KEEPS
// (prompts, finals, and any tool row an injected reader hands over); the returned `items` carry the
// `rowOrdinal`/`turnId` the store's `recordToolRowRefs` needs to attribute a parse-level ref.
//
// `storedHumanTurns` is the same ownership seam the live slice lane feeds: when a chunk opens
// mid-turn, none of its messages mints a turn id, so the carried owner is handed in as the newest
// prompt at or before every position in the chunk. Absent it (the default) items open the 'setup'
// group, byte-identical to before.
function collectRefsByTurn(db, sessionId, messages, provider, { storedHumanTurns } = {}) {
  const artifactSink = { byTurn: new Map() };
  const items = messagesToDurableItems(messages, {
    provider: provider || 'claude',
    canonicalSessionId: sessionId,
    sessionId,
    artifactSink,
    ...(Array.isArray(storedHumanTurns) && storedHumanTurns.length ? { storedHumanTurns } : {}),
  });
  return { byTurn: artifactSink.byTurn, items };
}

/**
 * Recompute one session's artifact rows from its stored transcripts.
 * @param {object} db
 * @param {object} args
 * @param {string} args.sessionId
 * @param {boolean} [args.dryRun] when true, nothing is written
 * @param {Function} [args.readMessages] (db, sessionId) => messages; defaults to the transcript parser
 * @returns {{sessionId: string, files: number, turns: number, refs: number, written: number}}
 */
function backfillSessionArtifacts(db, { sessionId, dryRun = false, readMessages } = {}) {
  if (!db) throw new TypeError('db is required');
  const session = String(sessionId || '').trim();
  if (!session) throw new TypeError('sessionId is required');
  const read = typeof readMessages === 'function' ? readMessages : defaultReadMessages;
  // The default reader reports the refs the ingest parser dropped beside the messages; an injected
  // reader fills messages only, and its tool rows are harvested by the adapter sink below.
  const sink = { artifactRefs: [] };
  const messages = read(db, session, sink) || [];
  const fileRows = transcriptFilesForSession(db, session);
  const provider = fileRows.length ? fileRows[0].provider : 'claude';
  const { byTurn, items } = collectRefsByTurn(db, session, messages, provider);
  const parseRefs = Array.isArray(sink.artifactRefs) ? sink.artifactRefs : [];
  const turns = [...byTurn.entries()].filter(([, entry]) => entry.refs.length);
  const refs = turns.reduce((sum, [, entry]) => sum + entry.refs.length, 0) + parseRefs.length;
  const files = fileRows.length;
  if (dryRun) return { sessionId: session, files, turns: turns.length, refs, written: 0 };

  const run = db.transaction(() => {
    deleteSessionArtifacts(db, session);
    let written = 0;
    for (const [turnId, entry] of turns) {
      written += recordArtifactRefs(db, {
        sessionId: session,
        turnId,
        atMs: entry.atMs,
        refs: entry.refs,
        promptText: entry.prompt,
        finalText: entry.final,
      }).upserted;
    }
    // The refs the ingest parser harvested from the tool rows it dropped, attributed to a turn by the
    // same rule the live ingest lane uses.
    if (parseRefs.length) written += recordToolRowRefs(db, { sessionId: session, items, refs: parseRefs }).upserted;
    return written;
  });
  return { sessionId: session, files, turns: turns.length, refs, written: run() };
}

/** The `--all` sweep: every session that has a stored transcript. */
function sessionsWithTranscripts(db) {
  try {
    return db.prepare('SELECT DISTINCT ctm_session_id AS sessionId FROM transcript_files ORDER BY ctm_session_id')
      .all().map((row) => row.sessionId).filter(Boolean);
  } catch { /* expected: no transcript_files table means no sessions to sweep */ return []; }
}

/**
 * ONE RESUMABLE chunk of a session's transcripts, read from `cursor`.
 *
 * Same parser path as `defaultReadMessages` (so the refs and the row ordinals are identical), but it
 * stops after `byteCap` bytes and hands back the cursor the NEXT chunk continues from — the parser's own
 * `read.nextOffset` (an absolute file offset) plus `read.partialLine` (the bytes after the last newline,
 * re-fed as `fromPartialLine`). A long session is therefore read over several steps instead of being cut
 * off at its first byte cap: the documents these sessions name are routinely far from byte 0.
 *
 * Row ordinals stay unique and monotonic ACROSS chunks and files: `ordinalBase` is carried in the cursor
 * and every chunk's ordinals are shifted past it, so a ref can never land on a row from an earlier chunk
 * by collision (the same rule `_shiftRowOrdinals` already applies across files).
 *
 * Files are walked in the store's own order (`transcriptFilesForSession`: ORDER BY jsonl_path) and one
 * chunk may span a file boundary — a session of many small files does not need one step per file. A file
 * that has vanished contributes nothing and the cursor moves past it, so it is never retried forever.
 *
 * @param {object} db
 * @param {string} sessionId
 * @param {{fileIndex?: number, nextOffset?: number, partialLine?: string, ordinalBase?: number}} [cursor]
 * @param {{byteCap?: number}} [options] `Infinity` (the default) reads every remaining file whole
 * @returns {{messages: Array, artifactRefs: Array, provider: (string|null), files: number,
 *            filesRead: number, bytesRead: number, fileIndex: number, nextOffset: number,
 *            partialLine: string, ordinalBase: number, atEof: boolean}}
 */
function readSessionTranscriptChunk(db, sessionId, cursor = {}, { byteCap } = {}) {
  const cap = Number.isFinite(Number(byteCap)) && Number(byteCap) > 0 ? Math.floor(Number(byteCap)) : Infinity;
  const files = transcriptFilesForSession(db, sessionId);
  const state = {
    fileIndex: Math.max(0, Math.floor(Number(cursor.fileIndex) || 0)),
    nextOffset: Math.max(0, Number(cursor.nextOffset) || 0),
    partialLine: String(cursor.partialLine || ''),
    ordinalBase: Math.max(0, Number(cursor.ordinalBase) || 0),
  };
  const messages = [];
  const artifactRefs = [];
  let bytesRead = 0;
  let filesRead = 0;
  let provider = null;

  while (state.fileIndex < files.length && bytesRead < cap) {
    const file = files[state.fileIndex];
    if (provider == null) provider = file.provider || null;
    const startOffset = state.nextOffset;
    let parsed;
    try {
      parsed = transcriptStore.parseTranscriptTail({
        filePath: file.jsonl_path, provider: file.provider, db, collectArtifactRefs: true,
        fromOffset: startOffset, fromPartialLine: state.partialLine, maxBytes: cap - bytesRead,
      });
    } catch (error) {
      // Same rule as the unbounded reader: a transcript that has since been deleted contributes
      // nothing and the cursor moves on; anything else is reported and rethrown.
      if (!/ENOENT/.test(String(error && error.message))) {
        console.error(`[session-artifacts-backfill] parse failed for ${file.jsonl_path}: ${error && error.message}`);
        throw error;
      }
      state.fileIndex += 1; state.nextOffset = 0; state.partialLine = '';
      continue;
    }
    const read = (parsed && parsed.read) || {};
    state.nextOffset = Math.max(startOffset, Number(read.nextOffset) || startOffset);
    state.partialLine = String(read.partialLine || '');
    const readBytes = Math.max(0, Number(read.bytesRead) || 0);
    bytesRead += readBytes;
    filesRead += 1;
    if (parsed) {
      state.ordinalBase = _shiftRowOrdinals(parsed, state.ordinalBase);
      if (Array.isArray(parsed.messages)) messages.push(...parsed.messages);
      if (Array.isArray(parsed.artifactRefs)) artifactRefs.push(...parsed.artifactRefs);
    }
    const fileSize = Number((parsed && parsed.fileSize) || 0);
    if (state.nextOffset >= fileSize) {
      // End of this file: the cursor moves to the next one (the partial line of a file that is not
      // newline-terminated is not a parseable record, exactly as in a whole-file read).
      state.fileIndex += 1; state.nextOffset = 0; state.partialLine = '';
      continue;
    }
    if (readBytes === 0 && state.nextOffset <= startOffset) {
      // The reader made no progress inside a non-empty file (a stat/read mismatch, e.g. the file
      // shrank under us). Move on rather than spin on the same offset forever.
      state.fileIndex += 1; state.nextOffset = 0; state.partialLine = '';
    }
  }
  return {
    messages, artifactRefs, provider, files: files.length, filesRead, bytesRead,
    fileIndex: state.fileIndex, nextOffset: state.nextOffset, partialLine: state.partialLine,
    ordinalBase: state.ordinalBase, atEof: state.fileIndex >= files.length,
  };
}

/**
 * The carried turn owner. A chunk that opens mid-turn mints no turn id of its own, so the caller
 * hands the previous chunk's last human prompt back in: `storedHumanTurns` gives every kept row the turn
 * it belongs to, and `owners` gives a parse-level ref that precedes them all a real owner to attribute
 * to. Both are derived here from the chunk's own messages, so the caller only has to persist the result.
 *
 * @returns {{turnId: string, rowOrdinal: number, text: string, kind: string, provenance: string}|null}
 */
function turnOwnerCarry(sessionId, provider, messages, { rowOrdinalHint } = {}) {
  const list = Array.isArray(messages) ? messages : [];
  for (let index = list.length - 1; index >= 0; index -= 1) {
    const message = list[index];
    const turnId = humanTurnIdForMessage(provider || 'claude', sessionId, message);
    if (!turnId) continue;
    return {
      turnId,
      rowOrdinal: Number.isFinite(Number(message.rowOrdinal)) ? Number(message.rowOrdinal) : Math.max(0, Number(rowOrdinalHint) || 0),
      text: String(message.text == null ? '' : message.text).slice(0, 240),
      kind: 'user_prompt',
      provenance: 'human',
    };
  }
  return null;
}

/**
 * Apply an already-parsed chunk to the session's ledger in FILL mode.
 *
 * Unlike `backfillSessionArtifacts` (which deletes the session's rows and recomputes them), this never
 * deletes and never rewrites: a key the session already has — whether the live ingest lane wrote it, an
 * earlier chunk wrote it, or an earlier backfill pass did — is left exactly as it is, so repeated
 * application is a byte-level no-op and `touch_count` never grows past the number of distinct turns that
 * really named the artifact. That is what makes re-reading a chunk after a crash non-destructive.
 *
 * @param {object} args
 * @param {Array} [args.carryItems] owner rows from PREVIOUS chunks, so a ref that precedes every kept row
 *        of this chunk still attributes to the nearest kept row at or before it
 * @param {Array} [args.storedHumanTurns] `{turnId, positionKey}` list for the same cross-chunk ownership
 * @returns {{sessionId: string, turns: number, refs: number, written: number}} `written` counts rows
 *          actually INSERTED (a no-op re-apply returns 0)
 */
function fillSessionArtifacts(db, { sessionId, provider, messages, artifactRefs, carryItems, storedHumanTurns } = {}) {
  if (!db) throw new TypeError('db is required');
  const session = String(sessionId || '').trim();
  if (!session) throw new TypeError('sessionId is required');
  const list = Array.isArray(messages) ? messages : [];
  const parseRefs = Array.isArray(artifactRefs) ? artifactRefs : [];
  const { byTurn, items } = collectRefsByTurn(db, session, list, provider, { storedHumanTurns });
  const turns = [...byTurn.entries()].filter(([, entry]) => entry.refs.length);
  const refs = turns.reduce((sum, [, entry]) => sum + entry.refs.length, 0) + parseRefs.length;
  const owners = [...(Array.isArray(carryItems) ? carryItems : []), ...items];
  const run = db.transaction(() => {
    let written = 0;
    for (const [turnId, entry] of turns) {
      written += recordArtifactRefs(db, {
        sessionId: session,
        turnId,
        atMs: entry.atMs,
        refs: entry.refs,
        promptText: entry.prompt,
        finalText: entry.final,
        mode: 'fill',
      }).upserted;
    }
    if (parseRefs.length) {
      written += recordToolRowRefs(db, { sessionId: session, items: owners, refs: parseRefs, mode: 'fill' }).upserted;
    }
    return written;
  });
  return { sessionId: session, turns: turns.length, refs, written: run() };
}

module.exports = {
  backfillSessionArtifacts,
  fillSessionArtifacts,
  readSessionTranscriptChunk,
  turnOwnerCarry,
  sessionsWithTranscripts,
  defaultReadMessages,
  transcriptFilesForSession,
};
