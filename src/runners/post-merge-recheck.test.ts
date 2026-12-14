import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdtemp, readFile, readdir, realpath, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { after, before, test, type TestContext } from 'node:test';
import { pathToFileURL } from 'node:url';
import { ensureDir, resolveCacheRoot } from '../core/cache.js';
import { execGit } from '../core/git.js';
import { recheckLandedFeatures, type LandedPolicy, type LandedRecheckOptions } from './post-merge-recheck.js';

const inherited = process.env;
before(() => {
  process.env = {
    ...Object.fromEntries(Object.entries(inherited).filter(([name]) => !name.startsWith('GIT_'))),
    GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', GIT_ATTR_NOSYSTEM: '1',
    GIT_CONFIG_COUNT: '2', GIT_CONFIG_KEY_0: 'core.excludesFile', GIT_CONFIG_VALUE_0: '/dev/null',
    GIT_CONFIG_KEY_1: 'core.attributesFile', GIT_CONFIG_VALUE_1: '/dev/null',
  };
});
after(() => { process.env = inherited; });

const origin = { packId: 'approved', scope: 'project' } as const;
const entry = { id: 'rename', driverId: 'reader', coveredFiles: ['old.txt', 'new.txt'], required: true, origin };
const policyDigest = 'a'.repeat(64);

