import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, readdir, realpath, rm, writeFile } from 'node:fs/promises';
import { delimiter, dirname, join } from 'node:path';
import { after, before, describe, test, type TestContext } from 'node:test';
import { deflateSync, inflateSync } from 'node:zlib';
import { ensureDir, resolveCacheRoot } from '../core/cache.js';
import { execGit, tryCommitAllLooseSync, tryExecGitSyncInProcess } from '../core/git.js';
import { withAmbientEnv } from '../core/signing-env.js';

type ObjectFormat = 'sha1' | 'sha256';
type MergeGroupInput = {
  readonly repoRoot: string;
  readonly groupSha: string | undefined;
  readonly groupBaseSha: string | undefined;
  readonly trunkSha: string;
  readonly candidateTreeSha: string;
};

function fixtureEnvironment(): NodeJS.ProcessEnv {
  return {
    PATH: `${dirname(process.execPath)}${delimiter}/usr/bin${delimiter}/bin`,
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_ATTR_NOSYSTEM: '1',
    GIT_CONFIG_COUNT: '2',
    GIT_CONFIG_KEY_0: 'core.excludesFile',
    GIT_CONFIG_VALUE_0: '/dev/null',
    GIT_CONFIG_KEY_1: 'core.attributesFile',
    GIT_CONFIG_VALUE_1: '/dev/null',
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

function readCommitTree(repo: string, commitSha: string): string {
  const raw = inflateSync(readFileSync(join(repo, '.git', 'objects', commitSha.slice(0, 2), commitSha.slice(2))));
  const tree = /^commit \d+\0tree ([0-9a-f]{40}|[0-9a-f]{64})\n/.exec(raw.subarray(0, 128).toString('latin1'))?.[1];
  assert.ok(tree !== undefined);
  return tree;
}

function writeMergeCommit(
  repo: string,
  format: ObjectFormat,
  treeSha: string,
  parents: readonly string[],
  message: string,
): string {
  const parentLines = parents.map((p) => `parent ${p}\n`).join('');
  const body = Buffer.from(
    `tree ${treeSha}\n${parentLines}author t <t@example.invalid> 0 +0000\ncommitter t <t@example.invalid> 0 +0000\n\n${message}\n`,
    'utf8',
  );
  const payload = Buffer.concat([Buffer.from(`commit ${body.length}\0`, 'latin1'), body]);
  const oid = createHash(format).update(payload).digest('hex');
  const bucket = join(repo, '.git', 'objects', oid.slice(0, 2));
  const dest = join(bucket, oid.slice(2));
  if (!existsSync(dest)) {
    mkdirSync(bucket, { recursive: true });
    writeFileSync(dest, deflateSync(payload));
  }
  return oid;
}

async function commit(cwd: string, name: string, value: string): Promise<string> {
  await writeFile(join(cwd, name), value);
  const env = fixtureEnvironment();
  const sha = withAmbientEnv(env, () =>
    tryCommitAllLooseSync(cwd, {
      message: value,
      authorName: 't',
      authorEmail: 't@example.invalid',
    }));
  assert.ok(sha !== undefined);
  return sha;
}

async function fixture(t: TestContext, objectFormat: ObjectFormat, suffix: string) {
  const cacheRoot = resolveCacheRoot();
  await ensureDir(cacheRoot);
  const root = await realpath(await mkdtemp(join(cacheRoot, 'candidate-group-test-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const repo = join(root, 'repo');
  await mkdir(repo);
  const env = fixtureEnvironment();
  assert.notEqual(
    tryExecGitSyncInProcess(repo, ['init', '-q', '--template=', `--object-format=${objectFormat}`, '-b', 'main'], env),
    undefined,
  );
  const initial = await commit(repo, 'value', `initial-${suffix}`);
  const trunk = await commit(repo, 'trunk', `trunk-${suffix}`);
  writeFileSync(join(repo, '.git', 'refs', 'heads', 'feature'), `${trunk}\n`);
  writeFileSync(join(repo, '.git', 'HEAD'), 'ref: refs/heads/feature\n');
  const feature = await commit(repo, 'feature', `feature-${suffix}`);
  const tree = readCommitTree(repo, feature);
  const group = writeMergeCommit(repo, objectFormat, tree, [trunk, feature], `group-${suffix}`);
  const wrongFirstParent = writeMergeCommit(repo, objectFormat, tree, [initial, feature], `wrong-${suffix}`);
  writeFileSync(join(repo, '.git', 'refs', 'tags', 'queue'), `${group}\n`);
  return { root, repo, initial, trunk, feature, tree, group, wrongFirstParent };
}

async function state(repo: string): Promise<string> {
  const env = fixtureEnvironment();
  return [
    (await readFile(join(repo, '.git', 'index'))).toString('base64'),
    await withAmbientEnv(env, () => execGit(repo, ['for-each-ref'])),
    (tryExecGitSyncInProcess(repo, ['symbolic-ref', 'HEAD'], env) ?? '').trim(),
    (await readdir(join(repo, '.git', 'objects'), { recursive: true })).sort().join('\n'),
  ].join('\n');
}

async function verify(input: MergeGroupInput): Promise<boolean> {
  const candidate = await import('./candidate.js');
  const match = (candidate as unknown as Record<string, unknown>)['matchesMergeGroup'];
  assert.equal(typeof match, 'function');
  return withAmbientEnv(fixtureEnvironment(), () => (match as (value: MergeGroupInput) => Promise<boolean>)(input));
}

for (const objectFormat of ['sha1', 'sha256'] as const) {
  test(`matches only the reviewed ${objectFormat} merge-group tree without changing the repository`, async (t) => {
    const f = await fixture(t, objectFormat, objectFormat);
    const other = await fixture(t, objectFormat, `other-${objectFormat}`);
    const before = await state(f.repo);
    const input: MergeGroupInput = {
      repoRoot: f.repo, groupSha: f.group, groupBaseSha: f.trunk, trunkSha: f.trunk, candidateTreeSha: f.tree,
    };

    assert.equal(await verify(input), true);
    assert.equal(await verify({ ...input, candidateTreeSha: readCommitTree(f.repo, f.trunk) }), false);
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
