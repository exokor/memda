'use strict';

/*
 *
 * The pin (`session_lead_model`) is written by the native `PostModelSwitch` hook and by a
 * committed CTM lead-model transition. Every Claude lead that chose its model through the
 * picker before the launch-model-pin feature went live — or before the pin table existed (v54) — has NO row, and nothing
 * will ever write one: a same-model re-pick is a no-op and fires no hook. Those sessions
 * wake on the managed policy (`opusplan` → Sonnet) instead of the model their user chose.
 *
 * The CLI did record every choice, no-ops included: each `/model` action writes a
 * `<local-command-stdout>Set model to …` / `Kept model as …` row into the transcript.
 * This module rebuilds the missing projection ONCE, at the one moment the pin is used (restore),
 * and only when there is no row to protect:
 *
 *   - INSERT-IF-ABSENT only (`ON CONFLICT DO NOTHING`), `process_generation = 0`,
 *     `source = 'native-command'`, `evidence_id = 'transcript:<uuid>'`. It is the WEAKEST writer in
 *     the tree: the hook writer and the CTM-switch writer both win, so a stale echo can never
 *     overwrite a newer choice (the projection/rebuild rule).
 *   - The LATEST structural echo decides (`findLastClaudeModelEcho`). If it does not map to a
 *     Claude alias the user moved to something else and NO older echo is consulted.
 *   - Matching is STRUCTURAL, never a substring search: the recorded shape, a root
 *     record (the `claudeRootRecord` rule of lib/coding-session-model-adapters.js), and a content
 *     string that STARTS with `<local-command-stdout>`.
 *   - The walk is bounded, cancellable and async (`readTranscriptRange`, 256 KiB blocks, 16 MiB of
 *     logical bytes from EOF, ≤ 1 MiB per line); `JSON.parse` runs only on lines that contain the
 *     echo's opening bytes.
 *   - It NEVER blocks a launch and NEVER throws: every failure is one bounded diagnostic
 *     (`lead-model-pin-backfill`) with a closed-set `outcome`.
 *
 * The collaborators are INJECTED (`readPin`, `insertPinIfAbsent`, `diagnostic`) so the production
 * write goes through the DB-owner worker and the launch path stays testable with the deps absent.
 * This module writes no SQL, names no store API and replays nothing: the existing sync replay in
 * `lib/session-create/provider-process.js` reads the row this module inserted.
 */

// The pure spelling validator. `launch-model-override` requires nothing from this tree, so the
// import introduces no cycle (same seam as lib/launch-model-pin-capture.js).
const { isValidOverrideModel } = require('./launch-model-override');

// 256 MiB of logical bytes from EOF, read in 256 KiB blocks; a line longer than 1 MiB is
// skipped unparsed. The budget is deliberately near a whole file: echo→EOF distances and transcript
// sizes can reach well into the tens of MiB, so a smaller first draft left cohort sessions with a
// real choice unread.
const BACKFILL_SCAN_BUDGET_BYTES = 256 * 1024 * 1024;
const BACKFILL_BLOCK_BYTES = 256 * 1024;
const BACKFILL_LINE_CAP_BYTES = 1024 * 1024;

// The one diagnostic this step records, and the two bounds its detail carries.
const LEAD_MODEL_PIN_BACKFILL_EVENT = 'lead-model-pin-backfill';
const BACKFILL_DISPLAY_MAX = 60;
const BACKFILL_MESSAGE_MAX = 200;

// Both structural echo shapes are wrapped in the CLI's local-command stdout markers.
const ECHO_OPEN = '<local-command-stdout>';
const ECHO_CLOSE = '</local-command-stdout>';
// Strip ANSI before reading the name (the CLI bolds the model name; the record keeps `\e[1m…\e[22m`).
const ECHO_ANSI_RE = /\x1b\[[0-9;]*m/g;
// The two confirmations the CLI prints for a `/model` action.
const ECHO_COMMAND_PREFIXES = Object.freeze(['Set model to ', 'Kept model as ']);
// The trailers that follow the display name when it is NOT backticked.
const ECHO_NAME_END_MARKERS = Object.freeze([' and saved', ' for this session']);
// Row 2: the managed plan-mode policy names itself instead of a model.
const ECHO_PLAN_NAME = 'opus in plan mode, else sonnet';
// Row 3: the picker's own aliases, optionally with a `[1m]` context marker and the concrete id
// the CLI appends in parentheses (`opus (claude-opus-4-6)`, `opus[1m] (claude-opus-4-6[1m])`).
const ECHO_ALIAS_RE = /^(opus|sonnet|haiku|fable|opusplan)(\[1m\])?( \(claude-[^)]*\))?$/i;
// Row 4: a display name (`Fable 5`, `Opus 5.5`, `Opus 4.8 (1M context)`) folds to its family
// alias, keeping the `[1m]` context marker. A typed full id collapses to the same alias the picker
// would have requested.
const ECHO_FAMILY_RE = /^(opus|sonnet|haiku|fable) [0-9][0-9.]*( \(1m context\))?$/i;

