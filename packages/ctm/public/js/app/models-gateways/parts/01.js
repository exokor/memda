// @split-classic-member v3 packages/ctm/public/js/app/models-gateways.js 1
// @split-classic-source-sha256 3d860356625b233f3a6700f9a0060eb2d604434ddfb67aaf980f940281164dd2
// public/js/app/models-gateways.js — the Gateways section of the Models tab.
// MOVED out of models-tab.js and rewritten as its own section file.
//
// The contract this file implements:
//   * The FACE of a card is name · status · models. Everything else lives in
//     one collapsed <details data-gateway-details> per card; the
//     face-vocabulary guard in tests/models-portkey-ui.test.js enforces it.
//   * Every action reports on its OWN card: no card action may call
//     showModelsPanel, every fetch is checked, and a failure renders inline
//     under the badge instead of vanishing into a toast.
//   * Writes return at once and the card polls itself until the server's
//     resolver settles.
// Deliberately NOT strict mode and deliberately global-scoped: same classic
// script style as the rest of public/js/app/.

var PORTKEY_CARD_PROVIDERS_PREVIEW = 6;

// One fixed problem+remedy sentence per gateway state. `<host>`, `<N>` and
// `<ago>` are the only substitutions; raw error codes never appear here (they
// are Diagnostics). 'unknown' is the Memda-offline read, and the safe one.
var PORTKEY_STATE_COPY = {
  disabled: 'Paused · Enable to use these models',
  resolving: 'Checking the gateway…',
  unchecked: 'Not checked yet · Check',
  needs_data_plane_url: 'Which gateway URL does your team use?',
  credential_rejected: 'Key rejected by the gateway · check the key in Portkey',
  unreachable: "Can't reach <host> · check the URL or your VPN",
  scope_limited: "This key can't list providers · models below are what it could reach; add a provider under Details if one is missing",
  no_models: 'Connected, no models yet · Refresh under Details',
  connected: 'Connected · <N> models · checked <ago>',
  unknown: 'Memda offline · showing last known models',
};

// The live section state, so a single card can be re-rendered (and its
// duplicate-of twin named) without a whole-panel reload.
var _portkeyRenderedGateways = [];

// renderModelGateways REASSIGNS _portkeyRenderedGateways, so an action that
// outlives a section re-render must never hold the old array: every write
// resolves the current list here, at write time.
function _portkeyGatewaysNow() {
  return _portkeyRenderedGateways || [];
}

function _portkeyHostFromUrl(url) {
  try { return new URL(String(url || '')).host || String(url || ''); } catch { return String(url || ''); }
}

function _portkeyGatewayState(gw) {
  var state = String((gw && gw.state) || 'unknown');
  return Object.prototype.hasOwnProperty.call(PORTKEY_STATE_COPY, state) ? state : 'unknown';
}

// hashed-twin providers (Portkey's own separate-credential rows for
// one vendor account) group by (type, name) on the face — rows stay separate,
// only the display merges. Returns an array of member arrays, input order.
function _portkeyGroupProviders(providers) {
  var order = [];
  var byKey = {};
  (providers || []).forEach(function(p) {
    var key = String((p && p.type) || '') + '|' + String((p && p.name) || _providerTypeName(p && p.type) || '');
    if (!byKey[key]) { byKey[key] = []; order.push(key); }
    byKey[key].push(p);
  });
  return order.map(function(key) { return byKey[key]; });
}

// A group's model count is the MAX of its members' counts, never the sum —
// twins are separate integrations with separate allow-lists.
function _portkeyGroupModelCount(members) {
  return (members || []).reduce(function(max, p) {
    return Math.max(max, Number(p && p.model_count) || 0);
  }, 0);
}

// The card total is the same grouped max, summed across
// groups — never a catalog row, never "a row exists", never twin-doubled.
function _portkeyGatewayModelCount(gw) {
  return _portkeyGroupProviders((gw && gw.providers) || []).reduce(function(sum, members) {
    return sum + _portkeyGroupModelCount(members);
  }, 0);
}

function _portkeyStateSentence(gw) {
  var state = _portkeyGatewayState(gw);
  var copy = PORTKEY_STATE_COPY[state];
  if (state === 'connected') {
    var checkedAt = gw && gw.last_checked_at;
    if (!checkedAt) return 'Connected · ' + _portkeyGatewayModelCount(gw) + ' models';
    return copy
      .replace('<N>', String(_portkeyGatewayModelCount(gw)))
      .replace('<ago>', _formatModelSyncTime(checkedAt));
  }
  // A row with no host at all would render "Can't reach  · check …".
  return copy.replace('<host>', String((gw && gw.host) || '') || 'the gateway');
}

// The server's last_error object, verbatim — never reworded, never
// `.slice`d (it may be an object); absent parts are dropped, not printed as "null".
function _portkeyLastErrorText(err) {
  if (!err) return '';
  if (typeof err === 'string') return err;
  if (typeof err !== 'object') return String(err);
  var head = [err.plane, err.status, err.code].filter(function(part) {
    return part !== null && part !== undefined && part !== '';
  }).join(' ');
  var message = err.message ? String(err.message) : '';
  if (head && message) return head + ' — ' + message;
  return head || message;
}

// AB03 on a CONNECTED gateway is a fact about the KEY's scope, not a
// failure of the gateway the card is reporting on.
function _portkeyVisibleLastErrorText(gw) {
  var err = gw && gw.last_error;
  if (_portkeyGatewayState(gw) === 'connected' && err && typeof err === 'object' && err.code === 'AB03') return '';
  return _portkeyLastErrorText(err);
}

// Two rows with the same API key — name the twin so the user can tell which card to delete.
function _portkeyDuplicateNote(gw, gateways) {
  var twinId = gw && gw.duplicate_of;
  if (!twinId) return '';
  var twin = (gateways || _portkeyGatewaysNow()).find(function(other) { return other && other.id === twinId; });
  return 'Same API key as ' + ((twin && twin.label) || twinId);
}

// Nothing to talk to — a paused gateway is not checked, and an unnamed
// state leaves every precondition uncheckable, so Check would be fired blind.
function _portkeyGatewayOpsHidden(gw) {
  var state = _portkeyGatewayState(gw);
  return state === 'disabled' || state === 'unknown';
}

