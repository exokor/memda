'use strict';

const { spawn } = require('child_process');
const { mkdir, mkdtemp, readFile, rm } = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const { cliNotFoundMessage, cliSearchCandidates, oneShotIsolationEnabled } = require('./cli-binary');
const { guardProviderFactory } = require('./message-guard');
const { buildCodexChildEnv } = require('../coding/codex-child-env');
const { preflightCodexAuth } = require('../agent-runners/codex');
const { decorateProviderError } = require('./provider-error');
const { codexCliFooterUsage } = require('./cli-usage');

// ChatGPT-subscription-authed Codex CLI restricts which models can be used.
// Surface the same small GPT-5.x roster CTM actually runs instead of the
// broader OpenAI API model catalog.
const MODELS = [
  {
    id: 'gpt-5.5',
    name: 'GPT-5.5 (via ChatGPT subscription)',
    capabilities: { vision: false, tools: false, streaming: false, reasoning: true },
  },
  {
    id: 'gpt-5.4',
    name: 'GPT-5.4 (via ChatGPT subscription)',
    capabilities: { vision: false, tools: false, streaming: false, reasoning: true },
  },
  {
    id: 'gpt-5.4-mini',
    name: 'GPT-5.4 Mini (via ChatGPT subscription)',
    capabilities: { vision: false, tools: false, streaming: false, reasoning: true },
  },
];

const DEFAULT_CODEX_CLI_MODEL = 'gpt-5.5';
const CODEX_CLI_MODEL_RE = /^(gpt-5\.5|gpt-5\.4|gpt-5\.4-mini)$/i;
const DEFAULT_CODEX_CLI_REASONING_EFFORT = 'low';
const CODEX_CLI_REASONING_EFFORT_RE = /^(minimal|low|medium|high|xhigh)$/i;

const CODEX_APP_BINARY = '/Applications/Codex.app/Contents/Resources/codex';

// Every exit path out of `_spawnCodex` unlinks the per-call mkdtemp scratch dir that holds
// codex's `--output-last-message` file. Routed through one helper so the swallow has a single
// audited disposition instead of being repeated at each of the seven exit paths.
function _discardCodexTmpDir(dir) {
  return rm(dir, { recursive: true, force: true }).catch((err) => {
    /* expected: fs.rm with force:true only rejects on a real filesystem fault (EPERM/EBUSY on a
       tmpdir another process holds open, EIO); the reply has already been read out of the dir,
       so the only consequence is one orphaned directory under os.tmpdir() that the OS reaps.
       Rethrowing here would replace the caller's real codex error (spawn failure, non-zero exit,
       abort) with a cleanup error, so the caller keeps seeing the failure that actually matters.
       Named so the leak is greppable if tmpdir growth is ever investigated. */
    void err;
  });
}

function _codexBinaryCandidates({ env = process.env, binaryPath } = {}) {
  const explicitPath = binaryPath || env.MEMDA_CODEX_CLI || env.CODEX_CLI_PATH;
  return cliSearchCandidates('codex', {
    env,
    explicitPath,
    fallbackOnMissingExplicit: true,
    extraCandidates: [
      CODEX_APP_BINARY,
      '/opt/homebrew/bin/codex',
      '/usr/local/bin/codex',
    ],
  });
}

function _isBrokenCodexLauncherOutput(text) {
  const value = String(text || '');
  return /Codex binary not found/i.test(value)
    || /Failed to reinstall Codex/i.test(value)
    // A managed-host wrapper's own reinstall hint (e.g. `<wrapper> ai codex -i -f`); the
    // wrapper's name varies by host, so only the stable `codex -i -f` stem is matched.
    || /\bcodex -i -f\b/i.test(value);
}

function _serializeMessages(messages, system) {
  const parts = [];
  if (system) parts.push(`[system]\n${system}`);
  for (const msg of messages || []) {
    if (!msg || !msg.role) continue;
    const text = typeof msg.content === 'string'
      ? msg.content
      : Array.isArray(msg.content)
        ? msg.content
            .filter((b) => b && b.type === 'text' && typeof b.text === 'string')
            .map((b) => b.text)
            .join('\n')
        : '';
    if (!text) continue;
    parts.push(`[${msg.role}]\n${text}`);
  }
  return parts.join('\n\n');
}

