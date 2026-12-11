'use strict';
const S = require('../state');
const crypto = require('crypto');
const SCHEMA_VERSION = 1;
const MAX_VIEWPORT_CHARS = 16000;



function deepFreezeInteraction(interaction) {
  if (interaction.approval) {
    for (const option of interaction.approval.options) {
      Object.freeze(option.input.bytes);
      Object.freeze(option.input);
      Object.freeze(option);
    }
    Object.freeze(interaction.approval.options);
    Object.freeze(interaction.approval);
  }
  Object.freeze(interaction.evidenceCodes);
  return Object.freeze(interaction);
}

function hasOnlyKeys(value, allowed) {
  try {
    return Reflect.ownKeys(value).every(key => typeof key === 'string' && allowed.has(key));
  } catch {
    return false;
  }
}

function hash32(value) {
  return crypto.createHash('sha256').update(String(value || '')).digest('hex').slice(0, 32);
}

function normalizeViewport(value) {
  return String(value || '')
    .replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, '')
    .replace(/[ \t]+$/gm, '')
    .replace(/\r/g, '')
    .trim()
    .slice(-MAX_VIEWPORT_CHARS);
}

function safeText(value, max) {
  return String(value || '')
    .replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, max);
}

function actionKindFor(context) {
  const tool = String(context?.toolName || '').toLowerCase();
  if (/network/.test(tool)) return 'network';
  if (/mcp/.test(tool) || context?.mcpServer || context?.mcpTool) return 'mcp';
  if (/edit|write|patch/.test(tool)) return 'edit';
  if (/bash|shell|command/.test(tool)) return 'command';
  if (tool) return 'tool';
  return 'other';
}

function mappedInput(key, requiresEnter) {
  if (typeof key !== 'string' || key.length < 1 || key.length > 8) return null;
  const keyBytes = Array.from(Buffer.from(key, 'utf8'));
  if (!keyBytes.length || keyBytes.length > 16) return null;
  return {
    bytes: requiresEnter ? [...keyBytes, 0x0d] : keyBytes,
    requiresEnter,
  };
}

function declaredOptions(provider, context) {
  let mappingProvider = provider;
  if (typeof provider.interactionMappingProvider === 'function') {
    try {
      const candidate = provider.interactionMappingProvider(context);
      if (candidate && typeof candidate.approveKeystroke === 'function') mappingProvider = candidate;
    } catch (error) {
      console.warn('[approval-admission] interaction mapping provider rejected context:', error?.message || 'unknown');
    }
  }
  const narrowed = {
    ...context,
    hasAllowAll: false,
    approveAllShortcut: null,
    alwaysAllowShortcut: null,
  };
  const requiresEnter = mappingProvider.requiresEnter === true;
  const approve = mappedInput(
    context?.approveShortcut || mappingProvider.approveKeystroke(narrowed),
    requiresEnter,
  );
  if (!approve) return [];
  const options = [{ scope: 'once', input: approve, labelCode: 'approve_once' }];
  if (typeof mappingProvider.denyKeystroke === 'function') {
    let denyKey = '';
    try { denyKey = mappingProvider.denyKeystroke(context) || ''; } catch { denyKey = ''; }
    const deny = mappedInput(denyKey, mappingProvider.denyRequiresEnter == null
      ? requiresEnter
      : mappingProvider.denyRequiresEnter === true);
    if (deny) options.push({ scope: 'deny', input: deny, labelCode: 'deny' });
    // Codex's own durable-DENY option ("No, and block this host
    // in the future"), additive only — scoped as tightly as the allow
    // durables below (codex + Network) and gated on its own flag. Reuses the
    // SAME denyRequiresEnter convention as the plain 'deny' option just above.
    if (S.DURABLE_DENY_ENABLED && provider.id === 'codex' && context?.toolName === 'Network' && context.denyDurableShortcut) {
      const requiresEnterDenyFuture = mappingProvider.denyRequiresEnter == null
        ? requiresEnter
        : mappingProvider.denyRequiresEnter === true;
      const denyFuture = mappedInput(context.denyDurableShortcut, requiresEnterDenyFuture);
      if (denyFuture) options.push({ scope: 'deny-future', input: denyFuture, labelCode: 'deny_future' });
    }
  }
  // Codex's own durable options ("this conversation" / "in the
  // future"), additive only. Scoped tightly to the codex+Network lane so every
  // other provider/tool keeps the exact 'once'+'deny' shape it had before this change.
  // `declaredOptions` still forces the base narrowing above (hasAllowAll:
  // false) — that suppression of the LEGACY allow-all keystroke is untouched;
  // this only appends new, separately-scoped entries the decision kernel can
  // choose to lease into (see approval-agent.js getRepeatApprovalState site).
  // The persist ('future') option also surfaces for a codex Bash
  // command prompt, gated on its own flag — 'conversation' stays Network-only
  // (the rule only ever presses the persist option for commands, never the
  // session-scoped one).
  const isNetworkDurableLane = S.DURABLE_ANSWER_ENABLED && provider.id === 'codex' && context?.toolName === 'Network';
  const isCommandDurableLane = S.DURABLE_COMMAND_ANSWER_ENABLED && provider.id === 'codex' && context?.toolName === 'Bash command';
  if (isNetworkDurableLane || isCommandDurableLane) {
    const requiresEnterAllow = requiresEnter;
    if (isNetworkDurableLane && context.conversationShortcut) {
      const conversation = mappedInput(context.conversationShortcut, requiresEnterAllow);
      if (conversation) options.push({ scope: 'conversation', input: conversation, labelCode: 'approve_conversation' });
    }
    if (context.persistentShortcut) {
      const future = mappedInput(context.persistentShortcut, requiresEnterAllow);
      if (future) options.push({ scope: 'future', input: future, labelCode: 'approve_future' });
    }
  }
  return options;
}

