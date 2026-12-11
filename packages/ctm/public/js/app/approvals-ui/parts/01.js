// @split-classic-member v3 packages/ctm/public/js/app/approvals-ui.js 1
// @split-classic-source-sha256 54fc378340cc5834c4be7a43b9945ea4f0a43dc3b184fa80f0af453dc787d0cb
// public/js/app/approvals-ui.js.
// Owns permission risk/rules, escalation review, recovery and delivery interventions,
// Shadow Approver controls, deny-rule ALLOW exceptions and blocklist management.
// Classic script globals must load BEFORE the inline blob: a #permissions reload calls
// handleHashRoute() -> navTo('permissions') -> showPermissionsPanel() at blob evaluation.
// Its capture-keydown listener registers before the terminal-provider listener; that
// listener captures Tab/Arrow/Delete/Home/End, not the approval rescue shortcuts.
// Deliberately NOT strict mode: retain the originating sloppy-mode runtime semantics.
// ============================================================
// Permissions Manager
// ============================================================
const TOOL_RISK = {
  // High risk: can execute arbitrary commands, modify files, affect external systems
  Bash: 'high', Write: 'high', Edit: 'high',
  mcp__example_chat__send_message: 'high',
  mcp__example_chat__schedule_message: 'high',
  mcp__example_chat__create_canvas: 'high',
  mcp__example_chat__update_canvas: 'high',
  mcp__example_mail__send_mail: 'high',
  mcp__example_mail__delete_contact: 'high',
  mcp__example_mail__delete_template: 'high',
  mcp__example_mail__delete_segment: 'high',
  mcp__example_mail__delete_email_list: 'high',
  // Medium risk: can read sensitive data, create resources, modify state
  Read: 'medium', Grep: 'medium', Glob: 'medium', Agent: 'medium',
  NotebookEdit: 'medium', WebFetch: 'medium', WebSearch: 'medium',
  mcp__example_mail__create_contact: 'medium', mcp__example_mail__update_contact: 'medium',
  mcp__example_mail__create_email_list: 'medium', mcp__example_mail__create_template: 'medium',
  mcp__example_chat__send_message_draft: 'medium',
  // Low risk: read-only, local UI, search
  ToolSearch: 'low', ListMcpResourcesTool: 'low', ReadMcpResourceTool: 'low',
  mcp__example_chat__read_channel: 'low',
  mcp__example_chat__read_thread: 'low',
  mcp__example_chat__read_user_profile: 'low',
  mcp__example_chat__read_canvas: 'low',
  mcp__example_chat__search_channels: 'low',
  mcp__example_chat__search_users: 'low',
  mcp__example_chat__search_public: 'low',
  mcp__example_chat__search_public_and_private: 'low',
  mcp__example_mail__list_contacts: 'low', mcp__example_mail__list_templates: 'low',
  mcp__example_mail__list_senders: 'low', mcp__example_mail__list_segments: 'low',
  mcp__example_mail__get_template: 'low', mcp__example_mail__get_contact: 'low',
  mcp__example_mail__search_contacts: 'low',
  mcp__example_logs__get_current_time: 'low', mcp__example_logs__list_log_fields: 'low',
  mcp__example_logs__list_pipelines: 'low',
};

function getToolRisk(toolName) {
  const o = (permState.toolRisk || []).find(r => new RegExp('^' + String(r.pattern).replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/\\\*/g, '.*') + '$').test(toolName));
  if (o) return o.level; // plugin override (api.approvals.setToolRisk) beats the built-in map
  if (TOOL_RISK[toolName]) return TOOL_RISK[toolName];
  // Infer risk from name patterns
  if (/^mcp__.*__(delete|remove|drop|destroy)/.test(toolName)) return 'high';
  if (/^mcp__.*__(send|create|update|write|post)/.test(toolName)) return 'medium';
  if (/^mcp__.*__(list|get|read|search|fetch|view)/.test(toolName)) return 'low';
  if (/^(Bash|Write|Edit)$/.test(toolName)) return 'high';
  if (/^(Read|Grep|Glob|Agent)$/.test(toolName)) return 'medium';
  return 'medium'; // default
}

const permState = {
  scannedTools: [],    // [{name, count, patterns, projects}]
  currentRules: [],    // [{scope, project, rule}]
  denyRules: [],       // [{scope, project, rule}]
  allProjects: [],     // project paths from ~/.claude.json
  scanned: false,
  alwaysAsk: new Set(),
};

