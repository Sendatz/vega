import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import { resolveCachePaths } from '../core/cache.js';
import { execFixtureGit } from '../core/git-setup.test.fixture.js';
import { execGit } from '../core/git.js';
import { detectWorkspaceRoots } from '../core/stack-detector.js';
import { runTsJsPolicyAudit } from './ts-js.js';

for (const name of Object.keys(process.env)) {
  if (name.startsWith('GIT_')) delete process.env[name];
}
process.env.GIT_CONFIG_NOSYSTEM = '1';
process.env.GIT_CONFIG_GLOBAL = '/dev/null';
process.env.GIT_ATTR_NOSYSTEM = '1';

const bad = 'export const value = (input?: string) => input!;\n';

async function put(root: string, file: string, contents = bad): Promise<void> {
  const path = join(root, file);
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, contents);
}

async function project(context: TestContext, git = true): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), 'svega-policy-inventory-'));
  context.after(() => rm(directory, { recursive: true, force: true }));
  const root = join(directory, 'target project é');
  await mkdir(root);
  if (git) execFixtureGit(root, ['init', '--quiet']);
  return root;
}

async function audit(root: string, workspaceRoots = detectWorkspaceRoots(root), targetFiles?: readonly string[]) {
  const result = await runTsJsPolicyAudit({
    profile: {
      stack: 'node-ts', worktreeRoot: root, worktreeId: 'fixture', projectName: 'fixture',
      baseRef: 'HEAD', baseSha: 'base',
      scope: { baseRef: 'HEAD', baseSha: 'base', changedFiles: [], changedLines: new Map() },
      workspaceRoots, policyPreset: 'standard',
    },
    cachePaths: resolveCachePaths('node-ts', 'fixture', { SVEGA_CACHE_DIR: join(dirname(root), 'cache') }),
    svegaRoot: fileURLToPath(new URL('../..', import.meta.url)),
    ...(targetFiles === undefined ? {} : { targetFiles }),
  });
  assert.equal(result.error, undefined);
  return result.findings.map(({ file }) => file);
}

test('inferred src includes every assertion in a tracked sibling test directory', async (context) => {
  const root = await project(context);
  await put(root, 'src/main.ts');
  await put(root, 'test/already.e2e-spec.ts', bad.repeat(51).replaceAll('const value', 'let value'));
  await execGit(root, ['add', '.']);
  assert.deepEqual(detectWorkspaceRoots(root), ['src']);
  const files = await audit(root);
  assert.equal(files.length, 52);
  assert.equal(files.filter((file) => file === 'test/already.e2e-spec.ts').length, 51);
});

test('inferred app and pages inventory tracked and nonignored untracked TypeScript anywhere', async (context) => {
  const root = await project(context);
  const included = [
    'app/main.ts', 'e2e dir é/main.ts', 'pages/index.tsx', 'root.cts', 'test/tracked.mts', 'tools/forced.ts',
  ];
  for (const file of included) await put(root, file);
  await put(root, '.gitignore', 'generated/\ntools/forced.ts\n');
  await execGit(root, ['add', '.gitignore', 'app', 'test']);
  await execGit(root, ['add', '--force', 'tools/forced.ts']);
  await put(root, 'generated/output.ts');
  await put(root, 'node_modules/vendor/index.ts');
  await put(root, 'test/node_modules/vendor/index.ts');
  await put(root, 'script.js');
  assert.deepEqual(detectWorkspaceRoots(root), ['app', 'pages']);
  assert.deepEqual(await audit(root), included);
});

test('deleted and replaced tracked files are skipped', async (context) => {
  const root = await project(context);
  await put(root, 'src/main.ts');
  await put(root, 'test/removed.ts');
  await put(root, 'fixtures/nested.ts');
  await put(root, 'fixtures/deeper/nested.ts');
  await execGit(root, ['add', '.']);
  await rm(join(root, 'test'), { recursive: true });
  await rm(join(root, 'fixtures'), { recursive: true });
  await put(root, 'fixtures', 'now a file');
  assert.deepEqual(await audit(root), ['src/main.ts']);
});

