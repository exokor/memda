'use strict';

function createIndependentProducerPump(options) {
  const state = {
    started: false,
    frameBytes: 0,
    frameTotal: options.frameTotal,
    frameScheduled: false,
    frameInFlight: false,
    frameDone: false,
    rolloutBytes: 0,
    rolloutTotal: options.rolloutTotal,
    rolloutScheduled: false,
    rolloutInFlight: false,
    rolloutDone: false,
  };
  const schedule = options.schedule || ((fn, delayMs) => setTimeout(fn, delayMs));
  const snapshot = () => ({
    ...state,
    frameActive: state.started && state.frameBytes > 0 && state.frameBytes < state.frameTotal
      && (state.frameScheduled || state.frameInFlight),
    rolloutActive: state.started && state.rolloutBytes > 0 && state.rolloutBytes < state.rolloutTotal
      && (state.rolloutScheduled || state.rolloutInFlight),
  });
  const notify = () => options.onProgress?.(snapshot());

  function queue(kind, delayMs) {
    const scheduledKey = `${kind}Scheduled`;
    const inFlightKey = `${kind}InFlight`;
    const bytesKey = `${kind}Bytes`;
    const totalKey = `${kind}Total`;
    const doneKey = `${kind}Done`;
    const chunkBytes = options[`${kind}ChunkBytes`];
    const writer = options[kind === 'frame' ? 'writeFrame' : 'writeRollout'];
    state[scheduledKey] = true;
    notify();
    schedule(() => {
      state[scheduledKey] = false;
      state[inFlightKey] = true;
      const start = state[bytesKey];
      const end = Math.min(state[totalKey], start + chunkBytes);
      notify();
      writer(start, end, () => {
        state[bytesKey] = end;
        state[inFlightKey] = false;
        if (end >= state[totalKey]) {
          state[doneKey] = true;
          notify();
          options[kind === 'frame' ? 'onFrameDone' : 'onRolloutDone']?.(snapshot());
          return;
        }
        const nextDelay = start === 0
          ? Number(options[`${kind}FirstGapMs`] || options[`${kind}DelayMs`] || 0)
          : Number(options[`${kind}DelayMs`] || 0);
        queue(kind, nextDelay);
      });
    }, delayMs);
  }

  return {
    start() {
      if (state.started) return snapshot();
      state.started = true;
      queue('frame', 0);
      queue('rollout', 0);
      return snapshot();
    },
    observeInput() {
      return snapshot();
    },
    snapshot,
  };
}

module.exports = { createIndependentProducerPump };
