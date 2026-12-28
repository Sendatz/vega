import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import test from 'node:test';
import { launchWindowsJob, type WindowsJobHost, type WindowsJobPlan } from './windows-job.js';

const scratch = 'D:\\cache\\scratch\\one';

function start(overrides: Partial<WindowsJobHost<EventEmitter>> = {}) {
  const child = new EventEmitter();
  const plans: WindowsJobPlan[] = [];
  const events: string[] = [];
  const launch = () => launchWindowsJob({
    platform: 'win32',
    systemRoot: 'C:\\Windows',
    node: 'C:\\Program Files\\nodejs\\node.exe',
    relay: 'D:\\my app\\windows-relay.js',
    makeScratch: () => {
      events.push('make');
      return scratch;
    },
    removeScratch: (path) => { events.push(`remove ${path}`); },
    spawn: (plan) => {
      events.push('spawn');
      plans.push(plan);
      return child;
    },
    ...overrides,
  });
  return { child, plans, events, launch };
}

test('the Windows job supervisor receives only fixed options and its own environment', () => {
  const { child, plans, launch } = start();
  assert.equal(launch(), child);
  const [plan] = plans;
  assert.ok(plan);
  assert.equal(plan.file, 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe');
  assert.equal(plan.cwd, 'C:\\Windows\\System32');
  assert.deepEqual(plan.args.slice(0, -1), [
    '-NoProfile', '-NonInteractive', '-InputFormat', 'Text', '-OutputFormat', 'Text', '-Command',
  ]);
  assert.deepEqual(plan.env, {
    SystemRoot: 'C:\\Windows',
    PATH: 'C:\\Windows\\System32',
    PSModulePath: 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\Modules',
    TEMP: scratch,
    TMP: scratch,
    SVEGA_JOB_NODE: 'C:\\Program Files\\nodejs\\node.exe',
    SVEGA_JOB_RELAY: 'D:\\my app\\windows-relay.js',
  });
});

test('the Windows job script stays the same for every node, relay and scratch path', () => {
  const first = start();
  const second = start({ node: 'E:\\node.exe', relay: 'E:\\relay.js', makeScratch: () => 'E:\\two' });
  first.launch();
  second.launch();
  assert.deepEqual(first.plans[0]?.args, second.plans[0]?.args);
});

test('an unsupported platform or system directory starts nothing', () => {
  const refused: readonly Partial<WindowsJobHost<EventEmitter>>[] = [
    { platform: 'linux' },
    ...[undefined, '', 'Windows', 'C:', '\\\\server\\share', 'C:\\Windows\\..\\other', 'C:\\Win"dows']
      .map((systemRoot) => ({ systemRoot })),
  ];
  for (const overrides of refused) {
    const { events, launch } = start(overrides);
    assert.throws(launch, /Windows job protection requires/);
    assert.deepEqual(events, []);
  }
});

test('the scratch directory outlives the launch and is removed when the supervisor ends or cannot start', () => {
  for (const event of ['exit', 'error']) {
    const { child, events, launch } = start();
    launch();
    assert.deepEqual(events, ['make', 'spawn']);
    child.emit(event);
    assert.deepEqual(events, ['make', 'spawn', `remove ${scratch}`]);
  }
  const failure = new Error('spawn refused');
  const thrown = start({ spawn: () => { throw failure; } });
  assert.throws(thrown.launch, failure);
  assert.deepEqual(thrown.events, ['make', `remove ${scratch}`]);
});
