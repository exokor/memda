'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const links = require('../public/js/document-review-links');

function makeLine(text, isWrapped = false, widths = []) {
  return {
    isWrapped,
    length: text.length,
    translateToString: () => text,
    getCell(index) {
      const width = widths[index] === 0 ? 0 : (widths[index] || 1);
      const chars = width === 0 ? '' : (text[index] || '');
      return { getChars: () => chars, getWidth: () => width };
    },
  };
}

function makeTerm(lines) {
  const callbacks = [];
  const events = {};
  return {
    buffer: { active: { getLine: (index) => lines[index] || null } },
    registerLinkProvider(provider) { callbacks.push(provider); return { dispose() {} }; },
    onWriteParsed(listener) { events.write = listener; return { dispose() {} }; },
    onResize(listener) { events.resize = listener; return { dispose() {} }; },
    callbacks,
    events,
  };
}

test('maps a reference spanning soft-wrapped rows to the complete cell range', () => {
  const term = makeTerm([
    makeLine('Read docs/contributing/example-long-', false),
    makeLine('reference-name.html now', true),
  ]);
  const provider = links.registerTerminalLinkProvider(term, 'session-1');
  let result;
  provider && term.callbacks[0].provideLinks(2, (items) => { result = items; });
  assert.equal(result.length, 1);
  assert.equal(result[0].text, 'docs/contributing/example-long-reference-name.html');
  assert.equal(result[0].range.start.y, 1);
  assert.equal(result[0].range.end.y, 2);
});

test('does not join adjacent hard-newline rows into one filename', () => {
  const term = makeTerm([
    makeLine('docs/first-', false),
    makeLine('report.html', false),
  ]);
  links.registerTerminalLinkProvider(term, 'session-1');
  let result;
  term.callbacks[0].provideLinks(2, (items) => { result = items; });
  assert.equal(result.length, 1);
  assert.equal(result[0].text, 'report.html');
  assert.equal(result[0].range.start.y, 2);
  assert.equal(result[0].range.end.y, 2);
});

test('uses cell widths when mapping a wide glyph before a reference', () => {
  const term = makeTerm([makeLine('界  docs/report.html', false, [2, 0])]);
  links.registerTerminalLinkProvider(term, 'session-1');
  let result;
  term.callbacks[0].provideLinks(1, (items) => { result = items; });
  assert.equal(result.length, 1);
  assert.equal(result[0].range.start.x, 4);
});


test('refuses links from a logical line that exceeds the bounded wrap scan', () => {
  const rows = [makeLine('docs/', false)];
  for (let i = 0; i < 16; i++) rows.push(makeLine(i === 15 ? 'report.html' : 'segment-', true));
  const term = makeTerm(rows);
  links.registerTerminalLinkProvider(term, 'session-1');
  let result;
  term.callbacks[0].provideLinks(17, (items) => { result = items; });
  assert.equal(result, undefined);
});


test('accepts a complete logical line of exactly sixteen rows', () => {
  const rows = [makeLine('docs/', false)];
  for (let i = 0; i < 15; i++) rows.push(makeLine(i === 14 ? 'report.html' : 'segment-', true));
  const term = makeTerm(rows);
  links.registerTerminalLinkProvider(term, 'session-1');
  let result;
  term.callbacks[0].provideLinks(16, (items) => { result = items; });
  assert.equal(result.length, 1);
  assert.equal(result[0].range.start.y, 1);
  assert.equal(result[0].range.end.y, 16);
});

test('reuses parsed geometry until a terminal write invalidates it', () => {
  let cellReads = 0;
  const line = makeLine('docs/report.html');
  const getCell = line.getCell;
  line.getCell = (index) => { cellReads++; return getCell(index); };
  const term = makeTerm([line]);
  links.registerTerminalLinkProvider(term, 'session-1');
  term.callbacks[0].provideLinks(1, () => {});
  const firstReads = cellReads;
  term.callbacks[0].provideLinks(1, () => {});
  assert.equal(cellReads, firstReads);
  term.events.write();
  term.callbacks[0].provideLinks(1, () => {});
  assert.ok(cellReads > firstReads);
});

test('a missing row during disposal does not throw or return a partial link', () => {
  const term = makeTerm([makeLine('docs/report.html', true)]);
  term.buffer.active.getLine = () => null;
  links.registerTerminalLinkProvider(term, 'session-1');
  let result;
  assert.doesNotThrow(() => term.callbacks[0].provideLinks(1, (items) => { result = items; }));
  assert.equal(result, undefined);
});

test('only returns a link when the requested visual row intersects its range', () => {
  const term = makeTerm([makeLine('docs/report.html', false), makeLine('continued text', true)]);
  links.registerTerminalLinkProvider(term, 'session-1');
  let result;
  term.callbacks[0].provideLinks(2, (items) => { result = items; });
  assert.equal(result, undefined);
});

