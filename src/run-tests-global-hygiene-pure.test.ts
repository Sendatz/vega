import assert from 'node:assert/strict';
import test from 'node:test';
import { createGlobalStateGuard, type GlobalStateHost } from './runners/test-global-state.js';

function harness(platform = 'linux', env: NodeJS.ProcessEnv = { PATH: '/bin', HOME: '/home/a' }) {
  const host: GlobalStateHost = { platform, env };
  return { host, env, guard: createGlobalStateGuard(host) };
}

test('a unit that restores platform and env before the next unit starts is clean', () => {
  const { host, env, guard } = harness();
  guard.enter('a');
  Object.defineProperty(host, 'platform', { value: 'win32' });
  env.EXTRA = '1';
  guard.enter('a');
  assert.deepEqual([host.platform, env.EXTRA], ['win32', '1'], 'tests of one unit keep their shared setup');
  Object.defineProperty(host, 'platform', { value: 'linux' });
  delete env.EXTRA;
  guard.enter('b');
  assert.deepEqual(guard.leaks, []);
});

test('a leaked platform is charged to its writer and restored for the next unit', () => {
  const { host, guard } = harness();
  guard.enter('a');
  guard.notePlatformWrite('a', 'a.test.js:3');
  Object.defineProperty(host, 'platform', { value: 'win32' });
  guard.enter('b');
  assert.equal(host.platform, 'linux');
  assert.deepEqual(guard.leaks, [{ unit: 'a', detail: 'process.platform left as "win32" at a.test.js:3' }]);
});

test('added, changed, deleted and replaced env state is restored without printing values', () => {
  const { host, env, guard } = harness();
  guard.enter('a');
  env.LEAKED_VAR = 'secret';
  env.PATH = '/secret';
  delete env.HOME;
  host.env = { ...env };
  guard.enter('b');
  assert.equal(host.env, env);
  assert.deepEqual(env, { PATH: '/bin', HOME: '/home/a' });
  guard.settle();
  assert.deepEqual(guard.leaks.map(({ unit, detail }) => `${unit} ${detail}`), [
    'a process.env replaced', 'a process.env.LEAKED_VAR added', 'a process.env.PATH changed', 'a process.env.HOME deleted',
  ]);
});

test('Windows env names that only change case are not leaks', () => {
  const { env, guard } = harness('win32', { Path: 'C:\\bin' });
  guard.enter('a');
  delete env.Path;
  env.PATH = 'C:\\bin';
  guard.settle();
  assert.deepEqual(guard.leaks, []);
});
