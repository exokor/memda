const S = require('../state');
const fs = require('fs');
const path = require('path');
const os = require('os');
const { homeDir } = require('@memda/shared/platform/fs-path.js');
const { classifyUserProvenance } = require('@memda/shared/conversation-provenance');
const { isMemdaProvider, isMemdaEntry } = require('@memda/shared/transcript-record-type');

/**
 * The import-side twin of
 * lib/session-display-metadata.js#firstHumanUserText — the SAME predicate
 * packages/shared/conversation-provenance.js exposes, so the first message this SYNC importer stores and the
 * first message the display parser (lib/session-display-metadata.js) accepts can never disagree. A
 * harness/provider envelope Claude Code persists as a bare `role="user"` row (`<recommended_plugins>`,
 * a task-notification envelope, a compaction summary, …) is not the owner's prompt, so it must not
 * become the session's imported first message — and, through it, the session title (the markdown
 * strip below turns `<recommended_plugins>` into `<recommendedplugins>`, which is how many imported
 * sessions were titled after the envelope).
 *
 * Requires packages/shared/conversation-provenance DIRECTLY, never lib/session-display-metadata.js, so the
 * synchronous discovery path does not pull the read-worker parser (lib/transcript-source.js,
 * lib/session-history.js) into its own dependency tree.
 *
 * Provider is normalized exactly as lib/session-display-metadata.js: the classifier's only
 * provider-dependent rule is openai-only, and agent_sessions.provider is durably 'claude' | 'openai'.
 */
