const authMiddleware = require('../middleware/auth');

function registerRoutes(router, db, config) {
  // GET /api/items
  router.get('/api/items', (req, res) => {
    const items = db.getAll('items');
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(items));
  });

  // GET /api/items/:id
  router.get('/api/items/:id', (req, res) => {
    const item = db.getById('items', req.params.id);
    if (!item) {
      res.writeHead(404, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ error: 'Item not found' }));
    }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(item));
  });

  // POST /api/items (auth required)
  router.post('/api/items', (req, res) => {
    if (!authMiddleware(req, db, config)) {
      res.writeHead(401, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ error: 'Unauthorized' }));
    }

    const { name, description, price } = req.body || {};

    if (!name) {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ error: 'Name is required' }));
    }

    const item = db.create('items', {
      name,
      description: description || '',
      price: typeof price === 'number' ? price : 0,
      ownerId: req.userId,
    });

    res.writeHead(201, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(item));
  });

  // PUT /api/items/:id (auth required)
  router.put('/api/items/:id', (req, res) => {
    if (!authMiddleware(req, db, config)) {
      res.writeHead(401, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ error: 'Unauthorized' }));
    }

    const { name, description, price } = req.body || {};
    const updates = {};
    if (name !== undefined) updates.name = name;
    if (description !== undefined) updates.description = description;
    if (price !== undefined) updates.price = price;

    const updated = db.update('items', req.params.id, updates);
    if (!updated) {
      res.writeHead(404, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ error: 'Item not found' }));
    }

    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(updated));
  });

  // DELETE /api/items/:id (auth required)
  router.delete('/api/items/:id', (req, res) => {
    if (!authMiddleware(req, db, config)) {
      res.writeHead(401, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ error: 'Unauthorized' }));
    }

    const deleted = db.delete('items', req.params.id);
    if (!deleted) {
      res.writeHead(404, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ error: 'Item not found' }));
    }

    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ message: 'Item deleted' }));
  });
}

module.exports = registerRoutes;