function unknownInteraction(providerId, viewport, observedAtMs, kind = 'unknown', evidenceCode = 'provider_unknown') {
  return deepFreezeInteraction({
    schemaVersion: SCHEMA_VERSION,
    providerId,
    kind,
    promptId: hash32(`${providerId}\n${kind}\n${normalizeViewport(viewport)}`),
    frameId: hash32(`${providerId}\n${normalizeViewport(viewport)}`),
    observedAtMs,
    confidence: 'exact',
    evidenceCodes: [evidenceCode],
    approval: null,
  });
}

function classifyProviderInteraction(provider, viewport, context = {}) {
  const observedAtMs = Number.isFinite(context.observedAtMs) ? context.observedAtMs : Date.now();
  const raw = normalizeViewport(viewport);
  if (!provider || typeof provider.id !== 'string' || typeof provider.detect !== 'function'
      || typeof provider.parse !== 'function' || typeof provider.approveKeystroke !== 'function') {
    return unknownInteraction(String(provider?.id || 'invalid'), raw, observedAtMs, 'invalid', 'provider_contract_invalid');
  }

  let detected = false;
  try { detected = provider.detect(raw) === true; } catch { detected = false; }
  if (!detected) {
    let nonApprovalKind = 'unknown';
    if (typeof provider.classifyNonApproval === 'function') {
      try {
        const candidate = provider.classifyNonApproval(raw);
        if (['choice', 'composer', 'busy', 'unknown'].includes(candidate)) nonApprovalKind = candidate;
      } catch (error) {
        console.warn('[approval-admission] non-approval classifier failed closed:', error?.message || 'unknown');
      }
    }
    return unknownInteraction(
      provider.id,
      raw,
      observedAtMs,
      nonApprovalKind,
      nonApprovalKind === 'composer' ? 'provider_composer' : 'provider_unknown',
    );
  }

  let parsed = null;
  try { parsed = provider.parse(raw); } catch { parsed = null; }
  if (!parsed) return unknownInteraction(provider.id, raw, observedAtMs, 'invalid', 'provider_parse_failed');
  const options = declaredOptions(provider, parsed);
  if (!options.length || options.some(option => option.input.bytes.length > 16)) {
    return unknownInteraction(provider.id, raw, observedAtMs, 'invalid', 'provider_input_invalid');
  }

  const actionKind = actionKindFor(parsed);
  const actionDigest = hash32(JSON.stringify({
    providerId: provider.id,
    actionKind,
    toolName: safeText(parsed.toolName, 128),
    command: String(parsed.command || '').slice(0, 4000),
    networkHost: String(parsed.networkHost || ''),
    mcpServer: String(parsed.mcpServer || ''),
    mcpTool: String(parsed.mcpTool || ''),
  }));
  const promptId = hash32(JSON.stringify({
    providerId: provider.id,
    actionDigest,
    options,
    transitionContract: `${provider.id}:approval_v1`,
  }));
  const interaction = {
    schemaVersion: SCHEMA_VERSION,
    providerId: provider.id,
    kind: 'approval',
    promptId,
    frameId: hash32(`${provider.id}\n${raw}`),
    observedAtMs,
    confidence: 'exact',
    evidenceCodes: ['provider_detected', 'provider_parsed'],
    approval: {
      actionKind,
      toolName: safeText(parsed.toolName, 128) || 'Approval',
      actionDigest,
      displayLabel: safeText(parsed.command || parsed.toolName, 240) || 'Approval',
      options,
      selectedOptionIndex: 0,
      transitionContract: `${provider.id}:approval_v1`,
    },
  };
  S.providerContexts.set(interaction, Object.freeze({ ...parsed, providerId: provider.id }));
  return deepFreezeInteraction(interaction);
}

