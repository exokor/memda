// @split-classic-member v3 packages/ctm/public/js/app/models-providers.js 2
// @split-classic-source-sha256 0ba574e4c663b2540f1238c9b23fd851054f11a0d24e191aa4dfedc4ee4b54fb
async function showAddProviderDialog(preselectedType, preferredConnection, options) {
  if (typeof preselectedType !== 'string') preselectedType = '';
  if (typeof preferredConnection !== 'string') preferredConnection = '';
  options = options || {};
  var editingGateway = options.existing || null;
  var prefill = options.prefill || null;
  var isPortkeyGatewayDialog = preferredConnection === 'portkey' || !!editingGateway;
  var pendingPortkeyProviderType = isPortkeyGatewayDialog ? preselectedType : '';
  var selectedType = isPortkeyGatewayDialog ? (pendingPortkeyProviderType || 'openai') : preselectedType;
  var existing = document.getElementById('add-provider-dialog');
  if (existing) existing.remove();

  var allTypes = [
    { value: 'anthropic', label: 'Anthropic (Claude)', category: 'Native' },
    { value: 'openai', label: 'OpenAI (GPT)', category: 'Native' },
    { value: 'google', label: 'Google (Gemini)', category: 'Native' },
    { value: 'deepseek', label: 'DeepSeek (V4)', category: 'Native' },
    { value: 'moonshot', label: 'Moonshot / Kimi', category: 'Native' },
    { value: 'zai', label: 'Z.AI (GLM)', category: 'Native' },
    { value: 'ollama', label: 'Ollama (Local)', category: 'Local' },
    { value: 'openai-compatible', label: 'Custom OpenAI-compatible', category: 'OpenAI-compatible' },
    { value: 'openai-compatible-openrouter', label: 'OpenRouter', category: 'OpenAI-compatible' },
    { value: 'openai-compatible-groq', label: 'Groq', category: 'OpenAI-compatible' },
    { value: 'openai-compatible-fireworks-ai', label: 'Fireworks AI', category: 'OpenAI-compatible' },
    { value: 'openai-compatible-together-ai', label: 'Together AI', category: 'OpenAI-compatible' },
    { value: 'openai-compatible-mistral-ai', label: 'Mistral AI', category: 'OpenAI-compatible' },
    { value: 'openai-compatible-x-ai', label: 'xAI', category: 'OpenAI-compatible' },
    { value: 'openai-compatible-cerebras', label: 'Cerebras', category: 'OpenAI-compatible' },
    { value: 'openai-compatible-deepinfra', label: 'DeepInfra', category: 'OpenAI-compatible' },
    { value: 'openai-compatible-nebius', label: 'Nebius AI Studio', category: 'OpenAI-compatible' },
    { value: 'openai-compatible-novita-ai', label: 'Novita AI', category: 'OpenAI-compatible' },
    { value: 'openai-compatible-perplexity-ai', label: 'Perplexity AI', category: 'OpenAI-compatible' },
    { value: 'openai-compatible-lm-studio', label: 'LM Studio', category: 'Local' },
    { value: 'openai-compatible-vllm', label: 'vLLM', category: 'Local' },
    { value: 'openai-compatible-llama-cpp', label: 'llama.cpp server', category: 'Local' },
  ];
  if (selectedType && !allTypes.some(function(t) { return t.value === selectedType; })) {
    allTypes.push({ value: selectedType, label: _providerTypeName(selectedType), category: 'Custom' });
  }

  var typeOptions = allTypes.map(function(t) {
    return '<option value="' + escHtml(t.value) + '"' + (selectedType === t.value ? ' selected' : '') + '>' + escHtml(t.label) + '</option>';
  }).join('');

  var dialog = document.createElement('div');
  dialog.id = 'add-provider-dialog';
  dialog.style.cssText = 'position:fixed;top:0;left:0;right:0;bottom:0;background:rgba(0,0,0,0.6);display:flex;align-items:center;justify-content:center;z-index:9999;';
  var inner = document.createElement('div');
  inner.style.cssText = 'background:#24283b;border-radius:10px;padding:24px;width:500px;max-width:92%;max-height:88vh;overflow:auto;border:1px solid #414868;';
  dialog.dataset.portkeyGateway = isPortkeyGatewayDialog ? '1' : '0';
  dialog.dataset.pendingProviderType = pendingPortkeyProviderType || '';
  if (editingGateway) dialog.dataset.portkeyEditGatewayId = editingGateway.id || '';
  var typeSelectHidden = (preselectedType || isPortkeyGatewayDialog) ? 'display:none;' : '';
  var connectionRowHidden = isPortkeyGatewayDialog ? 'display:none;' : '';
  var displayNameHidden = isPortkeyGatewayDialog ? 'display:none;' : '';
  var connectionOptions = isPortkeyGatewayDialog
    ? '<option value="direct">Direct API key</option><option value="portkey">Portkey gateway</option>'
    : '<option value="direct">Direct API key</option>';
  var dialogHtml =
    '<h3 style="margin:0 0 16px;color:#c0caf5;">' + (editingGateway ? 'Edit Portkey Gateway' : (isPortkeyGatewayDialog ? 'Connect Portkey Gateway' : (preselectedType ? 'Add Connection' : 'Add Provider'))) + '</h3>' +
    '<div id="detected-providers-section" style="margin-bottom:16px;"></div>' +
    '<div id="new-provider-type-picker" style="margin-bottom:12px;' + typeSelectHidden + '">' +
      '<label style="display:block;color:#565f89;font-size:0.85em;margin-bottom:4px;">Provider</label>' +
      '<input id="new-provider-type-search" type="search" placeholder="Search providers or OpenAI-compatible endpoints..." autocomplete="off" autocorrect="off" autocapitalize="off" spellcheck="false" style="width:100%;background:#1a1b26;color:#c0caf5;border:1px solid #414868;border-radius:6px;padding:8px;box-sizing:border-box;margin-bottom:8px;">' +
      '<select id="new-provider-type" aria-hidden="true" tabindex="-1" style="position:absolute;width:1px;height:1px;opacity:0;pointer-events:none;">' +
        typeOptions +
      '</select>' +
      '<div id="new-provider-type-list" role="listbox" aria-label="Provider options" style="display:grid;grid-template-columns:repeat(auto-fit,minmax(180px,1fr));gap:6px;max-height:220px;overflow:auto;padding-right:2px;"></div>' +
    '</div>' +
    '<div id="new-provider-connection-row" style="margin-bottom:12px;' + connectionRowHidden + '">' +
      '<label style="display:block;color:#565f89;font-size:0.85em;margin-bottom:4px;">Connection</label>' +
      '<select id="new-provider-connection" style="width:100%;background:#1a1b26;color:#c0caf5;border:1px solid #414868;border-radius:6px;padding:8px;">' +
        connectionOptions +
      '</select>' +
    '</div>' +
    '<div style="margin-bottom:12px;">' +
      '<label style="display:block;color:#565f89;font-size:0.85em;margin-bottom:4px;">Label</label>' +
      '<input id="new-provider-label" type="text" placeholder="e.g. eval, staging, prod" autocomplete="off" autocorrect="off" autocapitalize="off" spellcheck="false" style="width:100%;background:#1a1b26;color:#c0caf5;border:1px solid #414868;border-radius:6px;padding:8px;box-sizing:border-box;">' +
      '<div id="new-provider-label-hint" style="font-size:10px;color:#565f89;margin-top:3px;">Used to identify this route. Leave blank for the default direct instance.</div>' +
    '</div>' +
    '<div id="new-provider-display-name-row" style="margin-bottom:12px;' + displayNameHidden + '">' +
      '<label style="display:block;color:#565f89;font-size:0.85em;margin-bottom:4px;">Display Name</label>' +
      '<input id="new-provider-name" type="text" placeholder="e.g. My OpenAI" autocomplete="off" style="width:100%;background:#1a1b26;color:#c0caf5;border:1px solid #414868;border-radius:6px;padding:8px;box-sizing:border-box;">' +
    '</div>' +
    '<div style="margin-bottom:12px;">' +
      '<label id="new-provider-key-label" style="display:block;color:#565f89;font-size:0.85em;margin-bottom:4px;">API Key</label>' +
      '<input id="new-provider-key" type="password" placeholder="API key" autocomplete="new-password" autocorrect="off" autocapitalize="off" spellcheck="false" style="width:100%;background:#1a1b26;color:#c0caf5;border:1px solid #414868;border-radius:6px;padding:8px;box-sizing:border-box;">' +
    '</div>' +
    '<div style="margin-bottom:12px;">' +
      '<label id="new-provider-url-label" style="display:block;color:#565f89;font-size:0.85em;margin-bottom:4px;">Base URL (optional)</label>' +
      '<input id="new-provider-url" type="text" placeholder="https://api.openai.com/v1" autocomplete="off" autocorrect="off" autocapitalize="off" spellcheck="false" inputmode="url" style="width:100%;background:#1a1b26;color:#c0caf5;border:1px solid #414868;border-radius:6px;padding:8px;box-sizing:border-box;">' +
    '</div>' +
    // Only shown for openai-compatible*/ollama — toggled in
    // updateProviderPlaceholders(). Present in the DOM for every type so a
    // type switch doesn't need to rebuild the dialog.
    '<div id="new-provider-ca-cert-row" style="margin-bottom:12px;display:none;">' +
      '<label id="new-provider-ca-cert-label" style="display:block;color:#565f89;font-size:0.85em;margin-bottom:4px;">CA certificate (PEM, optional)</label>' +
      '<textarea id="new-provider-ca-cert" rows="4" placeholder="-----BEGIN CERTIFICATE-----" autocomplete="off" autocorrect="off" autocapitalize="off" spellcheck="false" style="width:100%;background:#1a1b26;color:#c0caf5;border:1px solid #414868;border-radius:6px;padding:8px;box-sizing:border-box;font-family:monospace;font-size:11px;resize:vertical;"></textarea>' +
      '<div id="new-provider-ca-cert-hint" style="font-size:10px;color:#565f89;margin-top:3px;">For a self-hosted endpoint behind a private/self-signed TLS certificate.</div>' +
    '</div>' +
    _portkeyDialogAdvancedHtml(!!editingGateway) +
    '<div id="new-provider-status" style="margin-bottom:12px;font-size:0.85em;"></div>' +
    '<div style="display:flex;gap:8px;justify-content:flex-end;">' +
      '<button id="btn-test-provider" style="padding:6px 14px;border-radius:6px;background:#414868;color:#c0caf5;border:none;cursor:pointer;">Test Connection</button>' +
      '<button id="btn-cancel-provider" style="padding:6px 14px;border-radius:6px;background:#414868;color:#c0caf5;border:none;cursor:pointer;">Cancel</button>' +
      '<button id="btn-save-provider" style="padding:6px 14px;border-radius:6px;background:#7aa2f7;color:#1a1b26;border:none;cursor:pointer;font-weight:600;">Save</button>' +
    '</div>';
  inner.innerHTML = DOMPurify.sanitize(dialogHtml, { ADD_TAGS: ['details', 'summary', 'textarea'], ADD_ATTR: ['style', 'open', 'autocomplete', 'autocorrect', 'autocapitalize', 'spellcheck', 'inputmode', 'role', 'aria-label', 'aria-hidden', 'tabindex', 'placeholder', 'rows'] });
  dialog.appendChild(inner);
  document.body.appendChild(dialog);
  dialog.addEventListener('click', function(e) { if (e.target === dialog) dialog.remove(); });
  document.getElementById('btn-test-provider').addEventListener('click', testProviderConnection);
  document.getElementById('btn-cancel-provider').addEventListener('click', function() { dialog.remove(); });
  document.getElementById('btn-save-provider').addEventListener('click', saveNewProvider);

  // Update placeholders when provider type changes
  var providerHints = {
    anthropic: { name: 'e.g. My Anthropic', key: 'Anthropic API key', url: 'https://api.anthropic.com' },
    openai:    { name: 'e.g. My OpenAI', key: 'OpenAI API key', url: 'https://api.openai.com/v1' },
    google:    { name: 'e.g. My Gemini', key: 'AIza...', url: 'https://generativelanguage.googleapis.com' },
    deepseek:  { name: 'e.g. My DeepSeek', key: 'DeepSeek API key', url: 'https://api.deepseek.com' },
    moonshot:  { name: 'e.g. My Kimi', key: 'Moonshot API key', url: 'https://api.moonshot.ai/v1' },
    zai:       { name: 'e.g. My Z.AI', key: 'Z.AI API key', url: 'https://api.z.ai/api/paas/v4/' },
    ollama:    { name: 'e.g. Local Ollama', key: '(not required)', url: 'http://127.0.0.1:11434' },
    'openai-compatible': { name: 'e.g. Fireworks, Together, LM Studio', key: 'OpenAI-compatible API key', url: 'https://api.example.com/v1' },
    'openai-compatible-openrouter': { name: 'e.g. OpenRouter', key: 'OpenRouter API key', url: 'https://openrouter.ai/api/v1' },
    'openai-compatible-groq': { name: 'e.g. Groq', key: 'Groq API key', url: 'https://api.groq.com/openai/v1' },
    'openai-compatible-fireworks-ai': { name: 'e.g. Fireworks AI', key: 'Fireworks API key', url: 'https://api.fireworks.ai/inference/v1' },
    'openai-compatible-together-ai': { name: 'e.g. Together AI', key: 'Together API key', url: 'https://api.together.xyz/v1' },
    'openai-compatible-mistral-ai': { name: 'e.g. Mistral AI', key: 'Mistral API key', url: 'https://api.mistral.ai/v1' },
    'openai-compatible-x-ai': { name: 'e.g. xAI', key: 'xAI API key', url: 'https://api.x.ai/v1' },
    'openai-compatible-cerebras': { name: 'e.g. Cerebras', key: 'Cerebras API key', url: 'https://api.cerebras.ai/v1' },
    'openai-compatible-deepinfra': { name: 'e.g. DeepInfra', key: 'DeepInfra API key', url: 'https://api.deepinfra.com/v1/openai' },
    'openai-compatible-nebius': { name: 'e.g. Nebius', key: 'Nebius API key', url: 'https://api.studio.nebius.ai/v1' },
    'openai-compatible-novita-ai': { name: 'e.g. Novita', key: 'Novita API key', url: 'https://api.novita.ai/v3/openai' },
    'openai-compatible-perplexity-ai': { name: 'e.g. Perplexity', key: 'Perplexity API key', url: 'https://api.perplexity.ai' },
    'openai-compatible-lm-studio': { name: 'e.g. LM Studio', key: '(not required)', url: 'http://127.0.0.1:1234/v1' },
    'openai-compatible-vllm': { name: 'e.g. vLLM', key: '(optional)', url: 'http://127.0.0.1:8000/v1' },
    'openai-compatible-llama-cpp': { name: 'e.g. llama.cpp', key: '(optional)', url: 'http://127.0.0.1:8080/v1' },
  };
  function updateProviderPlaceholders() {
    var type = document.getElementById('new-provider-type').value;
    var connection = document.getElementById('new-provider-connection').value;
    var h = providerHints[type] || (/^openai-compatible-/.test(type) ? providerHints['openai-compatible'] : providerHints.openai);
    var isLocal = type === 'ollama';
    if (isLocal && connection !== 'direct') {
      document.getElementById('new-provider-connection').value = 'direct';
      connection = 'direct';
    }
    var isPortkey = connection === 'portkey';
    document.getElementById('new-provider-connection-row').style.display = isLocal ? 'none' : '';
    if (isPortkeyGatewayDialog) document.getElementById('new-provider-connection-row').style.display = 'none';
    document.getElementById('new-provider-name').placeholder = isPortkey ? (_providerTypeName(type) + ' via Portkey') : h.name;
    document.getElementById('new-provider-key-label').textContent = isPortkey ? 'Portkey API Key' : 'API Key';
    document.getElementById('new-provider-key').placeholder = isPortkey ? 'Portkey API key' : h.key;
    document.getElementById('new-provider-url-label').textContent = isPortkey ? 'Gateway URL (optional)' : 'Base URL (optional)';
    if (type === 'openai-compatible' || /^openai-compatible-/.test(type)) document.getElementById('new-provider-url-label').textContent = 'Base URL';
    document.getElementById('new-provider-url').placeholder = isPortkey ? 'Leave blank if your team uses api.portkey.ai' : h.url;
    var urlEl = document.getElementById('new-provider-url');
    var knownDefaultUrls = Object.keys(providerHints).map(function(k) { return providerHints[k].url; }).concat(['https://api.portkey.ai', 'https://api.portkey.ai/v1']);
    // The server resolves the host from a closed candidate list, so a
    // blank URL must STAY blank — never pre-filled with a guess.
    if (isPortkey && knownDefaultUrls.indexOf(urlEl.value) >= 0) urlEl.value = '';
    if (!isPortkey && /^openai-compatible-/.test(type) && (!urlEl.value || knownDefaultUrls.indexOf(urlEl.value) >= 0)) urlEl.value = h.url;
    else if (!isPortkey && knownDefaultUrls.indexOf(urlEl.value) >= 0) urlEl.value = '';
    var labelHint = document.getElementById('new-provider-label-hint');
    if (labelHint) labelHint.textContent = isPortkeyGatewayDialog ? 'Optional name for this Portkey account or config.' : (isPortkey ? 'Leave blank for the default Portkey route, or use labels like prod and eval.' : 'Used to identify this route. Leave blank for the default direct instance.');
    // CA field only for a self-hosted TLS endpoint — mirrors
    // the openai-compatible-*/ollama branching above.
    var caCertRow = document.getElementById('new-provider-ca-cert-row');
    if (caCertRow) {
      var showCaCert = !isPortkey && (type === 'ollama' || type === 'openai-compatible' || /^openai-compatible-/.test(type));
      caCertRow.style.display = showCaCert ? '' : 'none';
    }
  }
  function renderProviderTypePicker() {
    var list = document.getElementById('new-provider-type-list');
    var search = document.getElementById('new-provider-type-search');
    var select = document.getElementById('new-provider-type');
    if (!list || !select) return;
    var q = String(search && search.value || '').trim().toLowerCase();
    var matches = allTypes.filter(function(typeInfo) {
      if (!q) return true;
      return String(typeInfo.label || '').toLowerCase().indexOf(q) >= 0 ||
        String(typeInfo.category || '').toLowerCase().indexOf(q) >= 0 ||
        String(typeInfo.value || '').toLowerCase().indexOf(q) >= 0;
    });
    list.textContent = '';
    if (!matches.length) {
      var empty = document.createElement('div');
      empty.style.cssText = 'grid-column:1/-1;color:#565f89;border:1px dashed #414868;border-radius:6px;padding:10px;font-size:12px;';
      empty.textContent = 'No provider templates match. Use Custom OpenAI-compatible for any /v1-compatible endpoint.';
      list.appendChild(empty);
      return;
    }
    matches.forEach(function(typeInfo) {
      var active = select.value === typeInfo.value;
      var btn = document.createElement('button');
      btn.type = 'button';
      btn.dataset.providerOption = typeInfo.value;
      btn.setAttribute('role', 'option');
      btn.setAttribute('aria-selected', active ? 'true' : 'false');
      btn.style.cssText = 'text-align:left;border:1px solid ' + (active ? '#7aa2f7' : '#414868') + ';background:' + (active ? 'rgba(122,162,247,0.16)' : '#1a1b26') + ';color:#c0caf5;border-radius:7px;padding:8px;cursor:pointer;min-width:0;';
      var name = document.createElement('div');
      name.style.cssText = 'font-size:12px;font-weight:700;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;';
      name.textContent = typeInfo.label;
      var category = document.createElement('div');
      category.style.cssText = 'font-size:10px;color:#565f89;margin-top:3px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;';
      category.textContent = typeInfo.category || 'Provider';
      btn.appendChild(name);
      btn.appendChild(category);
      btn.addEventListener('click', function() {
        select.value = typeInfo.value;
        select.dispatchEvent(new Event('change', { bubbles: true }));
      });
      list.appendChild(btn);
    });
  }
  document.getElementById('new-provider-type').addEventListener('change', function() {
    updateProviderPlaceholders();
    renderProviderTypePicker();
  });
  document.getElementById('new-provider-connection').addEventListener('change', updateProviderPlaceholders);
  var providerTypeSearch = document.getElementById('new-provider-type-search');
  if (providerTypeSearch) {
    providerTypeSearch.addEventListener('input', renderProviderTypePicker);
    providerTypeSearch.addEventListener('keydown', function(event) {
      if (event.key === 'Enter') {
        var first = document.querySelector('#new-provider-type-list [data-provider-option]');
        if (first) {
          event.preventDefault();
          first.click();
        }
      }
    });
  }
  if (preferredConnection === 'portkey') {
    var connectionEl = document.getElementById('new-provider-connection');
    if (connectionEl) connectionEl.value = 'portkey';
  }
  updateProviderPlaceholders();
  renderProviderTypePicker();

  if (prefill) {
    if (prefill.label) document.getElementById('new-provider-label').value = prefill.label;
    if (prefill.apiKey) document.getElementById('new-provider-key').value = prefill.apiKey;
    if (prefill.baseUrl) document.getElementById('new-provider-url').value = prefill.baseUrl;
  }
  if (editingGateway) {
    document.getElementById('new-provider-label').value = editingGateway.label || '';
    document.getElementById('new-provider-url').value = editingGateway.base_url || '';
    document.getElementById('new-provider-control-plane-url').value = editingGateway.control_plane_url || '';
    document.getElementById('new-provider-key').value = '';
    document.getElementById('new-provider-key').placeholder = _portkeyKeyKeepPlaceholder(editingGateway.key_masked);
    // The card's own Test button probes the SAVED credential; this one would
    // test a blank key, so it has no meaning here.
    document.getElementById('btn-test-provider').style.display = 'none';
    dialog.dataset.portkeyEditBaseline = JSON.stringify({
      label: editingGateway.label || '',
      baseUrl: editingGateway.base_url || '',
      controlPlaneUrl: editingGateway.control_plane_url || '',
    });
  }

  // Scan for env keys when adding a new provider type or connecting a gateway.
  if (!editingGateway && ((!preselectedType && !isPortkeyGatewayDialog) || isPortkeyGatewayDialog)) {
    scanForProviderKeys();
  } else {
    var detectedSection = document.getElementById('detected-providers-section');
    if (detectedSection) detectedSection.style.display = 'none';
  }
}

