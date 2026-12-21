import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';

import { join } from 'node:path';

import type { TestContext } from 'node:test';

import { ensureDir, resolveCacheRoot } from '../core/cache.js';

import { classifyTestExecution } from './test-evidence.js';

export const cacheDirectory = async (context: TestContext): Promise<string> => {
  const cacheRoot = resolveCacheRoot();
  await ensureDir(cacheRoot);
  const directory = mkdtempSync(join(cacheRoot, 'svega-test-evidence-'));
  context.after(() => rmSync(directory, { recursive: true, force: true }));
  return directory;
};

export const tap = (counts: { tests: number; pass: number; fail?: number; skipped?: number; cancelled?: number; todo?: number }) => [
  'TAP version 13',
  ...(counts.pass > 0 ? [
    '# Subtest: behavioral case',
    'ok 1 - behavioral case',
    '  ---',
    '  duration_ms: 0.1',
    "  type: 'test'",
    '  ...',
  ] : []),
  '1..1',
  `# tests ${counts.tests}`,
  '# suites 0',
  `# pass ${counts.pass}`,
  `# fail ${counts.fail ?? 0}`,
  `# cancelled ${counts.cancelled ?? 0}`,
  `# skipped ${counts.skipped ?? 0}`,
  `# todo ${counts.todo ?? 0}`,
  '',
].join('\n');

export const point = (indent: string, result: string, type: 'suite' | 'test') => [
  `${indent}${result}`,
  `${indent}  ---`,
  `${indent}  duration_ms: 0.25`,
  `${indent}  type: '${type}'`,
  `${indent}  ...`,
];

export const totals = (marker: '#' | 'ℹ', tests: number, suites: number, pass: number, skipped: number) => [
  `${marker} tests ${tests}`,
  `${marker} suites ${suites}`,
  `${marker} pass ${pass}`,
  `${marker} fail 0`,
  `${marker} cancelled 0`,
  `${marker} skipped ${skipped}`,
  `${marker} todo 0`,
  `${marker} duration_ms 40.1`,
  '',
];

export const node22 = (...lines: readonly string[]) => classifyTestExecution({ exitCode: 0, stdout: lines.join('\n'), stderr: '' }).status;

export const specStatusWithFiles = async (context: TestContext, files: readonly string[], lines: readonly string[]) => {
  const root = await cacheDirectory(context);
  for (const file of files) writeFileSync(join(root, file), '');
  return classifyTestExecution({ exitCode: 0, stdout: lines.join('\n'), stderr: '', workspace: { cwd: root, root } }).status;
};

export const suiteFile = (name: string, child: string) =>
  `const { describe, it } = require('node:test'); describe(${JSON.stringify(name)}, () => { ${child} });`;

export const passingChild = "it('/health', () => {});";

export const skippedChild = "it.skip('pending', () => {});";

export const splitLoads = (count: number, printed: boolean) => Object.fromEntries(Array.from({ length: count }, (_, index) => [
  `load${index} (1ms)\n✔ end${index}`, printed && index === 0 ? "console.log('✔ printed (1ms)');" : '',
]));

export const assertions = (count: number) =>
  `const test = require('node:test'); for (let index = 0; index < ${count}; index += 1) test('real ' + index, () => {});`;

export const printedPoints = (count: number) => Array.from({ length: count }, (_, index) => `✔ printed ${index} (1ms)`);

export const oneTestReport = ['✔ real (1ms)', ...totals('ℹ', 1, 0, 1, 0)];

export const noisySpec = [...printedPoints(40), ...oneTestReport].join('\n');
