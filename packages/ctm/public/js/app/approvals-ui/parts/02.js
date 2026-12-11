// @split-classic-member v3 packages/ctm/public/js/app/approvals-ui.js 2
// @split-classic-source-sha256 54fc378340cc5834c4be7a43b9945ea4f0a43dc3b184fa80f0af453dc787d0cb
function renderToolSuggestions(tools, approvedSet, isCoveredSection) {
  let html = '';
  for (const tool of tools) {
    const risk = getToolRisk(tool.name);
    const suggestions = tool.suggestions || [];

    if (tool.name === 'Bash' && suggestions.length > 0) {
      // Bash: show each binary as a generalized rule suggestion
      for (const sug of suggestions) {
        const ruleStr = sug.rule;
        const toggleRule = sug.covered && sug.coveredBy ? sug.coveredBy : ruleStr;
        const isApproved = sug.covered || approvedSet.has(ruleStr);
        const isLocked = permState.alwaysAsk.has(ruleStr);
        const variantId = `perm-var-${escHtml(sug.label).replace(/[^a-zA-Z0-9]/g, '_')}`;
        const hasVariants = sug.subcmds && sug.subcmds.length > 0;

        const excId = `perm-exc-${escHtml(sug.label).replace(/[^a-zA-Z0-9]/g, '_')}`;
        const excRespId = `perm-exc-resp-${escHtml(sug.label).replace(/[^a-zA-Z0-9]/g, '_')}`;
        const denyMatches = permState.denyRules.filter(d => {
          const dm = d.rule.match(/^Bash\(([a-zA-Z0-9_./-]+)/);
          return dm && dm[1] === sug.label;
        });
        // User-authored blocklist rules (run before allow rules) that apply to this binary.
        const blId = `perm-bl-${escHtml(sug.label).replace(/[^a-zA-Z0-9]/g, '_')}`;
        const blPatterns = _blPatternsForBinary(sug.label);

        html += `<div class="perm-tool-group" data-tool-name="bash ${escHtml(sug.label)}" data-risk="${risk}" data-approved="${isApproved}">
          <div class="perm-tool-header">
            <span class="perm-risk ${risk}">${risk}</span>
            <span class="perm-tool-name"><code>${escHtml(ruleStr)}</code></span>
            ${hasVariants ? `<span class="perm-expand-btn" onclick="event.stopPropagation();document.getElementById('${variantId}').classList.toggle('open');this.textContent=document.getElementById('${variantId}').classList.contains('open')?'▾ ${sug.subcmds.length} variants':'▸ ${sug.subcmds.length} variants'">${sug.subcmds.length} variant${sug.subcmds.length !== 1 ? 's' : ''}</span>` : `<span class="perm-tool-count">${sug.count}x</span>`}
            ${sug.covered ? `<span style="font-size:10px;color:var(--green);margin-left:4px;" title="Covered by: ${escHtml(sug.coveredBy || '')}">covered</span>` : ''}
            ${blPatterns.length ? `<span class="perm-bl-btn" onclick="event.stopPropagation();document.getElementById('${blId}').classList.toggle('open')" title="${blPatterns.length} of your own blocklist rule(s) apply to ${escHtml(sug.label)} — they run before allow rules" style="font-size:10px;color:var(--yellow);margin-left:4px;cursor:pointer;white-space:nowrap">🛡 ${blPatterns.length}</span>` : ''}
            <span class="perm-exception-btn" onclick="event.stopPropagation();document.getElementById('${excId}').classList.toggle('open')" title="Add exceptions (deny rules)">${denyMatches.length > 0 ? denyMatches.length + ' exception' + (denyMatches.length > 1 ? 's' : '') : 'exceptions'}</span>
            <span class="perm-always-ask ${isLocked ? 'locked' : ''}" onclick="event.stopPropagation();toggleAlwaysAsk('${escHtml(ruleStr)}')" title="${isLocked ? 'Always Ask is ON' : 'Click to lock as Always Ask'}">always ask</span>
            <div class="perm-toggle ${isApproved ? 'on' : ''}${isLocked ? ' locked-off' : ''}" onclick="event.stopPropagation();${isLocked ? '' : `toggleToolApproval('${escHtml(toggleRule)}')`}" title="${isApproved ? 'Auto-approved' : 'Click to approve all ${escHtml(sug.label)} commands'}" style="${isLocked ? 'opacity:0.3;cursor:not-allowed;' : ''}"></div>
            ${!isApproved && !isLocked ? `<span class="perm-approve-label" onclick="event.stopPropagation();toggleToolApproval('${escHtml(toggleRule)}')" style="font-size:10px;color:var(--green);cursor:pointer;margin-left:2px;font-weight:600;white-space:nowrap">approve</span>` : ''}
          </div>
          ${hasVariants ? `<div class="perm-variants" id="${variantId}">${sug.subcmds.map(s => {
            const variantRule = `Bash(${escHtml(sug.label)} ${escHtml(s)})`;
            const variantApproved = approvedSet.has(variantRule);
            return `<div class="perm-variant-row">
              <code title="${escHtml(sug.label)} ${escHtml(s)}">${escHtml(sug.label)} ${escHtml(s)}</code>
              <div class="perm-toggle mini ${isApproved || variantApproved ? 'on' : ''}" onclick="event.stopPropagation();toggleToolApproval('Bash(${escHtml(sug.label)} ${escHtml(s).replace(/'/g, "\\'")})')" title="Toggle this specific variant" style="transform:scale(0.8);${isApproved ? 'opacity:0.4;' : ''}"></div>
            </div>`;
          }).join('')}</div>` : ''}
          <div class="perm-exceptions" id="${excId}">
            ${denyMatches.map(d => `<div class="perm-exception-row">
              <code title="${escHtml(d.rule)}">${escHtml(d.rule)}</code>
              <span class="perm-scope-badge ${d.scope === 'global' ? 'global' : 'project'}" style="font-size:8px">${d.scope === 'global' ? 'global' : escHtml(d.project.split('/').pop())}</span>
              <span class="remove-exception" onclick="event.stopPropagation();removeException('${escHtml(d.rule).replace(/'/g, "\\'")}','${escHtml(d.project).replace(/'/g, "\\'")}')">&times;</span>
            </div>`).join('')}
            <div class="perm-exception-add">
              <input type="text" id="exc-input-${escHtml(sug.label).replace(/[^a-zA-Z0-9]/g, '_')}" placeholder="e.g. push --force, or describe: &quot;no force push&quot;" autocomplete="off" autocorrect="off" autocapitalize="off" spellcheck="false" onkeydown="if(event.key==='Enter')addException('${escHtml(ruleStr).replace(/'/g, "\\'")}','${escHtml(sug.label).replace(/'/g, "\\'")}',this)">
              <button class="btn" onclick="addException('${escHtml(ruleStr).replace(/'/g, "\\'")}','${escHtml(sug.label).replace(/'/g, "\\'")}',this.previousElementSibling)" style="background:#f7768e;color:#fff;border:none">Deny</button>
            </div>
            <div class="perm-exception-ai-response" id="${excRespId}" style="display:none"></div>
          </div>
          ${blPatterns.length ? `<div class="perm-bl-panel" id="${blId}" style="display:none;padding:6px 8px;border-top:1px dashed var(--border);font-size:11px;">
            <div style="color:var(--fg-dim);margin-bottom:5px;">Your own blocklist rules run <b>before</b> allow rules — <code>${escHtml(ruleStr)}</code> can't override them. Add a "never block" exception below, or edit/delete the rule itself in the Blocklist tab.</div>
            ${blPatterns.map(p => {
              return `<div class="perm-bl-row" style="display:flex;align-items:center;gap:6px;padding:2px 0;">
                <span style="flex:1;">${escHtml(p.reason || 'Custom pattern')} <span style="opacity:0.5">(${escHtml(p.category || 'custom')})</span></span>
              </div>`;
            }).join('')}
            <div style="display:flex;gap:4px;margin-top:5px;">
              <input type="text" placeholder="never-block regex, e.g. ^\\S*node -e .*model-admin" autocomplete="off" autocorrect="off" autocapitalize="off" spellcheck="false" style="flex:1;font-family:var(--mono,monospace);font-size:11px;background:var(--bg-lighter);color:var(--fg);border:1px solid var(--border);padding:3px 6px;border-radius:4px;box-sizing:border-box;" onkeydown="if(event.key==='Enter'){event.stopPropagation();permAddBlocklistException(this);}">
              <button class="btn" style="font-size:10px;padding:1px 8px;white-space:nowrap" onclick="event.stopPropagation();permAddBlocklistException(this.previousElementSibling)">Never block</button>
            </div>
            <div style="margin-top:5px;"><span onclick="event.stopPropagation();openBlocklistTab()" style="font-size:10px;color:var(--blue,#7aa2f7);cursor:pointer;">Manage all blocklist rules →</span></div>
          </div>` : ''}
        </div>`;
      }
    } else {
      // Non-Bash tools: simple toggle
      const sug = suggestions[0] || { rule: tool.name, covered: false };
      const toggleRule = sug.covered && sug.coveredBy ? sug.coveredBy : sug.rule;
      const isApproved = sug.covered || approvedSet.has(sug.rule);
      const isLocked = permState.alwaysAsk.has(tool.name);
      const excId = `perm-exc-${escHtml(tool.name).replace(/[^a-zA-Z0-9]/g, '_')}`;
      const excRespId = `perm-exc-resp-${escHtml(tool.name).replace(/[^a-zA-Z0-9]/g, '_')}`;
      const denyMatches = permState.denyRules.filter(d => d.rule === tool.name || d.rule.startsWith(tool.name + '('));
      html += `<div class="perm-tool-group" data-tool-name="${escHtml(tool.name.toLowerCase())}" data-risk="${risk}" data-approved="${isApproved}" data-always-ask="${isLocked}">
        <div class="perm-tool-header">
          <span class="perm-risk ${risk}">${risk}</span>
          <span class="perm-tool-name">${escHtml(tool.name)}</span>
          <span class="perm-tool-count">${tool.count}x used</span>
          ${sug.covered ? `<span style="font-size:10px;color:var(--green);margin-left:4px;">covered</span>` : ''}
          <span class="perm-exception-btn" onclick="event.stopPropagation();document.getElementById('${excId}').classList.toggle('open')" title="Add exceptions (deny rules)">${denyMatches.length > 0 ? denyMatches.length + ' exception' + (denyMatches.length > 1 ? 's' : '') : 'exceptions'}</span>
          <span class="perm-always-ask ${isLocked ? 'locked' : ''}" onclick="event.stopPropagation();toggleAlwaysAsk('${escHtml(tool.name)}')" title="${isLocked ? 'Always Ask is ON' : 'Click to lock as Always Ask'}">always ask</span>
          <div class="perm-toggle ${isApproved ? 'on' : ''}${isLocked ? ' locked-off' : ''}" onclick="event.stopPropagation();${isLocked ? '' : `toggleToolApproval('${escHtml(toggleRule)}')`}" title="${isApproved ? 'Auto-approved' : 'Click to auto-approve'}" style="${isLocked ? 'opacity:0.3;cursor:not-allowed;' : ''}"></div>
          ${!isApproved && !isLocked ? `<span class="perm-approve-label" onclick="event.stopPropagation();toggleToolApproval('${escHtml(toggleRule)}')" style="font-size:10px;color:var(--green);cursor:pointer;margin-left:2px;font-weight:600;white-space:nowrap">approve</span>` : ''}
        </div>
        <div class="perm-exceptions" id="${excId}">
          ${denyMatches.map(d => `<div class="perm-exception-row">
            <code title="${escHtml(d.rule)}">${escHtml(d.rule)}</code>
            <span class="perm-scope-badge ${d.scope === 'global' ? 'global' : 'project'}" style="font-size:8px">${d.scope === 'global' ? 'global' : escHtml(d.project.split('/').pop())}</span>
            <span class="remove-exception" onclick="event.stopPropagation();removeException('${escHtml(d.rule).replace(/'/g, "\\'")}','${escHtml(d.project).replace(/'/g, "\\'")}')">&times;</span>
          </div>`).join('')}
          <div class="perm-exception-add">
            <input type="text" placeholder="Add deny rule or describe exception..." autocomplete="off" autocorrect="off" autocapitalize="off" spellcheck="false" onkeydown="if(event.key==='Enter')addException('${escHtml(sug.rule).replace(/'/g, "\\'")}','${escHtml(tool.name).replace(/'/g, "\\'")}',this)">
            <button class="btn" onclick="addException('${escHtml(sug.rule).replace(/'/g, "\\'")}','${escHtml(tool.name).replace(/'/g, "\\'")}',this.previousElementSibling)" style="background:#f7768e;color:#fff;border:none">Deny</button>
          </div>
          <div class="perm-exception-ai-response" id="${excRespId}" style="display:none"></div>
        </div>
      </div>`;
    }
  }

  // Projects summary at bottom
  const allProjects = new Set();
  for (const t of tools) (t.projects || []).forEach(p => allProjects.add(p));
  if (allProjects.size > 0) {
    html += `<div style="padding:6px 8px;border-top:1px solid var(--border);margin-top:4px;">
      <span style="font-size:10px;color:var(--fg-dim)">Projects: </span>
      ${Array.from(allProjects).map(p => `<span class="perm-scope-badge project" style="margin-right:4px">${escHtml(p.split('/').pop())}</span>`).join('')}
    </div>`;
  }
  return html;
}

