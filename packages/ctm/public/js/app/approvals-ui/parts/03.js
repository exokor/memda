// @split-classic-member v3 packages/ctm/public/js/app/approvals-ui.js 3
// @split-classic-source-sha256 54fc378340cc5834c4be7a43b9945ea4f0a43dc3b184fa80f0af453dc787d0cb

async function scanAutoApprovals() {
  const btn = document.getElementById('aa-scan-btn');
  if (!btn) return;
  btn.disabled = true;
  btn.textContent = 'Analyzing...';
  try {
    const res = await fetch(`/api/auto-approvals/scan?token=${state.token}`, { method: 'POST' });
    if (!res.ok) throw new Error(`Server error ${res.status}`);
    const data = await res.json();
    if (data.error) throw new Error(data.error);
    arState.suggestions = (data.suggestions || []).filter(s =>
      !arState.rules.some(r => r.label === s.label)
    );
    btn.textContent = `Analyzed (${data.scannedFiles} files, ${data.rawPairs || 0} approvals)`;
    if (arState.activeTab === 'suggestions') renderArContent();
  } catch (e) {
    btn.textContent = 'Analysis Failed';
    toast('History scan failed: ' + e.message, { type: 'error' });
    console.error(e);
  }
  setTimeout(() => { btn.disabled = false; btn.textContent = 'Analyze History'; }, 4000);
}

async function toggleArRule(id, enabled) {
  try {
    await fetch(`/api/approval-rules/toggle?token=${state.token}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ id, enabled }),
    });
    const rule = arState.rules.find(r => r.id === id);
    if (rule) rule.enabled = enabled ? 1 : 0;
    renderArContent();
  } catch (e) { console.error(e); }
}

async function deleteArRule(id) {
  if (!confirm('Delete this learned rule?')) return;
  try {
    await fetch(`/api/approval-rules/${id}?token=${state.token}`, { method: 'DELETE' });
    arState.rules = arState.rules.filter(r => r.id !== id);
    renderArContent();
  } catch (e) { console.error(e); }
}

async function resolveEscalation(decisionId, decision, sessionId) {
  try {
    await fetch(`/api/approval-decisions/${decisionId}/resolve?token=${state.token}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ decision, sessionId }),
    });
    arState.pending = arState.pending.filter(p => p.id !== decisionId);
    const count = arState.pending.length;
    const badge = document.getElementById('ar-pending-badge');
    const collBadge = document.getElementById('ar-collapsed-badge');
    if (badge) { badge.textContent = count; badge.style.display = count > 0 ? '' : 'none'; }
    if (collBadge) { collBadge.textContent = count; collBadge.style.display = count > 0 ? '' : 'none'; }
    renderArContent();
  } catch (e) { console.error(e); }
}

async function addSuggestionAsRule(suggestion) {
  try {
    await fetch(`/api/approval-rules?token=${state.token}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        pattern: suggestion.pattern,
        label: suggestion.label,
        description: suggestion.example || '',
        category: suggestion.category,
        riskLevel: 'low',
        enabled: true,
      }),
    });
    arState.suggestions = arState.suggestions.filter(s => s.pattern !== suggestion.pattern);
    await loadAutoApprovals();
  } catch (e) { console.error(e); }
}

async function seedAllSuggestions() {
  if (arState.suggestions.length === 0) return;
  if (!confirm(`Add all ${arState.suggestions.length} suggested rules as learned rules?`)) return;
  for (const s of [...arState.suggestions]) {
    try {
      await fetch(`/api/approval-rules?token=${state.token}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          pattern: s.pattern,
          label: s.label,
          description: s.example || '',
          category: s.category,
          riskLevel: 'low',
          enabled: true,
        }),
      });
    } catch (e) { console.error(e); }
  }
  arState.suggestions = [];
  await loadAutoApprovals();
  switchArTab('rules');
}


