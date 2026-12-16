import { execFile } from 'node:child_process';
import { copyFile, lstat, mkdir, mkdtemp, realpath, rm, stat, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { promisify } from 'node:util';
import { withoutReceiptSigningKeys } from '../core/signing-env.js';

export interface Candidate {
  readonly repoRoot: string;
  readonly baseSha: string;
  readonly headSha: string;
  readonly trunkSha: string;
  readonly candidateTreeSha: string;
  readonly candidateSha: string;
  readonly changedPaths: readonly string[];
}

export interface CandidateInput {
  readonly repoRoot: string;
  readonly cacheRoot: string;
  readonly baseSha: string;
  readonly headSha: string;
  readonly trunkSha: string;
  readonly materialize?: true;
}

interface Source {
  readonly forbiddenRoots: readonly string[];
  readonly objects: string;
  readonly shallow: string;
  readonly objectFormat: string;
}

const execFileAsync = promisify(execFile);
const utf8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
const fullOid = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
const repositoryVariables = new Set([
  'GIT_DIR', 'GIT_WORK_TREE', 'GIT_COMMON_DIR', 'GIT_INDEX_FILE', 'GIT_OBJECT_DIRECTORY',
  'GIT_ALTERNATE_OBJECT_DIRECTORIES', 'GIT_NAMESPACE', 'GIT_SHALLOW_FILE', 'GIT_GRAFT_FILE',
]);
const readOnly = { GIT_NO_REPLACE_OBJECTS: '1', GIT_NO_LAZY_FETCH: '1' };
const identityVariables = {
  GIT_AUTHOR_NAME: 'svega', GIT_AUTHOR_EMAIL: 'svega@localhost', GIT_AUTHOR_DATE: '@0 +0000',
  GIT_COMMITTER_NAME: 'svega', GIT_COMMITTER_EMAIL: 'svega@localhost', GIT_COMMITTER_DATE: '@0 +0000',
};

function sourceEnvironment(): NodeJS.ProcessEnv {
  const inherited = Object.entries(process.env).filter(([name]) => !repositoryVariables.has(name));
  return { ...Object.fromEntries(inherited), ...readOnly, GIT_ALLOW_PROTOCOL: '', GIT_GRAFT_FILE: '/dev/null' };
}

function isFullNonzeroOid(value: unknown): value is string {
  return typeof value === 'string' && fullOid.test(value) && !/^0+$/.test(value);
}

function isolatedEnvironment(): NodeJS.ProcessEnv {
  const inherited = Object.entries(process.env).filter(([name]) => !name.startsWith('GIT_'));
  return {
    ...Object.fromEntries(inherited), ...readOnly, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_ATTR_NOSYSTEM: '1', GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'core.attributesFile', GIT_CONFIG_VALUE_0: '/dev/null',
  };
}

function decodeOutput(output: Buffer): string {
  try {
    return utf8.decode(output);
  } catch (cause) {
    throw new Error('Unsupported file name: Git output is not valid UTF-8', { cause });
  }
}

async function gitBytes(cwd: string, env: NodeJS.ProcessEnv, args: readonly string[]): Promise<Buffer> {
  const { stdout } = await execFileAsync('git', ['-c', 'core.hooksPath=/dev/null', ...args], {
    cwd, env: withoutReceiptSigningKeys(env), maxBuffer: 64 * 1024 * 1024, encoding: 'buffer',
  });
  return stdout;
}

async function git(cwd: string, env: NodeJS.ProcessEnv, args: readonly string[]): Promise<string> {
  return decodeOutput(await gitBytes(cwd, env, args));
}

function exitedWithOne(error: unknown): boolean {
  return error instanceof Error && 'code' in error && error.code === 1;
}

async function isAncestor(cwd: string, env: NodeJS.ProcessEnv, ancestor: string, descendant: string): Promise<boolean> {
  return git(cwd, env, ['merge-base', '--is-ancestor', ancestor, descendant]).then(() => true, (error: unknown) => {
    if (exitedWithOne(error)) return false;
    throw error;
  });
}

export async function localCommit(repoRoot: string, sha: string, parent: '' | '^1' = ''): Promise<string | undefined> {
  if (!fullOid.test(sha)) return undefined;
  const env = sourceEnvironment();
  const commitOf = (revision: string) => git(repoRoot, env, ['rev-parse', '--verify', '--end-of-options', `${revision}^{commit}`])
    .then((output) => output.trim(), () => undefined);
  if (await commitOf(sha) !== sha) return undefined;
  return parent === '' ? sha : commitOf(`${sha}${parent}`);
}

export async function matchesMergeGroup(input: {
  readonly repoRoot: string;
  readonly groupSha: string | undefined;
  readonly groupBaseSha: string | undefined;
  readonly trunkSha: string;
  readonly candidateTreeSha: string;
}): Promise<boolean> {
  try {
    if (typeof input !== 'object' || input === null || Array.isArray(input)) return false;
    const { repoRoot, groupSha, groupBaseSha, trunkSha, candidateTreeSha } = input;
    if (typeof repoRoot !== 'string' || repoRoot.length === 0) return false;
    if (!isFullNonzeroOid(groupSha) || !isFullNonzeroOid(groupBaseSha) || !isFullNonzeroOid(trunkSha)
      || !isFullNonzeroOid(candidateTreeSha)) return false;
    const validOids = [groupSha, groupBaseSha, trunkSha, candidateTreeSha];
    if (!validOids.every((oid) => oid.length === validOids[0]?.length)) return false;
    if (groupBaseSha !== trunkSha) return false;
    if (await localCommit(repoRoot, groupSha) !== groupSha) return false;
    if (await localCommit(repoRoot, groupSha, '^1') !== trunkSha) return false;
    const tree = await git(repoRoot, sourceEnvironment(), [
      'rev-parse', '--verify', '--end-of-options', `${groupSha}^{tree}`,
    ]);
    return tree.trim() === candidateTreeSha;
  } catch {
    return false;
  }
}

async function inspectSource(input: CandidateInput): Promise<Source> {
  const env = sourceEnvironment();
  const read = async (...args: string[]): Promise<string> => (await git(input.repoRoot, env, args)).replace(/\r?\n$/, '');
  const { baseSha, headSha, trunkSha } = input;
  for (const sha of [baseSha, headSha, trunkSha]) {
    if (!fullOid.test(sha)) throw new Error(`Expected a full lowercase commit ID: ${sha}`);
    const commit = await read('rev-parse', '--verify', '--end-of-options', `${sha}^{commit}`).catch(() => undefined);
    if (commit !== sha) throw new Error(`Not a commit in the target repository: ${sha}`);
  }
  for (const tip of [headSha, trunkSha]) {
    if (!(await isAncestor(input.repoRoot, env, baseSha, tip))) {
      throw new Error(`Base ${baseSha} is not an ancestor of ${tip}`);
    }
  }
  const gitPath = async (name: string): Promise<string> => resolve(input.repoRoot, await read('rev-parse', '--git-path', name));
  const commonDir = resolve(input.repoRoot, await read('rev-parse', '--git-common-dir'));
  const worktrees = (await read('worktree', 'list', '--porcelain', '-z'))
    .split('\0').filter((field) => field.startsWith('worktree ')).map((field) => field.slice('worktree '.length));
  const checkout = await read('rev-parse', '--show-toplevel').catch(() => undefined);
  return {
    forbiddenRoots: [commonDir, ...worktrees, ...(checkout === undefined ? [] : [checkout])],
    objects: await realpath(await gitPath('objects')),
    shallow: await gitPath('shallow'),
    objectFormat: await read('rev-parse', '--show-object-format'),
  };
}

function missing(error: unknown): undefined {
  if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return undefined;
  throw error;
}

async function identity(path: string): Promise<string | undefined> {
  const stats = await stat(path, { bigint: true }).catch(missing);
  return stats === undefined ? undefined : `${stats.dev}:${stats.ino}`;
}

async function assertOutside(cacheRoot: string, forbiddenRoots: readonly string[]): Promise<void> {
  const forbidden = new Set(await Promise.all(forbiddenRoots.map(identity)));
  let existing = cacheRoot;
  while (await lstat(existing).catch(missing) === undefined) existing = dirname(existing);
  for (let current = await realpath(existing); ; current = dirname(current)) {
    if (forbidden.has(await identity(current))) {
      throw new Error(`Cache root must be outside the target repository: ${cacheRoot}`);
    }
    if (current === dirname(current)) return;
  }
}

function quoteAlternate(path: string): string {
  return `"${path.replace(/["\\]/g, '\\$&').replace(/\n/g, '\\n')}"`;
}

async function createSharedRepository(directory: string, source: Source): Promise<void> {
  const env = isolatedEnvironment();
  await git(directory, env, ['init', '--quiet', '--template=', `--object-format=${source.objectFormat}`]);
  await git(directory, env, ['config', '--local', 'core.hooksPath', '/dev/null']);
  await mkdir(join(directory, '.git', 'objects', 'info'), { recursive: true });
  await writeFile(join(directory, '.git', 'objects', 'info', 'alternates'), `${quoteAlternate(source.objects)}\n`);
  await copyFile(source.shallow, join(directory, '.git', 'shallow')).catch(missing);
}

async function merge(directory: string, trunkSha: string, headSha: string): Promise<string> {
  const env = isolatedEnvironment();
  if (await isAncestor(directory, env, trunkSha, headSha)) return headSha;
  const args = [`--attr-source=${trunkSha}`, 'merge-tree', '--write-tree', trunkSha, headSha];
  const output = await git(directory, env, args).catch((error: unknown) => {
    if (exitedWithOne(error)) throw new Error(`Merge conflict between trunk ${trunkSha} and head ${headSha}`);
    throw error;
  });
  const tree = output.trim();
  if (tree === (await git(directory, env, ['rev-parse', `${headSha}^{tree}`])).trim()) return headSha;
  if (await isAncestor(directory, env, headSha, trunkSha)) return trunkSha;
  const commit = ['commit-tree', tree, '-p', trunkSha, '-p', headSha, '-m', 'svega candidate'];
  return (await git(directory, { ...env, ...identityVariables }, commit)).trim();
}

async function assertDistinctFiles(directory: string, listing: Buffer): Promise<void> {
  const paths = new Set(listing.toString('latin1').split('\0').filter(Boolean).flatMap((path) => {
    const parts = path.split('/');
    return parts.map((_, depth) => parts.slice(0, depth + 1).join('/'));
  }));
  const root = Buffer.from(`${directory}/`);
  const owners = new Map<string, string>();
  for (const path of paths) {
    const stats = await lstat(Buffer.concat([root, Buffer.from(path, 'latin1')]), { bigint: true });
    const file = `${stats.dev}:${stats.ino}`;
    const owner = owners.get(file);
    if (owner !== undefined) {
      const names = [owner, path].map((name) => JSON.stringify(Buffer.from(name, 'latin1').toString()));
      throw new Error(`Cannot materialize the candidate: ${names.join(' and ')} are one file on this disk`);
    }
    owners.set(file, path);
  }
}

async function checkout(directory: string): Promise<void> {
  const env = isolatedEnvironment();
  await git(directory, env, ['config', '--local', 'core.precomposeunicode', 'false']);
  await git(directory, env, ['reset', '--hard', '--quiet']);
  await assertDistinctFiles(directory, await gitBytes(directory, env, ['ls-files', '-z']));
  const status = await gitBytes(directory, env, ['status', '--porcelain', '-z', '--untracked-files=all', '--ignored', '--ignore-submodules=none']);
  if (status.length > 0) throw new Error('Cannot materialize the candidate: the checkout is not clean');
}

async function snapshot(directory: string, input: CandidateInput): Promise<Candidate> {
  const env = isolatedEnvironment();
  const run = (...args: string[]): Promise<string> => git(directory, env, args);
  const { baseSha, headSha, trunkSha } = input;
  const candidateSha = await merge(directory, trunkSha, headSha);
  const candidateTreeSha = (await run('rev-parse', `${candidateSha}^{tree}`)).trim();
  await run('update-ref', '--no-deref', 'HEAD', candidateSha);
  if (input.materialize === true) await checkout(directory);
  const diff = await run('diff', '--no-renames', '--no-ext-diff', '--ignore-submodules=none', '--name-only', '-z', trunkSha, candidateSha, '--');
  return {
    repoRoot: directory, baseSha, headSha, trunkSha, candidateTreeSha, candidateSha,
    changedPaths: diff.split('\0').filter(Boolean).sort(),
  };
}

export async function withCandidate<T>(input: CandidateInput, use: (c: Candidate) => Promise<T>): Promise<T> {
  const source = await inspectSource(input);
  const cacheRoot = resolve(input.cacheRoot);
  await assertOutside(cacheRoot, source.forbiddenRoots);
  await mkdir(cacheRoot, { recursive: true, mode: 0o700 });
  const directory = await realpath(await mkdtemp(join(cacheRoot, 'candidate-')));
  try {
    await createSharedRepository(directory, source);
    return await use(await snapshot(directory, input));
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}
