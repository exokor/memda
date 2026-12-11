'use strict';

// Thin re-export of the shared withTestHome()/skipIfNo*() helpers (tools/lib-test-home.js
// is shared by both the CTM and memda projects -- see
// packages/agent/tests/helpers/lib-test-home.js for the sibling copy).
module.exports = require('../../../../tools/lib-test-home.js');
