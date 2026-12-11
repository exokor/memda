'use strict';
const S = require('../state');
const shutdownMlx = require('./01-shutdown-mlx');
const path = require('path');
const os = require('os');
const fs = require('fs');



/**
 * Resolve a model name to an MLX HuggingFace repo plus optional adapter.
 * Accepts: registry aliases, full HF repo names (org/model), or mlx-community/ prefixed names.
 */
function resolveModelSpec(model, config = {}) {
  if (!model) return null;
  const requested = String(model).trim();
  const registered = shutdownMlx.normalizeRegistryEntry(S.MLX_MODEL_REGISTRY[requested]);
  if (registered) {
    return {
      alias: requested,
      repo: registered.repo,
      adapterPath: config.adapterPath || registered.adapterPath || null,
      metadataPath: registered.metadataPath || null,
    };
  }
  // Validate model name to prevent arbitrary HF repo downloads
  if (!/^[\w\-.:\/]+$/.test(requested)) return null;
  if (requested.includes('/')) {
    return {
      alias: null,
      repo: requested,
      adapterPath: config.adapterPath || null,
      metadataPath: null,
    };
  }
  // Try with mlx-community prefix
  return {
    alias: requested,
    repo: `mlx-community/${requested}`,
    adapterPath: config.adapterPath || null,
    metadataPath: null,
  };
}

function resolveModel(model) {
  return resolveModelSpec(model)?.repo || null;
}

function resolveMlxPython(config = {}) {
  return config.python || process.env.MLX_PYTHON || S.MLX_PYTHON;
}

function normalizeToolSpec(tool = {}) {
  const fn = tool.function || {};
  const schema = tool.input_schema || tool.inputSchema || tool.parameters || fn.parameters || {};
  return {
    name: tool.name || fn.name || '',
    description: tool.description || fn.description || '',
    schema: schema && typeof schema === 'object' ? schema : {},
  };
}

function normalizeToolCallFormat(format) {
  return format === 'bare-json' ? 'bare-json' : 'fenced';
}

function buildToolContext(tools = [], opts = {}) {
  const normalized = tools.map(normalizeToolSpec).filter((tool) => tool.name);
  if (normalized.length === 0) return '';
  const toolCallFormat = normalizeToolCallFormat(opts.toolCallFormat || opts.format);
  const instruction = toolCallFormat === 'bare-json'
    ? '\n\nYou have access to these tools. To use a tool, respond with exactly one JSON object and nothing else. The first non-whitespace character must be "{". Do not use markdown fences. Do not output <|channel>thought.\nSchema: {"tool":"tool_name","input":{"arg":"value"}}\n\nAvailable tools:\n'
    : '\n\nYou have access to these tools. To use a tool, respond with a JSON block:\n' +
      '```json\n{"tool": "tool_name", "input": {"arg": "value"}}\n```\n\nAvailable tools:\n';
  return instruction +
    normalized.map((tool) => {
      const schema = Object.keys(tool.schema || {}).length ? tool.schema : { type: 'object', properties: {} };
      return `- **${tool.name}**: ${tool.description || 'No description'}\n  Parameters: ${JSON.stringify(schema)}`;
    }).join('\n');
}

function toolCallInput(call = {}) {
  const fn = call.function || {};
  return normalizeToolInput(fn.arguments ?? call.input ?? call.arguments ?? {});
}

function renderToolCallJsonBlock(call = {}, opts = {}) {
  const fn = call.function || {};
  const name = fn.name || call.name || '';
  const payload = JSON.stringify({ tool: name, input: toolCallInput(call) });
  return normalizeToolCallFormat(opts.toolCallFormat || opts.format) === 'bare-json'
    ? payload
    : '```json\n' + payload + '\n```';
}

function messageTextContent(message = {}) {
  if (typeof message.content === 'string') return message.content;
  if (!Array.isArray(message.content)) return '';
  return message.content
    .filter((block) => block?.type === 'text')
    .map((block) => block.text || '')
    .filter(Boolean)
    .join('\n');
}

function renderToolResultMessage(message = {}) {
  const id = message.tool_call_id || message.toolCallId || message.tool_use_id || 'tool';
  const content = typeof message.content === 'string'
    ? message.content
    : Array.isArray(message.content)
      ? message.content.map((block) => block?.text || block?.content || '').filter(Boolean).join('\n')
      : JSON.stringify(message.content ?? '');
  return {
    role: 'user',
    content: `[Tool result for ${id}]: ${content}`,
  };
}

