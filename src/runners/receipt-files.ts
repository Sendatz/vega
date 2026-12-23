import { createHash, randomUUID } from 'node:crypto';
import { constants, type BigIntStats } from 'node:fs';
import { lstat, mkdir, open, realpath, rename, rm, type FileHandle } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { canonicalPath } from './verify.js';

interface ReceiptLocation {
  readonly cacheRoot: string;
  readonly headSha: string;
}

interface PinnedDirectory {
  readonly path: string;
  readonly identity: string;
}

export interface ReceiptStore {
  readonly directory: string;
  readonly pins: readonly PinnedDirectory[];
}

export class InvalidStoredEvidence extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'InvalidStoredEvidence';
  }
}

const RECEIPT = 'receipt.json';
const strictUtf8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

function decodeStored(bytes: Uint8Array, ref: string): string {
  const decoded = Buffer.from(bytes).toString('utf8');
  if (!Buffer.from(decoded).equals(Buffer.from(bytes))) {
    throw new InvalidStoredEvidence(`Stored evidence is not valid UTF-8: ${ref}`);
  }
  return strictUtf8.decode(bytes);
}

function sha256(value: Uint8Array): string {
  return createHash('sha256').update(value).digest('hex');
}

export async function receiptDirectory({ cacheRoot, headSha }: ReceiptLocation): Promise<string> {
  if (!/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(headSha)) throw new Error('A full commit SHA is required.');
  return join(await canonicalPath(resolve(cacheRoot)), 'verified-candidates', headSha);
}

async function assertPlainDirectories(root: string, segments: readonly string[]): Promise<void> {
  let path = root;
  for (const segment of segments) {
    path = join(path, segment);
    const stats = await lstat(path).catch((error: unknown) => {
      if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return undefined;
      throw error;
    });
    if (stats === undefined) return;
    if (!stats.isDirectory()) throw new Error(`Cache path is not a plain directory: ${path}`);
  }
}

function identityOf({ dev, ino }: BigIntStats): string {
  return `${dev}:${ino}`;
}

async function pinDirectory(path: string): Promise<PinnedDirectory> {
  const stats = await lstat(path, { bigint: true });
  if (!stats.isDirectory()) throw new Error(`Cache path is not a plain directory: ${path}`);
  return { path, identity: identityOf(stats) };
}

async function pinStore(directory: string): Promise<ReceiptStore> {
  const levels = [dirname(dirname(directory)), dirname(directory), directory, join(directory, 'blobs')];
  return { directory, pins: await Promise.all(levels.map(pinDirectory)) };
}

async function assertPinned({ pins }: ReceiptStore): Promise<void> {
  for (const { path, identity } of pins) {
    const current = await pinDirectory(path);
    if (current.identity !== identity) throw new Error(`Cache directory was replaced: ${path}`);
  }
}

async function assertSameFile(path: string, opened: BigIntStats, storedEvidence = false): Promise<void> {
  const current = await lstat(path, { bigint: true });
  if (!current.isFile() || identityOf(current) !== identityOf(opened)) {
    const message = `Cache file was replaced: ${path}`;
    if (storedEvidence) throw new InvalidStoredEvidence(message);
    throw new Error(message);
  }
}

async function withRegularFile<T>(
  store: ReceiptStore, path: string, flags: number, use: (handle: FileHandle, opened: BigIntStats) => Promise<T>,
  discardOnFailure?: (opened: BigIntStats) => Promise<void>, storedEvidence = false,
): Promise<T> {
  await assertPinned(store);
  const handle = await open(path, flags | (constants.O_NOFOLLOW ?? 0), 0o600);
  try {
    const opened = await handle.stat({ bigint: true });
    try {
      await assertSameFile(path, opened, storedEvidence);
      await assertPinned(store);
      return await use(handle, opened);
    } catch (error) {
      await discardOnFailure?.(opened);
      throw error;
    }
  } finally {
    await handle.close();
  }
}

async function discardStaged(store: ReceiptStore, staged: string, opened: BigIntStats): Promise<void> {
  await assertPinned(store)
    .then(() => assertSameFile(staged, opened))
    .then(() => rm(staged))
    .catch(() => undefined);
}

async function writeAtomically(store: ReceiptStore, ref: string, data: string | Uint8Array): Promise<void> {
  const path = join(store.directory, ref);
  const staged = `${path}.${randomUUID()}`;
  const flags = constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL;
  await withRegularFile(store, staged, flags, async (handle, opened) => {
    await handle.writeFile(data);
    await assertSameFile(staged, opened);
    await assertPinned(store);
    await rename(staged, path);
    await assertSameFile(path, opened);
    await assertPinned(store);
  }, (opened) => discardStaged(store, staged, opened));
}

export async function openReceiptDirectory(input: ReceiptLocation): Promise<ReceiptStore> {
  const directory = await receiptDirectory(input);
  const cacheRoot = dirname(dirname(directory));
  await assertPlainDirectories(cacheRoot, ['runs']);
  await assertPlainDirectories(cacheRoot, ['verified-candidates', input.headSha, 'blobs']);
  await mkdir(join(directory, 'blobs'), { recursive: true, mode: 0o700 });
  const store = await pinStore(directory);
  await assertPinned(store);
  await rm(join(directory, RECEIPT), { force: true });
  return store;
}

export async function writeBlob(store: ReceiptStore, data: string | Uint8Array): Promise<string> {
  const bytes = Buffer.from(data);
  const ref = `blobs/${sha256(bytes)}`;
  await writeAtomically(store, ref, bytes);
  return ref;
}

export async function writeReceipt(store: ReceiptStore, data: string): Promise<void> {
  await writeAtomically(store, RECEIPT, data);
}

async function readStored(directory: string, ref: string): Promise<Buffer> {
  const path = join(directory, ref);
  const resolved = await realpath(path).catch(async (error: unknown) => {
    if (!(error instanceof Error && 'code' in error && error.code === 'ENOENT')) throw error;
    await canonicalPath(path);
    return undefined;
  });
  if (resolved === undefined) throw new InvalidStoredEvidence(`Stored evidence is missing: ${ref}`);
  if (resolved !== path || !(await lstat(path)).isFile()) {
    throw new InvalidStoredEvidence(`Stored evidence is not a regular file inside the cache: ${ref}`);
  }
  const store = await pinStore(directory);
  const flags = constants.O_RDONLY | (constants.O_NONBLOCK ?? 0);
  return withRegularFile(store, path, flags, async (handle, opened) => {
    const bytes = await handle.readFile();
    await assertSameFile(path, opened, true);
    await assertPinned(store);
    return bytes;
  }, undefined, true);
}

export async function readReceipt(directory: string): Promise<string> {
  return decodeStored(await readStored(directory, RECEIPT), RECEIPT);
}

export async function readBlob(directory: string, ref: unknown): Promise<Buffer> {
  if (typeof ref !== 'string' || !/^blobs\/[0-9a-f]{64}$/.test(ref)) {
    throw new InvalidStoredEvidence('Stored receipt is malformed.');
  }
  const bytes = await readStored(directory, ref);
  if (`blobs/${sha256(bytes)}` !== ref) throw new InvalidStoredEvidence(`Stored evidence bytes were altered: ${ref}`);
  return bytes;
}

export async function readText(directory: string, ref: unknown): Promise<string> {
  return decodeStored(await readBlob(directory, ref), String(ref));
}
