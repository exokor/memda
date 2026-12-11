(function(root, factory) {
  var api = factory(root);
  if (typeof module === 'object' && module.exports) module.exports = api;
  if (root) root.AgentUIPrimitives = api;
})(typeof globalThis !== 'undefined' ? globalThis : this, function(root) {
  'use strict';

  function docFor(options) {
    return options && options.document || (root && root.document);
  }

  function el(doc, tag, className, text) {
    if (!doc) return null;
    var node = doc.createElement(tag);
    if (className) node.className = className;
    if (text != null) node.textContent = String(text);
    return node;
  }

  function button(doc, label, className, action, title) {
    var node = el(doc, 'button', className, label);
    node.type = 'button';
    if (title) node.title = title;
    node.setAttribute('aria-label', title || label);
    if (typeof action === 'function') node.addEventListener('click', action);
    return node;
  }

  function setAsyncButtonState(node, state, label) {
    if (!node) return;
    node.dataset.state = state || 'idle';
    node.disabled = state === 'pending' || state === 'resolved' || state === 'expired';
    if (label) node.textContent = label;
  }

  function chip(doc, label, value, className) {
    var node = el(doc, 'span', 'agent-ui-chip ' + (className || ''));
    node.appendChild(el(doc, 'span', 'agent-ui-chip-label', label));
    node.appendChild(el(doc, 'strong', 'agent-ui-chip-value', value || '—'));
    return node;
  }

  // Adopt an existing mature renderer node without changing its subtree. This
  // lets Memda and CLI Web share the same semantic component roots while the
  // provider-neutral MessageRenderer continues to own message/tool content.
  function semanticRoot(kind, value, options) {
    value = value || {};
    options = options || {};
    var doc = docFor(options);
    var node = options.contentNode || el(doc, options.tagName || 'article', 'agent-ui-' + kind);
    if (!node) return null;
    if (node.classList) node.classList.add('agent-ui-' + kind);
    node.dataset.agentUiPrimitive = kind;
    if (value.id || value.eventId) node.dataset.entityId = value.id || value.eventId;
    if (value.status) node.dataset.status = value.status;
    if (kind === 'turn' && value.role) node.dataset.role = value.role;
    if (kind === 'tool' && (value.name || value.toolName)) node.dataset.toolName = value.name || value.toolName;
    return node;
  }

  function createTurn(turn, options) {
    var node = semanticRoot('turn', turn, options);
    if (node && !(options && options.contentNode)) node.setAttribute('aria-label', (turn && turn.role || 'agent') + ' turn');
    return node;
  }

  function createActivity(activity, options) {
    var node = semanticRoot('activity', activity, options);
    if (node && !(options && options.contentNode)) {
      node.setAttribute('role', activity && activity.status === 'running' ? 'status' : 'region');
      node.setAttribute('aria-label', 'Agent activity');
    }
    return node;
  }

  function createTool(tool, options) {
    options = options || {};
    var node = semanticRoot('tool', tool, { document: docFor(options), tagName: options.tagName });
    if (!node) return null;
    node.setAttribute('aria-label', (tool && (tool.name || tool.toolName) || 'Agent') + ' tool');
    var renderer = options.renderer;
    var rendered = renderer && typeof renderer.renderConversationEvent === 'function' && options.event
      ? renderer.renderConversationEvent(options.event)
      : null;
    if (rendered) node.appendChild(rendered);
    else if (options.fallbackText) node.appendChild(el(docFor(options), 'div', 'agent-ui-tool-fallback', options.fallbackText));
    return node;
  }

  function createHeader(view, options) {
    view = view || {};
    options = options || {};
    var doc = docFor(options);
    var header = el(doc, 'header', 'agent-ui-header ' + (options.className || ''));
    header.dataset.agentUiPrimitive = 'header';
    if (options.contentNode) { header.appendChild(options.contentNode); return header; }
    var identity = el(doc, 'div', 'agent-ui-header-identity');
    identity.appendChild(el(doc, 'strong', 'agent-ui-provider', view.provider || view.agent || 'Coding agent'));
    var status = el(doc, 'span', 'agent-ui-status', view.status || 'Ready');
    status.dataset.role = 'status';
    status.dataset.status = view.statusKey || 'idle';
    identity.appendChild(status);
    if (view.fidelity) {
      var fidelity = el(doc, 'span', 'agent-ui-fidelity', view.fidelity);
      fidelity.dataset.fidelity = view.fidelityKey || String(view.fidelity).toLowerCase();
      fidelity.title = view.fidelityDetail || 'Agent control fidelity';
      identity.appendChild(fidelity);
    }
    header.appendChild(identity);
    var meta = el(doc, 'div', 'agent-ui-header-meta');
    if (view.model) {
      var modelChip = chip(doc, 'Model', view.model, 'model');
      if (typeof options.onModel === 'function') {
        modelChip.classList.add('interactive');
        modelChip.tabIndex = 0;
        modelChip.setAttribute('role', 'button');
        modelChip.setAttribute('aria-label', 'Change model');
        modelChip.title = 'Change model';
        modelChip.addEventListener('click', function() { options.onModel(modelChip); });
        modelChip.addEventListener('keydown', function(event) {
          if (event.key !== 'Enter' && event.key !== ' ') return;
          event.preventDefault();
          options.onModel(modelChip);
        });
      } else {
        modelChip.title = 'Model is controlled by the active coding agent';
      }
      meta.appendChild(modelChip);
    }
    if (view.cwd) meta.appendChild(chip(doc, 'Project', view.cwd, 'cwd'));
    if (view.messages != null) meta.appendChild(chip(doc, 'Messages', String(view.messages), 'messages'));
    if (view.context) meta.appendChild(chip(doc, 'Context', view.context, 'context'));
    if (view.cost) meta.appendChild(chip(doc, 'Cost', view.cost, 'cost'));
    if (view.permissionMode) meta.appendChild(chip(doc, 'Permissions', view.permissionMode, 'permissions'));
    header.appendChild(meta);
    var actions = el(doc, 'div', 'agent-ui-header-actions');
    var actionDefs = [
      ['Previous prompt', 'Previous prompt', options.onPrevious], ['Next prompt', 'Next prompt', options.onNext],
      ['Branch', 'Branch from current message', options.onBranch], ['Export', 'Export session', options.onExport],
    ];
    actionDefs.forEach(function(def) { if (typeof def[2] === 'function') actions.appendChild(button(doc, def[0], 'agent-ui-action', def[2], def[1])); });
    if (actions.childNodes.length) header.appendChild(actions);
    return header;
  }

  function createWorkState(work, options) {
    work = work || {};
    options = options || {};
    var doc = docFor(options);
    var region = el(doc, 'section', 'agent-ui-work ' + (options.className || ''));
    region.dataset.agentUiPrimitive = 'work';
    region.dataset.status = work.status || 'idle';
    region.setAttribute('aria-live', 'polite');
    if (options.contentNode) { region.appendChild(options.contentNode); return region; }
    var tasks = Array.isArray(work.items) ? work.items : (Array.isArray(work.tasks) ? work.tasks : []);
    var total = Math.max(tasks.length, Number(work.itemCount || 0) || 0);
    var completed = tasks.filter(function(task) { return /^(completed|complete|done|success|succeeded)$/.test(String(task.status || '')); }).length;
    var current = work.current || work.currentTask || work.summary || '';
    if (!current) {
      var active = tasks.find(function(task) { return /^(in_progress|running|blocked|pending)$/.test(String(task.status || '')); });
      current = active && (active.summary || active.label || active.name) || '';
    }
    region.hidden = tasks.length === 0;
    var summary = el(doc, 'div', 'agent-ui-work-summary');
    summary.appendChild(el(doc, 'span', 'agent-ui-work-mark', work.status === 'running' ? '◆' : '◇'));
    summary.appendChild(el(doc, 'span', 'agent-ui-work-progress', completed + ' of ' + total));
    summary.appendChild(el(doc, 'strong', 'agent-ui-work-title', current || 'Plan updated'));
    if (work.elapsed) summary.appendChild(el(doc, 'span', 'agent-ui-work-elapsed', work.elapsed));
    region.appendChild(summary);
    if (tasks.length) {
      var details = el(doc, 'details', 'agent-ui-work-details');
      details.appendChild(el(doc, 'summary', '', 'Show plan'));
      details.ontoggle = function() {
        var label = details.querySelector('summary');
        if (label) label.textContent = details.open ? 'Hide plan' : 'Show plan';
      };
      var list = el(doc, 'ul', 'agent-ui-work-list');
      tasks.forEach(function(task) {
        var item = el(doc, 'li', 'agent-ui-work-task', task.summary || task.label || task.name || 'Task');
        item.dataset.status = task.status || 'unknown';
        list.appendChild(item);
      });
      details.appendChild(list);
      region.appendChild(details);
    }
    if (typeof options.onCancel === 'function' && /running|waiting|approval/.test(work.status || '')) {
      region.appendChild(button(doc, 'Stop', 'agent-ui-button danger agent-ui-work-stop', options.onCancel, 'Stop agent work'));
    }
    return region;
  }

  function updateWorkState(region, work, options) {
    if (!region) return null;
    work = work || {};
    options = options || {};
    var doc = region.ownerDocument || docFor(options);
    var status = work.status || 'idle';
    region.dataset.status = status;
    var mark = region.querySelector('.agent-ui-work-mark');
    var title = region.querySelector('.agent-ui-work-title');
    if (mark) mark.textContent = status === 'running' ? '◆' : '◇';
    var summary = region.querySelector('.agent-ui-work-summary');
    var tasks = Array.isArray(work.items) ? work.items : (Array.isArray(work.tasks) ? work.tasks : []);
    var total = Math.max(tasks.length, Number(work.itemCount || 0) || 0);
    var completed = tasks.filter(function(task) { return /^(completed|complete|done|success|succeeded)$/.test(String(task.status || '')); }).length;
    var current = work.current || work.currentTask || work.summary || '';
    if (!current) {
      var active = tasks.find(function(task) { return /^(in_progress|running|blocked|pending)$/.test(String(task.status || '')); });
      current = active && (active.summary || active.label || active.name) || '';
    }
    var progress = region.querySelector('.agent-ui-work-progress');
    if (!progress && summary) {
      progress = el(doc, 'span', 'agent-ui-work-progress');
      summary.insertBefore(progress, title || null);
    }
    if (progress) progress.textContent = completed + ' of ' + total;
    if (title) title.textContent = current || 'Plan updated';
    region.hidden = tasks.length === 0;
    var elapsed = region.querySelector('.agent-ui-work-elapsed');
    if (work.elapsed) {
      if (!elapsed && summary) { elapsed = el(doc, 'span', 'agent-ui-work-elapsed'); summary.appendChild(elapsed); }
      if (elapsed) elapsed.textContent = work.elapsed;
    } else if (elapsed) elapsed.remove();

    var details = region.querySelector('.agent-ui-work-details');
    if (tasks.length && !details) {
      details = el(doc, 'details', 'agent-ui-work-details');
      details.appendChild(el(doc, 'summary'));
      details.appendChild(el(doc, 'ul', 'agent-ui-work-list'));
      var stopBefore = region.querySelector('.agent-ui-work-stop');
      region.insertBefore(details, stopBefore || null);
    }
    if (details) {
      details.hidden = tasks.length === 0;
      var detailsSummary = details.querySelector('summary');
      if (detailsSummary) detailsSummary.textContent = details.open ? 'Hide plan' : 'Show plan';
      details.ontoggle = function() {
        var label = details.querySelector('summary');
        if (label) label.textContent = details.open ? 'Hide plan' : 'Show plan';
      };
      var list = details.querySelector('.agent-ui-work-list');
      var existing = Object.create(null);
      Array.prototype.forEach.call(list ? list.children : [], function(item) { existing[item.dataset.taskId || ''] = item; });
      tasks.forEach(function(task, index) {
        var taskId = String(task.id || task.taskId || 'task-' + index);
        var item = existing[taskId];
        if (!item && list) { item = el(doc, 'li', 'agent-ui-work-task'); list.appendChild(item); }
        if (!item) return;
        item.dataset.taskId = taskId;
        item.dataset.status = task.status || 'unknown';
        item.textContent = task.summary || task.label || task.name || 'Task';
        delete existing[taskId];
      });
      Object.keys(existing).forEach(function(key) { if (existing[key]) existing[key].remove(); });
    }

    var stop = region.querySelector('.agent-ui-work-stop');
    var canCancel = typeof options.onCancel === 'function' && /running|waiting|approval/.test(status);
    if (!stop && canCancel) {
      stop = button(doc, 'Stop', 'agent-ui-button danger agent-ui-work-stop', options.onCancel, 'Stop agent work');
      region.appendChild(stop);
    }
    if (stop) stop.hidden = !canCancel;
    return region;
  }

  function createApprovalCard(approval, options) {
    approval = approval || {};
    options = options || {};
    var doc = docFor(options);
    var card = el(doc, 'section', 'agent-ui-approval ' + (options.className || ''));
    card.dataset.agentUiPrimitive = 'approval';
    card.dataset.approvalId = approval.id || approval.approvalId || '';
    card.dataset.status = approval.status || 'pending';
    card.setAttribute('aria-label', 'Approval request');
    card.appendChild(el(doc, 'strong', 'agent-ui-approval-title', approval.title || 'Approval needed'));
    card.appendChild(el(doc, 'div', 'agent-ui-approval-detail', approval.detail || approval.command || approval.label || 'Permission request'));
    var facts = el(doc, 'div', 'agent-ui-approval-facts');
    if (approval.risk) facts.appendChild(chip(doc, 'Risk', approval.risk, 'risk'));
    if (approval.scope) facts.appendChild(chip(doc, 'Scope', approval.scope, 'scope'));
    if (approval.reason) facts.appendChild(el(doc, 'span', 'agent-ui-approval-reason', approval.reason));
    if (facts.childNodes.length) card.appendChild(facts);
    var actions = el(doc, 'div', 'agent-ui-approval-actions');
    // A handler that answers {pending:true} means the authoritative outcome
    // arrives later, out of band (a server push/ack). Historically that left
    // dataset.status='resolving' forever with no re-enable path — a card that
    // reached 'resolving' and never got an ack was dead permanently. Arm a
    // bounded timer the moment we enter that wait; if nothing external calls
    // card.noteAckReceived() (or the card resolves/expires some other way)
    // before it fires, restore 'pending', re-enable the buttons, and show a
    // truthful inline error instead of leaving the card silently stuck.
    var ackTimeoutMs = Number(options.ackTimeoutMs) > 0 ? Number(options.ackTimeoutMs) : 10000;
    var ackTimer = null;
    var errorEl = null;
    function clearAckTimer() {
      if (ackTimer) { clearTimeout(ackTimer); ackTimer = null; }
    }
    function showInlineError(message) {
      if (!errorEl) {
        errorEl = el(doc, 'div', 'perm-error');
        card.appendChild(errorEl);
      }
      errorEl.textContent = message || 'No response from the server — try again.';
      errorEl.hidden = false;
    }
    function clearInlineError() {
      if (errorEl) errorEl.hidden = true;
      delete card.dataset.error;
    }
    function resetToPending(message) {
      clearAckTimer();
      card.dataset.status = 'pending';
      card.dataset.error = message || 'No response from the server — try again.';
      Array.prototype.forEach.call(actions.querySelectorAll('button'), function(item) { setAsyncButtonState(item, 'idle'); });
      showInlineError(card.dataset.error);
    }
    function armAckTimeout() {
      clearAckTimer();
      ackTimer = setTimeout(function() {
        ackTimer = null;
        if (card.dataset.status !== 'resolving') return;
        resetToPending('No response from the server — try again.');
      }, ackTimeoutMs);
    }
    function act(decision, node) {
      if (card.dataset.status !== 'pending') return;
      card.dataset.status = 'resolving';
      clearInlineError();
      Array.prototype.forEach.call(actions.querySelectorAll('button'), function(item) { setAsyncButtonState(item, 'pending'); });
      Promise.resolve(typeof options.onResolve === 'function' ? options.onResolve(decision, approval) : { ok: false })
        .then(function(result) {
          if (result && result.ok === false) throw new Error(result.error || 'Approval failed');
          if (result && result.keepOpen) {
            clearAckTimer();
            card.dataset.status = 'pending';
            Array.prototype.forEach.call(actions.querySelectorAll('button'), function(item) { setAsyncButtonState(item, 'idle'); });
            return;
          }
          if (result && result.pending) { armAckTimeout(); return; }
          clearAckTimer();
          card.dataset.status = 'resolved';
          card.dataset.decision = decision;
          setAsyncButtonState(node, 'resolved', decision === 'deny' ? 'Denied' : 'Allowed');
        }).catch(function(error) {
          resetToPending(error && error.message || 'Approval failed');
        });
    }
    var actionDefs = Array.isArray(approval.actions) && approval.actions.length
      ? approval.actions.map(function(action) {
        return [action.label || action.action || action.decision, action.action || action.decision, action.kind || 'secondary'];
      })
      : [['Allow once', 'allow_once', 'primary'], ['Always allow', 'allow_always', 'secondary'], ['Deny', 'deny', 'danger']];
    actionDefs.forEach(function(def) {
      if (def[1] === 'allow_always' && approval.allowAlways === false) return;
      var node = button(doc, def[0], 'agent-ui-button ' + def[2], null, def[0]);
      node.dataset.decision = def[1];
      node.addEventListener('click', function() { act(def[1], node); });
      actions.appendChild(node);
    });
    card.appendChild(actions);
    card.expire = function() {
      clearAckTimer();
      card.dataset.status = 'expired';
      Array.prototype.forEach.call(actions.querySelectorAll('button'), function(item) { setAsyncButtonState(item, 'expired'); });
    };
    // The hook: the caller's ONE matcher (invalidatePermissionSurfaces) calls
    // this before applying a terminal outcome it learned about out of band
    // (an ack, an expiry push) so the re-arm timer above never fires a false
    // "no response" recovery after the true outcome already landed.
    card.noteAckReceived = function() {
      clearAckTimer();
      clearInlineError();
    };
    return card;
  }

  function createQueue(queue, options) {
    queue = queue || {};
    options = options || {};
    var doc = docFor(options);
    var region = el(doc, 'section', 'agent-ui-queue ' + (options.className || ''));
    region.dataset.agentUiPrimitive = 'queue';
    region.dataset.mode = queue.mode || 'auto';
    region.setAttribute('aria-label', 'Queued prompts');
    var items = (Array.isArray(queue.items) ? queue.items : []).filter(function(item) { return !/sent|skipped/.test(item.status || ''); });
    region.appendChild(el(doc, 'strong', 'agent-ui-queue-title', items.length + (items.length === 1 ? ' prompt queued' : ' prompts queued')));
    if (queue.waitingMessage) {
      var status = el(doc, 'span', 'agent-ui-queue-status', queue.waitingMessage);
      status.setAttribute('role', 'status');
      status.setAttribute('aria-live', 'polite');
      region.appendChild(status);
    }
    var list = el(doc, 'ol', 'agent-ui-queue-list');
    items.forEach(function(item, index) {
      var row = el(doc, 'li', 'agent-ui-queue-item');
      row.dataset.itemId = item.id || '';
      row.appendChild(el(doc, 'span', 'agent-ui-queue-text', item.text || item.title || 'Queued prompt'));
      row.appendChild(el(doc, 'span', 'agent-ui-queue-send-mode',
        item.metadata && item.metadata.sendMode === 'steer' ? 'Steer' : 'Queue'));
      var rowActions = el(doc, 'span', 'agent-ui-queue-item-actions');
      function action(name, payload) {
        var pending = false;
        return function(event) {
          if (pending || !options.onAction) return;
          pending = true;
          var trigger = event && event.currentTarget;
          setAsyncButtonState(trigger, 'pending');
          Promise.resolve(options.onAction(name, payload)).catch(function() {})
            .finally(function() {
              pending = false;
              setAsyncButtonState(trigger, 'idle');
            });
        };
      }
      if (index > 0) rowActions.appendChild(button(doc, '↑', 'agent-ui-icon-button', action('reorder', { itemId: item.id, direction: -1 }), 'Move prompt up'));
      if (index < items.length - 1) rowActions.appendChild(button(doc, '↓', 'agent-ui-icon-button', action('reorder', { itemId: item.id, direction: 1 }), 'Move prompt down'));
      if (options.allowInterject) rowActions.appendChild(button(doc, 'Interject now', 'agent-ui-button secondary', action('interject', { item: item }), 'Interject with this prompt now'));
      rowActions.appendChild(button(doc, 'Edit', 'agent-ui-button subtle', action('edit', { item: item }), 'Edit queued prompt'));
      rowActions.appendChild(button(doc, 'Remove', 'agent-ui-button danger', action('remove', { itemId: item.id }), 'Remove queued prompt'));
      row.appendChild(rowActions);
      list.appendChild(row);
    });
    region.appendChild(list);
    var actions = el(doc, 'div', 'agent-ui-queue-actions');
    if ((queue.mode || 'auto') === 'manual') actions.appendChild(button(doc, 'Send next', 'agent-ui-button primary', function() { if (options.onAction) options.onAction('next'); }));
    actions.appendChild(button(doc, queue.mode === 'manual' ? 'Auto' : 'Manual', 'agent-ui-button secondary', function() {
      if (options.onAction) options.onAction('mode', { mode: queue.mode === 'manual' ? 'auto' : 'manual' });
    }));
    actions.appendChild(button(doc, 'Cancel all', 'agent-ui-button danger', function() { if (options.onAction) options.onAction('cancel-all'); }));
    region.appendChild(actions);
    return region;
  }

  // Pasting an image into a composer (its textarea focused) attaches it through the SAME `onFiles`
  // path the Attach button uses, so every composer built on this primitive gets image paste for free.
  // A text paste carries no image file, returns [], and is left to the browser default (the event is
  // never preventDefault-ed). Only image files are returned; the item arm mirrors the terminal's own
  // DataTransfer read (items first, then files as the fallback for browsers without getAsFile()).
  function composerPasteImageFiles(event) {
    var clipboard = event && event.clipboardData;
    if (!clipboard) return [];
    var files = [];
    var items = clipboard.items ? Array.prototype.slice.call(clipboard.items) : [];
    for (var index = 0; index < items.length; index += 1) {
      var item = items[index];
      var kind = String(item.kind || '').toLowerCase();
      var type = String(item.type || '').toLowerCase();
      if (kind !== 'file' || (type && type.indexOf('image/') !== 0)) continue;
      if (typeof item.getAsFile === 'function') { var file = item.getAsFile(); if (file) files.push(file); }
    }
    if (!files.length && clipboard.files) {
      var fallback = Array.prototype.slice.call(clipboard.files);
      for (var fallbackIndex = 0; fallbackIndex < fallback.length; fallbackIndex += 1) {
        if (/^image\//i.test(String(fallback[fallbackIndex].type || ''))) files.push(fallback[fallbackIndex]);
      }
    }
    return files;
  }

  // A drag carrying files advertises the literal 'Files' entry (HTML dnd spec). Only then does the
  // composer cancel dragover (required for drop to fire) and light its drop target — a text drag is left
  // completely alone. `types` is a DOMStringList in the browser and a plain array in tests.
  function composerDragHasFiles(event) {
    var dataTransfer = event && event.dataTransfer;
    if (!dataTransfer || !dataTransfer.types) return false;
    var types = dataTransfer.types;
    return typeof types.includes === 'function' ? types.includes('Files') : Array.prototype.indexOf.call(types, 'Files') >= 0;
  }

  // The dropped image files, read the SAME way composerPasteImageFiles reads a clipboard — items
  // first (getAsFile), then `files` as the fallback — so a drop rides the composer's onFiles path.
  function composerDragImageFiles(event) {
    var dataTransfer = event && event.dataTransfer;
    if (!dataTransfer) return [];
    var files = [];
    var items = dataTransfer.items ? Array.prototype.slice.call(dataTransfer.items) : [];
    for (var index = 0; index < items.length; index += 1) {
      var item = items[index];
      if (String(item.kind || '') !== 'file') continue;
      if (typeof item.getAsFile === 'function') {
        var file = item.getAsFile();
        if (file && /^image\//i.test(String(file.type || ''))) files.push(file);
      }
    }
    if (!files.length && dataTransfer.files) {
      var fallback = Array.prototype.slice.call(dataTransfer.files);
      for (var fallbackIndex = 0; fallbackIndex < fallback.length; fallbackIndex += 1) {
        if (/^image\//i.test(String(fallback[fallbackIndex].type || ''))) files.push(fallback[fallbackIndex]);
      }
    }
    return files;
  }

  function createComposer(options) {
    options = options || {};
    var doc = docFor(options);
    var rootNode = el(doc, 'footer', 'agent-ui-composer ' + (options.className || ''));
    rootNode.dataset.agentUiPrimitive = 'composer';
    if (options.contentNode) { rootNode.appendChild(options.contentNode); return rootNode; }
    // The attachment shelf, ABOVE the textarea (or above the outcome/notice rows a caller
    // inserts later). The primitive only owns the element and its hidden-when-empty default; the caller
    // renders chips into it and keeps `shelf.hidden` in step.
    var shelf = el(doc, 'div', 'agent-ui-composer-shelf');
    shelf.setAttribute('role', 'list');
    shelf.hidden = true;
    rootNode.appendChild(shelf);
    var input = el(doc, 'textarea', 'agent-ui-composer-input');
    input.rows = options.rows || 2;
    input.placeholder = options.placeholder || 'Message the coding agent…';
    input.setAttribute('aria-label', options.label || 'Message coding agent');
    if (options.draft) input.value = options.draft;
    rootNode.appendChild(input);
    var file = el(doc, 'input', 'agent-ui-composer-file');
    file.type = 'file'; file.multiple = true; file.hidden = true; file.accept = options.accept || '*/*';
    rootNode.appendChild(file);
    var running = options.running === true;
    var allowSteer = options.allowSteer === true;
    var runningMode = options.runningMode === 'steer' && allowSteer ? 'steer' : 'queue';
    var actions = el(doc, 'div', 'agent-ui-composer-actions');
    var attachButton = button(doc, 'Attach', 'agent-ui-button subtle agent-ui-composer-attach', function() { file.click(); }, 'Attach files');
    actions.appendChild(attachButton);
    var stop = button(doc, 'Stop', 'agent-ui-button danger', function() { if (options.onStop) options.onStop(); }, 'Stop agent');
    actions.appendChild(stop);
    var modeSelect = el(doc, 'select', 'agent-ui-composer-mode');
    modeSelect.setAttribute('aria-label', 'Running send mode');
    [['queue', 'Queue'], ['steer', 'Steer']].forEach(function(entry) {
      var option = el(doc, 'option', '', entry[1]);
      option.value = entry[0];
      modeSelect.appendChild(option);
    });
    modeSelect.value = runningMode;
    modeSelect.addEventListener('change', function() {
      runningMode = modeSelect.value === 'steer' && allowSteer ? 'steer' : 'queue';
      modeSelect.value = runningMode;
      updateAction();
      if (typeof options.onRunningModeChange === 'function') options.onRunningModeChange(runningMode);
    });
    actions.appendChild(modeSelect);
    var primary = button(doc, 'Send', 'agent-ui-button primary', function() {
      if (options.onSubmit) options.onSubmit(running ? runningMode : 'send', input.value);
    }, 'Send prompt');
    primary.dataset.agentPrimarySend = 'true';
    actions.appendChild(primary);
    rootNode.appendChild(actions);
    // The caret of the last focused interaction, remembered on the way out: a picker/Attach click blurs
    // the textarea before the file `change` fires, so the insertion point must be captured beforehand.
    // With nothing remembered the insertion point is the end of the text.
    var savedSelection = null;
    function readSelection() {
      var length = String(input.value == null ? '' : input.value).length;
      var start = Number(input.selectionStart);
      var end = Number(input.selectionEnd);
      if (!isFinite(start) || start < 0) start = length;
      if (!isFinite(end) || end < 0) end = start;
      return { selectionStart: start, selectionEnd: end };
    }
    function rememberSelection() { savedSelection = readSelection(); }
    function attachSelection() {
      if (savedSelection) return savedSelection;
      var length = String(input.value == null ? '' : input.value).length;
      return { selectionStart: length, selectionEnd: length };
    }
    ['blur', 'select', 'keyup', 'click'].forEach(function(type) { input.addEventListener(type, rememberSelection); });
    input.addEventListener('input', function(event) {
      // A caller hook sees the edit first (its inputType drives rebinding); the draft write follows.
      if (typeof options.onInput === 'function') options.onInput(event, input);
      if (options.onDraft) options.onDraft(input.value);
    });
    input.addEventListener('keydown', function(event) {
      // A caller hook sees the key first; if it consumes the event (its own atomic delete) the
      // built-in handling below is skipped entirely.
      if (typeof options.onKeyDown === 'function') {
        options.onKeyDown(event, input);
        if (event.defaultPrevented) return;
      }
      // The ONE IME guard — isComposing OR keyCode 229 (Safari fires the confirming
      // keydown after compositionend, WebKit 165004).
      if (event.key === 'Enter' && !event.shiftKey && !CtmClientPlatform.isImeComposing(event)) { event.preventDefault(); if (options.onSubmit) options.onSubmit(running ? runningMode : 'send', input.value); }
      else if (event.key === 'Escape' && options.onStop) { event.preventDefault(); options.onStop(); }
      else if (event.key === 'ArrowUp' && (event.metaKey || event.ctrlKey) && options.onHistory) options.onHistory(-1, input);
      else if (event.key === 'ArrowDown' && (event.metaKey || event.ctrlKey) && options.onHistory) options.onHistory(1, input);
      else if (event.key === '/' && options.onSlash) options.onSlash(input);
    });
    file.addEventListener('change', function() {
      if (options.onFiles) options.onFiles(Array.prototype.slice.call(file.files || []), attachSelection());
      file.value = '';
    });
    if (typeof options.onFiles === 'function') {
      input.addEventListener('paste', function(event) {
        var files = composerPasteImageFiles(event);
        if (!files.length) return; // a text paste carries no image file — the browser default applies
        event.preventDefault();
        options.onFiles(files, readSelection());
      });
    }
    // Drop support on the root. A file drag cancels dragover and lights `is-drop-target`; the
    // drop routes the image files to onDropFiles (falling back to onFiles). A non-file drag is untouched
    // (never preventDefault-ed, never lit). Only wired when the composer has somewhere to send files.
    var dropFiles = typeof options.onDropFiles === 'function' ? options.onDropFiles
      : (typeof options.onFiles === 'function' ? options.onFiles : null);
    if (dropFiles) {
      rootNode.addEventListener('dragover', function(event) {
        if (!composerDragHasFiles(event)) return;
        event.preventDefault();
        rootNode.classList.add('is-drop-target');
      });
      rootNode.addEventListener('dragleave', function() { rootNode.classList.remove('is-drop-target'); });
      rootNode.addEventListener('drop', function(event) {
        rootNode.classList.remove('is-drop-target');
        var files = composerDragImageFiles(event);
        if (!files.length) return; // a non-file drop is left to the browser
        event.preventDefault();
        dropFiles(files, readSelection());
      });
    }
    rootNode.shelf = shelf;
    rootNode.input = input;
    rootNode.fileInput = file;
    rootNode.attachButton = attachButton;
    rootNode.primaryButton = primary;
    rootNode.modeSelect = modeSelect;
    rootNode.setRunningState = function(nextRunning, nextMode, nextAllowSteer) {
      running = nextRunning === true;
      allowSteer = nextAllowSteer === true;
      runningMode = nextMode === 'steer' && allowSteer ? 'steer' : 'queue';
      modeSelect.value = runningMode;
      updateAction();
    };
    function updateAction() {
      var label = running ? (runningMode === 'steer' ? 'Steer' : 'Queue') : 'Send';
      primary.textContent = label;
      primary.setAttribute('aria-label', running ? label + ' prompt' : 'Send prompt');
      primary.dataset.sendMode = running ? runningMode : 'send';
      modeSelect.hidden = !running || !allowSteer;
      stop.hidden = !running;
    }
    updateAction();
    return rootNode;
  }

  function createFinalAnswer(answer, options) {
    options = options || {};
    var doc = docFor(options);
    if (options.contentNode && options.adoptContentNode) {
      var adopted = options.contentNode;
      if (adopted.classList) adopted.classList.add('agent-ui-final-answer');
      adopted.dataset.agentUiPrimitive = 'final-answer';
      return adopted;
    }
    var card = el(doc, 'section', 'agent-ui-final-answer ' + (options.className || ''));
    card.dataset.agentUiPrimitive = 'final-answer';
    var header = el(doc, 'header', 'agent-ui-final-answer-header');
    header.appendChild(el(doc, 'strong', '', options.title || 'Final answer'));
    header.appendChild(button(doc, 'Copy', 'agent-ui-button subtle', function() {
      var text = String(answer || '');
      if (options.onCopy) options.onCopy(text);
      // One clipboard writer, never throws, async API then execCommand fallback.
      else if (typeof CtmClientPlatform !== 'undefined' && CtmClientPlatform) CtmClientPlatform.copyText(text);
    }, 'Copy final answer as markdown'));
    card.appendChild(header);
    if (options.contentNode) card.appendChild(options.contentNode);
    else card.appendChild(el(doc, 'div', 'agent-ui-final-answer-body', answer || ''));
    return card;
  }

  function createArtifact(artifact, options) {
    artifact = artifact || {};
    options = options || {};
    var doc = docFor(options);
    var card = el(doc, 'article', 'agent-ui-artifact ' + (options.className || ''));
    card.dataset.agentUiPrimitive = 'artifact';
    card.dataset.kind = artifact.kind || 'file';
    card._agentArtifact = artifact;
    card.appendChild(el(doc, 'strong', 'agent-ui-artifact-title', artifact.title || artifact.path || artifact.kind || 'Artifact'));
    if (artifact.summary) card.appendChild(el(doc, 'div', 'agent-ui-artifact-summary', artifact.summary));
    if (typeof options.onOpen === 'function') card.appendChild(button(doc, 'Open', 'agent-ui-button secondary', function() { options.onOpen(card._agentArtifact); }));
    return card;
  }

  function updateArtifact(card, artifact) {
    if (!card) return null;
    artifact = artifact || {};
    card._agentArtifact = artifact;
    card.dataset.kind = artifact.kind || 'file';
    var title = card.querySelector('.agent-ui-artifact-title');
    if (title) title.textContent = artifact.title || artifact.path || artifact.kind || 'Artifact';
    var summary = card.querySelector('.agent-ui-artifact-summary');
    if (artifact.summary) {
      if (!summary) {
        summary = el(card.ownerDocument || docFor({}), 'div', 'agent-ui-artifact-summary');
        var open = card.querySelector('button');
        card.insertBefore(summary, open || null);
      }
      summary.textContent = artifact.summary;
    } else if (summary) summary.remove();
    return card;
  }

  return {
    componentVersion: 1,
    createHeader: createHeader,
    createTurn: createTurn,
    createActivity: createActivity,
    createTool: createTool,
    createWorkState: createWorkState,
    updateWorkState: updateWorkState,
    createApprovalCard: createApprovalCard,
    createQueue: createQueue,
    createComposer: createComposer,
    createFinalAnswer: createFinalAnswer,
    createArtifact: createArtifact,
    updateArtifact: updateArtifact,
    setAsyncButtonState: setAsyncButtonState,
  };
});