const NEWLINE_BYTE = 0x0a;
const EMPTY_BUFFER = Buffer.alloc(0);
const ECHO_OPEN_BYTES = Buffer.from(ECHO_OPEN, 'utf8');

function boundDisplay(value) {
  return typeof value === 'string' ? value.slice(0, BACKFILL_DISPLAY_MAX) : undefined;
}

// The caller reads our `outcome` as a closed set; every early return names one of these.
function outcomeDetail(outcome, extra) {
  return extra ? { outcome, ...extra } : { outcome };
}

function _abortError() {
  const error = new Error('The operation was aborted');
  error.name = 'AbortError';
  error.code = 'ABORT_ERR';
  return error;
}

// Mirrors lib/transcript-source.js's own missing-transcript error, so a caller that already handles
// its ENOENT keeps working (the transcript can vanish between the resume preflight and this read).
function _missingError(transcriptPath) {
  const error = new Error(`ENOENT: transcript not found: ${transcriptPath}`);
  error.code = 'ENOENT';
  return error;
}

// The two record shapes that carry a `/model` confirmation, as the CONTENT STRING only. A
// `type:'user'` record whose `message.content` is an ARRAY (a tool result, an image block) is not a
// confirmation, and a `type:'assistant'` record is never one — a later message that QUOTES the echo
// must not decode.
function echoContentString(record) {
  if (!record || typeof record !== 'object' || Array.isArray(record)) return null;
  if (record.type === 'user') {
    const message = record.message;
    const content = message && typeof message === 'object' && !Array.isArray(message) ? message.content : null;
    return typeof content === 'string' ? content : null;
  }
  if (record.type === 'system' && record.subtype === 'local_command') {
    return typeof record.content === 'string' ? record.content : null;
  }
  return null;
}

// The root-record rule of lib/coding-session-model-adapters.js (`claudeRootRecord`): the echo must
// describe THIS session's main thread, not a subagent's. A sidechain/child record is skipped rather
// than ending the scan's root check early.
function isEchoRootRecord(record, providerSessionId) {
  if (record.isSidechain === true || record.sidechain === true) return false;
  if (record.agent_id != null || record.parentSessionId != null) return false;
  const sessionId = record.sessionId ?? record.session_id;
  return sessionId == null || sessionId === providerSessionId;
}

/**
 * The record shape + root check + name extraction, pure and total.
 * @param {object} record one parsed JSONL record
 * @param {string} providerSessionId the resume id this scan is for
 * @returns {string|null} the CLI's DISPLAY NAME (e.g. `Opus 5.5 (default)`), or null when the
 *   record is not a structural `/model` confirmation of this session.
 */
