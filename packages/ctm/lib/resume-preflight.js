'use strict';

const fs = require('fs');
const path = require('path');
const { readRestoreFileFingerprint, sameRestoreFileFingerprint, applyClaudeRestoreBakDecision } = require('./resume-transcript-writers');

const { normalizeAgentType } = require('./agent-capabilities');
const { claudeProjectDirForCwd, normalizeCwd, parseAgentWorktreePath, samePath } = require('./resume-cwd');
const { isAgentCliAvailable } = require('./agent-cli-cache');
const { createStatKeyedCache } = require('./preflight-stat-cache');
const { manifestBlocksBakCopy } = require('./transcript-source');
const transcriptSource = require('./transcript-source');
const { homeDir: homeDirectory } = require('@memda/shared/platform/fs-path.js');

// Both re-run non-trivial fs work on
// EVERY activation of the same session. Kill switch: CTM_LAUNCH_PLAN_CACHE=0
// restores the earlier behavior (always recompute, always scan) — matches the
// CTM_RESUME_FASTREADY default-on env idiom used across the resume lifecycle.
function _launchPlanCacheEnabled() {
  return process.env.CTM_LAUNCH_PLAN_CACHE !== '0';
}

// ~1000-entry LRU keyed by (resolvedPath, mtimeMs, size) — a modified file is
// a guaranteed cache miss (new mtime/size), so there is no separate staleness
// window to reason about. Module-level: this file's exported functions run
// inside the launch-plan worker thread (see lib/launch-plan-worker.js), one
// cache per worker instance.
const _transcriptConversationCache = createStatKeyedCache({ max: 1000 });

function _asString(value) {
  return String(value || '').trim();
}

function _existingFile(filePath, options = {}) {
  const clean = _asString(filePath);
  if (!clean) return null;
  try {
    const st = fs.statSync(clean);
    if (!st.isFile()) return null;
    return { path: clean, size: st.size || 0, modifiedAt: st.mtime ? st.mtime.toISOString() : '' };
  } catch (error) {
    if (typeof options.onStatError === 'function') options.onStatError(clean, error);
    return null;
  }
}

function _pushUnique(out, value) {
  const clean = _asString(value);
  if (clean && !out.includes(clean)) out.push(clean);
}

// (transcript-delete-guard): "deleted from this machine" vs "never on
// this machine" for a missing-transcript preflight failure. Stays pure -- the caller does the
// one DB read (a `transcript_files` ledger row) and passes it in as `options.localTranscriptLedger
// = { size, mtimeMs, jsonlPath } | null`; this module never touches the DB or the filesystem's
// trash for this. The trash lookup (findTrashedTranscript, an async fs
// read over trash manifests) is no longer called from here at all -- this sync module produces
// localHistory/lastSeenBytes/lastSeenAt only. The async caller (lib/launch-plan-worker.js) calls
// findTrashedTranscript itself when `result.localHistory === 'removed'` and applies
// withTrashLocation() below to fold the trash path into the result + message afterward.
function _formatBytes(bytes) {
  const n = Number(bytes) || 0;
  if (n <= 0) return '0 B';
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  let i = 0;
  let v = n;
  while (v >= 1024 && i < units.length - 1) { v /= 1024; i += 1; }
  const rounded = v >= 100 || i === 0 ? Math.round(v) : Math.round(v * 10) / 10;
  return `${rounded} ${units[i]}`;
}

const MISSING_TRANSCRIPT_CODES = new Set(['missing_claude_transcript', 'missing_codex_rollout']);

// the ladder result ({ rung, offerStoreFirst, coverage }, plus an optional restoreError
// string) travels on both missing-transcript results so the card can name the rung and the coverage.
function _resumeRungFields(info) {
  if (!info || !info.rung) return {};
  return {
    resumeRung: String(info.rung),
    coverage: info.coverage || null,
    offerStoreFirst: info.offerStoreFirst === true,
    ...(info.restoreError ? { restoreError: String(info.restoreError) } : {}),
  };
}

