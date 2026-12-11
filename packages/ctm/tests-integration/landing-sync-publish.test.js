// Hand-written split entry loader for packages/ctm/tests-integration/landing-sync-publish.test.js.
// The publish half of the former landing-sync.test.js: the auto-publish, fast-forward-only
// publish, pushMain publication-fencing and publish-hop suites.
// The entry itself keeps no statements. Its own section tree is landing-sync-publish.test/ (state,
// init/03); the scratch-world helpers and runner setup it shares with landing-sync.test.js are
// required from that tree, which owns them (one manifest per entry).
// Load order: this entry's state, the shared function part, the shared runner setup, then this
// entry's own init section.
'use strict';
const S = require('./landing-sync-publish.test/state');
S.__module = module; S.__require = require; S.__dirname = __dirname; S.__filename = __filename;
require('./landing-sync.test/parts/01-mk-tmp');
require('./landing-sync.test/init/00-setup');
require('./landing-sync-publish.test/init/03');