async function toggleAlwaysAsk(toolName) {
  const newState = !permState.alwaysAsk.has(toolName);
  if (newState) {
    permState.alwaysAsk.add(toolName);
  } else {
    permState.alwaysAsk.delete(toolName);
  }

  // Persist to DB
  await fetch(`/api/tool-permissions/always-ask?token=${state.token}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ tool: toolName, alwaysAsk: newState }),
  });

  // If locking an already-approved tool, remove the approval
  if (newState) {
    const scopeFilter = document.getElementById('perm-scope-filter').value;
    const isApproved = permState.currentRules.some(r =>
      r.rule === toolName && (scopeFilter === '__global__' || r.project === scopeFilter)
    );
    if (isApproved) {
      toggleToolApproval(toolName);
      return;
    }
  }
  renderPermissions();
}

function showPermissionsPanel() {
  activateTab('permissions');
  loadEscalations();
  loadPermissionData();
  loadAutoApprovals();
  loadBlocklist();
  initPermSplitDrag();
}

// ===== Escalation Review ("Needs Review") — high-risk commands the approver
// escalated, grouped by command TYPE so a big pile collapses to a few reviewable
// types, each whitelistable/blockable in one click. =====
let escGroups = [];
let escMeta = { typeCount: 0, total: 0 };
function escAckedSet() {
  try { return new Set(JSON.parse(localStorage.getItem('ctm_ack_escalation_types') || '[]')); }
  catch { return new Set(); }
}
function escAck(keys) {
  const s = escAckedSet();
  for (const k of (keys || [])) s.add(k);
  try { localStorage.setItem('ctm_ack_escalation_types', JSON.stringify([...s])); } catch {}
}
async function loadEscalations() {
  try {
    const res = await fetch(`/api/approval-escalations?token=${state.token}`);
    if (!res.ok) return;
    const data = await res.json();
    escGroups = data.groups || [];
    escMeta = { typeCount: data.typeCount || escGroups.length, total: data.total || 0 };
    escUpdatePendingBadge();
    // The grouped review now lives in the Shadow Approver "Pending" tab; re-render
    // it if that's the open tab.
    if (typeof arState !== 'undefined' && arState.activeTab === 'pending') renderArContent();
  } catch (e) { /* non-fatal */ }
}
// Pending tab + collapsed-panel badges show the count of command TYPES needing
// review (the actionable unit), not the raw escalation total.
function escUpdatePendingBadge() {
  const n = escGroups.length;
  const badge = document.getElementById('ar-pending-badge');
  const coll = document.getElementById('ar-collapsed-badge');
  if (badge) { badge.textContent = n; badge.style.display = n > 0 ? '' : 'none'; }
  if (coll) { coll.textContent = n; coll.style.display = n > 0 ? '' : 'none'; }
}
function escShortTitle(t) { t = String(t || ''); return t.length > 56 ? t.slice(0, 56) + '…' : t; }
// The Pending card's "Expires in" text — same words as the phone banner (public/m/app.js approvalBannerLines).
function expiresText(expiresAt, now) { const ms = Number(expiresAt) - now; return !Number.isFinite(ms) ? '' : ms > 0 ? `${Math.max(1, Math.round(ms / 60000))} min, then Claude asks in the terminal` : 'Expiring now'; }
function escGroupByKey(key) { return escGroups.find(g => g.key === key); }
function escRuleInputId(key) { return 'esc-rule-' + String(key).replace(/[^a-zA-Z0-9]/g, '_'); }
// The live hook-park frame (if any) matching this Pending group's escalation row id.
function _liveHookParkFrameForGroup(g) {
  if (!g || !Array.isArray(g.ids) || typeof state === 'undefined' || !state || !state.sessions) return null;
  for (const s of state.sessions.values()) { const a = _approvalAttentionForSession(s); if (a && a.kind === 'hook_park' && a.decisionRowId != null && g.ids.includes(a.decisionRowId)) return { state: a }; }
  return null;
}
// Render the grouped escalations into the Shadow Approver "Pending" tab body.
function renderArEscalations(container) {
  if (!escGroups.length) {
    container.innerHTML = '<div class="ar-empty"><div style="margin-bottom:8px;font-weight:500;">No commands need review</div><div>When the approver hits a high-risk command (real creds, prod cloud), it pauses instead of auto-approving and lists it here, grouped by command type, for one-tap Whitelist or Block.</div></div>';
    return;
  }
  const head = `
    <div class="ar-esc-head">
      <span class="ar-esc-head-title">&#9888; ${escMeta.typeCount} command type${escMeta.typeCount === 1 ? '' : 's'} <span style="opacity:0.6;font-weight:400;">&middot; ${escMeta.total} escalation${escMeta.total === 1 ? '' : 's'}</span></span>
      <div class="ar-esc-head-actions">
        <button class="esc-bulk esc-bulk-approve" onclick="escApproveAll()" title="Whitelist every command type below and clear the queue — each becomes an auto-approve rule">&#10003; Approve all</button>
        <button class="esc-bulk esc-bulk-dismiss" onclick="escDismissAll()" title="Clear all without making any rules">Dismiss all</button>
      </div>
    </div>`;
  container.innerHTML = `<div class="ar-escalation-list">${head}${escGroups.map(g => escGroupCard(g, _liveHookParkFrameForGroup(g))).join('')}</div>`;
}
// A group the BLOCKLIST escalated needs different medicine: the blocklist runs
// BEFORE allow rules and is never overridden by them, so "Whitelist & resolve"
// would create a (broad) allow rule that does NOT stop these escalations. For
// those groups we offer a blocklist EXCEPTION instead.
function escIsBlocklistGroup(g) {
  return /dangerous-command blocklist/i.test(g.reasoning || '') || /^\s*(?:⚠️?\s*)?Blocklist:/i.test(g.title || '');
}
// Suggest a NARROW "never block" exception regex from the group's sample command:
// anchor on the command word + the directory of its first absolute/~ path arg,
// and pin to a single plain clause — the [^|;&$()\`"'] class refuses compound
// commands, substitutions, and quoted payloads, so nothing can ride along —
// "rm -f /tmp/example-script.js" → "^rm\b[^|;&$()\`"']*\s/tmp/[^|;&$()\`"']*$".
function escSuggestException(g) {
  const reEsc = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const plain = "[^|;&$()`\"']*"; // one clause, no substitution/quoting tricks
  const lines = String(g.sampleCommand || '').split('\n').map(s => s.trim()).filter(Boolean);
  let cmd = '';
  for (const ln of lines) {
    if (/^(bash command|bash|command|edit|write)$/i.test(ln)) continue;
    cmd = ln; break;
  }
  if (!cmd) cmd = String(g.title || '').replace(/^\s*(?:⚠️?\s*)?Blocklist:\s*/i, '');
  const toks = cmd.split(/\s+/).filter(Boolean);
  const verb = (toks[0] || '').replace(/[^\w./-]/g, '');
  if (!verb) return '';
  const pathArg = toks.slice(1).find(t => /^['"]?[~/]/.test(t));
  if (pathArg) {
    const p = pathArg.replace(/^['"]|['"]$/g, '');
    const dir = p.slice(0, p.lastIndexOf('/') + 1) || p;
    return `^${reEsc(verb)}\\b${plain}\\s${reEsc(dir)}${plain}$`;
  }
  return `^${reEsc(verb)}\\b${plain}$`;
}
function escGroupCard(g, liveFrame = null) {
  const live = liveFrame && liveFrame.state && liveFrame.state.decisionRowId != null && Array.isArray(g.ids) && g.ids.includes(liveFrame.state.decisionRowId) ? liveFrame.state : null;
  const rid = escRuleInputId(g.key);
  const k = escAttr(g.key);
  const isBl = escIsBlocklistGroup(g);
  const resolveRow = isBl ? `
      <div class="ar-detail-row"><label>Exception (never block)</label>
        <input id="${rid}-exc" value="${escHtml(escSuggestException(g))}" spellcheck="false" autocomplete="off" placeholder="^rm\\b[^|;&amp;]*\\s/tmp/" style="width:100%;font-family:var(--mono,monospace);font-size:12px;background:var(--bg-lighter);color:var(--fg);border:1px solid var(--border);padding:5px 7px;border-radius:4px;box-sizing:border-box;">
        <div style="font-size:10px;color:var(--fg-dim);margin-top:4px;">Allow rules can&#39;t override the blocklist (it runs first) — an exception skips just the blocklist; your rules and the verifier still apply. Edit it in the &#128737; Blocklist tab later.</div>
      </div>` : `
      <div class="ar-detail-row"><label>Whitelist as</label>
        <input id="${rid}" value="${escHtml(g.suggestedRule || '')}" spellcheck="false" autocomplete="off" oninput="escUpdateMatchPreview('${k}')" placeholder="Bash(command:*)" style="width:100%;font-family:var(--mono,monospace);font-size:12px;background:var(--bg-lighter);color:var(--fg);border:1px solid var(--border);padding:5px 7px;border-radius:4px;box-sizing:border-box;">
        <div id="${rid}-preview" style="font-size:10px;color:var(--fg-dim);margin-top:4px;"></div>
      </div>`;
  const primaryBtn = isBl
    ? `<button class="btn primary" onclick="escResolve('${k}','exception')" title="Add a blocklist exception and clear all ${g.count} of this type">&#10003; Exception &amp; resolve ${g.count}</button>`
    : `<button class="btn primary" onclick="escResolve('${k}','whitelist')" title="Create an allow rule and clear all ${g.count} of this type">&#10003; Whitelist &amp; resolve ${g.count}</button>`;
  return `
  <div class="ar-card ar-escalated" data-esc-key="${k}">
    <div class="ar-card-header" onclick="toggleArCard(this)">
      <span class="expand-arrow">&#9654;</span>
      <span class="ar-risk ${escHtml(g.riskLevel || 'high')}">${escHtml(g.riskLevel || 'high')}</span>
      <span class="ar-card-label" style="font-family:var(--mono,monospace);font-size:12px;">${escHtml(escShortTitle(live && live.description ? live.description : g.title))}</span>
      <span class="ar-card-meta">
        <span style="color:var(--accent);font-weight:700;">&times;${g.count}</span>
        <span style="opacity:0.6">${g.sessionCount} session${g.sessionCount === 1 ? '' : 's'}</span>
        <span class="ar-timeline-time">${arTimeAgo(g.lastSeen)}</span>
      </span>
      <span class="esc-quick-actions">
        <button class="esc-quick esc-quick-ok" onclick="event.stopPropagation();escResolve('${k}','${isBl ? 'exception' : 'whitelist'}')" title="${isBl ? `Add a blocklist exception &amp; clear all ${g.count}` : `Whitelist this command type &amp; clear all ${g.count}`}" aria-label="${isBl ? 'Add exception' : 'Whitelist'}">&#10003;</button>
        <button class="esc-quick esc-quick-block" onclick="event.stopPropagation();escResolve('${k}','block')" title="Block this command type" aria-label="Block">&#9940;</button>
      </span>
    </div>
    <div class="ar-card-detail">
      <div class="ar-detail-row"><label>Command</label><pre style="white-space:pre-wrap;word-break:break-word;">${escHtml(g.sampleCommand || g.title)}</pre></div>
      ${g.reasoning ? `<div class="ar-detail-row"><label>Why escalated</label><div class="reasoning" style="color:var(--yellow)">${escHtml(g.reasoning)}</div></div>` : ''}
      ${live && live.requester ? `<div class="ar-detail-row"><label>Asked by</label><div>${escHtml(`the ${liveFrame.state.requester} agent`)}</div></div>` : ''}
      ${live && Number.isFinite(Number(live.expiresAt)) && Number(live.expiresAt) > 0 ? `<div class="ar-detail-row"><label>Expires in</label><div class="ar-expires" data-expires-at="${Number(live.expiresAt)}">${escHtml(expiresText(live.expiresAt, Date.now()))}</div></div>` : ''}
      ${resolveRow}
      <div class="ar-escalated-actions">
        ${primaryBtn}
        <button class="btn" style="border-color:var(--red);color:var(--red)" onclick="escResolve('${k}','block')" title="Always block this command type">&#9940; Block</button>
        <button class="btn" onclick="escResolve('${k}','dismiss')" title="Clear without making a rule">Dismiss</button>
      </div>
    </div>
  </div>`;
}
function escUpdateMatchPreview(key) {
  const rid = escRuleInputId(key);
  const inp = document.getElementById(rid);
  const prev = document.getElementById(rid + '-preview');
  if (!inp || !prev) return;
  const m = String(inp.value || '').match(/^Bash\(([^:)]+?)(?::\*)?\)$/);
  if (m) prev.innerHTML = `auto-approves commands starting with <code style="color:var(--green)">${escHtml(m[1].trim())}</code> — narrower is safer`;
  else if (inp.value.trim()) prev.innerHTML = `<span style="color:var(--yellow)">pattern must look like <code>Bash(cmd:*)</code></span>`;
  else prev.textContent = '';
}
async function escResolve(key, action) {
  const g = escGroupByKey(key);
  if (!g) return;
  // 'exception' (blocklist-escalated groups): add a "never block" regex to the
  // blocklist config, then clear the rows — no perm rule (it couldn't help; the
  // blocklist runs before allow rules).
  if (action === 'exception') {
    const inp = document.getElementById(escRuleInputId(key) + '-exc');
    const src = ((inp && inp.value) || escSuggestException(g) || '').trim();
    if (!src) { toast('Enter an exception regex first', { type: 'warning' }); return; }
    const ok = await addBlocklistException(src, `From review: ${(g.title || key)}`.slice(0, 200));
    if (!ok) return;
    try {
      const res = await fetch(`/api/approval-escalations/resolve?token=${state.token}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'Authorization': 'Bearer ' + state.token },
        body: JSON.stringify({ action: 'dismiss', key, ids: g.ids }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || 'failed');
      escAck([key]);
      toast(`Exception added — ${data.resolved} escalation(s) cleared`, { type: 'success' });
      loadEscalations();
    } catch (e) { toast('Failed: ' + e.message, { type: 'error' }); }
    return;
  }
  let rule = '';
  if (action === 'whitelist' || action === 'block') {
    const inp = document.getElementById(escRuleInputId(key));
    rule = ((inp && inp.value) || g.suggestedRule || '').trim();
    if (!/^[A-Za-z]+\([^)]*\)$/.test(rule)) { toast('Enter a rule like Bash(cmd:*) first', { type: 'warning' }); return; }
    if (action === 'block' && !confirm(`Block ${rule}?\nCTM will always stop this command type.`)) return;
  }
  try {
    const res = await fetch(`/api/approval-escalations/resolve?token=${state.token}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Authorization': 'Bearer ' + state.token },
      body: JSON.stringify({ action, key, ids: g.ids, rule }),
    });
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || 'failed');
    escAck([key]);
    if (data.failed) {
      toast(data.error || `Cleared ${data.resolved || 0}, but ${data.failed} could not be cleared`, { type: 'error' });
    } else if (data.expired) {
      // Some rows had no live prompt/park left to answer — the rule/click still
      // taught CTM the command shape, but there was nothing to say yes/no to.
      const gone = `${data.expired} request(s) were no longer waiting here — answer any prompt still showing in the terminal`;
      const also = data.resolved ? ` (${data.resolved} answered)` : '';
      toast(`${action === 'whitelist' ? 'Rule saved' : 'Blocked'} — ${gone}.${also}`, { type: 'success' });
    } else {
      toast(action === 'whitelist' ? `Whitelisted — ${data.resolved} escalation(s) cleared` : action === 'block' ? `Blocked — ${data.resolved} cleared` : `Dismissed ${data.resolved}`, { type: 'success' });
    }
    await loadEscalations();
    if (action === 'whitelist' || action === 'block') { try { loadPermissionData(); } catch {} }
  } catch (e) { toast('Failed: ' + e.message, { type: 'error' }); }
}
async function escDismissAll() {
  if (!confirm('Dismiss ALL pending escalations without creating any rules?')) return;
  try {
    const res = await fetch(`/api/approval-escalations/resolve?token=${state.token}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Authorization': 'Bearer ' + state.token },
      body: JSON.stringify({ action: 'dismiss-all' }),
    });
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || 'failed');
    escAck(escGroups.map(g => g.key));
    if (data.failed) {
      toast(data.error || `Dismissed ${data.resolved || 0}, but ${data.failed} could not be cleared`, { type: 'error' });
    } else {
      toast(`Dismissed ${data.resolved || 0}`, { type: 'success' });
    }
    await loadEscalations();
  } catch (e) { toast('Failed: ' + e.message, { type: 'error' }); }
}
// Whitelist EVERY pending type at once. High-consequence (it creates auto-approve
// rules for high-risk commands), so it gates behind an explicit confirm. The server
// re-groups and creates one narrow allow rule per type, then clears the queue.
async function escApproveAll() {
  const n = escGroups.length;
  if (!n) return;
  const total = escMeta.total || n;
  const blCount = escGroups.filter(g => escIsBlocklistGroup(g)).length;
  if (!confirm(
    `Approve all ${n} command type${n === 1 ? '' : 's'} (${total} escalation${total === 1 ? '' : 's'})?\n\n` +
    'Each type becomes an auto-approve rule, so CTM will stop pausing on these going forward. Review individually if any are risky.\n' +
    (blCount ? `${blCount} safety-blocklisted type${blCount === 1 ? '' : 's'} get a narrow "never block" exception (same as the per-row ✓) — the floor stays for everything else.` : '')
  )) return;
  try {
    const res = await fetch(`/api/approval-escalations/resolve?token=${state.token}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Authorization': 'Bearer ' + state.token },
      body: JSON.stringify({ action: 'approve-all' }),
    });
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || 'failed');
    escAck(escGroups.map(g => g.key)); // every type is resolved now (none skipped)
    const rules = data.rulesCreated || 0;
    const exc = data.exceptionsAdded || 0;
    // The endpoint returns HTTP 200 even on a partial/total resolve failure (so
    // rules that DID land aren't lost); surface data.failed instead of always
    // claiming success, otherwise a queue that didn't clear looks like it did.
    if (data.failed) {
      toast(data.error || `Cleared ${data.resolved || 0}, but ${data.failed} could not be cleared`, { type: 'error' });
    } else {
      toast(`Approved ${data.resolved || 0} — ${rules} rule${rules === 1 ? '' : 's'} created` +
        (exc ? ` · ${exc} safety exception${exc === 1 ? '' : 's'} added` : '') +
        (data.expired ? ` · ${data.expired} were no longer waiting (answer any prompt still showing in the terminal)` : ''), { type: 'success' });
    }
    await loadEscalations();
    try { loadPermissionData(); } catch {}
    try { loadAutoApprovals(); } catch {}
  } catch (e) { toast('Failed: ' + e.message, { type: 'error' }); }
}
// Open the permission review surface (Shadow Approver → Pending tab) and scroll to it.
// Used by the per-session escalation banner's "Review" button.
async function escOpenReview(groupKey) {
  try { activateTab('permissions'); } catch {}
  try {
    const panel = document.getElementById('aa-panel');
    if (panel && panel.classList.contains('collapsed')) toggleShadowApprover();
  } catch {}
  try { await loadEscalations(); } catch {}
  // Await BOTH loads before the deep-link: an un-awaited loadAutoApprovals() resolves
  // later and re-renders the Pending tab, clobbering the card's expand/flash.
  try { await loadAutoApprovals(); } catch {}
  switchArTab('pending');
  const key = String(groupKey || '');
  // Deep-link: when we know which group this escalation belongs to (the server sends
  // its commandHead key), scroll to + expand + flash that exact card instead of just
  // opening the tab. The list renders after the fetch + tab switch, so poll briefly.
  const cssEsc = (v) => (window.CSS && CSS.escape) ? CSS.escape(v) : String(v).replace(/[^a-zA-Z0-9_-]/g, '\\$&');
  const deadline = Date.now() + 1500;
  const tryDeepLink = () => {
    const c = document.getElementById('ar-content');
    const card = (key && c) ? c.querySelector('.ar-card[data-esc-key="' + cssEsc(key) + '"]') : null;
    if (card) {
      card.scrollIntoView({ behavior: 'smooth', block: 'center' });
      try { if (!card.classList.contains('expanded')) card.classList.add('expanded'); } catch {}
      card.style.transition = 'box-shadow 0.3s, outline-color 0.3s';
      card.style.outline = '2px solid var(--accent)';
      card.style.boxShadow = '0 0 0 4px color-mix(in srgb, var(--accent) 30%, transparent)';
      setTimeout(() => { card.style.outline = ''; card.style.boxShadow = ''; }, 2200);
      return;
    }
    if (Date.now() < deadline) { setTimeout(tryDeepLink, 120); return; }
    if (c) c.scrollIntoView({ behavior: 'smooth', block: 'start' });
  };
  setTimeout(tryDeepLink, 120);
}

// ===== Per-session escalation banner =====
// When the shadow approver escalates a command IN a session, a slim banner is
// pinned to the top of THAT session's terminal (over the toolbar area) telling
// the user a permission needs review, with a one-tap jump to the Pending tab.
// Deduped once per (session, command type) so a flood of the same type doesn't
// re-banner. It's an absolute overlay so it never resizes/reflows the xterm grid.
const _escSessionBannerSeen = new Set(); // `${sessionId}::${type}`
function escSessionBannerTypeKey(info) {
  return String(info && (info.label || info.type || info.command_summary) || 'command').trim().toLowerCase();
}
function showSessionEscalationBanner(sessionId, info = {}) {
  if (!sessionId) return;
  const container = document.getElementById('term-' + sessionId);
  if (!container) return;
  const typeKey = escSessionBannerTypeKey(info);
  const dedupKey = sessionId + '::' + typeKey;
  if (_escSessionBannerSeen.has(dedupKey)) return;
  _escSessionBannerSeen.add(dedupKey);
  // Dismissed through the page's ONE store (js/core/notice-dismiss.js), keyed by the
  // condition (session + command type): a dismissal survives a reload, and a DIFFERENT escalation re-shows.
  if (window.CtmNoticeDismiss?.isDismissed?.('session-escalation-banner', dedupKey)) return;
  const label = String(info.label || info.command_summary || 'A command') || 'A command';
  let banner = container.querySelector('.session-esc-banner');
  if (!banner) {
    banner = document.createElement('div');
    banner.className = 'session-esc-banner';
    container.appendChild(banner); // absolute-positioned; DOM order doesn't shift the terminal
  }
  banner.dataset.dismissVersion = dedupKey;
  banner.innerHTML = `
    <span class="session-esc-icon">&#128737;</span>
    <span class="session-esc-text">Permission review needed: <strong>${escHtml(escShortTitle(label))}</strong></span>
    <button class="session-esc-review" type="button" onclick="escOpenReview()">Review &#8594;</button>
    <button class="session-esc-x" type="button" onclick="dismissSessionEscalationBanner('${escAttr(sessionId)}')" aria-label="Dismiss">&times;</button>`;
  banner.style.display = 'flex';
}
function dismissSessionEscalationBanner(sessionId) {
  const container = document.getElementById('term-' + sessionId);
  const banner = container && container.querySelector('.session-esc-banner');
  if (!banner) return;
  banner.style.display = 'none';
  window.CtmNoticeDismiss?.dismiss?.('session-escalation-banner', banner.dataset.dismissVersion || sessionId);
}

// ── Approval intervention helpers ─────────────────────────────────────────
// Native provider approvals remain in xterm. Only server-projected review or
// recovery states may render a non-overlapping toolbar intervention (below).

function runtimeApprovalApiUrl(path, params) {
  const qs = new URLSearchParams(params || {});
  if (state.token) qs.set('token', state.token);
  const suffix = qs.toString();
  return path + (suffix ? '?' + suffix : '');
}

// Display text for the delivery_blocked chip —
// mirrors the `surface:'chip'` entries of lib/approval-reason-codes.js's
// closed APPROVAL_REASON enum (this is browser code, no require()). Keep in
// sync with that file's text; a code missing here still renders with a safe
// generic fallback rather than a blank chip.
const DELIVERY_BLOCKED_REASON_TEXT = Object.freeze({
  prompt_not_stable: 'approval evidence did not stabilize; no answer sent',
  headless_snapshot_timeout: 'terminal mirror did not answer in time',
  headless_mirror_missing: 'no terminal mirror for this session',
  host_contract_mismatch: 'session host runs an older CTM build — resume the session',
  approval_budget_exhausted: 'could not confirm the prompt within the delivery budget',
  lease_or_writer_rejected: 'keystroke refused (user typing or lease expired)',
  transition_unverified: 'sent the answer but the terminal did not advance',
  breaker_open: 'auto-approve paused after repeated failures',
  auto_paused: 'auto-approve paused for this session',
  attempts_exhausted: 'auto-approve attempts exhausted for this prompt; retry or approve manually', check_timeout: 'auto-approve did not finish deciding in time; retry or approve manually',
});

const DELIVERY_BLOCKED_ACTION_LABEL = Object.freeze({
  approve_now: 'Approve now',
  retry: 'Retry',
  pause_auto: 'Pause auto-approve',
  resume_auto: 'Resume auto-approve',
});

function _deliveryBlockedChipText(attention) {
  const text = DELIVERY_BLOCKED_REASON_TEXT[String(attention?.reasonCode || '')] || 'could not be delivered';
  return `Auto-approve could not deliver: ${text}`;
}

async function postApprovalDeliveryAction(sessionId, approvalId, action) {
  if (!sessionId || !approvalId || !action) return { ok: false, error: 'invalid_request' };
  try {
    const response = await fetch(runtimeApprovalApiUrl('/api/approvals/' + encodeURIComponent(approvalId) + '/action', {}), {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': 'Bearer ' + (state.token || ''),
      },
      body: JSON.stringify({ action, session_id: sessionId }),
    });
    let payload;
    try {
      payload = await response.json();
    } catch {
      return { ok: false, error: 'approval_action_response_unreadable' };
    }
    return payload && typeof payload === 'object' ? payload : { ok: false, error: 'approval_action_response_unreadable' };
  } catch (error) {
    return { ok: false, error: String(error?.message || 'network') };
  }
}

