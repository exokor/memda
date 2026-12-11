'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const lineage = require('../lib/runtime-lineage');

test('runtime lineage models one CTM session to many agent sessions', () => {
  const projection = lineage.buildLineageProjection({
    ctmSessionId: 'ctm-one-many',
    agentSessions: [
      {
        ctm_session_id: 'ctm-one-many',
        agent_session_id: 'agent-parent',
        provider: 'codex',
        jsonl_path: '/Users/example-me/.codex/sessions/rollout-2026-agent-parent.jsonl',
      },
      {
        ctm_session_id: 'ctm-one-many',
        agent_session_id: 'agent-child',
        provider: 'codex',
        parent_agent_session_id: 'agent-parent',
        thread_source: 'resume',
        jsonl_path: '/Users/example-me/.codex/sessions/rollout-2026-agent-child.jsonl',
      },
    ],
  });

  assert.equal(projection.mapping.ctm_to_agent_cardinality, 'one_to_many');
  assert.equal(projection.mapping.agent_session_count, 2);
  assert.equal(projection.parent_child_edges.length, 1);
  assert.equal(projection.issues.length, 0);
});

test('runtime lineage flags JSONL files that do not contain their agent session id', () => {
  const projection = lineage.buildLineageProjection({
    ctmSessionId: 'ctm-bad-jsonl',
    agentSessions: [
      {
        ctm_session_id: 'ctm-bad-jsonl',
        agent_session_id: 'agent-expected',
        provider: 'claude',
        jsonl_path: '/Users/example-me/.claude/projects/session-other.jsonl',
      },
    ],
  });

  assert.equal(projection.mapping.jsonl_filename_invariant_ok, false);
  assert.equal(projection.issues[0].type, 'jsonl_filename_agent_id_mismatch');
});

test('runtime lineage records parent-child event payloads without branch heuristics', () => {
  const calls = [];
  const fakeDb = {
    upsertAgentSessionIdentity(agentSessionId, payload) {
      calls.push({ kind: 'upsert', agentSessionId, payload });
      return { agent_session_id: agentSessionId, ...payload };
    },
    appendRuntimeEvent(event) {
      calls.push({ kind: 'event', event });
      return event;
    },
  };

  const result = lineage.recordRuntimeLineage(fakeDb, {
    ctmSessionId: 'ctm-lineage',
    agentSessionId: 'agent-child',
    parentAgentSessionId: 'agent-parent',
    threadSource: 'subagent',
    provider: 'codex',
    branch: 'same-branch-as-parent',
    jsonlPath: '/tmp/rollout-agent-child.jsonl',
    createdAtMs: 123,
  });

  assert.equal(result.record.parentAgentSessionId, 'agent-parent');
  assert.equal(result.record.threadSource, 'subagent');
  assert.equal(calls.find((call) => call.kind === 'upsert').payload.parent_agent_session_id, 'agent-parent');
  assert.equal(calls.find((call) => call.kind === 'event').event.type, 'thread_lineage');
});

test('runtime lineage dev validation can record events without mutating agent mappings', () => {
  const calls = [];
  const fakeDb = {
    upsertAgentSessionIdentity(agentSessionId, payload) {
      calls.push({ kind: 'upsert', agentSessionId, payload });
      return { agent_session_id: agentSessionId, ...payload };
    },
    appendRuntimeEvent(event) {
      calls.push({ kind: 'event', event });
      return event;
    },
  };

  const result = lineage.recordRuntimeLineage(fakeDb, {
    ctmSessionId: 'ctm-dev-lineage',
    agentSessionId: 'agent-dev-lineage',
    jsonlPath: '/tmp/rollout-agent-dev-lineage.jsonl',
    persistAgentSession: false,
    createdAtMs: 456,
  });

  assert.equal(result.event.type, 'thread_lineage');
  assert.equal(calls.some((call) => call.kind === 'upsert'), false);
  assert.equal(calls.some((call) => call.kind === 'event'), true);
});
