//@provides: createOwnerAskDismiss, setOwnerAskDismissProvider, dismissAsksForSession, noteSessionOpened
// NO @needs line: everything here is declared in this file (an EMPTY `//@needs:` line is not recognised
// by bin/client-globals-lint.js — its `\s*` after the colon swallows the newline and the next line
// becomes a bogus name).
// The dismiss
// machinery, split out of public/js/core/owner-asks-inbox.js.
//
// WHY the split: the inbox went over the 1500-line ratchet (tools/file-size-lint.js) once the
// dismiss-on-open behaviour landed, and public/index.html is line-frozen, so the machinery moves out instead of
// the markup — the same seam owner-asks-inbox-style.js and owner-asks-external.js already are.
//
// WHAT MOVED: `postDismiss`, `warnDismissFailed`, the mount's `dismissAsksForSession` /
// `noteSessionOpened` / `dismissOpenedAsk` with their ONE in-flight guard (`inFlightDismiss`), and the
// page-level `dismissAsksForSession` / `noteSessionOpened` the inbox publishes on `CtmOwnerAsks`.
//
// TWO SHAPES, ONE RULE — opening a session dismisses its need-you items,
// EXCEPT a non-dismissible ask (a hook park, whose Allow/Deny lives only in this inbox), and it
// must not be spelled twice:
//   * `createOwnerAskDismiss(ctx)` is the machinery a SURFACE owns: public/index.html's mounted inbox
//     and the phone's list (public/m/owner-asks.js) each build one over their own shown set, their own
//     fetch and their own local "answered" map, so both post exactly the same dismissal for the same
//     item — one `POST /api/owner-asks/decide` `{machine, id, decision:'dismiss', fingerprint, sessionId}`
//     per shown item of the session, never twice for one id (the shared in-flight guard).
//   * `dismissAsksForSession(machine, sessionId)` / `noteSessionOpened(sessionId)` are the PAGE's own,
//     acting on the surface the page registered (`setOwnerAskDismissProvider`). That is how
//     index.html's `activateTab` — the one convergence point of the sidebar row, the tab, `#session=`
//     and the pill — reaches them through `globalThis.CtmOwnerAsks`.
//
// Dual browser/node (owner-asks-inbox.js's own pattern): plain globals in the browser — the inbox
// resolves `createOwnerAskDismiss` & co global-first, exactly like its `_dep` — plus `module.exports`
// for the tests and for the node callers (public/m/owner-asks.js resolves it the same way it resolves
// the inbox). index.html and public/m/index.html load this file immediately BEFORE the inbox module.
//
// PRIVATE NAMES ARE `_oad…`. Three classic <script>s share ONE global namespace (owner-asks-external.js
// already took `_oa…`, the inbox owns the bare names), so a `function _text` here would silently
// shadow — or be shadowed by — the same name next door. The `_oad` prefix cannot collide with either.

function _oadText(value) {
  return value === null || value === undefined ? '' : String(value);
}

function _oadNoop() {}

/** 's item key: `machine/id`. '' for an ask that names neither. */
function _oadAskKey(ask) {
  const machine = _oadText(ask && ask.machine).trim();
  const id = _oadText(ask && ask.id).trim();
  return machine && id ? machine + '/' + id : '';
}

/** The menu fingerprint of a `choice` ask ('' for every other kind) — the extra half of its dismiss
 *  key, so a NEW menu shows the item again even at the same id. */
function _oadAskMenuFingerprint(ask) {
  if (!ask || typeof ask !== 'object' || _oadText(ask.kind).trim() !== 'choice') return '';
  const choice = ask.choice && typeof ask.choice === 'object' ? ask.choice : null;
  return _oadText(choice && choice.fingerprint).trim();
}

/**
 * The ONE predicate that says whether the owner
 * may dismiss an ask. `ask.dismissible === false` means the ask's answer is NOT shown in place (a Claude
 * hook park blocks the CLI, which draws nothing), so the ask is the only place with Allow/Deny and it
 * must never be hidden by "open the session" (the box refuses such a dismiss). Absent/true means
 * dismissible — today's behaviour, so an older box that omits the field is unchanged. The client reads
 * the FIELD, never a kind name.
 */