function renderArContent() {
  const container = document.getElementById('ar-content');
  if (!container) return;
  const tab = arState.activeTab;

  if (tab === 'rules') {
    if (arState.rules.length === 0) {
      const hasSuggestions = arState.suggestions.length > 0;
      container.innerHTML = `<div class="ar-empty">
        <div style="margin-bottom:8px;font-weight:500;">No learned rules yet</div>
        <div style="margin-bottom:10px;">Rules are created automatically when the AI reviewer processes "Do you want to proceed?" prompts in active sessions. You can also seed rules from your history scan.</div>
        ${hasSuggestions ? `<button class="btn primary" onclick="seedAllSuggestions()" style="font-size:11px;">Seed ${arState.suggestions.length} rules from History Scan</button>` : '<div style="font-size:11px;opacity:0.6;">Click <strong>Analyze History</strong> to scan past sessions first, then seed rules here.</div>'}
      </div>`;
      return;
    }
    container.innerHTML = arState.rules.map(r => {
      const isOn = r.enabled === 1;
      return `<div class="ar-card${isOn ? '' : ' disabled'}">
        <div class="ar-card-header" onclick="toggleArCard(this)">
          <span class="expand-arrow">&#9654;</span>
          <span class="aa-category">${escHtml(r.category || 'general')}</span>
          <span class="ar-risk ${escHtml(r.risk_level || 'low')}">${escHtml(r.risk_level || 'low')}</span>
          <span class="ar-card-label">${escHtml(r.label)}</span>
          <span class="ar-card-meta">${r.times_matched || 0}x matched</span>
          <div class="ar-toggle${isOn ? ' on' : ''}" onclick="event.stopPropagation();toggleArRule(${r.id},${isOn ? 'false' : 'true'})" title="${isOn ? 'Enabled' : 'Disabled'}"></div>
          <span class="ar-remove" onclick="event.stopPropagation();deleteArRule(${r.id})">&times;</span>
        </div>
        <div class="ar-card-detail">
          <div class="ar-detail-row"><label>Description</label><div>${escHtml(r.description || 'No description')}</div></div>
          <div class="ar-detail-row"><label>Pattern</label><pre>${escHtml(r.pattern)}</pre></div>
          <div class="ar-detail-row" style="font-size:10px;color:var(--fg-dim);">Created ${r.created_at ? arTimeAgo(r.created_at) : 'unknown'} &middot; Last matched ${r.updated_at ? arTimeAgo(r.updated_at) : 'never'}</div>
        </div>
      </div>`;
    }).join('');
  }

  else if (tab === 'pending') {
    // The "Pending" tab now hosts the grouped escalation review (by command TYPE,
    // each with one-tap Whitelist/Block) — this replaces the old flat, ungrouped
    // per-decision list so a big pile collapses into a few reviewable rows.
    renderArEscalations(container);
  }

  else if (tab === 'history') {
    if (arState.decisions.length === 0) {
      container.innerHTML = '<div class="ar-empty"><div style="margin-bottom:8px;font-weight:500;">No decisions yet</div><div>A timeline of all approval/escalation decisions appears here as the AI reviewer handles "Do you want to proceed?" prompts in your active Claude Code sessions.</div></div>';
      return;
    }
    container.innerHTML = arState.decisions.map(d => {
      const badge = d.decision === 'approved' ? 'approved' : d.decision === 'denied' ? 'denied' : 'escalated';
      return `<div class="ar-card">
        <div class="ar-card-header" onclick="toggleArCard(this)">
          <span class="expand-arrow">&#9654;</span>
          <span class="ar-decision-badge ${badge}">${badge}</span>
          <span class="ar-risk ${escHtml(d.risk_level || 'low')}">${escHtml(d.risk_level || 'low')}</span>
          <span class="ar-card-label">${escHtml(d.command_summary || d.tool_name)}</span>
          <span class="ar-card-meta">
            <span class="ar-timeline-time">${arTimeAgo(d.created_at)}</span>
            <span style="opacity:0.6">by ${d.decided_by}</span>
          </span>
        </div>
        <div class="ar-card-detail">
          ${d.warning_text ? `<div class="ar-detail-row"><label>Warning</label><div style="color:var(--yellow)">${escHtml(d.warning_text)}</div></div>` : ''}
          <div class="ar-detail-row"><label>Reasoning</label><div class="reasoning">${escHtml(d.reasoning || 'No reasoning recorded')}</div></div>
          <div class="ar-detail-row"><label>Context</label><pre>${escHtml(d.full_context || 'No context captured')}</pre></div>
        </div>
      </div>`;
    }).join('');
  }

  else if (tab === 'suggestions') {
    if (arState.suggestions.length === 0) {
      container.innerHTML = '<div class="ar-empty">Click <strong>Analyze History</strong> to scan your session files for approval patterns and generate suggested rules.</div>';
      return;
    }
    container.innerHTML = arState.suggestions.map((s, i) => `
      <div class="ar-card">
        <div class="ar-card-header" onclick="toggleArCard(this)">
          <span class="expand-arrow">&#9654;</span>
          <span class="aa-category">${escHtml(s.category)}</span>
          <span class="ar-card-label">${escHtml(s.label)}</span>
          <span class="ar-card-meta">
            <span class="aa-count">${s.count || s.occurrences || 0}x seen</span>
            <button class="btn primary" onclick="event.stopPropagation();addSuggestionAsRule(arState.suggestions[${i}])" style="font-size:10px;padding:2px 10px;">Add as Rule</button>
          </span>
        </div>
        <div class="ar-card-detail">
          ${s.example ? `<div class="ar-detail-row"><label>Example</label><pre>${escHtml(s.example)}</pre></div>` : ''}
          <div class="ar-detail-row"><label>Pattern</label><pre>${escHtml(s.pattern)}</pre></div>
        </div>
      </div>
    `).join('');
  }

  else if (tab === 'blocklist') {
    renderBlocklistTab(container);
  }
}

