'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const { projectCanonicalTurnEvent } = require('../lib/memda-turn-ledger-transcript');

function harness() {
  const calls = [];
  const session = {
    id: 'session-1', chatSessionId: 'chat-1', jsonlPath: '/tmp/session.jsonl', cwd: '/repo',
    _memdaLastTranscriptUuid: 'user-1',
  };
  const memdaTranscript = {
    appendAssistantMessage(_path, input) {
      calls.push(['assistant', input]);
      return { uuid: input.uuid, timestamp: input.timestamp };
    },
  };
  return {
    calls,
    session,
    args: {
      session,
      runtimeTurnId: 'turn-1',
      memdaTranscript,
      recordTranscriptAppend: (_session, row) => calls.push(['record', row]),
      appendPart: (_session, partType, data) => {
        calls.push(['part', partType, data]);
        return { uuid: `part-${partType}` };
      },
      appendTerminal: (_session, turnId, data) => {
        calls.push(['terminal', turnId, data]);
        return { written: true, part: data };
      },
    },
  };
}

test('assistant canonical event writes one model-authored transcript row', () => {
  const h = harness();
  const result = projectCanonicalTurnEvent({
    ...h.args,
    frame: {
      event: {
        type: 'message.assistant.completed',
        occurredAt: '2026-08-30T00:00:00.000Z',
        payload: { messageId: 'answer-1', author: 'model', text: 'Done.', model: 'm1', provider: 'p1' },
      },
    },
  });
  assert.equal(result.assistantAppend.uuid, 'answer-1');
  assert.equal(result.noAnswer, false);
  assert.equal(h.calls.filter(([type]) => type === 'assistant').length, 1);
  assert.equal(h.calls.find(([type]) => type === 'assistant')[1].parentUuid, 'user-1');
});

test('system notice is persisted as a part and never as an assistant answer', () => {
  const h = harness();
  const result = projectCanonicalTurnEvent({
    ...h.args,
    frame: {
      event: {
        type: 'system.notice',
        payload: { messageId: 'notice-1', author: 'harness', text: 'No final model answer.' },
      },
    },
  });
  assert.equal(result.noAnswer, true);
  assert.equal(result.assistantAppend, null);
  assert.equal(h.calls.filter(([type]) => type === 'assistant').length, 0);
  assert.equal(h.calls.find(([type]) => type === 'part')[1], 'runtime_event');
});

test('canonical completed terminal is mirrored exactly once with answer truth', () => {
  const h = harness();
  const result = projectCanonicalTurnEvent({
    ...h.args,
    frame: {
      event: {
        type: 'turn.completed',
        payload: { status: 'completed', outcome: 'verified', answerMessageId: 'answer-1', hasAnswer: true },
      },
    },
  });
  assert.equal(result.terminalWritten, true);
  assert.equal(result.noAnswer, false);
  const terminal = h.calls.find(([type]) => type === 'terminal');
  assert.equal(terminal[1], 'turn-1');
  assert.equal(terminal[2].answerMessageId, 'answer-1');
});

test('canonical failed terminal suppresses legacy assistant projection', () => {
  const h = harness();
  const result = projectCanonicalTurnEvent({
    ...h.args,
    frame: {
      event: {
        type: 'turn.failed',
        payload: { status: 'failed', reason: 'agent_finished_without_answer', hasAnswer: false },
      },
    },
  });
  assert.equal(result.terminalWritten, true);
  assert.equal(result.noAnswer, true);
});

test('canonical failed terminal preserves delivered-answer truth', () => {
  const h = harness();
  const result = projectCanonicalTurnEvent({
    ...h.args,
    frame: {
      event: {
        type: 'turn.failed',
        payload: {
          status: 'failed', reason: 'provider_network', hasAnswer: true,
          finalAnswerAuthor: 'model', answerMessageId: 'answer-1',
        },
      },
    },
  });
  assert.equal(result.terminalWritten, true);
  assert.equal(result.noAnswer, false);
  assert.equal(h.calls.find(([type]) => type === 'terminal')[2].hasAnswer, true);
});

test('canonical blocked terminal preserves remaining work and answer truth', () => {
  const h = harness();
  const result = projectCanonicalTurnEvent({
    ...h.args,
    frame: { event: {
      type: 'turn.blocked', turnId: 'turn-1', eventId: 'event-blocked', seq: 8,
      payload: {
        status: 'blocked', reason: 'agent_run_blocked', hasAnswer: true,
        finalAnswerAuthor: 'model', answerMessageId: 'answer-1',
        finalizationResult: { schemaVersion: 2, verdict: 'blocked', remainingWork: ['grant access'] },
      },
    } },
  });
  assert.equal(result.terminalWritten, true);
  assert.equal(result.noAnswer, false);
  const terminal = h.calls.find(([type]) => type === 'terminal')[2];
  assert.equal(terminal.status, 'blocked');
  assert.deepEqual(terminal.finalizationResult.remainingWork, ['grant access']);
});

test('canonical canceled terminal remains canceled on replay', () => {
  const h = harness();
  projectCanonicalTurnEvent({
    ...h.args,
    frame: { event: { type: 'turn.canceled', payload: { status: 'canceled', reason: 'user_stop', hasAnswer: false } } },
  });
  assert.equal(h.calls.find(([type]) => type === 'terminal')[2].status, 'canceled');
});

test('canonical failed terminal surfaces failureDetail as message', () => {
  const run = (payload) => {
    const h = harness();
    projectCanonicalTurnEvent({ ...h.args, frame: { event: { type: 'turn.failed', payload } } });
    return h.calls.find(([type]) => type === 'terminal')[2];
  };
  const detail = 'relevant untracked path must be a regular file: ./scratch/';
  const a = run({ status: 'failed', reason: 'WORKSPACE_REVISION_ERROR', failureDetail: detail, hasAnswer: false });
  assert.equal(a.message, detail);
  assert.equal(a.failureDetail, detail);
  assert.equal(run({ status: 'failed', reason: 'r', message: 'x', failureDetail: detail }).message, 'x');
  const long = run({ status: 'failed', reason: 'r', failureDetail: 'y'.repeat(500) });
  assert.equal(long.message.length, 200);
  assert.equal(long.failureDetail.length, 500);
});
