'use strict';

/**
 * Rolling window score aggregation.
 */
class Aggregator {
  /**
   * @param {number} windowSize - max entries in rolling window
   */
  constructor(windowSize = 50) {
    this.windowSize = windowSize;
    this.entries = [];
  }

  /**
   * Add a scored result to the window.
   * @param {object} entry - { model, scores: { composite, correctness, efficiency, quality } }
   */
  add(entry) {
    this.entries.push({
      model: entry.model,
      scores: entry.scores,
      timestamp: entry.timestamp || Date.now(),
    });

    // Trim to window size
    if (this.entries.length > this.windowSize) {
      this.entries = this.entries.slice(-this.windowSize);
    }
  }

  /**
   * Get average scores across the window, optionally filtered by model.
   * @param {string} [model]
   * @returns {object} { count, avgComposite, avgCorrectness, avgEfficiency, avgQuality }
   */
  average(model) {
    let subset = this.entries;
    if (model) {
      subset = subset.filter(e => e.model === model);
    }
    if (subset.length === 0) {
      return { count: 0, avgComposite: 0, avgCorrectness: 0, avgEfficiency: 0, avgQuality: 0 };
    }

    const sum = { composite: 0, correctness: 0, efficiency: 0, quality: 0 };
    for (const e of subset) {
      sum.composite   += e.scores.composite   ?? 0;
      sum.correctness += e.scores.correctness ?? 0;
      sum.efficiency  += e.scores.efficiency  ?? 0;
      sum.quality     += e.scores.quality     ?? 0;
    }

    const n = subset.length;
    return {
      count: n,
      avgComposite:   Math.round((sum.composite / n) * 1000) / 1000,
      avgCorrectness: Math.round((sum.correctness / n) * 1000) / 1000,
      avgEfficiency:  Math.round((sum.efficiency / n) * 1000) / 1000,
      avgQuality:     Math.round((sum.quality / n) * 1000) / 1000,
    };
  }

  /**
   * Get the trend (delta between first half and second half averages).
   * @param {string} [model]
   * @returns {number} positive = improving, negative = declining
   */
  trend(model) {
    let subset = this.entries;
    if (model) {
      subset = subset.filter(e => e.model === model);
    }
    if (subset.length < 4) return 0;

    const mid = Math.floor(subset.length / 2);
    const firstHalf = subset.slice(0, mid);
    const secondHalf = subset.slice(mid);

    const avgFirst = firstHalf.reduce((s, e) => s + (e.scores.composite ?? 0), 0) / firstHalf.length;
    const avgSecond = secondHalf.reduce((s, e) => s + (e.scores.composite ?? 0), 0) / secondHalf.length;

    return Math.round((avgSecond - avgFirst) * 1000) / 1000;
  }

  /**
   * Return the number of entries in the window.
   */
  get size() {
    return this.entries.length;
  }

  /**
   * Clear all entries.
   */
  clear() {
    this.entries = [];
  }
}

module.exports = { Aggregator };
