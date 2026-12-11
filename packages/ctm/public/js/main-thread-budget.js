(function (root, factory) {
  const api = factory(root || globalThis);
  if (typeof module === 'object' && module.exports) module.exports = api;
  if (root) {
    root.CTMMainThreadBudget = api;
    root.ctmYield = api.ctmYield;
    root.ctmInputPending = api.ctmInputPending;
    root.createSliceBudget = api.createSliceBudget;
  }
})(typeof window !== 'undefined' ? window : globalThis, function (root) {
  'use strict';

  let channelState = null;

  function timeoutYield() {
    return new Promise(resolve => root.setTimeout(resolve, 0));
  }

  function channelYield() {
    if (typeof root.MessageChannel !== 'function') return null;
    let state = channelState;
    try {
      if (!state) {
        const channel = new root.MessageChannel();
        state = { channel, resolvers: [] };
        channelState = state;
        channel.port1.onmessage = () => {
          const resolve = state.resolvers.shift();
          if (resolve) resolve();
          if (state.resolvers.length === 0) {
            channel.port1.unref?.();
            channel.port2.unref?.();
            if (channelState !== state) {
              channel.port1.close?.();
              channel.port2.close?.();
            }
          }
        };
      }
    } catch {
      channelState = null;
      return null;
    }

    let resolveYield;
    const pending = new Promise(resolve => { resolveYield = resolve; });
    state.resolvers.push(resolveYield);
    try {
      state.channel.port1.ref?.();
      state.channel.port2.ref?.();
      state.channel.port2.postMessage(0);
      return pending;
    } catch {
      const resolverIndex = state.resolvers.lastIndexOf(resolveYield);
      if (resolverIndex >= 0) state.resolvers.splice(resolverIndex, 1);
      if (channelState === state) channelState = null;
      state.channel.port1.unref?.();
      state.channel.port2.unref?.();
      if (state.resolvers.length === 0) {
        state.channel.port1.close?.();
        state.channel.port2.close?.();
      }
      return null;
    }
  }

  function ctmYield() {
    if (root.scheduler && typeof root.scheduler.yield === 'function') {
      return root.scheduler.yield();
    }
    return channelYield() || timeoutYield();
  }

  function ctmInputPending(options) {
    try {
      const scheduling = root.navigator && root.navigator.scheduling;
      if (!scheduling || typeof scheduling.isInputPending !== 'function') return false;
      return !!scheduling.isInputPending({
        includeContinuous: options?.includeContinuous === true,
      });
    } catch {
      return false;
    }
  }

  function createSliceBudget(options) {
    const opts = options || {};
    const budgetMs = Number.isFinite(Number(opts.budgetMs))
      ? Math.max(0, Number(opts.budgetMs))
      : 8;
    const now = typeof opts.now === 'function'
      ? opts.now
      : () => (root.performance?.now ? root.performance.now() : Date.now());
    let startedAt = now();

    return {
      start() {
        startedAt = now();
        return startedAt;
      },
      exceeded() {
        return now() - startedAt >= budgetMs;
      },
      shouldYield() {
        return this.exceeded() || ctmInputPending();
      },
      async yield() {
        await ctmYield();
        startedAt = now();
      },
    };
  }

  return {
    ctmYield,
    ctmInputPending,
    createSliceBudget,
  };
});
