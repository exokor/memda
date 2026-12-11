'use strict';

// Agent config bootstrap, lifted out of agent.js. Both writes are best-effort:
// a read-only code dir (an npm global install, or the OSS parity sandbox whose
// egress guard refuses code-dir writes) used to throw `EACCES: permission
// denied` out of loadOrCreateConfig() on a fresh install, so main() exited 1 and
// the supervisor restarted it in a crash loop. A failed persist now logs ONE
// warning and boot continues on the in-memory config; reading an existing but
// unparsable config still throws, as before.

const fs = require('node:fs');

/** `EACCES` / `EROFS` / `EPERM`, or whatever custom code a write guard throws. */
function errorCode(error) {
  return String(error?.code || error?.name || 'UNKNOWN');
}

function loadOrCreateConfig({ configPath, env = process.env, log = console } = {}) {
  if (fs.existsSync(configPath)) {
    const config = JSON.parse(fs.readFileSync(configPath, 'utf8'));
    // Sync owner name from env if config still has placeholder
    const envName = env.MEMDA_OWNER_NAME;
    if (envName && config.owner && (config.owner.name === 'Unknown' || !config.owner.name)) {
      const parts = envName.split(/\s+/);
      config.owner.name = envName;
      config.owner.first_name = parts[0];
      config.owner.last_name = parts.slice(1).join(' ');
      try {
        fs.writeFileSync(configPath, JSON.stringify(config, null, 2), { mode: 0o600 });
        log.log(`[memda] Updated config owner from MEMDA_OWNER_NAME env var.`);
      } catch (error) {
        // HANDLE: persisting the env owner is a convenience — the update is
        // already applied to the in-memory config this call returns, so a
        // read-only config file or directory must not stop the daemon booting.
        log.warn(`[memda] could not write ${configPath}: ${errorCode(error)} ${error.message}; owner name update not persisted`);
      }
    }
    return config;
  }
  // No config file — build from env or defaults, then persist it best-effort
  // (a read-only code dir keeps the in-memory config for this run only).
  const envName = env.MEMDA_OWNER_NAME || 'Unknown';
  const parts = envName.split(/\s+/);
  const config = {
    owner: {
      name: envName,
      first_name: parts[0],
      last_name: parts.slice(1).join(' '),
      timezone: Intl.DateTimeFormat().resolvedOptions().timeZone,
    },
    adapters: {
      slack: { enabled: !!env.SLACK_TOKEN },
      imessage: { enabled: true, services: ['iMessage', 'SMS', 'RCS'] },
    },
    intervals: { ingest_ms: 60000, think_ms: 120000 },
    channels: {
      imessage: { enabled: false, buddy_id: '' },
      telegram: { enabled: false, bot_token: '', owner_chat_id: null },
    },
  };
  try {
    fs.writeFileSync(configPath, JSON.stringify(config, null, 2), { mode: 0o600 });
    log.log(`[memda] Created config at ${configPath}`);
  } catch (error) {
    // HANDLE: a fresh install whose code dir is read-only (npm global install,
    // parity sandbox) must boot on the built-in defaults; the config is simply
    // not persisted, and the next writable boot persists it.
    log.warn(`[memda] could not write ${configPath}: ${errorCode(error)} ${error.message}; running with built-in defaults (not persisted)`);
  }
  return config;
}

module.exports = { loadOrCreateConfig };
