// A name declared anywhere inside a statement shadows the top-level binding of the same name
// for that statement's whole subtree (documented over-approximation), and `this` is attributed to the nearest
// non-arrow function.
const value = 1;
const caught = 2;
const inner = 3;
const named = 4;
const seen = [];

function shadowParams(value) {
  return value;
}

function shadowInner() {
  let inner = 10;
  inner = inner + 1;
  seen.push(inner);
  return inner;
}

function shadowCatch() {
  try {
    throw new Error('x');
  } catch (caught) {
    return caught.message;
  }
}

const holder = function named() {
  return named;
};

function usesThisViaArrow() {
  const pick = () => this.value;
  return pick();
}

function nestedFunctionThis() {
  function innerScope() {
    return this.value;
  }
  return innerScope;
}

module.exports = { shadowParams, shadowInner, shadowCatch, holder, usesThisViaArrow, nestedFunctionThis, seen };
