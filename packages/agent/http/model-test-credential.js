'use strict';

// Test Connection must never answer ok without a probe. Every key-based provider's
// listModels() returns [] (or a fallback list) WITHOUT connecting when the key is empty (a
// deliberate first-boot guard against 401s on dummy keys), so the route reached
// `{ok:true, models:[]}` for a provider saved with no key. A type that needs a key and has
// none is refused here; a local runtime or a non-api_key auth method is probed as usual.

const { parseCustomHeaders } = require('../llm/portkey');

const KEYLESS_TYPES = new Set(['ollama', 'mlx', 'lmstudio']);
const CREDENTIAL_HEADERS = ['authorization', 'x-api-key', 'x-portkey-api-key'];

/**
 * @param {{brainApi?:object, providerType?:string, apiKey?:string, authMethod?:string, customHeaders?:object}} input
 * @returns {{error:string, code:'NO_CREDENTIAL'}|null}  null when the test may connect
 */
function testConnectionCredentialGap({ brainApi, providerType, apiKey, authMethod, customHeaders } = {}) {
  const type = String(providerType || '').trim().toLowerCase();
  if (KEYLESS_TYPES.has(type)) return null;
  const headers = parseCustomHeaders(customHeaders);
  if (Object.keys(headers).some((name) => CREDENTIAL_HEADERS.includes(name.toLowerCase()) && headers[name])) return null;
  const hasCredential = brainApi && typeof brainApi._modelProviderHasCredential === 'function'
    ? brainApi._modelProviderHasCredential
    : (row) => Boolean(row.api_key_encrypted);
  if (hasCredential({ type, auth_method: authMethod || 'api_key', api_key_encrypted: apiKey || '' })) return null;
  return { error: 'This provider has no API key.', code: 'NO_CREDENTIAL' };
}

module.exports = { testConnectionCredentialGap };