function _localHistoryFields(options) {
  const ledger = options.localTranscriptLedger;
  const size = ledger ? Number(ledger.size) || 0 : 0;
  const rungFields = _resumeRungFields(options.resumeRung);
  if (!ledger || !(size > 0)) return { localHistory: 'never_seen', ...rungFields };
  return {
    localHistory: 'removed',
    lastSeenBytes: size,
    lastSeenAt: ledger.mtimeMs ? new Date(Number(ledger.mtimeMs)).toISOString() : '',
    ...rungFields,
  };
}

// Folds (no I/O; stamps checkedAt) a resolveResumeRung result into any failed preflight result
// An ok result, or a non-result, is returned unchanged.
function withResumeRung(result, info) {
  if (!result || result.ok !== false) return result;
  if (!info || !info.rung) return { ...result, storeTurns: { human: 0, total: 0, known: false }, checkedAt: new Date().toISOString() };
  return {
    ...result,
    ..._resumeRungFields(info),
    storeTurns: info.detail?.storeTurns || { human: 0, total: 0, known: false },
    checkedAt: new Date().toISOString(),
  };
}

// Re-asks the ladder about a stored quarantine record (Check again with no live session). Resolves the record
// with a fresh rung/coverage/storeTurns and `checkedAt = now`; a probe that throws or times out leaves the
// rung unknown ('' + storeTurns.known false), never a stale answer. deps: { resolveRung(input) -> info }.
// Never launches anything.
async function recheckResumeBlockedRecord(record, deps = {}) {
  let info = null;
  try { info = await deps.resolveRung({ ...(deps.input || {}) }); } catch { /* expected: unknown rung, the card says it could not check */ }
  const { resumeRung, coverage, offerStoreFirst, restoreError, ...base } = record || {};
  const folded = withResumeRung({ ok: false, code: base.code, ...base }, info && info.rung ? info : null);
  const { ok, ...fields } = folded;
  return { ...fields, resumeRung: fields.resumeRung || '', coverage: fields.coverage || null, offerStoreFirst: fields.offerStoreFirst === true };
}

// Builds the human-readable "removed" sentence shared by both the Claude and Codex missing-
// transcript messages: says the file was removed from this machine (with size +
// last-seen date) and whether CTM kept a copy it can put back. No path, no "move it back", no
// "Retry will work" — the user never handles a file, and the card's Details row carries paths.
function _removedTranscriptSentence(fields) {
  const dateText = fields.lastSeenAt ? fields.lastSeenAt.slice(0, 10) : 'an earlier session';
  return `was removed from this machine (${_formatBytes(fields.lastSeenBytes)}, last seen ${dateText}). `
    + (fields.trashPath
      ? 'CTM kept a copy and can put it back.'
      : 'CTM still has the cached conversation history.');
}

// Pure (no fs/DB): given a `localHistory === 'removed'` preflight result and a
// findTrashedTranscript() lookup result (`{ trashPath, originalPath, trashedAt, reason } | null`,
// found by the CALLER -- this module never runs that async fs read itself), returns a new result
// with `trashPath`/`originalPath`/`trashReason`/`trashedAt` set and `message` rebuilt. `trashed ===
// null` (nothing found, or no trashRoot configured) returns `result` unchanged -- same message as
// before. Never mutates its input.
function withTrashLocation(result, trashed) {
  if (!result || result.ok !== false || result.localHistory !== 'removed' || !trashed) return result;
  const fields = { lastSeenBytes: result.lastSeenBytes, lastSeenAt: result.lastSeenAt, trashPath: trashed.trashPath, originalPath: trashed.originalPath };
  const shortId = String(result.resumeId || '').slice(0, 8);
  const isCodex = result.code === 'missing_codex_rollout';
  const message = `Cannot resume ${isCodex ? 'Codex' : 'Claude'} session ${shortId}: `
    + `${isCodex ? 'the local Codex rollout file' : 'the local Claude transcript file'} ${_removedTranscriptSentence(fields)}`;
  return {
    ...result,
    trashPath: trashed.trashPath,
    originalPath: trashed.originalPath,
    trashReason: trashed.reason || '',
    trashedAt: trashed.trashedAt || '',
    message,
  };
}

