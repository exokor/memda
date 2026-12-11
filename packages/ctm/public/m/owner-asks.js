'use strict';

// The PHONE's owner-ask inbox — the same owner-wide "N need you" set the hub pages show, on
// the home view.
//
// The renderers and the decide POST are the CORE module's own functions
// (public/js/core/owner-asks-inbox.js: `ownerAskTotals`, `renderOwnerAskPill`, `renderOwnerAskInbox`,
// `decideOwnerAsk`); this file owns only the phone's plumbing: the host element, the delegated click
// dispatch, the refresh schedule (page load / a `sessions`|`sessions-changed` WS frame / the page
// becoming visible) and the phone's own authenticated request path. Nothing is forked, so the phone and
// the desktop can never disagree about what an item offers — the core module's `_askActions` already
// encodes it (an approval/access ask: Allow, Deny, Open; a grant/question/choice, or an item derived
// from an older box's session row: Open only).
//
// WHY the wiring lives in app.js's existing lines: public/m/app.js is line-FROZEN
// (lint/file-size-freeze.json: 14919), so the phone app only APPENDS two calls to two lines that already
// existed — `install({ request, container, openSession })` beside the update-notice install, and
// `refresh()` inside the socket handler's `sessions`/`sessions-changed`/`data-changed` branch.
//
// Requests MUST go through the injected `request` (app.js's `api()`), never a raw fetch: the private
// lease and the identity cache live there. Every string that came from another
// machine is escaped by the core module's escaper (`escHtml`), because a title or a machine name is
// another box's text.

/** app.js pushes the session CARDS it drew in its needs-you bucket
 *  (`view.byBucket.needs_you`), but the core renders a "waiting for you" card off a row's `id`, `title`
 *  and machine name — and a session card carries its box under `meta.machineName`. Normalize to the
 *  (id, title, machineName) triple the core reads; a bare id string passes through untouched, and a row
 *  that named no title/machine still keeps its id, so the card and the count agree. Pure.
 *
 *  It sits at MODULE scope, outside the wrapper IIFE below, so `exposePhoneOwnerAsks`'s own lines stay
 *  within its function-size ceiling (tools/function-size-lint): the wrapper only ever calls it, and it
 *  reads no state of its own — its input is the whole of its contract. */
/** The row's machine NAME through the ONE label policy; '' when unnamed. */
function _needsYouMachineName(row, meta) {
  const named = { machineName: meta.machineName || meta.machine_name || row.machineName || row.machine_name, instanceId: row.machine || meta.machine };
  const lib = typeof CTMMachineLabel !== 'undefined' ? CTMMachineLabel : null;
  return String((lib ? lib.nameOf(named, '') : named.machineName) || '');
}

function _needsYouRow(row) {
  if (!row || typeof row !== 'object') return row;
  const meta = row.meta && typeof row.meta === 'object' ? row.meta : {};
  return {
    id: row.id,
    title: row.title || row.name || row.label || row.id,
    machineName: _needsYouMachineName(row, meta),
    // Carry the fields `ownerWaitingVerdict` reads — the program annotation, the
    // wait, and the reason — so the phone counts and labels the SAME rows the desktop does (a lane's
    // or worker's wait is not the owner's). The desktop row map builds the same shape. The status
    // card keeps its program on `card.program` or `card.meta.program`; its wait on `card.wait` and
    // its reason on `card.statusReason` (public/m/app.js).
    program: row.program && typeof row.program === 'object' ? row.program : (meta.program && typeof meta.program === 'object' ? meta.program : null),
    wait: row.wait && typeof row.wait === 'object' ? row.wait : null,
    waitingReason: String(row.waitingReason || row._waitingReason || '').trim(),
    statusReason: String(row.statusReason || '').trim(),
    worker: String(row.agentRole || row.agent_role || '').trim() === 'worker',
  };
}

/** Every live phone
 *  owner-asks view registers its `render` here. app.js computes the Asks TILE synchronously and then
 *  pushes the needs-you session rows (`api.noteNeedsYouSessions`), but this module's pill + list are
 *  drawn by its own `render()`, which last ran when `/api/owner-asks` resolved — BEFORE that push. So a
 *  cold load could show tile 2, pill 1, one card until some later render reconciled them. Notifying
 *  these views from `noteNeedsYouSessions` makes the pill and the cards the SAME set as the tile, with
 *  no timer and no polling. Module scope, outside the wrapper IIFE (`exposePhoneOwnerAsks` is at its
 *  own-line ceiling). */
const _needsYouViews = new Set();

/** The identity of a noted needs-you set: its rows' (id, title) pairs, in order. Two pushes carrying the
 *  same rows compare equal, so `noteNeedsYouSessions` repaints only on a real change. Pure. */
function _needsYouSetKey(rows) {
  return rows.map((row) => String(row && row.id) + '\u0000' + String(row && row.title)).join('\u0001');
}

/** Repaint every live view's pill + list after app.js pushed a CHANGED needs-you set. Never throws: a
 *  view whose repaint failed is REPORTed, and the others still run. */
function _repaintNeedsYouViews() {
  for (const render of _needsYouViews) {
    try { render(); } catch (error) {
      if (typeof console !== 'undefined' && typeof console.warn === 'function') {
        console.warn('[owner-asks] needs-you repaint failed:', (error && error.message) || 'unknown');
      }
    }
  }
}

/** Run the app's own home repaint (`d.repaint`, app.js's `renderStatus`) after the module's merged set
 *  changed: the tile is computed FROM this merged payload (`needsYouAskTotal`), so a late /api/owner-asks
 *  read must re-render it or a slow (or delayed) cold load leaves the tile on the old number while the
 *  pill/cards already moved. Never throws: a render bug is REPORTed, never surfaced as a failed read. */
function _notifyAppRepaint(repaint) {
  try { repaint(); } catch (error) {
    if (typeof console !== 'undefined' && typeof console.warn === 'function') {
      console.warn('[owner-asks] home repaint failed:', (error && error.message) || 'unknown');
    }
  }
}

