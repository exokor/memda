// @split-classic-member v3 packages/ctm/public/js/app/models-tab.js 4
// @split-classic-source-sha256 6921029f98e5476adfa16ded327fd015b0e4b422a477b1fbffeb6378cd7a59b0
async function _loadRouteGroups() {
  var el = document.getElementById('models-route-groups');
  if (el && !_modelsRouteGroupsCache) el.innerHTML = '<div style="padding:14px;color:var(--fg-dim,#565f89);">Loading route groups...</div>';
  try {
    var res = await fetch(_modelsApiUrl('/api/models/route-groups'));
    var data = await res.json().catch(function() { return {}; });
    if (!res.ok) throw new Error(data.error || ('Request failed: ' + res.status));
    _modelsRouteGroupsCache = data.groups || [];
    _renderRouteGroups();
  } catch (e) {
    if (el) el.innerHTML = '<div style="border:1px solid rgba(247,118,142,.45);padding:12px;color:#f7768e;border-radius:8px;">' + escHtml(e.message) + '</div>';
  }
}

function _routeGroupTargetsHtml(group) {
  return (group.targets || []).map(function(target, i) {
    var weight = target.weight != null ? target.weight : 1;
    return '<span style="display:inline-block;margin:0 8px 4px 0;padding:2px 6px;border:1px solid var(--border,#414868);border-radius:4px;font-size:11px;">' +
      (i + 1) + '. ' + escHtml(target.slug || target.rowName || target.provider_row_id) +
      (group.strategy && group.strategy.mode === 'loadbalance' ? ' (w=' + escHtml(String(weight)) + ')' : '') +
      '</span>';
  }).join('');
}

function _routeGroupRowHtml(group, familyIndex) {
  var indent = familyIndex != null ? 'padding-left:24px;' : '';
  var memberAttr = familyIndex != null ? ' data-route-family-member="' + familyIndex + '" data-name="' + escHtml(group.vendorType + '/' + group.modelId) + '"' : '';
  return '<tr' + memberAttr + '>' +
    '<td style="padding:6px 8px;' + indent + '">' + escHtml(group.vendorType) + '/' + escHtml(group.modelId) + '</td>' +
    '<td style="padding:6px 8px;">' + escHtml((group.strategy && group.strategy.mode) || '') + '</td>' +
    '<td style="padding:6px 8px;">' + _routeGroupTargetsHtml(group) + '</td>' +
    '<td style="padding:6px 8px;">' + escHtml(group.source || '') + '</td>' +
    '<td style="padding:6px 8px;"><button type="button" data-route-group-delete="' + escHtml(group.id) + '" style="font-size:11px;">Delete</button></td>' +
    '</tr>';
}

function _routeFamilyRowHtml(family) {
  var isOpen = _modelsRouteFamilyOpen.has(family.key);
  var count = family.groups.length;
  var h = '<tr data-route-family="' + escHtml(family.key) + '">' +
    '<td colspan="5" style="padding:6px 8px;">' +
      '<button type="button" data-route-family-toggle="' + escHtml(family.key) + '" aria-expanded="' + (isOpen ? 'true' : 'false') + '" style="font-size:12px;background:transparent;border:none;color:inherit;cursor:pointer;display:flex;align-items:center;gap:8px;width:100%;text-align:left;padding:0;">' +
        '<span style="transition:transform .2s;display:inline-block;' + (isOpen ? 'transform:rotate(90deg);' : '') + '">▶</span>' +
        '<span>' + escHtml(family.vendorType) + ' · ' + count + ' models · ' + escHtml(family.mode) + '</span>' +
        _routeGroupTargetsHtml({ targets: family.targets, strategy: { mode: family.mode } }) +
      '</button>' +
    '</td></tr>';
  if (isOpen) {
    if (count > 20) {
      h += '<tr data-route-family-filter-row="' + family.index + '"><td colspan="5" style="padding:4px 8px 8px 24px;">' +
        '<input type="text" data-route-family-filter="' + family.index + '" placeholder="Filter models…" style="width:100%;max-width:280px;font-size:11px;padding:4px 6px;" />' +
        '</td></tr>';
    }
    h += family.groups.map(function(g) { return _routeGroupRowHtml(g, family.index); }).join('');
  }
  return h;
}

function _renderRouteGroups() {
  var el = document.getElementById('models-route-groups');
  if (!el) return;
  var groups = _modelsRouteGroupsCache || [];
  if (groups.length === 0) {
    el.innerHTML = '<div style="padding:10px 0;color:var(--fg-dim,#565f89);font-size:12px;">No route groups yet — one is auto-created whenever a model is live under two or more providers of the same gateway.</div>';
    return;
  }
  var partition = _routeGroupFamilies(groups);
  var rows = partition.families.map(_routeFamilyRowHtml).join('') +
    partition.singles.map(function(g) { return _routeGroupRowHtml(g, null); }).join('');
  var h =
    '<div style="font-weight:600;font-size:13px;margin-bottom:8px;">Route groups</div>' +
    '<table style="width:100%;border-collapse:collapse;font-size:12px;">' +
    '<thead><tr style="text-align:left;color:var(--fg-dim,#9aa5ce);">' +
    '<th style="padding:6px 8px;">Model</th><th style="padding:6px 8px;">Strategy</th><th style="padding:6px 8px;">Targets</th><th style="padding:6px 8px;">Source</th><th></th>' +
    '</tr></thead><tbody>' + rows + '</tbody></table>';
  el.innerHTML = DOMPurify.sanitize(h, { ADD_ATTR: ['style', 'data-route-group-delete', 'data-route-family-toggle', 'data-route-family'] });
  el.querySelectorAll('[data-route-group-delete]').forEach(function(btn) {
    btn.onclick = function() {
      fetch(_modelsApiUrl('/api/models/route-groups/' + encodeURIComponent(btn.dataset.routeGroupDelete)), { method: 'DELETE' })
        .then(function() { return _loadRouteGroups(); })
        .catch(function(e) { alert(e.message); });
    };
  });
  el.querySelectorAll('[data-route-family-toggle]').forEach(function(btn) {
    btn.onclick = function() {
      var key = btn.dataset.routeFamilyToggle;
      if (_modelsRouteFamilyOpen.has(key)) _modelsRouteFamilyOpen.delete(key);
      else _modelsRouteFamilyOpen.add(key);
      _renderRouteGroups();
    };
  });
  el.querySelectorAll('[data-route-family-filter]').forEach(function(input) {
    input.oninput = function() {
      var idx = input.dataset.routeFamilyFilter;
      var q = input.value.trim().toLowerCase();
      el.querySelectorAll('[data-route-family-member="' + idx + '"]').forEach(function(row) {
        var name = (row.dataset.name || '').toLowerCase();
        row.style.display = (!q || name.indexOf(q) !== -1) ? '' : 'none';
      });
    };
  });
}

function _routingWorkflowSelected() {
  return _routingWorkflows.find(function(w) { return w.id === _routingWorkflowId; }) || null;
}

function _routingAsk(title, fields, submitLabel) {
  return new Promise(function(resolve) {
    var dialog = document.createElement('dialog');
    dialog.style.cssText = 'width:min(560px,calc(100vw - 24px));border:1px solid var(--border,#414868);border-radius:8px;background:var(--bg-card,#24283b);color:var(--fg,#c0caf5);padding:16px;';
    var form = document.createElement('form'); form.method = 'dialog';
    var heading = document.createElement('h2'); heading.textContent = title; heading.style.cssText = 'font-size:16px;margin:0 0 12px;'; form.appendChild(heading);
    fields.forEach(function(field) {
      var label = document.createElement('label'); label.textContent = field.label; label.style.cssText = 'display:block;font-size:11px;margin:9px 0 4px;color:var(--fg-dim,#9aa5ce);'; form.appendChild(label);
      var control = field.multiline ? document.createElement('textarea') : document.createElement('input');
      control.name = field.name; control.value = field.value || ''; control.required = field.required !== false;
      if (field.multiline) control.rows = field.rows || 8;
      control.style.cssText = 'box-sizing:border-box;width:100%;min-width:0;'; form.appendChild(control);
    });
    var actions = document.createElement('div'); actions.style.cssText = 'display:flex;justify-content:flex-end;gap:8px;margin-top:14px;';
    var cancel = document.createElement('button'); cancel.type = 'button'; cancel.className = 'btn small'; cancel.textContent = 'Cancel'; cancel.onclick = function() { dialog.close('cancel'); };
    var submit = document.createElement('button'); submit.type = 'submit'; submit.className = 'btn small'; submit.textContent = submitLabel || 'Continue'; actions.append(cancel, submit); form.appendChild(actions); dialog.appendChild(form); document.body.appendChild(dialog);
    dialog.addEventListener('close', function() { var result = null; if (dialog.returnValue !== 'cancel') { result = {}; fields.forEach(function(field) { result[field.name] = form.elements[field.name].value; }); } dialog.remove(); resolve(result); }, { once: true });
    dialog.showModal(); var first = form.querySelector('input,textarea'); if (first) first.focus();
  });
}

function _routingConfirm(title, detail, acceptLabel) {
  return new Promise(function(resolve) {
    var dialog = document.createElement('dialog');
    dialog.style.cssText = 'width:min(460px,calc(100vw - 24px));border:1px solid var(--border,#414868);border-radius:8px;background:var(--bg-card,#24283b);color:var(--fg,#c0caf5);padding:16px;';
    var heading = document.createElement('h2'); heading.textContent = title; heading.style.cssText = 'font-size:16px;margin:0 0 8px;';
    var copy = document.createElement('p'); copy.textContent = detail; copy.style.cssText = 'font-size:12px;line-height:1.5;color:var(--fg-dim,#9aa5ce);margin:0;';
    var actions = document.createElement('div'); actions.style.cssText = 'display:flex;justify-content:flex-end;gap:8px;margin-top:14px;';
    var cancel = document.createElement('button'); cancel.type = 'button'; cancel.className = 'btn small'; cancel.textContent = 'Cancel'; cancel.onclick = function() { dialog.close('cancel'); };
    var accept = document.createElement('button'); accept.type = 'button'; accept.className = 'btn small'; accept.textContent = acceptLabel || 'Confirm'; accept.onclick = function() { dialog.close('accept'); };
    actions.append(cancel, accept); dialog.append(heading, copy, actions); document.body.appendChild(dialog);
    dialog.addEventListener('close', function() { var accepted = dialog.returnValue === 'accept'; dialog.remove(); resolve(accepted); }, { once: true });
    dialog.showModal(); accept.focus();
  });
}

function _routingWorkflowPills() {
  return '<div role="tablist" aria-label="Routing views" style="display:flex;gap:4px;margin-bottom:14px;overflow-x:auto;">' +
    [['workflows','Workflows'],['policies','Policies'],['measurements','Measurements'],['helper-rules','Helper rules']].map(function(item) {
      var active = _routingWorkflowPill === item[0];
      return '<button type="button" data-routing-pill="' + item[0] + '" style="padding:7px 12px;border-radius:6px;border:1px solid ' + (active ? 'var(--accent,#7aa2f7)' : 'var(--border,#414868)') + ';background:' + (active ? 'rgba(122,162,247,.16)' : 'transparent') + ';color:' + (active ? '#7aa2f7' : 'var(--fg-dim,#565f89)') + ';font-weight:700;cursor:pointer;white-space:nowrap;">' + item[1] + '</button>';
    }).join('') + '</div>';
}

