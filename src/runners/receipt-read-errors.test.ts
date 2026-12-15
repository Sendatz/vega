import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { resolveCacheRoot } from '../core/cache.js';
import * as receiptFiles from './receipt-files.js';

async function freshDirectory(context: TestContext): Promise<string> {
  const parent = resolveCacheRoot();
  await mkdir(parent, { recursive: true });
  const directory = await mkdtemp(join(parent, 'receipt read errors '));
  context.after(() => rm(directory, { recursive: true, force: true }));
  await mkdir(join(directory, 'blobs'));
  return directory;
}

async function expectInvalid(promise: Promise<unknown>, message: string): Promise<void> {
  const error = await promise.then(() => undefined, (reason: unknown) => reason);
  const constructor = Reflect.get(receiptFiles, 'InvalidStoredEvidence');
  assert.equal(typeof constructor, 'function');
  assert.equal(error instanceof (constructor as ErrorConstructor), true);
  assert.equal(error instanceof Error ? error.message : '', message);
}

test('reads a regular receipt and blob', async (context) => {
  const directory = await freshDirectory(context);
  const bytes = Buffer.from('evidence');
  const digest = createHash('sha256').update(bytes).digest('hex');
  await writeFile(join(directory, 'receipt.json'), '{"valid":true}');
  await writeFile(join(directory, 'blobs', digest), bytes);

  assert.equal(await receiptFiles.readReceipt(directory), '{"valid":true}');
  assert.deepEqual(await receiptFiles.readBlob(directory, `blobs/${digest}`), bytes);
});

test('classifies missing evidence and preserves its diagnostic', async (context) => {
  const directory = await freshDirectory(context);

  await expectInvalid(receiptFiles.readReceipt(directory), 'Stored evidence is missing: receipt.json');
});

test('classifies invalid UTF-8 evidence and preserves its diagnostic', async (context) => {
  const directory = await freshDirectory(context);
  await writeFile(join(directory, 'receipt.json'), Buffer.from([0x61, 0xc3, 0x28]));

  await expectInvalid(receiptFiles.readReceipt(directory), 'Stored evidence is not valid UTF-8: receipt.json');
});

test('classifies non-regular stored content and preserves its diagnostic', async (context) => {
  const directory = await freshDirectory(context);
  await mkdir(join(directory, 'receipt.json'));

  await expectInvalid(
    receiptFiles.readReceipt(directory),
    'Stored evidence is not a regular file inside the cache: receipt.json',
  );
});

test('classifies invalid blob references and altered bytes', async (context) => {
  const directory = await freshDirectory(context);
  const bytes = Buffer.from('expected');
  const digest = createHash('sha256').update(bytes).digest('hex');
  await writeFile(join(directory, 'blobs', digest), 'altered');

  await expectInvalid(receiptFiles.readBlob(directory, '../receipt.json'), 'Stored receipt is malformed.');
  await expectInvalid(
    receiptFiles.readBlob(directory, `blobs/${digest}`),
    `Stored evidence bytes were altered: blobs/${digest}`,
  );
});

test('preserves an operational ENOTDIR from the initial realpath lookup', async (context) => {
  const directory = await freshDirectory(context);
  await rm(join(directory, 'blobs'), { recursive: true });
  await writeFile(join(directory, 'blobs'), 'not a directory');

  const error = await receiptFiles.readBlob(directory, `blobs/${'a'.repeat(64)}`).then(
    () => undefined,
    (reason: unknown) => reason,
  );
  assert.equal(error instanceof Error && 'code' in error ? error.code : undefined, 'ENOTDIR');
  const constructor = Reflect.get(receiptFiles, 'InvalidStoredEvidence');
  assert.equal(typeof constructor, 'function');
  assert.equal(error instanceof (constructor as ErrorConstructor), false);
});

test('preserves unrelated directory pin failures as operational errors', async (context) => {
  const directory = await freshDirectory(context);
  await writeFile(join(directory, 'receipt.json'), 'valid');
  await rm(join(directory, 'blobs'), { recursive: true });

  const error = await receiptFiles.readReceipt(directory).then(
    () => undefined,
    (reason: unknown) => reason,
  );
  assert.equal(error instanceof Error && 'code' in error ? error.code : undefined, 'ENOENT');
  const constructor = Reflect.get(receiptFiles, 'InvalidStoredEvidence');
  assert.equal(typeof constructor, 'function');
  assert.equal(error instanceof (constructor as ErrorConstructor), false);
});

test('classifies a receipt replaced after open as invalid stored evidence', async (context) => {
  const directory = await freshDirectory(context);
  const path = join(directory, 'receipt.json');
  await writeFile(path, 'original');
  const original = fs.lstat;
  let replaced = false;
  try {
    const replacementLstat = async (
      candidate: Parameters<typeof fs.lstat>[0],
      options: Parameters<typeof fs.lstat>[1],
    ) => {
      if (candidate === path && options?.bigint && !replaced) {
        replaced = true;
        await fs.writeFile(`${path}.new`, 'replacement');
        await fs.rename(`${path}.new`, path);
      }
      return original(candidate, options);
    };
    fs.lstat = replacementLstat as typeof fs.lstat;
    syncBuiltinESMExports();
    await expectInvalid(receiptFiles.readReceipt(directory), `Cache file was replaced: ${path}`);
  } finally {
    fs.lstat = original;
    syncBuiltinESMExports();
  }
  assert.equal(replaced, true);
});

test('preserves unexpected decoder errors by identity', async (context) => {
  const directory = await freshDirectory(context);
  const contents = 'valid';
  await writeFile(join(directory, 'receipt.json'), contents);
  const fault = new RangeError('decoder failed');
  const original = TextDecoder.prototype.decode;
  try {
    TextDecoder.prototype.decode = function (bytes, ...options) {
      if (bytes instanceof Uint8Array && Buffer.from(bytes).equals(Buffer.from(contents))) throw fault;
      return original.call(this, bytes, ...options);
    };
    await assert.rejects(receiptFiles.readReceipt(directory), (error: unknown) => error === fault);
  } finally {
    TextDecoder.prototype.decode = original;
  }
  await writeFile(join(directory, 'receipt.json'), Buffer.from([0xff]));
  await expectInvalid(receiptFiles.readReceipt(directory), 'Stored evidence is not valid UTF-8: receipt.json');
});
