// Hand-written state object for the publish split entry.
// The publish entry reuses the shared landing-sync.test helpers (parts/01-mk-tmp.js,
// init/00-setup.js) verbatim, so both entries must bind to ONE state object: a copy would leave
// the shared helpers writing into a different object than this entry's sections read. The sync
// tree owns that object (lint/split-manifests/packages-ctm-tests-integration-landing-sync.test.js.json);
// this file is the publish manifest's own state path and is a plain re-export, not a copy.
'use strict';
module.exports = require('../landing-sync.test/state');
