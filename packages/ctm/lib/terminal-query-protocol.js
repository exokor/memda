'use strict';

// The browser bundle is UMD, so Node, the DB-owner worker, and the browser all
// execute the same classifier and stream parser implementation.
module.exports = require('../public/js/terminal-query-protocol');
