'use strict';

const { textFromContent } = require('./model-message');

const STEERING_REMINDER_PREFIX = '<system-reminder>The user sent the following message while you were working. Address it and continue with your tasks:';
const STEERING_REMINDER_SUFFIX = '</system-reminder>';

class InputQueue {
  constructor({ now = () => Date.now(), maxItems = 100 } = {}) {
    this.now = now;
    this.maxItems = Math.max(1, Number(maxItems) || 100);
    this.items = [];
    this.listeners = new Set();
    this.seenDeliveryIds = new Set();
    this.deliveryOrder = [];
    this.revision = 0;
  }

  push(item = {}) {
    const normalized = normalizeInputItem(item, this.now());
    if (!normalized) return null;
    const deliveryId = String(normalized.deliveryId || '').trim();
    if (deliveryId && this.seenDeliveryIds.has(deliveryId)) return null;
    if (deliveryId) {
      this.seenDeliveryIds.add(deliveryId);
      this.deliveryOrder.push(deliveryId);
      const cap = this.maxItems * 4;
      while (this.deliveryOrder.length > cap) {
        this.seenDeliveryIds.delete(this.deliveryOrder.shift());
      }
    }
    this.items.push(normalized);
    this.revision += 1;
    if (this.items.length > this.maxItems) this.items.splice(0, this.items.length - this.maxItems);
    for (const listener of this.listeners) {
      try { listener(normalized); } catch {}
    }
    return normalized;
  }

  drain({ includeStop = true } = {}) {
    const drained = includeStop ? this.items : this.items.filter((item) => item.source !== 'stop');
    this.items = includeStop ? [] : this.items.filter((item) => item.source === 'stop');
    if (drained.length) this.revision += 1;
    return drained;
  }

  drainSteering() {
    return this.drain({ includeStop: false });
  }

  drainSource(source) {
    const wanted = String(source || '');
    const drained = this.items.filter((item) => item.source === wanted);
    this.items = this.items.filter((item) => item.source !== wanted);
    if (drained.length) this.revision += 1;
    return drained;
  }

  onPush(listener) {
    if (typeof listener !== 'function') return () => {};
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  clear() {
    const count = this.items.length;
    this.items = [];
    this.revision += 1;
    return count;
  }

  get hasPending() {
    return this.items.length > 0;
  }

  get size() {
    return this.items.length;
  }
}

function normalizeInputItem(item, queuedAt) {
  if (typeof item === 'string') item = { text: item };
  if (!item || typeof item !== 'object') return null;
  const source = String(item.source || 'user').trim() || 'user';
  const text = textFromContent(item.text ?? item.content ?? item.message ?? '').trim();
  if (!text && source !== 'stop') return null;
  return {
    ...item,
    text,
    source,
    images: Array.isArray(item.images) ? item.images : [],
    queuedAt,
  };
}

function steeringReminderText(item = {}) {
  const text = textFromContent(item.text ?? item.content ?? item.message ?? '').trim();
  return `${STEERING_REMINDER_PREFIX}\n${text}\n${STEERING_REMINDER_SUFFIX}`;
}

function inputItemToMessage(item = {}) {
  if (item.source === 'stop') return null;
  return {
    role: 'user',
    content: steeringReminderText(item),
    _memdaSynthetic: 'steering-input',
    _memdaSource: item.source || 'user',
    _memdaQueuedAt: item.queuedAt || null,
  };
}

async function drainInputQueueIntoMessages(inputQueue, messages, {
  hooks = null,
  sessionId = '',
  cwd = '',
  mode = '',
} = {}) {
  if (!inputQueue?.hasPending || !Array.isArray(messages)) return { injected: 0, stopRequested: false };
  const items = inputQueue.drain();
  return injectInputItemsIntoMessages(items, messages, { hooks, sessionId, cwd, mode });
}

async function injectInputItemsIntoMessages(items, messages, {
  hooks = null,
  sessionId = '',
  cwd = '',
  mode = '',
} = {}) {
  if (!Array.isArray(items) || !Array.isArray(messages)) return { injected: 0, stopRequested: false };
  let injected = 0;
  let stopRequested = false;
  for (const item of items) {
    if (item.source === 'stop') {
      stopRequested = true;
      continue;
    }
    let next = item;
    if (hooks?.run) {
      const verdict = await hooks.run('user_prompt_submit', {
        sessionId,
        cwd,
        mode,
        text: item.text,
        source: item.source,
        queuedAt: item.queuedAt,
      });
      if (verdict?.decision === 'block') continue;
      if (typeof verdict?.updatedInput === 'string') next = { ...item, text: verdict.updatedInput };
      else if (verdict?.updatedInput && typeof verdict.updatedInput === 'object') next = { ...item, ...verdict.updatedInput };
    }
    const message = inputItemToMessage(next);
    if (message) {
      messages.push(message);
      injected += 1;
    }
  }
  return { injected, stopRequested };
}

module.exports = {
  InputQueue,
  normalizeInputItem,
  steeringReminderText,
  inputItemToMessage,
  drainInputQueueIntoMessages,
  injectInputItemsIntoMessages,
  STEERING_REMINDER_PREFIX,
  STEERING_REMINDER_SUFFIX,
};
