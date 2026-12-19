import { execFile } from 'node:child_process';
import { open, lstat, readdir, realpath, rename, rm } from 'node:fs/promises';
import { promisify } from 'node:util';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomUUID } from 'node:crypto';

const run = promisify(execFile);
const root = resolve(fileURLToPath(new URL('../', import.meta.url)));
const dist = join(root, 'dist');
const output = join(dist, 'build-identity.json');
const unknownSource = { sourceSha: null, dirty: null };
const missing = (error) => typeof error === 'object' && error !== null && 'code' in error && error.code === 'ENOENT';

const sourceIdentity = async () => {
  try {
    const gitMetadata = await lstat(join(root, '.git'));
    if (gitMetadata.isSymbolicLink() || (!gitMetadata.isFile() && !gitMetadata.isDirectory())) return unknownSource;
    const env = Object.fromEntries(Object.entries(process.env).filter(([key, value]) => value !== undefined && !key.startsWith('GIT_')));
    const git = async (...args) => (await run('git', ['--no-optional-locks', '-C', root, ...args], { encoding: 'utf8', env })).stdout;
    const before = (await git('rev-parse', '--verify', 'HEAD')).trim();
    if (!/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(before) || /^0+$/.test(before)) return unknownSource;
    const topLevel = (await git('rev-parse', '--show-toplevel')).trim();
    if (await realpath(topLevel) !== await realpath(root)) return unknownSource;
    const status = await git('status', '--porcelain=v1', '--untracked-files=all');
    const after = (await git('rev-parse', '--verify', 'HEAD')).trim();
    if (after !== before) return unknownSource;
    return { sourceSha: before, dirty: status.length > 0 };
  } catch {
    return unknownSource;
  }
};

const requireDirectory = async (path) => {
  const metadata = await lstat(path);
  if (metadata.isSymbolicLink() || !metadata.isDirectory()) throw new Error(`expected regular directory: ${path}`);
};

const requireFile = async (path) => {
  const metadata = await lstat(path);
  if (metadata.isSymbolicLink() || !metadata.isFile() || metadata.nlink !== 1) {
    throw new Error(`expected unlinked regular file: ${path}`);
  }
};

const checkOutputTree = async (path) => {
  let metadata;
  try {
    metadata = await lstat(path);
  } catch (error) {
    if (missing(error) && path === dist) return;
    throw error;
  }
  if (metadata.isSymbolicLink()) throw new Error(`symlinks are not allowed in build output: ${path}`);
  if (metadata.isDirectory()) {
    const names = await readdir(path);
    await Promise.all(names.map((name) => checkOutputTree(join(path, name))));
    return;
  }
  if (!metadata.isFile() || metadata.nlink !== 1) throw new Error(`expected unlinked regular build output file: ${path}`);
};

const writeManifest = async () => {
  await requireDirectory(dist);
  await requireDirectory(join(dist, 'core'));
  await requireFile(join(dist, 'core', 'build-identity.js'));
  const { measureBuild } = await import('../dist/core/build-identity.js');
  const identity = await measureBuild(root, await sourceIdentity());
  const temporary = join(dist, `.build-identity-${randomUUID()}.tmp`);
  let created = false;
  try {
    const file = await open(temporary, 'wx', 0o600);
    created = true;
    try {
      await file.writeFile(`${JSON.stringify(identity)}\n`, 'utf8');
    } finally {
      await file.close();
    }
    await rename(temporary, output);
    created = false;
  } finally {
    if (created) await rm(temporary, { force: true });
  }
};

const command = process.argv[2];
if (command === '--preflight') await checkOutputTree(dist);
else if (command === undefined) await writeManifest();
else throw new Error(`unknown build identity command: ${command}`);
