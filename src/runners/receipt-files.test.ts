import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs, { mkdir, mkdtemp, readdir, readFile, rename, rm, symlink, writeFile } from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { ensureDir, resolveCacheRoot } from '../core/cache.js';
import {
  openReceiptDirectory, readBlob, readReceipt, readText, receiptDirectory, writeBlob, writeReceipt,
  type ReceiptStore,
} from './receipt-files.js';

const headSha = 'a'.repeat(40);

async function freshCache(context: TestContext): Promise<string> {
  const parent = resolveCacheRoot();
  await ensureDir(parent);
  const cacheRoot = await mkdtemp(join(parent, 'receipt files '));
  context.after(() => rm(cacheRoot, { recursive: true, force: true }));
  return cacheRoot;
}

async function freshStore(context: TestContext) {
  const cacheRoot = await freshCache(context);
  return openReceiptDirectory({ cacheRoot, headSha });
}

function blobRef(bytes: Uint8Array): string {
  return `blobs/${createHash('sha256').update(bytes).digest('hex')}`;
}

test('round trips distinct bytes, text, and the receipt', async (context) => {
  const store = await freshStore(context);
  const binary = Buffer.from([0, 255, 128, 10]);
  const text = '﻿a legitimate � stays';
  const binaryRef = await writeBlob(store, binary);
  const textRef = await writeBlob(store, text);
  await writeReceipt(store, '{"n":1}');

  assert.equal(binaryRef, blobRef(binary));
  assert.deepEqual(await readBlob(store.directory, binaryRef), binary);
  assert.equal(await readText(store.directory, textRef), text);
  assert.equal(await readReceipt(store.directory), '{"n":1}');
});

test('repeated writes of identical content leave one blob and no temp files', async (context) => {
  const store = await freshStore(context);
  const first = await writeBlob(store, 'same');
  const second = await writeBlob(store, 'same');
  await writeReceipt(store, 'old');
  await writeReceipt(store, 'new');

  assert.equal(second, first);
  assert.equal(await readReceipt(store.directory), 'new');
  assert.deepEqual(await readdir(join(store.directory, 'blobs')), [first.slice('blobs/'.length)]);
  assert.deepEqual((await readdir(store.directory)).sort(), ['blobs', 'receipt.json']);
});

test('opening removes a stale receipt and keeps blobs', async (context) => {
  const cacheRoot = await freshCache(context);
  const input = { cacheRoot, headSha: 'b'.repeat(64) };
  const stale = await openReceiptDirectory(input);
  const ref = await writeBlob(stale, 'kept');
  await writeReceipt(stale, 'stale');

  const reopened = await openReceiptDirectory(input);

  assert.equal(reopened.directory, await receiptDirectory(input));
  await assert.rejects(readReceipt(reopened.directory), /Stored evidence is missing: receipt\.json/);
  assert.equal(await readText(reopened.directory, ref), 'kept');
});

test('rejects a head that is not a full lowercase commit id before touching the cache', async (context) => {
  const cacheRoot = await freshCache(context);
  for (const bad of ['', '../escape', 'a'.repeat(39), 'a'.repeat(41), 'A'.repeat(40), `${headSha}\n`]) {
    await assert.rejects(receiptDirectory({ cacheRoot, headSha: bad }), /full commit SHA/);
    await assert.rejects(openReceiptDirectory({ cacheRoot, headSha: bad }), /full commit SHA/);
  }
  assert.deepEqual(await readdir(cacheRoot), []);
});

test('rejects a cache child that is a link and leaves its target alone', async (context) => {
  const cacheRoot = await freshCache(context);
  const outside = await freshCache(context);
  await symlink(outside, join(cacheRoot, 'verified-candidates'));

  await assert.rejects(openReceiptDirectory({ cacheRoot, headSha }), /not a plain directory/);
  assert.deepEqual(await readdir(outside), []);
});

for (const kind of ['file', 'live link', 'dangling link'] as const) {
  test(`rejects a ${kind} at runs before changing the cache`, async (context) => {
    const cacheRoot = await freshCache(context);
    const outside = await freshCache(context);
    await writeFile(join(outside, 'kept'), 'outside');
    const directory = await receiptDirectory({ cacheRoot, headSha });
    await mkdir(directory, { recursive: true });
    await writeFile(join(directory, 'receipt.json'), 'prior');
    const runs = join(cacheRoot, 'runs');
    if (kind === 'file') await writeFile(runs, 'not a directory');
    else await symlink(kind === 'live link' ? outside : join(outside, 'absent'), runs);

    await assert.rejects(openReceiptDirectory({ cacheRoot, headSha }), /not a plain directory: .*runs$/);

    assert.equal(await readFile(join(directory, 'receipt.json'), 'utf8'), 'prior');
    assert.deepEqual(await readdir(directory), ['receipt.json']);
    assert.deepEqual(await readdir(outside, { recursive: true }), ['kept']);
    assert.equal(await readFile(join(outside, 'kept'), 'utf8'), 'outside');
  });
}

for (const present of [true, false]) {
  test(`opens when runs is ${present ? 'a plain directory' : 'absent'}`, async (context) => {
    const cacheRoot = await freshCache(context);
    if (present) await mkdir(join(cacheRoot, 'runs'));

    const store = await openReceiptDirectory({ cacheRoot, headSha });
    await writeReceipt(store, 'fresh');

    assert.equal(await readReceipt(store.directory), 'fresh');
    assert.deepEqual((await readdir(cacheRoot)).sort(), present ? ['runs', 'verified-candidates'] : ['verified-candidates']);
  });
}

