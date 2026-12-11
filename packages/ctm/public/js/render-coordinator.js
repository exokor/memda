(function (root, factory) {
  const mainThreadBudget = root?.CTMMainThreadBudget
    || (typeof module === 'object' && module.exports ? require('./main-thread-budget') : null);
  const api = factory(root || globalThis, mainThreadBudget);
  if (typeof module === 'object' && module.exports) module.exports = api;
  if (root) root.CTMRenderCoordinator = api;
})(typeof window !== 'undefined' ? window : globalThis, function (root, mainThreadBudget) {
  'use strict';

  const DEFAULT_BUDGET_MS = 8;
  const MAX_PENDING_RECORDS = 800;

  function deferredTask() {
    return mainThreadBudget.ctmYield();
  }

  function cleanId(value) {
    const id = String(value == null ? '' : value).trim();
    return id || '';
  }

  function recordKey(event, revision) {
    const messageId = cleanId(event?.id || event?.messageId || event?.data?.id || event?.data?.messageId);
    if (messageId) return `message:${messageId}`;
    const parentUuid = cleanId(event?.parentUuid || event?.data?.parentUuid);
    if (parentUuid) return `parent:${parentUuid}`;
    const turnId = cleanId(event?.turnId || event?.data?.turnId);
    if (turnId) return `turn:${turnId}`;
    return `revision:${revision}`;
  }

  class RenderCoordinator {
    constructor(options = {}) {
      this.sessionId = cleanId(options.sessionId);
      this.budgetMs = Math.min(DEFAULT_BUDGET_MS, Math.max(1, Number(options.budgetMs) || DEFAULT_BUDGET_MS));
      this.maxPendingRecords = Math.max(1, Number(options.maxPendingRecords) || MAX_PENDING_RECORDS);
      this.now = typeof options.now === 'function' ? options.now : () => (root.performance?.now ? root.performance.now() : Date.now());
      this.yieldTask = typeof options.yieldTask === 'function' ? options.yieldTask : deferredTask;
      this.isVisible = typeof options.isVisible === 'function' ? options.isVisible : () => true;
      this.commit = typeof options.commit === 'function' ? options.commit : () => {};
      this.beforeCommit = typeof options.beforeCommit === 'function' ? options.beforeCommit : null;
      this.afterCommit = typeof options.afterCommit === 'function' ? options.afterCommit : null;
      this.onSpan = typeof options.onSpan === 'function' ? options.onSpan : null;
      this.revision = 0;
      this.records = new Map();
      this.dirty = new Set();
      this.messageNodes = new Map();
      this.parentNodes = new Map();
      this.turnNodes = new Map();
      this.controlNodes = new Map();
      this.renderedTurns = new Set();
      this._visible = options.visible !== false;
      this._controller = new AbortController();
      this._workPromise = null;
      this._disposed = false;
    }

    setVisible(visible) {
      if (this._disposed) return;
      this._visible = !!visible;
      if (this._visible && this.dirty.size) this._schedule();
    }

    invalidate() {
      if (this._disposed) return this.revision;
      this.revision += 1;
      this._controller.abort();
      this._controller = new AbortController();
      for (const key of this.records.keys()) this.dirty.add(key);
      if (this._canRender()) this._schedule();
      return this.revision;
    }

    update(event, metadata = {}) {
      if (this._disposed) return this.revision;
      this.revision += 1;
      this._controller.abort();
      this._controller = new AbortController();
      const key = recordKey(event, this.revision);
      // Refresh insertion order so the cap retains the most recently updated
      // identities, not merely the most recently created identities.
      this.records.delete(key);
      this.records.set(key, { key, event, metadata, revision: this.revision });
      this.dirty.add(key);
      while (this.records.size > this.maxPendingRecords) {
        const oldestKey = this.records.keys().next().value;
        this.records.delete(oldestKey);
        this.dirty.delete(oldestKey);
      }
      if (this._canRender()) this._schedule();
      return this.revision;
    }

    remove(key) {
      if (this._disposed) return;
      const normalized = cleanId(key);
      if (!normalized) return;
      this.revision += 1;
      this._controller.abort();
      this._controller = new AbortController();
      this.records.delete(normalized);
      this.dirty.delete(normalized);
    }

    _canRender() {
      return !this._disposed && this._visible && this.isVisible();
    }

    _schedule() {
      if (this._workPromise || !this._canRender() || !this.dirty.size) return;
      this._workPromise = Promise.resolve()
        .then(() => this._run())
        .finally(() => {
          this._workPromise = null;
          if (this._canRender() && this.dirty.size) this._schedule();
        });
    }

    async _run() {
      const revision = this.revision;
      const controller = this._controller;
      const signal = controller.signal;
      const keys = Array.from(this.dirty);
      for (const key of keys) this.dirty.delete(key);

      // Never begin a render in the same task that accepted a stream burst. This
      // also gives a newer revision a chance to cancel the pending reconciliation.
      await this.yieldTask();
      if (signal.aborted || revision !== this.revision || !this._canRender()) {
        for (const key of keys) if (this.records.has(key)) this.dirty.add(key);
        return;
      }

      let sliceStartedAt = this.now();
      const spanStart = this.now();
      let phase = null;
      try {
        if (this.beforeCommit) phase = await this.beforeCommit({ revision, signal, keys, coordinator: this });
        for (const key of keys) {
          if (signal.aborted || revision !== this.revision || !this._canRender()) {
            if (this.records.has(key)) this.dirty.add(key);
            continue;
          }
          const record = this.records.get(key);
          if (!record) continue;
          await this.commit(record, { revision, signal, coordinator: this, phase });
          if (signal.aborted || revision !== this.revision) {
            if (this.records.get(key) === record) this.dirty.add(key);
            continue;
          }
          if (this.records.get(key) === record) {
            this.records.delete(key);
          }
          if ((this.now() - sliceStartedAt) >= this.budgetMs) {
            this._span('render.cooperative_yield', sliceStartedAt, { revision });
            await this.yieldTask();
            sliceStartedAt = this.now();
          }
        }
        if (!signal.aborted && revision === this.revision && this.afterCommit) {
          await this.afterCommit({ revision, signal, keys, coordinator: this, phase });
        }
      } finally {
        this._span('render.event_apply', spanStart, { revision, count: keys.length });
      }
    }

    async flush() {
      if (this._disposed) return;
      while (this._workPromise) await this._workPromise;
      if (this._canRender() && this.dirty.size) {
        this._schedule();
        return this.flush();
      }
    }

    _span(name, startedAt, metadata) {
      if (this.onSpan) this.onSpan(name, startedAt, metadata || {});
    }

    dispose() {
      if (this._disposed) return;
      this._disposed = true;
      this.revision += 1;
      this._controller.abort();
      this.records.clear();
      this.dirty.clear();
      this.messageNodes.clear();
      this.parentNodes.clear();
      this.turnNodes.clear();
      this.controlNodes.clear();
      this.renderedTurns.clear();
      this.anchorNode = null;
      this.container = null;
    }

    indexNode(node) {
      if (!node || !node.dataset) return node;
      const messageId = cleanId(node.dataset.messageId);
      const parentUuid = cleanId(node.dataset.parentUuid);
      const turnId = cleanId(node.dataset.turnId);
      if (messageId) this.messageNodes.set(messageId, node);
      if (parentUuid) this.parentNodes.set(parentUuid, node);
      if (turnId) this.turnNodes.set(turnId, node);
      return node;
    }

    indexSubtree(node) {
      if (!node) return node;
      this.indexNode(node);
      for (const child of Array.from(node.children || [])) this.indexSubtree(child);
      return node;
    }

    unindexNode(node) {
      if (!node || !node.dataset) return;
      const remove = (map, value) => { if (value && map.get(value) === node) map.delete(value); };
      remove(this.messageNodes, cleanId(node.dataset.messageId));
      remove(this.parentNodes, cleanId(node.dataset.parentUuid));
      remove(this.turnNodes, cleanId(node.dataset.turnId));
    }

    unindexSubtree(node) {
      if (!node) return;
      this.unindexNode(node);
      for (const child of Array.from(node.children || [])) this.unindexSubtree(child);
    }

    reindexContainer(container) {
      this.messageNodes.clear();
      this.parentNodes.clear();
      this.turnNodes.clear();
      this.indexSubtree(container);
    }

    setRenderedTurns(turns) {
      this.renderedTurns = new Set(Array.from(turns || []).filter(Boolean));
      return this.renderedTurnCount;
    }

    trackRenderedTurn(turn) {
      if (turn) this.renderedTurns.add(turn);
      return this.renderedTurnCount;
    }

    untrackRenderedTurn(turn) {
      if (turn) this.renderedTurns.delete(turn);
      return this.renderedTurnCount;
    }

    get renderedTurnCount() {
      return this.renderedTurns.size;
    }

    renderedTurnNodes() {
      return Array.from(this.renderedTurns);
    }

    findNode(identity = {}) {
      const messageId = cleanId(identity.messageId || identity.id);
      if (messageId && this.messageNodes.has(messageId)) return this.messageNodes.get(messageId);
      const parentUuid = cleanId(identity.parentUuid);
      if (parentUuid && this.parentNodes.has(parentUuid)) return this.parentNodes.get(parentUuid);
      const turnId = cleanId(identity.turnId);
      if (turnId && this.turnNodes.has(turnId)) return this.turnNodes.get(turnId);
      return null;
    }

    setControl(name, node) {
      const key = cleanId(name);
      if (key && node) this.controlNodes.set(key, node);
      return node;
    }

    findControl(name) {
      return this.controlNodes.get(cleanId(name)) || null;
    }

  }

  return { DEFAULT_BUDGET_MS, MAX_PENDING_RECORDS, RenderCoordinator, deferredTask, recordKey };
});
