'use strict';

// Built-in service profiles are the narrow set of domains CTM can trust at the
// hostname boundary without asking an LLM to infer egress intent. Explicit
// Permission Manager deny rules still run before this policy and always win.
//
// googleusercontent.com is Google's documented content-delivery domain for
// Workspace and Chrome services. Slides getThumbnail returns a short-lived
// content URL on this domain, which Codex then evaluates as a second network
// approval. The provider protocol exposes host/protocol only, so CTM must make
// this decision honestly at domain granularity rather than inventing URL/method
// provenance from terminal history.
const TRUSTED_NETWORK_PROFILES = Object.freeze([
  Object.freeze({
    id: 'openai-provider',
    hosts: Object.freeze([]),
    domains: Object.freeze(['chatgpt.com', 'openai.com', 'oaistatic.com', 'oaiusercontent.com']),
  }),
  Object.freeze({
    // Google documents this exact hostname as the Slides REST service
    // endpoint. Do not widen this to googleapis.com: unrelated Google APIs
    // remain separate egress authorities and still require user approval.
    id: 'google-slides-api',
    hosts: Object.freeze(['slides.googleapis.com']),
    domains: Object.freeze([]),
  }),
  Object.freeze({
    id: 'google-workspace-content',
    hosts: Object.freeze([]),
    domains: Object.freeze(['googleusercontent.com']),
  }),
]);

function normalizeNetworkHost(value) {
  let host = String(value || '').trim().toLowerCase();
  if (!host) return '';
  host = host.replace(/\.$/, '');
  if (/^\[[^\]]+\](?::\d+)?$/.test(host)) return '';
  host = host.replace(/:\d+$/, '');
  if (!host || host.length > 253 || !/^[a-z0-9.-]+$/.test(host)) return '';
  const labels = host.split('.');
  if (labels.some(label => !label || label.length > 63 || /^-|-$/.test(label))) return '';
  return host;
}

function hostMatchesDomain(host, domain) {
  return host === domain || host.endsWith(`.${domain}`);
}

function classifyTrustedNetworkHost(value) {
  const host = normalizeNetworkHost(value);
  if (!host) return { trusted: false, host: '', profile: '' };
  for (const profile of TRUSTED_NETWORK_PROFILES) {
    if (profile.hosts.includes(host)
        || profile.domains.some(domain => hostMatchesDomain(host, domain))) {
      return { trusted: true, host, profile: profile.id };
    }
  }
  return { trusted: false, host, profile: '' };
}

module.exports = {
  TRUSTED_NETWORK_PROFILES,
  normalizeNetworkHost,
  hostMatchesDomain,
  classifyTrustedNetworkHost,
};