const ARTIFACT_PREFIX_RE = /^\[(?:Request interrupted|Tool use|Error|Retrying)/;

function _humanPromptText(provider, text) {
  const value = String(text || '');
  if (!value) return '';
  if (ARTIFACT_PREFIX_RE.test(value)) return '';
  const normalized = String(provider || '').toLowerCase() === 'openai' ? 'openai' : 'claude';
  return classifyUserProvenance({ provider: normalized, text: value }).provenance === 'human' ? value : '';
}


function _sessionUtilsTranscriptEntryModels(entry) {
  if (!entry) return { identity: '', turn: '' };
  if (entry.type === 'attachment' && entry.attachment?.type === 'model') {
    const norm = S.normalizeClaudeModelId(entry.attachment.identity?.modelId); return { identity: norm ? norm.id : '', turn: '' };
  }
  if (entry.type === 'assistant' && entry.isSidechain === true) return { identity: '', turn: '' };
  const raw = entry.message?.model || entry.model || entry.modelId || '';
  const norm = S.normalizeClaudeModelId(raw);
  if (norm) return { identity: '', turn: norm.id };
  if (typeof raw === 'string' && raw.trim() && !raw.startsWith('<') && !S.classifyClaudeSelection(raw)) return { identity: '', turn: raw.trim() };
  return { identity: '', turn: '' };
}

function inferModelProvider(modelId) {
  if (!modelId || modelId.startsWith('<')) return '';
  if (modelId.startsWith('claude-')) return 'anthropic';
  if (modelId.startsWith('codex-')) return 'openai';
  if (modelId.startsWith('gemini-')) return 'google';
  if (modelId.startsWith('gpt-') || modelId.startsWith('o1-') || modelId.startsWith('o3-') || modelId.startsWith('o4-')) return 'openai';
  if (modelId.startsWith('deepseek-')) return 'deepseek';
  if (modelId.startsWith('kimi-') || modelId.startsWith('moonshot-')) return 'moonshot';
  return 'unknown';
}

function messageText(messageOrContent) {
  if (!messageOrContent) return '';
  const content = messageOrContent.content !== undefined ? messageOrContent.content : messageOrContent;
  return S.memdaTranscript.extractText(content);
}

function shouldSkipLegacyMemdaSessionFile(file, fileSet) {
  const sessionId = String(file || '').replace(/\.jsonl(\.bak)?$/, '');
  if (!sessionId || S.sessionIds.hasSessionIdPrefix(sessionId)) return false;
  // A bare-named file is a legacy ALIAS of the prefixed one: skip it when ANY prefixed sibling the
  // helper accepts (current first, then the carried legacy spelling) exists -- both spellings on disk.
  return S.sessionIds.sessionIdCandidates(sessionId).some((candidate) => (
    candidate !== sessionId
    && (fileSet.has(`${candidate}.jsonl`) || fileSet.has(`${candidate}.jsonl.bak`))
  ));
}

function isExpectedDiscoveryAbsence(error) {
  return error?.code === 'ENOENT' || error?.code === 'ENOTDIR';
}

function handleDiscoveryError(error, options) {
  if (isExpectedDiscoveryAbsence(error) || options?.strict !== true) return false;
  throw error;
}

function discoveryCheckpoint(options) {
  if (typeof options?.assertLive === 'function') options.assertLive();
}

// The Memda session store nests one PROJECT level: the agent writes
// `<root>/<projectSlug(cwd)>/<id>.jsonl` (packages/agent/session-files.js:108-119 `resolveSessionFile`) and
// its own listing reports `projectSlug = basename(dirname(filePath))` (`:302-314`). A listing that
// read the root only therefore never saw an agent-written transcript -- and a transcript the agent
// wrote is the one CTM must import. This descends EXACTLY one level, the depth the agent itself
// names, never recursively: the root listing is paid once, plus one listing per subdirectory.
//
// WHERE A FLAT COPY AND A NESTED COPY OF ONE ID BOTH EXIST. The NESTED copy wins: it is the one the
// agent's own reader opens (`resolveSessionFile` builds `<root>/<projectSlug(cwd)>/<id>.jsonl` and
// `readSessionFile` reads that resolved path first, packages/agent/session-files.js:282-299), while a flat
// `<root>/<id>.jsonl` is the pre-consolidation layout only. So a flat file whose name a project
// directory already provides is not listed twice for one session.
function isMemdaTranscriptName(name) {
  return name.endsWith('.jsonl') || name.endsWith('.jsonl.bak');
}

function memdaSessionEntry(sessionsDir, file) {
  const filePath = path.join(sessionsDir, file);
  return {
    filePath,
    projectPath: path.dirname(filePath),
    projectEntry: S.memdaTranscript.MEMDA_PROJECT_ENTRY,
    sessionId: path.basename(file).replace(/\.jsonl(\.bak)?$/, ''),
  };
}

// The transcript FILE NAMES of ONE directory, in readdir order, with the `.bak`-sibling and
// bare-alias rules applied against that directory's own names (exactly the rules the flat listing
// has always used). `names` may be supplied by a caller that already read the directory, so the
// root listing is never paid twice.
function memdaTranscriptNamesIn(fsModule, dir, options, names) {
  if (!names) {
    try { names = fsModule.readdirSync(dir); }
    catch (error) { handleDiscoveryError(error, options); return []; }
  }
  const nameSet = new Set(names);
  return names.filter((name) => isMemdaTranscriptName(name)
    && !(name.endsWith('.jsonl.bak') && nameSet.has(name.replace(/\.bak$/, '')))
    && !shouldSkipLegacyMemdaSessionFile(name, nameSet));
}

// The project directories directly under a Memda sessions root (never recursive), sorted so two
// walks of one root order identically. A subdirectory is a slug, never a transcript name, so an
// entry ending `.jsonl` is never descended into (matching today's behaviour for a directory that
// happens to carry such a name: it is treated as a file candidate).
function memdaProjectDirNamesSync(fsModule, sessionsDir, names, options) {
  const dirs = [];
  for (const name of names) {
    if (isMemdaTranscriptName(name)) continue;
    discoveryCheckpoint(options);
    let stat;
    try { stat = fsModule.statSync(path.join(sessionsDir, name)); }
    catch (error) { handleDiscoveryError(error, options); continue; }
    if (stat.isDirectory()) dirs.push(name);
  }
  return dirs.sort();
}

function pushMemdaSessionFiles(results, options = {}) {
  const fsModule = options.fsModule || fs;
  const sessionsDir = options.memdaSessionsDir || S.memdaTranscript.defaultSessionsDir(process.env);
  let files;
  discoveryCheckpoint(options);
  try { files = fsModule.readdirSync(sessionsDir); }
  catch (error) { handleDiscoveryError(error, options); return; }
  // The one nested level is listed FIRST, so the flat pass can tell which names a project directory
  // already provides (the nested copy wins -- rule above). One entry per transcript id.
  const nested = [];
  const nestedNames = new Set();
  for (const projectName of memdaProjectDirNamesSync(fsModule, sessionsDir, files, options)) {
    for (const name of memdaTranscriptNamesIn(fsModule, path.join(sessionsDir, projectName), options)) {
      if (nestedNames.has(name)) continue;
      nestedNames.add(name);
      nested.push(`${projectName}/${name}`);
    }
  }
  const flat = memdaTranscriptNamesIn(fsModule, sessionsDir, options, files).filter((name) => !nestedNames.has(name));
  for (const relativePath of [...flat, ...nested]) {
    discoveryCheckpoint(options);
    const filePath = path.join(sessionsDir, relativePath);
    let stat;
    try { stat = fsModule.statSync(filePath); }
    catch (error) { handleDiscoveryError(error, options); continue; }
    if (!stat.isFile()) continue;
    results.push(memdaSessionEntry(sessionsDir, relativePath));
  }
}

function codexSessionRoots() {
  return [
    path.join(homeDir(), '.codex', 'sessions'),
    path.join(homeDir(), '.codex', 'archived_sessions'),
  ];
}

function pushCodexSessionFiles(results, options = {}) {
  const fsModule = options.fsModule || fs;
  const stack = Array.isArray(options.codexSessionRoots)
    ? [...options.codexSessionRoots]
    : codexSessionRoots();
  while (stack.length > 0) {
    discoveryCheckpoint(options);
    const dir = stack.pop();
    let entries;
    try { entries = fsModule.readdirSync(dir, { withFileTypes: true }); }
    catch (error) { handleDiscoveryError(error, options); continue; }
    for (const entry of entries) {
      discoveryCheckpoint(options);
      const filePath = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        stack.push(filePath);
        continue;
      }
      if (!entry.isFile() || !entry.name.endsWith('.jsonl')) continue;
      const sessionId = S.codexRolloutIdFromPath(filePath);
      if (!sessionId) continue;
      if (options.cheapMetadataOnly === true) {
        results.push({
          filePath,
          projectPath: path.dirname(filePath),
          projectEntry: 'codex',
          sessionId,
        });
        continue;
      }
      const meta = S.readCodexRolloutMetadata(filePath) || {};
      results.push({
        filePath,
        projectPath: meta.cwd || path.dirname(filePath),
        projectEntry: 'codex',
        sessionId: meta.id || sessionId,
      });
    }
  }
}

