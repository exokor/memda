'use strict';

// Queue item shape normalization plus the image-label text helpers.
const crypto = require('node:crypto');

function imageLabel(img, idx) {
  return String(img && img.label || `[Image #${idx + 1}]`);
}

function appendMissingImageLabels(text, images) {
  let out = String(text || '');
  const list = Array.isArray(images) ? images : [];
  const missing = list
    .map((img, idx) => imageLabel(img, idx))
    .filter(label => label && !out.includes(label));
  if (missing.length) out = `${out} ${missing.join(' ')}`.trim();
  return out;
}

const ITEM_STATUSES = new Set(['pending', 'sending', 'sent', 'skipped', 'failed']);

function normalizeQueueItem(item = {}, options = {}) {
  const text = item.text || item.body || item.prompt || '';
  const status = options.preserveStatus && ITEM_STATUSES.has(String(item.status || '').toLowerCase())
    ? String(item.status || '').toLowerCase()
    : 'pending';
  const createdAt = Number(item.createdAt || item.created_at || 0) || Date.now();
  const metadata = item.metadata && typeof item.metadata === 'object'
    ? { ...item.metadata }
    : (item.meta && typeof item.meta === 'object' ? { ...item.meta } : {});
  return {
    id: item.id || crypto.randomUUID(),
    type: item.type || 'inline',
    promptId: item.promptId || item.prompt_id || null,
    title: item.title || String(text).slice(0, 60) || 'Untitled',
    text,
    images: Array.isArray(item.images) ? item.images : [],
    metadata,
    status,
    createdAt,
    statusUpdatedAt: Number(item.statusUpdatedAt || item.status_updated_at || 0) || createdAt,
  };
}

module.exports = { imageLabel, appendMissingImageLabels, ITEM_STATUSES, normalizeQueueItem };
