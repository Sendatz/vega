import assert from 'node:assert/strict';
import test from 'node:test';
import { isAlive, type ProcessView } from './feature-driver-lifetime.test.fixture.js';

const PID = 4242;

interface StatFields {
  readonly pid?: number;
  readonly name?: string;
  readonly state?: string;
  readonly session?: number;
  readonly threads?: number;
}

function statLine({ pid = PID, name = 'sleep', state = 'S', session = 4200, threads = 1 }: StatFields = {}): string {
  const beforeThreads = [1, session, session, 0, -1, 4194560, 0, 0, 0, 0, 0, 0, 0, 0, 20, 0];
  const afterThreads = new Array<number>(32).fill(0);
  return `${pid} (${name}) ${state} ${[...beforeThreads, threads, ...afterThreads].join(' ')}\n`;
}

function linux(readStat: () => string, exists: () => boolean = () => true): ProcessView {
  return { platform: 'linux', exists, readStat };
}

function sequence(...answers: boolean[]): () => boolean {
  return () => answers.shift() ?? assert.fail('unexpected extra probe');
}

function unexpectedRead(): string {
  throw new Error('procfs must not be read');
}

function failure(code: string): Error {
  return Object.assign(new Error(code), { code });
}

test('running, sleeping, stopped and traced processes are alive', () => {
  for (const state of ['R', 'S', 'D', 'T', 't', 'I', 'X']) {
    assert.equal(isAlive(PID, linux(() => statLine({ state }))), true, state);
  }
});

test('a detached process that leads its own session is alive', () => {
  assert.equal(isAlive(PID, linux(() => statLine({ session: PID }))), true);
});

test('an uncollected zombie has terminated', () => {
  const asked: number[] = [];
  const view: ProcessView = {
    platform: 'linux',
    exists: (pid) => { asked.push(pid); return true; },
    readStat: (pid) => { asked.push(pid); return statLine({ state: 'Z' }); },
  };
  assert.equal(isAlive(PID, view), false);
  assert.deepEqual(asked, [PID, PID]);
});

test('a zombie main thread with running siblings is alive', () => {
  assert.equal(isAlive(PID, linux(() => statLine({ state: 'Z', threads: 2 }))), true);
});

test('a command name cannot imitate the state field', () => {
  for (const name of ['a) Z 1 (b', ') Z 1 1 1', 'x) Z', '((', '))', 'a\nb']) {
    assert.equal(isAlive(PID, linux(() => statLine({ name, state: 'T' }))), true, name);
  }
  for (const name of ['a) S 1 (b', ') R 1 1 1', '))']) {
    assert.equal(isAlive(PID, linux(() => statLine({ name, state: 'Z' }))), false, name);
  }
});

test('a missing process has terminated without reading procfs', () => {
  assert.equal(isAlive(PID, linux(unexpectedRead, () => false)), false);
});

test('a process collected between the probe and the read has terminated', () => {
  for (const code of ['ENOENT', 'ESRCH']) {
    const view = linux(() => { throw failure(code); }, sequence(true, false));
    assert.equal(isAlive(PID, view), false, code);
  }
});

test('an unreadable state is an error while the process still exists', () => {
  for (const code of ['ENOENT', 'ESRCH', 'EACCES']) {
    const error = failure(code);
    const view = linux(() => { throw error; }, sequence(true, true));
    assert.throws(() => isAlive(PID, view), (thrown) => thrown === error, code);
  }
});

test('a failed existence probe is an error', () => {
  const error = failure('EPERM');
  const refuse = (): boolean => { throw error; };
  assert.throws(() => isAlive(PID, linux(unexpectedRead, refuse)), (thrown) => thrown === error);

  let probes = 0;
  const refuseSecond = (): boolean => {
    probes += 1;
    return probes === 1 || refuse();
  };
  const view = linux(() => { throw failure('ENOENT'); }, refuseSecond);
  assert.throws(() => isAlive(PID, view), (thrown) => thrown === error);
  assert.equal(probes, 2);
});

test('a state record for another process is an error', () => {
  for (const pid of [424, 4243, 14242]) {
    for (const state of ['S', 'Z']) {
      assert.throws(() => isAlive(PID, linux(() => statLine({ pid, state }))), /unusable process state for 4242/);
    }
  }
});

test('every truncated state record is an error', () => {
  const complete = statLine({ state: 'Z' });
  for (let length = 0; length < complete.length; length += 1) {
    const stat = complete.slice(0, length);
    assert.throws(() => isAlive(PID, linux(() => stat)), /unusable process state for 4242/, `length ${length}`);
  }
  assert.throws(() => isAlive(PID, linux(() => `${PID} (sleep) Z 1 1 1\n`)), /unusable process state for 4242/);
});

test('other platforms rely on the existence probe alone', () => {
  for (const platform of ['darwin', 'win32'] as const) {
    for (const exists of [true, false]) {
      assert.equal(isAlive(PID, { platform, exists: () => exists, readStat: unexpectedRead }), exists, platform);
    }
  }
});
