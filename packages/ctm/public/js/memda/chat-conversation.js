'use strict';
// Memda Chat conversation.
//
// The conversation pane of a chat thread: history load + render, search, turn
// selection/export, the composer and its SSE streaming, the thinking panel and
// its permission cards, attachments, the unsynced-message safety net and the
// workflow cards. It was memda.js's `renderChatUI` + `MD.renderChatConversation`
// (~1200 lines of a 3.5k-line desktop-only IIFE); moving it here is what lets
// the phone mount the same conversation renderer.
//
// Contract: `window.MemdaChatConversation.mount(pane, ctx, threadId)` renders
// the conversation into `pane` and returns `{ unmount() }`. Every network call
// goes through `ctx.api` (`public/js/memda/transport.js`) — no `fetch(` here, the
// view-boundary lint forbids it — and every DOM write after an await is gated on
// `ctx.isCurrent()`, so a stale history load can never paint into a pane whose
// owner has moved on.
//
// Panel-wide pieces that are NOT conversation-owned stay in memda.js (the
// service-health/alerts layer, which also renders the standup page's container;
// the provider status poller the panel bootstrap starts/stops; the location
// subsystem, which `memda-session.js` calls on the terminal prompt path). They
// are reached through `window.MD` hooks (`renderServiceAlerts`,
// `renderProviderIssueBlock`, `rememberProviderIssue`, `rememberActiveModel`,
// `activeModel`) with inert fallbacks, so this module still mounts — and still
// unit-tests — without memda.js loaded.
//
// UMD wrapper mirrors public/js/memda/shell.js: browser global
// (`window.MemdaChatConversation`) and Node `require` for unit tests.
(function(root, factory) {
  var api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  if (root) root.MemdaChatConversation = api;
})(typeof window !== 'undefined' ? window : globalThis, function() {
  'use strict';

  var MemdaCore = (typeof window !== 'undefined' && window.MemdaCore) || {};
  var MODEL_LABELS = MemdaCore.MODEL_LABELS || {};
  // The fallback must still escape: an identity fallback would render raw HTML
  // if memda-core.js ever failed to load before this module.
  var esc = MemdaCore.esc || function(s) {
    return s == null ? '' : String(s).replace(/[&<>"']/g, function(c) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
    });
  };
  var escImgSrc = MemdaCore.escImgSrc || function() { return ''; };
  var renderMarkdown = MemdaCore.renderMarkdown || function(s) { return esc(s); };

  // ── Panel-wide hooks (memda.js) ────────────────────────────────────────────
  // `window.MD` is the shared Memda global: memda.js adopts the object this
  // module installs its handlers on (`const MD = window.MD || {}`), so the
  // `data-md-call="..."` markup below resolves against it on every surface
  // (see the binding note beside `weCall`).
  function we() {
    return (typeof window !== 'undefined' && window.MD) || null;
  }

  function hook(name) {
    var w = we();
    return w && typeof w[name] === 'function' ? w[name] : null;
  }

  function handlerScope() {
    if (typeof window === 'undefined') return {};
    if (!window.MD) window.MD = {};
    return window.MD;
  }

  // ── Conversation state ─────────────────────────────────────────────────────
  // Module-level (not per-mount), exactly as it was in memda.js: one
  // conversation is mounted at a time, and the state has to survive a
  // navigate-away/navigate-back (the thread's history is not reloaded then).
  var chatHistory = [];
  var chatHistoryLoaded = false;
  // The thread `chatHistory` was loaded for. Selecting another thread invalidates
  // it, so a stale load can never paint one thread's turns into another's pane.
  var chatHistoryThread = null;
  var chatHistoryLoading = false;
  var userMessageHistory = []; // stores user's own messages for up/down cycling
  var historyIndex = -1;       // -1 = not browsing, 0 = most recent, etc.
  var draftMessage = '';       // saves in-progress text when user starts cycling
  var activeChatController = null; // AbortController for the in-flight request
  var lastEscTime = 0;         // for double-ESC detection
  var chatAttachments = [];    // pending image/file attachments [{type, name, data}]
  var chatSearchQuery = '';    // current search query
  var chatSearchResults = [];  // search results from API
  var chatSearchDone = false;  // true when search has completed
  var _chatSearchTimer = null; // debounce timer
  var chatSelectMode = false;  // selection mode for export
  var chatSelected = new Set(); // indices of selected turn groups
  // Thinking state — persists across tab switches
  var chatThinkingState = {
    isProcessing: false,
    logs: [],        // [{icon, text, timestamp}]
    startTime: null,
    model: null,     // {provider, model, routeLabel, fallback, reason}
  };
  var chatPendingPermissions = new Map();
  var _thinkingTimer = null;
  var _chatDictation = null;

  // The mounted pane + its ctx. `null` before the first mount and after
  // unmount(), which is what makes a late async continuation a no-op.
  var _mount = null;

  function currentThreadId() {
    return _mount && _mount.threadId ? String(_mount.threadId) : 'default';
  }

  function currentApi() {
    return (_mount && _mount.ctx && _mount.ctx.api) || null;
  }

  // The surface's Location control, created by the shell from this
  // surface's own transport and passed in as a mount option (`ctx.location`).
  // Null on a host that did not load location.js — the control is then simply
  // absent, exactly as it was on the phone before this moved.
  function currentLocation() {
    return (_mount && _mount.ctx && _mount.ctx.location) || null;
  }

  function currentSignal() {
    return _mount && _mount.ctx ? _mount.ctx.signal : undefined;
  }

  // The generation guard: false once the shell has navigated away, the owner
  // switched threads, or unmount() ran.
  function isCurrent() {
    if (!_mount || !_mount.pane) return false;
    var ctx = _mount.ctx;
    if (ctx && typeof ctx.isCurrent === 'function') return !!ctx.isCurrent();
    return true;
  }

  function renderMemdaLoadError(container, title, error, retry) {
    if (!container) return;
    container.textContent = '';
    var wrap = document.createElement('div');
    wrap.className = 'memda-empty ctm-load-error';
    var heading = document.createElement('div');
    heading.textContent = title;
    wrap.appendChild(heading);
    var detail = document.createElement('div');
    detail.style.cssText = 'margin-top:4px;font-size:11px;opacity:0.75;';
    detail.textContent = [error && error.code, error && error.message].filter(Boolean).join(': ');
    wrap.appendChild(detail);
    var button = document.createElement('button');
    button.type = 'button';
    button.className = 'memda-btn primary';
    button.style.marginTop = '8px';
    button.textContent = 'Retry';
    button.onclick = retry;
    wrap.appendChild(button);
    container.appendChild(wrap);
  }

  function showToast(message, color, ms) {
    if (typeof window !== 'undefined' && typeof window.showToast === 'function') {
      return window.showToast(message, color, ms);
    }
    return undefined;
  }

  // ── Chat message parts ──────────────────────────────────

  function _chatPartLabel(part) {
    var type = String(part && (part.part_type || part.type) || '');
    var tool = String(part && (part.tool_name || part.tool || '') || '');
    if (type === 'context_source') return tool === 'current_location' ? 'Context: current location' : 'Context';
    if (type === 'tool_call') return tool ? 'Tool: ' + tool : 'Tool call';
    if (type === 'tool_result' || type === 'tool_done') return tool ? 'Result: ' + tool : 'Tool result';
    return type ? type.replace(/_/g, ' ') : 'Detail';
  }

  function _chatPartTone(part) {
    var status = String(part && part.status || '').toLowerCase();
    if (status === 'error' || status === 'failed') return 'error';
    if (status === 'unavailable' || status === 'skipped') return 'muted';
    var type = String(part && (part.part_type || part.type) || '');
    if (type === 'context_source') return 'context';
    if (type === 'tool_call') return 'call';
    return 'result';
  }

  function _chatPartDetails(part) {
    if (!part || typeof part !== 'object') return '';
    var lines = [];
    if (part.content) lines.push(String(part.content));
    if (part.model_projection) lines.push(String(part.model_projection));
    var data = part.data || null;
    if (!data && part.data_json) {
      try { data = JSON.parse(part.data_json); } catch (_) { data = null; }
    }
    if (data && typeof data === 'object') {
      try { lines.push(JSON.stringify(data, null, 2)); } catch (_) { /* expected: part.data may carry a circular host object */ }
    }
    return lines.join('\n\n').trim();
  }

  function _renderChatParts(parts) {
    if (!Array.isArray(parts) || parts.length === 0) return '';
    var html = '<div class="md-chat-parts">';
    parts.forEach(function(part) {
      if (!part || typeof part !== 'object') return;
      if (String(part.part_type || part.type || '') === 'workflow_run') {
        html += _renderWorkflowRunPart(part);
        return;
      }
      if (String(part.part_type || part.type || '') === 'workflow_suggestion') {
        html += _renderWorkflowSuggestionPart(part);
        return;
      }
      if (/^slack_(inbound|draft)$/.test(String(part.part_type || part.type || ''))) return;
      var tone = _chatPartTone(part);
      var label = part.title || _chatPartLabel(part);
      var summary = part.summary || part.content || '';
      var status = part.status ? '<span class="md-chat-part-status">' + esc(part.status) + '</span>' : '';
      var details = _chatPartDetails(part);
      html += '<details class="md-chat-part ' + tone + '">';
      html += '<summary><span class="md-chat-part-label">' + esc(label) + '</span>';
      if (summary) html += '<span class="md-chat-part-summary">' + esc(summary) + '</span>';
      html += status + '</summary>';
      if (details) html += '<pre>' + esc(details) + '</pre>';
      html += '</details>';
    });
    html += '</div>';
    return html;
  }

  // The provenance the server recorded for an assistant turn. A source's
  // `type` is a small closed set; anything else falls through to the raw value rather
  // than to a lookup miss.
  function _chatSourceTypeLabel(type) {
    switch (String(type || '')) {
      case 'knowledge': return 'Knowledge';
      case 'memory': return 'Memory';
      case 'entity': return 'Entity';
      case 'session': return 'Session';
      default: return String(type || '') || 'Source';
    }
  }

  // One collapsed <details> per assistant turn, listing the context sources.
  // Every value goes through esc(); no server string is ever raw HTML here.
  function _renderContextSources(sources) {
    if (!Array.isArray(sources) || sources.length === 0) return '';
    var rows = '';
    for (var i = 0; i < sources.length; i++) {
      var src = sources[i];
      if (!src || typeof src !== 'object') continue;
      var via = src.via == null ? '' : String(src.via);
      rows += '<li class="md-source">'
        + '<span class="md-source-type">' + esc(_chatSourceTypeLabel(src.type)) + '</span>'
        + '<span class="md-source-label">' + esc(src.label == null ? '' : src.label) + '</span>'
        + (via ? '<span class="md-source-via">' + esc(via) + '</span>' : '')
        + '</li>';
    }
    if (!rows) return '';
    return '<details class="md-sources"><summary>Sources (' + sources.length + ')</summary>'
      + '<ul class="md-source-list">' + rows + '</ul></details>';
  }

  // Why a reply stopped early. '' for a clean finish.
  function _chatStopReasonText(reason) {
    switch (String(reason || '')) {
      case 'tool_budget': return 'tool budget reached';
      case 'turn_budget': return 'turn budget reached';
      case 'timeout': return 'time limit reached';
      default: return '';
    }
  }

  function _renderChatStopChip(reason) {
    var text = _chatStopReasonText(reason);
    if (!text) return '';
    return '<span class="md-stop-chip" title="This reply stopped before it finished">Stopped: ' + esc(text) + '</span>';
  }

  var _workflowSuggestionsById = Object.create(null);

  function _renderWorkflowSuggestionPart(part) {
    var data = part.data || {};
    var decisionId = String(data.decisionId || '');
    if (decisionId) _workflowSuggestionsById[decisionId] = data;
    var dismissed = String(part.status || '') === 'dismissed';
    return '<section class="md-workflow-card" data-workflow-suggestion="' + esc(decisionId) + '"><div class="md-workflow-card-head"><strong>' + esc(data.workflowName || 'Workflow') + '</strong><span>' + Math.round(Number(data.confidence || 0) * 100) + '% match</span></div>' +
      '<div class="md-workflow-pending">' + esc(part.summary || 'A routing workflow matches this request.') + '</div>' +
      (dismissed ? '<div class="md-workflow-actions"><span>Dismissed</span></div>' : '<div class="md-workflow-actions"><button type="button"' + weCall('_workflowSuggestionAction', ['@el', 'accept']) + '>Run workflow</button><button type="button"' + weCall('_workflowSuggestionAction', ['@el', 'dismiss']) + '>Dismiss</button></div>') + '</section>';
  }

  function _renderWorkflowRunPart(part) {
    var data = part.data || {};
    var run = data.run || data;
    var runId = String(run.run_id || run.runId || data.runId || '');
    var status = String(run.status || data.status || 'running');
    var waiting = String(run.waiting_for || '');
    var active = ['succeeded','failed','partial','cancelled'].indexOf(status) < 0;
    var nodes = Array.isArray(run.nodes) ? run.nodes : [];
    var rows = nodes.map(function(node) {
      var rating = Number(node.human_rating || 0);
      var controls = active && String(run.current_node || '') === String(node.node_id || '')
        ? '<button type="button" title="Retry this step"' + weCall('_workflowRunAction', [runId, 'retry', node.node_id || '']) + '>Retry</button>' +
          '<button type="button" title="Skip this step"' + weCall('_workflowRunAction', [runId, 'skip', node.node_id || '']) + '>Skip</button>' : '';
      return '<li class="md-workflow-node"><span>' + esc(node.node_id || '') + '</span><span>' + esc(node.model_id || 'pending') + '</span><span>' + esc(node.status || '') + '</span>' +
        '<span><button type="button" title="Helpful"' + weCall('_workflowRunAction', [runId, 'rate', node.node_id || '', null, '1']) + (rating === 1 ? ' aria-pressed="true"' : '') + '>+</button>' +
        '<button type="button" title="Not helpful"' + weCall('_workflowRunAction', [runId, 'rate', node.node_id || '', null, '-1']) + (rating === -1 ? ' aria-pressed="true"' : '') + '>-</button>' + controls + '</span></li>';
    }).join('');
    var decisions = '';
    if (waiting === 'pin-consent') decisions = '<button type="button"' + weCall('_workflowRunAction', [runId, 'decide', null, 'pin-consent', 'keep-pin']) + '>Keep session model</button><button type="button"' + weCall('_workflowRunAction', [runId, 'decide', null, 'pin-consent', 'use-workflow']) + '>Use workflow models</button>';
    else if (waiting) decisions = '<button type="button"' + weCall('_workflowRunAction', [runId, 'decide', null, waiting, 'approve']) + '>Approve</button><button type="button"' + weCall('_workflowRunAction', [runId, 'decide', null, waiting, 'decline']) + '>Decline</button>';
    return '<section class="md-workflow-card" data-workflow-run="' + esc(runId) + '"><div class="md-workflow-card-head"><strong>' + esc(data.workflowName || run.workflow_id || 'Workflow') + '</strong><span>' + esc(status.replace(/_/g, ' ')) + '</span></div>' +
      (rows ? '<ol>' + rows + '</ol>' : '<div class="md-workflow-pending">Preparing workflow steps...</div>') +
      '<div class="md-workflow-actions">' + decisions + '<button type="button"' + weCall('_workflowRunAction', [runId, 'refresh']) + '>Refresh</button>' +
      (active ? '<button type="button"' + weCall('_workflowRunAction', [runId, 'abort']) + '>Abort</button>' : '') + '</div></section>';
  }

  // Render an assistant message that may begin with a `<think> thinking...</think>`
  // chain-of-thought block (DeepSeek V4 deep-thinking, Anthropic extended
  // thinking, gemma4 native thinking). The thoughts render as a collapsible
  // <details> panel above the answer — mirrors DeepSeek's own chat UI.
  // Falls back to plain markdown when no <think> thinking prefix is present.
  function renderAssistantWithThoughts(text) {
    if (!text || typeof text !== 'string') return renderMarkdown(text || '');
    var m = text.match(/^<think>([\s\S]*?)<\/think>\s*([\s\S]*)$/);
    if (!m) return renderMarkdown(text);
    var thoughts = m[1];
    var answer = m[2];
    // Thoughts shown as plain text inside <pre>-like wrapping; not parsed as
    // markdown to keep them obviously raw and avoid surprising formatting.
    return '<details class="memda-thoughts"><summary>Thoughts</summary>'
      + '<div class="memda-thoughts-body">' + esc(thoughts) + '</div></details>'
      + renderMarkdown(answer);
  }

  function truncate(s, max) {
    if (!s) return '';
    return s.length > max ? s.slice(0, max) + '...' : s;
  }

  // ---- Safe innerHTML helper ----
  // All strings passed in are already sanitized via esc() at call sites.
  // This helper documents that the HTML is constructed from escaped values only.
  function safeSetHtml(el, sanitizedHtml) {
    el.innerHTML = sanitizedHtml;
  }

  // ── One binding mechanism, both surfaces ────────────────────
  //
  // This markup was moved out of the desktop panel, where `onclick="MD._x()"`
  // works because the desktop document is served with `script-src 'self'
  // 'unsafe-inline'`. The PHONE is not: `lib/transport-security.js`
  // (`securityCspForPath`) serves `/m/*` with `script-src 'self' 'nonce-…'` and
  // no `'unsafe-inline'`, and an inline handler can never carry a nonce — so
  // every one of them would be refused there (silently: the button renders and
  // does nothing). Pinned by tests/transport-security.test.js.
  //
  // So the markup binds through `data-md-call` instead, dispatched by ONE
  // delegated click listener per mounted pane. One mechanism, both surfaces —
  // no `surface ===` branch, and no view has to know about a CSP.
  //
  // Semantics preserved from inline handlers:
  //   * a click runs EVERY ancestor `[data-md-call]`, innermost first — inline
  //     handlers bubble the same way (a turn group + its delete button);
  //   * `"@el"` is the handler's `this`, `"@event"` the DOM event,
  //     `"@value"` the control's current value;
  //   * `{ prevent: true }` mirrors the original `event.preventDefault()`.
  function attrEsc(value) {
    return String(value == null ? '' : value)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }

  // Rendered message content is markdown from a model or a remote sender, and
  // the sanitizer keeps data-* attributes — so a message could carry its own
  // `data-md-call`/`data-md-args` and turn a click into a panel action with
  // attacker-chosen arguments. Every attribute set weCall emits carries this
  // per-load random token, and the dispatcher ignores any element without it.
  var WE_CALL_TOKEN = (function() {
    var bytes = new Uint8Array(16);
    if (typeof crypto !== 'undefined' && crypto.getRandomValues) crypto.getRandomValues(bytes);
    else for (var i = 0; i < bytes.length; i += 1) bytes[i] = Math.floor(Math.random() * 256);
    return Array.prototype.map.call(bytes, function(b) { return (b < 16 ? '0' : '') + b.toString(16); }).join('');
  })();

  function weCall(name, args, options) {
    var attr = ' data-md-call="' + attrEsc(name) + '" data-md-token="' + WE_CALL_TOKEN + '"';
    if (args && args.length) attr += ' data-md-args="' + attrEsc(JSON.stringify(args)) + '"';
    if (options && options.prevent) attr += ' data-md-prevent="1"';
    return attr;
  }

  function callTargets(root, event) {
    var chain = [];
    var node = event && event.target;
    while (node) {
      if (node.getAttribute && node.getAttribute('data-md-call')
          && node.getAttribute('data-md-token') === WE_CALL_TOKEN) chain.push(node);
      if (node === root) break;
      node = node.parentNode || null;
    }
    return chain;
  }

  function resolveCallArg(arg, el, event) {
    if (arg === '@el') return el;
    if (arg === '@event') return event;
    if (arg === '@value') return el.value;
    return arg;
  }

  // `_locationShareNow` / `_locationClear` are the two names
  // `MemdaLocation.renderControl(weCall)` emits. They dispatch to the mounted
  // instance (never to a panel global), and re-render the control with the
  // state the call produced.
  function locationAction(name) {
    var location = currentLocation();
    if (!location) return null;
    if (name === '_locationShareNow' && typeof location.shareNow === 'function') {
      return function() {
        return Promise.resolve(location.shareNow()).then(function() { renderChatUI(); });
      };
    }
    if (name === '_locationClear' && typeof location.clear === 'function') {
      return function() {
        return Promise.resolve(location.clear()).then(function() { renderChatUI(); });
      };
    }
    return null;
  }

  function dispatchWeCall(root, event) {
    var targets = callTargets(root, event);
    for (var i = 0; i < targets.length; i += 1) {
      var el = targets[i];
      if (el.getAttribute('data-md-prevent')) {
        try { event.preventDefault(); } catch (error) { void error; /* expected: a synthetic event without preventDefault */ }
      }
      var name = String(el.getAttribute('data-md-call') || '');
      // The Location control's two actions belong to the mounted
      // location instance (the shell created it for this surface); every other
      // `data-md-call` still resolves against the panel handlers on `MD`.
      var handler = name ? (locationAction(name) || MD[name]) : null;
      if (typeof handler !== 'function') {
        // REPORT: the workflow-card actions live in the desktop panel (memda.js
        // owns them, and their /api/models/* calls are not on the Memda
        // transport), so they are inert on a surface that does not load it.
        // The card still renders; say so once instead of throwing per click.
        console.warn('[memda-chat] action not available on this surface:', name);
        continue;
      }
      var args = [];
      var raw = el.getAttribute('data-md-args');
      if (raw) {
        try { args = JSON.parse(raw) || []; } catch (error) { void error; /* expected: a malformed frame; the action runs with no arguments */ }
      }
      var resolved = args.map(function(arg) { return resolveCallArg(arg, el, event); });
      try {
        handler.apply(el, resolved);
      } catch (error) {
        console.error('[memda-chat] action failed:', name, error);
      }
    }
  }

  // `navTo` is a desktop-page global (the panel's own router). The model badge
  // is the one place this markup reaches for it, so it goes through a guarded
  // handler: real navigation where the page provides it, an honest typed
  // fallback where it does not.
  function navToSetup() {
    if (typeof window !== 'undefined' && typeof window.navTo === 'function') {
      window.navTo('setup');
      return;
    }
    showToast('Model selection lives on the Setup page.', '#888', 2500);
  }

  // ── Model / thinking badges ───────────────────────────────────────────────

  function _normaliseThinkingModelEvent(event) {
    if (!event || typeof event !== 'object') return null;
    var provider = event.provider || event.providerType || event.provider_type || event.runtimeType || '';
    var model = event.model || event.modelId || event.model_id || '';
    var routeLabel = event.routeLabel || event.route_label || '';
    var providerName = event.providerLabel || event.provider_label || _providerDisplayName(provider);
    var modelName = event.modelLabel || event.model_label || _modelDisplayName(model);
    if (!providerName && !modelName && !routeLabel) return null;
    return {
      provider: provider,
      providerName: providerName,
      model: model,
      modelName: modelName,
      routeLabel: routeLabel,
      reason: event.reason || event.routeReason || event.route_reason || '',
      fallback: !!event.fallback || event.type === 'provider_fallback',
      attempt: event.attempt || null,
      source: event.source || '',
    };
  }

  var PROVIDER_LABELS = {
    anthropic: 'Anthropic',
    openai: 'OpenAI',
    google: 'Google Gemini',
    gemini: 'Google Gemini',
    deepseek: 'DeepSeek',
    moonshot: 'Moonshot / Kimi',
    kimi: 'Moonshot / Kimi',
    zai: 'Z.AI',
    zhipu: 'Z.AI',
    'z-ai': 'Z.AI',
    ollama: 'Ollama',
    mlx: 'MLX',
    lmstudio: 'LM Studio',
  };

  function _providerDisplayName(provider) {
    var key = String(provider || '').trim().toLowerCase();
    return PROVIDER_LABELS[key] || String(provider || '').trim();
  }

  function _modelDisplayName(model) {
    var raw = String(model || '').trim();
    if (!raw) return '';
    return MODEL_LABELS[raw] || raw;
  }

  function _thinkingModelLabel(meta) {
    if (!meta) return 'choosing model';
    if (meta.providerName && meta.modelName) return meta.providerName + ' · ' + meta.modelName;
    if (meta.routeLabel) return meta.routeLabel;
    return meta.modelName || meta.providerName || 'choosing model';
  }

  function _thinkingModelTitle(meta) {
    if (!meta) return 'Memda has not resolved the model route yet.';
    var lines = [];
    if (meta.providerName) lines.push('Provider: ' + meta.providerName);
    if (meta.modelName) lines.push('Model: ' + meta.modelName);
    if (meta.routeLabel) lines.push('Route: ' + meta.routeLabel);
    if (meta.reason) lines.push('Reason: ' + meta.reason);
    if (meta.fallback) lines.push('Fallback route');
    return lines.join('\n');
  }

  function _renderThinkingModelBadge() {
    var meta = chatThinkingState.model || null;
    var className = 'memda-thinking-model' + (!meta ? ' pending' : '') + (meta && meta.fallback ? ' fallback' : '');
    return '<span class="' + className + '" id="memda-thinking-model" title="' + esc(_thinkingModelTitle(meta)) + '">' + esc(_thinkingModelLabel(meta)) + '</span>';
  }

  function _setThinkingModel(event) {
    var meta = _normaliseThinkingModelEvent(event);
    if (!meta) return;
    chatThinkingState.model = meta;
    var el = document.getElementById('memda-thinking-model');
    if (el) {
      el.textContent = _thinkingModelLabel(meta);
      el.title = _thinkingModelTitle(meta);
      el.className = 'memda-thinking-model' + (meta.fallback ? ' fallback' : '');
    }
  }

  // Update elapsed time display during thinking
  function _updateThinkingElapsed() {
    if (!chatThinkingState.isProcessing || !chatThinkingState.startTime) return;
    var el = document.getElementById('memda-thinking-elapsed');
    if (el) {
      var secs = Math.round((Date.now() - chatThinkingState.startTime) / 1000);
      el.textContent = '(' + secs + 's)';
    }
  }

  function _startThinkingTimer() {
    if (_thinkingTimer) clearInterval(_thinkingTimer);
    _thinkingTimer = setInterval(_updateThinkingElapsed, 1000);
  }

  function _stopThinkingTimer() {
    if (_thinkingTimer) { clearInterval(_thinkingTimer); _thinkingTimer = null; }
  }

  // Append a thinking log entry and update UI without full re-render
  function _addThinkingLog(icon, text) {
    chatThinkingState.logs.push({ icon: icon, text: text, timestamp: Date.now() });
    var logsEl = document.querySelector('.memda-thinking-logs');
    var panelEl = document.getElementById('memda-thinking-panel');
    if (logsEl) {
      var div = document.createElement('div');
      div.className = 'memda-thinking-log';
      div.textContent = icon + ' ' + text;
      logsEl.appendChild(div);
    } else if (panelEl) {
      // Create logs container if first log entry
      var container = document.createElement('div');
      container.className = 'memda-thinking-logs';
      var div = document.createElement('div');
      div.className = 'memda-thinking-log';
      div.textContent = icon + ' ' + text;
      container.appendChild(div);
      panelEl.appendChild(container);
    }
    // Scroll chat to bottom
    var msgs = document.getElementById('memda-chat-messages');
    if (msgs) msgs.scrollTop = msgs.scrollHeight;
  }

  // ── Permission cards ──────────────────────────────────────────────────────

  function _chatPermissionDetail(event) {
    if (event.command) {
      return event.command + (Array.isArray(event.args) && event.args.length ? ' ' + event.args.join(' ') : '');
    }
    var input = event.input && typeof event.input === 'object' ? event.input : {};
    var inputText = '';
    try { inputText = Object.keys(input).length ? ': ' + JSON.stringify(input) : ''; } catch { /* expected: tool inputs may contain circular host objects */ }
    return (event.tool || 'Tool') + inputText;
  }

  function _resolveChatPermission(event, decision) {
    var reply = decision === 'allow_always' ? 'always' : (decision === 'deny' ? 'reject' : 'once');
    var entry = chatPendingPermissions.get(event.permId);
    if (entry) entry.requestedDecision = decision;
    var api = currentApi();
    if (!api || typeof api.post !== 'function') {
      return Promise.reject(new Error('No transport is mounted'));
    }
    // The `/api/memda` prefix is the transport's (transport.js).
    return api.post('/permissions/' + encodeURIComponent(event.permId) + '/reply', {
      reply: reply,
      session_id: event.sessionId || currentThreadId(),
      permission_context_id: event.permissionContextId || '',
      tool_call_id: event.toolCallId || '',
    }).then(function(data) {
      if (data && data.ok === false) {
        throw new Error(data.error || 'Permission reply failed');
      }
      return { ok: true, pending: true };
    });
  }

  function _renderChatPermission(event) {
    var panel = document.getElementById('memda-thinking-panel');
    var primitives = window.AgentUIPrimitives;
    if (!panel || !primitives || typeof primitives.createApprovalCard !== 'function') return;
    var container = panel.querySelector('.memda-thinking-permissions');
    if (!container) {
      container = document.createElement('div');
      container.className = 'memda-thinking-permissions';
      panel.appendChild(container);
    }
    var existing = container.querySelector('[data-approval-id="' + CSS.escape(String(event.permId || '')) + '"]');
    if (existing) return;
    var card = primitives.createApprovalCard({
      id: event.permId,
      title: 'Permission Required',
      detail: _chatPermissionDetail(event),
      reason: event.reason || 'Requires approval',
      risk: event.risk || 'Memda policy',
      scope: 'this action',
      allowAlways: true,
    }, {
      className: 'memda-chat-permission-card',
      onResolve: function(decision) {
        return _resolveChatPermission(event, decision);
      },
    });
    card.id = 'memda-chat-permission-' + event.permId;
    container.appendChild(card);
  }

  function _resolveRenderedChatPermission(event) {
    var entry = chatPendingPermissions.get(event.permId);
    var card = document.querySelector('.memda-chat-permission-card[data-approval-id="'
      + CSS.escape(String(event.permId || '')) + '"]');
    if (card) {
      // This card inherits the shared primitive's re-arm timer
      // (armed because _resolveChatPermission always answers {pending:true});
      // disarm it before mutating status directly so a slow terminal ack race
      // can never overwrite this authoritative outcome back to 'pending'.
      if (typeof card.noteAckReceived === 'function') card.noteAckReceived();
      card.dataset.status = 'resolved';
      card.dataset.decision = entry?.requestedDecision || event.decision || '';
      var selectedDecision = entry?.requestedDecision || '';
      Array.prototype.forEach.call(card.querySelectorAll('button'), function(button) {
        button.disabled = true;
        if (button.dataset.decision === selectedDecision) {
          button.textContent = event.decision === 'deny' ? 'Denied' : 'Allowed';
        }
      });
    }
    chatPendingPermissions.delete(event.permId);
    _addThinkingLog(event.decision === 'deny' ? '❌' : '✅',
      event.decision === 'deny' ? 'Permission denied' : 'Permission granted');
  }

  // Handle SSE progress event from streaming chat
  function _handleProgressEvent(event) {
    if (event.type === 'model_selected' || event.type === 'provider_fallback' || event.type === 'model_routed') {
      _setThinkingModel(event);
    } else if (event.type === 'permission_request' && event.permId) {
      chatPendingPermissions.set(event.permId, event);
      _renderChatPermission(event);
    } else if (event.type === 'permission_resolved' && event.permId) {
      _resolveRenderedChatPermission(event);
    } else if (event.type === 'skill_loaded' || event.type === 'skill_load_failed') {
      _addThinkingLog(event.type === 'skill_load_failed' ? '⚠️' : '📚', event.summary || ((event.type === 'skill_load_failed' ? 'Failed to load skill: ' : 'Loaded skill: ') + (event.skill || 'skill')));
    } else if (event.type === 'tool_call') {
      var icon = event.tool === 'search_memories' ? '🔍'
        : event.tool === 'think' ? '🧠'
        : event.tool === 'lookup_person' ? '👤'
        : event.tool === 'mcp_call' ? '⚡'
        : event.tool === 'run_skill' ? '⚙️'
        : event.tool === 'run_shell' ? '💻'
        : event.tool === 'read_file' || event.tool === 'write_file' ? '📄'
        : event.tool === 'search_files' ? '📂'
        : event.tool === 'calendar_events' || event.tool === 'calendar_list' || event.tool === 'calendar_create' ? '📅'
        : event.tool === 'mail_reply' ? '✉️'
        : event.tool === 'reminder_create' ? '⏰'
        : event.tool === 'notification' ? '🔔'
        : event.tool === 'applescript' ? '🍎'
        : event.tool === 'open_url' || event.tool === 'open_app' ? '🚀'
        : event.tool === 'clipboard_read' || event.tool === 'clipboard_write' ? '📋'
        : event.tool === 'screenshot' ? '📷'
        : event.tool === 'web_fetch' ? '🌐'
        : '🔧';
      _addThinkingLog(icon, event.summary);
    } else if (event.type === 'tool_result' || event.type === 'tool_done') {
      _addThinkingLog('✅', event.summary);
    } else if (event.type === 'thinking') {
      if (event.turn > 0) {
        _addThinkingLog('🔄', 'Processing turn ' + (event.turn + 1) + '...');
      }
    }
  }

  // ── Message nodes ─────────────────────────────────────────────────────────

  function _newChatMsgId() {
    try { if (window.crypto && typeof crypto.randomUUID === 'function') return 'umsg-' + crypto.randomUUID(); } catch (_) { /* expected: crypto.randomUUID is absent outside a secure context; the timestamp fallback below is the documented path */ }
    return 'umsg-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 10);
  }

  // Normalize a durable (/chat/history row) or optimistic message into the shape this
  // renderer reads: the {text, created_at} display fields plus the provenance
  // (`context_sources`) and stop reason the assistant bubble renders.
  function _chatNode(m) {
    if (!m || typeof m !== 'object') return null;
    var role = String(m.role || '');
    if (!role) return null;
    var uuid = m.uuid || m.id || m.message_id || m.messageId || '';
    var node = {
      uuid: uuid || undefined,
      id: m.id || uuid || undefined,
      role: role,
      text: m.text != null ? String(m.text) : String(m.content != null ? m.content : ''),
      created_at: m.created_at || m.timestamp || null,
      timestamp: m.created_at || m.timestamp || null,
    };
    if (m.attachments) node.attachments = m.attachments;
    if (Array.isArray(m.parts)) node.parts = m.parts;
    var slackParts = _slackCards() && _slackCards().fromParts(m.parts); // slack-cards.js
    if (slackParts) { node.slackInbound = slackParts.inbound; node.slackDraft = slackParts.draft; }
    if (Array.isArray(m.context_sources)) node.context_sources = m.context_sources;
    if (m.stop_reason != null) node.stop_reason = m.stop_reason;
    if (m._sendId) node._sendId = m._sendId;
    if (m._unsynced) { node._unsynced = true; node._error = m._error; node._attachmentCount = m._attachmentCount; }
    if (m._providerError) node._providerError = m._providerError;
    return node;
  }

  // Append an optimistic node to the visible conversation. A thread is a straight
  // line: there is no branch tree to graft into.
  function _appendChatNode(node) {
    if (!node) return;
    chatHistory.push(node);
  }

  function _slackCards() { return (typeof window !== 'undefined' ? window : globalThis).MemdaSlackCards || null; }
  // ── Render ────────────────────────────────────────────────────────────────

  function renderChatUI() {
    if (!isCurrent()) return;
    var body = _mount.pane;
    if (!body) return;

    var html = '<div class="memda-chat-container">';
    var providerIssueBlock = hook('renderProviderIssueBlock');
    var activeIssue = providerIssueBlock ? hook('activeProviderIssue') : null;
    if (activeIssue && providerIssueBlock) {
      html += providerIssueBlock(activeIssue, { dismissible: true });
    }
    // Search bar + select mode toggle
    html += '<div class="md-chat-search-bar">';
    html += '<input type="search" class="md-chat-search-input" id="md-chat-search" placeholder="Search chat history..." aria-label="Search Memda chat history" autocomplete="off" autocorrect="off" autocapitalize="off" spellcheck="false" value="' + esc(chatSearchQuery || '') + '">';
    if (chatSearchQuery) {
      html += '<button class="md-chat-search-clear"' + weCall('_clearChatSearch') + '>&times;</button>';
    }
    var location = currentLocation();
    if (location) html += location.renderControl(weCall);
    html += '<button class="md-select-toggle' + (chatSelectMode ? ' active' : '') + '"' + weCall('_toggleSelectMode') + ' title="Select messages for export">&#9745;</button>';
    html += '</div>';
    // Export toolbar (visible when messages are selected)
    if (chatSelectMode && chatSelected.size > 0) {
      html += '<div class="md-export-bar">';
      html += '<span class="md-export-count">' + chatSelected.size + ' selected</span>';
      html += '<button class="memda-btn"' + weCall('_exportAsText') + '>Copy as Text</button>';
      html += '<button class="memda-btn"' + weCall('_copyAsImage') + '>Copy as Image</button>';
      html += '<button class="memda-btn"' + weCall('_exportAsImage') + '>Save as Image</button>';
      html += '<button class="memda-btn danger"' + weCall('_deleteSelected') + '>Delete</button>';
      html += '<button class="md-chat-search-clear"' + weCall('_clearSelection') + ' title="Clear selection">&times;</button>';
      html += '</div>';
    }
    // Search results panel (replaces messages when searching)
    if (chatSearchQuery && chatSearchResults.length > 0) {
      html += '<div class="memda-chat-messages md-search-results" id="memda-chat-messages">';
      html += '<div class="md-search-header">' + chatSearchResults.length + ' result' + (chatSearchResults.length !== 1 ? 's' : '') + ' for "' + esc(chatSearchQuery) + '"</div>';
      chatSearchResults.forEach(function(msg) {
        var roleClass = msg.role === 'user' ? 'user' : 'assistant';
        var roleLabel = msg.role === 'user' ? 'You' : 'MEMDA';
        var ts = msg.created_at ? new Date(msg.created_at + 'Z').toLocaleString() : '';
        html += '<div class="md-search-result">';
        html += '<div class="md-search-result-meta"><span class="memda-chat-msg-role ' + roleClass + '">' + roleLabel + '</span> <span class="md-search-result-time">' + esc(ts) + '</span></div>';
        html += '<div class="md-search-result-text">' + _highlightSearchTerms(esc(truncate(msg.content, 300)), chatSearchQuery) + '</div>';
        html += '</div>';
      });
      html += '</div>';
    } else if (chatSearchQuery && chatSearchResults.length === 0 && chatSearchDone) {
      html += '<div class="memda-chat-messages" id="memda-chat-messages">';
      html += '<div class="md-search-header">No results for "' + esc(chatSearchQuery) + '"</div>';
      html += '</div>';
    } else {
    html += '<div class="memda-chat-messages" id="memda-chat-messages">';

    if (chatHistory.length === 0) {
      html += '<div class="memda-empty" style="padding:20px">Chat with MEMDA. I know everything about you — ask me anything.</div>';
    } else {
      // Group messages as conversation turns: user question + assistant response
      var i = 0;
      var turnIdx = 0;
      while (i < chatHistory.length) {
        var msg = chatHistory[i];
        if (msg.role === 'user') {
          // Start a conversation turn group
          var isSelected = chatSelected.has(turnIdx);
          html += '<div class="md-turn-group' + (isSelected ? ' md-selected' : '') + '" data-turn="' + turnIdx + '"' + (chatSelectMode ? weCall('_toggleTurn', [turnIdx]) : '') + '>';
          if (chatSelectMode) {
            html += '<div class="md-turn-checkbox">' + (isSelected ? '&#9745;' : '&#9744;') + '</div>';
          }
          // User message. A slack_inbound row shows its card, not the prompt.
          html += '<div class="memda-chat-msg user' + (msg.slackInbound ? ' md-slack-inbound' : '') + '" data-idx="' + i + '">';
          html += '<div class="memda-chat-msg-role user">' + (msg.slackInbound ? '' : 'You ');
          html += '<button class="md-edit-btn md-delete-btn"' + weCall('_deleteMessage', [i]) + ' title="Delete this exchange">&#128465;</button>';
          html += '</div>';
          html += msg.slackInbound ? _slackCards().renderInboundCard(msg.slackInbound, msg.created_at) : '<div class="memda-chat-msg-text">' + esc(msg.text) + '</div>';
          if (msg.attachments && msg.attachments.length > 0) {
            msg.attachments.forEach(function(att) {
              if (att.type === 'image') {
                html += '<img class="md-chat-img" src="' + escImgSrc(att.data) + '" alt="' + esc(att.name) + '">';
              } else {
                html += '<div class="md-chat-file">' + esc(att.name) + '</div>';
              }
            });
          }
          // Unsynced indicator — the send failed (or page was reloaded before the
          // server confirmed). The message is preserved from localStorage but never
          // reached the backend, so the user gets Retry / Discard.
          if (msg._unsynced) {
            var attNote = msg._attachmentCount > 0
              ? ' (' + msg._attachmentCount + ' attachment' + (msg._attachmentCount > 1 ? 's' : '') + ' dropped)'
              : '';
            html += '<div class="md-chat-unsynced" style="margin-top:6px;padding:6px 8px;background:rgba(255,170,0,0.08);border-left:3px solid #ff9800;font-size:11px;color:#ff9800;border-radius:4px">';
            html += '&#9888; Not sent — ' + esc(msg._error || 'no reason came back. Retry or discard below.') + attNote;
            html += ' &middot; <a href="#"' + weCall('_retryUnsent', [i], { prevent: true }) + ' style="color:#ff9800;text-decoration:underline">Retry</a>';
            html += ' &middot; <a href="#"' + weCall('_discardUnsent', [i], { prevent: true }) + ' style="color:#999;text-decoration:underline">Discard</a>';
            html += '</div>';
          }
          html += '</div>';
          // Check if next message is the assistant response
          if (i + 1 < chatHistory.length && chatHistory[i + 1].role === 'assistant') {
            i++;
            html += '<div class="memda-chat-msg assistant">';
            html += '<div class="memda-chat-msg-role assistant"><img src="/memda-icon.svg" width="16" height="16" class="memda-avatar"> ' + (msg.slackInbound ? _slackCards().assistantLabel(true) : 'MEMDA') + '</div>';
            if (chatHistory[i]._providerError) {
              html += _renderProviderIssueBlock(chatHistory[i]._providerError, { inline: true });
            } else {
              html += '<div class="memda-chat-msg-text md-markdown">' + renderAssistantWithThoughts(chatHistory[i].text) + '</div>';
              html += _renderChatParts(chatHistory[i].parts);
              html += _renderContextSources(chatHistory[i].context_sources);
              html += _renderChatStopChip(chatHistory[i].stop_reason);
            }
            html += '</div>';
          }
          html += '</div>' + (msg.slackInbound ? _slackCards().renderDraftStrip(msg.slackDraft, weCall) : ''); // close turn group; the draft status strip follows it
          turnIdx++;
        } else {
          // Standalone assistant message (no preceding user message)
          var isSelSA = chatSelected.has(turnIdx);
          html += '<div class="md-turn-group' + (isSelSA ? ' md-selected' : '') + '" data-turn="' + turnIdx + '"' + (chatSelectMode ? weCall('_toggleTurn', [turnIdx]) : '') + '>';
          if (chatSelectMode) {
            html += '<div class="md-turn-checkbox">' + (isSelSA ? '&#9745;' : '&#9744;') + '</div>';
          }
          html += '<div class="memda-chat-msg assistant">';
          html += '<div class="memda-chat-msg-role assistant"><img src="/memda-icon.svg" width="16" height="16" class="memda-avatar"> MEMDA</div>';
          if (msg._providerError) {
            html += _renderProviderIssueBlock(msg._providerError, { inline: true });
          } else {
            html += '<div class="memda-chat-msg-text md-markdown">' + renderAssistantWithThoughts(msg.text) + '</div>';
            html += _renderChatParts(msg.parts);
            html += _renderContextSources(msg.context_sources);
            html += _renderChatStopChip(msg.stop_reason);
          }
          html += '</div>';
          html += '</div>';
          turnIdx++;
        }
        i++;
      }
    }

    // Show thinking indicator if processing (persists across tab switches)
    if (chatThinkingState.isProcessing) {
      html += '<div class="memda-thinking-panel" id="memda-thinking-panel">';
      html += '<div class="memda-thinking-header">MEMDA is thinking... <span class="memda-thinking-elapsed" id="memda-thinking-elapsed"></span> ' + _renderThinkingModelBadge() + ' <span class="memda-thinking-cancel">(double-ESC to cancel)</span></div>';
      if (chatThinkingState.logs.length > 0) {
        html += '<div class="memda-thinking-logs">';
        chatThinkingState.logs.forEach(function(log) {
          html += '<div class="memda-thinking-log">' + log.icon + ' ' + esc(log.text) + '</div>';
        });
        html += '</div>';
      }
      html += '</div>';
    }

    html += '</div>'; // messages
    } // close else (not searching)
    // Attachment preview bar
    html += '<div id="md-attach-preview" class="md-attach-preview" style="display:none"></div>';
    // Input row with attach button
    html += '<div class="memda-chat-input-row">';
    html += '<label class="md-attach-btn" title="Attach a file — or paste or drop an image"><input type="file" id="md-file-input" accept="image/*,application/pdf,audio/*,.pdf,.txt,.md,.json,.csv" multiple style="display:none">&#128206;</label>';
    html += '<textarea class="memda-chat-input" id="memda-chat-input" placeholder="Message Memda…" autocomplete="off" rows="1"></textarea>';
    // The mic is no longer part of this HTML string. MemdaDictation.attach()
    // builds the button and wires its own listener, so a re-render cannot leave a
    // stale button pointing at a detached textarea. The slot only fixes its place
    // in the row (between the textarea and Send).
    html += '<span class="memda-dictation-mic-slot" id="md-chat-mic-slot"></span>';
    html += '<button class="memda-chat-send" id="memda-chat-send"' + weCall('_sendChat') + (chatThinkingState.isProcessing ? ' disabled' : '') + '>Send</button>';
    html += '</div>';
    // Model badge
    var activeModel = activeModelSnapshot();
    var badgeLabel = activeModel ? (MODEL_LABELS[activeModel.model] || activeModel.model) : '';
    if (badgeLabel) {
      html += '<div class="md-model-badge"' + weCall('_navToSetup') + ' title="Change model in Setup">via ' + esc(badgeLabel) + ' &#8599;</div>';
    }
    html += '</div>'; // container

    // A full chat render must keep the composer draft and pending attachments: a late
    // /api/setup/status response re-renders the chat to add the model badge.
    var prevInput = document.getElementById('memda-chat-input');
    var prevDraft = prevInput ? {
      value: prevInput.value, start: prevInput.selectionStart, end: prevInput.selectionEnd,
      focused: document.activeElement === prevInput,
    } : null;
    safeSetHtml(body, html);
    var nextInput = document.getElementById('memda-chat-input');
    _attachChatDictation(nextInput);
    // The two controls whose handler is not a plain click. Bound directly
    // (never through the click dispatcher, where a click on the control would
    // run them too), so both surfaces behave exactly as the inline attributes did.
    var nextSearch = document.getElementById('md-chat-search');
    if (nextSearch) {
      nextSearch.addEventListener('input', function(event) { MD._onChatSearch(event.target.value); });
    }
    var nextFileInput = document.getElementById('md-file-input');
    if (nextFileInput) {
      nextFileInput.addEventListener('change', function(event) { MD._onFileSelect(event); });
    }
    if (prevDraft && nextInput) {
      nextInput.value = prevDraft.value;
      try { nextInput.setSelectionRange(prevDraft.start, prevDraft.end); } catch (e) { /* expected: selection unsupported on a detached/hidden textarea */ }
      if (prevDraft.focused) nextInput.focus({ preventScroll: true });
    }
    if (typeof MD._renderAttachPreview === 'function') MD._renderAttachPreview();
    chatPendingPermissions.forEach(function(event) {
      _renderChatPermission(event);
    });

    // Update elapsed timer if processing
    if (chatThinkingState.isProcessing && chatThinkingState.startTime) {
      _updateThinkingElapsed();
    }

    // Auto-scroll to bottom
    var msgs = document.getElementById('memda-chat-messages');
    if (msgs) msgs.scrollTop = msgs.scrollHeight;

    // Keyboard: Enter to send, Up/Down to cycle, double-ESC to cancel, paste for images
    var input = document.getElementById('memda-chat-input');
    if (input) {
      // Paste handler for images — supports direct image paste AND HTML with embedded images (Google Docs, etc.)
      input.addEventListener('paste', function(e) {
        var cd = e.clipboardData || e.originalEvent.clipboardData;
        var items = cd.items;
        var hasImage = false;

        // First pass: check for direct image blobs (screenshots, copy-pasted images)
        for (var i = 0; i < items.length; i++) {
          if (items[i].type.indexOf('image') !== -1) {
            hasImage = true;
            var blob = items[i].getAsFile();
            if (blob) {
              MD._addChatAttachment(blob, blob.name || 'pasted-image.png');
            }
          }
        }

        // Second pass: check for HTML content with embedded images (Google Docs, rich text editors)
        if (!hasImage) {
          var htmlContent = cd.getData('text/html');
          if (htmlContent) {
            var imgMatches = htmlContent.match(/<img[^>]+src="([^"]+)"/g);
            if (imgMatches && imgMatches.length > 0) {
              hasImage = true;
              // Raw image BYTES are not an `/api/memda` JSON call, so the platform
              // fetch stays in memda.js (the panel) and is reached through a hook:
              // the view-boundary lint allows exactly one network seam under
              // public/js/memda/**, and that seam is transport.js. With no panel
              // loaded (the phone mount) the pasted HTML's images are simply
              // skipped — the same outcome as a fetch that fails.
              var fetchPastedImage = hook('_fetchPastedImage');
              imgMatches.forEach(function(imgTag, idx) {
                var srcMatch = imgTag.match(/src="([^"]+)"/);
                if (!srcMatch || !srcMatch[1] || !fetchPastedImage) return;
                var src = srcMatch[1];
                if (!src.startsWith('data:image') && !src.startsWith('http')) return;
                var label = src.startsWith('data:image') ? 'Image paste failed: ' : 'Image fetch failed: ';
                fetchPastedImage(src).then(function(blob) {
                  MD._addChatAttachment(blob, 'pasted-image-' + (idx + 1) + '.png');
                }).catch(function(err) {
                  showToast(label + err.message, '#f00');
                });
              });
              // Also paste the text content
              var textContent = cd.getData('text/plain');
              if (textContent && textContent.trim()) {
                // Don't prevent default — let the text paste normally
                return;
              }
            }
          }
        }

        if (hasImage) {
          e.preventDefault();
        }
      });

      input.addEventListener('keydown', function(e) {
        if (CtmClientPlatform.isImeComposing(e)) return; // An IME Enter composes, never sends
        // Double-ESC to cancel — handled by document-level listener
        // (input keydown also updates lastEscTime via event bubbling)
        if (e.key === 'Escape') return;
        if (e.key === 'Enter' && !e.shiftKey) {
          e.preventDefault();
          MD._sendChat();
          return;
        }
        // Up arrow: cycle backwards through user message history
        if (e.key === 'ArrowUp') {
          // Only intercept when cursor is at the start or input is single-line
          if (input.selectionStart !== 0 && input.value.includes('\n')) return;
          if (userMessageHistory.length === 0) return;
          e.preventDefault();
          if (historyIndex === -1) {
            draftMessage = input.value;
            historyIndex = 0;
          } else if (historyIndex < userMessageHistory.length - 1) {
            historyIndex++;
          }
          input.value = userMessageHistory[historyIndex];
          // Move cursor to end
          input.selectionStart = input.selectionEnd = input.value.length;
          return;
        }
        // Down arrow: cycle forwards through user message history
        if (e.key === 'ArrowDown') {
          if (historyIndex === -1) return;
          if (input.selectionEnd !== input.value.length && input.value.includes('\n')) return;
          e.preventDefault();
          historyIndex--;
          if (historyIndex < 0) {
            historyIndex = -1;
            input.value = draftMessage;
          } else {
            input.value = userMessageHistory[historyIndex];
          }
          input.selectionStart = input.selectionEnd = input.value.length;
          return;
        }
        // Any other key resets history browsing
        if (historyIndex !== -1 && e.key !== 'Shift' && e.key !== 'Control' && e.key !== 'Alt' && e.key !== 'Meta') {
          historyIndex = -1;
        }
      });
      input.focus();
    }
  }

  // ── Panel-wide hooks from memda.js (provider model cache; no health) ──

  function activeModelSnapshot() {
    var getter = hook('activeModel');
    return getter ? getter() : null;
  }

  function navToInbox() { var show = hook('showView'); if (show) show('inbox'); else showToast('Approvals live in the Inbox view.', '#888', 2500); }

  function _renderProviderIssueBlock(issue, opts) {
    var render = hook('renderProviderIssueBlock');
    return render ? render(issue, opts) : '';
  }

  function rememberProviderIssue(source) {
    var remember = hook('rememberProviderIssue');
    return remember ? remember(source) : null;
  }

  // ── Transport helpers ─────────────────────────────────────────────────────

  function apiGet(path) {
    var api = currentApi();
    if (!api || typeof api.get !== 'function') return Promise.reject(new Error('No transport is mounted'));
    return api.get(path, { signal: currentSignal() });
  }

  function apiPost(path, body) {
    var api = currentApi();
    if (!api || typeof api.post !== 'function') return Promise.reject(new Error('No transport is mounted'));
    return api.post(path, body, { signal: currentSignal() });
  }

  function apiDelete(path) {
    var api = currentApi();
    if (!api || typeof api.del !== 'function') return Promise.reject(new Error('No transport is mounted'));
    return api.del(path, { signal: currentSignal() });
  }

  // ── History load ──────────────────────────────────────────────────────────

  function loadHistory(tid) {
    chatHistoryLoaded = true;
    chatHistoryThread = tid;
    chatHistoryLoading = true;
    // The load belongs to the mount that started it. isCurrent() reads whichever mount is
    // current when the request settles, so without this a load the shell aborted by re-showing
    // the view (shell.js show() aborts the old ctx.signal, then mounts again) painted its
    // AbortError into the NEW mount as "Could not load chat history".
    var owner = _mount;
    _mount.pane.innerHTML = '<div class="memda-loading">Loading chat history...</div>';
    apiGet('/chat/history?session_id=' + encodeURIComponent(tid) + '&limit=200').then(function(data) {
      // Drop a load whose thread (or generation) the user has already left: the
      // view's per-selection ctx is false the moment another thread is selected.
      if (_mount !== owner || !isCurrent() || currentThreadId() !== tid) return;
      var msgs = data.data || [];
      var nodes = (Array.isArray(msgs) ? msgs : []).map(_chatNode).filter(Boolean);
      if (Array.isArray(msgs) && msgs.length > 0) {
        // Populate user message history (index 0 = most recent)
        userMessageHistory = [];
        for (var i = msgs.length - 1; i >= 0; i--) {
          if (msgs[i].role === 'user' && msgs[i].content) {
            var txt = msgs[i].content.trim();
            if (txt && (userMessageHistory.length === 0 || userMessageHistory[userMessageHistory.length - 1] !== txt)) {
              userMessageHistory.push(txt);
            }
          }
        }
      }
      // Merge unsynced (previously-failed) user messages from localStorage so the
      // user's lost typing reappears after a refresh with a clear marker. The
      // unsynced key is per-thread, so these belong to this thread only.
      try {
        var unsynced = _loadUnsynced();
        if (unsynced.length > 0) {
          var serverTexts = {};
          for (var si = 0; si < nodes.length; si++) {
            if (nodes[si].role === 'user') serverTexts[nodes[si].text] = true;
          }
          var kept = [];
          for (var ui = 0; ui < unsynced.length; ui++) {
            var u = unsynced[ui];
            if (serverTexts[u.text]) continue; // server has it — drop from unsynced list
            nodes.push(_chatNode({
              role: 'user', text: u.text, uuid: u.id || _newChatMsgId(),
              _sendId: u.id, _unsynced: true,
              _error: 'Not sent (was recovered from local storage)',
              _attachmentCount: u.attachmentCount || 0,
              created_at: new Date(u.ts || Date.now()).toISOString(),
            }));
            kept.push(u);
          }
          if (kept.length !== unsynced.length) _saveUnsynced(kept);
        }
      } catch (e) { console.warn('[MEMDA] unsynced merge failed:', e && e.message); }
      chatHistoryLoading = false;
      chatHistory = nodes;
      renderChatUI();
    }).catch(function(error) {
      // A superseded load owns no state: the mount that replaced it started its own.
      if (_mount !== owner) return;
      chatHistoryLoading = false;
      chatHistoryLoaded = false;
      chatHistoryThread = null;
      if (!isCurrent()) return;
      renderMemdaLoadError(_mount.pane, 'Could not load chat history', error, function() {
        renderChatUI();
      });
    });
  }

  // Fetch the active model for the badge (once, then cached in memda.js, which
  // the service-alert layer also reads). CTM route: read via the panel, never the transport.
  function loadActiveModel() {
    var fetchStatus = hook('fetchSetupStatus');
    if (!fetchStatus) return;
    var remember = hook('rememberActiveModel');
    fetchStatus({ signal: currentSignal() }).then(function(d) {
      if (!isCurrent()) return;
      if (remember) remember(d || null);
      if (d && (d.memda_model || d.memda_provider)) {
        var badge = document.querySelector('.md-model-badge');
        if (!badge && chatHistoryLoaded && !chatHistoryLoading) renderChatUI();
        else if (badge) {
          var label = MODEL_LABELS[d.memda_model] || d.memda_model;
          if (label) badge.textContent = 'via ' + label + ' ↗';
        }
      }
    }).catch(function() { /* expected: the model badge is cosmetic; a failed status read just leaves it unset */ });
  }

  // ── Streaming send ────────────────────────────────────────────────────────

  function isModelCapabilityMissing(err) {
    return !!err && err.status === 412 && err.code === 'MODEL_CAPABILITY_MISSING'
      && Array.isArray(err.alternatives) && err.alternatives.length > 0;
  }

  function canSwitchProviderForTurn(err, body, again) {
    var alt = err.alternatives[0];
    var labels = err.alternatives.map(function(a) { return a.label || a.providerType; });
    var capList = (err.missing || []).join(', ');
    var promptText = 'Current provider "' + (err.currentProvider || 'unknown')
      + '" cannot handle ' + capList + ' attachments.\n\n'
      + 'Switch to ' + labels.join(' / ') + ' for this turn?\n\n'
      + (labels.length > 1 ? '(Will use ' + alt.label + '.)' : '');
    if (!window.confirm(promptText)) {
      throw new Error('Send cancelled — current provider cannot handle ' + capList + ' attachments.');
    }
    // Re-issue with the override + acknowledgement flag.
    return again(Object.assign({}, body, {
      allowAutoModelSwitch: true,
      provider: alt.providerType,
    }));
  }

  // Send chat using SSE streaming for real-time thinking logs
  function _streamChat(message, pendingAttachments, sendId, opts) {
    opts = opts || {};
    chatPendingPermissions.clear();
    chatThinkingState = { isProcessing: true, logs: [], startTime: Date.now(), model: null };
    renderChatUI();
    _startThinkingTimer();

    activeChatController = new AbortController();
    // The thread is the conversation identity: the server writes this turn to
    // `session_id` and ensures the thread row. The client-minted message id is echoed
    // back in 'done' so the optimistic bubble and the durable record share identity.
    var body = { message: message, channel: 'ctm', session_id: currentThreadId() };
    if (opts.clientMessageId) body.clientMessageId = opts.clientMessageId;
    if (pendingAttachments && pendingAttachments.length > 0) {
      body.attachments = pendingAttachments.map(function(a) {
        return {
          type: a.type, name: a.name, filename: a.filename || '', data: a.data || '',
          url: a.url || '', path: a.path || '', mediaType: a.mediaType || '',
        };
      });
    }

    // SSE frames (`done` / `error`) are the transport's business; `onEvent`
    // receives only the progress frames the thinking panel renders. The api is
    // captured now, not per attempt: a turn the user already sent finishes even
    // if the shell swaps this pane out mid-flight.
    var api = currentApi();
    function _doStream(currentBody) {
      if (!api || typeof api.stream !== 'function') {
        return Promise.reject(new Error('Streaming transport is unavailable'));
      }
      return api.stream('/chat?stream=1', currentBody, {
        signal: activeChatController ? activeChatController.signal : undefined,
        onEvent: _handleProgressEvent,
      }).then(function(result) {
        if (!result || !result.reply) {
          _finishStreaming(null);
          return null;
        }
        _finishStreaming(result.reply, result.data || {});
        return result;
      }, function(err) {
        // 412 MODEL_CAPABILITY_MISSING: the current provider cannot take these
        // attachments. Ask, and on a yes re-issue with the override for THIS
        // turn only.
        if (isModelCapabilityMissing(err)) return canSwitchProviderForTurn(err, body, _doStream);
        throw err;
      });
    }

    _maybeRefreshLocationForMessage(message).then(function() {
      return _doStream(body);
    }).catch(function(err) {
      activeChatController = null;
      _stopThinkingTimer();
      chatPendingPermissions.clear();
      chatThinkingState.isProcessing = false;
      if (err.name === 'AbortError') {
        chatThinkingState.logs.push({ icon: '❌', text: 'Cancelled', timestamp: Date.now() });
        renderChatUI();
        return;
      }
      if (err.providerError) {
        _finishStreamingError({
          error: err.message || 'AI provider failed',
          code: err.code || 'AI_PROVIDER_ERROR',
          providerError: err.providerError,
        }, sendId, { serverReceived: true });
        return;
      }
      // Mark this user message as unsynced so it's visibly flagged and survives
      // reloads. The localStorage record stays (cleared only on confirmed success
      // via _finishStreaming with a reply) — on next page load it's merged back
      // into chatHistory with a warning indicator.
      if (sendId) {
        for (var _i = chatHistory.length - 1; _i >= 0; _i--) {
          if (chatHistory[_i]._sendId === sendId) {
            chatHistory[_i]._unsynced = true;
            chatHistory[_i]._error = err.message || 'Failed to get response';
            break;
          }
        }
      }
      chatHistory.push({ role: 'assistant', text: 'Error: ' + (err.message || 'Failed to get response') });
      chatThinkingState = { isProcessing: false, logs: [], startTime: null, model: null };
      renderChatUI();
    });
  }

  function _maybeRefreshLocationForMessage(message) {
    // The location subsystem is the shared module the shell created
    // (public/js/memda/location.js) and handed in as a mount option — the
    // terminal prompt path (memda-session.js) reads the same instance. The
    // conversation only asks it to refresh for this message.
    var location = currentLocation();
    if (!location || typeof location.prepareForMessage !== 'function') return Promise.resolve(null);
    try {
      return Promise.resolve(location.prepareForMessage(message)).catch(function() { return null; });
    } catch (error) {
      return Promise.resolve(null);
    }
  }

  function _markSendUnsynced(sendId, message) {
    if (!sendId) return;
    for (var _i = chatHistory.length - 1; _i >= 0; _i--) {
      if (chatHistory[_i]._sendId === sendId) {
        chatHistory[_i]._unsynced = true;
        chatHistory[_i]._error = message || 'Failed to get response';
        break;
      }
    }
  }

  function _confirmLastUserSend(sendId) {
    // Server confirmed the turn — clear the unsynced record + marker for the
    // most recent user turn that had a sendId.
    if (sendId) _clearUnsynced(sendId);
    for (var _fi = chatHistory.length - 1; _fi >= 0; _fi--) {
      if (chatHistory[_fi].role === 'user' && chatHistory[_fi]._sendId && (!sendId || chatHistory[_fi]._sendId === sendId)) {
        _clearUnsynced(chatHistory[_fi]._sendId);
        delete chatHistory[_fi]._sendId;
        delete chatHistory[_fi]._unsynced;
        delete chatHistory[_fi]._error;
        break;
      }
    }
  }

  function _resetStreamingState() {
    activeChatController = null;
    _stopThinkingTimer();
    chatPendingPermissions.clear();
    chatThinkingState.isProcessing = false;
    chatThinkingState.logs = [];
    chatThinkingState.startTime = null;
    chatThinkingState.model = null;
  }

  function _finishStreaming(reply, echo) {
    _resetStreamingState();
    if (reply) {
      echo = echo || {};
      _confirmLastUserSend();
      // The assistant parents to THIS turn's user message (echo.userMessageId == the
      // optimistic user's uuid == the current head). Stamp the durable assistant uuid
      // (echo.messageId) so a reload dedups by id; graft it and persist the new head.
      var responseParts = (echo.parts || []).slice();
      if (echo.workflowRun && !responseParts.some(function(part) { return String(part.part_type || '') === 'workflow_run'; })) {
        responseParts.push({ part_type: 'workflow_run', title: echo.workflowRun.workflowName || 'Workflow run',
          summary: echo.workflowRun.status || 'running', data: echo.workflowRun });
      }
      if (echo.workflowSuggestion && !responseParts.some(function(part) { return String(part.part_type || '') === 'workflow_suggestion'; })) {
        responseParts.push({ part_type: 'workflow_suggestion', title: echo.workflowSuggestion.workflowName || 'Workflow suggestion',
          summary: 'Run this request as a measured routing workflow.', data: echo.workflowSuggestion });
      }
      var assistantNode = _chatNode({
        role: 'assistant', text: reply,
        uuid: echo.messageId || _newChatMsgId(),
        parts: responseParts,
        context_sources: echo.context_sources,
        stop_reason: echo.stop_reason,
      });
      _appendChatNode(assistantNode);
    }
    renderChatUI();
  }

  function _finishStreamingError(event, sendId, opts) {
    opts = opts || {};
    _resetStreamingState();
    var issue = rememberProviderIssue(event);
    var serverReceived = opts.serverReceived;
    if (issue && issue.type === 'provider_unavailable_local') serverReceived = false;
    var msg = (event && (event.message || event.error)) || 'Failed to get response';
    if (serverReceived) _confirmLastUserSend(sendId);
    else _markSendUnsynced(sendId, issue ? issue.message : msg);
    // An error reply is an optimistic node (client uuid; lost on reload, which is fine).
    var errNode = issue
      ? _chatNode({ role: 'assistant', text: issue.title + ': ' + issue.message, uuid: _newChatMsgId(), _providerError: issue })
      : _chatNode({ role: 'assistant', text: 'Error: ' + msg, uuid: _newChatMsgId() });
    _appendChatNode(errNode);
    renderChatUI();
  }

  // Cancel in-flight chat request (used by double-ESC from input or document)
  function _cancelActiveChat() {
    if (!activeChatController) return false;
    activeChatController.abort();
    activeChatController = null;
    _stopThinkingTimer();
    chatThinkingState.isProcessing = false;
    chatThinkingState.logs.push({ icon: '❌', text: 'Cancelled', timestamp: Date.now() });
    if (chatHistory.length > 0 && chatHistory[chatHistory.length - 1].role === 'user') {
      chatHistory.pop();
    }
    setTimeout(function() {
      chatThinkingState = { isProcessing: false, logs: [], startTime: null, model: null };
      renderChatUI();
    }, 800);
    renderChatUI();
    return true;
  }

  // Document-level double-ESC handler — works even when input isn't focused.
  // Registered per mount (memda.js had it permanently); removed on unmount so a
  // panel that is gone holds no listener.
  function onDocumentKeydown(e) {
    if (e.key !== 'Escape' || !activeChatController) return;
    var now = Date.now();
    if (now - lastEscTime < 400) {
      _cancelActiveChat();
    }
    lastEscTime = now;
  }

  // --- localStorage safety net for failed messages ---
  // If the server rejects/loses a request (body too large, crash, offline, etc.),
  // the user message is never persisted to brain.db — and since chatHistory is
  // loaded fresh from the server on page refresh, the message is gone forever.
  // We save each user message to localStorage BEFORE fetch, and clear it only
  // after the server confirms receipt (stream emits a 'done' event). Unsynced
  // entries are restored on page load and rendered with a ⚠ indicator.
  //
  // We deliberately exclude attachment DATA (base64) from localStorage to stay
  // well under the 5-10MB per-origin quota. Just the text + a note that images
  // were attached is enough — the user can re-paste if they retry.
  var UNSYNCED_KEY_PREFIX = 'memda-unsynced-chat-';
  function _unsyncedKey() { return UNSYNCED_KEY_PREFIX + (currentThreadId() || 'default'); }
  function _loadUnsynced() {
    try { return JSON.parse(localStorage.getItem(_unsyncedKey()) || '[]'); }
    catch { return []; }
  }
  function _saveUnsynced(list) {
    try { localStorage.setItem(_unsyncedKey(), JSON.stringify(list || {})); }
    catch (e) { console.warn('[MEMDA] unsynced save failed:', e && e.message); }
  }
  function _recordUnsynced(id, text, attachmentCount) {
    var list = _loadUnsynced();
    list.push({ id: id, text: text, attachmentCount: attachmentCount || 0, ts: Date.now() });
    _saveUnsynced(list);
  }
  function _clearUnsynced(id) {
    var list = _loadUnsynced().filter(function(x) { return x.id !== id; });
    _saveUnsynced(list);
  }

  // ── Attachments ───────────────────────────────────────────────────────────

  function _chatAttachmentType(file, name) {
    if (String(file && file.type || '').startsWith('image/')) return 'image';
    if ((file && file.type) === 'application/pdf' || /\.pdf$/i.test(name || '')) return 'pdf';
    if (String(file && file.type || '').startsWith('audio/')) return 'audio';
    return 'file';
  }

  function _chatUploadRequestId() {
    return globalThis.crypto && typeof globalThis.crypto.randomUUID === 'function'
      ? globalThis.crypto.randomUUID()
      : 'memda-upload-' + Date.now() + '-' + Math.random().toString(16).slice(2);
  }

  async function _uploadChatAttachment(item) {
    if (!item || !item._blob) return;
    item.status = 'queued';
    item.error = '';
    item.progress = 0;
    MD._renderAttachPreview();
    try {
      var isImage = item.type === 'image';
      var uploadName = item.name || (isImage ? 'image.png' : 'attachment.bin');
      var normalized = null;
      // CTMUploader owns this transport: /api/images and /api/mobile are CTM's
      // own routes (not /api/memda/*), and it already carries the auth token.
      var result = await window.CTMUploader.upload({
        url: isImage
          ? '/api/images/upload?prompt_id=0&defer_row=1&source=memda&filename=' + encodeURIComponent(uploadName)
          : '/api/mobile/attachments/upload?kind=file&filename=' + encodeURIComponent(uploadName),
        method: 'POST',
        headers: { 'Content-Type': item._blob.type || 'application/octet-stream' },
        body: item._blob,
        requestId: item.requestId,
        onChange: function(state) {
          if (chatAttachments.indexOf(item) < 0) return;
          item.status = state.status;
          item.progress = state.progress;
          item.error = state.reason || '';
          MD._renderAttachPreview();
        },
        normalize: isImage ? async function() {
          normalized = window.CTMImage && typeof window.CTMImage.normalizeForProvider === 'function'
            ? await window.CTMImage.normalizeForProvider(item._blob, { filename: uploadName })
            : { blob: item._blob, filename: uploadName, mimeType: item._blob.type || 'image/png' };
          return {
            url: '/api/images/upload?prompt_id=0&defer_row=1&source=memda&filename=' + encodeURIComponent(normalized.filename || uploadName),
            headers: { 'Content-Type': normalized.mimeType || item._blob.type || 'image/png' },
            body: normalized.blob || item._blob,
          };
        } : undefined,
      });
      if (chatAttachments.indexOf(item) < 0) return;
      item.status = 'ready';
      item.progress = 1;
      item.filename = result.filename || result.storedFilename || uploadName;
      item.name = result.originalName || item.name || item.filename;
      item.path = result.path || '';
      item.url = item.type === 'image' && item.filename
        ? '/api/images/file/' + encodeURIComponent(item.filename) : '';
      item.mediaType = result.mimeType || (normalized && normalized.mimeType) || item._blob.type || '';
      delete item._blob;
      MD._renderAttachPreview();
    } catch (err) {
      if (chatAttachments.indexOf(item) < 0) return;
      item.status = 'failed';
      item.error = err && err.message ? err.message : 'Upload failed';
      MD._renderAttachPreview();
    }
  }

  function _renderAttachPreview() {
    var el = document.getElementById('md-attach-preview');
    if (!el) return;
    if (chatAttachments.length === 0) { el.style.display = 'none'; while (el.firstChild) el.removeChild(el.firstChild); return; }
    el.style.display = 'flex';
    // Build preview using DOM API instead of innerHTML + esc(). The esc() function
    // runs DOMPurify.sanitize() which is designed for HTML snippets — running it on
    // multi-MB base64 data URLs causes it to parse megabytes as HTML, creating DOM
    // nodes from binary data, freezing the UI for seconds. DOM API is safe by design:
    // .src on <img> only loads as image, .textContent is auto-escaped.
    while (el.firstChild) el.removeChild(el.firstChild);
    chatAttachments.forEach(function(a, i) {
      var item = document.createElement('div');
      item.className = 'md-attach-item';
      if (a.type === 'image' && a.status === 'ready') {
        var img = document.createElement('img');
        img.className = 'md-attach-thumb';
        if (a.url && a.url.indexOf('/api/images/') === 0) {
          img.src = a.url;
        } else {
          img.alt = 'unsupported source';
        }
        item.appendChild(img);
      } else {
        var span = document.createElement('span');
        span.className = 'md-attach-file-name';
        span.textContent = a.status === 'failed'
          ? 'Failed: ' + (a.error || 'upload failed')
          : (a.status !== 'ready' ? (a.status === 'uploading' && Number.isFinite(a.progress)
            ? 'Uploading ' + Math.round(a.progress * 100) + '%' : a.status) : (a.name || ''));
        item.appendChild(span);
      }
      if (a.status === 'failed' && a._blob) {
        var retry = document.createElement('button');
        retry.className = 'md-attach-retry';
        retry.textContent = 'Retry';
        retry.onclick = function() { MD._retryAttach(i); };
        item.appendChild(retry);
      }
      var btn = document.createElement('button');
      btn.className = 'md-attach-remove';
      btn.textContent = '×';
      btn.onclick = function() { MD._removeAttach(i); };
      item.appendChild(btn);
      el.appendChild(item);
    });
  }

  // ── Export ────────────────────────────────────────────────────────────────

  // Build an array of {userText, assistantText} for selected turns
  function _getSelectedTurns() {
    var turns = [];
    var i = 0, turnIdx = 0;
    while (i < chatHistory.length) {
      var msg = chatHistory[i];
      if (msg.role === 'user') {
        if (chatSelected.has(turnIdx)) {
          var turn = { userText: msg.text, assistantText: null };
          if (i + 1 < chatHistory.length && chatHistory[i + 1].role === 'assistant') {
            turn.assistantText = chatHistory[i + 1].text;
          }
          turns.push(turn);
        }
        if (i + 1 < chatHistory.length && chatHistory[i + 1].role === 'assistant') i++;
        turnIdx++;
      } else {
        if (chatSelected.has(turnIdx)) {
          turns.push({ userText: null, assistantText: msg.text });
        }
        turnIdx++;
      }
      i++;
    }
    return turns;
  }

  function _buildExportContainer(turns) {
    var styles = [
      'body { font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif; background: #1a1a2e; color: #e0e0e0; padding: 24px; max-width: 700px; margin: 0 auto; }',
      '.turn { border-bottom: 1px solid rgba(255,255,255,0.08); padding: 12px 0; }',
      '.turn:last-child { border-bottom: none; }',
      '.role { font-size: 11px; font-weight: 600; text-transform: uppercase; letter-spacing: 0.5px; margin-bottom: 4px; }',
      '.role.user { color: #94a3b8; }',
      '.role.assistant { color: #4ade80; }',
      '.msg { font-size: 13px; line-height: 1.5; }',
      '.msg.assistant { border-left: 2px solid rgba(74,222,128,0.3); padding-left: 12px; margin-left: 2px; }',
      'strong { color: #fff; }',
      'code { background: rgba(255,255,255,0.1); padding: 1px 4px; border-radius: 3px; color: #f0a060; font-size: 12px; }',
      'pre { background: #0d1117; padding: 10px; border-radius: 6px; overflow-x: auto; font-size: 12px; }',
      'blockquote { border-left: 2px solid #3b82f6; padding-left: 10px; color: #9ca3af; margin: 4px 0; }',
      '.header { font-size: 10px; color: #666; margin-bottom: 16px; }',
    ].join('\n');
    var turnHtml = '';
    turns.forEach(function(t) {
      turnHtml += '<div class="turn">';
      if (t.userText) {
        turnHtml += '<div class="role user">You</div>';
        turnHtml += '<div class="msg">' + esc(t.userText).replace(/\n/g, '<br>') + '</div>';
      }
      if (t.assistantText) {
        turnHtml += '<div class="role assistant">MEMDA</div>';
        turnHtml += '<div class="msg assistant">' + renderMarkdown(t.assistantText) + '</div>';
      }
      turnHtml += '</div>';
    });
    var container = document.createElement('div');
    container.style.cssText = 'position:fixed;left:-9999px;top:0;width:700px;background:#1a1a2e;color:#e0e0e0;padding:24px;font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,sans-serif;';
    var headerEl = document.createElement('div');
    headerEl.className = 'header';
    headerEl.textContent = 'MEMDA Chat Export — ' + new Date().toLocaleDateString();
    container.appendChild(headerEl);
    var contentEl = document.createElement('div');
    safeSetHtml(contentEl, turnHtml);
    container.appendChild(contentEl);
    var styleEl = document.createElement('style');
    styleEl.textContent = styles;
    container.appendChild(styleEl);
    container._styles = styles; // stash for fallback
    container._turnHtml = turnHtml;
    return container;
  }

  function _highlightSearchTerms(html, query) {
    if (!query) return html;
    var terms = query.trim().split(/\s+/).filter(Boolean);
    terms.forEach(function(term) {
      var escaped = term.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      // Only match terms that are NOT inside an HTML entity (&...;) or tag (<...>)
      // Split on entities and tags, highlight only the text parts
      html = html.replace(/(&[a-zA-Z]+;|&#\d+;|<[^>]+>)|([^&<]+)/g, function(m, entity, text) {
        if (entity) return entity; // preserve entities and tags unchanged
        return text.replace(new RegExp('(' + escaped + ')', 'gi'), '<mark class="md-search-highlight">$1</mark>');
      });
    });
    return html;
  }

  // ── Dictation ─────────────────────────────────────────────────────────────

  // The chat composer's dictation handle. Re-rendering the chat replaces the
  // whole composer subtree, so the previous attachment is detached first — otherwise
  // each render would leave another mic button (and another recogniser) behind.
  function dictationTransport() {
    var api = currentApi();
    if (api) return api;
    return (typeof window !== 'undefined' && window.MemdaTransport)
      ? window.MemdaTransport.desktop({ base: '' })
      : null;
  }

  function _attachChatDictation(inputEl) {
    if (_chatDictation) { _chatDictation.detach(); _chatDictation = null; }
    if (!inputEl || !window.MemdaDictation) return;
    var slot = document.getElementById('md-chat-mic-slot');
    if (!slot) return;
    _chatDictation = window.MemdaDictation.attach(slot, {
      api: dictationTransport(),
      target: inputEl,
      lang: navigator.language,
    });
  }

  // ── Mount ─────────────────────────────────────────────────────────────────

  var MD = handlerScope();
  MD._navToSetup = navToSetup;
  MD._navToInbox = navToInbox;

  // Every `data-md-call="_x"` the panel renders has to resolve on the shared
  // global object — that is the contract the moved markup keeps.
  MD._renderAttachPreview = _renderAttachPreview;
  MD._retryAttach = function(idx) {
    var item = chatAttachments[idx];
    if (!item || item.status !== 'failed' || !item._blob) return;
    _uploadChatAttachment(item);
  };
  MD._addChatAttachment = function(file, filename) {
    if (!file) return;
    var item = {
      type: _chatAttachmentType(file, filename),
      name: filename || file.name || 'attachment.bin',
      status: 'queued', progress: 0, error: '', requestId: _chatUploadRequestId(), _blob: file,
    };
    chatAttachments.push(item);
    MD._renderAttachPreview();
    _uploadChatAttachment(item);
  };
  MD._removeAttach = function(idx) {
    chatAttachments.splice(idx, 1);
    MD._renderAttachPreview();
  };
  MD._onFileSelect = function(e) {
    var files = e.target.files;
    for (var i = 0; i < files.length; i++) {
      MD._addChatAttachment(files[i], files[i].name);
    }
    e.target.value = ''; // reset so same file can be re-selected
  };
  // Retry a message that failed to sync. The attachment data is gone from
  // localStorage (we only keep text + a count), so the retry sends text-only.
  // User is told about the attachment-dropped caveat via the unsynced indicator.
  MD._retryUnsent = function(idx) {
    var msg = chatHistory[idx];
    if (!msg || msg.role !== 'user') return;
    if (chatThinkingState.isProcessing) return;
    var text = msg.text || '';
    if (!text.trim()) return;
    // Drop the failed entry + any trailing error-only assistant message.
    _clearUnsynced(msg._sendId);
    var removeCount = 1;
    if (chatHistory[idx + 1] && chatHistory[idx + 1].role === 'assistant'
        && /^Error: /.test(chatHistory[idx + 1].text || '')) {
      removeCount = 2;
    }
    chatHistory.splice(idx, removeCount);
    renderChatUI();
    // Re-send as a fresh message (gets a new sendId + localStorage record).
    var sendId = 'send-' + Date.now() + '-' + Math.random().toString(36).slice(2, 8);
    chatHistory.push({ role: 'user', text: text, _sendId: sendId });
    _recordUnsynced(sendId, text, 0);
    _streamChat(text, [], sendId);
  };
  // Discard a failed send entirely — removes it from chatHistory + localStorage.
  MD._discardUnsent = function(idx) {
    var msg = chatHistory[idx];
    if (!msg || msg.role !== 'user') return;
    if (msg._sendId) _clearUnsynced(msg._sendId);
    // Remove the user entry + any trailing error-only assistant message.
    var removeCount = 1;
    if (chatHistory[idx + 1] && chatHistory[idx + 1].role === 'assistant'
        && /^Error: /.test(chatHistory[idx + 1].text || '')) {
      removeCount = 2;
    }
    chatHistory.splice(idx, removeCount);
    renderChatUI();
  };
  MD._sendChat = function() {
    var input = document.getElementById('memda-chat-input');
    if (!input || (!input.value.trim() && chatAttachments.length === 0)) return;
    if (chatThinkingState.isProcessing) return; // prevent double-send
    if (chatAttachments.some(function(a) { return a && a.status !== 'ready'; })) {
      MD._renderAttachPreview();
      showToast('Finish or retry attachment uploads before sending.', '#f00');
      return;
    }

    var message = input.value.trim();
    var sendId = 'send-' + Date.now() + '-' + Math.random().toString(36).slice(2, 8);
    // Mint a stable client id: it becomes the durable jsonl/db uuid (server honors
    // clientMessageId), so the optimistic bubble, the durable record, and the echo share
    // identity. The optimistic user node grafts under the current head (linear append).
    var clientMessageId = _newChatMsgId();
    var msgEntry = _chatNode({ role: 'user', text: message, uuid: clientMessageId, _sendId: sendId });
    if (chatAttachments.length > 0) {
      msgEntry.attachments = chatAttachments.slice();
    }
    _appendChatNode(msgEntry);
    // Persist to localStorage as "unsynced" — cleared when server confirms.
    _recordUnsynced(sendId, message, chatAttachments.length);
    // Add to user message history (most recent first), dedup consecutive
    if (message && (userMessageHistory.length === 0 || userMessageHistory[0] !== message)) {
      userMessageHistory.unshift(message);
    }
    historyIndex = -1;
    draftMessage = '';
    input.value = '';
    var pendingAttachments = chatAttachments.slice();
    chatAttachments = [];

    // Use SSE streaming for real-time thinking logs
    _streamChat(message, pendingAttachments, sendId, { clientMessageId: clientMessageId });
  };
  // ---- Delete one exchange ----
  // Edit-and-branch is gone with the branch tree. Deleting an exchange is
  // still a plain removal: the visible pair goes, and the durable rows for THIS
  // thread go with it so a reload does not resurrect them.
  MD._deleteMessage = function(idx) {
    if (!confirm('Delete this message and its response?')) return;
    var userMsg = chatHistory[idx];
    if (!userMsg || userMsg.role !== 'user') return;
    var assistantText = (idx + 1 < chatHistory.length && chatHistory[idx + 1].role === 'assistant')
      ? chatHistory[idx + 1].text : null;
    var userText = userMsg.text;
    chatHistory.splice(idx, assistantText != null ? 2 : 1);
    renderChatUI();
    apiPost('/chat/delete', {
      session_id: currentThreadId(),
      user_content: userText,
      assistant_content: assistantText,
    }).catch(function(err) {
      console.warn('[MEMDA] Failed to delete from DB:', err);
    });
  };
  // ---- Chat Select & Export ----
  MD._toggleSelectMode = function() {
    chatSelectMode = !chatSelectMode;
    if (!chatSelectMode) chatSelected.clear();
    renderChatUI();
  };
  MD._toggleTurn = function(turnIdx) {
    if (chatSelected.has(turnIdx)) {
      chatSelected.delete(turnIdx);
    } else {
      chatSelected.add(turnIdx);
    }
    // Update just the clicked turn visually — don't re-render (preserves scroll)
    var el = document.querySelector('.md-turn-group[data-turn="' + turnIdx + '"]');
    if (el) {
      el.classList.toggle('md-selected', chatSelected.has(turnIdx));
      var cb = el.querySelector('.md-turn-checkbox');
      if (cb) cb.textContent = chatSelected.has(turnIdx) ? '☑' : '☐';
    }
    // Update the export bar (insert via DOM to preserve scroll)
    var bar = document.querySelector('.md-export-bar');
    if (chatSelected.size > 0 && !bar) {
      var newBar = document.createElement('div');
      newBar.className = 'md-export-bar';
      newBar.textContent = ''; // clear
      var countSpan = document.createElement('span');
      countSpan.className = 'md-export-count';
      countSpan.textContent = chatSelected.size + ' selected';
      newBar.appendChild(countSpan);
      var copyBtn = document.createElement('button');
      copyBtn.className = 'memda-btn';
      copyBtn.textContent = 'Copy as Text';
      copyBtn.onclick = function() { MD._exportAsText(); };
      newBar.appendChild(copyBtn);
      var clipImgBtn = document.createElement('button');
      clipImgBtn.className = 'memda-btn';
      clipImgBtn.textContent = 'Copy as Image';
      clipImgBtn.onclick = function() { MD._copyAsImage(); };
      newBar.appendChild(clipImgBtn);
      var imgBtn = document.createElement('button');
      imgBtn.className = 'memda-btn';
      imgBtn.textContent = 'Save as Image';
      imgBtn.onclick = function() { MD._exportAsImage(); };
      newBar.appendChild(imgBtn);
      var delBtn = document.createElement('button');
      delBtn.className = 'memda-btn danger';
      delBtn.textContent = 'Delete';
      delBtn.onclick = function() { MD._deleteSelected(); };
      newBar.appendChild(delBtn);
      var clearBtn = document.createElement('button');
      clearBtn.className = 'md-chat-search-clear';
      clearBtn.title = 'Clear selection';
      clearBtn.textContent = '×';
      clearBtn.onclick = function() { MD._clearSelection(); };
      newBar.appendChild(clearBtn);
      var searchBar = document.querySelector('.md-chat-search-bar');
      if (searchBar) searchBar.after(newBar);
    } else if (chatSelected.size === 0 && bar) {
      bar.remove();
    } else if (bar) {
      var countEl = bar.querySelector('.md-export-count');
      if (countEl) countEl.textContent = chatSelected.size + ' selected';
    }
  };
  MD._clearSelection = function() {
    chatSelected.clear();
    renderChatUI();
  };
  MD._exportAsText = function() {
    var turns = _getSelectedTurns();
    if (turns.length === 0) return;
    var text = turns.map(function(t) {
      var parts = [];
      if (t.userText) parts.push('**YOU**: ' + t.userText);
      if (t.assistantText) parts.push('**MEMDA**: ' + t.assistantText);
      return parts.join('\n\n');
    }).join('\n\n---\n\n');
    CtmClientPlatform.copyText(text).then((result) => result && result.ok && showToast('Copied ' + turns.length + ' exchange(s) as text', 'var(--accent)')); // One clipboard writer
  };
  MD._copyAsImage = function() {
    var turns = _getSelectedTurns();
    if (turns.length === 0) return;
    var container = _buildExportContainer(turns);
    document.body.appendChild(container);
    if (typeof html2canvas !== 'undefined') {
      html2canvas(container, { backgroundColor: '#1a1a2e', scale: 2 }).then(function(canvas) {
        document.body.removeChild(container);
        canvas.toBlob(function(blob) {
          navigator.clipboard.write([new ClipboardItem({ 'image/png': blob })]).then(function() {
            if (typeof window.toast === 'function') window.toast('Image copied to clipboard', { type: 'success' });
          }).catch(function(e) {
            if (typeof window.toast === 'function') window.toast('Copy failed: ' + e.message, { type: 'error' });
          });
        }, 'image/png');
      });
    } else {
      document.body.removeChild(container);
      if (typeof window.toast === 'function') window.toast('html2canvas not loaded', { type: 'error' });
    }
  };
  MD._buildExportContainer = _buildExportContainer;
  MD._exportAsImage = function() {
    var turns = _getSelectedTurns();
    if (turns.length === 0) return;
    var container = _buildExportContainer(turns);
    document.body.appendChild(container);

    if (typeof html2canvas !== 'undefined') {
      html2canvas(container, { backgroundColor: '#1a1a2e', scale: 2 }).then(function(canvas) {
        document.body.removeChild(container);
        canvas.toBlob(function(blob) {
          var url = URL.createObjectURL(blob);
          var a = document.createElement('a');
          a.href = url;
          a.download = 'memda-chat-' + new Date().toISOString().slice(0, 10) + '.png';
          a.click();
          URL.revokeObjectURL(url);
          showToast('Image saved', 'var(--accent)');
        });
      });
    } else {
      document.body.removeChild(container);
      // Fallback: open styled content in new window for screenshot/print
      var w = window.open('', '_blank', 'width=750,height=600');
      var doc = w.document;
      var styleTag = doc.createElement('style');
      styleTag.textContent = container._styles;
      doc.head.appendChild(styleTag);
      var header = doc.createElement('div');
      header.className = 'header';
      header.textContent = 'MEMDA Chat Export — ' + new Date().toLocaleDateString();
      doc.body.appendChild(header);
      var content = doc.createElement('div');
      safeSetHtml(content, container._turnHtml);
      doc.body.appendChild(content);
      doc.body.style.cssText = 'font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,sans-serif;background:#1a1a2e;color:#e0e0e0;padding:24px;max-width:700px;margin:0 auto;';
      var tipOs = CtmClientPlatform.clientOs(); // The tip is the CLIENT's, not the page's
      showToast('Opened in new window' + (tipOs === 'mac' || tipOs === 'ios' ? ' — Cmd+Shift+4 to screenshot or Cmd+P to print' : (tipOs === 'windows' ? ' — Win+Shift+S to screenshot' : '')), 'var(--accent)', 4000);
    }
  };
  MD._deleteSelected = function() {
    var turns = _getSelectedTurns();
    if (turns.length === 0) return;
    if (!confirm('Delete ' + turns.length + ' message' + (turns.length > 1 ? 's' : '') + '? This cannot be undone.')) return;

    var count = turns.length;
    var tid = currentThreadId();
    var promises = turns.map(function(t) {
      return apiPost('/chat/delete', {
        session_id: tid,
        user_content: t.userText || undefined,
        assistant_content: t.assistantText || undefined,
      });
    });

    Promise.all(promises).then(function() {
      chatSelected.clear();
      chatSelectMode = false;
      // Reload the active thread's history.
      apiGet('/chat/history?session_id=' + encodeURIComponent(tid) + '&limit=200').then(function(result) {
        if (currentThreadId() !== tid) return; // the user moved on — drop the stale reload
        chatHistory = (result.data || []).map(_chatNode).filter(Boolean);
        chatHistoryThread = tid;
        renderChatUI();
        showToast('Deleted ' + count + ' message' + (count > 1 ? 's' : ''));
      });
    }).catch(function(err) {
      showToast('Delete failed: ' + (err.message || 'unknown error'), 'var(--red)');
    });
  };
  // ---- Chat Search ----
  MD._onChatSearch = function(val) {
    chatSearchQuery = val;
    chatSearchDone = false;
    if (_chatSearchTimer) clearTimeout(_chatSearchTimer);
    if (!val.trim()) {
      chatSearchResults = [];
      chatSearchDone = false;
      renderChatUI();
      return;
    }
    // Debounce 300ms
    _chatSearchTimer = setTimeout(function() {
      var q = chatSearchQuery.trim();
      if (!q) return;
      apiGet('/chat/search?q=' + encodeURIComponent(q) + '&limit=50').then(function(data) {
        if (!isCurrent()) return;
        chatSearchResults = data.data || [];
        chatSearchDone = true;
        renderChatUI();
        // Restore focus to search input
        var searchInput = document.getElementById('md-chat-search');
        if (searchInput) {
          searchInput.focus();
          searchInput.selectionStart = searchInput.selectionEnd = searchInput.value.length;
        }
      }).catch(function() {
        if (!isCurrent()) return;
        chatSearchResults = [];
        chatSearchDone = true;
        renderChatUI();
      });
    }, 300);
  };
  MD._clearChatSearch = function() {
    chatSearchQuery = '';
    chatSearchResults = [];
    chatSearchDone = false;
    renderChatUI();
    var searchInput = document.getElementById('md-chat-search');
    if (searchInput) searchInput.focus();
  };

  function mount(pane, ctx, threadId) {
    if (!pane) throw new Error('MemdaChatConversation.mount requires a pane');
    var tid = (threadId == null || threadId === '') ? 'default' : String(threadId);
    _mount = { pane: pane, ctx: ctx || {}, threadId: tid };
    pane.dataset.memdaThreadId = tid;
    // Keep memda.js's `cache.chatSessionId` (the panel's idea of the active
    // thread, used by MD.openChatThread) in step with the mounted thread.
    var setThread = hook('setChatThreadId');
    if (setThread) { try { setThread(tid); } catch (error) { void error; } }

    if (typeof document !== 'undefined' && document.addEventListener) {
      document.addEventListener('keydown', onDocumentKeydown);
    }

    // The one delegated binding for every `[data-md-call]` in the markup
    // (see the note beside `weCall`). Attached to the pane, removed on unmount.
    var onPaneClick = function(event) { dispatchWeCall(pane, event); };
    if (typeof pane.addEventListener === 'function') pane.addEventListener('click', onPaneClick);

    // Fetch the active model for the badge (once, then cached).
    if (!activeModelSnapshot()) loadActiveModel();

    // Load the active thread's history: once per view, and again whenever the
    // selection moves to a different thread. A load still in flight was started by the
    // previous mount, whose ctx.signal the shell aborted before mounting this one.
    if (!chatHistoryLoaded || chatHistoryThread !== tid || chatHistoryLoading) {
      loadHistory(tid);
    } else {
      renderChatUI();
    }

    return {
      unmount: function() {
        if (typeof document !== 'undefined' && document.removeEventListener) {
          document.removeEventListener('keydown', onDocumentKeydown);
        }
        if (typeof pane.removeEventListener === 'function') pane.removeEventListener('click', onPaneClick);
        if (_chatDictation) { _chatDictation.detach(); _chatDictation = null; }
        // An in-flight stream is deliberately NOT aborted: it is the user's own
        // turn, and its reply lands in the module state a later mount re-renders.
        // Every DOM write after the await is already gated on isCurrent(), which
        // this nulling makes false.
        _mount = null;
      },
    };
  }

  // Re-render the mounted conversation (used by the panel-wide pollers in
  // memda.js: provider status, service alerts, dismissals). A no-op when no pane
  // is mounted — the render is gated on the mount's `isCurrent()`.
  function rerender() {
    renderChatUI();
  }

  // Read-only iteration over the loaded history, for the workflow card handlers
  // that stayed in memda.js (they own `/api/models/*`, which is not the
  // transport's `/api/memda` prefix).
  function forEachMessage(fn) {
    if (typeof fn !== 'function') return;
    chatHistory.forEach(fn);
  }

  // The suggestion payload a workflow card was rendered from, keyed by the
  // decision id the card carries. Same reason as forEachMessage: the accept /
  // dismiss POSTs live in memda.js.
  function workflowSuggestion(decisionId) {
    return _workflowSuggestionsById[decisionId] || null;
  }

  return {
    mount: mount,
    rerender: rerender,
    forEachMessage: forEachMessage,
    workflowSuggestion: workflowSuggestion,
    // Test seam: the renderer is otherwise module-private.
    renderChatUI: renderChatUI,
    currentThreadId: currentThreadId,
  };
});