function _routingWorkflowLibraryMarkup() {
  var cards = _routingWorkflows.map(function(w) {
    var nodes = (w.nodes || []).filter(function(n) { return n.enabled !== false; });
    return '<article data-routing-workflow-card="' + escHtml(w.id) + '" style="border:1px solid var(--border,#414868);border-radius:8px;background:var(--bg-card,#24283b);padding:13px;min-width:0;">' +
      '<div style="display:flex;justify-content:space-between;gap:10px;align-items:flex-start;">' +
        '<div style="min-width:0;"><div style="font-weight:750;color:var(--fg,#c0caf5);font-size:14px;">' + escHtml(w.name) + '</div>' +
        '<div style="color:var(--fg-dim,#565f89);font-size:11px;margin-top:3px;line-height:1.4;">' + escHtml(w.summary) + '</div></div>' +
        '<span style="font-size:10px;color:' + (w.enabled ? '#9ece6a' : '#e0af68') + ';white-space:nowrap;">' + (w.enabled ? 'Enabled' : 'Disabled') + '</span>' +
      '</div>' +
      '<div style="display:flex;gap:6px;flex-wrap:wrap;margin-top:10px;color:var(--fg-dim,#565f89);font-size:10px;"><span>' + nodes.length + ' steps</span><span>v' + w.version + '</span><span>' + escHtml(w.category || 'general') + '</span><span>' + escHtml(w.source) + '</span></div>' +
      '<div style="display:flex;gap:6px;flex-wrap:wrap;margin-top:11px;">' +
        '<button type="button" data-routing-edit="' + escHtml(w.id) + '" class="btn small">Edit</button>' +
        '<button type="button" data-routing-duplicate="' + escHtml(w.id) + '" class="btn small">Duplicate</button>' +
        '<button type="button" data-routing-export="' + escHtml(w.id) + '" class="btn small">Export YAML</button>' +
        '<button type="button" data-routing-dryrun="' + escHtml(w.id) + '" class="btn small">Test match</button>' +
        '<button type="button" data-routing-run="' + escHtml(w.id) + '" class="btn small">Run once</button>' +
      '</div></article>';
  }).join('');
  return '<div style="display:flex;justify-content:space-between;align-items:center;gap:10px;flex-wrap:wrap;margin-bottom:10px;">' +
    '<div><h2 style="font-size:1em;margin:0;color:var(--fg,#c0caf5);">Routing workflows</h2><div style="font-size:11px;color:var(--fg-dim,#565f89);margin-top:3px;">Visible, versioned model routing by workflow step.</div></div>' +
    '<div style="display:flex;gap:6px;"><button type="button" data-routing-new class="btn small">New workflow</button><button type="button" data-routing-import class="btn small">Import YAML</button></div></div>' +
    '<div style="display:grid;grid-template-columns:repeat(auto-fit,minmax(280px,1fr));gap:9px;">' + cards + '</div>';
}

function _routingPolicyArmLabel(policy) {
  if (!policy || policy.type === 'inherit') return 'Inherit';
  if (policy.type === 'pinned') return policy.arm.tier ? ('Tier: ' + policy.arm.tier) : ((policy.arm.provider || '') + ' / ' + (policy.arm.model || ''));
  return policy.type + ' · ' + ((policy.arms || []).length || (policy.shadow ? 2 : 0)) + ' arms';
}

function _routingNodeEffortOptions(node) {
  var policy = node.modelPolicy || { type: 'inherit' };
  var arms = policy.type === 'pinned' ? [policy.arm] : (policy.arms || [policy.serves, policy.shadow]).filter(Boolean);
  var values = _routingEffortValues(arms);
  return '<option value="">Model default</option>' + values.map(function(item) {
    var value = item.value || item; var label = item.label || value;
    return '<option value="' + escHtml(value) + '"' + (node.effort === value ? ' selected' : '') + '>' + escHtml(label) + '</option>';
  }).join('');
}

function _routingModelRows() {
  return (_modelsLastModels || []).filter(function(row) { return row && row.model_id; });
}

function _routingArmModel(arm) {
  if (!arm || !arm.model) return null;
  return _routingModelRows().find(function(row) {
    return row.model_id === arm.model && (!arm.provider || row.provider_type === arm.provider || row.provider_id === arm.provider);
  }) || null;
}

function _routingArmEffortOptions(arm) {
  var values = _routingEffortValues([arm]);
  return '<option value="">Model default</option>' + values.map(function(item) {
    var value = item.value || item; var label = item.label || value;
    return '<option value="' + escHtml(value) + '"' + (arm && arm.effort === value ? ' selected' : '') + '>' + escHtml(label) + '</option>';
  }).join('');
}

function _routingEffortValues(arms) {
  var models = (arms || []).map(_routingArmModel).filter(Boolean);
  if (!models.length) models = _routingModelRows();
  var seen = {};
  return models.reduce(function(all, model) {
    var control = model.reasoning_control;
    if (typeof control === 'string') { try { control = JSON.parse(control); } catch (_) { control = null; } }
    var values = control && control.override_supported && Array.isArray(control.values) ? control.values : [];
    values.forEach(function(item) { var value = item.value || item; if (!seen[value]) { seen[value] = true; all.push(item); } });
    return all;
  }, []);
}

function _routingWorkflowEffortOptions(workflow) {
  var policy = workflow.defaultPolicy || { type: 'inherit' };
  var arms = policy.type === 'pinned' ? [policy.arm] : (policy.arms || [policy.serves, policy.shadow]).filter(Boolean);
  return '<option value="">Model default</option>' + _routingEffortValues(arms).map(function(item) {
    var value = item.value || item; var label = item.label || value;
    return '<option value="' + escHtml(value) + '"' + (workflow.defaultEffort === value ? ' selected' : '') + '>' + escHtml(label) + '</option>';
  }).join('');
}

// One option per catalog row; the picker renders a capped slice of them (modelsCappedOptionsHtml).
// `arm` marks the saved model; the filter handler passes the select's current value instead.
function _routingArmModelOptions(arm, selectedValue) {
  var options = _routingModelRows().map(function(row) {
    var value = String(row.provider_type || row.provider_id || '') + '|' + String(row.model_id || '');
    var selected = selectedValue != null
      ? value === selectedValue
      : !!arm && row.model_id === arm.model && (!arm.provider || row.provider_type === arm.provider || row.provider_id === arm.provider);
    return { value: value, label: (row.display_name || row.model_id) + ' · ' + (row.provider_type || row.provider_id || ''), selected: selected };
  });
  // A saved arm whose model is not in the list (still loading, or gone) stays a pinned, selected option, so editing a sibling never rewrites it.
  var saved = selectedValue != null ? String(selectedValue) : (arm && arm.model ? String(arm.provider || '') + '|' + arm.model : '');
  var cut = saved.indexOf('|');
  if (cut >= 0 && !options.some(function(o) { return o.selected; })) {
    options.unshift({ value: saved, label: saved.slice(cut + 1) + ' · ' + saved.slice(0, cut), selected: true });
  }
  return options;
}

function _routingBindArmModelFilters(root) {
  root.querySelectorAll('[data-arm-field="model-filter"]').forEach(function(input) {
    var select = input.parentNode.querySelector('[data-arm-field="model"]');
    if (select) modelsBindCappedFilter(input, select, function() { return _routingArmModelOptions(null, select.value); });
  });
}

function _routingArmEditor(arm, role, index, options) {
  arm = arm || { tier: 'balanced' }; options = options || {};
  var mode = arm.model ? 'model' : 'tier';
  var tiers = ['utility','fast','balanced','frontier','strong-reasoning','strong-coding'];
  var models = modelsCappedOptionsHtml(_routingArmModelOptions(mode === 'model' ? arm : null), '');
  var savedArm = mode === 'model' ? String(arm.provider || '') + '|' + arm.model : '';
  return '<fieldset data-policy-arm="' + escHtml(role) + '" data-policy-index="' + Number(index || 0) + '" data-arm-saved="' + escHtml(savedArm) + '" style="min-width:0;border:1px solid var(--border,#414868);border-radius:6px;padding:8px;margin-top:7px;">' +
    '<legend style="font-size:10px;color:var(--fg-dim,#565f89);">' + escHtml(options.label || role) + '</legend>' +
    '<div style="display:grid;grid-template-columns:repeat(auto-fit,minmax(110px,1fr));gap:7px;min-width:0;">' +
      '<select data-arm-field="mode" aria-label="Arm source"><option value="tier"' + (mode === 'tier' ? ' selected' : '') + '>Capability tier</option><option value="model"' + (mode === 'model' ? ' selected' : '') + '>Specific model</option></select>' +
      (mode === 'tier' ? '<select data-arm-field="tier" aria-label="Capability tier">' + tiers.map(function(tier) { return '<option' + (tier === (arm.tier || 'balanced') ? ' selected' : '') + '>' + tier + '</option>'; }).join('') + '</select>' : '<div style="min-width:0;display:grid;gap:4px;"><input type="search" data-arm-field="model-filter" placeholder="Type to narrow" aria-label="Filter models" autocomplete="off"><select data-arm-field="model" aria-label="Specific model">' + models + '</select></div>') +
      '<select data-arm-field="effort" aria-label="Arm reasoning effort">' + _routingArmEffortOptions(arm) + '</select>' +
      (options.weight ? '<input data-arm-field="weight" type="number" min="1" max="100" value="' + Math.round(Number(arm.weight || .5) * 100) + '" aria-label="Traffic percent">' : '') +
    '</div></fieldset>';
}

function _routingPolicyEditor(policy) {
  policy = policy || { type: 'inherit' };
  if (policy.type === 'inherit') return '<div data-policy-fields style="font-size:11px;color:var(--fg-dim,#565f89);margin-top:7px;">Uses the workflow default policy.</div>';
  if (policy.type === 'pinned') return '<div data-policy-fields>' + _routingArmEditor(policy.arm, 'arm', 0, { label: 'Pinned model' }) + '</div>';
  if (policy.type === 'split' || policy.type === 'fallback') return '<div data-policy-fields>' + (policy.arms || []).map(function(arm, i) {
    return _routingArmEditor(arm, 'arms', i, { label: (policy.type === 'split' ? 'Traffic arm ' : 'Fallback ') + (i + 1), weight: policy.type === 'split' });
  }).join('') + (policy.type === 'split' ? '<fieldset style="min-width:0;border:1px solid var(--border,#414868);border-radius:6px;padding:8px;margin-top:7px;"><legend style="font-size:10px;color:var(--fg-dim,#565f89);">Guarded tuning</legend><div style="display:grid;grid-template-columns:repeat(auto-fit,minmax(130px,1fr));gap:7px;align-items:end;"><label style="display:flex;gap:6px;align-items:center;font-size:10px;"><input data-policy-auto type="checkbox"' + (policy.auto === true ? ' checked' : '') + '>Automatic tuning</label><label style="display:grid;gap:3px;font-size:9px;color:var(--fg-dim,#565f89);">Latency budget (ms)<input data-policy-latency-budget type="number" min="0" step="100" value="' + Number(policy.latencyBudgetMs || 0) + '"></label><label style="display:grid;gap:3px;font-size:9px;color:var(--fg-dim,#565f89);">Exploration budget (USD)<input data-policy-exploration-budget type="number" min="0" step="0.01" value="' + Number(policy.explorationBudgetUsd || 0) + '"></label></div></fieldset>' : '') + '</div>';
  return '<div data-policy-fields>' + _routingArmEditor(policy.serves, 'serves', 0, { label: 'Serving model' }) + _routingArmEditor(policy.shadow, 'shadow', 0, { label: 'Shadow model' }) +
    '<label style="display:block;font-size:10px;color:var(--fg-dim,#565f89);margin-top:7px;">Shadow sample % <input data-policy-sample type="number" min="0" max="100" value="' + Math.round(Number(policy.sample == null ? .3 : policy.sample) * 100) + '"></label></div>';
}

function _routingReadArm(fieldset) {
  var mode = fieldset.querySelector('[data-arm-field="mode"]').value;
  var arm = {};
  if (mode === 'tier') arm.tier = fieldset.querySelector('[data-arm-field="tier"]').value;
  else {
    // provider|model: a NUL separator did not survive the HTML parser (it became U+FFFD), so the model never split off.
    var value = fieldset.querySelector('[data-arm-field="model"]').value;
    if (value.indexOf('|') < 0) value = fieldset.dataset.armSaved || value; // no usable choice: keep the saved arm
    var cut = value.indexOf('|');
    arm.provider = value.slice(0, cut); arm.model = value.slice(cut + 1);
  }
  var effort = fieldset.querySelector('[data-arm-field="effort"]').value;
  if (effort) arm.effort = effort;
  var weight = fieldset.querySelector('[data-arm-field="weight"]');
  if (weight) arm.weight = Math.max(1, Number(weight.value || 1)) / 100;
  return arm;
}