let _blLoadedForPerms = false;
function renderPermissions() {
  const content = document.getElementById('perm-content');
  const scopeFilter = document.getElementById('perm-scope-filter').value;

  // Lazy-load the blocklist once so the per-rule 🛡 safety affordance can render;
  // re-render when it arrives. Guarded so it fires at most once per page load.
  if (!blocklistState.loaded && !_blLoadedForPerms) {
    _blLoadedForPerms = true;
    loadBlocklist().then(() => { try { renderPermissions(); } catch {} }).catch(() => {});
  }

  // Build set of currently approved rules
  const approvedSet = new Set();
  for (const r of permState.currentRules) {
    if (scopeFilter === '__global__' || r.project === scopeFilter) {
      approvedSet.add(r.rule);
    }
  }

  // Current active rules section
  const activeRules = permState.currentRules.filter(r =>
    scopeFilter === '__global__' || r.project === scopeFilter
  );

  // Show/hide search and bulk bars
  const hasTools = permState.scanned && permState.scannedTools.length > 0;
  document.getElementById('perm-search-bar').style.display = hasTools ? 'flex' : 'none';
  document.getElementById('perm-bulk-bar').style.display = hasTools ? 'flex' : 'none';

  let html = '';

  // Active rules — analyze for consolidation opportunities.
  // IMPORTANT: rules are project-scoped, and consolidateBashRules() only merges
  // specifics that live in the SAME project (e.g. git status + git diff → git:*).
  // So count per (binary, project) — counting per-binary across projects would
  // overstate what Consolidate can actually do (its real cause of "nothing
  // happened" when a binary's rules are spread across different projects).
  const bashRules = activeRules.filter(r => r.rule.startsWith('Bash('));
  const bashGroups = new Map(); // `${bin}\u0000${project}` -> [rules]
  for (const r of bashRules) {
    const m = r.rule.match(/^Bash\(([a-zA-Z0-9_./-]+)/);
    if (!m) continue;
    const broad = `Bash(${m[1]}:*)`;
    if (r.rule === broad) continue; // a broad rule is not a "specific" to merge
    const key = `${m[1]}\u0000${r.project}`;
    if (!bashGroups.has(key)) bashGroups.set(key, []);
    bashGroups.get(key).push(r);
  }
  const consolidatable = Array.from(bashGroups.entries()).filter(([, rules]) => rules.length >= 2);
  const canConsolidate = consolidatable.length > 0;

  const isCollapsed = activeRules.length > 10;
  html += `<div class="perm-section">
    <div class="perm-section-header" onclick="document.getElementById('perm-active-list').classList.toggle('collapsed');this.querySelector('.chevron').classList.toggle('open')">
      Active Auto-Approve Rules <span class="count-badge">${activeRules.length}</span>
      <span class="chevron ${isCollapsed ? '' : 'open'}">&#9654;</span>
    </div>`;
  if (canConsolidate) {
    html += `<div style="padding:6px 8px;margin-bottom:6px;background:rgba(122,162,247,0.08);border-radius:6px;display:flex;align-items:center;gap:8px;">
      <span style="font-size:11px;color:var(--accent);">${consolidatable.length} groups of Bash rules can be consolidated (e.g. git status, git diff, git log → git:*)</span>
      <button class="btn primary" onclick="consolidateBashRules()" style="font-size:11px;padding:3px 10px;margin-left:auto;">Consolidate</button>
    </div>`;
  }
  html += `<div class="perm-active-rules${isCollapsed ? ' collapsed' : ''}" id="perm-active-list">`;
  if (activeRules.length === 0) {
    html += `<div style="font-size:12px;color:var(--fg-dim);padding:8px">No auto-approve rules configured. Scan sessions to discover tools, then toggle them on.</div>`;
  } else {
    const seen = new Set();
    for (const r of activeRules) {
      const key = r.rule;
      if (scopeFilter === '__global__' && seen.has(key)) continue;
      seen.add(key);
      const risk = getToolRisk(r.rule.replace(/\(.*/, ''));
      const scopeBadge = scopeFilter === '__global__'
        ? `<span class="perm-scope-badge project" title="${escHtml(r.project)}">${escHtml(r.project.split('/').pop())}</span>`
        : '';
      html += `<div class="perm-active-rule">
        <span class="perm-risk ${risk}">${risk}</span>
        <code>${escHtml(r.rule)}</code>
        ${scopeBadge}
        <span class="remove-rule" onclick="removePermRule('${escHtml(r.rule)}', '${escHtml(r.project)}')" title="Remove">&times;</span>
      </div>`;
    }
  }
  html += `</div></div>`;

  // Deny Rules section — block rules + their path-aware ALLOW exceptions
  // ("deny rm everywhere, except under /tmp"). Distinct from the red "exceptions"
  // chips on allow rows above (those are child DENY rules — the opposite).
  const denyRules = (permState.denyRules || []).filter(d =>
    scopeFilter === '__global__' || d.project === scopeFilter
  );
  if (denyRules.length > 0) {
    const denyCollapsed = denyRules.length > 10;
    html += `<div class="perm-section">
      <div class="perm-section-header" style="border-color:#f7768e;background:rgba(247,118,142,0.06)" onclick="document.getElementById('perm-deny-list').classList.toggle('collapsed');this.querySelector('.chevron').classList.toggle('open')">
        Deny Rules <span class="count-badge" style="background:#f7768e;color:#1a1b26">${denyRules.length}</span>
        <span class="chevron ${denyCollapsed ? '' : 'open'}">&#9654;</span>
      </div>
      <div style="padding:4px 12px 8px;font-size:11px;color:var(--fg-dim);line-height:1.4">
        Blocked across all sessions. Add an <strong style="color:var(--green)">except</strong> to carve out an allowed hole &mdash; e.g. keep <code>Bash(rm:*)</code> blocked but allow rm of anything under <code>/tmp</code>. An excepted command is auto-approved.
      </div>
      <div class="perm-deny-rules${denyCollapsed ? ' collapsed' : ''}" id="perm-deny-list">`;
    const seenDeny = new Set();
    for (const d of denyRules) {
      if (scopeFilter === '__global__' && seenDeny.has(d.rule)) continue;
      seenDeny.add(d.rule);
      const risk = getToolRisk(d.rule.replace(/\(.*/, ''));
      const exId = `perm-deny-exc-${d.rule.replace(/[^a-zA-Z0-9]/g, '_')}`;
      const respId = `${exId}-resp`;
      const excs = Array.isArray(d.exceptions) ? d.exceptions : [];
      const ruleAttr = escAttr(d.rule);
      html += `<div class="perm-deny-rule">
        <div class="perm-deny-rule-head">
          <span class="perm-risk ${risk}">${risk}</span>
          <code>${escHtml(d.rule)}</code>
          <span class="perm-except-btn" onclick="event.stopPropagation();document.getElementById('${exId}').classList.toggle('open')" title="Allow exceptions to this deny rule">${excs.length > 0 ? 'except ' + excs.length : '+ except'}</span>
          <span class="remove-rule" onclick="removePermRule('${ruleAttr}', '${escAttr(d.project)}', 'deny')" title="Remove deny rule">&times;</span>
        </div>
        <div class="perm-except-panel" id="${exId}">
          ${excs.map(e => `<div class="perm-except-row">
            ${e.type === 'path'
              ? `<span class="perm-except-kind" title="every target must be under this path">&#128193;</span><code class="path">${escHtml(e.value)}</code>`
              : `<span class="perm-except-kind" title="commands matching this rule">&#9656;</span><code>${escHtml(e.value)}</code>`}
            ${e.note ? `<span class="perm-except-note">${escHtml(e.note)}</span>` : ''}
            <span class="remove-except" onclick="event.stopPropagation();removeDenyException('${ruleAttr}','${escAttr(e.value)}')" title="Remove exception">&times;</span>
          </div>`).join('')}
          <div class="perm-except-add">
            <input type="text" placeholder="/tmp  &mdash; or Bash(rm -i:*), or describe it" autocomplete="off" autocorrect="off" autocapitalize="off" spellcheck="false" onkeydown="if(event.key==='Enter')addDenyException('${ruleAttr}',this)">
            <button class="btn" onclick="addDenyException('${ruleAttr}',this.previousElementSibling)" style="background:var(--green);color:#1a1b26;border:none">Allow</button>
          </div>
          <div class="perm-except-ai-response" id="${respId}" style="display:none"></div>
        </div>
      </div>`;
    }
    html += `</div></div>`;
  }

  // Discovered tools section
  if (hasTools) {
    // Recompute coverage client-side using current approvedSet (scan data may be stale)
    for (const tool of permState.scannedTools) {
      for (const sug of (tool.suggestions || [])) {
        const ruleStr = sug.rule;
        // Check if this rule or a broader pattern is in approvedSet
        let covBy = null;
        if (approvedSet.has(ruleStr)) {
          covBy = ruleStr;
        } else if (approvedSet.has('Bash') || approvedSet.has('Bash(*)')) {
          covBy = approvedSet.has('Bash') ? 'Bash' : 'Bash(*)';
        } else if (ruleStr.startsWith('Bash(')) {
          const m = ruleStr.match(/^Bash\(([a-zA-Z0-9_./-]+)/);
          if (m) {
            const bin = m[1];
            for (const r of approvedSet) {
              const rm = r.match(/^Bash\((.+?)[\s:]\*\)$/);
              if (rm && rm[1] === bin) { covBy = r; break; }
            }
          }
        }
        sug.covered = !!covBy;
        sug.coveredBy = covBy;
      }
    }

    // Split tools into uncovered (needs action) and covered (already approved)
    const uncoveredTools = [];
    const coveredTools = [];
    for (const tool of permState.scannedTools) {
      const sug = tool.suggestions || [];
      const allCovered = sug.length > 0 && sug.every(s => s.covered);
      if (allCovered) coveredTools.push(tool);
      else uncoveredTools.push(tool);
    }

    if (uncoveredTools.length > 0) {
      html += `<div class="perm-section">
        <div class="perm-section-header" style="border-color:var(--yellow);background:rgba(224,175,104,0.06);display:flex;align-items:center;gap:8px">
          <span>Needs Approval <span class="count-badge" style="background:var(--yellow);color:#1a1b26">${uncoveredTools.length}</span></span>
          <button class="btn" onclick="approveAllUncovered()" style="margin-left:auto;font-size:11px;padding:3px 12px;background:var(--green);color:#1a1b26;border:none;border-radius:4px;cursor:pointer;font-weight:600">Approve All</button>
        </div>
        <div style="padding:6px 12px 8px;font-size:11px;color:var(--fg-dim);line-height:1.4">
          These tools were used in your sessions but aren't auto-approved yet. Toggle each one on, or hit <strong>Approve All</strong> to allow them.
        </div>`;
      html += renderToolSuggestions(uncoveredTools, approvedSet, false);
      html += `</div>`;
    }

    if (coveredTools.length > 0) {
      html += `<div class="perm-section">
        <div class="perm-section-header" onclick="document.getElementById('perm-covered-list').classList.toggle('collapsed');this.querySelector('.chevron').classList.toggle('open')">
          Already Covered <span class="count-badge">${coveredTools.length}</span>
          <span class="chevron">&#9654;</span>
        </div>
        <div id="perm-covered-list" class="collapsed">`;
      html += renderToolSuggestions(coveredTools, approvedSet, true);
      html += `</div></div>`;
    }

    if (uncoveredTools.length === 0 && coveredTools.length > 0) {
      html += `<div style="padding:16px;text-align:center;color:var(--green);font-size:13px">All discovered tools are covered by existing rules.</div>`;
    }
  } else if (!permState.scanned) {
    html += `<div style="padding:20px;text-align:center;color:var(--fg-dim);font-size:12px">Click <strong>Scan Sessions</strong> to discover tools used in your recent Claude Code sessions.</div>`;
  }

  content.innerHTML = html;
  // Re-apply the active search/risk/status filter to the freshly rebuilt tool
  // groups — otherwise toggling/approving a rule (which re-renders) wipes the
  // "rm" filter the user typed. The filter inputs live outside #perm-content so
  // their values survive; only re-application was missing. filterPermTools()
  // ends with updatePermBulkSummary(), so the summary stays correct too.
  if (hasTools) filterPermTools();
  else updatePermBulkSummary();
}

async function approveAllUncovered() {
  const scopeFilter = document.getElementById('perm-scope-filter').value;
  const approvedSet = new Set();
  for (const r of permState.currentRules) {
    if (scopeFilter === '__global__' || r.project === scopeFilter) approvedSet.add(r.rule);
  }
  const toApprove = [];
  for (const tool of permState.scannedTools) {
    for (const sug of (tool.suggestions || [])) {
      if (!sug.covered && !approvedSet.has(sug.rule) && !permState.alwaysAsk.has(sug.rule)) {
        toApprove.push(sug.rule);
      }
    }
  }
  if (toApprove.length === 0) {
    toast('Nothing to approve — every scanned tool is already covered or set to Always Ask.', { type: 'info', title: 'Nothing to approve' });
    return;
  }
  let added = 0, failed = 0;
  for (const rule of toApprove) {
    try {
      const res = await fetch(`/api/tool-permissions/rules?token=${state.token}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action: 'add', rule, project: scopeFilter }),
      });
      if (res.ok) added++; else failed++;
    } catch { failed++; }
  }
  await loadPermissionData();
  if (failed > 0) {
    toast(`Approved ${added}, but ${failed} failed — check the server log.`, { type: 'warning', title: 'Partly approved' });
  } else {
    toast(`Approved ${added} tool${added !== 1 ? 's' : ''}.`, { type: 'success', title: 'Approved' });
  }
}

async function toggleToolApproval(rule) {
  const scopeFilter = document.getElementById('perm-scope-filter').value;

  // Find the matching rule entry to get the actual project scope
  const matchingRule = permState.currentRules.find(r =>
    r.rule === rule && (scopeFilter === '__global__' || r.project === scopeFilter)
  );
  const isCurrentlyApproved = !!matchingRule;
  const action = isCurrentlyApproved ? 'remove' : 'add';

  // When removing, use the actual project that owns the rule (not the filter scope)
  const targetProject = (action === 'remove' && matchingRule)
    ? matchingRule.project
    : scopeFilter;

  try {
    await fetch(`/api/tool-permissions/rules?token=${state.token}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ action, rule, project: targetProject }),
    });
    await loadPermissionData();
  } catch (e) {
    console.error('Failed to update permission:', e);
  }
}

async function removePermRule(rule, project, listType) {
  try {
    await fetch(`/api/tool-permissions/rules?token=${state.token}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      // listType MUST be forwarded: the server (and db.removePermRule) key the
      // DELETE on list_type, defaulting to 'allow'. Omitting it for a deny rule
      // deletes a non-existent allow row, so the deny row's × silently no-ops.
      body: JSON.stringify({ action: 'remove', rule, project, listType: listType || 'allow' }),
    });
    await loadPermissionData();
  } catch (e) {
    console.error('Failed to remove rule:', e);
  }
}

let lastAISuggestion = null; // { rules, listType }

async function handlePermInput() {
  const input = document.getElementById('perm-ai-input');
  const text = input.value.trim();
  if (!text) return;

  // Check if it looks like a direct rule (starts with known tool pattern)
  const isDirectRule = /^(Bash\(|Read|Edit|Write|Grep|Glob|Agent|WebSearch|WebFetch|Skill|mcp__|ToolSearch|Notebook)/.test(text);

  if (isDirectRule) {
    await addCustomPermRule(text);
  } else if (lastAISuggestion && lastAISuggestion.rules.length > 0) {
    // AI already responded — "Add" means add all suggested rules
    await addAllAISuggestions();
  } else {
    // AI mode: interpret the request
    await handlePermAI(text);
  }
}

function showPermFeedback(msg, type = 'success') {
  const responseEl = document.getElementById('perm-ai-response');
  responseEl.style.display = 'block';
  const color = type === 'success' ? 'var(--green)' : type === 'error' ? 'var(--red)' : 'var(--fg-dim)';
  const div = document.createElement('div');
  div.style.cssText = 'font-size:12px;padding:4px 0;color:' + color;
  div.textContent = msg;
  responseEl.replaceChildren(div);
  const ts = Date.now();
  div.dataset.ts = ts;
  setTimeout(() => { if (div.dataset.ts == ts) responseEl.style.display = 'none'; }, 5000);
}

function scopeLabel(scope) {
  return scope === '__global__' ? 'global settings' : scope.replace(/^.*\//, '') + ' project settings';
}

async function addAllAISuggestions() {
  if (!lastAISuggestion || !lastAISuggestion.rules.length) return;
  const scope = document.getElementById('perm-custom-scope')?.value || '__global__';
  const isDeny = lastAISuggestion.listType === 'deny';
  const rules = [...lastAISuggestion.rules];
  const denyExceptions = Array.isArray(lastAISuggestion.exceptions) ? lastAISuggestion.exceptions : [];
  let addedCount = 0;
  for (const rule of rules) {
    try {
      if (isDeny) {
        await addDenyRule(rule, scope);
        // Carry the parsed exceptions onto the deny rule(s) so "Add" honors the
        // full "block X except <path>" intent, not just the block half.
        for (const exc of denyExceptions) {
          await fetch(`/api/tool-permissions/rules?token=${state.token}`, {
            method: 'POST', headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ action: 'add-exception', rule, listType: 'deny', exception: exc }),
          });
        }
        addedCount++;
      } else {
        const res = await fetch(`/api/tool-permissions/rules?token=${state.token}`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ action: 'add', rule, project: scope }),
        });
        if (res.ok) addedCount++;
      }
    } catch (e) { console.error('Failed to add rule:', rule, e); }
  }
  document.getElementById('perm-ai-input').value = '';
  lastAISuggestion = null;
  await loadPermissionData();
  const listName = isDeny ? 'deny' : 'allow';
  if (addedCount > 0) {
    showPermFeedback('Added ' + addedCount + ' rule' + (addedCount > 1 ? 's' : '') + ' to ' + listName + ' list in ' + scopeLabel(scope));
  } else {
    showPermFeedback('Failed to add rules', 'error');
  }
}

async function addCustomPermRule(ruleText) {
  const rule = ruleText || document.getElementById('perm-ai-input').value.trim();
  if (!rule) return;
  const scope = document.getElementById('perm-custom-scope').value;

  try {
    await fetch(`/api/tool-permissions/rules?token=${state.token}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ action: 'add', rule, project: scope }),
    });
    document.getElementById('perm-ai-input').value = '';
    await loadPermissionData();
    showPermFeedback('Added ' + rule + ' to allow list in ' + scopeLabel(scope));
  } catch (e) {
    showPermFeedback('Failed to add rule: ' + e.message, 'error');
  }
}

