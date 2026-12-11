const path = require('path');

module.exports = {
  port: 3000,
  host: '127.0.0.1',
  dbPath: path.join(__dirname, '..', 'db.json'),
  tokenHeader: 'x-auth-token',
  logRequests: true,
};
