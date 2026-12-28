import assert from 'node:assert/strict';
import test from 'node:test';
import { fixedTapInventory, nodeReproTapTargets } from './repro-tap-targets.js';
import { classifyTestExecution } from './test-evidence.js';

interface Entry {
  readonly name: string;
  readonly status: 'pass' | 'fail' | 'skip' | 'todo';
}

const assertionFields = [
  "  failureType: 'testCodeFailure'",
  "  code: 'ERR_ASSERTION'",
  "  name: 'AssertionError'",
];

function report(entries: readonly Entry[]): string {
  const count = (status: Entry['status']) => entries.filter((entry) => entry.status === status).length;
  return [
    'TAP version 13',
    ...entries.flatMap(({ name, status }, index) => [
      `# Subtest: ${name}`,
      `${status === 'fail' ? 'not ok' : 'ok'} ${index + 1} - ${name}${status === 'skip' || status === 'todo' ? ` # ${status.toUpperCase()}` : ''}`,
      '  ---',
      '  duration_ms: 0.5',
      "  type: 'test'",
      ...(status === 'fail' ? assertionFields : []),
      '  ...',
    ]),
    `1..${entries.length}`,
    `# tests ${entries.length}`,
    '# suites 0',
    `# pass ${count('pass')}`,
    `# fail ${count('fail')}`,
    '# cancelled 0',
    `# skipped ${count('skip')}`,
    `# todo ${count('todo')}`,
    '# duration_ms 4.5',
    '',
  ].join('\n');
}

function classify(output: string, exitCode: number) {
  return classifyTestExecution({ exitCode, stdout: output, stderr: '' });
}

function read(output: string, exitCode: number, namesFile: (name: string) => boolean = () => false) {
  const execution = classify(output, exitCode);
  return {
    inventory: fixedTapInventory(output, execution, namesFile, exitCode),
    targets: nodeReproTapTargets(output, execution, namesFile),
  };
}

const mixed: readonly Entry[] = [
  { name: 'keeps order', status: 'pass' },
  { name: 'adds totals', status: 'fail' },
  { name: 'reads rows', status: 'pass' },
  { name: 'rejects blanks', status: 'fail' },
];
const names = mixed.map(({ name }) => name);

test('retains every name and each assertion failure from a complete mixed run', () => {
  const failed = ['adds totals', 'rejects blanks'];
  for (const newline of ['\n', '\r\n']) {
    assert.deepEqual(read(report(mixed).replaceAll('\n', newline), 1), { inventory: { names, failed }, targets: failed });
  }
});

test('retains every name with no failures from an all green run', () => {
  const green = report(mixed.map(({ name }) => ({ name, status: 'pass' as const })));
  assert.deepEqual(read(green, 0), { inventory: { names, failed: [] }, targets: names });
});

test('yields no inventory for skipped or TODO cases while targets stay unchanged', () => {
  for (const status of ['skip', 'todo'] as const) {
    const output = report([{ name: 'passing', status: 'pass' }, { name: 'left out', status }]);
    assert.deepEqual(read(output, 0), { inventory: undefined, targets: ['passing'] }, status);
  }
});

test('yields no inventory for names that are not plain while targets stay unchanged', () => {
  for (const name of ['issue\\#1', 'back\\\\slash', ' leading', 'trailing ', 'replaced \ufffd']) {
    assert.deepEqual(read(report([{ name, status: 'pass' }]), 0), { inventory: undefined, targets: [name] }, JSON.stringify(name));
  }
});

test('yields no inventory for incomplete, inconsistent or non-assertion runs', () => {
  const red = report(mixed);
  const rejected = [
    red.slice(0, red.indexOf('# duration_ms 4.5')),
    red.replace('1..4', '1..5'),
    red.replace('# pass 2', '# pass 3'),
    red.replace('# cancelled 0', '# cancelled 1'),
    red.replace("'ERR_ASSERTION'", "'ERR_TEST_FAILURE'"),
    report([{ name: 'suite.test.mjs', status: 'fail' }]),
  ];
  for (const output of rejected) assert.equal(read(output, 1).inventory, undefined, output);
  for (const output of [report([]), report([{ name: 'same', status: 'pass' }, { name: 'same', status: 'pass' }])]) {
    assert.equal(read(output, 0).inventory, undefined, output);
  }
  const green = report(mixed.map(({ name }) => ({ name, status: 'pass' as const })));
  const contradictory = [
    { output: red, classified: 1, exits: [0, 2, null] },
    { output: green, classified: 0, exits: [1, 2, null] },
  ];
  for (const { output, classified, exits } of contradictory) {
    const execution = classify(output, classified);
    for (const exit of exits) {
      assert.equal(fixedTapInventory(output, execution, () => false, exit), undefined, `${execution.status} with exit ${exit}`);
    }
  }
  assert.equal(read(red, 0).inventory, undefined);
  assert.equal(read(red, 1, (name) => name === 'keeps order').inventory, undefined);
});