// List the on-disk KEYS a segment walks (readdir + name filters only — no stat/metadata), so
// the bounded walk can sort + slice keys and pay per-entry cost only for entries it emits.
//
// The KEY stays the transcript FILE NAME (`<id>.jsonl`), exactly as before: the bounded walk's
// cursor is `discoveryCursorKey(entry)` = `path.basename(filePath)` (lib/session-discovery-
// projects.js:12), so the key type must not change. The one project level the agent nests
// (`<root>/<projectSlug(cwd)>/<id>.jsonl`, packages/agent/session-files.js:108-119) is therefore carried
// BESIDE the key, in `relativePaths` (name -> root-relative path), and the nested copy wins over a
// flat copy of the same name -- the same rule the sync listing applies.
async function listMemdaSessionKeys() {
  const sessionsDir = S.memdaTranscript.defaultSessionsDir(process.env);
  const relativePaths = new Map();
  let files;
  try { files = await S.fsp.readdir(sessionsDir); } catch { return { sessionsDir, keys: [], relativePaths }; }
  const fileSet = new Set(files);
  const projectDirs = [];
  for (const name of files) {
    if (isMemdaTranscriptName(name)) continue;
    let stat;
    try { stat = await S.fsp.stat(path.join(sessionsDir, name)); } catch { continue; }
    if (stat.isDirectory()) projectDirs.push(name);
  }
  const nestedKeys = [];
  for (const projectName of projectDirs.sort()) {
    let names;
    try { names = await S.fsp.readdir(path.join(sessionsDir, projectName)); } catch { continue; }
    const nameSet = new Set(names);
    for (const name of names) {
      if (!isMemdaTranscriptName(name)) continue;
      if (name.endsWith('.jsonl.bak') && nameSet.has(name.replace(/\.bak$/, ''))) continue;
      if (shouldSkipLegacyMemdaSessionFile(name, nameSet)) continue;
      if (relativePaths.has(name)) continue; // one entry per transcript id
      relativePaths.set(name, `${projectName}/${name}`);
      nestedKeys.push(name);
    }
  }
  const flatKeys = [];
  for (const name of files) {
    if (!isMemdaTranscriptName(name)) continue;
    if (relativePaths.has(name)) continue; // the agent's own copy of this id wins
    if (name.endsWith('.jsonl.bak') && fileSet.has(name.replace(/\.bak$/, ''))) continue;
    if (shouldSkipLegacyMemdaSessionFile(name, fileSet)) continue;
    relativePaths.set(name, name);
    flatKeys.push(name);
  }
  return { sessionsDir, keys: [...flatKeys, ...nestedKeys], relativePaths };
}

