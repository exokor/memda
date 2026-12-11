'use strict';

// A4: the link runtime moved to packages/shared/module-link.js so both packages can split stateful
// files in link mode; this re-export keeps already-split entries (require('./lib/module-link')) working.
module.exports = require('@memda/shared/module-link');
