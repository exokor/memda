const S = require('../state');
const wsOutbound = require('./01-ws-outbound');
const handleMemda = require('./04-handle-memda');
const pdbOwner = require('./05-db-owner');
const runCtm = require('./06-run-ctm');
const notifyConversation = require('./09-notify-conversation');
const loadMessages = require('./23-load-messages');
const sessionSearch = require('./24-session-search');
const waitState = require('./30-wait-state');
const { isTombstoned } = require('../../lib/tombstone-orphan-reconciler');
// The in-flight DELETE fence marked by DELETE /api/session (server/parts/23-load-messages.js
// #apiDeleteSession). The owner read just below is a main-thread snapshot that still shows the
// pre-delete row while that delete is uncommitted on the db-owner worker; without this check the
// owner-branch upsert would be queued behind the delete and re-insert the ctm_sessions row after the
// API already replied 200. See lib/session-delete-fence.js for the full race and the ordering proof.
const { isSessionDeleting } = require('../../lib/session-delete-fence');
const fs = require('fs');
const path = require('path');
const os = require('os');
const { resolveTitleView, membershipForRow } = require('../../lib/session-title/policy');
const projectRowsFlight = require('../../lib/project-rows-flight');

// The ONE reader of the `/api/projects` rows (lib/project-rows-flight.js): one shared
// worktree-worker read behind a short TTL, so the local UI, /api/path-suggest and the repo-trust
// card cannot each queue their own full `~/.claude/projects` decode on the worker's serial lane
// (which is what a flood of concurrent callers used to grow without bound until the worker's fixed
// heap cap killed the lane). Built lazily from this file's own `runCtm` + `readClaudeProjectEntries`
// so init/13's `listProjectRoots` shares the same instance through `projectPathsForDir`.
let _projectRowsFlight = null;
function getProjectRowsFlight() {
  if (!_projectRowsFlight) {
    _projectRowsFlight = projectRowsFlight.createProjectRowsFlight({
      run: (payload, options) => runCtm._runWorktreeWorkerOp('projectRows', payload, options),
      readEntries: (dir) => readClaudeProjectEntries(dir),
    });
  }
  return _projectRowsFlight;
}

// The registered project roots (the rows' `path` values) for `dir`, shared with every other reader.
async function projectPathsForDir(dir) {
  return await getProjectRowsFlight().projectPaths(dir);
}

function apiGetProjects(req, res) {
  const claudeProjectsDir = path.join(S.serverConfig.HOME, '.claude', 'projects');

  const send = (projects) => {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(projects));
  };

  if (fs.existsSync(claudeProjectsDir)) {
    // The naive `entry.replace(/-/g, '/')`
    // decode used to name a path that does not exist for most entries (Claude encodes EVERY
    // non-alphanumeric character as '-'), and every row was listed regardless. The lossless decode,
    // the existence stat, the gate-scratch filter and the normalized origin key all run in ONE
    // worktree-worker op now — never on main. Row shape is unchanged:
    // {id, path, exists, gitRemoteKey}, with `exists` always true because a missing path is dropped.
    getProjectRowsFlight().projectRows(claudeProjectsDir)
      .then(({ rows } = {}) => send(Array.isArray(rows) ? rows : []), (error) => {
        console.warn('[api/projects] project row decode failed:', error?.message || error);
        res.writeHead(503, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: false, error: 'projects_unavailable' }));
      });
    return;
  }

  // No ~/.claude/projects at all: today's empty answer, no worker round trip.
  send([]);
}

async function apiPathStatus(req, res) {
  let body;
  try {
    body = await handleMemda.readJsonRequestBody(req, { limitBytes: 128 * 1024 });
  } catch (error) {
    const status = error && error.message === 'request_body_too_large' ? 413 : 400;
    return handleMemda.sendJsonResponse(res, status, { ok: false, error: status === 413 ? 'payload_too_large' : 'invalid_json' });
  }
  if (!Array.isArray(body && body.paths)) {
    return handleMemda.sendJsonResponse(res, 400, { ok: false, error: 'paths_required' });
  }
  if (body.paths.length > S.HOST_PATH_STATUS_LIMIT) {
    return handleMemda.sendJsonResponse(res, 400, { ok: false, error: 'too_many_paths', limit: S.HOST_PATH_STATUS_LIMIT });
  }
  const paths = await S.inspectHostPaths(body.paths, { limit: S.HOST_PATH_STATUS_LIMIT });
  return handleMemda.sendJsonResponse(res, 200, { ok: true, paths });
}

// The allowed roots for /api/path-suggest are HOME plus every
// registered project root — the SAME rows GET /api/projects returns, read through the
// same worktree-worker op, so the two can never disagree about what a "project" is.
// The rows are cached briefly: the picker calls this on every keystroke and a worker
// round trip per keystroke is not worth it. A failed read is `[]` (HOME still limits).
const PATH_SUGGEST_ROOTS_TTL_MS = 30 * 1000;
let _pathSuggestRootsCache = { at: 0, roots: null };

async function _pathSuggestProjectPaths() {
  const claudeProjectsDir = path.join(S.serverConfig.HOME, '.claude', 'projects');
  if (!fs.existsSync(claudeProjectsDir)) return [];
  try {
    return await getProjectRowsFlight().projectPaths(claudeProjectsDir);
  } catch (error) {
    console.warn('[api/path-suggest] project roots unavailable:', (error && error.message) || error);
    return [];
  }
}

async function resolvePathSuggestRoots(home, pathSuggest, options = {}) {
  if (Array.isArray(options.roots)) return pathSuggest.normalizeRoots(options.roots, _realpathOrNull);
  if (_pathSuggestRootsCache.roots && (Date.now() - _pathSuggestRootsCache.at) < PATH_SUGGEST_ROOTS_TTL_MS) {
    return _pathSuggestRootsCache.roots;
  }
  const projectPaths = Array.isArray(options.projectPaths) ? options.projectPaths : await _pathSuggestProjectPaths();
  const roots = pathSuggest.normalizeRoots([home, ...projectPaths], _realpathOrNull);
  _pathSuggestRootsCache = { at: Date.now(), roots };
  return roots;
}

