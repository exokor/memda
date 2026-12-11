'use strict';

// LIVE ingest of ONE transcript file into usage.db (usage-ledger-rebuild design
// LIVE column). Synchronous by construction: this
// module is loaded only by workers/usage-ledger-worker.js, never by the main
// thread (bin/main-thread-lint.js scans lib/**), and every transcript byte is read
// through lib/transcript-source.js (tools/transcript-open-lint.js).
//
// One pass = one or more bounded slices. Each slice commits facts + checkpoint +
// rollup in a single store transaction, so the checkpoint only ever advances
// by a slice that is already durable; a mid-file failure leaves the last good offset
// and stamps status='error' before rethrowing.
//
// Resume identity is (source_path, head_sha256, read_offset) -- never st_dev:st_ino
// and never a whole-prefix hash.

const crypto = require('node:crypto');
const path = require('node:path');

const { statTranscriptSync, readTranscriptRangeSync } = require('../transcript-source');
const { scanLines } = require('./line-scanner');
const {
  claudeFileIdentity,
  createClaudeFileParser,
  parseClaudeAgentMeta,
  CLAUDE_MARKERS,
} = require('./claude-parse');
const { createCodexFileParser, CODEX_MARKERS } = require('./codex-parse');
const { createDshFileParser, dshFileSessionId, DSH_USAGE_DIR_NAME } = require('./dsh-parse');

// Bump when a parser's READING of a record changes: a checkpoint stamped with another
// version is discarded and the file is re-read from 0. Upserts are idempotent,
// so the re-read is harmless.
// v3: the response identity is `claude:<session>:<agent>:<message.id>` -- a requestId
// is evidence, not identity -- so every Claude transcript that carried no requestId (the
// historical glm-5-3 sessions) is re-read and its responses admitted.
// v5 (Codex prompt attribution): a Codex human event is admitted from BOTH source
// representations (`response_item/message` -- what a current rollout actually writes -- and
// the composer `event_msg/user_message`), its identity is the event digest
// (`codex-prompt:<digest>`) with the native turn id kept beside it, and a source turn's own
// calls bind to its most recent admitted human. Any file stored under the old reading is
// re-read from 0 through this same bounded path (facts are replaced source-scoped, purges
// keep their evidence); no manual repair SQL is involved.
// v6 (delegated-worker prompt attribution): both parsers also record DELEGATION EDGES --
// the accepted `memda_delegate_implementation` / `memda_resume_worker` calls a lead made, with
// the worker CTM session and generation each launched. An edge is a NEW FACT on lines that were
// already read, so the version bump is what makes the corpus produce them (the backfill is the
// replay, not a second pass).
// v7 (usage-attribution follow-ups): an auto-compaction SUMMARY row that REUSES the
// promptId of the prompt it continues no longer relabels that row's kind, and a `delegate` result
// with no `generation` key resolves to generation 1 instead of dropping its edge. Both are
// corrections to facts already stored, so the re-read this version forces is what repairs them.
// v8: the dsh provider exists. Its source --
// `<dataDir>/dsh-usage/<ctmSessionId>.jsonl` -- is a NEW file this reading discovers, so nothing
// already stored changes shape; the bump is what makes every stored dsh file (should one ever be
// written before the provider was known) get read through the parser below.
const PARSER_VERSION = 8;
// The head fingerprint is the first min(size, 4096) bytes.
const HEAD_BYTES = 4096;
const DEFAULT_SLICE_BYTES = 8 * 1024 * 1024;
// The scanner's `maxBytes` is a SOFT cap compared against bytes FETCHED (whole chunks),
// checked at a complete-line boundary; its own default chunk is 4 MiB. Passing a chunk
// equal to the budget would therefore stop after the first line of every pass (the fetch
// already crossed the cap), which is the growing-file livelock in miniature. One MiB
// chunks keep a pass bounded AND make it consume approximately its whole budget.
const CHUNK_BYTES = 1024 * 1024;
const CODEX_ROLLOUT_RE = /^rollout-.*\.jsonl$/;

