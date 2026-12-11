'use strict';

const fs = require('node:fs');
const path = require('node:path');

// Literalized (planner source-read edges): each read is a static
// `path.join(__dirname, '..', '..', 'lib', 'session-create', '<name>.js')` so
// tools/test-impact-graph.js's readFileSync resolver sees a real edge from
// every caller of this helper to each of these six files. The `root`
// parameter every caller passes is always this same CTM project root
// (`path.join(__dirname, '..')` from tests/*.test.js, or an equivalent), so
// ignoring it here changes no caller's observed output.
function readSessionCreateSource() {
  return [
    fs.readFileSync(path.join(__dirname, '..', '..', 'lib', 'session-create', 'attachment.js'), 'utf8'),
    fs.readFileSync(path.join(__dirname, '..', '..', 'lib', 'session-create', 'identity.js'), 'utf8'),
    fs.readFileSync(path.join(__dirname, '..', '..', 'lib', 'session-create', 'provider-process.js'), 'utf8'),
    fs.readFileSync(path.join(__dirname, '..', '..', 'lib', 'session-create', 'response.js'), 'utf8'),
    fs.readFileSync(path.join(__dirname, '..', '..', 'lib', 'session-create', 'service.js'), 'utf8'),
    fs.readFileSync(path.join(__dirname, '..', '..', 'lib', 'session-create', 'transcript.js'), 'utf8'),
  ].join('\n');
}

// (file-size cap, first real split): server.js is the split entry loader, so the server
// half is the pre-split program the loader stands for (tests/helpers/source-slice.js
// readLogicalSource), never the 82-line loader's own text.
function readServerWithSessionCreate() {
  return `${require('./source-slice').readLogicalSource('packages/ctm/server.js')}\n${readSessionCreateSource()}`;
}

module.exports = { readSessionCreateSource, readServerWithSessionCreate };