async function scanForProviderKeys() {
  var section = document.getElementById('detected-providers-section');
  if (!section) return;
  section.textContent = '';
  var scanning = document.createElement('div');
  scanning.style.cssText = 'color:#565f89;font-size:12px;';
  scanning.textContent = 'Scanning for API keys...';
  section.appendChild(scanning);
  try {
    var res = await fetch('/api/models/detect-keys?token=' + state.token);
    var data = await res.json();
    section.textContent = '';
    var inGatewayDialog = !!(document.getElementById('add-provider-dialog') && document.getElementById('add-provider-dialog').dataset.portkeyGateway === '1');
    var providerRows = inGatewayDialog ? [] : (data.detected || []);
    var gatewayRows = data.gateways || [];
    if (providerRows.length > 0 || gatewayRows.length > 0) {
      var header = document.createElement('div');
      header.style.cssText = 'margin-bottom:8px;font-size:12px;color:#9ece6a;';
      header.textContent = 'Found ' + (providerRows.length + gatewayRows.length) + ' credential(s) in environment:';
      section.appendChild(header);
      providerRows.forEach(function(d) {
        var row = document.createElement('div');
        row.style.cssText = 'display:flex;align-items:center;justify-content:space-between;padding:8px;background:#1a1b26;border-radius:6px;margin-bottom:6px;border:1px solid #414868;';
        var info = document.createElement('div');
        var nameEl = document.createElement('strong');
        nameEl.style.color = '#c0caf5';
        nameEl.textContent = d.name;
        info.appendChild(nameEl);
        info.appendChild(document.createTextNode(' '));
        var srcEl = document.createElement('span');
        srcEl.style.cssText = 'color:#565f89;font-size:11px;';
        srcEl.textContent = '(' + d.source + ')';
        info.appendChild(srcEl);
        info.appendChild(document.createElement('br'));
        var keyEl = document.createElement('span');
        keyEl.style.cssText = 'color:#565f89;font-size:11px;font-family:monospace;';
        keyEl.textContent = d.apiKeyMasked;
        info.appendChild(keyEl);
        row.appendChild(info);
        var btn = document.createElement('button');
        btn.style.cssText = 'background:#7aa2f7;color:#1a1b26;border:none;border-radius:4px;padding:4px 10px;cursor:pointer;font-size:12px;font-weight:600;';
        btn.textContent = 'Use';
        btn.dataset.providerType = d.type;
        btn.addEventListener('click', function() { autoSetupProvider(this.dataset.providerType); });
        row.appendChild(btn);
        section.appendChild(row);
      });
      gatewayRows.forEach(function(d) {
        var row = document.createElement('div');
        row.style.cssText = 'display:flex;align-items:center;justify-content:space-between;padding:8px;background:#1a1b26;border-radius:6px;margin-bottom:6px;border:1px solid #414868;';
        var info = document.createElement('div');
        var nameEl = document.createElement('strong');
        nameEl.style.color = '#c0caf5';
        nameEl.textContent = d.name || 'Portkey gateway';
        info.appendChild(nameEl);
        info.appendChild(document.createTextNode(' '));
        var srcEl = document.createElement('span');
        srcEl.style.cssText = 'color:#565f89;font-size:11px;';
        srcEl.textContent = '(' + d.source + ')';
        info.appendChild(srcEl);
        info.appendChild(document.createElement('br'));
        var keyEl = document.createElement('span');
        keyEl.style.cssText = 'color:#565f89;font-size:11px;font-family:monospace;';
        keyEl.textContent = d.apiKeyMasked || '';
        info.appendChild(keyEl);
        if (d.hasProvider || d.hasVirtualKey || d.hasConfig) {
          info.appendChild(document.createTextNode(' '));
          var detailEl = document.createElement('span');
          detailEl.style.cssText = 'color:#565f89;font-size:11px;';
          detailEl.textContent = [d.hasProvider ? 'provider' : '', d.hasVirtualKey ? 'virtual key' : '', d.hasConfig ? 'config' : ''].filter(Boolean).join(' + ');
          info.appendChild(detailEl);
        }
        row.appendChild(info);
        var btn = document.createElement('button');
        btn.style.cssText = 'background:#7dcfff;color:#1a1b26;border:none;border-radius:4px;padding:4px 10px;cursor:pointer;font-size:12px;font-weight:600;';
        btn.textContent = d.canAutoConfigure ? 'Use' : 'Configure';
        btn.dataset.gatewaySource = d.source || '';
        btn.dataset.gatewayLabel = d.label || '';
        btn.addEventListener('click', function() { autoSetupGateway(d.source || '', d.baseUrl || '', d.label || ''); });
        row.appendChild(btn);
        section.appendChild(row);
      });
    } else {
      var noKeys = document.createElement('div');
      noKeys.style.cssText = 'color:#565f89;font-size:12px;';
      noKeys.textContent = 'No new API keys found in environment. Enter manually below.';
      section.appendChild(noKeys);
    }
  } catch (e) {
    section.textContent = '';
  }
}