function _realpathOrNull(target) {
  try { return fs.realpathSync(target); } catch { return null; }
}

// Live filesystem folder autocomplete for the New-Session path picker. Given the
// partial path the user has typed, list the matching real subdirectories of its
// parent so a folder you've never opened a session in still surfaces (e.g. "~/tr"
// -> "~/travel"). Read-only, dirs-only, bounded; the picker also renders a
// "create folder" affordance from `typedExists:false` (the dir is mkdir'd at create).
//
// Listing is limited to HOME + the registered project roots (the sink, not the
// parser, is the filesystem access — see lib/path-suggest.js `suggestPaths`). `browse=1`
// lifts the limit for one explicit owner action in the picker ("Browse elsewhere…"); the
// route is already authorized, this only narrows what a normal request may enumerate.
// `options.roots` / `options.projectPaths` are the test seams (injected roots).
async function apiPathSuggest(req, res, url, options = {}) {
  const home = S.serverConfig.HOME || '';
  const q = (url.searchParams.get('q') || '');
  const browse = /^(?:1|true|yes|on)$/i.test(String(url.searchParams.get('browse') || ''));
  const pathSuggest = options.pathSuggest || require('../../lib/path-suggest');
  const roots = browse ? null : await resolvePathSuggestRoots(home, pathSuggest, options);
  const payload = pathSuggest.suggestPaths({
    query: q,
    home,
    roots,
    realpath: options.realpath || _realpathOrNull,
    fs: options.fs || fs,
  });
  res.writeHead(200, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify({ ok: true, ...payload }));
}

function encodeProjectEntry(cwd) {
  // Match Claude Code's encoding EXACTLY: every non-alphanumeric char → '-'
  // (so /Users/example/.claude/foo → -Users-example--claude-foo, and a dot embedded in a
  // segment like a "first.last" username → '-', not left as-is).
  // Single source of truth in lib/resume-cwd.js (encodeClaudeProjectSegment),
  // shared with the resume preflight so prediction and validation never diverge.
  return S.encodeClaudeProjectSegment(cwd);
}

function canonicalizeClaudeProjectPath(cwd) {
  const resolved = path.resolve(cwd || S.serverConfig.HOME || '.');
  try {
    // Claude Code records the kernel-resolved cwd in JSONL metadata on macOS
    // (/tmp -> /private/tmp). Use the same path only for Claude project-entry
    // prediction; keep the original cwd for UI labels and process launch.
    return fs.realpathSync(resolved);
  } catch {
    return resolved;
  }
}

function encodeClaudeProjectEntry(cwd) {
  return encodeProjectEntry(canonicalizeClaudeProjectPath(cwd));
}

function claudeProjectDirForCwd(cwd) {
  return path.join(S.serverConfig.HOME, '.claude', 'projects', encodeClaudeProjectEntry(cwd));
}

function readClaudeProjectEntries(claudeProjectsDir, options) {
  const dir = path.resolve(claudeProjectsDir || path.join(S.serverConfig.HOME, '.claude', 'projects'));
  const mode = options && options.withFileTypes ? 'dirents' : 'names';
  const entries = S._claudeProjectsReaddirFlight.runSync(`${mode}:${dir}`, () => fs.readdirSync(dir, options));
  return Array.isArray(entries) ? entries.slice() : [];
}

function _claudeEffectiveFileMeta(filePath, liveSize, opts = {}) {
  return S.effectiveFileMeta(filePath, liveSize, {
    compactBakSizeCache: S._serverCompactBakSizeCache,
    statPath: S.claudeDesktopSessions.sourcePathForStat(filePath || ''),
    forceBakStat: !!opts.forceBakStat, offlineOnly: true,
  });
}