function _routingReadPolicy(row) {
  var type = row.querySelector('[data-node-field="policy"]').value;
  if (type === 'inherit') return { type: 'inherit' };
  var fields = Array.from(row.querySelectorAll('[data-policy-arm]'));
  if (type === 'pinned') return { type: 'pinned', arm: _routingReadArm(fields[0]) };
  if (type === 'split' || type === 'fallback') {
    var result = { type: type, sticky: type === 'split' ? 'session' : undefined, arms: fields.map(_routingReadArm) };
    if (type === 'split') {
      result.auto = row.querySelector('[data-policy-auto]').checked;
      result.latencyBudgetMs = Math.max(0, Number(row.querySelector('[data-policy-latency-budget]').value || 0));
      result.explorationBudgetUsd = Math.max(0, Number(row.querySelector('[data-policy-exploration-budget]').value || 0));
    }
    return result;
  }
  return { type: 'shadow', serves: _routingReadArm(fields[0]), shadow: _routingReadArm(fields[1]), sample: Math.max(0, Math.min(100, Number(row.querySelector('[data-policy-sample]').value || 0))) / 100 };
}

function _routingSetArmMode(node, fieldset, mode) {
  var role = fieldset.dataset.policyArm; var index = Number(fieldset.dataset.policyIndex || 0);
  var arm = mode === 'model' && _routingModelRows()[0]
    ? { provider: _routingModelRows()[0].provider_type || _routingModelRows()[0].provider_id, model: _routingModelRows()[0].model_id }
    : { tier: 'balanced' };
  if (role === 'arm') node.modelPolicy.arm = arm;
  else if (role === 'arms') node.modelPolicy.arms[index] = Object.assign(arm, node.modelPolicy.type === 'split' ? { weight: node.modelPolicy.arms[index].weight || .5 } : {});
  else node.modelPolicy[role] = arm;
}

function _routingSyncNodeFields(node, row, includePolicy) {
  node.name = row.querySelector('[data-node-field="name"]').value;
  node.runner = row.querySelector('[data-node-field="runner"]').value;
  node.toolMode = row.querySelector('[data-node-field="toolMode"]').value;
  node.gate = row.querySelector('[data-node-field="gate"]').value;
  node.instruction = row.querySelector('[data-node-field="instruction"]').value;
  node.effort = row.querySelector('[data-node-field="effort"]').value || null;
  node.delivery = row.querySelector('[data-node-field="delivery"]').value;
  node.maxAttempts = Math.max(1, Math.min(10, Number(row.querySelector('[data-node-field="maxAttempts"]').value || 2)));
  if (includePolicy !== false) node.modelPolicy = _routingReadPolicy(row);
}

function _routingWorkflowEditorMarkup(w) {
  var nodes = (w.nodes || []).map(function(n, i) {
    var fieldLabel = 'display:grid;gap:3px;min-width:0;font-size:9px;color:var(--fg-dim,#565f89);';
    return '<div data-routing-node="' + i + '" style="border-top:1px solid var(--border,#414868);padding:12px 0;">' +
      '<div style="display:grid;grid-template-columns:repeat(auto-fit,minmax(120px,1fr));gap:8px;">' +
        '<label style="' + fieldLabel + '">Step<input data-node-field="name" value="' + escHtml(n.name) + '" aria-label="Step name" style="min-width:0;"></label>' +
        '<label style="' + fieldLabel + '">Agent<select data-node-field="runner"><option>memda</option><option>codex</option><option>claude</option><option>opencode</option><option>auto</option></select></label>' +
        '<label style="' + fieldLabel + '">Tools<select data-node-field="toolMode" aria-label="Tool mode"><option value="read-only">Read only</option><option value="build">Build</option><option value="review">Review</option></select></label>' +
        '<label style="' + fieldLabel + '">Gate<select data-node-field="gate"><option value="auto">Auto</option><option value="approval">Approval</option><option value="verdict">Verdict</option></select></label>' +
        '<label style="' + fieldLabel + '">Model policy<select data-node-field="policy"><option>inherit</option><option>pinned</option><option>split</option><option>fallback</option><option>shadow</option></select></label>' +
        '<label style="' + fieldLabel + '">Effort<select data-node-field="effort" aria-label="Reasoning effort">' + _routingNodeEffortOptions(n) + '</select></label>' +
        '<label style="' + fieldLabel + '">Delivery<select data-node-field="delivery" aria-label="Delivery"><option value="">No delivery</option><option value="tl-commit-main">TL commit to local main</option></select></label>' +
        '<label style="' + fieldLabel + '">Attempts<input data-node-field="maxAttempts" type="number" min="1" max="10" value="' + Number(n.maxAttempts || 2) + '" aria-label="Maximum attempts"></label>' +
      '</div>' +
      '<textarea data-node-field="instruction" aria-label="Step instruction" rows="2" style="width:100%;margin-top:7px;resize:vertical;">' + escHtml(n.instruction || '') + '</textarea>' +
      _routingPolicyEditor(n.modelPolicy) +
      '<div style="display:flex;justify-content:space-between;gap:8px;align-items:center;margin-top:6px;flex-wrap:wrap;"><span style="font-size:10px;color:var(--fg-dim,#565f89);">' + escHtml(n.phase || 'general') + ' · ' + escHtml(_routingPolicyArmLabel(n.modelPolicy)) + ' · effort ' + escHtml(n.effort || 'model default') + '</span><button type="button" data-node-remove="' + i + '" class="btn small">Remove</button></div>' +
    '</div>';
  }).join('');
  return '<div style="border:1px solid var(--border,#414868);border-radius:8px;background:var(--bg-card,#24283b);padding:14px;">' +
    '<div style="display:flex;justify-content:space-between;gap:8px;align-items:center;margin-bottom:12px;"><button type="button" data-routing-back class="btn small">Back</button><span style="font-size:11px;color:var(--fg-dim,#565f89);">Version ' + (w.version || 1) + '</span></div>' +
    '<label style="display:block;font-size:11px;color:var(--fg-dim,#565f89);margin-bottom:4px;">Name</label><input id="routing-workflow-name" value="' + escHtml(w.name || '') + '" style="width:100%;">' +
    '<label style="display:block;font-size:11px;color:var(--fg-dim,#565f89);margin:10px 0 4px;">Summary used for matching</label><textarea id="routing-workflow-summary" rows="3" style="width:100%;resize:vertical;">' + escHtml(w.summary || '') + '</textarea>' +
    '<div style="display:grid;grid-template-columns:repeat(auto-fit,minmax(150px,1fr));gap:8px;margin-top:9px;"><label style="display:grid;gap:3px;font-size:9px;color:var(--fg-dim,#565f89);min-width:0;">Category<input id="routing-workflow-category" style="width:100%;min-width:0;box-sizing:border-box;" value="' + escHtml(w.category || '') + '" placeholder="Category"></label><label style="display:grid;gap:3px;font-size:9px;color:var(--fg-dim,#565f89);min-width:0;">Default effort<select id="routing-workflow-effort" style="width:100%;min-width:0;box-sizing:border-box;" aria-label="Workflow reasoning effort">' + _routingWorkflowEffortOptions(w) + '</select></label><label style="display:grid;gap:3px;font-size:9px;color:var(--fg-dim,#565f89);min-width:0;">Shadow budget (USD)<input id="routing-workflow-shadow-budget" style="width:100%;min-width:0;box-sizing:border-box;" type="number" min="0" step="0.01" value="' + Number(w.shadowBudgetUsd || 0) + '" aria-label="Monthly shadow budget in dollars" placeholder="Shadow budget USD"></label><label style="display:grid;gap:3px;font-size:9px;color:var(--fg-dim,#565f89);min-width:0;">Bandit cost penalty<input id="routing-workflow-bandit-cost" style="width:100%;min-width:0;box-sizing:border-box;" type="number" min="0" step="0.01" value="' + Number(w.banditCostLambda || 0) + '" aria-label="Workflow bandit cost penalty"></label></div>' +
    '<div data-routing-default-policy style="border-top:1px solid var(--border,#414868);margin-top:12px;padding-top:10px;"><div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap;"><strong style="font-size:12px;">Workflow default policy</strong><select data-node-field="policy"><option>inherit</option><option>pinned</option><option>split</option><option>fallback</option><option>shadow</option></select></div>' + _routingPolicyEditor(w.defaultPolicy) + '</div>' +
    '<div style="margin-top:12px;"><strong style="font-size:12px;">Steps</strong>' + nodes + '<button type="button" data-node-add class="btn small" style="margin-top:8px;">Add step</button></div>' +
    '<div style="display:flex;justify-content:flex-end;gap:7px;margin-top:14px;"><button type="button" data-routing-editor-test class="btn small">Dry-run match</button><button type="button" data-routing-save class="btn small" style="background:var(--accent,#7aa2f7);color:#1a1b26;">Save</button></div>' +
    '<div id="routing-workflow-result" style="margin-top:10px;"></div></div>';
}

