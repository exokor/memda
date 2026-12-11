'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const skillAutocomplete = require('../lib/skill-autocomplete');
const managerSkills = require('../lib/smart-routing-manager-skills');

test('resolves bundled query through ctm-manager capability metadata', () => {
  skillAutocomplete.reloadSkills();
  const invocation = managerSkills.resolveManagerSkillInvocation('/query codex available');

  assert.ok(invocation);
  assert.equal(invocation.name, 'query');
  assert.equal(invocation.prefix, '/');
  assert.equal(invocation.args, 'codex available');
  assert.equal(invocation.skill.execution, 'ctm-manager');
  assert.ok(managerSkills.hasCapability(invocation, 'smart-routing.query'));
});

test('does not resolve non-manager skills or unsupported capabilities', () => {
  const entries = [
    {
      name: 'query',
      invocation: '/',
      execution: 'shell',
      agents: ['memda'],
      capabilities: ['smart-routing.query'],
      source: 'workspace',
    },
    {
      name: 'query',
      invocation: '/',
      execution: 'ctm-manager',
      agents: ['memda'],
      capabilities: ['sessions.read'],
      source: 'workspace',
    },
  ];

  assert.equal(managerSkills.resolveManagerSkillInvocation('/query', { entries }), null);
});

test('parses query filters for agent and availability', () => {
  assert.deepEqual(managerSkills.parseSmartRoutingQueryArgs('codex available'), {
    agentType: 'codex',
    availableOnly: true,
    unknown: [],
  });
  assert.deepEqual(managerSkills.parseSmartRoutingQueryArgs('--ready memda mystery'), {
    agentType: 'memda',
    availableOnly: true,
    unknown: ['mystery'],
  });
});

test('renders query output as a compact markdown session table', () => {
  const reply = managerSkills.smartRoutingSessionListMarkdown([
    {
      id: 's1',
      agentType: 'codex',
      title: 'routing',
      cwd: '/tmp/routing',
      summary: 'Implementing smart routing manager skills.',
      dispatchable: true,
      status: 'idle',
      link: '/#session=s1',
    },
    {
      id: 's2',
      agentType: 'claude',
      title: 'busy',
      summary: '',
      dispatchable: false,
      unavailableReason: 'Session is asleep.',
      link: '/#session=s2',
    },
  ], { mode: 'manager' }, { agentType: 'codex', availableOnly: true });

  assert.match(reply, /^Smart routing sessions: 1\/1 available \(codex only, available only\)\./);
  assert.match(reply, /\| Status \| Agent \| Session \| Summary \| Link \|/);
  assert.match(reply, /\| idle \| codex \| routing \(/);
  assert.match(reply, /\[open\]\(\/#session=s1\)/);
  assert.doesNotMatch(reply, /Session is asleep/);
});
