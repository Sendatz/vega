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

let cachedSuppressionGitTemplate: string | undefined;

function ensureSuppressionGitTemplate(): string {
  if (cachedSuppressionGitTemplate === undefined) {
    const tplRoot = realpathSync(mkdtempSync(join(tmpdir(), 'svega-supp-tpl-')));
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
