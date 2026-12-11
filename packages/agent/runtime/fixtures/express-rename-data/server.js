'use strict';

const http = require('http');
const url = require('url');
const { getData } = require('./data');

function parseBody(req) {
  return new Promise((resolve, reject) => {
    let body = '';
    req.on('data', chunk => (body += chunk));
    req.on('end', () => {
      try { resolve(body ? JSON.parse(body) : {}); }
      catch { reject(new Error('Invalid JSON')); }
    });
  });
}

const routes = {};

routes['GET /'] = (req, res) => {
  res.writeHead(200, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify({ message: 'hello' }));
};

routes['GET /users'] = (req, res) => {
  const users = getData('users');
  res.writeHead(200, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify(users.map(user => ({ id: user.id, name: user.name }))));
};

routes['POST /users'] = async (req, res) => {
  try {
    const users = getData('users');
    const body = await parseBody(req);
    const newUser = { id: users.length + 1, ...body };
    users.push(newUser);
    res.writeHead(201, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(newUser));
  } catch {
    res.writeHead(400, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: 'Invalid request body' }));
  }
};

routes['GET /search'] = (req, res) => {
  const parsed = url.parse(req.url, true);
  const q = (parsed.query.q || '').toLowerCase();
  let results = getData('search');
  if (q) {
    results = results.filter(item =>
      item.title.toLowerCase().includes(q)
    );
  }
  results.sort((a, b) => b.relevance - a.relevance);
  res.writeHead(200, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify(results));
};

const server = http.createServer((req, res) => {
  const parsed = url.parse(req.url, true);
  const pathname = parsed.pathname;

  if (req.method === 'GET' && pathname.startsWith('/items/')) {
    const id = parseInt(pathname.split('/')[2]);
    const item = getData('items').find(candidate => candidate.id === id);
    if (!item) {
      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'item not found' }));
      return;
    }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(item));
    return;
  }

  const key = `${req.method} ${pathname}`;
  const handler = routes[key];
  if (handler) {
    Promise.resolve(handler(req, res)).catch(err => {
      res.writeHead(500, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: err.message }));
    });
  } else {
    res.writeHead(404, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: 'not found' }));
  }
});

const PORT = process.env.PORT || 3000;

if (require.main === module) {
  server.listen(PORT, () => {
    console.log(`Server running on port ${PORT}`);
  });
}

module.exports = server;
