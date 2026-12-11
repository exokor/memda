'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');

const {
  normalizeLocationInput,
  isLocationFresh,
  formatLocationContextBlock,
  isCurrentLocationQuestion,
  shouldUseLocationForMessage,
} = require('../location-awareness');

describe('location awareness', () => {
  it('normalizes browser coordinates to coarse precision by default', () => {
    const loc = normalizeLocationInput({
      lat: 37.7749295,
      lon: -122.4194155,
      accuracy_m: 23.4,
      captured_at: '2026-05-08T12:00:00.000Z',
      ttl_ms: 600000,
      permission_state: 'granted',
    });

    assert.equal(loc.lat, 37.77);
    assert.equal(loc.lon, -122.42);
    assert.equal(loc.accuracy_m, 23);
    assert.equal(loc.precision, 'coarse');
    assert.equal(loc.source, 'browser_geolocation');
  });

  it('rejects invalid coordinates', () => {
    assert.throws(() => normalizeLocationInput({ lat: 91, lon: 0 }), /Invalid latitude\/longitude/);
  });

  it('formats only fresh location context', () => {
    const now = new Date('2026-05-08T12:00:00.000Z');
    const fresh = normalizeLocationInput({
      label: 'Sampletown, Example Region',
      lat: 12.3456,
      lon: -65.4321,
      captured_at: '2026-05-08T11:55:00.000Z',
      expires_at: '2026-05-08T13:00:00.000Z',
    });
    const stale = normalizeLocationInput({
      label: 'Exampleville, Example Region',
      captured_at: '2026-05-08T08:00:00.000Z',
      expires_at: '2026-05-08T09:00:00.000Z',
      source: 'manual',
    });

    assert.equal(isLocationFresh(fresh, now), true);
    assert.match(formatLocationContextBlock(fresh, now), /Current Location/);
    assert.equal(formatLocationContextBlock(stale, now), '');
  });

  it('detects weather and local queries as location-relevant', () => {
    assert.equal(shouldUseLocationForMessage("What's the weather?"), true);
    assert.equal(shouldUseLocationForMessage("how's the whether today?"), true);
    assert.equal(shouldUseLocationForMessage('whether I should refactor this'), false);
    assert.equal(shouldUseLocationForMessage('今天天气怎么样？'), true);
    assert.equal(shouldUseLocationForMessage('coffee near me'), true);
    assert.equal(shouldUseLocationForMessage('Hi memda, which city am I in?'), true);
    assert.equal(shouldUseLocationForMessage('summarize my inbox'), false);
  });

  it('detects direct current-location questions', () => {
    assert.equal(isCurrentLocationQuestion('Hi memda, which city am I in?'), true);
    assert.equal(isCurrentLocationQuestion('where am I physically?'), true);
    assert.equal(isCurrentLocationQuestion('show local restaurants near me'), false);
  });
});
