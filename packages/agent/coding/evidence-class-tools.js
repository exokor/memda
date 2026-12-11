'use strict';

const EVIDENCE_CLASS_TOOL_NAMES = Object.freeze({
  verification: Object.freeze(['run_shell', 'browser_screenshot', 'check_url', 'url_check']),
  coverage: Object.freeze(['run_shell', 'read_file', 'grep', 'glob']),
});

module.exports = { EVIDENCE_CLASS_TOOL_NAMES };