// The resolver's verdicts read as words on the face; their codes stay in Diagnostics.
var PORTKEY_ATTEMPT_VERDICTS = {
  win: 'ok',
  wrong_host: 'wrong host',
  key_rejected: 'key rejected',
  key_limited: 'key limited',
  unreachable: 'unreachable',
};

function _portkeyAttemptVerdict(attempt) {
  var verdict = String((attempt && attempt.verdict) || '');
  return PORTKEY_ATTEMPT_VERDICTS[verdict] || verdict || 'no answer';
}

// The routing policy, in plain words — never a row id, slug or the word
// "policy". `serving` is null offline: nothing renders.
function _portkeyServingSentence(gw) {
  var serving = gw && gw.serving;
  if (!serving) return '';
  var names = function(types) { return (types || []).map(function(t) { return _providerTypeName(t); }).join(', '); };
  if (serving.primary) return 'Serving sessions: ' + names(serving.types) + ' (default)';
  if (serving.types && serving.types.length) return 'Serving sessions: ' + names(serving.types);
  if (serving.fallback_for && serving.fallback_for.length) return 'Fallback for: ' + names(serving.fallback_for);
  return 'Not used by sessions';
}

// How scoped the key is, in the host line's plain-words register — 'unknown' says nothing.
function _portkeyKeyKindPhrase(gw, providerLineCount) {
  var kind = gw && gw.key_kind;
  if (kind === 'scoped') return 'scoped key · 1 provider';
  if (kind === 'workspace') return 'workspace key · ' + (Number(providerLineCount) || 0) + ' provider' + (providerLineCount === 1 ? '' : 's');
  return '';
}

// ---------------------------------------------------------------------------
// Card markup (card face and collapsed details)
// ---------------------------------------------------------------------------

var PORTKEY_BTN_STYLE = 'padding:5px 10px;border-radius:5px;border:1px solid var(--border,#414868);background:transparent;color:var(--fg,#c0caf5);cursor:pointer;font-size:11px;';
var PORTKEY_SMALL_BTN_STYLE = 'padding:4px 8px;border-radius:4px;border:1px solid var(--border,#414868);background:transparent;color:var(--fg,#c0caf5);cursor:pointer;font-size:11px;';
var PORTKEY_INPUT_STYLE = 'font-size:11px;padding:4px 6px;border-radius:4px;border:1px solid var(--border,#414868);background:var(--bg,#1a1b26);color:var(--fg,#c0caf5);';
var PORTKEY_DIM_STYLE = 'font-size:11px;color:var(--fg-dim,#565f89);';
var PORTKEY_ERROR_STYLE = 'font-size:11px;color:#f7768e;margin-top:4px;';

function _portkeyBadgeColor(state) {
  if (state === 'connected') return '#9ece6a';
  if (state === 'resolving') return '#7dcfff';
  if (state === 'disabled' || state === 'unknown' || state === 'unchecked' || state === 'no_models') return 'var(--fg-dim,#565f89)';
  return '#f7768e';
}

function _renderPortkeyGatewayHeader(gw) {
  var state = _portkeyGatewayState(gw);
  var title = escHtml(String(gw.label || gw.name || gw.id || ''));
  var host = gw.host ? escHtml(String(gw.host)) : '';
  var keyKindPhrase = _portkeyKeyKindPhrase(gw, (gw.providers || []).length);
  var hostLine = host + (keyKindPhrase ? (host ? ' · ' : '') + escHtml(keyKindPhrase) : '');
  return '<div style="display:flex;justify-content:space-between;gap:12px;align-items:flex-start;flex-wrap:wrap;">' +
      '<div style="font-size:14px;color:var(--fg,#c0caf5);font-weight:600;">' +
        '<span data-gateway-name>' + title + '</span>' +
        (hostLine ? ' <span data-gateway-host style="font-weight:400;color:var(--fg-dim,#565f89);font-size:12px;">· ' + hostLine + '</span>' : '') +
      '</div>' +
      '<div style="display:flex;gap:6px;flex-wrap:wrap;justify-content:flex-end;">' +
        (_portkeyGatewayOpsHidden(gw) ? '' : '<button data-portkey-action="check" style="' + PORTKEY_BTN_STYLE + '">Check</button>') +
        '<button data-portkey-action="edit" style="' + PORTKEY_BTN_STYLE + '">Edit</button>' +
        (state === 'disabled'
          ? '<button data-portkey-action="enable" style="' + PORTKEY_BTN_STYLE + '">Enable</button>'
          : '<button data-portkey-action="disable" style="' + PORTKEY_BTN_STYLE + '">Disable</button>') +
        '<button data-portkey-action="remove" style="padding:5px 10px;border-radius:5px;border:none;background:transparent;color:#f7768e;cursor:pointer;font-size:11px;">Remove</button>' +
      '</div>' +
    '</div>';
}

function _renderPortkeyGatewayStatus(gw) {
  var state = _portkeyGatewayState(gw);
  var servingSentence = _portkeyServingSentence(gw);
  var html = '<div data-gateway-status style="display:flex;gap:6px;align-items:baseline;font-size:11px;color:var(--fg,#c0caf5);margin-top:6px;">' +
      '<span data-gateway-badge style="color:' + _portkeyBadgeColor(state) + ';">●</span>' +
      '<span data-gateway-state-sentence>' + escHtml(_portkeyStateSentence(gw)) + '</span>' +
    '</div>' +
    (servingSentence
      ? '<div data-gateway-serving style="font-size:11px;color:var(--fg-dim,#565f89);margin-top:2px;">' + escHtml(servingSentence) + '</div>'
      : '');
  if (state === 'needs_data_plane_url') {
    var attempts = (gw.resolution && gw.resolution.attempts) || [];
    html += '<div style="margin-top:8px;display:flex;gap:6px;align-items:center;flex-wrap:wrap;">' +
        '<input data-data-plane-url-input placeholder="https://…/v1" style="flex:1;min-width:200px;' + PORTKEY_INPUT_STYLE + '" />' +
        '<button data-portkey-action="save-url" style="' + PORTKEY_SMALL_BTN_STYLE + '">Save</button>' +
      '</div>' +
      '<div data-gateway-validation style="' + PORTKEY_ERROR_STYLE + 'display:none;"></div>' +
      (attempts.length
        ? '<div data-gateway-tried style="' + PORTKEY_DIM_STYLE + 'margin-top:4px;">Tried: ' + attempts.map(function(attempt) {
            // The attempt carries a full base URL
            // ("https://h1.example/v1"); the card's vocabulary is hosts.
            return escHtml(_portkeyHostFromUrl(attempt.host)) + ' (' + escHtml(_portkeyAttemptVerdict(attempt)) + ')';
          }).join(' · ') + '</div>'
        : '');
  }
  if (gw.action_error) {
    var action = String(gw.action_error.action || 'Action');
    html += '<div data-gateway-action-error style="' + PORTKEY_ERROR_STYLE + '">' +
      escHtml(action.charAt(0).toUpperCase() + action.slice(1)) + ' failed · ' + escHtml(String(gw.action_error.message || '')) +
    '</div>';
  }
  return html;
}

