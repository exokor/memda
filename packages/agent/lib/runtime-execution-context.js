'use strict';
const { AsyncLocalStorage } = require('node:async_hooks');
const storage = new AsyncLocalStorage();
function run(context, fn) { return storage.run(context || {}, fn); }
function current() { return storage.getStore() || null; }
function withRuntimeExecutionSignal(provider) {
  const decorated = { ...provider };
  for (const name of ['chat', 'chatStream']) {
    if (typeof provider[name] !== 'function') continue;
    const original = provider[name].bind(provider);
    decorated[name] = (...args) => {
      const context = current();
      if (!context?.signal) return original(...args);
      const index = args.length - 1;
      const hasOptions = index >= 0 && args[index] && typeof args[index] === 'object' && !Array.isArray(args[index]);
      const options = hasOptions ? args[index] : {};
      const signal = options.signal && typeof AbortSignal?.any === 'function' ? AbortSignal.any([options.signal, context.signal]) : (options.signal || context.signal);
      const next = [...args];
      if (hasOptions) next[index] = { ...options, signal }; else next.push({ signal });
      return original(...next);
    };
  }
  return decorated;
}
module.exports = { run, current, withRuntimeExecutionSignal };
