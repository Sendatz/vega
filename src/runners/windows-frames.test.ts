import assert from 'node:assert/strict';
import test from 'node:test';
import { createFrameReader, createRequestReader, encodeFrame, encodeRequest, type RelayFrame } from './windows-frames.js';

const rejected = { message: 'Invalid relay message' };
const raw = (value: unknown): string => `${JSON.stringify(value)}\n`;
const ready = encodeFrame({ type: 'ready' });
const exit = encodeFrame({ type: 'exit', code: 0 });
const output = encodeFrame({ type: 'output', channel: 'stdout', data: Buffer.from('a') });

test('frames keep every byte and each kind of result when the pipe splits them anywhere', () => {
  const results: RelayFrame[] = [
    { type: 'exit', code: 4_294_967_295 }, { type: 'signal', signal: 'SIGKILL' },
    { type: 'error', code: 'ENOENT' }, { type: 'error', code: null },
  ];
  for (const result of results) {
    const frames: RelayFrame[] = [
      { type: 'ready' },
      { type: 'output', channel: 'stdout', data: Buffer.from(Array.from({ length: 256 }, (_, byte) => byte)) },
      { type: 'output', channel: 'stderr', data: Buffer.from(exit) },
      result,
    ];
    const reader = createFrameReader();
    const wire = Buffer.from(frames.map(encodeFrame).join(''));
    assert.deepEqual([...wire].flatMap((byte) => reader.push(Buffer.from([byte]))), frames);
    reader.end();
  }
});

test('malformed, reordered and repeated frames are rejected for good', () => {
  const streams = [
    exit, ready + ready, ready + exit + exit, ready + exit + output, `${ready}${exit}x`, `${ready}\n`, `${ready}{\n`,
    ready + raw(null),
    ready + raw({ type: 'output', channel: 'stdin', data: 'YQ==' }),
    ready + raw({ type: 'output', channel: 'stdout', data: 'YQ' }),
    ready + raw({ type: 'output', channel: 'stdout', data: '' }),
    ready + raw({ type: 'exit', code: 0, extra: true }),
    ready + raw({ type: 'exit', code: 1.5 }),
    ready + raw({ type: 'exit', code: null }),
    ready + raw({ type: 'signal', signal: 'other' }),
    'a'.repeat(131_073),
  ];
  for (const stream of streams) {
    const reader = createFrameReader();
    assert.throws(() => reader.push(Buffer.from(stream)), rejected, stream.slice(0, 120));
    assert.throws(() => reader.push(Buffer.from(ready)), rejected);
    assert.throws(() => { reader.end(); }, rejected);
  }
});

test('a stream that ends before its result is complete is rejected', () => {
  for (const stream of ['', ready, ready + output, ready + exit.slice(0, -1)]) {
    const reader = createFrameReader();
    reader.push(Buffer.from(stream));
    assert.throws(() => { reader.end(); }, rejected);
  }
});

test('a request keeps its exact options and is accepted only once', () => {
  const request = { command: 'tool', args: ['', 'a "b"\n', 'é'], cwd: 'C:\\work', env: { Path: 'x' }, windowsVerbatimArguments: true };
  const wire = Buffer.from(encodeRequest(request));
  const reader = createRequestReader();
  assert.equal(reader.push(wire.subarray(0, 20)), undefined);
  assert.deepEqual(reader.push(wire.subarray(20)), request);
  assert.throws(() => reader.push(wire), rejected);
  assert.throws(() => createRequestReader().push(Buffer.concat([wire, wire])), rejected);

  const shell = createRequestReader().push(Buffer.from(encodeRequest({ command: 'echo hi', cwd: '.', env: {} })));
  assert.equal(shell?.command, 'echo hi');
  assert.equal(shell?.args, undefined);
});

test('an invalid request is rejected without repeating its content', () => {
  const valid = { command: 'tool', cwd: '.', env: {} };
  const requests = [
    'private-value\n', raw([]), raw({ ...valid, command: 1 }), raw({ ...valid, cwd: undefined }),
    raw({ ...valid, args: 'one' }), raw({ ...valid, args: [1] }), raw({ ...valid, env: { KEY: 1 } }),
    raw({ ...valid, windowsVerbatimArguments: 'yes' }), raw({ ...valid, detached: true }),
  ];
  for (const request of requests) {
    assert.throws(() => createRequestReader().push(Buffer.from(request)), rejected);
  }
  assert.throws(() => createRequestReader().push(Buffer.alloc(4_194_305, 97)), rejected);
});