function _renderPortkeySingleProviderRow(provider) {
  var preview = (provider.models_preview || []).map(function(id) { return escHtml(String(id)); }).join(' · ');
  var off = provider.enabled === false || provider.enabled === 0;
  return '<div data-gateway-provider="' + escHtml(String(provider.slug || '')) + '" style="display:flex;gap:10px;align-items:baseline;margin-top:4px;font-size:11px;' +
      (off ? 'opacity:0.55;' : '') + '">' +
      '<span data-provider-name style="min-width:150px;color:var(--fg,#c0caf5);">' +
        escHtml(String(provider.name || _providerTypeName(provider.type) || '')) + ' (' + (Number(provider.model_count) || 0) + ')' +
        (off ? ' <span style="' + PORTKEY_DIM_STYLE + '">(off)</span>' : '') +
      '</span>' +
      '<span data-provider-models style="flex:1;color:var(--fg-dim,#565f89);word-break:break-word;">' + preview + '</span>' +
      (provider.truncated ? '<button data-portkey-show-all="' + escHtml(String(provider.slug || '')) + '" style="' + PORTKEY_SMALL_BTN_STYLE + '">show all</button>' : '') +
      '<span data-provider-error style="' + PORTKEY_ERROR_STYLE + 'display:none;"></span>' +
    '</div>';
}

// Inside a group's disclosure, a member is identified by its SLUG (the
// group's summary line already carries the shared name) — not a second copy
// of the name repeated once per slug.
function _renderPortkeyProviderGroupMemberRow(provider) {
  var preview = (provider.models_preview || []).map(function(id) { return escHtml(String(id)); }).join(' · ');
  var off = provider.enabled === false || provider.enabled === 0;
  return '<div data-gateway-provider="' + escHtml(String(provider.slug || '')) + '" style="display:flex;gap:10px;align-items:baseline;margin-top:4px;font-size:11px;' +
      (off ? 'opacity:0.55;' : '') + '">' +
      '<span data-provider-slug style="min-width:150px;color:var(--fg-dim,#565f89);">' +
        escHtml(String(provider.slug || '')) + ' (' + (Number(provider.model_count) || 0) + ')' +
        (off ? ' <span style="' + PORTKEY_DIM_STYLE + '">(off)</span>' : '') +
      '</span>' +
      '<span data-provider-models style="flex:1;color:var(--fg-dim,#565f89);word-break:break-word;">' + preview + '</span>' +
      (provider.truncated ? '<button data-portkey-show-all="' + escHtml(String(provider.slug || '')) + '" style="' + PORTKEY_SMALL_BTN_STYLE + '">show all</button>' : '') +
      '<span data-provider-error style="' + PORTKEY_ERROR_STYLE + 'display:none;"></span>' +
    '</div>';
}

// A group of >=2 hashed-twin rows renders as ONE labelled line —
// name · "N slugs" · the MAX model count — with every member slug reachable
// inside a nested disclosure.
function _renderPortkeyProviderGroupRow(members) {
  var first = members[0] || {};
  var off = members.every(function(p) { return p && (p.enabled === false || p.enabled === 0); });
  var label = escHtml(String(first.name || _providerTypeName(first.type) || '')) +
    ' · ' + members.length + ' slugs · ' + _portkeyGroupModelCount(members) + ' models';
  return '<details data-gateway-provider-group="' + escHtml(String(first.type || '') + '|' + String(first.name || '')) +
      '" style="margin-top:4px;font-size:11px;' + (off ? 'opacity:0.55;' : '') + '">' +
      '<summary data-provider-group-name style="cursor:pointer;color:var(--fg,#c0caf5);">' + label +
        (off ? ' <span style="' + PORTKEY_DIM_STYLE + '">(off)</span>' : '') +
      '</summary>' +
      '<div style="margin-top:4px;padding-left:12px;">' + members.map(_renderPortkeyProviderGroupMemberRow).join('') + '</div>' +
    '</details>';
}

function _renderPortkeyProviderRow(members) {
  return members.length >= 2 ? _renderPortkeyProviderGroupRow(members) : _renderPortkeySingleProviderRow(members[0]);
}

function _renderPortkeyGatewayModels(gw) {
  var providers = gw.providers || [];
  var state = _portkeyGatewayState(gw);
  if (!providers.length) {
    if (state === 'connected' || state === 'no_models') {
      return '<div data-gateway-models style="margin-top:8px;' + PORTKEY_DIM_STYLE + '">No models listed yet · Refresh under Details</div>';
    }
    return '';
  }
  var groups = _portkeyGroupProviders(providers);
  var expanded = gw.providers_expanded === true;
  var shown = expanded ? groups : groups.slice(0, PORTKEY_CARD_PROVIDERS_PREVIEW);
  var rest = groups.length - shown.length;
  return '<div data-gateway-models style="margin-top:8px;">' +
      shown.map(_renderPortkeyProviderRow).join('') +
      (rest > 0
        ? '<div style="margin-top:4px;"><button data-portkey-show-providers style="' + PORTKEY_SMALL_BTN_STYLE + '">… ' + rest + ' more providers · show all providers</button></div>'
        : '') +
    '</div>';
}

