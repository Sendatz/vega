import { execFile, execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { copyFile, lstat, mkdir, mkdtemp, readdir, readFile, realpath, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, delimiter, dirname, join, resolve } from 'node:path';
import { promisify } from 'node:util';
import { inflateSync } from 'node:zlib';
import { copyTemplateDirSync } from '../core/cache.js';
import { ambientEnv, withoutReceiptSigningKeys } from '../core/signing-env.js';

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
  readonly objectsChain: readonly string[];
  readonly shallow: string;
  readonly objectFormat: string;
  readonly headContainsTrunk: boolean;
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
  const inherited = Object.entries(ambientEnv()).filter(([name]) => !repositoryVariables.has(name));
  return { ...Object.fromEntries(inherited), ...readOnly, GIT_ALLOW_PROTOCOL: '', GIT_GRAFT_FILE: '/dev/null' };
}

function isFullNonzeroOid(value: unknown): value is string {
  return typeof value === 'string' && fullOid.test(value) && !/^0+$/.test(value);
}

function isolatedEnvironment(): NodeJS.ProcessEnv {
  const inherited = Object.entries(ambientEnv()).filter(([name]) => !name.startsWith('GIT_'));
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
  if (!fullOid.test(sha) || !statSync(repoRoot, { throwIfNoEntry: false })?.isDirectory()) return undefined;
  if (isSystemGitCandidateActive()) {
    const fastMeta = await resolveCandidateSourceMetadata(repoRoot);
    const expectedLen = fastMeta?.objectFormat === 'sha256' ? 64 : 40;
    if (fastMeta !== undefined && statSync(fastMeta.shallow, { throwIfNoEntry: false }) === undefined) {
      if (sha.length !== expectedLen) {
        if (!fastMeta.hasPackFiles && !fastMeta.hasPromisor) return undefined;
      } else {
        const raw = tryInflateLooseObject(fastMeta.objectsChain, sha, expectedLen);
        if (raw !== undefined) {
          if (raw.subarray(0, 7).toString('latin1') !== 'commit ') return undefined;
          const info = tryReadLooseCommitInfo(fastMeta.objectsChain, sha, expectedLen);
          if (info !== undefined) {
            if (parent === '') return sha;
            const firstParent = info.parents[0];
            if (firstParent === undefined) return undefined;
            if (tryReadLooseCommitInfo(fastMeta.objectsChain, firstParent, expectedLen) !== undefined) return firstParent;
            if (!fastMeta.hasPackFiles && !fastMeta.hasPromisor) return undefined;
          }
        } else if (!fastMeta.hasPackFiles && !fastMeta.hasPromisor) {
          return undefined;
        }
      }
    }
  }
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
    const fastMeta = await resolveCandidateSourceMetadata(repoRoot);
    const expectedLen = fastMeta?.objectFormat === 'sha256' ? 64 : 40;
    const fastInfo = fastMeta !== undefined && groupSha.length === expectedLen
      ? tryReadLooseCommitInfo(fastMeta.objectsChain, groupSha, expectedLen)
      : undefined;
    if (fastInfo !== undefined) return fastInfo.tree === candidateTreeSha;
    const tree = await git(repoRoot, sourceEnvironment(), [
      'rev-parse', '--verify', '--end-of-options', `${groupSha}^{tree}`,
    ]);
    return tree.trim() === candidateTreeSha;
  } catch {
    return false;
  }
}

const candidateLooseObjectCache = new Map<string, { readonly size: number; readonly mtimeMs: number; readonly data: Buffer }>();

function tryInflateLooseObject(objectsDirs: readonly string[], sha: string, expectedLen = 40): Buffer | undefined {
  if (sha.length !== expectedLen || !/^[0-9a-f]+$/.test(sha)) return undefined;
  for (const dir of objectsDirs) {
    const objPath = join(dir, sha.slice(0, 2), sha.slice(2));
    const st = statSync(objPath, { throwIfNoEntry: false });
    if (!st?.isFile()) continue;
    if (st.size > 262_144) return undefined;
    const cached = candidateLooseObjectCache.get(objPath);
    if (cached !== undefined && cached.size === st.size && cached.mtimeMs === st.mtimeMs) {
      return cached.data;
    }
    try {
      const data = inflateSync(readFileSync(objPath));
      if (candidateLooseObjectCache.size >= 1024) {
        const oldest = candidateLooseObjectCache.keys().next().value;
        if (oldest !== undefined) candidateLooseObjectCache.delete(oldest);
      }
      candidateLooseObjectCache.set(objPath, { size: st.size, mtimeMs: st.mtimeMs, data });
      return data;
    } catch {
      return undefined;
    }
  }
  return undefined;
}

function tryInflateLooseSha1(objectsDirs: readonly string[], sha: string): Buffer | undefined {
  return tryInflateLooseObject(objectsDirs, sha, 40);
}

