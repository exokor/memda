'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { parentPort } = require('node:worker_threads');
const { Tokenizer } = require('@huggingface/tokenizers');
const { Template } = require('@huggingface/jinja');
const { anthropicMessagesToChat } = require('../lib/model-proxy/chat-upstream');

const ASSET_LIMITS = Object.freeze({ tokenizer_sha256: 64 * 1024 * 1024, config_sha256: 2 * 1024 * 1024, template_sha256: 1024 * 1024 });
const NOFOLLOW = fs.constants.O_NOFOLLOW || 0;
let assetCache = null;

function readPinnedAsset(dataDir, digest, maxBytes) {
  if (!/^[a-f0-9]{64}$/.test(digest)) throw new Error('invalid asset digest');
  const root = path.resolve(dataDir);
  const rootStat = fs.lstatSync(root);
  if (!rootStat.isDirectory() || rootStat.isSymbolicLink()) throw new Error('invalid data directory');
  const assetDir = path.join(root, 'model-tokenizers');
  const dirStat = fs.lstatSync(assetDir);
  if (!dirStat.isDirectory() || dirStat.isSymbolicLink()) throw new Error('invalid asset directory');
  const assetPath = path.join(assetDir, digest);
  const fd = fs.openSync(assetPath, fs.constants.O_RDONLY | NOFOLLOW);
  try {
    const stat = fs.fstatSync(fd);
    if (!stat.isFile() || stat.size < 1 || stat.size > maxBytes) throw new Error('invalid asset file');
    const bytes = fs.readFileSync(fd);
    if (crypto.createHash('sha256').update(bytes).digest('hex') !== digest) throw new Error('asset digest mismatch');
    return bytes;
  } finally {
    fs.closeSync(fd);
  }
}

function loadAssets(dataDir, profile) {
  const cacheKey = `${profile.tokenizer_sha256}:${profile.config_sha256}:${profile.template_sha256}`;
  if (assetCache && assetCache.key === cacheKey) return assetCache;
  const tokenizerBytes = readPinnedAsset(dataDir, profile.tokenizer_sha256, ASSET_LIMITS.tokenizer_sha256);
  const configBytes = readPinnedAsset(dataDir, profile.config_sha256, ASSET_LIMITS.config_sha256);
  const templateBytes = readPinnedAsset(dataDir, profile.template_sha256, ASSET_LIMITS.template_sha256);
  const tokenizerData = JSON.parse(tokenizerBytes.toString('utf8'));
  const config = JSON.parse(configBytes.toString('utf8'));
  const templateText = templateBytes.toString('utf8');
  const loaded = { key: cacheKey, tokenizer: new Tokenizer(tokenizerData, config), config, template: new Template(templateText) };
  assetCache = loaded;
  return loaded;
}

function chatMessagesForTemplate(messages) {
  return messages.map((message) => {
    if (!Array.isArray(message.tool_calls)) return message;
    return {
      ...message,
      tool_calls: message.tool_calls.map((toolCall) => ({
        ...toolCall,
        function: { ...toolCall.function, arguments: JSON.parse(toolCall.function.arguments) },
      })),
    };
  });
}

function invalidInput() {
  const error = new Error('input is outside the text and tool tokenizer domain');
  error.code = 'domain_overflow';
  return error;
}

function validateTextBlocks(content, allowedTypes) {
  if (typeof content === 'string') return;
  if (!Array.isArray(content)) throw invalidInput();
  for (const block of content) {
    if (!block || typeof block !== 'object' || typeof block.type !== 'string') throw invalidInput();
    if (block.type === 'text') {
      if (typeof block.text !== 'string') throw invalidInput();
    } else if (block.type === 'tool_result' && allowedTypes.has('tool_result')) {
      validateTextBlocks(block.content, new Set(['text']));
    } else if (block.type === 'tool_use' && allowedTypes.has('tool_use')) {
      if (!block.input || typeof block.input !== 'object' || Array.isArray(block.input)) throw invalidInput();
    } else if (block.type === 'thinking' && allowedTypes.has('thinking')) {
      if (typeof block.thinking !== 'string'
        || (Object.hasOwn(block, 'signature') && (typeof block.signature !== 'string' || block.signature.length !== 0))
        || Object.hasOwn(block, 'data')) throw invalidInput();
    } else {
      throw invalidInput();
    }
  }
}

function validateTextToolInput(body) {
  if (body.system !== undefined) validateTextBlocks(body.system, new Set());
  if (!Array.isArray(body.messages)) throw invalidInput();
  for (const message of body.messages) {
    if (!message || !['system', 'user', 'assistant'].includes(message.role)) throw invalidInput();
    if (message.role === 'system') validateTextBlocks(message.content, new Set());
    else if (message.role === 'user') validateTextBlocks(message.content, new Set(['tool_result']));
    else validateTextBlocks(message.content, new Set(['tool_use', 'thinking']));
  }
}

function countRequest(request) {
  validateTextToolInput(request.body);
  const profile = request.profile;
  const reasoningEffort = profile.parameters.reasoning_effort;
  const effortParams = {
    low: { reasoning_effort: reasoningEffort },
    medium: { reasoning_effort: reasoningEffort },
    high: { reasoning_effort: reasoningEffort },
    xhigh: { reasoning_effort: reasoningEffort },
    off: {},
  };
  const translated = anthropicMessagesToChat(request.body, {
    maxOutputTokens: Number.MAX_SAFE_INTEGER,
    reasoningField: request.reasoningField,
    reasoningReplay: request.reasoningReplay,
    reasoningEffortDefault: 'medium',
    reasoningParams: effortParams,
  });
  if (translated.error) {
    const error = new Error('invalid count request');
    error.code = 'domain_overflow';
    throw error;
  }
  const chatBody = translated.chatBody;
  const messages = chatMessagesForTemplate(chatBody.messages);
  const assets = loadAssets(request.dataDir, profile);
  const context = {
    messages,
    tools: chatBody.tools || [],
    tool_choice: chatBody.tool_choice,
    reasoning_effort: chatBody.reasoning_effort || reasoningEffort,
    clear_thinking: profile.parameters.clear_thinking,
    add_generation_prompt: true,
    bos_token: assets.config.bos_token,
    eos_token: assets.config.eos_token,
    unk_token: assets.config.unk_token,
    pad_token: assets.config.pad_token,
  };
  const rendered = assets.template.render(context);
  return assets.tokenizer.encode(rendered, { add_special_tokens: false }).ids.length;
}

parentPort.on('message', (request) => {
  try {
    const inputTokens = countRequest(request);
    parentPort.postMessage({ id: request.id, ok: true, inputTokens });
  } catch (error) {
    const code = error && error.code === 'domain_overflow' ? 'domain_overflow' : 'worker_error';
    parentPort.postMessage({ id: request.id, ok: false, code, status: code === 'domain_overflow' ? 400 : 502 });
  }
});
