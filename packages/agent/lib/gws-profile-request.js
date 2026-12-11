'use strict';

function saveGwsProfileRequest(gwsSetup, body = {}) {
  const label = typeof body.label === 'string' ? body.label.trim() : '';
  const suggestedDomains = Array.isArray(body.suggestedDomains)
    ? body.suggestedDomains.map(value => String(value || '').trim().toLowerCase()).filter(Boolean)
    : [];
  let profile;
  if (typeof body.clientSecretJson === 'string') {
    if (typeof gwsSetup.saveGwsClientProfile !== 'function') {
      const err = new Error('Pasted OAuth clients are not supported by this Memda version');
      err.statusCode = 500;
      throw err;
    }
    profile = gwsSetup.saveGwsClientProfile({
      label,
      clientSecretJson: body.clientSecretJson,
      suggestedDomains,
    });
  } else {
    const configDir = typeof body.configDir === 'string' ? body.configDir.trim() : '';
    if (!configDir) throw new Error('configDir is required');
    profile = gwsSetup.saveGwsProfile({
      label,
      binary: typeof body.binary === 'string' && body.binary.trim() ? body.binary.trim() : 'gws',
      configDir,
      keyringBackend: typeof body.keyringBackend === 'string' ? body.keyringBackend.trim() : '',
      purpose: typeof body.purpose === 'string' ? body.purpose.trim() : '',
      suggestedDomains,
    });
  }
  return { ok: true, profile, profiles: gwsSetup.getGwsProfiles() };
}

module.exports = { saveGwsProfileRequest };
