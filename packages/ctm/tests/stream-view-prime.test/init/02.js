'use strict';
const S = require('../state');
const pmakeElement = require('../parts/01-make-element');
const assert = require('node:assert');
const path = require('path');



// ── Test helpers ──────────────────────────────────────────────────────
// @test-inputs: ../../../public/css/app.css
S.describe('older-history lane and scroller shape', () => {
  S.beforeEach(() => { pmakeElement.resetState(); });

  // A contract-v4 page for the fake server: the rows fold into whole turns (`toV4Body`), and a
  // non-null `olderCursor` means the server's verdict is hasOlder:true.
  function olderPageBody({ messages, olderCursor }) {
    return pmakeElement.toV4Body({
      contractVersion: 3, records: messages, page: { hasOlder: !!olderCursor },
      rowHwm: { maxRowId: 3 }, result: { status: 'ready' },
    });
  }

  // No phantom spacer, chrome outside the scroller, sentinel+placeholder
  // as the first two children of the turn list, first content child is a turn.
  S.test('the scroller has no gap spacer, the chrome is a sibling above it, and the lane owns the first two children', async () => {
    const sid = 'sess-lane-shape';
    const container = S.SV.createConversationView(sid);
    S.fakeDocument.body.appendChild(container);
    S._fetchImpl = async () => ({ ok: true, status: 200, headers: { get() { return null; } },
      json: async () => olderPageBody({
        messages: [{ id: 'recent', role: 'user', text: 'Recent prompt', historyIndex: 2 }],
        rangeCursor: 'latest', olderCursor: 'older-20', kind: 'latest-turns',
      }) });

    await S.SV._primeConversationView(sid, container);
    const structure = container._ctmConversationStructure;

    assert.equal(pmakeElement.findByClass(container, 'conversation-gap'), null, 'the estimated-height spacer is deleted');
    assert.equal(pmakeElement.findByClass(container, 'conversation-status-slot'), null, 'the in-scroller status slot is deleted');
    assert.equal(structure.beforeGap, undefined);
    assert.equal(structure.afterGap, undefined);
    assert.equal(structure.statusSlot, undefined);

    const chrome = container._ctmConversationChrome;
    assert.ok(chrome, 'the chrome node exists');
    assert.equal(chrome.className, 'conversation-chrome');
    const siblings = S.fakeDocument.body.children;
    assert.equal(
      siblings.indexOf(chrome) + 1,
      siblings.indexOf(container),
      'the chrome is the immediate sibling ABOVE the scroller',
    );

    assert.equal(structure.turnList.children[0], structure.olderSentinel);
    assert.equal(structure.turnList.children[1], structure.olderPlaceholder);
    assert.equal(structure.olderPlaceholder.hidden, true, 'the placeholder is hidden while idle');
    const firstContent = structure.turnList.children[2];
    assert.ok(firstContent, 'the first content child is a rendered turn, not a spacer');
    assert.ok(String(firstContent.className).includes('prompt-turn'));
  });

  // One lane, four states (idle | loading | failed | end). A transport failure lands in `failed`
  // with the exact chrome banner copy; the banner's Retry re-requests; success clears it.
  S.test('a failed older page renders the chrome Retry banner and Retry recovers', async () => {
    const sid = 'sess-lane-failure';
    const container = S.SV.createConversationView(sid);
    S.fakeDocument.body.appendChild(container);
    let attempt = 0;
    S._fetchImpl = async (url) => {
      const parsed = new URL(String(url), 'http://localhost');
      const before = parsed.searchParams.get('before');
      if (!before) {
        return { ok: true, status: 200, headers: { get() { return null; } },
          json: async () => olderPageBody({
            messages: [{ id: 'recent', role: 'user', text: 'Recent prompt', historyIndex: 2 }],
            olderCursor: 'older-20',
          }) };
      }
      attempt += 1;
      if (attempt === 1) {
        return { ok: false, status: 500, headers: { get() { return null; } }, json: async () => ({}) };
      }
      return { ok: true, status: 200, headers: { get() { return null; } },
        json: async () => olderPageBody({
          messages: [{ id: 'oldest', role: 'user', text: 'Oldest prompt', historyIndex: 0 }],
          olderCursor: null,
        }) };
    };

    await S.SV._primeConversationView(sid, container);
    const lane = S.SV._conversationOlderLane(sid, container);
    assert.ok(lane, 'the surface owns exactly one older-history lane');
    assert.equal(lane.state, 'idle');

    const failed = await lane.request();
    assert.deepEqual([failed.failed, failed.reason, failed.retryable], [true, 'error', true]);
    assert.equal(lane.state, 'failed');
    assert.equal(container.dataset.historyState, 'older-failed',
      'the failure is the ONE conversation-level older state');
    const banner = pmakeElement.findByClass(container._ctmConversationChrome, 'conversation-older-failed-banner');
    assert.ok(banner, 'the failure banner renders in the chrome, never inside the scroller');
    assert.match(banner.textContent, /Older history could not be loaded/);
    const retry = pmakeElement.findByClass(container._ctmConversationChrome, 'conversation-older-failed-retry');
    assert.equal(retry.textContent, 'Retry');

    const recovered = await lane.retry();
    assert.deepEqual(recovered, { applied: true });
    assert.equal(lane.state, 'end', 'the page that carried hasOlder:false ended the lane');
    assert.equal(attempt, 2, 'Retry issued exactly one more request');
    assert.equal(banner.parentNode, null,
      'a successful page REMOVES the banner (hiding it would leave the chrome non-:empty)');
    assert.equal(pmakeElement.findAllByClass(container._ctmConversationChrome, 'conversation-older-failed-banner').length, 0);
    assert.equal(container._ctmConversationStructure.olderPlaceholder.hidden, true);
    assert.ok(pmakeElement.surfaceText(container).includes('Oldest prompt'));
  });

  // The lane is the single owner of "one request at a time" — the
  // `_ctmOlderLoadPromise` / `_ctmOlderLoadBlocked` / auto-chain flags are gone.
  // `.conversation-chrome { display:flex }` beats the UA
  // `[hidden]` rule and this sheet has no global `[hidden] { display:none }`,
  // so without an explicit rule the `chrome.hidden = true` written when the
  // surface is hidden is INERT - the skeleton/banner/chip stay pinned above the
  // TERMINAL view.
  S.test('the chrome CSS has an explicit [hidden] rule, so hiding the surface really hides it', async () => {
    const fs = require('fs');
    const css = fs.readFileSync(path.resolve(S.__dirname, '../public/css/app.css'), 'utf8');
    assert.match(css, /\.conversation-chrome\[hidden\]\s*\{[^}]*display:\s*none/,
      'app.css must carry `.conversation-chrome[hidden] { display: none }`');

    const sid = 'sess-chrome-hidden';
    const container = S.SV.createConversationView(sid);
    S.fakeDocument.body.appendChild(container);
    S._fetchImpl = async () => ({ ok: true, status: 200, headers: { get() { return null; } },
      json: async () => olderPageBody({
        messages: [{ id: 'recent', role: 'user', text: 'Recent prompt', historyIndex: 2 }],
        rangeCursor: 'latest', olderCursor: null, kind: 'latest-turns',
      }) });
    await S.SV._primeConversationView(sid, container);
    const chrome = container._ctmConversationChrome;
    assert.ok(chrome);
    assert.equal(chrome.hidden, false);

    S.SV.setConversationSurfaceVisible(sid, container, false);
    assert.equal(chrome.hidden, true, 'hiding the surface hides the chrome with it');
    assert.equal(
      pmakeElement.findAllByClass(chrome, 'conversation-state').length
        + pmakeElement.findAllByClass(chrome, 'conversation-history-banner').length
        + pmakeElement.findAllByClass(chrome, 'conversation-older-failed-banner').length,
      0,
      'and it carries no visible status while hidden',
    );
  });

  // The chrome follows the conversation surface from birth: a surface hidden since creation
  // (Term mode, Conv never shown) must never mount a visible chip above the terminal view.
  S.test('a syncing chip is never born visible for a surface hidden since creation', () => {
    const sid = 'sess-chip-hidden-from-birth';
    const container = S.SV.createConversationView(sid);
    S.fakeDocument.body.appendChild(container);
    container.style.display = 'none';

    S.SV._setConversationSyncing(container, true);
    const chrome = container._ctmConversationChrome;
    assert.equal(container.dataset.syncing, '1', 'the hidden surface records the syncing state');
    assert.equal(pmakeElement.findAllByClass(S.fakeDocument.body, 'conversation-syncing-chip').length, 0,
      'no chip is mounted for a hidden surface');
    if (chrome) assert.equal(pmakeElement.findAllByClass(chrome, 'conversation-syncing-chip').length, 0);

    // The fake DOM does not parse `style.cssText`, so build the birth explicitly: a chrome
    // created for a display:none surface is born hidden.
    const born = pmakeElement.mkContainer('sess-chip-born-hidden');
    born.style.display = 'none';
    const bornChrome = S.SV._ensureConversationChrome(born);
    assert.equal(bornChrome.hidden, true, 'chrome born hidden with a hidden surface');
  });

  S.test('showing the surface un-hides the chrome and mounts the pending chip', () => {
    const sid = 'sess-chip-shown-later';
    const container = S.SV.createConversationView(sid);
    S.fakeDocument.body.appendChild(container);
    container.style.display = 'none';
    S.SV._setConversationSyncing(container, true);

    S.SV.setConversationSurfaceVisible(sid, container, true, { prime: false });
    const chrome = container._ctmConversationChrome;
    assert.ok(chrome);
    assert.equal(chrome.hidden, false);
    assert.equal(pmakeElement.findAllByClass(chrome, 'conversation-syncing-chip').length, 1,
      'the pending syncing state becomes a real chip on show');
  });

  S.test('a shown surface mounts the chip on true and removes it on false', () => {
    const sid = 'sess-chip-shown';
    const container = S.SV.createConversationView(sid);
    S.fakeDocument.body.appendChild(container);
    container.style.display = 'flex';

    S.SV._setConversationSyncing(container, true);
    const chrome = container._ctmConversationChrome;
    assert.equal(chrome.hidden, false);
    assert.equal(pmakeElement.findAllByClass(chrome, 'conversation-syncing-chip').length, 1);
    S.SV._setConversationSyncing(container, false);
    assert.equal(pmakeElement.findAllByClass(chrome, 'conversation-syncing-chip').length, 0);
    assert.equal(container.dataset.syncing, '0');
  });

  // On the live path the container IS `.conversation-turn-list`,
  // whose first two children are the lane's sentinel and placeholder. A setup
  // group inserted at firstChild would sit ABOVE the sentinel - the observer
  // target would no longer be at the top and the scroller-shape first-child assertion breaks.
  S.test('an orphan response on an empty turn list puts the setup group BELOW the sentinel', async () => {
    const sid = 'sess-orphan-setup';
    const container = S.SV.createConversationView(sid);
    S.fakeDocument.body.appendChild(container);
    S._fetchImpl = async () => ({ ok: true, status: 200, headers: { get() { return null; } },
      json: async () => olderPageBody({
        messages: [], rangeCursor: 'latest', olderCursor: null, kind: 'latest-turns',
      }) });
    await S.SV._primeConversationView(sid, container);
    const structure = container._ctmConversationStructure;
    S.SV._removeConversationState(container);

    // Review's live tail (the Conv tab folds live rows into its store): an orphan response
    // opens a setup group.
    S.SV._appendReviewLiveEvent(structure.turnList, {
      type: 'stream-event',
      data: { type: 'assistant', text: 'Orphan response with no prompt before it' },
      timestamp: 'T1',
      id: 'orphan-1',
    }, S.SV._defaultTurnCtx(structure.turnList, sid));

    const children = Array.from(structure.turnList.children);
    assert.equal(children[0], structure.olderSentinel, 'the sentinel is still the FIRST child');
    assert.equal(children[1], structure.olderPlaceholder, 'the placeholder is still second');
    assert.ok(String(children[2] && children[2].className || '').includes('setup-turn'),
      'the setup group is the first CONTENT child, below the lane controls');
    assert.equal(children[2].dataset.turnKey, 'setup:' + sid);
  });

  // A live duplicate prompt arriving well after the first (same text, > 5s
  // later) must mint a SECOND turn — two distinct prompts are two turns. The
  // bug was never the 5s dedup window: SV.createConversationView builds the
  // scroller structure EAGERLY, so calling SV.populateConversationView on the
  // `.conversation-view` directly (a pattern several tests/specs use) used to
  // wipe that structure via `textContent = ''` and mint the primed turn as a
  // sibling of the (now-detached) scroller — in a subtree
  // _findDuplicateConversationPromptTurn/coordinator.findNode could never
  // see, so every later live turn looked like the ONLY turn. populateView
  // must resolve to the real turnList so primed and live turns share one tree.
  S.test('a live duplicate prompt >5s after the first mints a SECOND turn on a created surface', async () => {
    const sid = 'sess-live-duplicate-prompt-mints-second-turn';
    const container = S.SV.createConversationView(sid);
    S.fakeDocument.body.appendChild(container);
    const duplicatePrompt = 'example follow-up request: [Image #1]';
    S._fetchImpl = async () => ({ ok: true, json: async () => [
      { role: 'user', text: duplicatePrompt, parentUuid: 'cached-user-prompt', timestamp: '2026-05-23T08:54:33Z' },
      { role: 'assistant', text: 'Cached agent detail remains visible.', parentUuid: 'cached-assistant-detail', timestamp: '2026-05-23T08:54:34Z' },
    ] });
    await S.SV._primeConversationView(sid, container);
    const structure = container._ctmConversationStructure;
    assert.equal(pmakeElement.findAllByClass(structure.turnList, 'prompt-turn').length, 1,
      'the primed turn lands INSIDE turnList, not as a sibling of the scroller');

    // Live user rows arrive stamped by the server.
    S.SV._applyStreamEvent(sid, container, {
      type: 'stream-event', eventType: 'user',
      data: { type: 'user', kind: 'user_prompt', provenance: 'human', text: duplicatePrompt, parentUuid: 'live-user-prompt' },
      timestamp: '2026-05-23T08:54:33Z',
    });
    S.SV._applyStreamEvent(sid, container, {
      type: 'stream-event', eventType: 'assistant',
      data: { type: 'assistant', text: 'Live agent log still appends after duplicate prompt.', parentUuid: 'live-assistant-detail' },
      timestamp: '2026-05-23T08:54:35Z',
    });
    S.SV._applyStreamEvent(sid, container, {
      type: 'stream-event', eventType: 'user',
      data: { type: 'user', kind: 'user_prompt', provenance: 'human', text: duplicatePrompt, parentUuid: 'legitimate-repeat-user' },
      timestamp: '2026-05-23T08:54:43Z',
    });
    await pmakeElement.settleProjection(sid);

    const turns = pmakeElement.findAllByClass(structure.turnList, 'prompt-turn');
    assert.equal(turns.length, 2, 'two distinct prompts (10s apart) are two turns, not a collapsed one');
    assert.equal(turns[0].dataset.turnKey, 'turn:t00000',
      'the FIRST turn keeps the primed prompt\'s identity — the 33s duplicate was fingerprint-dropped, not merged over it');
    assert.match(turns[0].textContent, /Live agent log still appends/,
      'the live assistant row folded into the turn it answers, by turn, not by DOM position');
    assert.match(turns[1].dataset.turnKey, /^turn:live:/, 'the SECOND turn is a provisional store turn for the prompt 10s later');
  });

  // `populateConversationView`
  // resolves to the turnList grandchild but used to blanket-clear it with
  // `textContent = ''`, detaching the older-lane sentinel/placeholder
  // (children 0/1 of the turnList — the lane's "first two children" invariant)
  // so no older-history request could ever fire again on a populated surface.
  S.test('populate leaves the older-lane sentinel/placeholder as turnList children 0/1', async () => {
    const sid = 'sess-populate-keeps-sentinel';
    const container = S.SV.createConversationView(sid);
    S.fakeDocument.body.appendChild(container);
    const structure = container._ctmConversationStructure;
    const sentinelBefore = structure.turnList.children[0];
    const placeholderBefore = structure.turnList.children[1];
    assert.equal(sentinelBefore.className, 'conversation-older-sentinel');
    assert.equal(placeholderBefore.className, 'conversation-older-placeholder');

    S.SV.populateConversationView(container, [
      { type: 'user', data: { text: 'hello' }, timestamp: '2026-05-23T08:54:33Z' },
      { type: 'assistant', data: { text: 'hi there' }, timestamp: '2026-05-23T08:54:34Z' },
    ]);

    assert.equal(structure.turnList.children[0], sentinelBefore,
      'the SAME sentinel node must still be child 0 after populate — a fresh node would orphan the older lane\'s IntersectionObserver target');
    assert.equal(structure.turnList.children[1], placeholderBefore,
      'the SAME placeholder node must still be child 1 after populate');
    assert.equal(pmakeElement.findAllByClass(structure.turnList, 'prompt-turn').length, 1,
      'the primed turn still lands inside the turnList');

    // A second populate (e.g. a re-prime) must not accumulate sentinels/turns.
    S.SV.populateConversationView(container, [
      { type: 'user', data: { text: 'second prime' }, timestamp: '2026-05-23T08:55:00Z' },
    ]);
    assert.equal(pmakeElement.findAllByClass(structure.turnList, 'conversation-older-sentinel').length, 1,
      'a re-populate must not duplicate the sentinel');
    assert.equal(structure.turnList.children[0], sentinelBefore);
    assert.equal(structure.turnList.children[1], placeholderBefore);
    assert.equal(pmakeElement.findAllByClass(structure.turnList, 'prompt-turn').length, 1,
      'the re-populate must clear the PRIOR transcript turn, not accumulate');
  });

  S.test('an empty populate renders the empty state in the chrome, not inside the turnList', async () => {
    const sid = 'sess-populate-empty-state-chrome';
    const container = S.SV.createConversationView(sid);
    S.fakeDocument.body.appendChild(container);
    const structure = container._ctmConversationStructure;

    S.SV.populateConversationView(container, []);

    assert.equal(pmakeElement.findAllByClass(structure.turnList, 'conversation-state').length, 0,
      'the empty state must not render inside the scroller\'s turnList');
    assert.equal(pmakeElement.findAllByClass(container._ctmConversationChrome, 'conversation-state-empty').length, 1,
      'the empty state must be owned by the chrome, outside the scroller');
  });

  S.test('populate scrolls the mounted surface (the real overflow:auto scroller), not the inert turnList', async () => {
    const sid = 'sess-populate-scrolls-real-scroller';
    const container = S.SV.createConversationView(sid);
    S.fakeDocument.body.appendChild(container);
    const structure = container._ctmConversationStructure;
    structure.turnList.scrollTop = 0;
    container.scrollTop = 0;

    S.SV.populateConversationView(container, [
      { type: 'user', data: { text: 'hello' }, timestamp: '2026-05-23T08:54:33Z' },
      { type: 'assistant', data: { text: 'hi there' }, timestamp: '2026-05-23T08:54:34Z' },
    ]);

    assert.equal(container.scrollTop, container.scrollHeight,
      'the mounted `.conversation-view` surface (the real overflow:auto scroller) must be scrolled to bottom');
    assert.equal(structure.turnList.scrollTop, 0,
      'the turnList itself never scrolls in production (it has no overflow) — setting its scrollTop is a no-op the old code relied on by mistake');
  });

  // Loading/error nodes live in the chrome now, so a beacon
  // that scans only the turn list reports "blank" on every slow cold open -
  // exactly while the user IS being told the history is loading.
  S.test('a loading skeleton in the chrome is visible feedback, not a blank conversation', async () => {
    const sid = 'sess-beacon-chrome';
    const container = S.SV.createConversationView(sid);
    S.fakeDocument.body.appendChild(container);

    assert.equal(S.SV._conversationViewLooksBlankForBeacon(container), true,
      'an empty surface with no feedback at all is blank');

    S.SV._renderConversationLoading(container);
    assert.equal(pmakeElement.findAllByClass(container._ctmConversationChrome, 'conversation-state-loading').length, 1);
    assert.equal(pmakeElement.findAllByClass(container._ctmConversationStructure.turnList, 'conversation-state').length, 0);
    assert.equal(S.SV._conversationViewLooksBlankForBeacon(container), false,
      'a skeleton in the chrome is visible feedback - no conversation-blank beacon');

    S.SV._removeConversationState(container);
    assert.equal(S.SV._conversationViewLooksBlankForBeacon(container), true);
  });

  // `historyEdgeStatus` used to be a PERMANENT chrome
  // child (mounted unconditionally at structure-build time, only ever
  // `hidden`), so `.conversation-chrome:empty { display: none }` never fired
  // and the light theme painted a stray 1-2px box-shadow band above an
  // otherwise-empty chrome. It must only be mounted while it has something
  // to show, and removed otherwise.
  S.test('the chrome is truly :empty (no children) with no banners and no history-edge message', async () => {
    const sid = 'sess-chrome-truly-empty';
    const container = S.SV.createConversationView(sid);
    S.fakeDocument.body.appendChild(container);
    const structure = container._ctmConversationStructure;

    // idle: nothing to show (defaults to idle when no presentation is given).
    S.SV._renderConversationHistoryEdge(container);

    assert.equal(structure.chrome.children.length, 0,
      'the chrome must have ZERO children when idle - a hidden-but-mounted node defeats :empty');
    assert.notEqual(structure.historyEdgeStatus.parentNode, structure.chrome,
      'the history-edge node must be detached from the chrome, not just hidden');

    // Now the server says there is history to affirmatively show ("Beginning
    // of conversation") - the node mounts.
    S.SV._renderConversationHistoryEdge(container,
      { state: 'beginning', message: 'Beginning of conversation', visible: true, action: '', severity: 'status' });
    assert.equal(structure.historyEdgeStatus.parentNode, structure.chrome,
      'the history-edge node mounts into the chrome once it has something to show');
    assert.equal(structure.chrome.children.length, 1);

    // And it un-mounts again once there is nothing to show.
    S.SV._renderConversationHistoryEdge(container);
    assert.equal(structure.chrome.children.length, 0,
      'the history-edge node is removed again once idle, not left behind hidden');
  });

  // `readiness.reason === 'rows_behind'` is what turns the
  // affirmative "the provider recorded no response" into the honest
  // import-behind wording. The Review path already derives it; Conversation
  // hardcoded 'in_sync' and therefore made a wrong affirmative claim.
  S.test('an import-behind page badges a response-less turn as import gap, not provider dropped', async () => {
    const sid = 'sess-import-behind';
    const container = S.SV.createConversationView(sid);
    S.fakeDocument.body.appendChild(container);

    assert.equal(S.SV._rememberConversationImportState(container, { readiness: { reason: 'rows_behind' } }),
      'store_behind');
    assert.equal(container.dataset.importState, 'store_behind');

    const events = S.SV._messagesToEvents([
      { id: 'p1', kind: 'user_prompt', provenance: 'human', turnId: 't1', role: 'user',
        text: 'Answered later', historyIndex: 0 },
      { id: 'p2', kind: 'user_prompt', provenance: 'human', turnId: 't2', role: 'user',
        text: 'Latest prompt', historyIndex: 1 },
    ], sid);
    const behind = pmakeElement.makeElement('div');
    behind.dataset.turnMode = 'conversation';
    behind.dataset.sessionId = sid;
    behind.dataset.importState = 'store_behind';
    S.SV.populateConversationView(behind, events);
    const behindTurn = pmakeElement.findAllByClass(behind, 'prompt-turn').find(t => t.dataset.turnKey === 'turn:t1');
    assert.equal(behindTurn._turnState.status, 'no_record');
    assert.equal(behindTurn._turnState.noRecordReason, 'import_gap',
      'rows_behind means the rows have not landed yet, NOT that the provider dropped the answer');

    const synced = pmakeElement.makeElement('div');
    synced.dataset.turnMode = 'conversation';
    synced.dataset.sessionId = sid;
    S.SV.populateConversationView(synced, events);
    const syncedTurn = pmakeElement.findAllByClass(synced, 'prompt-turn').find(t => t.dataset.turnKey === 'turn:t1');
    assert.equal(syncedTurn._turnState.noRecordReason, 'provider_dropped');

    // Production NEVER hands _defaultTurnCtx the
    // `.conversation-view` element — _appendConversationEventToTurns and the
    // replace path both pass the TURN LIST, a descendant. Calling it with the
    // surface (as this test used to) masked a permanently-in_sync live path.
    const turnList = container._ctmConversationStructure.turnList;
    assert.ok(turnList && turnList.parentNode, 'the turn list is a descendant of the surface');
    assert.equal(S.SV._rememberConversationImportState(container, { readiness: { reason: '' } }), 'in_sync');
    assert.equal(S.SV._defaultTurnCtx(turnList, sid).importState, 'in_sync');
    container.dataset.importState = 'store_behind';
    assert.equal(S.SV._defaultTurnCtx(turnList, sid).importState, 'store_behind',
      'the live append path must see the surface import state, not its own empty dataset');
  });

  // A live duplicate
  // prompt (same text, re-delivered with the SAME timestamp as the cached
  // prompt) must merge into the existing turn — but a SECOND, later prompt
  // with the same text and a genuinely different timestamp (a user re-typing
  // the same message) is a DISTINCT turn. `_findDuplicateConversationPromptTurn`
  // dedups on text+timestamp proximity (<=5000ms); a >5000ms gap must mint a
  // new turn, never merge. `populateConversationView` resolves through
  // `_conversationTurnListTarget` to the turnList (a descendant of
  // `.conversation-view`, not `container` itself) — `container` here already
  // IS `_ctmConversationStructure.turnList` via `_ensureConversationWindowStructure`.
  S.test('a live duplicate prompt (same ts) merges; a later repeat (>5s later) mints a second turn', async () => {
    const sid = 'sess-live-duplicate-prompt';
    const container = pmakeElement.mkContainer(sid);
    const duplicatePrompt = 'example follow-up request';
    S._fetchImpl = async () => ({ ok: true, json: async () => [
      { role: 'user', text: duplicatePrompt, parentUuid: 'cached-user-prompt', timestamp: '2026-05-23T08:54:33Z' },
      { role: 'assistant', text: 'Cached agent detail remains visible.', parentUuid: 'cached-assistant-detail', timestamp: '2026-05-23T08:54:34Z' },
    ] });
    await S.SV._primeConversationView(sid, container);
    assert.equal(pmakeElement.findAllByClass(container, 'prompt-turn').length, 1, 'primed history is one turn');

    S.SV._applyStreamEvent(sid, container, {
      type: 'stream-event', eventType: 'user',
      data: { type: 'user', kind: 'user_prompt', provenance: 'human', text: duplicatePrompt, parentUuid: 'live-user-prompt' },
      timestamp: '2026-05-23T08:54:33Z',
    });
    await pmakeElement.settleProjection(sid);
    assert.equal(pmakeElement.findAllByClass(container, 'prompt-turn').length, 1,
      'a re-delivery of the SAME prompt (same ts) merges, does not mint a second turn');

    S.SV._applyStreamEvent(sid, container, {
      type: 'stream-event', eventType: 'assistant',
      data: { type: 'assistant', text: 'Live agent log still appends after duplicate prompt.', parentUuid: 'live-assistant-detail' },
      timestamp: '2026-05-23T08:54:35Z',
    });
    S.SV._applyStreamEvent(sid, container, {
      type: 'stream-event', eventType: 'user',
      data: { type: 'user', kind: 'user_prompt', provenance: 'human', text: duplicatePrompt, parentUuid: 'legitimate-repeat-user' },
      timestamp: '2026-05-23T08:54:43Z',
    });
    await pmakeElement.settleProjection(sid);
    const turns = pmakeElement.findAllByClass(container, 'prompt-turn');
    assert.equal(turns.length, 2,
      'a genuinely later prompt with the same text (>5s gap) mints a SECOND turn, not a merge');
    const promptTexts = turns.map(t => {
      const textEl = pmakeElement.findAllByClass(t, 'msg-text')[0];
      return String(textEl?.textContent || '').trim();
    });
    assert.ok(promptTexts.every(t => t.includes('example follow-up request')),
      'both turns carry the duplicate prompt text');
  });

  // On a REAL page, top-level `readiness` is absent. The v4
  // envelope carries no `readiness` and no `result.reason`; its ONLY "rows behind" signal is
  // `status === 'syncing'` (the route sets it from `freshness.fresh !== true`). Reading only
  // `readiness` would leave every real catching-up page permanently `in_sync`.
  S.test('_fetchConversationPage derives store_behind from the v4 envelope\'s status==="syncing"', async () => {
    const sid = 'sess-v4-syncing-readiness';
    const v4Page = (status) => ({
      contractVersion: 4, status, generation: '2', turns: [], hasOlder: false, hasNewer: false, turnCount: 0,
      rowHwm: { maxRowId: 0, indexSpace: 'global-item-id' },
    });

    S._fetchImpl = async () => ({ ok: true, status: 200, headers: { get() { return null; } },
      json: async () => v4Page('syncing') });
    let page = await S.SV._fetchConversationPage(sid, {});
    assert.equal(page.readiness?.reason, 'rows_behind',
      'status==="syncing" with no readiness at all must still read as store_behind');

    S._fetchImpl = async () => ({ ok: true, status: 200, headers: { get() { return null; } },
      json: async () => v4Page('ready') });
    page = await S.SV._fetchConversationPage(sid, {});
    assert.equal(page.readiness?.reason, undefined, 'a settled v4 page is not store_behind');
  });

  // The lane OWNS its failure presentation. The loading
  // machine's `older-failed` state must not also mint a second, Retry-less
  // `.conversation-history-banner` through onLoadingState.
  S.test('a lane failure renders exactly ONE banner, with exactly one Retry, in the chrome', async () => {
    const sid = 'sess-lane-one-banner';
    const container = S.SV.createConversationView(sid);
    S.fakeDocument.body.appendChild(container);
    S._fetchImpl = async (url) => {
      const parsed = new URL(String(url), 'http://localhost');
      if (!parsed.searchParams.get('before')) {
        return { ok: true, status: 200, headers: { get() { return null; } },
          json: async () => olderPageBody({
            messages: [{ id: 'recent', role: 'user', text: 'Recent prompt', historyIndex: 2 }],
            olderCursor: 'older-20',
          }) };
      }
      return { ok: false, status: 500, headers: { get() { return null; } }, json: async () => ({}) };
    };

    await S.SV._primeConversationView(sid, container);
    const lane = S.SV._conversationOlderLane(sid, container);
    await lane.request();

    assert.equal(lane.state, 'failed');
    assert.equal(container.dataset.historyState, 'older-failed');
    const chrome = container._ctmConversationChrome;
    assert.equal(pmakeElement.findAllByClass(chrome, 'conversation-older-failed-banner').length, 1);
    assert.equal(pmakeElement.findAllByClass(chrome, 'conversation-history-banner').length, 0,
      'older-failed must not ALSO render the generic history banner');
    const retries = pmakeElement.findAllByClass(chrome, 'conversation-older-failed-retry');
    assert.equal(retries.length, 1, 'exactly one Retry control');
    assert.equal(retries[0].textContent, 'Retry');
    assert.equal(pmakeElement.findAllByClass(container, 'conversation-older-failed-banner').length, 0,
      'nothing loading-related is rendered inside the scroller');
  });

  // An older page starting/finishing is not the lane's
  // licence to reset someone else's loading state.
  S.test('an older page start/finish during catching-up leaves the state catching-up', async () => {
    const sid = 'sess-lane-no-clobber';
    const container = S.SV.createConversationView(sid);
    S.fakeDocument.body.appendChild(container);
    let releaseOlder;
    S._fetchImpl = async (url) => {
      const parsed = new URL(String(url), 'http://localhost');
      if (!parsed.searchParams.get('before')) {
        return { ok: true, status: 200, headers: { get() { return null; } },
          json: async () => olderPageBody({
            messages: [{ id: 'recent', role: 'user', text: 'Recent prompt', historyIndex: 2 }],
            olderCursor: 'older-20',
          }) };
      }
      return new Promise((resolve) => { releaseOlder = resolve; });
    };

    await S.SV._primeConversationView(sid, container);
    const controller = S.SV._conversationController(sid, container);
    const lane = S.SV._conversationOlderLane(sid, container);

    controller.transitionLoading({
      state: 'catching-up', message: 'Fetching newest responses...',
      blocking: false, action: '', severity: 'status',
    });
    assert.equal(controller.diagnostics().loadingState, 'catching-up');

    const pending = lane.request();
    assert.equal(lane.state, 'loading');
    assert.equal(controller.diagnostics().loadingState, 'catching-up',
      'entering loading must not reset an unrelated state');

    releaseOlder({ ok: true, status: 200, headers: { get() { return null; } },
      json: async () => olderPageBody({
        messages: [{ id: 'oldest', role: 'user', text: 'Oldest prompt', historyIndex: 0 }],
        olderCursor: null,
      }) });
    await pending;

    assert.equal(lane.state, 'end');
    assert.equal(controller.diagnostics().loadingState, 'catching-up',
      'leaving loading must not reset an unrelated state either');
  });

  // The chrome is the ONE owner of state nodes, so the
  // scroller's content stays sentinel / placeholder / first turn.
  S.test('a store with no human prompt shows the empty-state node first; a prompted store has none', async () => {
    const sid = 'sess-store-empty-state';
    const container = S.SV.createConversationView(sid);
    S.fakeDocument.body.appendChild(container);
    const chrome = container._ctmConversationChrome;

    S.SV._renderConversationStoreEmptyState(container, { humanTurns: 0, total: 1 });
    let nodes = pmakeElement.findAllByClass(chrome, 'conversation-state-empty');
    assert.equal(nodes.length, 1);
    assert.equal(nodes[0].textContent, 'CTM stored no prompts from this session. The rows below are what it did capture.');
    assert.equal(chrome.children.indexOf(nodes[0]) >= 0, true, 'the chrome owns the node');
    assert.equal(pmakeElement.findAllByClass(container._ctmConversationStructure.turnList, 'conversation-state').length, 0);

    S.SV._renderConversationStoreEmptyState(container, { humanTurns: 0, total: 0 });
    nodes = pmakeElement.findAllByClass(chrome, 'conversation-state-empty');
    assert.equal(nodes.length, 1, 'replaced, not stacked');
    assert.equal(nodes[0].textContent, 'CTM stored no prompts from this session.');

    S.SV._renderConversationStoreEmptyState(container, { humanTurns: 2, total: 5 });
    assert.equal(pmakeElement.findAllByClass(chrome, 'conversation-state').length, 0);

    // an older envelope (no humanTurns) does nothing; the empty-state note is first-page-only because only prime/catch-up pages reach it
    S.SV._renderConversationStoreEmptyState(container, { total: 3 });
    assert.equal(pmakeElement.findAllByClass(chrome, 'conversation-state').length, 0);
  });

  S.test('the empty-state note never replaces a loading node; an authoritative page with rows and no prompts shows it', async () => {
    const sid = 'sess-store-empty-prime';
    const container = pmakeElement.mkContainer(sid);
    S._fetchImpl = async () => ({ ok: true, status: 200, headers: { get() { return null; } }, json: async () => ({
      contractVersion: 4, status: 'syncing', generation: '2', turns: [], hasOlder: false, hasNewer: false,
      turnCount: 0, humanTurns: 0, rowHwm: { maxRowId: 0, indexSpace: 'global-item-id' },
    }) });
    await S.SV._primeConversationView(sid, container, { force: true, fresh: true });
    assert.doesNotMatch(pmakeElement.surfaceText(container), /CTM stored no prompts/);

    S.SV._resetPrimingState(sid);
    const sid2 = 'sess-store-empty-prime-rows';
    const container2 = pmakeElement.mkContainer(sid2);
    S._fetchImpl = async () => ({ ok: true, status: 200, headers: { get() { return null; } }, json: async () => ({
      ...pmakeElement.toV4Body([{ role: 'assistant', text: 'Captured reply', parentUuid: 'a-1', timestamp: 'T1' }]),
      humanTurns: 0,
    }) });
    await S.SV._primeConversationView(sid2, container2, { force: true, fresh: true });
    assert.match(pmakeElement.surfaceText(container2), /CTM stored no prompts from this session\. The rows below are what it did capture\./);
  });

  S.test('empty and error states render in the chrome, never inside the turn list', async () => {
    const sid = 'sess-state-owner';
    const container = S.SV.createConversationView(sid);
    S.fakeDocument.body.appendChild(container);
    const structure = container._ctmConversationStructure;

    S.SV._renderConversationState(container, 'No transcript messages found for this session.');
    assert.equal(pmakeElement.findAllByClass(structure.turnList, 'conversation-state').length, 0);
    assert.equal(pmakeElement.findAllByClass(container._ctmConversationChrome, 'conversation-state').length, 1);

    S.SV._renderConversationState(container, 'Transcript unavailable for this session.', 'error');
    assert.equal(pmakeElement.findAllByClass(structure.turnList, 'conversation-state').length, 0);
    assert.equal(pmakeElement.findAllByClass(container._ctmConversationChrome, 'conversation-state').length, 1,
      'the previous state node was replaced, not stacked');

    S.SV._renderConversationLoading(container);
    assert.equal(pmakeElement.findAllByClass(structure.turnList, 'conversation-state').length, 0);
    assert.equal(structure.turnList.children[0], structure.olderSentinel);
    assert.equal(structure.turnList.children[1], structure.olderPlaceholder);
  });

  S.test('concurrent lane requests coalesce into one in-flight page', async () => {
    const sid = 'sess-lane-coalesce';
    const container = S.SV.createConversationView(sid);
    S.fakeDocument.body.appendChild(container);
    let calls = 0;
    let releaseOlder;
    S._fetchImpl = async (url) => {
      const parsed = new URL(String(url), 'http://localhost');
      if (!parsed.searchParams.get('before')) {
        return { ok: true, status: 200, headers: { get() { return null; } },
          json: async () => olderPageBody({
            messages: [{ id: 'recent', role: 'user', text: 'Recent prompt', historyIndex: 2 }],
            olderCursor: 'older-20',
          }) };
      }
      calls += 1;
      return new Promise((resolve) => { releaseOlder = resolve; });
    };

    await S.SV._primeConversationView(sid, container);
    const lane = S.SV._conversationOlderLane(sid, container);
    const first = lane.request();
    const second = lane.request();
    assert.equal(lane.state, 'loading');
    assert.equal(container._ctmConversationStructure.olderPlaceholder.hidden, false,
      'the 72px placeholder is visible only while loading');
    assert.equal(second, first, 'a request for the cursor already in flight is the same promise');
    assert.equal(calls, 1, 'the second request while loading is not a second fetch');

    releaseOlder({ ok: true, status: 200, headers: { get() { return null; } },
      json: async () => olderPageBody({
        messages: [{ id: 'oldest', role: 'user', text: 'Oldest prompt', historyIndex: 0 }],
        olderCursor: null,
      }) });
    await first;
    assert.equal(lane.state, 'end');
    assert.equal(container._ctmConversationStructure.olderPlaceholder.hidden, true,
      'the placeholder is gone once the page is inserted');
    // "Beginning of conversation" comes ONLY from the server's hasOlder:false verdict.
    assert.equal(container._ctmConversationStructure.historyEdgeStatus.dataset.state, 'beginning');
    // The marker lives in the chrome, outside the scroller.
    assert.equal(container._ctmConversationStructure.historyEdgeStatus.parentNode,
      container._ctmConversationStructure.chrome,
      'the beginning-of-conversation marker lives in the chrome, not the scroller');
    assert.notEqual(container._ctmConversationStructure.historyEdgeStatus.parentNode,
      container._ctmConversationStructure.scrollViewport);
  });

  // v4 cannot produce turns:[] with hasOlder:true, but if a server ever does, the client
  // does not treat the empty page as content and does not declare the beginning: it logs and asks
  // for the page the empty one points at.
  S.test('an empty older page that still says hasOlder requests the cursor it points at', async () => {
    const sid = 'sess-lane-empty-hasolder';
    const container = S.SV.createConversationView(sid);
    S.fakeDocument.body.appendChild(container);
    const calls = [];
    S._fetchImpl = async (url) => {
      const parsed = new URL(String(url), 'http://localhost');
      const before = parsed.searchParams.get('before') || 'latest';
      calls.push(before);
      const body = before === 'latest'
        ? olderPageBody({ messages: [{ id: 'recent', role: 'user', text: 'Recent prompt', historyIndex: 2 }], olderCursor: 'x' })
        : /^00002\|/.test(before)
          ? { contractVersion: 4, status: 'ready', generation: '2', turns: [], hasOlder: true,
            olderCursor: '00001|t00001|2', hasNewer: false, turnCount: 3, rowHwm: { maxRowId: 3 } }
          : olderPageBody({ messages: [{ id: 'oldest', role: 'user', text: 'Oldest prompt', historyIndex: 0 }], olderCursor: null });
      return { ok: true, status: 200, headers: { get() { return null; } }, json: async () => body };
    };

    await S.SV._primeConversationView(sid, container);
    const lane = S.SV._conversationOlderLane(sid, container);
    const result = await lane.request();

    assert.equal(result.applied, true);
    assert.equal(calls.length, 3, 'tail, the empty page, then the cursor the empty page pointed at');
    assert.ok(/^00001\|/.test(calls[2]), `third request used the empty page's olderCursor, got ${calls[2]}`);
    assert.ok(pmakeElement.surfaceText(container).includes('Oldest prompt'));
    assert.equal(lane.state, 'end');
  });

  S.test('a one-turn page never declares the beginning: only the server verdict does', async () => {
    const sid = 'sess-lane-short-page';
    const container = S.SV.createConversationView(sid);
    S.fakeDocument.body.appendChild(container);
    S._fetchImpl = async () => ({ ok: true, status: 200, headers: { get() { return null; } },
      json: async () => olderPageBody({
        messages: [{ id: 'recent', role: 'user', text: 'Recent prompt', historyIndex: 2 }], olderCursor: 'more',
      }) });
    await S.SV._primeConversationView(sid, container);
    assert.notEqual(container._ctmConversationStructure.historyEdgeStatus.dataset.state, 'beginning');
    assert.equal(S.SV._conversationController(sid, container).hasOlder(), true);
  });

  // A 409 range-invalidated is repaired by ONE re-prime `around` the oldest resident turn's
  // ordinal (the server's reprimeAround); there is no stale-gap dead end.
  S.test('a 409 range-invalidated re-primes around the oldest resident ordinal exactly once', async () => {
    const sid = 'sess-lane-stale';
    const container = S.SV.createConversationView(sid);
    S.fakeDocument.body.appendChild(container);
    const olderCalls = [];
    S._fetchImpl = async (url) => {
      const parsed = new URL(String(url), 'http://localhost');
      const before = parsed.searchParams.get('before');
      const around = parsed.searchParams.get('around');
      if (around != null) {
        olderCalls.push(`around=${around}`);
        return { ok: true, status: 200, headers: { get() { return null; } },
          json: async () => ({ ...olderPageBody({
            messages: [
              { id: 'oldest', role: 'user', text: 'Oldest prompt', historyIndex: 1 },
              { id: 'recent', role: 'user', text: 'Recent prompt', historyIndex: 2 },
            ], olderCursor: null }), generation: '3' }) };
      }
      if (!before) {
        return { ok: true, status: 200, headers: { get() { return null; } },
          json: async () => olderPageBody({
            messages: [{ id: 'recent', role: 'user', text: 'Recent prompt', historyIndex: 2 }],
            olderCursor: 'older-resident',
          }) };
      }
      olderCalls.push('before');
      return { ok: false, status: 409, headers: { get() { return null; } },
        json: async () => ({ contractVersion: 4, status: 'range-invalidated', generation: '3', reprimeAround: 2 }) };
    };

    await S.SV._primeConversationView(sid, container);
    const lane = S.SV._conversationOlderLane(sid, container);
    const result = await lane.request();

    assert.deepEqual(olderCalls, ['before', 'around=2'], 'one older request, then ONE re-prime around the ordinal');
    assert.deepEqual(result, { applied: true });
    assert.equal(lane.state, 'end');
    assert.ok(pmakeElement.surfaceText(container).includes('Oldest prompt'));
    assert.equal(S.SV._conversationTimelineDiagnostics(sid).generation, '3', 'the store reset onto the new generation');
  });

  S.test('disposing the surface disposes its lane', async () => {
    const sid = 'sess-lane-dispose';
    const container = S.SV.createConversationView(sid);
    S.fakeDocument.body.appendChild(container);
    S._fetchImpl = async () => ({ ok: true, status: 200, headers: { get() { return null; } },
      json: async () => olderPageBody({
        messages: [{ id: 'recent', role: 'user', text: 'Recent prompt', historyIndex: 2 }],
        olderCursor: 'older-20',
      }) });
    await S.SV._primeConversationView(sid, container);
    const lane = S.SV._conversationOlderLane(sid, container);
    assert.ok(lane);
    S.SV._disposeConversationHistoryLanes(container);
    assert.equal(container._ctmOlderLane, null);
    const result = await lane.request();
    assert.equal(result.failed, true);
    assert.equal(result.reason, 'disposed', 'a disposed lane issues nothing');
  });
});

