import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { ensureDir, resolveCacheRoot } from '../core/cache.js';
import { splitReportLines } from './report-lines.js';
import { hasSpecAssertionFailures } from './spec-assertion-failures.js';

const SECTION = [
  '✖ failing tests:',
  '',
  'test at sample.mjs:2:1',
  '✖ same object (1ms)',
  '  AssertionError [ERR_ASSERTION]: Values have same structure but are not reference-equal:',
  '',
  '  { x: 1 }',
  '  }',
  '',
  '      at TestContext.確認 (/tmp/sample.mjs:2:40)',
  "    code: 'ERR_ASSERTION',",
  '  }',
  '',
];

function digest(root: string): string {
  return createHash('sha256').update(root, 'utf8').digest('hex');
}

function accepts(lines: readonly string[], failedRows: readonly string[], root = '/tmp'): boolean {
  return hasSpecAssertionFailures(lines, 0, failedRows, digest(root));
}

async function fixture(context: TestContext): Promise<string> {
  const root = resolveCacheRoot();
  await ensureDir(root);
  const directory = await mkdtemp(join(root, 'spec-assertion-failures-'));
  context.after(() => rm(directory, { recursive: true, force: true }));
  return directory;
}

test('accepts complete failure sections with inner object diff braces', () => {
  assert.equal(accepts(SECTION, ['✖ same object (1ms)']), true);
});

test('accepts multiple complete failures only when locations and rows match in order', () => {
  const lines = [
    ...SECTION.slice(0, -1),
    '',
    'test at second.mjs:8:1',
    '✖ scalar (2ms)',
    '  AssertionError [ERR_ASSERTION]: Expected values to be strictly equal:',
    '  1 !== 2',
    '      at async TestContext.verify (/tmp/second.mjs:8:20)',
    "    code: 'ERR_ASSERTION',",
    '  }',
    '',
  ];
  assert.equal(accepts(lines, ['✖ same object (1ms)', '✖ scalar (2ms)']), true);
  assert.equal(accepts(lines, ['✖ scalar (2ms)', '✖ same object (1ms)']), false);
});

test('requires each relative top-level location to match its own TestContext frame', () => {
  const lines = [
    '✖ failing tests:',
    '',
    'test at left/same name.mjs:2:1',
    '✖ first (1ms)',
    '  AssertionError [ERR_ASSERTION]: failure',
    '      at TestContext.<anonymous> (file:///tmp/left/same%20name.mjs:8:40)',
    "    code: 'ERR_ASSERTION',",
    '  }',
    '',
    'test at right/same name.mjs:3:1',
    '✖ second (1ms)',
    '  AssertionError [ERR_ASSERTION]: failure',
    '      at async TestContext.確認 (file:///tmp/right/same%20name.mjs:9:40)',
    "    code: 'ERR_ASSERTION',",
    '  }',
    '',
  ];
  assert.equal(accepts(lines, ['✖ first (1ms)', '✖ second (1ms)']), true);
  const absolute = [...lines.slice(0, 8), ''];
  absolute[2] = 'test at /tmp/left/same name.mjs:20:1';
  absolute[5] = '      at TestContext.<anonymous> (file:///tmp/left/same%20name.mjs:8:40)';
  assert.equal(accepts(absolute, ['✖ first (1ms)']), true);
  absolute[2] = 'test at /tmp/elsewhere/same name.mjs:20:1';
  assert.equal(accepts(absolute, ['✖ first (1ms)']), false);
  const swapped = [...lines];
  swapped[2] = 'test at right/same name.mjs:2:1';
  swapped[9] = 'test at left/same name.mjs:3:1';
  assert.equal(accepts(swapped, ['✖ first (1ms)', '✖ second (1ms)']), false);
  const basenameOnly = [...lines];
  basenameOnly[5] = '      at TestContext.<anonymous> (/tmp/elsewhere/same name.mjs:8:40)';
  assert.equal(accepts(basenameOnly.slice(0, 9), ['✖ first (1ms)']), false);
  const shortened = [...SECTION];
  shortened[2] = 'test at same.mjs:2:1';
  shortened[5] = '      at TestContext.<anonymous> (/tmp/nested/same.mjs:8:40)';
  assert.equal(accepts(shortened, ['✖ same object (1ms)']), false);
  assert.equal(accepts(lines, ['✖ first (1ms)', '✖ second (1ms)'], '/tmp/other'), false);
  assert.equal(Reflect.apply(hasSpecAssertionFailures, undefined, [lines, 0, ['✖ first (1ms)', '✖ second (1ms)']]), false);
});

test('does not treat assertion-shaped printed fields as the diagnostic metadata', () => {
  const lines = [
    '✖ failing tests:',
    '',
    'test at nested/example.mjs:1:1',
    '✖ printed object (1ms)',
    '  AssertionError [ERR_ASSERTION]: objects differ',
    "    code: 'ERR_ASSERTION',",
    '  }',
    '      at TestContext.verify (/tmp/nested/example.mjs:1:90)',
    "    code: 'ERR_ASSERTION',",
    '  }',
    '',
  ];
  assert.equal(accepts(lines, ['✖ printed object (1ms)']), true);
  assert.equal(accepts(lines.slice(0, 7).concat(''), ['✖ printed object (1ms)']), false);
});

