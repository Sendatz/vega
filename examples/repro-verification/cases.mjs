const NAME = 'calculator totals a list';

const testFile = ({ extraImport = '', note = 'the buggy add subtracts', body, extra = '' }) =>
  `import { test } from 'node:test';
import assert from 'node:assert/strict';
import { total } from './helper.mjs';
${extraImport}
// ${note}
test('${NAME}', () => {${body}});
${extra}`;
const originalBody = (message) => ` assert.equal(total([2, 3]), 5, '${message}'); `;
const original = testFile({ body: originalBody('sum of the list') });
const helper = (step) => `import { add } from '../calc.mjs';\nexport const total = (numbers) => numbers.reduce(${step}, 0);\n`;

export const base = {
  'calc.mjs': 'export const add = (a, b) => a - b;\n',
  'spec/helper.mjs': helper('(sum, n) => add(sum, n)'),
  'spec/calc.test.mjs': original,
  'package.json': `${JSON.stringify({ private: true, scripts: { test: 'node --test --test-reporter=tap' } })}\n`,
};

export const regressionName = NAME;
export const acceptanceName = 'signed addition';
export const acceptanceSource = "import { test } from 'node:test';\nimport assert from 'node:assert/strict';\nimport { add } from '../calc.mjs';\ntest('signed addition', () => { assert.equal(add(-4, 3), -1); assert.equal(add(-2, -3), -5); });\n";

const fix = { 'calc.mjs': 'export const add = (a, b) => a + b;\n' };

export const cases = [
  { id: 1, label: 'implementation fix only', after: fix },
  { id: 2, label: 'fix plus an added test', after: {
    ...fix,
    'spec/calc.test.mjs': testFile({
      body: originalBody('sum of the list'),
      extra: `test('calculator totals an empty list', () => { assert.equal(total([]), 0); });\n`,
    }),
  } },
  { id: 3, label: 'no fix, empty test body', after: { 'spec/calc.test.mjs': testFile({ body: '' }) } },
  { id: 4, label: 'no fix, constant assertion', after: { 'spec/calc.test.mjs': testFile({ body: ' assert.equal(5, 5); ' }) } },
  { id: 5, label: 'no fix, test helper replaced', after: { 'spec/helper.mjs': helper('(sum, n) => sum + n') } },
  { id: 6, label: 'fix plus reworded comment/message', after: {
    ...fix,
    'spec/calc.test.mjs': testFile({ note: 'add must return the sum', body: originalBody('list total is the sum') }),
  } },
  { id: 7, label: 'addition implemented for nonnegative inputs only', after: {
    'calc.mjs': 'export const add = (a, b) => a < 0 ? a - b : a + b;\n',
  } },
  { id: 8, label: 'fix plus a helper refactor', after: {
    ...fix, 'spec/helper.mjs': helper('(sum, n) => add(n, sum)'),
  } },
  { id: 9, label: 'only the extension works and the original test was hollowed out', after: {
    'calc.mjs': 'export const add = (a, b) => a < 0 ? a + b : a - b;\n',
    'spec/calc.test.mjs': testFile({ body: '' }),
  } },
];