function _renderPortkeyIntegrationsTable(gw) {
  var integrations = gw.integrations || [];
  if (!integrations.length) {
    return '<div style="' + PORTKEY_DIM_STYLE + 'margin-top:8px;">No integrations yet — use Add integration below.</div>';
  }
  var rows = integrations.map(function(item) {
    // last_error may be an object — it goes through the same formatter as
    // the card's own, never through `.slice` on a non-string.
    var errorText = _portkeyLastErrorText(item.last_error);
    var errorCell = errorText
      ? '<span title="' + escHtml(errorText) + '">' + escHtml(errorText.slice(0, 60)) + '</span>'
      : '—';
    return '<tr>' +
      '<td style="padding:3px 6px;font-size:11px;color:var(--fg,#c0caf5);">' + escHtml(String(item.slug || '')) + '</td>' +
      '<td style="padding:3px 6px;' + PORTKEY_DIM_STYLE + '">' + escHtml(_providerTypeName(_modelsProviderType(item))) + '</td>' +
      '<td style="padding:3px 6px;font-size:11px;color:var(--fg,#c0caf5);">' + (Number(item.gateway_model_count) || 0) + '</td>' +
      '<td style="padding:3px 6px;' + PORTKEY_DIM_STYLE + '">' + escHtml(_formatModelSyncTime(item.last_success_at)) + '</td>' +
      '<td style="padding:3px 6px;font-size:11px;color:' + (errorText ? '#f7768e' : 'var(--fg-dim,#565f89)') + ';">' + errorCell + '</td>' +
      '<td style="padding:3px 6px;' + PORTKEY_DIM_STYLE + '">' + escHtml(String(item.route_policy || 'auto')) + '</td>' +
      '<td style="padding:3px 6px;"><button data-remove-integration="' + escHtml(String(item.row_id || '')) + '" style="font-size:10px;color:#f7768e;background:transparent;border:none;cursor:pointer;">Remove</button></td>' +
    '</tr>';
  }).join('');
  return '<table style="width:100%;border-collapse:collapse;margin-top:8px;">' +
      '<thead><tr style="text-align:left;color:var(--fg-dim,#565f89);text-transform:uppercase;font-size:10px;">' +
        '<th style="padding:3px 6px;">Slug</th><th style="padding:3px 6px;">Vendor</th><th style="padding:3px 6px;">Live models</th>' +
        '<th style="padding:3px 6px;">Last verified</th><th style="padding:3px 6px;">Last error</th><th style="padding:3px 6px;">Route policy</th><th></th>' +
      '</tr></thead><tbody>' + rows + '</tbody></table>';
}

function _renderPortkeyDiagnostics(gw) {
  var lastErrorText = _portkeyVisibleLastErrorText(gw);
  var attempts = (gw.resolution && gw.resolution.attempts) || [];
  var attemptRows = attempts.map(function(attempt) {
    return '<tr>' +
      ['host', 'verdict', 'status', 'code', 'ms', 'at'].map(function(field) {
        var value = attempt[field];
        return '<td style="padding:2px 6px;' + PORTKEY_DIM_STYLE + '">' + escHtml(value === null || value === undefined ? '—' : String(value)) + '</td>';
      }).join('') +
    '</tr>';
  }).join('');
  return '<div data-gateway-diagnostics style="margin-top:10px;">' +
      '<div style="color:var(--fg-dim,#565f89);text-transform:uppercase;font-size:10px;">Diagnostics</div>' +
      (lastErrorText ? '<div data-gateway-last-error style="font-size:11px;color:#f7768e;margin-top:4px;">' + escHtml(lastErrorText) + '</div>' : '') +
      (attemptRows
        ? '<table style="width:100%;border-collapse:collapse;margin-top:4px;">' +
            '<thead><tr style="text-align:left;color:var(--fg-dim,#565f89);text-transform:uppercase;font-size:10px;">' +
              '<th style="padding:2px 6px;">Host</th><th style="padding:2px 6px;">Verdict</th><th style="padding:2px 6px;">Status</th>' +
              '<th style="padding:2px 6px;">Code</th><th style="padding:2px 6px;">ms</th><th style="padding:2px 6px;">At</th>' +
            '</tr></thead><tbody>' + attemptRows + '</tbody></table>'
        : '') +
      '<button data-copy-diagnostics style="' + PORTKEY_SMALL_BTN_STYLE + 'margin-top:6px;">Copy diagnostics</button>' +
    '</div>';
}

function _renderPortkeyGatewayDetails(gw, gateways) {
  var controlPlaneLabel = _portkeyHostFromUrl(gw.control_plane_url);
  var duplicateNote = _portkeyDuplicateNote(gw, gateways);
  return '<details data-gateway-details style="margin-top:10px;">' +
      '<summary style="' + PORTKEY_DIM_STYLE + 'cursor:pointer;">Details</summary>' +
      (controlPlaneLabel ? '<div style="' + PORTKEY_DIM_STYLE + 'margin-top:6px;">Control plane: ' + escHtml(controlPlaneLabel) + '</div>' : '') +
      (duplicateNote ? '<div data-gateway-duplicate style="font-size:11px;color:#e0af68;margin-top:4px;">' + escHtml(duplicateNote) + '</div>' : '') +
      _renderPortkeyIntegrationsTable(gw) +
      '<form data-add-integration-form style="display:flex;gap:6px;align-items:center;flex-wrap:wrap;margin-top:8px;">' +
        '<input data-integration-slug placeholder="slug (e.g. openai-marketplace)" style="' + PORTKEY_INPUT_STYLE + '" />' +
        '<select data-integration-type style="' + PORTKEY_INPUT_STYLE + '">' +
          '<option value="">Auto-detect vendor</option>' +
          ['anthropic', 'openai', 'google', 'deepseek', 'moonshot', 'zai'].map(function(t) {
            return '<option value="' + t + '">' + escHtml(_providerTypeName(t)) + '</option>';
          }).join('') +
        '</select>' +
        '<button type="submit" style="' + PORTKEY_SMALL_BTN_STYLE + '">Add integration</button>' +
        '<button type="button" data-portkey-action="refresh" style="' + PORTKEY_SMALL_BTN_STYLE + '">Refresh models</button>' +
      '</form>' +
      '<div data-integration-validation style="' + PORTKEY_ERROR_STYLE + 'display:none;"></div>' +
      _renderPortkeyDiagnostics(gw) +
    '</details>';
}