async function _handleClaudeWatcherNew(evt) {
  const { provider, filePath, projectDir, projectEntry, sessionId, birthtimeMs } = evt;
  if (provider && provider !== 'claude') return;
  const token = {};
  S._claudeWatcherMetadataTokens.set(filePath, token);
  const currentMetadata = () => S._claudeWatcherMetadataTokens.get(filePath) === token;
  try {
    const db = S.dbModule.getDomainDb('core');
    const indexedOwner = (agentId) => db.prepare('SELECT agent_session_id, ctm_session_id FROM agent_sessions WHERE agent_session_id = ?').get(agentId)?.ctm_session_id || '';
    const owner = indexedOwner(sessionId);
    // A DELETE for this row is in flight on this thread, so the snapshot read above still
    // shows the pre-delete agent_sessions row. Posting the owner link now would queue it BEHIND that
    // delete on the db-owner worker and re-insert the ctm_sessions row after the API replied 200 --
    // the row must stay deleted. The read and this check are one synchronous block, so they order
    // totally against the route's own mark+post block (lib/session-delete-fence.js).
    if (owner && isSessionDeleting(owner)) {
      console.log(`[jsonl-watcher] skip id=${String(owner).slice(0, 8)} reason=delete-in-flight`);
      return;
    }
    // Every early return between here and the owner's upsert drops that row's
    // transcript link silently. Name each skip so a missing link is diagnosable.
    const linkSkipped = (reason) => {
      if (!owner) return;   // only an owner (claimed) row has a link to lose
      console.log(`[jsonl-watcher] link-skipped id=${String(sessionId).slice(0, 8)} reason=${reason}`);
      wsOutbound.recordSessionDiagnostic(owner, 'transcript-link-skipped', { reason, filePath: String(filePath || '') });
    };
    // The link is an identity fact known before the observation — filePath + owner.
    // Write it first so an early return below (superseded / owner-changed / observation-null)
    // can no longer drop the row's transcript link. projectPath is deliberately omitted here:
    // upsertSession COALESCEs an empty project_path, so the metadata write below still owns it
    // (and this stays free of the decode path).
    if (owner) {
      await S.dbModule.upsertSession(owner, { agentSessionId: sessionId, provider: 'claude',
        jsonlPath: filePath, hostname: S.HOSTNAME });
    }
    const collect = () => {
      const candidates = [];
      for (const [id, session] of S.sessions) {
        if (session.type === 'memda' || S.detectAgentType(session.cmd || '') !== 'claude'
            || session._claudeSessionId || !session.ptyProcess) continue;
        if (projectEntry !== encodeClaudeProjectEntry(session.cwd || '') && projectDir !== (session._claudeProjectDir || '')) continue;
        const diff = Math.abs(birthtimeMs - session.createdAt);
        if (diff < 120000) candidates.push({ id, session, diff });
      }
      return candidates;
    };
    const candidates = owner ? [] : collect();
    const capture = (session) => ({ provider: session._providerId, agent: session._claudeSessionId,
      resume: session._providerResumeId, generation: Number(session._launchPlanGeneration || 0), cmd: session.cmd,
      cwd: session.cwd, createdAt: session.createdAt, pty: session.ptyProcess, projectDir: session._claudeProjectDir });
    const matches = (id, session, fence) => S.getSession(id) === session && session._providerId === fence.provider
      && session._claudeSessionId === fence.agent && session._providerResumeId === fence.resume
      && Number(session._launchPlanGeneration || 0) === fence.generation && session.cmd === fence.cmd
      && session.cwd === fence.cwd && session.createdAt === fence.createdAt && session.ptyProcess === fence.pty
      && session._claudeProjectDir === fence.projectDir;
    const fences = candidates.map((candidate) => capture(candidate.session));
    const prepared = await S._mainTranscriptReads.observeClaudeWatcher({
      items: [{ filePath, sessionId, projectEntry, projectDir }],
      watcher: { kind: owner ? 'claimed' : 'new', candidates: candidates.map(({ id, session }) => ({
        ctmSessionId: id, cwd: session.cwd || '', createdAt: session.createdAt,
      })) },
    });
    if (!prepared) { linkSkipped('observation-null'); return; }
    if (indexedOwner(sessionId) !== owner) { linkSkipped('owner-changed'); return; }
    const { observation, projectPath, parsed } = prepared;
    const metadata = () => currentMetadata() ? {
      fileSize: observation.fileSize, compactBakSize: observation.compactBakSize, modifiedAt: observation.modifiedAt,
    } : {};
    const seedBak = () => {
      if (currentMetadata()) S._serverCompactBakSizeCache.seed(new Map([[observation.bak.path, observation.bak]]));
    };
    if (owner) {
      if (!currentMetadata()) { linkSkipped('superseded'); return; }
      await S.dbModule.upsertSession(owner, { agentSessionId: sessionId, provider: 'claude', projectPath,
        jsonlPath: filePath, ...metadata(), hostname: S.HOSTNAME });
      seedBak();
      return;
    }
    const freshCandidates = collect();
    if (freshCandidates.length !== candidates.length || candidates.some((candidate, index) =>
      freshCandidates[index]?.id !== candidate.id || freshCandidates[index]?.session !== candidate.session
        || !matches(candidate.id, candidate.session, fences[index]))) return;
    if (candidates.length) {
      const verified = candidates.filter((candidate) => observation.verifiedCandidateIds.includes(candidate.id));
      const pool = verified.length ? verified : candidates;
      const chosen = pool.reduce((a, b) => a.diff <= b.diff ? a : b);
      if (candidates.length > 1 && !verified.length) {
        console.log(`[watcher] WARN: ${candidates.length} candidates for ${sessionId.slice(0,8)} — none verified, using closest by createdAt diff`);
      }
      const fence = fences[candidates.indexOf(chosen)];
      // Atomic admission precedes every live/startup mutation. A refused claim never clears
      // a newer mapping belonging to another lifetime.
      await S.dbModule.upsertSession(chosen.id, { agentSessionId: sessionId, projectEntry, projectPath,
        jsonlPath: filePath, ...metadata() });
      if (!matches(chosen.id, chosen.session, fence)) return;
      chosen.session._claudeSessionId = sessionId;
      chosen.session._claudeProjectDir = projectDir;
      if (chosen.session._resumeCheckTimer) { clearTimeout(chosen.session._resumeCheckTimer); chosen.session._resumeCheckTimer = null; }
      const published = capture(chosen.session);
      await S.dbModule.updateStartupTaskClaudeSession(chosen.id, sessionId, projectDir);
      if (!matches(chosen.id, chosen.session, published)) return;
      seedBak();
      waitState.broadcastToAll({ type: 'agent-linked', ctmSessionId: chosen.id, agentSessionId: sessionId });
      if (S._sessionStream) S._sessionStream.linkSession(chosen.id, sessionId, filePath);
      // The one-shot SDK title fill is deleted — the agent's own name arrives with the transcript ingest.
      return;
    }
    if (!parsed) return;
    const predecessor = observation.predecessorAgentId;
    const stitchedToCtmId = predecessor ? indexedOwner(predecessor) : '';
    const targetId = stitchedToCtmId || sessionId;
    // Never re-create a session a DELETE durably tombstoned. deleteCtmSession writes
    // core.db's ctm_session_tombstones in the SAME transaction as the ctm_sessions delete
    // (lib/delete-ctm-session-saga.js#deleteCoreDomainRows), but a non-primary instance
    // deliberately KEEPS the transcript files, so this debounced file-new fires
    // ~fs-watcher DEBOUNCE_MS after the delete and would otherwise re-insert the very row the
    // delete just removed -- the "a concurrent writer resurrects a deleted row" defect. Checked
    // only on the CREATE branch: the owner/candidate branches above target a ctm id that still
    // has a live agent_sessions row, which a delete has already cascaded away.
    if (isTombstoned(db, targetId)) {
      console.log(`[jsonl-watcher] skip id=${String(targetId).slice(0, 8)} reason=durably-deleted-session`);
      return;
    }
    // Never re-create a session whose DELETE is in flight. The route marks the id for the
    // whole owner-routed cascade (server/parts/23-load-messages.js#apiDeleteSession); the read here
    // and that mark are each one synchronous block on the main thread, so they order totally
    // (lib/session-delete-fence.js). Like the owner branch above, this closes the window a
    // main-thread tombstone read cannot see while the delete is uncommitted on the db-owner worker.
    if (isSessionDeleting(targetId)) {
      console.log(`[jsonl-watcher] skip id=${String(targetId).slice(0, 8)} reason=delete-in-flight`);
      return;
    }
    const targetSession = S.getSession(targetId) || null;
    const targetFence = targetSession ? capture(targetSession) : null;
    await S.dbModule.upsertSession(targetId, {
      agentSessionId: sessionId, projectEntry, projectPath, cwd: parsed.cwd || projectPath,
      ...(stitchedToCtmId ? {} : { title: parsed.title || '' }), jsonlPath: filePath, ...metadata(),
      firstMessage: parsed.firstMessage || '', provider: parsed.agent || 'claude', model: parsed.modelId || '',
      gitBranch: parsed.gitBranch || '', slug: parsed.slug || '', userMsgCount: parsed.userMsgCount || 0, hostname: os.hostname(),
    });
    // The claim already committed, but its receipt can outlive the indexed predecessor/new
    // agent ownership or target tab. Do not publish effects into that superseding lifetime.
    if ((S.getSession(targetId) || null) !== targetSession
        || (targetSession && !matches(targetId, targetSession, targetFence))
        || indexedOwner(sessionId) !== targetId
        || (predecessor && indexedOwner(predecessor) !== stitchedToCtmId)) return;
    seedBak();
    if (stitchedToCtmId) {
      console.log(`[jsonl-watcher] Stitched compact-continuation ${sessionId.slice(0,8)} → ctm ${stitchedToCtmId.slice(0,8)}`);
      waitState.broadcastToAll({ type: 'agent-linked', ctmSessionId: stitchedToCtmId, agentSessionId: sessionId, stitched: true });
      if (S._sessionStream) S._sessionStream.linkSession(stitchedToCtmId, sessionId, filePath);
    }
    // No title fill here — the continuation's own ingest resolves the predecessor's row as owner.
  } catch (error) {
    console.error('[jsonl-watcher] Error handling new file:', error.message);
  } finally {
    if (currentMetadata()) S._claudeWatcherMetadataTokens.delete(filePath);
  }
}

