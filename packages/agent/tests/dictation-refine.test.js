'use strict';

const { describe, it, before, after, mock } = require('node:test');
const assert = require('node:assert/strict');

// We need to mock the LLM client before requiring the refine module
let refine;
let clientModule;
let savedGetDefaultClient;
let savedGetDefaultModel;
let savedCreateClient;

// An unset role is refused (llm/model-roles.js RoleModelError), and `lib/dictation-refine.js`
// hands `completeForRole` the real brain module, so the fixture must supply the `chat` role's model
// row. The real brain module is reached through the brain-events capabilities seam (the shared
// fixture requires brain.js, which installs it) — a literal `require('../brain')` would make this
// unit-tier file classify as integration (tools/classify-test-tier.js; cf. tests/usage.test.js).
require('./helpers/temp-brain-db');
const realBrain = require('../lib/brain-events').getBrainCapabilities();
const CHAT_MODEL = 'claude-haiku-4-5-20251001';
const CHAT_REGISTRY_ID = `anthropic-default:${CHAT_MODEL}`;
let savedBrainReaders;

function seedChatRoleRow() {
  savedBrainReaders = {
    getModelDefault: realBrain.getModelDefault,
    getModelRegistryEntry: realBrain.getModelRegistryEntry,
    getModelProvider: realBrain.getModelProvider,
  };
  realBrain.getModelDefault = (taskType) => (taskType === 'chat'
    ? { task_type: 'chat', model_registry_id: CHAT_REGISTRY_ID }
    : null);
  realBrain.getModelRegistryEntry = (id) => (id === CHAT_REGISTRY_ID
    ? { id, provider_id: 'anthropic-default', model_id: CHAT_MODEL, enabled: 1 }
    : null);
  realBrain.getModelProvider = (id) => (id === 'anthropic-default'
    ? { id, type: 'anthropic', enabled: 1 }
    : null);
}

function restoreBrainReaders() { Object.assign(realBrain, savedBrainReaders); }