async function pushMemdaSessionFilesAsync(results) {
  const { sessionsDir, keys, relativePaths } = await listMemdaSessionKeys();
  for (const file of keys) {
    const relativePath = relativePaths.get(file) || file;
    const filePath = path.join(sessionsDir, relativePath);
    let stat;
    try { stat = await S.fsp.stat(filePath); } catch { continue; }
    if (!stat.isFile()) continue;
    results.push(memdaSessionEntry(sessionsDir, relativePath));
  }
}

// The codex rollout PATHS this walk visits, in the same DFS order the unbounded walk has
// always used (stack.pop(); entries in readdir order). No per-file metadata read here.
async function listCodexRolloutPaths() {
  const stack = codexSessionRoots();
  const paths = [];
  while (stack.length > 0) {
    const dir = stack.pop();
    let entries;
    try { entries = await S.fsp.readdir(dir, { withFileTypes: true }); } catch { continue; }
    for (const entry of entries) {
      const filePath = path.join(dir, entry.name);
      if (entry.isDirectory()) { stack.push(filePath); continue; }
      if (!entry.isFile() || !entry.name.endsWith('.jsonl')) continue;
      const sessionIdFromName = S.codexRolloutIdFromPath(filePath);
      if (sessionIdFromName) paths.push({ filePath, sessionIdFromName });
    }
  }
  return paths;
}

// Paths only in the walk; metadata resolves after via
// opts.codexRolloutMetadataBatch (lib/codex-rollout-metadata-resolve.js). No sync fs here.
async function pushCodexSessionFilesAsync(results, { codexRolloutMetadataBatch } = {}) {
  const pending = await listCodexRolloutPaths();
  const startIndex = results.length;
  for (const { filePath, sessionIdFromName } of pending) results.push({ filePath, projectPath: path.dirname(filePath), projectEntry: 'codex', sessionId: sessionIdFromName });
  if (pending.length === 0) return;
  await S.resolveCodexRolloutMetadataForPending(results, startIndex, pending, codexRolloutMetadataBatch);
}