// detect-keys sends a DISPLAY name or nothing (never a gateway label)
// and only a MASKED key — prefer the server-sent label, fall back to the detector id.
function _portkeyDetectedGatewayLabel(source, label) { const s = String(source || ''); return label || (s.startsWith('detector:') ? s.slice(9) : 'portkey'); }
function autoSetupGateway(source, baseUrl, label) {
  showAddProviderDialog('', 'portkey', { prefill: { label: _portkeyDetectedGatewayLabel(source, label), baseUrl: baseUrl || _portkeyDefaultBaseUrl('openai') } });
}

async function autoSetupProvider(type) {
  var section = document.getElementById('detected-providers-section');
  var btn = section ? section.querySelector('button[data-provider-type="' + type + '"]') : null;
  if (btn) { btn.disabled = true; btn.textContent = 'Setting up...'; }
  try {
    var res = await fetch('/api/models/auto-setup?token=' + state.token, {
      method: 'POST', headers: {'Content-Type': 'application/json'},
      body: JSON.stringify({ type: type })
    });
    var data = await res.json();
    if (data.ok) {
      if (btn) { btn.textContent = 'Done!'; btn.style.background = '#9ece6a'; }
      var dlg = document.getElementById('add-provider-dialog');
      if (dlg) setTimeout(function() { dlg.remove(); showModelsPanel({ force: true }); }, 600);
    } else {
      if (btn) { btn.textContent = data.error || 'Failed'; btn.style.background = '#f7768e'; btn.disabled = false; }
    }
  } catch (e) {
    if (btn) { btn.textContent = 'Error'; btn.style.background = '#f7768e'; btn.disabled = false; }
  }
}

