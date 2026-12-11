'use strict';

const { parseModelId } = require('./model-id-grammar');
const { loadMakers } = require('./model-makers');

// Provider types that expose decide() and no chat. They are listed so every
// chat / coding / fallback surface can drop their rows from one place.
const DECIDE_ONLY_PROVIDER_TYPES = Object.freeze(['typesafe']);

function isDecideOnlyProviderType(type) {
  return DECIDE_ONLY_PROVIDER_TYPES.includes(String(type || '').trim().toLowerCase());
}

// Decide-only is an IDENTITY property, not a
// provider-type one. A registry row whose model parses to a maker with
// decide_only_families covering the parsed family (typesafe/jev) is decide-only
// on ANY provider type — an openrouter-style row with id 'typesafe/jev-1.13'
// included. typesafe/jev-router (family 'jev-router') and every other model are
// not matched.
function isDecideOnlyModel({ providerType = '', modelId = '' } = {}) {
  if (isDecideOnlyProviderType(providerType)) return true;
  const parsed = parseModelId(String(modelId || ''), { providerType });
  const maker = loadMakers().bySlug.get(parsed?.identity?.maker || '');
  return !!(maker && (maker.decide_only_families || []).includes(parsed.identity.family));
}

module.exports = { DECIDE_ONLY_PROVIDER_TYPES, isDecideOnlyProviderType, isDecideOnlyModel };
