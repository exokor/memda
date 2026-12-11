// @test-inputs: ./loop.fixture.js
// Fixture: requires, consts, three helpers and twelve tests.
// The two comment lines above are the HEADER: they must be copied verbatim to every fragment.

'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const BASE = 10;
const CASES = ['alpha', 'beta', 'gamma'];

function add(left, right) { return left + right; }
function shout(value) { return String(value).toUpperCase(); }
// onlyHere is referenced by exactly ONE test, so only that fragment may carry it.
function onlyHere(value) { return `${value}!`; }

test('adds one to one', () => {
  const left = add(1, 1);
  const right = 1 + 1;
  assert.equal(left, right);
  assert.equal(typeof left, 'number');
  assert.ok(left > 0);
  assert.equal(shout('x'), 'X');
  assert.deepEqual(CASES.slice(0, 1), ['alpha']);
});

test('adds two to three', () => {
  const left = add(2, 3);
  const right = 2 + 3;
  assert.equal(left, right);
  assert.equal(typeof left, 'number');
  assert.ok(left > 0);
  assert.equal(shout('y'), 'Y');
  assert.deepEqual(CASES.slice(0, 2), ['alpha', 'beta']);
});

test('adds BASE to BASE', () => {
  const left = add(BASE, BASE);
  const right = BASE + BASE;
  assert.equal(left, right);
  assert.equal(typeof left, 'number');
  assert.ok(left > 0);
  assert.equal(shout('z'), 'Z');
  assert.deepEqual(CASES.length, 3);
});

test('adds four to five', () => {
  const left = add(4, 5);
  const right = 4 + 5;
  assert.equal(left, right);
  assert.equal(typeof left, 'number');
  assert.ok(left > 0);
  assert.equal(shout('a'), 'A');
  assert.deepEqual(CASES.slice(0, 1), ['alpha']);
});

test('adds six to seven', () => {
  const left = add(6, 7);
  const right = 6 + 7;
  assert.equal(left, right);
  assert.equal(typeof left, 'number');
  assert.ok(left > 0);
  assert.equal(shout('b'), 'B');
  assert.deepEqual(CASES.slice(0, 1), ['alpha']);
});

test('adds eight to nine', () => {
  const left = add(8, 9);
  const right = 8 + 9;
  assert.equal(left, right);
  assert.equal(typeof left, 'number');
  assert.ok(left > 0);
  assert.equal(shout('c'), 'C');
  assert.deepEqual(CASES.slice(0, 1), ['alpha']);
});

test('adds ten to eleven', () => {
  const left = add(10, 11);
  const right = 10 + 11;
  assert.equal(left, right);
  assert.equal(typeof left, 'number');
  assert.ok(left > 0);
  assert.equal(shout('d'), 'D');
  assert.deepEqual(CASES.slice(0, 1), ['alpha']);
});

test('adds twelve to thirteen', () => {
  const left = add(12, 13);
  const right = 12 + 13;
  assert.equal(left, right);
  assert.equal(typeof left, 'number');
  assert.ok(left > 0);
  assert.equal(shout('e'), 'E');
  assert.deepEqual(CASES.slice(0, 1), ['alpha']);
});

test('adds fourteen to fifteen', () => {
  const left = add(14, 15);
  const right = 14 + 15;
  assert.equal(left, right);
  assert.equal(typeof left, 'number');
  assert.ok(left > 0);
  assert.equal(shout('f'), 'F');
  assert.deepEqual(CASES.slice(0, 1), ['alpha']);
});

test('adds sixteen to seventeen', () => {
  const left = add(16, 17);
  const right = 16 + 17;
  assert.equal(left, right);
  assert.equal(typeof left, 'number');
  assert.ok(left > 0);
  assert.equal(shout('g'), 'G');
  assert.deepEqual(CASES.slice(0, 1), ['alpha']);
});

test('adds eighteen to nineteen', () => {
  const left = add(18, 19);
  const right = 18 + 19;
  assert.equal(left, right);
  assert.equal(typeof left, 'number');
  assert.ok(left > 0);
  assert.equal(shout('h'), 'H');
  assert.deepEqual(CASES.slice(0, 1), ['alpha']);
});

// A section comment between two statements travels with the statement it precedes.
test('calls only here', () => {
  const value = onlyHere('x');
  assert.equal(value, 'x!');
  assert.equal(typeof value, 'string');
  assert.ok(value.length > 1);
  assert.equal(shout('x'), 'X');
  assert.deepEqual(CASES.slice(0, 1), ['alpha']);
});
