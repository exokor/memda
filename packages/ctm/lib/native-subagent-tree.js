'use strict';

// The read model that
// lists a lead session's own native subagents -- Claude Code Agent/Task subagents (from their
// persisted meta sidecars) and Codex spawn_agent child threads (from agent_sessions lineage).
//
// Properties this module must keep:
//   * pure logic + async file reads only -- no server.js / db.js import, no timers, no fs.*Sync;
//   * every provider transcript is opened through lib/transcript-source.js and every subagent
//     listing through lib/session-file-resolver.js (the transcript-open ratchet);
//   * bounded: at most MAX_ITEMS rows per lead, a 64 KiB tail per file, and one forward scan
//     per Codex child for its model.

const fs = require('node:fs');
const path = require('node:path');
const transcriptSource = require('./transcript-source');
const sessionFileResolver = require('./session-file-resolver');

const TAIL_BYTES = 64 * 1024;
const MAX_ITEMS = 50;
const MAX_DEPTH = 8;
const CODEX_MODEL_CHUNK_BYTES = 256 * 1024;
const TURN_CONTEXT_MARKER = '"type":"turn_context"';

// The activity bound that grades a
// NON-finished item whose lead process is still the one that hosted it. QUIET_MS is ~2.6× the
// observed inter-event silence of a live sub-agent; STALE_MS mirrors
// lib/session-status-ledger.js's BG_DECLARED_MAX_MS, so "declared background work" has one horizon
// across CTM. Level-triggered: new transcript bytes bring a quiet row back to running.
const QUIET_MS = 15 * 60 * 1000;
const STALE_MS = 6 * 60 * 60 * 1000;

// The ledger's own end set (lib/session-status-ledger.js BG_END_STATUSES). Kept local so this
// module stays dependency-free of the ledger.
const BG_END_STATUSES = new Set(['completed', 'failed', 'killed', 'stopped']);
const TERMINAL_TO_ITEM_STATUS = { completed: 'done', failed: 'failed', killed: 'stopped', stopped: 'stopped' };
const CODEX_BOUNDARY_TO_STATUS = { task_started: 'running', task_complete: 'idle', turn_aborted: 'interrupted' };

// Memo cap: both caches are bounded so a long-lived process cannot grow unboundedly.
const MEMO_MAX_ENTRIES = 2000;

// A turn_context can be past 512 KiB, so the model comes from a
// forward scan, memoized per path once found (never cached empty, so a late turn_context is seen).
const _codexModelMemo = new Map();

// "memoized by (path, size, mtimeMs)": everything derived from a file's TAIL (the Claude
// assistant model, the Codex rollout status) is cached under the stat identity it was derived
// from, so an unchanged file is not re-read on the next build. Keyed by path.
const _tailDerivedMemo = new Map();

function _memoSet(map, key, value) {
  map.set(key, value);
  while (map.size > MEMO_MAX_ENTRIES) {
    const oldest = map.keys().next().value;
    if (oldest === undefined) break;
    map.delete(oldest);
  }
}

// Test-only hooks (leading underscore, test-only): report memo occupancy so a test
// can prove the cap evicts, and clear both caches so tests do not leak identity across cases.
function _memoSizesForTests() {
  return { tail: _tailDerivedMemo.size, model: _codexModelMemo.size };
}

function _resetMemosForTests() {
  _tailDerivedMemo.clear();
  _codexModelMemo.clear();
}

// ---------------------------------------------------------------------------------------------
// 1. Per-lead Claude lifecycle (in memory; each mutator returns true when it changed anything).

function createClaudeLifecycle({ bootAtMs } = {}) {
  return {
    openToolUseIds: new Set(),
    terminal: new Map(),
    bootAtMs: Number(bootAtMs) || 0,
    sessionStartAtMs: 0,
    lastStopAtMs: 0,
  };
}

// Lowercase, spaces/_/- removed: "Agent", "agent", "Task", "task" all normalise to the same noun.
function _normalizeToolName(name) {
  return String(name || '').toLowerCase().replace(/[\s_-]+/g, '');
}

