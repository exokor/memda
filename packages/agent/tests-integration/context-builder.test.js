'use strict';
const { describe, it, before, after, beforeEach } = require('node:test');
const assert = require('node:assert');
const brain = require('../brain');

// Topic matcher tests
const { classifyTopics, TOPIC_PATTERNS } = require('../context/topic-matcher');

describe('Topic Matcher', () => {
  it('classifies people-related messages', () => {
    const topics = classifyTopics('Who is Alex and what does he do?');
    assert.ok(topics.includes('people'));
  });

  it('classifies slack-related messages', () => {
    const topics = classifyTopics('What did I say in the #engineering channel?');
    assert.ok(topics.includes('slack'));
  });

  it('classifies calendar-related messages', () => {
    const topics = classifyTopics('What meetings do I have tomorrow?');
    assert.ok(topics.includes('calendar'));
  });

  it('classifies weather-related messages', () => {
    const topics = classifyTopics("What's the weather like outside?");
    assert.ok(topics.includes('weather'));
  });

  it('classifies location-related messages', () => {
    const topics = classifyTopics('Where am I physically right now?');
    assert.ok(topics.includes('location'));
  });

  it('classifies common weather misspellings from chat prompts', () => {
    assert.ok(classifyTopics("$focus-mode how's the whether today?").includes('weather'));
    assert.ok(classifyTopics("how's the wheather today?").includes('weather'));
  });

  it('keeps weather with city names on direct-action routing', () => {
    const topics = classifyTopics("how's the weather in San Francisco today?");
    assert.ok(topics.includes('weather'));
    assert.ok(topics.includes('people'), 'capitalized city names may look person-like');
    const { classifyIntent } = require('../context/topic-matcher');
    assert.strictEqual(classifyIntent(topics), 'direct_action');
  });

  it('classifies task-related messages', () => {
    const topics = classifyTopics('Show me my pending tasks and deadlines');
    assert.ok(topics.includes('tasks'));
  });

  it('classifies technical messages', () => {
    const topics = classifyTopics('Can you review the latest PR and check the test results?');
    assert.ok(topics.includes('technical'));
  });

  it('classifies tool/MCP-related messages', () => {
    const topics = classifyTopics('What MCP tools are available?');
    assert.ok(topics.includes('tools'));
  });

  it('classifies work-related messages', () => {
    const topics = classifyTopics('planning');
    assert.ok(topics.includes('work'));
  });

  it('returns general for unclassifiable messages', () => {
    const topics = classifyTopics('hi');
    assert.deepStrictEqual(topics, ['general']);
  });

  it('returns multiple topics for complex messages', () => {
    const topics = classifyTopics('What did Alex say in Slack about the deployment?');
    assert.ok(topics.includes('slack'));
    // Single name alone doesn't trigger people — requires first+last name to avoid false positives
    const topics2 = classifyTopics('What did Alex Example say in Slack about the deployment?');
    assert.ok(topics2.includes('people'));
    assert.ok(topics2.includes('slack'));
  });

  it('handles empty/null input gracefully', () => {
    assert.deepStrictEqual(classifyTopics(''), ['general']);
    assert.deepStrictEqual(classifyTopics(null), ['general']);
    assert.deepStrictEqual(classifyTopics(undefined), ['general']);
  });

  it('detects capitalized names as potential people', () => {
    // Requires first+last name pattern to avoid false positives on single words
    const topics = classifyTopics('How does Sarah Example handle escalations?');
    assert.ok(topics.includes('people'));
  });
});

// Context builder tests
const {
  buildSystemPrompt,
  buildSystemPromptEnvelope,
  extractSearchTerms,
  buildCoreLayer,
  buildVolatileCoreLayer,
  buildEssentialStory,
  buildRelevantLayer,
  buildSituationalLayer,
  buildInstructionLayer,
  buildResponseLanguagePolicy,
  inferResponseLanguageFromMessage,
  buildStyleBlock,
  scoreContextCandidate,
  contextHooks,
  freezeStablePrompt,
  clearStablePromptCache,
} = require('../context/context-builder');