function resolveCodexCliModel(model) {
  const text = String(model || '').trim();
  return text && CODEX_CLI_MODEL_RE.test(text) ? text : undefined;
}

function resolveCodexCliReasoningEffort(value) {
  if (value === false || value == null) return undefined;
  const text = String(value || '').trim();
  return text && CODEX_CLI_REASONING_EFFORT_RE.test(text) ? text : undefined;
}

function buildCodexExecArgs(prompt, {
  model,
  ignoreUserConfig = true,
  reasoningEffort = DEFAULT_CODEX_CLI_REASONING_EFFORT,
  outFile,
} = {}) {
  const args = ['exec'];
  // Memda uses Codex CLI as a backend LLM provider, not as an interactive
  // coding session. Keep ChatGPT auth, but avoid inheriting user/project
  // coding-agent config such as xhigh reasoning or large skill/MCP contexts.
  if (ignoreUserConfig !== false) {
    args.push(
      '--ignore-user-config',
      // Clear user-level extra roots where policy precedence permits it. The
      // ephemeral HOME in _spawnCodex is the hard guarantee for managed roots,
      // which can outrank this command-line override.
      '-c', 'sandbox_workspace_write.writable_roots=[]',
    );
  }
  args.push(
    '--skip-git-repo-check',
    '--ephemeral',
    '--output-last-message', outFile,
  );
  const resolvedReasoningEffort = resolveCodexCliReasoningEffort(reasoningEffort);
  if (resolvedReasoningEffort) {
    args.push('-c', `model_reasoning_effort="${resolvedReasoningEffort}"`);
  }
  // ChatGPT-authed codex restricts which models work. Only forward `-m` for
  // known-subscription-compatible models — otherwise let codex pick its own
  // default. The Memda caller's model preference is best-effort; the trade-off
  // for subscription billing.
  const forwardedModel = resolveCodexCliModel(model);
  if (forwardedModel) {
    args.push('-m', forwardedModel);
  }
  // Keep prompts out of argv. `codex exec -` reads instructions from stdin,
  // which avoids OS ARG_MAX failures for large background extraction prompts
  // and keeps prompt text out of process listings.
  void prompt;
  args.push('-');
  return { args, forwardedModel, resolvedReasoningEffort, promptTransport: 'stdin' };
}

