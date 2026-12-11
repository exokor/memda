'use strict';

// The program surface's typed error, as a zero-require leaf. It lived in lib/program/staffing.js; modules
// that need nothing from staffing but this class (lib/program/grants.js) take it from here so they do not
// drag staffing's launch-model graph into every importer (test-reach-lint hubFilesOver25Pct; publication
// hold). staffing.js re-exports it, so
// `instanceof ProgramError` holds across both spellings.
class ProgramError extends Error {
  constructor(code, message, extra = {}) {
    super(message);
    this.name = 'ProgramError';
    this.code = code;
    Object.assign(this, extra);
  }
}

module.exports = { ProgramError };