async function _handleClaudeWatcherChange(evt, transcriptDeltaCoalescer) {
  const { provider, filePath, sessionId, size, mtimeMs } = evt;
  if (provider && provider !== 'claude') return;
  const token = {};
  S._claudeWatcherMetadataTokens.set(filePath, token);
  const currentMetadata = () => S._claudeWatcherMetadataTokens.get(filePath) === token;
  try {
    const mtime = new Date(mtimeMs).toISOString();
    const db = S.dbModule.getDomainDb('core');
    let didShrink = false;
    let previous = null;
    try {
      previous = db.prepare('SELECT file_size, compact_bak_size, jsonl_path FROM agent_sessions WHERE agent_session_id = ?').get(sessionId);
      const priorSize = S.previousJsonlSizeForShrink(previous);
      didShrink = !!(previous && priorSize && size < priorSize);
    } catch { /* metadata lookup failure retains the existing non-shrink policy */ }
    // Re-link on every file-change while the row has no link. A file-change is proof
    // the transcript exists, so an unlinked row is repaired here even if its file-new was dropped.
    const relink = previous && !String(previous.jsonl_path || '').trim() ? filePath : '';
    const statPath = S.claudeDesktopSessions.sourcePathForStat(filePath);
    if (didShrink) S._serverCompactBakSizeCache.clear(filePath, statPath);
    if (S._serverCompactBakSizeCache.peekFresh(filePath, statPath) === undefined) {
      const bakPath = S.compactBakPathFor(statPath);
      const stats = await S._mainTranscriptReads.statPaths([bakPath]);
      if (!currentMetadata()) return;
      const bak = stats?.get(bakPath);
      if (!bak || bak.state === 'error' || typeof bak.exists !== 'boolean'
          || !Number.isFinite(bak.size) || bak.size < 0) return;
      S._serverCompactBakSizeCache.seed(stats);
    }
    if (!currentMetadata()) return;
    const fileMeta = _claudeEffectiveFileMeta(filePath, size || 0);
    await runCtm._runCtmDbWorkerOp('updateAgentSessionFileMetadata', {
      sessionId, fileSize: fileMeta.fileSize, compactBakSize: fileMeta.compactBakSize, modifiedAt: mtime, jsonlPath: relink,
    });
    if (!currentMetadata()) return;
    // A no-jsonl-path park is the exact debt this write resolves — but only when the
    // row now has a link (just written, or already present). Other park causes stay parked.
    const debt = S._conversationFreshnessDebt.get(sessionId);
    if (debt && debt.parked === true && /no-jsonl-path|E_NO_JSONL_PATH/.test(String(debt.cause || ''))
        && (relink || String(previous?.jsonl_path || '').trim())) pdbOwner._clearConversationFreshnessDebt(sessionId);
    S.publishWatcherFileChange({ sourceId: sessionId, ctmSessionId: sessionId, fileSize: fileMeta.fileSize,
      mtimeMs: Number(mtimeMs || 0) });
    if (didShrink && filePath && fileMeta.compactBakSize > 0) {
      void notifyConversation.requestTargetedConversationImport(sessionId, 'jsonl-post-compact-repair', { cursorOnly: false, priority: 'low' })
        .catch(() => { /* next watcher/catchup pass retries compact repair */ });
    } else if (filePath && sessionId) {
      if (S._eventDeltaOffthreadEnabled) transcriptDeltaCoalescer.request(filePath, { sessionId, provider: 'claude', reason: 'jsonl-file-change' });
      else void notifyConversation.requestTargetedConversationImport(sessionId, 'jsonl-file-change').catch(() => { /* next event retries import */ });
    }
  } catch (error) {
    console.error('[jsonl-watcher] file-change update error:', error.message);
  } finally {
    if (currentMetadata()) S._claudeWatcherMetadataTokens.delete(filePath);
  }
}

