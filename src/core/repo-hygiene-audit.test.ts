import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { auditRepoHygiene } from './repo-hygiene-audit.js';

async function withFixture(files: Readonly<Record<string, string>>, run: (root: string) => Promise<void>): Promise<void> {
  const root = await mkdtemp(join(tmpdir(), 'svega-hygiene-'));
  try {
    for (const [file, content] of Object.entries(files)) {
      await mkdir(dirname(join(root, file)), { recursive: true });
      await writeFile(join(root, file), content);
    }
    await run(root);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

test('repo hygiene scores a clean repository 100', async () => {
  await withFixture({
    '.dependency-cruiser.cjs': 'module.exports = {};\n',
    'src/add.ts': 'export const add = (a: number, b: number) => a + b;\n',
    'src/add.test.ts': "import './add.js';\n",
  }, async (worktreeRoot) => {
    assert.deepEqual(await auditRepoHygiene({ worktreeRoot }), {
      hasDepcruiseConfig: true,
      depcruiseConfigPath: '.dependency-cruiser.cjs',
      sourceFileCount: 2,
      testFileCount: 1,
      testToSourceRatio: 0.5,
      oversizedFiles: [],
      suppressionCount: 0,
      score: 100,
    });
  });
});

test('repo hygiene counts oversized files and comment suppressions, skipping generated directories', async () => {
  const suppressed = [
    '// @ts-ignore',
    '// @ts-expect-error',
    '/* eslint-disable */',
    'const name = "eslint-disable";',
  ].join('\n');
  await withFixture({
    'src/big.ts': 'export {};\n'.repeat(4),
    'src/b.js': 'export {};\n'.repeat(5),
    'src/a.js': 'export {};\n'.repeat(5),
    'src/limit.ts': 'export {};\n'.repeat(3),
    'src/suppressed.ts': suppressed,
    'node_modules/dep/index.js': '// @ts-nocheck\n',
    'dist/out.js': '// @ts-nocheck\n',
  }, async (worktreeRoot) => {
    assert.deepEqual(await auditRepoHygiene({ worktreeRoot, maxFileLines: 3 }), {
      hasDepcruiseConfig: false,
      sourceFileCount: 5,
      testFileCount: 0,
      testToSourceRatio: 0,
      oversizedFiles: [
        { file: 'src/a.js', lines: 5 },
        { file: 'src/b.js', lines: 5 },
        { file: 'src/big.ts', lines: 4 },
        { file: 'src/suppressed.ts', lines: 4 },
      ],
      suppressionCount: 3,
      score: 15,
    });
  });
});

test('repo hygiene scores an empty directory 50', async () => {
  await withFixture({}, async (worktreeRoot) => {
    assert.deepEqual(await auditRepoHygiene({ worktreeRoot }), {
      hasDepcruiseConfig: false,
      sourceFileCount: 0,
      testFileCount: 0,
      testToSourceRatio: 0,
      oversizedFiles: [],
      suppressionCount: 0,
      score: 50,
    });
  });
});

test('repo hygiene ignores suppression text in string, RegExp, template and JSX literals', async () => {
  await withFixture({
    'src/literals.ts': [
      "export const text = '// @ts-ignore';",
      'export const pattern = /\\/\\/\\s*@ts-ignore/;',
      'export const classPattern = /[//] eslint-disable/;',
      'export const template = `${text} // eslint-disable`;',
    ].join('\n'),
    'src/view.tsx': 'export const view = <p>// @ts-ignore</p>;\n',
  }, async (worktreeRoot) => {
    assert.equal((await auditRepoHygiene({ worktreeRoot })).suppressionCount, 0);
  });
});

test('repo hygiene counts a real suppression comment next to literals', async () => {
  await withFixture({
    'src/real.ts': [
      "export const text = '// @ts-ignore';",
      'export const template = `${text}`;',
      '// @ts-ignore',
      'export const tail = `done`;',
    ].join('\n'),
  }, async (worktreeRoot) => {
    assert.equal((await auditRepoHygiene({ worktreeRoot })).suppressionCount, 1);
  });
});