function _recoveredPromptBlockerCopy(blockerCode) {
  return {
    // The retired dead-lock blocker key duplicated provider_prompt_unverified's copy; deleted.
    activation_deadline: 'Terminal activation did not finish. Input remains locked to prevent sending keys to stale output.',
    socket_disconnected: 'CTM is disconnected. Approval actions are disabled and will not be queued.',
    activation_pending: 'CTM is still verifying the live terminal. Approval actions remain disabled.',
    // Split out of
    // activation_pending — same copy preserved so this consumer's behavior is unchanged.
    lease_stale: 'CTM is still verifying the live terminal. Approval actions remain disabled.',
    provider_prompt_unverified: 'Input is locked because CTM has not matched this recovered prompt to the live session.',
    approval_persistence_pending: 'CTM is binding this recovered prompt to its durable approval record. Actions remain disabled.',
    approval_persistence_unverified: 'CTM could not bind this recovered prompt to a durable approval record. Nothing will be sent.',
  }[String(blockerCode || '')] || 'Input is locked because the recovered provider prompt is not verified.';
}

const APPROVAL_RESOLVE_COPY = Object.freeze({
  resolved: 'Approval sent.',
  already_resolved: 'Already answered — nothing else was sent.',
  unverified: 'CTM could not verify this exact request. Nothing was sent.',
  expired: 'The provider is no longer waiting.',
  cancelled: 'The provider cancelled this request.',
  superseded: 'A newer request replaced this one.',
  unknown: 'This request is no longer available.',
  invalid: 'CTM could not read this approval request.',
  network: 'CTM could not reach the server. Nothing was sent.',
});

