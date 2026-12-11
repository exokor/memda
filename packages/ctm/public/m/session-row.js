(function (root) {
'use strict';

// The phone's ONE renderer of a session's title — the body is VERBATIM the desktop's
// public/js/core/session-selectors.js titleViewText/TITLE_SOURCE_LABEL, so a session reads the same on
// the phone and the Mac. Every phone surface (home row, group member, program-group row, search hit,
// detail header) reads a payload's `titleView` through it and never re-derives the precedence order.
// `rank <= 20` is an AI/default name: with "show titles" off the first human message (`fallback`,
// computed server-side) is shown. `grouped` renders `base` — the stored title with a program lane's
// prefix stripped once. legacyTitleView builds a view from the legacy fields for an old payload
// (the phone's cache), the phone's one reader of title/aiTitle/displayTitle/userRenamed for display.
// This block used to be its own file (public/m/session-title-view.js); folding it here
// keeps the phone shell at its file budget and leaves the `CTMMobileSessionTitleView` global — what
// session-groups.js and app.js read — exactly as it was.
// app.js's OWN title readers move here too — `payloadTitleView`/`titleSourceLabel`/
// `userTitleView`/`searchHitTitle`/`searchHitFields`/`detailHeaderTitle` — so its socket-merge, search
// hit and detail header call ONE module instead of carrying the branch's title lines (the file-size
// freeze allows no growth).
const TITLE_SOURCE_LABEL = {
  user: 'Named by you',
  program: 'Named by the program',
  provider_title: 'Named by the agent',
  ai_title: 'AI title',
  default: 'Default name',
  '': 'Untitled',
};

function titleViewText(view, { showTitles = true, grouped = false } = {}) {
  if (!view) return '';
  const shown = grouped ? view.base : view.text;
  if (!showTitles && view.rank <= 20 && view.fallback) return view.fallback;
  return shown || view.fallback || '';
}

// The desktop row renderer's OWN final fallback — public/index.html's Recent row and its
// review label both read `sessionDisplayText(s, _siShowTitles, '(empty session)')`, so a session with
// no name yet reads "(empty session)" on the Mac. A phone row and the phone detail header render THAT
// for the same session — never `card.id`, which is what the phone used to print (one rule, two
// surfaces: the owner should never see a raw session id where the Mac shows a name).
const EMPTY_SESSION_TEXT = '(empty session)';

// The row's title markup: the ONE string the desktop renders for the same session
// (`titleViewText` over the payload's own `titleView`), wrapped in its own element so no later layer
// re-derives it. The program-group layer of the phone's own list
// (public/js/core/program-group-render.js#_phoneProgramRows → `relabelProgramRowHtml`) rewrites a
// PLAIN-TEXT `<span class="session-title">` with `programRowLabel(title, program)`, which strips a
// leading `<lane>: ` — the very prefix the server writes into `titleView.text`. That left a
// phone row showing `titleView.base` ("Fix the widget regression") where the desktop row for the same
// session shows `titleView.text` ("wp6-lane-proof: Fix the widget regression"), so the phone read
// shorter than the Mac. The relabel only matches a span whose content carries no markup, and this
// inner span's class is not one of its three title classes, so a row keeps the desktop's string
// byte-for-byte. `title` is escaped; the outer `.session-title` keeps every existing reader and the
// block styling in public/m/app.css.
function rowTitleHtml(d, title) {
  return `<span class="session-title"><span class="session-title-text">${d.esc(title)}</span></span>`;
}

const TITLE_TIER_RANK = { user: 50, program: 40, provider_title: 30, ai_title: 20, default: 10 };
function legacyTitleView(s) {
  if (!s) return null;
  const text = (value) => String(value == null ? '' : value).trim();
  const first = text(s.firstMessage || s.first_message);
  const display = text(s.displayTitle || s.display_title);
  const ai = text(s.aiTitle);
  const title = text(s.title);
  const source = s.titleSource || s.title_source || (s.userRenamed ? 'user' : (ai ? 'ai_title' : 'default'));
  const rank = TITLE_TIER_RANK[source] != null ? TITLE_TIER_RANK[source] : 0;
  // The phone's home list payload
  // (/api/sessions/standup) NOW carries a `titleView` (lib/session-standup.js, the ONE resolver); this
  // legacy reader is the phone's last resort for a card that has none — and it never consulted the
  // card's own stored `title`, so it returned
  // '' and every row fell through to `card.id` (the caller's `|| card.id || 'Session'`). A card that
  // has a stored/default name now renders that name (its rank stays 'default'); the desktop's
  // public/js/core/session-selectors.js copy is unchanged, because its payload always carries a
  // titleView. `title` is the LAST fallback, after the first human message, so a card that has one is
  // unaffected.
  const base = s.userRenamed
    ? (title || display || ai || first)
    : ((display && display !== first) ? display : (ai || display || first || title));
  return { text: base, base, prefix: '', source, rank, fallback: first };
}

// The phone's ONE reader of a payload's display title — its `titleView`, else the legacy fields.
// A non-object (a bare title string mid-edit) reads no view at all, so it names no source.
function payloadTitleView(payload) {
  if (!payload || typeof payload !== 'object') return null;
  return payload.titleView || legacyTitleView(payload) || null;
}

// What named the session (TITLE_SOURCE_LABEL[source]) for a tooltip / aria-description, read
// through the one reader so a payload with no titleView (the phone's cached row) still names a source.
function titleSourceLabel(payload) {
  return TITLE_SOURCE_LABEL[(payloadTitleView(payload) || {}).source] || '';
}

// The rank-50 `titleView` a local rename writes onto every cached copy of a row, so the
// new name survives the next `sessions` frame.
function userTitleView(text) {
  return { text, base: text, prefix: '', source: 'user', rank: 50, fallback: '' };
}

// A search hit's display title — the one renderer, then the hit's own fallbacks. The
// search surface's legacy mirrors read the same view; `aiTitle` is filled only when it IS an AI name.
function searchHitTitle(item) {
  return String(titleViewText(payloadTitleView(item)) || item?.firstMessage || item?.sessionId || item?.id || 'Session').trim();
}

function searchHitFields(item, id) {
  // The aiTitle mirror reads the hit's OWN `titleView` only (never the legacy reader): a hit whose
  // legacy fields merely look like an AI name is not one, and the old client read it that way.
  const own = (item && typeof item === 'object' && item.titleView) || null;
  const title = searchHitTitle(item);
  return {
    title: title || id || 'Session',
    displayTitle: title || '',
    aiTitle: (own && own.source === 'ai_title') ? String(own.text || '') : '',
  };
}

// The detail header's title — the one renderer, then the desktop's own empty-session text
// (never a title/aiTitle/displayTitle chain, and never the card's raw id — the Mac renders
// "(empty session)" for the same session, so the phone does too).
function detailHeaderTitle(card) {
  return String(titleViewText(payloadTitleView(card)) || EMPTY_SESSION_TEXT).trim() || EMPTY_SESSION_TEXT;
}

// The detail header's title AND its source label in one read — the pair the header
// writes (the title text, and what named the session for its tooltip / aria-description). A bare string
// (mid-edit) is its own title and names no source.
function detailHeader(cardOrTitle) {
  const card = (cardOrTitle && typeof cardOrTitle === 'object') ? cardOrTitle : null;
  return {
    title: typeof cardOrTitle === 'string' ? cardOrTitle : detailHeaderTitle(card),
    sourceLabel: titleSourceLabel(cardOrTitle),
  };
}

// The phone's title API object, published under the global name the other phone modules read.
// EMPTY_SESSION_TEXT rides here too — the ONE empty-session string the row and the detail header
// render, so a test (and public/m/app.js) reads it instead of spelling it.
const titleView = {
  TITLE_SOURCE_LABEL, titleViewText, legacyTitleView, EMPTY_SESSION_TEXT, rowTitleHtml,
  payloadTitleView, titleSourceLabel, userTitleView, searchHitTitle, searchHitFields, detailHeaderTitle, detailHeader,
};
if (root) root.CTMMobileSessionTitleView = titleView;

// The one word a row uses for each owner-ask kind (lib/owner-asks.js:100 spells them
// `approval · grant · question · access · choice`). An unknown kind still names the need rather than
// leaving an empty label.
const ASK_KIND_WORD = {
  approval: 'Approval', grant: 'Grant', question: 'Question', access: 'Access', choice: 'Choice',
};

// The phone builds this row's deps with `verdictChipForCard` but NOT
// `verdictPillForCard` (public/m/app.js's `createSessionRow({…})` call), so a lane row must derive its
// OWN verdict pill from the card the same way the phone's own chip does — through the page's
// `SessionPhase.renderFromRow` (public/js/session-phase.js), the very call and the very gate regex
// app.js's `verdictPillForCard` uses, with the same connection clock (`d.state.lastStatusFrameAt`, the
// `state` object app.js passes in). A realm without the module falls back to the plain Idle pill, and
// ONLY an idle card outside the running / needs_you buckets gets one. `d.verdictPillForCard` still wins
// whenever a caller does pass it.
const VERDICT_STATUS_RE = /^(running|waiting_input|waiting|needs_you|stalled|idle|unknown|resuming|exited)$/;
function ownVerdictPill(card, d, bucket) {
  if (typeof d.verdictPillForCard === 'function') return d.verdictPillForCard(card);
  const wire = String((card && card.status) || '').toLowerCase();
  if (!VERDICT_STATUS_RE.test(wire)) return null;
  const phase = (root && root.SessionPhase) || (typeof SessionPhase !== 'undefined' ? SessionPhase : null);
  if (phase && typeof phase.renderFromRow === 'function') {
    const r = phase.renderFromRow({ status: wire, statusReason: card && card.statusReason }, Date.now(),
      { lastStatusFrameAt: d.state && d.state.lastStatusFrameAt });
    return r && r.label && r.cls ? { cls: r.cls, text: r.label } : null;
  }
  return (wire === 'idle' && bucket !== 'running' && bucket !== 'needs_you') ? { cls: 'idle', text: 'Idle' } : null;
}

// The row title comes from the phone's ONE renderer (the titleView block above, also
// published as the CTMMobileSessionTitleView global), the same body the desktop uses — never a
// title/aiTitle/displayTitle chain. `grouped` rows render base.
function mobileTitleText(card, opts) {
  return titleViewText((card && card.titleView) || legacyTitleView(card), opts);
}

function createSessionRow(deps) {
  const d = deps || {};
  return function sessionRow(card, opts = {}) {
    // The rail follows the DERIVED bucket
    // (`d.cardDisplayBucket` maps an EM card to its lanes' section); `d.cardBucket` is unchanged and
    // stays the fallback for every non-derived card.
    const bucket = (d.cardDisplayBucket || d.cardBucket)(card);
    const selected = d.state.activeSession && d.state.activeSession.id === card.id;
    const lifecycleState = String(card.lifecycleState || card.lifecycle_state || '').toLowerCase();
    const deferred = lifecycleState === 'deferred' || (!lifecycleState && (card.restoreDeferred === true || card.restore_deferred === true));
    const parked = lifecycleState === 'parked';
    const exited = lifecycleState === 'exited';
    const lifecycleWord = parked ? 'parked' : deferred ? 'deferred' : exited ? 'exited' : '';
    // A lifecycle word still wins; otherwise the DERIVED program-rollup pill
    // (`card.programDisplay`, set by the caller's stamp) names the lanes, and an unstamped card falls back
    // to its own verdict chip exactly as before.
    const display = !lifecycleWord && card.programDisplay ? card.programDisplay : null;
    // After the
    // lifecycle word and the derived EM rollup, a TL LANE row says what its latest report says —
    // `Ended` (the lane is closed), or `Ready` / `Blocked` when its own verdict is plain Idle. It is a
    // global from public/js/core/program-groups.js (`lanePill`); a page that never loaded it, and every
    // node caller that does not install it, keeps the own verdict chip exactly as before.
    const lanePillFn = typeof d.lanePill === 'function' ? d.lanePill : (typeof lanePill === 'function' ? lanePill : null);
    const lane = (!lifecycleWord && !display && lanePillFn)
      ? lanePillFn(card, ownVerdictPill(card, d, bucket))
      : null;
    const pill = lifecycleWord ? `<span class="state-chip">${lifecycleWord}</span>`
      : display ? `<span class="state-chip verdict ${d.esc(display.cls)} program-rollup" title="${d.esc(display.title)}">${d.esc(display.text)}</span>`
        : lane ? `<span class="state-chip verdict ${d.esc(lane.cls)} lane-attention">${d.esc(lane.text)}</span>`
          : d.verdictChipForCard(card);
    // The age is its OWN span with
    // the raw epoch on it, so the ONE shared ticker (public/m/row-age-ticker.js) can rewrite just its
    // text while the page is visible — the row is never rebuilt, and the other meta parts stay escaped.
    // The standup serves `lastActivity` as an ISO-8601 STRING, so `Number(...)` is
    // NaN and the old `|| 0` wrote `data-age-ms="0"`, which the shared ticker formatted as '' and
    // BLANKED. Parse both shapes: a finite number (an epoch) or a Date.parse-able string.
    const ageMs = Number.isFinite(Number(card.lastActivity)) ? Number(card.lastActivity) : (Date.parse(card.lastActivity) || 0);
    const ageText = d.relativeAgeText(card.lastActivity);
    const meta = [
      d.esc(card.agent || card.provider || 'agent'),
      d.esc(d.projectLeaf(card)),
      ageText ? `<span class="row-age" data-age-ms="${ageMs}">${d.esc(ageText)}</span>` : '',
    ].filter(Boolean).join(' · ');
    // The server already writes the
    // oldest owner question onto the card (lib/owner-question-standup.js:79-80); a Needs-You row prints
    // it so the pill is not bare. ONLY the needs_you bucket reads it, so every other card is unchanged.
    const goal = bucket === 'needs_you' ? String(card.goal == null ? '' : card.goal) : '';
    // An
    // approval, a grant, a choice or an access ask has no owner-question goal, so the row names its need
    // itself — `<Kind>: <title>` of the session's OLDEST ask, read off the owner-ask module's
    // already-fetched set (public/m/owner-asks.js#oldestAskForSession; no request of its own). Only a
    // needs_you card with no goal reads it, so every other row, and every card with a goal, keeps its
    // bytes.
    const ask = (bucket === 'needs_you' && !goal && root.CtmPhoneOwnerAsks
      && typeof root.CtmPhoneOwnerAsks.oldestAskForSession === 'function')
      ? root.CtmPhoneOwnerAsks.oldestAskForSession(card.id) : null;
    const askTitle = ask ? String(ask.title == null ? '' : ask.title).trim() : '';
    // A needs-you row draws one line per session,
    // but its label names how many ASKS it holds ("· 2 asks") when more than one — read off the phone's
    // own already-fetched set (public/m/owner-asks.js#askCountForSession, no request), so the row can
    // never disagree with the section header above it or the pill. 0/1 leaves the line byte-identical.
    const askCount = bucket === 'needs_you' && root.CtmPhoneOwnerAsks
      && typeof root.CtmPhoneOwnerAsks.askCountForSession === 'function'
      ? Math.max(0, Math.floor(Number(root.CtmPhoneOwnerAsks.askCountForSession(card.id)) || 0)) : 0;
    const goalLine = goal || (ask && askTitle ? `${ASK_KIND_WORD[ask.kind] || 'Needs you'}: ${askTitle}` : '');
    const goalText = askCount > 1 ? (goalLine ? `${goalLine} · ${askCount} asks` : `${askCount} asks`) : goalLine;
    const wakeQueued = !!(card.wakeQueued || card.wake_queued);
    const wakeLabel = `Wake queued${Number(card.wakeQueuePosition ?? card.wake_queue_position) > 0 ? ` · position ${Number(card.wakeQueuePosition ?? card.wake_queue_position)}` : ''}…`;
    // The row does NOT read the phone's
    // auth — the caller hands in the decision. An empty string means "this token may wake", exactly the
    // same predicate (phoneCan('activate')) the click guard uses; otherwise the text is the remedy and
    // the button renders disabled so a tap cannot even reach the handler. Older callers that pass no
    // decision render exactly as before (no hint, enabled).
    const wakeHint = typeof d.wakeScopeHint === 'function' ? String(d.wakeScopeHint() || '') : '';
    // A program
    // LANE card offers no 📌 — the owner pins the PROGRAM, and the server refuses a lane pin anyway
    // (409 lane_pin_not_supported, server/parts/48-api-instance.js). The value rides either on the
    // card itself (a standup snapshot row) or under `meta` (a box-relayed payload), the two shapes the
    // phone's own grouping already reads.
    const program = card.program || (card.meta && card.meta.program) || null;
    // A card in a USER GROUP draws no
    // session pin -- a grouped session's one pin is the GROUP's own, drawn on its head
    // (public/js/core/user-groups.js#groupPinButtonHtml) and flipped there; the server refuses a member
    // pin with 409 group_member_pin_not_supported. The group stamp rides the card or its `meta`, the two
    // shapes this row already reads for `program`.
    const group = card.group || (card.meta && card.meta.group) || null;
    const pin = (opts.worker === true || (!!program && program.role === 'tl') || (!!group && !!group.id)) ? '' : d.pinButton(card);
    // The row's OWN door to the group actions --
    // "Add to group…" / "Remove from group" -- which public/m/session-groups.js opens on a LONG PRESS
    // (contextmenu, or a ~500 ms pointer hold). It is an ATTRIBUTE on the row, never a button: a home row
    // carries at most ONE action plus its pin, and the phone entry point is scoped to a
    // long-press menu. Offered exactly where the server would accept the member: never on a worker
    // row, never on a TL lane.
    const groupDoor = (opts.worker === true || (!!program && program.role === 'tl')) ? ''
      : ` data-phone-session-more="${d.esc(card.id)}"`;
    const action = wakeQueued ? `<span class="row-wake-note">${d.esc(wakeLabel)}</span>`
      : (parked || deferred) ? `<button class="row-action compact" type="button" data-wake-session="${d.esc(card.id)}" aria-label="${d.esc(`Wake ${card.title || card.id || 'session'}`)}"${wakeHint ? ` disabled title="${d.esc(wakeHint)}"` : ''}>Wake</button>`
        : (opts.worker === true && card.workerTerminal === true) ? `<button class="row-action compact retire-worker" type="button" data-retire-worker="${d.esc(card.id)}" aria-label="${d.esc(`Retire ${card.title || card.id || 'worker'}`)}">×</button>` : '';
    const searchMatch = d.renderHomeSearchMatch(card, opts.searchTokens || []);
    // The primary
    // band is the NAME and its ONE state chip. The worker's model and the machine are secondary
    // facts, so they move into a wrapping `.session-context` band under the name, where the name
    // keeps the row's real width instead of being squeezed to zero. Both chips keep their own
    // escaped text and their full accessible titles (the machine chip's `title`/`aria-label`); an
    // empty band is never rendered, so a chip-free local row carries no extra context band.
    const context = opts.worker === true ? `${d.cardModelChip(card)}${d.phoneMachineChip(card)}` : d.phoneMachineChip(card);
    return `
      <article class="session-row home-row ${(action || pin) ? 'has-action' : ''} ${selected ? 'selected' : ''} ${(card.dismissedToIdle || card.dismissedToReady) ? 'dismissed' : ''}" role="button" tabindex="0" data-open-session="${d.esc(card.id)}"${groupDoor} ${selected ? 'aria-pressed="true"' : ''}>
        <span class="rail ${d.esc(d.RAIL_FOR_BUCKET[bucket] || 'exited')}"></span>
        <span class="session-main">
          <span class="session-title-line">${rowTitleHtml(d, mobileTitleText(card) || EMPTY_SESSION_TEXT)}${pill}</span>
          ${context ? `<span class="session-context">${context}</span>` : ''}
          <span class="session-meta"><span class="session-meta-text">${meta}</span>${d.sessionDiffMark(card)}${d.sessionLandingMark(card)}</span>${searchMatch}${goalText ? `<span class="session-goal">${d.esc(goalText)}</span>` : ''}
        </span>
        ${(action || pin) ? `<span class="row-actions">${pin}${action}</span>` : ''}
      </article>`;
  };
}

// The Status list rewrote
// #status-head and #status-body on EVERY render, even for an `unchanged` standup, so a no-op refresh
// threw away every node and visibly repainted the list. This writes `html` into `el` only when it
// differs from the markup this helper LAST WROTE there (kept on el.__ctmLastHtml). It compares against
// that string, never `el.innerHTML`, which the browser re-serializes (attribute order, entities, the
// `open` a user toggled), so a string compare would almost never match. Every writer of an element
// guarded this way must go through here, or the stored markup goes stale and a later identical write
// is skipped while the DOM shows something else. Returns true when it wrote; a null element is false.
function writeHtmlIfChanged(el, html) {
  if (!el) return false;
  const next = String(html == null ? '' : html);
  if (el.__ctmLastHtml === next) return false;
  el.innerHTML = next;
  el.__ctmLastHtml = next;
  return true;
}

// `titleView` is the same object published as the CTMMobileSessionTitleView global, so a
// test can require() this module and exercise the phone renderer without a browser global.
const exported = { createSessionRow, writeHtmlIfChanged, titleView };
if (typeof module !== 'undefined' && module.exports) module.exports = exported;
if (root) root.CTMMobileSessionRow = exported;
})(typeof window !== 'undefined' ? window : globalThis);
