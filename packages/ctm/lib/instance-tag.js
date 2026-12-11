'use strict';

const { isPrimaryInstance } = require('./ctm-boot-lifecycle');

// An instance without an explicit CTM_INSTANCE_TAG must not default to
// 'primary': a test/scratch server booted without a tag would otherwise title
// its Memda daemon the same as the real primary, and its own supervisor could
// then signal/adopt the real primary's process (see lib/memda-kill-authority.js).
// So the fallback derives the tag from whether this instance is ACTUALLY the
// primary (isPrimaryInstance(), the same canonical-data-dir + NODE_TEST_CONTEXT
// + DEV_CTM_PORT signal ctm-boot-lifecycle.js already uses) rather than assuming
// primary by default. A non-primary instance is tagged `port-<PORT>` — always
// defined (unlike CTM_INSTANCE_TAG), unique per listening port, and never
// collides with the real primary's 'primary' tag.
function resolveInstanceTag({ env = process.env, configDir, port, explicitTag = env.CTM_INSTANCE_TAG } = {}) {
  const explicit = String(explicitTag || '').trim();
  if (explicit) return explicit;
  return isPrimaryInstance({ env, configDir }) ? 'primary' : `port-${port}`;
}

module.exports = { resolveInstanceTag };
