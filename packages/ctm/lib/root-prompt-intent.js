'use strict';

const crypto = require('node:crypto');
const { types: utilTypes } = require('node:util');
const {
  normalizeSubmissionSource,
  validateSubmission,
} = require('./prompt-submission-contract');

const INTENT_DOMAIN = 'ctm-root-prompt-intent\u0000v1\u0000';
const INTENT_VERSION = 1;
const capturedIntents = new WeakMap();
const INVALID_CODE = 'root_prompt_intent_invalid';

function invalid() {
  const error = new Error('Root prompt intent is invalid');
  error.code = INVALID_CODE;
  return error;
}

function readOwnDataProperty(value, key, fallback) {
  const descriptor = Object.getOwnPropertyDescriptor(value, key);
  if (!descriptor) return fallback;
  if (!descriptor.enumerable || !Object.prototype.hasOwnProperty.call(descriptor, 'value')) throw invalid();
  return descriptor.value;
}

function requirePlainInput(value) {
  if (!value || typeof value !== 'object' || utilTypes.isProxy(value)) throw invalid();
  const prototype = Object.getPrototypeOf(value);
  if (prototype !== Object.prototype && prototype !== null) throw invalid();
}

function legacyJsonString(value) {
  if (!value) return '';
  if (typeof value === 'string' || typeof value === 'boolean' || typeof value === 'number') return String(value);
  if (!value || typeof value !== 'object') throw invalid();
  return String(cloneJsonIterative(value, { allowNonFiniteNumbers: true }));
}

function isWellFormedUtf16(value) {
  for (let index = 0; index < value.length; index += 1) {
    const unit = value.charCodeAt(index);
    if (unit >= 0xd800 && unit <= 0xdbff) {
      const low = value.charCodeAt(index + 1);
      if (!(low >= 0xdc00 && low <= 0xdfff)) return false;
      index += 1;
    } else if (unit >= 0xdc00 && unit <= 0xdfff) {
      return false;
    }
  }
  return true;
}

function defineDataProperty(target, key, value) {
  Object.defineProperty(target, key, {
    configurable: true,
    enumerable: true,
    value,
    writable: true,
  });
}

function jsonContainerFrame(source, seen) {
  if (utilTypes.isProxy(source) || seen.has(source)) throw invalid();
  seen.add(source);

  if (Array.isArray(source)) {
    if (Object.getPrototypeOf(source) !== Array.prototype) throw invalid();
    const lengthDescriptor = Object.getOwnPropertyDescriptor(source, 'length');
    if (!lengthDescriptor || !Object.prototype.hasOwnProperty.call(lengthDescriptor, 'value')
        || lengthDescriptor.enumerable || lengthDescriptor.configurable || !lengthDescriptor.writable
        || lengthDescriptor.value !== source.length) throw invalid();
    const keys = Reflect.ownKeys(source);
    if (keys.length !== source.length + 1) throw invalid();
    if (keys.some((key) => key !== 'length'
      && !(typeof key === 'string' && /^(0|[1-9]\d*)$/u.test(key) && Number(key) < source.length))) throw invalid();
    return { source, target: new Array(source.length), index: 0, array: true };
  }

  const prototype = Object.getPrototypeOf(source);
  if (prototype !== Object.prototype && prototype !== null) throw invalid();
  const keys = Reflect.ownKeys(source);
  if (keys.some((key) => typeof key !== 'string')) throw invalid();
  keys.sort();
  return { source, target: {}, keys, index: 0, array: false };
}

function cloneJsonIterative(value, { allowNonFiniteNumbers = false } = {}) {
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return value;
  if (typeof value === 'number') {
    if (!Number.isFinite(value) && !allowNonFiniteNumbers) throw invalid();
    return value;
  }
  if (!value || typeof value !== 'object') throw invalid();

  const seen = new WeakSet();
  const rootFrame = jsonContainerFrame(value, seen);
  const root = rootFrame.target;
  const stack = [rootFrame];
  while (stack.length > 0) {
    const frame = stack[stack.length - 1];
    const length = frame.array ? frame.source.length : frame.keys.length;
    if (frame.index >= length) {
      stack.pop();
      continue;
    }

    const key = frame.array ? String(frame.index) : frame.keys[frame.index];
    const descriptor = Object.getOwnPropertyDescriptor(frame.source, key);
    if (!descriptor || !descriptor.enumerable || !Object.prototype.hasOwnProperty.call(descriptor, 'value')) throw invalid();
    frame.index += 1;
    const childValue = descriptor.value;
    let child = childValue;
    if (childValue === null || typeof childValue === 'string' || typeof childValue === 'boolean') {
      // JSON scalar already has the required type.
    } else if (typeof childValue === 'number') {
      if (!Number.isFinite(childValue) && !allowNonFiniteNumbers) throw invalid();
    } else if (childValue && typeof childValue === 'object') {
      const childFrame = jsonContainerFrame(childValue, seen);
      child = childFrame.target;
      if (frame.array) frame.target[Number(key)] = child;
      else defineDataProperty(frame.target, key, child);
      stack.push(childFrame);
      continue;
    } else {
      throw invalid();
    }

    if (frame.array) frame.target[Number(key)] = child;
    else defineDataProperty(frame.target, key, child);
  }
  return root;
}