function onClaudeToolHook(lifecycle, { phase, toolName, toolUseId } = {}) {
  if (!lifecycle || !lifecycle.openToolUseIds) return false;
  const id = String(toolUseId || '');
  if (!id) return false;
  const normalized = _normalizeToolName(toolName);
  if (normalized !== 'agent' && normalized !== 'task') return false;
  if (phase === 'pre') {
    if (lifecycle.openToolUseIds.has(id)) return false;
    lifecycle.openToolUseIds.add(id);
    return true;
  }
  if (phase === 'post' || phase === 'post_failure') {
    if (!lifecycle.openToolUseIds.has(id)) return false;
    lifecycle.openToolUseIds.delete(id);
    return true;
  }
  return false;
}

function onClaudeTaskNotification(lifecycle, { id, status, atMs } = {}) {
  if (!lifecycle || !lifecycle.terminal) return false;
  const key = String(id || '');
  const value = String(status || '').toLowerCase();
  if (!key || !BG_END_STATUSES.has(value)) return false;
  lifecycle.terminal.set(key, { status: value, atMs: Number(atMs) || 0 });
  return true;
}

function onClaudeSessionStart(lifecycle, { source, atMs } = {}) {
  if (!lifecycle) return false;
  const src = String(source || '').toLowerCase();
  if (src !== 'startup' && src !== 'resume') return false;
  lifecycle.sessionStartAtMs = Number(atMs) || 0;
  return true;
}

// The lead's last Stop is what separates "spawned after the last declared snapshot" (running)
// from "was already in it" (done).
function onClaudeStop(lifecycle, { atMs } = {}) {
  if (!lifecycle) return false;
  lifecycle.lastStopAtMs = Number(atMs) || 0;
  return true;
}

// ---------------------------------------------------------------------------------------------
// 2. Claude status from durable facts. First match wins. Never `unknown` -- the
//    old `leadRunning`/declared-set/`openToolUseIds` running sources are gone; those three inputs
//    only survive inside the precision paths (the lifecycle terminal map and stoppedByUser).

// item: { id, startedAtMs, lastActivityMs, finished, stoppedByUser, ... }
// opts: { lifecycle, nowMs, leadProcess = { alive, startedAtMs } }
// Writes `item.endReason = 'lead_ended'` on the source item, which the caller copies onto the
// built item.
function claudeItemStatus(item, { lifecycle, nowMs, leadProcess } = {}) {
  const lc = lifecycle || {};
  const source = item || {};
  const id = String(source.id || '');
  const sessionStartAtMs = Number(lc.sessionStartAtMs) || 0;
  const startedAtMs = Number(source.startedAtMs) || 0;

  // A task-notification the lead received for this agent id
  const terminal = lc.terminal && typeof lc.terminal.get === 'function' ? lc.terminal.get(id) : undefined;
  if (terminal && TERMINAL_TO_ITEM_STATUS[terminal.status]) return TERMINAL_TO_ITEM_STATUS[terminal.status];

  // The meta sidecar says the user stopped it
  if (source.stoppedByUser === true) return 'stopped';

  // Durable end: the sidecar records the sub-agent finished. Sits before every running rule.
  if (source.finished === true) return 'done';

  // Lead generation: the lead's agent process is gone, or the process now running the lead
  // started after this item did (a resumed lead is a different generation). `startedAtMs` 0 means
  // unknown, so that half is skipped rather than fired.
  const lead = leadProcess || {};
  const leadStartedAtMs = Number(lead.startedAtMs) || 0;
  if (lead.alive === false) {
    source.endReason = 'lead_ended';
    return 'stopped';
  }
  if (leadStartedAtMs > 0 && startedAtMs > 0 && leadStartedAtMs > startedAtMs) {
    source.endReason = 'lead_ended';
    return 'stopped';
  }

  // (e) the lead started a new session (startup/resume) after this item existed -- a secondary
  // input that survives restarts (in-memory lifecycle).
  if (sessionStartAtMs > 0 && startedAtMs < sessionStartAtMs) return 'stopped';

  // Activity bound: the lead process is the one that hosted it, so silence decides.
  const lastActivityMs = Number(source.lastActivityMs) || 0;
  const quietMs = (Number(nowMs) || 0) - lastActivityMs;
  if (quietMs < QUIET_MS) return 'running';
  if (quietMs < STALE_MS) return 'quiet';
  return 'stale';
}

