'use strict';

/**
 * Simplified in-memory "brain" for benchmark results.
 * No SQLite — just objects in memory.
 */
class Brain {
  constructor() {
    this.results = [];
    this.metadata = new Map();
  }

  /**
   * Insert a benchmark result.
   * @param {object} result - { benchmarkId, model, scores, timestamp }
   * @returns {object} the stored result with an auto-generated id
   */
  insert(result) {
    const entry = {
      id: this.results.length + 1,
      benchmarkId: result.benchmarkId,
      model: result.model || 'unknown',
      scores: result.scores || {},
      timestamp: result.timestamp || Date.now(),
      raw: result.raw || null,
    };
    this.results.push(entry);
    return entry;
  }

  /**
   * Query results with optional filters.
   * @param {object} [filters] - { model, benchmarkId, minScore, limit }
   * @returns {object[]} matching results
   */
  query(filters = {}) {
    let out = [...this.results];

    if (filters.model) {
      out = out.filter(r => r.model === filters.model);
    }
    if (filters.benchmarkId) {
      out = out.filter(r => r.benchmarkId === filters.benchmarkId);
    }
    if (typeof filters.minScore === 'number') {
      out = out.filter(r => {
        const composite = r.scores.composite ?? 0;
        return composite >= filters.minScore;
      });
    }

    // Sort newest first
    out.sort((a, b) => b.timestamp - a.timestamp);

    if (filters.limit) {
      out = out.slice(0, filters.limit);
    }

    return out;
  }

  /**
   * Get aggregate stats for a model.
   * @param {string} model
   * @returns {object} { count, avgComposite, best, worst }
   */
  stats(model) {
    const entries = this.results.filter(r => r.model === model);
    if (entries.length === 0) return { count: 0, avgComposite: 0, best: 0, worst: 0 };

    const composites = entries.map(r => r.scores.composite ?? 0);
    const sum = composites.reduce((a, b) => a + b, 0);

    return {
      count: entries.length,
      avgComposite: sum / entries.length,
      best: Math.max(...composites),
      worst: Math.min(...composites),
    };
  }

  /**
   * Set metadata key/value.
   */
  setMeta(key, value) {
    this.metadata.set(key, value);
  }

  /**
   * Get metadata value.
   */
  getMeta(key) {
    return this.metadata.get(key);
  }

  /**
   * Clear all results.
   */
  clear() {
    this.results = [];
    this.metadata.clear();
  }
}

module.exports = { Brain };
