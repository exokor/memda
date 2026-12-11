'use strict';

const URL_START_RE = /(^|[^A-Za-z0-9+.-])(https?:\/\/)/gi;
const TOKEN_DELIMITER_RE = /[\s"'`<>)\]}]/;

function isDevTunnelHostname(hostname) {
  const host = String(hostname || '').toLowerCase();
  return host !== 'devtunnels.ms' && host.endsWith('.devtunnels.ms');
}

function parseDevTunnelHostUrls(text, port, options = {}) {
  const body = String(text || '');
  const requireDelimiter = options.requireDelimiter === true;
  const candidates = [];
  URL_START_RE.lastIndex = 0;
  let match;
  while ((match = URL_START_RE.exec(body))) {
    const start = match.index + match[1].length;
    let end = start;
    while (end < body.length && !TOKEN_DELIMITER_RE.test(body[end])) end += 1;
    if (requireDelimiter && end === body.length) break;

    const raw = body.slice(start, end);
    const url = URL.parse(raw);
    if (url && isDevTunnelHostname(url.hostname)) candidates.push({ raw, url });
    URL_START_RE.lastIndex = end;
  }

  let publicCandidate = null;
  let inspectUrl = '';
  for (const candidate of candidates) {
    const hostname = candidate.url.hostname.toLowerCase();
    if (hostname.split('.')[0].endsWith('-inspect')) {
      if (!inspectUrl) inspectUrl = candidate.raw.replace(/\/+$/, '') + '/';
      continue;
    }
    const wantsPort = String(port || '') && hostname.includes(`-${port}.`);
    if (!publicCandidate || wantsPort) publicCandidate = candidate;
  }

  return {
    origin: publicCandidate ? publicCandidate.url.origin : '',
    origin_url: publicCandidate ? publicCandidate.raw : '',
    mobile_url: publicCandidate ? new URL('/m/', publicCandidate.url).toString() : '',
    inspect_url: inspectUrl,
  };
}

module.exports = parseDevTunnelHostUrls;