function _approvalAttentionForSession(session) {
  return session && session._approvalAttention && typeof session._approvalAttention === 'object'
    ? session._approvalAttention
    : null;
}

function onApprovalAttention(msg) {
  const sessionId = String(msg?.id || msg?.sessionId || '');
  const session = state.sessions.get(sessionId);
  if (!session) return false;
  const seq = Math.max(0, Number(msg?.seq) || 0);
  const currentSeq = Math.max(0, Number(session._approvalAttentionSeq) || 0);
  if (seq <= currentSeq) return false;
  const priorRequestId = String(session._approvalAttention?.requestId || '');
  session._approvalAttentionSeq = seq;
  session._approvalAttention = msg?.state && typeof msg.state === 'object' ? { ...msg.state } : null;
  renderSessionInterventionChip(sessionId);
  const nextRequestId = String(session._approvalAttention?.requestId || '');
  if (!session._approvalAttention
      || session._approvalAttention.kind !== 'recovered'
      || priorRequestId !== nextRequestId) {
    closeSessionRecoveryDialog(sessionId);
  }
  return true;
}

function clearSessionApprovalAttention(sessionId) {
  const session = state.sessions.get(String(sessionId || ''));
  if (!session) return false;
  session._approvalAttention = null;
  renderSessionInterventionChip(sessionId);
  closeSessionRecoveryDialog(sessionId);
  return true;
}

