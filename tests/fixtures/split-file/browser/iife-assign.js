// `window.X = (function () { … })()` — the shape of public/js/memda-session.js.
// `count` is a top-level `var` inside the IIFE, so the split moves it to the core object's `S` and the two
// parts that touch it (bump/read and reset/describe) share one value.
window.MemdaSession = (function () {
  'use strict';
  var count = 0;
  var label = 'session';
  // A declaration whose initializer is wrapped onto the following lines. The split splices the declarator
  // HEAD only, so the emitted file keeps the `=`, the newline and the two-space indent verbatim.
  var WRAPPED =
    1 +
    2;

  function bump() {
    count += 1;
    return count;
  }

  function read() {
    return count + WRAPPED;
  }

  function reset() {
    count = 0;
    return count;
  }

  function describe() {
    return label + ':' + read();
  }

  function run() {
    bump();
    bump();
    return describe();
  }

  // Evaluated statements: cross-part calls through `P.<alias>.fn` and the shared `S.count`.
  window.log('run', run());
  window.log('shared', { read: read(), describe: describe() });
  reset();
  window.log('reset', { read: read(), describe: describe(), label: label });

  return {
    bump: bump,
    read: read,
    reset: reset,
    describe: describe,
    run: run,
    LABEL: label,
  };
})();
