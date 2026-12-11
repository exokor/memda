const { greetUser, computeGrade } = require('./src/handlers');
const { capitalize, sum, buildUrl } = require('./src/utils');

let passed = 0;
let failed = 0;

function assert(condition, msg) {
  if (condition) { passed++; console.log(`  PASS: ${msg}`); }
  else { failed++; console.log(`  FAIL: ${msg}`); }
}

// Utils tests
assert(capitalize('hello') === 'Hello', 'capitalize works');
assert(sum([1, 2, 3]) === 6, 'sum works with numbers');
const urlResult = buildUrl({ host: 'localhost', port: 443 });
assert(urlResult.isSecure === true, 'buildUrl detects secure port');
assert(urlResult.url === 'https://localhost:443' || urlResult.url === 'http://localhost:443', 'buildUrl includes host and port');

// Handler tests
const greeting = greetUser({ name: 'alice', age: 25 });
assert(greeting.greeting === 'Hello, Alice!', 'greetUser capitalizes name');
assert(greeting.category === 'adult', 'greetUser identifies adult');

const minor = greetUser({ name: 'bob', age: 15 });
assert(minor.category === 'minor', 'greetUser identifies minor');

const grade = computeGrade([90, 85, 95]);
assert(grade.total === 270, 'computeGrade calculates total');
assert(grade.average === 90, 'computeGrade calculates average');
assert(grade.grade === 'A', 'computeGrade assigns correct grade');

const gradeB = computeGrade([80, 85, 75]);
assert(gradeB.grade === 'B', 'computeGrade assigns B grade');

console.log(`\nResults: ${passed} passed, ${failed} failed`);
process.exit(failed > 0 ? 1 : 0);