function renderSessionInterventionChip(sessionId) {
  const session = state.sessions.get(String(sessionId || ''));
  const escapedSessionId = (window.CSS && typeof CSS.escape === 'function')
    ? CSS.escape(String(sessionId || ''))
    : String(sessionId || '').replace(/[^a-zA-Z0-9_-]/g, '\\$&');
  const toolbar = session?.container?.querySelector('.session-toolbar')
    || document.querySelector(`.session-toolbar[data-session-id="${escapedSessionId}"]`);
  if (!toolbar) return false;
  toolbar.querySelector('.session-intervention-chip')?.remove();
  const attention = _approvalAttentionForSession(session);
  if (!attention || !['pending_review', 'hook_park', 'recovered', 'delivery_blocked'].includes(String(attention.kind || ''))) {
    return false;
  }
  // Clear on state ∈ resolved|expired|superseded (defensive — the
  // server currently only ever publishes delivery_blocked with state:'waiting'
  // and clears via a null frame, but never render a stale terminal state).
  if (attention.kind === 'delivery_blocked'
      && ['resolved', 'expired', 'superseded'].includes(String(attention.state || ''))) {
    return false;
  }

  const chip = document.createElement('div');
  chip.className = 'session-intervention-chip';
  chip.dataset.sessionId = String(sessionId || '');
  chip.dataset.kind = String(attention.kind || '');
  const status = document.createElement('span');
  status.className = 'session-intervention-status';
  status.setAttribute('role', 'status');
  status.setAttribute('aria-live', 'polite');
  status.setAttribute('aria-atomic', 'true');
  const label = String(attention.label || 'Approval').trim();
  // A hook park shows what it asks (description); other kinds have an empty description.
  const shown = String(attention.description || attention.label || 'Approval').trim();
  status.textContent = attention.kind === 'recovered'
    ? `Recovery needed: ${label}`
    : (attention.kind === 'delivery_blocked' ? _deliveryBlockedChipText(attention) : `Needs review: ${shown}`);

  if (attention.kind === 'pending_review') {
    const detail = String(attention.detail || '').trim();
    if (detail) {
      const evidence = document.createElement('span');
      evidence.className = 'session-intervention-evidence';
      evidence.textContent = detail;
      status.append(document.createTextNode(' — '), evidence);
    }
    const controls = document.createElement('div');
    controls.className = 'session-intervention-actions';
    if (attention.state === 'waiting' && String(attention.requestId || '')
        && Array.isArray(attention.actions) && attention.actions.includes('reevaluate')) {
      const reevaluate = document.createElement('button');
      reevaluate.type = 'button';
      reevaluate.className = 'session-intervention-action';
      reevaluate.dataset.action = 'reevaluate';
      reevaluate.textContent = 'Re-evaluate';
      reevaluate.addEventListener('click', async () => {
        reevaluate.disabled = true;
        const result = await postApprovalDeliveryAction(sessionId, String(attention.requestId), 'reevaluate');
        const current = _approvalAttentionForSession(state.sessions.get(String(sessionId || '')));
        if (String(current?.requestId || '') === String(attention.requestId)) reevaluate.disabled = false;
        if (!result?.ok) toast(String(result?.error || 'Could not re-evaluate this request.'), {
          type: 'warning', key: `approval-review-action-failed:${sessionId}`, sessionId,
        });
      });
      controls.appendChild(reevaluate);
    }
    const review = document.createElement('button');
    review.type = 'button';
    review.className = 'session-intervention-action';
    review.textContent = 'Review';
    review.addEventListener('click', () => { void escOpenReview(String(attention.groupKey || '')); });
    controls.appendChild(review);
    chip.append(status, controls);
    toolbar.appendChild(chip);
    return true;
  }

  if (attention.kind === 'delivery_blocked') {
    const requestId = String(attention.requestId || '');
    const actions = _deliveryBlockedActionNames(attention, DELIVERY_BLOCKED_ACTION_LABEL);
    if (!actions.length) {
      chip.append(status);
      toolbar.appendChild(chip);
      return true;
    }
    const controls = document.createElement('div');
    controls.className = 'session-intervention-actions';
    for (const actionName of actions) {
      const button = document.createElement('button');
      button.type = 'button';
      button.className = 'session-intervention-action';
      button.dataset.action = actionName;
      button.textContent = DELIVERY_BLOCKED_ACTION_LABEL[actionName];
      button.addEventListener('click', async () => {
        controls.querySelectorAll('button').forEach(btn => { btn.disabled = true; });
        const result = await postApprovalDeliveryAction(sessionId, requestId, actionName);
        const current = _approvalAttentionForSession(state.sessions.get(String(sessionId || '')));
        if (result?.ok === true || String(current?.requestId || '') !== requestId) {
          // Server already publishes the clear over the socket; nothing more
          // to do here beyond letting that projection win. If it hasn't
          // arrived yet, clear optimistically so the chip never lingers.
          if (String(current?.requestId || '') === requestId) clearSessionApprovalAttention(sessionId);
          return;
        }
        controls.querySelectorAll('button').forEach(btn => { btn.disabled = false; });
        toast(String(result?.error || 'Could not complete that action.'), {
          type: 'warning', key: `approval-delivery-action-failed:${sessionId}:${actionName}`, sessionId,
        });
      });
      controls.appendChild(button);
    }
    chip.append(status, controls);
    toolbar.appendChild(chip);
    return true;
  }

  const action = document.createElement('button');
  action.type = 'button';
  action.className = 'session-intervention-action';
  action.textContent = attention.kind === 'recovered' ? 'Recovery' : 'Review';
  action.setAttribute('aria-label', `${action.textContent}: ${label}`);
  action.addEventListener('click', () => {
    if (attention.kind === 'recovered') {
      openSessionRecoveryDialog(sessionId);
      return;
    }
    Promise.resolve(escOpenReview(String(attention.groupKey || ''))).then((result) => {
      if (result?.found === false) {
        toast('This approval is no longer in Pending.', {
          type: 'info', key: `approval-review-missing:${sessionId}`, sessionId,
        });
      }
    }).catch((error) => {
      toast(String(error?.message || 'Could not open Pending.'), {
        type: 'warning', key: `approval-review-failed:${sessionId}`, sessionId,
      });
    });
  });
  chip.append(status, action);
  toolbar.appendChild(chip);
  return true;
}

