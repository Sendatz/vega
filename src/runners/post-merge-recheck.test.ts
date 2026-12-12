import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { chmod, mkdir, mkdtemp, readFile, readdir, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { test, type TestContext } from 'node:test';
import { pathToFileURL } from 'node:url';
import { localCommit } from './candidate.js';
import { recheckLandedFeatures, type LandedPolicy, type LandedRecheck } from './post-merge-recheck.js';

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', '-c', 'commit.gpgSign=false', ...args], {
    cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();
}

async function commit(cwd: string, value: string): Promise<void> {
  await mkdir(join(cwd, 'app'), { recursive: true });
  await writeFile(join(cwd, 'app', 'value'), value);
  git(cwd, 'add', '-A');
  git(cwd, 'commit', '-q', '-m', value);
}

async function fixture(t: TestContext, objectFormat: 'sha1' | 'sha256' = 'sha1') {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'svega-landed-test-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const remote = join(root, 'remote');
  await mkdir(remote);
  git(remote, 'init', '-q', `--object-format=${objectFormat}`, '-b', 'main');
  git(remote, 'config', 'uploadpack.allowFilter', 'true');
  await commit(remote, 'initial');
  const clone = (name: string, ...args: string[]): string => {
    git(root, 'clone', '-q', ...args, pathToFileURL(remote).href, name);
    return join(root, name);
  };
  const merge = async (): Promise<string> => {
    git(remote, 'switch', '-q', '-c', 'feature');
    await commit(remote, 'landed');
    git(remote, 'switch', '-q', 'main');
    git(remote, 'merge', '-q', '--no-ff', '-m', 'merge', 'feature');
    return git(remote, 'rev-parse', 'HEAD');
  };
  return { root, remote, cacheRoot: join(root, 'cache'), clone, merge };
}

async function recheck(repoRoot: string, cacheRoot: string, mergeCommitSha: string) {
  const loaded: string[] = [];
  const policy: LandedPolicy = {
    featureMap: [{ id: 'other', driverId: 'other', required: true, coveredFiles: ['other'], origin: { packId: 'fixture', scope: 'project' } }],
    drivers: [], isTrusted: () => false, policyDigest: 'digest',
  };
  const result = await recheckLandedFeatures({
    repoRoot, cacheRoot, mergeCommitSha, changedFileCount: 1,
    loadPolicy: async (tree) => {
      loaded.push(await readFile(join(tree, 'app', 'value'), 'utf8'));
      return policy;
    },
  });
  return { result, loaded };
}

function unreadable(reason: string): LandedRecheck {
  return { status: 'not-proven', reasons: [reason], selected: [], regressed: [], unproven: [], unscoped: true };
}

function isLocal(repo: string, sha: string): boolean {
  try {
    git(repo, '--no-lazy-fetch', 'cat-file', '-e', `${sha}^{commit}`);
    return true;
  } catch {
    return false;
  }
}

async function packs(repo: string): Promise<string[]> {
  const common = resolve(repo, git(repo, 'rev-parse', '--git-common-dir'));
  return (await readdir(join(common, 'objects', 'pack'))).sort();
}

test('does not fetch a missing merge commit into a partial clone', async (t) => {
  const { cacheRoot, clone, merge } = await fixture(t);
  const partial = clone('partial', '--filter=blob:none');
  const landed = await merge();
  const before = await packs(partial);
  assert.equal(isLocal(partial, landed), false);
  const { result, loaded } = await recheck(partial, cacheRoot, landed);
  assert.deepEqual(result, unreadable(`Merge commit ${landed} is not present locally. Fetch it and run again.`));
  assert.deepEqual(loaded, []);
  assert.equal(isLocal(partial, landed), false);
  assert.deepEqual(await packs(partial), before);
});

test('rechecks a local merge commit against its first parent', async (t) => {
  const { cacheRoot, clone, merge } = await fixture(t);
  const landed = await merge();
  const { result, loaded } = await recheck(clone('full'), cacheRoot, landed);
  assert.deepEqual(loaded, ['landed']);
  assert.deepEqual(result.reasons, ['No required feature covers: app/value']);
});

test('refuses a shallow checkout that lacks the first parent', async (t) => {
  const { cacheRoot, clone, merge } = await fixture(t);
  const landed = await merge();
  const { result, loaded } = await recheck(clone('shallow', '--depth', '1'), cacheRoot, landed);
  assert.deepEqual(result, unreadable(`The first parent of ${landed} is not present locally.`));
  assert.deepEqual(loaded, []);
});

test('resolves only a literal full SHA-256 commit ID and its first parent', async (t) => {
  const { remote, cacheRoot, merge } = await fixture(t, 'sha256');
  const landed = await merge();
  const prefix = landed.slice(0, 40);
  assert.equal(landed.length, 64);
  assert.equal(await localCommit(remote, landed), landed);
  assert.equal(await localCommit(remote, landed, '^1'), git(remote, 'rev-parse', `${landed}^1`));
  assert.equal(await localCommit(remote, prefix), undefined);
  assert.equal(await localCommit(remote, prefix, '^1'), undefined);
  const { result, loaded } = await recheck(remote, cacheRoot, prefix);
  assert.deepEqual(result, unreadable(`Merge commit ${prefix} is not present locally. Fetch it and run again.`));
  assert.deepEqual(loaded, []);
});

test('refuses object IDs that do not name a commit', async (t) => {
  const { remote, merge } = await fixture(t);
  const landed = await merge();
  git(remote, 'tag', '-a', '-m', 'annotated', 'v1', landed);
  for (const revision of ['v1', `${landed}^{tree}`, `${landed}:app/value`]) {
    const object = git(remote, 'rev-parse', revision);
    assert.equal(await localCommit(remote, object), undefined, revision);
    assert.equal(await localCommit(remote, object, '^1'), undefined, revision);
  }
});

test('does not fetch when Git ignores GIT_NO_LAZY_FETCH', async (t) => {
  const { root, clone, merge } = await fixture(t);
  const partial = clone('partial', '--filter=blob:none');
  const landed = await merge();
  const before = await packs(partial);
  const realGit = execFileSync('/bin/sh', ['-c', 'command -v git'], { encoding: 'utf8' }).trim();
  const bin = join(root, 'bin');
  await mkdir(bin);
  await writeFile(join(bin, 'git'), `#!/bin/sh\nunset GIT_NO_LAZY_FETCH\nexec '${realGit}' "$@"\n`);
  await chmod(join(bin, 'git'), 0o700);
  const path = process.env['PATH'];
  process.env['PATH'] = `${bin}:${path ?? ''}`;
  const resolved = await localCommit(partial, landed).finally(() => { process.env['PATH'] = path; });
  assert.equal(resolved, undefined);
  assert.equal(isLocal(partial, landed), false);
  assert.deepEqual(await packs(partial), before);
});