function _collectNewProviderPayload() {
  var dlg = document.getElementById('add-provider-dialog');
  var isPortkeyGateway = !!(dlg && dlg.dataset.portkeyGateway === '1');
  var pendingProviderType = dlg ? (dlg.dataset.pendingProviderType || '') : '';
  var selectedType = isPortkeyGateway ? (pendingProviderType || 'openai') : document.getElementById('new-provider-type').value;
  var type = selectedType;
  var connection = isPortkeyGateway ? 'portkey' : (document.getElementById('new-provider-connection').value || 'direct');
  if (type === 'ollama') connection = 'direct';
  var label = (document.getElementById('new-provider-label').value || '').trim();
  var nameInput = (document.getElementById('new-provider-name').value || '').trim();
  var apiKey = document.getElementById('new-provider-key').value;
  var baseUrl = (document.getElementById('new-provider-url').value || '').trim();
  var caCertInput = document.getElementById('new-provider-ca-cert');
  var caCert = (caCertInput && caCertInput.value || '').trim();
  var customHeaders = null;
  var idSlug = label ? label.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 40) : 'default';
  var openaiCompatible = selectedType === 'openai-compatible' || /^openai-compatible-/.test(selectedType);
  if (selectedType === 'openai-compatible') {
    var providerSlug = (nameInput || label || 'custom')
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-|-$/g, '')
      .slice(0, 32) || 'custom';
    type = 'openai-compatible-' + providerSlug;
  }
  if (connection === 'portkey') {
    idSlug = label ? ('portkey-' + idSlug).replace(/^portkey-portkey-/, 'portkey-') : 'portkey';
    // A blank URL on the Portkey GATEWAY dialog must reach the
    // server blank — the server resolves the host itself, and
    // dedupes by fingerprint alone only when baseUrl is blank. A
    // non-gateway Portkey-connection provider still defaults its base URL
    // (it has no resolver behind it).
    if (!baseUrl && !isPortkeyGateway) baseUrl = _portkeyDefaultBaseUrl(type);
    // The gateway key is the ONLY Portkey header this dialog can send.
    // Test Connection must exercise exactly what a saved gateway will carry —
    // a config id or a virtual key would make Test pass on a route the saved
    // gateway never takes, and the user could neither see nor clear it.
    var headers = {};
    if (apiKey) headers['x-portkey-api-key'] = apiKey;
    if (Object.keys(headers).length) customHeaders = JSON.stringify(headers);
  }
  var id = type + '-' + idSlug;
  var name = nameInput;
  if (!name) {
    name = connection === 'portkey'
      ? (_providerTypeName(type) + ' via Portkey' + (label ? ' (' + label + ')' : ''))
      : (_providerTypeName(type) + (label ? ' (' + label.charAt(0).toUpperCase() + label.slice(1) + ')' : ''));
  }
  return {
    type: type,
    connection: connection,
    id: id,
    label: label,
    name: name,
    apiKey: apiKey,
    baseUrl: baseUrl,
    caCert: caCert,
    customHeaders: customHeaders,
    portkeyGateway: isPortkeyGateway,
    openaiCompatible: openaiCompatible,
    pendingProviderType: pendingProviderType,
  };
}