function _oadDismissible(ask) {
  return !(ask && ask.dismissible === false);
}

/**
 * The dismiss machinery one SURFACE owns, over that surface's own
 * state. `ctx.getShown()` is the asks it is displaying, `ctx.decided` the `machine/id` → ms map it
 * hides an answered item with, `ctx.fetchImpl` the fetch `ctx.decideOwnerAsk` posts `decision:'dismiss'`
 * through, `ctx.render()` the re-render after an optimistic mark and `ctx.now()` its clock. The caller
 * keeps both halves of the shared state: the same `decided` map is what its render filters on, and
 * `ctx.render` is what shows the mark. Never throws; a context missing a piece dismisses nothing.
 */
function createOwnerAskDismiss(ctx) {
  const c = ctx && typeof ctx === 'object' ? ctx : {};
  const getShown = typeof c.getShown === 'function' ? c.getShown : () => [];
  const fetchImpl = typeof c.fetchImpl === 'function' ? c.fetchImpl : null;
  const decideOwnerAsk = typeof c.decideOwnerAsk === 'function' ? c.decideOwnerAsk : null;
  const decided = c.decided instanceof Map ? c.decided : new Map();
  const now = typeof c.now === 'function' ? c.now : Date.now;
  const render = typeof c.render === 'function' ? c.render : _oadNoop;
  // The surface's durable per-browser hide, or null in
  // a realm without public/js/core/owner-asks-hidden.js (the click then hides nothing, but never throws).
  const hidden = c.hidden && typeof c.hidden.hide === 'function' ? c.hidden : null;
  const canPost = !!(fetchImpl && decideOwnerAsk);
  const inFlightDismiss = new Set(); // `machine/id` keys with a dismiss POST in flight

  /** the injected clock, as a finite ms — one number per mark. */
  function clockMs() {
    const at = Number(now());
    return Number.isFinite(at) ? at : Date.now();
  }

  /** The asks this surface is showing; anything unreadable in the list is dropped. */
  function shownAsks() {
    const list = getShown();
    return (Array.isArray(list) ? list : []).filter((ask) => ask && typeof ask === 'object');
  }

  /** a dismiss that did not land says so once, with its status. Never throws, never toasts. */
  function warnDismissFailed(status) {
    if (typeof console === 'undefined' || typeof console.warn !== 'function') return;
    console.warn('[owner-asks] dismiss failed', status);
  }

  /**
   * One `dismiss` POST per id, through the ONE in-flight guard: an id already
   * being dismissed is never posted twice, so "Go to session" + the activation it triggers posts
   * exactly once. A POST that does not land takes the optimistic mark back (the frame still lists the
   * item) and says so once in the log.
   */
  function postDismiss(machine, ids, fingerprint, sessionId) {
    if (!canPost) return;
    for (const one of ids) {
      const key = machine + '/' + one;
      if (inFlightDismiss.has(key)) continue;
      inFlightDismiss.add(key);
      decideOwnerAsk(fetchImpl, {
        machine: machine, id: one, decision: 'dismiss', fingerprint: fingerprint, sessionId: sessionId,
      })
        .then((result) => {
          inFlightDismiss.delete(key);
          if (!result || result.ok !== true) {
            decided.delete(key);
            warnDismissFailed(result && result.status);
            render();
          }
        })
        .catch(() => {
          // HANDLE: a dismissed item whose request never landed is shown again, as a failed decide is.
          inFlightDismiss.delete(key);
          decided.delete(key);
          warnDismissFailed(0);
          render();
        });
    }
  }

  /**
   * One `dismiss` per currently-shown item of `machine`+`sessionId`, each
   * carrying the item's own fingerprint and the session id. A blank `machine` matches every machine —
   * a session id is a UUID — and each item's own machine is what the POST names. Returns the number of
   * items it posted (a resolved promise). An item the owner already answered, or one whose
   * dismiss is already in flight, is never re-posted.
   */
  function dismissAsksForSession(machine, sessionId) {
    const wanted = _oadText(sessionId).trim();
    const box = _oadText(machine).trim();
    let posted = 0;
    if (wanted && canPost) {
      // The surface's shown set is what its render paints: the two guards below are the same `decided`
      // map that hides a locally-answered item from it.
      for (const ask of shownAsks()) {
        if (ask.derived === true) continue; // a derived row has no server ask to dismiss
        // a NON-DISMISSIBLE ask (a hook park) is never posted — no optimistic `decided` mark, no
        // POST. The box would refuse it 409 `not_dismissible` anyway; skipping here is what keeps
        // the item from blinking out of this surface for OWNER_ASK_DECIDED_TTL_MS on a refused dismiss.
        if (!_oadDismissible(ask)) continue;
        if (_oadText(ask.sessionId).trim() !== wanted) continue;
        const askMachine = _oadText(ask.machine).trim();
        if (box && askMachine !== box) continue;
        const key = _oadAskKey(ask);
        if (!key || decided.has(key) || inFlightDismiss.has(key)) continue;
        decided.set(key, clockMs());
        postDismiss(askMachine, [_oadText(ask.id).trim()], _oadAskMenuFingerprint(ask), wanted);
        posted += 1;
      }
      if (posted) render();
    }
    return Promise.resolve(posted);
  }

  /** The owner opened `sessionId` by ANY route — dismiss its shown items on every machine. */
  function noteSessionOpened(sessionId) {
    return dismissAsksForSession('', sessionId);
  }

  /**
   * "Go to session" dismisses the item it opens: the owner has seen the context and may choose not to
   * answer. The item leaves BOTH surfaces at once (the same optimistic mark a decision uses), without
   * waiting for the next frame, and a `dismiss` POST hides it on the owning machine for every hub,
   * browser and phone. Nothing about the ask itself changes — an approval stays pending in its session.
   *
   * A DERIVED ask (an older box's session row) carries no machine/id, so it is skipped: its item is not
   * decidable over HTTP at all (409 derived_not_decidable), and navigation already happened.
   *
   * a NON-DISMISSIBLE ask (a hook park) carries `data-owner-ask-dismissible="0"` on its button and
   * is skipped here too — the mark and the POST are omitted, while the navigation the caller performs
   * regardless still happens. Its Allow/Deny lives only in this inbox, so it must stay visible.
   *
   * A failed POST quietly puts the item back on the next render — no toast, no outcome sentence: the
   * owner is already where they asked to be, and the frame still lists the item.
   */
  function dismissOpenedAsk(button) {
    if (!button || typeof button.getAttribute !== 'function' || !canPost) return;
    // the renderer marks a non-dismissible row's "Go to session" button; navigation is done by the
    // caller (index.html's onOpenSession) and is unaffected by this early return.
    if (_oadText(button.getAttribute('data-owner-ask-dismissible')).trim() === '0') return;
    const machine = _oadText(button.getAttribute('data-owner-ask-machine')).trim();
    const id = _oadText(button.getAttribute('data-owner-ask-id')).trim();
    if (!machine || !id) return;
    const ids = id.split(',').map((one) => one.trim()).filter(Boolean);
    const fingerprint = _oadText(button.getAttribute('data-owner-ask-fingerprint')).trim();
    // the button carries the ask's own sessionId, so the dismissal records the session it belongs to.
    const sessionId = _oadText(button.getAttribute('data-owner-ask-session')).trim();
    for (const one of ids) decided.set(machine + '/' + one, clockMs());
    render();
    postDismiss(machine, ids, fingerprint, sessionId);
  }

  /**
   * The click behind every card's Dismiss button: hide the card on THIS browser at once (durable,
   * no owner proof, never refused) and only then post `decision:'dismiss'` — and only when the ask is
   * server-dismissible. A non-dismissible ask (`dismissible === false`, a hook park whose Allow/Deny lives
   * only in this inbox) and an EXTERNAL item (its own `run`) are hidden locally but never posted.
   *
   * A DERIVED `question:` card IS posted — the decide route
   * records the ledger entry and answers `202 {queued:true, derived:true}` (a 2xx is success) — so a hub
   * with no frame from the owning machine still learns of the dismissal. A derived NON-question item keeps
   * today's local-only behaviour (`409 derived_not_decidable`). The hide does not depend on the POST, so a
   * 403 can never bring the card back. Never throws.
   */
  function hideAsk(button) {
    if (!button || typeof button.getAttribute !== 'function') return;
    const machine = _oadText(button.getAttribute('data-owner-ask-machine')).trim();
    const id = _oadText(button.getAttribute('data-owner-ask-id')).trim();
    if (!machine || !id) return;
    const ids = id.split(',').map((one) => one.trim()).filter(Boolean);
    const fingerprint = _oadText(button.getAttribute('data-owner-ask-fingerprint')).trim();
    if (hidden) for (const one of ids) hidden.hide(machine, one, fingerprint);
    render();
    // The server POST is sent only for a live, dismissible ask of THIS surface (the card's own flags say
    // which it is; `shownAsks()` is the same set the renderer drew from).
    if (_oadText(button.getAttribute('data-owner-ask-dismissible')).trim() === '0') return;
    if (_oadText(button.getAttribute('data-owner-ask-external')).trim() === '1') return;
    const isQuestion = ids.length > 0 && ids.every((one) => one.startsWith('question:'));
    if (_oadText(button.getAttribute('data-owner-ask-derived')).trim() === '1' && !isQuestion) return;
    const ask = shownAsks().find((one) => _oadAskKey(one) === machine + '/' + id);
    if (!ask || ask.external === true || !_oadDismissible(ask)) return;
    if (ask.derived === true && !isQuestion) return;
    const sessionId = _oadText(ask.sessionId).trim();
    for (const one of ids) decided.set(machine + '/' + one, clockMs());
    postDismiss(machine, ids, fingerprint, sessionId);
  }

  return {
    decided: decided,
    hideAsk: hideAsk,
    warnDismissFailed: warnDismissFailed,
    postDismiss: postDismiss,
    dismissOpenedAsk: dismissOpenedAsk,
    dismissAsksForSession: dismissAsksForSession,
    noteSessionOpened: noteSessionOpened,
  };
}

