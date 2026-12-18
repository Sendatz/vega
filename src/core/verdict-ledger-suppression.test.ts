import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { copyTemplateDirSync, resolveCacheRoot } from './cache.js';
import { execGit, tryCommitAllLooseSync, tryResolveLooseCommit } from './git.js';
import { detectGateLoosening } from './verdict-ledger.js';

let cachedSuppressionGitTemplate: string | undefined;

function ensureSuppressionGitTemplate(): string {
  if (cachedSuppressionGitTemplate === undefined) {
    const tplRoot = realpathSync(mkdtempSync(join(tmpdir(), 'svega-supp-tpl-')));
    process.once('exit', () => {
      try { rmSync(tplRoot, { recursive: true, force: true }); } catch {}
    });
    const tplRepo = join(tplRoot, 'repo');
    mkdirSync(tplRepo);
    const gitEnv: NodeJS.ProcessEnv = {
      PATH: process.env.PATH,
      GIT_CONFIG_NOSYSTEM: '1',
      GIT_CONFIG_GLOBAL: '/dev/null',
      GIT_ATTR_NOSYSTEM: '1',
    };
    execFileSync('git', ['init', '--template=', '-qb', 'main'], { cwd: tplRepo, env: gitEnv });
    execFileSync('git', ['config', 'user.name', 'Verdict Test'], { cwd: tplRepo, env: gitEnv });
    execFileSync('git', ['config', 'user.email', 'verdict@example.test'], { cwd: tplRepo, env: gitEnv });
    execFileSync('git', ['config', 'commit.gpgSign', 'false'], { cwd: tplRepo, env: gitEnv });
    execFileSync('git', ['config', 'core.hooksPath', '/dev/null'], { cwd: tplRepo, env: gitEnv });
    cachedSuppressionGitTemplate = join(tplRepo, '.git');
  }
  return cachedSuppressionGitTemplate;
}

async function suppressions(
  t: TestContext, path: string, after: string, before = '', config: readonly (readonly [string, string])[] = [],
) {
  const cache = resolveCacheRoot();
  await mkdir(cache, { recursive: true });
  const repo = await mkdtemp(join(await realpath(cache), 'verdict-suppression-test-'));
  t.after(() => rm(repo, { recursive: true, force: true }));
  copyTemplateDirSync(ensureSuppressionGitTemplate(), join(repo, '.git'));
  const git = (...args: string[]) => execGit(repo, args);
  for (const [key, value] of config) await git('config', key, value);
  const commit = async (contents: string) => {
    await writeFile(join(repo, path), contents);
    if (config.length === 0) {
      const fastCommit = tryCommitAllLooseSync(repo, {
        message: 'fixture change',
        allowEmpty: true,
        authorName: 'Verdict Test',
        authorEmail: 'verdict@example.test',
      });
      if (fastCommit !== undefined) return fastCommit;
    }
    await git('add', '-A');
    await git('commit', '--allow-empty', '-m', 'fixture change');
    const fast = await tryResolveLooseCommit(repo, 'HEAD');
    return typeof fast === 'string' ? fast : (await git('rev-parse', 'HEAD')).trim();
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
