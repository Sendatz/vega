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
    { type: 'exit', code: 137 }, { type: 'exit', code: 4_294_967_295 }, { type: 'signal', signal: 'SIGKILL' },
    { type: 'error', code: 'ENOENT' }, { type: 'error', code: 'é😀' }, { type: 'error', code: null },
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
    ready + raw({ type: 'exit', code: -1 }),
    ready + raw({ type: 'exit', code: 4_294_967_296 }),
    ready + raw({ code: 0, type: 'exit' }),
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
  const streams: [string, string][] = [
    ['', ready + exit], [ready, exit], [ready + output, exit], [ready + exit.slice(0, -1), '\n'],
  ];
  for (const [stream, rest] of streams) {
    const reader = createFrameReader();
    reader.push(Buffer.from(stream));
    assert.throws(() => { reader.end(); }, rejected);
    assert.throws(() => reader.push(Buffer.from(rest)), rejected);
    assert.throws(() => { reader.end(); }, rejected);
  }
});

test('frames are readable whatever order their fields were written in', () => {
  const pairs: [RelayFrame, RelayFrame][] = [
    [{ code: 0, type: 'exit' }, { type: 'exit', code: 0 }],
    [{ signal: 'SIGTERM', type: 'signal' }, { type: 'signal', signal: 'SIGTERM' }],
    [{ code: 'ENOENT', type: 'error' }, { type: 'error', code: 'ENOENT' }],
    [
      { data: Buffer.from('a'), channel: 'stderr', type: 'output' },
      { type: 'output', channel: 'stderr', data: Buffer.from('a') },
    ],
  ];
  for (const [frame, expected] of pairs) {
    const wire = Buffer.from(ready + encodeFrame(frame));
    assert.deepEqual(createFrameReader().push(wire), [{ type: 'ready' }, expected]);
  }
});

test('bytes that are not valid UTF-8 are rejected instead of replaced', () => {
  const reader = createFrameReader();
  const error = Buffer.from(ready + raw({ type: 'error', code: 'ÿ' }), 'latin1');
  assert.throws(() => reader.push(error), rejected);
  assert.throws(() => { reader.end(); }, rejected);

  const valid = { command: 'tool', args: ['one'], cwd: '.', env: { KEY: 'x' } };
  const requests = [
    { ...valid, command: 'ÿ' }, { ...valid, args: ['ÿ'] }, { ...valid, cwd: 'ÿ' },
    { ...valid, env: { KEY: 'ÿ' } }, { ...valid, env: { ÿ: 'x' } },
  ];
  for (const request of requests) {
    const requestReader = createRequestReader();
    assert.throws(() => requestReader.push(Buffer.from(raw(request), 'latin1')), rejected);
    assert.throws(() => requestReader.push(Buffer.from(raw(valid))), rejected);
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

  const ignoring = { ...request, stdin: 'ignore' as const };
  assert.deepEqual(createRequestReader().push(Buffer.from(encodeRequest(ignoring))), ignoring);
  assert.equal(encodeRequest({ ...request, stdin: undefined }), encodeRequest(request));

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
    ...['pipe', 'inherit', '', null, true, 0, ['ignore']].map((stdin) => raw({ ...valid, stdin })),
  ];
  for (const request of requests) {
    assert.throws(() => createRequestReader().push(Buffer.from(request)), rejected);
  }
  assert.throws(() => createRequestReader().push(Buffer.alloc(4_194_305, 97)), rejected);
});
