// @split-browser-generated v2 wrapper
(function (C) {
'use strict';
const S = C.S, P = C.parts;
/* @split-statement s0093 */

function providerForAlert(alert) {
  var issue = P.browserPart1._normalizeProviderIssue(alert) || alert || {};
  return String(issue.provider || (S._cachedActiveModel && S._cachedActiveModel.provider) || '').trim();
}/* @split-end s0093 */
/* @split-statement s0094 */

function providerLabelForTest(provider) {
  if (!provider) return 'provider';
  if (provider === 'deepseek') return 'DeepSeek';
  if (provider === 'openai') return 'OpenAI';
  if (provider === 'moonshot') return 'Moonshot / Kimi';
  return provider.charAt(0).toUpperCase() + provider.slice(1);
}/* @split-end s0094 */
/* @split-statement s0095 */

function testSetupProvider(provider, alertId) {
  provider = String(provider || '').trim();
  if (!provider) {
    if (typeof showToast === 'function') showToast('No active provider to test', 'var(--yellow, #e0af68)', 2600);
    return;
  }
  var params = new URLSearchParams({ provider: provider });
  if (S._cachedSetupStatus && S._cachedSetupStatus.auth_method) params.set('auth_method', S._cachedSetupStatus.auth_method);
  if (typeof showToast === 'function') showToast('Testing ' + providerLabelForTest(provider) + '...', 'var(--accent)', 1600);
  fetch('/api/setup/test-key?' + params.toString(), { cache: 'no-store' })
    .then(function(r) { return r.json().then(function(d) { return { ok: r.ok, data: d }; }); })
    .then(function(result) {
      var data = result.data || {};
      if (result.ok && data.ok) {
        if (typeof showToast === 'function') showToast(providerLabelForTest(provider) + ' is reachable', 'var(--green, #9ece6a)', 2600);
        if (alertId) S.MD._dismissAlert(alertId);
        else P.browserPart1.checkServiceAlerts();
        return;
      }
      var msg = data.error || 'Provider test failed';
      if (typeof showToast === 'function') showToast(msg, 'var(--red, #f7768e)', 4200);
    })
    .catch(function(err) {
      if (typeof showToast === 'function') showToast(err.message || 'Provider test failed', 'var(--red, #f7768e)', 4200);
    });
}/* @split-end s0095 */
/* @split-statement s0099 */

function findServiceAlert(alertId) {
  for (var i = 0; i < S._serviceAlerts.length; i++) {
    if (String(S._serviceAlerts[i].id) === String(alertId)) return S._serviceAlerts[i];
  }
  return null;
}/* @split-end s0099 */
/* @split-statement s0100 */

function pollGwsReauthFlow(flowId, alertId, attempts) {
  attempts = attempts || 0;
  S.api('/gws/accounts/poll/' + encodeURIComponent(flowId)).then(function(d) {
    if (d && (d.status === 'complete' || d.complete)) {
      if (typeof showToast === 'function') showToast('Google account reconnected', 'var(--green, #9ece6a)', 2200);
      S.MD._dismissAlert(alertId);
      P.browserPart1.checkServiceAlerts();
      return;
    }
    if (d && (d.status === 'error' || d.expired || d.error)) {
      var msg = d.error || 'Google sign-in expired. Try reconnecting again.';
      if (typeof showToast === 'function') showToast(msg, 'var(--red, #f7768e)', 3500);
      P.browserPart1.checkServiceAlerts();
      return;
    }
    if (attempts < 120) {
      setTimeout(function() { pollGwsReauthFlow(flowId, alertId, attempts + 1); }, 2000);
    } else if (typeof showToast === 'function') {
      showToast('Google sign-in is still pending. Finish it in the browser window.', 'var(--yellow, #e0af68)', 3500);
    }
  }).catch(function(e) {
    if (typeof showToast === 'function') showToast(e.message, 'var(--red, #f7768e)', 3500);
  });
}/* @split-end s0100 */
C.parts.browserPart2 = { providerForAlert, providerLabelForTest, testSetupProvider, findServiceAlert, pollGwsReauthFlow };

})(window.__MemdaCore);