S.test('conversation recovery state distinguishes draining from gated history', () => {
  // The lag/recovery fields ride on a normalized page (the v4 envelope itself carries none; the
  // fields come from the freshness envelope the route stamps), so build one and add them.
  const gated = {
    ...S.SV._normalizeConversationPage({ contractVersion: 4, status: 'syncing', turns: [] }),
    partial: true,
    dbBackfillLagBytes: 64 * 1024 * 1024,
    recoveryState: {
      backfill: 'gated', drainRateBps: 0, etaSeconds: null, reindex: 'pending',
    },
  };
  const draining = S.SV._normalizeConversationPage({
    ...gated,
    recoveryState: {
      backfill: 'draining', drainRateBps: 1024 * 1024, etaSeconds: 64, reindex: 'pending',
    },
  });
  assert.equal(gated.recoveryState.backfill, 'gated');
  assert.equal(S.SV._conversationPageSyncing(gated), false);
  assert.equal(S.SV._conversationPageSyncing(draining), true);
  assert.equal(S.SV._conversationCatchUpDelay(gated, 0), 30_000);
  assert.equal(S.SV._conversationCatchUpDelay(draining, 0), 3_000);
});

S.test('assistant card copy button copies the original markdown source', async () => {
  const markdown = '# Result\n\n- **Kept as Markdown**\n- `exact code`';
  let copied = null;
  const previousNavigator = globalThis.navigator;
  Object.defineProperty(globalThis, 'navigator', {
    configurable: true,
    value: { clipboard: { writeText: async (value) => { copied = value; } } },
  });
  try {
    const row = S.MR.renderConversationEvent({
      type: 'assistant',
      data: { text: markdown, parentUuid: 'copy-markdown' },
      timestamp: '2026-07-13T12:00:00.000Z',
    });
    const button = pmakeElement.findByClass(row, 'msg-copy-btn');
    assert.ok(button, 'assistant card exposes a copy action');
    assert.equal(button.tagName, 'button');
    assert.equal(button.getAttribute('aria-label'), 'Copy message as Markdown');

    button.click();
    await new Promise((resolve) => setImmediate(resolve));

    assert.equal(copied, markdown, 'copies source Markdown rather than rendered text');
    assert.equal(button.textContent, 'Copied');
  } finally {
    Object.defineProperty(globalThis, 'navigator', {
      configurable: true,
      value: previousNavigator,
    });
  }
});