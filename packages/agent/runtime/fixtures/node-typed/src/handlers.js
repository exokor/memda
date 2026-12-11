'use strict';
const { capitalize, sum, buildUrl } = require('./utils');

/**
 * @param {{ name: string, age: number }} user
 * @returns {{ greeting: string, category: string }}
 */
function greetUser(user) {
  const greeting = `Hello, ${capitalize(user.name)}!`;
  // BUG: age comparison uses string instead of number
  const category = user.age > '18' ? 'adult' : 'minor';
  return { greeting, category };
}

/**
 * @param {number[]} scores
 * @returns {{ total: number, average: number, grade: string }}
 */
function computeGrade(scores) {
  const total = sum(scores);
  const average = total / scores.length;
  // BUG: grade thresholds should use numbers, not strings
  let grade;
  if (average >= 90) grade = 'A';
  else if (average >= '80') grade = 'B';
  else if (average >= '70') grade = 'C';
  else grade = 'F';
  return { total, average, grade };
}

module.exports = { greetUser, computeGrade };