function renderMlxProviderMessages(message = {}, opts = {}) {
  if (!message || typeof message !== 'object') return [];

  if (message.role === 'tool') {
    return [renderToolResultMessage(message)];
  }

  if (message.role === 'assistant' && Array.isArray(message.tool_calls) && message.tool_calls.length) {
    const parts = [];
    const text = messageTextContent(message).trim();
    if (text) parts.push(text);
    for (const call of message.tool_calls) {
      parts.push(renderToolCallJsonBlock(call, opts));
    }
    return [{ role: 'assistant', content: parts.join('\n\n') }];
  }

  if (typeof message.content === 'string') {
    return [{ role: message.role, content: message.content }];
  }

  if (Array.isArray(message.content)) {
    const out = [];
    const text = messageTextContent(message);
    if (text) out.push({ role: message.role, content: text });
    const toolResults = message.content.filter((block) => block?.type === 'tool_result');
    for (const tr of toolResults) {
      const resultText = typeof tr.content === 'string' ? tr.content
        : Array.isArray(tr.content) ? tr.content.map((c) => c.text || '').join('\n')
        : JSON.stringify(tr.content);
      out.push({ role: 'user', content: `[Tool result for ${tr.tool_use_id}]: ${resultText}` });
    }
    return out;
  }

  return [];
}

function prepareMessagesForMlxProvider({
  messages = [],
  tools = [],
  system = null,
  compactDuplicates = true,
  toolCallFormat = 'fenced',
} = {}) {
  const chatMessages = [];
  if (system) chatMessages.push({ role: 'system', content: system });
  for (const message of messages || []) {
    chatMessages.push(...renderMlxProviderMessages(message, { toolCallFormat }));
  }

  const toolContext = buildToolContext(tools || [], { toolCallFormat });
  if (toolContext) {
    if (chatMessages.length > 0 && chatMessages[0].role === 'system') {
      chatMessages[0] = {
        ...chatMessages[0],
        content: `${chatMessages[0].content || ''}${toolContext}`,
      };
    } else {
      chatMessages.unshift({ role: 'system', content: toolContext.trim() });
    }
  }

  return compactDuplicates ? compactDuplicateToolResults(chatMessages) : chatMessages;
}

function duplicateToolResultSignature(content, { minLength = 1200 } = {}) {
  const text = String(content || '');
  const match = text.match(/^\[Tool result for [^\]]+\]:\s*([\s\S]*)$/);
  if (!match) return null;
  const body = match[1].trim();
  if (body.length < minLength) return null;
  return body;
}

function compactDuplicateToolResults(messages = [], opts = {}) {
  const seen = new Set();
  const duplicateIndexes = new Set();
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const message = messages[i] || {};
    if (message.role !== 'user') continue;
    const signature = duplicateToolResultSignature(message.content, opts);
    if (!signature) continue;
    if (seen.has(signature)) duplicateIndexes.add(i);
    else seen.add(signature);
  }
  if (duplicateIndexes.size === 0) return messages;
  return messages.map((message, idx) => {
    if (!duplicateIndexes.has(idx)) return message;
    const id = String(message.content || '').match(/^\[Tool result for ([^\]]+)\]/)?.[1] || 'tool';
    return {
      ...message,
      content: `[Tool result for ${id}]: Duplicate large tool result omitted; the latest identical result remains later in this prompt. Use that latest visible result instead of repeating the same read.`,
    };
  });
}

function extractJsonObject(text) {
  const value = String(text || '');
  const fenced = value.match(/```(?:json)?\s*\n?(\{[\s\S]*?\})\s*\n?```/i);
  if (fenced) return fenced[1];

  const start = value.indexOf('{');
  if (start < 0) return null;

  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let i = start; i < value.length; i += 1) {
    const ch = value[i];
    if (inString) {
      if (escaped) escaped = false;
      else if (ch === '\\') escaped = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') {
      inString = true;
    } else if (ch === '{') {
      depth += 1;
    } else if (ch === '}') {
      depth -= 1;
      if (depth === 0) return value.slice(start, i + 1);
    }
  }
  return null;
}

function normalizeToolInput(input) {
  if (!input) return {};
  if (typeof input === 'string') {
    try {
      const parsed = JSON.parse(input);
      return parsed && typeof parsed === 'object' ? parsed : {};
    } catch {
      return {};
    }
  }
  return typeof input === 'object' ? input : {};
}

