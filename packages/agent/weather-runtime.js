'use strict';

const {
  shouldUseLocationForMessage,
  summarizeLocation,
} = require('./location-awareness');

const WEATHER_CODES = new Map([
  [0, 'clear'],
  [1, 'mainly clear'],
  [2, 'partly cloudy'],
  [3, 'overcast'],
  [45, 'fog'],
  [48, 'depositing rime fog'],
  [51, 'light drizzle'],
  [53, 'moderate drizzle'],
  [55, 'dense drizzle'],
  [56, 'light freezing drizzle'],
  [57, 'dense freezing drizzle'],
  [61, 'slight rain'],
  [63, 'moderate rain'],
  [65, 'heavy rain'],
  [66, 'light freezing rain'],
  [67, 'heavy freezing rain'],
  [71, 'slight snow'],
  [73, 'moderate snow'],
  [75, 'heavy snow'],
  [77, 'snow grains'],
  [80, 'slight rain showers'],
  [81, 'moderate rain showers'],
  [82, 'violent rain showers'],
  [85, 'slight snow showers'],
  [86, 'heavy snow showers'],
  [95, 'thunderstorm'],
  [96, 'thunderstorm with slight hail'],
  [99, 'thunderstorm with heavy hail'],
]);

function _finiteNumber(value) {
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

function _roundCoord(value) {
  const n = _finiteNumber(value);
  if (n == null) return null;
  return Math.round(n * 100) / 100;
}

function isWeatherQuestion(message, topics = []) {
  if (Array.isArray(topics) && topics.includes('weather')) return true;
  return shouldUseLocationForMessage(message, topics)
    && /\b(weather|wheather|wether|temperature|rain|snow|forecast|outside)\b|\bhow'?s\s+(?:the\s+)?whether\b|\bwhether\s+(?:today|tomorrow|outside)\b|天气|氣温|天気|날씨/i.test(String(message || ''));
}

function hasUsableRuntimeWeatherLocation(location, now = new Date()) {
  const summary = summarizeLocation(location, now);
  if (!summary?.fresh) return false;
  const lat = _finiteNumber(summary.lat);
  const lon = _finiteNumber(summary.lon);
  if (lat != null && lon != null) return true;
  return !!String(summary.label || '').trim();
}

function _sourceLabel(source) {
  switch (source) {
    case 'browser_geolocation': return 'browser location';
    case 'mobile_geolocation': return 'mobile location';
    case 'ip_inferred': return 'coarse IP location';
    case 'manual': return 'manual location';
    case 'chat_context': return 'provided location context';
    default: return source ? String(source).replace(/_/g, ' ') : 'current location';
  }
}

function _weatherCodeLabel(code) {
  const n = Number(code);
  return WEATHER_CODES.get(n) || `weather code ${Number.isFinite(n) ? n : 'unknown'}`;
}

function _fetchJson(fetchImpl, url, opts = {}) {
  if (typeof fetchImpl !== 'function') {
    throw new Error('Weather lookup is unavailable because fetch is not available');
  }
  const timeoutMs = Math.max(500, Math.min(15000, Number(opts.timeoutMs || 5000)));
  const signal = opts.signal || (typeof AbortSignal !== 'undefined' && AbortSignal.timeout
    ? AbortSignal.timeout(timeoutMs)
    : undefined);
  return fetchImpl(url, {
    headers: { Accept: 'application/json' },
    signal,
  }).then(async (resp) => {
    if (!resp || !resp.ok) throw new Error(`HTTP ${resp?.status || 'error'}`);
    return resp.json();
  });
}

async function _geocodeLabel(label, opts = {}) {
  const clean = String(label || '').replace(/\s+/g, ' ').trim();
  if (!clean) throw new Error('Location label is empty');
  const url = 'https://geocoding-api.open-meteo.com/v1/search'
    + `?name=${encodeURIComponent(clean)}&count=1&language=en&format=json`;
  const data = await _fetchJson(opts.fetch || global.fetch, url, opts);
  const first = Array.isArray(data?.results) ? data.results[0] : null;
  const lat = _finiteNumber(first?.latitude);
  const lon = _finiteNumber(first?.longitude);
  if (lat == null || lon == null) throw new Error(`Could not geocode current location label "${clean}"`);
  const place = [
    first.name,
    first.admin1,
    first.country,
  ].filter(Boolean).join(', ');
  return {
    lat,
    lon,
    label: place || clean,
    geocoded: true,
    geocodeUrl: url,
  };
}

async function resolveWeatherCoordinates(location, opts = {}) {
  const summary = summarizeLocation(location, opts.now || new Date());
  if (!summary?.fresh) throw new Error('No fresh current-location signal is available');
  const lat = _finiteNumber(summary.lat);
  const lon = _finiteNumber(summary.lon);
  if (lat != null && lon != null) {
    return {
      lat,
      lon,
      label: summary.label || '',
      geocoded: false,
      source: summary.source,
      precision: summary.precision,
      accuracy_m: summary.accuracy_m,
      captured_at: summary.captured_at,
    };
  }
  const geocoded = await _geocodeLabel(summary.label, opts);
  return {
    ...geocoded,
    source: summary.source,
    precision: summary.precision,
    accuracy_m: summary.accuracy_m,
    captured_at: summary.captured_at,
  };
}

async function fetchCurrentWeather(location, opts = {}) {
  const coords = await resolveWeatherCoordinates(location, opts);
  const url = 'https://api.open-meteo.com/v1/forecast'
    + `?latitude=${encodeURIComponent(coords.lat)}`
    + `&longitude=${encodeURIComponent(coords.lon)}`
    + '&current=temperature_2m,apparent_temperature,relative_humidity_2m,weather_code,wind_speed_10m'
    + '&timezone=auto';
  const data = await _fetchJson(opts.fetch || global.fetch, url, opts);
  const current = data?.current || {};
  const units = data?.current_units || {};
  const temperature = _finiteNumber(current.temperature_2m ?? current.temperature);
  const apparent = _finiteNumber(current.apparent_temperature ?? current.apparentTemperature);
  const humidity = _finiteNumber(current.relative_humidity_2m ?? current.relativehumidity_2m ?? current.humidity);
  const wind = _finiteNumber(current.wind_speed_10m ?? current.windspeed_10m ?? current.wind_speed);
  const weatherCode = current.weather_code ?? current.weathercode;
  if (temperature == null && weatherCode == null && wind == null && humidity == null) {
    throw new Error('Weather response did not include current conditions');
  }
  return {
    location: coords,
    sourceUrl: url,
    current: {
      temperature,
      apparent,
      humidity,
      wind,
      weatherCode: weatherCode == null ? null : Number(weatherCode),
      time: current.time || null,
      units: {
        temperature: units.temperature_2m || 'C',
        apparent: units.apparent_temperature || units.temperature_2m || 'C',
        humidity: units.relative_humidity_2m || '%',
        wind: units.wind_speed_10m || 'km/h',
      },
    },
  };
}

// Open-Meteo returns temperature units that already include the degree symbol
// (current_units.temperature_2m === '°C'), but the bare-letter fallback ('C') does
// not. Normalize so the rendered unit carries exactly one leading degree → never '°°C'.
function _degreeUnit(unit) {
  const s = String(unit == null ? 'C' : unit).trim() || 'C';
  return s.startsWith('°') ? s : `°${s}`;
}

function formatCurrentWeatherReply(weather, message = '') {
  const chinese = /[\u3400-\u9fff]/.test(String(message || ''));
  const loc = weather.location || {};
  const lat = _roundCoord(loc.lat);
  const lon = _roundCoord(loc.lon);
  const source = _sourceLabel(loc.source);
  const place = loc.label
    ? `${loc.label}`
    : (lat != null && lon != null ? 'your current area' : 'your current location');
  const current = weather.current || {};
  const lines = [];
  if (chinese) {
    lines.push(`我用你当前的${source}查了 ${place} 的天气。`);
    lines.push(`现在是 ${_weatherCodeLabel(current.weatherCode)}。`);
    if (current.temperature != null) lines.push(`温度：${current.temperature}${_degreeUnit(current.units?.temperature)}`);
    if (current.apparent != null) lines.push(`体感：${current.apparent}${_degreeUnit(current.units?.apparent)}`);
    if (current.humidity != null) lines.push(`湿度：${current.humidity}${current.units?.humidity || '%'}`);
    if (current.wind != null) lines.push(`风速：${current.wind} ${current.units?.wind || 'km/h'}`);
    return lines.join('\n');
  }

  lines.push(`I used your current ${source} for ${place}.`);
  lines.push(`Right now: ${_weatherCodeLabel(current.weatherCode)}.`);
  if (current.temperature != null) lines.push(`Temperature: ${current.temperature}${_degreeUnit(current.units?.temperature)}`);
  if (current.apparent != null) lines.push(`Feels like: ${current.apparent}${_degreeUnit(current.units?.apparent)}`);
  if (current.humidity != null) lines.push(`Humidity: ${current.humidity}${current.units?.humidity || '%'}`);
  if (current.wind != null) lines.push(`Wind: ${current.wind} ${current.units?.wind || 'km/h'}`);
  return lines.join('\n');
}

async function answerWeatherFromRuntimeLocation(location, message, opts = {}) {
  const weather = await fetchCurrentWeather(location, opts);
  return {
    reply: formatCurrentWeatherReply(weather, message),
    weather,
  };
}

module.exports = {
  answerWeatherFromRuntimeLocation,
  fetchCurrentWeather,
  formatCurrentWeatherReply,
  hasUsableRuntimeWeatherLocation,
  isWeatherQuestion,
  resolveWeatherCoordinates,
};
