'use strict';

class BrowserAuthHandoff {
  constructor({ broker } = {}) {
    if (!broker?.beginAuthHandoff || !broker?.takeUserControl || !broker?.completeAuthHandoff) {
      throw new TypeError('browser session broker with auth handoff support is required');
    }
    this.broker = broker;
  }

  detect(input) { return this.broker.beginAuthHandoff(input); }
  takeControl(input) { return this.broker.takeUserControl(input); }
  handBack(input) { return this.broker.completeAuthHandoff(input); }
}

module.exports = { BrowserAuthHandoff };