// The Codex-rollout branch of parseSessionFile, extracted verbatim into its own named
// function so the parseSessionFile frozen-function budget is not grown by the added provenance gate.
// Behaviour is byte-for-byte what the inline block produced.
function _parseCodexRolloutRecord(filePath, projectPath, fileStat, modifiedAt, codexSessionId) {
  const meta = S.readCodexRolloutMetadata(filePath) || {};
  const cwd = meta.cwd || projectPath || path.dirname(filePath);
  const modelId = meta.model || '';
  // A rollout whose only user text is a harness envelope (or a bare resume-id echo,
  // the classifier's openai-only rule) names no owner prompt — the same gate the display parser
  // applies, with the provider's normalized name ('openai' for a Codex rollout).
  const firstMessage = _humanPromptText('openai', meta.first_user_message || meta.title || '');
  const title = firstMessage
    ? firstMessage.split('\n')[0].replace(/^#+\s*/, '').replace(/[*_`]/g, '').trim().slice(0, 80)
    : '';
  const createdAt = meta.created_at
    ? new Date(Number(meta.created_at) * 1000).toISOString()
    : modifiedAt;
  return {
    sessionId: meta.id || codexSessionId,
    project: cwd,
    projectEntry: 'codex',
    cwd,
    firstMessage,
    lastUserContent: firstMessage,
    firstAssistantText: '',
    renameName: '',
    title,
    isEmpty: false,
    userMsgCount: firstMessage ? 1 : 0,
    modifiedAt,
    timestamp: createdAt,
    version: '',
    gitBranch: meta.git_branch || '',
    slug: '',
    fileSize: fileStat.size,
    hostname: os.hostname(),
    modelId,
    modelProvider: meta.model_provider || 'openai',
    model: modelId,
    agent: 'codex',
    jsonlPath: filePath,
    threadSource: meta.thread_source || '',
    parentAgentSessionId: meta.parent_agent_session_id || meta.parent_thread_id || '',
    parentThreadId: meta.parent_thread_id || meta.parent_agent_session_id || '',
    agentNickname: meta.agent_nickname || '',
    agentRole: meta.agent_role || '',
  };
}

function parseSessionFile(filePath, projectPath, projectEntry) {
  if (projectEntry === S.claudeDesktopSessions.DESKTOP_PROJECT_ENTRY ||
      S.claudeDesktopSessions.isVirtualSessionPath(filePath)) {
    return S.claudeDesktopSessions.parseSessionFile(filePath, projectPath, projectEntry);
  }

  const fileStat = fs.statSync(filePath);
  const modifiedAt = fileStat.mtime.toISOString();
  const codexSessionId = S.codexRolloutIdFromPath(filePath);
  if (codexSessionId) return _parseCodexRolloutRecord(filePath, projectPath, fileStat, modifiedAt, codexSessionId);

  const sessionId = path.basename(filePath).replace(/\.jsonl(\.bak)?$/, '');

  const fd = fs.openSync(filePath, 'r');
  const bufSize = Math.min(fileStat.size, 16384);
  const buf = Buffer.alloc(bufSize);
  const bytesRead = fs.readSync(fd, buf, 0, bufSize, 0);
  fs.closeSync(fd);

  const chunk = buf.toString('utf8', 0, bytesRead);
  const lines = chunk.split('\n').filter(Boolean);

  let firstUserMessage = '';
  let lastUserContent = '';
  let firstAssistantText = '';
  let renameName = '';
  let sessionCwd = projectPath;
  let timestamp = modifiedAt;
  let version = '';
  let gitBranch = '';
  let slug = '';
  let userMsgCount = 0;
  let allUserMessages = [];
  let modelId = '';
  let modelProvider = '';
  let latestIdentityModel = ''; // LAST one wins (a mid-session /model switch is the newest truth)
  let latestTurnModel = '';
  let agent = 'claude';

  // Claude Code users can issue `/rename Foo bar` as a user message to
  // re-label the session. Upstream claude-code-history-viewer uses this
  // as the highest-priority title source; we port that here.
  const RENAME_CMD_RE = /^\s*\/rename\s+(.+?)\s*$/m;

  for (const line of lines) {
    try {
      const entry = JSON.parse(line);
      const isMemda = isMemdaEntry(entry);
      if (isMemda) agent = 'memda';
      if (entry.type === 'session_meta' && isMemda) {
        sessionCwd = entry.cwd || sessionCwd;
        timestamp = entry.timestamp || timestamp;
        version = entry.version || version;
        gitBranch = entry.gitBranch || gitBranch;
        if (!modelId && entry.modelId) modelId = entry.modelId;
        if (!modelProvider && entry.modelProvider) modelProvider = entry.modelProvider;
        continue;
      }
      // Capture slug from any row that has it (Claude Code writes it on most rows).
      // slug is the conversation-level identifier that persists across --resume boundaries.
      if (!slug && typeof entry.slug === 'string' && entry.slug) slug = entry.slug;
      // Session-start hook/attachment rows often carry the real cwd before the
      // first user message. Prefer that over lossy project-entry decoding.
      if (entry.cwd && (!sessionCwd || sessionCwd === projectPath)) sessionCwd = entry.cwd;
      if (!gitBranch && entry.gitBranch) gitBranch = entry.gitBranch;
      // identity/turn facts, last-one-wins (a mid-session /model switch is newest truth).
      const entryModels = _sessionUtilsTranscriptEntryModels(entry);
      if (entryModels.identity) latestIdentityModel = entryModels.identity;
      if (entryModels.turn) latestTurnModel = entryModels.turn;
      if (entry.type === 'user' && entry.message?.role === 'user') {
        const text = messageText(entry.message);
        userMsgCount++;
        // Only the first /rename in the head buffer wins; later ones
        // are picked up incrementally by transcript-store. Read the RAW row: a rename echo may
        // carry an envelope wrapper, and this extraction is unchanged behavior.
        if (text && !renameName) {
          const m = text.match(RENAME_CMD_RE);
          if (m && m[1]) renameName = m[1].slice(0, 200);
        }
        // Only the owner's own prompt is the imported first message / last content —
        // a harness envelope stored as a bare role="user" row is not (see _humanPromptText).
        const humanText = _humanPromptText(entry.provider, text);
        if (humanText) {
          allUserMessages.push(humanText.slice(0, 200));
          lastUserContent = humanText.slice(0, 200);
        }
        if (!firstUserMessage && humanText) {
          firstUserMessage = humanText.slice(0, 200);
          sessionCwd = entry.cwd || sessionCwd;
          timestamp = entry.timestamp || timestamp;
          version = entry.version || version;
          gitBranch = entry.gitBranch || gitBranch;
        }
      } else if (entry.type === 'user' && isMemdaProvider(entry.provider) && typeof entry.content === 'string') {
        const text = entry.content;
        userMsgCount++;
        // Same gate, with the row's own provider.
        const humanText = _humanPromptText(entry.provider, text);
        if (humanText) {
          allUserMessages.push(humanText.slice(0, 200));
          lastUserContent = humanText.slice(0, 200);
        }
        if (!firstUserMessage && humanText) {
          firstUserMessage = humanText.slice(0, 200);
          sessionCwd = entry.cwd || sessionCwd;
          timestamp = entry.timestamp || timestamp;
          version = entry.version || version;
          gitBranch = entry.gitBranch || gitBranch;
        }
      } else if (entry.type === 'assistant' && entry.message?.role === 'assistant') {
        if (!firstAssistantText) {
          const text = messageText(entry.message);
          if (text) firstAssistantText = text.slice(0, 200);
        }
      } else if (entry.type === 'assistant' && isMemdaProvider(entry.provider) && typeof entry.content === 'string') {
        if (!firstAssistantText && entry.content) firstAssistantText = entry.content.slice(0, 200);
      }
    } catch {
      // JSON.parse failed — line may be truncated (e.g. 1MB+ image block cut off
      // by the head buffer). Try regex extraction for user messages.
      if (!firstUserMessage && line.includes('"type":"user"') && line.includes('"role":"user"')) {
        userMsgCount++;
        const textMatch = line.match(/"type":"text","text":"((?:[^"\\]|\\.)*)"/);
        if (textMatch) {
          const text = textMatch[1].replace(/\\"/g, '"').replace(/\\n/g, '\n').replace(/\\\\/g, '\\');
          // A truncated harness-envelope line is not the owner's first prompt either.
          const humanText = _humanPromptText('claude', text);
          if (humanText) {
            firstUserMessage = humanText.slice(0, 200);
            allUserMessages.push(firstUserMessage);
          }
        }
        const cwdMatch = line.match(/"cwd":"((?:[^"\\]|\\.)*)"/);
        if (cwdMatch) sessionCwd = cwdMatch[1];
        const tsMatch = line.match(/"timestamp":"((?:[^"\\]|\\.)*)"/);
        if (tsMatch) timestamp = tsMatch[1];
        const verMatch = line.match(/"version":"((?:[^"\\]|\\.)*)"/);
        if (verMatch) version = verMatch[1];
        const brMatch = line.match(/"gitBranch":"((?:[^"\\]|\\.)*)"/);
        if (brMatch) gitBranch = brMatch[1];
        if (!slug) {
          const slugMatch = line.match(/"slug":"((?:[^"\\]|\\.)*)"/);
          if (slugMatch) slug = slugMatch[1];
        }
      }
    }
  }

  const transcriptModel = latestIdentityModel || latestTurnModel;
  if (transcriptModel) {
    modelId = transcriptModel;
    if (!modelProvider) modelProvider = inferModelProvider(transcriptModel);
  }

  let title = '';
  // A title signal whose text classifies non-human is not a title. The first message
  // above is already gated; this second check also catches an envelope that reached this point by
  // any other route (e.g. the run-together `<recommendedplugins>` spelling) before the markdown
  // strip below could turn it into a plausible-looking session name.
  if (firstUserMessage && _humanPromptText(agent, firstUserMessage)) {
    title = firstUserMessage.split('\n')[0].replace(/^#+\s*/, '').replace(/[*_`]/g, '').trim();
    if (title.length > 80) title = title.slice(0, 77) + '...';
  }

  const isEmpty = userMsgCount === 0;

  return {
    sessionId,
    project: projectPath,
    projectEntry,
    cwd: sessionCwd,
    firstMessage: firstUserMessage,
    lastUserContent,
    firstAssistantText,
    renameName,
    title,
    isEmpty,
    userMsgCount,
    modifiedAt,
    timestamp,
    version,
    gitBranch,
    slug,
    fileSize: fileStat.size,
    hostname: os.hostname(),
    modelId,
    modelProvider,
    model: modelId,
    agent,
    jsonlPath: filePath,
  };
}