function _routingMeasurementsMarkup() {
  var w = _routingWorkflowSelected() || _routingWorkflows[0];
  if (!w) return '<div>No workflows available.</div>';
  var selector = '<select data-routing-measure-workflow>' + _routingWorkflows.map(function(item) { return '<option value="' + escHtml(item.id) + '"' + (item.id === w.id ? ' selected' : '') + '>' + escHtml(item.name) + '</option>'; }).join('') + '</select>';
  if (!_routingWorkflowInsights) return '<div style="display:flex;gap:8px;align-items:center;">' + selector + '<button type="button" data-routing-load-measure class="btn small">Load measurements</button></div>';
  var rows = (_routingWorkflowInsights.cells || []).map(function(c) {
    var ci = c.quality == null ? '-' : (c.quality.toFixed(2) + ' [' + c.ciLow.toFixed(2) + ', ' + c.ciHigh.toFixed(2) + ']');
    return '<tr style="opacity:' + (c.collecting ? '.58' : '1') + ';"><td>' + escHtml(c.nodeId) + '</td><td>' + escHtml(c.modelId + ' · ' + c.effort) + '</td><td>' + c.n + (c.collecting ? ' · collecting' : '') + '</td><td>' + ci + '</td><td>' + escHtml((c.scoringMethods || []).join(', ') || '-') + '</td><td>' + (c.p50LatencyMs == null ? '-' : Math.round(c.p50LatencyMs) + 'ms') + '</td><td>' + (c.tokensPerSecond == null ? '-' : c.tokensPerSecond.toFixed(1)) + '</td><td>' + (c.costPerRun == null ? '-' : '$' + c.costPerRun.toFixed(3)) + '</td><td>' + (c.costPerMillionTokens == null ? '-' : '$' + c.costPerMillionTokens.toFixed(2)) + '</td></tr>';
  }).join('');
  var suggestions = _routingWorkflowSuggestions.map(function(s) { var actions=s.status==='pending'?'<button class="btn small" data-suggestion-action="apply" data-suggestion-id="'+escHtml(s.id)+'">Apply 25% split</button> <button class="btn small" data-suggestion-action="shadow" data-suggestion-id="'+escHtml(s.id)+'">Shadow first</button> <button class="btn small" data-suggestion-action="dismiss" data-suggestion-id="'+escHtml(s.id)+'">Dismiss</button>':(s.status==='applied'?'<button class="btn small" data-suggestion-action="revert" data-suggestion-id="'+escHtml(s.id)+'">Revert</button>':'');return '<div style="border-top:1px solid var(--border,#414868);padding:9px 0;"><strong style="font-size:12px;">' + escHtml(s.title) + '</strong><span style="font-size:10px;margin-left:6px;color:var(--fg-dim,#565f89);">'+escHtml(s.status)+'</span><div style="font-size:11px;color:var(--fg-dim,#565f89);margin:3px 0 7px;">' + escHtml(s.rationale) + '</div>'+actions+'</div>'; }).join('');
  var runExplorer = (_routingWorkflowInsights.runs || []).map(function(run) { var active=['succeeded','failed','partial','cancelled'].indexOf(run.status)<0;var nodeRows=(run.nodes||[]).map(function(node){return '<tr><td>'+escHtml(node.node_id)+'</td><td>'+escHtml((node.model_id||'-')+' · '+(node.reasoning_effort||'default'))+'</td><td>'+escHtml(node.status)+'</td><td style="max-width:360px;overflow-wrap:anywhere;">'+escHtml(node.output_digest||'')+'</td><td><button class="btn small" title="Helpful" data-run-rating="1" data-run-id="'+escHtml(run.run_id)+'" data-run-node="'+escHtml(node.node_id)+'" data-run-attempt="'+Number(node.attempt||1)+'">+</button> <button class="btn small" title="Not helpful" data-run-rating="-1" data-run-id="'+escHtml(run.run_id)+'" data-run-node="'+escHtml(node.node_id)+'" data-run-attempt="'+Number(node.attempt||1)+'">-</button></td></tr>';}).join('');var controls='';if(run.waiting_for==='pin-consent')controls='<button class="btn small" data-run-control="decide" data-run-id="'+escHtml(run.run_id)+'" data-run-type="pin-consent" data-run-choice="keep-pin">Keep session model</button> <button class="btn small" data-run-control="decide" data-run-id="'+escHtml(run.run_id)+'" data-run-type="pin-consent" data-run-choice="use-workflow">Use workflow models</button>';else if(run.waiting_for)controls='<button class="btn small" data-run-control="decide" data-run-id="'+escHtml(run.run_id)+'" data-run-type="'+escHtml(run.waiting_for)+'" data-run-choice="approve">Approve</button> <button class="btn small" data-run-control="decide" data-run-id="'+escHtml(run.run_id)+'" data-run-type="'+escHtml(run.waiting_for)+'" data-run-choice="decline">Decline</button>';if(active)controls+=' <button class="btn small" data-run-control="retry" data-run-id="'+escHtml(run.run_id)+'" data-run-node="'+escHtml(run.current_node||'')+'">Retry step</button> <button class="btn small" data-run-control="skip" data-run-id="'+escHtml(run.run_id)+'" data-run-node="'+escHtml(run.current_node||'')+'">Skip step</button> <button class="btn small" data-run-control="abort" data-run-id="'+escHtml(run.run_id)+'">Abort</button>';return '<details style="border-top:1px solid var(--border,#414868);padding:8px 0;"><summary style="cursor:pointer;font-size:11px;overflow-wrap:anywhere;"><strong>'+escHtml(run.status)+'</strong> · '+escHtml(run.prompt_excerpt||run.run_id)+' · '+escHtml(run.started_at||'')+'</summary>'+(controls?'<div style="display:flex;gap:6px;flex-wrap:wrap;margin-top:7px;">'+controls+'</div>':'')+'<div style="overflow-x:auto;margin-top:7px;"><table style="width:100%;font-size:10px;"><thead><tr><th>Node</th><th>Arm</th><th>Status</th><th>Output</th><th>Rating</th></tr></thead><tbody>'+nodeRows+'</tbody></table></div></details>';}).join('');
  var audit = _routingSuggestionHistory.slice(0,10).map(function(event){return '<div style="font-size:10px;color:var(--fg-dim,#565f89);">'+escHtml(event.created_at||'')+' · '+escHtml(event.action||'')+' · '+escHtml(event.node_id||'')+'</div>';}).join('');
  var funnel = _routingWorkflowInsights.funnel || {};
  var launch = _routingLaunchState || { mode:'suggest',accepted:0,dismissed:0,decisions:0,precision:0,minObservations:20,precisionThreshold:.9,ready:false };
  var launchAutoDisabled = !launch.ready && launch.mode !== 'auto';
  var launchPanel = '<div style="border:1px solid var(--border,#414868);border-radius:6px;padding:10px;margin-bottom:12px;display:flex;justify-content:space-between;gap:10px;align-items:center;flex-wrap:wrap;"><div><strong style="font-size:12px;">Workflow entry</strong><div style="font-size:10px;color:var(--fg-dim,#565f89);margin-top:3px;">'+Number(launch.accepted||0)+' accepted · '+Number(launch.dismissed||0)+' dismissed · '+Math.round(Number(launch.precision||0)*100)+'% precision</div></div><label style="display:grid;gap:3px;font-size:9px;color:var(--fg-dim,#565f89);">Mode<select data-routing-launch-mode aria-label="Workflow entry mode"><option value="suggest"'+(launch.mode==='suggest'?' selected':'')+'>Suggest only</option><option value="auto"'+(launch.mode==='auto'?' selected':'')+(launchAutoDisabled?' disabled':'')+'>Automatic</option></select></label></div>';
  var banditAudit = _routingBanditHistory.slice(0,10).map(function(event){return '<div style="font-size:10px;color:var(--fg-dim,#565f89);">'+escHtml(event.created_at||'')+' · '+escHtml(event.action||'')+' · '+escHtml(event.node_id||'')+'</div>';}).join('');
  var readiness = _routingBanditReadiness || {phaseBLiveDays:0,minimumPhaseBDays:28,propensityVerified:false,implicitSignalsVerified:false,ipsSanityChecked:false,ready:false,reviewedBy:''};
  var readinessPanel = '<div style="border:1px solid var(--border,#414868);border-radius:6px;padding:9px;margin-top:9px;"><div style="display:flex;justify-content:space-between;gap:8px;align-items:center;flex-wrap:wrap;"><strong style="font-size:11px;">'+(readiness.ready?'Phase C ready':'Phase C entry gate')+'</strong><span style="font-size:10px;color:var(--fg-dim,#565f89);">Phase B: '+Number(readiness.phaseBLiveDays||0)+' / '+Number(readiness.minimumPhaseBDays||28)+' days</span></div><div style="display:flex;gap:12px;flex-wrap:wrap;margin-top:7px;font-size:10px;"><label><input type="checkbox" data-bandit-readiness="propensity"'+(readiness.propensityVerified?' checked':'')+'> Propensity verified</label><label><input type="checkbox" data-bandit-readiness="signals"'+(readiness.implicitSignalsVerified?' checked':'')+'> Signals verified</label><label><input type="checkbox" data-bandit-readiness="ips"'+(readiness.ipsSanityChecked?' checked':'')+'> IPS sanity checked</label><button class="btn small" data-routing-bandit-readiness-save>Save review</button></div>'+(readiness.reviewedBy?'<div style="font-size:9px;color:var(--fg-dim,#565f89);margin-top:5px;">Reviewed by '+escHtml(readiness.reviewedBy)+'</div>':'')+'</div>';
  var banditPanel = '<div style="border-top:1px solid var(--border,#414868);padding-top:12px;margin-top:14px;"><div style="display:flex;justify-content:space-between;gap:8px;align-items:center;flex-wrap:wrap;"><strong style="font-size:12px;">Guarded tuning</strong><div><button class="btn small" data-routing-bandit-preview>Preview</button> <button class="btn small" data-routing-bandit-apply>Apply eligible changes</button></div></div>'+readinessPanel+'<div id="routing-bandit-result" style="font-size:10px;color:var(--fg-dim,#565f89);margin-top:6px;"></div>'+(banditAudit?'<div style="margin-top:7px;">'+banditAudit+'</div>':'<div style="font-size:11px;color:var(--fg-dim,#565f89);margin-top:5px;">No tuning decisions yet.</div>')+'</div>';
  return '<div style="display:flex;justify-content:space-between;gap:8px;align-items:center;flex-wrap:wrap;margin-bottom:10px;">' + selector + '<div><button class="btn small" data-routing-load-measure>Refresh</button> <button class="btn small" data-routing-refresh-suggestions>Generate suggestions</button></div></div>' +
    launchPanel +
    '<div style="display:flex;gap:12px;flex-wrap:wrap;font-size:11px;margin-bottom:10px;"><span>Matched <strong>'+Number(funnel.matched||0)+'</strong></span><span>Entered <strong>'+Number(funnel.entered||0)+'</strong></span><span>Approved <strong>'+Number(funnel.approved||0)+'</strong></span><span>Completed <strong>'+Number(funnel.completed||0)+'</strong></span></div>' +
    '<div style="overflow-x:auto;"><table style="width:100%;border-collapse:collapse;font-size:11px;"><thead><tr><th>Node</th><th>Model · effort</th><th>Runs</th><th>Quality 95% CI</th><th>Scoring</th><th>p50</th><th>tok/s</th><th>$/run</th><th>$/Mtok</th></tr></thead><tbody>' + (rows || '<tr><td colspan="9">No measured node runs yet.</td></tr>') + '</tbody></table></div>' +
    '<div style="margin-top:14px;"><strong style="font-size:12px;">Run explorer</strong>' + (runExplorer || '<div style="font-size:11px;color:var(--fg-dim,#565f89);margin-top:5px;">No runs in this window.</div>') + '</div>' +
    '<div style="margin-top:14px;"><strong style="font-size:12px;">Suggestions</strong>' + (suggestions || '<div style="font-size:11px;color:var(--fg-dim,#565f89);margin-top:5px;">Suggestions appear after two arms each have at least 30 measured runs.</div>') + (audit?'<div style="margin-top:8px;">'+audit+'</div>':'') + '</div>' + banditPanel;
}

// The "Helper rules" panel — one row per rule cell as Memda reports it.
// The rule evaluator (Memda, lib/helper-rules/store.js) owns every write; this panel only reads
// and asks: Veto / Enable go through _routingConfirm and then straight to the API.
var HELPER_RULE_STATE_COLOR = { on: '#9ece6a', probe: '#e0af68', off: '#f7768e' };
// The panel's outcome disclosure, keyed by cell. An entry exists only while the row is
// open: { rows: array|null (null = in flight), error: string|null }. Session-only, never persisted.
var _helperRulesOutcomes = {};

function _helperRulesPct(value) {
  var n = Number(value);
  return (value == null || !isFinite(n)) ? '-' : (n * 100).toFixed(1) + '%';
}

// The rate column reports the measurability the evaluator stores
// (`collecting` = "not enough measured rows to judge") instead of always showing a percentage, and
// names the rows that measure nothing so a fallback rate is never read off an all-unmeasured window.
function _helperRulesCount(metrics, key) {
  return Math.max(0, Number(metrics[key] || 0) || 0);
}

function _helperRulesRate(cell) {
  var metrics = cell.metrics || {};
  if (cell.collecting) {
    var collecting = ['collecting'];
    if (cell.kind === 'explore' && _helperRulesCount(metrics, 'unmeasured') > 0) collecting.push('unmeasured ' + _helperRulesCount(metrics, 'unmeasured'));
    return collecting.join(' · ');
  }
  if (cell.kind === 'explore') {
    var parts = ['fallback ' + _helperRulesPct(metrics.fallback_rate)];
    if (_helperRulesCount(metrics, 'unmeasured') > 0) parts.push('unmeasured ' + _helperRulesCount(metrics, 'unmeasured'));
    if (_helperRulesCount(metrics, 'abandoned') > 0) parts.push('abandoned ' + _helperRulesCount(metrics, 'abandoned'));
    if (Number(metrics.graded || 0) >= 1) parts.push('sufficient ' + _helperRulesPct(metrics.sufficient_rate));
    if (_helperRulesCount(metrics, 'grade_unavailable') > 0) parts.push('grade unavailable ' + _helperRulesCount(metrics, 'grade_unavailable'));
    return parts.join(' · ');
  }
  var watch = [_helperRulesPct(metrics.precision)];
  if (typeof metrics.watcher_usd_window === 'number' && isFinite(metrics.watcher_usd_window)) {
    watch.push('$' + metrics.watcher_usd_window.toFixed(4) + ' watched');
  }
  return watch.join(' · ');
}

function _helperRulesStateChip(cell) {
  var state = HELPER_RULE_STATE_COLOR[cell.state] ? cell.state : 'on';
  return '<span style="color:' + HELPER_RULE_STATE_COLOR[state] + ';font-weight:700;white-space:nowrap;">' + escHtml(state) + (cell.user_veto ? ' · vetoed' : '') + '</span>';
}

function _helperRulesLastEvent(cell) {
  var event = cell.last_event;
  if (!event) return '<span style="color:var(--fg-dim,#565f89);">-</span>';
  return escHtml([event.to_state, event.reason, event.created_at].filter(function(part) { return part != null && part !== ''; }).join(' · '));
}