async function handlePermAI(query) {
  const responseEl = document.getElementById('perm-ai-response');
  responseEl.style.display = 'block';
  responseEl.innerHTML = '<span style="color:var(--fg-dim)">Thinking...</span>';

  try {
    const res = await fetch(`/api/tool-permissions/ai-suggest?token=${state.token}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ query }),
    });
    const data = await res.json();

    if (data.error) {
      responseEl.innerHTML = `<span style="color:var(--red)">${escHtml(data.error)}</span>`;
      return;
    }

    // Interpretation failed (provider down / no credits / bad output) — show an
    // actionable error instead of a raw "Failed to interpret: …" line.
    if ((!data.rules || !data.rules.length) && /^Failed to interpret/i.test(data.explanation || '')) {
      responseEl.innerHTML =
        `<div style="color:var(--red);margin-bottom:4px">Couldn&#39;t interpret that with AI <span style="opacity:0.7">(${escHtml(data.explanation.replace(/^Failed to interpret:\s*/i, '').slice(0, 140) || 'provider unavailable')})</span></div>` +
        `<div style="font-size:11px;color:var(--fg-dim)">You can still type a rule directly — e.g. <code>Bash(git push:*)</code> — or check <a href="#models" style="color:var(--accent)">AI Providers</a>.</div>`;
      return;
    }

    const isDenyResponse = data.listType === 'deny';
    const denyExceptions = (isDenyResponse && Array.isArray(data.exceptions)) ? data.exceptions : [];
    lastAISuggestion = (data.rules && data.rules.length > 0)
      ? { rules: data.rules, listType: data.listType || 'allow', exceptions: denyExceptions }
      : null;
    let html = '';
    if (data.explanation) html += `<div style="margin-bottom:6px">${escHtml(data.explanation)}</div>`;
    if (data.rules && data.rules.length > 0) {
      html += '<div style="display:flex;flex-wrap:wrap;gap:4px;margin-top:4px">';
      for (const rule of data.rules) {
        // "block rm except in /tmp" → one combined button: deny + its exceptions.
        if (denyExceptions.length > 0) {
          const exLabel = denyExceptions.map(e => e.value).join(', ');
          const payload = escAttr(JSON.stringify({ rule, exceptions: denyExceptions }));
          html += `<button class="ai-deny-add" onclick="addDenyWithExceptions(this,'${payload}')">&#x26d4; <code>${escHtml(rule)}</code> <span style="opacity:0.85">&mdash; except ${escHtml(exLabel)}</span></button>`;
          continue;
        }
        const listT = isDenyResponse ? 'deny' : 'allow';
        const cls = isDenyResponse ? 'ai-deny-add' : 'ai-rule-add';
        const icon = isDenyResponse ? '&#x26d4;' : '+';
        html += `<button class="${cls}" onclick="addSingleAISuggestion(this,'${escHtml(rule).replace(/'/g, "\\'")}','${listT}')">${icon} <code>${escHtml(rule)}</code></button>`;
      }
      html += '</div>';
      const hint = denyExceptions.length > 0
        ? 'Click to add the deny rule and its allowed exception in one step.'
        : 'Click a rule to add it, or press <b>Add</b> to add all.';
      html += `<div class="perm-ai-hint" style="margin-top:6px;font-size:10px;color:var(--fg-dim)">${hint}</div>`;
    }
    responseEl.innerHTML = html || '<span style="color:var(--fg-dim)">No suggestions.</span>';
  } catch (e) {
    responseEl.innerHTML = `<span style="color:var(--red)">Failed: ${escHtml(e.message)}</span>`;
  }
}