function freezeIterative(root) {
  if (!root || typeof root !== 'object') return root;
  const stack = [{ value: root, index: 0, keys: null, array: Array.isArray(root) }];
  while (stack.length > 0) {
    const frame = stack[stack.length - 1];
    const value = frame.value;
    if (frame.array) {
      if (frame.index < value.length) {
        const child = value[frame.index];
        frame.index += 1;
        if (child && typeof child === 'object') stack.push({ value: child, index: 0, keys: null, array: Array.isArray(child) });
      } else {
        Object.freeze(value);
        stack.pop();
      }
    } else {
      if (frame.keys === null) frame.keys = Object.keys(value);
      if (frame.index < frame.keys.length) {
        const child = value[frame.keys[frame.index]];
        frame.index += 1;
        if (child && typeof child === 'object') stack.push({ value: child, index: 0, keys: null, array: Array.isArray(child) });
      } else {
        Object.freeze(value);
        stack.pop();
      }
    }
  }
  return root;
}

function updateCanonicalJsonIterative(hash, root) {
  const stack = [{ kind: 'value', value: root }];
  while (stack.length > 0) {
    const item = stack.pop();
    if (item.kind === 'array') {
      if (item.index >= item.value.length) {
        hash.update(']');
        continue;
      }
      if (item.index > 0) hash.update(',');
      const child = item.value[item.index];
      item.index += 1;
      stack.push(item);
      stack.push({ kind: 'value', value: child });
      continue;
    }
    if (item.kind === 'object') {
      if (item.index >= item.keys.length) {
        hash.update('}');
        continue;
      }
      if (item.index > 0) hash.update(',');
      const key = item.keys[item.index];
      item.index += 1;
      hash.update(JSON.stringify(key)).update(':');
      stack.push(item);
      stack.push({ kind: 'value', value: item.value[key] });
      continue;
    }

    const value = item.value;
    if (value === null) hash.update('null');
    else if (typeof value === 'string') hash.update(JSON.stringify(value));
    else if (typeof value === 'boolean') hash.update(value ? 'true' : 'false');
    else if (typeof value === 'number') {
      if (!Number.isFinite(value)) throw invalid();
      hash.update(JSON.stringify(value));
    } else if (Array.isArray(value)) {
      hash.update('[');
      stack.push({ kind: 'array', value, index: 0 });
    } else if (value && typeof value === 'object') {
      const keys = Object.keys(value).sort();
      hash.update('{');
      stack.push({ kind: 'object', value, keys, index: 0 });
    } else {
      throw invalid();
    }
  }
}

function captureRootPromptIntent(input, options = {}) {
  try {
    requirePlainInput(input);
    if (options == null) options = {};
    requirePlainInput(options);

    const sessionValue = readOwnDataProperty(input, 'sessionId', undefined);
    const sessionId = legacyJsonString(sessionValue).trim();
    if (sessionId.length > 160 || !isWellFormedUtf16(sessionId)
        || /[\u0000-\u001f\u007f]/u.test(sessionId)) throw invalid();

    const textValue = readOwnDataProperty(input, 'text', undefined);
    const text = legacyJsonString(textValue);
    const maxPromptBytes = readOwnDataProperty(options, 'maxPromptBytes', undefined);
    if (maxPromptBytes != null && (typeof maxPromptBytes === 'object' || typeof maxPromptBytes === 'function')) throw invalid();
    const validation = validateSubmission(text, { maxBytes: maxPromptBytes });
    if (!validation.ok) {
      const error = new Error(validation.message);
      error.code = validation.code;
      throw error;
    }

    const sourceValue = readOwnDataProperty(input, 'source', undefined);
    const source = normalizeSubmissionSource(legacyJsonString(sourceValue));
    const attachmentValue = readOwnDataProperty(input, 'attachments', undefined);
    const attachments = Array.isArray(attachmentValue) ? cloneJsonIterative(attachmentValue) : [];
    const canonicalIntent = [INTENT_VERSION, sessionId, source, validation.data, attachments];
    const hash = crypto.createHash('sha256').update(INTENT_DOMAIN, 'utf8');
    updateCanonicalJsonIterative(hash, canonicalIntent);
    const intentHash = hash.digest('hex');

    freezeIterative(attachments);
    const captured = Object.freeze({
      sessionId,
      text: validation.data,
      attachments,
      source,
      textBytes: validation.bytes,
    });
    const body = Object.freeze({
      session_id: sessionId,
      intent_version: INTENT_VERSION,
      intent_hash: intentHash,
    });
    const handle = Object.freeze({ body });
    capturedIntents.set(handle, captured);
    return handle;
  } catch (error) {
    if (error?.code === INVALID_CODE || error?.code === 'message_required' || error?.code === 'prompt_too_large') throw error;
    throw invalid();
  }
}

function getCapturedRootPromptIntent(handle) {
  if (!handle || typeof handle !== 'object' || utilTypes.isProxy(handle)) return null;
  return capturedIntents.get(handle) || null;
}

module.exports = {
  captureRootPromptIntent,
  getCapturedRootPromptIntent,
};
