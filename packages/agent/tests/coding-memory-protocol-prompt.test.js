const { describe, it } = require('node:test');
const assert = require('node:assert/strict');

const {
  buildAgentSystemPrompt,
  loadMemoryProtocolBlock,
} = require('../coding-prompts');

describe('coding prompt memory protocol', () => {
  it('loads the Memda coding memory protocol text', () => {
    const block = loadMemoryProtocolBlock();
    assert.match(block, /memda_memory_status/);
    assert.match(block, /memda_context_hint/);
    assert.match(block, /memda_lookup_context/);
    assert.match(block, /memda_user_profile/);
    assert.match(block, /memda_search_sessions/);
    assert.match(block, /private, remembered, or work-context question/);
    assert.match(block, /prior agent sessions/);
    assert.match(block, /writing style\/tone\/personality/);
    assert.match(block, /entity_search/);
    assert.match(block, /public web only for public\/current facts/);
    assert.match(block, /memda_diary_write/);
    assert.match(block, /memda_postflight_check/);
  });

  it('includes session recall and diary rules when memory tools are available', () => {
    const prompt = buildAgentSystemPrompt({
      resolvedCwd: '/repo',
      runtimeContext: { memoryToolsAvailable: true },
    });
    assert.match(prompt, /# Session Memory/);
    assert.match(prompt, /Before answering or changing code based on "last time"/);
    assert.match(prompt, /do you know/);
    assert.match(prompt, /avoid dumping emails, meeting links/);
    assert.match(prompt, /memda_get_session/);
    assert.match(prompt, /harness journals every terminal run automatically/i);
    assert.match(prompt, /only for non-obvious decisions/i);
  });

  it('degrades without telling the agent to call unavailable memory tools', () => {
    const envelope = buildAgentSystemPrompt({
      resolvedCwd: '/repo',
      runtimeContext: { memoryToolsAvailable: false },
      returnEnvelope: true,
    });
    const rendered = envelope.sections.map((section) => section.content).join('\n\n');
    assert.equal(envelope.metadata.memoryToolsAvailable, false);
    assert.match(rendered, /session memory tools are unavailable/i);
    assert.doesNotMatch(rendered, /memda_memory_status/);
    assert.doesNotMatch(rendered, /memda_diary_write/);
  });
});