function getProviderInteractionContext(interaction) {
  return S.providerContexts.get(interaction) || null;
}

function revalidateProviderInteraction(provider, viewport, admittedInteraction, context = {}) {
  const interaction = classifyProviderInteraction(provider, viewport, context);
  return {
    samePrompt: interaction.kind === 'approval'
      && admittedInteraction?.kind === 'approval'
      && interaction.providerId === admittedInteraction.providerId
      && interaction.promptId === admittedInteraction.promptId,
    interaction,
  };
}

function verifyProviderTransition(_provider, before, after, admittedInteraction) {
  if (!before || !admittedInteraction || !after) {
    return { status: 'unavailable', evidenceCode: 'transition_evidence_unavailable' };
  }
  if (after.kind === 'approval' && after.providerId === admittedInteraction.providerId
      && after.promptId === admittedInteraction.promptId) {
    return { status: 'still_waiting', evidenceCode: 'same_prompt_visible' };
  }
  if (after.providerId !== admittedInteraction.providerId) {
    return { status: 'changed_unknown', evidenceCode: 'provider_changed' };
  }
  // A different exact provider-issued approval proves the admitted prompt was
  // consumed. This is the normal shape of chained permissions (for example,
  // Slides API access followed immediately by its thumbnail content URL). The
  // prompt id is derived from the action digest and declared options, so a
  // repaint of the same prompt remains in the still_waiting branch above.
  if (after.kind === 'approval') {
    return { status: 'resolved', evidenceCode: 'provider_next_approval' };
  }
  if (after.kind === 'composer' || after.kind === 'busy') {
    return { status: 'resolved', evidenceCode: `provider_${after.kind}` };
  }
  if (after.kind === 'unknown' || after.kind === 'invalid') {
    return { status: 'changed_unknown', evidenceCode: 'provider_transition_unknown' };
  }
  return { status: 'changed_unknown', evidenceCode: 'provider_transition_changed' };
}

function installProviderInteractionContract(provider) {
  if (!provider || typeof provider !== 'object') return provider;
  if (typeof provider.classifyInteraction !== 'function') {
    provider.classifyInteraction = (viewport, context) => classifyProviderInteraction(provider, viewport, context);
  }
  if (typeof provider.revalidateInteraction !== 'function') {
    provider.revalidateInteraction = (viewport, admitted, context) => revalidateProviderInteraction(provider, viewport, admitted, context);
  }
  if (typeof provider.verifyTransition !== 'function') {
    provider.verifyTransition = (before, after, admitted, option) => verifyProviderTransition(provider, before, after, admitted, option);
  }
  return provider;
}

