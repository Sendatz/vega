import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { initCommittedGitRepo, runCliInProcess } from './cli-test-runner.test.fixture.js';
import { tryCommitAllLooseSync, tryIsWorktreeCleanAtCommit, tryResolveLooseHeadSync } from './core/git.js';
import { withAmbientEnv } from './core/signing-env.js';

const isolatedGitEnv: NodeJS.ProcessEnv = {
  ...process.env,
  GIT_CONFIG_GLOBAL: '/dev/null',
  GIT_CONFIG_NOSYSTEM: '1',
  GIT_ATTR_NOSYSTEM: '1',
};

function commit(root: string, files: Readonly<Record<string, string>>, message: string): string {
  for (const [path, text] of Object.entries(files)) {
    const target = join(root, path);
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, text);
  }
  const sha = withAmbientEnv(isolatedGitEnv, () => tryCommitAllLooseSync(root, { message }));
  assert.ok(sha !== undefined);
  return sha;
}

async function invoke(repo: string, policy: string, base: string, head: string) {
  const result = await runCliInProcess(
    ['audit-architecture', '--cwd', repo, '--policy', policy, '--base', base, '--head', head, '--json'],
    { cwd: repo, env: isolatedGitEnv },
  );
  return { code: result.code, stdout: result.stdout, stderr: result.stderr };
}

interface AuditJson {
  readonly status: 'pass' | 'fail';
  readonly findings: readonly {
    readonly ruleId: string;
    readonly file: string;
    readonly line: number;
    readonly introduced: boolean;
  }[];
  readonly blocking: readonly { readonly ruleId: string; readonly file: string; readonly line: number }[];
  readonly migrationPreview: readonly { readonly file: string; readonly oldText: string; readonly newText: string }[];
}

function resultOf(invocation: Awaited<ReturnType<typeof invoke>>): AuditJson {
  assert.equal(invocation.stderr, '');
  assert.ok(invocation.code === 0 || invocation.code === 1);
  return JSON.parse(invocation.stdout) as AuditJson;
}