function _recoveryDialogForSession(sessionId) {
  return Array.from(document.querySelectorAll('.session-recovery-dialog'))
    .find(dialog => dialog.dataset.sessionId === String(sessionId || '')) || null;
}

function closeSessionRecoveryDialog(sessionId) {
  const dialog = _recoveryDialogForSession(sessionId);
  if (!dialog) return false;
  if (dialog.open) dialog.close();
  dialog.remove();
  return true;
}

async function resolveRuntimeApprovalFromIntervention(sessionId, approvalId, decision) {
  if (!sessionId || !approvalId) return { ok: false, state: 'invalid', error: 'approval_not_pending' };
  try {
    const response = await fetch(runtimeApprovalApiUrl('/api/runtime/approvals/' + encodeURIComponent(approvalId) + '/resolve', {}), {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': 'Bearer ' + (state.token || ''),
      },
      body: JSON.stringify({
        approval_id: approvalId,
        session_id: sessionId,
        decision: decision === 'deny' ? 'deny' : 'allow',
        decided_by: 'desktop-recovery',
      }),
    });
    let payload;
    try {
      payload = await response.json();
    } catch {
      return { ok: false, state: 'unknown', error: 'approval_response_unreadable' };
    }
    return payload && typeof payload === 'object'
      ? payload
      : { ok: false, state: 'unknown', error: 'approval_response_unreadable' };
  } catch (error) {
    return { ok: false, state: 'network', error: String(error?.message || 'network') };
  }
}