function validateProviderInteraction(interaction) {
  const invalid = (reasonCode) => ({ valid: false, reasonCode });
  if (!interaction || typeof interaction !== 'object' || Array.isArray(interaction)) return invalid('interaction_object_required');
  if (!hasOnlyKeys(interaction, S.INTERACTION_FIELDS)) return invalid('interaction_fields_invalid');
  if (interaction.schemaVersion !== SCHEMA_VERSION) return invalid('interaction_schema_unsupported');
  if (typeof interaction.providerId !== 'string' || !interaction.providerId || interaction.providerId.length > 64) return invalid('provider_id_invalid');
  if (!S.INTERACTION_KINDS.has(interaction.kind)) return invalid('interaction_kind_invalid');
  if (!/^[a-f0-9]{32}$/.test(interaction.promptId || '')) return invalid('prompt_id_invalid');
  if (!/^[a-f0-9]{32}$/.test(interaction.frameId || '')) return invalid('frame_id_invalid');
  if (!Number.isFinite(interaction.observedAtMs) || interaction.observedAtMs < 0) return invalid('observed_at_invalid');
  if (!S.CONFIDENCE.has(interaction.confidence)) return invalid('confidence_invalid');
  if (!Array.isArray(interaction.evidenceCodes) || interaction.evidenceCodes.length > 8
      || interaction.evidenceCodes.some(code => typeof code !== 'string' || !S.EVIDENCE_CODES.has(code))) {
    return invalid('evidence_codes_invalid');
  }
  if (interaction.kind !== 'approval') {
    return interaction.approval == null ? { valid: true } : invalid('nonapproval_payload_forbidden');
  }
  const approval = interaction.approval;
  if (!approval || typeof approval !== 'object') return invalid('approval_payload_required');
  if (!hasOnlyKeys(approval, S.APPROVAL_FIELDS)) return invalid('approval_fields_invalid');
  if (!S.ACTION_KINDS.has(approval.actionKind)) return invalid('action_kind_invalid');
  if (typeof approval.toolName !== 'string' || !approval.toolName || approval.toolName.length > 128) return invalid('tool_name_invalid');
  if (!/^[a-f0-9]{32}$/.test(approval.actionDigest || '')) return invalid('action_digest_invalid');
  if (typeof approval.displayLabel !== 'string' || approval.displayLabel.length > 240) return invalid('display_label_invalid');
  if (typeof approval.transitionContract !== 'string' || !/^[a-z0-9-]+:[a-z0-9_:-]+$/.test(approval.transitionContract)) return invalid('transition_contract_invalid');
  if (approval.transitionContract !== `${interaction.providerId}:approval_v1`) return invalid('transition_contract_mismatch');
  if (!Array.isArray(approval.options) || approval.options.length < 1 || approval.options.length > 8) return invalid('approval_options_invalid');
  for (const option of approval.options) {
    if (!option || typeof option !== 'object' || Array.isArray(option)
        || !hasOnlyKeys(option, S.OPTION_FIELDS)) {
      return invalid('approval_option_fields_invalid');
    }
    if (!option || !S.OPTION_SCOPES.has(option.scope)) return invalid('approval_scope_invalid');
    if (typeof option.labelCode !== 'string' || !/^[a-z0-9_:-]{1,64}$/.test(option.labelCode)) return invalid('label_code_invalid');
    if (!option.input || typeof option.input !== 'object' || Array.isArray(option.input)
        || !hasOnlyKeys(option.input, S.INPUT_FIELDS)
        || !Array.isArray(option.input.bytes) || option.input.bytes.length < 1 || option.input.bytes.length > 16
        || option.input.bytes.some(byte => !Number.isInteger(byte) || byte < 0 || byte > 255)
        || typeof option.input.requiresEnter !== 'boolean') return invalid('approval_input_invalid');
  }
  if (!Number.isInteger(approval.selectedOptionIndex)
      || approval.selectedOptionIndex < 0 || approval.selectedOptionIndex >= approval.options.length) {
    return invalid('selected_option_invalid');
  }
  return { valid: true };
}

function inputDigest(option) {
  return hash32(JSON.stringify({
    bytes: option?.input?.bytes || [],
    requiresEnter: option?.input?.requiresEnter === true,
  }));
}

function issueApprovalWriteLease({ sessionId, interaction, optionIndex, humanInputGeneration, nowMs = Date.now(), ttlMs = S.MAX_LEASE_TTL_MS }) {
  const validation = validateProviderInteraction(interaction);
  if (!validation.valid || interaction.kind !== 'approval') throw new TypeError(validation.reasonCode || 'approval_interaction_required');
  if (!S.providerContexts.has(interaction)) throw new TypeError('provider_artifact_unissued');
  if (!Number.isInteger(optionIndex) || !interaction.approval.options[optionIndex]) throw new TypeError('approval_option_required');
  const boundedTtl = Math.max(1, Math.min(S.MAX_LEASE_TTL_MS, Number(ttlMs) || S.MAX_LEASE_TTL_MS));
  const lease = {
    schemaVersion: SCHEMA_VERSION,
    leaseId: crypto.randomBytes(16).toString('hex'),
    sessionIdHash: hash32(sessionId),
    providerId: interaction.providerId,
    promptId: interaction.promptId,
    frameId: interaction.frameId,
    optionIndex,
    inputDigest: inputDigest(interaction.approval.options[optionIndex]),
    issuedAtMs: nowMs,
    expiresAtMs: nowMs + boundedTtl,
    humanInputGeneration: Number(humanInputGeneration || 0),
    consumed: false,
  };
  S.issuedLeaseRecords.set(lease, {
    fields: Object.freeze(Object.fromEntries(
      S.LEASE_BOUND_FIELDS.map(field => [field, lease[field]]),
    )),
    consumed: false,
  });
  return lease;
}

