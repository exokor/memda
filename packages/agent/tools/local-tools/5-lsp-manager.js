// @a4-section local-tools/5-lsp-manager -- moved verbatim from ../local-tools.js (V lines 4461-5100) by tools/split-section.js. Edit the body
// normally; after any edit run `node tools/split-section.js rebuild <entry>` (see docs/contributing/split-files.md).
module.exports = function a4Section(srv) { // @a4-prelude-begin
'use strict';
const require = srv.$require;
const __dirname = srv.$dirname;
let DEFAULT_READ_LIMIT, GITHUB_LOCAL_TOOLS, HOME, LOCAL_TOOL_DEFINITIONS, MAX_LINE_LENGTH, MAX_LINE_SUFFIX,
  MAX_READ_BYTES, bgKill, bgOutput, browserScreenshot, browserSmokeTest, buildAgentShellEnv, checkUrl,
  clipboardRead, clipboardWrite, createCalendarEvent, createLocalFileOperations, createReminder,
  downloadMailAttachment, driveRead, driveSearch, execFileAsync, fs, getCalendarEvents, getMailMessages,
  getSystemInfo, isBinaryFile, listCalendars, loadReadInstructionMetadata, mailAttachments, makePdf, openApp,
  openUrl, os, path, pdfInfo, pdfReadPages, pdfRenderPages, readMailMessage, realpathBestEffort,
  resolveProjectPath, resolveToolPath, runAppleScript, runShell, searchFiles, searchMail, sendMail,
  sendMailReply, sendNotification, smartHeadTail, startStaticServer, stopStaticServer, takeScreenshot, webFetch,
  webSearch;
srv.$mirrors({
  DEFAULT_READ_LIMIT: (v) => { DEFAULT_READ_LIMIT = v; },
  GITHUB_LOCAL_TOOLS: (v) => { GITHUB_LOCAL_TOOLS = v; }, HOME: (v) => { HOME = v; },
  LOCAL_TOOL_DEFINITIONS: (v) => { LOCAL_TOOL_DEFINITIONS = v; },
  MAX_LINE_LENGTH: (v) => { MAX_LINE_LENGTH = v; }, MAX_LINE_SUFFIX: (v) => { MAX_LINE_SUFFIX = v; },
  MAX_READ_BYTES: (v) => { MAX_READ_BYTES = v; }, bgKill: (v) => { bgKill = v; },
  bgOutput: (v) => { bgOutput = v; }, browserScreenshot: (v) => { browserScreenshot = v; },
  browserSmokeTest: (v) => { browserSmokeTest = v; }, buildAgentShellEnv: (v) => { buildAgentShellEnv = v; },
  checkUrl: (v) => { checkUrl = v; }, clipboardRead: (v) => { clipboardRead = v; },
  clipboardWrite: (v) => { clipboardWrite = v; }, createCalendarEvent: (v) => { createCalendarEvent = v; },
  createLocalFileOperations: (v) => { createLocalFileOperations = v; },
  createReminder: (v) => { createReminder = v; },
  downloadMailAttachment: (v) => { downloadMailAttachment = v; }, driveRead: (v) => { driveRead = v; },
  driveSearch: (v) => { driveSearch = v; }, execFileAsync: (v) => { execFileAsync = v; },
  fs: (v) => { fs = v; }, getCalendarEvents: (v) => { getCalendarEvents = v; },
  getMailMessages: (v) => { getMailMessages = v; }, getSystemInfo: (v) => { getSystemInfo = v; },
  isBinaryFile: (v) => { isBinaryFile = v; }, listCalendars: (v) => { listCalendars = v; },
  loadReadInstructionMetadata: (v) => { loadReadInstructionMetadata = v; },
  mailAttachments: (v) => { mailAttachments = v; }, makePdf: (v) => { makePdf = v; },
  openApp: (v) => { openApp = v; }, openUrl: (v) => { openUrl = v; }, os: (v) => { os = v; },
  path: (v) => { path = v; }, pdfInfo: (v) => { pdfInfo = v; }, pdfReadPages: (v) => { pdfReadPages = v; },
  pdfRenderPages: (v) => { pdfRenderPages = v; }, readMailMessage: (v) => { readMailMessage = v; },
  realpathBestEffort: (v) => { realpathBestEffort = v; },
  resolveProjectPath: (v) => { resolveProjectPath = v; }, resolveToolPath: (v) => { resolveToolPath = v; },
  runAppleScript: (v) => { runAppleScript = v; }, runShell: (v) => { runShell = v; },
  searchFiles: (v) => { searchFiles = v; }, searchMail: (v) => { searchMail = v; },
  sendMail: (v) => { sendMail = v; }, sendMailReply: (v) => { sendMailReply = v; },
  sendNotification: (v) => { sendNotification = v; }, smartHeadTail: (v) => { smartHeadTail = v; },
  startStaticServer: (v) => { startStaticServer = v; }, stopStaticServer: (v) => { stopStaticServer = v; },
  takeScreenshot: (v) => { takeScreenshot = v; }, webFetch: (v) => { webFetch = v; },
  webSearch: (v) => { webSearch = v; },
});
// @a4-prelude-end

// ── LSP Manager injection ──
// The orchestrator sets this when LSP is active for a coding task.
let _lspManager = null;

function setLspManager(mgr) { _lspManager = mgr; }
function getLspManager() { return _lspManager; }

function lspAfterEditEnabled() {
  return process.env.MEMDA_CODING_LSP_AFTER_EDIT !== '0' && process.env.MEMDA_LSP_AFTER_EDIT !== '0';
}

async function diagnosticsForFile(filePath) {
  const lspManager = _lspManager;
  if (!lspAfterEditEnabled() || !lspManager) return '';
  try {
    const resolved = path.resolve(filePath);
    if (typeof lspManager.touchFile === 'function') {
      await lspManager.touchFile(resolved, true);
    } else if (typeof lspManager.ensureClient === 'function') {
      const client = await lspManager.ensureClient(resolved);
      if (client?.touchFile) {
        const wait = client.waitForDiagnostics ? client.waitForDiagnostics(resolved) : Promise.resolve();
        await client.touchFile(resolved);
        await wait;
      }
    }

    let issues = [];
    if (typeof lspManager.diagnostics === 'function') {
      const all = await lspManager.diagnostics();
      issues = findDiagnosticsForPath(all, resolved, filePath);
    }
    if (!issues.length && typeof lspManager.ensureClient === 'function') {
      const client = await lspManager.ensureClient(resolved);
      if (client?.getFileDiagnostics) issues = client.getFileDiagnostics(resolved) || [];
    }
    if (!issues.length) return '';
    const { diagnosticReport } = require('./lsp-client');
    return diagnosticReport(resolved, issues);
  } catch {
    return '';
  }
}

function findDiagnosticsForPath(all, resolved, original) {
  if (!all || typeof all !== 'object') return [];
  if (all[resolved]) return all[resolved];
  if (all[original]) return all[original];
  let resolvedReal = '';
  try { resolvedReal = fs.realpathSync.native(resolved); } catch { /* expected: realpathSync of the diagnostics target path — ENOENT when the LSP reported a file that no longer exists on disk; resolvedReal stays '' and only exact-string matches apply */ }
  for (const [candidate, issues] of Object.entries(all)) {
    if (candidate === resolved || candidate === original) return issues || [];
    try {
      if (resolvedReal && fs.realpathSync.native(candidate) === resolvedReal) return issues || [];
    } catch { /* expected: realpathSync of one diagnostics candidate path — ENOENT for a file the LSP still lists after deletion; that candidate is skipped and the loop continues */ }
  }
  return [];
}

async function appendLspDiagnostics(result, filePaths) {
  const paths = [...new Set([].concat(filePaths || []).filter(Boolean).map((p) => path.resolve(p)))];
  if (!paths.length || !lspAfterEditEnabled()) return result;
  const reports = [];
  for (const filePath of paths) {
    const report = await diagnosticsForFile(filePath);
    if (report) reports.push(report);
  }
  if (!reports.length) return result;
  if (result && typeof result === 'object' && !Array.isArray(result)) {
    return {
      ...result,
      lsp_diagnostics: reports.join('\n'),
      diagnostic_hint: 'LSP errors detected after this edit. Fix them before claiming completion.',
    };
  }
  return `${String(result)}\n\n${reports.join('\n')}\nLSP errors detected after this edit. Fix them before claiming completion.`;
}

async function formatAfterEdit(filePath, projectRoot) {
  const { formatEditedFile } = require('../coding/project-formatter');
  const result = await formatEditedFile(filePath, { projectRoot: projectRoot || path.dirname(filePath) });
  const { content, ...evidence } = result;
  return { content, evidence };
}

const FILE_EDIT_LOCKS = new Map();

async function withFileEditLock(filePath, fn) {
  const key = path.resolve(filePath);
  const prior = FILE_EDIT_LOCKS.get(key) || Promise.resolve();
  let release;
  const current = new Promise((resolve) => { release = resolve; });
  const chain = prior.then(() => current, () => current);
  FILE_EDIT_LOCKS.set(key, chain);
  await prior.catch(() => { /* expected: prior holder of this file-edit lock rejected — that error was already delivered to the prior caller; this waiter only needs the lock chain to have settled */ });
  try {
    return await fn();
  } finally {
    release();
    if (FILE_EDIT_LOCKS.get(key) === chain) {
      FILE_EDIT_LOCKS.delete(key);
    }
  }
}

let readFile, writeFile, deleteFile, editFile; srv.$step(() => { ({
  readFile,
  writeFile,
  deleteFile,
  editFile,
} = createLocalFileOperations({
  resolveToolPath,
  resolveProjectPath,
  realpathBestEffort,
  isBinaryFile,
  withFileEditLock,
  formatAfterEdit,
  appendLspDiagnostics,
  loadReadInstructionMetadata,
  defaultReadLimit: DEFAULT_READ_LIMIT,
  maxLineLength: MAX_LINE_LENGTH,
  maxLineSuffix: MAX_LINE_SUFFIX,
  maxReadBytes: MAX_READ_BYTES,
})); }, 'const');

// ── Tool executor dispatch ──

async function executeLocalTool(name, input, ctx = {}) {
  // LSP tools — language-aware code intelligence
  if (name.startsWith('lsp_')) {
    return _executeLspTool(name, input);
  }

  // Codex-aligned write boundary: a coding turn confines all filesystem WRITES to the
  // session's project root — OS-sandboxed for run_shell, a path check for write_file.
  // This is the real enforcement that replaces the old name-pattern clone block.
  const boundary = require('../coding/output-boundary');
  const outputRoot = (ctx && ctx.confineWrites && boundary.confineEnabled())
    ? boundary.resolveOutputRoot(ctx)
    : null;

  switch (name) { case 'github_accounts': case 'github_read': case 'github_search': return GITHUB_LOCAL_TOOLS.executeLocal(name, input, ctx, { githubTools: require('../github/tools'), ctmContextClient: require('../memory/ctm-context-client') }); // github-connected-accounts: the three read-only GitHub chat twins share ONE row — same factory/helpers as the MCP lane
    case 'run_shell': return runShell({
      command: input.command,
      args: input.args,
      timeout_ms: input.timeout_ms,
      cwd: input.cwd || ctx?.cwd,
      background: input.background,
      sessionId: input.sessionId || input.session_id,
      persist: input.persist,
      signal: ctx?.signal || undefined,
      onProgress: ctx?.onProgress || undefined,
      sandboxWrites: !!outputRoot,
      requireContainment: ctx?.requireContainment === true,
      // Topology is resolved once inside runShell against sandboxRoot. Supplying only
      // base roots here prevents cwd=subdir from losing Git protected-path denies.
      writableRoots: outputRoot ? [outputRoot, os.tmpdir()] : undefined,
      sandboxRoot: outputRoot || ctx?.projectRoot || input.projectRoot || ctx?.cwd,
      sandboxMode: input.__sandboxMode || '',
      additionalWritableRoots: input.__sandboxWritableRoots || [],
      executionGrant: ctx?.executionGrant || null,
      onExecutionGrantEvent: ctx?.onExecutionGrantEvent || null,
      executionScopeInput: input,
      projectRoot: ctx?.projectRoot || input.projectRoot || ctx?.cwd,
    });
    case 'bg_output': return bgOutput(input);
    case 'bg_kill': return bgKill(input);
    case 'read_file': return readFile(input.file_path, { max_bytes: input.max_bytes, offset: input.offset, limit: input.limit, sessionId: input.sessionId, instructionSessionId: input.instructionSessionId || ctx?.instructionSessionId, projectRoot: input.projectRoot, proofContext: ctx });
    case 'write_file': return writeFile(input.file_path, input.content, { sessionId: input.sessionId, projectRoot: input.projectRoot || ctx?.projectRoot, allowOutsideRoot: input.__approvedOutsideRoot, proofContext: ctx });
    case 'delete_file': return deleteFile(input.file_path, { projectRoot: input.projectRoot || ctx?.projectRoot, proofContext: ctx });
    case 'search_files': return searchFiles(input.query, input);
    case 'screenshot': return takeScreenshot(input);
    case 'browser_screenshot': return browserScreenshot(input);
    case 'browser_smoke_test': return browserSmokeTest(input);
    case 'check_url': return checkUrl(input);
    case 'start_static_server': return startStaticServer(input);
    case 'stop_static_server': return stopStaticServer(input);
    case 'pdf_info': return pdfInfo(input);
    case 'pdf_render_pages': return pdfRenderPages(input);
    case 'pdf_read_pages': return pdfReadPages(input);
    case 'make_pdf': return makePdf(input);
    case 'clipboard_read': return clipboardRead();
    case 'clipboard_write': return clipboardWrite(input.text);
    case 'open_url': return openUrl(input.url);
    case 'open_app': return openApp(input.app_name);
    case 'notification': return sendNotification(input.title, input.message, input);
    case 'applescript': return runAppleScript(input.script);
    case 'calendar_events': return getCalendarEvents(input);
    case 'calendar_list': return listCalendars(input);
    case 'calendar_create': return createCalendarEvent(input);
    case 'reminder_create': return createReminder(input);
    case 'mail_messages': return getMailMessages(input);
    case 'mail_read': return readMailMessage(input);
    case 'mail_search': return searchMail(input);
    case 'mail_attachments': return mailAttachments(input);
    case 'mail_attachment_download': return downloadMailAttachment(input);
    case 'mail_send': return sendMail(input);
    case 'mail_reply': return sendMailReply(input);
    case 'slack_send_message': {
      const slackMcp = ctx.slackMcp || require('./slack-mcp');
      const { sendSlackMessageWithVerification } = require('../lib/slack-delivery-verification');
      return sendSlackMessageWithVerification(input, {
        callSlackMcp: slackMcp.callSlackMcp.bind(slackMcp),
        retryDelayMs: ctx.slackVerificationRetryDelayMs,
        sleep: ctx.sleep,
      });
    }
    case 'drive_search': return driveSearch(input);
    case 'drive_read': return driveRead(input);
    case 'system_info': return getSystemInfo();
    case 'web_fetch': return webFetch(input.url, input);
    case 'web_search': return webSearch(input);
    case 'ingest_folder': return ingestFolder(input);
    case 'glob': return globFiles(input);
    case 'grep_files': return grepFiles(input);
    case 'list_directory': return listDirectory(input);
    case 'claude_code': return runClaudeCode(input);
    case 'edit_file': return editFile(input.file_path, input.old_string, input.new_string, input.replace_all, { sessionId: input.sessionId, projectRoot: input.projectRoot || ctx?.projectRoot, allowOutsideRoot: input.__approvedOutsideRoot, proofContext: ctx });
    case 'apply_patch': return applyPatchTool(input.patch_text, { sessionId: input.sessionId, projectRoot: input.projectRoot });
    case 'multi_edit': return multiEditTool(input.file_path, input.edits, { sessionId: input.sessionId, projectRoot: input.projectRoot || ctx?.projectRoot });
    default: return _executePluginTool(name, input, ctx); // null when not a plugin tool either
  }
}

// Plugin-registered tools (shared/plugin-host api.tools.register). Handlers get the
// caller's ctx plus `ctx.mcp` (configured MCP server names + callTool) so a plugin
// can reach an MCP server without requiring Memda internals.
function _executePluginTool(name, input, ctx) {
  const tool = require('@memda/shared/plugin-host').getTool(name);
  if (!tool) return null;
  const mcp = {
    listServers: () => Object.keys(require('../skills/mcp-client').loadMcpConfigs() || {}),
    callTool: (server, toolName, args) => require('../skills/mcp-client').callMcpTool(server, toolName, args),
  };
  return Promise.resolve().then(() => tool.handler(input || {}, { ...(ctx || {}), mcp }));
}

/** Built-in local tool definitions plus plugin-registered tools (same shape). */
function listLocalToolDefinitions() {
  const builtins = new Set(LOCAL_TOOL_DEFINITIONS.map((tool) => tool.name));
  const pluginTools = require('@memda/shared/plugin-host').listToolDefinitions().filter((tool) => !builtins.has(tool.name));
  return pluginTools.length ? [...LOCAL_TOOL_DEFINITIONS, ...pluginTools] : LOCAL_TOOL_DEFINITIONS;
}

// ── Edit File (fuzzy replacer chain) ──
// Ported from OpenCode (https://github.com/anomalyco/opencode) — 9-strategy fuzzy matching

let multiEdit; srv.$step(() => { ({ multiEdit } = require('./edit-replacers')); }, 'const');
let applyPatch; srv.$step(() => { ({ applyPatch } = require('./patch')); }, 'const');

async function applyPatchTool(patchText, { sessionId, projectRoot } = {}) {
  if (!patchText) throw new Error('patch_text is required');
  const result = await applyPatch(patchText, { baseDir: projectRoot });
  if (sessionId) {
    const FileTracker = require('./file-tracker');
    const trackingWarnings = [];
    for (const filePath of [...(result.added || []), ...(result.modified || [])]) {
      try {
        await FileTracker.recordCurrent(filePath, sessionId);
      } catch (err) {
        trackingWarnings.push(`Failed to refresh file tracker for ${filePath}: ${err.message}`);
      }
    }
    for (const filePath of result.deleted || []) {
      FileTracker.forgetFile(filePath, sessionId);
    }
    if (trackingWarnings.length > 0) result.tracking_warnings = trackingWarnings;
  }
  return appendLspDiagnostics(result, [...(result.added || []), ...(result.modified || [])]);
}

async function multiEditTool(filePath, edits, { sessionId, projectRoot } = {}) {
  if (!filePath || !edits || !Array.isArray(edits)) throw new Error('file_path and edits array are required');
  const resolved = resolveToolPath(filePath, projectRoot);
  return withFileEditLock(resolved, async () => {
    let FileTracker = null;
    if (sessionId) {
      FileTracker = require('./file-tracker');
      await FileTracker.assertUnchanged(resolved, sessionId);
    }
    const result = multiEdit(resolved, edits);
    const formatting = result.edits_applied > 0 ? await formatAfterEdit(resolved, projectRoot) : null;
    if (FileTracker && result.edits_applied > 0) await FileTracker.recordCurrent(resolved, sessionId);
    return result.edits_applied > 0 ? appendLspDiagnostics({
      ...result,
      bytes: Buffer.byteLength(formatting.content),
      content: formatting.content,
      formatting: formatting.evidence,
    }, resolved) : result;
  });
}

// ── Enhanced Glob ──
// Ported from OpenCode's glob.ts (packages/opencode/src/tool/glob.ts).
// Switches from `find` to `rg --files`, adds mtime sort, increases limit to 100.

async function globFiles({ pattern, directory, max_results = 100, projectRoot }) {
  if (!pattern) throw new Error('pattern is required');
  const searchDir = directory ? resolveToolPath(directory, projectRoot) : (projectRoot || HOME);

  // Prefer rg --files --glob (fast, gitignore-aware)
  const hasRg = fs.existsSync('/opt/homebrew/bin/rg') || fs.existsSync('/usr/local/bin/rg');
  let files;

  if (hasRg) {
    const args = ['--files', '--glob', pattern,
      '--glob', '!node_modules', '--glob', '!.git',
      searchDir];
    try {
      const { stdout } = await execFileAsync('rg', args, { timeout: 15000, maxBuffer: 2 * 1024 * 1024 });
      files = stdout.trim().split('\n').filter(Boolean);
    } catch (err) {
      // rg returns exit code 1 when no files found (stderr may have warnings)
      if (err.code === 1 || err.code === 2) {
        files = (err.stdout || '').trim().split('\n').filter(Boolean);
      } else {
        throw err;
      }
    }
  } else {
    // Fallback to find
    const args = [searchDir, '-maxdepth', '8'];
    if (pattern.includes('/')) {
      args.push('-path', `*${pattern}`);
    } else {
      args.push('-name', pattern);
    }
    args.push('-type', 'f', '-not', '-path', '*/node_modules/*', '-not', '-path', '*/.git/*');
    const { stdout } = await execFileAsync('find', args, { timeout: 15000, maxBuffer: 1024 * 1024 });
    files = stdout.trim().split('\n').filter(Boolean);
  }

  // Get mtime for sorting (ported from OpenCode's glob.ts mtime sort)
  const withMtime = [];
  for (const file of files.slice(0, max_results + 10)) { // over-fetch slightly for accurate sort
    try {
      const stat = fs.statSync(file);
      withMtime.push({ path: file, mtime: stat.mtimeMs });
    } catch {
      withMtime.push({ path: file, mtime: 0 });
    }
  }

  // Sort by mtime descending (newest first)
  withMtime.sort((a, b) => b.mtime - a.mtime);

  const truncated = withMtime.length > max_results;
  const result = withMtime.slice(0, max_results).map(f => f.path);

  return { count: result.length, files: result, truncated };
}

// ── Enhanced Grep ──
// Ported from OpenCode's grep.ts (packages/opencode/src/tool/grep.ts).
// Adds: mtime sorting, line capping at 2000 chars, file-grouped output, limit 100.

const GREP_MAX_LINE_LENGTH = 2000;

async function grepFiles({ pattern, directory, file_pattern, max_results = 100, case_insensitive, projectRoot }) {
  if (!pattern) throw new Error('pattern is required');
  const searchDir = directory ? resolveToolPath(directory, projectRoot) : (projectRoot || HOME);

  // Use rg if available, fallback to grep
  const hasRg = fs.existsSync('/opt/homebrew/bin/rg') || fs.existsSync('/usr/local/bin/rg');
  let cmd, args;
  if (hasRg) {
    cmd = 'rg';
    args = ['--max-count', '5', '--max-filesize', '1M', '-n', '--no-heading', '--with-filename',
      '--glob', '!node_modules', '--glob', '!.git'];
    if (case_insensitive) args.push('-i');
    if (file_pattern) args.push('--glob', file_pattern);
    args.push(pattern, searchDir);
  } else {
    cmd = 'grep';
    args = ['-rn', '--max-count=5', '--exclude-dir=node_modules', '--exclude-dir=.git'];
    if (case_insensitive) args.push('-i');
    if (file_pattern) args.push('--include', file_pattern);
    args.push(pattern, searchDir);
  }

  let rawLines;
  try {
    const { stdout } = await execFileAsync(cmd, args, { timeout: 15000, maxBuffer: 2 * 1024 * 1024 });
    rawLines = stdout.trim().split('\n').filter(Boolean);
  } catch (err) {
    if (err.code === 1) return { count: 0, matches: [] };
    throw err;
  }

  if (rawLines.length === 0) return { count: 0, matches: [] };

  // Parse matches and group by file — ported from OpenCode's grep.ts
  const matchesByFile = new Map(); // filePath -> [{ line, text }]
  for (const raw of rawLines) {
    // Format: /path/to/file:lineNum:text
    const firstColon = raw.indexOf(':');
    if (firstColon === -1) continue;
    const secondColon = raw.indexOf(':', firstColon + 1);
    if (secondColon === -1) continue;
    const filePath = raw.substring(0, firstColon);
    const lineNum = raw.substring(firstColon + 1, secondColon);
    let text = raw.substring(secondColon + 1);
    // Cap long lines (ported from OpenCode's grep.ts MAX_LINE_LENGTH)
    if (text.length > GREP_MAX_LINE_LENGTH) {
      text = text.substring(0, GREP_MAX_LINE_LENGTH) + '...';
    }
    if (!matchesByFile.has(filePath)) matchesByFile.set(filePath, []);
    matchesByFile.get(filePath).push({ line: lineNum, text });
  }

  // Get mtime for each file and sort by mtime descending (newest first)
  const fileEntries = [];
  for (const [filePath, matches] of matchesByFile) {
    let mtime = 0;
    try {
      const stat = fs.statSync(filePath);
      mtime = stat.mtimeMs;
    } catch { /* expected: file can vanish between the glob and the stat; mtime stays 0 so it sorts last */ }
    fileEntries.push({ filePath, matches, mtime });
  }
  fileEntries.sort((a, b) => b.mtime - a.mtime);

  // Build file-grouped output (ported from OpenCode's grep.ts output format)
  const output = [];
  let totalMatches = 0;
  for (const entry of fileEntries) {
    if (totalMatches >= max_results) break;
    output.push(`${entry.filePath}:`);
    for (const match of entry.matches) {
      if (totalMatches >= max_results) break;
      output.push(`  Line ${match.line}: ${match.text}`);
      totalMatches++;
    }
    output.push(''); // blank line between files
  }

  const truncated = rawLines.length > max_results;
  if (truncated) {
    output.push(`(Results truncated: showing ${max_results} of ${rawLines.length} matches. Consider using a more specific path or pattern.)`);
  }

  return { count: totalMatches, matches: output, truncated };
}

// ── List Directory ──
// Ported from OpenCode's ls.ts (packages/opencode/src/tool/ls.ts).
// Tree listing with gitignore-aware filtering, depth limit.

const LS_IGNORE_PATTERNS = new Set([
  'node_modules', '__pycache__', '.git', 'dist', 'build', 'target',
  'vendor', '.idea', '.vscode', '.zig-cache', 'zig-out', '.coverage',
  'coverage', 'tmp', 'temp', '.cache', 'cache', 'logs', '.venv', 'venv', 'env',
]);
const LS_DEFAULT_DEPTH = 3;
const LS_LIMIT = 100;

async function listDirectory({ directory, depth, projectRoot }) {
  if (!directory) throw new Error('directory is required');
  const resolved = resolveToolPath(directory, projectRoot);
  const maxDepth = depth || LS_DEFAULT_DEPTH;

  const entries = [];
  let truncated = false;

  function walk(dir, currentDepth, prefix) {
    if (currentDepth > maxDepth || entries.length >= LS_LIMIT) {
      if (entries.length >= LS_LIMIT) truncated = true;
      return;
    }
    let items;
    try {
      items = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    items.sort((a, b) => a.name.localeCompare(b.name));
    // Directories first, then files
    const dirs = items.filter(i => i.isDirectory() && !LS_IGNORE_PATTERNS.has(i.name) && !i.name.startsWith('.'));
    const files = items.filter(i => !i.isDirectory() && !i.name.startsWith('.'));
    for (const d of dirs) {
      if (entries.length >= LS_LIMIT) { truncated = true; return; }
      entries.push(`${prefix}${d.name}/`);
      walk(path.join(dir, d.name), currentDepth + 1, prefix + '  ');
    }
    for (const f of files) {
      if (entries.length >= LS_LIMIT) { truncated = true; return; }
      entries.push(`${prefix}${f.name}`);
    }
  }

  entries.push(resolved + '/');
  walk(resolved, 1, '  ');

  let content = entries.join('\n');
  if (truncated) {
    content += `\n\n(Truncated: showing first ${LS_LIMIT} entries. Use a more specific path.)`;
  }

  return { tree: content, count: entries.length - 1, truncated };
}

// ── Claude Code Dispatch ──

async function runClaudeCode({ prompt, cwd, max_turns = 10 }) {
  if (!prompt) throw new Error('prompt is required');
  // Check if claude CLI is available
  const claudePath = '/usr/local/bin/claude';
  const homeClaudePath = path.join(HOME, '.local', 'bin', 'claude');
  const npxClaude = 'npx';
  let cmd, cmdArgs;

  if (fs.existsSync(claudePath)) {
    cmd = claudePath;
    cmdArgs = ['--print', '--max-turns', String(max_turns), '-p', prompt];
  } else if (fs.existsSync(homeClaudePath)) {
    cmd = homeClaudePath;
    cmdArgs = ['--print', '--max-turns', String(max_turns), '-p', prompt];
  } else {
    // Try via npx
    cmd = npxClaude;
    cmdArgs = ['@anthropic-ai/claude-code', '--print', '--max-turns', String(max_turns), '-p', prompt];
  }

  if (cwd) {
    // Validate cwd is under HOME
    const resolvedCwd = path.resolve(cwd);
    if (!resolvedCwd.startsWith(HOME)) throw new Error('Working directory must be under HOME');
  }

  const { stdout, stderr } = await execFileAsync(cmd, cmdArgs, {
    cwd: cwd || HOME,
    timeout: 300000, // 5 min timeout
    maxBuffer: 2 * 1024 * 1024, // 2MB
    env: buildAgentShellEnv({ HOME }),
  });

  const output = smartHeadTail(stdout, 'claude-code-stdout', { maxChars: 50000, direction: 'head+tail' });
  const errOutput = stderr ? smartHeadTail(stderr, 'claude-code-stderr', { maxChars: 2000, direction: 'head+tail' }) : { content: '', truncated: false };
  return {
    output: output.content,
    stderr: errOutput.content,
    truncated: output.truncated || errOutput.truncated,
  };
}

async function ingestFolder(input) {
  const { execFileSync } = require('child_process');
  const scriptPath = path.join(__dirname, '..', 'skills', '_bundled', 'file-ingest', 'run.js');
  const config = JSON.stringify({ folder: input.folder, pattern: input.pattern, recursive: input.recursive });
  try {
    const result = execFileSync(process.execPath, [scriptPath, config], {
      encoding: 'utf8', timeout: 60000, env: buildAgentShellEnv({ SKILL_CONFIG: config }),
    });
    return result;
  } catch (e) {
    return 'Error: ' + (e.stderr || e.message);
  }
}

// ── LSP Tool Execution ──
// Ported from OpenCode (https://github.com/anomalyco/opencode)

async function _executeLspTool(name, input) {
  const lspManager = _lspManager;

  switch (name) {
    case 'lsp_symbols': {
      if (!lspManager) return { available: false, reason: 'LSP not initialized for this task' };
      const symbols = await lspManager.documentSymbols(input.file_path);
      if (symbols.length === 0) {
        const server = lspManager._findServer(path.extname(input.file_path));
        if (!server) return { available: false, reason: `No language server for ${path.extname(input.file_path)} files` };
        return { symbols: [], note: 'No symbols found (server may still be loading)' };
      }
      return { symbols };
    }

    case 'lsp_definition': {
      if (!lspManager) return { available: false, reason: 'LSP not initialized for this task' };
      await lspManager.touchFile(input.file_path, false);
      const locations = await lspManager.definition(input.file_path, input.line, input.character);
      const { fileURLToPath } = require('node:url');
      return { locations: locations.map(loc => ({
        file: loc.uri ? fileURLToPath(loc.uri) : null,
        range: loc.range,
      })) };
    }

    case 'lsp_references': {
      if (!lspManager) return { available: false, reason: 'LSP not initialized for this task' };
      await lspManager.touchFile(input.file_path, false);
      const { fileURLToPath: toPath } = require('node:url');
      const refs = await lspManager.references(input.file_path, input.line, input.character);
      return { references: refs.map(ref => ({
        file: ref.uri ? toPath(ref.uri) : null,
        range: ref.range,
      })) };
    }

    case 'lsp_diagnostics': {
      if (!lspManager) return { available: false, reason: 'LSP not initialized for this task' };
      await lspManager.touchFile(input.file_path, true);
      const client = await lspManager.ensureClient(input.file_path);
      const diags = client ? client.getFileDiagnostics(input.file_path) : [];
      const { prettyDiagnostic } = require('./lsp-client');
      const errors = diags.filter(d => d.severity === 1);
      const warnings = diags.filter(d => d.severity === 2);
      return {
        errors: errors.map(prettyDiagnostic),
        warnings: warnings.map(prettyDiagnostic),
        errorCount: errors.length,
        warningCount: warnings.length,
      };
    }

    // Ported from OpenCode (packages/opencode/src/lsp/index.ts)
    case 'lsp_hover': {
      if (!lspManager) return { available: false, reason: 'LSP not initialized for this task' };
      await lspManager.touchFile(input.file_path, false);
      const hover = await lspManager.hover(input.file_path, input.line, input.character);
      if (!hover) return { hover: null, note: 'No hover information available at this position' };
      return { hover };
    }

    case 'lsp_implementation': {
      if (!lspManager) return { available: false, reason: 'LSP not initialized for this task' };
      await lspManager.touchFile(input.file_path, false);
      const { fileURLToPath: implToPath } = require('node:url');
      const impls = await lspManager.implementation(input.file_path, input.line, input.character);
      return { implementations: impls.map(loc => ({
        file: loc.uri ? implToPath(loc.uri) : null,
        range: loc.range,
      })) };
    }

    default:
      return null;
  }
}
// @a4-epilogue-begin
srv.$provide({
  get setLspManager() { return setLspManager; }, get getLspManager() { return getLspManager; },
  get appendLspDiagnostics() { return appendLspDiagnostics; }, get readFile() { return readFile; },
  get writeFile() { return writeFile; }, get deleteFile() { return deleteFile; },
  get executeLocalTool() { return executeLocalTool; },
  get listLocalToolDefinitions() { return listLocalToolDefinitions; }, get globFiles() { return globFiles; },
  get grepFiles() { return grepFiles; }, get listDirectory() { return listDirectory; },
}, 'fffcccfffff');
}; // @a4-epilogue-end