test('refuses to write after a pinned directory is replaced', async (context) => {
  const store = await freshStore(context);
  const moved = `${store.directory}-moved`;
  await rename(store.directory, moved);
  await mkdir(join(store.directory, 'blobs'), { recursive: true });

  await assert.rejects(writeBlob(store, 'late'), /Cache directory was replaced/);
  await assert.rejects(writeReceipt(store, 'late'), /Cache directory was replaced/);
  assert.deepEqual(await readdir(store.directory), ['blobs']);
  assert.deepEqual(await readdir(join(store.directory, 'blobs')), []);
  assert.deepEqual(await readdir(join(moved, 'blobs')), []);
});

test('removes its own temp file when publishing fails', async (context) => {
  const store = await freshStore(context);
  await mkdir(join(store.directory, 'receipt.json'));
  await writeFile(join(store.directory, 'receipt.json.neighbor'), 'not ours');

  await assert.rejects(writeReceipt(store, 'blocked'), { syscall: 'rename' });
  assert.deepEqual((await readdir(store.directory)).sort(), ['blobs', 'receipt.json', 'receipt.json.neighbor']);
  assert.equal(await readFile(join(store.directory, 'receipt.json.neighbor'), 'utf8'), 'not ours');
});

function onNextLstat(context: TestContext, matches: (path: string) => boolean, act: () => Promise<void>): void {
  const real = fs.lstat;
  let pending = true;
  const mocked = context.mock.method(fs, 'lstat', (async (...args: Parameters<typeof real>) => {
    if (pending && matches(String(args[0]))) {
      pending = false;
      await act();
    }
    return real(...args);
  }) as typeof real);
  context.after(() => {
    mocked.mock.restore();
    syncBuiltinESMExports();
  });
  syncBuiltinESMExports();
}

const writes = [
  { name: 'writeReceipt', leaf: 'receipt.json', prior: 'old', write: writeReceipt },
  { name: 'writeBlob', leaf: blobRef(Buffer.from('new')), prior: 'new', write: writeBlob },
] satisfies readonly {
  name: string; leaf: string; prior: string; write: (store: ReceiptStore, data: string) => Promise<unknown>;
}[];

for (const { name, leaf, prior, write } of writes) {
  for (const check of ['temp file', 'pinned directory'] as const) {
    test(`${name} removes its temp file when the ${check} check after open fails`, async (context) => {
      const store = await freshStore(context);
      await write(store, prior);
      const destination = join(store.directory, leaf);
      const before = await readdir(store.directory, { recursive: true });
      const fault = new Error('temporary I/O error');
      let opened = false;
      onNextLstat(context, (path) => {
        const isTemp = path.startsWith(`${destination}.`);
        opened ||= isTemp;
        return check === 'temp file' ? isTemp : opened && path === store.pins[0]?.path;
      }, async () => { throw fault; });

      await assert.rejects(write(store, 'new'), (error) => error === fault);

      assert.deepEqual(await readdir(store.directory, { recursive: true }), before);
      assert.equal(await readFile(destination, 'utf8'), prior);
    });
  }

  test(`${name} leaves a file that replaced its temp file`, async (context) => {
    const store = await freshStore(context);
    await write(store, prior);
    const destination = join(store.directory, leaf);
    let replacement = '';
    onNextLstat(context, (path) => {
      if (!path.startsWith(`${destination}.`)) return false;
      replacement = path;
      return true;
    }, async () => {
      await writeFile(`${replacement}.next`, 'not ours');
      await rename(`${replacement}.next`, replacement);
    });

    await assert.rejects(write(store, 'new'), /Cache file was replaced/);

    assert.equal(await readFile(replacement, 'utf8'), 'not ours');
    assert.equal(await readFile(destination, 'utf8'), prior);
  });
}

test('rejects missing, altered, and nonregular leaves', async (context) => {
  const store = await freshStore(context);
  const ref = await writeBlob(store, 'evidence');
  const path = join(store.directory, ref);

  await writeFile(path, 'tampered');
  await assert.rejects(readBlob(store.directory, ref), /bytes were altered/);
  await rm(path);
  await assert.rejects(readBlob(store.directory, ref), /Stored evidence is missing/);
  await mkdir(path);
  await assert.rejects(readBlob(store.directory, ref), /not a regular file/);
  await rm(path, { recursive: true });
  const target = join(store.directory, 'target');
  await writeFile(target, 'evidence');
  await symlink(target, path);
  await assert.rejects(readBlob(store.directory, ref), /not a regular file/);
  await assert.rejects(readReceipt(store.directory), /Stored evidence is missing: receipt\.json/);
});

test('rejects invalid refs', async (context) => {
  const store = await freshStore(context);
  for (const ref of [undefined, 7, 'receipt.json', 'blobs/../receipt.json', `blobs/${'A'.repeat(64)}`]) {
    await assert.rejects(readBlob(store.directory, ref), /Stored receipt is malformed/);
    await assert.rejects(readText(store.directory, ref), /Stored receipt is malformed/);
  }
});

test('rejects invalid UTF-8 text and receipts', async (context) => {
  const store = await freshStore(context);
  const invalid = Buffer.from([0x61, 0xc3, 0x28]);
  const ref = await writeBlob(store, invalid);
  await writeFile(join(store.directory, 'receipt.json'), invalid);

  await assert.rejects(readText(store.directory, ref), /not valid UTF-8: blobs\//);
  await assert.rejects(readReceipt(store.directory), /not valid UTF-8: receipt\.json/);
});