// ---------------------------------------------------------------------------------------------
// 3. Codex status from the child's own rollout tail.

function codexStatusFromTail(text) {
  const lines = String(text || '').split('\n');
  for (let index = lines.length - 1; index >= 0; index -= 1) {
    const line = lines[index];
    if (!line || !line.trim()) continue;
    let entry;
    try {
      entry = JSON.parse(line);
    } catch {
      // expected: the first line of a tail chunk is usually a partial JSON object
      continue;
    }
    if (!entry || entry.type !== 'event_msg') continue;
    const payloadType = entry.payload && entry.payload.type;
    if (CODEX_BOUNDARY_TO_STATUS[payloadType]) return CODEX_BOUNDARY_TO_STATUS[payloadType];
  }
  return 'unknown';
}

// A Codex row whose rollout cannot be classified stays `unknown` in
// codexStatusFromTail, but the LIST BUILD grades it by the same activity bound a Claude item gets --
// a missing rollout past STALE_MS is `stale`, not an eternal `unknown`. Only `unknown` is
// translated; every other value passes through untouched.
function _boundedCodexStatus(status, lastActivityMs, nowMs) {
  const value = String(status || '');
  if (value !== 'unknown') return value;
  const quietMs = (Number(nowMs) || 0) - (Number(lastActivityMs) || 0);
  if (quietMs < QUIET_MS) return 'running';
  if (quietMs < STALE_MS) return 'quiet';
  return 'stale';
}

// ---------------------------------------------------------------------------------------------
// 4. Bounded tail read (async, transcript-source mediated).

async function readTail(filePath, bytes = TAIL_BYTES) {
  const p = String(filePath || '');
  if (!p) return '';
  const requested = Number(bytes) > 0 ? Math.floor(Number(bytes)) : TAIL_BYTES;
  try {
    const { buffer } = await transcriptSource.readTranscriptTail(p, requested);
    return buffer.toString('utf8');
  } catch (error) {
    if (error && error.code === 'ENOENT') return '';
    throw error;
  }
}

// ---------------------------------------------------------------------------------------------
// 5. Claude inventory from the persisted meta sidecars.

async function _readMeta(metaPath) {
  const raw = await fs.promises.readFile(metaPath, 'utf8');
  const parsed = JSON.parse(raw);
  const { birthtimeMs } = await fs.promises.stat(metaPath);
  return { meta: parsed, birthtimeMs: Number(birthtimeMs) || 0 };
}

async function listClaudeItems({ transcriptPath, cutoffMs } = {}) {
  const mainPath = String(transcriptPath || '');
  if (!mainPath) return { items: [], skipped: 0 };
  const cutoff = Number(cutoffMs) || 0;
  let files;
  try {
    files = await sessionFileResolver.listClaudeSubagentFiles(mainPath);
  } catch (error) {
    if (error && (error.code === 'ENOENT' || error.code === 'ENOTDIR')) return { items: [], skipped: 0 };
    throw error;
  }
  const items = [];
  let skipped = 0;
  for (const file of Array.isArray(files) ? files : []) {
    const jsonlPath = String((file && file.path) || '');
    if (!jsonlPath) continue;
    const metaPath = jsonlPath.replace(/\.jsonl$/, '.meta.json');
    let meta = null;
    let birthtimeMs = 0;
    try {
      const read = await _readMeta(metaPath);
      meta = read.meta;
      birthtimeMs = read.birthtimeMs;
    } catch {
      // expected: the meta sidecar is absent or its JSON is unparseable, so the item cannot be described
      skipped += 1;
      continue;
    }
    if (!meta || typeof meta !== 'object') {
      skipped += 1;
      continue;
    }
    const stat = await transcriptSource.statTranscript(jsonlPath);
    if (!stat || stat.exists !== true) {
      // expected: a meta sidecar whose transcript was swept (cleanupPeriodDays) or archived away
      skipped += 1;
      continue;
    }
    const mtimeMs = Number(stat.mtimeMs) || 0;
    if (mtimeMs < cutoff) continue;
    const id = path.basename(jsonlPath).replace(/^agent-/, '').replace(/\.jsonl$/, '');
    items.push({
      id,
      provider: 'claude',
      parentAgentId: meta.parentAgentId || '',
      depth: meta.spawnDepth || 1,
      label: meta.name || meta.description || meta.agentType || id,
      kind: meta.agentType || '',
      shape: meta.requestShape || '',
      toolUseId: meta.toolUseId || '',
      stoppedByUser: meta.stoppedByUser === true,
      // The sidecar's own durable end fact. Copied strictly -- never truthy-coerced.
      finished: meta.finished === true,
      startedAtMs: birthtimeMs,
      lastActivityMs: mtimeMs,
      transcriptPath: jsonlPath,
      // Memo identity: the tail-derived model is cached under (size, mtimeMs). Internal only;
      // never returned in a built item.
      size: Number(stat.size) || 0,
    });
  }
  return { items, skipped };
}