describe('Dictation Refine', () => {
  before(() => {
    clientModule = require('../llm/client');
    savedGetDefaultClient = clientModule.getDefaultClient;
    savedGetDefaultModel = clientModule.getDefaultModel;
    savedCreateClient = clientModule.createClient;
    // A served role row is delivered through completeForRole's own provider-client factory, so
    // point that factory at the same fake each describe installs on getDefaultClient.
    clientModule.createClient = () => clientModule.getDefaultClient();
    seedChatRoleRow();
  });

  after(() => {
    // Restore originals
    clientModule.getDefaultClient = savedGetDefaultClient;
    clientModule.getDefaultModel = savedGetDefaultModel;
    clientModule.createClient = savedCreateClient;
    restoreBrainReaders();
    delete require.cache[require.resolve('../lib/dictation-refine')];
  });

  describe('empty/null input', () => {
    before(() => {
      // Use a mock client that should never be called
      clientModule.getDefaultClient = () => ({
        chat: () => { throw new Error('should not be called'); }
      });
      delete require.cache[require.resolve('../lib/dictation-refine')];
      refine = require('../lib/dictation-refine').refine;
    });

    it('returns empty string as-is', async () => {
      const result = await refine('', 'en-US');
      assert.equal(result.refined, '');
      assert.equal(result.lang, 'en-US');
    });

    it('returns null text as-is', async () => {
      const result = await refine(null);
      assert.equal(result.refined, null);
      assert.equal(result.lang, 'en-US');
    });

    it('returns undefined text as-is', async () => {
      const result = await refine(undefined);
      assert.equal(result.refined, undefined);
      assert.equal(result.lang, 'en-US');
    });

    it('returns whitespace-only text as-is', async () => {
      const result = await refine('   ', 'zh-CN');
      assert.equal(result.refined, '   ');
      assert.equal(result.lang, 'zh-CN');
    });
  });

  describe('no LLM client available', () => {
    before(() => {
      clientModule.getDefaultClient = () => null;
      delete require.cache[require.resolve('../lib/dictation-refine')];
      refine = require('../lib/dictation-refine').refine;
    });

    it('returns original text when client is null', async () => {
      const result = await refine('hello world', 'en-US');
      assert.equal(result.refined, 'hello world');
      assert.equal(result.lang, 'en-US');
    });

    it('defaults lang to en-US when not provided', async () => {
      const result = await refine('hello world');
      assert.equal(result.lang, 'en-US');
    });
  });

  describe('LLM client returns content object (completeForRole normalises)', () => {
    before(() => {
      clientModule.getDefaultClient = () => ({
        chat: async () => ({ content: 'Hello, world.' })
      });
      clientModule.getDefaultModel = () => 'test-model';
      delete require.cache[require.resolve('../lib/dictation-refine')];
      refine = require('../lib/dictation-refine').refine;
    });

    it('returns refined text from string response', async () => {
      const result = await refine('hello world', 'en-US');
      assert.equal(result.refined, 'Hello, world.');
      assert.equal(result.lang, 'en-US');
    });
  });

  describe('LLM client returns content object', () => {
    before(() => {
      clientModule.getDefaultClient = () => ({
        chat: async () => ({ content: 'Hello, world.' })
      });
      clientModule.getDefaultModel = () => 'test-model';
      delete require.cache[require.resolve('../lib/dictation-refine')];
      refine = require('../lib/dictation-refine').refine;
    });

    it('extracts text from content string', async () => {
      const result = await refine('hello world', 'en-US');
      assert.equal(result.refined, 'Hello, world.');
    });
  });

  describe('LLM client returns content array (Anthropic format)', () => {
    before(() => {
      clientModule.getDefaultClient = () => ({
        chat: async () => ({
          content: [
            { type: 'text', text: 'Hello, ' },
            { type: 'text', text: 'world.' }
          ]
        })
      });
      clientModule.getDefaultModel = () => 'test-model';
      delete require.cache[require.resolve('../lib/dictation-refine')];
      refine = require('../lib/dictation-refine').refine;
    });

    it('concatenates text blocks from content array', async () => {
      const result = await refine('hello world', 'en-US');
      assert.equal(result.refined, 'Hello, world.');
    });
  });

  describe('LLM client throws error', () => {
    before(() => {
      clientModule.getDefaultClient = () => ({
        chat: async () => { throw new Error('API rate limit'); }
      });
      clientModule.getDefaultModel = () => 'test-model';
      delete require.cache[require.resolve('../lib/dictation-refine')];
      refine = require('../lib/dictation-refine').refine;
    });

    it('returns original text on LLM failure (graceful degradation)', async () => {
      const result = await refine('hello world', 'en-US', 'dictation');
      assert.equal(result.refined, 'hello world');
      assert.equal(result.lang, 'en-US');
    });
  });

  describe('language and context hints', () => {
    let capturedMessages;

    before(() => {
      clientModule.getDefaultClient = () => ({
        chat: async (req) => {
          capturedMessages = [{ role: 'system', content: req.system }, ...req.messages];
          return { content: 'refined text' };
        }
      });
      clientModule.getDefaultModel = () => 'test-model';
      delete require.cache[require.resolve('../lib/dictation-refine')];
      refine = require('../lib/dictation-refine').refine;
    });

    it('includes language hint in user message', async () => {
      await refine('test', 'zh-CN');
      const userMsg = capturedMessages.find(m => m.role === 'user');
      assert.ok(userMsg.content.includes('zh-CN'));
    });

    it('includes chat context hint', async () => {
      await refine('test', 'en-US', 'dictation-chat');
      const userMsg = capturedMessages.find(m => m.role === 'user');
      assert.ok(userMsg.content.includes('informal chat'));
    });

    it('includes prompt context hint', async () => {
      await refine('test', 'en-US', 'dictation-prompt');
      const userMsg = capturedMessages.find(m => m.role === 'user');
      assert.ok(userMsg.content.includes('technical prompt'));
    });

    it('preserves provided lang in output', async () => {
      const result = await refine('test', 'ja-JP');
      assert.equal(result.lang, 'ja-JP');
    });
  });
});
