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

let cachedSuppressionActiveTemplate: string | undefined;

function ensureSuppressionActiveTemplate(): string {
  if (cachedSuppressionActiveTemplate === undefined) {
    const tplRoot = realpathSync(mkdtempSync(join(tmpdir(), 'svega-supp-act-tpl-')));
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
    cachedSuppressionActiveTemplate = join(tplRepo, '.git');
  }
  return cachedSuppressionActiveTemplate;
}

async function suppressions(t: TestContext, path: string, after: string, before = '') {
  const cache = resolveCacheRoot();
  await mkdir(cache, { recursive: true });
  const repo = await mkdtemp(join(await realpath(cache), 'verdict-suppression-active-'));
  t.after(() => rm(repo, { recursive: true, force: true }));
  copyTemplateDirSync(ensureSuppressionActiveTemplate(), join(repo, '.git'));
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

const active: readonly (readonly [string, string, string, string])[] = [
  ['ts-ignore line comment', 'app.ts', '// @ts-ignore\nrun();\n', '@ts-ignore'],
  ['ts-expect-error trailing comment', 'app.mts', 'run(); // @ts-expect-error\n', '@ts-expect-error'],
  ['ts-nocheck comment', 'app.cts', '// @ts-nocheck\n', '@ts-nocheck'],
  ['eslint-disable block comment', 'app.js', '/* eslint-disable */\nrun();\n', 'eslint-disable'],
  ['JSX expression comment', 'app.jsx', 'const v = <p>\n  {/* eslint-disable-next-line */}\n</p>;\n', 'eslint-disable'],
  ['comment inside a template substitution', 'app.ts', 'const s = `${\n  // @ts-ignore\n  run()}`;\n', '@ts-ignore'],
];

for (const [name, path, source, directive] of active) {
  test(`${name} is a new suppression`, async (t) => {
    assert.deepEqual(await suppressions(t, path, source), [
      { kind: 'new-suppression', file: path, detail: `Added ${directive}` },
    ]);
  });
}
