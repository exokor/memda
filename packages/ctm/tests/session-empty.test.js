'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert');

const {
  agentSessionHasConversationSignal,
  applyRecentSessionEmptyState,
  recentSessionHasConversationSignal,
} = require('../lib/session-empty');

describe('session empty classification', () => {
  it('clears a stale empty flag when the DB has user-message counts', () => {
    const session = {
      sessionId: 'agent-1',
      isEmpty: true,
      userMsgCount: 0,
      firstMessage: '',
    };

    applyRecentSessionEmptyState(session, { user_msg_count: 7 });

    assert.strictEqual(session.isEmpty, false);
    assert.strictEqual(session.userMsgCount, 7);
  });

  it('uses linked agent-session conversation cache as non-empty evidence', () => {
    const session = {
      sessionId: 'ctm-1',
      isEmpty: true,
      userMsgCount: 0,
      agentSessions: [{ agentSessionId: 'agent-1', userMsgCount: 0 }],
    };
    const dbRow = {
      agent_sessions: [
        { agent_session_id: 'agent-1', user_msg_count: 0, last_user_content: 'continue the task' },
      ],
    };

    applyRecentSessionEmptyState(session, dbRow);

    assert.strictEqual(session.isEmpty, false);
  });

  it('treats first_assistant_text as a visible conversation signal', () => {
    // This case is about first_assistant_text, not a title — the test name was
    // misleading ("title fallback fields") and never asserted a title at all.
    assert.strictEqual(
      recentSessionHasConversationSignal(
        { sessionId: 'ctm-2', isEmpty: true },
        { first_assistant_text: 'Finished the run.' }
      ),
      true
    );
  });

  // A session NAME is not conversation content. A session row on one machine has a
  // user-renamed title, an empty transcript and 0 prompts, yet still listed
  // in Recent Sessions. Title / rename_name / displayTitle are no longer emptiness evidence.
  it('a session name alone (title, rename_name) is not conversation content', () => {
    assert.strictEqual(
      recentSessionHasConversationSignal(
        { title: 'deepseek' },
        { title: 'deepseek', rename_name: 'x', user_msg_count: 0 }
      ),
      false
    );
    assert.strictEqual(agentSessionHasConversationSignal({ title: 'x', rename_name: 'y' }), false);
  });

  it('real conversation signals still count (counts, messages, aiTitle, transcript bytes)', () => {
    const present = [
      [{}, { user_msg_count: 1 }],
      [{}, { first_message: 'hi' }],
      [{ aiTitle: 't' }, {}],
      [{}, { file_size: 4096 }],
      [{ agentSessions: [{ file_size: 3000 }] }, {}],
    ];
    for (const [session, dbRow] of present) {
      assert.strictEqual(
        recentSessionHasConversationSignal(session, dbRow),
        true,
        `expected non-empty for ${JSON.stringify({ session, dbRow })}`
      );
    }
    // The transcript-bytes threshold is strictly greater than 2048.
    assert.strictEqual(recentSessionHasConversationSignal({}, { file_size: 2048 }), false);
    assert.strictEqual(agentSessionHasConversationSignal({ file_size: 2048 }), false);
    assert.strictEqual(agentSessionHasConversationSignal({ file_size: 3000 }), true);
  });

  it('keeps a session empty when no file or DB signal exists', () => {
    const session = {
      sessionId: 'empty-1',
      isEmpty: true,
      userMsgCount: 0,
      firstMessage: '',
      displayTitle: '',
    };

    applyRecentSessionEmptyState(session, {});

    assert.strictEqual(session.isEmpty, true);
    assert.strictEqual(session.userMsgCount, 0);
  });
});