// A Claude transcript is "real" only if it carries at least one conversation
// turn. Claude Code / CTM also write metadata-only sidecar lines (ai-title,
// agent-name, mode, permission-mode, last-prompt, …); a file that holds ONLY
// those is a stub that `claude --resume` rejects with "No conversation found".
// This stub check is the ONLY "No conversation found" path CTM still gates on: a
// cwd/project-dir mismatch is NOT a block — resolveClaudeResumeCwd always resolves a launch cwd
//
const CONVERSATION_LINE_TYPES = new Set(['user', 'assistant', 'summary', 'system']);
// Bound the scan so a healthy multi-MB transcript early-exits on its first turn
// and a pathological metadata-only file can't force a full read. A real session
// hits a conversation line within the first handful of lines.
const CONVERSATION_SCAN_BYTE_CAP = 512 * 1024;

function _lineIsConversation(line) {
  // Cheap substring pre-filter before the JSON.parse.
  if (line.indexOf('"type"') === -1) return false;
  try {
    return CONVERSATION_LINE_TYPES.has(JSON.parse(line).type);
  } catch {
    return false;
  }
}

// Returns true when `filePath` contains at least one real conversation turn.
// Conservative on ambiguity: an unreadable file, or one whose first
// CONVERSATION_SCAN_BYTE_CAP bytes hold no turn but which is larger than the
// cap (so the scan was incomplete), is reported `true` so callers never
// overwrite a transcript they could not fully inspect.
function transcriptHasConversation(filePath, opts = {}) {
  const clean = _asString(filePath);
  if (!clean) return false;
  let st;
  try {
    st = fs.statSync(clean);
  } catch (error) {
    if (typeof opts.onStatError === 'function') opts.onStatError(clean, error);
    return false; // missing/unstattable → no conversation (nothing to preserve)
  }
  if (!st.isFile() || st.size === 0) return false;
  // This scan re-runs on every activation of the same session.
  // A custom byteCap is test-only (never used by real launch-plan callers) and
  // would corrupt the cache if a cached full-cap result were served under it,
  // so it always bypasses the cache.
  if (!_launchPlanCacheEnabled() || opts.byteCap) return _scanTranscriptForConversation(clean, st, opts);
  return _transcriptConversationCache.get(
    clean, st.mtimeMs, st.size,
    () => _scanTranscriptForConversation(clean, st, opts),
  );
}

function _scanTranscriptForConversation(clean, st, opts = {}) {
  let fd;
  try {
    const cap = opts.byteCap || CONVERSATION_SCAN_BYTE_CAP;
    const toRead = Math.min(st.size, cap);
    fd = fs.openSync(clean, 'r');
    const buf = Buffer.allocUnsafe(toRead);
    const read = fs.readSync(fd, buf, 0, toRead, 0);
    const text = buf.toString('utf8', 0, read);
    const fullyRead = read >= st.size;
    let lineStart = 0;
    for (let i = 0; i < text.length; i++) {
      if (text[i] !== '\n') continue;
      const line = text.slice(lineStart, i).trim();
      lineStart = i + 1;
      if (line && _lineIsConversation(line)) return true;
    }
    // Trailing line without a newline is only trustworthy on a complete read.
    if (fullyRead && lineStart < text.length) {
      const tail = text.slice(lineStart).trim();
      if (tail && _lineIsConversation(tail)) return true;
    }
    // No turn found. Definitively a stub only if we scanned the whole file;
    // otherwise assume conversation exists (never clobber a large transcript).
    return !fullyRead;
  } catch {
    return true; // unreadable → treat as real so we never overwrite it
  } finally {
    if (fd !== undefined) { try { fs.closeSync(fd); } catch {} }
  }
}

