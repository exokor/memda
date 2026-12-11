'use strict';

// Thin developer-path forwarder. The runtime owner of this
// constant is ../pg-default-url.js; this path stays for the developer CLI/scripts that
// still name it and exports exactly the same shape.
module.exports = require('../pg-default-url');
