import assert from 'node:assert/strict';
import test from 'node:test';
import { parseObservedBytes } from './observation-bytes.js';

const syntax = { ok: false, problem: 'syntax' };
const number = { ok: false, problem: 'number' };
const utf8 = (text: string): Uint8Array => new TextEncoder().encode(text);
const quoted = (...bytes: number[]): Uint8Array => Uint8Array.of(0x22, ...bytes, 0x22);

test('tells a real replacement character from an invalid byte inside quotes', () => {
  assert.deepEqual(parseObservedBytes(quoted(0xef, 0xbf, 0xbd)), { ok: true, value: '�' });
  assert.deepEqual(parseObservedBytes(quoted(0xff)), syntax);
});

test('rejects a truncated multi-byte sequence', () => {
  assert.deepEqual(parseObservedBytes(quoted(0xe3, 0x81)), syntax);
  assert.deepEqual(parseObservedBytes(Uint8Array.of(0x22, 0x61, 0x22, 0xe3)), syntax);
});

test('does not strip a leading byte order mark', () => {
  assert.deepEqual(parseObservedBytes(Uint8Array.of(0xef, 0xbb, 0xbf, 0x7b, 0x7d)), syntax);
});

test('reads Japanese text', () => {
  assert.deepEqual(parseObservedBytes(utf8('{"名前":"日本語"}')), { ok: true, value: { 名前: '日本語' } });
});

test('reads good bytes right after rejecting bad ones', () => {
  assert.deepEqual(parseObservedBytes(quoted(0xe3)), syntax);
  assert.deepEqual(parseObservedBytes(utf8('"ok"')), { ok: true, value: 'ok' });
});

test('reads only the bytes a subarray view covers', () => {
  const backing = Uint8Array.of(0xff, 0x5b, 0x31, 0x5d, 0xff);
  assert.deepEqual(parseObservedBytes(backing.subarray(1, 4)), { ok: true, value: [1] });
});

test('rejects empty data and accepts JSON null', () => {
  assert.deepEqual(parseObservedBytes(new Uint8Array()), syntax);
  assert.deepEqual(parseObservedBytes(utf8('null')), { ok: true, value: null });
});

test('rejects numbers that cannot be compared exactly, even under a duplicate key', () => {
  assert.deepEqual(parseObservedBytes(utf8('{"v":9007199254740993,"v":0}')), number);
  assert.deepEqual(parseObservedBytes(utf8('0.1000000000000000055511151231257827')), number);
});

test('reports malformed JSON as a syntax problem', () => {
  assert.deepEqual(parseObservedBytes(utf8('{"a":')), syntax);
});
