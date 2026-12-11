'use strict';
const { execFileSync } = require('child_process');
const path = require('path');

try {
  execFileSync(process.execPath, ['--test', path.join(__dirname, 'server', 'test.js')], {
    stdio: 'inherit',
    timeout: 30000,
  });
} catch (err) {
  process.exit(1);
}