async function addException(parentRule, label, inputEl) {
  const text = inputEl.value.trim();
  if (!text) return;
  const scopeFilter = document.getElementById('perm-scope-filter').value;

  // Check if it's a direct Bash deny rule pattern
  const isDirectRule = /^Bash\(/.test(text);

  if (isDirectRule) {
    // Direct deny rule — add it
    await addDenyRule(text, scopeFilter);
    inputEl.value = '';
  } else {
    // Could be a subcommand shorthand or natural language
    // Try subcommand shorthand first: e.g. "push --force" for git
    const parentMatch = parentRule.match(/^Bash\(([a-zA-Z0-9_./-]+)/);
    const parentBin = parentMatch ? parentMatch[1] : null;
    const looksLikeSubcmd = parentBin && /^[a-z]/.test(text) && !/\b(don't|dont|never|block|deny|prevent|no|forbid)\b/i.test(text);

    if (looksLikeSubcmd) {
      // Treat as direct subcommand
      const denyRule = `Bash(${parentBin} ${text}:*)`;
      await addDenyRule(denyRule, scopeFilter);
      inputEl.value = '';
    } else {
      // AI mode
      const excRespId = `perm-exc-resp-${label.replace(/[^a-zA-Z0-9]/g, '_')}`;
      const respEl = document.getElementById(excRespId);
      if (respEl) {
        respEl.style.display = 'block';
        respEl.innerHTML = '<span style="color:var(--fg-dim)">Thinking...</span>';
      }
      try {
        const res = await fetch(`/api/tool-permissions/ai-suggest?token=${state.token}`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ query: text, parentRule }),
        });
        const data = await res.json();
        let html = '';
        if (data.explanation) html += `<div style="margin-bottom:4px">${escHtml(data.explanation)}</div>`;
        if (data.rules && data.rules.length > 0) {
          html += '<div style="display:flex;flex-wrap:wrap;gap:3px">';
          for (const rule of data.rules) {
            html += `<button class="ai-deny-add" onclick="addDenyRule('${escHtml(rule).replace(/'/g, "\\'")}',document.getElementById('perm-scope-filter').value)">+ <code>${escHtml(rule)}</code></button>`;
          }
          html += '</div>';
        }
        if (respEl) respEl.innerHTML = html || '<span style="color:var(--fg-dim)">No suggestions.</span>';
      } catch (e) {
        if (respEl) respEl.innerHTML = `<span style="color:var(--red)">${escHtml(e.message)}</span>`;
      }
    }
  }
}

