import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { chmod, mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { after, before, describe, test, type TestContext } from 'node:test';
import { pathToFileURL } from 'node:url';
import { copyDirSync, ensureDir, resolveCacheRoot } from '../core/cache.js';
import { tryExecGitSyncInProcess } from '../core/git.js';
import { localCommit } from './candidate.js';

type ObjectFormat = 'sha1' | 'sha256';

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

describe('local commit', () => {
const inheritedEnvironment = { ...process.env };
before(() => replaceGitVariables(fixtureEnvironment()));
after(() => replaceGitVariables(inheritedEnvironment));

function shellQuote(value: string): string {
  return `'${value.replaceAll("'", "'\\''")}'`;
}

function git(cwd: string, ...args: string[]): string {
  const env = fixtureEnvironment();
  const full = ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', '-c', 'commit.gpgSign=false', '-c', 'gc.auto=0', ...args];
  const fast = tryExecGitSyncInProcess(cwd, full, env);
  if (fast !== undefined) return fast.trim();
  return execFileSync('git', full, {
    cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], env,
  }).trim();
}

const localCommitRemoteTpls = new Map<ObjectFormat, { readonly dir: string; readonly initial: string }>();

function getLocalCommitRemoteTemplate(objectFormat: ObjectFormat): { readonly dir: string; readonly initial: string } {
  const existing = localCommitRemoteTpls.get(objectFormat);
  if (existing !== undefined) return existing;
  const tplCache = resolveCacheRoot();
  mkdirSync(tplCache, { recursive: true });
  const tplRoot = realpathSync(mkdtempSync(join(tplCache, `svega-local-commit-tpl-${objectFormat}-`)));
  process.once('exit', () => {
    try { rmSync(tplRoot, { recursive: true, force: true }); } catch {}
  });
  const tplRemote = join(tplRoot, 'remote');
  mkdirSync(tplRemote);
  git(tplRemote, 'init', '-q', '--template=', `--object-format=${objectFormat}`, '-b', 'main');
  git(tplRemote, 'config', 'uploadpack.allowFilter', 'true');
  writeFileSync(join(tplRemote, 'value'), 'initial');
  git(tplRemote, 'add', '-A');
  git(tplRemote, 'commit', '-q', '-m', 'initial');
  const initial = git(tplRemote, 'rev-parse', 'HEAD');
  const created = { dir: tplRemote, initial };
  localCommitRemoteTpls.set(objectFormat, created);
  return created;
}

interface LocalCommitMergedTemplate {
  readonly remoteDir: string;
  readonly partialDir: string;
  readonly remoteUrl: string;
  readonly initial: string;
  readonly landed: string;
}

const localCommitMergedTpls = new Map<ObjectFormat, LocalCommitMergedTemplate>();

function getLocalCommitMergedTemplate(objectFormat: ObjectFormat): LocalCommitMergedTemplate {
  const existing = localCommitMergedTpls.get(objectFormat);
  if (existing !== undefined) return existing;
  const baseTpl = getLocalCommitRemoteTemplate(objectFormat);
  const tplCache = resolveCacheRoot();
  mkdirSync(tplCache, { recursive: true });
  const tplRoot = realpathSync(mkdtempSync(join(tplCache, `svega-local-commit-merged-tpl-${objectFormat}-`)));
  process.once('exit', () => {
    try { rmSync(tplRoot, { recursive: true, force: true }); } catch {}
  });
  const remoteDir = join(tplRoot, 'remote');
  copyDirSync(baseTpl.dir, remoteDir);
  const remoteUrl = pathToFileURL(remoteDir).href;
  git(tplRoot, 'clone', '-q', '--template=', '--filter=blob:none', remoteUrl, 'partial');
  const partialDir = join(tplRoot, 'partial');
  git(remoteDir, 'switch', '-q', '-c', 'feature');
  writeFileSync(join(remoteDir, 'value'), 'landed');
  git(remoteDir, 'add', '-A');
  git(remoteDir, 'commit', '-q', '-m', 'landed');
  git(remoteDir, 'switch', '-q', 'main');
  git(remoteDir, 'merge', '-q', '--no-ff', '-m', 'merge', 'feature');
  const landed = git(remoteDir, 'rev-parse', 'HEAD');
  const created: LocalCommitMergedTemplate = { remoteDir, partialDir, remoteUrl, initial: baseTpl.initial, landed };
  localCommitMergedTpls.set(objectFormat, created);
  return created;
}

async function fixture(t: TestContext, objectFormat: ObjectFormat = 'sha1') {
  const cacheRoot = resolveCacheRoot();
  await ensureDir(cacheRoot);
  const root = await realpath(await mkdtemp(join(cacheRoot, 'local-commit-test-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const remote = join(root, 'remote');
  const tpl = getLocalCommitRemoteTemplate(objectFormat);
  copyDirSync(tpl.dir, remote);
  const initial = tpl.initial;
  const clone = (name: string, ...args: string[]): string => {
    git(root, 'clone', '-q', '--template=', ...args, pathToFileURL(remote).href, name);
    return join(root, name);
  };
  const merge = async (): Promise<string> => {
    const mergedTpl = getLocalCommitMergedTemplate(objectFormat);
    rmSync(remote, { recursive: true, force: true });
    copyDirSync(mergedTpl.remoteDir, remote);
    return mergedTpl.landed;
  };
  return { root, remote, initial, clone, merge };
}

async function state(repo: string): Promise<string> {
  const hash = createHash('sha256');
  const walk = (dir: string, relPrefix: string): void => {
    for (const name of readdirSync(dir).sort()) {
      const rel = relPrefix === '' ? name : `${relPrefix}/${name}`;
      const full = join(dir, name);
      const st = lstatSync(full);
      if (st.isSymbolicLink()) {
        hash.update(`L:${rel}:${readlinkSync(full)}\0`);
      } else if (st.isDirectory()) {
        hash.update(`D:${rel}\0`);
        walk(full, rel);
      } else if (st.isFile()) {
        hash.update(`F:${rel}:${st.mode & 0o777}\0`);
        hash.update(readFileSync(full));
        hash.update('\0');
      }
    }
  };
  walk(repo, '');
  return hash.digest('hex');
}

async function partialCloneMissingMerge(t: TestContext, objectFormat: ObjectFormat) {
  const cacheRoot = resolveCacheRoot();
  await ensureDir(cacheRoot);
  const root = await realpath(await mkdtemp(join(cacheRoot, 'local-commit-test-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const mergedTpl = getLocalCommitMergedTemplate(objectFormat);
  const remote = join(root, 'remote');
  const partial = join(root, 'partial');
  copyDirSync(mergedTpl.remoteDir, remote);
  copyDirSync(mergedTpl.partialDir, partial);
  const marker = join(root, 'transport-invoked');
  const uploadPack = join(root, 'upload-pack');
  await writeFile(uploadPack, `#!/bin/sh\n: > ${shellQuote(marker)}\nexec git-upload-pack "$@"\n`);
  await chmod(uploadPack, 0o700);
  const partialCfgPath = join(partial, '.git', 'config');
  const nextCfg = readFileSync(partialCfgPath, 'utf8').replace(
    `url = ${mergedTpl.remoteUrl}`,
    `url = ${pathToFileURL(remote).href}\n\tuploadpack = ${shellQuote(uploadPack)}`,
  );
  writeFileSync(partialCfgPath, nextCfg);
  return { root, partial, landed: mergedTpl.landed, transportInvoked: () => existsSync(marker) };
}

async function withoutGitVariables<T>(root: string, names: readonly string[], use: () => Promise<T>): Promise<T> {
  const realGit = execFileSync('/bin/sh', ['-c', 'command -v git'], { encoding: 'utf8' }).trim();
  const bin = join(root, 'bin');
  await mkdir(bin);
  await writeFile(join(bin, 'git'), `#!/bin/sh\nunset ${names.join(' ')}\nexec ${shellQuote(realGit)} "$@"\n`);
  await chmod(join(bin, 'git'), 0o700);
  const path = process.env['PATH'];
  process.env['PATH'] = `${bin}:${path ?? ''}`;
  try {
    return await use();
  } finally {
    if (path === undefined) delete process.env['PATH'];
    else process.env['PATH'] = path;
  }
}

for (const [objectFormat, length] of [['sha1', 40], ['sha256', 64]] as const) {
  test(`resolves a literal full ${objectFormat} commit ID and its first parent`, async (t) => {
    const { remote, initial, merge } = await fixture(t, objectFormat);
    const landed = await merge();
    const before = await state(remote);
    assert.equal(landed.length, length);
    assert.equal(await localCommit(remote, landed), landed);
    assert.equal(await localCommit(remote, landed, '^1'), initial);
    assert.equal(await state(remote), before);
  });

  test(`refuses abbreviations, revision expressions and names in a ${objectFormat} repository`, async (t) => {
    const { remote, merge } = await fixture(t, objectFormat);
    const landed = await merge();
    const hexName = 'a'.repeat(length === 40 ? 64 : 40);
    git(remote, 'tag', 'v1', landed);
    git(remote, 'branch', hexName, landed);
    const revisions = [
      landed.slice(0, 7), landed.slice(0, length - 1), landed.slice(0, length / 2),
      landed.toUpperCase(), `${landed}^1`, `${landed}~0`, `${landed}^{commit}`, ` ${landed}`, `${landed}\n`,
      'HEAD', 'main', 'refs/heads/main', 'v1', hexName, '',
    ];
    for (const revision of revisions) {
      assert.equal(await localCommit(remote, revision), undefined, JSON.stringify(revision));
      assert.equal(await localCommit(remote, revision, '^1'), undefined, JSON.stringify(revision));
    }
  });

  test(`refuses ${objectFormat} object IDs that do not name a commit`, async (t) => {
    const { remote, merge } = await fixture(t, objectFormat);
    const landed = await merge();
    git(remote, 'tag', '-a', '-m', 'annotated', 'v1', landed);
    for (const revision of ['v1', `${landed}^{tree}`, `${landed}:value`]) {
      const object = git(remote, 'rev-parse', revision);
      assert.equal(await localCommit(remote, object), undefined, revision);
      assert.equal(await localCommit(remote, object, '^1'), undefined, revision);
    }
  });
}

for (const objectFormat of ['sha1', 'sha256'] as const) {
  test(`returns the literal first parent of a ${objectFormat} merge that a legacy graft rearranges`, async (t) => {
    const { remote, initial, merge } = await fixture(t, objectFormat);
    const landed = await merge();
    const feature = git(remote, 'rev-parse', 'feature');
    await mkdir(join(remote, '.git', 'info'), { recursive: true });
    await writeFile(join(remote, '.git', 'info', 'grafts'), `${landed} ${feature} ${initial}\n`);
    assert.equal(git(remote, 'rev-parse', `${landed}^1`), feature);
    const before = await state(remote);
    assert.equal(await localCommit(remote, landed), landed);
    assert.equal(await localCommit(remote, landed, '^1'), initial);
    assert.equal(await state(remote), before);
  });

  test(`keeps a ${objectFormat} shallow boundary whose parent objects are present`, async (t) => {
    const { remote, initial, merge } = await fixture(t, objectFormat);
    const landed = await merge();
    await writeFile(join(remote, '.git', 'shallow'), `${landed}\n`);
    await mkdir(join(remote, '.git', 'info'), { recursive: true });
    await writeFile(join(remote, '.git', 'info', 'grafts'), `${landed} ${initial}\n`);
    assert.equal(await localCommit(remote, landed), landed);
    assert.equal(await localCommit(remote, landed, '^1'), undefined);
  });
}

test('refuses an abbreviated SHA-256 ID that has the length of a SHA-1 ID', async (t) => {
  const { remote, merge } = await fixture(t, 'sha256');
  const landed = await merge();
  assert.equal(await localCommit(remote, landed.slice(0, 40)), undefined);
  assert.equal(await localCommit(remote, landed.slice(0, 40), '^1'), undefined);
});

test('ignores replacement refs', async (t) => {
  const { remote, initial, merge } = await fixture(t);
  const landed = await merge();
  git(remote, 'replace', landed, initial);
  assert.equal(await localCommit(remote, landed, '^1'), initial);
});

test('returns undefined for the parent of a root commit', async (t) => {
  const { remote, initial } = await fixture(t);
  assert.equal(await localCommit(remote, initial), initial);
  assert.equal(await localCommit(remote, initial, '^1'), undefined);
});

for (const commitGraph of [false, true]) {
  test(`returns undefined when the first parent object is missing${commitGraph ? ' but listed in a commit-graph' : ''}`, async (t) => {
    const { remote, initial, merge } = await fixture(t);
    const landed = await merge();
    if (commitGraph) git(remote, 'commit-graph', 'write', '--reachable');
    await rm(join(remote, '.git', 'objects', initial.slice(0, 2), initial.slice(2)), { force: true });
    assert.equal(await localCommit(remote, landed), landed);
    assert.equal(await localCommit(remote, landed, '^1'), undefined);
  });
}

test('returns undefined for the parent that a shallow checkout lacks', async (t) => {
  const { clone, merge } = await fixture(t);
  const landed = await merge();
  const shallow = clone('shallow', '--depth', '1');
  const before = await state(shallow);
  assert.equal(await localCommit(shallow, landed), landed);
  assert.equal(await localCommit(shallow, landed, '^1'), undefined);
  assert.equal(await state(shallow), before);
});

for (const objectFormat of ['sha1', 'sha256'] as const) {
  test(`returns undefined for a commit missing from a ${objectFormat} partial clone without invoking a transport`, async (t) => {
    const { partial, landed, transportInvoked } = await partialCloneMissingMerge(t, objectFormat);
    const before = await state(partial);
    assert.equal(await localCommit(partial, landed), undefined);
    assert.equal(await localCommit(partial, landed, '^1'), undefined);
    assert.equal(transportInvoked(), false);
    assert.equal(await state(partial), before);
  });

  test(`invokes no transport in a ${objectFormat} partial clone when Git ignores GIT_NO_LAZY_FETCH`, async (t) => {
    const { root, partial, landed, transportInvoked } = await partialCloneMissingMerge(t, objectFormat);
    const before = await state(partial);
    const resolved = await withoutGitVariables(root, ['GIT_NO_LAZY_FETCH'], () => localCommit(partial, landed));
    assert.equal(resolved, undefined);
    assert.equal(transportInvoked(), false);
    assert.equal(await state(partial), before);
  });

  test(`detects the ${objectFormat} lazy fetch that would happen without both suppressions`, async (t) => {
    const { root, partial, landed, transportInvoked } = await partialCloneMissingMerge(t, objectFormat);
    const resolved = await withoutGitVariables(root, ['GIT_NO_LAZY_FETCH', 'GIT_ALLOW_PROTOCOL'], () => localCommit(partial, landed));
    assert.equal(resolved, landed);
    assert.equal(transportInvoked(), true);
  });
}
});