// ---------------------------------------------------------------------------------------------
// 6. Codex descendants: ONE parameterised recursive CTE, cycle-safe via a path string,
//    mirroring lib/all-sessions-query.js queryProviderChildRootMappings.

function queryCodexDescendants(db, rootThreadId, { maxDepth = MAX_DEPTH, cutoffIso } = {}) {
  const root = String(rootThreadId || '');
  if (!db || !root) return [];
  // A routed read handle cannot route this probe by SQL text, so ask it for the table's own handle
  // (same idiom as lib/all-sessions-query.js).
  const handle = typeof db.__routeForTable === 'function' ? db.__routeForTable('agent_sessions') : db;
  if (!handle || typeof handle.prepare !== 'function') return [];
  const depthLimit = Number.isInteger(maxDepth) && maxDepth >= 1 ? maxDepth : MAX_DEPTH;
  const cutoff = typeof cutoffIso === 'string' && cutoffIso ? cutoffIso : null;
  return handle.prepare(`
    WITH RECURSIVE tree(agent_session_id, parent_agent_session_id, ctm_session_id, provider, thread_source,
                        agent_nickname, agent_role, model, jsonl_path, modified_at, depth, path) AS (
      SELECT c.agent_session_id, c.parent_agent_session_id, c.ctm_session_id, c.provider, c.thread_source,
             c.agent_nickname, c.agent_role, c.model, c.jsonl_path, c.modified_at, 1, ',' || c.agent_session_id || ','
      FROM agent_sessions c
      WHERE lower(COALESCE(c.provider, '')) = 'codex'
        AND c.thread_source = 'subagent'
        AND COALESCE(c.ctm_session_id, '') = ''
        AND c.parent_agent_session_id = ?
      UNION ALL
      SELECT g.agent_session_id, g.parent_agent_session_id, g.ctm_session_id, g.provider, g.thread_source,
             g.agent_nickname, g.agent_role, g.model, g.jsonl_path, g.modified_at, tree.depth + 1,
             tree.path || g.agent_session_id || ','
      FROM agent_sessions g
      JOIN tree ON g.parent_agent_session_id = tree.agent_session_id
      WHERE tree.depth < ?
        AND lower(COALESCE(g.provider, '')) = 'codex'
        AND g.thread_source = 'subagent'
        AND COALESCE(g.ctm_session_id, '') = ''
        AND instr(tree.path, ',' || g.agent_session_id || ',') = 0
    )
    SELECT agent_session_id, parent_agent_session_id, ctm_session_id, provider, thread_source,
           agent_nickname, agent_role, model, jsonl_path, modified_at, depth
    FROM tree
    WHERE (? IS NULL OR modified_at >= ?)
    ORDER BY depth ASC, modified_at DESC
  `).all(root, depthLimit, cutoff, cutoff);
}

// ---------------------------------------------------------------------------------------------
// 7. Codex child model: forward scan to the first turn_context, 256 KiB at a time.

