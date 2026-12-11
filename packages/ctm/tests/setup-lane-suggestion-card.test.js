'use strict';

// B2: the CTM-wide program lane SUGGESTION has a Settings control. The card is
// built at runtime by a small wrapper at the end of public/js/setup.js (index.html is size-frozen).
// Static-source checks, the style tests/setup-access-cards.test.js uses (no jsdom here).

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const SOURCE = fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'setup.js'), 'utf8');
// The wrapper is a NAMED IIFE: a second anonymous one would make the function-size lint key the main
// IIFE `setup.js::<anon>#1` instead of its baselined `setup.js::<anon>` (a main red).
const WRAPPER_START = '(function installProgramLaneSuggestion() {';
const WRAPPER = SOURCE.slice(SOURCE.indexOf(WRAPPER_START));

function functionBody(source, name) {
  const start = source.search(new RegExp(`(?:async )?function ${name}\\(`));
  assert.notEqual(start, -1, `setup.js defines ${name}()`);
  const open = source.indexOf('{', start);
  let depth = 0;
  for (let i = open; i < source.length; i += 1) {
    if (source[i] === '{') depth += 1;
    else if (source[i] === '}') {
      depth -= 1;
      if (depth === 0) return source.slice(start, i + 1);
    }
  }
  throw new Error(`unbalanced function ${name}`);
}

describe('B2: the Program lanes Settings card', () => {
  it('lives in its own wrapper after the main setup IIFE and uses the exact setting key', () => {
    assert.match(WRAPPER, /const PROGRAM_LANE_SUGGESTION_KEY = 'program_lane_suggestion';/);
    assert.ok(SOURCE.includes(WRAPPER_START), 'the card wrapper is a NAMED IIFE (the function-size lint keys the main one as <anon>)');
    assert.ok(SOURCE.indexOf('window.SETUP = SETUP;') < SOURCE.indexOf(WRAPPER_START),
      'the card wrapper runs after the main IIFE published window.SETUP');
  });

  it('builds the card next to the Status-Change Hooks card with the ruled input', () => {
    const ensure = functionBody(WRAPPER, 'ensureProgramLaneSuggestionCard');
    assert.match(ensure, /getElementById\('setup-status-hooks-card'\)/);
    assert.match(ensure, /insertBefore\(card, hooksCard\.nextSibling\)/);
    assert.match(ensure, /<h2>Program lanes<\/h2>/);
    assert.match(ensure, /type="number"/);
    assert.match(ensure, /min="1" max="999" step="1"/);
    assert.match(ensure, /Suggested lanes per program/);
    assert.match(ensure, /suggestion, not a hard cap/);
    assert.match(ensure, /Empty = 16/);
    assert.match(ensure, /SETUP\.saveProgramLaneSuggestion\(\)/);
    assert.match(WRAPPER, /const INPUT_ID = 'setup-program-lane-suggestion';/);
    assert.match(WRAPPER, /const CARD_ID = 'setup-program-lane-suggestion-card';/);
  });

  it('loads the value with GET /api/settings?key= when Settings opens (not on every page load)', () => {
    const load = functionBody(WRAPPER, 'loadProgramLaneSuggestion');
    assert.match(load, /\/api\/settings\?key='\s*\+\s*encodeURIComponent\(PROGRAM_LANE_SUGGESTION_KEY\)/);
    assert.match(WRAPPER, /SETUP\.init = function initWithProgramLaneSuggestion\(\)/);
    assert.equal(/\n\s*loadProgramLaneSuggestion\(\);\n\}\)\(\);\s*$/.test(WRAPPER), false,
      'no unconditional fetch at script load');
  });

  it('saves with PUT /api/settings; an empty field saves null (clear -> 16); out of range is refused locally', () => {
    const save = functionBody(WRAPPER, 'saveProgramLaneSuggestion');
    assert.match(save, /'\/api\/settings'/);
    assert.match(save, /method: 'PUT'/);
    assert.match(save, /body\[PROGRAM_LANE_SUGGESTION_KEY\] = null/);
    assert.match(save, /Number\.isInteger\(parsed\) \|\| parsed < 1 \|\| parsed > 999/);
    assert.match(save, /data\.message \|\| data\.error/, 'a refused save shows the server error text');
    assert.equal(/setTimeout|setInterval/.test(WRAPPER), false, 'no timer surface');
  });

  it('SETUP exposes load and save', () => {
    assert.match(WRAPPER, /SETUP\.saveProgramLaneSuggestion = saveProgramLaneSuggestion;/);
    assert.match(WRAPPER, /SETUP\.loadProgramLaneSuggestion = loadProgramLaneSuggestion;/);
  });
});
