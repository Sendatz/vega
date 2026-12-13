import assert from 'node:assert/strict';
import test from 'node:test';
import { decodeArchitectureBatch } from './architecture-batch.js';

const first = 'a'.repeat(40);
const second = 'b'.repeat(40);

function record(object: string, content: string): string {
  return `${object} blob ${Buffer.byteLength(content)}\n${content}\n`;
}

function decode(objects: readonly string[], output: string): [string, string][] {
  const blobs = objects.map((object, index) => ({ path: `src/file-${index}.ts`, object }));
  return [...decodeArchitectureBatch(blobs, Buffer.from(output))];
}

test('decodes each body by its byte length', () => {
  const multibyte = 'export const name = "é 漢 🚀";\n';
  const lines = `\n${second} blob 3\nabc\n\n`;
  assert.deepEqual(decode([first, second], record(first, multibyte) + record(second, lines)), [
    ['src/file-0.ts', multibyte],
    ['src/file-1.ts', lines],
  ]);
});

test('keeps distinct paths that share an object', () => {
  assert.deepEqual(decode([first, first], record(first, 'x') + record(first, 'x')), [
    ['src/file-0.ts', 'x'],
    ['src/file-1.ts', 'x'],
  ]);
});

test('decodes zero-length blobs and an empty batch', () => {
  assert.deepEqual(decode([first, second], record(first, '') + record(second, 'y')), [
    ['src/file-0.ts', ''],
    ['src/file-1.ts', 'y'],
  ]);
  assert.deepEqual(decode([], ''), []);
});

const malformed: Record<string, string> = {
  'missing response': '',
  'header without LF': `${first} blob 1`,
  'truncated body': `${first} blob 5\nab`,
  'body without trailing LF': `${first} blob 1\nx`,
  'wrong trailing byte': `${first} blob 1\nxy`,
  'length shorter than the body': `${first} blob 1\nxy\n`,
  'missing object': `${first} missing\n`,
  'other object id': record(second, 'x'),
  'tree kind': `${first} tree 1\nx\n`,
  'extra header field': `${first} blob 1 1\nx\n`,
  'no length': `${first} blob \n\n`,
  'negative length': `${first} blob -1\n\n`,
  'signed length': `${first} blob +1\nx\n`,
  'hex length': `${first} blob 0x1\nx\n`,
  'exponent length': `${first} blob 1e0\nx\n`,
  'fractional length': `${first} blob 1.0\nx\n`,
  'leading zero length': `${first} blob 01\nx\n`,
  'unsafe length': `${first} blob 9007199254740992\nx\n`,
  'CRLF header': `${first} blob 1\r\nx\n`,
  'extra bytes': `${record(first, 'x')}\n`,
};

for (const [name, output] of Object.entries(malformed)) {
  test(`rejects a batch with ${name}`, () => {
    assert.throws(() => decode([first], output), /git cat-file batch/);
  });
}

test('rejects a batch that ends before the last blob', () => {
  assert.throws(() => decode([first, second], record(first, 'x')), /git cat-file batch/);
});

test('rejects output when no blobs were requested', () => {
  assert.throws(() => decode([], record(first, 'x')), /git cat-file batch/);
});
