(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  root.TerminalProjectionWriter = api;
}(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  const api = {
    write,
    onCallbackError: function () {},
  };

  function write(term, data, callback, opts) {
    if (!term || typeof term.write !== 'function') throw new TypeError('terminal write target is required');
    const sessionId = opts && opts.sessionId;
    const guardedCallback = function () {
      try {
        if (typeof callback === 'function') callback.apply(null, arguments);
      } catch (error) {
        api.onCallbackError(error, { bytes: data.length, phase: 'callback', sessionId });
      }
    };
    try {
      term.write(data, guardedCallback);
    } catch (error) {
      api.onCallbackError(error, { bytes: data.length, phase: 'write', sessionId });
    }
  }

  return api;
}));
