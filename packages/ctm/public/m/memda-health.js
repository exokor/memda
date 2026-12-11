'use strict';

// The phone's Memda tab draws a service-health card in `#memda-health-slot`, above the shared
// Memda shell. Rendered as an open <section> it is ~180 px tall, so with one alert the chat is left
// about a quarter of an 844 px screen. This module owns the WHOLE card: it turns it into a one-line
// collapsible banner — a <details> whose 44 px summary carries the level dot, the title and the
// alert count, and whose body holds the copy, the current issue and its actions, the provider test
// result, the grouped alerts and the desktop link.
//
// Like public/m/instance-change.js this is a classic script (public/m/index.html loads it before
// /m/app.js, public/m/sw.js precaches it, server/init/12.js names it in MOBILE_SHELL_FILES). It owns
// no app state and no DOM: the caller passes the health payload, the alert list and an opts object
// ({ test, esc, open }), so public/m/app.js keeps its file-size freeze — its renderer stays ONE line
// and gains no second markup builder, no second escaper (escaping is `opts.esc`, app.js's own `esc`).
(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  if (root) root.CTMMemdaHealth = api;
})(typeof window !== 'undefined' ? window : globalThis, function createMemdaHealthModule() {
  'use strict';

  function countMeta(health) {
    const counts = health?.counts || {};
    const parts = [];
    if (health?.current_issue) parts.push('current blocker');
    if (counts.disabled_skills) parts.push(`${counts.disabled_skills} skill${counts.disabled_skills === 1 ? '' : 's'}`);
    if (counts.integration) parts.push(`${counts.integration} integration${counts.integration === 1 ? '' : 's'}`);
    if (counts.provider_history) parts.push(`${counts.provider_history} older provider`);
    if (counts.system) parts.push(`${counts.system} system`);
    return parts.join(' · ');
  }

  function providerLabel(provider) {
    const normalized = String(provider || '').trim();
    if (!normalized) return 'provider';
    if (normalized === 'deepseek') return 'DeepSeek';
    if (normalized === 'openai') return 'OpenAI';
    if (normalized === 'moonshot') return 'Moonshot / Kimi';
    return normalized.charAt(0).toUpperCase() + normalized.slice(1);
  }

  function skillName(item) {
    if (!item) return '';
    if (item.skill) return String(item.skill);
    const service = String(item.service || '');
    if (service && service !== 'ai_provider' && service !== 'system') return service;
    const message = String(item.message || '');
    const quoted = message.match(/Skill\s+"([^"]+)"/i);
    if (quoted) return quoted[1];
    const named = message.match(/Skill\s+([A-Za-z0-9_.-]+)/i);
    return named ? named[1] : '';
  }

  function itemActionHtml(item, esc) {
    const id = item?.id ? esc(item.id) : '';
    const type = String(item?.type || '').toLowerCase();
    const action = String(item?.action || '').toLowerCase();
    if (type === 'skill_disabled' && id) {
      return `<button type="button" class="mobile-health-row-action" data-memda-health-action="enable-skill" data-memda-health-alert-id="${id}">Re-enable</button>`;
    }
    if (action === 'repair_slack_owner' && id) {
      return `<button type="button" class="mobile-health-row-action" data-memda-health-action="repair-alert" data-memda-health-alert-id="${id}">Fix</button>`;
    }
    if (action === 'gws_reauth' || item?.action_url) {
      return '<a class="mobile-health-row-action" href="/setup.html">Setup</a>';
    }
    return '';
  }

  function groupHtml(title, items, options = {}) {
    if (!Array.isArray(items) || !items.length) return '';
    const esc = options.esc || ((value) => String(value == null ? '' : value));
    const open = options.open ? ' open' : '';
    const limit = options.limit || 8;
    const rows = items.slice(0, limit).map((item) => `
      <div class="mobile-health-row">
        <span class="mobile-health-row-dot" aria-hidden="true"></span>
        <span class="mobile-health-row-copy">${esc(item.message || item.title || item.skill || item.service || 'Service alert')}</span>
        ${itemActionHtml(item, esc)}
      </div>
    `).join('');
    const more = items.length > limit
      ? `<div class="mobile-health-more">${items.length - limit} more in desktop Memda</div>`
      : '';
    return `
      <details class="mobile-health-group"${open}>
        <summary><span>${esc(title)}</span><strong>${items.length}</strong></summary>
        <div class="mobile-health-group-body">${rows}${more}</div>
      </details>
    `;
  }

  // The banner's alert count: the alert list length, or 1 when only a current issue exists.
  function alertCount(health, alerts) {
    const list = Array.isArray(alerts) ? alerts : [];
    if (list.length) return list.length;
    return health?.current_issue ? 1 : 0;
  }

  // The
  // summary's second half is the per-kind breakdown, never a bare `+N` glued to a class-specific
  // title — that pairing asserts a relationship that does not exist (the +N counted EVERY alert row,
  // not more of the class the title names). When the payload carries no usable breakdown, fall back
  // to `<n> more alert(s)`; the word "more" is required, the bare `+N` is the defect being removed.
  //
  // Placement: the breakdown renders
  // INSIDE the title's own ellipsized line, not as a second flex item. `.memda-health-summary-title`
  // is `flex: 1` — flex-basis 0% — so a long sibling takes the whole row and collapses the title to
  // 0 px; with the `-more` rule's `flex: 0 0 auto` the row then overflows, clipping the `-more` text.
  // A separate flex-item span needs a rule in public/m/app.css, which this change does not own; the
  // title stays visible and the breakdown ellipsizes after it in one 44 px line instead.
  function summaryMeta(health, alerts) {
    const breakdown = countMeta(health);
    if (breakdown) return breakdown;
    const total = Number(health?.counts?.total);
    const n = Number.isFinite(total) ? total : alertCount(health, alerts);
    if (!(n > 0)) return '';
    return `${n} more alert${n === 1 ? '' : 's'}`;
  }

  // A stable identity for one alert set: the sorted alert ids plus the current issue id/type plus
  // the level. A re-render with the same set keeps the same signature (so the open banner stays
  // open); a new set produces a different one (so the banner starts closed).
  function signature(health, alerts) {
    const ids = (Array.isArray(alerts) ? alerts : [])
      .map((alert) => String(alert?.id || ''))
      .filter(Boolean)
      .sort()
      .join(',');
    const issue = health?.current_issue;
    const issueKey = issue ? `${issue.id || ''}:${issue.type || ''}` : '';
    return [String(health?.level || ''), ids, issueKey].join('|');
  }

  function html(health, alerts, opts = {}) {
    if (!health) return '';
    const esc = opts.esc || ((value) => String(value == null ? '' : value));
    const list = Array.isArray(alerts) ? alerts : [];
    const level = health.level || 'info';
    const issue = health.current_issue;
    const meta = countMeta(health);
    const summaryText = summaryMeta(health, list);
    const provider = issue?.provider || health.active_provider?.provider || '';
    const model = issue?.model || health.active_provider?.model || '';
    const test = opts.test;
    const open = opts.open ? ' open' : '';
    const groupOpts = { open: !issue, esc };
    return `
      <details id="memda-health-card" class="mobile-health-card ${esc(level)} memda-health-banner" aria-label="Memda service health"${open}>
        <summary class="memda-health-summary">
          <span class="mobile-health-dot" aria-hidden="true"></span>
          <span class="memda-health-summary-title">${esc(health.title || 'Memda services')}${summaryText ? `<span class="mobile-health-meta"> · ${esc(summaryText)}</span>` : ''}</span>
          <span class="memda-health-summary-chevron" aria-hidden="true">▾</span>
        </summary>
        <div class="memda-health-body">
          <div class="memda-health-copy">
            <p>${esc(health.message || '')}</p>
            ${meta ? `<div class="mobile-health-meta">${esc(meta)}</div>` : ''}
          </div>
          ${issue ? `
            <div class="mobile-health-current">
              <div class="mobile-health-current-meta">${esc([provider, model].filter(Boolean).join(' / '))}</div>
              <div class="mobile-health-actions">
                <button type="button" class="mobile-health-btn primary" data-memda-health-action="test-provider">Test ${esc(providerLabel(provider))}</button>
                <a class="mobile-health-btn" href="/setup.html">Setup</a>
                <button type="button" class="mobile-health-icon-btn" data-memda-health-action="dismiss-current" aria-label="Dismiss current Memda service alert">&times;</button>
              </div>
            </div>
          ` : ''}
          ${test ? `<div class="mobile-health-test ${esc(test.ok ? 'ok' : 'error')}">${esc(test.message || '')}</div>` : ''}
          ${groupHtml('Integrations', health.integration_alerts, groupOpts)}
          ${groupHtml('Disabled skills', health.disabled_skills, { open: !issue && !(health.integration_alerts || []).length, esc })}
          ${groupHtml('Older provider history', health.provider_history, { esc })}
          ${groupHtml('System alerts', health.system_alerts, { esc })}
          <div class="mobile-health-footer">
            <a href="/#memda" class="mobile-health-link">Open full Memda panel</a>
          </div>
        </div>
      </details>
    `;
  }

  return Object.freeze({
    alertCount,
    countMeta,
    groupHtml,
    html,
    itemActionHtml,
    providerLabel,
    signature,
    skillName,
    summaryMeta,
  });
});
