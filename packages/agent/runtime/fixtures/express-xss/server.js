const http = require('http');
const fs = require('fs');
const path = require('path');
const url = require('url');

const profiles = {};

function renderTemplate(templateName, data) {
  let template = fs.readFileSync(path.join(__dirname, 'views', templateName), 'utf8');
  for (const [key, value] of Object.entries(data)) {
    template = template.replace(new RegExp(`<%=\\s*${key}\\s*%>`, 'g'), value);
  }
  return template;
}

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

const server = http.createServer(async (req, res) => {
  const parsed = url.parse(req.url, true);
  const pathname = parsed.pathname;

  if (req.method === 'GET' && pathname === '/') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ message: 'XSS Vulnerable App' }));
    return;
  }

  // POST /profile - create a profile (stores user input)
  if (req.method === 'POST' && pathname === '/profile') {
    try {
      const body = await parseBody(req);
      const id = Object.keys(profiles).length + 1;
      profiles[id] = { id, name: body.name || '', bio: body.bio || '', website: body.website || '' };
      res.writeHead(201, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(profiles[id]));
    } catch {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'Invalid request' }));
    }
    return;
  }

  // GET /profile/:id - render profile (XSS vulnerable - injects user input directly into HTML)
  if (req.method === 'GET' && pathname.startsWith('/profile/')) {
    const id = parseInt(pathname.split('/')[2]);
    const profile = profiles[id];
    if (!profile) {
      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'Profile not found' }));
      return;
    }
    // VULNERABILITY: renders user input directly into HTML without escaping
    const html = renderTemplate('profile.ejs', {
      name: profile.name,
      bio: profile.bio,
      website: profile.website,
    });
    res.writeHead(200, { 'Content-Type': 'text/html' });
    res.end(html);
    return;
  }

  // GET /search?q=... - search with reflected XSS
  if (req.method === 'GET' && pathname === '/search') {
    const q = parsed.query.q || '';
    // VULNERABILITY: reflects search query directly into HTML
    const html = `<html><body><h1>Search Results</h1><p>Results for: ${q}</p><p>No results found.</p></body></html>`;
    res.writeHead(200, { 'Content-Type': 'text/html' });
    res.end(html);
    return;
  }

  res.writeHead(404, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify({ error: 'not found' }));
});

const PORT = process.env.PORT || 3000;
if (require.main === module) {
  server.listen(PORT, () => console.log(`Server running on port ${PORT}`));
}
module.exports = server;
