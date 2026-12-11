(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.TerminalPresentationRuntime = api;
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  function createPresentationRuntime(options) {
    const opts = options || {};
    const deadlineMs = Math.max(1, Number(opts.deadlineMs) || 500);
    const burstIdleMs = Math.max(1, Number(opts.burstIdleMs) || 250);
    let generation = 0;
    let stages = emptyStages();
    let obligation = null;
    let lastInputAt = Number.NEGATIVE_INFINITY;
    let inputHighWater = 0;

    function emptyStages() {
      return { received: 0, parsed: 0, rendered: 0, presented: 0 };
    }

    function startGeneration(nextGeneration) {
      generation = Math.max(0, Number(nextGeneration) || 0);
      stages = emptyStages();
      obligation = null;
      lastInputAt = Number.NEGATIVE_INFINITY;
      inputHighWater = 0;
    }

    function currentGeneration(value) {
      const next = Math.max(0, Number(value) || 0);
      if (next !== generation) startGeneration(next);
      return next;
    }

    function observeInputHighWater(row) {
      const input = row || {};
      const nextGeneration = currentGeneration(input.generation);
      const seq = Math.max(0, Number(input.seq) || 0);
      const at = Number.isFinite(Number(input.at)) ? Number(input.at) : Date.now();
      if (!seq) return false;
      if (seq <= inputHighWater) return false;
      const sameBurst = obligation
        && obligation.generation === nextGeneration
        && at - lastInputAt <= burstIdleMs;
      if (sameBurst) {
        obligation.latestInputSeq = Math.max(obligation.latestInputSeq, seq);
      } else {
        obligation = {
          firstInputSeq: seq,
          latestInputSeq: seq,
          openedAt: at,
          deadlineAt: at + deadlineMs,
          generation: nextGeneration,
        };
      }
      inputHighWater = seq;
      lastInputAt = at;
      return true;
    }

    function noteStage(name, row) {
      const input = row || {};
      if (Math.max(0, Number(input.generation) || 0) !== generation) return false;
      const seq = Math.max(0, Number(input.throughInputSeq) || 0);
      stages[name] = Math.max(stages[name], seq);
      return true;
    }

    function advanceStage(name, through) {
      stages[name] = Math.max(stages[name], stages[through]);
      return true;
    }

    function decision(nowValue) {
      if (!obligation) return { action: 'none', reason: 'no-obligation' };
      const target = obligation.latestInputSeq;
      if (stages.presented >= target) {
        obligation = null;
        return { action: 'fulfilled', reason: 'presented' };
      }
      const now = Number.isFinite(Number(nowValue)) ? Number(nowValue) : Date.now();
      if (now <= obligation.deadlineAt) {
        const reason = stages.received < target ? 'output-pending'
          : stages.parsed < target ? 'parse-pending'
            : stages.rendered < target ? 'render-pending'
              : 'presentation-pending';
        return { action: 'wait', reason };
      }
      const reason = stages.received < target ? 'output_transport_stall'
        : stages.parsed < target ? 'terminal_apply_gap'
          : stages.rendered < target ? 'xterm_render_stall'
            : 'renderer_loss';
      return { action: 'recover', reason };
    }

    return {
      startGeneration,
      observeInputHighWater,
      noteReceived: row => noteStage('received', row),
      noteParsed: row => noteStage('parsed', row),
      noteRendered: row => noteStage('rendered', row),
      notePresented: row => noteStage('presented', row),
      noteParsedThroughReceived: () => advanceStage('parsed', 'received'),
      noteRenderedThroughParsed: () => advanceStage('rendered', 'parsed'),
      notePresentedThroughRendered: () => advanceStage('presented', 'rendered'),
      getGeneration: () => generation,
      hasObligation: () => obligation !== null,
      decision,
      acknowledgeRecovery: () => { obligation = null; },
      snapshot: () => ({
        generation,
        stages: { ...stages },
        obligation: obligation ? { ...obligation } : null,
      }),
    };
  }

  return { createPresentationRuntime };
});