function claudeModelEchoName(record, providerSessionId) {
  const raw = echoContentString(record);
  // The content must START with the opening marker; a quoting message merely contains it.
  if (typeof raw !== 'string' || !raw.startsWith(ECHO_OPEN)) return null;
  if (!isEchoRootRecord(record, providerSessionId)) return null;
  let text = raw.slice(ECHO_OPEN.length);
  if (text.endsWith(ECHO_CLOSE)) text = text.slice(0, -ECHO_CLOSE.length);
  text = text.replace(ECHO_ANSI_RE, '');
  // The CLI appends a second, `\e[2m`-dimmed line ("Managed settings pins …"); only the first line
  // carries the confirmation.
  const firstLine = text.split('\n', 1)[0];
  const prefix = ECHO_COMMAND_PREFIXES.find((candidate) => firstLine.startsWith(candidate));
  if (!prefix) return null;
  const rest = firstLine.slice(prefix.length);
  const backticked = /^`([^`]*)`/.exec(rest);
  let name;
  if (backticked) {
    name = backticked[1];
  } else {
    let cut = rest.length;
    for (const marker of ECHO_NAME_END_MARKERS) {
      const index = rest.indexOf(marker);
      if (index >= 0 && index < cut) cut = index;
    }
    name = rest.slice(0, cut);
  }
  const trimmed = name.trim();
  return trimmed || null;
}

/**
 * The pure, TOTAL display-name → pin map. Case-insensitive; the result always passes
 * `isValidOverrideModel`, so an unrecognized (or newly reworded) confirmation maps to null and the
 * caller records `unmapped` rather than pinning something the CLI would refuse to replay.
 * @param {unknown} name
 * @returns {'default'|'opusplan'|'opus'|'opus[1m]'|'sonnet'|'haiku'|'fable'|null}
 */
function mapClaudeModelEchoName(name) {
  if (typeof name !== 'string') return null;
  const value = name.trim();
  if (!value) return null;
  const lower = value.toLowerCase();
  let pin = null;
  if (lower.endsWith('(default)')) {
    // `(default)` is the account/runtime default the CLI resolves — a VALUE, exactly like the pin
    // the hook writer stores for a null request. It wins over the family suffix, so
    // `Opus 4.8 (1M context) (default)` pins `default` and not `opus[1m]`.
    pin = 'default';
  } else if (lower === ECHO_PLAN_NAME) {
    pin = 'opusplan';
  } else {
    const alias = ECHO_ALIAS_RE.exec(value);
    if (alias) {
      pin = (alias[1] + (alias[2] || '')).toLowerCase();
    } else {
      const family = ECHO_FAMILY_RE.exec(value);
      if (family) pin = family[1].toLowerCase() + (family[2] ? '[1m]' : '');
    }
  }
  return pin && isValidOverrideModel(pin) ? pin : null;
}

/**
 * Walk the transcript BACKWARDS for the latest structural `/model` confirmation.
 *
 * Reads `transcriptPath` through the injected `source` (lib/transcript-source by default) in
 * BACKFILL_BLOCK_BYTES blocks, newest first, up to `budgetBytes` of logical bytes from EOF and never
 * below `fromBytes` (a line boundary a previous no-echo scan already proved echo-free). A plain
 * source is read through ONE `openTranscriptReader` handle; a source without it keeps the
 * per-block `readTranscriptRange` call.
 *
 * @param {{ transcriptPath: string, providerSessionId: string, signal?: AbortSignal|null,
 *   source?: object, budgetBytes?: number, fromBytes?: number }} input
 * @returns {Promise<{ outcome: 'found'|'unmapped'|'no-echo'|'budget', model?: string,
 *   display?: string, at?: string, evidenceId?: string, scannedBytes: number, sizeBytes: number,
 *   dev: number|null, ino: number|null, scannedToBytes: number }>} `scannedToBytes` is the LINE
 *   BOUNDARY at the top of the region this scan covered — the value a no-echo caller records.
 * @throws only what `source` throws: ENOENT for a missing transcript, an archive code, AbortError.
 */
async function findLastClaudeModelEcho({ transcriptPath, providerSessionId, signal = null,
  source = require('./transcript-source'), budgetBytes = BACKFILL_SCAN_BUDGET_BYTES, fromBytes = 0 } = {}) {
  const target = typeof transcriptPath === 'string' ? transcriptPath : '';
  const resolved = await source.resolveTranscriptSource(target, {});
  if (!resolved || resolved.state === 'missing') throw _missingError(target);
  const size = Number.isSafeInteger(resolved.size) && resolved.size > 0 ? resolved.size : 0;
  const budget = Number.isSafeInteger(budgetBytes) && budgetBytes > 0 ? budgetBytes : BACKFILL_SCAN_BUDGET_BYTES;
  // The identity of the file this scan read, so the caller can record it with the offset. Only a
  // plain file has a dev/ino fence (`resolveTranscriptSource` stat'ed exactly this path); an archived
  // or trashed source reports null and its caller records nothing.
  const plain = resolved.state === 'plain';
  const dev = plain ? resolved.dev : null;
  const ino = plain ? resolved.ino : null;
  const scanFrom = Number.isSafeInteger(fromBytes) && fromBytes > 0 ? Math.min(fromBytes, size) : 0;
  let position = size;
  let scannedBytes = 0;
  // The bytes of a line whose start is OLDER than the region read so far. They are prepended to the
  // next (older) block so a record straddling a block boundary is still parsed as one line.
  let carry = EMPTY_BUFFER;
  // ... unless that line already exceeded BACKFILL_LINE_CAP_BYTES: then only the fact that we are
  // inside it matters, and its bytes are dropped unparsed.
  let carryOverlong = false;
  // The offset just after the file's LAST `\n`, found while walking from EOF. A recorded offset
  // must be a line boundary so a later tail scan opens on a line start; a file that ends mid-line
  // (no trailing `\n`) records where that line began and re-reads it once the CLI completes it.
  let lastLineStart = null;
  let reader = null;
  try {
    // One handle for a plain file. A source that does not offer the reader (an injected
    // test double) keeps the per-block call, so nothing about this walk depends on the new API.
    reader = typeof source.openTranscriptReader === 'function'
      ? await source.openTranscriptReader(target, { source: resolved, signal })
      : null;
    while (position > scanFrom && scannedBytes < budget) {
      // The abort is checked BEFORE every block, so a cancelled launch reads nothing more.
      if (signal && signal.aborted) throw _abortError();
      const blockBytes = Math.min(BACKFILL_BLOCK_BYTES, budget - scannedBytes, position - scanFrom);
      const blockStart = Math.max(scanFrom, position - blockBytes);
      const block = reader
        ? await reader.read(blockStart, position)
        : await source.readTranscriptRange(target, blockStart, position, { source: resolved, signal });
      if (lastLineStart === null) {
        const newline = block.lastIndexOf(NEWLINE_BYTE);
        if (newline >= 0) lastLineStart = blockStart + newline + 1;
      }
      position = blockStart;
      scannedBytes += blockBytes;
      const combined = carry.length ? Buffer.concat([block, carry]) : block;
      const wasOverlong = carryOverlong;
      let region = combined;
      if (wasOverlong) {
        // We are inside a line that already exceeded the cap: keep only the complete lines before it,
        // so its bytes are never parsed. No newline at all means we are still inside it.
        const lastNewline = region.lastIndexOf(NEWLINE_BYTE);
        region = lastNewline < 0 ? EMPTY_BUFFER : region.subarray(0, lastNewline + 1);
      }
      let completeStart = 0;
      if (position > scanFrom) {
        // The region's first line starts before this block, so it is not complete yet.
        const firstNewline = region.indexOf(NEWLINE_BYTE);
        if (firstNewline < 0) {
          carry = region;
          // Either this fragment is itself over the cap, or we truncated our way through an overlong
          // line and have not reached its start yet.
          carryOverlong = wasOverlong || carry.length > BACKFILL_LINE_CAP_BYTES;
          completeStart = region.length;
        } else {
          carry = region.subarray(0, firstNewline);
          carryOverlong = carry.length > BACKFILL_LINE_CAP_BYTES;
          completeStart = firstNewline + 1;
        }
      } else {
        // Bottom of the scanned region. `scanFrom` is a recorded line boundary — or the file
        // start — so the region opens on a line start: no older block is left to complete a leading
        // fragment, and every line in the region is complete. (The fragment the previous, newer block
        // carried is the tail of the region's LAST line, already assembled into `region` above.)
        carry = EMPTY_BUFFER;
        carryOverlong = false;
      }
      // One native sweep per region decides whether any line in it can carry an echo, so a
      // no-echo region — the overwhelmingly common case on resume — costs ONE pass over its bytes and
      // no per-line work at all. (The per-line search below is still bounded to its line, which this
      // does not replace: it only proves there is nothing for it to find.)
      if (region.indexOf(ECHO_OPEN_BYTES) < 0) continue;
      const bounds = [];
      for (let cursor = completeStart; cursor < region.length;) {
        const newline = region.indexOf(NEWLINE_BYTE, cursor);
        const lineEnd = newline < 0 ? region.length : newline;
        bounds.push([cursor, lineEnd]);
        if (newline < 0) break;
        cursor = newline + 1;
      }
      // Newest first, and every earlier region is strictly older than this one — so the first echo
      // this loop reaches is the LATEST one in the file.
      for (let index = bounds.length - 1; index >= 0; index -= 1) {
        const [lineStart, lineEnd] = bounds[index];
        // A line longer than the cap is skipped UNPARSED. A line that was assembled out of an
        // older block is wholly inside this region, so its length here is its true length: the cap is
        // exact and never depends on where the 256 KiB block boundaries fall. (The `carryOverlong`
        // latch above is only a memory bound — it stops a pathological line from being accumulated —
        // and it latches at the cap, so it must not be the last word on which lines are parsed.)
        if (lineEnd - lineStart > BACKFILL_LINE_CAP_BYTES) continue;
        // The marker search is bounded to THIS line — never past its end — so the walk is
        // O(bytes), not O(lines × bytes). The hit is relative to `lineStart`, and a hit past `lineEnd`
        // is impossible. (Node 25 has no `buf.indexOf(value, start, end)`.)
        const marker = region.subarray(lineStart, lineEnd).indexOf(ECHO_OPEN_BYTES);
        if (marker < 0) continue;
        const line = region.toString('utf8', lineStart, lineEnd);
        let record;
        try { record = JSON.parse(line); }
        catch (error) { /* expected: a truncated or non-JSON line carries no record */ continue; }
        const display = claudeModelEchoName(record, providerSessionId);
        if (!display) continue;
        const bounded = boundDisplay(display);
        const model = mapClaudeModelEchoName(display);
        // An unmapped LATEST echo ends the scan. No older echo is consulted — the user's last
        // choice was something that is not a Claude alias (a routed wire id, a reworded CLI line).
        if (!model) return { outcome: 'unmapped', display: bounded, scannedBytes, sizeBytes: size, dev, ino,
          scannedToBytes: lastLineStart === null ? 0 : lastLineStart };
        const absoluteLineStart = blockStart + lineStart;
        const uuid = typeof record.uuid === 'string' && record.uuid ? record.uuid : null;
        const found = {
          outcome: 'found',
          model,
          display: bounded,
          evidenceId: uuid ? `transcript:${uuid}` : `transcript:@${absoluteLineStart}`,
          scannedBytes,
          sizeBytes: size,
          dev,
          ino,
          scannedToBytes: lastLineStart === null ? 0 : lastLineStart,
        };
        if (typeof record.timestamp === 'string' && record.timestamp) found.at = record.timestamp;
        return found;
      }
    }
  } finally {
    if (reader && typeof reader.close === 'function') await reader.close();
  }
  // The budget ran out with logical bytes still unread; the session keeps today's behaviour.
  const tail = { scannedBytes, sizeBytes: size, dev, ino, scannedToBytes: lastLineStart === null ? 0 : lastLineStart };
  return position > scanFrom ? { outcome: 'budget', ...tail } : { outcome: 'no-echo', ...tail };
}

/**
 * The identity the recorded scan offset is fenced by. Resolved BEFORE the scan, because it
 * decides how far back the scan may stop. Only a PLAIN file has a dev/ino fence — the resolver stat'ed
 * exactly this path; an archived or trashed source, or one that vanished, reports null (record nothing).
 * @returns {Promise<{ size: number, dev: number, ino: number }|null>}
 */
async function _scanIdentity(source, transcriptPath) {
  const resolved = await source.resolveTranscriptSource(transcriptPath, {});
  if (!resolved || resolved.state !== 'plain') return null;
  return { size: Number(resolved.size) || 0, dev: resolved.dev, ino: resolved.ino };
}

/**
 * Rebuild a missing pin for one restoring native Claude lead. NEVER throws.
 *
 * @param {{ ctmSessionId: string, transcriptPath: string, providerSessionId: string,
 *   signal?: AbortSignal|null, readPin?: (id: string) => (object|null),
 *   insertPinIfAbsent?: (input: { ctmSessionId: string, model: string, evidenceId: string }) => Promise<number>,
 *   diagnostic?: (event: string, details: object) => void, source?: object, budgetBytes?: number,
 *   readScan?: (id: string) => ({ scannedToBytes: number, dev: number, ino: number }|null),
 *   recordScan?: (input: { ctmSessionId: string, scannedToBytes: number, dev: number, ino: number }) => Promise<void> }} input
 * @returns {Promise<{ outcome: 'exists'|'pinned'|'no-transcript'|'no-echo'|'unmapped'|'budget'|'error', model?: string }>}
 */
async function backfillLeadModelPin({ ctmSessionId, transcriptPath, providerSessionId, signal = null,
  readPin = () => null, insertPinIfAbsent = async () => 0, diagnostic = () => {}, source, budgetBytes,
  readScan = () => null, recordScan = async () => {} } = {}) {
  const report = typeof diagnostic === 'function' ? diagnostic : () => {};
  try {
    // A row of ANY value is the user's newer, stronger evidence — skip with no I/O at all.
    if (readPin(ctmSessionId)) return { outcome: 'exists' };
    if (!transcriptPath) {
      report(LEAD_MODEL_PIN_BACKFILL_EVENT, outcomeDetail('no-transcript'));
      return { outcome: 'no-transcript' };
    }
    // A previous no-echo scan recorded how far it reached, fenced by the file's dev/ino. The
    // identity is read BEFORE the scan (it decides `fromBytes`); a missing record, a replaced file or
    // a file that shrank all fall back to a full scan from EOF, exactly as today.
    const scan = typeof readScan === 'function' ? readScan(ctmSessionId) : null;
    const identity = scan ? await _scanIdentity(source || require('./transcript-source'), transcriptPath) : null;
    const scannedToBytes = scan ? Number(scan.scannedToBytes) : NaN;
    const fromBytes = identity && scan.dev === identity.dev && scan.ino === identity.ino
      && Number.isSafeInteger(scannedToBytes) && scannedToBytes >= 0 && scannedToBytes <= identity.size
      ? scannedToBytes : 0;
    const found = await findLastClaudeModelEcho({ transcriptPath, providerSessionId, signal, source, budgetBytes, fromBytes });
    const details = outcomeDetail(found.outcome, { fromBytes });
    if (found.model !== undefined) details.model = found.model;
    if (found.display !== undefined) details.display = found.display;
    if (found.at !== undefined) details.at = found.at;
    if (typeof found.scannedBytes === 'number') details.scannedBytes = found.scannedBytes;
    if (found.outcome === 'found') {
      // The weakest writer. `0` means a concurrent hook (or another launch) won the race —
      // that is `exists`, not a failure.
      const changes = await insertPinIfAbsent({ ctmSessionId, model: found.model, evidenceId: found.evidenceId });
      const outcome = Number(changes) > 0 ? 'pinned' : 'exists';
      details.outcome = outcome;
      report(LEAD_MODEL_PIN_BACKFILL_EVENT, details);
      return { outcome, model: found.model };
    }
    // Only a no-echo scan of a KNOWN plain file records its offset; `found`/`unmapped`/
    // `budget` record nothing (the region they covered is not proven echo-free).
    if (found.outcome === 'no-echo' && Number.isFinite(found.dev) && Number.isFinite(found.ino)
        && Number.isFinite(found.scannedToBytes) && found.scannedToBytes > 0) {
      await recordScan({ ctmSessionId, scannedToBytes: found.scannedToBytes, dev: found.dev, ino: found.ino });
    }
    report(LEAD_MODEL_PIN_BACKFILL_EVENT, details);
    return { outcome: found.outcome };
  } catch (error) {
    /* REPORT: an unreadable transcript, an exhausted archive, an abort or a refused write is an
     * outcome, never a launch failure — the argv stays native and the next wake retries. */
    report(LEAD_MODEL_PIN_BACKFILL_EVENT, outcomeDetail('error', {
      message: String((error && error.message) || error).slice(0, BACKFILL_MESSAGE_MAX),
    }));
    return { outcome: 'error' };
  }
}

module.exports = {
  backfillLeadModelPin,
  findLastClaudeModelEcho,
  claudeModelEchoName,
  mapClaudeModelEchoName,
  BACKFILL_SCAN_BUDGET_BYTES,
  BACKFILL_BLOCK_BYTES,
  BACKFILL_LINE_CAP_BYTES,
  LEAD_MODEL_PIN_BACKFILL_EVENT,
};
