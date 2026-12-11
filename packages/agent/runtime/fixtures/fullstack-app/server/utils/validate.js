/**
 * Simple validation helpers.
 */

function isNonEmptyString(value) {
  return typeof value === 'string' && value.trim().length > 0;
}

function isValidEmail(value) {
  if (!value) return true; // optional
  return typeof value === 'string' && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value);
}

function isPositiveNumber(value) {
  return typeof value === 'number' && value >= 0 && isFinite(value);
}

function sanitizeString(value) {
  if (typeof value !== 'string') return '';
  return value.replace(/[<>&"']/g, (ch) => {
    const map = { '<': '&lt;', '>': '&gt;', '&': '&amp;', '"': '&quot;', "'": '&#39;' };
    return map[ch];
  });
}

module.exports = { isNonEmptyString, isValidEmail, isPositiveNumber, sanitizeString };