// Decide whether to (re)hydrate a live `<id>.jsonl` from its `<id>.jsonl.bak`.
// Restore when the backup carries a real conversation AND the live transcript
// is either missing OR a metadata-only stub. Never restore from an empty/stub
// backup, and never overwrite a live transcript that already has turns.
//
// never when the manifest owns the live path in an archive state (archived, trashed, cold,
// corrupt) -- the restore ladder brings that copy back and restamps the import cursors.
function claudeLiveTranscriptShouldRestore(jsonlPath, bakPath, options = {}) {
  if (!_existingFile(bakPath, options)) return false;
  if (manifestBlocksBakCopy(_asString(jsonlPath), options)) return false;
  if (!transcriptHasConversation(bakPath, options)) return false;
  if (!_existingFile(jsonlPath, options)) return true;
  return !transcriptHasConversation(jsonlPath, options);
}


function _assertRestoreLive(assertLive, error) {
  assertLive();
  if (error && (error.name === 'AbortError' || error.code === 'ABORT_ERR'
    || error.code === 'CTM_READ_POOL_REQUEST_CANCELLED'
    || error.code === 'CTM_READ_POOL_REQUEST_EXPIRED')) throw error;
}



async function _restoreFingerprint(filePath, assertLive) {
  assertLive();
  const fingerprint = await readRestoreFileFingerprint(filePath);
  assertLive();
  return fingerprint;
}

async function _prepareRestoreBakCandidate(candidate, db, assertLive) {
  const livePath = typeof candidate?.livePath === 'string' ? candidate.livePath.trim() : '';
  const bakPath = typeof candidate?.bakPath === 'string' ? candidate.bakPath.trim() : '';
  const decision = { livePath, bakPath, eligible: false, reason: 'invalid_candidate',
    logicalLiveState: 'unknown', live: { state: 'unavailable', errorCode: 'INVALID_CANDIDATE' },
    bak: { state: 'unavailable', errorCode: 'INVALID_CANDIDATE' } };
  if (!livePath || !bakPath || path.resolve(livePath) === path.resolve(bakPath)) return decision;
  const liveBefore = await _restoreFingerprint(livePath, assertLive);
  const bakBefore = await _restoreFingerprint(bakPath, assertLive);
  decision.live = liveBefore;
  decision.bak = bakBefore;
  if (liveBefore.state === 'unavailable' || bakBefore.state === 'unavailable') {
    decision.reason = 'unavailable';
    return decision;
  }
  if (bakBefore.state !== 'file' || liveBefore.state === 'nonfile') {
    decision.reason = bakBefore.state === 'missing' ? 'missing_backup' : 'invalid_candidate';
    return decision;
  }
  try {
    assertLive();
    const logical = await transcriptSource.resolveTranscriptSource(livePath, { db, learnSiblingLength: false });
    assertLive();
    decision.logicalLiveState = logical.state;
    const options = { db, byteCap: CONVERSATION_SCAN_BYTE_CAP,
      onStatError: (filePath, error) => {
        if (filePath === livePath && liveBefore.state === 'missing'
          && error && (error.code === 'ENOENT' || error.code === 'ENOTDIR')) return;
        throw error;
      } };
    decision.eligible = claudeLiveTranscriptShouldRestore(livePath, bakPath, options);
    if (decision.eligible) decision.reason = 'eligible';
    else if (manifestBlocksBakCopy(livePath, { db })) decision.reason = 'manifest_owned';
    else decision.reason = transcriptHasConversation(bakPath, options) ? 'live_conversation' : 'backup_empty';
    assertLive();
  } catch (error) {
    _assertRestoreLive(assertLive, error);
    decision.eligible = false;
    decision.reason = 'unavailable';
    decision.logicalLiveState = 'unavailable';
  }
  decision.live = await _restoreFingerprint(livePath, assertLive);
  decision.bak = await _restoreFingerprint(bakPath, assertLive);
  if (decision.live.state === 'unavailable' || decision.bak.state === 'unavailable') {
    decision.eligible = false;
    decision.reason = 'unavailable';
  } else if (!sameRestoreFileFingerprint(liveBefore, decision.live) || !sameRestoreFileFingerprint(bakBefore, decision.bak)) {
    decision.eligible = false;
    decision.reason = 'changed';
  }
  return decision;
}

