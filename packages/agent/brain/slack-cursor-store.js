'use strict';

// Slack cursor store — the only writer of
// `slack_cursors` (migration 94).
//
// ONE row per (team_id, channel_id, lane). The row is the crash-safe page-walk
// record for the Slack inbound builtin (slack/inbound/cursors.js is its client):
//
//   watermark_ts        exclusive lower bound — everything at or below it has
//                       already been committed for this lane
//   in_progress_cursor  the cursor Slack handed back for the NEXT page while a
//                       walk is open (mentions stores a page NUMBER here — see
//                       slack/inbound/lanes.js)
//   window_latest_ts    the frozen upper bound of the open walk
//
// The state machine is two transitions and one rule:
//
//   begin(team, channel, lane, {windowLatestTs, initialWatermarkTs})
//     - no row        -> insert with watermark_ts = initialWatermarkTs and the
//                        window frozen at windowLatestTs;
//     - row, no walk  -> freeze a NEW window at windowLatestTs (watermark kept);
//     - row, walk open-> return the row UNCHANGED: a caller resuming after a
//                        crash must not be able to move the frozen window, or a
//                        message that arrived mid-walk would be skipped.
//   "a walk is open" == window_latest_ts IS NOT NULL, because commit clears BOTH
//   window_latest_ts and in_progress_cursor in the same statement.
//
//   savePage(team, channel, lane, {inProgressCursor})
//     - persists the next page cursor. Called AFTER the page's messages have been
//       written idempotently, so a crash between savePage and commit re-reads at
//       most one page's worth of already-deduped messages.
//
//   commit(team, channel, lane, {readDownTo, gap})
//     - watermark_ts = window_latest_ts, then both window columns cleared: this
//       is the ONLY place the watermark advances ("watermark_ts advances
//       only after the whole page is committed").
//     - When the chain ENDED above
//       the walk's own floor because the search index handed back no further page,
//       the messages between the stored watermark and the oldest message this walk
//       READ were never read — so the walk must not claim them. Passing
//       `readDownTo` (the oldest ts read) records exactly that unread range in
//       `gaps_json` while STILL advancing the watermark to the window top.
//       Everything above the oldest read message WAS read, so it is claimed
//       normally; everything below it stays claimable from the gap.
//
//   gaps_json — a JSON array of `{from_ts, to_ts, cursor}` entries,
//   newest-first, each `[from_ts, to_ts]` an exclusive-lower/inclusive-upper ts
//   pair this lane has NOT read. A NULL column is a PRE-UPGRADE row (it predates
//   the column), which is what the one-time repair in slack/inbound/run.js keys
//   on: the repair derives the never-read range from the two memory corpora and
//   writes the array, so it can never run twice. `cursor` is the search cursor of
//   the 7-DAY SLICE currently being walked inside that gap (slack/inbound/lanes.js
//   owns the slice policy), so a budget stop mid-slice resumes exactly there
//   instead of re-reading the slice.
//
// The sent lane writes memories exactly like the
// history lane, so it walks under lane `'history'` too and tells the two rows apart
// by CHANNEL — `'from:self'` is a search scope (slack/inbound/lanes.js
// SENT_CURSOR_CHANNEL), never a real Slack channel id. The `lane` CHECK constraint
// (mentions/dms/history) is unchanged, and `getNewestSlackSentTs` below is the one
// read that lane adds.
//
// Raw `FROM slack_cursors` SQL stays in this storage layer, exactly like
// brain/connection-store.js and brain/inbox-store.js. The module requires
// nothing but its own deps, so mounting it in brain.js at module scope cannot
// close a cycle.
//
// Factory name matters: tests/brain-module-deps-closure.test.js only recognises
// factory deps when the factory matches /function create\w+Module({...})/.

const LANES = Object.freeze(['mentions', 'dms', 'history']);

function invalid(message, code = 'invalid_slack_cursor') {
  const error = new Error(message);
  error.code = code;
  return error;
}

function assertLane(lane) {
  if (!LANES.includes(lane)) {
    throw invalid(`lane must be one of ${LANES.join(', ')} (got ${JSON.stringify(lane)})`, 'invalid_slack_cursor_lane');
  }
}