test('refuses Unicode geometry when the terminal cell API is unavailable', () => {
  const term = {
    buffer: { active: { getLine: () => ({ isWrapped: false, translateToString: () => '😀 docs/report.html' }) } },
    registerLinkProvider(provider) { this.provider = provider; return { dispose() {} }; },
  };
  links.registerTerminalLinkProvider(term, 'session-1');
  let result;
  term.provider.provideLinks(1, (items) => { result = items; });
  assert.equal(result, undefined);
});

// The CTM URL link provider (public/js/terminal-url-links.js). Block-scoped so its own
// fakes do not collide with the document-link fakes above.
{

  const fs = require('node:fs');
  const path = require('node:path');
  const vm = require('node:vm');
  const urlLinks = require('../public/js/terminal-url-links');

  const PUBLIC_JS = path.join(__dirname, '..', 'public', 'js');

  // Shared fakes, same shape as terminal-link-geometry.test.js: a row is one visual line, and
  // `isWrapped` marks a row xterm soft-wrapped onto the row above it.
  function makeLine(text, isWrapped = false) {
    return {
      isWrapped,
      length: text.length,
      translateToString: () => text,
      getCell(index) {
        const chars = text[index] || '';
        return { getChars: () => chars, getWidth: () => 1 };
      },
    };
  }

  function makeTerm(lines) {
    const callbacks = [];
    const events = {};
    const registrations = [];
    const subscriptions = [];
    return {
      buffer: { active: { getLine: (index) => lines[index] || null } },
      registerLinkProvider(provider) {
        callbacks.push(provider);
        const registration = { disposed: false, dispose() { this.disposed = true; } };
        registrations.push(registration);
        return registration;
      },
      onWriteParsed(listener) { events.write = listener; return recordSubscription(); },
      onResize(listener) { events.resize = listener; return recordSubscription(); },
      callbacks,
      events,
      registrations,
      subscriptions,
    };

    function recordSubscription() {
      const record = { disposed: false, dispose() { this.disposed = true; } };
      subscriptions.push(record);
      return record;
    }
  }

  function linksFor(term, rowIndex, provider) {
    let result;
    provider.provideLinks(rowIndex, (items) => { result = items; });
    return result;
  }

  test('a URL wrapped after a space-bearing prefix is read whole and spans both rows', () => {
    const url = 'https://auth.example.test/oauth2/authorize?client_id=abc123&scope=openid';
    const term = makeTerm([
      makeLine('Open this: ' + url.slice(0, 40), false),
      makeLine(url.slice(40), true),
    ]);
    const provider = urlLinks.registerUrlLinkProvider(term);
    const links = linksFor(term, 2, term.callbacks[0]);
    assert.equal(links.length, 1);
    assert.equal(links[0].text, url);
    assert.equal(links[0].range.start.y, 1);
    assert.equal(links[0].range.end.y, 2);
    assert.deepEqual(links[0].decorations, { pointerCursor: true, underline: true });
    assert.ok(provider);
  });

  test('a 300-character OAuth-shaped URL at 80 columns keeps every wrapped row', () => {
    const url = 'https://accounts.example.test/o/oauth2/v2/auth?client_id=ctm-client'
      + '&redirect_uri=https%3A%2F%2Fctm.example.test%2Fcallback&response_type=code'
      + '&scope=openid%20email%20profile%20offline_access&state=0123456789abcdefghijk'
      + '&code_challenge=abcdefghijklmnopqrstuvwxyz0123456789ABCD&code_challenge_method=S256';
    assert.equal(url.length, 300);
    const rows = [];
    for (let i = 0; i < url.length; i += 80) rows.push(makeLine(url.slice(i, i + 80), i > 0));
    const term = makeTerm(rows);
    urlLinks.registerUrlLinkProvider(term);
    const links = linksFor(term, 2, term.callbacks[0]);
    assert.equal(rows.length, 4); // 300 chars at 80 columns
    assert.equal(links.length, 1);
    assert.equal(links[0].text, url);
    assert.equal(links[0].range.start.y, 1);
    assert.equal(links[0].range.end.y, rows.length);
  });

  test('a URL filling exactly three rows ends on row three', () => {
    const url = 'https://example.test/path?' + 'x'.repeat(80 - 'https://example.test/path?'.length)
      + 'y'.repeat(80) + 'z'.repeat(80);
    assert.equal(url.length, 240);
    const rows = [];
    for (let i = 0; i < url.length; i += 80) rows.push(makeLine(url.slice(i, i + 80), i > 0));
    const term = makeTerm(rows);
    urlLinks.registerUrlLinkProvider(term);
    const links = linksFor(term, 3, term.callbacks[0]);
    assert.equal(rows.length, 3);
    assert.equal(links[0].text, url);
    assert.equal(links[0].range.start.y, 1);
    assert.equal(links[0].range.end.y, 3);
  });

  test('trailing sentence punctuation and an unbalanced closing bracket are trimmed', () => {
    assert.equal(urlLinks.trimUrl('https://example.test/page.'), 'https://example.test/page');
    assert.equal(urlLinks.trimUrl('https://example.test/page,),'), 'https://example.test/page');
    // Only the right edge is trimmed: a leading bracket is never part of the matched span.
    assert.equal(urlLinks.trimUrl('https://example.test/page)'), 'https://example.test/page');
    assert.equal(urlLinks.trimUrl('https://example.test/a]'), 'https://example.test/a');
  });

  test('a balanced bracket pair inside the URL is kept', () => {
    const url = 'https://en.wikipedia.org/wiki/Foo_(bar)';
    assert.equal(urlLinks.trimUrl(url), url);
    const term = makeTerm([makeLine('See ' + url + ' for more.')]);
    urlLinks.registerUrlLinkProvider(term);
    const links = linksFor(term, 1, term.callbacks[0]);
    assert.equal(links.length, 1);
    assert.equal(links[0].text, url);
  });

  test('two URLs on one logical line produce two links', () => {
    const term = makeTerm([
      makeLine('first https://a.example.test/x then https://b.example.test/y'),
    ]);
    urlLinks.registerUrlLinkProvider(term);
    const links = linksFor(term, 1, term.callbacks[0]);
    assert.equal(links.length, 2);
    assert.deepEqual(links.map((l) => l.text), [
      'https://a.example.test/x',
      'https://b.example.test/y',
    ]);
    assert.ok(links[0].range.start.x < links[1].range.start.x);
  });

  test('activate opens the full URL through the injected open handler', () => {
    const url = 'https://auth.example.test/oauth2/authorize?client_id=abc123&scope=openid';
    const opened = [];
    const term = makeTerm([
      makeLine('Open this: ' + url.slice(0, 30), false),
      makeLine(url.slice(30), true),
    ]);
    urlLinks.registerUrlLinkProvider(term, { open: (target) => opened.push(target) });
    const links = linksFor(term, 1, term.callbacks[0]);
    links[0].activate({}, links[0].text);
    assert.deepEqual(opened, [url]);
  });

  test('a logical line with no URL reports no links', () => {
    const term = makeTerm([makeLine('nothing to see here, just prose.')]);
    urlLinks.registerUrlLinkProvider(term);
    assert.equal(linksFor(term, 1, term.callbacks[0]), undefined);
  });

  test('dispose disposes the registration and the adapter it created', () => {
    const term = makeTerm([makeLine('https://example.test/page')]);
    const provider = urlLinks.registerUrlLinkProvider(term);
    assert.equal(term.registrations.length, 1);
    assert.equal(term.registrations[0].disposed, false);
    provider.dispose();
    assert.equal(term.registrations[0].disposed, true);
    assert.ok(term.subscriptions.length > 0, 'adapter subscribes to terminal signals');
    assert.ok(term.subscriptions.every((s) => s.disposed), 'adapter disposables are released');
  });

  test('dispose leaves an injected adapter alone', () => {
    let disposed = 0;
    const term = makeTerm([makeLine('https://example.test/page')]);
    const provider = urlLinks.registerUrlLinkProvider(term, {
      adapter: { logicalLine: () => null, rangeFor: () => null, dispose: () => { disposed++; } },
    });
    provider.dispose();
    assert.equal(disposed, 0);
    assert.equal(term.registrations[0].disposed, true);
  });

  test('returns null when the terminal cannot register link providers', () => {
    assert.equal(urlLinks.registerUrlLinkProvider(null), null);
    assert.equal(urlLinks.registerUrlLinkProvider({}), null);
  });

  test('the browser bundle exports window.CTMTerminalUrlLinks', () => {
    const source = fs.readFileSync(path.join(PUBLIC_JS, 'terminal-url-links.js'), 'utf8');
    const sandbox = {};
    vm.runInNewContext(source, sandbox);
    assert.equal(typeof sandbox.CTMTerminalUrlLinks.registerUrlLinkProvider, 'function');
    assert.equal(typeof sandbox.CTMTerminalUrlLinks.trimUrl, 'function');
    // Without the adapter global the provider reports "nothing to register" rather than throwing.
    assert.equal(sandbox.CTMTerminalUrlLinks.registerUrlLinkProvider({ registerLinkProvider: () => ({}) }), null);
  });

  test('index.html loads the local URL provider instead of the CDN addon', () => {
    const html = fs.readFileSync(path.join(__dirname, '..', 'public', 'index.html'), 'utf8');
    assert.doesNotMatch(html, /cdn\.jsdelivr\.net\/npm\/@xterm\/addon-web-links/);
    assert.match(html, /<script src="js\/terminal-url-links\.js\?v=__CTM_ASSET_EPOCH__"><\/script>/);
    assert.match(html, /window\.CTMTerminalUrlLinks\.registerUrlLinkProvider\(term\)/);
  });
}
