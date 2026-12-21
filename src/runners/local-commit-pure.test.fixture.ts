import { createHash } from 'node:crypto';
import { lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { mkdtemp, realpath, rm } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import type { TestContext } from 'node:test';
import { deflateSync } from 'node:zlib';
import { copyDirSync, ensureDir, resolveCacheRoot } from '../core/cache.js';

export type ObjectFormat = 'sha1' | 'sha256';

export function fixtureEnvironment(): NodeJS.ProcessEnv {
  const inherited = Object.entries(process.env).filter(([name]) => !name.startsWith('GIT_'));
  return {
    ...Object.fromEntries(inherited), GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', GIT_ATTR_NOSYSTEM: '1',
    GIT_CONFIG_COUNT: '2', GIT_CONFIG_KEY_0: 'core.excludesFile', GIT_CONFIG_VALUE_0: '/dev/null',
    GIT_CONFIG_KEY_1: 'core.attributesFile', GIT_CONFIG_VALUE_1: '/dev/null',
  };
}

export function replaceGitVariables(next: NodeJS.ProcessEnv): void {
  for (const name of Object.keys(process.env)) if (name.startsWith('GIT_')) delete process.env[name];
  Object.assign(process.env, Object.fromEntries(Object.entries(next).filter(([name]) => name.startsWith('GIT_'))));
}

export function writeLooseGitObject(
  gitDir: string,
  objectFormat: ObjectFormat,
  kind: 'blob' | 'tree' | 'commit' | 'tag',
  body: Buffer,
): string {
  const header = Buffer.from(`${kind} ${body.length}\0`, 'latin1');
  const payload = Buffer.concat([header, body]);
  const oid = createHash(objectFormat).update(payload).digest('hex');
  const objDir = join(gitDir, 'objects', oid.slice(0, 2));
  mkdirSync(objDir, { recursive: true });
  writeFileSync(join(objDir, oid.slice(2)), deflateSync(payload));
  return oid;
}

function buildSingleFileTree(gitDir: string, objectFormat: ObjectFormat, fileName: string, blobHex: string): string {
  const entry = Buffer.concat([
    Buffer.from(`100644 ${fileName}\0`, 'utf8'),
    Buffer.from(blobHex, 'hex'),
  ]);
  return writeLooseGitObject(gitDir, objectFormat, 'tree', entry);
}

function buildCommitObject(
  gitDir: string,
  objectFormat: ObjectFormat,
  treeHex: string,
  parents: readonly string[],
  message: string,
): string {
  const lines = [
    `tree ${treeHex}`,
    ...parents.map((p) => `parent ${p}`),
    'author t <t@example.invalid> 1700000000 +0000',
    'committer t <t@example.invalid> 1700000000 +0000',
    '',
    `${message}\n`,
  ];
  return writeLooseGitObject(gitDir, objectFormat, 'commit', Buffer.from(lines.join('\n'), 'utf8'));
}

export function writeAnnotatedTagObject(
  gitDir: string,
  objectFormat: ObjectFormat,
  tagName: string,
  targetCommitHex: string,
  message: string,
): string {
  const lines = [
    `object ${targetCommitHex}`,
    'type commit',
    `tag ${tagName}`,
    'tagger t <t@example.invalid> 1700000000 +0000',
    '',
    `${message}\n`,
  ];
  const tagOid = writeLooseGitObject(gitDir, objectFormat, 'tag', Buffer.from(lines.join('\n'), 'utf8'));
  const tagRefPath = join(gitDir, 'refs', 'tags', tagName);
  mkdirSync(dirname(tagRefPath), { recursive: true });
  writeFileSync(tagRefPath, `${tagOid}\n`);
  return tagOid;
}

export interface LooseMergedTemplate {
  readonly initialDir: string;
  readonly mergedDir: string;
  readonly shallowDir: string;
  readonly initial: string;
  readonly feature: string;
  readonly landed: string;
  readonly landedTree: string;
  readonly landedBlob: string;
}

const looseTemplates = new Map<ObjectFormat, LooseMergedTemplate>();

function initLooseGitSkeleton(repoDir: string, objectFormat: ObjectFormat): string {
  const gitDir = join(repoDir, '.git');
  mkdirSync(join(gitDir, 'objects', 'pack'), { recursive: true });
  mkdirSync(join(gitDir, 'objects', 'info'), { recursive: true });
  mkdirSync(join(gitDir, 'refs', 'heads'), { recursive: true });
  mkdirSync(join(gitDir, 'refs', 'tags'), { recursive: true });
  const cfgLines = [
    '[core]',
    objectFormat === 'sha256' ? '\trepositoryformatversion = 1' : '\trepositoryformatversion = 0',
    '\tfilemode = true',
    '\tbare = false',
    '\tlogallrefupdates = true',
    ...(objectFormat === 'sha256' ? ['[extensions]', '\tobjectformat = sha256'] : []),
    '',
  ];
  writeFileSync(join(gitDir, 'config'), cfgLines.join('\n'));
  writeFileSync(join(gitDir, 'HEAD'), 'ref: refs/heads/main\n');
  return gitDir;
}

export function getLooseMergedTemplate(objectFormat: ObjectFormat): LooseMergedTemplate {
  const cached = looseTemplates.get(objectFormat);
  if (cached !== undefined) return cached;
  const tplCache = resolveCacheRoot();
  mkdirSync(tplCache, { recursive: true });
  const tplRoot = realpathSync(mkdtempSync(join(tplCache, `svega-lc-pure-tpl-${objectFormat}-`)));
  process.once('exit', () => {
    try { rmSync(tplRoot, { recursive: true, force: true }); } catch {}
  });

  const initialDir = join(tplRoot, 'initial');
  const initialGit = initLooseGitSkeleton(initialDir, objectFormat);
  const initialBlob = writeLooseGitObject(initialGit, objectFormat, 'blob', Buffer.from('initial', 'utf8'));
  const initialTree = buildSingleFileTree(initialGit, objectFormat, 'value', initialBlob);
  const initial = buildCommitObject(initialGit, objectFormat, initialTree, [], 'initial');
  writeFileSync(join(initialGit, 'refs', 'heads', 'main'), `${initial}\n`);
  writeFileSync(join(initialDir, 'value'), 'initial');

  const mergedDir = join(tplRoot, 'merged');
  copyDirSync(initialDir, mergedDir);
  const mergedGit = join(mergedDir, '.git');
  const landedBlob = writeLooseGitObject(mergedGit, objectFormat, 'blob', Buffer.from('landed', 'utf8'));
  const landedTree = buildSingleFileTree(mergedGit, objectFormat, 'value', landedBlob);
  const feature = buildCommitObject(mergedGit, objectFormat, landedTree, [initial], 'landed');
  const landed = buildCommitObject(mergedGit, objectFormat, landedTree, [initial, feature], 'merge');
  writeFileSync(join(mergedGit, 'refs', 'heads', 'feature'), `${feature}\n`);
  writeFileSync(join(mergedGit, 'refs', 'heads', 'main'), `${landed}\n`);
  writeFileSync(join(mergedDir, 'value'), 'landed');

  const shallowDir = join(tplRoot, 'shallow');
  const shallowGit = initLooseGitSkeleton(shallowDir, objectFormat);
  writeLooseGitObject(shallowGit, objectFormat, 'blob', Buffer.from('landed', 'utf8'));
  buildSingleFileTree(shallowGit, objectFormat, 'value', landedBlob);
  buildCommitObject(shallowGit, objectFormat, landedTree, [initial, feature], 'merge');
  writeFileSync(join(shallowGit, 'refs', 'heads', 'main'), `${landed}\n`);
  writeFileSync(join(shallowGit, 'shallow'), `${landed}\n`);
  writeFileSync(join(shallowDir, 'value'), 'landed');

  const created: LooseMergedTemplate = {
    initialDir, mergedDir, shallowDir, initial, feature, landed, landedTree, landedBlob,
  };
  looseTemplates.set(objectFormat, created);
  return created;
}

export async function pureFixture(t: TestContext, objectFormat: ObjectFormat = 'sha1') {
  const cacheRoot = resolveCacheRoot();
  await ensureDir(cacheRoot);
  const root = await realpath(await mkdtemp(join(cacheRoot, 'local-commit-pure-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const remote = join(root, 'remote');
  const tpl = getLooseMergedTemplate(objectFormat);
  copyDirSync(tpl.initialDir, remote);
  const merge = async (): Promise<string> => {
    rmSync(remote, { recursive: true, force: true });
    copyDirSync(tpl.mergedDir, remote);
    return tpl.landed;
  };
  const shallowClone = (): string => {
    const dest = join(root, 'shallow');
    copyDirSync(tpl.shallowDir, dest);
    return dest;
  };
  return { root, remote, initial: tpl.initial, feature: tpl.feature, landedTree: tpl.landedTree, landedBlob: tpl.landedBlob, merge, shallowClone };
}

export async function state(repo: string): Promise<string> {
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