// ── the page's own: the wrapper index.html's `activateTab` reaches through `globalThis.CtmOwnerAsks` ──

let _oadPageDismissProvider = null;

/**
 * The page registers the surface its `dismissAsksForSession`/`noteSessionOpened` act on — for
 * index.html, the inbox mount itself (`_panelMount`), so the first call mounts the inbox exactly as the
 * wrapper did before the split. A page that registers nothing dismisses nothing.
 */
function setOwnerAskDismissProvider(provider) {
  _oadPageDismissProvider = typeof provider === 'function' ? provider : null;
  return _oadPageDismissProvider;
}

/** The page's mounted surface, or null while the page has none. */
function _oadPageDismiss() {
  if (typeof _oadPageDismissProvider !== 'function') return null;
  const surface = _oadPageDismissProvider();
  return surface && typeof surface === 'object' ? surface : null;
}

/**
 * The page's dismisser: one `dismiss` per shown item of `machine`+`sessionId`,
 * as the count posted. The page singleton owns the shown set and the in-flight guard; a caller with its
 * own mount calls `mountOwnerAskInbox(...).dismissAsksForSession` instead. Never throws.
 */
function dismissAsksForSession(machine, sessionId) {
  const page = _oadPageDismiss();
  return page ? page.dismissAsksForSession(machine, sessionId) : Promise.resolve(0);
}

/**
 * The owner opened `sessionId` by ANY route — the sidebar row, a tab, `#session=` or the pill's
 * "Go to session" — dismiss every currently-shown item of that session, on every machine (a session id
 * is a UUID). index.html's `activateTab` calls this through `globalThis.CtmOwnerAsks`; never throws.
 */
function noteSessionOpened(sessionId) {
  const page = _oadPageDismiss();
  return page ? page.noteSessionOpened(sessionId) : Promise.resolve(0);
}

if (typeof module !== 'undefined' && module.exports) {
  module.exports = {
    createOwnerAskDismiss, setOwnerAskDismissProvider, dismissAsksForSession, noteSessionOpened,
  };
}
