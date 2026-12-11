//@provides: foldTurnActivity, activityHeaderText, renderActivityStripHtml, createActivityStripEl, bindTurnActivity, applyTurnActivityExpanded, revealActivityForEl, TurnActivityFold
//@needs: messageOrigin
//
// Inside ONE
// owner turn, everything after the first non-owner note folds into a single collapsed
// "Session activity" strip. A turn starts only at the owner's prompt, so every injected note (a peer
// message, a task notification, a harness notice) and the agent's reaction to it lands INSIDE that
// turn — most notes land inside one owner turn rather than between turns. The strip
// keeps the owner's prompt and the turn's latest reply in view and puts the middle one click away.
//
// It is view-only: no stored row is ever rewritten, and this module never touches the
// network, the PTY or the terminal tab. The classifier is the ONE predicate —
// public/js/core/message-origin.js `messageOrigin(record)` — loaded immediately BEFORE this file in
// both public/index.html and public/m/index.html; nothing here re-classifies a row.
//
// - the fold: the tail starts at the first non-owner entry and runs to the end of the turn; the
//      tail becomes ONE `{type:'activity'}` entry. No tail → the input array is returned by reference,
//      so the renderer's output is byte-identical to the pre-change one.
// - the header names the sources: "Session activity · N messages · M replies · <top 3 senders> ·
//      <time range>" (+ "· 1 needs you"). An anonymous count is the exact failure the fold exists to prevent.
// - the tail's latest reply renders OUTSIDE the strip, labelled "Latest reply" — the owner always
//      sees what the agent said last.
// - the NEWEST `Waiting on the owner (` note renders outside the strip too: a digest must never
//      swallow the one message that needs an answer.
// - the fold is always ON: the Owner view / Everything pill was retired
//      ; a strip opens only from its own header.
//
// The strip header's DOM children carry the SAME words in the SAME order as activityHeaderText: each
// part after the first is prefixed with ' · ' inside its own span, so the range moves to the right as a
// unit (`margin-left: auto`) and the rendered text equals the pure text form plus the chevron. (Prose
// lives here, above the IIFE, because the IIFE is measured against a 200 own-line budget.)
//
// Dual-mode, exactly like its siblings (public/js/core/message-origin.js,
// public/js/core/session-update-runs.js): an IIFE whose public names are assigned onto `window` for the
// browser and exported through `module.exports` for the node tests. No DOM access and no clock read at
// module-evaluation time — every DOM touch is inside a function, guarded, and call-time.
//
// The constants, and the per-page state (documented here, not beside them, so the IIFE
// body stays inside the function-size budget the export view measures — prose costs lines too):
//   LATEST_REPLY_LABEL   the label the kept-out latest reply is rendered under.
//   MAX_HEADER_SENDERS   how many senders the header names before it counts the rest.
//   MEMBERS_MARK         "this array is already a folded member list". The two renderers render a
//                        strip's members by RECURSING into their own turn-body walker with
//                        `{ _order: members }`, and that walker folds whatever it is
//                        handed — so without this mark the recursion would fold the members again,
//                        forever. It is non-enumerable, so `deepEqual`/`JSON.stringify` on a member
//                        list see a plain array. Set on the array this module CREATES, never an input.
//   _expandedKeys        Expanded strip keys, for this page's lifetime: a re-render, a window slice or a
//                        live append must not collapse a strip the owner opened. In-memory
//                        only — the default state is collapsed, so there is nothing to persist.

