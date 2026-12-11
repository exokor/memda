'use strict';

/**
 * Add two numbers.
 * @param {number} a
 * @param {number} b
 * @returns {number}
 */
function add(a, b) {
  return a + b;
}

/**
 * Clamp a number to a range.
 * @param {number} val
 * @param {number} min
 * @param {number} max
 * @returns {number}
 */
function clamp(val, min, max) {
  return Math.max(min, Math.min(max, val));
}

/**
 * Generate a simple hash from a string.
 * @param {string} str
 * @returns {string}
 */
function simpleHash(str) {
  const crypto = require('crypto');
  return crypto.createHash('sha256').update(str).digest('hex').slice(0, 8);
}

module.exports = { add, clamp, simpleHash };