function validateApprovalWriteLease({ lease, sessionId, interaction, optionIndex, humanInputGeneration, nowMs = Date.now() }) {
  const invalid = (reasonCode) => ({ valid: false, reasonCode });
  if (!lease || lease.schemaVersion !== SCHEMA_VERSION) return invalid('lease_invalid');
  const issued = S.issuedLeaseRecords.get(lease);
  if (!issued) return invalid('lease_unissued');
  if (S.LEASE_BOUND_FIELDS.some(field => lease[field] !== issued.fields[field])) {
    return invalid('lease_tampered');
  }
  if (issued.consumed || lease.consumed) return invalid('lease_consumed');
  if (nowMs < lease.issuedAtMs || nowMs > lease.expiresAtMs || lease.expiresAtMs - lease.issuedAtMs > S.MAX_LEASE_TTL_MS) return invalid('lease_expired');
  if (lease.sessionIdHash !== hash32(sessionId)) return invalid('session_mismatch');
  if (!interaction || interaction.kind !== 'approval') return invalid('interaction_not_approval');
  if (lease.providerId !== interaction.providerId) return invalid('provider_mismatch');
  if (lease.promptId !== interaction.promptId) return invalid('prompt_mismatch');
  if (lease.frameId !== interaction.frameId) return invalid('frame_mismatch');
  if (lease.optionIndex !== optionIndex) return invalid('option_mismatch');
  const option = interaction.approval?.options?.[optionIndex];
  if (!option || lease.inputDigest !== inputDigest(option)) return invalid('input_mismatch');
  if (lease.humanInputGeneration !== Number(humanInputGeneration || 0)) return invalid('user_generation_changed');
  return { valid: true, option };
}

function consumeApprovalWriteLease(args) {
  const result = validateApprovalWriteLease(args);
  if (!result.valid) return result;
  S.issuedLeaseRecords.get(args.lease).consumed = true;
  args.lease.consumed = true;
  return result;
}

function withApprovalWriteMutex(sessionId, fn) {
  const key = String(sessionId || '');
  const previous = S.sessionWriteMutexes.get(key) || Promise.resolve();
  const current = previous.catch((error) => {
    console.warn('[approval-admission] previous serialized write rejected:', error?.message || 'unknown');
  }).then(() => {
    const token = Object.freeze({});
    S.approvalWriteMutexTokens.set(token, key);
    return fn(token);
  });
  S.sessionWriteMutexes.set(key, current);
  current.finally(() => {
    if (S.sessionWriteMutexes.get(key) === current) S.sessionWriteMutexes.delete(key);
  }).catch((error) => {
    console.warn('[approval-admission] write mutex cleanup failed:', error?.message || 'unknown');
  });
  return current;
}

function validateTransitionResult(result) {
  return !!(result && S.TRANSITION_RESULTS.has(result.status)
    && typeof result.evidenceCode === 'string'
    && /^[a-z0-9_:-]{1,64}$/.test(result.evidenceCode));
}
exports.deepFreezeInteraction = deepFreezeInteraction;
exports.hasOnlyKeys = hasOnlyKeys;
exports.hash32 = hash32;
exports.normalizeViewport = normalizeViewport;
exports.safeText = safeText;
exports.actionKindFor = actionKindFor;
exports.mappedInput = mappedInput;
exports.declaredOptions = declaredOptions;
exports.unknownInteraction = unknownInteraction;
exports.classifyProviderInteraction = classifyProviderInteraction;
exports.getProviderInteractionContext = getProviderInteractionContext;
exports.revalidateProviderInteraction = revalidateProviderInteraction;
exports.verifyProviderTransition = verifyProviderTransition;
exports.installProviderInteractionContract = installProviderInteractionContract;
exports.validateProviderInteraction = validateProviderInteraction;
exports.inputDigest = inputDigest;
exports.issueApprovalWriteLease = issueApprovalWriteLease;
exports.validateApprovalWriteLease = validateApprovalWriteLease;
exports.consumeApprovalWriteLease = consumeApprovalWriteLease;
exports.withApprovalWriteMutex = withApprovalWriteMutex;
exports.validateTransitionResult = validateTransitionResult;