async function fixture(t: TestContext, format: 'sha1' | 'sha256' = 'sha1') {
  const cache = resolveCacheRoot();
  await ensureDir(cache);
  const root = await realpath(await mkdtemp(join(cache, 'landed recheck-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const repoRoot = join(root, 'caller');
  const cacheRoot = join(root, 'external');
  const calls = join(root, 'calls');
  const git = async (...args: string[]) => (await execGit(repoRoot, [
    '-c', 'user.name=fixture', '-c', 'user.email=fixture@example.invalid', ...args,
  ])).trim();
  await execGit(root, ['init', '--template=', '-b', 'main', `--object-format=${format}`, repoRoot]);
  await git('config', 'uploadpack.allowFilter', 'true');
  await writeFile(join(repoRoot, 'old.txt'), 'true');
  await git('add', 'old.txt');
  await git('commit', '-qm', 'initial');
  const clone = async (name: string, ...args: string[]) => {
    await execGit(root, ['clone', '-q', '--template=', ...args, pathToFileURL(repoRoot).href, name]);
    return join(root, name);
  };
  const driver: LandedPolicy['drivers'][number] = {
    id: 'reader', origin, kind: 'cli', envTemplate: { SVEGA_EXPECTED_JSON: 'true', CALLS: calls },
    exercise: `
      echo "$SVEGA_FEATURE_ID $SVEGA_BASE_SHA $SVEGA_HEAD_SHA" >> "$CALLS"
      case "$SVEGA_FEATURE_ID" in
        mismatch) echo false > "$SVEGA_OBSERVED_JSON" ;;
        broken) exit 1 ;;
        missing) exit 0 ;;
        *) cat new.txt > "$SVEGA_OBSERVED_JSON" ;;
      esac
    `,
  };
  const policy: LandedPolicy = {
    featureMap: [entry], drivers: [driver], isTrusted: ({ packId }) => packId === origin.packId, policyDigest,
  };
  const loaded: string[] = [];
  const merge = async (): Promise<LandedRecheckOptions> => {
    await git('switch', '-qc', 'feature');
    await git('mv', 'old.txt', 'new.txt');
    await git('commit', '-qm', 'rename');
    await git('switch', '-q', 'main');
    await writeFile(join(repoRoot, 'main.txt'), 'trunk');
    await git('add', 'main.txt');
    await git('commit', '-qm', 'advance main');
    await git('merge', '-q', '--no-ff', '-m', 'merge', 'feature');
    const mergeCommitSha = await git('rev-parse', 'HEAD');
    return {
      repoRoot, cacheRoot, mergeCommitSha, changedFileCount: 1,
      loadPolicy: async (tree) => {
        loaded.push(tree);
        assert.equal(dirname(tree), cacheRoot);
        assert.equal((await execGit(tree, ['rev-parse', 'HEAD'])).trim(), mergeCommitSha);
        assert.equal(await execGit(tree, ['status', '--porcelain']), '');
        assert.equal(await readFile(join(tree, 'new.txt'), 'utf8'), 'true');
        assert.equal(await readFile(join(tree, 'main.txt'), 'utf8'), 'trunk');
        return policy;
      },
    };
  };
  return { merge, clone, git, calls, loaded, policy, driver };
}

async function gitFiles(repo: string) {
  const files = await readdir(join(repo, '.git'), { recursive: true, withFileTypes: true });
  const paths = files.filter((file) => file.isFile()).map((file) => join(file.parentPath, file.name)).sort();
  return Promise.all(paths.map(async (path) => [path, await readFile(path, 'base64')]));
}

test('runs both names of a rename on the local merge and leaves the dirty caller intact', async (t) => {
  const { merge, git, calls, loaded } = await fixture(t);
  const options = await merge();
  const { repoRoot, cacheRoot, mergeCommitSha } = options;
  await git('switch', '-q', '--detach', 'HEAD^1');
  const parent = await git('rev-parse', 'HEAD');
  await writeFile(join(repoRoot, 'old.txt'), 'dirty');
  await writeFile(join(repoRoot, 'new.txt'), 'false');
  const before = await gitFiles(repoRoot);
  const result = await recheckLandedFeatures({
    ...options,
    loadPolicy: async (tree) => ({
      ...await options.loadPolicy(tree),
      featureMap: [
        { ...entry, id: 'old', coveredFiles: ['old.txt'] }, { ...entry, id: 'new', coveredFiles: ['new.txt'] },
        { ...entry, id: 'optional', required: false }, { ...entry, id: 'main', coveredFiles: ['main.txt'] },
      ],
    }),
  });
  assert.deepEqual(result, {
    status: 'passed', selected: ['old', 'new'], regressed: [], unproven: [], unscoped: false, reasons: [], policyDigest,
  });
  assert.equal(loaded.length, 1);
  assert.equal(await readFile(calls, 'utf8'), `old ${parent} ${mergeCommitSha}\nnew ${parent} ${mergeCommitSha}\n`);
  assert.deepEqual(await gitFiles(repoRoot), before);
  assert.equal(await readFile(join(repoRoot, 'old.txt'), 'utf8'), 'dirty');
  assert.equal(await readFile(join(repoRoot, 'new.txt'), 'utf8'), 'false');
  assert.deepEqual(await readdir(cacheRoot), []);
});

test('one rename cannot prove two PR files or cover an unmapped previous name', async (t) => {
  const { merge, policy } = await fixture(t);
  const options = await merge();
  const result = await recheckLandedFeatures({
    ...options, changedFileCount: 2,
    loadPolicy: async () => ({ ...policy, featureMap: [{ ...entry, coveredFiles: ['new.txt'] }] }),
  });
  assert.deepEqual(result, {
    status: 'not-proven', selected: ['rename'], regressed: [], unproven: [], unscoped: true, policyDigest,
    reasons: [
      'The first-parent diff (1 files) does not account for the pull request (2 files).',
      'No required feature covers: old.txt',
    ],
  });
});

test('keeps absent coverage separate from a selected feature without approval', async (t) => {
  const { merge, policy, calls } = await fixture(t);
  const options = await merge();
  const noMap = await recheckLandedFeatures({
    ...options, loadPolicy: async () => ({ ...policy, featureMap: [{ ...entry, required: false }] }),
  });
  assert.deepEqual(noMap, {
    status: 'not-proven', selected: [], regressed: [], unproven: [], unscoped: true, policyDigest,
    reasons: ['No required feature map is defined at the merged commit.'],
  });
  const refused = await recheckLandedFeatures({
    ...options, loadPolicy: async () => ({ ...policy, isTrusted: () => false }),
  });
  assert.deepEqual(refused, {
    status: 'not-proven', selected: ['rename'], regressed: [], unproven: ['rename'], unscoped: false, policyDigest,
    reasons: ['Feature rename comes from a pack that is not trusted.'],
  });
  assert.equal(existsSync(calls), false);
  assert.deepEqual(await readdir(options.cacheRoot), []);
});

test('missing observations alone leave a scoped feature unproven', async (t) => {
  const { merge, policy } = await fixture(t);
  const options = await merge();
  const result = await recheckLandedFeatures({
    ...options, loadPolicy: async () => ({ ...policy, featureMap: [{ ...entry, id: 'missing' }] }),
  });
  assert.equal(result.status, 'not-proven');
  assert.equal(result.unscoped, false);
  assert.deepEqual(result.unproven, ['missing']);
  assert.deepEqual(result.regressed, []);
  assert.match(result.reasons.join('\n'), /missing: The observation is missing/);
});

test('reports regressions alongside missing proof and never launches untrusted features or drivers', async (t) => {
  const { merge, calls, driver, policy } = await fixture(t);
  const options = await merge();
  const other = { ...origin, packId: 'other' };
  const result = await recheckLandedFeatures({
    ...options, loadPolicy: async () => ({
      ...policy, drivers: [driver, { ...driver, id: 'untrusted', origin: other }],
      featureMap: [
        { ...entry, id: 'unapproved', origin: other }, { ...entry, id: 'refused', driverId: 'untrusted' },
        ...['broken', 'mismatch', 'missing', 'works'].map((id) => ({ ...entry, id })),
      ],
    }),
  });
  assert.equal(result.status, 'regressed');
  assert.equal(result.unscoped, false);
  assert.deepEqual(result.selected, ['unapproved', 'refused', 'broken', 'mismatch', 'missing', 'works']);
  assert.deepEqual(result.regressed, ['broken', 'mismatch']);
  assert.deepEqual(result.unproven, ['unapproved', 'refused', 'missing']);
  assert.match(result.reasons.join('\n'), /Driver untrusted is not trusted/);
  assert.deepEqual((await readFile(calls, 'utf8')).trim().split('\n').map((line) => line.split(' ')[0]),
    ['broken', 'mismatch', 'missing', 'works']);
  assert.deepEqual(await readdir(options.cacheRoot), []);
});

async function unreadable(options: LandedRecheckOptions, reason: RegExp) {
  const result = await recheckLandedFeatures(options);
  assert.match(result.reasons[0] ?? '', reason);
  assert.deepEqual(result, {
    status: 'not-proven', reasons: [result.reasons[0]], selected: [], regressed: [], unproven: [], unscoped: true,
  });
}

test('policy refusal stops selection and removes the disposable checkout', async (t) => {
  const { merge, calls } = await fixture(t);
  const options = await merge();
  await unreadable({ ...options, loadPolicy: async () => { throw new Error('changed after approval'); } }, /changed after approval/);
  assert.equal(existsSync(calls), false);
  assert.deepEqual(await readdir(options.cacheRoot), []);
});

test('a missing merge or missing blobs leave partial clone packs untouched without loading policy', async (t) => {
  const { merge, clone, loaded, calls } = await fixture(t);
  const partial = await clone('partial', '--filter=blob:none');
  const options = await merge();
  const blobs = await clone('blobs', '--filter=blob:none', '--no-checkout');
  assert.equal((await execGit(partial, ['config', 'remote.origin.promisor'])).trim(), 'true');
  assert.equal((await execGit(blobs, ['rev-parse', 'HEAD'])).trim(), options.mergeCommitSha);
  assert.match(await execGit(blobs, ['rev-list', '--objects', '--missing=print', 'HEAD']), /^\?/m);
  for (const repoRoot of [partial, blobs]) {
    const before = await gitFiles(repoRoot);
    await unreadable({ ...options, repoRoot }, repoRoot === partial ? /not present locally/ : /.+/);
    assert.deepEqual(await gitFiles(repoRoot), before);
  }
  assert.deepEqual(loaded, []);
  assert.equal(existsSync(calls), false);
  assert.deepEqual(await readdir(options.cacheRoot), []);
});

test('a shallow parent, a SHA-256 prefix and an internal cache all fail before policy or cache creation', async (t) => {
  const { merge, clone, loaded, calls } = await fixture(t, 'sha256');
  const options = await merge();
  assert.equal(options.mergeCommitSha.length, 64);
  await unreadable({ ...options, repoRoot: await clone('shallow', '--depth=1') }, /first parent/);
  await unreadable({ ...options, mergeCommitSha: options.mergeCommitSha.slice(0, 40) }, /not present locally/);
  const cacheRoot = join(options.repoRoot, 'cache');
  await unreadable({ ...options, cacheRoot }, /must be outside/);
  assert.deepEqual(loaded, []);
  assert.equal(existsSync(calls), false);
  assert.equal(existsSync(options.cacheRoot), false);
  assert.equal(existsSync(cacheRoot), false);
  const result = await recheckLandedFeatures({ ...options, changedFileCount: undefined });
  assert.equal(result.status, 'not-proven');
  assert.equal(result.unscoped, true);
  assert.deepEqual(result.selected, ['rename']);
  assert.deepEqual(result.reasons, ['The first-parent diff (1 files) does not account for the pull request (unknown files).']);
  assert.deepEqual(await readdir(options.cacheRoot), []);
});