function _setNewProviderStatusError(message) {
  var statusEl = document.getElementById('new-provider-status');
  if (!statusEl) return;
  statusEl.textContent = '';
  var err = document.createElement('span');
  err.style.color = '#f7768e';
  err.textContent = message;
  statusEl.appendChild(err);
}

async function testProviderConnection() {
  var statusEl = document.getElementById('new-provider-status');
  statusEl.textContent = '';
  var span = document.createElement('span');
  span.style.color = '#e0af68';
  span.textContent = 'Testing...';
  statusEl.appendChild(span);
  try {
    var payload = _collectNewProviderPayload();
    if (payload.openaiCompatible && !payload.baseUrl) {
      _setNewProviderStatusError('Base URL is required for a custom OpenAI-compatible provider.');
      return;
    }
    var res = await fetch('/api/models/test-connection?token=' + state.token, {
      method: 'POST', headers: {'Content-Type': 'application/json'},
      body: JSON.stringify({
        type: payload.type,
        apiKey: payload.apiKey,
        baseUrl: payload.baseUrl || undefined,
        customHeaders: payload.customHeaders || undefined,
        caCert: payload.caCert || undefined,
      })
    });
    var data = await res.json();
    statusEl.textContent = '';
    var result = document.createElement('span');
    if (data.ok) {
      result.style.color = '#9ece6a';
      result.textContent = 'Connected! Found ' + (data.models ? data.models.length : 0) + ' models.';
    } else {
      result.style.color = '#f7768e';
      result.textContent = 'Failed: ' + (data.error || 'Unknown error');
    }
    statusEl.appendChild(result);
    if (!data.ok && data.tls === true && window.ModelsProviderTls) window.ModelsProviderTls.showTestHint(data.hint, result);
  } catch (e) {
    statusEl.textContent = '';
    var errSpan = document.createElement('span');
    errSpan.style.color = '#f7768e';
    errSpan.textContent = 'Error: ' + e.message;
    statusEl.appendChild(errSpan);
  }
}