async function _spawnCodex(prompt, {
  model,
  signal,
  timeoutMs = 300000,
  cwd,
  binaryPath,
  ignoreUserConfig = true,
  reasoningEffort = DEFAULT_CODEX_CLI_REASONING_EFFORT,
} = {}) {
  // Codex writes its session journal to ~/.codex/. We pass --ephemeral to
  // suppress that. We also need to capture the final assistant message
  // somehow — `--output-last-message <FILE>` is the cleanest path. Use a
  // tmp file and read it back after exit.
  const dir = await mkdtemp(path.join(os.tmpdir(), 'memda-codex-'));
  const outFile = path.join(dir, 'reply.txt');
  const childHome = path.join(dir, 'home');
  await mkdir(childHome, { recursive: true });

  // One-shot isolation: with no caller/config cwd and isolation on, run the
  // child in an empty sub-dir of the per-call scratch dir so no repository files (project
  // instructions, git state) reach the completion. The existing _discardCodexTmpDir removes
  // it with the scratch dir on every exit path; the argv is identical either way.
  let runCwd = cwd;
  if (!runCwd && oneShotIsolationEnabled()) {
    runCwd = path.join(dir, 'oneshot-cwd');
    await mkdir(runCwd, { recursive: true });
  }

  return new Promise((resolve, reject) => {
    if (signal && signal.aborted) {
      _discardCodexTmpDir(dir);
      return reject(new Error('Aborted'));
    }
    const { args } = buildCodexExecArgs(prompt, { model, ignoreUserConfig, reasoningEffort, outFile });

    // Managed Codex policy expands extra writable roots from HOME, not
    // CODEX_HOME. Give the nested backend run a real, non-symlink scratch HOME
    // while retaining CODEX_HOME for its isolated ChatGPT credential/config.
    // Otherwise a host alias such as ~/.codex -> Dropbox makes Seatbelt reject
    // every tool before it reaches the requested cwd.
    const childEnv = buildCodexChildEnv(childHome);
    // This chat-lane path had the identical hole as the coding runner (no
    // credential pre-flight before spawn) — check before searching for a
    // binary at all, so a missing auth.json fails fast with a typed
    // auth_error instead of ten HTTP 401s from the child.
    const authPreflight = preflightCodexAuth(childEnv, { useApiKeyAuth: false });
    if (!authPreflight.ok) {
      _discardCodexTmpDir(dir);
      return reject(decorateProviderError(
        new Error(`Codex CLI is not authenticated: ${authPreflight.detail}`),
        { type: 'auth_error', provider: 'codex-cli' },
      ));
    }
    const codexBins = _codexBinaryCandidates({ env: childEnv, binaryPath });
    if (!codexBins.length) {
      _discardCodexTmpDir(dir);
      return reject(new Error(cliNotFoundMessage(
        'codex',
        'Install Codex CLI from https://chatgpt.com/codex or set OPENAI_API_KEY to use API-key auth instead.',
        'MEMDA_CODEX_CLI',
      )));
    }

    const trySpawn = (index) => {
      const codexBin = codexBins[index];
      let proc;
      try {
        proc = spawn(codexBin, args, {
          stdio: ['pipe', 'pipe', 'pipe'],
          env: childEnv,
          cwd: runCwd || process.cwd(),
          timeout: timeoutMs,
        });
      } catch (err) {
        if (index + 1 < codexBins.length && _isBrokenCodexLauncherOutput(err.message)) {
          return trySpawn(index + 1);
        }
        _discardCodexTmpDir(dir);
        return reject(new Error(`codex CLI spawn failed: ${err.message}`));
      }

      let stdout = '';
      let stderr = '';
      let aborted = false;
      let settled = false;

      proc.stdout.on('data', (d) => { stdout += d.toString(); });
      proc.stderr.on('data', (d) => { stderr += d.toString(); });
      if (proc.stdin) {
        proc.stdin.on('error', () => {});
        proc.stdin.end(prompt || '');
      }
      proc.on('error', (err) => {
        if (settled) return;
        if (err.code === 'ENOENT' && index + 1 < codexBins.length) {
          settled = true;
          return trySpawn(index + 1);
        }
        settled = true;
        _discardCodexTmpDir(dir);
        if (err.code === 'ENOENT') {
          reject(new Error(cliNotFoundMessage(
            'codex',
            'Install Codex CLI from https://chatgpt.com/codex or set OPENAI_API_KEY to use API-key auth instead.',
            'MEMDA_CODEX_CLI',
          )));
        } else {
          reject(new Error(`codex CLI error: ${err.message}`));
        }
      });
      proc.on('close', async (code) => {
        if (aborted || settled) return;
        let reply = '';
        try {
          reply = (await readFile(outFile, 'utf8')).trim();
        } catch {
          /* expected: readFile throws ENOENT because codex never wrote its
             --output-last-message file — it errored before producing a reply. `reply` stays ''
             and the `code !== 0 && !reply` branch below rejects with codex's own stderr/stdout
             text, which is a far more useful error for the caller than ENOENT on a tmp path. */
        }
        if (code !== 0 && !reply) {
          // Surface the API error JSON if codex printed one to stderr/stdout.
          const combined = stderr + '\n' + stdout;
          if (index + 1 < codexBins.length && _isBrokenCodexLauncherOutput(combined)) {
            settled = true;
            return trySpawn(index + 1);
          }
          const apiErrMatch = combined.match(/ERROR:\s*(\{[^\n]+\})/);
          const apiErr = apiErrMatch ? apiErrMatch[1] : (stderr || stdout).slice(-500);
          settled = true;
          await _discardCodexTmpDir(dir);
          return reject(new Error(`codex exited ${code}: ${apiErr}`));
        }
        settled = true;
        await _discardCodexTmpDir(dir);
        resolve({ reply, stdout, stderr });
      });

      if (signal) {
        const onAbort = () => {
          if (settled) return;
          aborted = true;
          settled = true;
          try {
            proc.kill('SIGTERM');
          } catch {
            /* expected: proc.kill throws ESRCH when codex already exited between the abort
               signal firing and this handler running — which is exactly the state the kill was
               trying to reach. The caller is rejected with 'Aborted' on the line below either
               way, so the abort contract holds whether or not the signal landed. */
          }
          _discardCodexTmpDir(dir);
          reject(new Error('Aborted'));
        };
        signal.addEventListener('abort', onAbort, { once: true });
      }
    };

    trySpawn(0);
  });
}

