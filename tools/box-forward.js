#!/usr/bin/env node
'use strict';

// The box-forward supervisor lives in packages/ctm/bin/box-forward.js so the shipped
// `ctm-pool route add` (packages/ctm/bin/ctm-pool.js) can load it from inside the public
// payload. This path stays as a thin entry point: launchd agents installed before the move run
// `node <repo>/bin/box-forward.js run …`, and they keep working unchanged.
const boxForward = require('../packages/ctm/bin/box-forward.js');

module.exports = boxForward;

if (require.main === module) boxForward.main();
