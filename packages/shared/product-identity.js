'use strict';

// The product's public identity: the one place an oss-routed file names the product's own
// domain.
//
// Every other oss-bound file reads these constants instead of spelling the domain, so the domain
// stays in one place. A source tree keeps its own project domain and the exported Memda tree gets
// memda.sh — the Memda site. This file is the only expected hit for the product domain in
// oss-bound files once the relay and blog plugins move theirs.

// The product's public site: homepage, docs and "learn more" links.
const PRODUCT_DOMAIN = 'memda.sh';
const PRODUCT_SITE_URL = 'https://memda.sh';

// Plugin tool names and private home paths follow the host's exported identity.
const PRODUCT_TOOL_PREFIX = 'memda_';
const PRODUCT_HOME_DIR_NAME = '.memda';

// The default tenant base domain of the self-hosted relay plugin (`<slug>.r.<product domain>`).
// The bundled relay plugin reads it as its configured default; core never matches
// on it.
const RELAY_BASE_DOMAIN = 'r.memda.sh';

module.exports = Object.freeze({
  PRODUCT_DOMAIN,
  PRODUCT_SITE_URL,
  PRODUCT_TOOL_PREFIX,
  PRODUCT_HOME_DIR_NAME,
  RELAY_BASE_DOMAIN,
});