async function prepareClaudeRestoreBakCandidates(candidates, { db, assertLive = () => {} } = {}) {
  assertLive();
  if (!Array.isArray(candidates)) {
    throw Object.assign(new TypeError('Invalid restore backup candidates'), { code: 'CTM_RESTORE_PREPARATION_INVALID' });
  }
  if (candidates.length > 64) {
    throw Object.assign(new RangeError('Restore backup batch exceeds row limit'), { code: 'CTM_READ_POOL_PAGE_TOO_LARGE' });
  }
  const decisions = [];
  for (const candidate of candidates) {
    assertLive();
    decisions.push(await _prepareRestoreBakCandidate(candidate, db, assertLive));
    assertLive();
  }
  return decisions;
}





// Main applies a worker decision using current metadata only. No conversation/source reads here.
// Fingerprints detect observed changes; external provider writers remain outside this protocol.

// Synchronous recovery used by the interactive resume / attach paths. Returns
// { restored, reason }. The `.bak` is only ever read, never modified, so the
// operation stays reversible. A clobbered stub is preserved as a `.stub-<n>`
// sibling (best effort) so the overwrite can be inspected after the fact.
function restoreClaudeLiveTranscriptFromBak(jsonlPath, bakPath, opts = {}) {
  const live = _asString(jsonlPath);
  const bak = _asString(bakPath);
  if (!live || !bak) return { restored: false, reason: 'missing_paths' };
  if (manifestBlocksBakCopy(live)) return { restored: false, reason: 'manifest_owned' };
  const liveExisted = !!_existingFile(live);
  if (!claudeLiveTranscriptShouldRestore(live, bak)) {
    return { restored: false, reason: liveExisted ? 'live_ok' : 'no_source' };
  }
  if (liveExisted) {
    try {
      const stamp = typeof opts.now === 'number' ? opts.now : Date.now();
      fs.renameSync(live, `${live}.stub-${stamp}`);
    } catch { /* best effort — proceed to overwrite */ }
  }
  fs.copyFileSync(bak, live);
  return { restored: true, reason: liveExisted ? 'replaced_stub' : 'restored_missing' };
}

// The stored (DB) path plus its .jsonl.jsonl.bak sibling — resolvable with a
// couple of statSync calls, no directory listing.
function _directClaudeTranscriptCandidates(options = {}) {
  const stored = _asString(options.jsonlPath);
  const paths = [];
  if (stored) {
    _pushUnique(paths, stored);
    if (stored.endsWith('.jsonl')) _pushUnique(paths, stored + '.bak');
    if (stored.endsWith('.jsonl.bak')) _pushUnique(paths, stored.replace(/\.bak$/, ''));
  }
  return paths;
}

// The expensive fallback: list every <entry> dir looking
// for <resumeId>.jsonl[.bak]. Only worth paying for when the DB's stored path
// is missing or stale (moved project dir, DB row never got a jsonl_path, …).
function _scannedClaudeTranscriptCandidates(options = {}) {
  const { resumeId, homeDir, claudeConfigDir } = options;
  const paths = [];
  const id = _asString(resumeId);
  if (!id) return paths;

  const configDir = _asString(claudeConfigDir) || path.join(homeDir || homeDirectory() || '', '.claude');
  const projectsDir = path.join(configDir, 'projects');
  try {
    for (const entry of transcriptSource.listTranscriptRootEntriesSync(projectsDir)) {
      const dir = path.join(projectsDir, entry);
      _pushUnique(paths, path.join(dir, `${id}.jsonl`));
      _pushUnique(paths, path.join(dir, `${id}.jsonl.bak`));
    }
  } catch {
    // Missing is reported as a normal missing-transcript result.
  }
  return paths;
}

