'use strict';

// CTM's OWN default model for new Claude lead sessions — one box-local `settings` row,
// `claude_lead_default_model`, written ONLY by the owner's PUT /api/models/lead-default
// (lib/api/models.js). It is deliberately NOT the Claude CLI's global `~/.claude/settings.json`
// `model`: CTM never writes that file and never seeds this row from it. An unset / unreadable
// row is "no default" — exactly today's behaviour — never an error thrown into a launch or a
// settings read.
//
// Stored value (JSON, through core `settings` getSetting/setSetting): `{ v: 1, model, set_at }`.
// The accessors are injected (never required here) so this module unit-tests without a DB and so
// the route wiring owns the one real reader/writer.

const { isValidOverrideModel } = require('./model-id-rule');

const SETTING_KEY = 'claude_lead_default_model';
// The stored schema version. Bump only with a migration that rewrites the row.
const STORED_VERSION = 1;

// The typed refusal writeLeadDefault throws. `.code` is the API's `{ ok:false, code }` value, so the
// route never re-derives it.
class LeadDefaultError extends Error {
  constructor(code, message) {
    super(message || code);
    this.name = 'LeadDefaultError';
    this.code = code;
  }
}

// `{ model, set_at } | null`. null when the row is unset, unreadable, unparsable, or carries a model
// that fails the one model-id grammar — and in the latter three cases the reason is REPORTED through
// `onError` (never thrown: a corrupt settings row must not break a page or a launch).
function readLeadDefault({ getSetting, onError = () => {} } = {}) {
  if (typeof getSetting !== 'function') return null;
  let raw;
  try {
    raw = getSetting(SETTING_KEY, null);
  } catch (error) {
    // REPORT: a failing reader (or a corrupt JSON row the real getSetting JSON.parse throws on) is
    // "no default", exactly like an unset row.
    onError(error);
    return null;
  }
  if (raw === null || raw === undefined || raw === '') return null;
  let parsed = raw;
  if (typeof raw === 'string') {
    try {
      parsed = JSON.parse(raw);
    } catch (error) {
      // REPORT: unparsable row -> no default.
      onError(error);
      return null;
    }
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    onError(new Error('lead-default: stored row is not an object'));
    return null;
  }
  const model = typeof parsed.model === 'string' ? parsed.model : '';
  if (!isValidOverrideModel(model)) {
    // REPORT: a row whose model fails the grammar is invalid as a whole (never partially trusted).
    onError(new Error(`lead-default: stored model is not a valid model id`));
    return null;
  }
  const setAt = typeof parsed.set_at === 'string' ? parsed.set_at : null;
  return { model, set_at: setAt };
}

// Owner write. `model` null / '' / undefined clears the row (writes null). A model that fails the
// grammar throws `LeadDefaultError('invalid_model')`; a syntactically valid model that is not the
// `value` of any row in `options` throws `LeadDefaultError('model_not_offered')`. `options` are the
// Claude rows from leadOptions.getForAgent('claude') — the model must equal a row's `value`, so the
// only settable models are the ones the picker would show.
//
// @returns {Promise<{ model: string, set_at: string } | null>} the stored default, or null on clear.
async function writeLeadDefault({ model } = {}, { setSetting, options = [], now = () => new Date() } = {}) {
  if (typeof setSetting !== 'function') throw new TypeError('writeLeadDefault: setSetting is required');
  const raw = model === null || model === undefined ? '' : String(model).trim();
  if (!raw) {
    await setSetting(SETTING_KEY, null);
    return null;
  }
  if (!isValidOverrideModel(raw)) {
    throw new LeadDefaultError('invalid_model', `'${raw}' is not a valid model id`);
  }
  const offered = Array.isArray(options) ? options : [];
  if (!offered.some((row) => row && String(row.value) === raw)) {
    throw new LeadDefaultError('model_not_offered', `'${raw}' is not offered on this machine`);
  }
  const stored = { v: STORED_VERSION, model: raw, set_at: now().toISOString() };
  await setSetting(SETTING_KEY, stored);
  return { model: stored.model, set_at: stored.set_at };
}

module.exports = { SETTING_KEY, readLeadDefault, writeLeadDefault, LeadDefaultError };
