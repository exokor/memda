/* One money/count/time formatter for the usage page. Display precision is a presentation rule;
   the exact wire decimal always stays in the title attribute. */
(function(factory) {
  var api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  else if (typeof window !== 'undefined') window.CTMUsageFormat = api;
})(function() {
  'use strict';
  var DECIMAL = /^-?(?:0|[1-9]\d*)(?:\.\d+)?$/;
  var NONE = { text: '—', title: 'no amount', sub: false };
  function esc(v) { return String(v == null ? '' : v).replace(/[&<>"']/g, function(c) { return ({ '&':'&amp;', '<':'&lt;', '>':'&gt;', '"':'&quot;', "'":'&#39;' })[c]; }); }
  function exactOf(v) {
    if (typeof v === 'number') {
      if (!Number.isFinite(v)) return null;
      var s = String(v);
      if (/e/i.test(s)) s = v.toFixed(20).replace(/(\.\d*?)0+$/, '$1').replace(/\.$/, '');
      return s;
    }
    if (typeof v !== 'string') return null;
    var t = v.trim();
    return DECIMAL.test(t) ? t : null;
  }
  function knownCurrency(code) {
    if (!/^[A-Za-z]{3}$/.test(code)) return false;
    try {
      if (typeof Intl.supportedValuesOf === 'function') return Intl.supportedValuesOf('currency').indexOf(String(code).toUpperCase()) !== -1;
    } catch (e) { /* expected: older engines lack supportedValuesOf; the constructor below is the check */ }
    return true;
  }
  function intl(currency, digits) {
    if (!knownCurrency(currency)) return null;
    try { return new Intl.NumberFormat('en-US', { style: 'currency', currency: String(currency).toUpperCase(), minimumFractionDigits: digits, maximumFractionDigits: digits }); }
    catch (e) { return null; /* expected: an unknown currency code falls back to the exact string */ }
  }
  function formatMoney(decimalString, options) {
    var o = options || {}, currency = o.currency || 'USD', digits = o.precision === 'call' ? 4 : 2;
    var exact = exactOf(decimalString);
    if (exact == null) return { text: NONE.text, title: NONE.title, sub: false };
    var fmt = intl(currency, digits), value = Number(exact), abs = Math.abs(value);
    var negative = exact.charAt(0) === '-';
    var title = (fmt && currency === 'USD' ? (negative ? '-$' + exact.slice(1) : '$' + exact) : exact) + ' ' + currency + ' exact';
    if (!fmt || abs > Number.MAX_SAFE_INTEGER) return { text: exact + (fmt ? '' : ' ' + currency), title: title, sub: false };
    var floor = digits === 4 ? 0.00005 : 0.005;
    if (abs > 0 && abs < floor) {
      return { text: (negative ? '-' : '') + '<' + fmt.format(Math.pow(10, -digits)), title: title, sub: true };
    }
    return { text: fmt.format(value), title: title, sub: false };
  }
  function moneyHtml(decimalString, options) {
    var r = formatMoney(decimalString, options);
    var currency = options && options.currency || 'USD', exact = exactOf(decimalString);
    var accessible = exact == null ? 'Amount not reported' : 'Exact amount ' + (currency === 'USD' ? (exact.charAt(0) === '-' ? '-$' + exact.slice(1) : '$' + exact) : exact) + ' ' + currency;
    var largeKnownAmount = exact != null && Math.abs(Number(exact)) > Number.MAX_SAFE_INTEGER && knownCurrency(String(currency));
    return '<span class="money' + (r.sub ? ' money-sub' : '') + '" title="' + esc(r.title) + '" aria-label="' + esc(accessible) + '">' + esc(r.text + (largeKnownAmount ? ' ' + String(currency).toUpperCase() : '')) + '</span>';
  }
  function formatCount(n) { return typeof n === 'number' && Number.isFinite(n) ? new Intl.NumberFormat('en-US').format(n) : '—'; }
  function formatWhen(epochMs) {
    var d = typeof epochMs === 'number' && Number.isFinite(epochMs) ? new Date(epochMs) : null;
    if (!d || Number.isNaN(d.getTime())) return { date: '—', clock: '' };
    return { date: d.toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' }), clock: d.toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit' }) };
  }
  return { formatMoney: formatMoney, moneyHtml: moneyHtml, formatCount: formatCount, formatWhen: formatWhen };
});
