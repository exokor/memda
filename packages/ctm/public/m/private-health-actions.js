'use strict';

(function exposePrivateHealthActions(root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  if (root) root.CTMMobilePrivateHealthActions = api;
})(typeof globalThis === 'object' ? globalThis : this, function createPrivateHealthActionsModule() {
  function createPrivateHealthActions(dependencies = {}) {
    const currentState = () => typeof dependencies.getState === 'function' ? dependencies.getState() : null;
    const capture = () => typeof dependencies.captureLease === 'function' ? dependencies.captureLease() : null;
    const isCurrent = (lease) => Boolean(lease && typeof dependencies.isCurrent === 'function' && dependencies.isCurrent(lease));
    const stale = () => typeof dependencies.privateScopeChangedError === 'function'
      ? dependencies.privateScopeChangedError()
      : Object.assign(new Error('Private scope changed.'), { code: 'private_scope_changed' });
    const assertCurrent = (lease) => { if (!isCurrent(lease)) throw stale(); };

    async function testProvider() {
      const lease = capture();
      assertCurrent(lease);
      const state = currentState();
      const health = state?.memda?.health || {};
      const issue = health.current_issue || {};
      const provider = String(issue.provider || health.active_provider?.provider || '').trim();
      if (!provider) {
        state.memda.healthTest = { ok: false, message: 'No active provider to test.' };
        dependencies.renderMemda?.();
        return;
      }
      state.memda.healthTest = { ok: true, message: `Testing ${dependencies.memdaHealthProviderLabel(provider)}...` };
      dependencies.renderMemda?.();
      const params = new URLSearchParams({ provider });
      let result;
      try { result = await dependencies.api(`/api/setup/test-key?${params.toString()}`); }
      catch (err) {
        if (!isCurrent(lease)) throw stale();
        result = { ok: false, error: err?.message || 'Provider test failed.' };
      }
      assertCurrent(lease);
      if (result?.ok) {
        state.memda.healthTest = { ok: true, message: `${dependencies.memdaHealthProviderLabel(provider)} is reachable.` };
        if (issue.id) {
          try { await dependencies.api(`/api/memda/alerts/${encodeURIComponent(issue.id)}`, { method: 'DELETE' }); }
          catch {
            if (!isCurrent(lease)) throw stale();
          }
          assertCurrent(lease);
        }
        await dependencies.refreshMemdaHealth({ quiet: true });
        assertCurrent(lease);
      } else {
        state.memda.healthTest = { ok: false, message: result?.error || 'Provider test failed.' };
      }
      dependencies.renderMemda?.();
    }

    async function dismissCurrentAlert() {
      const lease = capture();
      assertCurrent(lease);
      const id = currentState()?.memda?.health?.current_issue?.id;
      if (!id) return;
      await dependencies.api(`/api/memda/alerts/${encodeURIComponent(id)}`, { method: 'DELETE' });
      assertCurrent(lease);
      currentState().memda.healthTest = null;
      await dependencies.refreshMemdaHealth({ quiet: true });
      assertCurrent(lease);
      dependencies.renderMemda?.();
    }

    async function enableSkill(alertId) {
      const lease = capture();
      assertCurrent(lease);
      const alert = dependencies.findMemdaHealthAlert(alertId);
      const skillName = dependencies.memdaHealthSkillName(alert);
      if (!skillName) throw new Error('Could not identify the disabled skill.');
      currentState().memda.healthTest = { ok: true, message: `Re-enabling ${skillName}...` };
      dependencies.renderMemda?.();
      const response = await dependencies.api('/api/memda/skills?enabled=0');
      assertCurrent(lease);
      const skills = response?.data || response?.skills || [];
      const match = skills.find((skill) => String(skill?.name || '').toLowerCase() === skillName.toLowerCase());
      if (!match?.id) throw new Error(`${skillName} is not listed as disabled.`);
      await dependencies.api(`/api/memda/skills/${encodeURIComponent(match.id)}`, {
        method: 'PUT', body: { enabled: 1 },
      });
      assertCurrent(lease);
      if (alertId) {
        try { await dependencies.api(`/api/memda/alerts/${encodeURIComponent(alertId)}`, { method: 'DELETE' }); }
        catch {
          if (!isCurrent(lease)) throw stale();
        }
        assertCurrent(lease);
      }
      currentState().memda.healthTest = { ok: true, message: `${skillName} is enabled.` };
      await dependencies.refreshMemdaHealth({ quiet: true });
      assertCurrent(lease);
      dependencies.renderMemda?.();
    }

    async function repairAlert(alertId) {
      const lease = capture();
      assertCurrent(lease);
      const alert = dependencies.findMemdaHealthAlert(alertId);
      const action = String(alert?.action || '').toLowerCase();
      if (action !== 'repair_slack_owner') throw new Error('Open the full Memda panel to fix this alert.');
      currentState().memda.healthTest = { ok: true, message: 'Fixing Slack owner identity...' };
      dependencies.renderMemda?.();
      const result = await dependencies.api('/api/memda/slack/repair-owner', { method: 'POST' });
      assertCurrent(lease);
      if (!result?.ok) throw new Error(result?.error || 'Could not fix Slack owner identity.');
      currentState().memda.healthTest = { ok: true, message: 'Slack owner identity is fixed.' };
      await dependencies.refreshMemdaHealth({ quiet: true });
      assertCurrent(lease);
      dependencies.renderMemda?.();
    }

    async function handle(action, alertId) {
      const lease = capture();
      const run = action === 'test-provider' ? testProvider
        : action === 'dismiss-current' ? dismissCurrentAlert
          : action === 'enable-skill' ? () => enableSkill(alertId)
            : action === 'repair-alert' ? () => repairAlert(alertId) : null;
      if (!run) return;
      try { await run(); }
      catch (err) {
        if (!isCurrent(lease)) return;
        if (action === 'dismiss-current') dependencies.toast?.(err?.message || 'Could not dismiss alert.');
        else {
          const fallback = action === 'test-provider' ? 'Provider test failed.'
            : action === 'enable-skill' ? 'Could not re-enable skill.' : 'Could not fix alert.';
          currentState().memda.healthTest = { ok: false, message: err?.message || fallback };
          dependencies.renderMemda?.();
        }
      }
    }

    return Object.freeze({ testProvider, dismissCurrentAlert, enableSkill, repairAlert, handle });
  }

  return Object.freeze({ createPrivateHealthActions });
});