function _modelFromLine(line) {
  if (!line) return '';
  if (line.slice(0, 200).indexOf(TURN_CONTEXT_MARKER) === -1) return '';
  let entry;
  try {
    entry = JSON.parse(line);
  } catch {
    return '';
  }
  if (!entry || entry.type !== 'turn_context') return '';
  const model = entry.payload && entry.payload.model;
  return typeof model === 'string' ? model : '';
}

async function resolveCodexChildModel(rolloutPath) {
  const p = String(rolloutPath || '');
  if (!p) return '';
  if (_codexModelMemo.has(p)) return _codexModelMemo.get(p);
  let pending = '';
  let found = '';
  try {
    for await (const chunk of transcriptSource.createTranscriptReadStream(p, { highWaterMark: CODEX_MODEL_CHUNK_BYTES })) {
      pending += chunk.toString('utf8');
      let newline = pending.indexOf('\n');
      while (newline >= 0) {
        const line = pending.slice(0, newline);
        pending = pending.slice(newline + 1);
        found = _modelFromLine(line);
        if (found) break;
        newline = pending.indexOf('\n');
      }
      if (found) break;
    }
    if (!found && pending) found = _modelFromLine(pending);
  } catch (error) {
    if (error && error.code === 'ENOENT') return '';
    throw error;
  }
  if (found) _memoSet(_codexModelMemo, p, found);
  return found;
}

// ---------------------------------------------------------------------------------------------
// 8. Build the lead's list.

// Memoized by (path, size, mtimeMs): an unchanged file is derived once and then reused,
// so a second build over the same files reads no tails. The value is cached even when empty --
// the identity pins the content, so '' is as valid a memo as a model name.
async function _readAssistantModel(transcriptPath, size, mtimeMs) {
  const memo = _tailDerivedMemo.get(transcriptPath);
  if (memo && memo.size === size && memo.mtimeMs === mtimeMs) return memo.value;
  let model = '';
  const tail = await readTail(transcriptPath);
  const lines = String(tail || '').split('\n');
  for (let index = lines.length - 1; index >= 0 && !model; index -= 1) {
    const line = lines[index];
    if (!line || line.indexOf('"type":"assistant"') === -1) continue;
    let entry;
    try {
      entry = JSON.parse(line);
    } catch {
      // expected: the first line of a tail chunk is usually a partial JSON object
      continue;
    }
    if (!entry || entry.type !== 'assistant') continue;
    const found = entry.message && entry.message.model;
    if (typeof found === 'string') model = found;
  }
  _memoSet(_tailDerivedMemo, transcriptPath, { size, mtimeMs, value: model });
  return model;
}

function _emptyList(skipped = 0) {
  return { items: [], sources: {}, truncated: 0, resolvedModels: [], nextExpiryMs: null, diagnostics: { skipped } };
}

// ---------------------------------------------------------------------------------------------
// 8b. Per-item clear / auto-hide rule. The manual-clear half stays,
//     the time half is decided per item.
//
//     An item is LISTED iff one of these holds (order, first match wins):
//       1. hiddenKeys has entry.key            -> false, for ANY status (per-row hide)
//       2. status running                      -> true
//       3. status quiet      and newer than clearedAtMs
//       4. status failed     and newer than clearedAtMs
//       5. status ended (done | stopped | stale | idle | interrupted), newer than clearedAtMs,
//          and either still inside `afterMs` of its end or open in a review reader
//          (`reviewingKeys`, for natives: "stays listed past its expiry").
//     The group clear always wins, even over an open reader; only a per-row key outranks it.
//
//     `nextExpiryMs` is the earliest upcoming transition that would change the list without
//     any other event: `lastActivityMs + QUIET_MS` for a running row, `+ STALE_MS` for a quiet one,
//     and `lastActivityMs + afterMs` for an ended non-failed row still inside its window. An
//     item held ONLY by reviewingKeys already has a past expiry and contributes none, so arming it
//     can never busy-loop. Null when nothing time-limited is left.

// The one source default (S.AUTO_CLEAR_AFTER_MS, one hour). Mirrored locally so
// this file keeps its "no server.js / db.js" pure-logic property; a caller passes the resolved value
// (the runtime forwards the delegate-worker constant through `afterMs`, or the legacy `retainMs`),
// which wins over the mirror.
const AUTO_CLEAR_AFTER_MS = 60 * 60 * 1000;