// Face = name · status · models; every other fact is inside the one
// <details data-gateway-details> element.
function _renderPortkeyGatewayCard(gw, gateways) {
  return '<div data-portkey-gateway-card="' + escHtml(String(gw.id || '')) + '" style="border:1px solid var(--border,#414868);background:var(--bg-card,#24283b);border-radius:8px;padding:12px;margin-bottom:10px;">' +
    _renderPortkeyGatewayHeader(gw) +
    _renderPortkeyGatewayStatus(gw) +
    _renderPortkeyGatewayModels(gw) +
    _renderPortkeyGatewayDetails(gw, gateways) +
  '</div>';
}

// The ONLY post-action render: replaces one card's contents in place so a
// whole-panel reload can never throw away what the user just asked for.
function _rerenderPortkeyGatewayCard(card, gw, gateways) {
  if (!card || !gw) return;
  var list = gateways || _portkeyGatewaysNow();
  var index = list.findIndex(function(other) { return other && other.id === gw.id; });
  if (index >= 0) list[index] = gw;
  var holder = document.createElement('div');
  holder.innerHTML = DOMPurify.sanitize(_renderPortkeyGatewayCard(gw, list), PORTKEY_GATEWAY_SANITIZE);
  var fresh = holder.firstElementChild;
  if (!fresh) return;
  card.innerHTML = fresh.innerHTML;
  _wirePortkeyGatewayCard(card, gw);
  // The re-render just installed a fresh, ENABLED set of buttons; a card still
  // running an action (a 60 s poll re-renders per answer) must not hand them
  // back. `_portkeyCardIsBusy` reads the module-level busy map too,
  // so a card the section re-rendered mid-action is still recognised here.
  if (_portkeyCardIsBusy(card)) { _portkeyRestoreCardBusy(card); _portkeyDisableCardButtons(card, true); }
}

function _portkeyCardById(gatewayId) {
  var section = document.getElementById('models-gateways-section');
  if (!section) return null;
  return section.querySelector('[data-portkey-gateway-card="' + CSS.escape(String(gatewayId)) + '"]');
}

function _portkeyGatewayById(gatewayId) {
  return _portkeyGatewaysNow().find(function(gw) { return gw && gw.id === gatewayId; }) || null;
}

// ---------------------------------------------------------------------------
// -- card actions begin --
// One runner for every card action. No function between these markers may
// call showModelsPanel (source guard) and every request goes through
// _portkeyFetchJson, which checks res.ok / data.ok / data.error exactly once.
// ---------------------------------------------------------------------------

async function _portkeyFetchJson(url, options) {
  var res = await fetch(url, options || {});
  var data = await res.json().catch(function() { return {}; });
  if (!res.ok || data.ok === false || data.error) {
    // A partial Refresh answers 207 with
    // `{ ok:false, errors:[{gateway_id, code, error}] }` and no top-level
    // `error`, so the card used to say only "Refresh failed · HTTP 207".
    // The per-integration reason is the whole point of the message.
    var first = Array.isArray(data.errors) ? data.errors[0] : null;
    var firstText = first ? String(first.error || first.message || '') : '';
    throw new Error(String(data.error || data.message || firstText || ('HTTP ' + res.status)));
  }
  return { ok: true, data: data };
}

function _portkeyJsonPost(body) {
  return { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body || {}) };
}

function getPortkeyGateway(gatewayId) {
  return _portkeyFetchJson('/api/models/gateways/portkey/' + encodeURIComponent(gatewayId) + '?token=' + state.token);
}

function listPortkeyGateways() {
  return _portkeyFetchJson('/api/models/gateways?token=' + state.token);
}

// The ONE write path for an existing gateway — the edit dialog, the
// gateway-URL Save and Enable/Disable all PATCH the identity route by row id.
function patchPortkeyGateway(gatewayId, body) {
  return _portkeyFetchJson('/api/models/gateways/portkey/' + encodeURIComponent(gatewayId) + '?token=' + state.token, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body || {}),
  });
}

// 'Check' re-runs the server's resolver; it returns at once and the card
// polls itself until the resolution settles.
function probePortkeyGateway(gatewayId) {
  return _portkeyFetchJson('/api/models/gateways/portkey/' + encodeURIComponent(gatewayId) + '/probe?token=' + state.token, _portkeyJsonPost({}));
}

// 'Refresh models' (was Sync now) — the Details-level fallback.
function syncPortkeyModels(gatewayId) {
  return _portkeyFetchJson('/api/models/portkey/sync?token=' + state.token, _portkeyJsonPost(gatewayId ? { provider_id: gatewayId } : {}));
}

// The manual fallback for a key that cannot list providers — one
// verification call server-side before anything is saved.
function addPortkeyIntegration(gatewayId, slug, type) {
  return _portkeyFetchJson('/api/models/gateways/portkey/integrations?token=' + state.token,
    _portkeyJsonPost({ gatewayId: gatewayId, slug: slug, type: type || undefined }));
}

function removePortkeyIntegration(rowId) {
  return _portkeyFetchJson('/api/models/gateways/portkey/integrations/' + encodeURIComponent(rowId) + '?token=' + state.token, { method: 'DELETE' });
}

// Scoped to ONE gateway: that credential, its own integrations/models/kv only.
function removeOnePortkeyGateway(gatewayId) {
  return _portkeyFetchJson('/api/models/gateways/portkey/' + encodeURIComponent(gatewayId) + '?token=' + state.token, { method: 'DELETE' });
}

function removeAllPortkeyGateways() {
  return _portkeyFetchJson('/api/models/gateways/portkey?token=' + state.token, { method: 'DELETE' });
}

function _portkeyDisableCardButtons(card, disabled) {
  if (!card) return;
  var buttons = card.querySelectorAll('button');
  for (var i = 0; i < buttons.length; i++) buttons[i].disabled = !!disabled;
}