function _helperRulesActions(cell) {
  var key = escHtml(cell.cell_key);
  var html = '';
  if (cell.state !== 'off' || Number(cell.user_veto) === 0) {
    html += '<button type="button" class="btn small" data-helper-cell="' + key + '" data-helper-action="veto">Veto</button>';
  }
  if (Number(cell.user_veto) === 1 || cell.state === 'off') {
    html += (html ? ' ' : '') + '<button type="button" class="btn small" data-helper-cell="' + key + '" data-helper-action="enable">Enable</button>';
  }
  html += (html ? ' ' : '') + '<button type="button" class="btn small" data-helper-outcomes="' + key + '">Outcomes</button>';
  return html;
}

// --- The per-cell outcome disclosure -------------------------------------------
// Every value is escaped; a missing field renders '-'. The five facts are the API's allow-list
// (terminal_status, report_source, report_citation_rows, wait_variant, harness) -- no paths, no
// brief/report text, never the raw row.
function _helperRulesText(value) {
  return (value == null || value === '') ? '-' : String(value);
}

function _helperRulesOutcomeRows(cellKey) {
  var state = _helperRulesOutcomes[cellKey];
  if (!state) return '';
  var empty = function(message, color) {
    return '<tr><td colspan="9" style="color:' + (color || 'var(--fg-dim,#565f89)') + ';">' + escHtml(message) + '</td></tr>';
  };
  if (state.error) return empty(state.error, '#f7768e');
  if (!state.rows) return empty('Loading outcomes...');
  if (!state.rows.length) return empty('No outcomes in this window.');
  return state.rows.map(function(row) {
    var facts = row.facts || {};
    var decision = [row.decision, row.label].filter(function(part) { return part != null && part !== ''; }).join(' / ');
    return '<tr>' +
      '<td>' + escHtml(_helperRulesText(row.seq)) + '</td>' +
      '<td>' + escHtml(decision || '-') + '</td>' +
      '<td>' + escHtml(_helperRulesText(row.report_rows)) + '</td>' +
      '<td>' + escHtml(_helperRulesText(facts.terminal_status)) + '</td>' +
      '<td>' + escHtml(_helperRulesText(facts.report_source)) + '</td>' +
      '<td>' + escHtml(_helperRulesText(facts.wait_variant)) + '</td>' +
      '<td>' + escHtml(_helperRulesText(facts.harness)) + '</td>' +
      '<td>' + escHtml('v' + _helperRulesText(row.label_version)) + '</td>' +
      '<td>' + escHtml(_helperRulesText(row.created_at)) + '</td>' +
    '</tr>';
  }).join('');
}

/** The extra `<tr>` under an opened cell: the cell's trailing outcome window as a nested table. */
function _helperRulesOutcomesRow(cellKey) {
  if (!_helperRulesOutcomes[cellKey]) return '';
  return '<tr><td colspan="7" style="background:rgba(122,162,247,.06);">' +
    '<table style="width:100%;border-collapse:collapse;font-size:10px;"><thead><tr>' +
    '<th style="text-align:left;">Seq</th><th style="text-align:left;">Decision / label</th><th style="text-align:left;">Report rows</th>' +
    '<th style="text-align:left;">Terminal</th><th style="text-align:left;">Source</th><th style="text-align:left;">Wait</th>' +
    '<th style="text-align:left;">Harness</th><th style="text-align:left;">Version</th><th style="text-align:left;">Created</th>' +
    '</tr></thead><tbody>' + _helperRulesOutcomeRows(cellKey) + '</tbody></table></td></tr>';
}

/** Open/close one cell's disclosure, fetching its window once per open. */
function _helperRulesToggleOutcomes(cellKey) {
  if (_helperRulesOutcomes[cellKey]) {
    delete _helperRulesOutcomes[cellKey];
    _renderRoutingWorkflows();
    return null;
  }
  _helperRulesOutcomes[cellKey] = { rows: null, error: null };
  _renderRoutingWorkflows();
  return fetch('/api/memda/helper-rules/cells/' + encodeURIComponent(cellKey) + '/outcomes?limit=20')
    .then(function(res) { return res.json(); })
    .then(function(data) {
      _helperRulesOutcomes[cellKey] = { rows: (data && data.outcomes) || [], error: null };
      _renderRoutingWorkflows();
    })
    .catch(function(err) {
      _helperRulesOutcomes[cellKey] = { rows: [], error: (err && err.message) || 'Failed to load outcomes' };
      _renderRoutingWorkflows();
    });
}

function _routingHelperRulesMarkup() {
  if (!_helperRulesCells) {
    return '<div style="font-size:11px;color:var(--fg-dim,#565f89);">' + escHtml(_helperRulesError || 'Loading helper rules...') + '</div>';
  }
  var rows = _helperRulesCells.map(function(cell) {
    return '<tr data-helper-cell="' + escHtml(cell.cell_key) + '"' + (cell.collecting ? ' style="opacity:.58;"' : '') + '>' +
      '<td style="overflow-wrap:anywhere;">' + escHtml(cell.cell_key) + '</td>' +
      '<td>' + escHtml(cell.kind || '-') + '</td>' +
      '<td>' + _helperRulesStateChip(cell) + '</td>' +
      '<td>' + Number(cell.n_window || 0) + '</td>' +
      '<td>' + escHtml(_helperRulesRate(cell)) + '</td>' +
      '<td>' + _helperRulesLastEvent(cell) + '</td>' +
      '<td>' + _helperRulesActions(cell) + '</td></tr>' +
      _helperRulesOutcomesRow(cell.cell_key);
  }).join('');
  return '<div style="font-size:11px;color:var(--fg-dim,#565f89);margin-bottom:9px;">The two routing rule cells: the wait-watch wake and the exploration hand-off. A veto is final until you enable the cell again.</div>' +
    '<div style="overflow-x:auto;"><table style="width:100%;border-collapse:collapse;font-size:11px;"><thead><tr><th>Cell</th><th>Kind</th><th>State</th><th>n</th><th>Precision / fallback</th><th>Last event</th><th>Action</th></tr></thead><tbody>' +
    (rows || '<tr><td colspan="7">No rule cells yet.</td></tr>') + '</tbody></table></div>' +
    (_helperRulesError ? '<div style="font-size:10px;color:#f7768e;margin-top:7px;">' + escHtml(_helperRulesError) + '</div>' : '');
}

function _loadHelperRules() {
  _helperRulesError = null;
  return fetch('/api/memda/helper-rules/cells').then(function(res) { return res.json(); }).then(function(data) {
    _helperRulesCells = (data && data.cells) || [];
    _renderRoutingWorkflows();
  }).catch(function(err) {
    _helperRulesCells = null;
    _helperRulesError = (err && err.message) || 'Failed to load helper rules';
    _renderRoutingWorkflows();
  });
}

function _helperRulesSetState(cellKey, action) {
  var label = action === 'veto' ? 'Veto' : 'Enable';
  return _routingConfirm(label + ' helper rule', label + ' ' + cellKey + '?', label).then(function(ok) {
    if (!ok) { _renderRoutingWorkflows(); return null; } // re-enable the button the click disabled
    return fetch('/api/memda/helper-rules/cells/' + encodeURIComponent(cellKey) + '/' + action, { method: 'POST' })
      .then(function(res) { return res.json(); })
      .then(function(data) {
        if (!data || data.ok === false) throw new Error((data && data.error) || 'request failed');
        return _loadHelperRules();
      })
      .catch(function(err) {
        _helperRulesError = cellKey + ': ' + ((err && err.message) || 'request failed');
        _renderRoutingWorkflows();
      });
  });
}

