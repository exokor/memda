'use strict';

const { normalizeAgentType } = require('./agent-capabilities');
const { SETUP_PROVIDER_TYPES, sanitizeSetupProviderType } = require('./setup-provider-config');

const NATIVE_AGENT_PROVIDER = Object.freeze({
  claude: 'anthropic',
  codex: 'openai',
  gemini: 'google',
});

const NATIVE_AGENT_MODEL_FLAG = Object.freeze({
  claude: '--model',
  codex: '-m',
  gemini: '--model',
  opencode: '--model',
});

function _normalizeProvider(value) {
  const text = String(value || '').trim().toLowerCase().replace(/_/g, '-');
  if (text === 'claude' || text === 'claude-code') return 'anthropic';
  if (text === 'codex' || text === 'codex-cli') return 'openai';
  if (text === 'gemini' || text === 'gemini-cli') return 'google';
  const normalized = sanitizeSetupProviderType(value);
  if (SETUP_PROVIDER_TYPES.includes(normalized)) return normalized;
  return '';
}

function _inferProviderFromModel(modelId) {
  const model = String(modelId || '').trim().toLowerCase();
  if (!model) return '';
  const slash = model.indexOf('/');
  if (slash > 0) return model.slice(0, slash);
  if (model.startsWith('claude-')) return 'anthropic';
  if (model.startsWith('gemini-')) return 'google';
  if (model.startsWith('gpt-') || /^o[1-9]/.test(model) || model.startsWith('codex-')) return 'openai';
  if (model.startsWith('glm-')) return 'zai';
  return '';
}

function nativeProviderForAgent(agentType) {
  return NATIVE_AGENT_PROVIDER[normalizeAgentType(agentType)] || '';
}

function _argSetsModel(arg) {
  const text = String(arg || '').trim();
  return text === '--model'
    || text === '-m'
    || text.startsWith('--model=')
    || text.startsWith('-m=');
}

function _configSetsModel(arg) {
  const text = String(arg || '').trim();
  return /^model\s*=/.test(text) || /^model\./.test(text);
}

function hasExplicitNativeModelArg(args) {
  const list = Array.isArray(args) ? args : [];
  for (let i = 0; i < list.length; i += 1) {
    const arg = list[i];
    if (_argSetsModel(arg)) return true;
    if ((arg === '-c' || arg === '--config') && _configSetsModel(list[i + 1])) return true;
    if (String(arg || '').startsWith('-cmodel=')) return true;
    if (String(arg || '').startsWith('--config=model=')) return true;
  }
  return false;
}

function selectNativeAgentLaunchModel({
  agentType,
  explicitModelId,
  explicitModelProvider,
  defaultSelection,
} = {}) {
  const normalizedAgent = normalizeAgentType(agentType);
  // OpenCode model ids are `provider/model`. Same rule as Claude/Codex: an explicit pick becomes
  // `--model`; with no pick CTM passes none and the CLI's own default decides (observed on the
  // first `opencode:message`). CTM never invents an OpenCode default.
  if (normalizedAgent === 'opencode') {
    const explicitModel = String(explicitModelId || '').trim();
    if (!explicitModel) return null;
    return {
      model_id: explicitModel,
      model_provider: _normalizeProvider(explicitModelProvider) || _inferProviderFromModel(explicitModel) || 'opencode',
      source: 'explicit',
    };
  }

  const targetProvider = nativeProviderForAgent(normalizedAgent);
  if (!targetProvider) return null;

  const explicitModel = String(explicitModelId || '').trim();
  if (explicitModel) {
    const explicitProvider = _normalizeProvider(explicitModelProvider) || _inferProviderFromModel(explicitModel);
    if (!explicitProvider || explicitProvider === targetProvider) {
      return {
        model_id: explicitModel,
        model_provider: explicitProvider || targetProvider,
        source: 'explicit',
      };
    }
    return null;
  }

  const defaultModel = String(defaultSelection?.model_id || defaultSelection?.model || '').trim();
  const defaultProvider = _normalizeProvider(defaultSelection?.model_provider || defaultSelection?.provider);
  const inferredDefaultProvider = _inferProviderFromModel(defaultModel);
  if (defaultModel && defaultProvider === targetProvider && (!inferredDefaultProvider || inferredDefaultProvider === targetProvider)) {
    return {
      model_id: defaultModel,
      model_provider: defaultProvider,
      source: 'default',
    };
  }
  return null;
}

// OpenCode 2's TUI rejects `--model` (it prints usage and exits); OpenCode 1.x
// accepts it. The launch path is synchronous, so the line comes from the last
// detection this process recorded (opencode-cli.peekOpencodeLine — sync, no fs, no
// spawn. That detection is PRIMED by an
// `await primeOpencodeLine()` at the top of server.js's handleCreate, before any
// OpenCode argv is built, so an OpenCode launch never decides on an unknown line.
// The old background opencodeLine() warm-up is gone. Only OpenCode 2's line is
// treated specially: every other value (including a `null` we could not determine)
// keeps the pre-existing behaviour exactly.
function injectNativeAgentModelArgs({ agentType, args, modelId, env, lineOf } = {}) {
  const normalizedAgent = normalizeAgentType(agentType);
  const flag = NATIVE_AGENT_MODEL_FLAG[normalizedAgent];
  const model = String(modelId || '').trim();
  const list = Array.isArray(args) ? args.slice() : [];
  if (!flag || !model) return { args: list, injected: false, reason: 'unsupported' };
  if (normalizedAgent === 'opencode') {
    const cli = require('./opencode-cli');
    const resolveLine = lineOf || (() => cli.peekOpencodeLine());
    const line = resolveLine(env || process.env);
    if (line === 'v2') {
      return { args: list, injected: false, reason: 'opencode-v2-no-tui-model-flag' };
    }
  }
  if (hasExplicitNativeModelArg(list)) return { args: list, injected: false, reason: 'explicit-model-arg' };
  return { args: [flag, model, ...list], injected: true, reason: 'injected' };
}

module.exports = {
  NATIVE_AGENT_PROVIDER,
  hasExplicitNativeModelArg,
  injectNativeAgentModelArgs,
  nativeProviderForAgent,
  selectNativeAgentLaunchModel,
};
