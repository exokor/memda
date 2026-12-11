'use strict';

// The MEMDA half of the rule: "without the owner's choice the EM never passes the flag".
//
// CTM can only refuse the wrong call; it cannot know whether the OWNER chose (starting the
// session here the owner's decision, not the EM's). So the rule has to live in the two texts an EM
// actually reads — the served `memda_program_adopt` description and the /sa skill — and this file pins
// both, plus the one mechanical property that keeps a later refactor honest: the tool forwards the flag
// EXACTLY as the caller wrote it (a boolean true, or nothing at all) and never invents it.
//
// Hermetic: no port, no CTM, no temp HOME — a fake client records the call. Ports 3456/3457 are never
// touched.

const { describe, test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const { MCP_TOOLS } = require('../mcp-contract');
const PROGRAM_TOOLS = require('../lib/program-tools');

const MEMDA_ROOT = path.join(__dirname, '..');
const TEMPLATE_ROOT = path.join(MEMDA_ROOT, 'skills', '_templates', 'super-agent');
const AGENTS = ['claude', 'codex'];

const adoptTool = MCP_TOOLS.find((tool) => tool.name === 'memda_program_adopt');

/** A ctm-context-client double: records the payload and answers a fixed body. */
function fakeClient() {
  const calls = [];
  return {
    calls,
    programAdopt(payload) {
      calls.push(payload);
      return Promise.resolve({ ok: true });
    },
  };
}

describe('the served memda_program_adopt text states the owner-choice rule', () => {
  test('the tool is served, declares `continue_locally` as a boolean, and is not required', () => {
    assert.ok(adoptTool, 'memda_program_adopt must be served');
    const property = adoptTool.inputSchema.properties.continue_locally;
    assert.ok(property, 'the schema must name the flag, or the EM has no way to express the owner\'s choice');
    assert.equal(property.type, 'boolean');
    assert.equal(adoptTool.inputSchema.required.includes('continue_locally'), false,
      'the flag is never required — an ordinary adopt must not have to think about it');
  });

  test('the tool description carries the refusal that offers the choice', () => {
    const { description } = adoptTool;
    assert.match(description, /machine_unreachable/, 'the EM must be told which refusal carries the offer');
    assert.match(description, /continue_locally_available/, 'the EM must be told the field to read');
    assert.match(description, /\{ok, reason\}/, 'the offer says what it is (the CTM 503 body spreads it flat)');
  });

  test('the tool description says the flag is the OWNER\'s choice, never the EM\'s', () => {
    const { description } = adoptTool;
    assert.match(description, /ONLY then — and only after the OWNER has chosen to start it here/,
      'the flag follows the owner\'s decision, in those terms');
    assert.match(description, /if ok is true/, 'the EM reads the offer before it decides anything');
    assert.match(description, /the owner may start the same session on this machine instead of waiting/,
      'the EM never passes the flag on the strength of an unreachable machine alone');
  });

  test('the flag property states what it does, and that it is not a move', () => {
    const property = adoptTool.inputSchema.properties.continue_locally;
    assert.match(property.description, /ONLY on the OWNER\\?['’]s explicit choice/i,
      'the property itself repeats the rule an agent reads after selecting the name');
    assert.match(property.description, /never infer it from an unreachable machine alone/);
    assert.match(property.description, /continued_from_session_id = source/, 'the fork link is named');
    assert.match(property.description, /NOT moved, killed or joined/, 'fork, never move');
    assert.match(property.description, /continue_source_empty/, '409 continue_source_empty is named');
    assert.match(property.description, /continue_cwd_unavailable/, '409 continue_cwd_unavailable is named');
  });
});

describe('the /sa skill text carries the same rule', () => {
  for (const agent of AGENTS) {
    test(`${agent}: the adopt section tells the EM to offer it, and to wait for the owner`, () => {
      const text = fs.readFileSync(path.join(TEMPLATE_ROOT, 'templates', agent, 'SKILL.md'), 'utf8');
      assert.match(text, /machine_unreachable/, `${agent}: the skill names the refusal`);
      assert.match(text, /continue_locally_available/, `${agent}: the skill names the offer field`);
      assert.match(text, /continue_locally:true/, `${agent}: the skill shows the exact argument`);
      assert.match(text, /\*\*only if the owner says so\*\*/, `${agent}: the owner's word is the gate`);
      assert.match(text, /Never\s+pass that flag on your own judgement/, `${agent}: the EM is forbidden to infer it`);
      assert.match(text, /never pass it unless the refusal reported `ok` is true/, `${agent}: a false/absent offer is not a choice`);
      assert.match(text, /the source stays where it\s+is/, `${agent}: fork, never move, in the skill's own words`);
    });
  }
});

describe('the tool forwards the caller\'s own choice and invents none', () => {
  test('an ordinary adopt sends no flag (the pre-flag payload, byte for byte)', async () => {
    const client = fakeClient();
    await PROGRAM_TOOLS.executeProgramAdopt(client, {
      program_id: 'prg_1', ctm_session_id: 'sess-x', lane_slug: 'lane-x', lane_class: 'implementation',
    }, { parentAgentSessionId: 'sess-em' });
    assert.equal(client.calls.length, 1);
    assert.deepEqual(Object.keys(client.calls[0]).sort(), [
      'callerSessionId', 'continueLocally', 'ctmSessionId', 'laneClass', 'laneSlug', 'programId', 'scopeMd', 'timeoutMs',
    ]);
    assert.equal(client.calls[0].continueLocally, undefined);
  });

  test('continue_locally:true is passed through; anything else is not the owner\'s choice', async () => {
    const client = fakeClient();
    const base = { program_id: 'prg_1', ctm_session_id: 'sess-x', lane_slug: 'lane-x', lane_class: 'implementation' };
    await PROGRAM_TOOLS.executeProgramAdopt(client, { ...base, continue_locally: true }, { parentAgentSessionId: 'sess-em' });
    await PROGRAM_TOOLS.executeProgramAdopt(client, { ...base, continue_locally: false }, { parentAgentSessionId: 'sess-em' });
    await PROGRAM_TOOLS.executeProgramAdopt(client, { ...base, continue_locally: 'true' }, { parentAgentSessionId: 'sess-em' });
    assert.equal(client.calls[0].continueLocally, true);
    assert.equal(client.calls[1].continueLocally, undefined, 'false is not a choice to continue');
    assert.equal(client.calls[2].continueLocally, undefined, 'a stringified "true" is not the owner\'s choice either');
  });
});
