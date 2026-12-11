'use strict';

/**
 * @param {string} str - The string to capitalize
 * @returns {string} The capitalized string
 */
function capitalize(str) {
  // BUG: doesn't check if str is actually a string
  return str.charAt(0).toUpperCase() + str.slice(1);
}

/**
 * @param {number[]} numbers - Array of numbers
 * @returns {number} The sum of all numbers
 */
function sum(numbers) {
  // BUG: returns string concatenation if array has non-numbers
  return numbers.reduce((a, b) => a + b, 0);
}

/**
 * @param {object} config
 * @param {string} config.host - Server hostname
 * @param {number} config.port - Server port
 * @returns {{ url: string, isSecure: boolean }}
 */
function buildUrl(config) {
  // BUG: port is used as string in comparison, isSecure check is wrong
  const isSecure = config.port == '443';
  return { url: `http://${config.host}:${config.port}`, isSecure };
}

module.exports = { capitalize, sum, buildUrl };
