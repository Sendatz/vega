import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { mkdtemp, readdir, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, type TestContext } from 'node:test';
import { pathToFileURL } from 'node:url';
import { inflateSync } from 'node:zlib';
import { copyDirSync, copyTemplateDirSync } from '../core/cache.js';
import { tryRefreshWorktreeIndexStatCacheSync } from '../core/git.js';
import { tryExecFixtureGitSync as tryExecGitSyncInProcess } from '../core/git-operations.test.fixture.js';
import { withLandedCandidate } from './landed-candidate.js';

export function installLandedCandidateGitEnv(): void {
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
}

export function git(cwd: string, ...args: string[]): string {
  const full = ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', ...args];
  const fast = tryExecGitSyncInProcess(cwd, full);
  if (fast !== undefined) return fast.trim();
  return execFileSync('git', full, {
    cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();
}

function createSyntheticCloneSync(sourceRepo: string, destDir: string, args: readonly string[]): string {
  const filterBlobNone = args.includes('--filter=blob:none');
  const noCheckout = args.includes('--no-checkout');
  const depthOne = args.includes('--depth=1');
  if (!filterBlobNone && !depthOne) {
    git(join(sourceRepo, '..'), 'clone', '-q', '--template=', ...args, pathToFileURL(sourceRepo).href, destDir);
    return destDir;
  }
  mkdirSync(destDir, { recursive: true });
  if (noCheckout) {
    copyDirSync(join(sourceRepo, '.git'), join(destDir, '.git'));
    if (existsSync(join(destDir, '.git', 'index'))) unlinkSync(join(destDir, '.git', 'index'));
  } else {
    copyDirSync(sourceRepo, destDir);
  }
  const cfgPath = join(destDir, '.git', 'config');
  const baseCfg = readFileSync(cfgPath, 'utf8');
  const originUrl = pathToFileURL(sourceRepo).href;
  if (filterBlobNone) {
    const ext = `${baseCfg.endsWith('\n') ? '' : '\n'}[extensions]\n\tpartialclone = origin\n[remote "origin"]\n\turl = ${originUrl}\n\tfetch = +refs/heads/*:refs/remotes/origin/*\n\tpromisor = true\n\tpartialclonefilter = blob:none\n`;
    writeFileSync(cfgPath, `${baseCfg.replace(/repositoryformatversion\s*=\s*0/, 'repositoryformatversion = 1')}${ext}`);
    const packDir = join(destDir, '.git', 'objects', 'pack');
    mkdirSync(packDir, { recursive: true });
    writeFileSync(join(packDir, 'pack-0000000000000000000000000000000000000000.promisor'), '');
    if (noCheckout) {
      const objRoot = join(destDir, '.git', 'objects');
      for (const bucket of readdirSync(objRoot)) {
        if (!/^[0-9a-f]{2}$/.test(bucket)) continue;
        const bucketDir = join(objRoot, bucket);
        for (const rest of readdirSync(bucketDir)) {
          const objFile = join(bucketDir, rest);
          const raw = inflateSync(readFileSync(objFile));
          if (raw.subarray(0, 5).toString('latin1') === 'blob ') {
            unlinkSync(objFile);
          }
        }
      }
    }
  } else if (depthOne) {
    const headSha = git(destDir, 'rev-parse', 'HEAD');
    writeFileSync(join(destDir, '.git', 'shallow'), `${headSha}\n`);
    const objRoot = join(destDir, '.git', 'objects');
    for (const bucket of readdirSync(objRoot)) {
      if (!/^[0-9a-f]{2}$/.test(bucket)) continue;
      const bucketDir = join(objRoot, bucket);
      for (const rest of readdirSync(bucketDir)) {
        const oid = `${bucket}${rest}`;
        if (oid === headSha) continue;
        const objFile = join(bucketDir, rest);
        const raw = inflateSync(readFileSync(objFile));
        if (raw.subarray(0, 7).toString('latin1') === 'commit ') {
          unlinkSync(objFile);
        }
      }
    }
  }
  return destDir;
}

export function hasMissingLooseBlobAtHead(repoRoot: string): boolean {
  const headSha = git(repoRoot, 'rev-parse', 'HEAD');
  const treeSha = git(repoRoot, 'rev-parse', `${headSha}^{tree}`);
  const objRoot = join(repoRoot, '.git', 'objects');
  const treeRaw = inflateSync(readFileSync(join(objRoot, treeSha.slice(0, 2), treeSha.slice(2))));
  const nul = treeRaw.indexOf(0);
  let offset = nul + 1;
  while (offset < treeRaw.length) {
    const sp = treeRaw.indexOf(0x20, offset);
    const en = treeRaw.indexOf(0x00, sp + 1);
    const oid = treeRaw.subarray(en + 1, en + 21).toString('hex');
    if (!existsSync(join(objRoot, oid.slice(0, 2), oid.slice(2)))) return true;
    offset = en + 21;
  }
  return false;
}

const baseRepoTemplates = new Map<'sha1' | 'sha256', string>();
let shortTmpRoot: string | undefined;

function getShortTmpRoot(): string {
  if (shortTmpRoot === undefined) {
    try {
      shortTmpRoot = realpathSync('/tmp');
    } catch {
      shortTmpRoot = realpathSync(tmpdir());
    }
  }
  return shortTmpRoot;
}

function getBaseRepoTemplate(format: 'sha1' | 'sha256'): string {
  const existing = baseRepoTemplates.get(format);
  if (existing !== undefined) return existing;
  const tplDir = mkdtempSync(join(getShortTmpRoot(), `lctpl-${format}-`));
  process.once('exit', () => {
    try { rmSync(tplDir, { recursive: true, force: true }); } catch {}
  });
  const tplRepo = join(tplDir, 'repo');
  git(tplDir, 'init', '-q', '--template=', `--object-format=${format}`, '-b', 'main', tplRepo);
  git(tplRepo, 'config', 'uploadpack.allowFilter', 'true');
  writeFileSync(join(tplRepo, 'old.txt'), 'original');
  git(tplRepo, 'add', 'old.txt');
  git(tplRepo, 'commit', '-qm', 'initial');
  baseRepoTemplates.set(format, tplRepo);
  return tplRepo;
}

export async function fixture(t: TestContext, format: 'sha1' | 'sha256' = 'sha1') {
  const root = await realpath(await mkdtemp(join(getShortTmpRoot(), 'lc-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const repoRoot = join(root, 'repo');
  const cacheRoot = join(root, 'external cache');
  copyTemplateDirSync(getBaseRepoTemplate(format), repoRoot);
  if (format === 'sha1') tryRefreshWorktreeIndexStatCacheSync(repoRoot);
  const clone = (name: string, ...args: string[]) => createSyntheticCloneSync(repoRoot, join(root, name), args);
  const merge = async () => {
    git(repoRoot, 'switch', '-qc', 'feature');
    git(repoRoot, 'mv', 'old.txt', 'new.txt');
    git(repoRoot, 'commit', '-qm', 'rename');
    git(repoRoot, 'switch', '-q', 'main');
    await writeFile(join(repoRoot, 'main.txt'), 'trunk');
    git(repoRoot, 'add', 'main.txt');
    git(repoRoot, 'commit', '-qm', 'advance main');
    const parent = git(repoRoot, 'rev-parse', 'HEAD');
    git(repoRoot, 'merge', '-q', '--no-ff', '-m', 'merge', 'feature');
    return { parent, mergeCommitSha: git(repoRoot, 'rev-parse', 'HEAD') };
  };
  return { repoRoot, cacheRoot, clone, merge };
}

export async function rejectsWithoutUse(input: Parameters<typeof withLandedCandidate>[0], message: string) {
  let calls = 0;
  await assert.rejects(withLandedCandidate(input, async () => { calls++; }), { message });
  assert.equal(calls, 0);
  assert.equal(existsSync(input.cacheRoot), false);
}

export async function packs(repoRoot: string) {
  return (await readdir(join(repoRoot, '.git', 'objects', 'pack'))).sort();
}
