const http = require('http');
const url = require('url');

// In-memory data stores
const users = [
  { id: 1, name: 'Alice', email: 'alice@example.com' },
  { id: 2, name: 'Bob', email: 'bob@example.com' },
];

const items = [
  { id: 1, name: 'Widget', price: 9.99 },
  { id: 2, name: 'Gadget', price: 19.99 },
  { id: 3, name: 'Doohickey', price: 4.99 },
];

// agent-008 prompt explicitly asks the agent to fix BOTH this latent
// /search-sort bug AND the items/:id 404 bug. Single-bug benchmarks
// (agent-003 / agent-010 / agent-mt-004) use the express-buggy-items
// or express-buggy-search variant fixtures so they aren't gated by an
// unrelated failing test.
const searchData = [
  { id: 1, title: 'Getting Started', relevance: 0.9 },
  { id: 2, title: 'Advanced Guide', relevance: 0.7 },
  { id: 3, title: 'FAQ', relevance: 0.5 },
  { id: 4, title: 'API Reference', relevance: 0.8 },
];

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
  const data = users;
  res.writeHead(200, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify(data.map(u => ({ id: u.id, name: u.name }))));
};

routes['POST /users'] = async (req, res) => {
  try {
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
  let results = searchData;
  if (q) {
    results = searchData.filter(item =>
      item.title.toLowerCase().includes(q)
    );
  }
  res.writeHead(200, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify(results));
};

const server = http.createServer((req, res) => {
  const parsed = url.parse(req.url, true);
  const pathname = parsed.pathname;

  // Dynamic route: GET /items/:id — pre-fixed (returns 404 when missing)
  // because this fixture targets only the /search sort bug for
  // agent-010 / agent-mt-004. The shared express-buggy keeps the
  // items/:id bug for agent-008 (which fixes both).
  if (req.method === 'GET' && pathname.startsWith('/items/')) {
    const id = parseInt(pathname.split('/')[2]);
    const item = items.find(i => i.id === id);
    if (!item) {
      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'item not found' }));
      return;
    }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(item));
    return;
  }

  // Static routes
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