async function addSingleAISuggestion(btn, rule, listType) {
  const scope = document.getElementById('perm-custom-scope')?.value || '__global__';
  btn.disabled = true;
  btn.style.opacity = '0.5';
  try {
    if (listType === 'deny') {
      await addDenyRule(rule, scope);
    } else {
      const res = await fetch(`/api/tool-permissions/rules?token=${state.token}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action: 'add', rule, project: scope }),
      });
      if (!res.ok) throw new Error('Server error: ' + res.status);
      await loadPermissionData();
    }
    btn.textContent = '';
    btn.appendChild(document.createTextNode('\u2705 '));
    const code = document.createElement('code');
    code.textContent = rule;
    btn.appendChild(code);
    btn.style.opacity = '0.6';
    // Show feedback in the hint area
    const hintEl = document.querySelector('#perm-ai-response .perm-ai-hint');
    if (hintEl) {
      const listName = listType === 'deny' ? 'deny' : 'allow';
      hintEl.textContent = 'Added ' + rule + ' to ' + listName + ' list in ' + scopeLabel(scope);
      hintEl.style.color = 'var(--green)';
    }
    // Remove from pending suggestions
    if (lastAISuggestion) {
      lastAISuggestion.rules = lastAISuggestion.rules.filter(r => r !== rule);
      if (lastAISuggestion.rules.length === 0) lastAISuggestion = null;
    }
  } catch (e) {
    btn.disabled = false;
    btn.style.opacity = '1';
    console.error('Failed to add rule:', e);
  }
}

// Combined "block X except <path>" — add the deny rule, then attach each
// exception (one click for the whole intent).
async function addDenyWithExceptions(btn, payloadJson) {
  let payload;
  try { payload = JSON.parse(payloadJson); } catch { return; }
  const scope = document.getElementById('perm-custom-scope')?.value || '__global__';
  btn.disabled = true;
  btn.style.opacity = '0.5';
  try {
    await fetch(`/api/tool-permissions/rules?token=${state.token}`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ action: 'add', rule: payload.rule, project: scope, listType: 'deny' }),
    });
    for (const exc of (payload.exceptions || [])) {
      await fetch(`/api/tool-permissions/rules?token=${state.token}`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action: 'add-exception', rule: payload.rule, listType: 'deny', exception: exc }),
      });
    }
    await loadPermissionData();
    btn.style.opacity = '0.6';
    const exLabel = (payload.exceptions || []).map(e => e.value).join(', ');
    toast(`Blocked ${payload.rule}, allowed under ${exLabel}`, { type: 'success', title: 'Deny rule' });
    if (lastAISuggestion) lastAISuggestion = null;
  } catch (e) {
    btn.disabled = false; btn.style.opacity = '1';
    console.error('Failed to add deny+exception:', e);
  }
}

async function addDenyRule(rule, project) {
  try {
    await fetch(`/api/tool-permissions/rules?token=${state.token}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ action: 'add', rule, project, listType: 'deny' }),
    });
    await loadPermissionData();
  } catch (e) {
    console.error('Failed to add deny rule:', e);
  }
}

