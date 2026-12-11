'use strict';

const http = require('http');
const { add } = require('./utils');

const server = http.createServer((req, res) => {
  if (req.url === '/health') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ status: 'ok' }));
    return;
  }

  if (req.url === '/add' && req.method === 'GET') {
    const url = new URL(req.url, `http://${req.headers.host}`);
    const a = Number(url.searchParams.get('a') || 0);
    const b = Number(url.searchParams.get('b') || 0);
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ result: add(a, b) }));
    return;
  }

  res.writeHead(404);
  res.end('Not Found');
});

if (require.main === module) {
  const port = process.env.PORT || 3000;
  server.listen(port, () => console.log(`Listening on ${port}`));
}

module.exports = { server };