function getAllSessionFiles(options = {}) {
  const fsModule = options.fsModule || fs;
  const claudeProjectsDir = options.claudeProjectsDir
    || path.join(homeDir(), '.claude', 'projects');
  const results = [];

  discoveryCheckpoint(options);
  let projectEntries = [];
  try { projectEntries = fsModule.readdirSync(claudeProjectsDir); }
  catch (error) { handleDiscoveryError(error, options); }
  for (const projectEntry of projectEntries) {
      discoveryCheckpoint(options);
      const projectDir = path.join(claudeProjectsDir, projectEntry);
      let stat;
      try { stat = fsModule.statSync(projectDir); }
      catch (error) { handleDiscoveryError(error, options); continue; }
      if (!stat.isDirectory()) continue;

      const projectPath = S.decodeProjectEntry(projectEntry);
      let files;
      try { files = fsModule.readdirSync(projectDir); }
      catch (error) { handleDiscoveryError(error, options); continue; }

      const fileSet = new Set(files);
      for (const file of files) {
        discoveryCheckpoint(options);
        if (!file.endsWith('.jsonl') && !file.endsWith('.jsonl.bak')) continue;
        if (file.endsWith('.jsonl.bak') && fileSet.has(file.replace(/\.bak$/, ''))) continue;
        const filePath = path.join(projectDir, file);
        results.push({ filePath, projectPath, projectEntry, sessionId: file.replace(/\.jsonl(\.bak)?$/, '') });
      }
  }
  pushMemdaSessionFiles(results, options);
  pushCodexSessionFiles(results, options);
  if (options.includeDesktop !== false) {
    for (const entry of S.claudeDesktopSessions.listSessionFileEntries()) {
      discoveryCheckpoint(options);
      results.push(entry);
    }
  }
  return results;
}
//
// Bounded/resumable form:
// pass `{ maxFiles, cursor }` to cap the number of session files returned in ONE call and resume
// from an exact keyset position next call. The walk is ONE ordered sequence of segments: the sorted
// Claude project entries, then `'__memda__'`, then `'codex'`, then `'claude-desktop'`. `maxFiles`
// bounds the WHOLE sequence -- the Memda/Codex/Desktop tail is paged too, not appended whole -- so
// a lap over a corpus larger than one page terminates instead of re-paying the tail on every pass.
// `cursor` is the `{ projectEntry, afterFile }` pair returned as `.cursor` on a truncated result,
// where `projectEntry` names the segment (Memda/Codex/Desktop constant, or a Claude project entry)
// and `afterFile` is that segment's key (see `discoveryCursorKey`). A cursor naming an unknown
// segment restarts the lap at segment 0 -- today's behaviour for a foreign/stale cursor. When
// `opts` is omitted (or has no `maxFiles`), this walks and returns EVERY session file in today's
// order (all Claude projects, then all Memda, all Codex, all Desktop) -- existing callers
// (handleImportConversations, session-lives.js, tests) are unaffected.
//
// Coverage guarantee: a bounded call only marks `.truncated = true` (and stops) -- it never
// silently drops files. The caller re-calls with the returned `.cursor` until `.truncated` is false,
// at which point the lap is complete.

