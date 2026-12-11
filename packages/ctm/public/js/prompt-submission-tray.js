(function(root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.PromptSubmissionTray = factory();
})(typeof globalThis !== 'undefined' ? globalThis : this, function() {
  'use strict';

  // The
  // per-record submission tray row, extracted from index.html (which sits at its file-size
  // ceiling). Every dependency that can only exist in the page -- the tray element, its
  // composer clearance, the live manager, and the owner-fenced recovery route -- is passed in
  // explicitly, so this module owns no globals and no queue state of its own.
  var QUIET_REVEAL_MS = 5000;
  var SENT_FLASH_MS = 2200;
  var FAILURE_STATUSES = ['needs_attention', 'blocked', 'failed'];
  var ROW_CSS = 'display:flex;align-items:center;gap:8px;padding:9px 10px;border:1px solid var(--border);border-radius:6px;background:var(--bg-secondary, var(--bg-lighter));box-shadow:0 6px 20px rgba(0,0,0,.28);font-size:12px;color:var(--text-primary, var(--text))';

  function normalizeRecoveryAction(value) {
    var clean = typeof value === 'string' ? value.trim().toLowerCase() : '';
    return clean === 'retry' || clean === 'resend' || clean === 'review' ? clean : 'none';
  }

  function rowId(clientMessageId) {
    return 'prompt-submission-' + String(clientMessageId || '');
  }

  function trayButton(doc, label, onClick) {
    var el = doc.createElement('button');
    el.className = 'btn small';
    el.textContent = label;
    el.onclick = onClick;
    return el;
  }

  // A row's callbacks and timers are bound to the manager and the record
  // the row was rendered for. The manager identity is captured once, at render time, and re-checked
  // before every DOM/recovery/dismiss effect -- a later getManager() that answers with a NEW manager
  // (a logout, or a fresh lease) can never authorize an old row's timer or handler. A caller may add
  // its own predicate for a record the manager does not track (a queue-owned review record that
  // survived a reload): the clientMessageId is never authority on its own.
  function createLifetime(dependencies) {
    var tracksOwner = typeof dependencies.getManager === 'function';
    var owner = tracksOwner ? dependencies.getManager() : null;
    function ownerCurrent() {
      if (!tracksOwner) return true;
      return !!owner && dependencies.getManager() === owner;
    }
    return {
      owner: owner,
      ownerCurrent: ownerCurrent,
      current: function current(record) {
        if (!ownerCurrent()) return false;
        if (typeof dependencies.isCurrent !== 'function') return true;
        try { return dependencies.isCurrent(record) === true; }
        catch (_) { return false; }
      },
    };
  }

  // A recovery gesture is one-shot WHILE it runs -- a double click cannot start
  // two replacements -- but a refusal, a throw or a rejected callback must hand the button back. An
  // inert Resend/confirm button is a dead end for the user; the row stays locked only when the
  // gesture really committed (its owner retires the row at that point).
  function runGesture(row, flag, record, lifetime, gesture, onCommit) {
    if (row.dataset[flag] === '1') return;
    row.dataset[flag] = '1';
    function release(committed) {
      if (committed === true) return;
      if (!lifetime.current(record)) return;
      row.dataset[flag] = '';
    }
    var result;
    try { result = gesture(); }
    catch (error) { release(false); throw error; }
    Promise.resolve(result).then(function(committed) {
      release(committed === true);
      // A committed successor has nothing left to say here: the surface that was only raised for
      // the uncertain attempt retires itself. The check is the page identity the row was rendered
      // against -- never the record predicate, which the commit itself is allowed to invalidate.
      if (committed === true && typeof onCommit === 'function') onCommit();
    }, function() { release(false); });
  }

  // An uncertain outcome is never resolved by re-sending on the user's behalf. The Review
  // gesture only opens the preserved prompt (the server's own message is the uncertainty
  // warning); the SEND is a second, explicit click, and it is reported as a confirmed resend.
  function appendReviewPanel(doc, row, record, dependencies, lifetime) {
    var panel = doc.createElement('div');
    panel.dataset.ctmReviewPanel = '1';
    panel.style.cssText = 'flex-basis:100%;display:grid;gap:6px;padding-top:6px;border-top:1px dashed var(--border)';
    var warning = doc.createElement('div');
    warning.dataset.ctmReviewWarning = '1';
    warning.style.cssText = 'color:var(--yellow);font-size:11px';
    warning.textContent = String(record.message || 'CTM could not confirm what happened to this prompt.');
    panel.appendChild(warning);
    var preserved = doc.createElement('pre');
    preserved.dataset.ctmReviewText = '1';
    preserved.style.cssText = 'white-space:pre-wrap;margin:0;max-height:140px;overflow:auto;font:inherit';
    // Exactly the text the user typed, byte for byte -- never re-typed, never re-worded.
    preserved.textContent = String(record.text || '');
    panel.appendChild(preserved);
    var actions = doc.createElement('div');
    actions.dataset.ctmReviewActions = '1';
    actions.style.cssText = 'display:flex;gap:6px';
    actions.appendChild(trayButton(doc, 'Send as new attempt', function() {
      // The explicit confirmation this requires, and a one-shot gesture: a double click must not
      // start two replacements. A refused answer re-arms it -- nothing was sent.
      runGesture(row, 'ctmReviewDispatched', record, lifetime, function() {
        row.dataset.ctmReviewOpen = '';
        return dependencies.onRecovery('resend', record, { confirmUncertain: true });
      }, function committedSuccessor() {
        if (!lifetime.ownerCurrent()) return;
        // Only a row this surface created is retired here; a row the manager still renders belongs
        // to the manager's own dismiss path.
        if (row.dataset.ctmReviewRow === '1') row.remove();
      });
    }));
    // Closing the review never touches the prompt: the queue item keeps its text, images and
    // pending state, and Send Next can open the review again.
    actions.appendChild(trayButton(doc, 'Cancel', function() {
      if (!lifetime.current(record)) return;
      row.dataset.ctmReviewOpen = '';
      row.dataset.ctmReviewDispatched = '';
      row.style.flexWrap = '';
      panel.remove();
      if (row.dataset.ctmReviewRow === '1') row.remove();
    }));
    panel.appendChild(actions);
    row.appendChild(panel);
  }

  function renderStatus(record, dependencies) {
    if (!record || !dependencies || !dependencies.document) return null;
    var doc = dependencies.document;
    var lifetime = createLifetime(dependencies);
    var manager = lifetime.owner;
    if (!lifetime.ownerCurrent()) return null;
    var now = function() { return dependencies.now ? Number(dependencies.now()) : Date.now(); };
    var setTimer = function(callback, delayMs) {
      return dependencies.setTimer ? dependencies.setTimer(callback, delayMs) : setTimeout(callback, delayMs);
    };
    var tray = dependencies.ensureTray();
    dependencies.positionTray(tray);
    var id = rowId(record.clientMessageId);
    var row = doc.getElementById(id);
    if (!row) {
      row = doc.createElement('div');
      row.id = id;
      row.style.cssText = ROW_CSS;
      tray.appendChild(row);
    }
    // Quiet happy path: stacked "Sending prompt..." rows would otherwise sit over the
    // composer while a turn runs, saying nothing. The tray's real job is the FAILURE lane --
    // Retry/Restore when a prompt would otherwise be silently lost -- so pending/queued rows stay
    // hidden unless a prompt is still unacknowledged after 5s, a 'sent' that was never shown
    // dismisses without the "Prompt sent" flash, and a user-hidden quiet row stays hidden until
    // its status escalates to a failure (loss protection always wins over the quieting).
    var quietStatus = record.status === 'pending' || record.status === 'queued';
    if (!quietStatus && row.dataset.hiddenByUser === '1') delete row.dataset.hiddenByUser;
    if (quietStatus) {
      if (!row.dataset.quietRevealAt) {
        row.dataset.quietRevealAt = String(now() + QUIET_REVEAL_MS);
        row.style.display = 'none';
        setTimer(function() {
          if (!lifetime.current(record)) return;
          var live = doc.getElementById(rowId(record.clientMessageId));
          if (live && live.dataset.quietRevealAt && live.dataset.hiddenByUser !== '1') live.style.display = 'flex';
        }, QUIET_REVEAL_MS);
      } else if (row.dataset.hiddenByUser === '1' || now() < Number(row.dataset.quietRevealAt)) {
        row.style.display = 'none';
      } else {
        row.style.display = 'flex';
      }
    } else if (record.status === 'sent' && row.style.display === 'none') {
      row.remove();
      setTimer(function() {
        if (lifetime.current(record) && manager) manager.dismiss(record.clientMessageId);
      }, 0);
      return null;
    } else {
      delete row.dataset.quietRevealAt;
      row.style.display = 'flex';
    }
    row.textContent = '';
    var label = doc.createElement('span');
    label.style.flex = '1';
    // `sent` is the receipt's "reached the terminal" verdict (a durable
    // row / the session's own frame), so it says so. The weaker `pending` state -- which is
    // where the client parks the server's `accepted` verdict (prompt-submission-client.js
    // handleStatus) and the pre-accept transport window -- keeps its "not yet delivered"
    // wording, so a 202-style acceptance can never read as a delivery.
    label.textContent = record.status === 'pending' ? 'Sending prompt...'
      : record.status === 'sent' ? 'Delivered to the terminal' : (record.message || 'Prompt needs attention');
    row.appendChild(label);
    var failure = FAILURE_STATUSES.indexOf(record.status) >= 0;
    var action = failure ? normalizeRecoveryAction(record.recoveryAction) : 'none';
    if (action === 'retry') {
      // Same admitted request: the server said this ID is still executable.
      row.appendChild(trayButton(doc, 'Retry', function() {
        if (lifetime.current(record) && manager) manager.retry(record.clientMessageId);
      }));
    } else if (action === 'resend') {
      // Explicit new attempt only -- nothing here is scheduled or automatic.
      row.appendChild(trayButton(doc, 'Resend', function() {
        runGesture(row, 'ctmResendDispatched', record, lifetime, function() {
          return dependencies.onRecovery('resend', record, { confirmUncertain: false });
        });
      }));
    } else if (action === 'review') {
      row.appendChild(trayButton(doc, 'Review', function() {
        if (!lifetime.current(record)) return;
        row.dataset.ctmReviewOpen = '1';
        renderStatus(record, dependencies);
      }));
    }
    if (action === 'review' && row.dataset.ctmReviewOpen === '1') {
      row.style.flexWrap = 'wrap';
      appendReviewPanel(doc, row, record, dependencies, lifetime);
    } else {
      row.style.flexWrap = '';
    }
    if (record.status !== 'pending' && record.status !== 'queued') {
      row.appendChild(trayButton(doc, 'Dismiss', function() {
        if (lifetime.current(record) && manager) manager.dismiss(record.clientMessageId);
      }));
      if (record.status === 'sent') {
        setTimer(function() {
          if (lifetime.current(record) && manager) manager.dismiss(record.clientMessageId);
        }, SENT_FLASH_MS);
      }
    } else {
      // Quiet rows get a HIDE-ONLY dismiss -- never CTMPromptOutbox.dismiss here, that would drop
      // the durable retry record while the prompt is still in flight. The row (and its tracking)
      // stays; only the pixels go, and a failure escalation clears hiddenByUser above.
      row.appendChild(trayButton(doc, 'Dismiss', function() {
        if (!lifetime.current(record)) return;
        row.dataset.hiddenByUser = '1';
        row.style.display = 'none';
      }));
    }
    return row;
  }

  // The review surface for a QUEUE-owned item. The queue owns the item, and the
  // manager may hold no record for it at all (a preserved item after a reload), so the caller passes
  // a read-only snapshot plus its own lifetime predicate. This renderer never mints, sends or
  // persists anything of its own.
  function renderItemReview(record, dependencies) {
    if (!record || !dependencies || !dependencies.document) return null;
    var doc = dependencies.document;
    var lifetime = createLifetime(dependencies);
    if (!lifetime.current(record)) return null;
    var tray = dependencies.ensureTray();
    dependencies.positionTray(tray);
    var row = doc.getElementById(rowId(record.clientMessageId));
    var ownsRow = false;
    if (!row) {
      row = doc.createElement('div');
      row.id = rowId(record.clientMessageId);
      row.style.cssText = ROW_CSS;
      tray.appendChild(row);
      ownsRow = true;
    }
    // Cancel removes a row this surface created itself; a row the manager already renders stays,
    // with its own Review gesture, and is closed back to its normal state instead.
    row.dataset.ctmReviewRow = ownsRow ? '1' : '';
    row.dataset.ctmReviewOpen = '1';
    row.dataset.ctmReviewDispatched = '';
    row.style.display = 'flex';
    row.style.flexWrap = 'wrap';
    row.textContent = '';
    var label = doc.createElement('span');
    label.style.flex = '1';
    label.textContent = 'Uncertain delivery — review this prompt before sending it again';
    row.appendChild(label);
    appendReviewPanel(doc, row, record, dependencies, lifetime);
    return row;
  }

  return {
    renderStatus: renderStatus,
    renderItemReview: renderItemReview,
    normalizeRecoveryAction: normalizeRecoveryAction,
    QUIET_REVEAL_MS: QUIET_REVEAL_MS,
    SENT_FLASH_MS: SENT_FLASH_MS,
  };
});