function openSessionRecoveryDialog(sessionId) {
  const session = state.sessions.get(String(sessionId || ''));
  const attention = _approvalAttentionForSession(session);
  if (!session || attention?.kind !== 'recovered') return false;
  closeSessionRecoveryDialog(sessionId);

  const dialog = document.createElement('dialog');
  dialog.className = 'session-recovery-dialog';
  dialog.dataset.sessionId = String(sessionId);
  dialog.dataset.requestId = String(attention.requestId || '');
  dialog.setAttribute('aria-labelledby', `session-recovery-title-${sessionId}`);

  const title = document.createElement('h2');
  title.id = `session-recovery-title-${sessionId}`;
  title.textContent = 'Recovered approval';
  const status = document.createElement('p');
  status.className = 'session-recovery-status';
  status.setAttribute('role', 'status');
  status.setAttribute('aria-live', 'polite');
  status.setAttribute('aria-atomic', 'true');
  status.textContent = attention.state === 'verified'
    ? 'CTM verified the exact live provider request.'
    : _recoveredPromptBlockerCopy(attention.reasonCode || 'provider_prompt_unverified');
  const controls = document.createElement('div');
  controls.className = 'session-recovery-controls';

  const addButton = (label, className, handler, attrs = {}) => {
    const button = document.createElement('button');
    button.type = 'button';
    button.className = className;
    button.textContent = label;
    for (const [name, value] of Object.entries(attrs)) button.setAttribute(name, value);
    button.addEventListener('click', handler);
    controls.appendChild(button);
    return button;
  };

  if (attention.actionable === true && attention.requestId) {
    const decide = async (decision) => {
      controls.querySelectorAll('button').forEach(button => { button.disabled = true; });
      status.textContent = decision === 'deny' ? 'Submitting Deny…' : 'Submitting Allow once…';
      const result = await resolveRuntimeApprovalFromIntervention(sessionId, attention.requestId, decision);
      status.textContent = APPROVAL_RESOLVE_COPY[result.state] || APPROVAL_RESOLVE_COPY.unknown;
      if (result.ok === true || ['already_resolved', 'expired', 'cancelled', 'superseded', 'unknown'].includes(result.state)) {
        const current = _approvalAttentionForSession(state.sessions.get(String(sessionId || '')));
        if (String(current?.requestId || '') === String(attention.requestId || '')) {
          clearSessionApprovalAttention(sessionId);
        }
        return;
      }
      controls.querySelectorAll('button').forEach(button => { button.disabled = false; });
    };
    addButton('Allow once', 'session-recovery-primary', () => decide('allow'), { 'data-recovery-decision': 'allow' });
    addButton('Deny', 'session-recovery-danger', () => decide('deny'), { 'data-recovery-decision': 'deny' });
  } else {
    addButton('Retry sync', 'session-recovery-secondary', () => recoveredPromptRecoveryAct(sessionId, 'retry'));
  }
  addButton('Reload session', 'session-recovery-secondary', () => recoveredPromptRecoveryAct(sessionId, 'reload'));
  addButton('Stop session', 'session-recovery-danger', () => recoveredPromptRecoveryAct(sessionId, 'stop'));
  addButton('Close', 'session-recovery-close', () => closeSessionRecoveryDialog(sessionId));

  dialog.append(title, status, controls);
  document.body.appendChild(dialog);
  dialog.showModal();
  controls.querySelector('button')?.focus();
  return true;
}

