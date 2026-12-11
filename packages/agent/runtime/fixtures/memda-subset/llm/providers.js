'use strict';

/**
 * Provider registry for LLM backends.
 * Simplified version — no actual API calls.
 */

const PROVIDERS = {
  anthropic: {
    name: 'anthropic',
    models: ['claude-sonnet', 'claude-haiku'],
    defaultModel: 'claude-haiku',
    endpoint: 'https://api.anthropic.com/v1/messages',
  },
  ollama: {
    name: 'ollama',
    models: ['gemma4:e4b', 'llama3.2'],
    defaultModel: 'gemma4:e4b',
    endpoint: 'http://localhost:11434/api/generate',
  },
};

/**
 * Get a provider by name.
 * @param {string} name
 * @returns {object|null}
 */
function getProvider(name) {
  return PROVIDERS[name] || null;
}

/**
 * List all registered provider names.
 * @returns {string[]}
 */
function listProviders() {
  return Object.keys(PROVIDERS);
}

/**
 * Register a new provider.
 * @param {string} name
 * @param {object} config - { models, defaultModel, endpoint }
 */
function registerProvider(name, config) {
  PROVIDERS[name] = { name, ...config };
}

/**
 * Get all models across all providers.
 * @returns {object[]} - [{ provider, model }]
 */
function allModels() {
  const result = [];
  for (const [provName, prov] of Object.entries(PROVIDERS)) {
    for (const model of prov.models) {
      result.push({ provider: provName, model });
    }
  }
  return result;
}

module.exports = { getProvider, listProviders, registerProvider, allModels, PROVIDERS };