function _renderRoutingWorkflows() {
  var el = document.getElementById('models-routing-workflows'); if (!el) return;
  var body = _routingWorkflowPill === 'measurements' ? _routingMeasurementsMarkup()
    : (_routingWorkflowPill === 'helper-rules' ? _routingHelperRulesMarkup()
    : (_routingWorkflowView === 'editor' ? _routingWorkflowEditorMarkup(_routingWorkflowSelected()) : _routingWorkflowLibraryMarkup()));
  el.innerHTML = DOMPurify.sanitize('<section>' + _routingWorkflowPills() + body + '</section>', { ADD_TAGS: ['article','fieldset','legend'], ADD_ATTR: ['style','data-routing-pill','data-routing-new','data-routing-import','data-routing-edit','data-routing-duplicate','data-routing-export','data-routing-dryrun','data-routing-run','data-routing-back','data-routing-save','data-routing-editor-test','data-node-field','data-node-remove','data-node-add','data-routing-default-policy','data-routing-measure-workflow','data-routing-load-measure','data-routing-refresh-suggestions','data-suggestion-action','data-suggestion-id','data-run-rating','data-run-control','data-run-id','data-run-node','data-run-attempt','data-run-type','data-run-choice','data-policy-fields','data-policy-arm','data-policy-index','data-arm-field','data-arm-saved','data-policy-sample','data-policy-auto','data-policy-cost-lambda','data-policy-latency-budget','data-policy-exploration-budget','data-routing-launch-mode','data-routing-bandit-preview','data-routing-bandit-apply','data-bandit-readiness','data-routing-bandit-readiness-save','data-helper-cell','data-helper-action','data-helper-outcomes','aria-label','role','rows','placeholder','value','selected','disabled','checked','min','max','step','type','title'] });
  _routingBindArmModelFilters(el);
  var launchAutoOption = el.querySelector('[data-routing-launch-mode] option[value="auto"]');
  if (launchAutoOption) launchAutoOption.disabled = !(_routingLaunchState && (_routingLaunchState.ready || _routingLaunchState.mode === 'auto'));
  el.querySelectorAll('[data-routing-pill]').forEach(function(btn) { btn.onclick = function() { _routingWorkflowPill = btn.dataset.routingPill; if (_routingWorkflowPill === 'policies') { var routes = document.getElementById('models-task-routes'); if (routes) routes.scrollIntoView({ block: 'start' }); } _renderRoutingWorkflows(); if (_routingWorkflowPill === 'helper-rules' && !_helperRulesCells) _loadHelperRules(); }; });
  el.querySelectorAll('[data-helper-action]').forEach(function(btn) { btn.onclick = function() { var cellKey = btn.dataset.helperCell; var action = btn.dataset.helperAction; btn.disabled = true; _helperRulesSetState(cellKey, action); }; });
  el.querySelectorAll('[data-helper-outcomes]').forEach(function(btn) { btn.onclick = function() { _helperRulesToggleOutcomes(btn.dataset.helperOutcomes); }; });
  el.querySelectorAll('[data-routing-edit]').forEach(function(btn) { btn.onclick = function() { _routingWorkflowId = btn.dataset.routingEdit; _routingWorkflowView = 'editor'; _renderRoutingWorkflows(); }; });
  var back = el.querySelector('[data-routing-back]'); if (back) back.onclick = function() { _routingWorkflowView = 'library'; _renderRoutingWorkflows(); };
  var add = el.querySelector('[data-routing-new]'); if (add) add.onclick = function() { var id = 'wf_new-' + Date.now(); _routingWorkflows.push({ id:id,name:'New workflow',summary:'Describe when this workflow should run.',category:'coding',version:0,source:'user',enabled:true,autoMatch:true,matchThreshold:.62,defaultPolicy:{type:'inherit'},nodes:[] }); _routingWorkflowId=id; _routingWorkflowView='editor'; _renderRoutingWorkflows(); };
  el.querySelectorAll('[data-routing-duplicate]').forEach(function(btn) { btn.onclick = function() { var original = _routingWorkflows.find(function(w) { return w.id === btn.dataset.routingDuplicate; }); var copy = JSON.parse(JSON.stringify(original)); copy.id = 'wf_' + String(original.name).toLowerCase().replace(/[^a-z0-9]+/g,'-') + '-copy-' + Date.now(); copy.name += ' copy'; copy.source='user'; copy.version=0; _routingWorkflows.push(copy); _routingWorkflowId=copy.id; _routingWorkflowView='editor'; _renderRoutingWorkflows(); }; });
  el.querySelectorAll('[data-routing-export]').forEach(function(btn) { btn.onclick = function() { _routingWorkflowApi('/api/models/workflows/' + encodeURIComponent(btn.dataset.routingExport) + '/export').then(function(data) { var blob=new Blob([data.yaml],{type:'text/yaml'}); var a=document.createElement('a'); a.href=URL.createObjectURL(blob); a.download=data.filename; a.click(); URL.revokeObjectURL(a.href); }); }; });
  var importBtn = el.querySelector('[data-routing-import]'); if (importBtn) importBtn.onclick = function() { var yaml=''; _routingAsk('Import routing workflow', [{name:'yaml',label:'memda-workflow/v1 YAML',multiline:true,rows:14}], 'Validate').then(function(values){if(!values)return null;yaml=values.yaml;return _routingWorkflowApi('/api/models/workflows/import',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({yaml:yaml,dryRun:true})});}).then(function(preview){if(!preview)return null;return _routingConfirm('Import preview',preview.diff.action+' '+preview.diff.workflowId+' with '+preview.diff.nodesAfter+' steps.','Import').then(function(ok){return ok?preview:null;});}).then(function(preview){if(!preview)return null;return _routingWorkflowApi('/api/models/workflows/import',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({yaml:yaml,dryRun:false})});}).then(function(done){if(done)_loadRoutingWorkflows();}).catch(function(e){alert(e.message);}); };
  var selected = _routingWorkflowSelected();
  if (selected && _routingWorkflowView === 'editor') {
    (selected.nodes || []).forEach(function(node,i) { var row=el.querySelector('[data-routing-node="'+i+'"]'); if (!row) return; row.querySelector('[data-node-field="runner"]').value=node.runner; row.querySelector('[data-node-field="toolMode"]').value=node.toolMode||'build'; row.querySelector('[data-node-field="gate"]').value=node.gate; row.querySelector('[data-node-field="delivery"]').value=node.delivery||''; var policySelect=row.querySelector('[data-node-field="policy"]');policySelect.value=(node.modelPolicy||{}).type||'inherit';policySelect.onchange=function(){_routingSyncNodeFields(node,row,false);var examples={inherit:{type:'inherit'},pinned:{type:'pinned',arm:{tier:'balanced'}},split:{type:'split',sticky:'session',auto:false,costLambda:0,latencyBudgetMs:0,explorationBudgetUsd:0,arms:[{tier:'balanced',weight:.5},{tier:'strong-reasoning',weight:.5}]},fallback:{type:'fallback',arms:[{tier:'strong-coding'},{tier:'balanced'}]},shadow:{type:'shadow',serves:{tier:'strong-reasoning'},shadow:{tier:'balanced'},sample:.3}};node.modelPolicy=examples[policySelect.value];_renderRoutingWorkflows();}; row.querySelectorAll('[data-arm-field="mode"]').forEach(function(control){control.onchange=function(){_routingSyncNodeFields(node,row,false);_routingSetArmMode(node,control.closest('[data-policy-arm]'),control.value);_renderRoutingWorkflows();};}); row.querySelectorAll('[data-arm-field="model"],[data-arm-field="tier"]').forEach(function(control){control.onchange=function(){_routingSyncNodeFields(node,row,true);_renderRoutingWorkflows();};}); });
    var defaultRow=el.querySelector('[data-routing-default-policy]'); if(defaultRow){var defaultSelect=defaultRow.querySelector('[data-node-field="policy"]');defaultSelect.value=(selected.defaultPolicy||{}).type||'inherit';defaultSelect.onchange=function(){var examples={inherit:{type:'inherit'},pinned:{type:'pinned',arm:{tier:'balanced'}},split:{type:'split',sticky:'session',auto:false,costLambda:0,latencyBudgetMs:0,explorationBudgetUsd:0,arms:[{tier:'balanced',weight:.5},{tier:'strong-reasoning',weight:.5}]},fallback:{type:'fallback',arms:[{tier:'strong-coding'},{tier:'balanced'}]},shadow:{type:'shadow',serves:{tier:'strong-reasoning'},shadow:{tier:'balanced'},sample:.3}};selected.defaultPolicy=examples[defaultSelect.value];_renderRoutingWorkflows();};defaultRow.querySelectorAll('[data-arm-field="mode"]').forEach(function(control){control.onchange=function(){var holder={modelPolicy:selected.defaultPolicy};_routingSetArmMode(holder,control.closest('[data-policy-arm]'),control.value);selected.defaultPolicy=holder.modelPolicy;_renderRoutingWorkflows();};});defaultRow.querySelectorAll('[data-arm-field="model"],[data-arm-field="tier"]').forEach(function(control){control.onchange=function(){selected.defaultPolicy=_routingReadPolicy(defaultRow);_renderRoutingWorkflows();};});}
    el.querySelectorAll('[data-node-remove]').forEach(function(btn) { btn.onclick=function(){ selected.nodes.splice(Number(btn.dataset.nodeRemove),1); _renderRoutingWorkflows(); }; });
    var addNode=el.querySelector('[data-node-add]'); if(addNode)addNode.onclick=function(){selected.nodes.push({id:'step-'+(selected.nodes.length+1),name:'New step',phase:'coding',instruction:'Work on {{request}}.',runner:'memda',toolMode:'build',modelPolicy:{type:'inherit'},gate:'auto',maxAttempts:2,enabled:true});_renderRoutingWorkflows();};
    var save=el.querySelector('[data-routing-save]'); if(save)save.onclick=function(){ try{selected.name=document.getElementById('routing-workflow-name').value;selected.summary=document.getElementById('routing-workflow-summary').value;selected.category=document.getElementById('routing-workflow-category').value;selected.defaultEffort=document.getElementById('routing-workflow-effort').value||null;selected.shadowBudgetUsd=Math.max(0,Number(document.getElementById('routing-workflow-shadow-budget').value||0));selected.banditCostLambda=Math.max(0,Number(document.getElementById('routing-workflow-bandit-cost').value||0));if(defaultRow)selected.defaultPolicy=_routingReadPolicy(defaultRow);el.querySelectorAll('[data-routing-node]').forEach(function(row){_routingSyncNodeFields(selected.nodes[Number(row.dataset.routingNode)],row,true);});}catch(e){document.getElementById('routing-workflow-result').textContent=e.message;return;}_routingWorkflowApi('/api/models/workflows',{method:'PUT',headers:{'Content-Type':'application/json'},body:JSON.stringify(selected)}).then(function(){_routingWorkflowView='library';_loadRoutingWorkflows();}).catch(function(e){document.getElementById('routing-workflow-result').textContent=e.message;});};
  }
  el.querySelectorAll('[data-routing-dryrun],[data-routing-editor-test]').forEach(function(btn){btn.onclick=function(){_routingAsk('Test workflow match',[{name:'prompt',label:'Prompt to match',multiline:true,rows:4}],'Run dry test').then(function(values){if(!values)return;return _routingWorkflowApi('/api/models/workflows/dry-run',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({prompt:values.prompt,sessionId:'ui-dry-run'})});}).then(function(data){if(!data)return;var result=document.getElementById('routing-workflow-result');var message=data.match.matched?('Matched '+data.match.workflow.name+' at '+data.match.confidence.toFixed(2)+' · '+data.resolutions.map(function(r){return r.nodeId+': '+r.model+(r.effort?' · '+r.effort:' · model default');}).join(' | ')):'No workflow matched. Top candidates: '+data.match.candidates.map(function(c){return c.name+' '+c.score.toFixed(2);}).join(', ');if(result)result.textContent=message;else alert(message);});};});
  el.querySelectorAll('[data-routing-run]').forEach(function(btn){btn.onclick=function(){_routingAsk('Run workflow once',[{name:'request',label:'Request',multiline:true,rows:4},{name:'cwd',label:'Working directory',value:''}],'Start run').then(function(values){if(!values)return;return _routingWorkflowApi('/api/models/workflows/'+encodeURIComponent(btn.dataset.routingRun)+'/runs',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({prompt:values.request,cwd:values.cwd})});}).then(function(data){if(!data)return;_routingWorkflowPill='measurements';_routingWorkflowId=btn.dataset.routingRun;_routingWorkflowInsights=null;_renderRoutingWorkflows();}).catch(function(e){alert(e.message);});};});
  var measureSelect=el.querySelector('[data-routing-measure-workflow]');if(measureSelect)measureSelect.onchange=function(){_routingWorkflowId=measureSelect.value;_routingWorkflowInsights=null;_routingWorkflowSuggestions=[];_renderRoutingWorkflows();};
  el.querySelectorAll('[data-routing-load-measure]').forEach(function(btn){btn.onclick=function(){var w=_routingWorkflowSelected()||_routingWorkflows[0];_routingWorkflowApi('/api/models/workflow-insights?workflow='+encodeURIComponent(w.id)+'&window=30').then(function(data){_routingWorkflowInsights=data;return Promise.all([_routingWorkflowApi('/api/models/workflow-suggestions?workflow='+encodeURIComponent(w.id)),_routingWorkflowApi('/api/models/workflow-suggestion-history'),_routingWorkflowApi('/api/models/workflows/'+encodeURIComponent(w.id)+'/bandit'),_routingWorkflowApi('/api/models/workflows/'+encodeURIComponent(w.id)+'/launch')]);}).then(function(data){_routingWorkflowSuggestions=data[0].suggestions||[];_routingSuggestionHistory=data[1].events||[];_routingBanditHistory=data[2].history||[];_routingBanditReadiness=data[2].readiness||null;_routingLaunchState=data[3].launch||null;_renderRoutingWorkflows();});};});
  var refresh=el.querySelector('[data-routing-refresh-suggestions]');if(refresh)refresh.onclick=function(){var w=_routingWorkflowSelected()||_routingWorkflows[0];_routingWorkflowApi('/api/models/workflow-suggestions?workflow='+encodeURIComponent(w.id)+'&refresh=1').then(function(data){_routingWorkflowSuggestions=data.suggestions||[];_renderRoutingWorkflows();});};
  el.querySelectorAll('[data-suggestion-action]').forEach(function(btn){btn.onclick=function(){_routingWorkflowApi('/api/models/workflow-suggestions/'+encodeURIComponent(btn.dataset.suggestionId),{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({action:btn.dataset.suggestionAction})}).then(function(){_routingWorkflowInsights=null;return _loadRoutingWorkflows();}).then(function(){var load=document.querySelector('#models-routing-workflows [data-routing-load-measure]');if(load)load.click();});};});
  var launchMode=el.querySelector('[data-routing-launch-mode]');if(launchMode)launchMode.onchange=function(){var w=_routingWorkflowSelected()||_routingWorkflows[0];_routingWorkflowApi('/api/models/workflows/'+encodeURIComponent(w.id)+'/launch',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({mode:launchMode.value})}).then(function(data){_routingLaunchState=data.launch;_renderRoutingWorkflows();}).catch(function(e){launchMode.value=(_routingLaunchState&&_routingLaunchState.mode)||'suggest';alert(e.message);});};
  var banditPreview=el.querySelector('[data-routing-bandit-preview]');if(banditPreview)banditPreview.onclick=function(){var w=_routingWorkflowSelected()||_routingWorkflows[0];_routingWorkflowApi('/api/models/workflows/'+encodeURIComponent(w.id)+'/bandit',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({dryRun:true})}).then(function(data){var result=el.querySelector('#routing-bandit-result');var decisions=(data.result&&data.result.evaluations)||[];if(result)result.textContent=decisions.length?decisions.map(function(item){return item.nodeId+': '+item.action;}).join(' · '):'No split policies have automatic tuning enabled.';});};
  var readinessSave=el.querySelector('[data-routing-bandit-readiness-save]');if(readinessSave)readinessSave.onclick=function(){var w=_routingWorkflowSelected()||_routingWorkflows[0];var read=function(key){var input=el.querySelector('[data-bandit-readiness="'+key+'"]');return !!(input&&input.checked);};_routingWorkflowApi('/api/models/workflows/'+encodeURIComponent(w.id)+'/bandit',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({readiness:{propensityVerified:read('propensity'),implicitSignalsVerified:read('signals'),ipsSanityChecked:read('ips')}})}).then(function(data){_routingBanditReadiness=data.readiness||null;_renderRoutingWorkflows();});};
  var banditApply=el.querySelector('[data-routing-bandit-apply]');if(banditApply)banditApply.onclick=function(){var w=_routingWorkflowSelected()||_routingWorkflows[0];_routingConfirm('Apply guarded tuning','Eligible opt-in split policies may move by at most 15 percentage points.','Apply').then(function(ok){if(!ok)return null;return _routingWorkflowApi('/api/models/workflows/'+encodeURIComponent(w.id)+'/bandit',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({dryRun:false})});}).then(function(data){if(!data)return;_routingBanditHistory=data.history||[];var result=el.querySelector('#routing-bandit-result');if(result)result.textContent=Number(data.result.applied||0)+' policy change'+(Number(data.result.applied||0)===1?'':'s')+' applied.';});};
  el.querySelectorAll('[data-run-rating]').forEach(function(btn){btn.onclick=function(){_routingWorkflowApi('/api/models/workflow-runs/'+encodeURIComponent(btn.dataset.runId)+'/rate',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({nodeId:btn.dataset.runNode,attempt:Number(btn.dataset.runAttempt||1),armRole:'champion',rating:Number(btn.dataset.runRating)})}).then(function(){var load=el.querySelector('[data-routing-load-measure]');if(load)load.click();});};});
  el.querySelectorAll('[data-run-control]').forEach(function(btn){btn.onclick=function(){var action=btn.dataset.runControl;var body={nodeId:btn.dataset.runNode||undefined};if(action==='decide'){body.type=btn.dataset.runType;body.choice=btn.dataset.runChoice;}_routingWorkflowApi('/api/models/workflow-runs/'+encodeURIComponent(btn.dataset.runId)+'/'+action,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(body)}).then(function(){var load=el.querySelector('[data-routing-load-measure]');if(load)load.click();});};});
}

