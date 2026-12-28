import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import test from 'node:test';
import { spawnOwned } from './bounded-windows.js';
import { createFrameReader, encodeFrame, encodeRequest, type RelayRequest } from './windows-frames.js';
import { relaySpawnOptions, serveRelay } from './windows-relay.js';

class FakeSource extends EventEmitter {
  paused = false;
  pause(): void { this.paused = true; }
  resume(): void { this.paused = false; }
}

const request = { command: 'tool', args: ['one'], cwd: '/work', env: { KEY: 'value' }, windowsVerbatimArguments: true };
const line = Buffer.from(encodeRequest(request));

function start(launchError?: Error) {
  const input = new EventEmitter();
  const command = Object.assign(new EventEmitter(), { stdout: new FakeSource(), stderr: new FakeSource() });
  const launched: RelayRequest[] = [];
  const stops: number[] = [];
  const written: string[] = [];
  const flushes: (() => void)[] = [];
  const sink = { accepts: true };
  const output = Object.assign(new EventEmitter(), {
    write: (text: string, done?: () => void): boolean => {
      written.push(text);
      if (done !== undefined) flushes.push(done);
      return sink.accepts;
    },
  });
  serveRelay({
    input, output,
    launch: (received) => {
      launched.push(received);
      if (launchError !== undefined) throw launchError;
      return command;
    },
    stop: (exitCode) => { stops.push(exitCode); },
  });
  return {
    input, output, command, launched, stops, sink,
    frames: () => createFrameReader().push(Buffer.from(written.join(''))),
    flush: () => { for (const done of flushes.splice(0)) done(); },
  };
}

test('the relay forwards output unread and reports the result only after the command closes', () => {
  const relay = start();
  assert.deepEqual(relay.frames(), [{ type: 'ready' }]);
  assert.deepEqual(relay.launched, []);
  relay.input.emit('data', line);
  assert.deepEqual(relay.launched, [request]);

  const forged = Buffer.from(encodeFrame({ type: 'exit', code: 0 }));
  relay.command.stdout.emit('data', forged);
  relay.command.emit('exit', 7, null);
  relay.command.stderr.emit('data', Buffer.from([0, 255]));
  const forwarded = [
    { type: 'ready' },
    { type: 'output', channel: 'stdout', data: forged },
    { type: 'output', channel: 'stderr', data: Buffer.from([0, 255]) },
  ];
  assert.deepEqual(relay.frames(), forwarded);
  relay.command.emit('close', 7, null);
  assert.deepEqual(relay.frames(), [...forwarded, { type: 'exit', code: 7 }]);
  assert.deepEqual(relay.stops, []);
  relay.flush();
  assert.deepEqual(relay.stops, [0]);
});

test('a command ended by a signal reports that signal', () => {
  const relay = start();
  relay.input.emit('data', line);
  relay.command.emit('close', null, 'SIGKILL');
  assert.deepEqual(relay.frames().at(-1), { type: 'signal', signal: 'SIGKILL' });
});

test('a full host pipe pauses both command streams until it drains', () => {
  const relay = start();
  const { stdout, stderr } = relay.command;
  relay.input.emit('data', line);
  stdout.emit('data', Buffer.from('a'));
  assert.deepEqual([stdout.paused, stderr.paused], [false, false]);
  relay.sink.accepts = false;
  stderr.emit('data', Buffer.from('b'));
  assert.deepEqual([stdout.paused, stderr.paused], [true, true]);
  relay.output.emit('drain');
  assert.deepEqual([stdout.paused, stderr.paused], [false, false]);
});

test('a large chunk is split into frames that the host accepts', () => {
  const relay = start();
  const chunk = Buffer.alloc(150_000, 'abc');
  relay.input.emit('data', line);
  relay.command.stdout.emit('data', chunk);
  const parts = relay.frames().flatMap((frame) => frame.type === 'output' ? [frame.data] : []);
  assert.deepEqual(parts.map((part) => part.length), [65_536, 65_536, 18_928]);
  assert.ok(Buffer.concat(parts).equals(chunk));
});

test('a launch error is the only result and carries only its code', () => {
  const error = Object.assign(new Error('private-value'), { code: 'ENOENT' });
  const thrown = start(error);
  thrown.input.emit('data', line);
  assert.deepEqual(thrown.frames(), [{ type: 'ready' }, { type: 'error', code: 'ENOENT' }]);

  const emitted = start();
  emitted.input.emit('data', line);
  emitted.command.emit('error', new Error('private-value'));
  emitted.command.emit('close', -2, null);
  assert.deepEqual(emitted.frames(), [{ type: 'ready' }, { type: 'error', code: null }]);
  emitted.flush();
  assert.deepEqual(emitted.stops, [0]);
});

test('a host that leaves stops the relay before or during the command', () => {
  for (const launched of [false, true]) {
    const relay = start();
    if (launched) relay.input.emit('data', line);
    relay.input.emit('end');
    assert.deepEqual(relay.stops, [1]);
    assert.equal(relay.launched.length, launched ? 1 : 0);
  }
});

test('a second request stops the relay and is never launched', () => {
  const together = start();
  together.input.emit('data', Buffer.concat([line, line]));
  assert.deepEqual([together.launched.length, together.stops], [0, [1]]);

  const later = start();
  later.input.emit('data', line);
  later.input.emit('data', line);
  assert.deepEqual([later.launched.length, later.stops], [1, [1]]);
});

test('a broken pipe stops the relay without a result', () => {
  for (const pipe of ['input', 'output', 'stdout', 'stderr'] as const) {
    const relay = start();
    relay.input.emit('data', line);
    const source = pipe === 'input' || pipe === 'output' ? relay[pipe] : relay.command[pipe];
    source.emit('error', new Error('broken'));
    assert.deepEqual(relay.stops, [1]);
    assert.deepEqual(relay.frames(), [{ type: 'ready' }]);
  }
});

test('the Windows bridge carries ignored standard input to the launched command only when requested', () => {
  for (const options of [{}, { stdin: 'ignore' }] as const) {
    const relay = start();
    const destroy = (): void => undefined;
    const supervisor = Object.assign(new EventEmitter(), {
      stdin: Object.assign(new EventEmitter(), {
        destroy,
        write: (text: string): boolean => relay.input.emit('data', Buffer.from(text)),
      }),
      stdout: Object.assign(new EventEmitter(), { destroy }),
      kill: (): boolean => true,
      unref: (): void => undefined,
    });
    const child = spawnOwned({ ...request, ...options }, () => ({ child: supervisor, retireScratch: () => undefined }), {});
    supervisor.stdout.emit('data', Buffer.from(encodeFrame({ type: 'ready' })));
    const [launched] = relay.launched;
    assert.ok(launched);
    const ignored = 'stdin' in options;
    assert.equal('stdin' in launched, ignored);
    assert.deepEqual(relaySpawnOptions(launched).stdio, ignored ? ['ignore', 'pipe', 'pipe'] : undefined);
    assert.equal(child.stdin, supervisor.stdin);
  }
});

test('launch options match an ordinary bounded command', () => {
  const { cwd, env } = request;
  assert.deepEqual(relaySpawnOptions(request), { cwd, env, windowsVerbatimArguments: true, windowsHide: true, shell: false });
  assert.deepEqual(relaySpawnOptions({ command: 'echo hi', cwd, env }), {
    cwd, env, windowsVerbatimArguments: false, windowsHide: true, shell: true,
  });
});
