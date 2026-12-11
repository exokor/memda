'use strict';
// file-level 'use strict' + one void IIFE — the shape of public/m/app.js.
// The directive lives on the FILE, not in the IIFE body, so every emitted part must re-emit it.
void (function () {
  var pending = 0;
  var TAG = 'void-app';

  function add(n) {
    pending += n;
    return pending;
  }

  function report() {
    return { pending: pending, label: TAG };
  }

  function reset() {
    pending = 0;
    return pending;
  }

  function run() {
    add(2);
    add(3);
    return report();
  }

  window.log('run', run());
  window.log('after-reset', (reset(), report()));

  window.CtmMobile = {
    add: add,
    report: report,
    reset: reset,
    run: run,
  };
})();
