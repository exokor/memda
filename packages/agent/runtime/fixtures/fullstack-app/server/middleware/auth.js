/**
 * Token verification middleware.
 * Checks the x-auth-token header and attaches userId to req.
 * Returns true if authenticated, false otherwise.
 */

function authMiddleware(req, db, config) {
  const token = req.headers[config.tokenHeader];
  if (!token) return false;

  const userId = db.getUserIdByToken(token);
  if (!userId) return false;

  req.userId = userId;
  req.token = token;
  return true;
}

module.exports = authMiddleware;