async function apiListRules(req, res) {
  const rules = [];
  const home = S.serverConfig.HOME;
  const globalRules = path.join(home, '.claude', 'CLAUDE.md');
  rules.push({
    type: 'global', path: globalRules,
    label: '~/.claude/CLAUDE.md',
    exists: fs.existsSync(globalRules),
    project: 'Global',
  });

  // Scan projects for CLAUDE.md files
  const claudeProjectsDir = path.join(home, '.claude', 'projects');
  if (fs.existsSync(claudeProjectsDir)) {
    const items = [];
    for (const entry of readClaudeProjectEntries(claudeProjectsDir)) {
      const entryDir = path.join(claudeProjectsDir, entry);
      if (!fs.statSync(entryDir).isDirectory()) continue;
      items.push({ projectEntry: entry, projectDir: entryDir });
    }
    let projects;
    try { projects = await S._mainTranscriptReads.prepareProjectEntries(items); }
    catch (error) {
      res.writeHead(503, { 'Content-Type': 'application/json', 'Retry-After': '2' });
      res.end(JSON.stringify({ error: error.message, code: 'READ_POOL_UNAVAILABLE' }));
      return;
    }
    for (const { projectEntry: entry, projectPath } of projects) {
      const entryDir = path.join(claudeProjectsDir, entry);
      const projectExists = fs.existsSync(projectPath);
      const shortPath = projectPath.replace(home, '~');
      const projectName = path.basename(projectPath);

      // Skip orphaned projects where the decoded path doesn't exist on disk
      if (!projectExists) continue;

      // User rules: ~/.claude/projects/<entry>/CLAUDE.md
      const userRules = path.join(entryDir, 'CLAUDE.md');
      rules.push({
        type: 'project-user', path: userRules,
        label: `.claude/projects/.../CLAUDE.md`,
        exists: fs.existsSync(userRules),
        project: projectName, projectPath: shortPath,
      });

      // Project root: <projectPath>/CLAUDE.md
      const rootRules = path.join(projectPath, 'CLAUDE.md');
      if (fs.existsSync(rootRules)) {
        rules.push({
          type: 'project-root', path: rootRules,
          label: `CLAUDE.md`,
          exists: true,
          project: projectName, projectPath: shortPath,
        });
      }

      // Project .claude: <projectPath>/.claude/CLAUDE.md
      const dotRules = path.join(projectPath, '.claude', 'CLAUDE.md');
      if (fs.existsSync(dotRules)) {
        rules.push({
          type: 'project-dot', path: dotRules,
          label: `.claude/CLAUDE.md`,
          exists: true,
          project: projectName, projectPath: shortPath,
        });
      }
    }
  }

  res.writeHead(200, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify(rules));
}

function isValidRulesPath(filePath) {
  if (!filePath || path.basename(filePath) !== 'CLAUDE.md') return false;
  const resolved = path.resolve(filePath);
  const home = S.serverConfig.HOME;
  // Only allow paths under home directory
  if (!resolved.startsWith(home + '/') && resolved !== home) return false;
  return true;
}

function apiGetRules(req, res, url) {
  const filePath = url.searchParams.get('path');
  if (!isValidRulesPath(filePath)) {
    res.writeHead(400, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: 'Invalid path' }));
    return;
  }
  let content = '';
  if (fs.existsSync(filePath)) {
    content = fs.readFileSync(filePath, 'utf8');
  }
  res.writeHead(200, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify({ path: filePath, content }));
}

function apiPutRules(req, res) {
  let body = '';
  req.on('data', chunk => { body += chunk; if (body.length > 1024 * 1024) { req.destroy(); return; } });
  req.on('end', async () => {
    try {
      const { path: filePath, content } = JSON.parse(body);
      if (!isValidRulesPath(filePath)) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'Invalid path' }));
        return;
      }
      const dir = path.dirname(filePath);
      if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(filePath, content);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true }));
    } catch (e) {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: e.message }));
    }
  });
}

function isCtmInternalSession(firstMessage) {
  if (!firstMessage) return false;
  return S.CTM_PROMPT_PATTERNS.some(re => re.test(firstMessage));
}

function isSyntheticModelName(model) {
  return typeof model === 'string' && /^<[^>]+>$/.test(model.trim());
}

function inferModelProviderFromId(model) {
  if (!model || isSyntheticModelName(model)) return '';
  if (model.startsWith('claude-')) return 'anthropic';
  if (model.startsWith('codex-')) return 'openai';
  if (model.startsWith('gemini-')) return 'google';
  if (model.startsWith('deepseek-')) return 'deepseek';
  if (model.startsWith('kimi-') || model.startsWith('moonshot-')) return 'moonshot';
  if (model.startsWith('glm-')) return 'zai';
  if (model.startsWith('gpt-') || model.startsWith('o1-') || model.startsWith('o3-') || model.startsWith('o4-')) return 'openai';
  return 'unknown';
}


function statSessionFileInfo(filePath, fileStats) {
  if (!filePath) return { filePath: '', fileSize: 0, modifiedAt: '' };
  const st = fileStats instanceof Map ? fileStats.get(filePath) : null;
  if (!st || !st.exists || st.state === 'error') return { filePath: '', fileSize: 0, modifiedAt: '' };
  return {
    filePath, fileSize: st.size || 0,
    modifiedAt: new Date(Math.round(st.mtimeMs)).toISOString(),
    _stat: { size: st.size || 0, mtimeMs: st.mtimeMs },
  };
}