function recoveredPromptRecoveryAct(sessionId, action) {
  const s = state.sessions.get(sessionId);
  if (action === 'stop') {
    killSession(sessionId);
    return;
  }
  if (action === 'reload') {
    location.reload();
    return;
  }
  if (action !== 'retry' || !s) return;
  const began = _retryTerminalBootstrapFromUi(s);
  const requested = send({
    type: 'revalidate-recovered-prompt',
    id: sessionId,
    requestId: `recovered-prompt:${Date.now().toString(36)}`,
  });
  if (!began && requested === false) {
    toast('CTM could not restart terminal verification. Reload the session or stop it.', {
      type: 'warning',
      key: `recovered-prompt-retry-failed:${sessionId}`,
      sessionId,
    });
    return;
  }
  toast('Retrying live terminal verification. Approval actions remain disabled until it completes.', {
    type: 'info',
    key: `recovered-prompt-retry:${sessionId}`,
    sessionId,
  });
}

function initPermSplitDrag() {
  const handle = document.getElementById('perm-split-handle');
  if (!handle || handle._dragInit) return;
  handle._dragInit = true;
  const split = handle.parentElement;
  const left = split.querySelector('.perm-content');
  const right = split.querySelector('.ar-panel');

  let dragging = false;
  handle.addEventListener('mousedown', (e) => {
    e.preventDefault();
    dragging = true;
    handle.classList.add('dragging');
    document.body.style.cursor = 'col-resize';
    document.body.style.userSelect = 'none';
  });
  document.addEventListener('mousemove', (e) => {
    if (!dragging) return;
    const rect = split.getBoundingClientRect();
    const x = e.clientX - rect.left;
    const total = rect.width - 5; // handle width
    const leftW = Math.max(200, Math.min(x, total - 200));
    const rightW = total - leftW;
    left.style.flex = 'none';
    left.style.width = leftW + 'px';
    right.style.flex = 'none';
    right.style.width = rightW + 'px';
  });
  document.addEventListener('mouseup', () => {
    if (!dragging) return;
    dragging = false;
    handle.classList.remove('dragging');
    document.body.style.cursor = '';
    document.body.style.userSelect = '';
  });
}

async function loadPermissionData() {
  try {
    const fetches = [
      fetch(`/api/tool-permissions/rules?token=${state.token}`),
      fetch(`/api/tool-permissions/projects?token=${state.token}`),
      fetch(`/api/tool-permissions/always-ask?token=${state.token}`),
    ];
    // Load cached scan if we don't have scan data yet
    if (!permState.scanned) {
      fetches.push(fetch(`/api/tool-permissions/scan-cache?token=${state.token}`));
    }
    const responses = await Promise.all(fetches);
    const rulesData = await responses[0].json();
    const projects = await responses[1].json();
    const alwaysAskData = await responses[2].json();

    // Load cached scan data
    if (!permState.scanned && responses[3]) {
      const scanCache = await responses[3].json();
      if (scanCache.tools && scanCache.tools.length > 0) {
        permState.scannedTools = scanCache.tools;
        permState.scanned = true;
        permState.scanCachedAt = scanCache.scannedAt || null;
      }
    }

    permState.currentRules = rulesData.rules || [];
    permState.denyRules = rulesData.denyRules || [];
    permState.allProjects = rulesData.projects || []; permState.toolRisk = rulesData.toolRisk || [];
    permState.alwaysAsk = new Set(alwaysAskData.tools || []);

    // Populate project dropdowns
    const sel = document.getElementById('perm-scope-filter');
    sel.innerHTML = '<option value="__global__">Global (all projects)</option>';
    const customScope = document.getElementById('perm-custom-scope');
    customScope.innerHTML = '<option value="__global__">Global</option>';
    for (const p of permState.allProjects) {
      const short = p.replace(/^\/Users\/[^/]+\//, '~/');
      sel.innerHTML += `<option value="${escHtml(p)}">${escHtml(short)}</option>`;
      customScope.innerHTML += `<option value="${escHtml(p)}">${escHtml(p.split('/').pop())}</option>`;
    }

    // Update scan button if loaded from cache
    if (permState.scanCachedAt) {
      const btn = document.getElementById('perm-scan-btn');
      const ago = timeSince(new Date(permState.scanCachedAt));
      btn.textContent = `Rescan (${ago} ago)`;
    }

    renderPermissions();

    // Auto-scan on first visit if cache is empty
    if (!permState.scanned && !permState._autoScanTriggered) {
      permState._autoScanTriggered = true;
      scanToolUsage();
    }
  } catch (e) {
    console.error('Failed to load permissions:', e);
  }
}


async function scanToolUsage() {
  const btn = document.getElementById('perm-scan-btn');
  btn.disabled = true;
  btn.textContent = 'Scanning...';
  try {
    const res = await fetch(`/api/tool-permissions/scan?token=${state.token}`, { method: 'POST' });
    const data = await res.json();
    permState.scannedTools = data.tools || [];
    permState.scanned = true;
    permState.scanCachedAt = data.scannedAt || new Date().toISOString();
    btn.textContent = `Scanned (${data.scannedFiles} files)`;
    renderPermissions();
  } catch (e) {
    btn.textContent = 'Scan Failed';
    console.error(e);
  }
  setTimeout(() => { btn.disabled = false; btn.textContent = 'Scan Sessions'; }, 3000);
}