function _resolveAfterMs(deps) {
  const d = deps || {};
  const after = Number(d.afterMs);
  if (Number.isFinite(after) && after > 0) return Math.floor(after);
  const retain = Number(d.retainMs);
  if (Number.isFinite(retain) && retain > 0) return Math.floor(retain);
  return AUTO_CLEAR_AFTER_MS;
}

// Ended = anything that is neither running nor quiet. Quiet is a live-but-idle row,
// never ended.
function _isEndedItemStatus(status) {
  const value = String(status || '');
  return value !== 'running' && value !== 'quiet';
}

function _isReviewingKey(leadId, key, reviewingKeys) {
  if (!reviewingKeys || typeof reviewingKeys.has !== 'function') return false;
  return reviewingKeys.has('native:' + String(leadId || '') + ':' + String(key || ''));
}

// entry: { status, key, lastActivityMs }.
// opts: { nowMs, afterMs, clearedAtMs, hiddenKeys, reviewingKeys, leadId }.
function _isItemListed(entry, opts = {}) {
  const status = String((entry && entry.status) || '');
  const key = entry && entry.key;
  // 1. A per-row hide wins over every status, including the group cutoff.
  const hiddenKeys = opts.hiddenKeys;
  if (hiddenKeys && typeof hiddenKeys.has === 'function' && key != null && hiddenKeys.has(String(key))) return false;
  // 2. A running row is always listed.
  if (status === 'running') return true;
  const endedAtMs = Number(entry && entry.lastActivityMs) || 0;
  const clearedAtMs = Number(opts.clearedAtMs) || 0;
  // 3. A quiet row is listed while its activity is newer than the group cutoff (hides it).
  if (status === 'quiet') return endedAtMs > clearedAtMs;
  // 4. A failed row stays until the group cutoff hides it.
  if (status === 'failed') return endedAtMs > clearedAtMs;
  // 5. Ended non-failed: the group cutoff, then the window / open reader.
  if (endedAtMs <= clearedAtMs) return false; // The manual clear wins outright
  const afterMs = Number(opts.afterMs) || 0;
  const nowMs = Number(opts.nowMs) || 0;
  // Listed strictly BEFORE the window closes: at exactly endedAtMs + afterMs the item is gone
  // ("gone at end+60 min"), so a timer armed for that instant can never re-list it.
  if (endedAtMs + afterMs > nowMs) return true;
  return _isReviewingKey(opts.leadId, key, opts.reviewingKeys);
}

function _nextExpiryMs(entries, opts = {}) {
  const afterMs = Number(opts.afterMs) || 0;
  const nowMs = Number(opts.nowMs) || 0;
  let next = null;
  for (const entry of Array.isArray(entries) ? entries : []) {
    const status = String((entry && entry.status) || '');
    const lastActivityMs = Number(entry && entry.lastActivityMs) || 0;
    let expiry;
    // A running row flips to quiet at +QUIET_MS, a quiet row to stale at +STALE_MS; the timer
    // re-renders each transition with no other event. Ended non-failed rows keep the window.
    if (status === 'running') expiry = lastActivityMs + QUIET_MS;
    else if (status === 'quiet') expiry = lastActivityMs + STALE_MS;
    else if (status !== 'unknown' && _isEndedItemStatus(status) && status !== 'failed') expiry = lastActivityMs + afterMs;
    else continue; // failed (stays until cleared) and unknown have no time-based transition
    if (expiry <= nowMs) continue; // held only by reviewingKeys; arming it would re-fire with no change
    if (next === null || expiry < next) next = expiry;
  }
  return next;
}