// A ts crossing the owner IPC boundary must be a NUMBER, never a function (a
// function in the arguments throws DataCloneError in child_process's
// structured-clone serializer) — same rule brain/connection-store.js's epochMs
// documents.
function epochMs(value, label = 'now') {
  const raw = typeof value === 'function' ? value() : value;
  const ms = Math.trunc(Number(raw == null ? Date.now() : raw));
  if (!Number.isFinite(ms)) throw invalid(`${label} must be a finite epoch-ms number`);
  return ms;
}

function nullableTs(value, label) {
  if (value == null || value === '') return null;
  const text = String(value);
  if (text === 'null') return null;
  if (!/^\d+(\.\d+)?$/.test(text)) {
    throw invalid(`${label} must be a Slack ts string (got ${JSON.stringify(text)})`);
  }
  return text;
}

/**
 * The row, with this lane's gap record attached.
 *
 * Gaps live in the record's own column, `slack_cursors.gaps_json` (migration 112,
 * brain/task-routing-schema.js): it is keyed by (team, channel, lane) exactly like
 * the row, so the record's lifetime IS the row's lifetime — a row deleted (or
 * replaced by an older backup) starts from "no record", never from a stale list.
 * `gaps_json` is the raw value, `gaps` the parsed newest-first list, and a NULL
 * column is the "this row predates the column / has never been gap-checked" signal
 * the one-time repair in slack/inbound/lanes.js keys on.
 */
function rowToCursor(row) {
  if (!row) return null;
  const gapsRaw = row.gaps_json == null ? null : String(row.gaps_json);
  return {
    team_id: row.team_id,
    channel_id: row.channel_id,
    lane: row.lane,
    watermark_ts: row.watermark_ts,
    in_progress_cursor: row.in_progress_cursor == null ? null : row.in_progress_cursor,
    window_latest_ts: row.window_latest_ts == null ? null : row.window_latest_ts,
    updated_at_ms: row.updated_at_ms,
    gaps_json: gapsRaw,
    gaps: parseGaps(gapsRaw),
  };
}

/** One gap entry, normalized: `{from_ts, to_ts, cursor}` (both ts strings). */
function normalizeGapEntry(entry) {
  if (!entry || typeof entry !== 'object') return null;
  const from = nullableTs(entry.from_ts, 'gap.from_ts');
  const to = nullableTs(entry.to_ts, 'gap.to_ts');
  if (from == null || to == null) return null;
  if (!(Number(to) > Number(from))) return null; // an empty/inverted range is not a gap
  return { from_ts: from, to_ts: to, cursor: entry.cursor == null || entry.cursor === '' ? null : String(entry.cursor) };
}

/**
 * Parse `gaps_json`. A NULL/blank/legacy value degrades to `[]` (a walk must
 * never fail over its own bookkeeping), and the result is newest-first: the caller
 * walks the NEWEST gap first, because that is the most likely to hold recent words.
 */
function parseGaps(value) {
  if (value == null || value === '') return [];
  let parsed = value;
  if (typeof value === 'string') {
    try { parsed = JSON.parse(value); } catch { return []; } // expected: a legacy/hand-edited value degrades to "no gaps"
  }
  if (!Array.isArray(parsed)) return [];
  return parsed
    .map(normalizeGapEntry)
    .filter(Boolean)
    .sort((a, b) => Number(b.to_ts) - Number(a.to_ts) || Number(b.from_ts) - Number(a.from_ts));
}

/** The `gaps_json` text for a gap list (the writer side of parseGaps). */
function serializeGaps(gaps) {
  const entries = (Array.isArray(gaps) ? gaps : [])
    .map(normalizeGapEntry)
    .filter(Boolean)
    .sort((a, b) => Number(b.to_ts) - Number(a.to_ts) || Number(b.from_ts) - Number(a.from_ts));
  return JSON.stringify(entries);
}

