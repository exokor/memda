/**
 * Response helpers for consistent JSON responses.
 */

function json(res, statusCode, data) {
  res.writeHead(statusCode, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify(data));
}

function success(res, data) {
  json(res, 200, data);
}

function created(res, data) {
  json(res, 201, data);
}

function badRequest(res, message) {
  json(res, 400, { error: message || 'Bad request' });
}

function unauthorized(res, message) {
  json(res, 401, { error: message || 'Unauthorized' });
}

function notFound(res, message) {
  json(res, 404, { error: message || 'Not found' });
}

function conflict(res, message) {
  json(res, 409, { error: message || 'Conflict' });
}

module.exports = { json, success, created, badRequest, unauthorized, notFound, conflict };
