'use strict';

// The OpenCode twin of Codex's `model_providers.ctm-lead` -c block and Claude's
// ANTHROPIC_BASE_URL env. An OpenCode routed lead reaches CTM's model proxy as ONE custom AI-SDK
// provider entry inside its inline OPENCODE_CONFIG_CONTENT -- CTM never writes ~/.config/opencode/*
// The entry points @ai-sdk/anthropic at the proxy's anthropic face (OpenCode leads speak
// the claude wire) and carries the lead token ONLY as `{env:CTM_LEAD_TOKEN}`: OpenCode's own config
// loader substitutes the env value, so the literal token is never written into config text (probe
// confirmed on the installed binary).
//
// The model ref is FIXED at `ctm-lead/lead`: the route and the wire model live in the provider
// entry (`options.baseURL` alias, `models.lead.id`), so a routed->routed switch on a prompted 1.x tab
// keeps the ref the resumed conversation is pinned to and only moves where it points.
//
// PURE: no fs, no env reads. Same input -> same output.

const OPENCODE_LEAD_PROVIDER_ID = 'ctm-lead';
const OPENCODE_LEAD_MODEL_REF = 'ctm-lead/lead';

/**
 * @param {{ proxyPort: number|string, alias: string, wireModelId: string, display?: string,
 *           contextTokens?: number|null, maxOutputTokens?: number|null }}
 * @returns {{ npm:string, name:string, options:{baseURL:string, authToken:string},
 *             models:{ lead:{ id:string, name:(string|undefined), limit?:{context:number, output:number} } } }}
 */
function opencodeLeadProvider({ proxyPort, alias, wireModelId, display, contextTokens, maxOutputTokens } = {}) {
  return {
    npm: '@ai-sdk/anthropic',
    name: 'CTM lead route',
    options: {
      baseURL: `http://127.0.0.1:${proxyPort}/r/${alias}/v1`,
      authToken: '{env:CTM_LEAD_TOKEN}',
    },
    models: {
      lead: {
        id: wireModelId,
        name: display,
        // Probe (scripts/opencode-lead-route-probe.js, OpenCode 1.19.5): a `limit` block must carry
        // BOTH keys -- `limit.context` alone is refused ("Missing key...limit.output") and the TUI exits
        // before any request. So `limit` is emitted only when the route's deployment facts know both
        // (packages/shared/coding-model-deployment.js contextTokens/maxOutputTokens); otherwise it is omitted and
        // the proxy still enforces the route's own caps.
        ...(contextTokens && maxOutputTokens ? { limit: { context: contextTokens, output: maxOutputTokens } } : {}),
      },
    },
  };
}

module.exports = { opencodeLeadProvider, OPENCODE_LEAD_PROVIDER_ID, OPENCODE_LEAD_MODEL_REF };
