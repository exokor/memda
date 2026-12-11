const path = require('path');
const os = require('os');
const crypto = require('crypto');

const tmpFile = path.join(os.tmpdir(), `fullstack-test-${crypto.randomUUID()}.json`);

module.exports = {
  port: 0, // random available port
  host: '127.0.0.1',
  dbPath: tmpFile,
  tokenHeader: 'x-auth-token',
  logRequests: false,
};
