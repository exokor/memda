/**
 * Health check endpoint.
 */

function registerRoutes(router, db) {
  // GET /api/health
  router.get('/api/health', (req, res) => {
    const users = db.getAll('users');
    const items = db.getAll('items');

    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({
      status: 'ok',
      uptime: process.uptime(),
      counts: {
        users: users.length,
        items: items.length,
      },
    }));
  });
}

module.exports = registerRoutes;