describe('Context Builder', () => {
  let testDbPath;

  before(() => {
    testDbPath = `/tmp/test-context-builder-${Date.now()}.db`;
    brain.initDb(testDbPath);
  });

  after(() => {
    brain.closeDb();
    try { require('fs').unlinkSync(testDbPath); } catch {}
  });

  describe('extractSearchTerms', () => {
    it('extracts meaningful words from a message', () => {
      const terms = extractSearchTerms('What did Alex say about leadership coaching?');
      assert.ok(terms.includes('Alex'));
      assert.ok(terms.includes('leadership'));
      assert.ok(terms.includes('coaching'));
      // Stop words should be excluded
      assert.ok(!terms.includes('What'));
      assert.ok(!terms.includes('about'));
    });

    it('caps at 8 terms', () => {
      const terms = extractSearchTerms('one two three four five six seven eight nine ten eleven twelve');
      assert.ok(terms.length <= 8);
    });

    it('filters short words', () => {
      const terms = extractSearchTerms('I am on a to do it');
      assert.strictEqual(terms.length, 0);
    });

    it('handles Chinese characters', () => {
      const terms = extractSearchTerms('团队管理反馈 leadership');
      assert.ok(terms.length > 0);
    });

    it('handles empty input', () => {
      assert.deepStrictEqual(extractSearchTerms(''), []);
      assert.deepStrictEqual(extractSearchTerms(null), []);
    });
  });

  describe('buildSystemPrompt', () => {
    it('returns a string containing the owner identity', async () => {
      const prompt = await buildSystemPrompt('hello', 'ctm');
      assert.ok(typeof prompt === 'string');
      assert.ok(prompt.includes('MEMDA'));
      assert.ok(prompt.includes('digital twin'));
    });

    it('includes reasoning instructions for knowledge queries', async () => {
      const prompt = await buildSystemPrompt('Tell me about my team', 'ctm', { intent: 'knowledge' });
      assert.ok(prompt.includes('SEARCH'));
      assert.ok(prompt.includes('THINK'));
      assert.ok(prompt.includes('RESPOND'));
    });

    it('includes weather context for weather questions', async () => {
      const prompt = await buildSystemPrompt("What's the weather?", 'ctm', { intent: 'direct_action' });
      assert.ok(prompt.includes('Open-Meteo'));
      assert.ok(prompt.includes('latitude'));
      assert.ok(prompt.includes('geocoding-api.open-meteo.com'));
      assert.ok(prompt.includes('Which city should I check?'));
      assert.ok(prompt.includes('Do not guess Owner\'s city from example locations, calendar events'));
      assert.ok(!prompt.includes('Common coords'));
      assert.ok(!prompt.includes('San Francisco(37.77'));
    });

    it('includes fresh current location context for local questions', async () => {
      const prompt = await buildSystemPrompt('Where am I physically?', 'ctm', {
        intent: 'direct_action',
        currentLocation: {
          label: 'San Francisco, CA',
          lat: 37.77,
          lon: -122.42,
          precision: 'coarse',
          source: 'browser_geolocation',
          captured_at: new Date(Date.now() - 60000).toISOString(),
          expires_at: new Date(Date.now() + 3600000).toISOString(),
        },
      });
      assert.ok(prompt.includes('## Current Location'));
      assert.ok(prompt.includes('San Francisco, CA'));
      assert.ok(prompt.includes('37.77, -122.42'));
    });

    it('does NOT include weather context for non-weather questions', async () => {
      const prompt = await buildSystemPrompt('Who is on my team?', 'ctm');
      assert.ok(!prompt.includes('Open-Meteo'));
    });

    it('includes session summary when provided', async () => {
      const prompt = await buildSystemPrompt('continue', 'ctm', {
        sessionSummary: 'We were discussing the garden club schedule.',
      });
      assert.ok(prompt.includes('Previous Conversation'));
      assert.ok(prompt.includes('the garden club schedule'));
    });

    it('is shorter than the old static prompt for weather messages', async () => {
      const prompt = await buildSystemPrompt("What's the weather?", 'ctm');
      // Old static prompt was ~8-10K chars. Weather includes API reference so it's larger
      // than a generic question, but still well under the old static prompt.
      assert.ok(prompt.length < 7000, `Prompt too long: ${prompt.length} chars`);
    });

    it('includes channel info', async () => {
      const prompt = await buildSystemPrompt('hi', 'imessage');
      assert.ok(prompt.includes('imessage'));
      assert.ok(prompt.includes('brief'));
    });

    it('injects remembered context only for high-confidence direct matches', async () => {
      brain.insertKnowledge({
        category: 'work',
        subject: 'Project Falcon',
        predicate: 'launch_decision',
        object: 'wait for QA signoff',
        confidence: 0.95,
      });
      brain.insertKnowledge({
        category: 'work',
        subject: 'Project Falcon',
        predicate: 'launch_decision',
        object: 'ship without QA',
        confidence: 0.2,
      });
      brain.insertMemory({
        source: 'test',
        source_id: 'falcon-memory',
        memory_type: 'conversation',
        content: 'We decided Project Falcon launch should wait for QA signoff.',
        timestamp: '2026-05-04T10:00:00.000Z',
      });

      const prompt = await buildSystemPrompt('What did we decide about Project Falcon launch?', 'ctm', { intent: 'knowledge' });

      assert.ok(prompt.includes('Facts from memory that may be relevant; verify before relying on them:'));
      assert.match(prompt, /- Project Falcon launch_decision wait for QA signoff \(conf 0\.95, last confirmed \d{4}-\d{2}-\d{2}\)/);
      assert.ok(prompt.includes('Relevant Memories (high confidence)'));
      assert.ok(prompt.includes('wait for QA signoff'));
      assert.ok(!prompt.includes('ship without QA'));
    });

    it('allows HookRegistry context hooks to replace and append the high-confidence section', async () => {
      const remove = contextHooks.use('context.inject', ({ section }) => ({
        updatedInput: { section: `${section || ''}\n## Hooked Context\nsafe hook` },
        additionalContext: '## Registry Context\nsecond hook value',
      }), { source: 'test-context-hook' });
      try {
        const prompt = await buildSystemPrompt('What did we decide about Project Falcon launch?', 'ctm', { intent: 'knowledge' });
        assert.ok(prompt.includes('Hooked Context'));
        assert.ok(prompt.includes('Registry Context'));
      } finally {
        remove();
      }
    });
  });

  describe('buildCoreLayer', () => {
    it('includes owner name and memory count', () => {
      const core = buildCoreLayer('TestOwner', { memory_count: 5000 }, 'ctm');
      assert.ok(core.includes('TestOwner'));
      assert.ok(core.includes('5000'));
      assert.ok(core.includes('AGENT'));
    });
  });

  describe('stable cache prefix', () => {
    it('keeps consecutive envelope prefixes byte-identical while environment context changes', async () => {
      clearStablePromptCache();
      const first = await buildSystemPromptEnvelope('hello', 'ctm', {
        intent: 'conversational',
        sessionId: 'stable-envelope',
      });
      const second = await buildSystemPromptEnvelope('hello again', 'imessage', {
        intent: 'conversational',
        sessionId: 'stable-envelope',
      });

      assert.strictEqual(second.stable, first.stable);
      assert.ok(first.text.startsWith(first.stable));
      assert.ok(second.text.startsWith(second.stable));
      assert.ok(!first.stable.includes('Today:'));
      assert.ok(!first.stable.includes('Channel:'));
      assert.ok(!first.stable.includes('memories'));
      assert.notStrictEqual(second.volatile, first.volatile);
    });

    it('invalidates a frozen session prefix only when identity input changes', () => {
      clearStablePromptCache();
      const first = freezeStablePrompt({
        sessionId: 'identity-change',
        ownerName: 'TestOwner',
        personaBlock: 'Identity v1',
      });
      const reused = freezeStablePrompt({
        sessionId: 'identity-change',
        ownerName: 'TestOwner',
        personaBlock: 'Identity v1',
      });
      const changed = freezeStablePrompt({
        sessionId: 'identity-change',
        ownerName: 'TestOwner',
        personaBlock: 'Identity v2',
      });

      assert.strictEqual(reused.stable, first.stable);
      assert.strictEqual(reused.reused, true);
      assert.notStrictEqual(changed.stable, first.stable);
      assert.strictEqual(changed.reused, false);
    });
  });

  describe('buildSituationalLayer', () => {
    it('returns empty for general topics', () => {
      const layer = buildSituationalLayer(['general'], 'Owner', 'ctm');
      assert.strictEqual(layer, '');
    });

    it('includes calendar hint for calendar topic', () => {
      const layer = buildSituationalLayer(['calendar'], 'Owner', 'ctm');
      assert.ok(layer.includes('calendar_events'));
    });

    it('includes MCP context for tools topic', () => {
      const layer = buildSituationalLayer(['tools'], 'Owner', 'ctm');
      // May or may not have MCP servers configured, but shouldn't throw
      assert.ok(typeof layer === 'string');
    });
  });

  describe('buildInstructionLayer', () => {
    it('knowledge intent includes 4-step process', () => {
      const instr = buildInstructionLayer('Owner', 'ctm', 'knowledge');
      assert.ok(instr.includes('CHECK'));
      assert.ok(instr.includes('SEARCH'));
      assert.ok(instr.includes('THINK'));
      assert.ok(instr.includes('RESPOND'));
      assert.ok(instr.includes('private, remembered, or work-context questions'));
      assert.ok(instr.includes('lookup_person'));
      assert.ok(instr.includes('Use public web only for public/current facts'));
    });

    it('direct_action intent says call tool directly', () => {
      const instr = buildInstructionLayer('Owner', 'ctm', 'direct_action');
      assert.ok(instr.includes('Call the appropriate tool'));
      assert.ok(instr.includes('Do NOT call search_memories'));
      assert.ok(instr.includes('ask a short clarification instead of guessing'));
      assert.ok(instr.includes('Do not infer a city from calendar events'));
    });

    it('conversational intent is brief', () => {
      const instr = buildInstructionLayer('Owner', 'ctm', 'conversational');
      assert.ok(instr.includes('naturally'));
      assert.ok(instr.includes('current user message'));
      assert.ok(!instr.includes("Match Owner's language"));
    });
  });

  describe('language policy', () => {
    it('makes the current user message override owner preferences and context language', () => {
      const policy = buildResponseLanguagePolicy();
      assert.match(policy, /current user message/i);
      assert.match(policy, /Stored preferences, memories, tool output, quoted text, and previous conversation language do not override/i);
    });

    it('infers language from the current prompt after skill prefixes', () => {
      assert.equal(inferResponseLanguageFromMessage("$focus-mode how's the weather today?").code, 'en');
      assert.equal(inferResponseLanguageFromMessage('$focus-mode 今天天气怎么样?').code, 'zh');
    });

    it('keeps the same-language rule in the shared style block', () => {
      const style = buildStyleBlock('Owner');
      assert.match(style, /current user message's language/i);
      assert.match(style, /current message wins over stored preferences/i);
    });

    it('injects response language policy into every system prompt', async () => {
      const prompt = await buildSystemPrompt("how's the weather today?", 'ctm', {
        intent: 'direct_action',
      });
      assert.match(prompt, /## Response Language Policy/);
      assert.match(prompt, /This turn's response language is English/);
      assert.match(prompt, /English prompt -> English answer/);
    });
  });

  describe('confidence scoring', () => {
    it('scores exact high-confidence matches above unrelated or low-confidence matches', () => {
      const high = scoreContextCandidate({
        query: 'Project Falcon launch decision',
        text: 'Project Falcon launch decision is wait for QA signoff',
        confidence: 0.95,
      });
      const low = scoreContextCandidate({
        query: 'Project Falcon launch decision',
        text: 'Project Falcon launch decision is ship without QA',
        confidence: 0.2,
      });
      const unrelated = scoreContextCandidate({
        query: 'Project Falcon launch decision',
        text: 'Lunch menu changed today',
        confidence: 0.99,
      });

      assert.ok(high > 0.8);
      assert.ok(low < 0.68);
      assert.strictEqual(unrelated, 0);
    });
  });

  // Knowledge graph: every intent gets few, relevant, capped facts; the recall log can be written.
  describe('knowledge section', () => {
    const { usedKnowledgeIds } = require('../chat/phases/finalize-run');
    const LEAD = 'Facts from memory that may be relevant; verify before relying on them:';
    beforeEach(() => { brain.getDb().exec('DELETE FROM knowledge; DELETE FROM knowledge_recall;'); });

    const seed = (i, over = {}) => brain.insertKnowledge({
      category: 'work', subject: 'Quillfeather service', predicate: `deploy_note_${i}`,
      object: `ships through the cloudrail pipeline weekly, revision ${i}`, confidence: 0.9, ...over,
    });
    const factsSection = (prompt) => {
      const at = prompt.indexOf(LEAD);
      return at < 0 ? null : prompt.slice(at).split('\n\n')[0];
    };

    it('a non-knowledge intent gets the matching fact; an unrelated message gets no facts section', async () => {
      seed(1);
      for (const intent of ['direct_action', 'conversational']) {
        const hit = await buildSystemPrompt('How does the Quillfeather service deploy?', 'ctm', { intent });
        assert.ok(factsSection(hit), `${intent}: facts section present`);
        assert.match(hit, /- Quillfeather service deploy_note_1 ships through the cloudrail pipeline weekly, revision 1 \(conf 0\.90, last confirmed /);
      }
      const miss = await buildSystemPrompt('Tell me a joke about astronomy telescopes', 'ctm', { intent: 'direct_action' });
      assert.ok(!miss.includes(LEAD));
    });

    it('50 matching rows stay under 1,200 chars and end on a complete line', async () => {
      for (let i = 0; i < 50; i++) seed(i, { object: `${'x'.repeat(150)} cloudrail revision ${i}` });
      const section = factsSection(await buildSystemPrompt('Quillfeather service notes', 'ctm', { intent: 'direct_action' }));
      assert.ok(section.length <= 1200, `section is ${section.length} chars`);
      const lines = section.split('\n');
      assert.equal(lines[0], LEAD);
      assert.ok(lines.length > 1 && lines.length - 1 < 8, 'lowest-score facts were dropped');
      for (const line of lines.slice(1)) assert.match(line, /^- .+ \(conf 0\.90, last confirmed [^)]+\)$/);
    });

    it('the facts section and the essential story share one 1,200-character budget', async () => {
      for (let i = 0; i < 50; i++) seed(i, { object: `${'x'.repeat(300)} cloudrail revision ${i}` });
      for (let i = 0; i < 12; i++) brain.insertKnowledge({ category: 'technical', subject: `essential-${i}`, predicate: 'is', object: `short essential fact ${i}`, confidence: 0.9 });
      const prompt = await buildSystemPrompt('Quillfeather service notes', 'ctm', { intent: 'direct_action' });
      const block = (head) => { const at = prompt.indexOf(head); return at < 0 ? '' : prompt.slice(at).split('\n\n')[0]; };
      const facts = factsSection(prompt);
      const essential = block('## What I Know About You');
      assert.ok(facts && facts.length > 0);
      assert.ok(facts.length + essential.length <= 1200, `facts ${facts.length} + essential ${essential.length}`);
      assert.ok(!/x{201}/.test(essential), 'essential objects are truncated to 200 characters');
    });

    it('a memory-file knowledge row never appears in the essential story or the L1 prefs block', async () => {
      brain.insertKnowledge({ category: 'preference', subject: 'owner', predicate: 'never-restart-primary', object: 'zzmemoryfilepref directive', confidence: 0.7, extraction_method: 'memory-file' });
      brain.insertKnowledge({ category: 'technical', subject: 'tail', predicate: 'is', object: 'ordinary essential fact', confidence: 0.9 });
      const db = brain.getDb();
      db.prepare("UPDATE knowledge SET times_confirmed = 99 WHERE extraction_method = 'memory-file'").run();
      assert.ok(!(buildEssentialStory() || '').includes('zzmemoryfilepref'));
      const core = buildVolatileCoreLayer('Owner', { memory_count: 1 }, 'ctm');
      assert.ok(!core.includes('zzmemoryfilepref'), 'not in Key prefs either');
      assert.ok(core.includes('ordinary essential fact'));
    });

    it('essential story picks the 10 most-confirmed active facts', () => {
      const db = brain.getDb();
      for (let i = 1; i <= 15; i++) {
        const { id } = brain.insertKnowledge({ category: 'technical', subject: `essential-${i}`, predicate: 'is', object: `essfact-${i}-x`, confidence: 0.7 });
        db.prepare('UPDATE knowledge SET times_confirmed = ? WHERE id = ?').run(i, id);
      }
      const story = buildEssentialStory();
      for (let i = 6; i <= 15; i++) assert.ok(story.includes(`essfact-${i}-x`), `fact ${i} included`);
      for (let i = 1; i <= 5; i++) assert.ok(!story.includes(`essfact-${i}-x`), `fact ${i} excluded`);
    });

    it('the envelope lists every injected id once; recall rows and reply use follow', async () => {
      const relevant = [];
      for (let i = 0; i < 8; i++) relevant.push(seed(i).id);
      const prefs = [];
      for (let i = 0; i < 5; i++) prefs.push(brain.insertKnowledge({ category: 'preference', subject: 'owner', predicate: `likes_${i}`, object: `terse answers number ${i}`, confidence: 0.9 }).id);
      for (let i = 0; i < 10; i++) {
        const { id } = brain.insertKnowledge({ category: 'technical', subject: `confirmed-${i}`, predicate: 'is', object: `confirmed fact ${i}`, confidence: 0.7 });
        brain.getDb().prepare('UPDATE knowledge SET times_confirmed = 50 WHERE id = ?').run(id);
      }
      const envelope = await buildSystemPromptEnvelope('Quillfeather service deploy', 'ctm', { intent: 'direct_action', sessionId: 's-wp4' });
      const ids = envelope.knowledge.map((k) => k.id);
      assert.equal(new Set(ids).size, ids.length, 'ids are distinct');
      for (const id of [...relevant, ...prefs]) assert.ok(ids.includes(id));
      assert.ok(ids.length >= 8 + 5, 'relevant + prefs are all listed (the essential story only gets the budget the facts leave)');

      assert.equal(brain.recordKnowledgeRecall(ids, { surface: 'chat', sessionId: 's-wp4' }), ids.length);
      const rows = brain.getDb().prepare('SELECT knowledge_id, surface, used FROM knowledge_recall').all();
      assert.equal(rows.length, ids.length);
      assert.ok(rows.every((r) => r.surface === 'chat' && r.used === 0));

      const target = envelope.knowledge.find((k) => k.id === relevant[3]);
      const used = usedKnowledgeIds(`As noted, it  SHIPS through the cloudrail pipeline weekly, revision 3.`, envelope.knowledge);
      assert.deepEqual(used, [target.id]);
      assert.equal(brain.markKnowledgeUsed(used, { sessionId: 's-wp4' }), 1);
      assert.equal(brain.markKnowledgeUsed(used, { sessionId: 's-wp4' }), 0, 'only unused rows are marked');
      const after = brain.getDb().prepare('SELECT knowledge_id FROM knowledge_recall WHERE used = 1').all();
      assert.deepEqual(after.map((r) => r.knowledge_id), [target.id]);
    });

    it('prepare-run records the injected ids as chat recalls; finalize-run marks the ones the reply used', async () => {
      const { prepareChatRunPhase } = require('../chat/phases/prepare-run');
      const { finalizeChatRunPhase } = require('../chat/phases/finalize-run');
      const relevant = [];
      for (let i = 0; i < 3; i++) relevant.push(seed(i).id);
      const writes = [];
      const STOP = new Error('prepare-run reached the provider setup');
      const runState = {};
      const prepareCtx = {
        message: 'How does the Quillfeather service deploy?', routingMessage: 'How does the Quillfeather service deploy?', effectiveCwd: null,
        opts: {}, intent: 'direct_action', channel: 'ctm', sessionId: 's-ac4f', queryTopics: [], runState, timings: {}, chat: { _lastExpiry: Date.now() },
        _resolveChatPromptCapabilities: async () => ({ resolution: {}, context: '', workflowMatch: null }),
        _missingRequestedSkills: () => [], _formatMissingSkillReply: () => '', _requestedSkillProgressEvents: () => [],
        readApi: async (name, args) => {
          assert.equal(name, 'chatContextEnvelope');
          return buildSystemPromptEnvelope(args.message, args.channel, args.options);
        },
        readBrain: async () => [], rowToChatMessage: (r) => r, normalizeContextMessagesForChat: () => [],
        buildArtifactContext: () => null, buildConversationRuntime: () => ({ frame: null, validators: [] }),
        buildConversationFramePrompt: () => '', recordSessionFrame() {},
        shouldUseLocationForMessage: () => false, isCurrentLocationQuestion: () => false, isWeatherQuestion: () => false, isCodeReviewRequest: () => false,
        providerAvailability: { getConfiguredProviders: () => [], isAnyProviderAvailable: () => true },
        writeBrain: async (name, args) => { writes.push([name, args]); },
        errorSink: { report(error) { throw error; } },
        buildResponseLanguagePolicy: () => '',
        getDefaultProviderType() { throw STOP; }, // everything before the provider setup has run
      };
      await assert.rejects(() => prepareChatRunPhase(prepareCtx), (err) => err === STOP);
      const recall = writes.find(([name]) => name === 'recordKnowledgeRecall');
      assert.ok(recall, 'recordKnowledgeRecall was written through the owner');
      const injectedIds = runState.injectedKnowledge.map((k) => k.id);
      for (const id of relevant) assert.ok(injectedIds.includes(id));
      assert.deepEqual(recall[1], [injectedIds, { surface: 'chat', sessionId: 's-ac4f' }]);

      const finalizeWrites = [];
      const finalizeCtx = {
        sessionId: 's-ac4f', channel: 'ctm', text: 'As noted, it ships through the cloudrail pipeline weekly, revision 1.', message: 'q', messages: [],
        runState: { injectedKnowledge: runState.injectedKnowledge, lastTurn: 0, usedModel: 'm', usedProvider: 'p' }, opts: {}, timings: { persistMs: 0 },
        chatStartTime: Date.now(), totalInputTokens: 0, totalOutputTokens: 0, allToolCalls: [], requestedSkillEvents: [], modelSelection: {}, selfCritiqueOutcome: 'skipped',
        estimateMessagesTokens: () => 0, recordSessionMessage() {}, calculateCost: () => 0, runShadow: async () => {},
        errorSink: { report(error) { throw error; } }, sessionRecorder: { flush: async () => {} },
        usageUtil: { usageSnapshot: () => ({}), resolveContextCapacity: () => ({}) },
        writeBrain: async (name, args) => { finalizeWrites.push([name, args]); return name === 'insertChatMessage' ? { id: 'm1' } : undefined; },
      };
      await finalizeChatRunPhase(finalizeCtx);
      const used = finalizeWrites.find(([name]) => name === 'markKnowledgeUsed');
      assert.ok(used, 'markKnowledgeUsed was written through the owner');
      assert.deepEqual(used[1], [[relevant[1]], { sessionId: 's-ac4f' }]);
    });

    it('usedKnowledgeIds ignores objects shorter than 12 characters', () => {
      assert.deepEqual(usedKnowledgeIds('uses tabs always', [{ id: 'a', object: 'tabs' }, { id: 'b', object: 'short thing' }]), []);
    });
  });
});