// The list of segment keys (sorted basenames / paths / sessionIds) a bounded segment walks, plus a
// `build(key)` producing the entry for an emitted key. `statFile: true` marks a segment whose
// entries need an fsp.stat + isFile() filter before they are emitted (Memda); Codex carries
// `codexKeys` (its pending list for metadata resolution). Read-only: no per-entry stat/metadata read
// here except the per-project dir stat the Claude walk has always done.
async function listBoundedSegmentKeys(claudeProjectsDir, segment, opts) {
  if (segment === S.memdaTranscript.MEMDA_PROJECT_ENTRY) {
    const { sessionsDir, keys, relativePaths } = await listMemdaSessionKeys();
    keys.sort();
    // The key stays the transcript file NAME (the cursor's own key type); `relativePaths` carries
    // the one nested project level the agent's writer uses, so the entry it builds is the file the
    // agent actually wrote.
    return { keys, statFile: true, build: (file) => memdaSessionEntry(sessionsDir, relativePaths.get(file) || file) };
  }
  if (segment === 'codex') {
    const pending = await listCodexRolloutPaths();
    const codexKeys = new Map(pending.map((p) => [p.filePath, p.sessionIdFromName]));
    const keys = pending.map((p) => p.filePath).sort();
    return {
      keys,
      codexKeys,
      build: (filePath) => ({ filePath, projectPath: path.dirname(filePath), projectEntry: 'codex', sessionId: codexKeys.get(filePath) }),
    };
  }
  if (segment === S.claudeDesktopSessions.DESKTOP_PROJECT_ENTRY) {
    const byId = new Map(S.claudeDesktopSessions.listSessionFileEntries().map((e) => [e.sessionId, e]));
    return { keys: [...byId.keys()].sort(), build: (sessionId) => byId.get(sessionId) };
  }
  // Claude project segment.
  const projectDir = path.join(claudeProjectsDir, segment);
  let stat;
  try { stat = await S.fsp.stat(projectDir); } catch { return null; }
  if (!stat.isDirectory()) return null;
  let files;
  try { files = await S.fsp.readdir(projectDir); } catch { return null; }
  files = [...files].sort();
  const fileSet = new Set(files);
  const keys = [];
  for (const file of files) {
    if (!file.endsWith('.jsonl') && !file.endsWith('.jsonl.bak')) continue;
    if (file.endsWith('.jsonl.bak') && fileSet.has(file.replace(/\.bak$/, ''))) continue;
    keys.push(file);
  }
  const projectPath = typeof opts.projectEntriesBatch === 'function' ? '' : S.decodeProjectEntry(segment);
  return { keys, build: (file) => ({ filePath: path.join(projectDir, file), projectPath, projectEntry: segment, sessionId: file.replace(/\.jsonl(\.bak)?$/, '') }) };
}
exports._sessionUtilsTranscriptEntryModels = _sessionUtilsTranscriptEntryModels;
exports.inferModelProvider = inferModelProvider;
exports.messageText = messageText;
exports.shouldSkipLegacyMemdaSessionFile = shouldSkipLegacyMemdaSessionFile;
exports.isExpectedDiscoveryAbsence = isExpectedDiscoveryAbsence;
exports.handleDiscoveryError = handleDiscoveryError;
exports.discoveryCheckpoint = discoveryCheckpoint;
exports.isMemdaTranscriptName = isMemdaTranscriptName;
exports.memdaSessionEntry = memdaSessionEntry;
exports.memdaTranscriptNamesIn = memdaTranscriptNamesIn;
exports.memdaProjectDirNamesSync = memdaProjectDirNamesSync;
exports.pushMemdaSessionFiles = pushMemdaSessionFiles;
exports.codexSessionRoots = codexSessionRoots;
exports.pushCodexSessionFiles = pushCodexSessionFiles;
exports.listMemdaSessionKeys = listMemdaSessionKeys;
exports.pushMemdaSessionFilesAsync = pushMemdaSessionFilesAsync;
exports.listCodexRolloutPaths = listCodexRolloutPaths;
exports.pushCodexSessionFilesAsync = pushCodexSessionFilesAsync;
exports.parseSessionFile = parseSessionFile;
exports.getAllSessionFiles = getAllSessionFiles;
exports.listBoundedSegmentKeys = listBoundedSegmentKeys;