function dbRowFileInfo(row, fileStats) {
  const statInfo = statSessionFileInfo(row && row.jsonl_path, fileStats);
  return {
    filePath: statInfo.filePath || (row && row.jsonl_path) || '',
    fileSize: statInfo.fileSize || (row && row.file_size) || 0,
    modifiedAt: statInfo.modifiedAt || (row && row.modified_at) || '',
    _stat: statInfo._stat, // present only when the file was freshly stat'd
  };
}

function dbRowCachedFileInfo(row) {
  return {
    filePath: (row && row.jsonl_path) || '',
    fileSize: (row && row.file_size) || 0,
    modifiedAt: (row && row.modified_at) || '',
  };
}

function dbRowAgentSessionIds(row) {
  const ids = [];
  const add = (value) => {
    const clean = String(value || '').trim();
    if (clean && !ids.includes(clean)) ids.push(clean);
  };
  if (Array.isArray(row?.agent_session_ids)) {
    for (const id of row.agent_session_ids) add(id);
  } else if (typeof row?.agent_session_ids === 'string') {
    for (const id of row.agent_session_ids.split(',')) add(id);
  }
  add(row?.agent_session_id);
  return ids;
}

function _providerChildThreadFields(row) {
  const threadSource = String(row?.thread_source || row?.threadSource || '').trim().toLowerCase();
  const parentAgentSessionId = String(
    row?.parent_agent_session_id
    || row?.parentAgentSessionId
    || row?.parent_thread_id
    || row?.parentThreadId
    || ''
  ).trim();
  return { threadSource, parentAgentSessionId };
}

function _isProviderChildAgentRow(row) {
  const { threadSource, parentAgentSessionId } = _providerChildThreadFields(row);
  return !!parentAgentSessionId && threadSource === 'subagent';
}

function _isProviderChildSessionRow(row) {
  const agents = Array.isArray(row?.agent_sessions) ? row.agent_sessions : [];
  if (agents.length > 0) return agents.every(_isProviderChildAgentRow);
  return _isProviderChildAgentRow(row);
}

function _apiAgentSessionFromDbRow(agent, parentRow, options = {}) {
  const fileInfo = options.useFileStats === false ? dbRowCachedFileInfo(agent) : dbRowFileInfo(agent, options.fileStats);
  const projectPath = agent?.project_path || parentRow?.project_path || parentRow?.cwd || '';
  const provider = S.normalizeAgentType(agent?.provider || parentRow?.provider || '') || agent?.provider || parentRow?.provider || '';
  const model = agent?.model || '';
  const lastMessageAt = agent?.last_message_at || '';
  return {
    agentSessionId: agent?.agent_session_id || '',
    providerResumeId: agent?.provider_resume_id || '',
    ctmSessionId: agent?.ctm_session_id || parentRow?.id || '',
    provider,
    agent: provider,
    project: projectPath,
    projectEntry: projectPath ? encodeProjectEntry(projectPath) : '',
    jsonlPath: agent?.jsonl_path || '',
    firstMessage: agent?.first_message || '',
    userMsgCount: agent?.user_msg_count || 0,
    fileSize: fileInfo.fileSize,
    modifiedAt: fileInfo.modifiedAt || agent?.modified_at || '',
    fileModifiedAt: fileInfo.modifiedAt || '',
    lastMessageAt,
    lastActivityAt: lastMessageAt,
    hostname: agent?.hostname || '',
    model,
    modelProvider: agent?.model_provider || inferModelProviderFromId(model),
    modelSelected: agent?.model_selected || '', modelSource: agent?.model_source || '', modelObservedAt: Number(agent?.model_observed_at) || 0, modelLastTurn: agent?.model_last_turn || '',
    gitBranch: agent?.git_branch || '',
    slug: agent?.slug || '',
    threadSource: agent?.thread_source || '',
    parentAgentSessionId: agent?.parent_agent_session_id || '',
    agentNickname: agent?.agent_nickname || '',
    agentRole: agent?.agent_role || '',
    createdAt: agent?.created_at || '',
    updatedAt: agent?.updated_at || '',
  };
}

function _apiAgentSessionsFromDbRow(row, options = {}) {
  return (row?.agent_sessions || [])
    .map(agent => _apiAgentSessionFromDbRow(agent, row, options))
    .filter(agent => agent.agentSessionId);
}

function _apiAgentSessionIds(agentSessions) {
  const ids = [];
  for (const agent of agentSessions || []) {
    const id = agent?.agentSessionId || agent?.agent_session_id || agent?.sessionId || '';
    if (id && !ids.includes(id)) ids.push(id);
  }
  return ids;
}

function _primaryApiAgentSession(row, agentSessions) {
  if (!agentSessions || agentSessions.length === 0) return null;
  const primaryId = row?.agent_session_id || '';
  return agentSessions.find(agent => agent.agentSessionId === primaryId) || agentSessions[0];
}

