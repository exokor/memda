'use strict';

const terminalHelpers = require('../rendering/helpers/terminal-helpers');

/** An xterm buffer stand-in: exactly the shape the page-side reader consumes. */
function fakeTerminalBuffer(rows) {
  return {
    length: rows.length,
    getLine: (index) => (rows[index] === undefined || rows[index] === null ? null : {
      isWrapped: rows[index].wrapped === true,
      translateToString: () => rows[index].text,
    }),
  };
}

/** Run `readTerminalRows` (a browser function) against a fake `window`, then drop the fake global. */
function readRowsFromFakeWindow(buffer, sessionId = 's1') {
  globalThis.window = { _ctmState: { activeTab: 's1', sessions: new Map([['s1', { term: { buffer: { active: buffer } } }]]) } };
  try {
    return terminalHelpers.readTerminalRows(sessionId);
  } finally {
    delete globalThis.window;
  }
}

module.exports = { fakeTerminalBuffer, readRowsFromFakeWindow };