// edit-in-place — ONE PATCH carrying only the changed fields, and
// no follow-up unscoped sync (the server syncs this gateway itself when the
// credential actually moved).
async function savePortkeyGatewayEdit(dlg) {
  var gatewayId = dlg.dataset.portkeyEditGatewayId || '';
  var baseline = {};
  try { baseline = JSON.parse(dlg.dataset.portkeyEditBaseline || '{}'); } catch { baseline = {}; /* expected: a dataset value only this dialog writes; an empty baseline just sends every field */ }
  var controlPlaneEl = document.getElementById('new-provider-control-plane-url');
  var body = _portkeyGatewayPatchBody(baseline, {
    label: (document.getElementById('new-provider-label').value || '').trim(),
    baseUrl: (document.getElementById('new-provider-url').value || '').trim(),
    controlPlaneUrl: ((controlPlaneEl && controlPlaneEl.value) || '').trim(),
    apiKey: document.getElementById('new-provider-key').value,
  });
  // An empty diff is not a save — say so and keep the dialog open rather
  // than closing on a no-op the user will read as "saved".
  if (!Object.keys(body).length) { _setNewProviderStatusError('Nothing changed'); return; }
  var res = await fetch('/api/models/gateways/portkey/' + encodeURIComponent(gatewayId) + '?token=' + state.token, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  var data = await res.json().catch(function() { return {}; });
  if (!res.ok || data.error || data.ok === false) {
    var message = data.error || data.message || ('Failed to save gateway (HTTP ' + res.status + ')');
    _setNewProviderStatusError(message);
    // The card the user came from must carry the failure too.
    if (typeof setPortkeyCardActionError === 'function') setPortkeyCardActionError(gatewayId, 'edit', message);
    return;
  }
  dlg.remove();
  // The card refreshes itself (and polls if the server started a
  // resolution) — never a whole-panel reload. The dialog is already gone, so
  // a failure here has nowhere to report except the section —
  // without the catch it would be an unhandled rejection and the user would
  // see a saved gateway whose card never updated, with no explanation.
  if (typeof refreshPortkeyGatewayCard === 'function') {
    try {
      await refreshPortkeyGatewayCard(gatewayId);
    } catch (e) {
      if (typeof setPortkeyGatewaysSectionError === 'function') {
        setPortkeyGatewaysSectionError('Saved, but the card could not be refreshed · ' + ((e && e.message) ? e.message : String(e)));
      }
    }
  }
}

async function saveNewProvider() {
  var editDlg = document.getElementById('add-provider-dialog');
  if (editDlg && editDlg.dataset.portkeyEditGatewayId) return savePortkeyGatewayEdit(editDlg);
  var payload = _collectNewProviderPayload();
  var type = payload.type;
  var id = payload.id;
  if (payload.openaiCompatible && !payload.baseUrl) {
    _setNewProviderStatusError('Base URL is required for a custom OpenAI-compatible provider.');
    return;
  }
  if (payload.portkeyGateway) {
    var gatewayRes = await fetch('/api/models/gateways/portkey?token=' + state.token, {
      method: 'POST',
      headers: {'Content-Type': 'application/json'},
      // A blank URL is sent as nothing at all — the server resolves
      // the host from its closed candidate list.
      body: JSON.stringify({
        label: payload.label,
        apiKey: payload.apiKey,
        baseUrl: payload.baseUrl || undefined,
      }),
    });
    var gatewayData = await gatewayRes.json().catch(function() { return {}; });
    if (!gatewayRes.ok || gatewayData.error || gatewayData.ok === false) {
      _setNewProviderStatusError(gatewayData.error || gatewayData.message || 'Failed to save Portkey gateway');
      return;
    }
    var gatewayDlg = document.getElementById('add-provider-dialog');
    if (gatewayDlg) gatewayDlg.remove();
    // The section re-renders from a fresh list and the new card polls
    // itself until the server's resolution settles. The dialog is already
    // gone, so a failure here reports on the section rather
    // than becoming an unhandled rejection with a silently empty list.
    if (typeof reloadPortkeyGatewaysSection === 'function') {
      try {
        await reloadPortkeyGatewaysSection(gatewayData.gatewayId);
      } catch (e) {
        if (typeof setPortkeyGatewaysSectionError === 'function') {
          setPortkeyGatewaysSectionError('Gateway saved, but the list could not be reloaded · ' + ((e && e.message) ? e.message : String(e)));
        }
      }
    }
    return;
  }
  // Validate instance_id format
  if (!/^[a-z][a-z0-9-]*-[a-z0-9-]+$/.test(id) || id.length > 90) {
    var statusEl = document.getElementById('new-provider-status');
    if (statusEl) { statusEl.textContent = ''; var err = document.createElement('span'); err.style.color = '#f7768e'; err.textContent = 'Invalid label — use only letters, numbers, hyphens'; statusEl.appendChild(err); }
    return;
  }
  var saveRes = await fetch('/api/models/providers?token=' + state.token, {
    method: 'POST', headers: {'Content-Type': 'application/json'},
    body: JSON.stringify({
      id: id,
      name: payload.name,
      type: type,
      apiKeyEncrypted: payload.apiKey,
      baseUrl: payload.baseUrl || null,
      customHeaders: payload.customHeaders || null,
      caCert: payload.caCert || undefined,
      enabled: 1,
    })
  });
  try {
    var saveData = await saveRes.json();
    if (!saveRes.ok || (saveData && saveData.error)) {
      var statusEl = document.getElementById('new-provider-status');
      if (statusEl) { statusEl.textContent = ''; var err = document.createElement('span'); err.style.color = '#f7768e'; err.textContent = saveData.error || 'Failed to save provider'; statusEl.appendChild(err); }
      return;
    }
  } catch(e) {}
  // Auto-detect and save models
  try {
    var res = await fetch('/api/models/test-connection?token=' + state.token, {
      method: 'POST', headers: {'Content-Type': 'application/json'},
      body: JSON.stringify({
        type: type,
        apiKey: payload.apiKey,
        baseUrl: payload.baseUrl || undefined,
        customHeaders: payload.customHeaders || undefined,
        caCert: payload.caCert || undefined,
      })
    });
    var data = await res.json();
    if (data.ok && data.models) {
      for (var i = 0; i < data.models.length; i++) {
        var m = data.models[i];
        var regRes = await fetch('/api/models/registry?token=' + state.token, {
          method: 'POST', headers: {'Content-Type': 'application/json'},
          body: JSON.stringify({
            id: id + ':' + m.id, providerId: id, modelId: m.id,
            displayName: m.name, capabilities: m.capabilities || ['code'],
            source: payload.connection === 'portkey' ? 'portkey' : 'catalog',
            verificationStatus: payload.connection === 'portkey' ? 'unverified' : 'verified',
            speedTier: 3, enabled: 1,
          })
        });
        if (!regRes.ok) {
          var regBody = await regRes.json().catch(function() { /* expected: an empty error body; the HTTP status is reported instead */ return {}; });
          var firstFailure = 'Could not register ' + m.id + ': ' + (regBody.error || ('HTTP ' + regRes.status));
          var failEl = document.getElementById('new-provider-status');
          if (failEl) { failEl.textContent = ''; var failSpan = document.createElement('span'); failSpan.style.color = '#f7768e'; failSpan.textContent = firstFailure; failEl.appendChild(failSpan); }
          showModelsPanel({ force: true });
          return;
        }
      }
    }
  } catch (e) { /* ignore auto-detect failures */ }
  var dlg = document.getElementById('add-provider-dialog');
  if (dlg) dlg.remove();
  if (window.ModelsProviderTls && saveData && saveData.ca_cert) window.ModelsProviderTls.showCaNotice(saveData.ca_cert, true);
  showModelsPanel({ force: true });
}

