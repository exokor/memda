'use strict';

/**
 * Simple request logger middleware.
 * Attaches timing info and logs method + url.
 * @param {http.IncomingMessage} req
 * @param {http.ServerResponse} res
 */
function requestLogger(req, res) {
  req._startTime = Date.now();
  const originalEnd = res.end.bind(res);
  res.end = function (...args) {
    const duration = Date.now() - req._startTime;
    if (process.env.API_LOG !== '0') {
      // Only log when not in test/quiet mode
      if (!process.env.API_QUIET) {
        process.stdout.write(`${req.method} ${req.url} ${res.statusCode} ${duration}ms\n`);
      }
    }
    return originalEnd(...args);
  };
}

/**
 * Parse JSON body from a request.
 * @param {http.IncomingMessage} req
 * @returns {Promise<object>}
 */
function parseBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    req.on('data', (chunk) => chunks.push(chunk));
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      if (!raw) return resolve({});
      try {
        resolve(JSON.parse(raw));
      } catch (e) {
        reject(new Error('Invalid JSON body'));
      }
    });
    req.on('error', reject);
  });
}

module.exports = { requestLogger, parseBody };
