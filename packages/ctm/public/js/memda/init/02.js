// @split-browser-generated v2 wrapper
(function (C) {
'use strict';
const S = C.S, P = C.parts;
/* @split-statement s0060 */

S.MD._registerDetectedProviders = function() {
  S.apiPost('/provider/register-detected', {}).then(function(d) {
    if (d.registered && d.registered.length > 0) {
      var types = d.registered.map(function(r) { return r.type; }).join(', ');
      alert('Registered: ' + types + '. Memda is ready!');
      S.MD.startProviderStatusPolling({ force: true });
    }
  }).catch(function(err) { alert('Failed: ' + err.message); });
};/* @split-end s0060 */
/* @split-statement s0061 */

S.MD._startOllamaSetup = function(btn) {
  if (btn) { btn.disabled = true; btn.textContent = 'Setting up...'; }
  var token = window._ctmState?.token || '';
  var sep = '?';
  var url = S.MEMDA_BASE + '/api/memda/provider/ollama-setup' + sep + 'token=' + token;

  // The Ollama install step is a `curl | sh` pipeline, so the server refuses a
  // request that does not echo that exact command. First POST carries no confirmation; when the
  // stream reports `install_confirm_required`, show the command verbatim, and only re-POST with
  // `confirmCommand` when the user accepts. Declining leaves the button in a cancelled state.
  function run(body, isRetry) {
    fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body || {}),
    }).then(function(resp) {
      var reader = resp.body.getReader();
      var decoder = new TextDecoder();
      var refused = false;
      function read() {
        reader.read().then(function(result) {
          if (result.done) {
            if (!refused) S.MD.startProviderStatusPolling({ force: true });
            return;
          }
          var text = decoder.decode(result.value, { stream: true });
          var lines = text.split('\n');
          for (var i = 0; i < lines.length; i++) {
            if (lines[i].indexOf('data: ') === 0) {
              try {
                var data = JSON.parse(lines[i].slice(6));
                if (data.code === 'install_confirm_required' && !refused && !isRetry) {
                  refused = true;
                  var command = data.command || '';
                  if (window.confirm('Install Ollama by running:\n\n' + command)) run({ confirmCommand: command }, true);
                  else if (btn) { btn.disabled = false; btn.textContent = 'Install cancelled'; }
                  return;
                }
                if (btn) btn.textContent = data.message || 'Setting up...';
                if (data.status === 'failed') { if (btn) { btn.disabled = false; btn.textContent = 'Retry'; } }
              } catch(e) {}
            }
          }
          read();
        });
      }
      read();
    }).catch(function(err) {
      if (btn) { btn.disabled = false; btn.textContent = 'Retry'; }
      alert('Setup failed: ' + err.message);
    });
  }

  run({}, false);
};/* @split-end s0061 */
/* @split-statement s0062 */

// ---------------------------------------------------------------------------
// Service alerts banner — shows auth failures, disabled skills, updates
// ---------------------------------------------------------------------------

/* @split-declaration s0062 */ S._alertsPollTimer = null;/* @split-end s0062 */
/* @split-statement s0063 */
/* @split-declaration s0063 */ S._serviceAlerts = [];/* @split-end s0063 */
/* @split-statement s0064 */
/* @split-declaration s0064 */ S._serviceHealth = null;/* @split-end s0064 */
/* @split-statement s0082 */

// Alert ids for each health group, stashed at render time so the "Dismiss all"
// button can clear a whole group without inline-encoding every id into onclick.
/* @split-declaration s0082 */ S._healthGroupDismissIds = {};/* @split-end s0082 */
/* @split-statement s0092 */

// The legacy Memda "copy this command" update modal was retired. CTM's built-in
// one-click upgrade (index.html #update-wizard → /api/updates/apply) is the single
// update path now, so the Memda service-alert layer no longer surfaces or pops a
// duplicate version-update dialog.

S.MD._runAlertAction = function(alertId, actionName) {
  if (actionName !== 'repair_slack_owner') return;
  S.resolveMemdaBase().then(function() {
    var token = window._ctmState?.token || '';
    fetch(S.MEMDA_BASE + '/api/memda/slack/repair-owner?token=' + encodeURIComponent(token), { method: 'POST' })
      .then(function(r) { return r.json().then(function(d) { return { ok: r.ok, data: d }; }); })
      .then(function(result) {
        if (result.ok && result.data && result.data.ok) {
          if (typeof showToast === 'function') showToast('Slack sync fixed automatically', 'var(--green, #9ece6a)', 2500);
          P.browserPart1.checkServiceAlerts();
          return;
        }
        var msg = (result.data && result.data.error) || 'Could not fix Slack sync automatically';
        if (result.data && result.data.needsSlackAuth) {
          if (typeof navTo === 'function') navTo('setup');
          msg = 'Connect Slack first, then Memda can finish setup automatically.';
        }
        if (typeof showToast === 'function') showToast(msg, 'var(--red, #f7768e)', 3500);
      })
      .catch(function(e) {
        if (typeof showToast === 'function') showToast(e.message, 'var(--red, #f7768e)', 3500);
      });
  });
};/* @split-end s0092 */
/* @split-statement s0096 */

