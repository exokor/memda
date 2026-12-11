'use strict';

(function exposePrivateWorktreeActions(root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  if (root) root.CTMMobilePrivateWorktreeActions = api;
})(typeof globalThis === 'object' ? globalThis : this, function createPrivateWorktreeActionsModule() {
  function createPrivateWorktreeActions(dependencies = {}) {
    const state = dependencies.state;
    const captureLease = () => dependencies.captureLease?.() || null;
    const isCurrent = (lease) => Boolean(lease && dependencies.isCurrent?.(lease));
    const stale = () => dependencies.privateScopeChangedError?.()
      || Object.assign(new Error('Private scope changed.'), { code: 'private_scope_changed' });

    function snapshotTarget(target) {
      if (!target || typeof target !== 'object') return null;
      return Object.freeze({
        sessionId: target.sessionId,
        title: target.title,
        agent: target.agent,
        branch: target.branch,
        dirtyFiles: target.dirtyFiles,
        unmergedCommits: target.unmergedCommits,
        isMain: target.isMain,
        worktreeName: target.worktreeName,
        worktreePath: target.worktreePath,
        cwd: target.cwd,
        lastAgentOutputAt: target.lastAgentOutputAt,
      });
    }

    function captureContext(target, requestSeq = state?.worktreeFinish?.requestSeq, action = state?.worktreeFinish?.action || 'finish') {
      const request = state?.worktreeFinish;
      return Object.freeze({
        lease: captureLease(), request, requestSeq, target, targetSnapshot: snapshotTarget(target),
        action: action === 'pr' ? 'pr' : 'finish',
        sheet: dependencies.getSheet?.() || null,
      });
    }

    function isContextCurrent(context) {
      const request = context?.request;
      return !!context && isCurrent(context.lease) && state.worktreeFinish === request
        && request?.open === true && request.requestSeq === context.requestSeq
        && request.target === context.target && (request.action || 'finish') === context.action
        && (dependencies.getSheet?.() || null) === context.sheet && !!context.sheet && !context.sheet.hidden;
    }

    function assertContext(context) {
      if (!isContextCurrent(context)) throw stale();
    }

    async function resolveWorktreeReviewSkill(target, action, context) {
      assertContext(context);
      const targetSnapshot = context.targetSnapshot;
      const intent = action === 'pr'
        ? 'create_pr'
        : (targetSnapshot?.isMain ? 'commit_main' : 'finish_and_merge');
      try {
        const payload = await dependencies.api(dependencies.mobileSkillIntentPath(intent, targetSnapshot || {}));
        assertContext(context);
        const skill = payload?.skill || payload?.selected || null;
        const name = dependencies.sanitizeSkillName(skill?.name || '');
        if (!name || skill?.eligible === false) return null;
        const prefix = skill.prefix === '/' || skill.invocation === '/' ? '/' : '$';
        return { ...skill, name, prefix };
      } catch (err) {
        if (!isContextCurrent(context)) throw stale();
        return null;
      }
    }

    function refreshWorktreeFinishSkill(target, requestSeq, action = state.worktreeFinish.action || 'finish') {
      const context = captureContext(target, requestSeq, action);
      if (!isContextCurrent(context)) return Promise.resolve();
      state.worktreeFinish.skillLoading = true;
      state.worktreeFinish.skillResolved = false;
      dependencies.renderWorktreeFinishSheet();
      return resolveWorktreeReviewSkill(target, action, context).then((skill) => {
        if (!isContextCurrent(context)) return;
        state.worktreeFinish.skill = skill;
        state.worktreeFinish.skillLoading = false;
        state.worktreeFinish.skillResolved = true;
        dependencies.renderWorktreeFinishSheet();
      }).catch(() => {
        if (!isContextCurrent(context)) return;
        state.worktreeFinish.skill = null;
        state.worktreeFinish.skillLoading = false;
        state.worktreeFinish.skillResolved = true;
        dependencies.renderWorktreeFinishSheet();
      });
    }

    async function ensureWorktreeFinishSkill(target, context = null) {
      const operation = context || captureContext(target);
      assertContext(operation);
      const targetSnapshot = operation.targetSnapshot;
      if (state.worktreeFinish.skillResolved) return state.worktreeFinish.skill;
      state.worktreeFinish.skillLoading = true;
      dependencies.renderWorktreeFinishSheet();
      try {
        const skill = await resolveWorktreeReviewSkill(targetSnapshot, operation.action, operation);
        assertContext(operation);
        state.worktreeFinish.skill = skill;
        state.worktreeFinish.skillResolved = true;
        return skill;
      } finally {
        if (isContextCurrent(operation)) {
          state.worktreeFinish.skillLoading = false;
          dependencies.renderWorktreeFinishSheet();
        }
      }
    }

    async function confirmWorktreeFinish() {
      const targetReference = state.worktreeFinish.target;
      const action = state.worktreeFinish.action || 'finish';
      const context = captureContext(targetReference, state.worktreeFinish.requestSeq, action);
      const target = context.targetSnapshot;
      const plan = dependencies.worktreeFinishPlan(target, action);
      if (!target || plan.disabled || state.worktreeFinish.busy) return;
      assertContext(context);
      state.worktreeFinish.busy = true;
      state.worktreeFinish.error = '';
      dependencies.renderWorktreeFinishSheet();
      try {
        const skill = await ensureWorktreeFinishSkill(targetReference, context);
        assertContext(context);
        const text = dependencies.worktreeFinishCommand(target, skill, action);
        await dependencies.sendRemoteMessage('session.send_message', { session_id: target.sessionId, text });
        assertContext(context);
        state.worktreeFinish.busy = false;
        dependencies.closeWorktreeFinishSheet();
        dependencies.toast(`Sent ${action === 'pr' ? 'PR' : 'finish'} request to ${target.title}.`);
        const closedRequest = state.worktreeFinish;
        await dependencies.refresh();
        if (!isCurrent(context.lease) || state.worktreeFinish !== closedRequest) throw stale();
      } catch (err) {
        if (!isContextCurrent(context)) return;
        state.worktreeFinish.busy = false;
        state.worktreeFinish.error = dependencies.remoteSendErrorMessage(err) || err?.message || 'Could not send this finish request.';
        dependencies.renderWorktreeFinishSheet();
      }
    }

    return Object.freeze({ captureContext, isContextCurrent, resolveWorktreeReviewSkill, refreshWorktreeFinishSkill,
      ensureWorktreeFinishSkill, confirmWorktreeFinish });
  }

  return Object.freeze({ createPrivateWorktreeActions });
});
