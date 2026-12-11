const authMiddleware = require('../middleware/auth');

function registerRoutes(router, db, config) {
  // GET /api/users
  router.get('/api/users', (req, res) => {
    if (!authMiddleware(req, db, config)) {
      res.writeHead(401, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ error: 'Unauthorized' }));
    }

    const users = db.getAll('users').map(({ passwordHash, ...u }) => u);
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(users));
  });

  // GET /api/users/:id
  router.get('/api/users/:id', (req, res) => {
    if (!authMiddleware(req, db, config)) {
      res.writeHead(401, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ error: 'Unauthorized' }));
    }

    const user = db.getById('users', req.params.id);
    if (!user) {
      res.writeHead(404, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ error: 'User not found' }));
    }

    const { passwordHash, ...safeUser } = user;
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(safeUser));
  });

  // PUT /api/users/:id
  router.put('/api/users/:id', (req, res) => {
    if (!authMiddleware(req, db, config)) {
      res.writeHead(401, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ error: 'Unauthorized' }));
    }

    const { email, username } = req.body || {};
    const updates = {};
    if (email !== undefined) updates.email = email;
    if (username !== undefined) updates.username = username;

    const updated = db.update('users', req.params.id, updates);
    if (!updated) {
      res.writeHead(404, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ error: 'User not found' }));
    }

    const { passwordHash, ...safeUser } = updated;
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(safeUser));
  });

  // DELETE /api/users/:id
  router.delete('/api/users/:id', (req, res) => {
    if (!authMiddleware(req, db, config)) {
      res.writeHead(401, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ error: 'Unauthorized' }));
    }

    const deleted = db.delete('users', req.params.id);
    if (!deleted) {
      res.writeHead(404, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ error: 'User not found' }));
    }

    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ message: 'User deleted' }));
  });
}

module.exports = registerRoutes;
