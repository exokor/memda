'use strict';

const { deepFreeze } = require('./aggregate-state');

const OBLIGATION_TYPES = Object.freeze([
  'request-dimensions',
  'apply-geometry',
  'request-baseline',
  'request-paint',
  'set-cover',
  'set-input-authority',
]);

function segment(value) {
  return encodeURIComponent(String(value ?? ''));
}

function positiveInteger(value) {
  const number = Number(value);
  return Number.isInteger(number) && number > 0 ? number : 0;
}

function attemptGateBypassed(facts = {}) {
  return facts.enforceAttempt !== true || facts.inputChannel !== 'terminal';
}

function obligationKey({ state, viewer, authority, generation, epoch, semanticType }) {
  return [
    'v1',
    segment(state.sessionId),
    segment(viewer.viewerKey),
    segment(viewer.socketGeneration),
    segment(authority),
    segment(generation),
    segment(epoch),
    segment(semanticType),
  ].join('/');
}

// conjuncts gate every semantic terminal write; no lease.
const INPUT_AUTHORITY_CONJUNCTS = Object.freeze([
  {
    reason: 'not-owner',
    scope: 'write',
    holds: (state, viewer) => {
      const inputOwner = state.inputOwner;
      return !!viewer && !!inputOwner
        && viewer.viewerKey === inputOwner.viewerKey
        && viewer.socketGeneration === inputOwner.socketGeneration;
    },
  },
  {
    reason: 'hidden',
    scope: 'write',
    holds: (state, viewer) => !!viewer && viewer.visibility === 'visible',
  },
  {
    reason: 'stale-authority-generation',
    scope: 'write',
    holds: (state, viewer) => {
      const inputOwner = state.inputOwner;
      const activation = viewer?.activation;
      if (!inputOwner || !activation) return true;
      return activation.authorityGeneration === inputOwner.generation;
    },
  },
  {
    reason: 'resume_generation_mismatch',
    scope: 'write',
    holds: (_state, _viewer, facts) => attemptGateBypassed(facts)
      || (positiveInteger(facts.expectedResumeGeneration) > 0
        && positiveInteger(facts.inputResumeGeneration)
          === positiveInteger(facts.expectedResumeGeneration)),
  },
  {
    reason: 'process_generation_mismatch',
    scope: 'write',
    holds: (_state, _viewer, facts) => attemptGateBypassed(facts)
      || (positiveInteger(facts.expectedProcessGeneration) > 0
        && positiveInteger(facts.inputProcessGeneration)
          === positiveInteger(facts.expectedProcessGeneration)),
  },
  {
    reason: 'phase-not-ready',
    scope: 'grant',
    holds: (state, viewer) => viewer?.activation?.phase === 'ready',
  },
  {
    reason: 'not-painted',
    scope: 'grant',
    holds: (state, viewer) => viewer?.activation?.painted === true,
  },
  {
    reason: 'baseline-not-accepted',
    scope: 'grant',
    holds: (state, viewer) => viewer?.activation?.baseline?.status === 'accepted',
  },
  {
    reason: 'baseline-stale',
    scope: 'grant',
    holds: (state, viewer) => {
      const inputOwner = state.inputOwner;
      const baseline = viewer?.activation?.baseline;
      // Vacuously true (not this conjunct's failure to report) when the baseline isn't even
      // accepted yet -- that's `baseline-not-accepted`'s job.
      if (!baseline || baseline.status !== 'accepted' || !inputOwner) return true;
      return baseline.authorityGeneration === inputOwner.generation
        && baseline.historyGeneration === state.history.generation;
    },
  },
  {
    reason: 'provider-not-ready',
    scope: 'write',
    holds: (state, viewer) => state.provider.status === 'ready',
  },
]);

function inputAuthorityConjunctsHold(state, viewer, facts = {}) {
  return INPUT_AUTHORITY_CONJUNCTS.every(conjunct => conjunct.holds(state, viewer, facts));
}

function obligation(state, viewer, type, {
  authority,
  generation = 0,
  epoch = 0,
  desired = null,
  semanticVersion = '',
  fields = {},
}) {
  const semanticType = [type, desired, semanticVersion]
    .filter(value => value !== null && value !== '')
    .join(':');
  return deepFreeze({
    key: obligationKey({ state, viewer, authority, generation, epoch, semanticType }),
    type,
    semanticType,
    sessionId: state.sessionId,
    viewerKey: viewer.viewerKey,
    clientId: viewer.clientId,
    socketGeneration: viewer.socketGeneration,
    authority,
    generation,
    epoch,
    desired,
    semanticVersion,
    critical: type === 'apply-geometry' || type === 'set-input-authority',
    ...fields,
  });
}