test('rejects empty, mismatched, malformed, truncated, and trailing sections', () => {
  const malformed = [
    { lines: SECTION, rows: [] },
    { lines: SECTION, rows: ['✖ other (1ms)'] },
    { lines: SECTION.slice(0, -1), rows: ['✖ same object (1ms)'] },
    { lines: [...SECTION, ''], rows: ['✖ same object (1ms)'] },
    { lines: SECTION.map((line, index) => index === 2 ? 'test at sample.mjs' : line), rows: ['✖ same object (1ms)'] },
    { lines: SECTION.filter((_, index) => index !== 9), rows: ['✖ same object (1ms)'] },
    { lines: SECTION.map((line) => line.replace("code: 'ERR_ASSERTION'", "code: 'OTHER'")), rows: ['✖ same object (1ms)'] },
    { lines: SECTION.map((line, index) => index === 11 ? 'oops' : line), rows: ['✖ same object (1ms)'] },
    { lines: SECTION.map((line, index) => index === 4 ? '  Error: failure' : line), rows: ['✖ same object (1ms)'] },
  ];
  for (const [index, { lines, rows }] of malformed.entries()) assert.equal(accepts(lines, rows), false, `malformed case ${index}`);
});

test('accepts real Node spec assertions and rejects altered diagnostics', async (context) => {
  const directory = await fixture(context);
  await writeFile(join(directory, 'sample.mjs'), [
    "import assert from 'node:assert/strict';",
    "import { test } from 'node:test';",
    "test('same object', function 確認() { assert.equal({ x: 1 }, { x: 1 }); });",
    "test('not deep equal', () => assert.notDeepEqual({ x: 1 }, { x: 1 }));",
    "test('scalar', () => assert.equal(1, 2));",
    "test('async', async function verify() { await Promise.resolve(); assert.equal({ x: 1 }, { x: 1 }); });",
    '',
  ].join('\n'));
  const env: NodeJS.ProcessEnv = { ...process.env, FORCE_COLOR: '0' };
  for (const key of ['NODE_OPTIONS', 'NODE_TEST_CONTEXT', 'NO_COLOR', 'NODE_DISABLE_COLORS']) delete env[key];
  const result = spawnSync(process.execPath, ['--test', '--test-reporter=spec', 'sample.mjs'], {
    cwd: directory,
    encoding: 'utf8',
    env,
  });
  assert.equal(result.error, undefined);
  assert.equal(result.status, 1, result.stderr);
  const { lines } = splitReportLines(result.stdout);
  const start = lines.indexOf('✖ failing tests:');
  const rows = ['same object', 'not deep equal', 'scalar', 'async'].map((title) =>
    lines.find((line) => line.startsWith(`✖ ${title} (`)) ?? '',
  );
  assert.ok(rows.every((row) => row !== ''));
  const workspace = await realpath(directory);
  assert.equal(hasSpecAssertionFailures(lines, start, rows, digest(workspace)), true);
  assert.equal(hasSpecAssertionFailures([...lines.slice(0, -2), 'trailing', ''], start, rows, digest(workspace)), false);
});

test('accepts real notDeepEqual diagnostics whose compared objects contain ERR_ASSERTION', async (context) => {
  const directory = await fixture(context);
  const nestedDirectory = join(directory, 'dir with spaces');
  await mkdir(nestedDirectory);
  await writeFile(join(nestedDirectory, 'nested.mjs'), [
    "import assert from 'node:assert/strict';",
    "import { test } from 'node:test';",
    "test('matching error fields', () => { const e = { code: 'ERR_ASSERTION', message: 'no' }; assert.notDeepEqual(e, { ...e }); });",
    '',
  ].join('\n'));
  const env: NodeJS.ProcessEnv = { ...process.env, FORCE_COLOR: '0' };
  for (const key of ['NODE_OPTIONS', 'NODE_TEST_CONTEXT', 'NO_COLOR', 'NODE_DISABLE_COLORS']) delete env[key];
  const result = spawnSync(process.execPath, ['--test', '--test-reporter=spec', join('dir with spaces', 'nested.mjs')], {
    cwd: directory,
    encoding: 'utf8',
    env,
  });
  assert.equal(result.error, undefined);
  assert.equal(result.status, 1, result.stderr);
  const { lines } = splitReportLines(result.stdout);
  const start = lines.indexOf('✖ failing tests:');
  const row = lines.find((line) => line.startsWith('✖ matching error fields (')) ?? '';
  assert.notEqual(row, '');
  const workspace = await realpath(directory);
  assert.equal(hasSpecAssertionFailures(lines, start, [row], digest(workspace)), true);
});
