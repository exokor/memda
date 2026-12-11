'use strict';

const { spawn } = require('child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { cliNotFoundMessage, oneShotIsolationEnabled, resolveCliBinary } = require('./cli-binary');
const { guardProviderFactory } = require('./message-guard');
const { prepareClaudeAgentShellEnv } = require('../coding/agent-shell-env');
const { normalizeClaudeCliUsage } = require('./cli-usage');
// platform seam: the owner-only file mode comes from the shared primitive, never as a raw POSIX
// octal literal — a raw mode is exactly what tools/platform-seam-lint.js counts.
const { OWNER_FILE_MODE } = require('@memda/shared/platform/secure-fs.js');

const MODELS = [
  {
    id: 'claude-opus-4-7',
    name: 'Claude Opus 4.7 (via subscription)',
    capabilities: { vision: true, tools: false, streaming: false, reasoning: true },
  },
  {
    id: 'claude-sonnet-4-6',
    name: 'Claude Sonnet 4.6 (via subscription)',
    capabilities: { vision: true, tools: false, streaming: false },
  },
  {
    id: 'claude-haiku-4-5-20251001',
    name: 'Claude Haiku 4.5 (via subscription)',
    capabilities: { vision: false, tools: false, streaming: false },
  },
];

function _modelAlias(model) {
  if (!model) return 'sonnet';
  if (/opus/i.test(model)) return 'opus';
  if (/haiku/i.test(model)) return 'haiku';
  if (/sonnet/i.test(model)) return 'sonnet';
  return model;
}

// The CLI's own system prompt stays when we do not override it, so an isolated one-shot
// must always name one. A constant keeps the flag present and stable in the argv pin.
const ONE_SHOT_SYSTEM_FALLBACK = 'Answer the request in the user message directly and completely.';

// Flags the isolated argv adds on top of the base argv. An older CLI that does not know one
// rejects the spawn with a commander `error:` line naming it — an unknown option, a missing
// argument or a rejected value all count. The system prompt travels by file, never on argv.
const ISOLATION_ONLY_FLAGS = Object.freeze(['--system-prompt-file', '--tools', '--strict-mcp-config', '--setting-sources']);
const ISOLATION_FLAG_RE = new RegExp(`(${ISOLATION_ONLY_FLAGS.join('|')})`);
const ERROR_LINE_RE = /^\s*error:/i;

const ONE_SHOT_DIR_PREFIX = 'memda-cli-oneshot-';
const ONE_SHOT_SYSTEM_FILE = 'system-prompt.txt';

// Inherited provider-routing and credential variables the claude_cli row removes before it
// spawns the `claude` CLI. The row authenticates with the CLI's OWN claude.ai subscription
// login (the keychain credential the CLI manages), so a caller's gateway or API-credential
// choice is not the row's choice: inheriting it sends a subscription-authenticated request to
// a base URL the row never selected, which the gateway refuses (observed as HTTP 415 from a
// worker/lane whose harness exported ANTHROPIC_BASE_URL). The list is frozen and lives in one
// place so every spawn path in this file is scrubbed identically.
//
// Each entry is a documented Claude Code CLI environment variable:
//   - ANTHROPIC_API_KEY / ANTHROPIC_AUTH_TOKEN — direct API credentials; would override the
//     subscription login (the pre-existing behaviour this constant generalises).
//   - ANTHROPIC_BASE_URL — Anthropic-compatible API base URL override.
//   - ANTHROPIC_BEDROCK_BASE_URL / CLAUDE_CODE_USE_BEDROCK — Amazon Bedrock routing.
//   - ANTHROPIC_VERTEX_BASE_URL / CLAUDE_CODE_USE_VERTEX — Google Vertex AI routing.
//   - ANTHROPIC_CUSTOM_HEADERS — caller-supplied request headers, which can carry routing or
//     auth material.
//   - ANTHROPIC_MODEL / ANTHROPIC_SMALL_FAST_MODEL — model-selection overrides, which route the
//     request to whatever model the caller names (a lane exports e.g. a non-Anthropic id), and
//     ANTHROPIC_DEFAULT_{HAIKU,SONNET,OPUS}_MODEL, which re-point the very aliases this row
//     passes via `--model`. The row chooses its model through `--model <alias>` (_modelAlias)
//     and never reads these, so a caller's value is not the row's choice and must not survive.
const CLAUDE_CLI_SCRUBBED_ENV = Object.freeze([
  'ANTHROPIC_API_KEY',
  'ANTHROPIC_AUTH_TOKEN',
  'ANTHROPIC_BASE_URL',
  'ANTHROPIC_BEDROCK_BASE_URL',
  'ANTHROPIC_VERTEX_BASE_URL',
  'CLAUDE_CODE_USE_BEDROCK',
  'CLAUDE_CODE_USE_VERTEX',
  'ANTHROPIC_CUSTOM_HEADERS',
  'ANTHROPIC_MODEL',
  'ANTHROPIC_SMALL_FAST_MODEL',
  'ANTHROPIC_DEFAULT_HAIKU_MODEL',
  'ANTHROPIC_DEFAULT_SONNET_MODEL',
  'ANTHROPIC_DEFAULT_OPUS_MODEL',
]);

// Set once a spawn proves the installed CLI rejects the isolation flags; while set, later
// calls skip isolation and use the shared CLI context. Reset for tests only.
let _isolationUnsupported = false;
function _resetIsolationUnsupportedForTest() {
  _isolationUnsupported = false;
}

// The isolation-only flag named by a commander `error:` line in the CLI's stderr, or null.
// Only the flag name is returned, so the caller's warn text can never carry prompt text.
function _isolationRejectionFlag(stderr) {
  for (const line of String(stderr || '').split('\n')) {
    if (!ERROR_LINE_RE.test(line)) continue;
    const match = ISOLATION_FLAG_RE.exec(line);
    if (match) return match[1];
  }
  return null;
}

// One removal per per-call directory, retryable. The directory is marked removed only once
// fs.rmSync returned without throwing, so a removal that fails while the exiting child still
// holds the directory (EPERM/EBUSY) is tried again by the next caller — the close handler
// after the abort handler. `rm` is injectable so a test can pin the retry.
function _makeOneShotDirRemover(getDir, rm = fs.rmSync) {
  let removed = false;
  return () => {
    const dir = getDir();
    if (!dir || removed) return;
    try {
      rm(dir, { recursive: true, force: true });
      removed = true;
    } catch {
      /* expected: rmSync with force:true only throws on a real filesystem fault (EPERM/EBUSY
         while the exiting claude CLI still holds the just-vacated dir open, EIO). This runs in
         error/abort paths, so throwing here would REPLACE the caller's real failure (spawn
         error, non-zero exit, abort) with a cleanup error. `removed` stays false, so the later
         close handler retries the removal. */
    }
  };
}

// The complete argv for one isolated completion. Pure: no fs/env reads beyond the
// existsSync filter on addDirs, so a caller can pin its exact contents. The system text is
// never on argv — `systemFile` is the path of the 0600 file that holds it.
function _oneShotArgs({ model = null, systemFile = '', tools = [], addDirs = [] } = {}) {
  const toolList = Array.isArray(tools) ? tools : [];
  const joinedTools = toolList.join(',');
  const args = [
    '-p',
    '--output-format', 'json',
    '--no-session-persistence',
    '--disable-slash-commands',
    '--system-prompt-file', systemFile,
    '--tools', joinedTools,
    '--strict-mcp-config',
    '--setting-sources', '',
  ];
  if (model) args.push('--model', _modelAlias(model));
  for (const dir of addDirs) {
    if (dir && fs.existsSync(dir)) args.push('--add-dir', dir);
  }
  if (toolList.length > 0) args.push('--allowed-tools', joinedTools);
  return args;
}

// Today's argv, byte-for-byte: what every caller got before one-shot isolation.
function _baseArgs({ model, addDirs = [], allowedTools } = {}) {
  const args = [
    '-p',
    '--output-format', 'json',
    '--no-session-persistence',
    '--disable-slash-commands',
  ];
  if (model) args.push('--model', _modelAlias(model));
  for (const dir of addDirs) {
    if (dir && fs.existsSync(dir)) args.push('--add-dir', dir);
  }
  if (allowedTools && allowedTools.length > 0) {
    args.push('--allowed-tools', allowedTools.join(','));
  }
  return args;
}

// The prompt as the non-isolated adapter builds it: the system text folded in front of
// the already-serialized body. Byte-identical to _serializeMessages(..., { inlineSystem: true })
// for a non-empty body, and it reuses the caller's temp image dirs instead of making new ones.
function _foldSystemIntoPrompt(prompt, system) {
  return system ? `[system]\n${system}\n\n${prompt}` : prompt;
}

function _serializeMessages(messages, system, { inlineSystem = true } = {}) {
  const parts = [];
  const tempFiles = [];
  const tempDirs = [];
  if (system && inlineSystem) parts.push(`[system]\n${system}`);
  for (const msg of messages || []) {
    if (!msg || !msg.role) continue;
    let text = '';
    const imagePaths = [];
    if (typeof msg.content === 'string') {
      text = msg.content;
    } else if (Array.isArray(msg.content)) {
      const lines = [];
      for (const b of msg.content) {
        if (!b) continue;
        if (b.type === 'text' && typeof b.text === 'string') {
          lines.push(b.text);
        } else if (b.type === 'image' && b.source) {
          const src = b.source;
          if (src.type === 'path' && typeof src.path === 'string' && fs.existsSync(src.path)) {
            imagePaths.push(src.path);
          } else if (src.type === 'base64' && src.data) {
            let dir = tempDirs[0];
            if (!dir) {
              dir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-clicli-'));
              tempDirs.push(dir);
            }
            const ext = src.media_type === 'image/jpeg' ? 'jpg' : 'png';
            const filePath = path.join(dir, `img-${tempFiles.length + 1}.${ext}`);
            fs.writeFileSync(filePath, Buffer.from(src.data, 'base64'));
            tempFiles.push(filePath);
            imagePaths.push(filePath);
          }
        }
      }
      text = lines.join('\n');
    }
    if (!text && imagePaths.length === 0) continue;
    let body = text;
    if (imagePaths.length > 0) {
      const refList = imagePaths.map((p, i) => `  [${i + 1}] ${p}`).join('\n');
      body = `${body}\n\nIMAGES ATTACHED — view each by calling the Read tool on its absolute path:\n${refList}`;
    }
    parts.push(`[${msg.role}]\n${body}`);
  }
  return { prompt: parts.join('\n\n'), tempDirs };
}

function _spawnClaude(prompt, { model, signal, timeoutMs = 300000, cwd, addDirs = [], allowedTools, binaryPath, system = '', isolated = false } = {}) {
  // A caller that sent system text but nothing else (an empty serialized body) keeps the
  // pre-isolation behaviour: the system text becomes the prompt and the request runs in the
  // isolation-off form, so the call still carries what it was given.
  if (isolated && !prompt && system) {
    prompt = _foldSystemIntoPrompt(prompt, system);
    isolated = false;
  }
  return new Promise((resolve, reject) => {
    if (signal && signal.aborted) {
      return reject(new Error('Aborted'));
    }

    // One private per-call directory under os.tmpdir() holds the system text (`system-prompt.txt`,
    // mode 0600) so the prompt never rides on argv, and — when the caller gave no cwd — the empty
    // `cwd` sub-directory the child runs in, so the repository's project instructions and git
    // state stay out of the completion. Removed on every exit path (close, error, abort, spawn
    // throw, missing binary).
    let oneShotDir = null;
    let systemFile = null;
    let childCwd = cwd;
    const removeOneShotDir = _makeOneShotDirRemover(() => oneShotDir);
    if (isolated) {
      try {
        oneShotDir = fs.mkdtempSync(path.join(os.tmpdir(), ONE_SHOT_DIR_PREFIX));
        systemFile = path.join(oneShotDir, ONE_SHOT_SYSTEM_FILE);
        fs.writeFileSync(systemFile, system || ONE_SHOT_SYSTEM_FALLBACK, { mode: OWNER_FILE_MODE });
        if (!cwd) {
          childCwd = path.join(oneShotDir, 'cwd');
          fs.mkdirSync(childCwd);
        }
      } catch (err) {
        removeOneShotDir();
        return reject(new Error(`claude CLI isolation temp dir failed: ${err.message}`));
      }
    }
    const args = isolated
      ? _oneShotArgs({ model, systemFile, tools: allowedTools || [], addDirs })
      : _baseArgs({ model, addDirs, allowedTools });

    // Subscription auth must come from the CLI's own claude.ai login: strip every inherited
    // routing/credential override (see CLAUDE_CLI_SCRUBBED_ENV) so the CLI neither falls back
    // to a caller's API key/token nor sends its subscription request to a caller's gateway.
    // `preparedEnv.env` is a fresh copy of process.env, so deleting here never mutates the
    // caller's environment.
    const preparedEnv = prepareClaudeAgentShellEnv();
    const childEnv = preparedEnv.env;
    for (const key of CLAUDE_CLI_SCRUBBED_ENV) delete childEnv[key];
    const claudeBin = resolveCliBinary('claude', {
      env: childEnv,
      explicitPath: binaryPath || process.env.MEMDA_CLAUDE_CLI || process.env.CLAUDE_CLI_PATH,
    });
    if (!claudeBin) {
      preparedEnv.cleanup();
      removeOneShotDir();
      return reject(new Error(cliNotFoundMessage(
        'claude',
        'Install Claude Code or pick a different auth method.',
        'MEMDA_CLAUDE_CLI',
      )));
    }

    let proc;
    try {
      proc = spawn(claudeBin, args, {
        stdio: ['pipe', 'pipe', 'pipe'],
        env: childEnv,
        cwd: childCwd || process.cwd(),
        timeout: timeoutMs,
      });
    } catch (err) {
      preparedEnv.cleanup();
      removeOneShotDir();
      return reject(new Error(`claude CLI spawn failed: ${err.message}`));
    }

    let stdout = '';
    let stderr = '';
    let aborted = false;

    proc.stdout.on('data', (d) => { stdout += d.toString(); });
    proc.stderr.on('data', (d) => { stderr += d.toString(); });
    // Swallow EPIPE on stdin: harmless when the child died before we wrote.
    proc.stdin.on('error', () => {});
    proc.on('error', (err) => {
      preparedEnv.cleanup();
      removeOneShotDir();
      if (err.code === 'ENOENT') {
        reject(new Error(cliNotFoundMessage(
          'claude',
          'Install Claude Code or pick a different auth method.',
          'MEMDA_CLAUDE_CLI',
        )));
      } else {
        reject(new Error(`claude CLI error: ${err.message}`));
      }
    });
    proc.on('close', (code) => {
      preparedEnv.cleanup();
      removeOneShotDir();
      if (aborted) return;
      if (code !== 0) {
        const err = new Error(`claude exited ${code}: ${(stderr || stdout).slice(0, 500)}`);
        // The CLI's stderr is the only place commander names the flag it rejected. The chat()
        // fallback latch keys on the flag name here; a failure naming no isolation-only flag
        // carries none and rejects after this one spawn.
        const rejectionFlag = isolated ? _isolationRejectionFlag(stderr) : null;
        if (rejectionFlag) err.isolationFlag = rejectionFlag;
        return reject(err);
      }
      let parsed;
      try {
        parsed = JSON.parse(stdout);
      } catch (parseErr) {
        return reject(new Error(`claude stdout not JSON: ${stdout.slice(0, 200)}`));
      }
      if (parsed.is_error) {
        return reject(new Error(parsed.error || parsed.result || 'claude returned is_error=true'));
      }
      resolve(parsed);
    });

    if (signal) {
      const onAbort = () => {
        aborted = true;
        removeOneShotDir();
        try {
          proc.kill('SIGTERM');
        } catch {
          /* expected: proc.kill throws ESRCH when the claude CLI already exited between the
             abort signal firing and this handler running — the state the kill was aiming for.
             The caller is rejected with 'Aborted' on the line below regardless, so the abort
             contract holds whether or not the signal was delivered. */
        }
        reject(new Error('Aborted'));
      };
      signal.addEventListener('abort', onAbort, { once: true });
    }

    try {
      proc.stdin.end(prompt);
    } catch {
      /* expected: stdin.end() throws EPIPE/ERR_STREAM_DESTROYED when the claude CLI exited
         before consuming the prompt. That same condition already fired proc.stdin's 'error'
         handler and the 'close'/'error' handlers own the settlement, so the caller is rejected
         with the claude CLI's exit code and stderr — a far better error than EPIPE on a
         pipe write. */
    }
  });
}

/**
 * Create a Claude Code CLI–backed LLM provider. Wraps `claude -p` so the
 * user's claude.ai subscription pays for tokens instead of an API key.
 *
 * Limitations (v1):
 *   - No tool use. The CLI runs its own internal tools but doesn't expose
 *     Anthropic-format tool_use blocks back to the caller. Callers that
 *     pass `tools` get `toolCalls: []` — they should fall through to the
 *     coding-agent path (which already has MEMDA_CODING_USE_CLI for that).
 *   - No streaming. `--output-format json` returns a single response.
 *   - No fine-grained temperature/max_tokens — the CLI ignores them.
 */
function createClaudeCliProvider(config = {}) {
  return {
    type: 'claude-cli',
    capabilities: { vision: true, tools: false, streaming: false, reasoning: true },

    async chat({ model, messages, tools, system, signal, cwd } = {}) {
      const isolated = oneShotIsolationEnabled() && !_isolationUnsupported;
      const { prompt, tempDirs } = _serializeMessages(messages, system, { inlineSystem: !isolated });
      // An empty serialized body with system text still runs (in the isolation-off form, folded
      // by _spawnClaude). Only a request with neither body nor system text is a no-op.
      if (!prompt && !(isolated && system)) {
        return {
          content: '',
          toolCalls: [],
          stopReason: 'end_turn',
          usage: { input: 0, output: 0 },
          latencyMs: 0,
          model: model || '',
          provider: 'claude-cli',
          raw: null,
        };
      }
      const resolvedCwd = cwd || config.cwd;
      const allowedTools = tempDirs.length > 0 ? ['Read'] : undefined;
      const start = Date.now();
      let raw;
      try {
        raw = await _spawnClaude(prompt, {
          model,
          signal,
          timeoutMs: config.timeoutMs,
          cwd: resolvedCwd,
          addDirs: tempDirs,
          allowedTools,
          binaryPath: config.binaryPath,
          system,
          isolated,
        });
      } catch (err) {
        // An older installed CLI rejects the isolation-only flags. Latch that once, warn
        // once (naming the flag text from stderr, never the prompt), and re-run this same
        // request with today's argv and today's folded prompt. Any other failure is
        // rethrown exactly as before.
        const rejectionFlag = isolated ? (err && err.isolationFlag) || null : null;
        if (!rejectionFlag) throw err;
        _isolationUnsupported = true;
        console.warn(`[claude-cli] one-shot isolation unsupported by the installed CLI (${rejectionFlag}); using the shared CLI context for this and later calls.`);
        raw = await _spawnClaude(_foldSystemIntoPrompt(prompt, system), {
          model,
          signal,
          timeoutMs: config.timeoutMs,
          cwd: resolvedCwd,
          addDirs: tempDirs,
          allowedTools,
          binaryPath: config.binaryPath,
          system,
          isolated: false,
        });
      } finally {
        for (const dir of tempDirs) {
          try {
            fs.rmSync(dir, { recursive: true, force: true });
          } catch {
            /* expected: rmSync with force:true only throws on a real filesystem fault
               (EPERM/EBUSY while the exiting claude CLI still holds an image temp file open,
               EIO). This runs in a `finally`, so throwing here would REPLACE the real
               _spawnClaude result or error the caller is waiting on with a cleanup error. The
               only consequence of swallowing is one orphaned dir under os.tmpdir(). */
          }
        }
      }
      const latencyMs = Date.now() - start;
      const reply = (raw.result || '').trim();

      const cliUsage = normalizeClaudeCliUsage(raw, model);

      // Note: `tools` is accepted for interface parity but unsupported by
      // `claude -p` in v1 — we always return toolCalls=[]. Tool-using callers
      // should fall through to a non-CLI path (e.g. MEMDA_CODING_USE_CLI).
      void tools;

      return {
        content: reply || null,
        toolCalls: [],
        stopReason: raw.stop_reason || 'end_turn',
        usage: cliUsage.usage,
        usageProvided: !!cliUsage.usage,
        aggregateUsage: cliUsage.aggregateUsage,
        aggregateDiagnostic: cliUsage.aggregateDiagnostic,
        clientEstimate: cliUsage.clientEstimate,
        requested_model: cliUsage.requested_model,
        latencyMs,
        model: cliUsage.model,
        provider: 'claude-cli',
        raw,
      };
    },

    async listModels() {
      return [...MODELS];
    },
  };
}

function createClaudeCliFromEnv() {
  return createClaudeCliProvider({});
}

module.exports = {
  createClaudeCliProvider: guardProviderFactory(createClaudeCliProvider),
  createClaudeCliFromEnv: guardProviderFactory(createClaudeCliFromEnv),
  ONE_SHOT_SYSTEM_FALLBACK,
  CLAUDE_CLI_SCRUBBED_ENV,
  _spawnClaude,
  _serializeMessages,
  _oneShotArgs,
  _makeOneShotDirRemover,
  _resetIsolationUnsupportedForTest,
};