// Back-compat full candidate list (direct DB path first, then the readdirSync
// scan) — used only when CTM_LAUNCH_PLAN_CACHE=0 restores the earlier
// always-scan behavior.
function _candidateClaudeTranscriptPaths(options = {}) {
  const paths = _directClaudeTranscriptCandidates(options);
  for (const candidate of _scannedClaudeTranscriptCandidates(options)) _pushUnique(paths, candidate);
  return paths;
}

function _firstExistingClaudeTranscript(paths) {
  for (const candidate of paths) {
    const found = _existingFile(candidate);
    if (found) {
      found.restoreFromBak = candidate.endsWith('.jsonl.bak');
      return found;
    }
  }
  return null;
}

// A live `<id>.jsonl` that holds only metadata lines (an interrupted compaction or a park that wrote
// headers over a rotated transcript) is rejected by `claude --resume` with "No conversation found".
// When its `.bak` sibling carries the conversation, that backup is the resume source: reporting it
// with restoreFromBak makes the launch step rebuild the live file before spawning.
function _preferBakOverStub(found) {
  if (!found || found.restoreFromBak || !found.path.endsWith('.jsonl')) return found;
  if (transcriptHasConversation(found.path)) return found;
  const bak = _existingFile(`${found.path}.bak`);
  if (!bak || !transcriptHasConversation(bak.path)) return found;
  bak.restoreFromBak = true;
  return bak;
}

function findClaudeResumeTranscript(options = {}) {
  if (!_launchPlanCacheEnabled()) return _preferBakOverStub(_firstExistingClaudeTranscript(_candidateClaudeTranscriptPaths(options)));
  // The agent_sessions.jsonl_path column (options.jsonlPath, sourced from the
  // DB — see launch-plan-worker.js) is authoritative once it resolves via
  // statSync. The readdirSync scan over every <entry> dir
  // exists purely to recover from a missing/stale DB row, so it only runs when
  // the direct candidates all miss — never unconditionally, as before.
  const direct = _firstExistingClaudeTranscript(_directClaudeTranscriptCandidates(options));
  if (direct) return _preferBakOverStub(direct);
  return _preferBakOverStub(_firstExistingClaudeTranscript(_scannedClaudeTranscriptCandidates(options)));
}

// Claude Code's own policy is
// "resume where you launched from", so options.cwd leads the stored candidates. Normalized +
// de-duplicated. These are the only paths the project-dir match (rung b) encodes, because
// claudeProjectDirForCwd realpaths each one and lib/main-sync-io-baseline.json ratchets that count.
function _candidateCwds(options = {}) {
  const candidates = [];
  const row = options.agentRow || {};
  for (const value of [options.cwd, options.projectPath, row.project_path, row.cwd]) {
    const clean = normalizeCwd(value);
    if (clean && !candidates.includes(clean)) candidates.push(clean);
  }
  return candidates;
}

// (c) chain: every stored candidate, each followed by its agent-worktree project root (a deleted
// `<root>.claude|.memda/worktrees/<name>` cwd falls back to `<root>`), then $HOME as the last
// resort. Existence is the only test applied to these (no project-dir encoding, no realpath).
function _fallbackCwds(options = {}, stored = []) {
  const chain = [];
  const push = (value) => {
    const clean = normalizeCwd(value);
    if (clean && !chain.includes(clean)) chain.push(clean);
  };
  for (const value of stored) {
    push(value);
    push(parseAgentWorktreePath(value)?.projectRoot);
  }
  push(options.homeDir || homeDirectory() || '');
  return chain;
}

function _existingDirectory(dir, fsExists = fs.existsSync, fsStat = fs.statSync) {
  const clean = normalizeCwd(dir);
  if (!clean) return false;
  try {
    return !!fsExists(clean) && fsStat(clean).isDirectory();
  } catch {
    return false;
  }
}