async function removeException(rule, project) {
  try {
    await fetch(`/api/tool-permissions/rules?token=${state.token}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ action: 'remove', rule, project, listType: 'deny' }),
    });
    await loadPermissionData();
  } catch (e) {
    console.error('Failed to remove exception:', e);
  }
}

// --- Deny-rule ALLOW exceptions ("deny rm except under /tmp") ---------------
// Post one exception entry to a deny rule. type is inferred: a path (starts with
// / or ~) → path exception; rule syntax Bash(...) → rule exception; anything else
// → ask the AI to interpret (shows suggestion buttons).
async function _postDenyException(rule, exception) {
  const r = await fetch(`/api/tool-permissions/rules?token=${state.token}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ action: 'add-exception', rule, listType: 'deny', exception }),
  });
  const data = await r.json();
  if (!r.ok) { toast(data.error || 'Could not add exception.', { type: 'error', title: 'Deny rule' }); return false; }
  await loadPermissionData();
  return true;
}

async function addDenyException(rule, inputEl) {
  const text = (inputEl && inputEl.value || '').trim();
  if (!text) return;
  if (/^[~/]/.test(text)) {
    if (await _postDenyException(rule, { type: 'path', value: text })) {
      inputEl.value = '';
      toast(`Allowed: ${rule} when targets are under ${text.replace(/\/\*{1,2}$/, '')}`, { type: 'success', title: 'Deny rule' });
    }
    return;
  }
  if (/^[A-Za-z]+\(/.test(text)) {
    if (await _postDenyException(rule, { type: 'rule', value: text })) {
      inputEl.value = '';
      toast('Exception added.', { type: 'success', title: 'Deny rule' });
    }
    return;
  }
  // Natural language → AI interprets into a path/rule exception suggestion.
  const respId = `perm-deny-exc-${rule.replace(/[^a-zA-Z0-9]/g, '_')}-resp`;
  const respEl = document.getElementById(respId);
  if (respEl) { respEl.style.display = 'block'; respEl.innerHTML = '<span style="color:var(--fg-dim)">Thinking…</span>'; }
  try {
    const r = await fetch(`/api/tool-permissions/ai-suggest?token=${state.token}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ query: text, parentRule: rule, exceptionFor: 'deny' }),
    });
    const data = await r.json();
    const excs = Array.isArray(data.exceptions) ? data.exceptions : [];
    if (!respEl) return;
    if (!excs.length) { respEl.innerHTML = `<span style="color:var(--yellow)">${escHtml(data.explanation || 'Could not interpret. Try a path like /tmp.')}</span>`; return; }
    let h = data.explanation ? `<div style="margin-bottom:4px;color:var(--fg-dim)">${escHtml(data.explanation)}</div>` : '';
    for (const e of excs) {
      const json = escAttr(JSON.stringify(e));
      const icon = e.type === 'path' ? '&#128193;' : '&#9656;';
      h += `<button class="ai-allow-add" onclick="addDenyExceptionDirect('${escAttr(rule)}','${json}')">${icon} <code>${escHtml(e.value)}</code></button>`;
    }
    respEl.innerHTML = h;
  } catch (e) {
    if (respEl) respEl.innerHTML = `<span style="color:var(--red)">Failed: ${escHtml(e.message)}</span>`;
  }
}

async function addDenyExceptionDirect(rule, exceptionJson) {
  let exc;
  try { exc = JSON.parse(exceptionJson); } catch { return; }
  if (await _postDenyException(rule, exc)) {
    toast('Exception added.', { type: 'success', title: 'Deny rule' });
  }
}

async function removeDenyException(rule, value) {
  try {
    const r = await fetch(`/api/tool-permissions/rules?token=${state.token}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ action: 'remove-exception', rule, listType: 'deny', value }),
    });
    if (!r.ok) { const d = await r.json(); toast(d.error || 'Could not remove.', { type: 'error', title: 'Deny rule' }); return; }
    await loadPermissionData();
  } catch (e) {
    console.error('Failed to remove deny exception:', e);
  }
}