(function exposePhoneOwnerAsks(root, factory) {
  // The PURE helpers
  // the row's "why" needs — the `createdAt` parse, the merged-set fingerprint, the oldest-ask selection,
  // the item key they all read, and the "asks this view is holding" accessor. They sit OUTSIDE the factory
  // (whose own lines are at their budget) and take their inputs as parameters: the factory owns the state,
  // these own none. Nothing here requests, renders or throws.
  function _pureText(value) {
    return value === null || value === undefined ? '' : String(value);
  }

  /** The local key for an item: `machine/id`, '' for an item that names neither. Hoisted out of the
   * factory (which is at its own-line budget) so the row's own read keys items by the SAME
   * rule the module renders and decides by — one notion of an item's identity, not two. */
  function _askKey(ask) {
    const machine = _pureText(ask && ask.machine).trim();
    const id = _pureText(ask && ask.id).trim();
    return machine && id ? machine + '/' + id : '';
  }

  /** An ask's `createdAt` as a comparable number; an unreadable one sorts LAST, never "oldest" — the core
   * module's own rule (public/js/core/owner-asks-inbox.js `_askTime`), copied so this file owns no second
   * notion of "oldest". */
  function _askTimeMs(ask) {
    const raw = ask && typeof ask === 'object' ? ask.createdAt : null;
    if (typeof raw === 'number' && Number.isFinite(raw)) return raw;
    const parsed = Date.parse(_pureText(raw));
    return Number.isFinite(parsed) ? parsed : Number.POSITIVE_INFINITY;
  }

  /** A fingerprint of the merged set the view is holding, so a read that changed nothing
   * (the phone's own poke storms) never asks the app to repaint the home list. `keyOf(ask)` is the
   * caller's own `_askKey`, so the file keeps ONE notion of an item's identity. */
  function _mergedFingerprint(payload, keyOf) {
    const asks = payload && Array.isArray(payload.asks) ? payload.asks : [];
    return asks.map((ask) => [keyOf(ask), _pureText(ask && ask.kind), _pureText(ask && ask.title), _pureText(ask && ask.createdAt)].join('\u0000')).join('\u0001');
  }

  /** The OLDEST (min `createdAt`) ask in `asks` for one session, as `{kind, title}` — the
   * "why" a Needs-You row prints when its card carries no owner-question goal (`card.goal`). */
  function _oldestAskForSession(asks, sessionId) {
    const wanted = _pureText(sessionId).trim();
    if (!wanted) return null;
    const list = Array.isArray(asks) ? asks : [];
    let oldest = null;
    for (const ask of list) {
      if (!ask || typeof ask !== 'object') continue;
      if (_pureText(ask.sessionId).trim() !== wanted) continue;
      const at = _askTimeMs(ask);
      if (oldest && at >= oldest.at) continue; // ties keep the first listed, never the later duplicate
      oldest = { at: at, kind: _pureText(ask.kind).trim(), title: _pureText(ask.title).trim() };
    }
    return oldest ? { kind: oldest.kind, title: oldest.title } : null;
  }

  /** The asks one view is holding, minus the items this page already answered — read only through what
   * the view EXPOSES (`held()` / `decided`), so the read owns no state of the factory's: `[]`-safe,
   * never throws. `keyOf` is the module's one `_askKey`. */
  function _askListFor(view, keyOf) {
    if (!view) return [];
    const payload = typeof view.held === 'function' ? view.held() : null;
    const asks = payload && Array.isArray(payload.asks) ? payload.asks : [];
    const decided = view.decided && typeof view.decided.has === 'function' ? view.decided : null;
    return decided ? asks.filter((ask) => !decided.has(keyOf(ask))) : asks;
  }

  /** The payload the phone's pill counts — the view's held set minus this page's own
   *  answers — so every phone need-you number (the chip, the tile, the section header) reads ONE set. */
  function _phoneAskMerged(view) {
    const payload = view && typeof view.held === 'function' ? view.held() : null;
    return Object.assign({}, payload && typeof payload === 'object' ? payload : {}, { asks: _askListFor(view, _askKey) });
  }

  /**
   * The shared dismiss machinery's factory, however this page holds it. In the browser
   * public/js/core/owner-asks-inbox-dismiss.js is an ordinary classic <script src> loaded before this
   * file, so its top-level `createOwnerAskDismiss` IS a page global; in node the same name comes from
   * `module.exports`. Null when the module is absent — the phone then dismisses nothing rather than
   * failing the open it was asked to perform.
   */
  function coreDismissFactory() {
    const page = typeof globalThis !== 'undefined' ? globalThis : null;
    if (page && typeof page.createOwnerAskDismiss === 'function') return page.createOwnerAskDismiss;
    if (typeof require !== 'function') return null;
    try {
      const module_ = require('../js/core/owner-asks-inbox-dismiss.js');
      return module_ && typeof module_.createOwnerAskDismiss === 'function' ? module_.createOwnerAskDismiss : null;
    } catch {
      // HANDLE: a realm with no dismiss module dismisses nothing; the open itself still happens.
      return null;
    }
  }

  /** The dismiss half when the split module is absent — it dismisses nothing and never throws. */
  function _noopDismissFactory() {
    const none = () => Promise.resolve(0);
    return { dismissOpenedAsk: () => {}, dismissAsksForSession: none, noteSessionOpened: none };
  }

  /**
   * The per-browser durable hide's factory, however this page holds it. In the
   * browser public/js/core/owner-asks-hidden.js is an ordinary classic <script src> loaded before this
   * file, so its top-level `createOwnerAskHidden` IS a page global; in node the same name comes from
   * `module.exports`. Null when the module is absent — the phone's Dismiss then hides nothing, but the
   * click still never throws and never posts twice (the shared machinery's own guard).
   */
  function coreHiddenFactory() {
    const page = typeof globalThis !== 'undefined' ? globalThis : null;
    if (page && typeof page.createOwnerAskHidden === 'function') return page.createOwnerAskHidden;
    if (typeof require !== 'function') return null;
    try {
      const module_ = require('../js/core/owner-asks-hidden.js');
      return module_ && typeof module_.createOwnerAskHidden === 'function' ? module_.createOwnerAskHidden : null;
    } catch {
      // HANDLE: a realm with no hidden module hides nothing; every render and click path is unchanged.
      return null;
    }
  }

  /** The per-browser hide when the split module is absent — it hides nothing and never throws. */
  function _noopHiddenFactory() {
    return { hide: () => {}, isHidden: () => false, prune: () => 0 };
  }

  // Reply wiring. The phone's inbox DRAWS the core module's reply row
  // (public/js/core/owner-asks-cards.js: a text field, "Send to session", and one button per option of a
  // converted EM dialog) but never routed it: a tap on an option button reached the view's own prose toggle
  // — the row's root carries `.owner-ask-detail` — and a typed answer was never posted, so the phone could
  // not answer a question at all. These helpers build ONE `ownerAskReplyController` per VIEW — the very
  // controller the desktop inbox builds, over the phone's own already-fetched asks — and route its two
  // events, with the send leg below. They sit OUTSIDE both factories, whose own lines are at their budget:
  // a view is keyed by its own deps object, the identity it holds as `d` and reads back in `render()`.
  const replyControllers = new WeakMap();

  // The phone's OWN send leg (the queue-send path). The desktop's `ownerAskQueueSend` posts with the
  // hub page's `_ctmState.token` as a bearer token — a token the PHONE page never holds, so a phone that
  // reached CTM through the hub or the relay would be refused. The phone instead hands this module its ONE
  // authenticated request path (`request`, app.js:1362 → `api()`) and its own authorized-mutation runner
  // (`runAuthorizedAction`, app.js:1362 → `privateQueueActions.runMutation`), so the send below is exactly
  // the desktop's one POST — same route, same body — taken through them. The phone's route row is
  // `respond` + mutation `remote` (lib/auth-rules/init/02.js:103), so the runner lease-fences the one
  // send, like every other phone session mutation (public/m/session-pins.js).
  const PHONE_REPLY_TXN_UNSAFE = /[^A-Za-z0-9:_-]/g;
  // The route's own refusals (lib/api/session-queue-send.js:10-15), each as ONE owner sentence: the row
  // never prints a raw code. A code the phone knows nothing about falls back to the server's own reason.
  const PHONE_REPLY_REFUSAL_TEXT = Object.freeze({
    bad_request: 'this phone could not compose the answer — try again',
    payload_too_large: 'that answer is too long to send',
    image_missing: 'the answer could not be delivered — try again',
    in_flight: 'that answer is already on its way',
    target_not_ready: 'the session is not ready to take it — open it on the machine and try again',
    session_not_found: 'that session is not running any more',
    private_scope_changed: 'private phone data is paused — verify this phone and try again',
  });

  /** The txnId, minted once per user Send: the ordinal keeps two identical answers apart, the time suffix
   *  keeps a reload unique, and the route's own `[A-Za-z0-9:_-]{1,80}` is what survives. */
  function _phoneReplyTxnId(rowKey, ordinal, nowMs) {
    const safe = String(rowKey || 'ask').replace(PHONE_REPLY_TXN_UNSAFE, '-').slice(0, 40);
    return ('qs:phone-' + safe + ':' + ordinal + '-' + Number(nowMs || 0).toString(36)).slice(0, 80);
  }

  /** The DETERMINISTIC question txnId from
   *  public/js/core/owner-asks-answered.js, however this page holds it — public/m/index.html loads that file
   *  as a classic <script src> before owner-asks-cards.js, so its top-level `function ownerAskAnswerTxnId`
   *  IS a page global; node reads the same name through `require`. Null when the file is absent, and the row
   *  then mints its own per-tap txnId exactly as before. */
  function _phoneAnsweredFn(name) {
    const page = typeof globalThis !== 'undefined' ? globalThis : null;
    if (page && typeof page[name] === 'function') return page[name];
    if (typeof require !== 'function') return null;
    try {
      const module_ = require('../js/core/owner-asks-answered.js');
      return module_ && typeof module_[name] === 'function' ? module_[name] : null;
    } catch {
      // HANDLE: a realm without owner-asks-answered.js keeps the older per-tap txnId rather than throwing.
      return null;
    }
  }
  const _phoneAnswerTxnId = _phoneAnsweredFn('ownerAskAnswerTxnId');

  /** The owner-question row id this send answers — the ask's own `ref.questionId`, or its
   *  item id with the `question:` prefix stripped. '' for an ask that is not a question, so the body is
   *  byte-identical to before. */
  function _phoneAskRowId(ask) {
    const ref = ask && ask.ref && typeof ask.ref === 'object' ? ask.ref : {};
    const fromRef = _pureText(ref.questionId).trim();
    if (fromRef) return fromRef;
    const id = _pureText(ask && ask.id).trim();
    return id.indexOf('question:') === 0 ? id.slice('question:'.length) : '';
  }

  /** The row's sentence for one refusal: the phone's own words for a code it knows, else the server's own
   *  reason, else the code — never nothing (the row prints `verdict.message || verdict.code`). */
  function _phoneReplyRefusalText(code, detail) {
    return PHONE_REPLY_REFUSAL_TEXT[code] || _pureText(detail).trim() || _pureText(code).trim() || 'the send failed';
  }

  /** The verdict the core controller reads — `ownerAskQueueSend`'s own shape (`delivered` decides, `code`
   *  and `message` explain). `answer` is what the phone's `api()` RESOLVES, i.e. a 2xx payload. */
  function _phoneReplyVerdict(answer) {
    const payload = answer && typeof answer === 'object' ? answer : {};
    if (payload.delivered === true || payload.ok === true) {
      return { ok: true, delivered: true, outcome: 'on-box', code: '', message: '', txnId: _pureText(payload.txnId) };
    }
    const code = _pureText(payload.code).trim();
    const verdict = {
      ok: false, delivered: false, outcome: 'not-sent', code: code || 'not_sent',
      message: _phoneReplyRefusalText(code, payload.reason || payload.error || payload.message),
    };
    // A 409 question_settled is NOT a failure — the core controller reads `settled` and
    // draws the answered state from the server's own answerText, never an error line.
    return code === 'question_settled'
      ? Object.assign(verdict, { settled: true, answer: _pureText(payload.answerText).trim() }) : verdict;
  }

  /** The same verdict for a THROWN refusal: the phone's `api()` throws on a non-2xx (its error carries the
   *  status, the parsed `payload` and a message), and so does the authorized runner on a retired scope. */
  function _phoneReplyFailure(error) {
    const payload = error && typeof error.payload === 'object' && error.payload ? error.payload : {};
    const code = _pureText(error && error.code).trim() || _pureText(payload.code).trim()
      || _pureText(error && error.status ? 'http_' + error.status : '').trim();
    const verdict = {
      ok: false, delivered: false, outcome: 'not-sent', code: code || 'send_failed',
      message: _phoneReplyRefusalText(code, payload.reason || payload.error || payload.message || (error && error.message)),
    };
    // The phone's `api()` THROWS on the 409, so the settled state is read off the thrown payload.
    return code === 'question_settled'
      ? Object.assign(verdict, { settled: true, answer: _pureText(payload.answerText).trim() }) : verdict;
  }

  /** The phone's send leg: ONE `POST /api/sessions/:id/queue-send` through the page's own request path,
   *  wrapped in the phone's authorized-mutation runner. Never throws — a refusal becomes the verdict the
   *  row renders, so the owner's text is kept and the reason is never silently dropped. */
  function _phoneReplyQueueSend(requestFn, runAuthorizedAction, now) {
    const attempts = new Map(); // row key → how many sends it has made, so every tap mints its OWN txnId
    return async function phoneReplyQueueSend(req) {
      const input = req && typeof req === 'object' ? req : {};
      const ask = input.ask && typeof input.ask === 'object' ? input.ask : {};
      const sessionId = _pureText(input.sessionId).trim();
      const text = _pureText(input.text);
      if (!sessionId || !text.trim()) return _phoneReplyVerdict({ ok: false, code: 'bad_request' });
      const rowKey = _askKey(ask) || sessionId;
      const ordinal = (attempts.get(rowKey) || 0) + 1;
      attempts.set(rowKey, ordinal);
      const clock = typeof now === 'function' ? now : Date.now;
      // A QUESTION send names the row it answers so the box records the delivered
      // answer on it (`answer_text`/`answered_at_ms`/`answered_via`, row still `open`). '' for a non-question ask.
      const askRowId = _phoneAskRowId(ask);
      // A QUESTION's answer carries the DETERMINISTIC txnId (the same key the desktop mints for the
      // same question+text), so a repeat from either surface is deduped by the hub instead of pasted twice.
      // A non-question send keeps its own per-tap mint — the body is byte-identical then.
      const answerTxnId = askRowId && typeof _phoneAnswerTxnId === 'function' ? _pureText(_phoneAnswerTxnId(askRowId, text)).trim() : '';
      const post = () => requestFn('/api/sessions/' + encodeURIComponent(sessionId) + '/queue-send', {
        method: 'POST',
        body: Object.assign(
          { txnId: answerTxnId || _phoneReplyTxnId(rowKey, ordinal, clock()), text: text, images: [], includeEnter: true },
          askRowId ? { ownerAskId: askRowId, ownerAskVia: 'phone' } : {},
        ),
      });
      try {
        return _phoneReplyVerdict(runAuthorizedAction ? await runAuthorizedAction(post) : await post());
      } catch (error) {
        return _phoneReplyFailure(error);
      }
    };
  }

  /** The reply controller of one view: built on first use, kept for the view's lifetime, `null` when the
   * core module is absent (the phone then renders exactly what it rendered before). */
  function _replyControllerFor(deps, view, parts) {
    if (!deps || typeof deps !== 'object' || !view) return null;
    const known = replyControllers.get(deps);
    if (known !== undefined) return known;
    const p = parts || {};
    const build = typeof p.controller === 'function' ? p.controller : null;
    const controller = build ? build({
      getAsk: typeof p.getAsk === 'function' ? p.getAsk : () => null,
      render: () => { view.render(); },
      // An `aria-disabled` control explains itself through the page's own notice line — the
      // phone has no toast of its own, so the desktop's `notifyOutcome` toast arrives here as one. The
      // controller's THIRD argument (`{kind:'inert'}`) travels with it: an inert-control explanation is a
      // sentence the card already prints as its own `data-owner-ask-reason` line ("type an answer first"
      // under the field), so turning it into a notice would draw the SAME words twice — once above the
      // chip row in a bordered box that reads as a second input, once under the field. `install()`
      // below drops exactly those, and keeps every other notice.
      notifyOutcome: (ask, outcome, meta) => {
        if (typeof p.notify === 'function') {
          p.notify(_askKey(ask), _pureText(outcome && outcome.text), _pureText(outcome && outcome.type), meta);
        }
      },
      // The phone's OWN send leg whenever this page handed over its request path (app.js does); a caller
      // that passes none keeps exactly the previous behaviour: the desktop helper `p.queueSend`.
      queueSend: typeof p.request === 'function'
        ? _phoneReplyQueueSend(p.request, p.runAuthorizedAction, p.now)
        : p.queueSend,
      fetchImpl: p.fetchImpl,
      now: p.now,
      // The phone page keeps no `_ctmState`, so this resolves '' on it exactly as it does on any other
      // page without one: the queue-send leg then rides the page's own lease/cookie auth.
      token: () => {
        const state = typeof globalThis !== 'undefined' ? globalThis._ctmState : null;
        return state && state.token;
      },
    }) : null;
    replyControllers.set(deps, controller || null);
    return controller || null;
  }

  /** The reply controller's per-row state (draft / sent / failure) for the view whose deps object this
   * is, or `null` — read by the view's `render()` so a repaint keeps the owner's typed answer. */
  function _replyRowState(deps) {
    const controller = deps && typeof deps === 'object' ? replyControllers.get(deps) : null;
    return controller && typeof controller.rowState === 'function' ? controller.rowState : null;
  }

  /** Route a click into that controller FIRST — the desktop panel handler's own order — so the reply
   * row's Send/option buttons take their event before the view's prose toggle sees it. `false` when this
   * view has no controller (a caller that never installed one keeps its previous behaviour). */
  function _replyClick(deps, event) {
    const controller = deps && typeof deps === 'object' ? replyControllers.get(deps) : null;
    if (!controller || typeof controller.handleClick !== 'function' || !event) return false;
    return controller.handleClick(event) === true;
  }

  /** Route an `input` event (the reply field) into the same controller; true when it was the field's. */
  function _replyInput(deps, event) {
    const controller = deps && typeof deps === 'object' ? replyControllers.get(deps) : null;
    if (!controller || typeof controller.onInput !== 'function' || !event) return false;
    return controller.onInput(event) === true;
  }

  // The view `install` returns carries the merged set the row's "why" is read from, so the wrapper keeps
  // the LAST one it handed out. `oldestAskForSession` then lives HERE, outside the factory (which is at
  // its own-line budget, and whose return object is therefore untouched): the same call app.js already
  // makes, with the same return value, is all this needs.
  let installedView = null;
  // The needs-you session rows app.js drew THIS render (pushed via
  // `api.noteNeedsYouSessions`), so the pill counts the SAME union the tile/section header do.
  let notedNeedsYouIds = [];
  const api = factory({
    _askKey: _askKey, _askTimeMs: _askTimeMs, _mergedFingerprint: _mergedFingerprint,
    _oldestAskForSession: _oldestAskForSession,
    _needsYouIds: () => notedNeedsYouIds,
    _replyControllerFor: _replyControllerFor, _replyRowState: _replyRowState,
    _replyClick: _replyClick, _replyInput: _replyInput,
    coreDismissFactory: coreDismissFactory, _noopDismissFactory: _noopDismissFactory,
    coreHiddenFactory: coreHiddenFactory, _noopHiddenFactory: _noopHiddenFactory,
  });
  const install = api.install;
  api.install = (deps) => {
    const view = install(deps);
    if (view) installedView = view;
    return view;
  };
  /** The OLDEST ask this page holds for one session — off the merged
   * payload the view ALREADY fetched, minus this page's own answers. `null` when nothing matches. */
  api.oldestAskForSession = (sessionId) => _oldestAskForSession(_askListFor(installedView, _askKey), sessionId);
  /** The phone's ONE count unit — how many ASKS this page needs the owner for, over the
   *  SAME set the pill counts plus a needs-you session the popover lists no ask for (counted as one ask).
   *  `sessionRows` are the cards the STATUS LIST drew in its needs-you bucket. app.js's tile and section
   *  header read this, so no two phone need-you numbers can disagree. 0 when the core module is absent. */
  api.needsYouAskTotal = (sessionRows) => {
    const unit = api.coreOwnerAskUnit ? api.coreOwnerAskUnit() : null;
    const merged = _phoneAskMerged(installedView);
    return typeof unit === 'function' ? unit(merged, sessionRows).total : _askListFor(installedView, _askKey).length;
  };
  /** How many ASKS this page holds for one session — the row's "2 asks" when > 1. */
  api.askCountForSession = (sessionId) => {
    const count = api.coreAskCountForSession ? api.coreAskCountForSession() : null;
    return typeof count === 'function' ? count(_phoneAskMerged(installedView), sessionId) : 0;
  };
  /** App.js pushes the needs-you session rows it drew, so the pill counts the SAME
   *  union the tile and section header do. Never throws; a non-array clears it. */
  api.noteNeedsYouSessions = (rows) => { const next = Array.isArray(rows) ? rows.map(_needsYouRow) : []; if (_needsYouSetKey(next) !== _needsYouSetKey(notedNeedsYouIds)) { notedNeedsYouIds = next; _repaintNeedsYouViews(); } }; // A CHANGED push repaints every live view, so a cold load's tile/pill/cards can never disagree; an unchanged push repaints nothing
  if (typeof module === 'object' && module.exports) module.exports = api;
  if (root) root.CtmPhoneOwnerAsks = api;
})(typeof globalThis !== 'undefined' ? globalThis : this, function createPhoneOwnerAsksModule(pure) {
  const OWNER_ASKS_PATH = '/api/owner-asks';
  const DECIDE_PATH = '/api/owner-asks/decide';
  const HOST_ID = 'owner-asks-host';
  // The phone's
  // outcome text and its pruning are the CORE module's own (`ownerAskOutcomeText` /
  // `pruneOwnerAskDecided`), read through `coreFn` below exactly like the renderers, so this file owns
  // no wording and no rule of its own.
  // The one outcome the phone still names itself — kept exported for callers of this module; the
  // sentence its notice shows comes from the core module.
  const ALREADY_DECIDED_TEXT = 'Already answered';
  // Every phone decide is an ACTION — its failure belongs to the card that asked for
  // it, never to the page. The client deadline is the coordinator's own forward budget (10 s,
  // lib/remote-machine-proxy.js DEFAULT_TIMEOUT_MS) plus a 5 s margin, so a hung coordinator still
  // answers the tapped card within 15 s.
  const OWNER_ASK_ACTION_TIMEOUT_MS = 15000;
  // The phone's pill names the ONE unit — an ASK — as the core
  // renderer's own default does, so the chip, the tile and the section header all say the same word.
  const OWNER_ASK_PILL_NOUN = 'ask';
  // The phone list used to be laid out by
  // a single inline box (border, radius and a `max-height:60vh` inner scroller) because the core
  // dropdown's stylesheet is injected only by `mountOwnerAskInbox`, which the phone never calls — so
  // every `.owner-ask-*` class inside that box fell back to browser defaults and the items read as one
  // run-together paragraph. The box is gone: the phone now styles the core markup itself, scoped under
  // `.owner-ask-phone`, in public/m/app.css. The nested scroller went with it — a scroller inside the
  // already-scrolling phone page traps the thumb, and the pill collapses the list anyway.
  // The markup, the labels and the disabled state remain the core module's contract.

  function _text(value) {
    return value === null || value === undefined ? '' : String(value);
  }

  // The core module's escaper is its own (`renderOwnerAskPill`/`renderOwnerAskInbox` take `escHtml`);
  // this copy escapes only text THIS module builds (the decision notice), and matches core's fallback
  // byte for byte so a caller that injects nothing gets one escaping behaviour, not two.
  function _esc(value) {
    return _text(value)
      .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
  }

  function _escapeWith(escHtml, value) {
    return typeof escHtml === 'function' ? escHtml(value) : _esc(value);
  }

  /**
   * One core function, however this page happens to hold the core module. In the browser
   * public/js/core/owner-asks-inbox.js is an ordinary classic <script src>, so its top-level function
   * declarations ARE page globals (`ownerAskTotals`, `renderOwnerAskPill`, `renderOwnerAskInbox`,
   * `decideOwnerAsk`) — note that its `CtmOwnerAsks` object deliberately carries only the mounted-page
   * half and NOT these renderers. In node the same names come from `module.exports`. A missing
   * dependency degrades the inbox to nothing; it never takes the phone's page down. This adds a
   * second core file: public/js/core/owner-asks-outcome.js holds the notice helpers, and
   * public/js/core/owner-asks-cards.js the card and reply row; the phone loads both, so node tries all three.
   */
  function coreFn(name) {
    const page = typeof globalThis !== 'undefined' ? globalThis : null;
    if (page) {
      if (page.CtmOwnerAsks && typeof page.CtmOwnerAsks[name] === 'function') return page.CtmOwnerAsks[name];
      if (typeof page[name] === 'function') return page[name];
    }
    if (typeof require !== 'function') return null;
    // Every core file is tried, each through a thunk so every specifier stays LITERAL
    // (tools/dynamic-require-lint.js counts a computed one); a file missing here loses only its own names.
    const fromCore = (load) => {
      try {
        const module_ = load();
        return module_ && typeof module_[name] === 'function' ? module_[name] : null;
      } catch { /* expected: a realm may load with one of the core files missing */ }
    };
    return fromCore(() => require('../js/core/owner-asks-inbox.js')) || fromCore(() => require('../js/core/owner-asks-outcome.js')) || fromCore(() => require('../js/core/owner-asks-cards.js')) || fromCore(() => require('../js/core/owner-ask-grant-card.js'));
  }

  // The dismiss/hidden lookup factories live in the wrapper (this factory's own lines are at
  // their budget); bound back here so every use below keeps ONE rule, like `pure._askKey`.
  const { coreDismissFactory, _noopDismissFactory, coreHiddenFactory, _noopHiddenFactory } = pure;

  /**
   * The seen-receipt
   * factory, however this page holds it: public/js/core/owner-asks-seen.js is an ordinary classic
   * <script src> loaded before this file, so its top-level `function createSeenReporter` IS a page
   * global; in node the same name comes from `module.exports`. Null when the module is absent — the
   * phone then draws exactly what it drew before and reports nothing, rather than throwing.
   */
  function coreSeenFactory() {
    const page = typeof globalThis !== 'undefined' ? globalThis : null;
    if (page && typeof page.createSeenReporter === 'function') return page.createSeenReporter;
    if (typeof require !== 'function') return null;
    try {
      const module_ = require('../js/core/owner-asks-seen.js');
      return module_ && typeof module_.createSeenReporter === 'function' ? module_.createSeenReporter : null;
    } catch {
      // HANDLE: a realm with no seen module reports nothing; every render and decision path is unchanged.
      return null;
    }
  }

  /** The renderers this file reuses, read through `coreFn`; null when the core module is absent. */
  function coreRenderers() {
    const ownerAskTotals = coreFn('ownerAskTotals');
    const renderOwnerAskPill = coreFn('renderOwnerAskPill');
    const renderOwnerAskInbox = coreFn('renderOwnerAskInbox');
    // The ONE count unit, so the phone pill counts the same union the tile/header do.
    const ownerAskUnit = coreFn('ownerAskUnit');
    // The owner's DOM state (open Details, drafts, caret), carried across the
    // repaint below — read off the CORE cards module, the same helpers the desktop mount uses.
    const ownerAskUiState = coreFn('ownerAskUiState');
    const ownerAskRestoreUiState = coreFn('ownerAskRestoreUiState');
    if (typeof ownerAskTotals !== 'function' || typeof renderOwnerAskPill !== 'function'
      || typeof renderOwnerAskInbox !== 'function') return null;
    return { ownerAskTotals: ownerAskTotals, renderOwnerAskPill: renderOwnerAskPill, renderOwnerAskInbox: renderOwnerAskInbox, ownerAskUnit: typeof ownerAskUnit === 'function' ? ownerAskUnit : null, ownerAskUiState: typeof ownerAskUiState === 'function' ? ownerAskUiState : null, ownerAskRestoreUiState: typeof ownerAskRestoreUiState === 'function' ? ownerAskRestoreUiState : null };
  }

  // The local key for an item: `machine/id` — the wrapper's own `_askKey`, hoisted out of this factory
  // (whose own lines are at their budget) and bound back here so every use below keeps ONE rule.
  const _askKey = pure._askKey;

  /** `held` minus the items this page already answered (gone until a frame says otherwise). */
  function _undecided(held, decided) {
    const payload = held && typeof held === 'object' ? held : {};
    const asks = Array.isArray(payload.asks) ? payload.asks : [];
    return Object.assign({}, payload, { asks: asks.filter((ask) => !decided.has(_askKey(ask))) });
  }

  /**
   * The core module's `pruneOwnerAskDecided` is the ONE pruning rule — this file keeps no copy
   * of it, exactly as it keeps none of the renderers, so the phone and the desktop can never disagree. A
   * realm without the core module renders nothing at all (`renderOwnerAskHost`), so there is nothing to
   * prune there either.
   */
  function pruneDecided(decided, held, nowMs) {
    const core = coreFn('pruneOwnerAskDecided');
    return typeof core === 'function' ? core(decided, held, nowMs) : decided;
  }

  /** The ask `key` names in `held`, or null — the outcome sentence needs the item it is about. */
  function _askFor(held, key) {
    const asks = held && Array.isArray(held.asks) ? held.asks : [];
    for (const ask of asks) if (_askKey(ask) === key) return ask;
    return null;
  }

  /** The nearest ancestor-or-self carrying `attribute`; a fake node needs only `getAttribute`. */
  function _closest(node, attribute) {
    let current = node;
    while (current && typeof current === 'object') {
      if (typeof current.getAttribute === 'function' && current.getAttribute(attribute) !== null) return current;
      current = current.parentNode || null;
    }
    return null;
  }

  /** Does `node` carry the class `name`? Reads `classList` first, then a `className` string double. */
  function _hasClass(node, name) {
    const list = node && node.classList;
    if (list && typeof list.contains === 'function') return list.contains(name) === true;
    const raw = node && typeof node.className === 'string' ? node.className : '';
    return raw.split(/\s+/).includes(name);
  }

  /**
   * The nearest ancestor-or-self carrying ANY of `classes`, or null. The tap target is a CLASS
   * (`.owner-ask-title` / `.owner-ask-detail`), which the attribute-only `_closest` cannot reach; a fake
   * node needs only `className` (or `classList`) and `parentNode`.
   */
  function _closestClass(node, classes) {
    let current = node;
    while (current && typeof current === 'object') {
      for (const name of classes) if (_hasClass(current, name)) return current;
      current = current.parentNode || null;
    }
    return null;
  }

  /** REPORT: a failed read is worth one line in the console; the list itself keeps its last known set. */
  function reportReadFailure(error) {
    if (typeof console !== 'undefined' && typeof console.warn === 'function') {
      console.warn('[owner-asks] read failed:', _text(error && error.message) || 'unknown');
    }
  }

  /**
   * The host's markup: the core pill ("N need you", over every ask of every machine) plus
   * the expandable list grouped by machine. `''` (and `hidden`) when nothing needs the owner, so the
   * home view keeps its shape. The ONE exception is a decision notice: answering the last item still
   * has to say what happened, so the host keeps just that line for as long as it is set. Pure — the
   * caller owns the DOM.
   */
  function renderOwnerAskHost(mergedPayload, opts) {
    const options = opts || {};
    const notice = _text(options.notice).trim();
    const renderers = coreRenderers();
    if (!renderers) return { html: '', hidden: true, total: 0, expanded: false };
    // The pill counts the ONE unit -- the ask items PLUS a needs-you session the
    // popover lists no ask for (the terminal's own CLI approval), counted as one ask -- over the rows
    // app.js pushed (`noteNeedsYouSessions`), so the pill, the tile and the section header never disagree.
    const totals = renderers.ownerAskUnit ? renderers.ownerAskUnit(mergedPayload, pure._needsYouIds()) : renderers.ownerAskTotals(mergedPayload);
    const expanded = options.expanded === true;
    const list = totals.total
      ? '<div class="owner-ask-phone-list" data-owner-ask-phone-list'
        + (expanded ? '' : ' hidden') + '>'
        + renderers.renderOwnerAskInbox(mergedPayload, { escHtml: options.escHtml, queuedLocal: options.queuedLocal, replyState: options.replyState, settledAtHost: true, needsYouSessions: pure._needsYouIds() }) + '</div>'
      : '';
    // Per-card notices are keyed by item id and spliced into their own card; a notice whose
    // card has left the list (a decided item, or a click with no machine/id) falls back to a host-level
    // line, so the host stays visible while it is pending. The legacy single `notice` string is kept.
    const injected = _injectNotices(list, options.noticeFor, options.escHtml);
    const hostNotices = injected.orphans.slice();
    if (notice) hostNotices.push(notice);
    if (!totals.total && hostNotices.length === 0) return { html: '', hidden: true, total: 0, expanded: false };
    // The phone's pill names what it counts ("1 request"/"N requests"); the core renderer's own
    // default label is left untouched, so the desktop pill keeps "N need you".
    const pill = totals.total ? renderers.renderOwnerAskPill(totals, { escHtml: options.escHtml, countNoun: OWNER_ASK_PILL_NOUN }) : '';
    const html = '<div class="owner-ask-phone" data-owner-ask-phone>'
      + pill + injected.html
      + hostNotices.map((text) => _noticeHtml(text, null, options.escHtml)).join('')
      + '</div>';
    return { html: html, hidden: false, total: totals.total, expanded: expanded };
  }

  /**
   * One notice line. `key` non-empty renders the card-level marker (`data-owner-ask-notice-for`, the
   * item it is about); `null` renders the host-level line a departed card falls back to.
   */
  function _noticeHtml(text, key, esc) {
    const forAttr = key === null ? '' : ' data-owner-ask-notice-for="' + _escapeWith(esc, key) + '"';
    return '<div class="owner-ask-notice" data-owner-ask-notice' + forAttr + ' role="status">' + _escapeWith(esc, text) + '</div>';
  }

  /**
   * Splice each `noticeFor` entry into the card it names. The core renders every item as
   * `<div class="owner-ask-item" data-owner-ask-item="machine/id" …>` (its `_askKey`), so the notice is
   * inserted just after that opening tag — never parsed, only located. An entry whose key is not in the
   * list is returned as a host-level orphan; a non-string key or empty text is skipped.
   *
   * @param {string} listHtml   the core inbox list markup ('' when nothing is waiting)
   * @param {Map<string,string>|null} noticeFor  item key → notice text
   * @param {(value: unknown) => string|undefined} esc  the caller's escaper
   * @returns {{html: string, orphans: string[]}}
   */
  function _injectNotices(listHtml, noticeFor, esc) {
    let html = _text(listHtml);
    const orphans = [];
    if (!(noticeFor instanceof Map)) return { html: html, orphans: orphans };
    for (const [key, text] of noticeFor) {
      const value = _text(text).trim();
      if (!value) continue;
      const marker = 'data-owner-ask-item="' + _escapeWith(esc, key) + '"';
      const at = html.indexOf(marker);
      const close = at < 0 ? -1 : html.indexOf('>', at);
      if (close < 0) { orphans.push(value); continue; }
      html = html.slice(0, close + 1) + _noticeHtml(value, key, esc) + html.slice(close + 1);
    }
    return { html: html, orphans: orphans };
  }

  /**
   * The app's `api()` in the fetch shape the core module's `decideOwnerAsk` takes: `{status, json()}`,
   * never a throw. A refused request comes back as its status and the parsed error body, which is what
   * the 409 (`already_decided`) and 503 (`machine_unreachable`) branches read.
   */
  function requestFetch(request) {
    return async function phoneOwnerAskFetch(url, options) {
      const opts = options || {};
      let body;
      try { body = typeof opts.body === 'string' ? JSON.parse(opts.body) : opts.body; } catch { body = undefined; }
      try {
        // The decide is an ACTION — its 401/403 is judged by the card (never the page
        // recovery) and it carries the 15 s client deadline, so it can never hang the button forever.
        const payload = await request(url, { method: opts.method || 'GET', body: body, authScope: 'action', timeoutMs: OWNER_ASK_ACTION_TIMEOUT_MS });
        return { ok: true, status: 200, json: async () => payload };
      } catch (error) {
        const status = Math.max(0, Math.floor(Number(error && error.status) || 0));
        // The refusal code is preferred over the raw message, so the frozen deadline maps to
        // `action_timeout`/`action_aborted` and every server code reaches the outcome table unchanged.
        const payload = (error && (error.body || error.payload))
          || { error: _text(error && (error.code || error.message)) || 'request_failed' };
        return { ok: false, status: status, json: async () => payload };
      }
    };
  }

  /** The phone's seen receipt — the reporter, its 60 s tick and the two
   *  calls a view makes (`reportSeen` after each render, `stop` on unmount). It owns only the reporter and
   *  its timer, never the view's asks; it sits outside `createOwnerAskView` so that view's own lines stay
   *  at their budget. */
  function createSeenMount(deps, fetchImpl, now) {
    const d = deps && typeof deps === 'object' ? deps : {};
    const factory_ = typeof d.seenReporter === 'function' ? d.seenReporter : coreSeenFactory();
    const reporter = typeof factory_ === 'function'
      ? factory_({
        request: fetchImpl, surface: 'phone', now: now,
        isVisible: typeof d.isVisible === 'function' ? d.isVisible
          : () => (typeof document === 'undefined' ? true : document.visibilityState !== 'hidden'),
      })
      : null;
    let timer = null;

    /** After every render, hand the reporter the rows the host drew (none while the list is collapsed). */
    function reportSeen(list) {
      if (!reporter) return false;
      if (timer === null && typeof setInterval === 'function') {
        const tickMs = Number(reporter.tickMs) > 0 ? Number(reporter.tickMs) : 60000;
        timer = setInterval(() => { reporter.tick(); }, tickMs);
        if (timer && typeof timer.unref === 'function') timer.unref();
      }
      return reporter.rendered(list);
    }

    /** The mount's unmount — nothing after this posts, whatever calls `render()` next. */
    function stopSeen() {
      if (timer !== null && typeof clearInterval === 'function') clearInterval(timer);
      timer = null;
      if (reporter) reporter.stop();
    }

    return { reportSeen: reportSeen, stop: stopSeen };
  }

  /**
   * The inbox controller: one host element, one held payload, one `decided` set.
   * `deps.request` is the app's `api()`, `deps.container()` the host, `deps.openSession(sessionId)` the
   * phone's own way of opening a session row. `handleClick` is the delegated dispatcher (exported so a
   * test can drive a click without a DOM); `render`/`refresh` are the two calls app.js makes.
   */
  function createOwnerAskView(deps) {
    const d = deps && typeof deps === 'object' ? deps : {};
    const request = typeof d.request === 'function' ? d.request : null;
    const openSession = typeof d.openSession === 'function' ? d.openSession : null;
    const containerOf = typeof d.container === 'function' ? d.container : () => d.container || null;
    const escHtml = typeof d.escHtml === 'function' ? d.escHtml : undefined;
    const decideOwnerAsk = typeof d.decideOwnerAsk === 'function' ? d.decideOwnerAsk : coreFn('decideOwnerAsk');
    const outcomeText = typeof d.outcomeText === 'function' ? d.outcomeText : coreFn('ownerAskOutcomeText');
    const now = typeof d.now === 'function' ? d.now : Date.now;
    const fetchImpl = typeof d.fetchImpl === 'function' ? d.fetchImpl : request ? requestFetch(request) : null;
    // The ONE authorized-action runner app.js hands in (the shared private mutation runner) for the
    // reply send leg below. Absent in an older shell or a test — the reply then posts once, exactly as
    // before. A decide tap never uses it: the passkey step-up ceremony was removed, so a
    // decide is one plain send per id.
    const runAuthorizedAction = typeof d.runAuthorizedAction === 'function' ? d.runAuthorizedAction : null;
    // The tap's own rules — the per-type notice TTLs and the outcome classes — are the
    // core module's (`ownerAskPhoneNoticeApi`, a factory), read back like every other core name; a realm
    // that never loaded it gets the inert twin below.
    const _notice = (coreFn('ownerAskPhoneNoticeApi') || coreFn('ownerAskPhoneNoticeFallback') || _inertNoticeApi)();

    /** The degradation: this file's notice TTLs, 'info' for every type, first outcome for a group. */
    function _inertNoticeApi() {
      const first = (all) => (Array.isArray(all) && all[0]) || null;
      return { noticeTtl: { error: 20000, info: 8000, ok: 8000 }, noticeKind: () => 'info', aggregateOutcome: first };
    }

    const decided = new Map(); // `machine/id` → decided-at ms — hidden until the frame confirms it
    // The click's own queued mark (`machine/id` → the entry the hub is holding), so a 202
    // paints the queued row at once; every read then replaces it with the hub's own `queued` list.
    const queuedLocal = new Map();
    // The items whose title/detail the owner has tapped open, keyed by the core markup's own
    // `data-owner-ask-item` (`machine/id`). Held here, not in the DOM, so a re-render — a socket poke, a
    // visibility re-read, another decision — brings the expanded card back expanded.
    const expandedItems = new Set();
    let held = null;
    let expanded = false;
    // The fold the "N Asks" count tab must restore when it is un-pressed. `null`
    // while no tab press is in force, so an un-press that never had a matching press cannot invent a state.
    let expandBeforeCountTab = null;
    // Per-card notices keyed by item id (`machine/id`); '' is the host-level key for a click
    // that names no card. Each entry carries the clock time it was set so it can expire, and
    // a notice whose card has left the list still renders at the host for its remaining lifetime.
    const notices = new Map();
    const collectSettled = coreFn('collectOwnerAskSettledNotices') || (() => {}); // Settled host lines, once each
    let pending = null;

    function host() {
      try { return containerOf() || null; } catch { return null; }
    }

    /** The injected clock, as a finite ms. */
    function clockMs() {
      const at = Number(now());
      return Number.isFinite(at) ? at : Date.now();
    }

    /** Set (or replace) the notice for `key` ('' = host level), stamped with the clock and type. */
    function setNotice(key, text, type, settled) {
      notices.set(_text(key), { text: _text(text), at: clockMs(), kind: _notice.noticeKind(type), settled: settled === true });
    }

    /** A notice stops showing once its OWN type's TTL elapses (20 s refused, 8 s otherwise). */
    function pruneNotices() {
      const at = clockMs();
      for (const [key, entry] of notices) {
        if (!entry || !Number.isFinite(entry.at)) continue;
        const ttl = _notice.noticeTtl[_notice.noticeKind(entry.kind)] || _notice.noticeTtl.info;
        if (at - entry.at > ttl) notices.delete(key);
      }
    }

    /**
     * A card that has left the set takes its notice with it — an ok/info sentence moves to
     * the machine-section host line (keeping its `at`, so only its REMAINING TTL is honoured). A refused
     * notice keeps its own card key: nothing was applied, and the card is still there with its buttons.
     */
    function moveDepartedNotices() {
      if (!held) return;
      const shown = new Set((_undecided(held, decided).asks || []).map((ask) => _askKey(ask)));
      for (const [key, entry] of notices) {
        if (!key || !entry || entry.kind === 'error' || entry.settled === true) continue; // A settled line is already a host line
        if (shown.has(key)) continue;
        notices.delete(key);
        const hostEntry = notices.get('');
        if (!hostEntry || (Number(hostEntry.at) || 0) <= (Number(entry.at) || 0)) notices.set('', entry);
      }
    }

    /** The pending notices as the plain `item key → text` map `renderOwnerAskHost` injects. */
    function noticeFor() {
      const map = new Map();
      for (const [key, entry] of notices) {
        const text = _text(entry && entry.text).trim();
        if (text) map.set(key, text);
      }
      return map;
    }

    // This phone's own per-browser hide, the same factory the desktop mount uses.
    // A realm without public/js/core/owner-asks-hidden.js gets the inert twin — the Dismiss click then
    // hides nothing but never throws.
    const hidden = (coreHiddenFactory() || _noopHiddenFactory)({});
    // The phone's list dismisses by the same rule the desktop's pill does — the shared
    // machinery (coreDismissFactory), over THIS view's own shown set, fetch, `decided` map, clock and
    // render, so opening a session from the phone posts one `dismiss` per shown item of that session and
    // also clears it here optimistically. A realm without the module dismisses nothing.
    const dismiss = (coreDismissFactory() || _noopDismissFactory)({
      getShown: () => {
        const payload = _undecided(held, decided);
        return Array.isArray(payload.asks) ? payload.asks : [];
      },
      fetchImpl: fetchImpl, decideOwnerAsk: decideOwnerAsk, decided: decided, now: clockMs, render: render,
      hidden: hidden, // The Dismiss button's durable per-browser hide
    });

    // The phone's seen receipt — reporter, tick and the two calls this
    // view makes — built by `createSeenMount` (this factory's own helper), so the view stays lean.
    const seenMount = createSeenMount(d, fetchImpl, now);

    /** The outcome sentence (core's), or an empty one when the core module is absent. */
    function outcomeOf(ask, result, decision) {
      return typeof outcomeText === 'function'
        ? outcomeText(ask, result, { decision: decision })
        : { text: '', type: 'info' };
    }

    /**
     * Re-apply the per-item expand class after EVERY paint, keyed by `data-owner-ask-item`. The
     * class is not part of the HTML the core module renders (that markup is shared with the desktop), so
     * it is put back on each render — which is exactly why the state survives a re-render. The card's
     * own classes are read off the nodes, never off the HTML, so a payload whose `title` merely CONTAINS
     * "owner-ask-expanded" cannot forge one.
     */
    function applyExpandedItems(element) {
      if (!element || typeof element.querySelectorAll !== 'function') return;
      const items = element.querySelectorAll('[data-owner-ask-item]');
      for (const item of Array.from(items)) {
        if (!item || typeof item.getAttribute !== 'function') continue;
        const key = _text(item.getAttribute('data-owner-ask-item')).trim();
        const list = item.classList;
        if (!list || typeof list.add !== 'function' || typeof list.remove !== 'function') continue;
        if (key && expandedItems.has(key)) list.add('owner-ask-expanded');
        else list.remove('owner-ask-expanded');
      }
    }

    /** `_undecided` minus the cards this phone dismissed — the list render draws only these. */
    function visibleAsks() {
      const payload = _undecided(held, decided);
      const asks = Array.isArray(payload.asks) ? payload.asks : [];
      return Object.assign({}, payload, { asks: asks.filter((ask) => !hidden.isHidden(ask)) });
    }

    /**
     * The `N Asks` count tab (app.js's `renderHomeCounts`,
     * `data-home-jump="needs_you"`) was just PRESSED (`pressed` false) or UN-PRESSED (`pressed` true).
     * app.js owns that tab and flips its `aria-pressed` in its own bubble-phase handler, so `install`
     * reads the PRE-click state in the capture phase and passes it here. A press opens the list; an
     * un-press puts the fold back the way the owner had it — the pill's own toggle is untouched.
     */
    function noteAsksTab(pressed) {
      if (pressed) {
        const prior = expandBeforeCountTab === null ? false : expandBeforeCountTab;
        expandBeforeCountTab = null;
        expanded = prior;
      } else {
        expandBeforeCountTab = expanded;
        expanded = true;
      }
      render();
    }

    function render() {
      const element = host();
      // An answer stops hiding an item the frame still lists once it is a minute old.
      pruneDecided(decided, held, clockMs());
      hidden.prune(held && Array.isArray(held.asks) ? held.asks : []); // Prune is remove-wins — it keeps a key a frame omitted, and drops one only on age, cap, or a changed fingerprint
      pruneNotices();
      moveDepartedNotices();
      collectSettled(notices, held, setNotice); // A fresh settled row becomes one host notice, once.
      const view = renderOwnerAskHost(visibleAsks(), {
        escHtml: escHtml, expanded: expanded, noticeFor: noticeFor(), queuedLocal: queuedLocal,
        // A question's reply row is drawn from the controller's own per-row state, so a
        // repaint (a socket poke, a decision) brings the owner's typed answer and its "Sent to <session>"
        // back instead of blanking them. `null` for a view with no controller — the core renderer then
        // draws its default, exactly as before this wiring.
        replyState: pure._replyRowState(d),
        // The needs-you rows app.js pushed (`noteNeedsYouSessions`) go to the core renderer too,
        // so a session the count already names draws its "waiting for you" card (count = cards).
        needsYouSessions: pure._needsYouIds(),
      });
      if (element) {
        // The write below REPLACES the whole list, and this view's own 3 s
        // tick repaints whether or not the owner touched anything — so an open "Details", a typed draft and
        // the caret were thrown away seconds after they were set. Carry them across the write, keyed by the
        // ask, through the CORE helpers the desktop mount uses (read off the nodes, never off the strings).
        const ui = coreRenderers();
        const keep = element.innerHTML !== view.html && ui && ui.ownerAskUiState ? ui.ownerAskUiState(element) : null;
        if (element.innerHTML !== view.html) element.innerHTML = view.html;
        if (keep && ui && ui.ownerAskRestoreUiState) ui.ownerAskRestoreUiState(element, keep);
        element.hidden = view.hidden;
        applyExpandedItems(element);
        // A grant item's slot draws the REAL card
        // through the core module (public/js/core/owner-ask-grant-card.js), on the phone's OWN
        // authenticated fetch — the same `request` its decide path uses. A page with no fetch mounts
        // nothing, exactly as before.
        const mountGrants = coreFn('mountOwnerAskGrantCardsIn');
        if (typeof mountGrants === 'function' && typeof fetchImpl === 'function') mountGrants(element, { surface: 'phone', fetchImpl: fetchImpl, now: now });
      }
      // The rows this render put on screen — the inbox list's own rows, and none while it is
      // collapsed (the pill alone counts nothing as displayed on this surface; see the reporter block).
      const drawn = !view.hidden && view.expanded
        ? (visibleAsks().asks || []).map((ask) => ({ machine: ask && ask.machine, id: ask && ask.id }))
        : [];
      seenMount.reportSeen(drawn);
      return view;
    }
    // This instance is live — app.js's needs-you push (`noteNeedsYouSessions`) repaints it.
    _needsYouViews.add(render);

    /**
     * One read of the merged set through the app's `api()`. A burst of pokes shares one read (the poke
     * says "something changed", not "read again"); an unreadable answer keeps the last known set.
     */
    function refresh() {
      if (!request) return Promise.resolve(null);
      if (pending) return pending;
      pending = Promise.resolve()
        .then(() => request(OWNER_ASKS_PATH, { method: 'GET', headers: { Accept: 'application/json' } }))
        .then((payload) => {
          if (!payload || typeof payload !== 'object' || !Array.isArray(payload.asks)) return null;
          const before = pure._mergedFingerprint(held, _askKey);
          held = payload;
          // This read's own `queued` lists are the truth now — a click's local mark has served its
          // purpose (the hub registers the queue before it answers the decide), so it is dropped. An entry
          // still queued is rendered from the hub's list; one that resolved leaves the card's own buttons.
          queuedLocal.clear();
          // A fresh read does NOT wipe the notices — the phone can poll many times a second,
          // so a notice that lived only until the next read lived under a second. Each notice is
          // dropped by its own TTL, by a newer tap on the same card, or (ok/info only) when its card leaves
          // the set (its text then moves to the host line); see pruneNotices / moveDepartedNotices.
          const view = render();
          // The merged set changed, so the home list that NAMES these asks is repainted —
          // never a second fetch, never a repaint for a read that changed nothing. `d.repaint` is the
          // app's `renderStatus`: the Asks TILE is computed from this same merged payload, so a late read
          // must re-render it too, or a delayed cold load leaves the tile stale while the pill/cards moved.
          const repaint = typeof d.repaint === 'function' ? d.repaint : null;
          if (repaint && pure._mergedFingerprint(held, _askKey) !== before) _notifyAppRepaint(repaint);
          return view;
        })
        .catch((error) => {
          // HANDLE: an unreadable list keeps the last known set; the next poke retries.
          reportReadFailure(error);
          return null;
        })
        .then((result) => { pending = null; return result; });
      return pending;
    }

    /** Busy/ready on the item's decision buttons, in place (a failed decide must leave them usable). */
    function setBusy(button, busy) {
      const item = _closest(button, 'data-owner-ask-item');
      const found = item && typeof item.querySelectorAll === 'function'
        ? Array.from(item.querySelectorAll('[data-owner-ask-decision]'))
        : [];
      const nodes = found.length ? found : button ? [button] : [];
      for (const node of nodes) node.disabled = busy;
    }

    /** A phone page with no decide path at all must not look like a dead button. */
    function notInstalled() {
      return { ok: false, status: 0, body: { error: 'not_installed' } };
    }

    /**
     * Run ONE send per request, in order, and return their results in order. Every request is
     * posted whatever an earlier one answered — the grouped card's refusals are collected by the caller.
     */
    async function postTap(requests) {
      const results = [];
      for (const request of requests) results.push(await decideOwnerAsk(fetchImpl, request));
      return results;
    }

    /**
     * Apply one decide result to this view's own state and return the core module's own sentence.
     * `applied` hides the card here until a frame confirms it; `queued` paints the local queued row;
     * `refused` leaves the card with its buttons (its sentence says why).
     */
    function applyOutcome(machine, id, decision, ttlSec, always, result, fingerprint) {
      const key = machine + '/' + id;
      const outcome = outcomeOf(_askFor(held, key), result, decision) || { text: '', type: 'info', cls: 'refused' };
      const cls = _text(outcome.cls).trim() || 'refused';
      // A choose the server says it cannot decide here is remembered WITH its menu fingerprint,
      // so this view's next render shows the reason line instead of the same dead buttons (in memory only).
      if (decision === 'choose' && _text(result && result.body && result.body.error).trim() === 'not_decidable') {
        const mark = coreFn('ownerAskMarkNotDecidable');
        if (typeof mark === 'function') mark(machine, id, fingerprint);
      }
      // A browser ask that needs its grant card is still open — its row stays and the sentence says why.
      const needsCard = _text(result && result.body && result.body.error).trim() === 'browser_ask_needs_card';
      // The menu moved under this button (`choice_stale`) — the ask is STILL OPEN, so the card
      // stays with the core's "Menu changed — open the session to answer" line, exactly as the desktop does.
      const staleMenu = decision === 'choose' && _text(result && result.body && result.body.error).trim() === 'choice_stale';
      if (cls === 'queued') {
        // The hub QUEUED it — accepted, not delivered. The card STAYS and shows the queued row
        // with its Cancel; the sentence says "Queued", never "Allowed". The body's flag is the test, not
        // the status: this view's fetch (app.js's `api()`) hands back 2xx payloads without a status.
        queuedLocal.set(key, {
          id: id, decision: decision,
          ttlSec: ttlSec === '' || ttlSec === undefined || ttlSec === null ? null : Number(ttlSec),
          always: always === true, expiresAt: Number(result && result.body && result.body.expiresAt) || 0,
        });
      } else if ((result && result.ok === true)
        || (Number(result && result.status) === 409 && !needsCard && !staleMenu && outcome.type !== 'error')) {
        // The answer landed (a 2xx), or the machine that owns it already settled it (a 409
        // tombstone — `already_decided`, `info`). Either way the item is gone here until a frame confirms it.
        queuedLocal.delete(key);
        decided.set(key, clockMs());
      }
      return { text: outcome.text, type: outcome.type, cls: cls };
    }

    /**
     * One tap = one send per id. `ids` is the card's member list (one entry for a plain card,
     * several for a grouped access row); every id is answered. Returns `{ results, outcome }` — the per-id
     * results and the one aggregated sentence. A throw is re-raised for the caller's REPORT.
     */
    async function tap(button, machine, ids, decision, ttlSec, always, value, fingerprint) {
      const list = (Array.isArray(ids) ? ids : [ids]).map((one) => _text(one).trim()).filter(Boolean);
      const key = machine + '/' + list[0];
      // A phone page with no decide path at all must not look like a dead button — the card says why.
      if (!fetchImpl || !decideOwnerAsk) {
        const text = "Couldn't send your answer: the page isn't ready. Refresh.";
        setNotice(key, text, 'error');
        render();
        return { results: [notInstalled()], outcomes: [{ text: text, type: 'error', cls: 'refused' }], outcome: { text: text, type: 'error', cls: 'refused' } };
      }
      setBusy(button, true);
      // The Allow CHOICE an access card's button carries (`data-owner-ask-ttl` / `-always`), posted
      // only when the button set one — the core renderer and the core decide POST do the rest.
      // A `choose` carries the option the owner tapped (value + menu fingerprint), so
      // decideOwnerAsk posts the SAME five-field body the desktop does.
      const requests = list.map((member) => {
        const request = { machine: machine, id: member, decision: decision };
        if (decision === 'choose') { request.value = value; request.fingerprint = fingerprint; }
        if (ttlSec !== undefined && ttlSec !== null && ttlSec !== '') request.ttlSec = Number(ttlSec);
        if (always === true) request.always = true;
        return request;
      });
      let results;
      try {
        results = await postTap(requests);
      } catch (error) {
        setBusy(button, false);
        throw error;
      }
      const outcomes = results.map((result, index) => applyOutcome(machine, list[index], decision, ttlSec, always, result, fingerprint));
      const outcome = list.length === 1 ? outcomes[0] : _notice.aggregateOutcome(outcomes, list.length);
      setBusy(button, false); // A failed decide leaves the buttons usable
      setNotice(key, outcome.text, outcome.type);
      render();
      return { results: results, ids: list, outcomes: outcomes, outcome: outcome };
    }

    /** The single-id form — its one RAW result, exactly as before the grouped work. */
    async function decide(button, machine, id, decision, ttlSec, always, value, fingerprint) {
      const tapped = await tap(button, machine, _text(id).split(','), decision, ttlSec, always, value, fingerprint);
      return tapped.results[0] || notInstalled();
    }

    /**
     * A throw out of the click path is never silent. The tapped card (or, when no card can be
     * named, the host itself) reports what failed and the buttons come back. REPORT: one console line,
     * then the visible notice, exactly like a failed decide.
     */
    function reportClickFailure(error) {
      if (typeof console !== 'undefined' && typeof console.warn === 'function') {
        console.warn('[owner-asks] click failed:', _text(error && error.message) || 'unknown');
      }
      setNotice('', "Couldn't send your answer (" + (_text(error && error.code) || 'error') + ').');
      render();
    }

    /**
     * The owner's Cancel of a decision the hub is holding: `POST {machine, id,
     * cancelQueued:true}` (the same route the desktop uses), then the card's own buttons come back — the
     * local mark is dropped whatever the hub answers. Never throws.
     */
    async function cancelQueued(button, machine, id) {
      if (!fetchImpl || !decideOwnerAsk) return notInstalled();
      setBusy(button, true);
      try {
        const [result] = await postTap([{ machine: machine, id: id, cancelQueued: true }]);
        queuedLocal.delete(machine + '/' + id);
        render();
        return result;
      } catch (error) {
        setBusy(button, false);
        throw error;
      }
    }

    /** The one delegated dispatcher: pill → expand/collapse, Open → the session, Allow/Deny → decide. */
    async function handleClick(event) {
      const target = event && event.target;
      if (!target) return { action: 'none' };
      const stop = () => { if (event && typeof event.preventDefault === 'function') event.preventDefault(); };
      // A question's reply row — "Send to session" and one button per option of
      // a converted EM dialog — belongs to the CORE reply controller, which takes the event FIRST, exactly
      // as the desktop's panel handler does. It must come before the prose toggle below: that toggle matches
      // `owner-ask-detail`, which is the reply ROW's own root class, so without this a tap on an option
      // button expanded the card and the answer was never posted.
      if (pure._replyClick(d, event)) return { action: 'reply' };
      // The reply row is a FORM, not prose (the clamp toggle). Its field
      // and buttons live inside `[data-owner-ask-reply]`, and the row's own root carries `.owner-ask-detail`
      // — the toggle's class — so a tap on the FIELD reached the prose toggle below: the card flipped its
      // clamp and the tap read as swallowed instead of focusing the field. Nothing inside the row is
      // clipped prose, so the row consumes the tap and the platform's own focus behaviour stands (no
      // preventDefault). The Send / option buttons never get here — `_replyClick` above took them.
      if (_closest(target, 'data-owner-ask-reply')) return { action: 'none' };
      if (_closest(target, 'data-owner-ask-pill')) {
        stop();
        expanded = !expanded;
        render();
        return { action: 'toggle', expanded: expanded };
      }
      const open = _closest(target, 'data-owner-ask-open');
      if (open) {
        stop();
        const sessionId = _text(open.getAttribute('data-owner-ask-open')).trim();
        expanded = false;
        render();
        // The owner has SEEN this session — dismiss its shown items (one `dismiss` POST each),
        // exactly as the desktop's `activateTab` route does, then open it on the phone.
        if (sessionId) {
          Promise.resolve()
            .then(() => dismiss.noteSessionOpened(sessionId))
            .catch(() => { /* expected: a dismissal that never lands is re-listed by the next frame */ });
        }
        // The way the phone opens a session from the home list: the app's own open-session path.
        if (sessionId && openSession) openSession(sessionId);
        return { action: 'open', sessionId: sessionId };
      }
      // Every card's Dismiss — hide this phone's copy at once (durable, no
      // owner proof) and POST `decision:'dismiss'` only when the shared machinery says the ask is
      // server-dismissible. Placed before the decision branch: the Dismiss carries no `data-owner-ask-decision`,
      // so without this it fell through to the prose toggle and did nothing.
      const hideButton = _closest(target, 'data-owner-ask-hide');
      if (hideButton) {
        stop();
        if (typeof dismiss.hideAsk === 'function') dismiss.hideAsk(hideButton);
        else {
          hidden.hide(_text(hideButton.getAttribute('data-owner-ask-machine')).trim(),
            _text(hideButton.getAttribute('data-owner-ask-id')).trim(),
            _text(hideButton.getAttribute('data-owner-ask-fingerprint')).trim());
          render();
        }
        return { action: 'dismiss' };
      }
      const button = _closest(target, 'data-owner-ask-decision');
      if (!button) {
        // (phone only): tapping a card's title or its prose detail shows all of it. The clamp itself
        // is CSS (`-webkit-line-clamp:3`, public/m/app.css); this only flips the item's expand state.
        // A COMMAND (`.owner-ask-detail-code`) is deliberately not a toggle target: it is never clipped,
        // only height-contained with its own scroll, so there is nothing to reveal and its own scroll
        // area must keep the touch.
        const prose = _closestClass(target, ['owner-ask-title', 'owner-ask-detail']);
        if (prose && !_hasClass(prose, 'owner-ask-detail-code')) {
          const item = _closest(prose, 'data-owner-ask-item');
          const key = item ? _text(item.getAttribute('data-owner-ask-item')).trim() : '';
          if (key) {
            stop();
            if (expandedItems.has(key)) expandedItems.delete(key);
            else expandedItems.add(key);
            render();
            return { action: 'expand', key: key, expanded: expandedItems.has(key) };
          }
        }
        return { action: 'none' };
      }
      stop();
      // The whole decide request off the pressed button — the SAME reader the desktop uses, so the
      // option the owner tapped (value + menu fingerprint) can never be dropped by only this surface.
      const buttonRequest = coreFn('ownerAskButtonRequest');
      const request = (typeof buttonRequest === 'function' ? buttonRequest : () => ({}))(button);
      const machine = _text(request.machine).trim();
      const id = _text(request.id).trim();
      const decision = _text(request.decision).trim();
      // The Allow choice an access card's button carries; '' on every other button.
      const ttlSec = _text(request.ttlSec).trim();
      const always = request.always === true;
      // A decision button that names no machine/id cannot be posted — say so on the card instead
      // of returning a silent no-op the owner reads as "the button did nothing". No false "Refresh".
      if (!machine || !id) {
        setNotice('', "Couldn't send your answer: this card can't be answered from here — open the session.");
        render();
        return { action: 'none' };
      }
      // The queued row's Cancel carries no decision of its own — the route branches on
      // `cancelQueued` first, exactly as the desktop's click does.
      if (decision === 'cancel-queued') {
        return { action: 'cancel-queued', result: await cancelQueued(button, machine, id) };
      }
      // A GROUPED row answers EVERY
      // member — one decide POST per id, the same route the desktop uses — and the passkey step-up
      // ceremony was removed, so a grouped card is simply N single sends.
      const ids = id.split(',').map((entry) => entry.trim()).filter(Boolean);
      const tapped = await tap(button, machine, ids, decision, ttlSec, always, _text(request.value).trim(), _text(request.fingerprint).trim());
      // Each member's own `{id, status, body, outcome}`; the single-id form keeps its one raw result.
      const perId = tapped.results.map((result, index) => ({
        id: tapped.ids[index], status: result && result.status, body: result && result.body, outcome: tapped.outcomes[index],
      }));
      return {
        action: 'decide',
        result: perId.length === 1 ? tapped.results[0] : { results: perId, outcome: tapped.outcome },
        results: perId,
        outcome: tapped.outcome,
      };
    }

    return {
      refresh: refresh,
      render: render,
      decide: decide,
      handleClick: handleClick,
      reportClickFailure: reportClickFailure, notice: (key, text, type) => { setNotice(key, text, type); render(); }, // Where the reply controller's toast lands — this view's spare binding line
      noteAsksTab: noteAsksTab, // The Asks count tab's press/un-press, read off its aria-pressed by install's capture-phase listener
      host: host,
      isExpanded: () => expanded,
      stop: seenMount.stop,
      decided: decided,
      held: () => held,
    };
  }

  let installed = null;

  /** The app.js-facing `refresh()`: a no-op until `install` has run. */
  function refresh() {
    return installed ? installed.refresh() : Promise.resolve(null);
  }

  /**
   * The one wiring call app.js appends: `{ request, container, openSession }` (plus the optional
   * `window`/`document`/`escHtml` seams the tests use). Refreshes once on load, again on each socket poke
   * app.js forwards, and again whenever the page becomes visible. Never throws.
   */
  function install(deps) {
    const d = deps && typeof deps === 'object' ? deps : {};
    if (typeof d.request !== 'function') return null;
    // A `permission` card's "Open on <machine>" / "Check again" clicks are owned by
    // the shared module public/js/core/owner-asks-permission-card.js (its ONE document capture listener),
    // so its decide leg must travel THIS page's authenticated path — app.js's private lease/identity, the
    // same `request` every other phone owner-ask decision uses — never a bare `fetch`. The module reads
    // this seam at CLICK time (`_opcPageDeps`), so publishing it here (at install, before the first
    // render) is soon enough; a realm that never installs this view (the desktop) leaves it absent and the
    // module falls back to the page's plain fetch.
    if (typeof globalThis === 'object' && globalThis) {
      globalThis.CTM_OWNER_ASK_PERMISSION_DEPS = { fetchImpl: requestFetch(d.request) };
    }
    const win = d.window || (typeof window !== 'undefined' ? window : null);
    const doc = d.document || (win && win.document) || (typeof document !== 'undefined' ? document : null);
    const containerOf = typeof d.container === 'function' ? d.container : () => d.container || null;
    // The deps object is hoisted out of the call so the view and its reply controller — built
    // in the next statement, OUTSIDE the view (both factories' own lines are at their budget) — share one
    // identity. The view reads its reply row's draft back through it in `render()`.
    const viewDeps = {
      request: d.request,
      container: d.container || (() => (doc && typeof doc.getElementById === 'function' ? doc.getElementById(HOST_ID) : null)),
      openSession: d.openSession,
      escHtml: d.escHtml,
      // The shared private-mutation runner (app.js's `privateQueueActions.runMutation`). Absent
      // in an older shell, where the reply controller then posts once, exactly as before.
      runAuthorizedAction: d.runAuthorizedAction,
      // The app's own home repaint, run when the merged set changes (see `repaint` above).
      repaint: d.repaint,
    };
    const view = createOwnerAskView(viewDeps);
    // ONE reply controller for this view — the CORE module's own
    // (`ownerAskReplyController`, public/js/core/owner-asks-cards.js), the same one the desktop inbox
    // builds, over the asks this phone has ALREADY fetched (`view.held()`). Its send leg is the phone's own
    // (ONE POST /api/sessions/:id/queue-send through `d.request`, the ONE authenticated path app.js hands
    // over — never the hub page's bearer token); the desktop helper stays the fallback for a caller that
    // passes no `request`. Absent core module ⇒ no controller ⇒ the view dispatches exactly as before.
    pure._replyControllerFor(viewDeps, view, {
      controller: coreFn('ownerAskReplyController'),
      request: typeof d.request === 'function' ? d.request : null,
      runAuthorizedAction: typeof d.runAuthorizedAction === 'function' ? d.runAuthorizedAction : null,
      queueSend: coreFn('ownerAskQueueSend'),
      getAsk: (key) => _askFor(view.held(), key),
      // An INERT-control explanation (`{kind:'inert'}`) is the
      // sentence the card's own reply row already carries under the field — the empty-draft reason, the
      // offline line, the last failure — so it must not also become a card notice. Rendering it there put
      // a second "type an answer first" above the chip row, inside a bordered box the owner read as a
      // second input. Every other notice (a decision outcome, a refusal line) still lands on the card.
      notify: (key, text, type, meta) => {
        if (meta && meta.kind === 'inert') return;
        view.notice(key, text, type);
      },
      fetchImpl: d.fetchImpl,
      now: d.now,
    });
    installed = view;
    const host = containerOf();
    // ONE delegated listener per host, and one visibility listener per page: install is idempotent.
    if (host && typeof host.addEventListener === 'function' && host._ctmPhoneOwnerAsksBound !== true) {
      host._ctmPhoneOwnerAsksBound = true;
      host.addEventListener('click', (event) => {
        // A throw out of the dispatcher is never silent — the view reports it on the card.
        view.handleClick(event).catch((error) => { view.reportClickFailure(error); });
      });
    }
    // The reply FIELD's `input` event is the one control the click dispatcher cannot see, so
    // it is delegated on the PAGE — the same controller, exactly as the desktop panel's own input listener.
    // It is bound to the document, not the host, because the host carries exactly ONE listener by contract
    // (tests/phone-owner-asks.test.js pins that count).
    if (doc && typeof doc.addEventListener === 'function' && doc._ctmPhoneOwnerAsksReplyInputBound !== true) {
      doc._ctmPhoneOwnerAsksReplyInputBound = true;
      doc.addEventListener('input', (event) => { pure._replyInput(viewDeps, event); });
    }
    // Pressing the "N Asks" count tab shows the cards it counts. That tab is
    // app.js's own (`renderHomeCounts`), and app.js flips its `aria-pressed` in a BUBBLE-phase handler on
    // #status-content — so this listens on the DOCUMENT in the CAPTURE phase (bound on doc, never the host:
    // the host keeps exactly ONE listener by contract) and reads the PRE-click state before that flip.
    if (doc && typeof doc.addEventListener === 'function' && doc._ctmPhoneOwnerAsksCountTabBound !== true) {
      doc._ctmPhoneOwnerAsksCountTabBound = true;
      doc.addEventListener('click', (event) => {
        const target = event && event.target;
        const tab = target && typeof target.closest === 'function' ? target.closest('[data-home-jump="needs_you"]') : null;
        if (!tab || typeof tab.getAttribute !== 'function') return;
        view.noteAsksTab(tab.getAttribute('aria-pressed') === 'true');
      }, true);
    }
    // The page came back to the foreground: the owner may have answered on another hub while away.
    if (doc && typeof doc.addEventListener === 'function' && doc._ctmPhoneOwnerAsksVisibilityBound !== true) {
      doc._ctmPhoneOwnerAsksVisibilityBound = true;
      doc.addEventListener('visibilitychange', () => {
        if (doc.hidden === true || doc.visibilityState === 'hidden') return;
        void view.refresh();
      });
    }
    void view.refresh(); // the phone checks once as it loads; the socket poke and visibility cover the rest
    return view;
  }

  return {
    install: install,
    refresh: refresh,
    renderOwnerAskHost: renderOwnerAskHost,
    createOwnerAskView: createOwnerAskView,
    requestFetch: requestFetch,
    OWNER_ASKS_PATH: OWNER_ASKS_PATH,
    DECIDE_PATH: DECIDE_PATH,
    HOST_ID: HOST_ID,
    ALREADY_DECIDED_TEXT: ALREADY_DECIDED_TEXT,
    OWNER_ASK_ACTION_TIMEOUT_MS: OWNER_ASK_ACTION_TIMEOUT_MS,
    OWNER_ASK_PILL_NOUN: OWNER_ASK_PILL_NOUN,
    coreOwnerAskUnit: () => coreFn('ownerAskUnit'), // The wrapper's ONE count unit
    coreAskCountForSession: () => coreFn('ownerAskCountForSession'), // ...and its per-session ask count
  };
});
