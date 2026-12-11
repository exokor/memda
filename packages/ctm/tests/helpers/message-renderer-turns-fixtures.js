'use strict';

// Fixtures extracted from tests/message-renderer-turns.test.js so the test file
// stays under the file-size cap. Moved verbatim.
//
// The test file requires this module AFTER it deletes and re-requires
// public/js/message-renderer.js and loads core/session-update-runs.js, so the
// `MR` bound here is the very same module instance the test file uses.

const { makeElement, parseHtmlFragment } = require('./mr-dom-shim');
const MR = require('../../public/js/message-renderer.js');

const SID = 'sess-t4';

function rec(overrides) {
  return Object.assign({
    role: 'assistant', text: '', timestamp: '2026-09-19T00:00:00.000Z',
  }, overrides);
}

function buildFixture() {
  return [
    // setup: two context notes before the first human prompt
    rec({ kind: 'context_note', provenance: 'harness_context', role: 'user', text: 'boot notice', turnId: 'setup' }),
    rec({ kind: 'assistant_progress_summary', role: 'assistant', text: 'setup summary', turnId: 'setup' }),

    // turn 1: human prompt, one of each context provenance, reasoning
    // (shown + hidden), and two responses.
    rec({ kind: 'user_prompt', provenance: 'human', role: 'user', text: 'Please fix the bug', turnId: 't1', stableKey: 't1' }),
    rec({ kind: 'context_note', provenance: 'peer', role: 'user', text: '<agent-message from="Bob">status</agent-message>', turnId: 't1', metadata: { provenanceFrom: 'Bob' } }),
    rec({ kind: 'context_note', provenance: 'task_notification', role: 'user', text: '<summary>Subtask A done</summary>', turnId: 't1' }),
    rec({ kind: 'context_note', provenance: 'local_command', role: 'user', text: '<command-name>/test</command-name>', turnId: 't1' }),
    rec({ kind: 'context_note', provenance: 'skill_load', role: 'user', text: 'Base directory for this skill: my-skill/SKILL.md', turnId: 't1' }),
    rec({ kind: 'context_note', provenance: 'compaction', role: 'user', text: 'compacted', turnId: 't1' }),
    rec({ kind: 'context_note', provenance: 'interrupted', role: 'user', text: 'interrupted', turnId: 't1' }),
    rec({ kind: 'context_note', provenance: 'subagent', role: 'user', text: 'subagent prompt body', turnId: 't1' }),
    rec({ kind: 'assistant_reasoning', role: 'assistant', text: 'planning the fix', turnId: 't1' }),
    rec({ kind: 'reasoning_hidden', role: 'assistant', text: '', turnId: 't1' }),
    rec({ kind: 'assistant_progress', role: 'assistant', text: 'Working on it', turnId: 't1' }),
    rec({ kind: 'assistant_final', role: 'assistant', text: 'Fixed the bug in module X.', turnId: 't1' }),

    // turn 2: human prompt, running (latest + live), no response yet
    rec({ kind: 'user_prompt', provenance: 'human', role: 'user', text: 'Now add a test', turnId: 't2', stableKey: 't2' }),

    // turn 3: human prompt, not latest, no response — no_record
    // (kept BEFORE turn 2 chronologically to exercise the no_record path
    // independent of latest-ness; turnId ordering is by first-touch, not text)
  ];
}

function makeCtx(overrides) {
  return Object.assign({ runtimeLive: true, latestTurnId: 't2', importState: 'in_sync', sessionId: SID }, overrides);
}

function domTurnKeysAndBadges(turns) {
  const container = makeElement('div');
  return turns.map((turn) => {
    const el = MR.createConversationTurn(turn, { expanded: false });
    container.appendChild(el);
    const body = el.querySelector('.prompt-turn-response');
    return {
      key: el.dataset.turnKey,
      metaText: el.querySelector('.prompt-turn-meta').textContent,
      bodyChildCount: body ? body.children.length : 0,
    };
  });
}

function stringTurnKeysAndBadges(turns) {
  return turns.map((turn) => {
    const html = MR.renderReviewTurn(turn);
    const keyMatch = /data-turn-key="([^"]*)"/.exec(html);
    const metaMatch = /<div class="prompt-turn-meta">([\s\S]*?)<\/div>/.exec(html);
    const metaHtml = metaMatch ? metaMatch[1] : '';
    // Strip tags to compare visible text, same as el.textContent above.
    const metaText = metaHtml.replace(/<[^>]+>/g, '')
      .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&amp;/g, '&');
    // The prompt-turn-response body is the LAST top-level div inside <section>
    // — parse it with the same fake-DOM HTML->node tokenizer the harness uses
    // for MR._cardElFromHtml, so the string path's child count is measured
    // the same way the DOM path's is (real parsed elements, not a div-tag
    // depth-counting heuristic).
    const bodyMatch = /<div class="prompt-turn-response">([\s\S]*)<\/div>\s*<\/section>\s*$/.exec(html);
    const bodyFragment = parseHtmlFragment(bodyMatch ? bodyMatch[1] : '');
    return { key: keyMatch ? keyMatch[1] : '', metaText, bodyChildCount: bodyFragment.length };
  });
}

// FIX round 1 gap 7: the OLD version of this test only asserted the two
// paths agree with EACH OTHER — a bug shared by both renderers (e.g. both
// silently building an empty body) would pass invisibly. Every expectation
// below is a LITERAL value computed by hand from buildFixture() (verified
// against MR.buildTurns/MR.renderReviewTurn output before being hardcoded
// here — never re-derived through the code under test), and is asserted
// against BOTH the DOM path and the string path independently, including
// the body's actual rendered CHILD COUNT (context + reasoning +
// individual response cards; a turn with none gets exactly the one
// "No agent response recorded yet." placeholder).
const T4_EXPECTED = [
  { key: 'setup:' + SID, metaText: '1 detail', context: 1, reasoning: 0, responses: 1, bodyChildCount: 2 },
  { key: 'turn:t1', metaText: '7 detailsThinking 1 (1 hidden)', context: 7, reasoning: 2, responses: 2, bodyChildCount: 11 },
  { key: 'turn:t2', metaText: 'Running', context: 0, reasoning: 0, responses: 0, bodyChildCount: 1 },
];

module.exports = {
  SID,
  rec,
  buildFixture,
  makeCtx,
  domTurnKeysAndBadges,
  stringTurnKeysAndBadges,
  T4_EXPECTED,
};