async function consolidateBashRules() {
  const scopeFilter = document.getElementById('perm-scope-filter').value;
  const rules = permState.currentRules.filter(r =>
    r.rule.startsWith('Bash(') && (scopeFilter === '__global__' || r.project === scopeFilter)
  );

  // Group by (binary, project) — rules are project-scoped and we can only merge
  // specifics that live in the SAME project. A broad Bash(bin:*) is the target,
  // not a specific to remove.
  const groups = new Map(); // `${bin}\u0000${project}` -> { bin, project, specifics:[], hasBroad }
  for (const r of rules) {
    const m = r.rule.match(/^Bash\(([a-zA-Z0-9_./-]+)/);
    if (!m) continue;
    const bin = m[1];
    const broad = `Bash(${bin}:*)`;
    const key = `${bin}\u0000${r.project}`;
    if (!groups.has(key)) groups.set(key, { bin, project: r.project, specifics: [], hasBroad: false });
    const g = groups.get(key);
    if (r.rule === broad || r.rule === `Bash(${bin} *)`) g.hasBroad = true;
    else g.specifics.push(r.rule);
  }

  const work = [...groups.values()].filter(g => g.specifics.length >= 2);
  if (work.length === 0) {
    toast('No same-project Bash rule groups to consolidate in this scope. (Rules for the same command spread across different projects are counted but cannot be merged into one.)', { type: 'info', title: 'Nothing to consolidate' });
    return;
  }

  async function post(payload) {
    try {
      const res = await fetch(`/api/tool-permissions/rules?token=${state.token}`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload),
      });
      return res.ok;
    } catch { return false; }
  }

  let consolidated = 0, removed = 0, failed = 0;
  for (const g of work) {
    const broadRule = `Bash(${g.bin}:*)`;
    if (!g.hasBroad) {
      if (await post({ action: 'add', rule: broadRule, project: g.project })) {/* added */} else { failed++; continue; }
    }
    for (const ruleStr of g.specifics) {
      if (await post({ action: 'remove', rule: ruleStr, project: g.project })) removed++; else failed++;
    }
    consolidated++;
  }

  await loadPermissionData();
  if (permState.scanned) renderPermissions();
  if (failed > 0) {
    toast(`Consolidated ${consolidated} group(s), but ${failed} request(s) failed — check the server log.`, { type: 'warning', title: 'Partly consolidated' });
  } else {
    toast(`Consolidated ${consolidated} group(s): merged ${removed} specific rules into broad patterns.`, { type: 'success', title: 'Rules Consolidated' });
  }
}

