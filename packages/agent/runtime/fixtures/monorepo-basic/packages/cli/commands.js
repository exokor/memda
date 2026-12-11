'use strict';

const { validateEmail, validateUrl, slugify, formatDate } = require('../shared');
const { formatTable, formatJson } = require('./output');

// Sample data for the CLI
const sampleItems = [
  { id: 1, title: 'Widget', slug: 'widget', createdAt: '2026-01-10' },
  { id: 2, title: 'Gadget', slug: 'gadget', createdAt: '2026-02-14' },
  { id: 3, title: 'Doohickey', slug: 'doohickey', createdAt: '2026-03-01' },
];

/**
 * List all items in table or JSON format.
 * @param {{ format: string }} options
 * @returns {string}
 */
function listCommand(options = {}) {
  const fmt = options.format || 'table';
  if (fmt === 'json') {
    return formatJson(sampleItems);
  }
  return formatTable(sampleItems, ['id', 'title', 'slug', 'createdAt']);
}

/**
 * Add a new item (returns the created object).
 * @param {string} title
 * @returns {{ item: object } | { error: string }}
 */
function addCommand(title) {
  if (!title || typeof title !== 'string' || !title.trim()) {
    return { error: 'Title is required' };
  }
  const item = {
    id: sampleItems.length + 1,
    title: title.trim(),
    slug: slugify(title),
    createdAt: formatDate(new Date()),
  };
  sampleItems.push(item);
  return { item };
}

/**
 * Validate a value as email or URL.
 * @param {string} type - "email" or "url"
 * @param {string} value
 * @returns {{ valid: boolean, type: string, value: string }}
 */
function validateCommand(type, value) {
  if (type === 'email') {
    return { valid: validateEmail(value), type, value };
  }
  if (type === 'url') {
    return { valid: validateUrl(value), type, value };
  }
  return { valid: false, type, value, error: `Unknown type: ${type}. Use "email" or "url".` };
}

module.exports = { listCommand, addCommand, validateCommand };