function _recentSessionFromDbRow(row, options = {}) {
  const agentSessions = _apiAgentSessionsFromDbRow(row, options);
  const primaryAgent = _primaryApiAgentSession(row, agentSessions);
  const fileInfo = options.useFileStats === false ? dbRowCachedFileInfo(row) : dbRowFileInfo(row, options.fileStats);
  const projectPath = row?.project_path || row?.cwd || primaryAgent?.project || '';
  // The ONE resolver replaces the deleted db-module copy.
  const titleView = resolveTitleView(row, membershipForRow(row));
  const displayTitle = titleView.text;
  const provider = S.normalizeAgentType(row?.provider || primaryAgent?.provider || '') || row?.provider || primaryAgent?.provider || undefined;
  const model = row?.model || primaryAgent?.model || '';
  const userMsgCount = sessionSearch.maxUserMsgCount(row?.user_msg_count, ...(agentSessions || []).map(a => a.userMsgCount));
  const fileSize = fileInfo.fileSize || primaryAgent?.fileSize || 0;
  const lastMessageAt = row?.last_message_at || primaryAgent?.lastMessageAt || '';
  const observedFileModifiedAt = fileInfo.modifiedAt || primaryAgent?.fileModifiedAt || '';
  const fileModifiedAt = provider === 'memda' ? '' : observedFileModifiedAt;
  const modifiedAt = provider === 'memda'
    ? (lastMessageAt || row?.created_at || primaryAgent?.createdAt || '')
    : (fileModifiedAt || primaryAgent?.modifiedAt || row?.updated_at || row?.created_at || '');

  const session = {
    sessionId: row.id,
    project: projectPath,
    projectEntry: projectPath ? encodeProjectEntry(projectPath) : '',
    cwd: row.cwd || projectPath,
    firstMessage: row.first_message || primaryAgent?.firstMessage || '',
    titleView,
    title: row.title || '',
    aiTitle: row.title || '',
    titleSource: titleView.source,
    displayTitle,
    isEmpty: true,
    userMsgCount,
    userRenamed: !!row.user_renamed,
    starred: !!row.starred,
    renameName: row.rename_name || '',
    modifiedAt,
    fileModifiedAt,
    lastMessageAt,
    lastActivityAt: lastMessageAt,
    timestamp: row.created_at || '',
    version: '',
    gitBranch: row.git_branch || primaryAgent?.gitBranch || '',
    fileSize,
    agent: provider,
    provisionalId: row.id,
    agentSessionId: (primaryAgent && primaryAgent.agentSessionId !== row.id) ? primaryAgent.agentSessionId : undefined,
    agentSessionIds: _apiAgentSessionIds(agentSessions),
    agentSessions,
    model,
    modelProvider: row.model_provider || primaryAgent?.modelProvider || inferModelProviderFromId(model),
    modelSelected: row.model_selected || primaryAgent?.modelSelected || '', modelSource: row.model_source || primaryAgent?.modelSource || '', modelObservedAt: Number(row.model_observed_at || primaryAgent?.modelObservedAt || 0) || 0, modelLastTurn: row.model_last_turn || primaryAgent?.modelLastTurn || '',
    hostname: row.hostname || primaryAgent?.hostname || S.HOSTNAME,
    threadSource: row.thread_source || primaryAgent?.threadSource || '',
    parentAgentSessionId: row.parent_agent_session_id || primaryAgent?.parentAgentSessionId || '',
    agentNickname: row.agent_nickname || primaryAgent?.agentNickname || '',
    agentRole: row.agent_role || primaryAgent?.agentRole || '',
    // The machine tag, only when this row's execution host is a registered box — no
    // machines registered ⇒ no key ⇒ byte-identical to the earlier projection.
    ...(S._machineFactsForRecentRow(row, options) || {}),
  };
  return S.sessionEmpty.applyRecentSessionEmptyState(session, row);
}

function _recentSessionCanonicalKey(session) {
  return String(session?.provisionalId || session?.ctmSessionId || session?.sessionId || '').trim();
}

function _recentSessionHasAgentIdentity(session) {
  if (!session) return false;
  if (session.agentSessionId && session.agentSessionId !== session.sessionId) return true;
  if (Array.isArray(session.agentSessionIds) && session.agentSessionIds.length > 0) return true;
  return !!(session.provisionalId && session.sessionId && session.provisionalId !== session.sessionId);
}

function _preferRecentSessionEntry(existing, candidate) {
  if (!existing) return candidate;
  const existingHasAgent = _recentSessionHasAgentIdentity(existing);
  const candidateHasAgent = _recentSessionHasAgentIdentity(candidate);
  if (candidateHasAgent && !existingHasAgent) return candidate;
  if (!!candidate.userRenamed && !existing.userRenamed) return candidate;
  if ((candidate.userMsgCount || 0) > (existing.userMsgCount || 0) && !existing.userRenamed) return candidate;
  if (_recentSessionActivityMs(candidate) > _recentSessionActivityMs(existing) && !existing.userRenamed) return candidate;
  return existing;
}

function _dedupeRecentSessionsByCanonicalId(rows) {
  const byKey = new Map();
  const order = [];
  for (const row of rows || []) {
    const key = _recentSessionCanonicalKey(row) || String(row?.sessionId || '').trim();
    if (!key) {
      order.push(row);
      continue;
    }
    const current = byKey.get(key);
    const next = _preferRecentSessionEntry(current, row);
    if (!current) order.push(key);
    byKey.set(key, next);
  }
  return order.map(item => typeof item === 'string' ? byKey.get(item) : item).filter(Boolean);
}

function _recentSessionActivityMs(session) {
  const candidates = [
    session?.lastMessageAt,
    session?.lastActivityAt,
    session?.activityAt,
    session?.modifiedAt,
    session?.fileModifiedAt,
    session?.timestamp,
  ];
  for (const value of candidates) {
    if (!value) continue;
    const ms = new Date(value).getTime();
    if (Number.isFinite(ms) && ms > 0) return ms;
  }
  return 0;
}

function _recentTranscriptPathsForRows(rows) {
  const paths = new Set();
  for (const row of rows || []) {
    for (const p of [row?.jsonl_path, ...(row?.agent_sessions || []).map((agent) => agent?.jsonl_path)]) {
      if (typeof p !== 'string' || !p) continue;
      paths.add(p); // virtual-session size uses its raw path, never its container's size
      const backing = S.claudeDesktopSessions.sourcePathForStat(p);
      if (backing) paths.add(backing);
    }
  }
  return [...paths];
}