function renderModelsSectionTabs(providers, models, gateways, shadowData, scoreData) {
  var el = document.getElementById('models-section-tabs');
  if (!el) return;
  var activeEl = document.activeElement;
  var focused = activeEl && activeEl.id === 'models-search' ? { start: activeEl.selectionStart, end: activeEl.selectionEnd } : null;
  var tabs = [
    { id: 'providers', label: 'Providers' },
    { id: 'usage', label: 'Usage' },
    { id: 'gateways', label: 'Gateways' },
    { id: 'agents', label: 'Coding Agents' },
    { id: 'routing', label: 'Routing' },
    { id: 'operations', label: 'Model Operations' },
    { id: 'catalog', label: 'Model Catalog' },
  ];
  _modelsSectionTab = _modelsValidSectionTab(_modelsSectionTab);
  var h = '<div role="tablist" aria-label="AI provider sections" style="display:flex;gap:3px;margin:0 0 12px;background:var(--bg-card,#24283b);border:1px solid var(--border,#414868);border-radius:8px;padding:3px;overflow-x:auto;">';
  tabs.forEach(function(tab) {
    var active = tab.id === _modelsSectionTab;
    h += '<button role="tab" data-models-section-tab="' + tab.id + '" aria-selected="' + (active ? 'true' : 'false') + '" style="flex:1 1 0;min-width:140px;padding:8px 10px;border-radius:6px;border:1px solid ' + (active ? 'var(--accent,#7aa2f7)' : 'transparent') + ';background:' + (active ? 'var(--accent,#7aa2f7)' : 'transparent') + ';color:' + (active ? '#1a1b26' : 'var(--fg-dim,#565f89)') + ';cursor:pointer;text-align:center;white-space:nowrap;font-size:12px;font-weight:700;">' +
      escHtml(tab.label) +
    '</button>';
  });
  // The one model search box: it filters the provider cards (Providers tab) and the catalog rows (Model Catalog tab).
  h += '</div><div data-models-search-bar style="display:flex;margin:0 0 12px;">' +
    '<input type="search" id="models-search" placeholder="Search providers and models..." aria-label="Search providers and models" autocomplete="off" autocorrect="off" autocapitalize="off" spellcheck="false" value="' + escHtml(_modelsRegistryFilter) + '" style="background:var(--bg-card,#24283b);color:var(--fg,#c0caf5);border:1px solid var(--border,#414868);border-radius:6px;padding:6px 12px;font-size:13px;width:210px;">' +
  '</div>';
  el.innerHTML = DOMPurify.sanitize(h, { ADD_ATTR: ['style', 'role', 'aria-label', 'aria-selected', 'data-models-section-tab', 'data-models-search-bar', 'id', 'type', 'placeholder', 'autocomplete', 'autocorrect', 'autocapitalize', 'spellcheck', 'value'] });
  var searchInput = el.querySelector('#models-search');
  searchInput.addEventListener('input', function() {
    _modelsRegistryFilter = this.value;
    _modelsScheduleSearchFilter();
  });
  if (focused) {
    searchInput.focus({ preventScroll: true });
    searchInput.setSelectionRange(focused.start, focused.end);
  }
  el.querySelectorAll('[data-models-section-tab]').forEach(function(btn) {
    btn.addEventListener('click', function() { _modelsSetSectionTab(btn.dataset.modelsSectionTab, false); });
  });
  _modelsApplySectionTabs();
}

function _modelsAgentRouteState(providers, type, preferredMethods) {
  var rows = (providers || []).filter(function(p) { return _modelsProviderType(p) === type && _modelsProviderEnabled(p); });
  var preferred = rows.find(function(p) {
    return preferredMethods.indexOf(p.auth_method || p.authMethod || '') >= 0;
  }) || rows[0] || null;
  return {
    provider: preferred,
    configured: !!preferred,
    label: preferred ? (preferred.name || _providerTypeName(type)) : 'Not configured',
    detail: preferred ? (_providerConnectionLabel(preferred) + ' · ' + _providerConnectionDetail(preferred)) : 'Add or enable this provider from Providers.',
  };
}

function _modelsCodingAgentProviderHint(providers, preset) {
  var route = _modelsAgentRouteState(providers, preset.defaultProviderType, ['cli', 'oauth_proxy', 'api_key']);
  if (!route.configured) return 'No linked model provider route';
  return route.label + ' · ' + _providerConnectionLabel(route.provider);
}

function _modelsCodingAgentStatusPill(agentStatus) {
  // An unknown login probe never changes the pill, it only explains itself.
  var title = (agentStatus.signedIn === null && agentStatus.accountReason)
    ? ' title="' + escHtml('Login probe: ' + agentStatus.accountReason) + '"'
    : '';
  return '<span' + title + ' style="font-size:10px;padding:3px 8px;border-radius:999px;background:' + agentStatus.color + '22;border:1px solid ' + agentStatus.color + '66;color:' + agentStatus.color + ';font-weight:700;">' + escHtml(agentStatus.label) + '</span>';
}

function _modelsCodingAgentMeta(label, value, color, opts) {
  return '<div style="min-width:0;">' +
    '<div style="font-size:10px;color:var(--fg-dim,#565f89);text-transform:uppercase;letter-spacing:0.4px;margin-bottom:3px;">' + escHtml(label) + '</div>' +
    '<div' + _codingAgentMetaTitleAttr(opts) + ' style="font-size:12px;color:' + (color || 'var(--fg,#c0caf5)') + ';line-height:1.35;word-break:break-word;">' + escHtml(value || '-') +
      _codingAgentMetaDimHtml(opts) + '</div>' +
  '</div>';
}

// ── Delegated Workers group ─────────────────────────────
// Which provider+model a lead hands implementation and testing to when it delegates via
// the MCP tools. The value is Memda's delegate preference — one `default:<agent>` row per lead
// agent in delegate_model_prefs,
// read back as GET /api/models/delegate-prefs?agent=<agent> ({effective:{lane, model,
// route_id, display, source}}). This select writes the SAME routed model to the Claude and
// Codex defaults; a later change replaces it with the shared model picker. Pure builders below
// (no DOM reads) so they are unit-testable without a document.

// Every lead agent the group shows a row for, in order. The DeepSeek Harness (dsh) leads too,
// so it gets a row like the others.
var _DELEGATE_LEAD_AGENTS = ['claude', 'codex', 'dsh'];
// The lead agents whose delegates are a NATIVE worker harness -- the harnesses a routed route can
// run as, and so the only scopes the shared "Default worker route" select writes.
var _DELEGATE_WORKER_AGENTS = ['claude', 'codex'];
// A DeepSeek Harness lead delegates through ROUTED workers only -- CTM cannot pin the model of
// dsh's own sub-agent tool. Its row therefore offers the routed routes and nothing else: no vendor/
// native option exists for it anywhere in this group.
var _DELEGATE_ROUTED_ONLY_AGENTS = ['dsh'];
var _DELEGATE_ROUTED_ONLY_REASON = 'A DeepSeek Harness lead delegates through routed workers only: CTM cannot pin the model of its own sub-agent tool.';

function _delegateLeadAgentLabel(agent) {
  if (agent === 'dsh') return 'DeepSeek Harness';
  return agent === 'codex' ? 'Codex' : 'Claude';
}

function _delegateLeadIsRoutedOnly(agent) { return _DELEGATE_ROUTED_ONLY_AGENTS.indexOf(agent) >= 0; }

function _delegatedWorkerVendorOption() {
  return { label: 'Vendor default · the lead agent\'s own sub-agent model' };
}

// `prefs` = { claude: effective|null, codex: effective|null } (the `effective` object of each
// GET /api/models/delegate-prefs?agent= answer). Resolves the stored routed default to the
// registry row the select shows; `unset` when no routed default is stored (the vendor default
// answers), `stale` when the stored model is no longer in the registry.
function _delegatedWorkerResolvedRoute(prefs, models) {
  var stored = null;
  _DELEGATE_WORKER_AGENTS.forEach(function(agent) {
    var effective = prefs && prefs[agent];
    if (!stored && effective && effective.source === 'default' && effective.lane === 'routed') stored = effective;
  });
  if (!stored) return { providerId: '', modelId: '', modelRegistryId: '', unset: true };
  var model = (models || []).find(function(m) {
    return m && String(m.provider_id) === String(stored.route_id) && String(m.model_id) === String(stored.model);
  });
  if (!model) {
    return { providerId: String(stored.route_id || ''), modelId: String(stored.model || ''), modelRegistryId: '', unset: true, stale: true };
  }
  return { providerId: String(model.provider_id || ''), modelId: String(model.model_id || ''), modelRegistryId: String(model.id), unset: false };
}

// Which coding agents a provider row can serve as delegate worker, from its upstream_apis (the
// same rule as packages/agent/llm/worker-route.js servableAgents). A row without the field serves both.
// A routed-only lead (dsh) is NOT an answer here: its worker is an ordinary claude/codex one.
function _delegatedWorkerServableAgents(provider) {
  var apis = provider && Array.isArray(provider.upstream_apis) ? provider.upstream_apis : null;
  if (!apis) return _DELEGATE_WORKER_AGENTS.slice();
  var out = [];
  if (apis.indexOf('anthropic-messages') >= 0 || apis.indexOf('openai-chat') >= 0) out.push('claude');
  if (apis.indexOf('openai-responses') >= 0 || apis.indexOf('openai-chat') >= 0) out.push('codex');
  return out;
}

// The requests that make `modelRow` (null = the vendor default) the delegate default of the lead
// agents in `agents` (default: the native workers, i.e. the shared select's two): a routed PUT for
// each agent its provider can serve, a DELETE for the rest. A routed-only lead is
// served by any provider that can run either worker harness, since that is what its worker is.
function _delegatedWorkerDefaultWrites(modelRow, provider, agents) {
  var list = Array.isArray(agents) && agents.length ? agents : _DELEGATE_WORKER_AGENTS;
  var servable = modelRow ? _delegatedWorkerServableAgents(provider) : [];
  return list.map(function(agent) {
    var scopeKey = 'default:' + agent;
    var canServe = _delegateLeadIsRoutedOnly(agent) ? servable.length > 0 : servable.indexOf(agent) >= 0;
    if (!modelRow || !canServe) return { method: 'DELETE', scope_key: scopeKey };
    return {
      method: 'PUT',
      scope_key: scopeKey,
      body: {
        scope_key: scopeKey,
        lane: 'routed',
        model: String(modelRow.model_id || ''),
        identity_id: String(modelRow.identity_id || ''),
        route_id: String(modelRow.provider_id || ''),
        display: String(modelRow.display_name || modelRow.model_id || ''),
      },
    };
  });
}

function _delegatedWorkerRouteOptionValue(providerId, modelRegistryId) {
  return String(providerId || '') + '|' + String(modelRegistryId || '');
}

