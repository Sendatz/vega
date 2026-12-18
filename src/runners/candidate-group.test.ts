import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, readdir, realpath, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { after, before, describe, test, type TestContext } from 'node:test';
import { ensureDir, resolveCacheRoot } from '../core/cache.js';
import { tryExecGitSyncInProcess } from '../core/git.js';

type ObjectFormat = 'sha1' | 'sha256';
type MergeGroupInput = {
  readonly repoRoot: string;
  readonly groupSha: string | undefined;
  readonly groupBaseSha: string | undefined;
  readonly trunkSha: string;
  readonly candidateTreeSha: string;
};

function fixtureEnvironment(): NodeJS.ProcessEnv {
  const inherited = Object.entries(process.env).filter(([name]) => !name.startsWith('GIT_'));
  return {
    ...Object.fromEntries(inherited), GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', GIT_ATTR_NOSYSTEM: '1',
    GIT_CONFIG_COUNT: '2', GIT_CONFIG_KEY_0: 'core.excludesFile', GIT_CONFIG_VALUE_0: '/dev/null',
    GIT_CONFIG_KEY_1: 'core.attributesFile', GIT_CONFIG_VALUE_1: '/dev/null',
  };
}

function replaceGitVariables(next: NodeJS.ProcessEnv): void {
  for (const name of Object.keys(process.env)) if (name.startsWith('GIT_')) delete process.env[name];
  Object.assign(process.env, Object.fromEntries(Object.entries(next).filter(([name]) => name.startsWith('GIT_'))));
}

describe('candidate group', () => {
const inheritedEnvironment = { ...process.env };
before(() => replaceGitVariables(fixtureEnvironment()));
after(() => replaceGitVariables(inheritedEnvironment));

function git(cwd: string, ...args: string[]): string {
  const env = fixtureEnvironment();
  const full = ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', '-c', 'commit.gpgSign=false', ...args];
  const fast = tryExecGitSyncInProcess(cwd, full, env);
  if (fast !== undefined) return fast.trim();
  return execFileSync('git', full, {
    cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], env,
  }).trim();
}

async function commit(cwd: string, name: string, value: string): Promise<string> {
  await writeFile(join(cwd, name), value);
  git(cwd, 'add', '-A');
  git(cwd, 'commit', '-q', '-m', value);
  return git(cwd, 'rev-parse', 'HEAD');
}

async function fixture(t: TestContext, objectFormat: ObjectFormat, suffix: string) {
  const cacheRoot = resolveCacheRoot();
  await ensureDir(cacheRoot);
  const root = await realpath(await mkdtemp(join(cacheRoot, 'candidate-group-test-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const repo = join(root, 'repo');
  await mkdir(repo);
  try {
    git(repo, 'init', '-q', '--template=', `--object-format=${objectFormat}`, '-b', 'main');
  } catch {
    t.skip(`Git does not support ${objectFormat} repositories`);
    return undefined;
  }
  const initial = await commit(repo, 'value', `initial-${suffix}`);
  const trunk = await commit(repo, 'trunk', `trunk-${suffix}`);
  git(repo, 'switch', '-q', '-c', 'feature');
  const feature = await commit(repo, 'feature', `feature-${suffix}`);
  const tree = git(repo, 'rev-parse', `${feature}^{tree}`);
  const group = git(repo, 'commit-tree', tree, '-p', trunk, '-p', feature, '-m', `group-${suffix}`);
  const wrongFirstParent = git(repo, 'commit-tree', tree, '-p', initial, '-p', feature, '-m', `wrong-${suffix}`);
  git(repo, 'tag', 'queue', group);
  return { root, repo, initial, trunk, feature, tree, group, wrongFirstParent };
}

async function state(repo: string): Promise<string> {
  return [
    (await readFile(join(repo, '.git', 'index'))).toString('base64'),
    git(repo, '--no-optional-locks', 'status', '--porcelain=v1', '-uall'),
    git(repo, 'for-each-ref'),
    git(repo, 'symbolic-ref', 'HEAD'),
    (await readdir(join(repo, '.git', 'objects'), { recursive: true })).sort().join('\n'),
  ].join('\n');
}

async function verify(input: MergeGroupInput): Promise<boolean> {
  const candidate = await import('./candidate.js');
  const match = (candidate as unknown as Record<string, unknown>)['matchesMergeGroup'];
  assert.equal(typeof match, 'function');
  return (match as (value: MergeGroupInput) => Promise<boolean>)(input);
}

for (const objectFormat of ['sha1', 'sha256'] as const) {
  test(`matches only the reviewed ${objectFormat} merge-group tree without changing the repository`, async (t) => {
    const f = await fixture(t, objectFormat, objectFormat);
    if (f === undefined) return;
    const other = await fixture(t, objectFormat, `other-${objectFormat}`);
    if (other === undefined) return;
    const before = await state(f.repo);
    const input: MergeGroupInput = {
      repoRoot: f.repo, groupSha: f.group, groupBaseSha: f.trunk, trunkSha: f.trunk, candidateTreeSha: f.tree,
    };

    assert.equal(await verify(input), true);
    assert.equal(await verify({ ...input, candidateTreeSha: git(f.repo, `rev-parse`, `${f.trunk}^{tree}`) }), false);
    assert.equal(await verify({ ...input, groupBaseSha: f.initial }), false);
    assert.equal(await verify({ ...input, groupSha: f.wrongFirstParent }), false);
    assert.equal(await verify({ ...input, groupSha: other.group }), false);
    assert.equal(await verify({ ...input, groupSha: 'f'.repeat(f.group.length) }), false);
    assert.equal(await verify({ ...input, groupSha: f.group.slice(0, 12) }), false);
    assert.equal(await verify({ ...input, groupSha: 'a'.repeat(f.group.length === 40 ? 64 : 40) }), false);
    assert.equal(await verify({ ...input, groupSha: 'queue' }), false);
    assert.equal(await verify({ ...input, groupSha: undefined }), false);
    assert.equal(await verify({ ...input, groupBaseSha: undefined }), false);
    assert.equal(await verify({ ...input, groupBaseSha: '0'.repeat(f.trunk.length) }), false);
    assert.equal(await verify({ ...input, trunkSha: undefined as unknown as string }), false);
    assert.equal(await verify({ ...input, trunkSha: '0'.repeat(f.trunk.length) }), false);
    assert.equal(await verify({ ...input, candidateTreeSha: undefined as unknown as string }), false);
    assert.equal(await verify({ ...input, candidateTreeSha: '0'.repeat(f.tree.length) }), false);
    assert.equal(await verify({ ...input, groupSha: '0'.repeat(f.group.length) }), false);
    assert.equal(await verify({ ...input, groupSha: f.group.toUpperCase() }), false);
    assert.equal(await verify({ ...input, groupSha: f.tree }), false);
    assert.equal(await verify({ ...input, repoRoot: '' }), false);
    assert.equal(await verify({ ...input, repoRoot: join(f.root, 'missing') }), false);

    const wrongRuntimeValues = [null, 1, true, {}, []];
    for (const value of wrongRuntimeValues) {
      assert.equal(await verify(value as unknown as MergeGroupInput), false);
      assert.equal(await verify({ ...input, groupSha: value as unknown as string }), false);
      assert.equal(await verify({ ...input, groupBaseSha: value as unknown as string }), false);
      assert.equal(await verify({ ...input, repoRoot: value as unknown as string }), false);
      assert.equal(await verify({ ...input, trunkSha: value as unknown as string }), false);
      assert.equal(await verify({ ...input, candidateTreeSha: value as unknown as string }), false);
    }
    assert.equal(await state(f.repo), before);
  });
}
});