function _shouldIncludeDbOnlyRecentSession(row, session, fileStats) {
  if (!row || !session) return false;
  const paths = [row.jsonl_path, ...(row.agent_sessions || []).map((agent) => agent?.jsonl_path)].filter(Boolean);
  const known = paths.length > 0 && fileStats instanceof Map && paths.every((p) => {
    const st = fileStats.get(S.claudeDesktopSessions.sourcePathForStat(p));
    return st && st.state !== 'error';
  });
  return require('../../lib/recent-session-visibility').shouldIncludeRecentSession(row, session, {
    liveSessionIds: S.sessions,
    ...(known ? { sourceExists: (p) => fileStats.get(S.claudeDesktopSessions.sourcePathForStat(p))?.exists === true } : {}),
  });
}
async function buildSessionRowLookup(rows, providerChildMappings = []) {
  const sessionsMap = {};
  const idMapped = new Set();
  let sliceStartedAt = Date.now();
  const yieldIfNeeded = async () => {
    if ((Date.now() - sliceStartedAt) < S._SESSION_CATALOG_SLICE_MS) return;
    await new Promise((resolve) => setImmediate(resolve));
    sliceStartedAt = Date.now();
  };
  for (const row of (rows || [])) {
    if (row.id) {
      sessionsMap[row.id] = row;
      idMapped.add(row.id);
    }
    await yieldIfNeeded();
  }
  for (const row of (rows || [])) {
    for (const agentSessionId of dbRowAgentSessionIds(row)) {
      if (!idMapped.has(agentSessionId) || loadMessages._preferAgentOwnerRow(sessionsMap[agentSessionId], row, agentSessionId)) {
        sessionsMap[agentSessionId] = row;
      }
    }
    await yieldIfNeeded();
  }
  for (const link of (Array.isArray(providerChildMappings) ? providerChildMappings : [])) {
    const childAgentSessionId = String(link?.agent_session_id || '').trim();
    const ownerCtmSessionId = String(link?.owner_ctm_session_id || '').trim();
    if (childAgentSessionId && ownerCtmSessionId) {
      const ownerRow = sessionsMap[ownerCtmSessionId] || sessionsMap[link.parent_agent_session_id];
      if (ownerRow) sessionsMap[childAgentSessionId] = ownerRow;
    }
    await yieldIfNeeded();
  }
  return sessionsMap;
}

function _buildSearchSessionMap(sessionsForSearch) {
  const map = new Map();
  for (const session of sessionsForSearch || []) {
    for (const id of S.SessionSearchUtils.getSearchableSessionIds(session)) {
      if (!map.has(id)) map.set(id, session);
    }
  }
  return map;
}

function _canonicalSearchSessionId(sourceSessionId, dbSessionsMap) {
  const clean = String(sourceSessionId || '').trim();
  if (!clean) return '';
  const row = dbSessionsMap ? dbSessionsMap[clean] : null;
  return row?.id || clean;
}

function _dbOnlySearchSessionFromRow(row) {
  return _recentSessionFromDbRow(row, { useFileStats: false });
}
exports.apiGetProjects = apiGetProjects;
exports.apiPathStatus = apiPathStatus;
exports.apiPathSuggest = apiPathSuggest;
exports.encodeProjectEntry = encodeProjectEntry;
exports.canonicalizeClaudeProjectPath = canonicalizeClaudeProjectPath;
exports.encodeClaudeProjectEntry = encodeClaudeProjectEntry;
exports.claudeProjectDirForCwd = claudeProjectDirForCwd;
exports.readClaudeProjectEntries = readClaudeProjectEntries;
exports.getProjectRowsFlight = getProjectRowsFlight;
exports.projectPathsForDir = projectPathsForDir;
exports._claudeEffectiveFileMeta = _claudeEffectiveFileMeta;
exports._handleClaudeWatcherNew = _handleClaudeWatcherNew;
exports._handleClaudeWatcherChange = _handleClaudeWatcherChange;
exports.apiListRules = apiListRules;
exports.isValidRulesPath = isValidRulesPath;
exports.apiGetRules = apiGetRules;
exports.apiPutRules = apiPutRules;
exports.isCtmInternalSession = isCtmInternalSession;
exports.isSyntheticModelName = isSyntheticModelName;
exports.inferModelProviderFromId = inferModelProviderFromId;
exports.statSessionFileInfo = statSessionFileInfo;
exports.dbRowFileInfo = dbRowFileInfo;
exports.dbRowCachedFileInfo = dbRowCachedFileInfo;
exports.dbRowAgentSessionIds = dbRowAgentSessionIds;
exports._providerChildThreadFields = _providerChildThreadFields;
exports._isProviderChildAgentRow = _isProviderChildAgentRow;
exports._isProviderChildSessionRow = _isProviderChildSessionRow;
exports._apiAgentSessionFromDbRow = _apiAgentSessionFromDbRow;
exports._apiAgentSessionsFromDbRow = _apiAgentSessionsFromDbRow;
exports._apiAgentSessionIds = _apiAgentSessionIds;
exports._primaryApiAgentSession = _primaryApiAgentSession;
exports._recentSessionFromDbRow = _recentSessionFromDbRow;
exports._recentSessionCanonicalKey = _recentSessionCanonicalKey;
exports._recentSessionHasAgentIdentity = _recentSessionHasAgentIdentity;
exports._preferRecentSessionEntry = _preferRecentSessionEntry;
exports._dedupeRecentSessionsByCanonicalId = _dedupeRecentSessionsByCanonicalId;
exports._recentSessionActivityMs = _recentSessionActivityMs;
exports._recentTranscriptPathsForRows = _recentTranscriptPathsForRows;
exports._shouldIncludeDbOnlyRecentSession = _shouldIncludeDbOnlyRecentSession;
exports.buildSessionRowLookup = buildSessionRowLookup;
exports._buildSearchSessionMap = _buildSearchSessionMap;
exports._canonicalSearchSessionId = _canonicalSearchSessionId;
exports._dbOnlySearchSessionFromRow = _dbOnlySearchSessionFromRow;
