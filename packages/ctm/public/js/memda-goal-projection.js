(function(root, factory) {
  'use strict';
  var api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  if (root) root.MemdaGoalProjection = api;
}(typeof window !== 'undefined' ? window : globalThis, function() {
  'use strict';

  function object(value) {
    return value && typeof value === 'object' && !Array.isArray(value) ? value : null;
  }

  function normalize(raw) {
    var goal = object(raw);
    if (!goal || !goal.goalId || !Number.isSafeInteger(Number(goal.version))) return null;
    return goal;
  }

  function merge(currentRaw, incomingRaw) {
    var current = normalize(currentRaw);
    var incoming = normalize(incomingRaw);
    if (!incoming) return current;
    if (!current) return incoming;
    if (current.goalId !== incoming.goalId) {
      return Number(incoming.updatedAtMs || 0) > Number(current.updatedAtMs || 0) ? incoming : current;
    }
    if (Number(incoming.version) < Number(current.version)) return current;
    if (Number(incoming.version) === Number(current.version)) {
      return Number(incoming.interaction && incoming.interaction.version || 0)
        > Number(current.interaction && current.interaction.version || 0) ? incoming : current;
    }
    return incoming;
  }

  function activeLabel(goal) {
    var phase = String(goal.phase || '').toLowerCase();
    var attempt = Number(goal.attempt && goal.attempt.number || 0);
    if (phase === 'verifying' || phase === 'evaluating') return phase === 'verifying' ? 'Verifying' : 'Evaluating';
    if (phase === 'waiting_input') return 'Waiting for input';
    if (phase === 'waiting_approval') return 'Waiting for approval';
    if (phase === 'continuing') return 'Continuing';
    return 'Working' + (attempt ? ' · attempt ' + attempt : '');
  }

  function presentation(raw) {
    var goal = normalize(raw);
    if (!goal) return null;
    var status = String(goal.status || '').toLowerCase();
    if (status === 'completed') return { label: 'Completed', tone: 'success', primaryAction: '' };
    if (status === 'cancelled' || status === 'canceled') return { label: 'Goal cancelled', tone: 'neutral', primaryAction: '' };
    if (status === 'blocked') return { label: 'Blocked', tone: 'blocked', primaryAction: 'resume' };
    if (status === 'paused') return { label: 'Paused by you', tone: 'paused', primaryAction: 'resume' };
    return { label: activeLabel(goal), tone: 'active', primaryAction: 'manage' };
  }

  return Object.freeze({ normalize: normalize, merge: merge, presentation: presentation });
}));