function relativizeBenchPath(value) {
  if (typeof value !== 'string') return value;
  const match = value.match(/(?:^|\/)bench-(?!sandbox(?:\/|$))[^/]+\/(.+)$/);
  return match ? match[1] : value;
}

function normalizeGeneratedToolCall(name, input = {}) {
  let normalizedName = String(name || '');
  if (/^(ls|ls_directory)$/i.test(normalizedName)) normalizedName = 'list_directory';
  if (/^glob_files$/i.test(normalizedName)) normalizedName = 'glob';
  const normalized = { ...normalizeToolInput(input) };
  for (const key of ['file_path', 'path', 'directory', 'cwd']) {
    if (normalized[key]) normalized[key] = relativizeBenchPath(normalized[key]);
  }
  if ((normalizedName === 'read_file' || normalizedName === 'write_file' || normalizedName === 'edit_file') && normalized.path && !normalized.file_path) {
    normalized.file_path = normalized.path;
    delete normalized.path;
  }
  if (normalizedName === 'list_directory' && normalized.path && !normalized.directory) {
    normalized.directory = normalized.path;
    delete normalized.path;
  }
  if (normalizedName === 'run_shell') delete normalized.cwd;
  return { name: normalizedName, input: normalized };
}

function parseLooseKeyValues(text) {
  const out = {};
  const pairRe = /"([A-Za-z_][A-Za-z0-9_]*)"\s*:\s*("(?:\\.|[^"\\])*"|-?\d+(?:\.\d+)?|true|false|null)/g;
  let match;
  while ((match = pairRe.exec(String(text || '')))) {
    try {
      out[match[1]] = JSON.parse(match[2]);
    } catch {
      /* expected: JSON.parse throws on a value the pair regex matched but that is not valid
         JSON on its own (a truncated string literal at the end of a cut-off model emission).
         This is the last-resort salvage path for malformed local-model tool-call text: the key
         is simply omitted from `out`, and the caller either gets the remaining recovered keys
         or, if none survive, null from recoverGemmaToolCallSegment(). */
    }
  }
  return out;
}