S.MD._testProviderFromAlert = function(alertId) {
  var alert = P.browserPart1.serviceAlertById(alertId);
  if (!alert && S._serviceHealth && S._serviceHealth.current_issue && String(S._serviceHealth.current_issue.id) === String(alertId)) {
    alert = S._serviceHealth.current_issue;
  }
  P.browserPart2.testSetupProvider(P.browserPart2.providerForAlert(alert), alertId);
};/* @split-end s0096 */
/* @split-statement s0097 */

// The Skills view is native and has no search/facet state any more, so
// "Review" is just "go to Skills" — the alert's skill name is not a filter.
S.MD._reviewSkillAlert = function() {
  S.MD.showView('skills');
};/* @split-end s0097 */
/* @split-statement s0098 */

S.MD._enableSkillFromAlert = function(alertId) {
  var alert = P.browserPart1.serviceAlertById(alertId);
  var name = P.browserPart1.serviceAlertSkillName(alert);
  if (!name) {
    if (typeof showToast === 'function') showToast('Could not identify the disabled skill', 'var(--red, #f7768e)', 3000);
    return;
  }
  S.api('/skills?enabled=0').then(function(resp) {
    var skills = resp.data || [];
    var match = null;
    for (var i = 0; i < skills.length; i++) {
      if (String(skills[i].name || '').toLowerCase() === name.toLowerCase()) {
        match = skills[i];
        break;
      }
    }
    if (!match) throw new Error('Skill is not disabled or was not found: ' + name);
    return S.apiPut('/skills/' + encodeURIComponent(match.id), { enabled: 1 });
  }).then(function() {
    if (typeof showToast === 'function') showToast('Re-enabled ' + name, 'var(--green, #9ece6a)', 2600);
    S.MD._dismissAlert(alertId);
  }).catch(function(err) {
    if (typeof showToast === 'function') showToast(err.message || 'Could not re-enable skill', 'var(--red, #f7768e)', 4200);
  });
};/* @split-end s0098 */
/* @split-statement s0101 */

S.MD._reconnectGwsAlert = function(alertId) {
  var alert = P.browserPart2.findServiceAlert(alertId);
  if (!alert || !alert.account_email) {
    if (typeof navTo === 'function') navTo('setup');
    else window.location.hash = '#setup';
    return;
  }
  S.apiPost('/gws/accounts/reauth', {
    email: alert.account_email,
    profileId: alert.profile_id || null,
  }).then(function(d) {
    if (d && d.error) throw new Error(d.error);
    if (typeof showToast === 'function') showToast('Browser opened — complete Google sign-in', 'var(--yellow, #e0af68)', 2800);
    if (d && d.flowId) P.browserPart2.pollGwsReauthFlow(d.flowId, alertId, 0);
    else P.browserPart1.checkServiceAlerts();
  }).catch(function(e) {
    if (typeof showToast === 'function') showToast(e.message, 'var(--red, #f7768e)', 3500);
  });
};/* @split-end s0101 */
/* @split-statement s0102 */

S.MD._dismissAlert = function(alertId) {
  S.resolveMemdaBase().then(function() {
    var token = window._ctmState?.token || '';
    fetch(S.MEMDA_BASE + '/api/memda/alerts/' + encodeURIComponent(alertId) + '?token=' + token, { method: 'DELETE' })
      .then(function() {
        if (/^ai_provider:/.test(String(alertId || ''))) {
          S._activeProviderIssue = null;
          if (S.currentView === 'chat') P.browserPart1._rerenderChatPane();
        }
        P.browserPart1.checkServiceAlerts();
      });
  });
};/* @split-end s0102 */
/* @split-statement s0103 */

// Dismiss every alert in a health group at once (e.g. all "Older provider
// history"). Fires the existing per-alert DELETE for each id in parallel, then
// re-renders once — instead of clicking the per-row × N times.
S.MD._dismissAllInGroup = function(groupKey) {
  var ids = (S._healthGroupDismissIds[groupKey] || []).slice();
  if (!ids.length) return;
  S.resolveMemdaBase().then(function() {
    var token = window._ctmState?.token || '';
    var hadProviderIssue = false;
    var deletes = ids.map(function(id) {
      if (/^ai_provider:/.test(String(id || ''))) hadProviderIssue = true;
      return fetch(S.MEMDA_BASE + '/api/memda/alerts/' + encodeURIComponent(id) + '?token=' + token, { method: 'DELETE' })
        .catch(function() { /* tolerate individual failures; re-render reflects reality */ });
    });
    Promise.all(deletes).then(function() {
      S._healthGroupDismissIds[groupKey] = [];
      if (hadProviderIssue) {
        S._activeProviderIssue = null;
        if (S.currentView === 'chat') P.browserPart1._rerenderChatPane();
      }
      P.browserPart1.checkServiceAlerts();
    });
  });
};/* @split-end s0103 */
/* @split-statement s0104 */

// Start alerts check when Memda tab loads
P.browserPart1.checkServiceAlerts();/* @split-end s0104 */
/* @split-statement s0105 */


window.MD = S.MD;/* @split-end s0105 */

})(window.__MemdaCore);
/* @split-body-tail-begin */
/* @split-body-tail-end */
