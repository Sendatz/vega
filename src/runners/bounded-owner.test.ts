import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import test from 'node:test';
import { ownCommand, type CommandRequest } from './bounded-owner.js';

const request: CommandRequest = { command: 'tool', args: ['one'], cwd: '/work', env: { KEY: 'value' } };

function start(connected = true, spawnError?: Error) {
  const control = Object.assign(new EventEmitter(), { connected });
  const command = new EventEmitter();
  const events: unknown[] = [];
  ownCommand({
    control,
    spawn: (received) => {
      if (spawnError !== undefined) throw spawnError;
      events.push(['spawn', received]);
      return command;
    },
    releaseOutput: () => { events.push('release'); },
    report: (report) => { events.push(report); },
    killGroup: () => { events.push('kill'); },
  });
  return { control, command, events };
}

test('the owner reports the command result and keeps its group until the host disconnects', () => {
  const { control, command, events } = start();
  assert.deepEqual(events, []);
  control.emit('message', request);
  assert.deepEqual(events.splice(0), [['spawn', request], 'release']);
  command.emit('exit', 7, null);
  assert.deepEqual(events.splice(0), [{ code: 7, signal: null }]);
  control.emit('disconnect');
  assert.deepEqual(events, ['kill']);
});

test('a host that disconnects before or during the command reclaims the group', () => {
  for (const launched of [false, true]) {
    const { control, events } = start();
    if (launched) control.emit('message', request);
    control.emit('disconnect');
    assert.equal(events.at(-1), 'kill');
  }
});

test('the owner reports only the error code of a command that could not start', () => {
  const error = Object.assign(new Error('private-value'), { code: 'ENOENT' });
  const thrown = start(true, error);
  thrown.control.emit('message', request);
  assert.deepEqual(thrown.events, [{ error: 'ENOENT' }]);

  const emitted = start();
  emitted.control.emit('message', request);
  emitted.command.emit('error', new Error('private-value'));
  assert.deepEqual(emitted.events.at(-1), { error: null });
});

test('the owner outlives a signal that the command sends to its whole group', () => {
  const { control, events } = start();
  for (const signal of ['SIGHUP', 'SIGINT', 'SIGTERM']) assert.equal(control.emit(signal), true);
  assert.deepEqual(events, []);
});

test('an owner without a host channel starts nothing and signals nothing', () => {
  const { control, events } = start(false);
  control.emit('message', request);
  control.emit('disconnect');
  assert.deepEqual(events, []);
});