function _delegatedWorkerParseRouteValue(value) {
  var parts = String(value || '').split('|');
  return { providerId: parts[0] || '', modelRegistryId: parts.slice(1).join('|') || '' };
}

// options = every enabled provider row x its enabled registry models,
// plus a leading "vendor default" option (empty value) that represents "no routed
// default stored" -- the lead's own sub-agent model answers. `selectedModelRegistryId` is the
// resolved route's modelRegistryId (empty string selects the built-in option).
function _delegatedWorkerRouteOptions(providers, models, selectedModelRegistryId) {
  var out = [{ value: '', label: _delegatedWorkerVendorOption().label, selected: !selectedModelRegistryId }];
  (providers || []).filter(_modelsProviderEnabled).forEach(function(provider) {
    var providerId = String(provider.id || '');
    if (!providerId) return;
    var providerName = provider.name || _providerTypeName(_modelsProviderType(provider));
    (models || [])
      .filter(function(m) { return m && String(m.provider_id) === providerId && m.enabled !== false && m.enabled !== 0; })
      .forEach(function(model) {
        out.push({
          value: _delegatedWorkerRouteOptionValue(providerId, model.id),
          label: providerName + ' · ' + (model.model_id || model.display_name || model.id),
          selected: !!selectedModelRegistryId && String(model.id) === String(selectedModelRegistryId),
        });
      });
  });
  return out;
}

function _delegatedWorkerRouteOptionList(providers, models, selectedModelRegistryId) {
  var options = _delegatedWorkerRouteOptions(providers, models, selectedModelRegistryId);
  options[0].always = true;
  return options;
}

// Capped: the vendor-default option, the saved route, then at most 50 rows (modelsCappedOptionsHtml).
function _delegatedWorkerRouteOptionsHtml(providers, models, selectedModelRegistryId) {
  return modelsCappedOptionsHtml(_delegatedWorkerRouteOptionList(providers, models, selectedModelRegistryId), '');
}

// One lead agent's effective delegate model as text: where it comes from, then what it is.
function _delegatedWorkerEffectiveLabel(providers, effective) {
  if (!effective) return 'unavailable';
  var from = effective.source === 'session' ? 'Session' : (effective.source === 'default' ? 'Default' : 'Vendor default');
  if (effective.lane === 'inherit') return from + ' · same as the lead';
  if (effective.lane !== 'routed') return from + ' · ' + (effective.display || effective.model);
  var provider = (providers || []).find(function(p) { return p && String(p.id) === String(effective.route_id); });
  var providerName = provider ? (provider.name || _providerTypeName(_modelsProviderType(provider))) : String(effective.route_id || '');
  return from + ' · ' + (providerName ? providerName + ' · ' : '') + (effective.display || effective.model);
}

// The per-card read-only "Worker route" meta row's value, for the lead agents that delegate
// (claude, codex, dsh); other CLIs do not delegate through these tools.
function _delegatedWorkerDefaultRouteLabel(providers, models, prefs, agent) {
  if (_DELEGATE_LEAD_AGENTS.indexOf(agent) < 0) return '-';
  // A routed-only lead has no native answer to name: its stored routed pick, or the
  // sentence that says why there is none.
  if (_delegateLeadIsRoutedOnly(agent)) {
    var routed = prefs && prefs[agent];
    return routed && routed.lane === 'routed' ? _delegatedWorkerEffectiveLabel(providers, routed) : 'Routed workers only';
  }
  return _delegatedWorkerEffectiveLabel(providers, prefs && prefs[agent]);
}

// The picker a routed-only lead chooses its worker route with. The shared select's
// empty value means "vendor default" -- the lead's own sub-agent model -- which a dsh lead can never
// run, so that option does not exist here: the empty value is a DISABLED explanation, never a
// choice, and every other option is a routed route. `prefs[agent]`'s stored pick is the selection.
function _delegatedWorkerRoutedOnlyPickerHtml(providers, models, prefs, agent) {
  var stored = prefs && prefs[agent];
  stored = stored && stored.lane === 'routed' ? stored : null;
  var selected = stored ? (models || []).find(function(m) {
    return m && String(m.provider_id) === String(stored.route_id) && String(m.model_id) === String(stored.model);
  }) : null;
  var options = _delegatedWorkerRouteOptionList(providers, models, selected ? selected.id : '').filter(function(o) {
    return o.value !== '';
  });
  return '<select data-delegate-lead-picker="' + escHtml(agent) + '" title="' + escHtml(_DELEGATE_ROUTED_ONLY_REASON) + '" aria-label="' + escHtml(_delegateLeadAgentLabel(agent) + ' worker route') + '" style="padding:3px 6px;border-radius:5px;border:1px solid var(--border,#414868);background:var(--bg,#1a1b26);color:var(--fg,#c0caf5);font-size:11px;">' +
    '<option value="" disabled' + (selected ? '' : ' selected') + '>Routed worker only</option>' +
    modelsCappedOptionsHtml(options, '') +
  '</select>';
}

// The read-only lines under the route select: what each lead agent will use today. A routed-only
// lead renders its own picker here instead of a value, so no native answer is ever shown for it.
function _delegatedWorkerEffectiveLinesMarkup(providers, prefs, models) {
  return '<div data-delegated-worker-effective style="font-size:11px;color:var(--fg-dim,#565f89);line-height:1.5;">' +
    _DELEGATE_LEAD_AGENTS.map(function(agent) {
      var value = _delegateLeadIsRoutedOnly(agent)
        ? _delegatedWorkerRoutedOnlyPickerHtml(providers, models, prefs, agent)
        : escHtml(_delegatedWorkerEffectiveLabel(providers, prefs && prefs[agent]));
      return '<div data-delegate-lead-row="' + escHtml(agent) + '">' + escHtml(_delegateLeadAgentLabel(agent)) + ' leads: ' + value + '</div>';
    }).join('') +
  '</div>';
}

function _delegatedWorkerProxyPillMarkup(proxyStatus) {
  if (!proxyStatus) return _modelsCodingAgentStatusPill({ color: 'var(--fg-dim,#565f89)', label: 'Checking...' });
  var health = proxyStatus.health;
  if (proxyStatus.running && health && health.ok) {
    var routes = health.routes;
    return _modelsCodingAgentStatusPill({
      color: '#9ece6a',
      label: 'Connected · ' + (routes != null ? routes + ' route' + (routes === 1 ? '' : 's') : 'proxy up'),
    });
  }
  if (proxyStatus.running) {
    return _modelsCodingAgentStatusPill({ color: '#e0af68', label: 'Proxy running · health unknown' });
  }
  return _modelsCodingAgentStatusPill({ color: 'var(--fg-dim,#565f89)', label: 'Proxy not running' });
}

// skillsStatus is
// GET /api/skills/ctm-plugin/status's body:
// { ok, enabled, version: string|null, skills: [name...],
//   agents: { claude: { lane: 'plugin-dir'|'legacy', invocation: {name: '/ctm:<name>'}, failure, shadows: Shadow[] },
//             codex:  { lane: 'plugin'|'legacy', installedVersion, sync: {action,reason}|null,
//                       invocation: {name: '$ctm:<name>'}, failure, shadows: Shadow[] } } }
// Shadow = { name, source: 'user'|'legacy-edited'|'legacy', path }; failure is the lane failure
// object ({args, code, stdout, stderr}) or null.
//
// The whole card is READ-ONLY: it explains which CTM skills exist, where they resolve on each
// harness, and which copy holds a bare name instead of the plugin. Installing and retiring are CTM
// boot work, never a button here.
//
// The invocation on a row is ALWAYS the namespaced one — /ctm:<name> in Claude Code,
// $ctm:<name> in Codex — because that is the name the host resolves the plugin's skill to, with or
// without a shadow holding the bare /name. It comes from the status body; a status too old to carry
// it falls back to the same qualified form rather than advertising a bare name. Plain text; the
// caller escapes the whole line.
function _ctmSkillShadowLine(name, shadow) {
  var at = shadow.path;
  var current = '/ctm:' + name + ' is the current one';
  if (shadow.source === 'user') return 'your own copy at ' + at + ' stays; ' + current;
  if (shadow.source === 'legacy-edited') return 'your edited copy at ' + at + ' stays; ' + current;
  return 'an older CTM copy at ' + at + ' — retired at the next CTM start';
}

/** One agent's canonical invocation for a skill, from the status body. The server names it
 *  (`agents.<agent>.invocation[name]`); an older status without it gets the same qualified form. */
function _ctmSkillInvocation(agent, name, prefix) {
  var map = agent && agent.invocation;
  var value = map && typeof map === 'object' ? map[name] : null;
  return typeof value === 'string' && value !== '' ? value : prefix + name;
}

/** The lane's failure as one line — the failing command and its exit code — or '' for
 *  a lane that did not fail. Plain text; the caller escapes the whole line. */
function _ctmLaneFailureLine(label, failure) {
  if (!failure || typeof failure !== 'object') return '';
  var command = Array.isArray(failure.args) ? failure.args.join(' ') : '';
  var code = failure.code === null || failure.code === undefined ? '?' : String(failure.code);
  return command ? label + ' failed: ' + command + ' exit ' + code : label + ' failed (exit ' + code + ')';
}

// One skill's row, anchored by `data-ctm-skill-row="<name>"` so a reader (or a
// spec) can scope to THIS skill instead of a bare text match.
function _ctmSkillRowMarkup(name, claudeAgent, codexAgent) {
  var safeName = escHtml(name);
  // Each agent's shadow list carries every shadowed name; THIS row only owns the shadows whose
  // name is its own (a row for one service must not claim another's shadowing copy).
  var shadowsFor = function(agent) {
    return ((agent && agent.shadows) || []).filter(function(shadow) { return shadow && shadow.name === name; });
  };
  var claudeShadows = shadowsFor(claudeAgent);
  var codexShadows = shadowsFor(codexAgent);
  var codexLine = 'Codex: ' + escHtml(_ctmSkillInvocation(codexAgent, name, '$ctm:'));
  var sync = codexAgent && codexAgent.sync;
  if (codexAgent && codexAgent.lane === 'legacy' && sync && sync.reason) {
    codexLine += ' · not installed (' + escHtml(sync.reason) + ')';
  }
  var failureLines = [
    _ctmLaneFailureLine('Claude Code lane', claudeAgent && claudeAgent.failure),
    _ctmLaneFailureLine('Codex lane', codexAgent && codexAgent.failure),
  ].filter(Boolean).map(function(line) {
    return '<div style="font-size:10px;color:var(--red,#f7768e);margin-left:8px;">' + escHtml(line) + '</div>';
  }).join('');
  var shadowLines = claudeShadows.concat(codexShadows).map(function(shadow) {
    return '<div style="font-size:10px;color:var(--fg-dim,#565f89);margin-left:8px;">' +
      escHtml(_ctmSkillShadowLine(name, shadow)) + '</div>';
  }).join('');
  var lineStyle = 'font-size:11px;color:var(--fg-dim,#565f89);';
  return '<div data-ctm-skill-row="' + safeName + '" style="padding:3px 0;">' +
    '<div style="font-size:12px;color:var(--fg,#c0caf5);">' + safeName + '</div>' +
    '<div style="' + lineStyle + '">Claude Code: ' + escHtml(_ctmSkillInvocation(claudeAgent, name, '/ctm:')) + '</div>' +
    '<div style="' + lineStyle + '">' + codexLine + '</div>' +
    failureLines +
    shadowLines +
  '</div>';
}

function _ctmSkillsCardMarkup(skillsStatus) {
  var agents = (skillsStatus && skillsStatus.agents) || null;
  var names = (skillsStatus && skillsStatus.skills) || [];
  var header;
  if (skillsStatus && skillsStatus.enabled === false) header = 'CTM skills · plugin off';
  else if (skillsStatus && skillsStatus.version) header = 'CTM skills · plugin ctm ' + skillsStatus.version;
  else header = 'CTM skills · not built yet';
  return '<div style="display:flex;flex-direction:column;">' +
    '<div style="font-size:12px;color:var(--fg,#c0caf5);margin-bottom:4px;">' + escHtml(header) + '</div>' +
    names.map(function(name) {
      return _ctmSkillRowMarkup(name, agents ? agents.claude : null, agents ? agents.codex : null);
    }).join('') +
  '</div>';
}