function tryReadLooseCommitInfo(
  objectsDirs: readonly string[],
  sha: string,
  expectedLen = 40,
): { readonly tree: string; readonly parents: readonly string[] } | undefined {
  const raw = tryInflateLooseObject(objectsDirs, sha, expectedLen);
  if (raw === undefined) return undefined;
  const nul = raw.indexOf(0);
  if (nul < 7 || raw.subarray(0, 7).toString('latin1') !== 'commit ') return undefined;
  const body = raw.subarray(nul + 1, Math.min(raw.length, nul + 2048)).toString('latin1');
  const headerBlock = body.split('\n\n', 1)[0] ?? '';
  let tree: string | undefined;
  const parents: string[] = [];
  for (const line of headerBlock.split('\n')) {
    if (line.startsWith('tree ')) {
      const t = line.slice('tree '.length);
      if (t.length !== expectedLen || !/^[0-9a-f]+$/.test(t)) return undefined;
      tree = t;
    } else if (line.startsWith('parent ')) {
      const p = line.slice('parent '.length);
      if (p.length !== expectedLen || !/^[0-9a-f]+$/.test(p)) return undefined;
      parents.push(p);
    }
  }
  return tree === undefined ? undefined : { tree, parents };
}

function tryReadLooseSha1CommitInfo(
  objectsDirs: readonly string[],
  sha: string,
): { readonly tree: string; readonly parents: readonly string[] } | undefined {
  return tryReadLooseCommitInfo(objectsDirs, sha, 40);
}

function tryIsLooseSha1Ancestor(
  objectsDirs: readonly string[],
  ancestorSha: string,
  descendantSha: string,
  maxVisits = 64,
): boolean | undefined {
  if (tryReadLooseSha1CommitInfo(objectsDirs, ancestorSha) === undefined) return undefined;
  if (ancestorSha === descendantSha) return true;
  const visited = new Set<string>([descendantSha]);
  const queue: string[] = [descendantSha];
  while (queue.length > 0) {
    if (visited.size > maxVisits) return undefined;
    const cur = queue.shift();
    if (cur === undefined) break;
    const info = tryReadLooseSha1CommitInfo(objectsDirs, cur);
    if (info === undefined) return undefined;
    for (const parent of info.parents) {
      if (parent === ancestorSha) return true;
      if (!visited.has(parent)) {
        visited.add(parent);
        queue.push(parent);
      }
    }
  }
  return false;
}

const candidateAltEscapes: Readonly<Record<string, string>> = {
  a: '\x07', b: '\b', t: '\t', n: '\n', v: '\v', f: '\f', r: '\r', '"': '"', '\\': '\\',
};

function decodeQuotedAlternate(line: string): string | undefined {
  if (!line.startsWith('"') || !line.endsWith('"')) return undefined;
  return line.slice(1, -1).replace(/(?:\\[0-7]{3})+|\\(.)/g, (escape: string, character?: string) => {
    if (character !== undefined) return candidateAltEscapes[character] ?? escape;
    const bytes = [...escape.matchAll(/\\([0-7]{3})/g)].map(([, octal]) => Number.parseInt(octal ?? '', 8));
    return Buffer.from(bytes).toString('utf8');
  });
}

function resolveCandidateObjectsChain(primaryObjects: string): readonly string[] | undefined {
  if (statSync(join(primaryObjects, 'info', 'alternates'), { throwIfNoEntry: false }) === undefined) {
    return [primaryObjects];
  }
  const dirs: string[] = [];
  const seen = new Set<string>();
  const visit = (objDir: string, depth: number): boolean => {
    if (depth > 5 || dirs.length >= 8) return false;
    let canonical: string;
    try {
      canonical = realpathSync(objDir);
    } catch {
      return false;
    }
    if (seen.has(canonical)) return true;
    seen.add(canonical);
    dirs.push(canonical);
    const altPath = join(canonical, 'info', 'alternates');
    if (statSync(altPath, { throwIfNoEntry: false }) === undefined) return true;
    let rawAlt: string;
    try {
      rawAlt = readFileSync(altPath, 'utf8');
    } catch {
      return false;
    }
    for (const rawLine of rawAlt.split('\n')) {
      const line = !rawLine.startsWith('"') && rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine;
      if (line === '' || line.startsWith('#')) continue;
      const decoded = line.startsWith('"') ? decodeQuotedAlternate(line) : line;
      if (decoded === undefined) return false;
      const resolved = resolve(canonical, decoded);
      if (!statSync(resolved, { throwIfNoEntry: false })?.isDirectory()) return false;
      if (!visit(resolved, depth + 1)) return false;
    }
    return true;
  };
  return visit(primaryObjects, 0) ? dirs : undefined;
}

function hasUnsafeCandidateConfigEnv(): boolean {
  const env = ambientEnv();
  if (env.GIT_CONFIG_PARAMETERS) return true;
  if (!env.GIT_CONFIG_COUNT || env.GIT_CONFIG_COUNT === '0') return false;
  const count = Number(env.GIT_CONFIG_COUNT);
  if (!Number.isInteger(count) || count < 0 || count > 16) return true;
  for (let i = 0; i < count; i++) {
    const key = (env[`GIT_CONFIG_KEY_${i}`] ?? '').toLowerCase();
    if (key.startsWith('core.bare') || key.startsWith('core.worktree') || key.startsWith('extensions.') || key.startsWith('include')) {
      return true;
    }
  }
  return false;
}

