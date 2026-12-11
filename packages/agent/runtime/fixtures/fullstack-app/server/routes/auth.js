const crypto = require('crypto');

function hashPassword(password) {
  return crypto.createHash('sha256').update(password).digest('hex');
}

function registerRoutes(router, db, config) {
  // POST /api/auth/register
  router.post('/api/auth/register', (req, res) => {
    const { username, password, email } = req.body || {};

    if (!username || !password) {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ error: 'Username and password are required' }));
    }

    if (db.findUser(username)) {
      res.writeHead(409, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ error: 'Username already exists' }));
    }

    const user = db.create('users', {
      username,
      passwordHash: hashPassword(password),
      email: email || null,
      role: 'user',
    });

    // Don't expose passwordHash
    const { passwordHash, ...safeUser } = user;

    res.writeHead(201, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(safeUser));
  });

  // POST /api/auth/login
  router.post('/api/auth/login', (req, res) => {
    const { username, password } = req.body || {};

    if (!username || !password) {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ error: 'Username and password are required' }));
    }

    const user = db.findUser(username);
    if (!user || user.passwordHash !== hashPassword(password)) {
      res.writeHead(401, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ error: 'Invalid credentials' }));
    }

    const token = crypto.randomUUID();
    db.setToken(token, user.id);

    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ token, userId: user.id }));
  });

  // POST /api/auth/logout
  router.post('/api/auth/logout', (req, res) => {
    const token = req.headers[config.tokenHeader];
    if (token) {
      db.removeToken(token);
    }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ message: 'Logged out' }));
  });
}

module.exports = registerRoutes;
