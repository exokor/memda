'use strict';

const http = require('http');
const { requestLogger } = require('./middleware');
const { handleUsers, handleUserById, handleItems, handleItemById, json } = require('./routes');

function createServer() {
  const server = http.createServer(async (req, res) => {
    requestLogger(req, res);

    const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
    const path = url.pathname;

    try {
      // Route: /users
      if (path === '/users') {
        return await handleUsers(req, res);
      }

      // Route: /users/:id
      const userMatch = path.match(/^\/users\/(\d+)$/);
      if (userMatch) {
        return await handleUserById(req, res, parseInt(userMatch[1], 10));
      }

      // Route: /items
      if (path === '/items') {
        return await handleItems(req, res);
      }

      // Route: /items/:id
      const itemMatch = path.match(/^\/items\/(\d+)$/);
      if (itemMatch) {
        return await handleItemById(req, res, parseInt(itemMatch[1], 10));
      }

      // 404
      json(res, 404, { error: 'Not found' });
    } catch (err) {
      json(res, 500, { error: err.message });
    }
  });

  return server;
}

// Start if run directly
if (require.main === module) {
  const port = process.env.PORT || 3999;
  const server = createServer();
  server.listen(port, () => {
    console.log(`API server listening on port ${port}`);
  });
}

module.exports = { createServer };