async function resolveCandidateSourceMetadata(repoRoot: string): Promise<{
  readonly commonDir: string;
  readonly objects: string;
  readonly objectsChain: readonly string[];
  readonly shallow: string;
  readonly objectFormat: string;
  readonly forbiddenRoots: readonly string[];
  readonly hasPackFiles: boolean;
  readonly hasPromisor: boolean;
} | undefined> {
  if (!isSystemGitCandidateActive() || hasUnsafeCandidateConfigEnv()) return undefined;
  if (!statSync(repoRoot, { throwIfNoEntry: false })?.isDirectory()) return undefined;
  let searchRoot = resolve(repoRoot);
  let dotGitPath = join(searchRoot, '.git');
  let dotGit = lstatSync(dotGitPath, { throwIfNoEntry: false });
  if (
    dotGit === undefined
    && !(statSync(join(searchRoot, 'HEAD'), { throwIfNoEntry: false })?.isFile()
      && statSync(join(searchRoot, 'commondir'), { throwIfNoEntry: false }) === undefined)
  ) {
    let cur = dirname(searchRoot);
    while (cur !== searchRoot) {
      const candidateDotGit = join(cur, '.git');
      const st = lstatSync(candidateDotGit, { throwIfNoEntry: false });
      if (st !== undefined) {
        searchRoot = cur;
        dotGitPath = candidateDotGit;
        dotGit = st;
        break;
      }
      searchRoot = cur;
      cur = dirname(cur);
    }
  }
  let gitDir: string | undefined;
  let commonDir: string | undefined;
  let isBare = false;
  if (dotGit?.isDirectory()) {
    if (statSync(join(dotGitPath, 'commondir'), { throwIfNoEntry: false }) !== undefined) return undefined;
    if (!statSync(join(dotGitPath, 'HEAD'), { throwIfNoEntry: false })?.isFile()) return undefined;
    gitDir = dotGitPath;
    commonDir = dotGitPath;
  } else if (dotGit?.isFile()) {
    let text = '';
    try { text = readFileSync(dotGitPath, 'utf8'); } catch { return undefined; }
    if (!text.startsWith('gitdir: ')) return undefined;
    gitDir = resolve(searchRoot, text.slice('gitdir: '.length).replace(/\r?\n$/, ''));
    let commonRaw: string | undefined;
    try { commonRaw = readFileSync(join(gitDir, 'commondir'), 'utf8'); } catch {}
    commonDir = commonRaw === undefined ? gitDir : resolve(gitDir, commonRaw.replace(/\r?\n$/, ''));
  } else if (
    dotGit === undefined
    && statSync(join(repoRoot, 'HEAD'), { throwIfNoEntry: false })?.isFile()
    && statSync(join(repoRoot, 'commondir'), { throwIfNoEntry: false }) === undefined
  ) {
    gitDir = resolve(repoRoot);
    commonDir = gitDir;
    isBare = true;
  }
  if (gitDir === undefined || commonDir === undefined) return undefined;
  const objectsPath = join(commonDir, 'objects');
  if (!statSync(objectsPath, { throwIfNoEntry: false })?.isDirectory()) return undefined;
  const canonicalObjects = await realpath(objectsPath).catch(() => undefined);
  if (canonicalObjects === undefined) return undefined;
  const objectsChain = resolveCandidateObjectsChain(canonicalObjects);
  if (objectsChain === undefined) return undefined;
  const cfg = await readFile(join(commonDir, 'config'), 'utf8').catch(() => undefined);
  if (cfg === undefined || /\[(?:include|includeIf)\b/i.test(cfg) || /^\s*worktree(?:config)?\s*=/im.test(cfg)) {
    return undefined;
  }
  const fmtMatch = /^\s*objectformat\s*=\s*(\S+)\s*$/im.exec(cfg);
  const objectFormat = fmtMatch?.[1]?.toLowerCase() ?? 'sha1';
  if (objectFormat !== 'sha1' && objectFormat !== 'sha256') return undefined;
  if (isBare ? !/^\s*bare\s*=\s*true\s*$/im.test(cfg) : /^\s*bare\s*=\s*true\s*$/im.test(cfg)) return undefined;
  const worktrees: string[] = [];
  if (isBare) {
    worktrees.push(await realpath(commonDir));
  } else {
    const primaryCheckout = basename(commonDir) === '.git' ? dirname(commonDir) : undefined;
    if (primaryCheckout === undefined || !statSync(join(primaryCheckout, '.git'), { throwIfNoEntry: false })?.isDirectory()) {
      return undefined;
    }
    worktrees.push(primaryCheckout);
  }
  const wtBase = join(commonDir, 'worktrees');
  if (statSync(wtBase, { throwIfNoEntry: false })?.isDirectory()) {
    const entries = await readdir(wtBase, { withFileTypes: true }).catch(() => undefined);
    if (entries === undefined) return undefined;
    for (const entry of entries) {
      if (!entry.isDirectory()) return undefined;
      if (!statSync(join(wtBase, entry.name, 'commondir'), { throwIfNoEntry: false })?.isFile()) return undefined;
      const raw = await readFile(join(wtBase, entry.name, 'gitdir'), 'utf8').catch(() => undefined);
      if (!raw) return undefined;
      const resolved = resolve(wtBase, entry.name, raw.replace(/\r?\n$/, ''));
      worktrees.push(basename(resolved) === '.git' ? dirname(resolved) : resolved);
    }
  }
  let hasPackFiles = false;
  for (const dir of objectsChain) {
    try {
      if (readdirSync(join(dir, 'pack')).some((name) => name.endsWith('.pack'))) {
        hasPackFiles = true;
        break;
      }
    } catch {}
  }
  return {
    commonDir,
    objects: canonicalObjects,
    objectsChain,
    shallow: join(commonDir, 'shallow'),
    objectFormat,
    forbiddenRoots: isBare ? [commonDir, ...worktrees] : [commonDir, ...worktrees, repoRoot],
    hasPackFiles,
    hasPromisor: /^\s*promisor\s*=\s*true\s*$/im.test(cfg),
  };
}

async function inspectSource(input: CandidateInput): Promise<Source> {
  const env = sourceEnvironment();
  const read = async (...args: string[]): Promise<string> => (await git(input.repoRoot, env, args)).replace(/\r?\n$/, '');
  const { baseSha, headSha, trunkSha } = input;
  for (const sha of [baseSha, headSha, trunkSha]) {
    if (!fullOid.test(sha)) throw new Error(`Expected a full lowercase commit ID: ${sha}`);
  }
  const fastMeta = await resolveCandidateSourceMetadata(input.repoRoot);
  const canFastVerify = fastMeta !== undefined && fastMeta.objectFormat === 'sha1';
  const canFastRejectNonCommit = canFastVerify
    && !fastMeta.hasPackFiles
    && !fastMeta.hasPromisor
    && statSync(join(fastMeta.commonDir, 'refs', 'replace'), { throwIfNoEntry: false }) === undefined;
  const canFastAncestry = canFastVerify
    && statSync(fastMeta.shallow, { throwIfNoEntry: false }) === undefined;
  for (const sha of new Set([baseSha, headSha, trunkSha])) {
    if (canFastVerify && tryReadLooseSha1CommitInfo(fastMeta.objectsChain, sha) !== undefined) continue;
    if (canFastRejectNonCommit) {
      const raw = tryInflateLooseSha1(fastMeta.objectsChain, sha);
      if (raw === undefined || (raw.subarray(0, 7).toString('latin1') !== 'commit ' && raw.subarray(0, 4).toString('latin1') !== 'tag ')) {
        throw new Error(`Not a commit in the target repository: ${sha}`);
      }
    }
    const commit = await read('rev-parse', '--verify', '--end-of-options', `${sha}^{commit}`).catch(() => undefined);
    if (commit !== sha) throw new Error(`Not a commit in the target repository: ${sha}`);
  }
  let baseIsAncestorOfHead = baseSha === headSha;
  for (const tip of new Set([headSha, trunkSha])) {
    if (tip === baseSha) continue;
    const fastAnc = canFastAncestry ? tryIsLooseSha1Ancestor(fastMeta.objectsChain, baseSha, tip) : undefined;
    if (fastAnc === false || (fastAnc !== true && !(await isAncestor(input.repoRoot, env, baseSha, tip)))) {
      throw new Error(`Base ${baseSha} is not an ancestor of ${tip}`);
    }
    if (tip === headSha) baseIsAncestorOfHead = true;
  }
  const headContainsTrunk = trunkSha === baseSha && baseIsAncestorOfHead;
  if (fastMeta !== undefined) {
    return {
      forbiddenRoots: fastMeta.forbiddenRoots,
      objects: fastMeta.objects,
      objectsChain: fastMeta.objectsChain,
      shallow: fastMeta.shallow,
      objectFormat: fastMeta.objectFormat,
      headContainsTrunk,
    };
  }
  const gitPath = async (name: string): Promise<string> => resolve(input.repoRoot, await read('rev-parse', '--git-path', name));
  const commonDir = resolve(input.repoRoot, await read('rev-parse', '--git-common-dir'));
  const worktrees = (await read('worktree', 'list', '--porcelain', '-z'))
    .split('\0').filter((field) => field.startsWith('worktree ')).map((field) => field.slice('worktree '.length));
  const checkoutRoot = await read('rev-parse', '--show-toplevel').catch(() => undefined);
  const resolvedObjects = await realpath(await gitPath('objects'));
  return {
    forbiddenRoots: [commonDir, ...worktrees, ...(checkoutRoot === undefined ? [] : [checkoutRoot])],
    objects: resolvedObjects,
    objectsChain: resolveCandidateObjectsChain(resolvedObjects) ?? [resolvedObjects],
    shallow: await gitPath('shallow'),
    objectFormat: await read('rev-parse', '--show-object-format'),
    headContainsTrunk,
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

let sharedGitSkeletonRoot: string | undefined;
const sharedGitSkeletons = new Map<string, string>();

function getSharedGitSkeleton(objectFormat: string): string | undefined {
  if (!/^[a-z0-9]+$/.test(objectFormat)) return undefined;
  const cached = sharedGitSkeletons.get(objectFormat);
  if (cached !== undefined) return cached;
  try {
    if (sharedGitSkeletonRoot === undefined) {
      const dir = realpathSync(mkdtempSync(join(tmpdir(), 'svega-cand-skel-')));
      sharedGitSkeletonRoot = dir;
      process.once('exit', () => {
        try {
          rmSync(dir, { recursive: true, force: true });
        } catch {}
      });
    }
    const tplDir = join(sharedGitSkeletonRoot, objectFormat);
    if (objectFormat === 'sha1' && (process.platform === 'darwin' || process.platform === 'linux')) {
      const dotGit = join(tplDir, '.git');
      for (const sub of ['objects/info', 'objects/pack', 'refs/heads', 'refs/tags']) {
        mkdirSync(join(dotGit, sub), { recursive: true });
      }
      writeFileSync(join(dotGit, 'HEAD'), 'ref: refs/heads/main\n');
      const ignoreCaseLine = process.platform === 'darwin' ? '\tignorecase = true\n' : '';
      writeFileSync(
        join(dotGit, 'config'),
        `[core]\n\trepositoryformatversion = 0\n\tfilemode = true\n\tbare = false\n\tlogallrefupdates = true\n${ignoreCaseLine}\thooksPath = /dev/null\n\tprecomposeunicode = false\n`,
      );
      sharedGitSkeletons.set(objectFormat, dotGit);
      return dotGit;
    }
    mkdirSync(tplDir, { recursive: true });
    const env = withoutReceiptSigningKeys(isolatedEnvironment());
    execFileSync('git', ['-c', 'core.hooksPath=/dev/null', 'init', '--quiet', '--template=', `--object-format=${objectFormat}`], { cwd: tplDir, env });
    execFileSync('git', ['-c', 'core.hooksPath=/dev/null', 'config', '--local', 'core.hooksPath', '/dev/null'], { cwd: tplDir, env });
    execFileSync('git', ['-c', 'core.hooksPath=/dev/null', 'config', '--local', 'core.precomposeunicode', 'false'], { cwd: tplDir, env });
    const dotGit = join(tplDir, '.git');
    sharedGitSkeletons.set(objectFormat, dotGit);
    return dotGit;
  } catch {
    return undefined;
  }
}

async function createSharedRepository(directory: string, source: Source): Promise<void> {
  const skeleton = getSharedGitSkeleton(source.objectFormat);
  if (skeleton !== undefined) {
    copyTemplateDirSync(skeleton, join(directory, '.git'));
  } else {
    const env = isolatedEnvironment();
    await git(directory, env, ['init', '--quiet', '--template=', `--object-format=${source.objectFormat}`]);
    await git(directory, env, ['config', '--local', 'core.hooksPath', '/dev/null']);
    await git(directory, env, ['config', '--local', 'core.precomposeunicode', 'false']);
  }
  await mkdir(join(directory, '.git', 'objects', 'info'), { recursive: true });
  await writeFile(join(directory, '.git', 'objects', 'info', 'alternates'), `${quoteAlternate(source.objects)}\n`);
  await copyFile(source.shallow, join(directory, '.git', 'shallow')).catch(missing);
}

function parseLooseTreeEntries(
  objectsDirs: readonly string[],
  treeOid: string,
): Map<string, { readonly mode: string; readonly oid: string }> | undefined {
  const raw = tryInflateLooseSha1(objectsDirs, treeOid);
  if (raw === undefined) return undefined;
  const nul = raw.indexOf(0);
  if (nul < 5 || raw.subarray(0, 5).toString('latin1') !== 'tree ') return undefined;
  const entries = new Map<string, { readonly mode: string; readonly oid: string }>();
  let offset = nul + 1;
  while (offset < raw.length) {
    const sp = raw.indexOf(0x20, offset);
    if (sp < 0) return undefined;
    const entryNul = raw.indexOf(0x00, sp + 1);
    if (entryNul < 0 || entryNul + 21 > raw.length) return undefined;
    const mode = raw.subarray(offset, sp).toString('latin1');
    if (mode === '160000') return undefined;
    const nameBytes = raw.subarray(sp + 1, entryNul);
    for (const byte of nameBytes) {
      if (byte < 0x20 || byte >= 0x7f) return undefined;
    }
    const name = nameBytes.toString('latin1');
    const oid = raw.subarray(entryNul + 1, entryNul + 21).toString('hex');
    entries.set(name, { mode: mode === '040000' ? '40000' : mode, oid });
    offset = entryNul + 21;
  }
  return entries;
}

function tryDiffLooseTrees(
  objectsDirs: readonly string[],
  treeA: string,
  treeB: string,
): string[] | undefined {
  if (treeA === treeB) return [];
  let visited = 0;
  const changed = new Set<string>();
  const collectAll = (treeOid: string, prefix: string): boolean => {
    visited += 1;
    if (visited > 128) return false;
    const entries = parseLooseTreeEntries(objectsDirs, treeOid);
    if (entries === undefined) return false;
    for (const [name, entry] of entries) {
      const full = prefix === '' ? name : `${prefix}/${name}`;
      if (entry.mode === '40000') {
        if (!collectAll(entry.oid, full)) return false;
      } else {
        changed.add(full);
      }
    }
    return true;
  };
  const walkPair = (oidA: string, oidB: string, prefix: string): boolean => {
    visited += 1;
    if (visited > 128) return false;
    const mapA = parseLooseTreeEntries(objectsDirs, oidA);
    const mapB = parseLooseTreeEntries(objectsDirs, oidB);
    if (mapA === undefined || mapB === undefined) return false;
    const names = new Set([...mapA.keys(), ...mapB.keys()]);
    for (const name of names) {
      const a = mapA.get(name);
      const b = mapB.get(name);
      const full = prefix === '' ? name : `${prefix}/${name}`;
      if (a === undefined && b !== undefined) {
        if (b.mode === '40000') {
          if (!collectAll(b.oid, full)) return false;
        } else {
          changed.add(full);
        }
      } else if (b === undefined && a !== undefined) {
        if (a.mode === '40000') {
          if (!collectAll(a.oid, full)) return false;
        } else {
          changed.add(full);
        }
      } else if (a !== undefined && b !== undefined) {
        if (a.mode === '40000' && b.mode === '40000') {
          if (a.oid !== b.oid && !walkPair(a.oid, b.oid, full)) return false;
        } else if (a.mode === '40000') {
          changed.add(full);
          if (!collectAll(a.oid, full)) return false;
        } else if (b.mode === '40000') {
          changed.add(full);
          if (!collectAll(b.oid, full)) return false;
        } else if (a.oid !== b.oid || a.mode !== b.mode) {
          changed.add(full);
        }
      }
    }
    return true;
  };
  return walkPair(treeA, treeB, '') ? [...changed].sort() : undefined;
}

async function merge(directory: string, trunkSha: string, headSha: string, source: Source): Promise<string> {
  if (trunkSha === headSha || source.headContainsTrunk) return headSha;
  const objectsDirs = [join(directory, '.git', 'objects'), ...source.objectsChain];
  const canFastAnc = source.objectFormat === 'sha1' && statSync(source.shallow, { throwIfNoEntry: false }) === undefined;
  const fastTrunkInHead = canFastAnc ? tryIsLooseSha1Ancestor(objectsDirs, trunkSha, headSha) : undefined;
  if (fastTrunkInHead === true) return headSha;
  const env = isolatedEnvironment();
  if (fastTrunkInHead === undefined && await isAncestor(directory, env, trunkSha, headSha)) return headSha;
  const args = [`--attr-source=${trunkSha}`, 'merge-tree', '--write-tree', trunkSha, headSha];
  const output = await git(directory, env, args).catch((error: unknown) => {
    if (exitedWithOne(error)) throw new Error(`Merge conflict between trunk ${trunkSha} and head ${headSha}`);
    throw error;
  });
  const tree = output.trim();
  const headTree = (source.objectFormat === 'sha1' ? tryReadLooseSha1CommitInfo(objectsDirs, headSha)?.tree : undefined)
    ?? (await git(directory, env, ['rev-parse', `${headSha}^{tree}`])).trim();
  if (tree === headTree) return headSha;
  const fastHeadInTrunk = canFastAnc ? tryIsLooseSha1Ancestor(objectsDirs, headSha, trunkSha) : undefined;
  if (fastHeadInTrunk === true || (fastHeadInTrunk === undefined && await isAncestor(directory, env, headSha, trunkSha))) {
    return trunkSha;
  }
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

function tryParseCleanMaterializedCheckout(
  directory: string,
  indexBuffer: Buffer,
): { readonly listing: Buffer; readonly clean: boolean } | undefined {
  if (process.platform === 'win32') return undefined;
  if (indexBuffer.length < 32 || indexBuffer.subarray(0, 4).toString('latin1') !== 'DIRC') return undefined;
  if (indexBuffer.readUInt32BE(4) !== 2) return undefined;
  const trailerOffset = indexBuffer.length - 20;
  const count = indexBuffer.readUInt32BE(8);
  if (count > 64) return undefined;
  if (!createHash('sha1').update(indexBuffer.subarray(0, trailerOffset)).digest().equals(indexBuffer.subarray(trailerOffset))) {
    return undefined;
  }
  const listingChunks: Buffer[] = [];
  const expected = new Map<string, { readonly exec: boolean; readonly oid: Buffer }>();
  let offset = 12;
  for (let i = 0; i < count; i++) {
    if (offset + 62 >= trailerOffset) return undefined;
    const mode = indexBuffer.readUInt32BE(offset + 24);
    if (mode !== 0o100644 && mode !== 0o100755) return undefined;
    const flags = indexBuffer.readUInt16BE(offset + 60);
    if ((flags & 0xf000) !== 0) return undefined;
    const nulPos = indexBuffer.indexOf(0, offset + 62);
    if (nulPos < 0 || nulPos >= trailerOffset) return undefined;
    const pathBytes = indexBuffer.subarray(offset + 62, nulPos);
    for (const b of pathBytes) {
      if (b >= 0x80) return undefined;
    }
    const path = pathBytes.toString('latin1');
    if (path.endsWith('.gitattributes') || path.endsWith('.gitignore')) return undefined;
    listingChunks.push(indexBuffer.subarray(offset + 62, nulPos + 1));
    expected.set(path, { exec: mode === 0o100755, oid: indexBuffer.subarray(offset + 40, offset + 60) });
    offset += ((nulPos - offset) + 8) & ~7;
  }
  if (offset > trailerOffset) return undefined;
  let diskFileCount = 0;
  const verifyDir = (dirPath: string, prefix: string, isRoot: boolean): boolean => {
    let names: string[];
    try {
      names = readdirSync(dirPath);
    } catch {
      return false;
    }
    for (const name of names) {
      if (isRoot && name === '.git') continue;
      if (name === '.git') return false;
      const full = join(dirPath, name);
      const st = lstatSync(full, { throwIfNoEntry: false });
      if (st === undefined || st.isSymbolicLink()) return false;
      const rel = prefix === '' ? name : `${prefix}/${name}`;
      if (st.isDirectory()) {
        if (names.length === 0) return false;
        const subNames = readdirSync(full);
        if (subNames.length === 0) return false;
        if (!verifyDir(full, rel, false)) return false;
      } else if (st.isFile()) {
        diskFileCount += 1;
        const exp = expected.get(rel);
        if (exp === undefined || ((st.mode & 0o111) !== 0) !== exp.exec || st.size > 524_288) return false;
        let content: Buffer;
        try {
          content = readFileSync(full);
        } catch {
          return false;
        }
        const blobOid = createHash('sha1').update(`blob ${content.length}\0`).update(content).digest();
        if (!blobOid.equals(exp.oid)) return false;
      } else {
        return false;
      }
    }
    return true;
  };
  const clean = verifyDir(directory, '', true) && diskFileCount === expected.size;
  return { listing: Buffer.concat(listingChunks), clean };
}

const trustedCandidateGitDirs: ReadonlySet<string> = new Set(['/usr/bin', '/bin', '/usr/local/bin', '/opt/homebrew/bin']);

function resolveExecutableInfoOnPath(
  binary: string,
  rawPath: string | undefined,
): { readonly candidate: string; readonly resolved: string } | undefined {
  if (!rawPath || process.platform === 'win32') return undefined;
  for (const dir of rawPath.split(delimiter)) {
    if (!dir) continue;
    const candidate = join(dir, binary);
    const st = statSync(candidate, { throwIfNoEntry: false });
    if (st?.isFile() && (st.mode & 0o111) !== 0) {
      try {
        return { candidate, resolved: realpathSync(candidate) };
      } catch {
        return { candidate, resolved: candidate };
      }
    }
  }
  return undefined;
}

const initialSystemGitPath = resolveExecutableInfoOnPath('git', process.env.PATH)?.resolved;

function isSystemGitCandidateActive(): boolean {
  if (process.platform === 'win32') return false;
  const info = resolveExecutableInfoOnPath('git', ambientEnv().PATH);
  if (info === undefined) return false;
  if (initialSystemGitPath !== undefined && info.resolved === initialSystemGitPath) return true;
  return trustedCandidateGitDirs.has(dirname(info.candidate))
    && /^(?:\/usr\/|\/bin\/|\/opt\/homebrew\/|\/Library\/|\/Applications\/)/.test(info.resolved);
}

interface PendingMaterializeFile {
  readonly relPath: string;
  readonly pathBuf: Buffer;
  readonly exec: boolean;
  readonly oidBuf: Buffer;
  readonly bytes: Buffer;
}

function tryMaterializeSmallSha1Candidate(
  directory: string,
  candidateTreeSha: string,
  objectsDirs: readonly string[],
): boolean {
  if (!isSystemGitCandidateActive()) return false;
  const files: PendingMaterializeFile[] = [];
  const dirsToCreate: string[] = [];
  let visitedTrees = 0;
  const walkTree = (treeOid: string, prefix: string): boolean => {
    visitedTrees += 1;
    if (visitedTrees > 128 || files.length > 64) return false;
    const raw = tryInflateLooseSha1(objectsDirs, treeOid);
    if (raw === undefined) return false;
    const nul = raw.indexOf(0);
    if (nul < 5 || raw.subarray(0, 5).toString('latin1') !== 'tree ') return false;
    const seenLower = new Set<string>();
    let offset = nul + 1;
    while (offset < raw.length) {
      const sp = raw.indexOf(0x20, offset);
      if (sp < 0) return false;
      const entryNul = raw.indexOf(0x00, sp + 1);
      if (entryNul < 0 || entryNul + 21 > raw.length) return false;
      const mode = raw.subarray(offset, sp).toString('latin1');
      const nameBytes = raw.subarray(sp + 1, entryNul);
      if (nameBytes.length === 0) return false;
      for (const b of nameBytes) {
        if (b < 0x20 || b >= 0x7f || b === 0x2f) return false;
      }
      const name = nameBytes.toString('latin1');
      if (name === '.' || name === '..' || name === '.git' || name === '.gitignore' || name === '.gitattributes') {
        return false;
      }
      const lower = name.toLowerCase();
      if (seenLower.has(lower)) return false;
      seenLower.add(lower);
      const oidBuf = Buffer.from(raw.subarray(entryNul + 1, entryNul + 21));
      const oidHex = oidBuf.toString('hex');
      offset = entryNul + 21;
      const rel = prefix === '' ? name : `${prefix}/${name}`;
      if (mode === '40000' || mode === '040000') {
        dirsToCreate.push(rel);
        if (!walkTree(oidHex, rel)) return false;
      } else if (mode === '100644' || mode === '100755') {
        if (files.length >= 64) return false;
        const blobObj = tryInflateLooseSha1(objectsDirs, oidHex);
        if (blobObj === undefined) return false;
        const blobNul = blobObj.indexOf(0);
        if (blobNul < 5 || blobObj.subarray(0, 5).toString('latin1') !== 'blob ') return false;
        const bytes = blobObj.subarray(blobNul + 1);
        if (bytes.length > 524_288) return false;
        if (!createHash('sha1').update(blobObj).digest().equals(oidBuf)) return false;
        files.push({
          relPath: rel,
          pathBuf: Buffer.from(rel, 'latin1'),
          exec: mode === '100755',
          oidBuf,
          bytes,
        });
      } else {
        return false;
      }
    }
    return true;
  };
  if (!walkTree(candidateTreeSha, '')) return false;
  files.sort((a, b) => Buffer.compare(a.pathBuf, b.pathBuf));
  const owners = new Map<string, string>();
  for (const dirRel of dirsToCreate) {
    const fullDir = join(directory, dirRel);
    mkdirSync(fullDir, { recursive: true });
    const st = lstatSync(fullDir, { bigint: true });
    const key = `${st.dev}:${st.ino}`;
    if (owners.has(key)) return false;
    owners.set(key, dirRel);
  }
  const entryBuffers: Buffer[] = [];
  for (const file of files) {
    const fullPath = join(directory, file.relPath);
    writeFileSync(fullPath, file.bytes, { mode: file.exec ? 0o755 : 0o644 });
    const st = lstatSync(fullPath, { bigint: true });
    const key = `${st.dev}:${st.ino}`;
    if (owners.has(key)) return false;
    owners.set(key, file.relPath);
    const entryLen = (62 + file.pathBuf.length + 8) & ~7;
    const entry = Buffer.alloc(entryLen);
    entry.writeUInt32BE(Number(st.ctimeNs / 1_000_000_000n) >>> 0, 0);
    entry.writeUInt32BE(Number(st.ctimeNs % 1_000_000_000n) >>> 0, 4);
    entry.writeUInt32BE(Number(st.mtimeNs / 1_000_000_000n) >>> 0, 8);
    entry.writeUInt32BE(Number(st.mtimeNs % 1_000_000_000n) >>> 0, 12);
    entry.writeUInt32BE(Number(st.dev & 0xffffffffn) >>> 0, 16);
    entry.writeUInt32BE(Number(st.ino & 0xffffffffn) >>> 0, 20);
    entry.writeUInt32BE(file.exec ? 0o100755 : 0o100644, 24);
    entry.writeUInt32BE(Number(st.uid & 0xffffffffn) >>> 0, 28);
    entry.writeUInt32BE(Number(st.gid & 0xffffffffn) >>> 0, 32);
    entry.writeUInt32BE(Number(st.size & 0xffffffffn) >>> 0, 36);
    file.oidBuf.copy(entry, 40);
    entry.writeUInt16BE(Math.min(file.pathBuf.length, 0x0fff), 60);
    file.pathBuf.copy(entry, 62);
    entryBuffers.push(entry);
  }
  const header = Buffer.alloc(12);
  header.write('DIRC', 0, 'latin1');
  header.writeUInt32BE(2, 4);
  header.writeUInt32BE(files.length, 8);
  const body = Buffer.concat([header, ...entryBuffers]);
  const trailer = createHash('sha1').update(body).digest();
  writeFileSync(join(directory, '.git', 'index'), Buffer.concat([body, trailer]));
  return true;
}

async function checkout(
  directory: string,
  objectFormat: string,
  candidateTreeSha: string,
  objectsDirs: readonly string[],
): Promise<void> {
  if (objectFormat === 'sha1' && tryMaterializeSmallSha1Candidate(directory, candidateTreeSha, objectsDirs)) {
    return;
  }
  const env = isolatedEnvironment();
  await git(directory, env, ['reset', '--hard', '--quiet']);
  if (objectFormat === 'sha1') {
    const rawIndex = await readFile(join(directory, '.git', 'index')).catch(() => undefined);
    const fast = rawIndex === undefined ? undefined : tryParseCleanMaterializedCheckout(directory, rawIndex);
    if (fast !== undefined && fast.clean) {
      await assertDistinctFiles(directory, fast.listing);
      return;
    }
  }
  await assertDistinctFiles(directory, await gitBytes(directory, env, ['ls-files', '-z']));
  const status = await gitBytes(directory, env, ['status', '--porcelain', '-z', '--untracked-files=all', '--ignored', '--ignore-submodules=none']);
  if (status.length > 0) throw new Error('Cannot materialize the candidate: the checkout is not clean');
}

async function snapshot(directory: string, input: CandidateInput, source: Source): Promise<Candidate> {
  const env = isolatedEnvironment();
  const run = (...args: string[]): Promise<string> => git(directory, env, args);
  const { baseSha, headSha, trunkSha } = input;
  const candidateSha = await merge(directory, trunkSha, headSha, source);
  const objectsDirs = [join(directory, '.git', 'objects'), ...source.objectsChain];
  const candidateTreeSha = (source.objectFormat === 'sha1' ? tryReadLooseSha1CommitInfo(objectsDirs, candidateSha)?.tree : undefined)
    ?? (await run('rev-parse', `${candidateSha}^{tree}`)).trim();
  await writeFile(join(directory, '.git', 'HEAD'), `${candidateSha}\n`);
  if (input.materialize === true) await checkout(directory, source.objectFormat, candidateTreeSha, objectsDirs);
  let changedPaths: string[] | undefined;
  if (trunkSha === candidateSha) {
    changedPaths = [];
  } else if (source.objectFormat === 'sha1') {
    const trunkTreeSha = tryReadLooseSha1CommitInfo(objectsDirs, trunkSha)?.tree;
    if (trunkTreeSha !== undefined) {
      changedPaths = tryDiffLooseTrees(objectsDirs, trunkTreeSha, candidateTreeSha);
    }
  }
  if (changedPaths === undefined) {
    const diff = await run('diff', '--no-renames', '--no-ext-diff', '--ignore-submodules=none', '--name-only', '-z', trunkSha, candidateSha, '--');
    changedPaths = diff.split('\0').filter(Boolean).sort();
  }
  return {
    repoRoot: directory, baseSha, headSha, trunkSha, candidateTreeSha, candidateSha,
    changedPaths,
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
    return await use(await snapshot(directory, input, source));
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}
