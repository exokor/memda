'use strict';
const S = require('../state');



function chromiumChildEnvironment(parentEnvironment = process.env) {
  const environment = { ...parentEnvironment };
  // NODE_OPTIONS belongs to CTM's Node process. Puppeteer forwards the launch
  // environment to Chromium; inheriting a Node preload there prevents Chrome
  // for Testing from starting on macOS. CTM stays guarded, while browser
  // traffic remains constrained by the adapter's request fence.
  delete environment.NODE_OPTIONS;
  return environment;
}
exports.chromiumChildEnvironment = chromiumChildEnvironment;
