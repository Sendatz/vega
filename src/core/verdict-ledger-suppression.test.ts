import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { resolveCacheRoot } from './cache.js';
import { execGit } from './git.js';
import { detectGateLoosening } from './verdict-ledger.js';

async function suppressions(
  t: TestContext, path: string, after: string, before = '', config: readonly (readonly [string, string])[] = [],
) {
  const cache = resolveCacheRoot();
  await mkdir(cache, { recursive: true });
  const repo = await mkdtemp(join(cache, 'verdict-suppression-test-'));
  t.after(() => rm(repo, { recursive: true, force: true }));
  const git = (...args: string[]) => execGit(repo, args);
  await git('init', '-b', 'main');
  await git('config', 'user.name', 'Verdict Test');
  await git('config', 'user.email', 'verdict@example.test');
  await git('config', 'commit.gpgSign', 'false');
  await git('config', 'core.hooksPath', join(repo, '.git', 'no-hooks'));
  for (const [key, value] of config) await git('config', key, value);
  const commit = async (contents: string) => {
    await writeFile(join(repo, path), contents);
    await git('add', '-A');
    await git('commit', '--allow-empty', '-m', 'fixture change');
    return (await git('rev-parse', 'HEAD')).trim();
  };
  const base = await commit(before);
  await commit(after);
  return (await detectGateLoosening(repo, base)).filter(({ kind }) => kind === 'new-suppression');
}

const inert: readonly (readonly [string, string, string])[] = [
  ['string literal', 'fixture.test.ts', "const s = '// @ts-ignore';\n"],
  ['RegExp literal', 'fixture.test.ts', 'const r = /eslint-disable/;\n'],
  ['double-quoted block comment text', 'fixture.test.ts', 'const s = "/* eslint-disable */";\n'],
  ['multiline template literal', 'fixture.test.ts', 'const s = `\n// @ts-ignore\n${1}\n/* eslint-disable */\n`;\n'],
  ['RegExp literal with comment characters', 'fixture.test.mjs', 'const r = /[//] eslint-disable/;\n'],
  ['JSX text', 'fixture.test.tsx', 'const v = <p>\n  // @ts-ignore\n</p>;\n'],
];

for (const [name, path, source] of inert) {
  test(`suppression text in a ${name} is not a new suppression`, async (t) => {
    assert.deepEqual(await suppressions(t, path, source), []);
  });
}

const active: readonly (readonly [string, string, string, string])[] = [
  ['ts-ignore line comment', 'app.ts', '// @ts-ignore\nrun();\n', '@ts-ignore'],
  ['ts-expect-error trailing comment', 'app.mts', 'run(); // @ts-expect-error\n', '@ts-expect-error'],
  ['ts-nocheck comment', 'app.cts', '// @ts-nocheck\n', '@ts-nocheck'],
  ['eslint-disable block comment', 'app.js', '/* eslint-disable */\nrun();\n', 'eslint-disable'],
  ['JSX expression comment', 'app.jsx', 'const v = <p>\n  {/* eslint-disable-next-line */}\n</p>;\n', 'eslint-disable'],
  ['comment inside a template substitution', 'app.ts', 'const s = `${\n  // @ts-ignore\n  run()}`;\n', '@ts-ignore'],
  ['comment after a RegExp containing a quote', 'app.cjs', "const r = /'/; // eslint-disable-line\n", 'eslint-disable'],
  ['comment in a non-JS file', 'app.vue', '// @ts-ignore\n', '@ts-ignore'],
];

for (const [name, path, source, directive] of active) {
  test(`${name} is a new suppression`, async (t) => {
    assert.deepEqual(await suppressions(t, path, source), [
      { kind: 'new-suppression', file: path, detail: `Added ${directive}` },
    ]);
  });
}

test('only added lines of an existing block comment are reported', async (t) => {
  const before = '/*\n eslint-disable\n*/\nrun();\n';
  assert.deepEqual(await suppressions(t, 'app.ts', `${before}const s = '@ts-ignore';\n`, before), []);
  assert.deepEqual(
    (await suppressions(t, 'app.ts', '/*\n eslint-disable\n @ts-nocheck\n*/\nrun();\n', before)).map(({ detail }) => detail),
    ['Added @ts-nocheck'],
  );
});

test('context lines in joined hunks keep added line numbers exact', async (t) => {
  const before = '// eslint-disable-next-line\nrun();\n';
  const after = `first();\n${before}const s = 'eslint-disable';\n`;
  assert.deepEqual(await suppressions(t, 'app.ts', after, before, [['diff.interHunkContext', '8']]), []);
});

test('a trailing comment before JSDoc at end of file is a new suppression', async (t) => {
  assert.deepEqual(await suppressions(t, 'app.ts', 'run(); // eslint-disable-line\n/** docs */\n'), [
    { kind: 'new-suppression', file: 'app.ts', detail: 'Added eslint-disable' },
  ]);
});

test('diff config that reshapes hunks does not hide a new suppression', async (t) => {
  const before = 'run();\n\nrun();\n';
  const after = `start();\n${before}// @ts-ignore\nnext();\n`;
  assert.deepEqual(
    await suppressions(t, 'app.ts', after, before, [['diff.interHunkContext', '8'], ['diff.suppressBlankEmpty', 'true']]),
    [{ kind: 'new-suppression', file: 'app.ts', detail: 'Added @ts-ignore' }],
  );
});
