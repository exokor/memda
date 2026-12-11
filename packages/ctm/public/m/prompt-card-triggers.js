'use strict';

// The phone's
// ONE trigger state machine for the prompt card (public/m/prompt-card.js).
//
// The card itself is passive — it draws whatever frame it is handed. This module decides WHEN it is
// opened by itself, and when a screen the phone did not trigger gets only a slim banner:
//   * A text the phone sent whose first non-space character is `/` (the exact test the
//     server uses, server/parts/14-record-runtime.js) arms a SLASH_AUTO_OPEN_WINDOW_MS window; the
//     first terminal-tail frame that carries evidence of an interactive screen opens the card ONCE.
//     Closing it never re-arms this send.
//   * The banner is driven by one bit — `frame.interactive.active`
//     (shipped on the plain frame, no screen read) or `frame.screen.interactive.active` when the
//     styled viewport is present. It shows the banner with an Open action — never an auto-open.
//     ABSENCE of that bit means NOT interactive, so a frame carrying neither it nor a `screen`
//     viewport hides the banner, and a `working` frame never shows one.
//   * `wantsScreen` (the styled-screen opt-in app.js ORs into its subscribe
//     frames) is true ONLY while a slash window is armed and spent. Outside it the phone's detail
//     view costs no screen read and every frame stays byte-identical to the older one.
//   * The two refused-send codes re-open the card so the owner can see what the terminal is
//     stuck on — but only for the session the detail view is showing. Every other
//     outbox failure, and every refusal for another session, is a no-op.
//   * "Show terminal" opens the card for the active session, whatever its screen says.
//   * The trigger never closes a card the owner or the server put up — EXCEPT the ONE
//     case where the card is empty by construction: an auto-opened slash-send card that never got an
//     interactive screen closes itself once the send SETTLES (see `trackSlashExit`). A real panel
//     (a frame whose class is not `ready`) cancels that reflex, and every other open is untouched.
//     BLOCKING: a panel can draw AFTER that close — the CLI is slow, or the panel
//     loads data first. The reflex then remembers the send it closed (`idleExitedFor`) and the ONE
//     real-screen frame inside the same window re-opens the card ONCE. A plain `ready`/`working`
//     frame never does, and a card the OWNER closed never does (only the reflex sets that memory).
//
// The decision itself is pure and lives in public/js/core/phone-prompt.js (PhonePrompt.openDecision);
// this file only owns the per-session facts it feeds that function and the DOM the banner needs. It
// contains no command name, provider name or screen phrase.
//
// Dual-mode like its siblings: a browser global for the phone shell, module.exports for Node and tests.
(function exposePhonePromptTriggers(root, factory) {
  const api = factory(root);
  if (typeof module === 'object' && module.exports) module.exports = api;
  if (root) root.CTMPromptCardTriggers = api;
})(typeof globalThis === 'object' ? globalThis : this, function createModule(root) {
  // The one-character prefix the server tests (`text.trimStart().startsWith('/')`). Kept as a
  // constant so the rule reads the same on both sides.
  const SLASH_PREFIX = '/';
  const BANNER_ID = 'phone-screen-banner';

  // The per-instance facts every trigger machine carries, returned fresh per `createTriggers()` call.
  // Module-level so the map block sits outside `createTriggers`'s own-line ratchet budget.
  function initialState() {
    return {
      deps: {},
      slashSentAt: new Map(), // sessionId -> epoch ms of the last phone slash send
      slashText: new Map(), // sessionId -> the exact command text of that send (the card names it)
      openedFor: new Map(), // sessionId -> the slashSentAt we already auto-opened the card for
      // sessionId -> the slashSentAt whose card THIS trigger auto-opened for
      // a slash send. The idle-exit reflex's licence — a REFUSAL open (the card the server
      // puts up) never sets it and clears it, so a stale send can never close a card the server raised.
      reflexOpenedFor: new Map(),
      interactive: new Map(), // sessionId -> the last frame's interactive verdict (screen bit or top-level bit)
      windowTimers: new Map(), // sessionId -> { timer } for the armed slash window's opt-in drop
      // Whether an interactive screen has appeared since the auto-open (a real panel cancels the
      // idle-exit reflex) and the per-session settle timer that fires it. Both keyed by sessionId.
      screenSeen: new Map(),
      settleTimers: new Map(),
      // sessionId -> the slashSentAt whose card the idle-exit reflex ITSELF closed (not
      // the owner). A real screen arriving afterwards inside the same window re-opens the card once; the
      // next open clears it, and an owner close never sets it, so a hand-closed card never re-opens.
      idleExitedFor: new Map(),
      bannerSessionId: '',
    };
  }

  function createTriggers() {
    const state = initialState();

    function now() {
      return typeof state.deps.now === 'function' ? Number(state.deps.now()) : Date.now();
    }

    function model() {
      return state.deps.model || root.CTMPhonePrompt || null;
    }

    function sessionKey(sessionId) {
      return String(sessionId || '');
    }

    // The auto-open window, read from the ONE model (fallback: the
    // same 120 s the model declares) so this file names no constant the server also owns.
    function autoOpenWindowMs() {
      const m = model();
      const value = m ? Number(m.SLASH_AUTO_OPEN_WINDOW_MS) : NaN;
      return Number.isFinite(value) && value > 0 ? value : 120000;
    }

    // Small fix: `noteRefusal` is called for EVERY outbox failure; only the
    // model's own two auto-open codes may act. The model owns the set — this reads its predicate.
    function refusalAutoOpens(code) {
      const value = String(code || '');
      if (!value) return false;
      const m = model();
      if (m && typeof m.isRefusalAutoOpen === 'function') return m.isRefusalAutoOpen(value) === true;
      // Fallback for a model without the predicate: the decision itself IS the authority.
      return !!m && typeof m.openDecision === 'function'
        && m.openDecision({ nowMs: 0, slashSentAt: 0, interactiveActive: false, cardOpen: false, refusalCode: value }) === 'open';
    }

    // The app's own timer seam, so a test can drive the window's expiry instead of waiting 120 s.
    function schedule(fn, ms) {
      const set = typeof state.deps.setTimeout === 'function' ? state.deps.setTimeout
        : (typeof setTimeout === 'function' ? setTimeout : null);
      return set ? set(fn, ms) : null;
    }

    function cancel(timer) {
      if (timer === null || timer === undefined) return;
      const clear = typeof state.deps.clearTimeout === 'function' ? state.deps.clearTimeout
        : (typeof clearTimeout === 'function' ? clearTimeout : null);
      if (clear) clear(timer);
    }

    // Exactly the server's provider-agnostic test — the first non-space character is `/`.
    function isSlashCommand(text) {
      return String(text == null ? '' : text).trimStart().startsWith(SLASH_PREFIX);
    }

    function cardOpen(sessionId) {
      return typeof state.deps.isCardOpen === 'function' ? state.deps.isCardOpen(sessionId) === true : false;
    }

    function openCard(sessionId, reason, extra) {
      if (typeof state.deps.openCard === 'function') state.deps.openCard(sessionId, { reason, ...(extra || {}) });
    }

    // The one decision call. `extra` overrides a fact for this call (a refusal code never persists).
    function decide(sessionId, extra = {}) {
      const m = model();
      if (!m || typeof m.openDecision !== 'function') return 'none';
      return m.openDecision({
        nowMs: now(),
        slashSentAt: state.slashSentAt.get(sessionId) || 0,
        lastAutoOpenedFor: state.openedFor.get(sessionId) || 0,
        // The send the idle-exit reflex (not the owner) closed, if any — the one
        // fact that licenses a single re-open when a real panel draws later.
        idleExitedFor: state.idleExitedFor.get(sessionId) || 0,
        interactiveActive: state.interactive.get(sessionId) === true,
        cardOpen: cardOpen(sessionId),
        refusalCode: '',
        ...extra,
      });
    }

    function bannerElement() {
      if (typeof state.deps.bannerElement === 'function') return state.deps.bannerElement();
      const doc = state.deps.document || (typeof document === 'object' ? document : null);
      return doc ? doc.getElementById(BANNER_ID) : null;
    }

    function hideBanner() {
      state.bannerSessionId = '';
      const el = bannerElement();
      if (!el) return;
      el.hidden = true;
      delete el.dataset.sessionId;
    }

    function showBanner(sessionId) {
      const el = bannerElement();
      state.bannerSessionId = sessionId;
      if (!el) return;
      // × through the shared store, id `screen:<sessionId>`, key = the banner text.
      const g = typeof window !== 'undefined' ? window : (typeof globalThis !== 'undefined' ? globalThis : null);
      const textEl = typeof el.querySelector === 'function' ? el.querySelector('.phone-screen-banner-text') : null;
      const label = String((textEl && textEl.textContent) || 'The terminal is showing a screen');
      const key = g?.CtmNoticeDismiss?.normalizeKey?.(label) || label;
      const id = 'screen:' + sessionKey(sessionId);
      if (g?.CtmNoticeDismiss?.isDismissed?.(id, key)) { el.hidden = true; delete el.dataset.sessionId; state.bannerSessionId = ''; return; }
      el.hidden = false;
      el.dataset.sessionId = sessionId;
      g?.CTMSessionChrome?.mountNoticeDismiss?.(el, { id, key, label });
    }

    function isBannerVisible(sessionId) {
      const el = bannerElement();
      if (!el) return false;
      if (sessionId !== undefined && sessionKey(sessionId) !== state.bannerSessionId) return false;
      return el.hidden !== true;
    }

    function act(sessionId, extra) {
      const decision = decide(sessionId, extra);
      if (decision === 'open') {
        const sentAt = state.slashSentAt.get(sessionId) || 0;
        const refusal = !!(extra && extra.refusalCode);
        if (sentAt) state.openedFor.set(sessionId, sentAt); // one open per send: never re-open this one
        // The idle-exit reflex owns ONLY the card THIS trigger opened for a
        // slash send. A refusal open is the server's — it clears the licence instead of
        // inheriting the stale send's, so its card can never be closed by the reflex.
        if (sentAt && !refusal) state.reflexOpenedFor.set(sessionId, sentAt);
        else state.reflexOpenedFor.delete(sessionId);
        // A refusal open also disarms any settle timer an earlier
        // slash-send auto-open left pending, so a stale reflex can never fire onto the server's card.
        if (refusal) clearSettleTimer(sessionId);
        state.idleExitedFor.delete(sessionId); // A successful open spends the reflex's one re-open
        clearWindowTimer(sessionId); // the window is spent; its timer must not later send a drop frame
        hideBanner();
        // The card is told the REAL command text, so its first paint can say
        // "Sent /status. Waiting for the terminal…" instead of a claim about a screen it does not hold.
        openCard(sessionId, refusal ? 'refusal' : 'slash-send',
          refusal ? null : { command: state.slashText.get(sessionId) || '' });
      } else if (decision === 'banner') {
        showBanner(sessionId);
      } else {
        hideBanner();
      }
      return decision;
    }

    // The session's slash window — armed by a phone slash send, spent once it
    // auto-opens. `wantsScreen` is true only while it is armed, so the detail view opts into styled
    // screens for at most SLASH_AUTO_OPEN_WINDOW_MS, never for the whole session.
    // BLOCKING: an OWNER close still spends the window, but a REFLEX close does not
    // — while the idle-exit waits for a late panel the phone must keep its styled-screen opt-in, or the
    // card's own re-subscribe drops it and the panel it is waiting for can never be seen.
    function slashWindowArmed(sessionId) {
      const sentAt = state.slashSentAt.get(sessionId) || 0;
      if (!sentAt) return false;
      const t = now();
      if (t < sentAt || t - sentAt > autoOpenWindowMs()) return false; // outside the owner's window
      if (state.openedFor.get(sessionId) === sentAt) return state.idleExitedFor.get(sessionId) === sentAt;
      return true;
    }

    // Re-subscribe through the app's own path so the current `wantsScreen` verdict is re-sent (true on
    // arm, false on the drop). app.js guards it to the active stream session and reports its own errors.
    function requestTailRefresh(sessionId) {
      if (typeof state.deps.resubscribeTail === 'function') state.deps.resubscribeTail(sessionId);
    }

    function clearWindowTimer(sessionId) {
      const token = state.windowTimers.get(sessionId);
      if (!token) return;
      state.windowTimers.delete(sessionId);
      cancel(token.timer);
    }

    // The armed window's own expiry: when it closes without an open, drop the screen opt-in. A token
    // (not the timer id) is the supersede key, so a fresher send or a reset silently wins the race.
    function armWindowTimer(sessionId) {
      clearWindowTimer(sessionId);
      const sentAt = state.slashSentAt.get(sessionId) || 0;
      if (!sentAt) return;
      const token = { timer: null };
      state.windowTimers.set(sessionId, token);
      const tick = () => {
        if (state.windowTimers.get(sessionId) !== token) return; // superseded
        const limit = sentAt + autoOpenWindowMs();
        const t = now();
        if (t <= limit) { token.timer = schedule(tick, Math.max(1, limit - t + 1)); return; } // fired early: wait it out
        state.windowTimers.delete(sessionId);
        requestTailRefresh(sessionId); // the window closed without an open: re-subscribe WITHOUT `screen`
      };
      token.timer = schedule(tick, Math.max(0, sentAt + autoOpenWindowMs() - now()) + 1);
      if (token.timer && typeof token.timer.unref === 'function') token.timer.unref();
    }

    // The phone's successful slash send. Called from app.js::submitDetailReply after the enqueue.
    function noteSlashSend(sessionId, text) {
      const id = sessionKey(sessionId);
      if (!id || !isSlashCommand(text)) return false;
      state.slashSentAt.set(id, now());
      state.slashText.set(id, String(text || '').trim());
      state.openedFor.delete(id); // a fresh send arms a fresh one-open window
      state.reflexOpenedFor.delete(id); // and no card of an older send may keep the reflex
      state.screenSeen.delete(id); // ...and a fresh idle-exit reflex
      state.idleExitedFor.delete(id); // A fresh send forgets the reflex's one re-open too
      clearSettleTimer(id);
      requestTailRefresh(id); // opt the detail tail into styled screens for the window
      armWindowTimer(id); // ...and let it go when the window closes without an open
      return true;
    }

    // The ONE way the trigger hides a card. A dep when app.js wires one, else the sibling card
    // global — never a command, provider or screen phrase. It is called ONLY while the card is open for
    // the session the trigger auto-opened it for (see `trackSlashExit`, which returns unless
    // `cardOpen(sessionId)` — the app's own seam for "the card is up on this session"), and
    // `CTMPromptCard.dismiss()` ignores its argument and hides whatever card is open, so that guard is
    // also what keeps this call from ever hiding another session's card.
    function closeCard(sessionId) {
      if (!cardOpen(sessionId)) return;
      if (typeof state.deps.closeCard === 'function') { state.deps.closeCard(sessionId); return; }
      const card = root && root.CTMPromptCard;
      if (card && typeof card.dismiss === 'function') card.dismiss(sessionId);
    }

    function clearSettleTimer(sessionId) {
      const token = state.settleTimers.get(sessionId);
      if (!token) return;
      state.settleTimers.delete(sessionId);
      cancel(token.timer);
    }

    function clearAllSettleTimers() {
      for (const sessionId of [...state.settleTimers.keys()]) clearSettleTimer(sessionId);
    }

    // The auto-opened slash-send card's own expiry. One token per session; it fires at
    // `sentAt + PHONE_PROMPT_CLOSE_SETTLE_MS` (the model owns the constant; fallback 3000 ms) and, if
    // no interactive screen has appeared and the card is still open for this session, hides it.
    function armSettleTimer(sessionId) {
      if (state.settleTimers.has(sessionId)) return; // already armed for this send
      const m = model();
      const declared = m ? Number(m.PHONE_PROMPT_CLOSE_SETTLE_MS) : NaN;
      const settleMs = Number.isFinite(declared) && declared > 0 ? declared : 3000;
      const sentAt = state.slashSentAt.get(sessionId) || 0;
      const token = { timer: null };
      state.settleTimers.set(sessionId, token);
      const fire = () => {
        if (state.settleTimers.get(sessionId) !== token) return; // superseded/cleared
        state.settleTimers.delete(sessionId);
        // The licence is re-checked when the timer FIRES, not only when
        // it armed. A close that never reached the trigger (owner `‹ Back`, or the card's own ready gate)
        // leaves this timer pending; if a REFUSAL then opens the card, `act()` clears the licence and this
        // stale fire must not close a card the trigger did not open — nor license a re-open of a send it
        // never reflex-closed (both happen before any side effect below).
        if (state.reflexOpenedFor.get(sessionId) !== sentAt) return;
        if (state.screenSeen.get(sessionId) === true) return; // a real panel showed: the card owns itself
        if (!cardOpen(sessionId)) return; // the card is no longer ours to close
        const exit = m && typeof m.slashCardIdleExit === 'function'
          ? m.slashCardIdleExit({ slashSend: true, sawScreen: false, elapsedMs: now() - sentAt })
          : now() - sentAt >= settleMs;
        if (exit) {
          // Remember that the REFLEX (not the owner) closed this send's card, so a
          // real panel drawing later inside the same window re-opens it once. Set BEFORE the close:
          // `hideCard` re-subscribes through app.js, and that read of `wantsScreen` must already see it.
          state.idleExitedFor.set(sessionId, sentAt);
          closeCard(sessionId);
          // The OPEN spent the window timer; re-arm it so the styled-screen opt-in
          // (kept alive by `slashWindowArmed` above) still drops when the owner's window ends.
          armWindowTimer(sessionId);
        }
      };
      token.timer = schedule(fire, Math.max(1, sentAt + settleMs - now()));
      if (token.timer && typeof token.timer.unref === 'function') token.timer.unref();
    }

    // Run on every tail frame for a session the trigger auto-opened for a slash send. Any
    // interactive frame is a real screen: mark it and disarm. Otherwise, while the card is still open
    // for this session, arm the settle timer that closes an idle (screen-less) auto-open. A card that
    // is not open for this session — or a session we never auto-opened — is a no-op.
    function trackSlashExit(sessionId, interactiveActive) {
      const sentAt = state.slashSentAt.get(sessionId) || 0;
      // The reflex owns ONLY a card THIS trigger opened for a slash send
      // (`reflexOpenedFor` — a refusal open clears it), and only inside the owner's window: a stale send
      // whose window has closed must never arm a close.
      if (!sentAt || state.reflexOpenedFor.get(sessionId) !== sentAt) return;
      const t = now();
      if (t < sentAt || t - sentAt > autoOpenWindowMs()) return;
      if (!cardOpen(sessionId)) return;
      if (interactiveActive === true) { state.screenSeen.set(sessionId, true); clearSettleTimer(sessionId); return; }
      if (state.screenSeen.get(sessionId) === true) return;
      armSettleTimer(sessionId);
    }

    // Is this the session the detail view is showing? `getActiveDetailSessionId` is
    // the app's own seam (app.js wires `state.activeSession.id`); with no seam configured nothing is
    // "active", so every screen-gated trigger is a no-op rather than a guess.
    function isActiveDetailSession(sessionId) {
      if (typeof state.deps.getActiveDetailSessionId !== 'function') return false;
      return String(state.deps.getActiveDetailSessionId() || '') === sessionKey(sessionId);
    }

    // A refused send (`session_waiting_for_approval`, `screen_changed`) opens the card — but ONLY
    // for the session the detail view is showing. The outbox failure names the session whose send was
    // refused, which may be a session the owner has since left; opening the card for it would render a
    // card whose frames app.js never routes, and `open()` would drop the tail of the session still on
    // screen. For any other session this is a no-op, and so is every code but the two.
    function noteRefusal(sessionId, code) {
      const id = sessionKey(sessionId);
      if (!id || !refusalAutoOpens(code) || !isActiveDetailSession(id)) return 'none';
      return act(id, { refusalCode: String(code || '') });
    }

    // The app feeds every terminal-tail frame here: ABSENCE means not interactive — the top-level
    // `interactive` key ships ONLY while the screen is active, so a frame carrying neither it nor a styled
    // `screen` viewport now CLEARS the banner instead of leaving it stale. A frame whose class is
    // `working` is not evidence of an interactive screen either, so it raises no banner and never spends a
    // slash window (the class is read inside `openDecision`, the one decision authority).
    function onTailFrame(frame) {
      const id = sessionKey(frame && (frame.id || frame.sessionId));
      if (!id) return 'none';
      const screen = frame && frame.screen && typeof frame.screen === 'object' ? frame.screen : null;
      const top = frame && frame.interactive && typeof frame.interactive === 'object' ? frame.interactive : null;
      const inner = screen && screen.interactive && typeof screen.interactive === 'object' ? screen.interactive : null;
      if (!screen && !top) {
        state.interactive.set(id, false); // No evidence == not interactive
        hideBanner();
        return 'none';
      }
      // The class comes from the server with the same verdict (`screen.interactive.screenClass` on
      // the styled path, `frame.interactive.screenClass` on the cheap one) — never re-derived here.
      const screenClass = String((inner && inner.screenClass) || (top && top.screenClass) || '');
      const active = (inner ? inner.active === true : false) || top?.active === true;
      const interactive = active && screenClass !== 'working';
      state.interactive.set(id, interactive);
      const decision = act(id, { interactiveActive: interactive, screenClass });
      // After the open/none verdict, keep the auto-opened card's idle-exit reflex in step — a
      // real screen cancels it, otherwise it closes the card once the send settles.
      trackSlashExit(id, interactive);
      return decision;
    }

    // Open the card for a session whatever its screen says (a plain shell's
    // `interactive.active` may be null). Used by "Show terminal" and the refusal "Open terminal".
    function showTerminal(sessionId) {
      const id = sessionKey(sessionId);
      if (!id) return false;
      hideBanner();
      // A MANUAL open ends any idle-exit reflex this session still owed, so a card the owner
      // opened by hand is never closed by it.
      state.openedFor.delete(id);
      state.reflexOpenedFor.delete(id); // The reflex owns no card here
      state.screenSeen.delete(id);
      state.idleExitedFor.delete(id); // A manual open is the owner's, never the reflex's
      clearSettleTimer(id);
      openCard(id, 'manual');
      return true;
    }

    // The card closed — stop showing a banner that the card replaced, and drop any idle-exit
    // reflex it still owed.
    function onCardClose() {
      hideBanner();
      clearAllSettleTimers();
    }

    // The phone wants styled screens for the session its detail
    // view is showing, and ONLY while that session's slash window is armed — so a frame's screen
    // verdict can be read before the card opens, and the opt-in is dropped once the window is spent.
    // app.js ORs this into both subscribe-terminal-tail senders.
    function wantsScreen(sessionId) {
      const id = sessionKey(sessionId);
      if (!id) return false;
      if (!isActiveDetailSession(id)) return false;
      return slashWindowArmed(id);
    }

    // Which refusal copy carries an inline action, and what it does. Null everywhere else, so
    // setComposerStatus's new hook is a no-op for every other caller.
    function composerActionFor(code, sessionId) {
      if (String(code || '') !== 'session_waiting_for_approval') return null;
      const id = sessionKey(sessionId);
      return { label: 'Open terminal', run: () => { showTerminal(id); } };
    }

    // Draw (or clear) that one inline action inside the composer-status line. Uses textContent
    // and createElement only — never markup from data.
    function renderComposerAction(statusEl, action) {
      if (!statusEl) return;
      const existing = typeof statusEl.querySelector === 'function' ? statusEl.querySelector('.composer-status-action') : null;
      if (existing && existing.parentNode) existing.parentNode.removeChild(existing);
      if (!action || !action.label) return;
      const doc = state.deps.document || (typeof document === 'object' ? document : null);
      if (!doc || typeof doc.createElement !== 'function') return;
      const button = doc.createElement('button');
      button.type = 'button';
      button.className = 'composer-status-action';
      button.textContent = String(action.label);
      if (typeof action.run === 'function') {
        button.addEventListener('click', (event) => { event.preventDefault(); action.run(); });
      }
      statusEl.appendChild(button);
    }

    function configure(options = {}) {
      if (options.deps && typeof options.deps === 'object') state.deps = { ...state.deps, ...options.deps };
      return api;
    }

    function reset() {
      state.slashSentAt.clear();
      state.slashText.clear();
      state.openedFor.clear();
      state.reflexOpenedFor.clear();
      state.interactive.clear();
      state.screenSeen.clear();
      state.idleExitedFor.clear();
      for (const sessionId of [...state.windowTimers.keys()]) clearWindowTimer(sessionId);
      clearAllSettleTimers();
      hideBanner();
    }

    const api = {
      configure,
      reset,
      isSlashCommand,
      noteSlashSend,
      noteRefusal,
      onTailFrame,
      showTerminal,
      onCardClose,
      wantsScreen,
      composerActionFor,
      renderComposerAction,
      isBannerVisible,
      __state: () => state,
    };
    return api;
  }

  const api = createTriggers();
  api.createTriggers = createTriggers;
  return api;
});