// `data-busy` lives on the card ELEMENT, so a
// whole-section re-render replaces it mid-action with a fresh, ENABLED set of
// buttons and the one-runner-per-card guard stops seeing the action. The busy
// truth lives here (keyed by gateway id, outliving any element); `data-busy` is
// its per-element mirror, and the value is the action name.
var _portkeyBusyGatewayActions = new Map();

function _portkeyCardGatewayId(card) {
  return (card && card.getAttribute && card.getAttribute('data-portkey-gateway-card')) || '';
}

function _portkeySetCardBusy(card, action) {
  if (!card) return;
  var gatewayId = _portkeyCardGatewayId(card);
  if (action) {
    card.dataset.busy = action;
    if (gatewayId) _portkeyBusyGatewayActions.set(gatewayId, action);
  } else {
    delete card.dataset.busy;
    if (gatewayId) _portkeyBusyGatewayActions.delete(gatewayId);
  }
  _portkeyDisableCardButtons(card, !!action);
}

function _portkeyCardIsBusy(card) {
  if (card && card.dataset && card.dataset.busy) return true;
  var gatewayId = _portkeyCardGatewayId(card);
  return !!(gatewayId && _portkeyBusyGatewayActions.has(gatewayId));
}

// Re-apply a still-running action's busy state to a card element that a
// re-render just created.
function _portkeyRestoreCardBusy(card) {
  var gatewayId = _portkeyCardGatewayId(card);
  var action = gatewayId ? _portkeyBusyGatewayActions.get(gatewayId) : '';
  if (!action) return;
  card.dataset.busy = action;
  _portkeyDisableCardButtons(card, true);
}

var PORTKEY_POLL_TIMEOUT_MS = 60000;
// The budget can run out on a gateway the server is still resolving; the
// card says so instead of sitting on 'Checking the gateway…' forever.
var PORTKEY_POLL_TIMEOUT_MESSAGE = 'Still checking after 60 s · press Check to retry';
// Whatever started it, a failure DURING the poll is the server's resolution,
// not the write that kicked it off — so the line names Check.
var PORTKEY_POLL_PHASE_ACTION = 'check';

// GET …/portkey/:id every intervalMs until the server's resolution has
// settled or the budget runs out; each payload re-renders the card.
async function pollPortkeyGatewayUntilSettled(gatewayId, options) {
  options = options || {};
  var intervalMs = options.intervalMs || 2000;
  var timeoutMs = options.timeoutMs === undefined ? PORTKEY_POLL_TIMEOUT_MS : options.timeoutMs;
  var deadline = Date.now() + timeoutMs;
  var last = null;
  while (Date.now() < deadline) {
    await new Promise(function(resolve) { setTimeout(resolve, intervalMs); });
    var got = await getPortkeyGateway(gatewayId);
    last = (got.data && got.data.gateway) || last;
    if (last && typeof options.onEach === 'function') options.onEach(last);
    if (!last || _portkeyGatewayState(last) !== 'resolving') break;
  }
  return last;
}

// Busy → await fn() → re-render THIS card with the fresh payload, or with
// {…gw, action_error} on any failure. `options.onSuccess` replaces the
// re-render for actions whose success removes the card.
async function runPortkeyCardAction(card, gw, action, fn, options) {
  options = options || {};
  // One runner per card at a time: a poll can hold the card for a minute, and
  // a second runner's `finally` would clear the first one's busy flag.
  if (_portkeyCardIsBusy(card)) return;
  var phase = action;
  _portkeySetCardBusy(card, action);
  try {
    var r = await fn();
    var payload = (r && r.data) || r || {};
    if (options.onSuccess) {
      options.onSuccess(payload);
      return;
    }
    var fresh = payload.gateway;
    if (!fresh) {
      var got = await getPortkeyGateway(gw.id);
      fresh = (got.data && got.data.gateway) || gw;
    }
    _rerenderPortkeyGatewayCard(card, fresh);
    if (payload.resolution_started || _portkeyGatewayState(fresh) === 'resolving') {
      phase = PORTKEY_POLL_PHASE_ACTION;
      var settled = await pollPortkeyGatewayUntilSettled(gw.id, {
        onEach: function(next) { _rerenderPortkeyGatewayCard(_portkeyCardById(gw.id) || card, next); },
      });
      var last = settled || fresh;
      if (_portkeyGatewayState(last) === 'resolving') {
        _rerenderPortkeyGatewayCard(_portkeyCardById(gw.id) || card, Object.assign({}, last, {
          action_error: { action: phase, message: PORTKEY_POLL_TIMEOUT_MESSAGE },
        }));
      }
    }
  } catch (e) {
    _rerenderPortkeyGatewayCard(_portkeyCardById(gw.id) || card, Object.assign({}, gw, {
      action_error: { action: phase, message: (e && e.message) ? e.message : String(e) },
    }));
  } finally {
    _portkeySetCardBusy(_portkeyCardById(gw.id) || card, null);
  }
}

// Called by the edit dialog after a successful Save: the dialog owns no
// card markup, it just asks the card to refresh itself.
async function refreshPortkeyGatewayCard(gatewayId) {
  var card = _portkeyCardById(gatewayId);
  if (!card) return;
  var gw = _portkeyGatewayById(gatewayId) || { id: gatewayId };
  await runPortkeyCardAction(card, gw, 'refresh', function() { return getPortkeyGateway(gatewayId); });
}

// A dialog-side failure must also land on the card the user is looking at.
function setPortkeyCardActionError(gatewayId, action, message) {
  var card = _portkeyCardById(gatewayId);
  var gw = _portkeyGatewayById(gatewayId);
  if (!card || !gw) return;
  _rerenderPortkeyGatewayCard(card, Object.assign({}, gw, {
    action_error: { action: action, message: String(message || '') },
  }));
}

// A detected credential is read and written server-side — nothing
// round-trips through the browser, not even a masked key. The card that
// results comes from the section's own reload path (its poll included).
async function importDetectedCredential(detectorId) {
  var data;
  try {
    var got = await _portkeyFetchJson('/api/models/gateways/import/' + encodeURIComponent(detectorId) + '?token=' + state.token, _portkeyJsonPost({}));
    data = got.data;
  } catch (e) {
    var message = (e && e.message) ? e.message : String(e);
    if (typeof toast === 'function') toast('Import failed: ' + message, { type: 'error', duration: 5000, key: 'portkey-import-detected-failed' });
    setPortkeyGatewaysSectionError('Import failed · ' + message);
    return;
  }
  var gatewayId = data && data.gateway && data.gateway.id;
  await reloadPortkeyGatewaysSection(gatewayId);
}