function deriveAggregateObligations(state) {
  const obligations = [];
  const viewers = Object.values(state.viewers || {})
    .filter(viewer => viewer.connected)
    .sort((a, b) => a.viewerKey.localeCompare(b.viewerKey));

  for (const viewer of viewers) {
    if (!viewer.dimensions) {
      obligations.push(obligation(state, viewer, 'request-dimensions', {
        authority: 'viewer',
        generation: viewer.socketGeneration,
      }));
      if (viewer.visibility === 'visible') {
        obligations.push(obligation(state, viewer, 'set-cover', {
          authority: 'presentation',
          generation: 0,
          epoch: 0,
          desired: 'loading',
        }));
      }
      continue;
    }

    const activation = viewer.activation;
    const currentAuthority = activation.authorityGeneration === state.ownerGeneration;
    const currentBaseline = activation.baseline?.status === 'accepted'
      && activation.baseline.historyGeneration === state.history.generation;
    const ready = activation.phase === 'ready'
      && activation.painted
      && currentAuthority
      && currentBaseline;
    const cover = ready && viewer.visibility === 'visible'
      ? 'none'
      : viewer.visibility === 'visible' ? 'loading' : 'hidden';
    obligations.push(obligation(state, viewer, 'set-cover', {
      authority: 'presentation',
      generation: activation.authorityGeneration,
      epoch: activation.epoch,
      desired: cover,
    }));

    const staleBaseline = !!activation.baseline
      && activation.baseline.historyGeneration < state.history.generation;
    if (activation.phase === 'baseline-pending' || staleBaseline) {
      obligations.push(obligation(state, viewer, 'request-baseline', {
        authority: 'baseline',
        generation: activation.authorityGeneration,
        epoch: activation.epoch,
        desired: `history>=${state.history.generation}`,
        fields: { minimumHistoryGeneration: state.history.generation },
      }));
    }
    if (activation.phase === 'presented'
        && viewer.visibility === 'visible'
        && !activation.painted
        && currentAuthority
        && currentBaseline) {
      obligations.push(obligation(state, viewer, 'request-paint', {
        authority: 'paint',
        generation: activation.authorityGeneration,
        epoch: activation.epoch,
      }));
    }
  }

  const owner = state.geometryOwner;
  if (owner) {
    const viewer = state.viewers[owner.clientId];
    if (viewer?.connected && viewer.viewerKey === owner.viewerKey) {
      obligations.push(obligation(state, viewer, 'apply-geometry', {
        authority: 'geometry',
        generation: owner.generation,
        desired: `${owner.cols}x${owner.rows}`,
        fields: { rows: owner.rows, cols: owner.cols },
      }));
    }
  }

  for (const viewer of viewers) {
    const inputOwner = state.inputOwner;
    const activation = viewer.activation;
    const enabled = inputAuthorityConjunctsHold(state, viewer);
    const semanticVersion = [
      `visibility-${viewer.visibilityGeneration}`,
      `provider-${state.provider.processGeneration}-${state.provider.status}`,
      `history-${state.history.generation}`,
    ].join(':');
    obligations.push(obligation(state, viewer, 'set-input-authority', {
      authority: 'input',
      generation: inputOwner?.generation || state.ownerGeneration,
      epoch: activation.epoch,
      desired: 'held',
      semanticVersion,
    }));
    if (enabled) {
      obligations.push(obligation(state, viewer, 'set-input-authority', {
        authority: 'input',
        generation: inputOwner.generation,
        epoch: activation.epoch,
        desired: 'enabled',
        semanticVersion,
      }));
    }
  }

  return Object.freeze(obligations.sort((a, b) => a.key.localeCompare(b.key)));
}

// The ordered failing-conjunct explanation for
// `set-input-authority`, folding over the SAME `INPUT_AUTHORITY_CONJUNCTS` table
// `deriveAggregateObligations` uses -- no forked predicate logic.
function explainInputAuthority(state, key, facts = {}) {
  const viewer = Object.values(state.viewers || {}).find(row => row.connected && row.viewerKey === key) || null;
  return INPUT_AUTHORITY_CONJUNCTS
    .filter(conjunct => !conjunct.holds(state, viewer, facts))
    .map(conjunct => typeof conjunct.reason === 'function'
      ? conjunct.reason(state, viewer, facts)
      : conjunct.reason);
}

module.exports = {
  OBLIGATION_TYPES,
  deriveAggregateObligations,
  explainInputAuthority,
  inputAuthorityConjunctsHold,
  obligationKey,
};