function filterPermTools() {
  const search = (document.getElementById('perm-search').value || '').toLowerCase();
  const riskFilter = document.getElementById('perm-risk-filter').value;
  const statusFilter = document.getElementById('perm-status-filter').value;
  const groups = document.querySelectorAll('.perm-tool-group');
  for (const g of groups) {
    const name = g.dataset.toolName || '';
    const risk = g.dataset.risk || '';
    const approved = g.dataset.approved === 'true';
    let show = true;
    if (search && !name.includes(search)) show = false;
    if (riskFilter && risk !== riskFilter) show = false;
    if (statusFilter === 'approved' && !approved) show = false;
    if (statusFilter === 'unapproved' && approved) show = false;
    g.classList.toggle('hidden-by-filter', !show);
  }
  updatePermBulkSummary();
}

function updatePermBulkSummary() {
  const el = document.getElementById('perm-bulk-summary');
  if (!el) return;
  const groups = document.querySelectorAll('.perm-tool-group:not(.hidden-by-filter)');
  const approved = document.querySelectorAll('.perm-tool-group:not(.hidden-by-filter)[data-approved="true"]');
  const locked = document.querySelectorAll('.perm-tool-group:not(.hidden-by-filter)[data-always-ask="true"]');
  const lockedMsg = locked.length > 0 ? `, ${locked.length} locked` : '';
  el.textContent = `${approved.length}/${groups.length} approved${lockedMsg}`;
}

async function bulkPermAction(action) {
  const groups = document.querySelectorAll('.perm-tool-group:not(.hidden-by-filter)');
  const scopeFilter = document.getElementById('perm-scope-filter').value;
  const approvedSet = new Set();
  for (const r of permState.currentRules) {
    if (scopeFilter === '__global__' || r.project === scopeFilter) approvedSet.add(r.rule);
  }

  const toChange = [];
  let skippedLocked = 0;
  for (const g of groups) {
    const name = g.querySelector('.perm-tool-name')?.textContent;
    if (!name) continue;
    if (permState.alwaysAsk.has(name)) { skippedLocked++; continue; }
    const isApproved = approvedSet.has(name);
    if (action === 'select-all' && !isApproved) toChange.push({ action: 'add', rule: name });
    if (action === 'deselect-all' && isApproved) toChange.push({ action: 'remove', rule: name });
  }

  if (toChange.length === 0) return;
  const riskWord = action === 'select-all' ? 'approve' : 'remove approval for';
  const skippedMsg = skippedLocked > 0 ? ` (${skippedLocked} "always ask" tools skipped)` : '';
  if (!confirm(`${riskWord} ${toChange.length} tools?${skippedMsg}`)) return;

  for (const ch of toChange) {
    await fetch(`/api/tool-permissions/rules?token=${state.token}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ action: ch.action, rule: ch.rule, project: scopeFilter }),
    });
  }
  await loadPermissionData();
}

// --- Shadow Approver ---
const arState = {
  rules: [],        // learned approval rules from AI agent
  decisions: [],    // recent decisions (audit log)
  pending: [],      // escalated items awaiting user review
  suggestions: [],  // from history scan
  activeTab: 'pending', // open on the actionable review queue, not Learned Rules
};

function switchArTab(tab) {
  arState.activeTab = tab;
  document.querySelectorAll('.ar-tab').forEach(t => t.classList.toggle('active', t.id === `ar-tab-${tab}`));
  renderArContent();
}

function toggleShadowApprover() {
  const panel = document.getElementById('aa-panel');
  const left = document.querySelector('.perm-content');
  if (!panel) return;
  const collapsed = panel.classList.toggle('collapsed');
  // Reset flex sizing so the split returns to natural 50/50
  if (!collapsed) {
    panel.style.flex = '';
    panel.style.width = '';
    if (left) { left.style.flex = ''; left.style.width = ''; }
  }
  try { localStorage.setItem('ctm-sa-collapsed', collapsed ? '1' : '0'); } catch {}
}

// Restore collapsed state on load
try {
  const saved = localStorage.getItem('ctm-sa-collapsed');
  // Default to collapsed (saved === null means first visit)
  if (saved === '0') {
    const panel = document.getElementById('aa-panel');
    if (panel) panel.classList.remove('collapsed');
  }
} catch {}

function toggleArCard(el) {
  el.closest('.ar-card').classList.toggle('expanded');
}

async function loadAutoApprovals() {
  try {
    const [rulesRes, arRes] = await Promise.all([
      fetch(`/api/auto-approvals?token=${state.token}`),
      fetch(`/api/approval-rules?token=${state.token}`),
    ]);
    const aaData = await rulesRes.json();
    const arData = await arRes.json();
    arState.rules = arData.rules || [];
    arState.decisions = arData.decisions || [];
    arState.pending = arData.pending || [];
    // The Pending tab + collapsed badges now reflect grouped escalation TYPES,
    // owned by escUpdatePendingBadge() (driven by loadEscalations). Refresh the
    // grouped data so the badge/tab stay in sync after a rules/decisions reload.
    try { loadEscalations(); } catch {}
    renderArContent();
    // Auto-scan on first visit if everything is empty
    if (arState.rules.length === 0 && arState.suggestions.length === 0 && arState.decisions.length === 0 && !arState._autoScanTriggered) {
      arState._autoScanTriggered = true;
      scanAutoApprovals();
    }
  } catch (e) { console.error('Failed to load AI reviewer data:', e); }
}