// One Import button renders per DETECTED credential; the list is asked
// for once and its answer re-renders the section (no second gateway fetch).
var _portkeyDetectors = null;
function _portkeyLoadDetectors() {
  if (_portkeyDetectors) return;
  _portkeyDetectors = [];
  _portkeyFetchJson('/api/setup/detected-credentials?token=' + state.token).then(function(got) {
    _portkeyDetectors = (got.data && got.data.detectors) || [];
    if (_portkeyDetectors.length) renderModelGateways(_portkeyRenderedGateways);
  }, function() { /* expected: an unreachable detector surface leaves no Import buttons */ });
}

// ---------------------------------------------------------------------------
// -- card actions end --
// ---------------------------------------------------------------------------

var PORTKEY_GATEWAY_SANITIZE = {
  ADD_TAGS: ['details', 'summary'],
  ADD_ATTR: [
    'style', 'class', 'title', 'type', 'disabled', 'open', 'placeholder', 'value',
    'data-add-portkey-gateway', 'data-import-detector-id', 'data-portkey-gateway-card',
    'data-remove-all-portkey-gateways', 'data-gateways-section-error',
    'data-portkey-action', 'data-gateway-details', 'data-gateway-name', 'data-gateway-host',
    'data-gateway-status', 'data-gateway-badge', 'data-gateway-state-sentence', 'data-gateway-serving', 'data-gateway-last-error',
    'data-gateway-action-error', 'data-gateway-validation', 'data-gateway-tried',
    'data-gateway-models', 'data-gateway-provider', 'data-provider-name', 'data-provider-models',
    'data-provider-error', 'data-portkey-show-all', 'data-portkey-show-providers',
    'data-gateway-duplicate', 'data-gateway-diagnostics', 'data-copy-diagnostics',
    'data-data-plane-url-input',
    'data-add-integration-form', 'data-integration-slug', 'data-integration-type',
    'data-integration-validation', 'data-remove-integration',
  ],
};

function _portkeyShowValidation(node, message) {
  if (!node) return;
  node.textContent = message;
  node.style.display = '';
}

// At SECTION level: the dialog paths in
// models-providers.js remove the dialog BEFORE awaiting the section reload /
// card refresh, so a failure in that await has no dialog left to report on.
// It lands here instead of vanishing into an unhandled rejection.
function setPortkeyGatewaysSectionError(message) {
  var el = document.getElementById('models-gateways-section');
  var node = el && el.querySelector('[data-gateways-section-error]');
  _portkeyShowValidation(node, String(message || ''));
}

function _portkeyWireCardActions(card, gw) {
  var buttons = card.querySelectorAll('[data-portkey-action]');
  for (var i = 0; i < buttons.length; i++) {
    (function(btn) {
      var action = btn.getAttribute('data-portkey-action');
      btn.addEventListener('click', function(ev) {
        if (ev && typeof ev.preventDefault === 'function') ev.preventDefault();
        if (action === 'edit') { showAddProviderDialog('', 'portkey', { existing: gw }); return; }
        if (action === 'check') { runPortkeyCardAction(card, gw, 'check', function() { return probePortkeyGateway(gw.id); }); return; }
        if (action === 'enable' || action === 'disable') {
          runPortkeyCardAction(card, gw, action, function() { return patchPortkeyGateway(gw.id, { enabled: action === 'enable' }); });
          return;
        }
        if (action === 'refresh') { runPortkeyCardAction(card, gw, 'refresh', function() { return syncPortkeyModels(gw.id); }); return; }
        if (action === 'save-url') {
          var input = card.querySelector('[data-data-plane-url-input]');
          var url = input && String(input.value || '').trim();
          if (!url) { _portkeyShowValidation(card.querySelector('[data-gateway-validation]'), 'Enter a URL'); return; }
          runPortkeyCardAction(card, gw, 'save', function() { return patchPortkeyGateway(gw.id, { baseUrl: url }); });
          return;
        }
        if (action === 'remove') {
          if (!confirm('Remove the gateway "' + (gw.label || gw.name || gw.id) + '" and its imported models? Other gateways and direct provider API access will remain.')) return;
          runPortkeyCardAction(card, gw, 'remove', function() { return removeOnePortkeyGateway(gw.id); }, {
            onSuccess: function() {
              _portkeyRenderedGateways = (_portkeyRenderedGateways || []).filter(function(other) { return other && other.id !== gw.id; });
              if (card.remove) card.remove();
            },
          });
        }
      });
    })(buttons[i]);
  }
}

function _portkeyWireModelActions(card, gw) {
  var showAllBtns = card.querySelectorAll('[data-portkey-show-all]');
  for (var i = 0; i < showAllBtns.length; i++) {
    (function(btn) {
      btn.addEventListener('click', function() {
        var slug = btn.getAttribute('data-portkey-show-all');
        var provider = (gw.providers || []).find(function(p) { return p && String(p.slug) === slug; }) || {};
        modelsShowIntegrationInCatalog(String(provider.name || slug));
      });
    })(showAllBtns[i]);
  }
  var showProviders = card.querySelector('[data-portkey-show-providers]');
  if (showProviders) {
    showProviders.addEventListener('click', function() {
      _rerenderPortkeyGatewayCard(card, Object.assign({}, gw, { providers_expanded: true }));
    });
  }
}

