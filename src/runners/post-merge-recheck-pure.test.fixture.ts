import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { mkdtemp, readFile, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import type { TestContext } from 'node:test';
import { deflateSync } from 'node:zlib';
import { copyDirSync, ensureDir, resolveCacheRoot } from '../core/cache.js';
import { tryIsWorktreeCleanAtHead, tryResolveLooseCommit } from '../core/git.js';
import { recheckLandedFeatures, type LandedPolicy, type LandedRecheckOptions } from './post-merge-recheck.js';

export const origin = { packId: 'approved', scope: 'project' } as const;
export const entry = { id: 'rename', driverId: 'reader', coveredFiles: ['old.txt', 'new.txt'], required: true, origin };
export const policyDigest = 'a'.repeat(64);

interface PureTemplateSet {
  readonly mergedDir: string;
  readonly mergeCommitSha: string;
}

let cachedPureTpl: PureTemplateSet | undefined;

function writeLooseObj(gitDir: string, kind: 'blob' | 'tree' | 'commit', body: Buffer): string {
  const payload = Buffer.concat([Buffer.from(`${kind} ${body.length}\0`, 'latin1'), body]);
  const sha = createHash('sha1').update(payload).digest('hex');
  const dir = join(gitDir, 'objects', sha.slice(0, 2));
  const dest = join(dir, sha.slice(2));
  if (!statSync(dest, { throwIfNoEntry: false })?.isFile()) {
    mkdirSync(dir, { recursive: true });
    writeFileSync(dest, deflateSync(payload));
  }
  return sha;
}

function buildTree(gitDir: string, files: Readonly<Record<string, string>>): string {
  const entries = Object.entries(files)
    .sort(([a], [b]) => Buffer.compare(Buffer.from(a), Buffer.from(b)))
    .map(([name, content]) => {
      const blobSha = writeLooseObj(gitDir, 'blob', Buffer.from(content, 'utf8'));
      return Buffer.concat([Buffer.from(`100644 ${name}\0`, 'utf8'), Buffer.from(blobSha, 'hex')]);
    });
  return writeLooseObj(gitDir, 'tree', Buffer.concat(entries));
}

function buildCommit(gitDir: string, treeSha: string, parents: readonly string[], message: string): string {
  const lines = [
    `tree ${treeSha}`,
    ...parents.map((p) => `parent ${p}`),
    'author fixture <fixture@example.invalid> 1700000000 +0000',
    'committer fixture <fixture@example.invalid> 1700000000 +0000',
    '',
    `${message}\n`,
  ];
  return writeLooseObj(gitDir, 'commit', Buffer.from(lines.join('\n'), 'utf8'));
}

function getPureTemplateSet(): PureTemplateSet {
  if (cachedPureTpl !== undefined) return cachedPureTpl;
  const tplRoot = realpathSync(mkdtempSync(join(tmpdir(), 'svega-pmr-pure-')));
  process.once('exit', () => {
    try { rmSync(tplRoot, { recursive: true, force: true }); } catch {}
  });
  const mergedDir = join(tplRoot, 'merged');
  const gitDir = join(mergedDir, '.git');
  for (const sub of ['objects/info', 'objects/pack', 'refs/heads', 'refs/tags']) {
    mkdirSync(join(gitDir, sub), { recursive: true });
  }
  writeFileSync(join(gitDir, 'HEAD'), 'ref: refs/heads/main\n');
  writeFileSync(
    join(gitDir, 'config'),
    '[core]\n\trepositoryformatversion = 0\n\tfilemode = true\n\tbare = false\n\tlogallrefupdates = true\n',
  );
  const initTree = buildTree(gitDir, { 'old.txt': 'true' });
  const initCommit = buildCommit(gitDir, initTree, [], 'initial');
  const featTree = buildTree(gitDir, { 'new.txt': 'true' });
  const featCommit = buildCommit(gitDir, featTree, [initCommit], 'rename');
  const mainTree = buildTree(gitDir, { 'main.txt': 'trunk', 'old.txt': 'true' });
  const mainCommit = buildCommit(gitDir, mainTree, [initCommit], 'advance main');
  const mergeTree = buildTree(gitDir, { 'main.txt': 'trunk', 'new.txt': 'true' });
  const mergeCommitSha = buildCommit(gitDir, mergeTree, [mainCommit, featCommit], 'merge');
  writeFileSync(join(gitDir, 'refs', 'heads', 'main'), `${mergeCommitSha}\n`);
  writeFileSync(join(gitDir, 'refs', 'heads', 'feature'), `${featCommit}\n`);
  writeFileSync(join(mergedDir, 'main.txt'), 'trunk');
  writeFileSync(join(mergedDir, 'new.txt'), 'true');
  cachedPureTpl = { mergedDir, mergeCommitSha };
  return cachedPureTpl;
}

export async function pureFixture(t: TestContext) {
  const cache = resolveCacheRoot();
  await ensureDir(cache);
  const root = await realpath(await mkdtemp(join(cache, 'landed recheck pure-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const repoRoot = join(root, 'caller');
  const cacheRoot = join(root, 'external');
  const calls = join(root, 'calls');
  const tpl = getPureTemplateSet();
  copyDirSync(tpl.mergedDir, repoRoot);
  const driver: LandedPolicy['drivers'][number] = {
    id: 'reader', origin, kind: 'cli', envTemplate: { SVEGA_EXPECTED_JSON: 'true', CALLS: calls },
    exercise: 'cat new.txt > "$SVEGA_OBSERVED_JSON"',
  };
  const policy: LandedPolicy = {
    featureMap: [entry], drivers: [driver], isTrusted: ({ packId }) => packId === origin.packId, policyDigest,
  };
  const options: LandedRecheckOptions = {
    repoRoot, cacheRoot, mergeCommitSha: tpl.mergeCommitSha, changedFileCount: 1,
    loadPolicy: async (tree) => {
      assert.equal(dirname(tree), cacheRoot);
      assert.equal(await tryResolveLooseCommit(tree, 'HEAD'), tpl.mergeCommitSha);
      assert.equal(await tryIsWorktreeCleanAtHead(tree), true);
      assert.equal(await readFile(join(tree, 'new.txt'), 'utf8'), 'true');
      assert.equal(await readFile(join(tree, 'main.txt'), 'utf8'), 'trunk');
      return policy;
    },
  };
  return { options, calls, policy };
}

export async function unreadable(options: LandedRecheckOptions, reason: RegExp) {
  const result = await recheckLandedFeatures(options);
  assert.match(result.reasons[0] ?? '', reason);
  assert.deepEqual(result, {
    status: 'not-proven', reasons: [result.reasons[0]], selected: [], regressed: [], unproven: [], unscoped: true,
  });
}
