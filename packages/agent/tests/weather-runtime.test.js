'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');

const {
  answerWeatherFromRuntimeLocation,
  hasUsableRuntimeWeatherLocation,
  isWeatherQuestion,
  resolveWeatherCoordinates,
} = require('../weather-runtime');

describe('weather runtime', () => {
  it('uses fresh coordinates directly for current weather', async () => {
    const urls = [];
    const location = {
      lat: 12.34,
      lon: 56.78,
      source: 'browser_geolocation',
      precision: 'coarse',
      captured_at: new Date().toISOString(),
      expires_at: new Date(Date.now() + 3600000).toISOString(),
      permission_state: 'granted',
    };

    assert.equal(isWeatherQuestion("hello memda, how's the weather today", ['weather']), true);
    assert.equal(hasUsableRuntimeWeatherLocation(location), true);

    const result = await answerWeatherFromRuntimeLocation(location, "how's the weather today?", {
      fetch: async (url) => {
        urls.push(String(url));
        return {
          ok: true,
          status: 200,
          async json() {
            return {
              current: {
                temperature_2m: 20.7,
                apparent_temperature: 21.2,
                relative_humidity_2m: 58,
                weather_code: 0,
                wind_speed_10m: 8.4,
              },
              current_units: {
                temperature_2m: 'C',
                apparent_temperature: 'C',
                relative_humidity_2m: '%',
                wind_speed_10m: 'km/h',
              },
            };
          },
        };
      },
    });

    assert.equal(urls.length, 1);
    assert.match(urls[0], /api\.open-meteo\.com\/v1\/forecast/);
    assert.match(urls[0], /latitude=12\.34/);
    assert.match(urls[0], /longitude=56\.78/);
    assert.match(result.reply, /browser location/);
    assert.match(result.reply, /current area/);
    assert.doesNotMatch(result.reply, /12\.34, 56\.78|Open-Meteo|Location trace|not saved memory/);
    assert.match(result.reply, /20\.7/);
    assert.doesNotMatch(result.reply, /Exampleville/);
  });

  it('renders the degree symbol exactly once when the API unit already includes °', async () => {
    // Regression: Open-Meteo's current_units.temperature_2m is "°C" (already has the
    // degree symbol). The formatter used to prepend its own "°", producing "17.9°°C".
    const location = {
      lat: 12.34,
      lon: 56.78,
      source: 'browser_geolocation',
      precision: 'coarse',
      captured_at: new Date().toISOString(),
      expires_at: new Date(Date.now() + 3600000).toISOString(),
      permission_state: 'granted',
    };
    const result = await answerWeatherFromRuntimeLocation(location, "how's the weather?", {
      fetch: async () => ({
        ok: true,
        status: 200,
        async json() {
          return {
            current: {
              temperature_2m: 17.9,
              apparent_temperature: 17.5,
              relative_humidity_2m: 64,
              weather_code: 0,
              wind_speed_10m: 5.5,
            },
            current_units: {
              temperature_2m: '°C',
              apparent_temperature: '°C',
              relative_humidity_2m: '%',
              wind_speed_10m: 'km/h',
            },
          };
        },
      }),
    });
    assert.doesNotMatch(result.reply, /°°/, 'no doubled degree symbol');
    assert.match(result.reply, /Temperature: 17\.9°C\b/);
    assert.match(result.reply, /Feels like: 17\.5°C\b/);
    assert.match(result.reply, /Humidity: 64%/);
    assert.match(result.reply, /Wind: 5\.5 km\/h/);
  });

  it('still adds the degree when the API unit is the bare letter (C)', async () => {
    const location = {
      lat: 12.34, lon: 56.78, source: 'browser_geolocation', precision: 'coarse',
      captured_at: new Date().toISOString(), expires_at: new Date(Date.now() + 3600000).toISOString(),
      permission_state: 'granted',
    };
    const result = await answerWeatherFromRuntimeLocation(location, "weather?", {
      fetch: async () => ({
        ok: true, status: 200,
        async json() {
          return {
            current: { temperature_2m: 17.9, apparent_temperature: 17.5, relative_humidity_2m: 64, weather_code: 0, wind_speed_10m: 5.5 },
            current_units: { temperature_2m: 'C', apparent_temperature: 'C', relative_humidity_2m: '%', wind_speed_10m: 'km/h' },
          };
        },
      }),
    });
    assert.doesNotMatch(result.reply, /°°/);
    assert.match(result.reply, /Temperature: 17\.9°C\b/);
  });

  it('geocodes fresh label-only location before weather lookup', async () => {
    const urls = [];
    const location = {
      label: 'Exampleville, Example Region, Exampleland',
      source: 'chat_context',
      precision: 'coarse',
      captured_at: new Date().toISOString(),
      expires_at: new Date(Date.now() + 3600000).toISOString(),
      permission_state: 'unknown',
    };

    const coords = await resolveWeatherCoordinates(location, {
      fetch: async (url) => {
        urls.push(String(url));
        return {
          ok: true,
          status: 200,
          async json() {
            return {
              results: [{
                name: 'Exampleville',
                admin1: 'Example Region',
                country: 'Exampleland',
                latitude: 43.6532,
                longitude: -79.3832,
              }],
            };
          },
        };
      },
    });

    assert.equal(urls.length, 1);
    assert.match(urls[0], /geocoding-api\.open-meteo\.com/);
    assert.equal(coords.lat, 43.6532);
    assert.equal(coords.lon, -79.3832);
    assert.equal(coords.label, 'Exampleville, Example Region, Exampleland');
    assert.equal(coords.geocoded, true);
  });
});
