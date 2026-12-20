import assert from 'node:assert/strict';
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { initCommittedGitRepo } from '../cli-test-runner.test.fixture.js';
import { tryExecGitSyncInProcess, tryResolveLooseHeadSync } from './git.js';
import { withAmbientEnv } from './signing-env.js';
import { selectAffectedTestUnits } from './test-impact.js';

const isolatedGitEnv: NodeJS.ProcessEnv = {
  PATH: `${dirname(process.execPath)}${delimiter}/usr/bin${delimiter}/bin`,
  GIT_CONFIG_NOSYSTEM: '1',
  GIT_CONFIG_GLOBAL: '/dev/null',
  GIT_ATTR_NOSYSTEM: '1',
};

const selectAffected = (arg: Parameters<typeof selectAffectedTestUnits>[0]) =>
  withAmbientEnv(isolatedGitEnv, () => selectAffectedTestUnits(arg));

async function createImpactFixture(t: TestContext, files: Readonly<Record<string, string>>) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'svega-test-impact-widen-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const repo = join(root, 'repo');
  await mkdir(repo);
  initCommittedGitRepo(repo, files, 'Initial impact graph');
  const baseSha = tryResolveLooseHeadSync(repo);
  assert.ok(baseSha !== undefined);
  return { root, repo, baseSha };
}

test('selectAffectedTestUnits widens to full suite when known edits mix with config changes, dynamic imports, or broken specifiers', async (t) => {
  const { repo } = await createImpactFixture(t, {
    'package.json': JSON.stringify({ name: 'widen-fixture', type: 'module' }),
    'src/a.ts': 'export const a = 1;\n',
    'src/a.test.ts': 'import { a } from "./a.js";\nvoid a;\n',
    'src/b.ts': 'export const b = 2;\n',
    'src/b.test.ts': 'import { b } from "./b.js";\nvoid b;\n',
  });

  await writeFile(join(repo, 'src/a.ts'), 'export const a = 10;\n');
  await writeFile(join(repo, 'package.json'), JSON.stringify({ name: 'widen-fixture', type: 'module', version: '1.0.1' }));
  const mixedConfig = await selectAffected({ worktreeRoot: repo });
  assert.equal(mixedConfig.mode, 'widened-full');
  assert.equal(mixedConfig.widenedReason, 'non-module-change:package.json');
  assert.deepEqual(mixedConfig.selectedUnits, ['src/a.test.ts', 'src/b.test.ts']);

  await writeFile(join(repo, 'package.json'), JSON.stringify({ name: 'widen-fixture', type: 'module' }));
  assert.notEqual(tryExecGitSyncInProcess(repo, ['add', 'package.json'], isolatedGitEnv), undefined);

  await writeFile(join(repo, 'src/b.ts'), 'export const load = (name: string) => import(name);\n');
  const withDynamic = await selectAffected({ worktreeRoot: repo });
  assert.equal(withDynamic.mode, 'widened-full');
  assert.equal(withDynamic.widenedReason, 'dynamic-import:src/b.ts');
  assert.deepEqual(withDynamic.selectedUnits, ['src/a.test.ts', 'src/b.test.ts']);

  await writeFile(join(repo, 'src/b.ts'), 'import { ghost } from "./does-not-exist.js";\nexport const b = ghost;\n');
  const withUnresolved = await selectAffected({ worktreeRoot: repo });
  assert.equal(withUnresolved.mode, 'widened-full');
  assert.equal(withUnresolved.widenedReason, 'unresolved-import:src/b.ts:./does-not-exist.js');
  assert.deepEqual(withUnresolved.selectedUnits, ['src/a.test.ts', 'src/b.test.ts']);
});
