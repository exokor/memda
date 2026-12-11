'use strict';

const assert = require('node:assert/strict');
const acorn = require('acorn');
const acornWalk = require('acorn-walk');

/*
 * The ACTUAL server-side producer wiring, sliced from its ordinary helper by AST range: the right
 * side of `S._prepareLeadTransitionTargetPlan = ...`. Evaluating the REAL expression --
 * rather than hand-copying a deps object or substituting a stub factory -- is what makes the
 * assertions below claims about the wiring server.js itself evaluates: the sandbox only supplies the
 * identifiers that expression names, and its `require` resolves to the REAL
 * lib/lead-model-switch-runtime module, so the planner under test is the exported factory's own
 * product. (Same seam as tests-integration/dal-parity.test.js's runtime initializers.)
 */
function leadTransitionTargetPlannerInitializer(wiringText) {
  const ast = acorn.parse(wiringText, { ecmaVersion: 'latest', sourceType: 'script' });
  const assignments = [];
  acornWalk.simple(ast, {
    AssignmentExpression(node) {
      const left = node.left;
      if (node.operator === '=' && left.type === 'MemberExpression' && !left.computed
        && left.object.type === 'Identifier' && left.object.name === 'S'
        && left.property.name === '_prepareLeadTransitionTargetPlan') assignments.push(node);
    },
  });
  assert.equal(assignments.length, 1, 'server model/bridge wiring must assign S._prepareLeadTransitionTargetPlan exactly once');
  const init = assignments[0].right;
  assert.equal(init && init.type, 'CallExpression', '_prepareLeadTransitionTargetPlan must be initialized by its factory call');
  // Shape check. A rename, a different factory or a substituted stub would leave the sandbox's
  // require mapping unused and quietly exercise something else, so it fails here instead.
  assert.equal(init.callee.type, 'MemberExpression', 'the initializer must call a named factory');
  assert.equal(init.callee.computed, false);
  assert.equal(init.callee.property.name, 'createLeadTransitionTargetPlanner', 'the initializer must call createLeadTransitionTargetPlanner');
  const required = init.callee.object;
  assert.equal(required.type, 'CallExpression', 'the factory must be reached through a require(...) call');
  assert.equal(required.callee.name, 'require');
  assert.equal(required.arguments.length, 1);
  assert.equal(required.arguments[0].value, './lead-model-switch-runtime', 'the factory must come from the real lead-model-switch runtime module');
  return wiringText.slice(init.start, init.end);
}

module.exports = { leadTransitionTargetPlannerInitializer };
