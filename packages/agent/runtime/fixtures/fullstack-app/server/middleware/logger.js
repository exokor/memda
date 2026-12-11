/**
 * Request logging middleware.
 * Logs method, URL, status code, and response time.
 */

function logger(req, res, config) {
  if (!config.logRequests) return;

  const start = Date.now();
  const originalEnd = res.end.bind(res);

  res.end = function (...args) {
    const duration = Date.now() - start;
    console.log(`${req.method} ${req.url} ${res.statusCode} ${duration}ms`);
    return originalEnd(...args);
  };
}

module.exports = logger;