/**
 * Create a Codex CLI–backed LLM provider. Wraps `codex exec` so the user's
 * ChatGPT subscription pays for tokens instead of an OpenAI API key.
 *
 * Limitations (v1):
 *   - No tool use. Codex runs its own internal sandbox + tools but doesn't
 *     surface OpenAI-format tool_calls back to the caller. Callers passing
 *     `tools` get `toolCalls: []` — they should fall through to a non-CLI
 *     path or accept text-only output.
 *   - No streaming. We capture the final assistant message via
 *     `--output-last-message` and return it whole.
 *   - Model whitelist: ChatGPT-authed codex blocks some models (e.g. gpt-5).
 *     Default model uses codex's own choice; explicit -m must be one the
 *     subscription tier supports.
 */
function createCodexCliProvider(config = {}) {
  return {
    type: 'codex-cli',
    capabilities: { vision: false, tools: false, streaming: false, reasoning: true },

    async chat({ model, messages, tools, system, signal, cwd } = {}) {
      const prompt = _serializeMessages(messages, system);
      if (!prompt) {
        return {
          content: '',
          toolCalls: [],
          stopReason: 'end_turn',
          usage: { input: 0, output: 0 },
          latencyMs: 0,
          model: model || '',
          provider: 'codex-cli',
          raw: null,
        };
      }
      const start = Date.now();
      const forwardedModel = resolveCodexCliModel(model);
      const { reply, stdout } = await _spawnCodex(prompt, {
        model: forwardedModel,
        signal,
        timeoutMs: config.timeoutMs,
        cwd: cwd || config.cwd,
        binaryPath: config.binaryPath,
        ignoreUserConfig: config.ignoreUserConfig,
        reasoningEffort: config.reasoningEffort,
      });
      const latencyMs = Date.now() - start;

      const cliUsage = codexCliFooterUsage(stdout);

      // tools requested but unsupported — interface-parity-only.
      void tools;

      return {
        content: reply || null,
        toolCalls: [],
        stopReason: 'end_turn',
        usage: cliUsage.usage,
        usageProvided: false,
        aggregateUsage: cliUsage.aggregateUsage,
        latencyMs,
        model: forwardedModel || DEFAULT_CODEX_CLI_MODEL,
        provider: 'codex-cli',
        raw: { reply, aggregateUsage: cliUsage.aggregateUsage },
      };
    },

    async listModels() {
      return [...MODELS];
    },
  };
}

function createCodexCliFromEnv() {
  return createCodexCliProvider({});
}

module.exports = {
  createCodexCliProvider: guardProviderFactory(createCodexCliProvider),
  createCodexCliFromEnv: guardProviderFactory(createCodexCliFromEnv),
  _spawnCodex,
  _internals: {
    CODEX_CLI_MODEL_RE,
    CODEX_CLI_REASONING_EFFORT_RE,
    DEFAULT_CODEX_CLI_MODEL,
    DEFAULT_CODEX_CLI_REASONING_EFFORT,
    MODELS,
    buildCodexExecArgs,
    buildCodexChildEnv,
    resolveCodexCliModel,
    resolveCodexCliReasoningEffort,
  },
};