function sha256Hex(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

/**
 * Which provider owns `sourcePath`: 'codex' for a rollout file, 'dsh' for a DeepSeek Harness usage
 * file (`<dataDir>/dsh-usage/<ctmSessionId>.jsonl`), 'claude' for a Claude Code transcript, null for
 * anything else.
 *
 * The dsh test is the PARENT DIRECTORY NAME, and it is evaluated BEFORE the Claude identity: a dsh
 * file is `<session-id>.jsonl`, which `claudeFileIdentity` would otherwise accept as a Claude root
 * transcript (its rule is any `<name>.jsonl`). Only the directory separates the two providers.
 *
 * @param {string} sourcePath
 * @returns {'claude'|'codex'|'dsh'|null}
 */
function fileProvider(sourcePath) {
  const p = String(sourcePath || '');
  if (!p) return null;
  if (CODEX_ROLLOUT_RE.test(path.basename(p))) return 'codex';
  if (/\.jsonl$/i.test(path.basename(p)) && path.basename(path.dirname(p)) === DSH_USAGE_DIR_NAME) return 'dsh';
  if (claudeFileIdentity(p)) return 'claude';
  return null;
}

/**
 * @param {{store: object, sliceBytes?: number, pricer?: ({price: (call: object) => object})|null}} options
 *   `pricer` is handed to the store as a `price` callback, so a call
 *   is priced from the MERGED stored fact (max output, merged counts, the model the row
 *   actually kept) instead of from whichever snapshot arrived last. It is optional so the
 *   parser/store path stays usable without pricing rows.
 */
function createUsageIngestor({ store, sliceBytes = DEFAULT_SLICE_BYTES, pricer = null } = {}) {
  const SLICE = Math.max(1, Math.floor(Number(sliceBytes) || DEFAULT_SLICE_BYTES));

  // One pricing authority, applied by the store to the row it just wrote. There is no tariff
  // formula here and no second pricing pass: the callback is the pricer's own `price`.
  const price = pricer && typeof pricer.price === 'function' ? (call) => pricer.price(call) : null;

  // The `.meta.json` sidecar beside a subagent transcript carries the parent tool_use
  // id, the agent type and its description. It is read only for a Claude
  // subagent file on a from-0 pass; a missing or partial sidecar is normal and simply
  // leaves the agent row without a parent link.
  function readMetaAgent(sourcePath, identity) {
    const metaPath = `${sourcePath.replace(/\.jsonl$/i, '')}.meta.json`;
    const st = statTranscriptSync(metaPath);
    if (st.state === 'missing') return null;
    if (st.size > 64 * 1024) throw new Error('usage sidecar exceeds 64 KiB');
    let meta = null;
    try {
      const raw = readTranscriptRangeSync(metaPath, 0, st.size);
      meta = JSON.parse(raw.toString('utf8'));
    } catch (err) {
      if (err instanceof SyntaxError || err.code === 'ENOENT' || err.code === 'ENOTDIR') return null;
      throw err; // REPORT: unexpected sidecar IO failure
    }
    return parseClaudeAgentMeta(meta, { sessionId: identity.sessionId, agentId: identity.agentId });
  }

  /**
   * Ingest one transcript file, resuming from its checkpoint when the head still
   * matches and the file has not shrunk.
   *
   * @param {string} sourcePath
   * @param {{maxBytes?: number}} [options] `maxBytes` caps this pass (Infinity: to EOF).
   * @returns {{sourcePath: string, provider: string|null, status: string, calls: number,
   *            bytes: number, done: boolean, sessions: string[]}}
   */
  function ingestFile(sourcePath, { maxBytes = Infinity } = {}) {
    const provider = fileProvider(sourcePath);
    const st = statTranscriptSync(sourcePath);
    if (st.state === 'missing') {
      // Facts are never deleted because a transcript disappeared.
      return { sourcePath, provider, status: 'missing', calls: 0, bytes: 0, done: true, sessions: [] };
    }
    if (!provider) {
      return { sourcePath, provider: null, status: 'skipped', calls: 0, bytes: 0, done: true, sessions: [] };
    }

    const head = sha256Hex(readTranscriptRangeSync(sourcePath, 0, Math.min(st.size, HEAD_BYTES)));

    // Resume only when the identity still matches AND the file did not shrink.
    const row = store.getFile(sourcePath);
    let offset = 0;
    let state = null;
    if (row && row.parser_version === PARSER_VERSION && row.head_sha256 === head
        && st.size >= row.read_offset) {
      const resumed = Number(row.read_offset) || 0;
      let parsed = null;
      try {
        parsed = JSON.parse(row.state_json || 'null');
      } catch (err) {
        parsed = null; // expected: a checkpoint written by an older or partial pass; re-read from 0
      }
      offset = resumed;
      state = parsed;
    }

    const identity = provider === 'claude' ? claudeFileIdentity(sourcePath) : null;
    // A dsh file's session id IS its file name (the frozen contract of lib/acp/dsh-usage-log.js), so
    // it is known before a single byte is read -- unlike Codex, whose thread ids appear in the file.
    const dshSessionId = provider === 'dsh' ? dshFileSessionId(sourcePath) : null;
    // Every dsh line is a call, so there is no marker to prefilter on (null = deliver every complete
    // line; a line that is not JSON is counted by the read loop, never guessed at).
    const markers = provider === 'claude' ? CLAUDE_MARKERS : (provider === 'codex' ? CODEX_MARKERS : null);
    const metaAgent = provider === 'claude' && identity.agentId && offset === 0
      ? readMetaAgent(sourcePath, identity)
      : null;

    const parser = provider === 'claude'
      ? createClaudeFileParser({ sessionId: identity.sessionId, agentId: identity.agentId, state })
      : (provider === 'dsh'
        ? createDshFileParser({ sessionId: dshSessionId, state })
        : createCodexFileParser({ state, sourcePath }));

    // The file identity of a batch. For Codex the root session id and the thread id only
    // appear once session_meta / token_usage_record has been read, so it is recomputed
    // from the (mutating) parser state after every slice; the store's fill-forward
    // upsert keeps a sparse early pass from erasing a fuller later one.
    function batchFile(parserState) {
      if (provider === 'claude') {
        return {
          source_path: sourcePath,
          provider,
          session_id: identity.sessionId,
          agent_id: identity.agentId,
        };
      }
      if (provider === 'dsh') {
        // A dsh file is ONE session (its name): the id never arrives from a line, so it is the same
        // on every pass and `agent_id` '' names that session's main agent.
        return {
          source_path: sourcePath,
          provider,
          session_id: dshSessionId,
          agent_id: '',
        };
      }
      const s = parserState || {};
      return {
        source_path: sourcePath,
        provider,
        session_id: s.session_id || s.thread_id || null,
        agent_id: s.thread_id || '',
      };
    }

    const mtimeMs = Math.round(st.mtimeMs);
    const baseCheckpoint = {
      head_sha256: head,
      read_offset: offset,
      size_seen: st.size,
      mtime_ms: mtimeMs,
      parser_version: PARSER_VERSION,
      state_json: state === null ? null : JSON.stringify(state),
      skipped_lines_delta: 0,
      status: 'pending',
      error: null,
    };

    const sessions = new Set();
    let calls = 0;
    let bytes = 0;
    let lastGood = baseCheckpoint;
    let firstBatch = true;
    let done = false;
    let remaining = maxBytes;
    // When a file RESETS to offset 0 (its checkpoint was discarded by a
    // parser_version or head change) the store must reconcile the facts this file wrote
    // under the old reading. For a CODEX file that stays today's eager delete. For
    // a CLAUDE file it is a SNAPSHOT instead: the vendor rewrites a compacted
    // transcript, so the new reading sees fewer rows than the reading that wrote those
    // facts, and deleting them would destroy usage nothing can re-create. The flag rides
    // the first slice only: a brand-new file (no row) never resets, and the re-read's later
    // slices append to the facts the first slice just re-created.
    const resetOnFirstBatch = !!row && offset === 0;

    while (remaining > 0) {
      const budget = Math.min(SLICE, remaining);
      const fromOffset = offset;
      let parseFailures = 0;
      let out = null;
      let res = null;
      let checkpoint = null;

      try {
        res = scanLines(sourcePath, {
          from: offset,
          maxBytes: budget,
          chunkBytes: Math.min(CHUNK_BYTES, budget),
          markers,
        }, (lineBuf, lineStartOffset, lineEndOffset) => {
          let record = null;
          try {
            record = JSON.parse(lineBuf.toString('utf8'));
          } catch (err) {
            parseFailures += 1;
            return; // expected: torn or non-JSON line, counted in skipped_lines
          }
          parser.line(record, lineStartOffset, lineEndOffset);
        });
        out = parser.drain();
        checkpoint = {
          ...baseCheckpoint,
          read_offset: res.endOffset,
          state_json: JSON.stringify(out.state),
          skipped_lines_delta: res.linesSkippedOversize + parseFailures,
          status: res.endOffset >= st.size ? 'current' : 'pending',
        };
        const agents = firstBatch && metaAgent ? [metaAgent, ...(out.agents || [])] : (out.agents || []);
        const upserted = store.upsertBatch({
          file: batchFile(out.state),
          calls: out.calls,
          prompts: out.prompts,
          aliases: out.aliases,
          spawns: out.spawns,
          delegations: out.delegations,
          attempts: out.attempts || [],
          agents,
          reported: out.reported,
          checkpoint,
          reset: firstBatch && resetOnFirstBatch,
          // The ids this slice OBSERVED and whether this slice reached EOF. The
          // store uses them only for a Claude file: a prior fact whose vendor id was seen
          // but which the new reading no longer emits is swept at EOF, while one whose row
          // the vendor deleted is kept. Both are ignored for Codex.
          observed: out.observed || null,
          final: checkpoint.status === 'current',
          price,
        });
        calls += upserted.callsWritten;
        for (const sessionId of upserted.sessions || []) sessions.add(sessionId);
      } catch (err) {
        // Mid-file failure (not a JSON.parse of one line, which is counted above): the
        // checkpoint stays at the LAST GOOD offset and is stamped as an error, then the
        // throw is handed to the caller so it can be counted. The offset does not move.
        try {
          store.upsertBatch({
            file: batchFile(out ? out.state : state),
            checkpoint: {
              ...lastGood,
              status: 'error',
              error: String((err && err.message) || err).slice(0, 500),
              skipped_lines_delta: 0,
            },
          });
        } catch (writeErr) {
          /* expected: the database is unavailable; the original failure is the one to report */
        }
        throw err;
      }

      bytes += res.bytesRead;
      lastGood = checkpoint;
      firstBatch = false;
      offset = res.endOffset;
      remaining -= res.bytesRead;

      // Stop conditions: EOF, an empty read, an unterminated tail only (the
      // scanner could not complete a line, so the offset did not advance), or the pass
      // budget is spent.
      if (offset >= st.size) { done = true; break; }
      if (res.bytesRead === 0) { done = true; break; }
      if (offset <= fromOffset) { done = true; break; }
    }

    return {
      sourcePath,
      provider,
      status: lastDoneStatus(lastGood, st, offset),
      calls,
      bytes,
      done,
      sessions: [...sessions],
    };
  }

  function refreshMetadata(sourcePath) {
    const identity = claudeFileIdentity(sourcePath);
    if (!identity || !identity.agentId) return { changed: false };
    const agent = readMetaAgent(sourcePath, identity);
    return agent ? store.refreshAgentMetadata(sourcePath, agent) : { changed: false };
  }
  return { ingestFile, refreshMetadata };
}

// The status of the pass: 'current' once every byte of the file has been consumed.
function lastDoneStatus(checkpoint, st, offset) {
  return offset >= st.size ? 'current' : checkpoint.status;
}

module.exports = { PARSER_VERSION, fileProvider, createUsageIngestor };
