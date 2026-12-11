'use strict';
// Memda Inbox view.
//
// One record — `inbox_items` — that answers "what needs me?". This is a NATIVE
// shell view (not a legacy view adapter): it takes its transport from `ctx.api`,
// aborts on `ctx.signal`, drops every stale write on `ctx.isCurrent()`, and
// refreshes the nav badge through `ctx.refreshBadges`.
//
// UMD wrapper mirrors public/js/memda/shell.js: browser global
// (`window.MemdaInboxView`) and Node `require` for unit tests.
(function(root, factory) {
  var api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  if (root) root.MemdaInboxView = api;
})(typeof window !== 'undefined' ? window : globalThis, function() {
  'use strict';

  var OPEN_STATES = ['unread', 'read'];
  var DONE_STATES = ['done', 'dismissed'];
  var KIND_LABELS = {
    job_result: 'Job',
    job_paused: 'Job paused',
    slack_message: 'Slack',
    approval: 'Approval',
    connection: 'Connection',
  };

  // An approval inbox item is decided, never dismissed, so its row is a
  // card and not a Done/Dismiss pair. The card speaks the shared primitive's
  // decision vocabulary (`allow_once`/`allow_always`/`deny`, see
  // public/js/agent-ui-primitives.js createApprovalCard); the server's approvals
  // route speaks `approve`/`approve_always`/`reject`
  // (Memda brain/approval-store.js DECISIONS). One map, one place, so the two
  // cannot drift and the primitive's own "Allowed"/"Denied" button label stays
  // truthful for every decision.
  var APPROVAL_ACTIONS = [
    { label: 'Approve', action: 'allow_once', kind: 'primary' },
    { label: 'Approve always', action: 'allow_always', kind: 'secondary' },
    { label: 'Reject', action: 'deny', kind: 'danger' },
  ];
  var SERVER_DECISION = { allow_once: 'approve', allow_always: 'approve_always', deny: 'reject' };
  var APPROVAL_DETAIL_MAX = 200;

  // The shared approval card ships as a browser global (public/js/agent-ui-primitives.js);
  // resolving it lazily keeps this view loadable in Node tests that never install it.
  function approvalPrimitives() {
    var scope = typeof globalThis !== 'undefined' ? globalThis : null;
    var primitives = scope && scope.AgentUIPrimitives;
    return primitives && typeof primitives.createApprovalCard === 'function' ? primitives : null;
  }

  // The card's state line. The approval's own state IS the truth the owner reads:
  // a sent/rejected/expired row is a fact, not an offer.
  function approvalStateText(state, error) {
    if (state === 'expired') return 'Expired';
    if (state === 'failed' && error) return 'failed — ' + String(error);
    return state || 'unknown';
  }

  // A short, harmless summary of WHAT is being approved: the envelope's declared
  // input (never a re-derived payload), bounded so one long body cannot push the
  // buttons off the row.
  function approvalDetail(envelope) {
    var input = envelope && envelope.input;
    var text;
    try {
      text = input === undefined || input === null ? '' : JSON.stringify(input);
    } catch (error) {
      // expected: a tool input can carry a circular host object
      void error;
      text = '';
    }
    if (typeof text !== 'string') text = '';
    return text.length > APPROVAL_DETAIL_MAX ? text.slice(0, APPROVAL_DETAIL_MAX - 1) + '…' : text;
  }

  function relativeTime(ms) {
    var diff = Date.now() - Number(ms);
    if (!isFinite(diff) || diff < 0) diff = 0;
    var minutes = Math.floor(diff / 60000);
    if (minutes < 1) return 'just now';
    if (minutes < 60) return minutes + 'm ago';
    var hours = Math.floor(minutes / 60);
    if (hours < 24) return hours + 'h ago';
    return Math.floor(hours / 24) + 'd ago';
  }

  function el(tag, className, text) {
    var node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined && text !== null) node.textContent = String(text);
    return node;
  }

  function mount(container, ctx) {
    var api = ctx.api;
    var states = OPEN_STATES;
    var nextBefore = null;
    var requestSeq = 0;     // local ordering guard for filter switches
    var unmounted = false;

    var root = el('div', 'memda-inbox');
    var filters = el('div', 'memda-inbox-filters');
    var openBtn = el('button', 'memda-inbox-filter', 'Open');
    var doneBtn = el('button', 'memda-inbox-filter', 'Done');
    openBtn.type = 'button';
    doneBtn.type = 'button';
    openBtn.dataset.memdaInboxFilter = 'open';
    doneBtn.dataset.memdaInboxFilter = 'done';
    filters.appendChild(openBtn);
    filters.appendChild(doneBtn);

    var list = el('div', 'memda-inbox-list');
    var empty = el('div', 'memda-inbox-empty', 'Nothing needs you right now.');
    empty.hidden = true;
    var footer = el('div', 'memda-inbox-footer');
    var moreBtn = el('button', 'memda-inbox-more', 'Load more');
    moreBtn.type = 'button';
    moreBtn.dataset.memdaInboxAction = 'more';
    moreBtn.hidden = true;
    footer.appendChild(moreBtn);

    root.appendChild(filters);
    root.appendChild(list);
    root.appendChild(empty);
    root.appendChild(footer);
    container.appendChild(root);

    function markFilter() {
      openBtn.className = 'memda-inbox-filter' + (states === OPEN_STATES ? ' active' : '');
      doneBtn.className = 'memda-inbox-filter' + (states === DONE_STATES ? ' active' : '');
    }

    function clearList() {
      while (list.firstChild) list.removeChild(list.firstChild);
    }

    // "Nothing needs you right now." tracks the list itself, so dismissing the last
    // row (which removes it directly, with no re-fetch) still shows the empty state.
    function syncEmpty() {
      empty.hidden = list.children.length > 0;
    }

    function expand(row, item, body) {
      var isOpen = !body.hidden;
      body.hidden = isOpen;
      if (isOpen) return;
      if (item.state !== 'unread') return;
      // Opening an unread item marks it read; the row stays in the Open filter
      // (read is one of its states) but the unread marker goes.
      api.patch('/inbox/' + encodeURIComponent(item.id), { state: 'read' }, { signal: ctx.signal })
        .then(function(updated) {
          if (!ctx.isCurrent()) return;
          item.state = (updated && updated.state) || 'read';
          row.classList.remove('memda-inbox-item--unread');
          row.dataset.memdaInboxState = item.state;
          clearRowError(row);
          refreshBadge();
        })
        .catch(function() {
          // expected: best-effort read-mark — the body is already open, the item
          // stays 'unread', and the next expand retries the PATCH.
        });
    }

    function refreshBadge() {
      if (typeof ctx.refreshBadges === 'function') ctx.refreshBadges();
    }

    // A failed Done/Dismiss is NOT a silent no-op: the buttons were disabled
    // while the PATCH was in flight, so the click has to end with either the row
    // leaving the list or a visible line saying why it did not.
    function rowError(row) {
      var existing = row.querySelectorAll ? row.querySelectorAll('.memda-inbox-row-error') : [];
      if (existing.length) return existing[0];
      var note = el('div', 'memda-inbox-row-error', 'Could not update this item — try again.');
      note.hidden = true;
      row.appendChild(note);
      return note;
    }

    function clearRowError(row) {
      var existing = row.querySelectorAll ? row.querySelectorAll('.memda-inbox-row-error') : [];
      for (var i = 0; i < existing.length; i += 1) existing[i].hidden = true;
    }

    function setBusy(buttons, busy) {
      for (var i = 0; i < buttons.length; i += 1) buttons[i].disabled = !!busy;
    }

    function applyState(row, item, next, buttons) {
      setBusy(buttons, true);
      api.patch('/inbox/' + encodeURIComponent(item.id), { state: next }, { signal: ctx.signal })
        .then(function(updated) {
          if (!ctx.isCurrent()) return;
          item.state = (updated && updated.state) || next;
          if (states.indexOf(item.state) === -1) { row.remove(); syncEmpty(); }
          else row.dataset.memdaInboxState = item.state;
          setBusy(buttons, false);
          clearRowError(row);
          refreshBadge();
        })
        .catch(function() {
          if (!ctx.isCurrent()) return; /* expected: view torn down mid-request */
          setBusy(buttons, false);
          rowError(row).hidden = false;
        });
    }

    // An approval row. `payload.approval_id` is the ONE pointer the inbox
    // item carries (Memda brain/approval-store.js requestApproval); the row's
    // capability/target/envelope/state come from the approvals route, never from
    // a re-derived client guess. The fetch is guarded on the payload so an
    // approval item without one costs no request.
    function renderApproval(row, item) {
      var payload = item.payload || {};
      var approvalId = payload.approval_id;
      var state = el('div', 'memda-inbox-approval-state', '');
      state.hidden = true;
      row.appendChild(state);
      if (!approvalId) return;
      api.get('/approvals/' + encodeURIComponent(approvalId), { signal: ctx.signal })
        .then(function(approval) {
          if (!ctx.isCurrent() || !approval) return;
          paintApproval(row, state, approval);
        })
        .catch(function() {
          // expected: view torn down / approvals route unreachable — the row
          // keeps its title and says so rather than rendering a dead card.
          if (!ctx.isCurrent()) return;
          state.hidden = false;
          state.textContent = 'Could not load this approval — try again.';
        });
    }

    function disableCardButtons(card) {
      var buttons = card && card.querySelectorAll ? card.querySelectorAll('[data-decision]') : [];
      for (var i = 0; i < buttons.length; i += 1) buttons[i].disabled = true;
    }

    function paintApproval(row, state, approval) {
      row.dataset.approvalId = approval.id;
      row.dataset.approvalState = approval.state;
      if (approval.state !== 'pending') {
        // Not in `pending`: show the outcome and nothing to click.
        state.hidden = false;
        state.textContent = approvalStateText(approval.state, approval.result && approval.result.error);
        return;
      }
      var primitives = approvalPrimitives();
      if (!primitives) {
        state.hidden = false;
        state.textContent = 'pending';
        return;
      }
      var card = primitives.createApprovalCard({
        id: approval.id,
        title: approval.capability + ' → ' + approval.target,
        detail: approvalDetail(approval.envelope),
        status: approval.state,
        scope: approval.origin || '',
        actions: APPROVAL_ACTIONS,
      }, {
        className: 'memda-inbox-approval-card',
        onResolve: function(decision) {
          var serverDecision = SERVER_DECISION[decision] || decision;
          return api.post('/approvals/' + encodeURIComponent(approval.id), { decision: serverDecision }, { signal: ctx.signal })
            .then(function(updated) {
              if (!ctx.isCurrent()) return { ok: true };
              var decided = updated || {};
              row.dataset.approvalState = decided.state || '';
              state.hidden = false;
              state.textContent = approvalStateText(decided.state, decided.result && decided.result.error);
              disableCardButtons(card);
              refreshBadge();
              return { ok: true };
            })
            .catch(function(error) {
              if (!ctx.isCurrent()) return { ok: true };
              // 409 = the TTL lapsed; the owner marked the row `expired` before
              // refusing, so the card says so and the buttons retire. Every other
              // failure propagates to the card's own inline error.
              if ((error && error.status === 409) || (error && error.error === 'approval_expired')) {
                row.dataset.approvalState = 'expired';
                state.hidden = false;
                state.textContent = 'Expired';
                disableCardButtons(card);
                return { ok: true };
              }
              throw error;
            });
        },
      });
      row.appendChild(card);
    }

    function renderItem(item) {
      var row = el('div', 'memda-inbox-item');
      row.dataset.kind = item.kind;
      row.dataset.memdaInboxState = item.state;
      row.dataset.memdaInboxId = item.id;
      if (item.priority === 1) row.className += ' memda-inbox-item--priority';
      if (item.state === 'unread') row.className += ' memda-inbox-item--unread';

      var top = el('div', 'memda-inbox-item-top');
      var kind = el('span', 'memda-inbox-kind', KIND_LABELS[item.kind] || item.kind);
      var title = el('span', 'memda-inbox-title', item.title);
      var time = el('span', 'memda-inbox-time', relativeTime(item.created_at_ms));
      top.appendChild(kind);
      top.appendChild(title);
      top.appendChild(time);

      var body = el('div', 'memda-inbox-body', item.body);
      body.hidden = true;

      row.appendChild(top);
      row.appendChild(body);
      top.onclick = function() { expand(row, item, body); };

      if (item.kind === 'approval') {
        // An approval is decided, not dismissed: the card owns the only buttons
        // this row has.
        renderApproval(row, item);
        return row;
      }

      var actions = el('div', 'memda-inbox-actions');
      var done = el('button', 'memda-inbox-action', 'Done');
      done.type = 'button';
      done.dataset.memdaInboxAction = 'done';
      var dismiss = el('button', 'memda-inbox-action', 'Dismiss');
      dismiss.type = 'button';
      dismiss.dataset.memdaInboxAction = 'dismiss';
      actions.appendChild(done);
      actions.appendChild(dismiss);
      if (item.thread_id) {
        var thread = el('button', 'memda-inbox-action', 'Open thread');
        thread.type = 'button';
        thread.dataset.memdaInboxAction = 'thread';
        actions.appendChild(thread);
        thread.onclick = function() { ctx.navigate('chat', { thread: item.thread_id }); };
      }
      done.onclick = function() { applyState(row, item, 'done', [done, dismiss]); };
      dismiss.onclick = function() { applyState(row, item, 'dismissed', [done, dismiss]); };

      row.appendChild(actions);
      return row;
    }

    function render(items, append) {
      if (!append) clearList();
      var rows = items || [];
      for (var i = 0; i < rows.length; i += 1) list.appendChild(renderItem(rows[i]));
      syncEmpty();
      moreBtn.hidden = nextBefore == null;
    }

    function showError(error) {
      var failure = el('div', 'memda-inbox-error', 'Could not load the inbox: ' + ((error && error.message) || 'unknown error'));
      while (list.firstChild) list.removeChild(list.firstChild);
      list.appendChild(failure);
      empty.hidden = true;
      moreBtn.hidden = true;
    }

    function load(before) {
      requestSeq += 1;
      var seq = requestSeq;
      var query = '/inbox?state=' + states.join(',');
      if (before != null) query += '&before=' + encodeURIComponent(before);
      api.get(query, { signal: ctx.signal })
        .then(function(result) {
          if (!ctx.isCurrent() || seq !== requestSeq || unmounted) return;
          nextBefore = result ? result.next_before : null;
          render(result ? result.items : [], before != null);
        })
        .catch(function(error) {
          if (!ctx.isCurrent() || seq !== requestSeq || unmounted) return;
          showError(error);
        });
    }

    function setFilter(next) {
      if (states === next) return;
      states = next;
      nextBefore = null;
      markFilter();
      load();
    }

    openBtn.onclick = function() { setFilter(OPEN_STATES); };
    doneBtn.onclick = function() { setFilter(DONE_STATES); };
    moreBtn.onclick = function() { if (nextBefore != null) load(nextBefore); };

    markFilter();
    load();

    return {
      unmount: function() {
        unmounted = true;
        requestSeq += 1;
      },
    };
  }

  function badge(api) {
    return api.get('/inbox/summary').then(function(summary) {
      var unread = summary && Number(summary.unread);
      return isFinite(unread) && unread > 0 ? unread : 0;
    });
  }

  return {
    id: 'inbox',
    title: 'Inbox',
    mount: mount,
    badge: badge,
  };
});