function createSlackCursorStoreModule({ getDb }) {
  const select = () => getDb().prepare(
    'SELECT * FROM slack_cursors WHERE team_id = ? AND channel_id = ? AND lane = ?'
  );
  const updateGaps = () => getDb().prepare(
    'UPDATE slack_cursors SET gaps_json = ? WHERE team_id = ? AND channel_id = ? AND lane = ?'
  );

  /** Persist a lane's gap list on its own row (always writes, even for `[]`: see rowToCursor). */
  function writeGapsRaw(team, channel, lane, gaps) {
    updateGaps().run(serializeGaps(gaps), team, channel, lane);
  }

  /** The row (with its gap record), or null when this (team, channel, lane) has never been walked. */
  function readRow(team, channel, lane) {
    return rowToCursor(select().get(team, channel, lane));
  }

  function getSlackCursor(teamId, channelId, lane) {
    assertLane(lane);
    return readRow(String(teamId), String(channelId), lane);
  }

  /**
   * The newest timestamp this brain holds
   * for one of the OWNER's own Slack messages — `source='slack'` +
   * `memory_type='message_sent'` is the pair the retired slack-sync writer used.
   * The sent lane's first walk is anchored here (never further back than its
   * 120-day floor) so a backfill does not re-read what is already stored.
   *
   * One aggregate row (`MAX`) back; `memories.timestamp` is a fixed-width ISO-8601
   * UTC string for this source, so the string maximum is the chronologically newest
   * row. Returns the ISO string, or null when the brain holds no such row.
   */
  function getNewestSlackSentTs() {
    const row = getDb()
      .prepare("SELECT MAX(timestamp) AS ts FROM memories WHERE source = 'slack' AND memory_type = 'message_sent'")
      .get();
    return row && row.ts != null ? String(row.ts) : null;
  }

  /**
   * One-time repair, the "read side": the newest owner-sent Slack memory
   * the SENT lane did not write — i.e. `metadata.lane != 'sent'`, which covers both
   * the retired slack-sync writer's rows and any owner row that never carried a lane
   * label. Everything ABOVE this ts that the lane cannot find in its own corpus is
   * the hole the repair reconstructs.
   *
   * One aggregate row (`MAX`) back, like its sibling above. `json_valid` guards the
   * expression index: a row whose metadata is not JSON at all (a legacy writer) can
   * never be a sent-lane row, so it counts as "older".
   */
  function getNewestSlackNonSentMemoryTs() {
    const row = getDb()
      .prepare(`
        SELECT MAX(timestamp) AS ts
          FROM memories
         WHERE source = 'slack' AND memory_type = 'message_sent'
           AND COALESCE(CASE WHEN json_valid(metadata) = 1 THEN json_extract(metadata, '$.lane') END, '') <> 'sent'
      `)
      .get();
    return row && row.ts != null ? String(row.ts) : null;
  }

  /** The OLDEST memory the sent lane itself wrote (`metadata.lane = 'sent'`). */
  function getOldestSlackSentMemoryTs() {
    const row = getDb()
      .prepare(`
        SELECT MIN(timestamp) AS ts
          FROM memories
         WHERE source = 'slack'
           AND json_valid(metadata) = 1
           AND json_extract(metadata, '$.lane') = 'sent'
      `)
      .get();
    return row && row.ts != null ? String(row.ts) : null;
  }

  /**
   * Open (or resume) a page walk. See the header for the three cases. Returns the
   * row the caller must walk within — `window_latest_ts` is the frozen upper
   * bound, `in_progress_cursor` the page to resume from (null = start at the top).
   */
  function beginSlackCursorWalk(teamId, channelId, lane, { windowLatestTs, initialWatermarkTs, now = Date.now } = {}) {
    assertLane(lane);
    const team = String(teamId);
    const channel = String(channelId);
    const latest = nullableTs(windowLatestTs, 'windowLatestTs');
    if (latest == null) throw invalid('windowLatestTs is required to open a walk');
    const initial = nullableTs(initialWatermarkTs, 'initialWatermarkTs');
    const at = epochMs(now, 'now');
    const db = getDb();

    const existing = readRow(team, channel, lane);
    if (!existing) {
      db.prepare(`
        INSERT INTO slack_cursors
          (team_id, channel_id, lane, watermark_ts, in_progress_cursor, window_latest_ts, updated_at_ms)
        VALUES
          (@team_id, @channel_id, @lane, @watermark_ts, NULL, @window_latest_ts, @updated_at_ms)
        ON CONFLICT (team_id, channel_id, lane) DO NOTHING
      `).run({
        team_id: team,
        channel_id: channel,
        lane,
        // The first-ever walk starts one hour back — the caller passes that
        // as initialWatermarkTs; a missing value degrades to the window latest so a
        // misconfigured caller cannot re-scan the whole channel history.
        watermark_ts: initial == null ? latest : initial,
        window_latest_ts: latest,
        updated_at_ms: at,
      });
      // A row this code creates is gap-checked by definition — record the
      // empty list so the one-time repair can tell it from a PRE-UPGRADE row. This
      // is also what keeps the record tied to the row's lifetime: a row that was
      // deleted (or replaced by an older backup) starts from "no gaps", never from
      // a stale list.
      writeGapsRaw(team, channel, lane, []);
      return getSlackCursor(team, channel, lane);
    }

    if (existing.window_latest_ts == null) {
      db.prepare(`
        UPDATE slack_cursors
           SET window_latest_ts = ?, in_progress_cursor = NULL, updated_at_ms = ?
         WHERE team_id = ? AND channel_id = ? AND lane = ?
      `).run(latest, at, team, channel, lane);
      return getSlackCursor(team, channel, lane);
    }

    // A walk is already open: resume it exactly as it was frozen.
    return existing;
  }

  /**
   * Persist the cursor Slack returned for the page just processed.
   *
   * `gaps` (optional) REPLACES this lane's gap record in the same call — the
   * gap walk (slack/inbound/lanes.js) stores its per-slice page cursor on the gap
   * entry this way, and shrinks a gap as a slice completes. Omitted ⇒ the record is
   * left exactly as it was, so today's callers are unaffected.
   */
  function saveSlackCursorPage(teamId, channelId, lane, { inProgressCursor = null, gaps = null, now = Date.now } = {}) {
    assertLane(lane);
    const at = epochMs(now, 'now');
    const cursor = inProgressCursor == null || inProgressCursor === '' ? null : String(inProgressCursor);
    const team = String(teamId);
    const channel = String(channelId);
    getDb().prepare(`
      UPDATE slack_cursors
         SET in_progress_cursor = ?, updated_at_ms = ?
       WHERE team_id = ? AND channel_id = ? AND lane = ?
    `).run(cursor, at, team, channel, lane);
    if (gaps != null) writeGapsRaw(team, channel, lane, gaps);
    return getSlackCursor(team, channelId, lane);
  }

  /**
   * Close the walk: the watermark advances to the frozen window and the walk
   * columns are cleared. A commit with no open walk is a no-op (the watermark is
   * untouched), so a double commit cannot move the bound.
   *
   * `readDownTo` — the OLDEST ts this walk read — turns the
   * close into a PARTIAL commit: the watermark still advances to the window top
   * (everything above `readDownTo` really was read) and the never-read range
   * `[watermark_ts, readDownTo]` is appended to this lane's gap record. `gap`
   * overrides the derived pair for a caller that knows the range outright. A range
   * that is empty (or inverted) records nothing, so a complete walk is
   * byte-identical to today.
   */
  function commitSlackCursorWalk(teamId, channelId, lane, { now = Date.now, readDownTo = null, gap = null } = {}) {
    assertLane(lane);
    const at = epochMs(now, 'now');
    const team = String(teamId);
    const channel = String(channelId);
    const existing = readRow(team, channel, lane);
    // No open walk ⇒ no-op (today's WHERE clause, kept): a double commit cannot move the bound.
    if (!existing || existing.window_latest_ts == null) return existing;
    const entry = partialGapEntry(existing, { readDownTo, gap });
    const gaps = entry ? appendGap(existing.gaps, entry) : existing.gaps;
    getDb().prepare(`
      UPDATE slack_cursors
         SET watermark_ts = window_latest_ts,
             in_progress_cursor = NULL,
             window_latest_ts = NULL,
             updated_at_ms = ?
       WHERE team_id = ? AND channel_id = ? AND lane = ?
         AND window_latest_ts IS NOT NULL
    `).run(at, team, channel, lane);
    // The gap goes in AFTER the watermark moved: a crash between the two leaves a
    // range recorded below the new watermark, which the next walk merely re-reads
    // (the ledger and insertMemory both dedupe), never a range silently skipped.
    if (entry) writeGapsRaw(team, channel, lane, gaps);
    return getSlackCursor(team, channel, lane);
  }

  /** The store's own name for a partial commit (the same transition). */
  function commitPartial(teamId, channelId, lane, { readDownTo = null, gap = null, now = Date.now } = {}) {
    return commitSlackCursorWalk(teamId, channelId, lane, { readDownTo, gap, now });
  }

  /** The unread ranges this lane owes, newest first. */
  function listGaps(teamId, channelId, lane) {
    assertLane(lane);
    const row = readRow(String(teamId), String(channelId), lane);
    return row ? row.gaps : [];
  }

  /**
   * The gap walk's own shrink/progress primitive — REPLACE the whole list.
   * `slack/inbound/lanes.js` computes the next list (one entry's slice cursor moved,
   * or the newest slice lopped off) and stores it here.
   */
  function replaceGaps(teamId, channelId, lane, gaps) {
    assertLane(lane);
    const team = String(teamId);
    const channel = String(channelId);
    writeGapsRaw(team, channel, lane, gaps);
    return listGaps(team, channel, lane);
  }

  /** Update one gap entry's slice cursor (matched by its `[from_ts, to_ts]`). */
  function updateGap(teamId, channelId, lane, { fromTs, toTs, cursor = null } = {}) {
    assertLane(lane);
    const from = nullableTs(fromTs, 'fromTs');
    const to = nullableTs(toTs, 'toTs');
    return replaceGaps(teamId, channelId, lane, listGaps(teamId, channelId, lane).map((gap) => (
      gap.from_ts === from && gap.to_ts === to
        ? { ...gap, cursor: cursor == null || cursor === '' ? null : String(cursor) }
        : gap
    )));
  }

  /** Drop one gap entry (the slice covering it was read to its end). */
  function removeGap(teamId, channelId, lane, { fromTs, toTs } = {}) {
    assertLane(lane);
    const from = nullableTs(fromTs, 'fromTs');
    const to = nullableTs(toTs, 'toTs');
    return replaceGaps(teamId, channelId, lane, listGaps(teamId, channelId, lane)
      .filter((gap) => !(gap.from_ts === from && gap.to_ts === to)));
  }

  return {
    getSlackCursor,
    getNewestSlackSentTs,
    getNewestSlackNonSentMemoryTs,
    getOldestSlackSentMemoryTs,
    beginSlackCursorWalk,
    saveSlackCursorPage,
    commitSlackCursorWalk,
    commitPartial,
    listGaps,
    replaceGaps,
    updateGap,
    removeGap,
  };
}