async function _buildClaudeList(lead, deps, opts = {}) {
  const transcriptPath = String(lead.transcriptPath || '');
  if (!transcriptPath) return _emptyList();
  // No time pre-filter: the per-item rule decides, and a running row must survive any
  // age while a stale one ages out. listClaudeItems already reads every meta sidecar regardless of
  // the cutoff, so this changes only which rows the rule keeps, not the IO.
  const { items: rawItems, skipped } = await listClaudeItems({ transcriptPath, cutoffMs: 0 });
  const knownIds = new Set(rawItems.map((item) => String(item.id)));
  const withStatus = rawItems.map((item) => ({
    raw: item,
    key: 'claude:' + item.id,
    status: claudeItemStatus(item, {
      lifecycle: lead.lifecycle,
      nowMs: opts.nowMs,
      leadProcess: lead.leadProcess || null,
    }),
    lastActivityMs: Number(item.lastActivityMs) || 0,
  }));
  withStatus.sort((a, b) => b.lastActivityMs - a.lastActivityMs);
  const top = withStatus.slice(0, MAX_ITEMS);
  const listed = top.filter((entry) => _isItemListed(entry, opts));
  const items = [];
  // Private source authority: the resolved child transcript for each LISTED item, keyed by the
  // item's own key. Never serialized into a public item -- the runtime keeps it private. A key that
  // resolves to more than one file (the same child id in two inventory locations) is AMBIGUOUS and
  // records no source at all, so a caller can never be handed a path the item does not own.
  const sources = {};
  const pathCounts = new Map();
  for (const entry of listed) {
    const model = await _readAssistantModel(entry.raw.transcriptPath, entry.raw.size, entry.raw.lastActivityMs);
    const keyPath = String(entry.raw.transcriptPath || '');
    if (keyPath) pathCounts.set(entry.key, (pathCounts.get(entry.key) || 0) + 1);
    const built = {
      key: entry.key,
      id: entry.raw.id,
      provider: 'claude',
      parentId: entry.raw.parentAgentId && knownIds.has(String(entry.raw.parentAgentId)) ? entry.raw.parentAgentId : null,
      depth: entry.raw.depth,
      label: entry.raw.label,
      kind: entry.raw.kind,
      model,
      status: entry.status,
      startedAtMs: entry.raw.startedAtMs,
      lastActivityMs: entry.raw.lastActivityMs,
    };
    // claudeItemStatus records why a lead-generation stop happened; carry it onto the built item.
    if (entry.raw.endReason) built.endReason = entry.raw.endReason;
    items.push(built);
  }
  for (const entry of listed) {
    if (pathCounts.get(entry.key) === 1 && entry.raw.transcriptPath) sources[entry.key] = String(entry.raw.transcriptPath);
  }
  return {
    items, sources, truncated: withStatus.length - top.length, resolvedModels: [],
    nextExpiryMs: _nextExpiryMs(listed, opts), diagnostics: { skipped },
  };
}

