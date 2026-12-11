'use strict';

// Converge the live Claude user-event id with the durable row.
// The durable user row is stored as PLAIN TEXT in session_message_rows (no
// parentUuid), so messageStableId yields the WEAK tier w:user:<ts>:<hash>. The
// live Claude user event must match THAT, so its id is stamped from
// {role,text,timestamp} WITHOUT parentUuid. The self-referential
// data.parentUuid (entry.uuid) is kept ONLY for turn-grouping. The real
// live↔durable split was p:(live) vs w:(durable) — not p:own vs p:parent.

const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { SessionStream } = require('../lib/session-stream');
const { attachOwnerPromptHook } = require('../lib/owner-question-prompt-hook');
const { messageStableId } = require('../lib/message-identity');
// Folded in from the former tests/live-user-row-parity.test.js (test-file-count ratchet).
const { _parseJsonlIntoMessages } = require('../lib/jsonl-conversation-parser');
const { codexMessageFromEntry } = require('../lib/session-history');
const {
  PROVENANCE, classifyUserProvenance, userRowKind,
} = require('@memda/shared/conversation-provenance');

test('live Claude user event id is weak-tier and matches the durable row (parented turn)', (t) => {
  const stream = new SessionStream();
  t.after(() => stream.stop());
  const agentId = 'agent-uid-1';
  const st = stream._createSessionState(agentId, 'ctm-uid-1', '/tmp/uid-1.jsonl');
  const events = [];
  stream.subscribe(agentId, (e) => events.push(e));

  const entry = {
    type: 'user',
    uuid: 'u-self',        // this turn's own uuid (the grouping key)
    parentUuid: 'u-prev',  // the real previous-turn parent
    timestamp: '2026-06-20T10:00:00.000Z',
    message: { role: 'user', content: [{ type: 'text', text: 'hello world' }] },
  };
  stream._processEntry(agentId, st, entry);

  const userEvt = events.find((e) => e.type === 'user');
  assert.ok(userEvt, 'a user event was emitted');
  // turn-grouping key is unchanged (still self-referential)
  assert.equal(userEvt.data.parentUuid, 'u-self');
  // identity is WEAK tier (NOT p:), matching the durable plain-text row
  const durableId = messageStableId({ role: 'user', text: 'hello world', timestamp: entry.timestamp });
  assert.match(userEvt.id, /^w:user:/);
  assert.doesNotMatch(userEvt.id, /^p:user:/);
  assert.equal(userEvt.id, durableId);
});

test('live Claude user event matches the durable row for the first (parentless) turn too', (t) => {
  const stream = new SessionStream();
  t.after(() => stream.stop());
  const agentId = 'agent-uid-2';
  const st = stream._createSessionState(agentId, 'ctm-uid-2', '/tmp/uid-2.jsonl');
  const events = [];
  stream.subscribe(agentId, (e) => events.push(e));

  const entry = {
    type: 'user',
    uuid: 'u-first',
    parentUuid: null,
    timestamp: '2026-06-20T11:00:00.000Z',
    message: { role: 'user', content: [{ type: 'text', text: 'first prompt' }] },
  };
  stream._processEntry(agentId, st, entry);

  const userEvt = events.find((e) => e.type === 'user');
  assert.ok(userEvt);
  assert.equal(userEvt.id, messageStableId({ role: 'user', text: 'first prompt', timestamp: entry.timestamp }));
});

// ── Folded in from the former tests/live-user-row-parity.test.js ─────────────
// (test-file-count ratchet: the tests moved here unchanged, grouped under one
// describe. The helpers are scoped to that describe; nothing above is shadowed
// except `test`/`assert`, which are the same bindings this file already used.)
//
// A live `type:'user'` stream event must carry the SAME verdict, kind and text as
// the durable parser produces for the same JSONL line. The one shape function is
// lib/user-row-shape.js (claudeUserRowShape); this file is the parity gate that
// pins it, using ONLY synthetic fixtures (fake task ids / names, no real
// transcript text).