test('inferred roots include files of a checked out submodule', async (context) => {
  const root = await project(context);
  const nested = join(root, 'src', 'shared');
  await mkdir(nested, { recursive: true });
  execFixtureGit(nested, ['init', '--quiet']);
  await put(nested, 'library.ts');
  await execGit(nested, ['add', '.']);
  await execGit(nested, ['-c', 'user.name=fixture', '-c', 'user.email=fixture@invalid', 'commit', '--quiet', '-m', 'fixture']);
  await execGit(root, ['add', 'src/shared']);
  assert.deepEqual(await audit(root), ['src/shared/library.ts']);
});

for (const git of [true, false]) {
  test(`symlinks are not followed ${git ? 'with' : 'without'} git`, async (context) => {
    const root = await project(context, git);
    const outside = join(dirname(root), 'outside');
    await put(outside, 'main.ts');
    await put(root, 'src/main.ts');
    await put(root, 'test/main.ts');
    await symlink(outside, join(root, 'linked-outside'));
    await symlink(join(root, 'test'), join(root, 'linked-inside'));
    await symlink(join(outside, 'main.ts'), join(root, 'linked.ts'));
    assert.deepEqual(await audit(root), ['src/main.ts', 'test/main.ts']);
    if (!git) return;
    await execGit(root, ['add', '.']);
    await rm(join(root, 'test'), { recursive: true });
    await symlink(outside, join(root, 'test'));
    assert.deepEqual(await audit(root), ['src/main.ts']);
  });
}

test('a tracked ignored link to a directory without a checkout is skipped unread', async (context) => {
  const root = await project(context);
  const outside = join(dirname(root), 'outside');
  await mkdir(join(outside, '.git'), { recursive: true });
  await put(outside, 'main.ts');
  await put(root, 'src/main.ts');
  await put(root, '.gitignore', 'linked\n');
  await symlink(outside, join(root, 'linked'));
  await execGit(root, ['add', '--force', 'linked']);
  assert.deepEqual(await audit(root), ['src/main.ts']);
});

test('a submodule reached through a linked parent directory is skipped unread', async (context) => {
  const root = await project(context);
  const outside = join(dirname(root), 'outside');
  await mkdir(join(outside, 'shared', '.git'), { recursive: true });
  await put(root, 'src/main.ts');
  const commit = '1'.repeat(40);
  execFixtureGit(root, ['update-index', '--add', '--cacheinfo', `160000,${commit},vendor/shared`]);
  await symlink(outside, join(root, 'vendor'));
  assert.deepEqual(await audit(root), ['src/main.ts']);
});

test('a project without git inventories sibling directories', async (context) => {
  const root = await project(context, false);
  await put(root, 'src/main.ts');
  await put(root, 'test/main.ts');
  await put(root, 'node_modules/vendor/index.ts');
  assert.deepEqual(await audit(root), ['src/main.ts', 'test/main.ts']);
});

test('declared workspaces and exclusions remain authoritative', async (context) => {
  const root = await project(context);
  await put(root, 'src/main.ts');
  await put(root, 'test/main.ts');
  await put(root, 'packages/kept/main.ts');
  await put(root, 'packages/excluded/main.ts');
  await put(root, 'package.json', JSON.stringify({ workspaces: ['src'] }));
  assert.deepEqual(await audit(root), ['src/main.ts']);
  await put(root, 'pnpm-workspace.yaml', 'packages:\n  - packages/*\n  - "!packages/excluded"\n');
  assert.deepEqual(await audit(root), ['packages/kept/main.ts']);
});

test('passed workspace patterns that differ from inferred folders remain authoritative', async (context) => {
  const root = await project(context);
  await put(root, 'src/main.ts');
  await put(root, 'test/main.ts');
  assert.deepEqual(await audit(root, ['test']), ['test/main.ts']);
  assert.deepEqual(await audit(root, ['src', '!test']), ['src/main.ts']);
});

test('explicit file selection is unchanged', async (context) => {
  const root = await project(context);
  await put(root, 'src/main.ts');
  await put(root, 'test/main.ts');
  await put(root, '.gitignore', 'generated/\n');
  await put(root, 'generated/output.ts');
  assert.deepEqual(await audit(root, ['src'], []), []);
  assert.deepEqual(await audit(root, ['src'], ['generated/output.ts']), ['generated/output.ts']);
});

test('a project with no TypeScript yields no findings', async (context) => {
  const root = await project(context);
  assert.deepEqual(await audit(root), []);
});
