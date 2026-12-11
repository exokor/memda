'use strict';

const MAX_TARGETS = 16;
const MAX_TARGET_PATH_CHARS = 512;
const MAX_REQUIREMENT_TEXT_CHARS = 16_384;
const LOCAL_POLICIES = new Set(['artifact', 'read_evidence']);
const MUTATION_OPERATIONS = ['create', 'modify', 'delete'];
const KNOWN_BASENAMES = new Set(['makefile', 'dockerfile', 'readme', 'license', 'changelog']);
const WINDOWS_RESERVED = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\..*)?$/i;
const INVALID_PORTABLE_CHARS = /[<>:"|?*]/;
const NEGATED_ACTION = /\b(?:do\s+not|don't|dont|never|avoid|not\s+to)\s+(?:fix|edit|modify|update|create|write|delete|remove|read|inspect|summarize)\b/i;

function targetError(message) {
  return new TypeError(`targetPaths ${message}`);
}

function normalizeTargetPath(value, index) {
  if (typeof value !== 'string') throw targetError(`[${index}] must be a string`);
  let path = value.trim().replace(/\\/g, '/');
  if (!path) throw targetError(`[${index}] must not be empty`);
  if (path.length > MAX_TARGET_PATH_CHARS) throw targetError(`[${index}] exceeds ${MAX_TARGET_PATH_CHARS} characters`);
  if (/[\u0000-\u001f\u007f\ufffd]/u.test(path)) throw targetError(`[${index}] contains an unsafe character`);
  if (path.startsWith('/') || /^[A-Za-z]:/.test(path)) throw targetError(`[${index}] must be relative`);
  if (INVALID_PORTABLE_CHARS.test(path)) throw targetError(`[${index}] contains a non-portable character`);
  while (path.startsWith('./')) path = path.slice(2);
  if (!path || path.length > MAX_TARGET_PATH_CHARS) throw targetError(`[${index}] must be a bounded relative path`);
  if (path.startsWith('/') || /^[A-Za-z]:/.test(path)) throw targetError(`[${index}] must remain relative after normalization`);
  const segments = path.split('/');
  if (segments.some((segment) => !segment || segment === '.' || segment === '..')) {
    throw targetError(`[${index}] contains an empty, dot, or traversal segment`);
  }
  if (segments.some((segment) => segment.endsWith('.') || segment.endsWith(' ') || WINDOWS_RESERVED.test(segment))) {
    throw targetError(`[${index}] contains a non-portable path segment`);
  }
  return path;
}

function normalizeTargetPaths(paths) {
  if (!Array.isArray(paths) || paths.length < 1 || paths.length > MAX_TARGETS) {
    throw targetError(`must contain 1..${MAX_TARGETS} paths`);
  }
  const normalized = paths.map(normalizeTargetPath);
  const unique = new Set(normalized.map((path) => path.toLowerCase()));
  if (unique.size !== normalized.length) throw targetError('must not contain duplicate normalized paths');
  return Object.freeze(normalized);
}

function unresolved() {
  return Object.freeze({
    resolved: false,
    paths: Object.freeze([]),
    reason: 'requirement_targets_unresolved',
  });
}

function isFileLike(value) {
  const base = value.split(/[\\/]/).at(-1) || '';
  return /\.[A-Za-z0-9_-]+$/.test(base) || KNOWN_BASENAMES.has(base.toLowerCase());
}

function fileMentions(text) {
  const mentions = [];
  const quoted = /`([^`\r\n]+)`|"([^"\r\n]+)"|'([^'\r\n]+)'/g;
  for (let match = quoted.exec(text); match; match = quoted.exec(text)) {
    const value = match[1] || match[2] || match[3];
    if (isFileLike(value) || /[\\/]/.test(value)) {
      mentions.push({ value, index: match.index, end: match.index + match[0].length });
    }
  }

  const patterns = [
    /(?<![A-Za-z0-9_.-])(?:\.{1,2}[\\/])?(?:[A-Za-z0-9_.-]+[\\/])*[A-Za-z0-9_.-]+\.[A-Za-z0-9_-]+(?![A-Za-z0-9_-])/g,
    /(?<![A-Za-z0-9_.-])(?:\.{1,2}[\\/])?(?:[A-Za-z0-9_.-]+[\\/])+(?:Makefile|Dockerfile|README|LICENSE|CHANGELOG)(?![A-Za-z0-9_.-])/gi,
    /(?<![A-Za-z0-9_.-])(?:Makefile|Dockerfile|README|LICENSE|CHANGELOG)(?![A-Za-z0-9_.-])/gi,
  ];
  for (const pattern of patterns) {
    for (let match = pattern.exec(text); match; match = pattern.exec(text)) {
      mentions.push({ value: match[0], index: match.index, end: match.index + match[0].length });
    }
  }
  const uniqueSpans = [];
  for (const mention of mentions.sort((left, right) => left.index - right.index || right.end - left.end)) {
    if (uniqueSpans.some((existing) => mention.index >= existing.index && mention.end <= existing.end)) continue;
    uniqueSpans.push(mention);
  }
  return uniqueSpans;
}

function operationsIn(text) {
  const matches = [];
  const verbs = /\b(fix|edit|modify|update|create|write|delete|remove|read|inspect|summarize)\b/gi;
  for (let match = verbs.exec(text); match; match = verbs.exec(text)) {
    const verb = match[0].toLowerCase();
    let operations;
    if (verb === 'create') operations = ['create'];
    else if (verb === 'delete' || verb === 'remove') operations = ['delete'];
    else if (['fix', 'write'].includes(verb)) operations = ['create', 'modify'];
    else if (['edit', 'modify', 'update'].includes(verb)) operations = ['modify'];
    else operations = ['read'];
    matches.push({ verb, operations, index: match.index });
  }
  return matches;
}

function uniqueMentionPaths(mentions) {
  const paths = [];
  const seen = new Set();
  for (const mention of mentions) {
    const [path] = normalizeTargetPaths([mention.value]);
    const key = path.toLowerCase();
    if (!seen.has(key)) { seen.add(key); paths.push(path); }
  }
  return normalizeTargetPaths(paths);
}

function maskMentionSpans(text, mentions) {
  const characters = text.split('');
  for (const mention of mentions) {
    for (let index = mention.index; index < mention.end; index += 1) {
      if (!/\s/.test(characters[index])) characters[index] = ' ';
    }
  }
  return characters.join('');
}

function clearTargetList(text, mentions) {
  for (let index = 1; index < mentions.length; index += 1) {
    const separator = text.slice(mentions[index - 1].end, mentions[index].index);
    if (!/^\s*(?:(?:,\s*(?:and\s*)?)|(?:and\s*))+$/i.test(separator)) return false;
  }
  return true;
}

function resolveRequirementTargets(requirement) {
  if (!requirement || typeof requirement !== 'object' || Array.isArray(requirement)) return unresolved();
  if (!LOCAL_POLICIES.has(requirement.proofPolicy)) return unresolved();
  if (!['user', 'user_steering'].includes(requirement.source)) return unresolved();
  if (requirement.status != null && requirement.status !== 'current') return unresolved();
  const text = requirement.text;
  if (typeof text !== 'string' || text.length === 0 || text.length > MAX_REQUIREMENT_TEXT_CHARS) return unresolved();
  if (/[\u0000\ufffd]/u.test(text) || /\b(?:https?|ftp|file):\/\//i.test(text)) return unresolved();
  if (/(?:^|\s)\\\\[^\\\s]/m.test(text)) return unresolved();
  if (/\b(?:[A-Za-z0-9-]+\.)+(?:com|org|net|edu|gov|io|dev|app|co|ai)(?:\/[^\s,;)]*)?/i.test(text)) return unresolved();
  if (/(?:^|\s)(?:\/|[A-Za-z]:[\\/])[^\s,;)]*/m.test(text)) return unresolved();

  const mentions = fileMentions(text);
  const semanticText = maskMentionSpans(text, mentions);
  if (NEGATED_ACTION.test(semanticText) || /\bwww\./i.test(semanticText)) return unresolved();
  if (mentions.length && /\b(?:based\s+on|using|see|from|refer\s+to)\b/i.test(semanticText)) return unresolved();
  if (mentions.length && /\b(?:such\s+as|including|for\s+example|e\.g\.|etc\.?|and\s+others?)\b/i.test(semanticText)) return unresolved();
  const explicitPaths = Object.hasOwn(requirement, 'targetPaths');
  let paths;
  if (explicitPaths) {
    try { paths = normalizeTargetPaths(requirement.targetPaths); }
    catch { return unresolved(); }
    if (mentions.length) {
      let mentionedPaths;
      try { mentionedPaths = uniqueMentionPaths(mentions); }
      catch { return unresolved(); }
      const explicitKeys = new Set(paths.map((path) => path.toLowerCase()));
      if (mentionedPaths.some((path) => !explicitKeys.has(path.toLowerCase()))) return unresolved();
    }
  } else {
    if (!mentions.length) return unresolved();
    try {
      paths = uniqueMentionPaths(mentions);
    } catch { return unresolved(); }
  }

  const verbs = operationsIn(semanticText);
  if (mentions.length && verbs.some((verb) => verb.index > mentions[0].index)) return unresolved();
  if (mentions.length > 1 && !clearTargetList(text, mentions)) return unresolved();
  const operationSets = new Set(verbs.map((item) => item.operations.join(',')));
  if (operationSets.size > 1) return unresolved();

  const allowedByPolicy = requirement.proofPolicy === 'artifact' ? MUTATION_OPERATIONS : ['read'];
  const allowedOperations = verbs.length
    ? [...new Set(verbs.flatMap((item) => item.operations))]
    : (explicitPaths ? allowedByPolicy : []);
  if (!allowedOperations.length || allowedOperations.some((operation) => !allowedByPolicy.includes(operation))) return unresolved();
  return Object.freeze({
    resolved: true,
    paths,
    allowedOperations: Object.freeze(allowedOperations.sort((left, right) => allowedByPolicy.indexOf(left) - allowedByPolicy.indexOf(right))),
  });
}

module.exports = { normalizeTargetPaths, resolveRequirementTargets };