// Blocklist tab — opt-in, user-authored post-validation refusal gate.
// When enabled, commands matching a user-written regex are force-escalated, overriding learned rules + AI.
const blocklistState = { enabled: false, custom: [], exceptions: [], loaded: false };

function _applyBlocklistData(data) {
  blocklistState.enabled = !!data.enabled;
  blocklistState.custom = Array.isArray(data.custom) ? data.custom : [];
  blocklistState.exceptions = Array.isArray(data.exceptions) ? data.exceptions : [];
  blocklistState.loaded = true;
  const badge = document.getElementById('ar-blocklist-badge');
  if (badge) badge.style.display = blocklistState.enabled ? '' : 'none';
}

async function loadBlocklist() {
  try {
    const r = await fetch(`/api/approval/blocklist?token=${state.token}`);
    const data = await r.json();
    _applyBlocklistData(data);
    if (arState.activeTab === 'blocklist') renderArContent();
  } catch (e) { console.error('loadBlocklist failed:', e); }
}

// Single POST path for every blocklist edit (enable toggle, disable/enable a
// default, add/remove a custom pattern). The server returns the merged view; we
// adopt it as the source of truth and re-render. Returns true on success.
async function saveBlocklist(partial) {
  try {
    const r = await fetch(`/api/approval/blocklist?token=${state.token}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(partial || {}),
    });
    const data = await r.json();
    if (!r.ok) {
      if (typeof toast === 'function') toast(data.error || 'Could not save blocklist.', { type: 'error', title: 'Blocklist' });
      return false;
    }
    _applyBlocklistData(data);
    renderArContent();
    return true;
  } catch (e) {
    console.error('saveBlocklist failed:', e);
    if (typeof toast === 'function') toast('Could not reach the server.', { type: 'error', title: 'Blocklist' });
    return false;
  }
}

async function setBlocklistEnabled(enabled) { await saveBlocklist({ enabled }); }

async function loadPromptIntentEnabled() {
  try {
    const r = await fetch('/api/settings?key=prompt_intent_classifier_enabled');
    const j = await r.json();
    // default ON when unset (value null/undefined)
    return j && j.value === false ? false : true;
  } catch { return true; }
}
async function setPromptIntentEnabled(enabled) {
  try {
    await fetch('/api/settings', {
      method: 'PUT', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ prompt_intent_classifier_enabled: !!enabled }),
    });
    toast(enabled ? 'AI intent backstop enabled' : 'AI intent backstop disabled');
  } catch (e) { toast('Failed to save setting'); }
}

// Persist the full custom-pattern list (used by add + remove).
async function _saveBlocklistCustom(list) {
  return saveBlocklist({ customPatterns: list.map(c => ({ source: c.source, flags: c.flags, reason: c.reason, category: c.category })) });
}

async function removeBlocklistCustom(index) {
  const list = (blocklistState.custom || []).slice();
  if (index < 0 || index >= list.length) return;
  list.splice(index, 1);
  await _saveBlocklistCustom(list);
}

async function addBlocklistCustomFromForm(form) {
  const source = (form.querySelector('[data-bl="source"]').value || '').trim();
  const flags = (form.querySelector('[data-bl="flags"]').value || '').trim();
  const reason = (form.querySelector('[data-bl="reason"]').value || '').trim();
  const category = (form.querySelector('[data-bl="category"]').value || 'custom').trim();
  if (!source) { if (typeof toast === 'function') toast('Enter a regex pattern.', { type: 'warning', title: 'Blocklist' }); return; }
  const list = (blocklistState.custom || []).slice();
  list.push({ source, flags, reason, category });
  const ok = await _saveBlocklistCustom(list);
  if (ok && typeof toast === 'function') toast('Custom pattern added.', { type: 'success', title: 'Blocklist' });
}

// ── Exceptions ("never block") — allow-overrides for blocklist matches ──────
function _saveBlocklistExceptions(list) {
  return saveBlocklist({ exceptions: list.map(e => ({ source: e.source, flags: e.flags, reason: e.reason })) });
}

async function removeBlocklistException(index) {
  const list = (blocklistState.exceptions || []).slice();
  if (index < 0 || index >= list.length) return;
  list.splice(index, 1);
  await _saveBlocklistExceptions(list);
}

// Append one exception. Used by the Blocklist tab form AND the Pending-escalation
// card ("Exception & resolve"). Returns true on success.
async function addBlocklistException(source, reason) {
  const src = (source || '').trim();
  if (!src) { if (typeof toast === 'function') toast('Enter an exception regex.', { type: 'warning', title: 'Blocklist' }); return false; }
  if (!blocklistState.loaded) { try { await loadBlocklist(); } catch {} }
  const list = (blocklistState.exceptions || []).slice();
  if (list.some(e => e.source === src)) return true; // already present
  list.push({ source: src, flags: '', reason: (reason || '').trim() });
  const ok = await _saveBlocklistExceptions(list);
  if (ok && typeof toast === 'function') toast('Exception added — matching commands are no longer force-escalated.', { type: 'success', title: 'Blocklist' });
  return ok;
}

async function addBlocklistExceptionFromForm(form) {
  const source = (form.querySelector('[data-ble="source"]').value || '').trim();
  const reason = (form.querySelector('[data-ble="reason"]').value || '').trim();
  await addBlocklistException(source, reason);
}

// ── Surface the user's own blocklist rules on the Permission-Manager rule view ──
// The blocklist (workers/approval-blocklist.js) runs BEFORE allow rules and is a
// deliberate floor — an allow rule like Bash(node:*) can't override it. That would
// otherwise be invisible from the rule view, so a covered binary that still got
// blocked would look broken. This lists the USER's own custom patterns that
// mention a binary right on its rule row, with an "add exception" shortcut and a
// "manage →" link into the Blocklist tab. There is nothing to disable here — the
// user deletes or edits the rule itself in the Blocklist tab.

// Custom patterns (user-authored) whose source/reason mention `binary` at a word
// boundary. Regex sources use `\b...\b` delimiters, so we soften backslash
// sequences to spaces before the boundary test (else "\bnode" reads as one word).
function _blPatternsForBinary(binary) {
  const b = String(binary || '').trim().toLowerCase();
  if (b.length < 2 || !Array.isArray(blocklistState.custom)) return [];
  let re;
  try { re = new RegExp('(?:^|[^a-z0-9_])' + b.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '(?:[^a-z0-9_]|$)', 'i'); }
  catch { return []; }
  return blocklistState.custom.filter((p) => {
    const hay = String(p.source || '').replace(/\\b/g, ' ').replace(/\\/g, ' ').toLowerCase()
      + ' ' + String(p.reason || '').toLowerCase();
    return re.test(hay);
  });
}

// Open the Shadow-Approver panel's 🛡 Blocklist tab (the full manager).
function openBlocklistTab() {
  try { const panel = document.getElementById('aa-panel'); if (panel && panel.classList.contains('collapsed')) toggleShadowApprover(); } catch {}
  if (!blocklistState.loaded) loadBlocklist();
  try { switchArTab('blocklist'); } catch {}
  try { document.getElementById('aa-panel').scrollIntoView({ behavior: 'smooth', block: 'nearest' }); } catch {}
}

// Add a "never block" exception from the rule view's inline input.
async function permAddBlocklistException(inputEl) {
  const src = ((inputEl && inputEl.value) || '').trim();
  if (!src) { if (typeof toast === 'function') toast('Enter a regex matching the command you trust.', { type: 'warning', title: 'Blocklist' }); return; }
  const ok = await addBlocklistException(src, 'From permission rule view');
  if (ok) { if (inputEl) inputEl.value = ''; try { renderPermissions(); } catch {} }
}

function renderBlocklistTab(container) {
  if (!blocklistState.loaded) {
    container.textContent = 'Loading blocklist…';
    loadBlocklist();
    return;
  }
  const enabled = blocklistState.enabled;

  // Rebuild via DOM API so we never pass untrusted-looking template strings.
  while (container.firstChild) container.removeChild(container.firstChild);

  const header = document.createElement('div');
  header.style.cssText = `padding:12px;border-bottom:1px solid var(--border);background:${enabled ? 'rgba(158,206,106,0.08)' : 'rgba(255,255,255,0.02)'};`;
  const headerRow = document.createElement('div');
  headerRow.style.cssText = 'display:flex;align-items:center;gap:10px;margin-bottom:6px;';
  const toggle = document.createElement('div');
  toggle.className = 'ar-toggle' + (enabled ? ' on' : '');
  toggle.style.flexShrink = '0';
  toggle.title = enabled ? 'Blocklist ENABLED — dangerous commands are refused' : 'Blocklist DISABLED (opt-in)';
  toggle.onclick = () => setBlocklistEnabled(!enabled);
  headerRow.appendChild(toggle);
  const headerText = document.createElement('div');
  headerText.style.flex = '1';
  const title = document.createElement('div');
  title.style.cssText = 'font-weight:600;font-size:13px;';
  title.textContent = 'Blocklist ';
  const stateEl = document.createElement('span');
  stateEl.style.cssText = 'font-weight:500;' + (enabled ? 'color:var(--green);' : 'color:var(--fg-dim);');
  stateEl.textContent = enabled ? '· ON' : '· OFF (default)';
  title.appendChild(stateEl);
  const subtitle = document.createElement('div');
  subtitle.style.cssText = 'font-size:11px;color:var(--fg-dim);margin-top:2px;';
  subtitle.textContent = 'Post-validation refusal gate, off by default and empty until you add a rule. When ON, a command matching any pattern you write below is force-escalated to manual review, ahead of every allow rule, learned rule, or AI verdict.';
  headerText.appendChild(title);
  headerText.appendChild(subtitle);
  headerRow.appendChild(headerText);
  header.appendChild(headerRow);
  const hint = document.createElement('div');
  hint.style.cssText = 'font-size:10px;color:var(--fg-dim);line-height:1.5;';
  hint.textContent = 'There is no built-in list — every rule here is one you wrote. A pattern is matched against the raw command text with no softening, so e.g. a rule for "shutdown" also matches that word inside an unrelated search pattern; write patterns narrowly. This is defense in depth, not a security boundary — it cannot see through an obfuscated executable name.';
  header.appendChild(hint);
  container.appendChild(header);

  // ── AI intent backstop toggle ─────────────────────────────────────────────
  const intentHeader = document.createElement('div');
  intentHeader.style.cssText = 'padding:12px;border-bottom:1px solid var(--border);background:rgba(255,255,255,0.02);';
  const intentHeaderRow = document.createElement('div');
  intentHeaderRow.style.cssText = 'display:flex;align-items:center;gap:10px;margin-bottom:6px;';
  const intentToggle = document.createElement('div');
  intentToggle.className = 'ar-toggle';
  intentToggle.style.flexShrink = '0';
  intentToggle.title = 'AI intent backstop — classify ambiguous prompts to catch off-goal commands';
  intentHeaderRow.appendChild(intentToggle);
  const intentHeaderText = document.createElement('div');
  intentHeaderText.style.flex = '1';
  const intentTitle = document.createElement('div');
  intentTitle.style.cssText = 'font-weight:600;font-size:13px;';
  intentTitle.textContent = 'AI accuracy backstop (classify ambiguous prompts) ';
  const intentStateEl = document.createElement('span');
  intentStateEl.style.cssText = 'font-weight:500;color:var(--fg-dim);';
  intentStateEl.textContent = '· …';
  intentTitle.appendChild(intentStateEl);
  const intentSubtitle = document.createElement('div');
  intentSubtitle.style.cssText = 'font-size:11px;color:var(--fg-dim);margin-top:2px;';
  intentSubtitle.textContent = 'When ON, ambiguous or borderline commands are sent to an AI classifier before the heuristic verdict, improving catch rate for off-goal requests at the cost of one extra LLM call.';
  intentHeaderText.appendChild(intentTitle);
  intentHeaderText.appendChild(intentSubtitle);
  intentHeaderRow.appendChild(intentHeaderText);
  intentHeader.appendChild(intentHeaderRow);
  container.appendChild(intentHeader);
  // Async: initialise toggle state once loaded
  const intentCb = document.createElement('input');
  intentCb.type = 'checkbox';
  intentCb.style.cssText = 'display:none;';
  intentCb.onchange = () => setPromptIntentEnabled(intentCb.checked);
  intentHeader.appendChild(intentCb);
  loadPromptIntentEnabled().then(enabled => {
    intentCb.checked = enabled;
    intentToggle.classList.toggle('on', enabled);
    intentStateEl.style.cssText = 'font-weight:500;' + (enabled ? 'color:var(--green);' : 'color:var(--fg-dim);');
    intentStateEl.textContent = enabled ? '· ON' : '· OFF';
    intentToggle.title = enabled ? 'AI intent backstop ENABLED — click to disable' : 'AI intent backstop DISABLED — click to enable';
    intentToggle.onclick = () => {
      const next = !intentCb.checked;
      intentCb.checked = next;
      intentToggle.classList.toggle('on', next);
      intentStateEl.style.cssText = 'font-weight:500;' + (next ? 'color:var(--green);' : 'color:var(--fg-dim);');
      intentStateEl.textContent = next ? '· ON' : '· OFF';
      intentToggle.title = next ? 'AI intent backstop ENABLED — click to disable' : 'AI intent backstop DISABLED — click to enable';
      intentCb.onchange();
    };
  });

  // ── Custom patterns (the entire rule list — user-authored) ─────────────────
  const custom = blocklistState.custom || [];
  const customSec = document.createElement('div');
  customSec.style.cssText = 'padding:10px 12px;';
  const customLabel = document.createElement('div');
  customLabel.style.cssText = 'font-size:10px;text-transform:uppercase;letter-spacing:0.6px;color:var(--fg-dim);margin-bottom:6px;';
  customLabel.textContent = `Your rules (${custom.length})`;
  customSec.appendChild(customLabel);

  if (custom.length === 0) {
    const empty = document.createElement('div');
    empty.style.cssText = 'font-size:11px;color:var(--fg-dim);padding:6px 0 10px;';
    empty.textContent = 'No rules yet — nothing is being force-escalated. Add a pattern below to start blocking specific commands.';
    customSec.appendChild(empty);
  }

  custom.forEach((c, i) => {
    const row = document.createElement('div');
    row.style.cssText = 'display:flex;align-items:center;gap:8px;font-size:11px;padding:3px 0;';
    const reason = document.createElement('span');
    reason.style.cssText = 'flex-shrink:0;width:152px;color:var(--fg);';
    reason.textContent = c.reason || 'Custom pattern';
    const rx = document.createElement('pre');
    rx.style.cssText = 'flex:1;margin:0;padding:2px 6px;background:var(--bg-lighter);border-radius:3px;font-size:10px;color:var(--fg-dim);overflow-x:auto;';
    rx.textContent = `/${c.source}/${c.flags || ''}`;
    const del = document.createElement('button');
    del.textContent = '✕';
    del.title = 'Remove this custom pattern';
    del.style.cssText = 'flex-shrink:0;background:none;border:none;color:var(--fg-dim);cursor:pointer;font-size:12px;padding:0 4px;';
    del.onclick = () => removeBlocklistCustom(i);
    row.appendChild(reason);
    row.appendChild(rx);
    row.appendChild(del);
    customSec.appendChild(row);
  });

  // Add form
  const formHint = document.createElement('div');
  formHint.style.cssText = 'font-size:10px;color:var(--fg-dim);line-height:1.5;margin-top:6px;';
  formHint.textContent = 'Matched against the raw command text, with no exception for search patterns or arguments — a rule for "shutdown" also blocks that word inside an unrelated `rg`/`grep` search.';
  customSec.appendChild(formHint);
  const form = document.createElement('div');
  form.style.cssText = 'margin-top:8px;padding:8px;background:var(--bg-lighter);border-radius:4px;display:flex;flex-direction:column;gap:6px;';
  const fieldStyle = 'flex:1;background:var(--bg);border:1px solid var(--border);border-radius:3px;color:var(--fg);font-size:11px;padding:4px 6px;font-family:inherit;';
  const r1 = document.createElement('div');
  r1.style.cssText = 'display:flex;gap:6px;';
  const sourceIn = document.createElement('input');
  sourceIn.type = 'text'; sourceIn.placeholder = 'regex, e.g. \\bterraform\\s+destroy\\b'; sourceIn.setAttribute('data-bl', 'source');
  sourceIn.style.cssText = fieldStyle + 'flex:3;font-family:ui-monospace,monospace;';
  const flagsIn = document.createElement('input');
  flagsIn.type = 'text'; flagsIn.placeholder = 'flags'; flagsIn.setAttribute('data-bl', 'flags'); flagsIn.maxLength = 4;
  flagsIn.style.cssText = fieldStyle + 'flex:0 0 56px;';
  r1.appendChild(sourceIn); r1.appendChild(flagsIn);
  const r2 = document.createElement('div');
  r2.style.cssText = 'display:flex;gap:6px;';
  const reasonIn = document.createElement('input');
  reasonIn.type = 'text'; reasonIn.placeholder = 'reason (shown when blocked)'; reasonIn.setAttribute('data-bl', 'reason');
  reasonIn.style.cssText = fieldStyle + 'flex:3;';
  const catSel = document.createElement('select');
  catSel.setAttribute('data-bl', 'category');
  catSel.style.cssText = fieldStyle + 'flex:1;cursor:pointer;';
  for (const c of ['custom', 'destruction', 'escalation', 'shutdown', 'exfiltration', 'exec', 'perms', 'service']) {
    const o = document.createElement('option'); o.value = c; o.textContent = c; catSel.appendChild(o);
  }
  r2.appendChild(reasonIn); r2.appendChild(catSel);
  const addBtn = document.createElement('button');
  addBtn.textContent = '+ Add pattern';
  addBtn.style.cssText = 'align-self:flex-start;background:var(--accent,#7aa2f7);color:#1a1b26;border:none;border-radius:3px;padding:5px 12px;font-size:11px;font-weight:600;cursor:pointer;';
  addBtn.onclick = () => addBlocklistCustomFromForm(form);
  sourceIn.addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); addBlocklistCustomFromForm(form); } });
  form.appendChild(r1); form.appendChild(r2); form.appendChild(addBtn);
  customSec.appendChild(form);
  container.appendChild(customSec);

  // ── Exceptions — never blocked (user allow-overrides) ─────────────────────
  const exceptions = blocklistState.exceptions || [];
  const excSec = document.createElement('div');
  excSec.style.cssText = 'padding:10px 12px;border-top:1px solid var(--border);';
  const excLabel = document.createElement('div');
  excLabel.style.cssText = 'font-size:10px;text-transform:uppercase;letter-spacing:0.6px;color:var(--fg-dim);margin-bottom:2px;';
  excLabel.textContent = `Exceptions — never blocked (${exceptions.length})`;
  excSec.appendChild(excLabel);
  const excHint = document.createElement('div');
  excHint.style.cssText = 'font-size:10px;color:var(--fg-dim);line-height:1.5;margin-bottom:6px;';
  excHint.textContent = 'Commands matching an exception regex skip the blocklist entirely (they still go through your allow/deny rules and the verifier). Use this to fine-tune a rule you mostly want — e.g. keep a rule but exempt your scratch directory.';
  excSec.appendChild(excHint);

  if (exceptions.length === 0) {
    const excEmpty = document.createElement('div');
    excEmpty.style.cssText = 'font-size:11px;color:var(--fg-dim);padding:2px 0 10px;';
    excEmpty.textContent = 'No exceptions yet.';
    excSec.appendChild(excEmpty);
  }

  exceptions.forEach((ex, i) => {
    const row = document.createElement('div');
    row.style.cssText = 'display:flex;align-items:center;gap:8px;font-size:11px;padding:3px 0;';
    const reason = document.createElement('span');
    reason.style.cssText = 'flex-shrink:0;width:152px;color:var(--fg);';
    reason.textContent = ex.reason || 'Exception';
    const rx = document.createElement('pre');
    rx.style.cssText = 'flex:1;margin:0;padding:2px 6px;background:var(--bg-lighter);border-radius:3px;font-size:10px;color:var(--green,#9ece6a);overflow-x:auto;';
    rx.textContent = `/${ex.source}/${ex.flags || ''}`;
    const del = document.createElement('button');
    del.textContent = '✕';
    del.title = 'Remove this exception';
    del.style.cssText = 'flex-shrink:0;background:none;border:none;color:var(--fg-dim);cursor:pointer;font-size:12px;padding:0 4px;';
    del.onclick = () => removeBlocklistException(i);
    row.appendChild(reason);
    row.appendChild(rx);
    row.appendChild(del);
    excSec.appendChild(row);
  });

  const excForm = document.createElement('div');
  excForm.style.cssText = 'margin-top:8px;padding:8px;background:var(--bg-lighter);border-radius:4px;display:flex;flex-direction:column;gap:6px;';
  const er1 = document.createElement('div');
  er1.style.cssText = 'display:flex;gap:6px;';
  const excSourceIn = document.createElement('input');
  excSourceIn.type = 'text'; excSourceIn.placeholder = 'regex, e.g. ^rm .*/tmp/'; excSourceIn.setAttribute('data-ble', 'source');
  excSourceIn.style.cssText = fieldStyle + 'flex:3;font-family:ui-monospace,monospace;';
  const excReasonIn = document.createElement('input');
  excReasonIn.type = 'text'; excReasonIn.placeholder = 'why is this safe?'; excReasonIn.setAttribute('data-ble', 'reason');
  excReasonIn.style.cssText = fieldStyle + 'flex:2;';
  er1.appendChild(excSourceIn); er1.appendChild(excReasonIn);
  const excAddBtn = document.createElement('button');
  excAddBtn.textContent = '+ Add exception';
  excAddBtn.style.cssText = 'align-self:flex-start;background:var(--green,#9ece6a);color:#1a1b26;border:none;border-radius:3px;padding:5px 12px;font-size:11px;font-weight:600;cursor:pointer;';
  excAddBtn.onclick = () => addBlocklistExceptionFromForm(excForm);
  excSourceIn.addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); addBlocklistExceptionFromForm(excForm); } });
  excForm.appendChild(er1); excForm.appendChild(excAddBtn);
  excSec.appendChild(excForm);
  container.appendChild(excSec);
}