function resolveClaudeResumeCwd(options = {}) {
  const transcriptPath = _asString(options.transcriptPath);
  const currentCwd = normalizeCwd(options.cwd);
  if (!transcriptPath || !currentCwd) {
    return { cwd: currentCwd, changed: false, reason: '' };
  }

  const transcriptProjectDir = normalizeCwd(path.dirname(transcriptPath));
  const projectOpts = {
    homeDir: options.homeDir,
    claudeConfigDir: options.claudeConfigDir,
  };
  const currentProjectDir = claudeProjectDirForCwd(currentCwd, projectOpts);
  if (samePath(currentProjectDir, transcriptProjectDir)) {
    return {
      cwd: currentCwd,
      changed: false,
      reason: '',
      transcriptProjectDir,
      cwdProjectDir: currentProjectDir,
    };
  }

  const fsExists = options.fsExists || fs.existsSync;
  const fsStat = options.fsStat || fs.statSync;
  const candidates = _candidateCwds(options);
  for (const candidate of candidates) {
    if (!_existingDirectory(candidate, fsExists, fsStat)) continue;
    const candidateProjectDir = claudeProjectDirForCwd(candidate, projectOpts);
    if (samePath(candidateProjectDir, transcriptProjectDir)) {
      return {
        cwd: candidate,
        changed: !samePath(candidate, currentCwd),
        reason: 'claude_project_transcript_match',
        transcriptProjectDir,
        cwdProjectDir: currentProjectDir,
        effectiveProjectDir: candidateProjectDir,
      };
    }
  }

  // (c): no candidate reproduces the transcript's project dir. Claude Code 2.1.299 resolves
  // `--resume <id>` from ANY cwd (documented cross-project lookup) and appends the new turns to
  // the original transcript, so the first EXISTING directory is a perfectly good launch cwd.
  // This is never a block: the retired cwd/project-mismatch card predicted a "No conversation
  // found" failure that the installed CLI does not produce.
  for (const candidate of _fallbackCwds(options, candidates)) {
    if (!_existingDirectory(candidate, fsExists, fsStat)) continue;
    return {
      cwd: candidate,
      changed: candidate !== currentCwd, // both normalized; no realpath on this path (sync-io ratchet)
      reason: 'claude_resume_cwd_fallback',
      transcriptProjectDir,
      cwdProjectDir: currentProjectDir,
    };
  }

  // (d): nothing in the candidate chain exists (a bare scratch dir, a wiped filesystem). The
  // launch proceeds from the original cwd and lib/launch-plan-worker.js raises its existing
  // `launch_cwd_unavailable` blockReason — still never a cwd/project mismatch block.
  return {
    cwd: currentCwd,
    changed: false,
    reason: 'claude_resume_cwd_unavailable',
    transcriptProjectDir,
    cwdProjectDir: currentProjectDir,
  };
}

// Shared CLI-resolvable check consumed by both the claude and codex
// branches below. Returns null when the CLI resolves; otherwise a full
// {ok:false, code, deterministic, ...} result ready to return as-is.
//
// The discovery layer may now answer
// `agent_cli_updating` — npm has the binary retired mid-reinstall. That is NOT deterministic
// (the caller waits it out and re-plans; see lib/agent-cli-update-wait.js), so the code and the
// determinism flag both come from the CLI result instead of being hardcoded here.
//
// The same seam carries `agent_disabled` — the user turned
// this host's agent off (lib/agent-cli-prefs.js). It is DETERMINISTIC (no wait-and-replan) and is
// refused before any process is spawned, so a resume of a turned-off agent fails fast and stays
// reversible: clearing the switch restores this exact path with no other change.
function _agentCliPreflight(agentType, resumeId, options) {
  const cli = isAgentCliAvailable(agentType, options.agentCliOpts);
  if (cli.ok) return null;
  const shortId = resumeId.slice(0, 8);
  return {
    ok: false,
    code: cli.code,
    deterministic: cli.code !== 'agent_cli_updating',
    resumeId,
    agentType,
    retiredSibling: cli.retiredSibling || '',
    message: `Cannot resume ${agentType} session ${shortId}: ${cli.message}`,
  };
}