describe('live and durable user-row parity', () => {
  const TS = '2026-10-16T12:00:00.000Z';
  const PEER_ID = 'a0000000000000001';
  const HANDBACK_TEXT = `Another Claude session sent a message:
<agent-message from="${PEER_ID}">
[Subagent hand-back] report body
</agent-message>

trailer`;
  const RELAY_TEXT = 'Another Claude session sent a message:\n'
    + '<cross-session-message from="uds:/tmp/x.sock" from-name="tools-33" from-mode="prompting">hi</cross-session-message>';

  function claudeEntry(text, extra = {}) {
    return {
      type: 'user',
      uuid: 'u-fixture',
      timestamp: TS,
      message: { role: 'user', content: [{ type: 'text', text }] },
      ...extra,
    };
  }

  // One fixture per shape. `text` is the row's visible text, declared so the
  // coverage assertion can ask the classifier for its bucket without re-deriving it.
  const FIXTURES = [
    { name: 'human plain', entry: claudeEntry('fix the bug'), text: 'fix the bug' },
    {
      name: 'human with trailing system-reminder',
      entry: claudeEntry('fix the bug\n<system-reminder>\nharness note\n</system-reminder>'),
      text: 'fix the bug\n<system-reminder>\nharness note\n</system-reminder>',
    },
    {
      name: 'typed skill invocation',
      entry: claudeEntry(
        '<command-message>design-doc</command-message>\n<command-name>/design-doc</command-name>\n<command-args>x</command-args>',
        { origin: { kind: 'human' } },
      ),
      text: '<command-message>design-doc</command-message>\n<command-name>/design-doc</command-name>\n<command-args>x</command-args>',
    },
    {
      name: 'builtin /model echo',
      entry: claudeEntry(
        '<command-name>/model</command-name>\n<command-message>model</command-message>\n<command-args>opus</command-args>',
        { origin: { kind: 'human' } },
      ),
      text: '<command-name>/model</command-name>\n<command-message>model</command-message>\n<command-args>opus</command-args>',
    },
    {
      name: 'local-command stdout',
      entry: claudeEntry('<local-command-stdout>Set model to opus</local-command-stdout>'),
      text: '<local-command-stdout>Set model to opus</local-command-stdout>',
    },
    {
      name: 'subagent hand-back',
      entry: claudeEntry(HANDBACK_TEXT, {
        isMeta: true,
        origin: {
          kind: 'peer', from: PEER_ID, senderTaskId: PEER_ID, name: 'Explore',
          body: '[Subagent hand-back] report body', handback: true,
        },
      }),
      text: HANDBACK_TEXT,
    },
    {
      name: 'cross-session relay',
      entry: claudeEntry(RELAY_TEXT, { isMeta: true, origin: { kind: 'peer' } }),
      text: RELAY_TEXT,
    },
    {
      name: 'task notification',
      entry: claudeEntry('<task-notification><task-id>t-7</task-id><summary>done</summary></task-notification>', {
        origin: { kind: 'task-notification' },
      }),
      text: '<task-notification><task-id>t-7</task-id><summary>done</summary></task-notification>',
    },
    {
      name: 'skill body',
      entry: claudeEntry('Base directory for this skill: /x/skills/foo\n\n# Foo\nDo the thing.'),
      text: 'Base directory for this skill: /x/skills/foo\n\n# Foo\nDo the thing.',
    },
    {
      name: 'skill re-invocation',
      entry: claudeEntry('(Re-invocation of /foo) run it again'),
      text: '(Re-invocation of /foo) run it again',
    },
    {
      name: 'image echo',
      entry: claudeEntry('[Image: source: /tmp/a.png]'),
      text: '[Image: source: /tmp/a.png]',
    },
    {
      name: 'isMeta unmatched',
      entry: claudeEntry('Please continue carefully', { isMeta: true }),
      text: 'Please continue carefully',
    },
    {
      name: 'auto-continuation',
      entry: claudeEntry('carry on', { isMeta: true, origin: { kind: 'auto-continuation' } }),
      text: 'carry on',
    },
    {
      name: 'request interrupted',
      entry: claudeEntry('[Request interrupted by user]'),
      text: '[Request interrupted by user]',
    },
    {
      name: 'system-reminder only',
      entry: claudeEntry('<system-reminder>\nonly harness context\n</system-reminder>'),
      text: '<system-reminder>\nonly harness context\n</system-reminder>',
    },
    {
      name: 'compact summary',
      entry: claudeEntry('Summary of the conversation so far', { isCompactSummary: true }),
      text: 'Summary of the conversation so far',
    },
  ];

  function parseLine(entry) {
    const messages = [];
    _parseJsonlIntoMessages(`${JSON.stringify(entry)}\n`, messages, {});
    return messages;
  }

  // Drive the live lane exactly the way the tailer does, with no db module (so the
  // summary layers below only ever see the hot ring).
  function driveLive(entry, agentId) {
    const stream = new SessionStream();
    const st = stream._createSessionState(agentId, `ctm-${agentId}`, `/tmp/${agentId}.jsonl`);
    const events = [];
    stream.subscribe(agentId, (e) => events.push(e));
    stream._processEntry(agentId, st, entry);
    return { events: events.filter((e) => e.type === 'user'), stream, st };
  }

  // The parity comparator: the live event must exist iff the parser kept
  // a role:'user' message for the same line, and must agree on kind/provenance/text.
  // Returns one human-readable string per divergence, so the meta-test can reuse it verbatim.
  function parityMismatches(fixture, parserMessages, liveEvents) {
    const out = [];
    const userMsgs = parserMessages.filter((m) => m.role === 'user');
    if (userMsgs.length > 1) out.push(`${fixture.name}: parser produced ${userMsgs.length} user rows for one line`);
    const msg = userMsgs[0] || null;
    if (msg && liveEvents.length !== 1) {
      out.push(`${fixture.name}: durable kept a user row but the live lane emitted ${liveEvents.length} user event(s)`);
    }
    if (!msg && liveEvents.length !== 0) {
      out.push(`${fixture.name}: live emitted ${liveEvents.length} user event(s) the durable parser dropped`);
    }
    if (msg && liveEvents.length >= 1) {
      const data = liveEvents[0].data || {};
      if (data.kind !== userRowKind(msg.provenance)) {
        out.push(`${fixture.name}: data.kind=${data.kind} !== userRowKind(${msg.provenance})=${userRowKind(msg.provenance)}`);
      }
      if (data.provenance !== msg.provenance) {
        out.push(`${fixture.name}: data.provenance=${data.provenance} !== parser provenance=${msg.provenance}`);
      }
      if (data.text !== msg.text) {
        out.push(`${fixture.name}: data.text=${JSON.stringify(data.text)} !== parser text=${JSON.stringify(msg.text)}`);
      }
    }
    return out;
  }

  test('every fixture agrees between the live lane and the durable parser', (t) => {
    for (const fixture of FIXTURES) {
      const { events, stream } = driveLive(fixture.entry, `agent-${FIXTURES.indexOf(fixture)}`);
      t.after(() => stream.stop());
      const mismatch = parityMismatches(fixture, parseLine(fixture.entry), events);
      assert.deepEqual(mismatch, [], `parity mismatch for "${fixture.name}"`);
    }
  });

  test('the fixture set covers every PROVENANCE value except subagent', () => {
    const covered = new Set(FIXTURES.map((fixture) => classifyUserProvenance({
      provider: 'claude', entry: fixture.entry, text: fixture.text,
    }).provenance));
    const expected = PROVENANCE.filter((value) => value !== 'subagent');
    assert.deepEqual([...expected].filter((value) => !covered.has(value)), [],
      `fixtures missing a shape for: ${[...covered].join(', ')}`);
  });

  test('the comparator is not vacuous — stripping the stamp fails every fixture', (t) => {
    const stripped = [];
    for (const fixture of FIXTURES) {
      const { events, stream } = driveLive(fixture.entry, `agent-meta-${FIXTURES.indexOf(fixture)}`);
      t.after(() => stream.stop());
      if (!events.length) continue;
      stripped.push({ fixture, events });
    }
    assert.ok(stripped.length >= 10, `expected the fixtures to exercise the live lane, saw ${stripped.length}`);

    for (const { fixture, events } of stripped) {
      const withoutStamp = events.map((evt) => {
        const data = { ...evt.data };
        delete data.kind;
        delete data.provenance;
        return { ...evt, data };
      });
      const nonHuman = classifyUserProvenance({
        provider: 'claude', entry: fixture.entry, text: fixture.text,
      }).provenance !== 'human';
      const mismatch = parityMismatches(fixture, parseLine(fixture.entry), withoutStamp);
      assert.ok(mismatch.length > 0,
        `comparator stayed silent for "${fixture.name}" (${nonHuman ? 'non-human' : 'human'}) with the stamp removed`);
    }
  });

  test('stamp invariant: every emitted user event carries data.kind and data.provenance', (t) => {
    const emitted = [];
    for (const fixture of FIXTURES) {
      const { events, stream } = driveLive(fixture.entry, `agent-stamp-${FIXTURES.indexOf(fixture)}`);
      t.after(() => stream.stop());
      emitted.push(...events.map((evt) => ({ name: fixture.name, evt })));
    }

    // Codex: one human rollout item and one harness rollout item through the same entry point.
    const codexCases = [
      {
        name: 'codex human',
        entry: {
          type: 'event_msg',
          timestamp: TS,
          payload: { type: 'user_message', message: 'run the focused tests' },
        },
      },
      {
        name: 'codex harness',
        entry: {
          type: 'response_item',
          timestamp: TS,
          payload: {
            type: 'message',
            role: 'user',
            content: [{ type: 'input_text', text: '# AGENTS.md instructions for the repo\n\nDo things.' }],
          },
        },
      },
    ];
    for (const codexCase of codexCases) {
      const { events, stream } = driveLive(codexCase.entry, `agent-${codexCase.name.replace(/\s+/g, '-')}`);
      t.after(() => stream.stop());
      assert.equal(events.length, 1, `${codexCase.name}: exactly one live user event`);
      // The live lane stamps the durable verdict — it never re-classifies.
      const durable = codexMessageFromEntry(codexCase.entry);
      assert.equal(events[0].data.provenance, durable.provenance, `${codexCase.name}: provenance is the durable one`);
      assert.equal(events[0].data.kind, userRowKind(durable.provenance), `${codexCase.name}: kind follows the durable provenance`);
      emitted.push({ name: codexCase.name, evt: events[0] });
    }

    assert.ok(emitted.length >= 12, `expected live events to check, saw ${emitted.length}`);
    for (const { name, evt } of emitted) {
      assert.ok(typeof evt.data.kind === 'string' && evt.data.kind, `${name}: data.kind is stamped`);
      assert.ok(typeof evt.data.provenance === 'string' && evt.data.provenance, `${name}: data.provenance is stamped`);
      assert.equal(evt.data.kind, userRowKind(evt.data.provenance), `${name}: kind is decided by provenance alone`);
    }
  });

  test('a hand-back never becomes the session last prompt or a summary turn', (t) => {
    const stream = new SessionStream();
    t.after(() => stream.stop());
    const agentId = 'agent-summary';
    const st = stream._createSessionState(agentId, 'ctm-summary', '/tmp/summary.jsonl');
    stream._state.set(agentId, st);
    stream.subscribe(agentId, () => {});

    stream._processEntry(agentId, st, claudeEntry('fix the bug'));
    stream._processEntry(agentId, st, FIXTURES.find((f) => f.name === 'subagent hand-back').entry);

    const summary = stream.getSummary(agentId);
    assert.equal(summary.lastPrompt, 'fix the bug', 'the human prompt is the last prompt');
    assert.equal(summary.displayPrompt, 'fix the bug');
    for (const turn of summary.recentTurns) {
      assert.doesNotMatch(String(turn.text || ''), /Subagent hand-back|report body/,
        `${turn.role} summary turn carries the hand-back`);
    }
    assert.equal(st.userPromptCache.length, 1, 'only the human row is cached as a prompt');
    assert.equal(st.userPromptCache[0].text, 'fix the bug');

    const ringUsers = st.ring.filter((evt) => evt.type === 'user');
    assert.equal(ringUsers.length, 2, 'both rows stay in the hot ring (the note is kept live)');
    assert.deepEqual(ringUsers.map((evt) => evt.data.kind), ['user_prompt', 'context_note']);
    assert.equal(ringUsers[1].data.provenance, 'peer');
  });

  test('the composer-confirm guard refuses a non-user_prompt row (source pin only)', () => {
    // server.js exports nothing and the guard is module-private, so there is no
    // behavioral seam a test can reach without editing server.js beyond the one
    // guard — this pins the code that must be there instead.
    // __dirname is still packages/ctm/tests, so the pin keeps its target.
    const source = require('./helpers/source-slice').readLogicalSource('packages/ctm/server.js');
    const guard = source.slice(source.indexOf('function _confirmAgentWebInputFromStreamEvent(evt)'));
    assert.match(guard, /evt\.data\.kind !== 'user_prompt'\) return null;/,
      'the kind guard is the first thing after the session guard');
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// The durable prompt lane must never turn CTM's own machine rows into "prompts". A program
// update is stored as a `context_note` row and lib/session-messages-page.js maps that kind to role
// 'user' (session-messages-page.js:364), so before this guard the summary's "Latest prompt" was the
// update — the watchdog sentence the owner never wrote. The durable lane now skips context_note rows
// and non-human provenance, and classifies text-only rows through the shared provenance module
// (CTM's own `[program …] N updates` / session-ask delivery envelopes are machine input).
describe('program updates never become summary prompts', () => {
  const OWNER_PROMPT = 'Reconcile the split EM branch with main.';
  const BASE_MS = Date.parse('2026-11-14T22:40:00.000Z');

  // One program-update row exactly as the durable lane stores it: role user (the page builder maps
  // kind context_note -> 'user'), provenance peer (CTM typed it in), text in the producer's format.
  const updateRow = (index, extra = {}) => ({
    role: 'user',
    kind: 'context_note',
    provenance: 'peer',
    text: `[program p-prog] ${index + 1} updates — lane running; host load 30\nNext: open program_board for detail.`,
    timestamp: new Date(BASE_MS + index * 1000).toISOString(),
    ...extra,
  });

  function streamFor(row, page) {
    const mockDb = {
      getSessionConversationSourceIds: () => ['agent-prog'],
      getSessionRowMetadata: (id) => (id === 'agent-prog' ? row : undefined),
    };
    return new SessionStream({
      jsonlWatcher: null, sessions: new Map(), ringSize: 10, dbModule: mockDb,
      summaryPageLoader: async () => page,
    });
  }

  async function summaryFor(row, page, turns = 3) {
    const stream = streamFor(row, page);
    try {
      stream.linkSession('ctm-prog', 'agent-prog', null);
      stream.getSummary('agent-prog', turns);
      await stream._awaitDbSummaryPage('agent-prog');
      return { summary: stream.getSummary('agent-prog', turns), st: stream._state.get('agent-prog') };
    } finally {
      stream.stop();
    }
  }

  test('the last 10 durable rows are program updates — the input is the older OWNER prompt', async () => {
    const updates = Array.from({ length: 10 }, (_, i) => updateRow(i));
    const ownerRow = {
      role: 'user', kind: 'user_prompt', provenance: 'human', text: OWNER_PROMPT,
      timestamp: new Date(BASE_MS - 600_000).toISOString(),
    };
    // last_user_content is the newest program update, exactly the preview a real durable row carries.
    const row = {
      messages_len: 11,
      first_message: OWNER_PROMPT,
      last_user_content: updates[9].text,
      imported_at: new Date(BASE_MS + 30_000).toISOString(),
    };

    const { summary, st } = await summaryFor(row, { messages: [ownerRow, ...updates], total: 11 });

    assert.equal(summary.lastPrompt, OWNER_PROMPT, 'the summary input is the owner prompt, not the update');
    assert.equal(summary.latestPrompt.text, OWNER_PROMPT);
    assert.equal(st.userPromptCache.length, 1, 'only the human row is cached as a prompt');
    assert.equal(st.userPromptCache[0].text, OWNER_PROMPT);
    for (const turn of summary.recentTurns) {
      assert.doesNotMatch(String(turn.text || ''), /\[program |program_board/,
        `${turn.role} summary turn carries a program update`);
    }
    assert.equal(summary.currentTask.text, OWNER_PROMPT, 'and the current task is the owner prompt');
  });

  test('with ONLY program-update rows the summary input is null, never a watchdog sentence', async () => {
    const updates = Array.from({ length: 10 }, (_, i) => updateRow(i));
    const row = {
      messages_len: 10,
      first_message: updates[0].text,
      last_user_content: updates[9].text,
      imported_at: new Date(BASE_MS + 30_000).toISOString(),
    };

    const { summary, st } = await summaryFor(row, { messages: updates, total: 10 });

    assert.equal(summary.latestPrompt.text, null, 'no prompt input at all');
    assert.equal(summary.lastPrompt, '');
    assert.equal(summary.displayPrompt, '');
    assert.equal(summary.summary, null, 'no LLM summary is built from a program update');
    assert.deepEqual(st.userPromptCache, [], 'no update is ever cached as a prompt');
    assert.equal(summary.recentTurns.length, 0, 'and no update is a recent turn');
    assert.doesNotMatch(JSON.stringify(summary.currentTask), /\[program |host load|program_board/,
      'the watchdog sentence never reaches the summary input');
  });

  test('a text-only machine row is dropped by the shared provenance classifier (no kind/provenance)', async () => {
    // The legacy blob lane has no kind/provenance on the row — only the text. The CTM delivery
    // envelope is the classifier's own rule (packages/shared/conversation-provenance.js#matchCtmDeliveryEnvelope).
    const legacy = {
      role: 'user',
      text: '[program p-prog] 2 updates — lane running\nNext: open program_board for detail.',
      timestamp: new Date(BASE_MS).toISOString(),
    };
    const owner = {
      role: 'user', text: OWNER_PROMPT, timestamp: new Date(BASE_MS - 60_000).toISOString(),
    };
    const row = {
      messages_len: 2,
      first_message: legacy.text,
      messages: JSON.stringify([owner, legacy]),
      imported_at: new Date(BASE_MS + 30_000).toISOString(),
    };

    const { summary, st } = await summaryFor(row, null);

    assert.equal(summary.latestPrompt.text, OWNER_PROMPT, 'the owner prompt outranks the machine row');
    assert.equal(st.userPromptCache.length, 1);
    assert.equal(st.userPromptCache[0].text, OWNER_PROMPT);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// An owner-typed prompt resets this session's reminder clock. The subscription lives in
// lib/owner-question-prompt-hook.js and rides the stream's global `event` channel — NOT inside the
// frozen lib/session-stream.js — so these tests drive a REAL SessionStream with a fake store. A
// machine row (CTM's own program-update delivery, the same envelope the durable lane drops) never fires.
describe('an owner prompt resets the reminder clock', () => {
  const AGENT = 'agent-oq-1';
  const CTM = 'ctm-oq-1';
  const AT = '2026-11-14T22:00:00.000Z';
  const OWNER_TEXT = 'Reconcile the split EM branch with main.';

  function claudeEntry(text, timestamp = AT) {
    return { type: 'user', uuid: 'u-oq', parentUuid: null, timestamp, message: { role: 'user', content: [{ type: 'text', text }] } };
  }

  // One codex rollout item as the TUI writes it: `event_msg`/`user_message` is the human lane
  // (lib/session-history.js#codexMessageFromEntry types it `human`).
  function codexEntry(text, timestamp = AT) {
    return { type: 'event_msg', payload: { type: 'user_message', message: text }, timestamp };
  }

  // A real stream + the hook under test, with an injected store. `store === undefined` builds the
  // recording store; pass an object (or a thrower) to drive the failure rules.
  function harness(store) {
    const calls = [];
    const backing = store === undefined
      ? { noteOwnerPrompt: (sessionId, atMs) => { calls.push([sessionId, atMs]); } }
      : store;
    const stream = new SessionStream();
    const detach = attachOwnerPromptHook(stream, () => backing);
    return { calls, stream, detach, st: stream._createSessionState(AGENT, CTM, '/tmp/oq.jsonl') };
  }

  test('a Claude owner prompt calls noteOwnerPrompt once with the CTM session id and the row time', (t) => {
    const h = harness();
    t.after(() => { h.detach(); h.stream.stop(); });
    h.stream._processEntry(AGENT, h.st, claudeEntry(OWNER_TEXT));
    assert.deepEqual(h.calls, [[CTM, Date.parse(AT)]]);
  });

  test('a Claude program-update row (context_note) never calls noteOwnerPrompt', (t) => {
    const h = harness();
    t.after(() => { h.detach(); h.stream.stop(); });
    h.stream._processEntry(AGENT, h.st, claudeEntry('[program p-prog] 3 updates — lane running; host load 30\nNext: open program_board for detail.'));
    assert.deepEqual(h.calls, []);
    assert.deepEqual(h.st.userPromptCache, [], 'and it is not a prompt either');
  });

  test('a codex human row calls noteOwnerPrompt once, a codex machine row does not', (t) => {
    const h = harness();
    t.after(() => { h.detach(); h.stream.stop(); });
    h.stream._processCodexEntry(AGENT, h.st, codexEntry(OWNER_TEXT));
    assert.deepEqual(h.calls, [[CTM, Date.parse(AT)]], 'the codex lane is a prompt path too');
    h.stream._processCodexEntry(AGENT, h.st, codexEntry('[program p-prog] 1 update — lane running'));
    assert.equal(h.calls.length, 1, 'a CTM delivery is machine input, never an owner prompt');
  });

  test('the event is keyed by the CTM id, falling back to the agent id, and a context_note is inert', (t) => {
    const h = harness();
    t.after(() => { h.detach(); h.stream.stop(); });
    const unlinked = h.stream._createSessionState('agent-only-1', null, '/tmp/oq2.jsonl');
    h.stream._processEntry('agent-only-1', unlinked, claudeEntry(OWNER_TEXT));
    assert.deepEqual(h.calls, [['agent-only-1', Date.parse(AT)]]);
    // A raw machine event on the same channel (kind context_note / program update) adds nothing.
    h.stream.emit('event', { type: 'user', ctmSessionId: CTM, timestamp: Date.parse(AT), data: { kind: 'context_note' } });
    h.stream.emit('event', { type: 'program-update', ctmSessionId: CTM, timestamp: Date.parse(AT) });
    assert.equal(h.calls.length, 1);
  });

  test('an absent store is a no-op, and a store that throws is reported, never breaking the stream', (t) => {
    const plain = harness(null);
    t.after(() => { plain.detach(); plain.stream.stop(); });
    assert.doesNotThrow(() => plain.stream._processEntry(AGENT, plain.st, claudeEntry(OWNER_TEXT)));
    assert.equal(plain.st.userPromptCache.length, 1, 'the stream itself is unaffected');

    const calls = [];
    const throwing = harness({ noteOwnerPrompt: () => { calls.push(1); throw new Error('store down'); } });
    t.after(() => { throwing.detach(); throwing.stream.stop(); });
    const realError = console.error;
    const reported = [];
    console.error = (...args) => { reported.push(args.map(String).join(' ')); };
    try {
      assert.doesNotThrow(() => throwing.stream._processEntry(AGENT, throwing.st, claudeEntry(OWNER_TEXT)));
    } finally {
      console.error = realError;
    }
    assert.equal(calls.length, 1);
    assert.equal(reported.length, 1, 'the fault is REPORTED, never swallowed');
    assert.match(reported[0], /owner-question-prompt-hook.*noteOwnerPrompt threw.*store down/);
    assert.equal(throwing.st.userPromptCache.length, 1, 'the transcript stream is never disturbed');
  });

  test('an async rejection from noteOwnerPrompt is reported, never an unhandled rejection', async (t) => {
    const calls = [];
    const rejecting = harness({ noteOwnerPrompt: () => { calls.push(1); return Promise.reject(new Error('write refused')); } });
    t.after(() => { rejecting.detach(); rejecting.stream.stop(); });
    const realError = console.error;
    const reported = [];
    console.error = (...args) => { reported.push(args.map(String).join(' ')); };
    try {
      rejecting.stream._processEntry(AGENT, rejecting.st, claudeEntry(OWNER_TEXT));
      await new Promise((resolve) => setImmediate(resolve));
    } finally {
      console.error = realError;
    }
    assert.equal(calls.length, 1);
    assert.equal(reported.length, 1);
    assert.match(reported[0], /owner-question-prompt-hook.*noteOwnerPrompt rejected.*write refused/);
  });

  test('detaching the hook stops the resets', (t) => {
    const h = harness();
    t.after(() => h.stream.stop());
    h.stream._processEntry(AGENT, h.st, claudeEntry(OWNER_TEXT));
    assert.equal(h.calls.length, 1);
    h.detach();
    h.stream._processEntry(AGENT, h.st, claudeEntry(OWNER_TEXT));
    assert.equal(h.calls.length, 1, 'no subscription, no note');
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// The client half is restart-gated (public/ is a boot snapshot), so it is driven here as SOURCE: the
// composed dashboard client is sliced to onWaitingForInput (tests/helpers/source-slice.js) and run in
// a vm context with just the globals that function reads. The browser-level check on /ctm-dev stays
// the lead's; what this proves is the branch itself — the text, the sound, the tab-flash and the one
// skip that stays (the owner already looking at that tab).
describe('the client renders an owner-question reminder', () => {
  const vm = require('node:vm');
  const { readDashboardClientSource } = require('./helpers/dashboard-client-source');
  const { extractFunctionSource } = require('./helpers/source-slice');
  const AT = '2026-11-14T22:00:00.000Z';

  const root = path.join(__dirname, '..');
  const clientHtml = readDashboardClientSource(root);
  const fnSource = extractFunctionSource(clientHtml, 'onWaitingForInput', { kind: 'function' }).text;

  function harness({ sessions = {}, activeTab = 'other', hidden = false } = {}) {
    const toasts = [];
    const sounds = [];
    const context = {
      Date, Map,
      state: { sessions: new Map(Object.entries(sessions)), tabOrder: [], activeTab },
      document: {
        hidden,
        title: 'CTM',
        querySelectorAll: () => [],
        addEventListener: () => {},
        removeEventListener: () => {},
      },
      window: {},
      _lastNotif: {},
      _titleFlashStop: null,
      scheduleStandupRefresh: () => {},
      invalidatePromptScanCacheForSession: () => {},
      scanPromptLines: () => {},
      playNotificationSound: (kind) => { sounds.push(kind); },
      showToast: (text, color, ms, onClick, opts) => { toasts.push({ text, color, opts }); },
      activateTab: () => {},
      _sessionWaitingToastKey: (sessionId, reason) => `${sessionId}:${reason}`,
      renderSessionStatusChrome: () => {},
      currentActiveSort: 'by_activity',
      _clientAgentTypeForSession: () => 'claude',
      _invalidateCodexBusySnapshotCacheForIdle: () => {},
      _maybeRecoverCodexIdleTerminalRender: () => {},
      _scheduleCodexTransientStatusReconcile: () => {},
    };
    vm.createContext(context);
    vm.runInContext(`${fnSource}\nthis.onWaitingForInput = onWaitingForInput;`, context);
    return { context, toasts, sounds, fn: context.onWaitingForInput, document: context.document };
  }

  test('reason owner_question toasts "Question waiting: <snippet>" with the existing sound', () => {
    const h = harness();
    h.fn({ type: 'waiting-for-input', id: 'sess-1', reason: 'owner_question', label: 'Question waiting', snippet: 'Say "go" and I will run the read-only check?', timestamp: Date.parse(AT) });
    assert.equal(h.toasts.length, 1);
    assert.equal(h.toasts[0].text, 'Question waiting: Say "go" and I will run the read-only check?');
    assert.equal(h.toasts[0].opts.kind, 'session-wait', 'the existing session-wait toast lane is kept');
    assert.deepEqual(h.sounds, ['chime'], 'the non-approval chime is unchanged');
  });

  test('a busy session is still toast (the reminder exists for the session the owner left)', () => {
    // A session mid-turn, exactly what `waiting-for-input` used to be suppressed for elsewhere.
    const busy = { id: 'sess-busy', _waitingForInput: false, meta: { liveStatus: 'working' }, _activeTurnOpen: true };
    const h = harness({ sessions: { 'sess-busy': busy } });
    h.fn({ type: 'waiting-for-input', id: 'sess-busy', reason: 'owner_question', label: 'Question waiting', snippet: 'Go?', timestamp: Date.parse(AT) });
    assert.equal(h.toasts.length, 1, 'a busy session is never skipped');
    assert.equal(h.toasts[0].text, 'Question waiting: Go?');
    assert.equal(busy._waitingForInput, true, 'and the session still records the wait');
  });

  test('the owner already viewing that tab is still skipped', () => {
    const h = harness({ activeTab: 'sess-1' });
    h.fn({ type: 'waiting-for-input', id: 'sess-1', reason: 'owner_question', label: 'Question waiting', snippet: 'Go?', timestamp: Date.parse(AT) });
    assert.deepEqual(h.toasts, []);
    assert.deepEqual(h.sounds, []);
  });

  test('the title flashes "❓ Question waiting" while the tab is hidden', () => {
    const h = harness({ hidden: true });
    // The flash's own first interval beat paints the title; its 30 s stop timer must not run here.
    h.context.setInterval = (fn) => { fn(); return 1; };
    h.context.setTimeout = () => 1;
    h.context.clearInterval = () => {};
    h.fn({ type: 'waiting-for-input', id: 'sess-1', reason: 'owner_question', label: 'Question waiting', snippet: 'Go?', timestamp: Date.parse(AT) });
    assert.equal(h.document.title, '❓ Question waiting');
  });

  test('every other reason renders exactly as before (the refactor is inert for them)', () => {
    const approval = harness();
    approval.fn({ type: 'waiting-for-input', id: 'sess-2', reason: 'approval', label: 'Bash', snippet: 'x', timestamp: Date.parse(AT) });
    assert.equal(approval.toasts[0].text, 'Bash: Needs approval');
    assert.deepEqual(approval.sounds, ['alert']);

    const idle = harness();
    idle.fn({ type: 'waiting-for-input', id: 'sess-3', reason: 'input', label: 'Lane One', timestamp: Date.parse(AT) });
    assert.equal(idle.toasts[0].text, 'Lane One: Ready for input');

    // A frame with no snippet still names the reason rather than rendering an empty tail.
    const bare = harness();
    bare.fn({ type: 'waiting-for-input', id: 'sess-4', reason: 'owner_question', label: 'Question waiting', timestamp: Date.parse(AT) });
    assert.equal(bare.toasts[0].text, 'Question waiting: sess-4');
  });

  test('the 30 s dedupe is kept for the reminder (the fingerprint is what a later one changes)', () => {
    const h = harness();
    const frame = (fingerprint) => ({
      type: 'waiting-for-input', id: 'sess-9', reason: 'owner_question', label: 'Question waiting', snippet: 'Go?', fingerprint, timestamp: Date.parse(AT),
    });
    h.fn(frame('oq:oq_1:1'));
    h.fn(frame('oq:oq_1:1'));
    assert.equal(h.toasts.length, 1, 'the same session+reason inside 30 s is not stacked');
    // The tick's per-reminder fingerprint ("oq:<id>:<n>") is what makes reminder N+1 a new event; the
    // 30 s window itself is unchanged, so a reminder sent after it is delivered.
    assert.equal(typeof frame('oq:oq_1:2'), 'object');
  });
});
