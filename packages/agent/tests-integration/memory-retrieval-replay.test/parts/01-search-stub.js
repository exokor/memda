'use strict';
const S = require('../state');
const NOTE_1 = 'box-a:note-1';
const NOTE_3 = 'box-a:note-3';



/** A deterministic lexical search: the fixture notes that "match" a query's keywords. */
function searchStub(byQuery) { const calls = []; const search = async (query, limit, scope) => {
    calls.push({ query, limit, scope });
    const ids = byQuery(query) || [];
    return ids.slice(0, limit).map((id, index) => ({ id, score: 1 - index * 0.1 }));
  };
  search.calls = calls;
  return search;
}

/** One seam for BOTH model calls, dispatched on the prompt: the planner's gate (`need_memory`) and the
 *  blind judge (`needed` + `notes`). Never a provider — a pure function of the card. */
function fakeComplete({ gate = { need_memory: true, queries: ['deploy window'] } } = {}) { const calls = []; const complete = async (args) => {
    calls.push(args);
    // The planner's gate prompt lives in `system`; the judge's card is in `messages`. The planner's
    // seam reads `.content` off the reply (the client shape), the judge accepts either.
    const text = `${args.system || ''}\n${args.messages.map((m) => m.content).join('\n')}`;
    if (/need_memory/.test(text)) return { content: JSON.stringify(gate) };
    const ids = [...text.matchAll(/^- id=(\S+)/gm)].map((m) => m[1]);
    // The blind judge: note-1 is relevant, note-3 is noise, everything else partial.
    const relevance = (id) => (id === NOTE_1 ? 'relevant' : id === NOTE_3 ? 'irrelevant' : 'partial');
    return { content: JSON.stringify({ needed: 'yes', notes: ids.map((id) => ({ id, relevance: relevance(id), usage: 'used' })) }) };
  };
  complete.calls = calls;
  return complete;
}
/** The judge seam: label the card's ids from a fixed table, so gold is deterministic. */
function judgeStub(byId) { const calls = []; const complete = async (args) => {
    calls.push(args);
    const card = args.messages.map((m) => m.content).join('\n');
    const ids = [...card.matchAll(/^- id=(\S+)/gm)].map((match) => match[1]);
    return { content: JSON.stringify({ needed: 'yes', notes: ids.map((id) => ({ id, relevance: byId(id), usage: 'used' })) }) };
  };
  complete.calls = calls; return complete;
}
exports.searchStub = searchStub;
exports.fakeComplete = fakeComplete;
exports.judgeStub = judgeStub;