(function () {
  'use strict';

  const LATEST_REPLY_LABEL = 'Latest reply';
  const MAX_HEADER_SENDERS = 3;
  const MEMBERS_MARK = '__ctmTurnActivityMembers';
  const _expandedKeys = new Set();

  function _str(value) {
    return value === null || value === undefined ? '' : String(value);
  }

  function _esc(value) {
    if (typeof escHtml === 'function') return escHtml(value);
    return _str(value)
      .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
  }

  function _resolveMessageOrigin() {
    if (typeof messageOrigin === 'function') return messageOrigin;
    const g = typeof globalThis !== 'undefined' ? globalThis : null;
    if (g && g.MessageOrigin && typeof g.MessageOrigin.messageOrigin === 'function') return g.MessageOrigin.messageOrigin;
    if (g && typeof g.messageOrigin === 'function') return g.messageOrigin;
    return null;
  }

  const _OWNER = Object.freeze({ origin: 'owner', kind: 'prompt', sender: '', needsOwner: false });

  /** messageOrigin(record) with a safe fallback: an unclassifiable row is the owner's, never folded. */
  function _originOf(record) {
    const classify = _resolveMessageOrigin();
    if (!classify) return _OWNER;
    const result = classify(record);
    return result && typeof result === 'object' ? result : _OWNER;
  }

  function _isNonOwnerEntry(entry) {
    if (!entry || entry.type !== 'context') return false;
    return _originOf(entry.record).origin !== 'owner';
  }

  function _timeMs(record) {
    const rec = record || {};
    const direct = Number(rec.createdAtMs);
    if (Number.isFinite(direct) && direct > 0) return direct;
    const parsed = Date.parse(_str(rec.timestamp));
    return Number.isFinite(parsed) && parsed > 0 ? parsed : 0;
  }

  function _senderName(origin) {
    return _str(origin && origin.sender) || _str(origin && origin.kind) || 'session';
  }

  const SUMMARY_KINDS = Object.freeze(['assistant_context_summary', 'compact_summary', 'assistant_progress_summary']);
  function _isFinalAnswer(entry) {
    // The tail's REAL answer — `final:true` / `assistant_final`, never a summary kind. That is
    // the bug (a compaction summary holding LATEST REPLY while the answer hid in
    // the fold); a kind-less legacy row keeps the earlier reading and still counts as an answer.
    if (!entry || entry.type !== 'responses') return false;
    const record = entry.record || {};
    const kind = _str(record.kind);
    if (SUMMARY_KINDS.indexOf(kind) >= 0) return false;
    if (kind) return record.final === true || kind === 'assistant_final';
    return true;
  }
  /**
   * PURE. Fold one turn's ordered entries (the renderer's `_turnOrderEntries(turn)`).
   * @param {Array<{type:'context'|'reasoning'|'responses'|'notices', record:object}>} entries
   * @param {{enabled?: boolean}} [opts]  `enabled` defaults to true; `false` returns the
   *   input array untouched.
   * @returns {Array} the pre-tail entries, then ONE `{type:'activity', key, members, header}`, then the
   *   needs-owner entry (if the tail holds one) and the latest-reply wrapper (if the tail holds
   *   a response). The input array itself is returned (same reference) when there is no tail, when the
   *   fold is disabled, or when the input is already a member list.
   */
  function foldTurnActivity(entries, opts) {
    const list = Array.isArray(entries) ? entries : [];
    if (list[MEMBERS_MARK]) return list; // the renderers' own recursion (see MEMBERS_MARK)
    const options = opts || {};
    const enabled = options.enabled !== false;
    if (!enabled) return list;

    let start = -1;
    for (let i = 0; i < list.length; i += 1) {
      if (_isNonOwnerEntry(list[i])) { start = i; break; }
    }
    if (start < 0) return list; // no tail: byte-identical output

    const tail = list.slice(start);
    const firstRecord = (tail[0] && tail[0].record) || {};
    // The strip key is (session, kind, identity) — never an ordinal. The old `msgIdx`
    // fallback is exactly the position-as-identity bug the disclosure store exists to remove; the
    // record's own identity replaces it (guarded: this module can be evaluated before the core
    // module in a node test, and the fingerprint stays identical to today when it is absent).
    const identity = (typeof DisclosureState !== 'undefined' && DisclosureState && typeof DisclosureState.recordIdentity === 'function')
      ? DisclosureState.recordIdentity(firstRecord) : '';
    const key = 'act:' + _str(firstRecord.stableKey || identity || start);

    // The NEWEST needs-owner note in the tail is emitted outside the strip; the header still
    // counts every one of them.
    let needsIndex = -1;
    let needsOwner = 0;
    for (let i = 0; i < tail.length; i += 1) {
      const entry = tail[i];
      if (!entry || entry.type !== 'context') continue;
      const origin = _originOf(entry.record);
      if (origin.origin === 'owner' || !origin.needsOwner) continue;
      needsOwner += 1;
      needsIndex = i;
    }

    // The tail's LAST real answer is the latest reply — never a summary (a strip member).
    let latestIndex = -1;
    for (let i = tail.length - 1; i >= 0; i -= 1) {
      if (_isFinalAnswer(tail[i])) { latestIndex = i; break; }
    }

    const members = [];
    const senderCounts = new Map();
    let messages = 0;
    let replies = 0;
    let fromMs = 0;
    let toMs = 0;
    for (let i = 0; i < tail.length; i += 1) {
      if (i === needsIndex || i === latestIndex) continue;
      const entry = tail[i];
      members.push(entry);
      if (!entry) continue;
      const at = _timeMs(entry.record);
      if (at) {
        if (!fromMs || at < fromMs) fromMs = at;
        if (at > toMs) toMs = at;
      }
      if (entry.type === 'context') {
        const origin = _originOf(entry.record);
        if (origin.origin === 'owner') continue;
        messages += 1;
        const name = _senderName(origin);
        senderCounts.set(name, (senderCounts.get(name) || 0) + 1);
      } else if (entry.type === 'responses') {
        replies += 1;
      }
    }

    // Count descending; Array.prototype.sort is stable, so equal counts keep first-seen order.
    const senders = Array.from(senderCounts, ([name, count]) => ({ name, count })).sort((a, b) => b.count - a.count);

    Object.defineProperty(members, MEMBERS_MARK, { value: true, enumerable: false, configurable: true, writable: true });

    const out = list.slice(0, start);
    out.push({
      type: 'activity',
      key,
      members,
      header: { messages, replies, senders, fromMs, toMs, needsOwner },
    });
    if (needsIndex >= 0) out.push(tail[needsIndex]);
    if (latestIndex >= 0) out.push(Object.assign({}, tail[latestIndex], { latestReply: true }));
    return out;
  }

  // ── The strip ──────────────────────────────────────────────────────────────────────────────────

  function _plural(count, one, many) {
    const n = Number(count) || 0;
    return n + ' ' + (n === 1 ? one : many);
  }

  /** "N messages · M replies". */
  function _countsText(header) {
    return _plural(header.messages, 'message', 'messages') + ' · ' + _plural(header.replies, 'reply', 'replies');
  }

  /** The top three senders as "name count", then "+k". */
  function _sendersText(header) {
    const senders = Array.isArray(header.senders) ? header.senders : [];
    if (!senders.length) return '';
    const top = senders.slice(0, MAX_HEADER_SENDERS).map((s) => _str(s && s.name) + ' ' + (Number(s && s.count) || 0)).join(', ');
    const hidden = senders.length - MAX_HEADER_SENDERS;
    return hidden > 0 ? top + ' +' + hidden : top;
  }

  function _clock(ms) {
    const value = Number(ms);
    if (!Number.isFinite(value) || value <= 0) return '';
    try {
      return new Date(value).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
    } catch {
      /* expected: an exotic locale can reject the option bag; the time is decoration */
      return '';
    }
  }

  function _rangeText(fromMs, toMs) {
    const from = _clock(fromMs);
    const to = _clock(toMs);
    if (from && to && to !== from) return from + '–' + to;
    return from || to;
  }

  /**
   * PURE. The strip header's text, the same string the DOM header paints: "Session activity ·
   * N messages · M replies · <senders> · <range>" plus "· 1 needs you".
   */
  function activityHeaderText(activityEntry) {
    const header = (activityEntry && activityEntry.header) || {};
    const parts = ['Session activity', _countsText(header), _sendersText(header), _rangeText(header.fromMs, header.toMs)];
    const needsOwner = Number(header.needsOwner) || 0;
    if (needsOwner > 0) parts.push(needsOwner + ' needs you');
    return parts.filter(Boolean).join(' · ');
  }

  function _stripExpanded(key) {
    return !!key && _expandedKeys.has(key);
  }

  function _activityHeaderHtml(entry, expanded) {
    const header = (entry && entry.header) || {};
    const senders = _sendersText(header);
    const range = _rangeText(header.fromMs, header.toMs);
    const needsOwner = Number(header.needsOwner) || 0;
    return '<button type="button" class="turn-activity-header" data-activity-toggle="' + _esc(_str(entry && entry.key)) + '"'
      + ' aria-expanded="' + (expanded ? 'true' : 'false') + '">'
      + '<span class="turn-activity-title">Session activity</span>'
      + '<span class="turn-activity-counts"> · ' + _esc(_countsText(header)) + '</span>'
      + (senders ? '<span class="turn-activity-senders"> · ' + _esc(senders) + '</span>' : '')
      + (range ? '<span class="turn-activity-range"> · ' + _esc(range) + '</span>' : '')
      + (needsOwner > 0 ? '<span class="turn-activity-needs"> · ' + _esc(needsOwner + ' needs you') + '</span>' : '')
      + '<span class="turn-activity-chevron" aria-hidden="true">▶</span>'
      + '</button>';
  }

  function _activityHeaderEl(entry, expanded) {
    const header = (entry && entry.header) || {};
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'turn-activity-header';
    button.setAttribute('data-activity-toggle', _str(entry && entry.key));
    button.setAttribute('aria-expanded', expanded ? 'true' : 'false');
    const span = (cls, text, lead) => {
      if (!text) return null;
      const el = document.createElement('span');
      el.className = cls;
      el.textContent = (lead ? ' · ' : '') + text;
      return el;
    };
    const title = span('turn-activity-title', 'Session activity');
    if (title) button.appendChild(title);
    const counts = span('turn-activity-counts', _countsText(header), true);
    if (counts) button.appendChild(counts);
    const senders = span('turn-activity-senders', _sendersText(header), true);
    if (senders) button.appendChild(senders);
    const range = span('turn-activity-range', _rangeText(header.fromMs, header.toMs), true);
    if (range) button.appendChild(range);
    const needsOwner = Number(header.needsOwner) || 0;
    const needs = needsOwner > 0 ? span('turn-activity-needs', needsOwner + ' needs you', true) : null;
    if (needs) button.appendChild(needs);
    const chevron = span('turn-activity-chevron', '▶');
    if (chevron) button.appendChild(chevron);
    return button;
  }

  /**
   * The strip, as HTML (the Review / phone string path). Collapsed unless its key is in the expanded set.
   * @param {object} activityEntry  one `{type:'activity'}` entry from foldTurnActivity
   * @param {(members: Array, entry: object) => string} renderMembers  the caller's OWN turn-body walker
   *   over the member array (the frozen renderers pass this straight back to themselves).
   * @returns {string}
   */
  function renderActivityStripHtml(activityEntry, renderMembers) {
    const entry = activityEntry || {};
    const members = Array.isArray(entry.members) ? entry.members : [];
    const key = _str(entry.key);
    const expanded = _stripExpanded(key);
    const inner = typeof renderMembers === 'function' ? _str(renderMembers(members, entry)) : '';
    return '<div class="turn-activity' + (expanded ? ' expanded' : '') + '" data-activity-key="' + _esc(key) + '">'
      + _activityHeaderHtml(entry, expanded)
      + '<div class="turn-activity-members">' + inner + '</div>'
      + '</div>';
  }

  /**
   * The strip, as a DOM node (the desktop Conversation path, and the phone's DOM path).
   * @param {object} activityEntry
   * @param {(membersEl: Element, members: Array, entry: object) => void} appendMember  appends the
   *   members' own cards into `membersEl`; the caller recurses into its own walker.
   * @returns {Element|null}
   */
  function createActivityStripEl(activityEntry, appendMember) {
    if (typeof document === 'undefined' || typeof document.createElement !== 'function') return null;
    const entry = activityEntry || {};
    const members = Array.isArray(entry.members) ? entry.members : [];
    const key = _str(entry.key);
    const expanded = _stripExpanded(key);
    const strip = document.createElement('div');
    strip.className = 'turn-activity' + (expanded ? ' expanded' : '');
    strip.dataset.activityKey = key;
    strip.appendChild(_activityHeaderEl(entry, expanded));
    const box = document.createElement('div');
    box.className = 'turn-activity-members';
    strip.appendChild(box);
    if (typeof appendMember === 'function') appendMember(box, members, entry);
    return strip;
  }

  // ── Expand state ──────────────────────────────────────────────────────────────────

  function _stripsIn(rootEl) {
    if (!rootEl || typeof rootEl.querySelectorAll !== 'function') return [];
    try {
      return Array.from(rootEl.querySelectorAll('.turn-activity'));
    } catch {
      /* expected: a shim without querySelectorAll support — nothing to apply */
      return [];
    }
  }

  function _applyStripState(strip, expanded) {
    if (!strip) return;
    if (strip.classList) {
      if (expanded) strip.classList.add('expanded');
      else strip.classList.remove('expanded');
    }
    const header = typeof strip.querySelector === 'function' ? strip.querySelector('.turn-activity-header') : null;
    if (header && typeof header.setAttribute === 'function') header.setAttribute('aria-expanded', expanded ? 'true' : 'false');
  }

  /** Re-apply the remembered expanded keys to every strip under `rootEl` (call after each render). */
  function applyTurnActivityExpanded(rootEl) {
    for (const strip of _stripsIn(rootEl)) {
      const key = _str(strip.dataset && strip.dataset.activityKey);
      _applyStripState(strip, _stripExpanded(key));
    }
    return rootEl;
  }

  function _setStripExpanded(strip, key, expanded) {
    const id = _str(key);
    if (!id) return false;
    if (expanded) _expandedKeys.add(id);
    else _expandedKeys.delete(id);
    if (strip) _applyStripState(strip, expanded);
    return expanded;
  }

  /**
   * ONE delegated toggle per container, idempotent (safe after every render). It also restores the
   * remembered expanded keys — a re-render or a window slice mints fresh nodes.
   */
  function bindTurnActivity(containerEl) {
    if (!containerEl) return containerEl;
    if (!containerEl._ctmTurnActivityBound) {
      containerEl._ctmTurnActivityBound = true;
      if (typeof containerEl.addEventListener === 'function') {
        containerEl.addEventListener('click', (event) => {
          let el = event && event.target;
          while (el && el !== containerEl && !(el.dataset && el.dataset.activityToggle)) el = el.parentNode || null;
          const key = el && el !== containerEl && el.dataset ? el.dataset.activityToggle : '';
          if (!key) return;
          if (event && typeof event.stopPropagation === 'function') event.stopPropagation();
          _setStripExpanded(el.parentNode, key, !_expandedKeys.has(_str(key)));
        });
      }
    }
    applyTurnActivityExpanded(containerEl);
    return containerEl;
  }

  /**
   * A deep link / "jump to" that names a folded entry reveals its strip first — the same
   * contract as revealSessionUpdateRunForEl for a collapsed session-update run.
   * @returns {boolean} true when this call expanded the strip
   */
  function revealActivityForEl(el, rootEl) {
    if (!el) return false;
    let strip = typeof el.closest === 'function' ? el.closest('.turn-activity') : null;
    if (!strip) {
      for (let node = el.parentNode; node; node = node.parentNode) {
        if (node.classList && typeof node.classList.contains === 'function' && node.classList.contains('turn-activity')) { strip = node; break; }
      }
    }
    if (!strip) return false;
    const key = _str(strip.dataset && strip.dataset.activityKey);
    if (!key || _expandedKeys.has(key)) return false;
    _expandedKeys.add(key);
    _applyStripState(strip, true);
    for (const other of _stripsIn(rootEl)) {
      if (_str(other.dataset && other.dataset.activityKey) === key) _applyStripState(other, true);
    }
    return true;
  }

  // The public names only — helpers stay private to this file.
  const TurnActivityFold = Object.freeze({
    foldTurnActivity,
    activityHeaderText,
    renderActivityStripHtml,
    createActivityStripEl,
    bindTurnActivity,
    applyTurnActivityExpanded,
    revealActivityForEl,
  });

  if (typeof window !== 'undefined') {
    window.TurnActivityFold = TurnActivityFold;
    Object.assign(window, TurnActivityFold);
  }
  if (typeof globalThis !== 'undefined') globalThis.TurnActivityFold = TurnActivityFold;
  if (typeof module !== 'undefined' && module.exports) module.exports = TurnActivityFold;
})();