test('audit-architecture CLI reports policy findings and previews from committed revisions', async (t) => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'svega-cli-architecture-cases-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const repo = join(root, 'repo');
  const policyPath = join(root, 'policy.json');
  writeFileSync(policyPath, JSON.stringify({
    modules: [
      { id: 'app', root: 'src/app', allow: ['core'] },
      { id: 'core', root: 'src/core', allow: [] },
      { id: 'lib', root: 'src/lib', allow: [] },
    ],
    retired: [
      { module: 'core', export: 'oldFetch', replacement: 'fetchData' },
      { module: 'core', export: 'oldShape', replacement: 'Shape' },
    ],
  }));

  initCommittedGitRepo(repo, {
    'src/app/use.ts': 'export const app = true;\n',
    'src/core/data.ts': 'export const oldFetch = 1;\nexport const fetchData = 2;\n',
    'src/core/index.ts': "export * from './one.js';\nexport * from './two.js';\n",
    'src/core/one.ts': 'export const fetchData = 1;\n',
    'src/core/two.ts': 'export const fetchData = 2;\n',
    'src/core/type-api.ts': "export type { Shape } from './types.js';\n",
    'src/core/types.ts': 'export interface Shape {}\n',
    'src/core/value-api.ts': "export { Shape } from './values.js';\n",
    'src/core/values.ts': 'export class Shape {}\n',
    'src/lib/index.ts': 'export const library = true;\n',
  }, 'clean baseline');
  const base = withAmbientEnv(isolatedGitEnv, () => tryResolveLooseHeadSync(repo));
  assert.ok(base !== undefined);

  const mixed = commit(repo, {
    'src/app/allowed.ts': "import type { Shape } from '../core/type-api.js';\nexport type Allowed = Shape;\n",
    'src/app/competing.ts': "import { oldFetch } from '../core/index.js';\nexport const competing = oldFetch;\n",
    'src/app/duplicate.ts': "import { oldFetch as first } from '../core/data.js';\nimport { oldFetch as second } from '../core/data.js';\nexport const both = first + second;\n",
    'src/app/type-target.ts': "import { oldShape } from '../core/type-api.js';\nexport const typeTarget = oldShape;\n",
    'src/app/value-target.ts': "import { oldShape as localShape } from '../core/value-api.js';\nexport const valueTarget = localShape;\n",
    'src/core/leak.ts': "import { app } from '../app/use.js';\nexport const leak = app;\n",
  }, 'introduce architecture cases');

  assert.equal(await withAmbientEnv(isolatedGitEnv, () => tryIsWorktreeCleanAtCommit(repo, mixed)), true);
  const mixedInvocation = await invoke(repo, policyPath, base, mixed);
  const mixedJson = resultOf(mixedInvocation);
  assert.equal(mixedInvocation.code, 1);
  assert.equal(mixedJson.status, 'fail');
  assert.deepEqual(mixedJson.findings.map(({ ruleId, file, line, introduced }) => [ruleId, file, line, introduced]), [
    ['architecture/retired-import', 'src/app/competing.ts', 1, true],
    ['architecture/retired-import', 'src/app/duplicate.ts', 1, true],
    ['architecture/retired-import', 'src/app/duplicate.ts', 2, true],
    ['architecture/retired-import', 'src/app/type-target.ts', 1, true],
    ['architecture/retired-import', 'src/app/value-target.ts', 1, true],
    ['architecture/forbidden-edge', 'src/core/leak.ts', 1, true],
  ]);
  assert.deepEqual(mixedJson.blocking.map(({ ruleId, file, line }) => [ruleId, file, line]), [
    ['architecture/retired-import', 'src/app/competing.ts', 1],
    ['architecture/retired-import', 'src/app/duplicate.ts', 1],
    ['architecture/retired-import', 'src/app/duplicate.ts', 2],
    ['architecture/retired-import', 'src/app/type-target.ts', 1],
    ['architecture/retired-import', 'src/app/value-target.ts', 1],
    ['architecture/forbidden-edge', 'src/core/leak.ts', 1],
  ]);
  assert.deepEqual(mixedJson.migrationPreview.map(({ file, oldText, newText }) => [file, oldText, newText]), [
    ['src/app/duplicate.ts', 'oldFetch as first', 'fetchData as first'],
    ['src/app/duplicate.ts', 'oldFetch as second', 'fetchData as second'],
    ['src/app/value-target.ts', 'oldShape as localShape', 'Shape as localShape'],
  ]);
  assert.equal(await withAmbientEnv(isolatedGitEnv, () => tryIsWorktreeCleanAtCommit(repo, mixed)), true);

  const repeated = await invoke(repo, policyPath, base, mixed);
  assert.equal(repeated.code, mixedInvocation.code);
  assert.deepEqual(resultOf(repeated), mixedJson);

  const clean = commit(repo, {
    'src/app/allowed.ts': 'export type Allowed = string;\n',
    'src/app/competing.ts': 'export const competing = 1;\n',
    'src/app/duplicate.ts': 'export const both = 3;\n',
    'src/app/type-target.ts': 'export const typeTarget = true;\n',
    'src/app/value-target.ts': 'export const valueTarget = true;\n',
    'src/core/leak.ts': 'export const leak = true;\n',
  }, 'remove architecture violations');
  const cleanBefore = readFileSync(join(repo, 'src/app/use.ts'), 'utf8');
  assert.equal(await withAmbientEnv(isolatedGitEnv, () => tryIsWorktreeCleanAtCommit(repo, clean)), true);
  const cleanAudit = await invoke(repo, policyPath, mixed, clean);
  assert.equal(cleanAudit.code, 0, cleanAudit.stderr);
  const cleanJson = resultOf(cleanAudit);
  assert.equal(cleanJson.status, 'pass');
  assert.deepEqual(cleanJson.findings, []);
  assert.deepEqual(cleanJson.blocking, []);
  assert.deepEqual(cleanJson.migrationPreview, []);
  assert.equal(await withAmbientEnv(isolatedGitEnv, () => tryIsWorktreeCleanAtCommit(repo, clean)), true);
  assert.equal(readFileSync(join(repo, 'src/app/use.ts'), 'utf8'), cleanBefore);

  const reintroduced = commit(repo, {
    'src/app/reintroduced.ts': "import { oldFetch } from '../core/data.js';\nexport const value = oldFetch;\n",
  }, 'reintroduce retired API use');
  const reintroducedAudit = await invoke(repo, policyPath, clean, reintroduced);
  assert.equal(reintroducedAudit.code, 1);
  const reintroducedJson = resultOf(reintroducedAudit);
  assert.equal(reintroducedJson.status, 'fail');
  assert.deepEqual(reintroducedJson.findings.map(({ ruleId, file, line, introduced }) => [ruleId, file, line, introduced]), [
    ['architecture/retired-import', 'src/app/reintroduced.ts', 1, true],
  ]);
  assert.deepEqual(reintroducedJson.blocking.map(({ file, line }) => [file, line]), [['src/app/reintroduced.ts', 1]]);
  assert.deepEqual(reintroducedJson.migrationPreview.map(({ oldText, newText }) => [oldText, newText]), [['oldFetch', 'fetchData as oldFetch']]);
});