function _validateCodexResumeTarget(options, resumeId) {
  const rolloutPath = _asString(options.codexRolloutPath);
  if (rolloutPath && !_existingFile(rolloutPath)) {
    const shortId = resumeId.slice(0, 8);
    const historyFields = _localHistoryFields(options);
    const message = historyFields.localHistory === 'removed'
      ? `Cannot resume Codex session ${shortId}: the local Codex rollout file ${_removedTranscriptSentence(historyFields)}`
      : `Cannot resume Codex session ${shortId}: the local Codex rollout file is missing. ` +
        `CTM can still show its cached conversation history, but Codex needs ` +
        `${rolloutPath} to resume. ` +
        `Start a new session from the cached history, or restore the missing rollout from backup.`;
    return {
      ok: false,
      code: 'missing_codex_rollout',
      deterministic: true,
      resumeId,
      rolloutPath,
      message,
      ...historyFields,
    };
  }

  const cliFailure = _agentCliPreflight('codex', resumeId, options);
  if (cliFailure) return cliFailure;

  return {
    ok: true,
    resumeId,
    rolloutPath: rolloutPath || undefined,
  };
}

function validateResumeTarget(options = {}) {
  const agentType = normalizeAgentType(options.agentType || options.provider || '');
  const resumeId = _asString(options.resumeId);
  if (!resumeId) return { ok: true };

  if (agentType === 'codex') return _validateCodexResumeTarget(options, resumeId);
  if (agentType !== 'claude') return { ok: true };

  const transcript = findClaudeResumeTranscript({
    resumeId,
    jsonlPath: options.jsonlPath || options.agentRow?.jsonl_path,
    homeDir: options.homeDir,
    claudeConfigDir: options.claudeConfigDir,
  });
  if (transcript) {
    const cwdResolution = resolveClaudeResumeCwd({
      ...options,
      transcriptPath: transcript.path,
    });
    const cliFailure = _agentCliPreflight('claude', resumeId, options);
    if (cliFailure) return cliFailure;

    return {
      ok: true,
      transcriptPath: transcript.path,
      transcriptSize: transcript.size,
      transcriptModifiedAt: transcript.modifiedAt,
      restoreFromBak: !!transcript.restoreFromBak,
      effectiveCwd: cwdResolution.changed ? cwdResolution.cwd : undefined,
      cwdChanged: !!cwdResolution.changed,
      cwdChangeReason: cwdResolution.reason || '',
      transcriptProjectDir: cwdResolution.transcriptProjectDir || '',
      cwdProjectDir: cwdResolution.cwdProjectDir || '',
    };
  }

  const storedPath = _asString(options.jsonlPath || options.agentRow?.jsonl_path);
  const shortId = resumeId.slice(0, 8);
  const historyFields = _localHistoryFields(options);
  const message = historyFields.localHistory === 'removed'
    ? `Cannot resume Claude session ${shortId}: the local Claude transcript file ${_removedTranscriptSentence(historyFields)}`
    : `Cannot resume Claude session ${shortId}: the local Claude transcript file is missing. ` +
      `CTM can still show its cached conversation history, but Claude Code needs ` +
      `~/.claude/projects/<project>/${resumeId}.jsonl to resume. ` +
      `Start a new session from the cached history, or restore the missing transcript from backup.`;
  return {
    ok: false,
    code: 'missing_claude_transcript',
    deterministic: true,
    resumeId,
    storedPath,
    message,
    ...historyFields,
  };
}

module.exports = {
  applyClaudeRestoreBakDecision,
  prepareClaudeRestoreBakCandidates,
  readRestoreFileFingerprint,
  sameRestoreFileFingerprint,
  findClaudeResumeTranscript,
  resolveClaudeResumeCwd,
  validateResumeTarget,
  transcriptHasConversation,
  claudeLiveTranscriptShouldRestore,
  restoreClaudeLiveTranscriptFromBak,
  withTrashLocation,
  // Exported so the exact sentence is pinned by a unit test instead of only by the
  // message it is embedded in.
  _removedTranscriptSentence,
  withResumeRung,
  recheckResumeBlockedRecord,
  MISSING_TRANSCRIPT_CODES,
};
