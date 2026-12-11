const http = require('http');
const fs = require('fs');
const path = require('path');
const Router = require('./router');
const JsonDB = require('./db');
const logger = require('./middleware/logger');
const registerAuthRoutes = require('./routes/auth');
const registerUserRoutes = require('./routes/users');
const registerItemRoutes = require('./routes/items');
const registerHealthRoutes = require('./routes/health');

const MIME_TYPES = {
  '.html': 'text/html',
  '.css': 'text/css',
  '.js': 'application/javascript',
  '.json': 'application/json',
  '.png': 'image/png',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
};

function createServer(config) {
  const db = new JsonDB(config.dbPath);
  const router = new Router();

  // Register API routes
  registerAuthRoutes(router, db, config);
  registerUserRoutes(router, db, config);
  registerItemRoutes(router, db, config);
  registerHealthRoutes(router, db);

  const publicDir = path.join(__dirname, '..', 'public');

  const server = http.createServer((req, res) => {
    logger(req, res, config);

    // Parse JSON body for POST/PUT requests
    if (req.method === 'POST' || req.method === 'PUT') {
      let body = '';
      req.on('data', chunk => { body += chunk; });
      req.on('end', () => {
        try {
          req.body = body ? JSON.parse(body) : {};
        } catch {
          req.body = {};
        }
        handleRequest(req, res);
      });
    } else {
      handleRequest(req, res);
    }
  });

  function handleRequest(req, res) {
    const urlPath = req.url.split('?')[0];

    // Try API routes first
    if (urlPath.startsWith('/api/')) {
      const match = router.match(req.method, urlPath);
      if (match) {
        req.params = match.params;
        return match.handler(req, res);
      }
      res.writeHead(404, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ error: 'Not found' }));
    }

    // Serve static files
    let filePath = path.join(publicDir, urlPath === '/' ? 'index.html' : urlPath);
    filePath = path.normalize(filePath);

    // Security: prevent directory traversal
    if (!filePath.startsWith(publicDir)) {
      res.writeHead(403);
      return res.end('Forbidden');
    }

    const ext = path.extname(filePath);
    const contentType = MIME_TYPES[ext] || 'text/plain';

    fs.readFile(filePath, (err, data) => {
      if (err) {
        res.writeHead(404, { 'Content-Type': 'text/plain' });
        return res.end('Not found');
      }
      res.writeHead(200, { 'Content-Type': contentType });
      res.end(data);
    });
  }

  return { server, db };
}

module.exports = createServer;