/**
 * The gap entry a partial commit appends, or null when there is nothing to
 * record. `gap` (a `[fromTs, toTs]` pair) wins over the derived range; the derived
 * range is `[the row's stored watermark, the oldest ts this walk read]` — the
 * watermark is the exclusive lower bound, so `[watermark, readDownTo]` is exactly
 * the region no page of this walk covered.
 */
function partialGapEntry(row, { readDownTo, gap }) {
  const from = nullableTs(gap ? gap[0] : row.watermark_ts, 'gap.from');
  const to = nullableTs(gap ? gap[1] : readDownTo, 'gap.to');
  if (from == null || to == null) return null;
  if (!(Number(to) > Number(from))) return null;
  return { from_ts: from, to_ts: to, cursor: null };
}

/** Append a gap entry, replacing an identical pair (idempotent by content). */
function appendGap(gaps, entry) {
  return [
    ...(Array.isArray(gaps) ? gaps : []).filter((gap) => !(gap.from_ts === entry.from_ts && gap.to_ts === entry.to_ts)),
    entry,
  ];
}

module.exports = createSlackCursorStoreModule;
module.exports.LANES = LANES;
// The pure gap helpers (no db handle) — the slice math the walk needs is
// exported so a caller can reason about a gap without a store instance.
module.exports.parseGaps = parseGaps;
module.exports.serializeGaps = serializeGaps;