function recoverGemmaToolCallSegment(segment) {
  const text = String(segment || '');
  const named = text.match(/^\s*call:([^\s{<]+)/i);
  const toolObjectName = text.match(/"tool"\s*:\s*"([^"]+)"/i) || text.match(/"name"\s*:\s*"([^"]+)"/i);
  const name = named?.[1] || toolObjectName?.[1] || null;
  if (!name) return null;

  const argsStart = text.search(/\{+(?="?(?:command|file_path|path|directory|pattern|file_pattern|patch_text|old_string|new_string|content|limit|offset)"?\s*:)/);
  if (argsStart >= 0) {
    const argsCandidate = text.slice(argsStart).replace(/^\{+/, '{');
    const argsText = extractJsonObject(argsCandidate);
    if (argsText) {
      try {
        return normalizeGeneratedToolCall(name, JSON.parse(argsText));
      } catch {
        /* expected: JSON.parse throws when the local model emitted a truncated/unbalanced args
           object. Falling through is the point of this recovery ladder — the `directArgs`
           attempt below and then parseLooseKeyValues() are the next rungs, and only if all
           three fail does the caller get null (= "no tool call recovered from this segment"). */
      }
    }
  }

  const directArgs = named ? extractJsonObject(text.slice(named.index + named[0].length)) : null;
  if (directArgs) {
    try {
      return normalizeGeneratedToolCall(name, JSON.parse(directArgs));
    } catch {
      /* expected: JSON.parse throws when the `call:<name>{...}` tail the local model emitted is
         truncated or unbalanced. This is the second rung of the recovery ladder;
         parseLooseKeyValues() below still salvages individual key/value pairs, and only if that
         yields nothing does the caller get null (= "no tool call recovered from this segment"). */
    }
  }

  const loose = parseLooseKeyValues(text);
  delete loose.tool;
  delete loose.name;
  return Object.keys(loose).length ? normalizeGeneratedToolCall(name, loose) : null;
}

function recoverMalformedBareJsonToolCall(text) {
  const value = String(text || '');
  const toolObjectName = value.match(/"tool"\s*:\s*"([^"]+)"/i) || value.match(/"name"\s*:\s*"([^"]+)"/i);
  const name = toolObjectName?.[1] || null;
  if (!name) return null;

  const inputStart = value.search(/"input"\s*:\s*\{/i);
  const inputText = inputStart >= 0 ? value.slice(inputStart) : value;
  const loose = parseLooseKeyValues(inputText);
  delete loose.tool;
  delete loose.name;
  return normalizeGeneratedToolCall(name, loose);
}

function parseToolCallText(text) {
  const value = String(text || '');
  const gemmaSegments = value.split(/<\|tool_call\>/i).slice(1);
  for (const segment of gemmaSegments) {
    const toolSegment = segment.split(/<tool_call\|>/i)[0];
    const recovered = recoverGemmaToolCallSegment(toolSegment);
    if (recovered?.name) return recovered;
  }

  const jsonText = extractJsonObject(text);
  if (!jsonText) return recoverMalformedBareJsonToolCall(text);
  try {
    const parsed = JSON.parse(jsonText);
    if (parsed.tool || parsed.name) {
      const name = parsed.tool || parsed.name;
      return normalizeGeneratedToolCall(name, parsed.input || parsed.arguments || parsed.parameters);
    }
    if (parsed.function?.name) {
      return normalizeGeneratedToolCall(parsed.function.name, parsed.function.arguments || parsed.function.input || parsed.arguments);
    }
  } catch {
    return recoverMalformedBareJsonToolCall(text);
  }
  return recoverMalformedBareJsonToolCall(text);
}

/**
 * Create an MLX local-model LLM provider.
 * Uses Apple's MLX framework via Python subprocess for GPU-accelerated inference.
 */
function createMLXProvider(config = {}) {
  const configuredToolCallFormat = normalizeToolCallFormat(config.toolCallFormat);
  return {
    type: 'mlx',

    async chat({ model, messages, tools, system, maxTokens, temperature, signal } = {}) {
      const modelSpec = resolveModelSpec(model || config.model, config);
      const mlxModel = modelSpec?.repo;
      if (!mlxModel) throw new Error('MLX: no model specified');
      const adapterPath = modelSpec.adapterPath;
      if (adapterPath && !fs.existsSync(adapterPath)) {
        throw new Error(`MLX adapter path does not exist: ${adapterPath}`);
      }

      const compactedChatMessages = prepareMessagesForMlxProvider({
        messages,
        tools: tools || [],
        system,
        compactDuplicates: true,
        toolCallFormat: configuredToolCallFormat,
      });
      const toolContext = buildToolContext(tools || [], { toolCallFormat: configuredToolCallFormat });
      const forcedGenerationPrefix = toolContext && configuredToolCallFormat === 'bare-json' && config.forceToolJsonPrefix
        ? '{'
        : '';

      // Python script for MLX inference
      const pyScript = `
import json, sys, time
from mlx_lm import load, generate

messages = json.loads(sys.argv[1])
max_tokens = int(sys.argv[2])
model_name = sys.argv[3]
adapter_path = sys.argv[4] if len(sys.argv) > 4 and sys.argv[4] else None
forced_generation_prefix = sys.argv[5] if len(sys.argv) > 5 else ""

load_kwargs = {}
if adapter_path:
    load_kwargs["adapter_path"] = adapter_path

model, tokenizer = load(model_name, **load_kwargs)
prompt = tokenizer.apply_chat_template(messages, tokenize=False, add_generation_prompt=True)
if forced_generation_prefix:
    prompt = prompt + forced_generation_prefix

t0 = time.time()
result = generate(model, tokenizer, prompt=prompt, max_tokens=max_tokens, verbose=False)
if forced_generation_prefix:
    result = forced_generation_prefix + result
t1 = time.time()

output_tokens = len(tokenizer.encode(result))
prompt_tokens = len(tokenizer.encode(prompt))

print(json.dumps({
    "text": result,
    "output_tokens": output_tokens,
    "prompt_tokens": prompt_tokens,
    "latency_ms": round((t1 - t0) * 1000),
}))
`;

      const start = Date.now();
      const maxTok = maxTokens || 1024;
      const python = resolveMlxPython(config);

      try {
        let data;
        if (shutdownMlx.resolveUsePersistentWorker(config)) {
          // Warm path: reuse a long-lived worker so the model loads once instead
          // of once per turn. Falls back to the cold subprocess on worker failure.
          const pool = config.mlxWorkerPool || S.sharedPool();
          const key = S.workerKey(python, mlxModel, adapterPath);
          data = await pool.request(
            key,
            { python, model: mlxModel, adapterPath: adapterPath || '' },
            { messages: compactedChatMessages, max_tokens: maxTok, forced_generation_prefix: forcedGenerationPrefix },
            { timeoutMs: shutdownMlx.resolveInferenceTimeoutMs(config), signal }
          );
        } else {
          const { stdout, stderr } = await shutdownMlx.execAsync(
            python,
            ['-c', pyScript, JSON.stringify(compactedChatMessages), String(maxTok), mlxModel, adapterPath || '', forcedGenerationPrefix],
            shutdownMlx.buildInferenceExecOptions(config, signal)
          );

          // Find JSON line in output
          const lines = stdout.trim().split('\n');
          const jsonLine = lines.find(l => l.startsWith('{'));
          if (!jsonLine) throw new Error(`MLX: no JSON in output. stderr: ${stderr?.slice(0, 200)}`);
          data = JSON.parse(jsonLine);
        }
        const latencyMs = Date.now() - start;

        // Parse tool calls from output if tools were provided
        let content = data.text;
        const toolCalls = [];
        let stopReason = 'end_turn';

        if (toolContext) {
          const toolCall = parseToolCallText(data.text);
          if (toolCall?.name) {
            toolCalls.push({
              id: `mlx_${Date.now()}`,
              name: toolCall.name,
              input: toolCall.input,
            });
            content = '';
            stopReason = 'tool_use';
          }
        }

        return {
          content,
          rawText: data.text,
          toolCalls,
          stopReason,
          latencyMs,
          usage: {
            input: data.prompt_tokens,
            output: data.output_tokens,
            requestLatencyMs: latencyMs,
          },
          inputTokens: data.prompt_tokens,
          outputTokens: data.output_tokens,
          model: mlxModel,
          modelAlias: modelSpec.alias,
          adapterPath,
          provider: 'mlx',
        };
      } catch (err) {
        throw new Error(`MLX inference failed: ${err.message}${err.stderr ? '\n' + err.stderr.slice(0, 300) : ''}`);
      }
    },

    async listModels() {
      // Return models from registry that are locally cached
      const models = [];
      const cacheDir = path.join(os.homedir(), '.cache', 'huggingface', 'hub');

      for (const [alias, entry] of Object.entries(S.MLX_MODEL_REGISTRY)) {
        const spec = shutdownMlx.normalizeRegistryEntry(entry);
        if (!spec) continue;
        const repo = spec.repo;
        // Check if model is cached locally
        const repoDir = `models--${repo.replace('/', '--')}`;
        const cached = fs.existsSync(path.join(cacheDir, repoDir));
        if (cached) {
          const adapterInstalled = !spec.adapterPath || fs.existsSync(spec.adapterPath);
          models.push({
            id: alias,
            name: `${alias} (MLX)`,
            repo,
            adapterPath: spec.adapterPath || null,
            adapterInstalled,
            capabilities: spec.adapterPath ? ['code', 'tools'] : ['code'],
            cached: adapterInstalled,
          });
        }
      }
      return models;
    },

    async isAvailable() {
      const mlxPython = resolveMlxPython(config);
      return shutdownMlx.checkMlxAvailable(mlxPython);
    },
  };
}
exports.resolveModelSpec = resolveModelSpec;
exports.resolveModel = resolveModel;
exports.resolveMlxPython = resolveMlxPython;
exports.normalizeToolSpec = normalizeToolSpec;
exports.normalizeToolCallFormat = normalizeToolCallFormat;
exports.buildToolContext = buildToolContext;
exports.toolCallInput = toolCallInput;
exports.renderToolCallJsonBlock = renderToolCallJsonBlock;
exports.messageTextContent = messageTextContent;
exports.renderToolResultMessage = renderToolResultMessage;
exports.renderMlxProviderMessages = renderMlxProviderMessages;
exports.prepareMessagesForMlxProvider = prepareMessagesForMlxProvider;
exports.duplicateToolResultSignature = duplicateToolResultSignature;
exports.compactDuplicateToolResults = compactDuplicateToolResults;
exports.extractJsonObject = extractJsonObject;
exports.normalizeToolInput = normalizeToolInput;
exports.relativizeBenchPath = relativizeBenchPath;
exports.normalizeGeneratedToolCall = normalizeGeneratedToolCall;
exports.parseLooseKeyValues = parseLooseKeyValues;
exports.recoverGemmaToolCallSegment = recoverGemmaToolCallSegment;
exports.recoverMalformedBareJsonToolCall = recoverMalformedBareJsonToolCall;
exports.parseToolCallText = parseToolCallText;
exports.createMLXProvider = createMLXProvider;