async function _buildCodexList(lead, deps, opts = {}) {
  const sessionToken = String(lead.sessionToken || '');
  if (!sessionToken) return _emptyList();
  // No time cutoff in the walk (the status rule decides per row: a recent row stays running, a stale one ages
  // out); the clear rule below filters per row. The pool op's cutoffIso is likewise null at the
  // runtime call site.
  const rows = Array.isArray(deps.codexRows)
    ? deps.codexRows.slice()
    : queryCodexDescendants(deps.db, sessionToken, {});
  rows.sort((a, b) => (Date.parse(b.modified_at) || 0) - (Date.parse(a.modified_at) || 0));
  const top = rows.slice(0, MAX_ITEMS);
  const keptIds = new Set(top.map((row) => String(row.agent_session_id)));
  // Status per row first (one stat + at most one tail read), so the rule can decide before
  // the (cheaper) model resolution runs for the survivors only.
  const withStatus = [];
  for (const row of top) {
    const id = String(row.agent_session_id || '');
    const rolloutPath = String(row.jsonl_path || '');
    // One stat per top row; a missing rollout is `unknown` and its tail is never read.
    const stat = rolloutPath ? await transcriptSource.statTranscript(rolloutPath) : null;
    const rolloutUsable = Boolean(stat && stat.exists === true);
    let status;
    if (!rolloutUsable) {
      status = 'unknown';
    } else {
      const size = Number(stat.size) || 0;
      const mtimeMs = Number(stat.mtimeMs) || 0;
      const memo = _tailDerivedMemo.get(rolloutPath);
      if (memo && memo.size === size && memo.mtimeMs === mtimeMs) {
        status = memo.value;
      } else {
        status = codexStatusFromTail(await readTail(rolloutPath));
        _memoSet(_tailDerivedMemo, rolloutPath, { size, mtimeMs, value: status });
      }
    }
    withStatus.push({
      row, id, rolloutPath, rolloutUsable, status: _boundedCodexStatus(status, Date.parse(row.modified_at) || 0, opts.nowMs),
      key: 'codex:' + id, lastActivityMs: Date.parse(row.modified_at) || 0,
    });
  }
  const listed = withStatus.filter((entry) => _isItemListed(entry, opts));
  const items = [];
  const sources = {};
  const pathCounts = new Map();
  const resolvedModels = [];
  for (const entry of listed) {
    const { row, id, rolloutPath, rolloutUsable } = entry;
    if (rolloutPath) pathCounts.set(entry.key, (pathCounts.get(entry.key) || 0) + 1);
    const declaredModel = String(row.model || '');
    let model = declaredModel;
    if (!declaredModel && rolloutUsable) {
      model = await resolveCodexChildModel(rolloutPath);
      if (model) resolvedModels.push({ agentSessionId: id, model });
    }
    items.push({
      key: entry.key,
      id,
      provider: 'codex',
      parentId: row.parent_agent_session_id && keptIds.has(String(row.parent_agent_session_id)) ? String(row.parent_agent_session_id) : null,
      depth: Number(row.depth) || 1,
      label: row.agent_nickname || id.slice(0, 8),
      kind: row.agent_role || '',
      model,
      status: entry.status,
      startedAtMs: entry.lastActivityMs,
      lastActivityMs: entry.lastActivityMs,
    });
  }
  for (const entry of listed) {
    if (pathCounts.get(entry.key) === 1 && entry.rolloutPath) sources[entry.key] = entry.rolloutPath;
  }
  return {
    items, sources, truncated: rows.length - top.length, resolvedModels,
    nextExpiryMs: _nextExpiryMs(listed, opts), diagnostics: { skipped: 0 },
  };
}

// lead:   { provider, sessionToken, transcriptPath, clearedAtMs, leadId, lifecycle,
//           leadProcess = { alive, startedAtMs } }
// deps:   { db, nowMs, afterMs (default AUTO_CLEAR_AFTER_MS), retainMs (legacy alias),
//           hiddenKeys (Set of item keys; per-row hide),
//           reviewingKeys (Set of full `native:<leadId>:<key>` strings), codexRows? }
// `declared` is still accepted (the runtime forwards the ledger's background snapshot) but no longer
// decides a status: replaced the declared-set running branch. It is kept for precision paths.
async function buildNativeSubagentList(lead = {}, deps = {}) {
  const provider = String(lead.provider || '');
  const reviewingKeys = deps.reviewingKeys && typeof deps.reviewingKeys.has === 'function' ? deps.reviewingKeys : null;
  const hiddenKeys = deps.hiddenKeys && typeof deps.hiddenKeys.has === 'function' ? deps.hiddenKeys : null;
  const opts = {
    nowMs: Number(deps.nowMs) || 0,
    afterMs: _resolveAfterMs(deps),
    clearedAtMs: Number(lead.clearedAtMs) || 0,
    hiddenKeys,
    reviewingKeys,
    leadId: String(lead.leadId || ''),
  };
  if (provider === 'claude') return _buildClaudeList(lead, deps, opts);
  if (provider === 'codex') return _buildCodexList(lead, deps, opts);
  return _emptyList();
}

module.exports = {
  createClaudeLifecycle, onClaudeToolHook, onClaudeTaskNotification, onClaudeSessionStart, onClaudeStop,
  claudeItemStatus, codexStatusFromTail, readTail, listClaudeItems, queryCodexDescendants,
  resolveCodexChildModel, buildNativeSubagentList, TAIL_BYTES, MAX_ITEMS, MAX_DEPTH,
  AUTO_CLEAR_AFTER_MS, QUIET_MS, STALE_MS,
  _isItemListed, _isEndedItemStatus, _nextExpiryMs,
  _memoSizesForTests, _resetMemosForTests,
};
