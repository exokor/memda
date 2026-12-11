'use strict';

const { buildExternalActionEnvelope } = require('./external-action-controller');

const SHELL_SIDE_EFFECT_RULES = [
  {
    domain: 'calendar',
    operation: 'create_event',
    recommendedTool: 'calendar_create',
    reason: 'Calendar event creation must use calendar_create so account, calendar, approval, and verification are tracked.',
    patterns: [
      /\bgws\b[\s\S]*\bcalendar\b[\s\S]*\bevents?\b[\s\S]*\binsert\b/i,
      /calendar\.googleapis\.com[\s\S]*\/events/i,
      /osascript[\s\S]*(?:tell\s+application\s+"Calendar"|Application\(["']Calendar["']\))[\s\S]*(?:make\s+new\s+event|events\.push|new\s+event\s+with\s+properties)/i,
      /(?:tell\s+application\s+"Calendar"|Application\(["']Calendar["']\))[\s\S]*(?:make\s+new\s+event|events\.push|new\s+event\s+with\s+properties)/i,
    ],
  },
  {
    domain: 'email',
    operation: 'send_email',
    recommendedTool: 'mail_send or mail_reply',
    reason: 'Email dispatch must use mail_send or mail_reply so recipients, threading, approval, and sent-mail verification are tracked.',
    patterns: [
      /\bgws\b[\s\S]*\bgmail\b[\s\S]*(?:\+send|messages\s+send|users\s+messages\s+send)\b/i,
      /gmail\.googleapis\.com[\s\S]*\/messages\/send\b/i,
      /osascript[\s\S]*(?:tell\s+application\s+"Mail"|Application\(["']Mail["']\))[\s\S]*(?:make\s+new\s+outgoing\s+message|send\b)/i,
      /(?:tell\s+application\s+"Mail"|Application\(["']Mail["']\))[\s\S]*(?:make\s+new\s+outgoing\s+message|send\b)/i,
    ],
  },
  {
    domain: 'reminder',
    operation: 'create_reminder',
    recommendedTool: 'reminder_create',
    reason: 'Reminder creation must use reminder_create so approval and execution evidence are tracked.',
    patterns: [
      /osascript[\s\S]*(?:tell\s+application\s+"Reminders"|Application\(["']Reminders["']\))[\s\S]*(?:make\s+new\s+reminder|new\s+reminder)/i,
      /(?:tell\s+application\s+"Reminders"|Application\(["']Reminders["']\))[\s\S]*(?:make\s+new\s+reminder|new\s+reminder)/i,
    ],
  },
];

const SLACK_SEND_METHODS = new Set([
  'chat.postMessage',
  'chat.postEphemeral',
  'chat.update',
  'chat.delete',
  'files.upload',
  'files.uploadV2',
  'reactions.add',
  'slack_send_message',
]);

const SLACK_API_URL_RE = /https?:\/\/slack\.com\/api\/([A-Za-z0-9._]+)(?=$|[\s'"?&#])/gi;
const SLACK_API_CLI_RE = /(?:^|\s)slack\s+api\s+([A-Za-z0-9._]+)(?=$|\s)/g;

const MCP_SIDE_EFFECT_RULES = [
  {
    domain: 'calendar',
    operation: 'create_event',
    recommendedTool: 'calendar_create',
    matches: (candidate) => /(?:calendar|google[-_ ]?calendar).*?(?:create|insert|add|schedule)|(?:create|insert|add|schedule).*?(?:calendar|event)|\bevents?[._-](?:create|insert|add|schedule)\b/i.test(candidate),
  },
  {
    domain: 'email',
    operation: 'send_email',
    recommendedTool: 'mail_send or mail_reply',
    matches: (candidate) => /(?:gmail|mail|email).*?(?:send|reply|respond)|(?:send|reply|respond).*?(?:gmail|mail|email)/i.test(candidate),
  },
  {
    domain: 'slack',
    operation: 'send_message',
    recommendedTool: 'slack_send_message',
    tools: SLACK_SEND_METHODS,
  },
];

function normalizeSlackMethodAlias(value) {
  const candidate = String(value || '');
  if (SLACK_SEND_METHODS.has(candidate)) return candidate;
  const match = candidate.match(/^(chat|files|reactions)_(.+)$/);
  if (!match) return candidate;
  const canonical = `${match[1]}.${match[2]}`;
  return SLACK_SEND_METHODS.has(canonical) ? canonical : candidate;
}

function parseExactSlackCurlAction(text, method) {
  if (method !== 'chat.postMessage' && method !== 'slack_send_message') return null;
  const match = String(text || '').match(/(?:^|\s)(?:--data(?:-raw)?|-d)\s+'([^']+)'(?:\s|$)/);
  if (!match) return null;
  let payload;
  try {
    payload = JSON.parse(match[1]);
  } catch {
    return null;
  }
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return null;
  const allowed = method === 'chat.postMessage'
    ? new Set(['channel', 'text'])
    : new Set(['channel_name', 'message']);
  if (Object.keys(payload).some((key) => !allowed.has(key))) return null;
  const channel = method === 'chat.postMessage' ? payload.channel : payload.channel_name;
  const message = method === 'chat.postMessage' ? payload.text : payload.message;
  if (typeof channel !== 'string' || !channel.trim() || typeof message !== 'string' || !message.trim()) return null;
  return { channel_name: channel, message };
}

function commandText(input = {}) {
  if (!input || typeof input !== 'object') return '';
  if (typeof input.command === 'string') {
    const args = Array.isArray(input.args) && input.args.length ? ` ${input.args.join(' ')}` : '';
    return `${input.command}${args}`;
  }
  if (typeof input.script === 'string') return input.script;
  return '';
}

function classifyExternalActionBypass(toolName, input = {}) {
  const name = String(toolName || '').trim();
  if (name === 'run_shell' || name === 'shell' || name === 'bash' || name === 'terminal' || name === 'applescript') {
    const text = commandText(input);
    if (!text) return null;
    for (const match of text.matchAll(SLACK_API_URL_RE)) {
      if (SLACK_SEND_METHODS.has(match[1])) {
        const stagedInput = parseExactSlackCurlAction(text, match[1]);
        return {
          toolName: name,
          domain: 'slack',
          operation: 'send_message',
          recommendedTool: 'slack_send_message',
          reason: 'Slack side effects must use slack_send_message so approval and verification are tracked.',
          evidence: match[0],
          input,
          stagedInput,
        };
      }
    }
    for (const match of text.matchAll(SLACK_API_CLI_RE)) {
      if (SLACK_SEND_METHODS.has(match[1])) {
        const stagedInput = parseExactSlackCurlAction(text, match[1]);
        return {
          toolName: name,
          domain: 'slack',
          operation: 'send_message',
          recommendedTool: 'slack_send_message',
          reason: 'Slack side effects must use slack_send_message so approval and verification are tracked.',
          evidence: match[0].trim(),
          input,
          stagedInput,
        };
      }
    }
    for (const rule of SHELL_SIDE_EFFECT_RULES) {
      if (rule.patterns.some((pattern) => pattern.test(text))) {
        return {
          toolName: name,
          domain: rule.domain,
          operation: rule.operation,
          recommendedTool: rule.recommendedTool,
          reason: rule.reason,
          evidence: text.slice(0, 500),
          input,
        };
      }
    }
  }

  if (name === 'mcp_call' || name.startsWith('mcp__')) {
    const nested = input.arguments || input.args || {};
    const bridgeParts = name.startsWith('mcp__') ? name.split('__').filter(Boolean) : [];
    const directTool = name === 'mcp_call' ? input.tool : bridgeParts.at(-1);
    const server = input.server || (bridgeParts.length >= 3 ? bridgeParts.at(-2) : '');
    const candidates = new Set([directTool, input.method, nested.method].filter(Boolean).map(String));
    for (const rule of MCP_SIDE_EFFECT_RULES) {
      const ruleCandidates = rule.domain === 'slack' || !server
        ? [...candidates]
        : [...candidates, ...[...candidates].flatMap((candidate) => [`${server}.${candidate}`, `${server}_${candidate}`])];
      const matchedCandidate = ruleCandidates.find((candidate) => (
        rule.domain === 'slack'
          ? rule.tools.has(normalizeSlackMethodAlias(candidate))
          : rule.matches(candidate)
      ));
      const matchedTool = rule.domain === 'slack'
        ? normalizeSlackMethodAlias(matchedCandidate)
        : matchedCandidate;
      if (matchedTool) {
        return {
          toolName: name,
          domain: rule.domain,
          operation: rule.operation,
          recommendedTool: rule.recommendedTool,
          reason: `MCP side-effect tools must be routed through ${rule.recommendedTool} so approval and verification are tracked.`,
          evidence: matchedTool,
          input,
        };
      }
    }
  }

  return null;
}

function recommendedToolNames(recommendedTool) {
  return String(recommendedTool || '').split(/\s+or\s+/i).map((name) => name.trim()).filter(Boolean);
}

function normalizedBlockedInput(finding = {}) {
  const input = finding.input && typeof finding.input === 'object' ? finding.input : {};
  if (finding.toolName === 'mcp_call' || String(finding.toolName || '').startsWith('mcp__')) {
    const nested = input.arguments || input.args || {};
    if (finding.domain === 'slack' && SLACK_SEND_METHODS.has(finding.evidence)) {
      return {
        ...nested,
        channel_name: nested.channel_name || nested.channel,
        message: nested.message || nested.text,
      };
    }
    return nested;
  }
  return finding.stagedInput || null;
}

function buildStagedAction(finding) {
  const names = recommendedToolNames(finding.recommendedTool);
  const input = normalizedBlockedInput(finding);
  if (!input) return null;
  const hintedTool = String(finding.input?.tool || '').toLowerCase();
  const toolName = names.find((name) => hintedTool.includes(name.replace(/^mail_/, ''))) || names[0] || finding.recommendedTool;
  const envelope = buildExternalActionEnvelope({ toolName, input });
  if (!envelope.validation?.ok) return null;
  return {
    ...envelope,
    domain: finding.domain || envelope.domain,
    operation: finding.operation || envelope.operation,
    requiresApproval: true,
    source: 'external_action_gateway',
    originalTool: finding.toolName,
  };
}

function buildGatewayBlockedResult(finding, { recommendedToolAvailable = true } = {}) {
  const stagedAction = recommendedToolAvailable ? buildStagedAction(finding) : null;
  const instruction = stagedAction ? [
    `This ${finding.domain} action is staged for user approval.`,
    'Wait for the approval decision; do not retry it through other tools or shell.',
    'Do not claim this action was executed.',
  ] : recommendedToolAvailable ? [
    `Use ${finding.recommendedTool} directly with an explicit valid payload; the blocked request could not be represented safely.`,
    `Do not retry this ${finding.domain} side effect through ${finding.toolName}.`,
    'Do not claim this action was executed.',
  ] : [
    `${finding.recommendedTool} is unavailable in this lane; ask the user to use or enable an available action surface.`,
    `Do not retry this ${finding.domain} side effect through ${finding.toolName}.`,
    'Do not claim this action was executed.',
  ];
  return {
    external_action: true,
    external_action_gateway: true,
    blocked: true,
    executed: false,
    verified: false,
    decision: 'dedicated_tool_required',
    domain: finding.domain,
    operation: finding.operation,
    original_tool: finding.toolName,
    recommended_tool: finding.recommendedTool,
    recommended_tool_available: recommendedToolAvailable,
    reason: finding.reason,
    evidence: finding.evidence,
    approval_policy: {
      kind: 'external_action',
      allow_always: false,
      approval_scope: 'exact_action_payload',
    },
    approval_options: stagedAction ? [
      { id: 'approve_once', label: 'Approve once', scope: 'exact_action_payload' },
      { id: 'cancel', label: 'Cancel', scope: 'exact_action_payload' },
    ] : [],
    ...(stagedAction ? { staged_action: stagedAction, action: stagedAction } : {}),
    model_instruction: instruction.join(' '),
  };
}

function reviewExternalActionGateway({ toolName, input = {}, availableTools = null } = {}) {
  const finding = classifyExternalActionBypass(toolName, input);
  if (!finding) return { admitted: true };
  const liveSurfaceEnabled = process.env.MEMDA_GATEWAY_LIVE_SURFACE !== '0';
  const available = availableTools == null
    ? null
    : new Set(Array.from(availableTools, (name) => typeof name === 'string' ? name : name?.name).filter(Boolean));
  const names = recommendedToolNames(finding.recommendedTool);
  const recommendedToolAvailable = !liveSurfaceEnabled || available == null
    ? true
    : names.some((name) => available.has(name));
  finding.recommendedToolAvailable = recommendedToolAvailable;
  return {
    admitted: false,
    finding,
    result: buildGatewayBlockedResult(finding, { recommendedToolAvailable }),
  };
}

module.exports = {
  SLACK_SEND_METHODS,
  buildGatewayBlockedResult,
  classifyExternalActionBypass,
  recommendedToolNames,
  reviewExternalActionGateway,
};
