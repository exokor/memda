// @a4-section local-tools/2-has-shell-control-arg -- moved verbatim from ../local-tools.js (V lines 1753-2409) by tools/split-section.js. Edit the body
// normally; after any edit run `node tools/split-section.js rebuild <entry>` (see docs/contributing/split-files.md).
module.exports = function a4Section(srv) { // @a4-prelude-begin
'use strict';
const require = srv.$require;
let DEFAULT_SHELL_TIMEOUT_MS, HOME, MAX_SHELL_TIMEOUT_MS, SHELL_TIMEOUT_OUTPUT_CHARS, _sanitizeAttachmentFilename,
  classifySandboxDenial, destructiveAskEnabled, execFileAsync, execWithForceKill, executeShellCommand, fs,
  maybeSandboxShellArgv, os, path, runShellBackground, shellEscape, shellSandbox, smartHeadTail;
srv.$mirrors({
  DEFAULT_SHELL_TIMEOUT_MS: (v) => { DEFAULT_SHELL_TIMEOUT_MS = v; }, HOME: (v) => { HOME = v; },
  MAX_SHELL_TIMEOUT_MS: (v) => { MAX_SHELL_TIMEOUT_MS = v; },
  SHELL_TIMEOUT_OUTPUT_CHARS: (v) => { SHELL_TIMEOUT_OUTPUT_CHARS = v; },
  _sanitizeAttachmentFilename: (v) => { _sanitizeAttachmentFilename = v; },
  classifySandboxDenial: (v) => { classifySandboxDenial = v; },
  destructiveAskEnabled: (v) => { destructiveAskEnabled = v; }, execFileAsync: (v) => { execFileAsync = v; },
  execWithForceKill: (v) => { execWithForceKill = v; },
  executeShellCommand: (v) => { executeShellCommand = v; }, fs: (v) => { fs = v; },
  maybeSandboxShellArgv: (v) => { maybeSandboxShellArgv = v; }, os: (v) => { os = v; },
  path: (v) => { path = v; }, runShellBackground: (v) => { runShellBackground = v; },
  shellEscape: (v) => { shellEscape = v; }, shellSandbox: (v) => { shellSandbox = v; },
  smartHeadTail: (v) => { smartHeadTail = v; },
});
// @a4-prelude-end

function hasShellControlArg(args) {
  if (!Array.isArray(args)) return false;
  return args.some((arg) => /^(?:[<>]|<<|>>|\||&&|\|\||;)$/.test(String(arg || '').trim()));
}

// Cloning a project/site into a working copy is the scatter antipattern: `cp -R` the
// source into variant throwaway trees the user never opened, then editing those
// instead of the real file. `cp` has legitimate uses, so we don't hard-block it — we
// surface a non-fatal hint steering the agent back to editing the target in place.
// Matches recursive copies (cp -R/-r/-a, --recursive/--archive) and rsync, not plain
// single-file copies.
const PROJECT_CLONE_RE = /\bcp\s+(?:-[a-zA-Z]*[rRa][a-zA-Z]*|--(?:recursive|archive))\b|\brsync\b/;
const CLONE_ADVISORY = 'Recursive directory copy detected. Do not clone a project/site into a copy or variant directory (e.g. *-fixed, *-v2, *-backup, a timestamped dir) as a place to work — that strands your edits in a throwaway tree the user never opens and forces re-investigation next turn. Edit the target files in place at their real path. If you were told to keep your version in a specific folder, create that ONE folder once and keep editing it; reuse a destination you already made instead of copying the source again.';
function looksLikeProjectClone(commandStr) {
  return typeof commandStr === 'string' && PROJECT_CLONE_RE.test(commandStr);
}

// NOTE: the scatter antipattern (fresh variant throwaway copies every turn) is now
// enforced by LOCATION, not by name. A coding turn confines all writes to the project
// root — OS-sandboxed for run_shell (see executeLocalTool → runShell sandboxWrites) and
// a path check in writeFile (coding/output-boundary.js). A sibling/parent copy is denied
// at the boundary regardless of command, tool, or name, so there is no variant-name
// blocklist to maintain or bypass. `looksLikeProjectClone` above remains only as a soft
// post-run advisory hint.

/**
 * Run a shell command with tree-sitter analysis gating.
 *
 * Accepts two formats:
 * - New: { command: 'grep -r TODO | wc -l' }  (single string, supports pipes/redirects)
 * - Legacy: runShell(command, args, { timeout_ms }) OR runShell({ command, args, timeout_ms, cwd })
 *
 * @param {string|object} commandOrOpts - Command name (legacy) or options object (new)
 * @param {string[]} [legacyArgs] - Arguments (legacy format only)
 * @param {object} [legacyOpts] - Options (legacy format only)
 */
function cleanupTargetsFromAnalysis(analysis) {
  return (analysis?.actionPlan?.actions || [])
    .filter((action) => action.kind === 'delete_files')
    .flatMap((action) => (action.fileTargets || []).filter((target) => target.access === 'delete').map((target) => target.path));
}

function consumeGrantedCleanupCapabilities(executionGrant, analysis) {
  if (!executionGrant?.capabilityIds?.length) return { ok: true, reason: '' };
  const { defaultRunArtifactRegistry } = require('../coding/run-artifact-registry');
  return defaultRunArtifactRegistry.consumeGrantedCleanupTargets(
    cleanupTargetsFromAnalysis(analysis),
    executionGrant.capabilityIds,
  );
}

function notifyExecutionGrantEvent(observer, type, grant, detail = {}) {
  if (typeof observer !== 'function' || !grant) return;
  try {
    const pending = observer({
      type,
      grantId: grant.grantId || '',
      decisionId: grant.decisionId || '',
      planHash: grant.planHash || '',
      ...detail,
    });
    pending?.catch?.(() => {});
  } catch { /* expected: execution-grant observer callback — an observer that throws is a telemetry-consumer defect and must not alter the grant decision already recorded on the grant object; the observer owns its own error handling */ }
}

async function runShell(commandOrOpts, legacyArgs, legacyOpts) {
  let command, args, timeout_ms, cwd;

  let background = false;
  let sessionId = '';
  let persist = false;
  // signal: aborts the child when the turn is cancelled (user Stop). onProgress:
  // a heartbeat callback so a long-running command shows live motion instead of a
  // frozen "Running run_shell" card. Both are best-effort and optional.
  let signal = null;
  let onProgress = null;
  // Codex-aligned write boundary (coding turns): when sandboxWrites is set, the command
  // runs OS-contained so filesystem writes can only land under writableRoots (the project
  // root + tmp). This is the real enforcement that replaced the name-pattern clone block.
  let sandboxWrites = false;
  let writableRoots;
  let executionGrant = null;
  let executionScopeInput = null;
  let projectRoot = '';
  let sandboxRoot = '';
  let sandboxMode = '';
  let requireContainment = false;
  let additionalWritableRoots = [];
  let runtime = null;
  let onExecutionGrantEvent = null;
  let platform = process.platform;
  if (typeof commandOrOpts === 'object' && commandOrOpts !== null) {
    // New format: runShell({ command, args, timeout_ms, cwd, background, signal, onProgress })
    ({ command, args, timeout_ms = DEFAULT_SHELL_TIMEOUT_MS, cwd, background = false, sessionId = '', persist = false, signal = null, onProgress = null, sandboxWrites = false, writableRoots = undefined, executionGrant = null, executionScopeInput = null, projectRoot = '', sandboxRoot = '', sandboxMode = '', additionalWritableRoots = [], requireContainment = false, runtime = null, onExecutionGrantEvent = null, platform = process.platform } = commandOrOpts);
  } else {
    // Legacy format: runShell(command, args, { timeout_ms })
    command = commandOrOpts;
    args = legacyArgs;
    const opts = legacyOpts || {};
    timeout_ms = opts.timeout_ms || DEFAULT_SHELL_TIMEOUT_MS;
    cwd = opts.cwd;
  }

  const { analyzeShellCommand, initParser } = require('./shell-analyzer');
  await initParser();

  let commandStr;
  if (args && Array.isArray(args) && args.length > 0) {
    if (hasShellControlArg(args)) {
      throw require('./shell-denial').structuredInvalidArgsError();
    }
    // Legacy (command, args) format — reconstruct as shell string
    commandStr = shellEscape(command) + ' ' + args.map(shellEscape).join(' ');
  } else {
    commandStr = command;
  }

  const analysis = await analyzeShellCommand(commandStr, cwd || process.cwd(), {
    projectRoot: projectRoot || cwd || process.cwd(),
  });
  if (analysis.denied) {
    // Safety-floor deny (sudo/dd/mkfs/... or a hard process-wrapper block) — never
    // approvable, so this never consults an execution grant. Flag off (legacy):
    // byte-identical bare Error / {ok:false,error} — no structured fields.
    if (destructiveAskEnabled()) {
      const { structuredForbidden, structuredForbiddenError } = require('./shell-denial');
      if (background) {
        return { ok: false, error: analysis.reason, ...structuredForbidden({ command: commandStr, reason: analysis.reason }) };
      }
      throw structuredForbiddenError({ command: commandStr, reason: analysis.reason });
    }
    if (background) return { ok: false, error: analysis.reason };
    throw new Error(analysis.reason);
  }
  const { validateExecutionGrantDetailed } = require('../coding/execution-grant');
  const grantValidation = validateExecutionGrantDetailed(executionGrant, {
    tool: 'run_shell',
    input: executionScopeInput || { command: commandStr, args, cwd, background, persist },
    cwd: cwd || process.cwd(),
    projectRoot: projectRoot || cwd || process.cwd(),
  });
  const authorized = grantValidation.valid;

  // Run contained in the OS sandbox when available. Otherwise the static allowlist
  // is the default path and an exact, opaque permission grant is the only override.
  const sandboxPolicyRoot = sandboxRoot || projectRoot || cwd || process.cwd();
  const sandboxPolicy = shellSandbox.resolveSandboxFilesystemPolicy(sandboxPolicyRoot, [
    ...(Array.isArray(writableRoots) ? writableRoots : []),
    ...(Array.isArray(additionalWritableRoots) ? additionalWritableRoots : []),
  ]);
  const effectiveRoots = sandboxPolicy.writableRoots;
  const sandboxArgv = maybeSandboxShellArgv(commandStr, cwd, {
    force: sandboxWrites || requireContainment,
    writableRoots: effectiveRoots,
    mode: sandboxMode,
    sandboxPolicy,
    commandClauses: analysis.commandTokens,
  });
  const sandboxBackend = sandboxArgv?.[0] === 'sandbox-exec' ? 'seatbelt'
    : (sandboxArgv?.[0] === 'bwrap' ? 'bubblewrap' : '');
  if (requireContainment && !sandboxArgv) {
    const {
      structuredContainmentUnavailable,
      structuredContainmentUnavailableError,
    } = require('./shell-denial');
    if (background) return { ok: false, ...structuredContainmentUnavailable({ command: commandStr }) };
    throw structuredContainmentUnavailableError({ command: commandStr });
  }
  // maybeSandboxShellArgv keeps returning null for a destructive head (its clause scan
  // checks the union SHELL_DENYLIST = SHELL_FORBIDDEN_FLOOR + SHELL_DESTRUCTIVE_ASK, see
  // shell-policy.js), so a destructive command is NEVER auto-sandbox-wrapped — the only
  // way past this gate for it is an execution grant issued by an approved 'allow_once'.
  if (!sandboxArgv && !analysis.allowed && !authorized) {
    // The permission decision for this command was already made by the controller
    // BEFORE _executeTool ran; `authorized` (validateExecutionGrant above) is the
    // carrier of that decision reaching this call. Not authorized here means either
    // no permission gate ran (headless/no controller) or the ask was denied — either
    // way this call must not execute.
    if (destructiveAskEnabled() && analysis.destructiveAsk) {
      const { structuredDestructiveAsk, structuredDestructiveAskError } = require('./shell-denial');
      if (background) {
        return { ok: false, error: analysis.reason, ...structuredDestructiveAsk({ command: commandStr, head: analysis.destructiveAsk }) };
      }
      throw structuredDestructiveAskError({ command: commandStr, head: analysis.destructiveAsk });
    }
    const { structuredGrantGate, structuredGrantGateError } = require('./shell-denial');
    if (process.env.MEMDA_SHELL_DENY_STRUCTURED === '0') throw new Error(analysis.reason);
    if (background) return { ok: false, ...structuredGrantGate({ command: commandStr, grantReason: grantValidation.reason }) };
    throw structuredGrantGateError({ command: commandStr, grantReason: grantValidation.reason });
  }

  // Background mode uses the same completed authorization decision; its runner still
  // performs the hard-deny scan before spawning.
  if (background) {
    return runShellBackground({
      command: commandStr,
      cwd,
      sessionId,
      persist,
      sandboxWrites,
      writableRoots,
      sandboxPolicy,
      executionGrant,
      executionScopeInput,
      projectRoot,
      requireContainment,
      onExecutionGrantEvent,
    });
  }

  if (!sandboxArgv && authorized) {
    const { consumeExecutionGrant } = require('../coding/execution-grant');
    const consumed = consumeExecutionGrant(executionGrant, {
      tool: 'run_shell',
      input: executionScopeInput || { command: commandStr, args, cwd, background, persist },
      cwd: cwd || process.cwd(),
      projectRoot: projectRoot || cwd || process.cwd(),
    }, executionGrant?.planHash ? { planHash: analysis.actionPlan?.planHash || '' } : {});
    if (!consumed.valid) {
      throw require('./shell-denial').structuredGrantGateError({
        command: commandStr,
        grantReason: consumed.reason,
      });
    }
    notifyExecutionGrantEvent(onExecutionGrantEvent, 'grant_consumed', executionGrant);
    const cleanup = consumeGrantedCleanupCapabilities(executionGrant, analysis);
    if (!cleanup.ok) {
      throw require('./shell-denial').structuredGrantGateError({
        command: commandStr,
        grantReason: cleanup.reason,
      });
    }
  }

  // Per-command timeout: honor the caller's value (the controller defaults it from
  // MEMDA_SHELL_TIMEOUT_MS) but clamp to a hard ceiling so a single command can
  // never wedge a turn indefinitely.
  const SHELL_PROGRESS_AFTER_MS = Number(process.env.MEMDA_SHELL_PROGRESS_AFTER_MS) || 8000;
  let effectiveTimeout = Number(timeout_ms) > 0
    ? Number(timeout_ms)
    : (Number(process.env.MEMDA_SHELL_TIMEOUT_MS) || DEFAULT_SHELL_TIMEOUT_MS);
  effectiveTimeout = Math.min(effectiveTimeout, MAX_SHELL_TIMEOUT_MS);
  const runtimeNow = typeof runtime?.now === 'function' ? runtime.now : Date.now;
  const executeWithKill = typeof runtime?.execWithForceKill === 'function'
    ? runtime.execWithForceKill
    : execWithForceKill;
  // Heartbeat: surface a "still running (Ns)" progress beat for long commands so a
  // multi-second shell step doesn't read as a frozen card. Gated by MEMDA_SHELL_PROGRESS.
  const startedAt = runtimeNow();
  const progressEnabled = typeof onProgress === 'function' && process.env.MEMDA_SHELL_PROGRESS !== '0';
  let hbTimer = null;
  if (progressEnabled) {
    hbTimer = setInterval(() => {
      const elapsedMs = runtimeNow() - startedAt;
      try {
        onProgress({
          type: 'shell_progress',
          message: `run_shell still running (${Math.round(elapsedMs / 1000)}s): ${commandStr.slice(0, 80)}`,
          elapsedMs,
          command: commandStr.slice(0, 200),
        });
      } catch { /* expected: onProgress shell_progress heartbeat — a progress consumer that throws (stream already closed by the session) must not kill the still-running shell command; the final result is still delivered on completion */ }
    }, SHELL_PROGRESS_AFTER_MS);
    if (hbTimer.unref) hbTimer.unref();
  }

  // Serial loops (for…do…done / while…do…done) of separate sub-commands are the
  // classic budget sink — nudge the model toward one batched command or background.
  const looksLikeSerialLoop = /\bfor\b[\s\S]*\bdo\b[\s\S]*\bdone\b/.test(commandStr) || /\bwhile\b[\s\S]*\bdo\b[\s\S]*\bdone\b/.test(commandStr);

  try {
    notifyExecutionGrantEvent(onExecutionGrantEvent, 'spawn_started', executionGrant);
    // The argv (and the sandbox branch) is chosen in executeShellCommand.
    const { stdout, stderr } = await executeShellCommand({ executeWithKill, sandboxArgv, commandStr, platform,
      cwd, kill: { timeoutMs: effectiveTimeout, signal } });
    const elapsedMs = runtimeNow() - startedAt;
    const result = {
      stdout,
      stderr,
    };
    if (looksLikeSerialLoop && elapsedMs >= SHELL_PROGRESS_AFTER_MS) {
      result.hint = `This serial loop took ${Math.round(elapsedMs / 1000)}s. For many similar operations, prefer ONE batched command (most CLIs accept multiple paths) or run it with background:true and poll bg_output, instead of a loop of separate run_shell calls.`;
    }
    if (looksLikeProjectClone(commandStr)) {
      result.hint = result.hint ? `${result.hint} ${CLONE_ADVISORY}` : CLONE_ADVISORY;
    }
    result.sandbox = sandboxArgv
      ? { contained: true, backend: sandboxBackend, writable_roots: effectiveRoots }
      : { contained: false, approval: sandboxMode || null };
    notifyExecutionGrantEvent(onExecutionGrantEvent, 'terminal_result', executionGrant, { status: 'completed' });
    return result;
  } catch (err) {
    notifyExecutionGrantEvent(onExecutionGrantEvent, 'terminal_result', executionGrant, {
      status: signal?.aborted ? 'cancelled' : (err.timedOut === true ? 'timed_out' : 'failed'),
      code: err.code || '',
    });
    // User Stop / turn abort: the child was killed via the AbortSignal. Return a
    // clean cancelled result rather than a confusing "Command failed: SIGTERM".
    if (signal?.aborted || err.code === 'ABORT_ERR' || err.name === 'AbortError') {
      return { stdout: err.stdout || '', stderr: err.stderr || '', cancelled: true, error: 'Command cancelled' };
    }
    // A shell timeout is feedback to the model, not a fatal turn error. The
    // process tree was already terminated by execWithForceKill. Bound both the
    // structured fields and the inline preview so a noisy command cannot flood
    // the next provider request.
    if (err.timedOut === true) {
      const stdout = smartHeadTail(err.stdout || '', 'run-shell-timeout-stdout', {
        maxChars: SHELL_TIMEOUT_OUTPUT_CHARS,
      }).content;
      const stderr = smartHeadTail(err.stderr || '', 'run-shell-timeout-stderr', {
        maxChars: SHELL_TIMEOUT_OUTPUT_CHARS,
      }).content;
      const partial = smartHeadTail([stdout, stderr].filter(Boolean).join('\n'), 'run-shell-timeout', {
        maxChars: SHELL_TIMEOUT_OUTPUT_CHARS,
      }).content || '(no output captured)';
      const durationLabel = effectiveTimeout >= 1000 && effectiveTimeout % 1000 === 0
        ? `${effectiveTimeout / 1000}s`
        : `${effectiveTimeout}ms`;
      return {
        stdout,
        stderr,
        exitCode: 124,
        timed_out: true,
        timeout_ms: effectiveTimeout,
        error: `command timed out after ${durationLabel}; partial output: ${partial}; retry with a larger timeout or split the work`,
      };
    }
    if (err.killed || err.signal) {
      throw new Error(`Command was killed by ${err.signal || 'an external signal'}`);
    }
    // Non-zero exit code: return output as result, not as error
    // This is important for test runners that exit 1 on test failure
    if (err.stdout !== undefined || err.stderr !== undefined) {
      const sandboxDenial = classifySandboxDenial({
        stderr: err.stderr,
        backend: sandboxBackend,
        writableRoots: effectiveRoots,
      });
      if (sandboxDenial) {
        return {
          stdout: err.stdout || '',
          stderr: err.stderr || '',
          exitCode: err.code || 1,
          error: sandboxDenial.message,
          sandbox_denial: sandboxDenial,
        };
      }
      return {
        stdout: err.stdout || '',
        stderr: err.stderr || '',
        exitCode: err.code || 1,
      };
    }
    throw err; // Re-throw actual errors (spawn failure, etc.)
  } finally {
    if (hbTimer) clearInterval(hbTimer);
  }
}

// ── Protected paths (macOS TCC directories) ──
// Ported from OpenCode (packages/opencode/src/file/protected.ts)
// Accessing these triggers system permission dialogs that freeze the agent.
const PROTECTED_DIRS_MACOS = new Set([
  'Desktop', 'Documents', 'Downloads', 'Music', 'Pictures', 'Movies',
  'Library',
]);

const PROTECTED_LIBRARY_MACOS = new Set([
  'Application Support/AddressBook', 'Calendars', 'Mail', 'Messages',
  'Safari', 'Cookies', 'Application Support/com.apple.TCC',
  'PersonalizationPortrait', 'Metadata/CoreSpotlight', 'Suggestions',
]);

/**
 * Check if a path is in a macOS TCC-protected directory.
 * @param {string} filePath - Absolute path
 * @returns {boolean}
 */
function isProtectedPath(filePath) {
  if (process.platform !== 'darwin') return false;
  const resolved = path.resolve(filePath);
  const rel = path.relative(HOME, resolved);
  if (rel.startsWith('..')) return false; // outside HOME
  const parts = rel.split(path.sep);
  if (PROTECTED_DIRS_MACOS.has(parts[0])) return true;
  // Check Library subdirectories
  if (parts[0] === 'Library' && parts.length >= 2) {
    const libSub = parts.slice(1).join('/');
    for (const p of PROTECTED_LIBRARY_MACOS) {
      if (libSub.startsWith(p)) return true;
    }
  }
  return false;
}

/**
 * Project-scoped path safety. For coding agent contexts, files must be
 * within the project directory (cwd), not just HOME.
 * @param {string} filePath - Absolute path
 * @param {string} projectRoot - Project root directory
 * @returns {string} Resolved path
 * @throws {Error} If path is outside project or protected
 */
function isPathWithin(base, target) {
  return target === base || target.startsWith(base + path.sep);
}

function realpathBestEffort(filePath) {
  const resolved = path.resolve(filePath);
  let current = resolved;
  const suffix = [];
  while (!fs.existsSync(current)) {
    const parent = path.dirname(current);
    if (parent === current) return resolved;
    suffix.unshift(path.basename(current));
    current = parent;
  }
  try {
    return path.join(fs.realpathSync(current), ...suffix);
  } catch {
    return resolved;
  }
}

function resolveProjectPath(filePath, projectRoot) {
  const root = path.resolve(projectRoot);
  const resolved = path.isAbsolute(filePath)
    ? path.resolve(filePath)
    : path.resolve(root, filePath);
  if (isProtectedPath(resolved)) {
    throw new Error(
      `Path ${filePath} is in a macOS protected directory. ` +
      `Accessing it would trigger a system permission dialog.`
    );
  }
  if (projectRoot) {
    const realRoot = realpathBestEffort(root);
    const realResolved = realpathBestEffort(resolved);
    if (!isPathWithin(realRoot, realResolved)) {
      throw new Error(
        `Path ${filePath} is outside project directory ${projectRoot}. ` +
        `Use an explicit shell command if you need to access external files.`
      );
    }
    return realResolved;
  }
  return resolved;
}

// ── File operations ──

function resolveSafePath(filePath) {
  const resolved = path.resolve(filePath);
  const resolvedHome = path.resolve(HOME);
  const realHome = realpathBestEffort(resolvedHome);
  const realResolved = realpathBestEffort(resolved);
  if (!isPathWithin(realHome, realResolved)) {
    throw new Error('Can only access files under home directory');
  }
  // Dereference symlinks to prevent escape from HOME
  try {
    const real = fs.realpathSync(resolved);
    if (!isPathWithin(realHome, real)) throw new Error('Symlink target is outside home directory');
    return real;
  } catch (e) {
    if (e.code === 'ENOENT') {
      // File doesn't exist yet (write case) — verify parent is safe
      const parent = path.dirname(resolved);
      try {
        const realParent = fs.realpathSync(parent);
        if (!isPathWithin(realHome, realParent)) throw new Error('Parent directory is outside home directory');
      } catch (parentErr) {
        if (parentErr.message && parentErr.message.includes('outside home directory')) throw parentErr;
      }
      return resolved;
    }
    throw e;
  }
}

function resolveToolPath(filePath, projectRoot) {
  return projectRoot ? resolveProjectPath(filePath, projectRoot) : resolveSafePath(filePath);
}

function _expandHomePath(filePath) {
  const text = String(filePath || '');
  if (text === '~') return HOME;
  if (text.startsWith('~/')) return path.join(HOME, text.slice(2));
  return text;
}

function _resolveDownloadOutputPath({ outputPath, filename, overwrite = false }) {
  const safeName = _sanitizeAttachmentFilename(filename || 'attachment.bin');
  const defaultDir = path.join(os.tmpdir(), 'memda-attachments');
  let target = outputPath ? path.resolve(_expandHomePath(outputPath)) : path.join(defaultDir, safeName);
  if (fs.existsSync(target) && fs.statSync(target).isDirectory()) {
    target = path.join(target, safeName);
  }
  const parent = path.dirname(target);
  const allowedRoots = [path.resolve(HOME), path.resolve(os.tmpdir())].map(realpathBestEffort);
  const realParent = fs.existsSync(parent) ? realpathBestEffort(parent) : realpathBestEffort(path.dirname(parent));
  if (!allowedRoots.some(root => isPathWithin(root, realParent))) {
    throw new Error(`Download path ${target} must be under HOME or the system temp directory`);
  }
  if (!fs.existsSync(parent)) fs.mkdirSync(parent, { recursive: true });
  if (fs.existsSync(target) && !overwrite) {
    const ext = path.extname(target);
    const base = target.slice(0, ext ? -ext.length : undefined);
    for (let i = 1; i < 1000; i++) {
      const candidate = `${base}-${i}${ext}`;
      if (!fs.existsSync(candidate)) return candidate;
    }
    throw new Error(`Could not find an unused download path near ${target}`);
  }
  return target;
}

// ── Enhanced Read File ──
// Ported from OpenCode's read.ts (packages/opencode/src/tool/read.ts).
// Adds: binary detection, line-based pagination, line length capping, directory read.

const DEFAULT_READ_LIMIT = 2000;
const MAX_LINE_LENGTH = 2000;
let MAX_LINE_SUFFIX; srv.$step(() => { (MAX_LINE_SUFFIX = `... (line truncated to ${MAX_LINE_LENGTH} chars)`); }, 'const');
const MAX_READ_BYTES = 50 * 1024; // 50KB output cap

// Binary detection — ported from OpenCode's isBinaryFile()
const BINARY_EXTENSIONS = new Set([
  '.zip', '.tar', '.gz', '.exe', '.dll', '.so', '.class', '.jar',
  '.war', '.7z', '.doc', '.docx', '.xls', '.xlsx', '.ppt', '.pptx',
  '.odt', '.ods', '.odp', '.bin', '.dat', '.obj', '.o', '.a',
  '.lib', '.wasm', '.pyc', '.pyo', '.png', '.jpg', '.jpeg', '.gif',
  '.bmp', '.ico', '.webp', '.mp3', '.mp4', '.avi', '.mov', '.pdf',
]);

function isBinaryFile(filePath, size) {
  const ext = path.extname(filePath).toLowerCase();
  if (BINARY_EXTENSIONS.has(ext)) return true;
  if (size === 0) return false;
  // Sample first 4KB for null bytes and non-printable ratio
  const sampleSize = Math.min(4096, size);
  const buf = Buffer.alloc(sampleSize);
  const fd = fs.openSync(filePath, 'r');
  try {
    const bytesRead = fs.readSync(fd, buf, 0, sampleSize, 0);
    if (bytesRead === 0) return false;
    let nonPrintable = 0;
    for (let i = 0; i < bytesRead; i++) {
      if (buf[i] === 0) return true; // null byte = binary
      if (buf[i] < 9 || (buf[i] > 13 && buf[i] < 32)) nonPrintable++;
    }
    // >30% non-printable = binary (OpenCode's threshold)
    return nonPrintable / bytesRead > 0.3;
  } finally {
    fs.closeSync(fd);
  }
}

function loadReadInstructionMetadata(filePath, { sessionId, instructionSessionId, projectRoot } = {}) {
  const dedupeSessionId = instructionSessionId || sessionId;
  if (!dedupeSessionId || !projectRoot) return {};
  try {
    const { InstructionService } = require('../coding/instruction-service');
    const result = new InstructionService().discoverForRead(filePath, {
      projectRoot,
      sessionId: dedupeSessionId,
    });
    if (!result.instructions.length) return {};
    return {
      instruction_paths: result.loadedPaths,
      instructions: result.instructions,
    };
  } catch {
    return {};
  }
}

async function searchFiles(query, { directory, extensions, max_results = 20, projectRoot } = {}) {
  let searchDir;
  try {
    searchDir = projectRoot
      ? resolveToolPath(directory || '.', projectRoot)
      : (directory ? resolveSafePath(directory) : HOME);
  } catch (err) {
    return { error: err.message, count: 0, files: [] };
  }
  // Use macOS Spotlight (mdfind) for fast indexed search
  const args = [query];
  if (directory || projectRoot) args.push('-onlyin', searchDir);
  try {
    const { stdout } = await execFileAsync('mdfind', args, {
      timeout: 5000,
      maxBuffer: 512 * 1024,
    });
    let files = stdout.trim().split('\n').filter(Boolean);
    if (extensions) {
      const exts = extensions.split(',').map(e => e.trim().toLowerCase());
      files = files.filter(f => exts.some(ext => f.toLowerCase().endsWith(ext)));
    }
    return { count: files.length, files: files.slice(0, max_results) };
  } catch (err) {
    return { error: err.message, count: 0, files: [] };
  }
}

// ── macOS automation ──

async function runAppleScript(script, { permission } = {}) {
  if (!script) throw new Error('script is required');
  // Limit script size to prevent abuse
  if (script.length > 5000) throw new Error('AppleScript too long (max 5000 chars)');
  let stdout;
  try {
    ({ stdout } = await execFileAsync('osascript', ['-e', script], {
      timeout: 30000,
      maxBuffer: 256 * 1024,
    }));
  } catch (err) {
    // When the caller names the shared permission id, an AppleEvents "Automation"
    // denial becomes a named, actionable result instead of an opaque throw. Never use
    // err.message (osascript stderr echoes the script fragment). Other errors — and
    // any call that passes no permission — behave exactly as today.
    const { classifyAutomationError } = require('../lib/macos-automation-error');
    const info = classifyAutomationError(err);
    if (permission && info && info.code !== 'app_not_running') {
      return { error: info.code, fix: 'Mac permissions → Calendars & Reminders', permission };
    }
    throw err;
  }
  return { output: stdout.trim() };
}

async function sendNotification(title, message, { sound = 'default', subtitle } = {}) {
  // Global kill switch: set MEMDA_NOTIFICATIONS=0 to suppress all macOS notifications
  if (process.env.MEMDA_NOTIFICATIONS === '0') return { output: '' };
  // Every value goes through one escaper (backslash first, then quote), so no input can end a literal.
  const { escapeAppleScriptString: esc } = require('../lib/applescript-string');
  let script = `display notification "${esc(message)}" with title "${esc(title)}"`;
  if (subtitle) script += ` subtitle "${esc(subtitle)}"`;
  if (sound) script += ` sound name "${esc(sound)}"`;
  return runAppleScript(script);
}

async function takeScreenshot({ region, file_path } = {}) {
  const outPath = file_path || path.join(HOME, 'Desktop', `screenshot-${Date.now()}.png`);
  const args = ['-x']; // silent (no shutter sound)
  if (region === 'selection') {
    args.push('-i'); // interactive selection
  } else if (region === 'window') {
    args.push('-w'); // window capture
  }
  args.push(outPath);
  await execFileAsync('screencapture', args, { timeout: 30000 });
  return { path: outPath, exists: fs.existsSync(outPath) };
}

// @a4-epilogue-begin
srv.$provide({
  get looksLikeProjectClone() { return looksLikeProjectClone; },
  get consumeGrantedCleanupCapabilities() { return consumeGrantedCleanupCapabilities; },
  get notifyExecutionGrantEvent() { return notifyExecutionGrantEvent; }, get runShell() { return runShell; },
  get isProtectedPath() { return isProtectedPath; }, get isPathWithin() { return isPathWithin; },
  get realpathBestEffort() { return realpathBestEffort; },
  get resolveProjectPath() { return resolveProjectPath; }, get resolveToolPath() { return resolveToolPath; },
  get _resolveDownloadOutputPath() { return _resolveDownloadOutputPath; },
  get DEFAULT_READ_LIMIT() { return DEFAULT_READ_LIMIT; }, get MAX_LINE_LENGTH() { return MAX_LINE_LENGTH; },
  get MAX_LINE_SUFFIX() { return MAX_LINE_SUFFIX; }, get MAX_READ_BYTES() { return MAX_READ_BYTES; },
  get isBinaryFile() { return isBinaryFile; },
  get loadReadInstructionMetadata() { return loadReadInstructionMetadata; },
  get searchFiles() { return searchFiles; }, get runAppleScript() { return runAppleScript; },
  get sendNotification() { return sendNotification; }, get takeScreenshot() { return takeScreenshot; },
}, 'ffffffffffccccffffff');
}; // @a4-epilogue-end