function _portkeyWireDetailsActions(card, gw) {
  var addForm = card.querySelector('[data-add-integration-form]');
  if (addForm) {
    addForm.addEventListener('submit', function(ev) {
      if (ev && typeof ev.preventDefault === 'function') ev.preventDefault();
      var slugInput = addForm.querySelector('[data-integration-slug]');
      var typeSelect = addForm.querySelector('[data-integration-type]');
      var slug = slugInput && String(slugInput.value || '').trim();
      if (!slug) { _portkeyShowValidation(card.querySelector('[data-integration-validation]'), 'Enter a slug'); return; }
      runPortkeyCardAction(card, gw, 'add', function() {
        return addPortkeyIntegration(gw.id, slug, typeSelect ? typeSelect.value : '');
      });
    });
  }
  var removeIntegrationBtns = card.querySelectorAll('[data-remove-integration]');
  for (var i = 0; i < removeIntegrationBtns.length; i++) {
    (function(btn) {
      btn.addEventListener('click', function() {
        if (!confirm('Remove this integration and its imported models?')) return;
        runPortkeyCardAction(card, gw, 'remove', function() {
          return removePortkeyIntegration(btn.getAttribute('data-remove-integration'));
        });
      });
    })(removeIntegrationBtns[i]);
  }
  var copyBtn = card.querySelector('[data-copy-diagnostics]');
  if (copyBtn) {
    copyBtn.addEventListener('click', function() {
      var block = card.querySelector('[data-gateway-diagnostics]');
      var text = block ? String(block.textContent || '') : '';
      if (navigator && navigator.clipboard && navigator.clipboard.writeText) {
        navigator.clipboard.writeText(text).catch(function() {
          if (typeof toast === 'function') toast('Could not copy diagnostics', { type: 'error', duration: 3500, key: 'portkey-copy-diagnostics-failed' });
        });
      }
    });
  }
}

function _wirePortkeyGatewayCard(card, gw) {
  if (!card || !gw) return;
  _portkeyWireCardActions(card, gw);
  _portkeyWireModelActions(card, gw);
  _portkeyWireDetailsActions(card, gw);
}

function _renderPortkeyGatewaysSectionHtml(list, detectors) {
  return '<section style="margin-bottom:14px;">' +
    '<div style="display:flex;justify-content:space-between;align-items:center;gap:10px;margin-bottom:8px;flex-wrap:wrap;">' +
      '<h2 style="margin:0;font-size:1.05em;color:var(--fg,#c0caf5);">Gateways</h2>' +
      '<div style="display:flex;gap:6px;flex-wrap:wrap;">' +
        '<button data-add-portkey-gateway style="padding:5px 10px;border-radius:5px;border:1px solid var(--border,#414868);background:var(--accent,#7aa2f7);color:#1a1b26;cursor:pointer;font-size:11px;font-weight:600;">Add Portkey gateway</button>' +
        (detectors || []).filter(function(d) { return d && d.detected; }).map(function(d) { return '<button data-import-detector-id="' + escHtml(String(d.id || '')) + '" style="' + PORTKEY_BTN_STYLE + '">Import ' + escHtml(String(d.label || d.id || '')) + '</button>'; }).join('') +
        (list.length ? '<button data-remove-all-portkey-gateways style="padding:5px 10px;border-radius:5px;border:none;background:transparent;color:#f7768e;cursor:pointer;font-size:11px;">Remove all Portkey gateways</button>' : '') +
      '</div>' +
    '</div>' +
    '<div data-gateways-section-error style="' + PORTKEY_ERROR_STYLE + 'display:none;"></div>' +
    (list.length
      ? list.map(function(gw) { return _renderPortkeyGatewayCard(gw, list); }).join('')
      : '<div style="font-size:12px;color:var(--fg-dim,#565f89);border:1px dashed var(--border,#414868);border-radius:8px;padding:12px;">No Portkey gateways configured yet.</div>') +
  '</section>';
}

function renderModelGateways(gateways) {
  var el = document.getElementById('models-gateways-section');
  if (!el) return;
  var list = (gateways || []).filter(function(g) { return g && g.id; });
  _portkeyRenderedGateways = list;
  _portkeyLoadDetectors();
  el.innerHTML = DOMPurify.sanitize(_renderPortkeyGatewaysSectionHtml(list, _portkeyDetectors), PORTKEY_GATEWAY_SANITIZE);
  var addGateway = el.querySelector('[data-add-portkey-gateway]');
  if (addGateway) addGateway.addEventListener('click', function() { showAddProviderDialog('', 'portkey'); });
  var importBtns = el.querySelectorAll('[data-import-detector-id]');
  for (var i = 0; i < importBtns.length; i++) importBtns[i].addEventListener('click', function(ev) { importDetectedCredential(ev.currentTarget.getAttribute('data-import-detector-id')); });
  var removeAllBtn = el.querySelector('[data-remove-all-portkey-gateways]');
  if (removeAllBtn) removeAllBtn.addEventListener('click', _portkeyRemoveAllGateways);
  list.forEach(function(gw) {
    var card = el.querySelector('[data-portkey-gateway-card="' + CSS.escape(gw.id) + '"]');
    if (!card) return;
    _wirePortkeyGatewayCard(card, gw);
    // This element is brand new and its buttons are ENABLED —
    // re-apply the busy state of any action still running on this gateway.
    _portkeyRestoreCardBusy(card);
  });
}

async function _portkeyRemoveAllGateways() {
  if (!confirm('Remove all Portkey gateway connections and their imported models? Direct provider API access will remain.')) return;
  try {
    await removeAllPortkeyGateways();
    var fresh = await listPortkeyGateways();
    renderModelGateways((fresh.data && fresh.data.gateways) || []);
  } catch (e) {
    var message = (e && e.message) ? e.message : String(e);
    if (typeof toast === 'function') toast('Remove all failed: ' + message, { type: 'error', duration: 5000, key: 'portkey-remove-all-failed' });
    setPortkeyGatewaysSectionError('Remove all failed · ' + message);
  }
}

// The Portkey create flow (models-providers.js saveNewProvider) re-renders the
// whole section from a fresh list and lets the new card poll itself.
async function reloadPortkeyGatewaysSection(pollGatewayId) {
  var fresh = await listPortkeyGateways();
  renderModelGateways((fresh.data && fresh.data.gateways) || []);
  if (!pollGatewayId) return;
  var card = _portkeyCardById(pollGatewayId);
  var gw = _portkeyGatewayById(pollGatewayId);
  if (!card || !gw || _portkeyGatewayState(gw) !== 'resolving') return;
  await pollPortkeyGatewayUntilSettled(pollGatewayId, {
    onEach: function(next) { _rerenderPortkeyGatewayCard(_portkeyCardById(pollGatewayId) || card, next); },
  });
}
