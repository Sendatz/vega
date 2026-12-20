import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { copyTemplateDirSync, resolveCacheRoot } from './cache.js';
import { tryCommitAllLooseSync, tryExecGitSyncInProcess } from './git.js';
import { withAmbientEnv } from './signing-env.js';
import { detectGateLoosening } from './verdict-ledger.js';

const isolatedGitEnv: NodeJS.ProcessEnv = {
  PATH: `${dirname(process.execPath)}${delimiter}/usr/bin${delimiter}/bin`,
  GIT_CONFIG_NOSYSTEM: '1',
  GIT_CONFIG_GLOBAL: '/dev/null',
  GIT_ATTR_NOSYSTEM: '1',
};

let cachedSuppressionHunksTemplate: string | undefined;

function ensureSuppressionHunksTemplate(): string {
  if (cachedSuppressionHunksTemplate === undefined) {
    const tplRoot = realpathSync(mkdtempSync(join(tmpdir(), 'svega-supp-hnk-tpl-')));
    process.once('exit', () => {
      try { rmSync(tplRoot, { recursive: true, force: true }); } catch {}
    });
    const tplRepo = join(tplRoot, 'repo');
    mkdirSync(tplRepo);
    assert.notEqual(tryExecGitSyncInProcess(tplRepo, ['init', '--template=', '-qb', 'main'], isolatedGitEnv), undefined);
    assert.notEqual(tryExecGitSyncInProcess(tplRepo, ['config', 'user.name', 'Verdict Test'], isolatedGitEnv), undefined);
    assert.notEqual(tryExecGitSyncInProcess(tplRepo, ['config', 'user.email', 'verdict@example.test'], isolatedGitEnv), undefined);
    assert.notEqual(tryExecGitSyncInProcess(tplRepo, ['config', 'commit.gpgSign', 'false'], isolatedGitEnv), undefined);
    assert.notEqual(tryExecGitSyncInProcess(tplRepo, ['config', 'core.hooksPath', '/dev/null'], isolatedGitEnv), undefined);
    cachedSuppressionHunksTemplate = join(tplRepo, '.git');
  }
  return cachedSuppressionHunksTemplate;
}

async function suppressions(
  t: TestContext, path: string, after: string, before = '', config: readonly (readonly [string, string])[] = [],
) {
  const cache = resolveCacheRoot();
  await mkdir(cache, { recursive: true });
  const repo = await mkdtemp(join(await realpath(cache), 'verdict-suppression-hunks-'));
  t.after(() => rm(repo, { recursive: true, force: true }));
  copyTemplateDirSync(ensureSuppressionHunksTemplate(), join(repo, '.git'));
  for (const [key, value] of config) {
    assert.notEqual(tryExecGitSyncInProcess(repo, ['config', key, value], isolatedGitEnv), undefined);
  }
  const commit = async (contents: string) => {
    await writeFile(join(repo, path), contents);
    const fastCommit = withAmbientEnv(isolatedGitEnv, () =>
      tryCommitAllLooseSync(repo, {
        message: 'fixture change',
        allowEmpty: true,
        authorName: 'Verdict Test',
        authorEmail: 'verdict@example.test',
      }));
    assert.ok(fastCommit !== undefined);
    return fastCommit;
  };
  const base = await commit(before);
  await commit(after);
  return (await withAmbientEnv(isolatedGitEnv, () => detectGateLoosening(repo, base)))
    .filter(({ kind }) => kind === 'new-suppression');
}

const activeTail: readonly (readonly [string, string, string, string])[] = [
  ['comment after a RegExp containing a quote', 'app.cjs', "const r = /'/; // eslint-disable-line\n", 'eslint-disable'],
  ['comment in a non-JS file', 'app.vue', '// @ts-ignore\n', '@ts-ignore'],
];

for (const [name, path, source, directive] of activeTail) {
  test(`${name} is a new suppression`, async (t) => {
    assert.deepEqual(await suppressions(t, path, source), [
      { kind: 'new-suppression', file: path, detail: `Added ${directive}` },
    ]);
  });
}

test('a trailing comment before JSDoc at end of file is a new suppression', async (t) => {
  assert.deepEqual(await suppressions(t, 'app.ts', 'run(); // eslint-disable-line\n/** docs */\n'), [
    { kind: 'new-suppression', file: 'app.ts', detail: 'Added eslint-disable' },
  ]);
});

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

test('diff config that reshapes hunks does not hide a new suppression', async (t) => {
  const before = 'run();\n\nrun();\n';
  const after = `start();\n${before}// @ts-ignore\nnext();\n`;
  assert.deepEqual(
    await suppressions(t, 'app.ts', after, before, [['diff.interHunkContext', '8'], ['diff.suppressBlankEmpty', 'true']]),
    [{ kind: 'new-suppression', file: 'app.ts', detail: 'Added @ts-ignore' }],
  );
});
