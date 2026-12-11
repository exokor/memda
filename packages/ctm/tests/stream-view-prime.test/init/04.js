// @test-inputs: ../../../public/css/app.css
'use strict';
const S = require('../state');
const pmakeElement = require('../parts/01-make-element');
const assert = require('node:assert');



S.describe('stream-view prime-then-delta', () => {
  S.beforeEach(() => { pmakeElement.resetState(); });

  S.test('overflow previews hydrate the store entry and remain retryable after a failed fetch', async () => {
    const sid = 'sess-overflow';
    const container = pmakeElement.mkContainer(sid);
    const controller = S.SV._conversationController(sid, container);
    controller.activate(S.SV._ensureConversationWindowStructure(container));
    controller.deliverPage({
      contractVersion: 4, status: 'ready', generation: '2', hasOlder: false, hasNewer: false, turnCount: 1,
      turns: [{
        turnId: 't7', ordinal: 0, kind: 'human', firstPositionKey: '00007|a', cursor: '00007|a|t7|2', startedAtMs: 1, endedAtMs: 2,
        rowCount: 2, byteCount: 10,
        prompt: { stableKey: 'p7', text: 'ask', createdAtMs: 1, provenance: 'human' },
        entries: [{ kind: 'answer', stableKeys: ['overflow-row'], text: 'bounded preview', createdAtMs: 2, final: true, hiddenReasoningCount: 0 }],
      }],
    });
    const event = {
      type: 'assistant',
      id: 'overflow-row',
      timestamp: '2026-07-16T18:00:00.000Z',
      data: {
        text: 'bounded preview',
        contentOverflow: { sessionId: sid, messageIndex: 42, originalBytes: 500000 },
      },
    };
    const preview = S.SV.renderConversationEvent(event);
    container.appendChild(preview);
    const button = pmakeElement.findByClass(preview, 'conversation-overflow-load');
    assert.ok(button, 'overflow row exposes the lazy full-content action');

    S._fetchImpl = async () => ({
      ok: false,
      status: 503,
      json: async () => ({ error: 'Full message content is temporarily unavailable' }),
    });
    button.click();
    assert.equal(await pmakeElement.waitFor(() => button.textContent === 'Retry full content'), true);
    assert.equal(button.disabled, false);

    S._fetchImpl = async (url) => {
      assert.match(String(url), /\/api\/session\/message-content\?id=sess-overflow&index=42/);
      return {
        ok: true,
        status: 200,
        json: async () => ({ message: { role: 'assistant', text: 'complete hydrated body' } }),
      };
    };
    button.click();
    // The full text lands in the STORE entry (the projection re-renders the turn from it); the
    // DOM is never patched or re-minted by the loader.
    assert.equal(await pmakeElement.waitFor(() => controller.store.turnById('t7').entries[0].text === 'complete hydrated body'), true);
    assert.equal(controller.store.turnById('t7').entries.length, 1, 'replaced in place, no second copy');
  });

  S.test('live user stream-events notify prompt navigation previews', () => {
    const sid = 'sess-live-prompt';
    const calls = [];
    globalThis.window._ctmRecordLivePromptPreview = (sessionId, text) => calls.push({ sessionId, text });
    try {
      S.SV.handleStreamMessage({
        type: 'stream-event',
        ctmSessionId: sid,
        sessionId: sid,
        data: { type: 'user', text: 'Newest prompt from stream', parentUuid: 'u-live' },
        timestamp: 'T1',
      });
    } finally {
      delete globalThis.window._ctmRecordLivePromptPreview;
    }

    assert.deepStrictEqual(calls, [{ sessionId: sid, text: 'Newest prompt from stream' }]);
  });

  S.test('primes view from HTTP /api/session/messages on stream-init', async () => {
    const sid = 'sess-1';
    const container = pmakeElement.mkContainer(sid);
    S._fetchImpl = async (url) => {
      assert.match(url, /\/api\/session\/messages/);
      assert.match(url, /conversationContract=4/);
      assert.match(url, /limitTurns=12/);
      assert.doesNotMatch(url, /mode=turns|compact=|offset=|&limit=/);
      return { ok: true, json: async () => [
        { role: 'user',      text: 'First prompt',  timestamp: '2026-01-01T00:00:00Z', parentUuid: 'u1' },
        { role: 'assistant', text: 'First reply',   timestamp: '2026-01-01T00:00:01Z', parentUuid: 'a1' },
        { role: 'user',      text: 'Second prompt', timestamp: '2026-01-01T00:00:02Z', parentUuid: 'u2' },
        { role: 'assistant', text: 'Second reply',  timestamp: '2026-01-01T00:00:03Z', parentUuid: 'a2' },
      ] };
    };
    S.SV.handleStreamMessage({ type: 'stream-init', ctmSessionId: sid, events: [] });
    // Priming is async — wait for the inflight promise.
    await S.SV._streamState._priming.get(sid);
    const diagnostics = S.SV._conversationTimelineDiagnostics(sid);
    assert.equal(diagnostics.residentTurnCount, 2,
      'the bounded timeline store owns the fetched resident TURNS');
    assert.equal(diagnostics.projectedRecordsLastRender, 2);
    assert.equal(diagnostics.projectionOwner, 'turn-window-v4');
    assert.strictEqual(pmakeElement.findAllByClass(container, 'prompt-turn').length, 2,
      'status chrome is not counted as a prompt turn');
    assert.strictEqual(pmakeElement.countByRole(container, 'user'), 2);
    assert.strictEqual(pmakeElement.countByRole(container, 'assistant'), 2);
    assert.strictEqual(S.SV._streamState._primed.get(sid), true);
  });

  S.test('shows a loading state while conversation prime is in flight', async () => {
    const sid = 'sess-loading';
    const container = pmakeElement.mkContainer(sid);
    let resolveFetch;
    S._fetchImpl = async () => new Promise((resolve) => { resolveFetch = resolve; });

    const prime = S.SV._primeConversationView(sid, container);
    const loading = pmakeElement.findByClass(container, 'conversation-state-loading');
    assert.ok(loading, 'empty conversation view should show loading feedback immediately');
    assert.match(pmakeElement.surfaceText(container), /Loading conversation/);
    assert.strictEqual(loading.getAttribute('role'), 'status');
    assert.strictEqual(loading.getAttribute('aria-live'), 'polite');
    assert.strictEqual(container.getAttribute('aria-busy'), 'true');
    assert.strictEqual(S.SV._conversationViewHasRenderableContent(container), false);

    resolveFetch({ ok: true, json: async () => ({
      messages: [
        { role: 'user', text: 'Delayed prompt', parentUuid: 'loading-user', timestamp: 'T1' },
        { role: 'assistant', text: 'Delayed reply', parentUuid: 'loading-assistant', timestamp: 'T2' },
      ],
      total: 2,
      has_more: false,
      next_offset: 2,
    })});
    await prime;
    assert.equal(!!pmakeElement.findByClass(container, 'conversation-state-loading'), false);
    assert.match(container.textContent, /Delayed prompt/);
    assert.match(container.textContent, /Delayed reply/);
    assert.strictEqual(container.getAttribute('aria-busy'), 'false');
  });

  S.test('a prime whose request was aborted (a jump replaced the window) renders no error', async () => {
    const sid = 'sess-aborted-prime';
    const container = pmakeElement.mkContainer(sid);
    let resolveFetch;
    S._fetchImpl = async () => new Promise((resolve) => { resolveFetch = resolve; });
    S.SV.handleStreamMessage({ type: 'stream-init', ctmSessionId: sid, events: [] });
    await pmakeElement.waitFor(() => typeof resolveFetch === 'function');
    const controller = S.SV._conversationController(sid); // the surface the stream-init prime owns
    assert.ok(controller, 'the stream-init prime owns a controller');
    controller.suspend('test-jump'); // the in-flight request now resolves as `aborted`
    resolveFetch({ ok: true, json: async () => [
      { role: 'user', text: 'Aborted prompt', parentUuid: 'ab-user', timestamp: 'T1' },
    ] });
    await S.SV._streamState._priming.get(sid);
    assert.doesNotMatch(pmakeElement.surfaceText(container), /Transcript unavailable/);
    assert.strictEqual(pmakeElement.findByClass(container, 'conversation-state-error'), null);
  });

  S.test('a detached prime served another generation re-primes AROUND the anchor turn, not the tail', async () => {
    const sid = 'sess-detached-generation';
    const container = pmakeElement.mkContainer(sid);
    const urls = [];
    S._fetchImpl = async (url) => {
      urls.push(String(url));
      const body = pmakeElement.toV4Body([
        { role: 'user', text: 'First prompt', parentUuid: 'g-u1', timestamp: '2026-01-01T00:00:00Z' },
        { role: 'assistant', text: 'First reply', parentUuid: 'g-a1', timestamp: '2026-01-01T00:00:01Z' },
        { role: 'user', text: 'Second prompt', parentUuid: 'g-u2', timestamp: '2026-01-01T00:00:02Z' },
        { role: 'assistant', text: 'Second reply', parentUuid: 'g-a2', timestamp: '2026-01-01T00:00:03Z' },
      ]);
      return { ok: true, json: async () => ({ ...body, hasNewer: true }) }; // the window is detached from the tail
    };
    S.SV.handleStreamMessage({ type: 'stream-init', ctmSessionId: sid, events: [] });
    await S.SV._streamState._priming.get(sid);
    const controller = S.SV._conversationController(sid); // the surface the stream-init prime owns
    assert.strictEqual(controller.diagnostics().residentTurnCount, 2);
    const anchorTurnId = 't00001'; // no anchor row in the fake DOM: the newest resident turn stands in for it
    urls.length = 0;
    S._fetchImpl = async (url) => {
      urls.push(String(url));
      const body = pmakeElement.toV4Body([{ role: 'user', text: 'Around prompt', parentUuid: 'g-u3', timestamp: '2026-01-01T00:00:04Z' }]);
      return { ok: true, json: async () => ({ ...body, generation: '9' }) };
    };
    const surface = S.SV._streamState._primedTarget.get(sid); // the surface the stream-init prime owns
    await S.SV._primeConversationView(sid, surface, { force: true, fresh: true });
    const around = urls.map(u => new URL(u, 'http://ctm.example').searchParams.get('around')).filter(Boolean);
    assert.deepEqual(around, [anchorTurnId], 'one around= request for the turn the reader is on');
    assert.strictEqual(controller.diagnostics().generation, '9');
    assert.ok(!urls.some(u => !/around=/.test(u) && u !== urls[0]), 'no tail fallback request after the around re-prime');
  });

  S.test('layers stream-init.events on top of HTTP history without overriding it', async () => {
    const sid = 'sess-2';
    const container = pmakeElement.mkContainer(sid);
    S._fetchImpl = async () => ({ ok: true, json: async () => [
      { role: 'user', text: 'History prompt', parentUuid: 'u1', timestamp: 'T1' },
      { role: 'assistant', text: 'History reply', parentUuid: 'a1', timestamp: 'T2' },
    ]});
    // stream-init carries an event that is newer than the imported transcript.
    // HTTP history must remain the base, and the ring-only event must be replayed
    // after the prime so the Conversation tab catches up to the terminal output.
    S.SV.handleStreamMessage({
      type: 'stream-init', ctmSessionId: sid,
      events: [{ type: 'assistant', data: { text: 'Ring-only latest event', parentUuid: 'a-ring' }, timestamp: 'T3' }],
    });
    await S.SV._streamState._priming.get(sid);
    await pmakeElement.settleProjection(sid);
    assert.strictEqual(pmakeElement.countByRole(container, 'user'), 1, 'history user rendered');
    // The ring-only assistant row folds into the turn's last answer: ONE continuous answer.
    assert.strictEqual(pmakeElement.countByRole(container, 'assistant'), 1, 'history reply and the ring latest are one answer');
    assert.match(container.textContent, /History prompt/, 'history prompt remains rendered');
    assert.match(container.textContent, /History reply/, 'history reply remains rendered');
    assert.match(container.textContent, /Ring-only latest event/, 'ring latest event is rendered');
  });

  S.test('buffers stream-events received during prime, then flushes them', async () => {
    const sid = 'sess-3';
    const container = pmakeElement.mkContainer(sid);
    // Prime that resolves on demand.
    let resolveFetch;
    S._fetchImpl = () => new Promise(r => { resolveFetch = () => r({
      ok: true, json: async () => [
        { role: 'user', text: 'Old user', parentUuid: 'u1', timestamp: 'T1' },
      ],
    }); });

    S.SV.handleStreamMessage({ type: 'stream-init', ctmSessionId: sid, events: [] });
    // stream-event arrives BEFORE prime resolves — should queue.
    // NOTE on shape: in production the server sends `{ type: 'stream-event',
    // ...evt }` and the spread overwrites the envelope type to evt.type
    // ('user' / 'assistant' / etc). The dispatcher in index.html routes
    // those `case 'stream-event':` paths via the same handler. Tests use
    // the envelope shape AND set an inner type so the renderer has enough
    // info to actually draw a row.
    S.SV.handleStreamMessage({
      type: 'stream-event', ctmSessionId: sid, sessionId: sid,
      data: { type: 'assistant', text: 'Live assistant turn', parentUuid: 'a-live' }, timestamp: 'T2',
    });
    assert.strictEqual(S.SV._streamState._pendingEvents.get(sid)?.length, 1, 'live event enters the prime queue');
    // Now resolve prime. Only the loading placeholder should be visible; the
    // live event itself must stay buffered until history has been rendered.
    assert.ok(pmakeElement.findByClass(container, 'conversation-state-loading'), 'loading placeholder rendered before prime resolves');
    assert.strictEqual(pmakeElement.countByRole(container, 'assistant'), 0, 'live assistant row stays buffered before prime resolves');
    resolveFetch();
    await S.SV._streamState._priming.get(sid);
    await pmakeElement.waitFor(() => pmakeElement.countByRole(container, 'assistant') === 1);
    // After flush: one top-level prompt turn with the queued assistant nested under it.
    assert.strictEqual(pmakeElement.findAllByClass(container, 'prompt-turn').length, 1, 'status chrome is not transcript content');
    assert.strictEqual(pmakeElement.countByRole(container, 'user'), 1);
    assert.strictEqual(pmakeElement.countByRole(container, 'assistant'), 1);
  });

  S.test('dedups live stream-event whose parentUuid matches primed history', async () => {
    const sid = 'sess-4';
    const container = pmakeElement.mkContainer(sid);
    S._fetchImpl = async () => ({ ok: true, json: async () => [
      { role: 'assistant', text: 'Old reply', parentUuid: 'a1', timestamp: 'T1' },
    ]});
    S.SV.handleStreamMessage({ type: 'stream-init', ctmSessionId: sid, events: [] });
    await S.SV._streamState._priming.get(sid);
    // Live stream-event with same parentUuid → should REPLACE, not duplicate.
    S.SV.handleStreamMessage({
      type: 'stream-event', ctmSessionId: sid,
      data: { text: 'Updated reply', parentUuid: 'a1' }, timestamp: 'T1.5',
    });
    assert.strictEqual(pmakeElement.findAllByClass(container, 'prompt-turn').length, 1, 'exactly one transcript turn (dedup)');
  });

  S.test('new stream-events with unseen parentUuid append after prime', async () => {
    const sid = 'sess-5';
    const container = pmakeElement.mkContainer(sid);
    S._fetchImpl = async () => ({ ok: true, json: async () => [
      { role: 'user', text: 'Old', parentUuid: 'u1', timestamp: 'T1' },
    ]});
    S.SV.handleStreamMessage({ type: 'stream-init', ctmSessionId: sid, events: [] });
    await S.SV._streamState._priming.get(sid);
    S.SV.handleStreamMessage({
      type: 'stream-event', ctmSessionId: sid,
      data: { type: 'assistant', text: 'Brand new assistant turn', parentUuid: 'a-new' }, timestamp: 'T2',
    });
    await pmakeElement.waitFor(() => pmakeElement.countByRole(container, 'assistant') === 1);
    assert.strictEqual(pmakeElement.findAllByClass(container, 'prompt-turn').length, 1);
    assert.strictEqual(pmakeElement.countByRole(container, 'assistant'), 1);
  });


  // Tool activity is never a conversation row (user ruling): a tool
  // row renders NOTHING, live or primed — no card, no fold, no activity group.
  S.test('populateConversationView renders nothing for tool rows; the prose row stands alone', () => {
    const sid = 'sess-tool-prime';
    const container = pmakeElement.mkContainer(sid);
    S.SV.populateConversationView(container, [
      { type: 'assistant', data: { text: '[Tool: Bash]', parentUuid: 'a-tool-1' }, timestamp: '2026-01-01T00:00:00Z' },
      { type: 'tool_result', data: { type: 'tool_result', text: 'ok', parentUuid: 'r-tool-1' }, timestamp: '2026-01-01T00:00:01Z' },
      { type: 'assistant', data: { text: '[Tool: Read]', parentUuid: 'a-tool-2' }, timestamp: '2026-01-01T00:00:02Z' },
      { type: 'assistant', data: { text: 'The backgrounded process is not starting.', parentUuid: 'a-note' }, timestamp: '2026-01-01T00:00:03Z' },
    ]);

    assert.strictEqual(container.children.length, 1, 'one setup turn');
    assert.ok(!pmakeElement.rowByParent(container, 'a-tool-1'), 'a tool row renders nothing');
    assert.ok(!pmakeElement.rowByParent(container, 'a-tool-2'), 'a tool row renders nothing');
    assert.ok(pmakeElement.rowByParent(container, 'a-note'), 'the prose row renders');
    assert.doesNotMatch(container.textContent, /\[Tool/);
    assert.match(container.textContent, /The backgrounded process is not starting/);
  });

  S.test('cached setup system messages render as expandable conversation details', async () => {
    const sid = 'sess-setup-system-details';
    const container = pmakeElement.mkContainer(sid);
    S._fetchImpl = async () => ({ ok: true, json: async () => [
      { role: 'system', text: 'Project context: /workspace/project is trusted.', parentUuid: 'sys-1', timestamp: 'T0' },
      { role: 'user', text: '<system-reminder>Use AGENTS.md before changing code.</system-reminder>', parentUuid: 'sys-2', timestamp: 'T1' },
      { role: 'user', text: 'Now fix the visible conversation details.', parentUuid: 'u-real', timestamp: 'T2' },
      { role: 'assistant', text: 'I will inspect the renderer.', parentUuid: 'a-real', timestamp: 'T3' },
    ]});

    S.SV.handleStreamMessage({ type: 'stream-init', ctmSessionId: sid, events: [] });
    await S.SV._streamState._priming.get(sid);

    const turns = pmakeElement.findAllByClass(container, 'prompt-turn');
    assert.strictEqual(turns.length, 2, 'setup context and real prompt should be separate turns');
    const setupTurn = turns.find(turn => String(turn.className || '').includes('setup-turn'));
    assert.ok(setupTurn, 'system messages should create a setup turn');
    // The setup rows arrive as context notes of the session's setup turn; their card presentation
    // (was: 'summary' rows) is the builder's, so this pins only that they stay inspectable.
    assert.match(setupTurn.textContent, /Project context/);
    assert.match(setupTurn.textContent, /Use AGENTS\.md/);
    assert.strictEqual(pmakeElement.countByRole(container, 'user'), 1, 'system-only user envelopes must not become human prompts');
  });

  // Requires exactly one setup group,
  // always the first child, absent when it has no items — verified after
  // THREE window projections of the SAME records (a re-render must not
  // accumulate duplicate setup groups or reorder the singleton).
  S.test('exactly one setup group, always first, survives three window projections of the same records', () => {
    const sid = 'sess-ac3d-window-projection';
    const container = pmakeElement.mkContainer(sid);
    const events = [
      { type: 'system', data: { text: 'Project context: /workspace/project is trusted.', parentUuid: 'sys-1' }, timestamp: 'T0' },
      { type: 'user', data: { text: '<system-reminder>Use AGENTS.md before changing code.</system-reminder>', parentUuid: 'sys-2' }, timestamp: 'T1' },
      { type: 'user', data: { text: 'Now fix the visible conversation details.', parentUuid: 'u-real' }, timestamp: 'T2' },
      { type: 'assistant', data: { text: 'I will inspect the renderer.', parentUuid: 'a-real' }, timestamp: 'T3' },
    ];
    for (let pass = 0; pass < 3; pass++) {
      S.SV.populateConversationView(container, events);
      const turns = pmakeElement.findAllByClass(container, 'prompt-turn');
      const setupTurns = turns.filter((t) => String(t.className || '').includes('setup-turn'));
      assert.strictEqual(setupTurns.length, 1, `pass ${pass}: exactly one setup group`);
      assert.strictEqual(container.children[0], setupTurns[0], `pass ${pass}: setup group is the first child`);
    }
  });

  S.test('empty Claude setup system calls collapse into one system activity group', () => {
    const sid = 'sess-empty-system-collapse';
    const container = pmakeElement.mkContainer(sid);
    S.SV.populateConversationView(container, [
      { type: 'summary', data: { text: '', parentUuid: 'sys-empty-1' }, timestamp: '2026-01-01T00:00:00Z' },
      { type: 'system', data: { text: '', parentUuid: 'sys-empty-2' }, timestamp: '2026-01-01T00:00:01Z' },
      { type: 'summary', data: { text: '', parentUuid: 'sys-empty-3' }, timestamp: '2026-01-01T00:00:02Z' },
      { type: 'user', data: { text: 'Fix the visible conversation log.', parentUuid: 'u-real' }, timestamp: '2026-01-01T00:00:03Z' },
      { type: 'assistant', data: { text: 'The empty system calls are grouped now.', parentUuid: 'a-real' }, timestamp: '2026-01-01T00:00:04Z' },
    ]);

    const turns = pmakeElement.findAllByClass(container, 'prompt-turn');
    assert.strictEqual(turns.length, 2, 'setup system activity and real prompt remain separate turns');
    const setupTurn = turns.find(turn => String(turn.className || '').includes('setup-turn'));
    assert.ok(setupTurn, 'empty system calls should stay in setup context');
    const groups = pmakeElement.findAllByClass(setupTurn, 'conv-system-group');
    assert.strictEqual(groups.length, 1, 'empty system calls collapse into one group');
    const items = groups[0].querySelector('.thought-group-items');
    assert.strictEqual(items.children.length, 3, 'all empty system calls remain inspectable');
    assert.match(groups[0].querySelector('.thought-group-count').textContent, /3 events/);
    assert.match(groups[0].querySelector('.thought-group-preview').textContent, /No details recorded/);
    assert.strictEqual(pmakeElement.findAllByClass(setupTurn, 'summary').length, 0, 'no repeated blank summary rows should remain');
    assert.strictEqual(pmakeElement.rowByParent(container, 'sys-empty-2') != null, true);
  });

  S.test('empty Codex system calls collapse inside the active prompt response', () => {
    const sid = 'sess-codex-system-collapse';
    const container = pmakeElement.mkContainer(sid);
    S.SV.populateConversationView(container, [
      { type: 'user', data: { text: 'Use Codex to inspect the branch.', parentUuid: 'u-codex' }, timestamp: '2026-01-01T00:00:00Z' },
      { type: 'system', data: { text: '', parentUuid: 'codex-sys-1' }, timestamp: '2026-01-01T00:00:01Z' },
      { type: 'summary', data: { text: '', parentUuid: 'codex-sys-2' }, timestamp: '2026-01-01T00:00:02Z' },
      { type: 'assistant', data: { text: 'Codex response remains visible.', parentUuid: 'a-codex' }, timestamp: '2026-01-01T00:00:03Z' },
    ]);

    const turn = pmakeElement.findByClass(container, 'prompt-turn');
    assert.ok(turn, 'real prompt turn rendered');
    const groups = pmakeElement.findAllByClass(turn, 'conv-system-group');
    assert.strictEqual(groups.length, 1, 'Codex empty system calls share one collapsed row');
    assert.strictEqual(groups[0].querySelector('.thought-group-items').children.length, 2);
    assert.match(groups[0].querySelector('.thought-group-count').textContent, /2 events/);
    assert.strictEqual(pmakeElement.findAllByClass(turn, 'summary').length, 0, 'Codex should not show repeated blank system rows');
    assert.match(turn.textContent, /Codex response remains visible/);
  });


  S.test('prompt turns drop Claude tool rows and keep the user-side details and the one reply', () => {
    const sid = 'sess-tool-split-real';
    const container = pmakeElement.mkContainer(sid);
    S.SV.populateConversationView(container, [
      { type: 'user', data: { text: 'continue', parentUuid: 'u-real' }, timestamp: '2026-01-01T00:00:00Z' },
      { type: 'assistant', data: { text: '[Tool: Bash]', parentUuid: 'a-bash' }, timestamp: '2026-01-01T00:00:01Z' },
      {
        type: 'user',
        data: { text: '<local-command-stdout>npm test passed</local-command-stdout>', parentUuid: 'u-local' },
        timestamp: '2026-01-01T00:00:02Z',
      },
      { type: 'assistant', data: { text: '[Tool: Read]', parentUuid: 'a-read' }, timestamp: '2026-01-01T00:00:03Z' },
      { type: 'user', data: { text: pmakeElement.browserToolResultText('claude-tool-result.png'), parentUuid: 'u-browser-result' }, timestamp: '2026-01-01T00:00:04Z' },
      { type: 'assistant', data: { text: '[Tool: TaskUpdate]', parentUuid: 'a-task-update' }, timestamp: '2026-01-01T00:00:05Z' },
      { type: 'assistant', data: { text: 'Diagnosis from reading the existing tokens.', parentUuid: 'a-final' }, timestamp: '2026-01-01T00:00:06Z' },
    ]);

    const turn = pmakeElement.findByClass(container, 'prompt-turn');
    assert.ok(turn, 'real prompt turn rendered');
    assert.strictEqual(pmakeElement.findAllByClass(turn, 'conv-tool-group').length, 0, 'tool rows render nothing');
    assert.doesNotMatch(turn.textContent, /\[Tool/);
    assert.ok(pmakeElement.findByClass(turn, 'local-cmd'), 'a user-side local-command echo is not a tool row and stays visible');
    assert.match(turn.textContent, /Diagnosis from reading the existing tokens/);
    // Badge vocabulary: details/thinking only; a reply count is never shown.
    const meta = pmakeElement.findByClass(turn, 'prompt-turn-meta');
    assert.doesNotMatch(meta.textContent, /repl(y|ies)/);
  });


  S.test('prompt turns keep system rows and the reply when the tool rows between them are dropped', () => {
    const sid = 'sess-mixed-operational-activity';
    const container = pmakeElement.mkContainer(sid);
    S.SV.populateConversationView(container, [
      { type: 'user', data: { text: 'Fix the UI issue.', parentUuid: 'u-real' }, timestamp: '2026-01-01T00:00:00Z' },
      { type: 'summary', data: { text: '', parentUuid: 'sys-1' }, timestamp: '2026-01-01T00:00:01Z' },
      { type: 'assistant', data: { text: '[Tool: Read]', parentUuid: 'a-read', agentLabel: 'Claude' }, timestamp: '2026-01-01T00:00:02Z' },
      { type: 'system', data: { text: '', parentUuid: 'sys-2' }, timestamp: '2026-01-01T00:00:03Z' },
      { type: 'assistant', data: { text: '[Tool: Edit]', parentUuid: 'a-edit', agentLabel: 'Codex' }, timestamp: '2026-01-01T00:00:04Z' },
      { type: 'tool_result', data: { type: 'tool_result', text: 'patched', parentUuid: 'r-tool' }, timestamp: '2026-01-01T00:00:05Z' },
      { type: 'assistant', data: { text: 'Result: the fix is in place.', parentUuid: 'a-final' }, timestamp: '2026-01-01T00:00:06Z' },
    ]);

    const turn = pmakeElement.findByClass(container, 'prompt-turn');
    assert.ok(turn, 'real prompt turn rendered');
    assert.strictEqual(pmakeElement.findAllByClass(turn, 'conv-tool-group').length, 0, 'no tool group');
    assert.doesNotMatch(turn.textContent, /\[Tool|patched/);
    assert.ok(pmakeElement.findAllByClass(turn, 'conv-system-group').length >= 1, 'system rows still render');
    assert.match(turn.textContent, /Result: the fix is in place/);
  });


  S.test('operational warning groups render on their own once the tool rows around them are dropped', () => {
    const sid = 'sess-operational-warning-boundary';
    const container = pmakeElement.mkContainer(sid);
    S.SV.populateConversationView(container, [
      { type: 'user', data: { text: 'Investigate the warning.', parentUuid: 'warn-user' }, timestamp: '2026-01-01T00:00:00Z' },
      { type: 'assistant', data: { text: '[Tool: Read]', parentUuid: 'warn-read' }, timestamp: '2026-01-01T00:00:01Z' },
      { type: 'assistant', data: { text: '⚠ MCP client for `memda` failed to start: auth expired.', parentUuid: 'warn-warning' }, timestamp: '2026-01-01T00:00:02Z' },
      { type: 'system', data: { text: '', parentUuid: 'warn-system' }, timestamp: '2026-01-01T00:00:03Z' },
      { type: 'assistant', data: { text: '[Tool: Edit]', parentUuid: 'warn-edit' }, timestamp: '2026-01-01T00:00:04Z' },
    ]);

    const turn = pmakeElement.findByClass(container, 'prompt-turn');
    assert.ok(turn, 'real prompt turn rendered');
    const body = turn.querySelector('.prompt-turn-response');
    const directGroups = Array.from(body.children).filter((child) => child.classList && (
      child.classList.contains('conv-tool-group') ||
      child.classList.contains('conv-system-group') ||
      child.classList.contains('conv-activity-group') ||
      child.classList.contains('conv-warning-group')
    ));
    assert.ok(directGroups.some((el) => el.classList.contains('conv-warning-group')), 'the warning renders');
    assert.ok(!directGroups.some((el) => el.classList.contains('conv-tool-group')), 'no tool group');
    assert.doesNotMatch(turn.textContent, /\[Tool/);
  });

  S.test('browser MCP result blocks stay inside the current prompt turn', () => {
    const sid = 'sess-browser-result-turn';
    const container = pmakeElement.mkContainer(sid);
    S.SV.populateConversationView(container, [
      { type: 'user', data: { text: 'Implement the Memda visual polish.', parentUuid: 'u-real' }, timestamp: '2026-01-01T00:00:00Z' },
      { type: 'assistant', data: { text: '[Tool: mcp__plugin_playwright_playwright__browser_take_screenshot]', parentUuid: 'a-tool' }, timestamp: '2026-01-01T00:00:01Z' },
      { type: 'user', data: { text: pmakeElement.browserToolResultText(), parentUuid: 'u-tool-result' }, timestamp: '2026-01-01T00:00:02Z' },
      { type: 'assistant', data: { text: 'Visual verification passed.', parentUuid: 'a-final' }, timestamp: '2026-01-01T00:00:03Z' },
    ]);

    const turns = pmakeElement.findAllByClass(container, 'prompt-turn');
    assert.strictEqual(turns.length, 1, 'tool result must not create a second prompt turn');
    assert.ok(pmakeElement.findByClass(turns[0], 'tool-result'), 'tool result should render as turn detail');
    assert.strictEqual(pmakeElement.countByRole(container, 'user'), 1, 'only the real human prompt is counted as user input');
  });

  // groupMessagesIntoTurns/renderReviewTurns are retired — MR.buildTurns
  // is the ONE turn builder and a Turn holds the raw record directly as
  // `.prompt` (no more `{m, i, msgType}` item wrapper), keyed by
  // 'turn:<turnId>' (or a content-derived fallback id for kind-less records).
  S.test('review grouping does not treat browser MCP result blocks as prompts', () => {
    const turns = globalThis.MR.buildTurns([
      { role: 'user', text: 'Review the current UI.', timestamp: 'T0' },
      { role: 'assistant', text: '[Tool: mcp__plugin_playwright_playwright__browser_take_screenshot]', timestamp: 'T1' },
      { role: 'user', text: pmakeElement.browserToolResultText(), timestamp: 'T2' },
      { role: 'assistant', text: 'Screenshot reviewed.', timestamp: 'T3' },
    ], {});

    assert.strictEqual(turns.length, 1);
    assert.strictEqual(turns[0].prompt.text, 'Review the current UI.');
    const responseMsgTypes = turns[0].responses.map((r) => globalThis.MR.classifyMessage(r, r.text, false));
    assert.strictEqual(responseMsgTypes.includes('tool-result'), true, 'the browser result renders as a tool-result detail, not a second prompt');
  });

  S.test('review grouping renders subagent prompts as labeled non-user turns', () => {
    const turns = globalThis.MR.buildTurns([
      { role: 'system', roleLabel: 'Subagent prompt', agentLabel: 'Subagent prompt', metadata: { sourceKind: 'subagent', originalRole: 'user', promptKind: 'subagent' }, text: 'De-flake a rendering spec in the worker checkout', timestamp: 'T0' },
      { role: 'assistant', agentLabel: 'Subagent', text: 'I fixed the test race.', timestamp: 'T1' },
      { role: 'user', text: 'Now run the full renderer test.', timestamp: 'T2' },
      { role: 'assistant', text: 'Renderer test passed.', timestamp: 'T3' },
    ], {});

    assert.strictEqual(turns.length, 2);
    assert.strictEqual(turns[0].type, 'turn');
    assert.strictEqual(
      globalThis.MR.classifyMessage(turns[0].prompt, turns[0].prompt.text, false),
      'subagent-prompt',
    );
    assert.strictEqual(turns[0].prompt.roleLabel, 'Subagent prompt');
    assert.strictEqual(turns[1].prompt.text, 'Now run the full renderer test.');
    const html = globalThis.MR.renderReviewTurn(turns[0]);
    assert.match(html, /Subagent prompt/);
    assert.doesNotMatch(html, /<span class="msg-role">You<\/span>/);
  });


  S.test('review grouping keeps a turn-paginated page anchored by its prompt', () => {
    const messages = [
      { role: 'user', text: 'Analyze the old session state.', timestamp: 'T0' },
      { role: 'assistant', text: '[Tool: Read]', timestamp: 'T1' },
      { role: 'system', text: 'Read session.jsonl', timestamp: 'T2' },
      { role: 'assistant', text: 'The stale mapping is fixed.', timestamp: 'T3' },
    ];
    const turns = globalThis.MR.buildTurns(messages, {});
    assert.strictEqual(turns.length, 1);
    assert.strictEqual(turns[0].type, 'turn');
    assert.strictEqual(turns[0].prompt.text, 'Analyze the old session state.');
    // The kind-less '[Tool: Read]' row is tool activity and is not a response.
    assert.strictEqual(turns[0].responses.length, 2);
    assert.notStrictEqual(turns[0].type, 'setup');
  });


  S.test('live stream-events that are tool activity render nothing; the next prose event still lands', async () => {
    const sid = 'sess-tool-live';
    const container = pmakeElement.mkContainer(sid);
    S._fetchImpl = async () => ({ ok: true, json: async () => [] });
    S.SV.handleStreamMessage({ type: 'stream-init', ctmSessionId: sid, events: [] });
    await S.SV._streamState._priming.get(sid);

    // The three live shapes a tool row arrives in: a tool-token-only assistant
    // text, a tool_result envelope, and a ring tool_use envelope with no text.
    S.SV.handleStreamMessage({
      type: 'stream-event', ctmSessionId: sid,
      data: { type: 'assistant', text: '[Tool: Bash]', parentUuid: 'a-live-1' }, timestamp: 'T1',
    });
    S.SV.handleStreamMessage({
      type: 'stream-event', ctmSessionId: sid,
      data: { type: 'tool_result', text: 'exit code 0', parentUuid: 'r-live-1' }, timestamp: 'T2',
    });
    S.SV.handleStreamMessage({
      type: 'stream-event', eventType: 'tool_use', ctmSessionId: sid,
      data: { type: 'tool_use', toolName: 'Read', toolCallId: 'toolu_1', text: '' }, timestamp: 'T3',
    });
    S.SV.handleStreamMessage({
      type: 'stream-event', ctmSessionId: sid,
      data: { type: 'assistant', text: 'The file is fine: every reference resolves and the suite is green, so there is nothing left to change here.', parentUuid: 'a-live-2' }, timestamp: 'T4',
    });

    await pmakeElement.waitFor(() => /The file is fine/.test(container.textContent));
    assert.strictEqual(pmakeElement.findAllByClass(container, 'prompt-turn').length, 1, 'the prose event opens one setup turn');
    assert.ok(!pmakeElement.rowByParent(container, 'a-live-1'), 'a tool row renders nothing');
    assert.ok(!pmakeElement.rowByParent(container, 'r-live-1'), 'a tool result renders nothing');
    assert.ok(!pmakeElement.findByClass(container, 'tool-card'), 'no tool card');
    assert.doesNotMatch(container.textContent, /\[Tool|exit code 0/);
  });

  S.test('stream-init tool events are dropped before priming; MR.isToolActivityEvent is the one predicate', () => {
    const init = S.SV._streamInitEvents({
      type: 'stream-init', ctmSessionId: 'sess-init', sessionId: 'agent-init',
      events: [
        { type: 'tool_use', seq: 1, data: { toolName: 'Bash', toolCallId: 't1', text: '' }, timestamp: 'T1' },
        { type: 'tool_result', seq: 2, data: { toolCallId: 't1', text: 'ok' }, timestamp: 'T2' },
        { type: 'assistant', seq: 3, data: { text: 'prose' }, timestamp: 'T3' },
      ],
    }, 'sess-init');
    assert.deepStrictEqual(init.map((evt) => evt.eventType), ['assistant']);

    const MR = globalThis.MR;
    assert.strictEqual(MR.isToolActivityEvent({ type: 'stream-event', eventType: 'tool_use', data: { type: 'tool_use' } }), true);
    assert.strictEqual(MR.isToolActivityEvent({ type: 'tool_result', data: { text: 'x' } }), true);
    assert.strictEqual(MR.isToolActivityEvent({ type: 'summary', data: { type: 'system', text: '[Tool: Edit]', metadata: { v: 1, kind: 'tool_call', callId: 'c' } } }), true);
    assert.strictEqual(MR.isToolActivityEvent({ type: 'assistant', data: { text: '[Tool: Bash] [Tool: Read]' } }), true, 'tool-token-only text');
    assert.strictEqual(MR.isToolActivityEvent({ type: 'assistant', data: { text: '', toolUses: [{ name: 'Bash' }] } }), true, 'tool-only assistant');
    assert.strictEqual(MR.isToolActivityEvent({ type: 'assistant', data: { text: 'Ran [Tool: Bash] and it passed' } }), false, 'prose with a token is prose');
    assert.strictEqual(MR.isToolActivityEvent({ type: 'assistant', kind: 'assistant_final', data: { text: '[Tool: Bash]' } }), false, 'a typed durable row is never a tool row');
    assert.strictEqual(MR.isToolActivityEvent(null, { kind: 'user_prompt', text: '[Tool: x]' }), false);
    // Memda's own chat still renders its live tool card through the pair.
    const memdaCard = MR.renderConversationEvent(MR.toolConversationEventFromTc({ id: 'c1', name: 'run_shell', tool: 'run_shell', args: { command: 'ls' }, status: 'working', output: '' }));
    assert.ok(memdaCard && memdaCard.classList.contains('tool-card'), 'Memda chat tool card survives');
  });

  // A kind-less live-tail prompt event carries no
  // turnId, so the turn buildTurns mints for it has an id derived from its
  // own content (message-renderer.js _fallbackTurnId) — NOT knowable in
  // advance. The turn just minted for a new prompt IS the new latest turn by
  // construction; recomputeTurnStatus must be re-run against ITS OWN key,
  // never the stale previous-latest id, or a just-submitted running prompt
  // badges "No response recorded" instead of "Running".
  S.test('a kind-less live prompt event on a running session badges Running, never No response recorded', () => {
    const sid = 'sess-live-prompt-running';
    const container = pmakeElement.mkContainer(sid);
    globalThis.state = { sessions: new Map([[sid, { _streamStatus: 'running' }]]) };
    globalThis.getSessionStatus = () => ({ cls: 'running' });
    S._fetchImpl = async () => ({ ok: true, json: async () => [] });
    S.SV.handleStreamMessage({ type: 'stream-init', ctmSessionId: sid, events: [] });
    return S.SV._streamState._priming.get(sid).then(async () => {
      S.SV.handleStreamMessage({
        type: 'stream-event', ctmSessionId: sid,
        data: { type: 'user', text: 'Live prompt while running', parentUuid: 'u-live-running' }, timestamp: 'T1',
      });
      await pmakeElement.settleProjection(sid);
      const turn = pmakeElement.findByClass(container, 'prompt-turn');
      assert.ok(turn, 'prompt turn rendered');
      const metaText = pmakeElement.findByClass(turn, 'prompt-turn-meta').textContent;
      assert.match(metaText, /Running/);
      assert.doesNotMatch(metaText, /No response recorded/);
    });
  });

  S.test('a kind-less live prompt event on a NOT-running session says "recorded yet" in the body, never No response recorded', () => {
    const sid = 'sess-live-prompt-idle';
    const container = pmakeElement.mkContainer(sid);
    container.dataset.sessionId = sid;
    globalThis.state = { sessions: new Map([[sid, { _streamStatus: 'idle' }]]) };
    globalThis.getSessionStatus = () => ({ cls: 'idle' });
    S._fetchImpl = async () => ({ ok: true, json: async () => [] });
    S.SV.handleStreamMessage({ type: 'stream-init', ctmSessionId: sid, events: [] });
    return S.SV._streamState._priming.get(sid).then(async () => {
      S.SV.handleStreamMessage({
        type: 'stream-event', ctmSessionId: sid,
        data: { type: 'user', kind: 'user_prompt', provenance: 'human', text: 'Live prompt while idle', parentUuid: 'u-live-idle' }, timestamp: 'T1',
      });
      await pmakeElement.settleProjection(sid);
      const turn = pmakeElement.findByClass(container, 'prompt-turn');
      assert.ok(turn, 'prompt turn rendered');
      const metaText = pmakeElement.findByClass(turn, 'prompt-turn-meta').textContent;
      assert.doesNotMatch(metaText, /No response recorded/);
      // The newest prompt with nothing after it and no running session says "recorded yet".
      assert.match(pmakeElement.findByClass(turn, 'prompt-turn-response').textContent, /No agent response recorded yet\./);
    });
  });

  // The earlier fix only
  // covered the FIRST-mint path (_appendConversationEventToTurns, which reads
  // its own just-minted turn key back as latestTurnId). Two OTHER mint sites
  // never passed ctx at all: _renderConversationNodeForEvent (the
  // replace-by-id repaint path in _commitStreamEvent) and the overflow
  // "Retry/Load full content" hydration. Both used to call
  // MR.createConversationTurn(evt, {expanded}) with no ctx, so
  // MR.recomputeTurnStatus saw latestTurnId=null and (before this round)
  // fell through to `no_record` — "No response recorded" — for a REPAINT of
  // the very prompt the user is mid-conversation with. This exercises the
  // real repaint path: the same message id delivered twice (identity match
  // via data-message-id, Option B) with different text, simulating content
  // arriving more completely.
  S.test('a repainted (replace-by-id) latest live prompt turn never shows "No response recorded"', () => {
    const sid = 'sess-repaint-latest-prompt';
    const container = pmakeElement.mkContainer(sid);
    container.dataset.turnMode = 'conversation';
    globalThis.state = { sessions: new Map([[sid, { _streamStatus: 'running' }]]) };
    globalThis.getSessionStatus = () => ({ cls: 'running' });
    S._fetchImpl = async () => ({ ok: true, json: async () => [] });
    S.SV.handleStreamMessage({ type: 'stream-init', ctmSessionId: sid, events: [] });
    return S.SV._streamState._priming.get(sid).then(async () => {
      S.SV.handleStreamMessage({
        type: 'stream-event', ctmSessionId: sid,
        id: 'repaint-row-1',
        data: { type: 'user', text: 'Partial prompt text', parentUuid: 'u-repaint' }, timestamp: 'T1',
      });
      await pmakeElement.settleProjection(sid);
      let turn = pmakeElement.findByClass(container, 'prompt-turn');
      assert.ok(turn, 'prompt turn rendered on first delivery');
      assert.doesNotMatch(pmakeElement.findByClass(turn, 'prompt-turn-meta').textContent, /No response recorded/);

      // Same id, same identity (parentUuid), longer text -- a repaint, not a
      // new prompt. This is exactly the _commitStreamEvent "existing" branch
      // (coordinator.findNode matches data-message-id) that calls
      // _renderConversationNodeForEvent.
      S.SV.handleStreamMessage({
        type: 'stream-event', ctmSessionId: sid,
        id: 'repaint-row-1',
        data: { type: 'user', text: 'Partial prompt text, now complete', parentUuid: 'u-repaint' }, timestamp: 'T1',
      });
      await pmakeElement.settleProjection(sid);
      turn = pmakeElement.findByClass(container, 'prompt-turn');
      assert.ok(turn, 'prompt turn still rendered after repaint');
      const metaText = pmakeElement.findByClass(turn, 'prompt-turn-meta').textContent;
      assert.doesNotMatch(metaText, /No response recorded/, 'a repaint of the latest prompt must never fabricate a dropped-response claim');
    });
  });

  // The overflow loader of a row that is no longer resident (evicted, or another surface's row)
  // stays retryable and never mints a turn from one record.
  S.test('overflow hydration of a non-resident row stays retryable and never mints a turn', async () => {
    const sid = 'sess-repaint-overflow-prompt';
    const container = pmakeElement.mkContainer(sid);
    container.dataset.turnMode = 'conversation';
    container.dataset.sessionId = sid;
    globalThis.state = { sessions: new Map([[sid, { _streamStatus: 'running' }]]) };
    globalThis.getSessionStatus = () => ({ cls: 'running' });
    S.SV.populateConversationView(container, [{
      type: 'stream-event',
      data: {
        type: 'user', text: 'bounded preview', parentUuid: 'u-overflow-prompt',
        contentOverflow: { sessionId: sid, messageIndex: 7, originalBytes: 500000 },
      }, timestamp: 'T1',
    }]);
    const turn = pmakeElement.findByClass(container, 'prompt-turn');
    assert.ok(turn, 'prompt turn rendered with an overflow loader');
    const button = pmakeElement.findByClass(turn, 'conversation-overflow-load');
    assert.ok(button, 'the truncated prompt exposes a load-full-content action');

    S._fetchImpl = async () => ({
      ok: true,
      json: async () => ({ message: { role: 'user', text: 'the complete original prompt text' } }),
    });
    button.click();
    assert.equal(await pmakeElement.waitFor(() => button.textContent === 'Retry full content'), true,
      'nothing resident to hydrate: the button reports it and stays retryable');
    assert.equal(pmakeElement.findAllByClass(container, 'prompt-turn').length, 1, 'no second turn was minted');
    assert.doesNotMatch(pmakeElement.findByClass(turn, 'prompt-turn-meta').textContent, /No response recorded/);
  });

  // Exactly one [data-turn-key^="setup:"] element exists, it is the first
  // child, and it is absent when it has no items.
  // A window projection is the
  // real reconcile path (_reconcileConversationPageDomLegacy, driven by
  // _conversationTopLevelKey's data-turn-key identity) that re-renders a
  // page of records into a DETACHED staged tree and reconciles it into the
  // live container WITHOUT a full clear — the setup singleton must reconcile
  // onto the SAME node every time, never mint a second one.
  S.test('the same records projected three times through window reconcile still yield exactly one setup turn, first child', () => {
    const sid = 'sess-ac3d-setup-singleton';
    const records = [
      { type: 'system', data: { text: 'Project context: /workspace/project is trusted.', parentUuid: 'sys-1' }, timestamp: 'T0' },
      { type: 'summary', data: { text: '', parentUuid: 'sys-2' }, timestamp: 'T0.5' },
      { type: 'user', data: { text: 'Fix the visible conversation log.', parentUuid: 'u-real' }, timestamp: 'T1' },
      { type: 'assistant', data: { text: 'On it.', parentUuid: 'a-real' }, timestamp: 'T2' },
    ];
    const container = pmakeElement.makeElement('div');
    container.dataset.sessionId = sid;
    container.dataset.turnMode = 'conversation';

    for (let projection = 1; projection <= 3; projection++) {
      const staged = pmakeElement.makeElement('div');
      staged.dataset.sessionId = sid;
      staged.dataset.turnMode = 'conversation';
      S.SV.populateConversationView(staged, records);
      S.SV._reconcileConversationPageDomLegacy(container, staged);

      const setupTurns = pmakeElement.findAllByClass(container, 'setup-turn');
      assert.equal(setupTurns.length, 1, `projection ${projection}: exactly one setup group`);
      const keyed = container.children.filter((c) => String(c.dataset?.turnKey || '').indexOf('setup:') === 0);
      assert.equal(keyed.length, 1, `projection ${projection}: exactly one [data-turn-key^="setup:"]`);
      assert.equal(container.children[0], keyed[0], `projection ${projection}: the setup group is the first child`);
    }
  });

  S.test('a setup group with no items is absent — no data-turn-key^="setup:" node appears', () => {
    const sid = 'sess-ac3d-setup-absent';
    const records = [
      { type: 'user', data: { text: 'Straight into a prompt, no setup material.', parentUuid: 'u-only' }, timestamp: 'T1' },
      { type: 'assistant', data: { text: 'Sure.', parentUuid: 'a-only' }, timestamp: 'T2' },
    ];
    const container = pmakeElement.makeElement('div');
    container.dataset.sessionId = sid;
    container.dataset.turnMode = 'conversation';
    const staged = pmakeElement.makeElement('div');
    staged.dataset.sessionId = sid;
    staged.dataset.turnMode = 'conversation';
    S.SV.populateConversationView(staged, records);
    S.SV._reconcileConversationPageDomLegacy(container, staged);

    const keyed = container.children.filter((c) => String(c.dataset?.turnKey || '').indexOf('setup:') === 0);
    assert.equal(keyed.length, 0, 'no setup group when there is no pre-prompt material');
  });

  // The status badge and the separate
  // _refreshLatestPromptTurnStatus recency mechanism both used to render
  // their own "Running" text on the latest live turn — a double chip. The
  // status badge now owns "Running"; the recency mechanism only ever adds
  // "Latest" (never its own "Running").
  S.test('a running latest turn shows exactly one "Running" badge, not a duplicate recency chip', () => {
    const sid = 'sess-live-prompt-running-single-badge';
    const container = pmakeElement.mkContainer(sid);
    globalThis.state = { sessions: new Map([[sid, { _streamStatus: 'running' }]]) };
    globalThis.getSessionStatus = () => ({ cls: 'running' });
    S._fetchImpl = async () => ({ ok: true, json: async () => [] });
    S.SV.handleStreamMessage({ type: 'stream-init', ctmSessionId: sid, events: [] });
    return S.SV._streamState._priming.get(sid).then(async () => {
      S.SV.handleStreamMessage({
        type: 'stream-event', ctmSessionId: sid,
        data: { type: 'user', text: 'Live prompt, single badge check', parentUuid: 'u-live-single' }, timestamp: 'T1',
      });
      await pmakeElement.settleProjection(sid);
      const turn = pmakeElement.findByClass(container, 'prompt-turn');
      assert.ok(turn, 'prompt turn rendered');
      const meta = pmakeElement.findByClass(turn, 'prompt-turn-meta');
      // The status badge is written via meta.innerHTML (MR.refreshPromptTurnMeta
      // → _turnBadgesHtml); the ONLY real appendChild/insertBefore-ed DOM node
      // on this row is the separate recency badge (_refreshLatestPromptTurnStatus).
      // RULING: the recency mechanism must never add its own "Running" badge —
      // that text belongs solely to the status badge.
      const recencyRunningBadges = meta.children.filter((el) => (el.textContent || '').includes('Running'));
      assert.equal(recencyRunningBadges.length, 0, 'the recency mechanism never adds its own "Running" badge');
      assert.match(meta.textContent || '', /Running/, 'the status badge still shows Running');
      assert.doesNotMatch(meta.textContent || '', /Latest/, 'a running latest turn never shows a separate "Latest" recency chip either');
    });
  });

  // A window detached from the tail (newer turns exist) never shows Running on its last RESIDENT card.
  S.test('a detached window shows no Running pill on its last resident card', async () => {
    const sid = 'sess-detached-running-pill';
    const container = pmakeElement.mkContainer(sid);
    globalThis.state = { sessions: new Map([[sid, { _streamStatus: 'running' }]]) };
    globalThis.getSessionStatus = () => ({ cls: 'running' });
    S._fetchImpl = async () => {
      const body = pmakeElement.toV4Body([
        { role: 'user', text: 'Old prompt', parentUuid: 'd-u1', timestamp: '2026-01-01T00:00:00Z' },
        { role: 'assistant', text: 'Old reply', parentUuid: 'd-a1', timestamp: '2026-01-01T00:00:01Z' },
      ]);
      return { ok: true, json: async () => ({ ...body, hasNewer: true }) };
    };
    S.SV.handleStreamMessage({ type: 'stream-init', ctmSessionId: sid, events: [] });
    await S.SV._streamState._priming.get(sid);
    await pmakeElement.settleProjection(sid);
    const turn = pmakeElement.findByClass(container, 'prompt-turn');
    assert.ok(turn, 'the resident card rendered');
    const meta = pmakeElement.findByClass(turn, 'prompt-turn-meta');
    assert.doesNotMatch(meta.textContent || '', /Running/, 'not the newest turn: no Running pill');
    assert.doesNotMatch(meta.textContent || '', /Latest/, 'not the newest turn: no Latest chip');
    assert.ok(!(turn.className || '').includes('running-prompt-turn'));
  });

  S.test('live stream-events follow bottom based on the pre-update viewport', async () => {
    const sid = 'sess-scroll-bottom';
    const container = pmakeElement.mkContainer(sid);
    container.dataset.turnMode = 'conversation';
    container.clientHeight = 100;
    container.scrollHeight = 1000;
    container.scrollTop = 810; // 90px from bottom before append, still user-pinned.

    S.SV._streamState._primed.set(sid, true);
    S.SV._streamState._primedTarget.set(sid, container);
    S.SV._conversationController(sid, container).activate(S.SV._ensureConversationWindowStructure(container));
    // (activating builds the scroller structure, which grows the shim's scrollHeight)
    container.scrollHeight = 1000;
    container.scrollTop = 810;
    S.SV._applyStreamEvent(sid, container, {
      type: 'stream-event',
      ctmSessionId: sid,
      data: { type: 'assistant', text: 'New live answer', parentUuid: 'scroll-a1' },
      timestamp: 'T1',
    });
    await pmakeElement.settleProjection(sid);

    assert.strictEqual(container.scrollTop, container.scrollHeight);
  });

  S.test('live stream-events preserve scroll position when the user is reading older content', async () => {
    const sid = 'sess-scroll-read';
    const container = pmakeElement.mkContainer(sid);
    container.dataset.turnMode = 'conversation';
    container.clientHeight = 100;
    container.scrollHeight = 1000;
    container.scrollTop = 200;

    S.SV._streamState._primed.set(sid, true);
    S.SV._streamState._primedTarget.set(sid, container);
    S.SV._conversationController(sid, container).activate(S.SV._ensureConversationWindowStructure(container));
    container.scrollHeight = 1000;
    container.scrollTop = 200;
    S.SV._applyStreamEvent(sid, container, {
      type: 'stream-event',
      ctmSessionId: sid,
      data: { type: 'assistant', text: 'Background live answer', parentUuid: 'scroll-a2' },
      timestamp: 'T1',
    });
    await pmakeElement.settleProjection(sid);

    assert.strictEqual(container.scrollTop, 200);
  });

  // An EMPTY conversation as the real server actually reports it. The client always requests
  // `conversationContract=3` (public/js/stream-view.js `_fetchConversationPage`) and the server
  // answers 2 or 3 -- never 1 -- so a bare `[]` is a LEGACY (contractVersion 1) body no production
  // response has any more. That matters since a degraded conversation page never
  // renders or latches as empty: only `coverage.authoritative === true` may render the
  // "No transcript messages found" copy, and normalizeConversationPage force-clears `authoritative`
  // for any legacy page (conversation-page-contract.js: `authoritative: !legacy && ...`). A bare
  // array therefore can never prove authority. This fixture carries a VALID v3 coverage proof for
  // zero rows -- proofVersion 1, covered+excluded+residual === sourceRowCount === 0,
  // visibleRecordCount === records.length === 0 -- with result.status 'ready', which is exactly
  // what makes an empty page authoritative.
  function emptyAuthoritativeConversationPage(sessionId) {
    return {
      contractVersion: 3,
      timeline: { id: `session:${sessionId}:rows-v3`, contentEpoch: 0, rangeEpoch: 0 },
      rowHwm: { contentEpoch: 0, rangeEpoch: 0, durableRowCount: 0, maxMessageIndex: -1 },
      records: [],
      page: {
        direction: 'latest', mode: 'turns', proofVersion: 1,
        sourceRowCount: 0, visibleRecordCount: 0,
        coveredSourceRowCount: 0, excludedSourceRowCount: 0, residualSourceRowCount: 0,
        hasOlder: false, hasNewer: false,
      },
      result: { status: 'ready' },
    };
  }

  S.test('empty cache → prime finishes, stream-events still populate', async () => {
    const sid = 'sess-6';
    const container = pmakeElement.mkContainer(sid);
    S._fetchImpl = async () => ({ ok: true, json: async () => emptyAuthoritativeConversationPage(sid) });
    S.SV.handleStreamMessage({ type: 'stream-init', ctmSessionId: sid, events: [] });
    await S.SV._streamState._priming.get(sid);
    // A stream-init carrying zero events proves nothing about coverage, so it renders
    // the transient loading state rather than the empty copy. Authority arrives with the HTTP
    // page; drive that prime explicitly instead of asserting on the pre-proof frame.
    await S.SV._primeConversationView(sid, container, { force: true, fresh: true });
    assert.ok(pmakeElement.findByClass(container, 'conversation-state-empty'));
    assert.match(pmakeElement.surfaceText(container), /No transcript/);
    S.SV.handleStreamMessage({
      type: 'stream-event', ctmSessionId: sid,
      data: { type: 'assistant', text: 'Post-empty-prime turn', parentUuid: 'a-1' }, timestamp: 'T1',
    });
    await pmakeElement.waitFor(() => pmakeElement.countByRole(container, 'assistant') === 1);
    assert.strictEqual(pmakeElement.findAllByClass(container, 'prompt-turn').length, 1);
    assert.strictEqual(pmakeElement.countByRole(container, 'assistant'), 1);
  });

  S.test('re-prime replaces prior empty state with loading feedback', async () => {
    const sid = 'sess-empty-reprime-loading';
    const container = pmakeElement.mkContainer(sid);
    S._fetchImpl = async () => ({ ok: true, json: async () => emptyAuthoritativeConversationPage(sid) });

    await S.SV._primeConversationView(sid, container);
    assert.match(pmakeElement.surfaceText(container), /No transcript/);
    assert.strictEqual(container.getAttribute('aria-busy'), 'false');

    S.SV._resetPrimingState(sid);
    let resolveFetch;
    S._fetchImpl = async () => new Promise((resolve) => { resolveFetch = resolve; });
    const prime = S.SV._primeConversationView(sid, container);

    assert.doesNotMatch(pmakeElement.surfaceText(container), /No transcript/);
    assert.match(pmakeElement.surfaceText(container), /Loading conversation/);
    assert.strictEqual(container.getAttribute('aria-busy'), 'true');

    resolveFetch({ ok: true, json: async () => [
      { role: 'user', text: 'Reprime prompt', parentUuid: 'reprime-user', timestamp: 'T1' },
    ]});
    await prime;

    assert.strictEqual(pmakeElement.findByClass(container, 'conversation-state-loading'), null);
    assert.ok(pmakeElement.rowByParent(container, 'reprime-user'));
    assert.strictEqual(container.getAttribute('aria-busy'), 'false');
  });

  S.test('Conversation prime tries CTM id first, then known agent id fallback', async () => {
    const sid = 'ctm-session-id';
    const agent = '5e55a136-5e55-70f4-8c87-83a24e011b9f';
    const container = pmakeElement.mkContainer(sid);
    globalThis.state = { sessions: new Map([[sid, { meta: { cmd: 'codex', agentSessionId: agent } }]]) };

    const urls = [];
    S._fetchImpl = async (url) => {
      urls.push(String(url));
      const parsed = new URL(String(url), 'http://ctm.example');
      return {
        ok: true,
        json: async () => parsed.searchParams.get('id') === agent
          ? [{ role: 'user', text: 'Agent prompt', timestamp: 'T1' }]
          : [],
      };
    };

    await S.SV._primeConversationView(sid, container);
    assert.ok(urls.length >= 2);
    const firstUrl = new URL(urls[0], 'http://ctm.example');
    const secondUrl = new URL(urls[1], 'http://ctm.example');
    assert.strictEqual(firstUrl.searchParams.get('id'), sid);
    assert.strictEqual(secondUrl.searchParams.get('id'), agent);
    assert.strictEqual(firstUrl.searchParams.get('conversationContract'), '4');
    assert.strictEqual(secondUrl.searchParams.get('compact'), null, 'v4 has no compact/mode/offset parameters');
    assert.strictEqual(pmakeElement.countByRole(container, 'user'), 1);
  });

  S.test('forced Conversation prime refetches the first page with nocache', async () => {
    const sid = 'sess-force-refresh';
    const container = pmakeElement.mkContainer(sid);
    const urls = [];
    let phase = 'old';
    S._fetchImpl = async (url) => {
      urls.push(String(url));
      return {
        ok: true,
        json: async () => [
          {
            id: 'stable-prompt',
            role: 'user',
            text: phase === 'old' ? 'Old prompt' : 'Fresh prompt',
            parentUuid: 'stable-parent',
            timestamp: 'T1',
          },
        ],
      };
    };

    await S.SV._primeConversationView(sid, container);
    assert.match(container.textContent, /Old prompt/);

    phase = 'fresh';
    await S.SV._primeConversationView(sid, container, { force: true, fresh: true });

    assert.match(container.textContent, /Fresh prompt/);
    assert.doesNotMatch(container.textContent, /Old prompt/);
    assert.strictEqual(pmakeElement.countByRole(container, 'user'), 1);
    assert.strictEqual(urls.length, 2);
    const first = new URL(urls[0], 'http://ctm.example');
    const second = new URL(urls[1], 'http://ctm.example');
    assert.strictEqual(first.searchParams.get('nocache'), null);
    assert.strictEqual(second.searchParams.get('nocache'), '1');
    assert.strictEqual(first.searchParams.get('conversationContract'), '4');
    assert.strictEqual(second.searchParams.get('conversationContract'), '4');
  });

  S.test('session image manifest repair forces a fresh visible Conversation prime', async () => {
    const sid = 'sess-image-ref-repair';
    const container = pmakeElement.mkContainer(sid);
    const urls = [];
    S._fetchImpl = async (url) => {
      urls.push(String(url));
      return {
        ok: true,
        json: async () => [
          { role: 'user', text: 'Prompt with [Image #1]', parentUuid: 'image-prompt', timestamp: 'T1' },
        ],
      };
    };

    await S.SV._primeConversationView(sid, container);
    S.SV.handleStreamMessage({ type: 'session-image-refs-updated', ctmSessionId: sid });
    const refresh = S.SV._streamState._priming.get(sid);
    assert.ok(refresh, 'repair push starts a visible Conversation re-prime');
    await refresh;

    assert.strictEqual(urls.length, 2);
    assert.strictEqual(new URL(urls[1], 'http://ctm.example').searchParams.get('nocache'), '1');
  });

  S.test('background revalidation preserves rendered rows and scroll until the new HWM commits', async () => {
    const sid = 'sess-swr-refresh';
    const container = pmakeElement.mkContainer(sid);
    S._fetchImpl = async () => ({ ok: true, json: async () => ({
      messages: [
        { id: 'u-1', role: 'user', text: 'Stable prompt', parentUuid: 'u-old', timestamp: 'T1' },
        { id: 'a-1', role: 'assistant', text: 'Old answer', parentUuid: 'a-old', timestamp: 'T2' },
      ],
      rowHwm: { rowCount: 2, maxRowId: 2, maxMessageIndex: 1, rowMaxTimestamp: 'T2' },
    }) });
    await S.SV._primeConversationView(sid, container);
    container.scrollHeight = 1000;
    container.clientHeight = 300;
    container.scrollTop = 200;

    let resolveFetch;
    S._fetchImpl = async () => new Promise((resolve) => { resolveFetch = resolve; });
    const refresh = S.SV._primeConversationView(sid, container, {
      force: true,
      fresh: true,
      requestedHwm: { rowCount: 3, maxRowId: 3, maxMessageIndex: 2, rowMaxTimestamp: 'T3' },
    });

    assert.ok(pmakeElement.rowByParent(container, 'a-old'), 'old page remains visible during revalidation');
    assert.strictEqual(pmakeElement.findByClass(container, 'conversation-state-loading'), null, 'non-empty refresh never flashes loading');
    assert.strictEqual(container.scrollTop, 200);

    resolveFetch({ ok: true, json: async () => ({
      // v4 serves WHOLE turns: the turn now carries both answers, folded.
      messages: [
        { id: 'u-1', role: 'user', text: 'Stable prompt', parentUuid: 'u-new', timestamp: 'T1' },
        { id: 'a-1', role: 'assistant', text: 'Old answer', parentUuid: 'a-old', timestamp: 'T2' },
        { id: 'a-2', role: 'assistant', text: 'Final summary', parentUuid: 'a-new', timestamp: 'T3' },
      ],
      rowHwm: { rowCount: 3, maxRowId: 3, maxMessageIndex: 2, rowMaxTimestamp: 'T3' },
    }) });
    await refresh;

    assert.ok(pmakeElement.rowByParent(container, 'a-new'), 'new final summary is added');
    assert.ok(pmakeElement.rowByParent(container, 'a-old'), 'the re-served turn still carries its older answer');
    assert.strictEqual(container.scrollTop, 200, 'scroll anchor is restored after reconciliation');
    assert.strictEqual(container.dataset.syncing, '0');
  });

  S.test('_resetPrimingState allows re-priming after tab close/reopen', async () => {
    const sid = 'sess-7';
    const container = pmakeElement.mkContainer(sid);
    S._fetchImpl = async () => ({ ok: true, json: async () => [
      { role: 'user', text: 'Msg 1', parentUuid: 'u1', timestamp: 'T1' },
    ]});
    S.SV.handleStreamMessage({ type: 'stream-init', ctmSessionId: sid, events: [] });
    await S.SV._streamState._priming.get(sid);
    assert.strictEqual(S.SV._streamState._primed.get(sid), true);
    S.SV._resetPrimingState(sid);
    assert.strictEqual(S.SV._streamState._primed.get(sid), undefined);
    assert.strictEqual(S.SV._conversationTimelineDiagnostics(sid), null);
  });

  S.test('refreshStreamSubscriptionForSession resubscribes and reprimes an open Conversation tab', async () => {
    const sid = 'sess-agent-relink';
    const container = pmakeElement.mkContainer(sid);
    const sent = [];
    const messageUrls = [];
    globalThis.window._ws = {
      readyState: 1,
      send(payload) { sent.push(JSON.parse(payload)); },
    };
    S.SV._streamState.activeView.set(sid, 'conversation');
    S.SV._streamState._primed.set(sid, true);
    S.SV._streamState._primedTarget.set(sid, container);
    S._fetchImpl = async (url) => {
      const value = String(url);
      if (value.includes('/api/stream/status')) {
        return { ok: true, json: async () => ({ sessions: [] }) };
      }
      messageUrls.push(value);
      return { ok: true, json: async () => [
      { role: 'user', text: 'Re-linked agent prompt', parentUuid: 'u-relink', timestamp: 'T1' },
      ]};
    };

    assert.strictEqual(S.SV.refreshStreamSubscriptionForSession(sid), true);
    assert.deepStrictEqual(sent, [{ type: 'subscribe-stream', sessionId: sid }]);
    await S.SV._streamState._priming.get(sid);
    assert.strictEqual(S.SV._streamState._primed.get(sid), true);
    assert.ok(pmakeElement.rowByParent(container, 'u-relink'), 'conversation view was reprime-populated');
    assert.strictEqual(messageUrls.length, 1);
    assert.strictEqual(new URL(messageUrls[0], 'http://ctm.example').searchParams.get('nocache'), null);
  });

  S.test('re-primes a recreated empty conversation view for an already-primed session', async () => {
    const sid = 'sess-recreated-view';
    const first = pmakeElement.mkContainer(sid);
    let phase = 'first';
    S._fetchImpl = async () => ({ ok: true, json: async () => [
      { role: 'user', text: phase === 'first' ? 'Original DOM prompt' : 'Recreated DOM prompt', parentUuid: phase, timestamp: 'T1' },
    ]});

    await S.SV._primeConversationView(sid, first);
    assert.strictEqual(S.SV._streamState._primed.get(sid), true);
    assert.ok(pmakeElement.rowByParent(first, 'first'), 'first DOM target was populated');

    S.fakeDocument.body.removeChild(first);
    const second = pmakeElement.mkContainer(sid);
    phase = 'second';
    await S.SV._primeConversationView(sid, second);

    assert.ok(pmakeElement.rowByParent(second, 'second'), 'recreated DOM target was populated');
    assert.strictEqual(S.SV._streamState._primedTarget.get(sid), second);
  });

  S.test('stale in-flight prime cannot mark a recreated conversation view as primed', async () => {
    const sid = 'sess-recreated-inflight';
    const first = pmakeElement.mkContainer(sid);
    const fetches = [];
    S._fetchImpl = async () => new Promise((resolve) => { fetches.push(resolve); });

    const firstPrime = S.SV._primeConversationView(sid, first);
    assert.strictEqual(S.SV._streamState._primingTarget.get(sid), first);

    S.fakeDocument.body.removeChild(first);
    const second = pmakeElement.mkContainer(sid);
    const secondPrime = S.SV._primeConversationView(sid, second);
    assert.strictEqual(S.SV._streamState._primingTarget.get(sid), second);
    assert.notStrictEqual(firstPrime, secondPrime);

    fetches[1]({ ok: true, json: async () => [
      { role: 'user', text: 'Fresh recreated view', parentUuid: 'fresh', timestamp: 'T2' },
    ]});
    await secondPrime;
    assert.ok(pmakeElement.rowByParent(second, 'fresh'), 'fresh recreated view was populated');
    assert.strictEqual(S.SV._streamState._primedTarget.get(sid), second);

    fetches[0]({ ok: true, json: async () => [
      { role: 'user', text: 'Stale detached view', parentUuid: 'stale', timestamp: 'T1' },
    ]});
    await firstPrime;
    assert.strictEqual(S.SV._streamState._primedTarget.get(sid), second);
    assert.strictEqual(pmakeElement.rowByParent(second, 'stale'), null);
  });

  S.test('document hide during an in-flight prime performs no hidden DOM commit', async () => {
    const sid = 'sess-hide-inflight';
    const container = pmakeElement.mkContainer(sid);
    let resolveFetch;
    S._fetchImpl = async () => new Promise(resolve => { resolveFetch = resolve; });
    const prime = S.SV._primeConversationView(sid, container);
    S.fakeDocument.hidden = true;
    S.fakeDocument.visibilityState = 'hidden';
    S.SV._handleConversationDocumentVisibilityChange();
    resolveFetch({ ok: true, json: async () => ({ messages: [
      { role: 'user', text: 'Must stay hidden', parentUuid: 'hidden-row', timestamp: 'T1' },
    ], total: 1, has_more: false }) });
    await prime;
    assert.equal(pmakeElement.rowByParent(container, 'hidden-row'), null);
    assert.equal(S.SV._streamState._primed.has(sid), false);
    const diagnostics = S.SV._conversationTimelineDiagnostics(sid);
    assert.equal(diagnostics.lifecycle, 'suspended');
    assert.equal(diagnostics.refreshDebt.reason, 'document-hidden');
    assert.equal(diagnostics.refreshTimerArmed, false);
  });

  S.test('large stream-init.events payload is replayed after HTTP prime, not instead of it', async () => {
    const sid = 'sess-8';
    const container = pmakeElement.mkContainer(sid);
    S._fetchImpl = async () => ({ ok: true, json: async () => [
      { role: 'user', text: 'Primed', parentUuid: 'u1', timestamp: 'T0' },
    ]});
    // Large ring payload — the old bug rendered only this ring and lost history.
    // The fixed behavior keeps the HTTP-primed prompt and adds ring deltas below it.
    const ringEvents = Array.from({ length: 100 }, (_, i) => ({
      type: 'assistant', data: { text: 'ring' + i, parentUuid: 'r' + i }, timestamp: 'T' + (i + 1),
    }));
    S.SV.handleStreamMessage({ type: 'stream-init', ctmSessionId: sid, events: ringEvents });
    await S.SV._streamState._priming.get(sid);
    assert.ok(pmakeElement.rowByParent(container, 'u1'), 'HTTP-primed prompt remains rendered');
    await pmakeElement.settleProjection(sid);
    assert.match(container.textContent, /ring99/, 'last ring event is rendered');
    assert.strictEqual(pmakeElement.countByRole(container, 'user'), 1);
    // 100 live assistant rows fold into the primed turn's ONE continuous answer.
    assert.strictEqual(pmakeElement.countByRole(container, 'assistant'), 1);
  });
});