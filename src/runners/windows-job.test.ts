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
    temp: 'E:\\temp',
    tmp: 'E:\\tmp',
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
  assert.equal(launch().child, child);
  const [plan] = plans;
  assert.ok(plan);
  assert.equal(plan.file, 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe');
  assert.equal(plan.cwd, 'C:\\Windows\\System32');
  assert.deepEqual(plan.args.slice(0, -1), [
    '-NoProfile', '-NonInteractive', '-InputFormat', 'None', '-OutputFormat', 'Text', '-Command',
  ]);
  assert.deepEqual(plan.env, {
    SystemRoot: 'C:\\Windows',
    ComSpec: 'C:\\Windows\\System32\\cmd.exe',
    PATH: 'C:\\Windows\\System32',
    PSModulePath: 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\Modules',
    TEMP: scratch,
    TMP: scratch,
    SVEGA_JOB_TEMP: 'E:\\temp',
    SVEGA_JOB_TMP: 'E:\\tmp',
    SVEGA_JOB_NODE: 'C:\\Program Files\\nodejs\\node.exe',
    SVEGA_JOB_RELAY: 'D:\\my app\\windows-relay.js',
  });
});

test('the Windows job supervisor keeps a valid host command shell and otherwise uses the system one', () => {
  const planFor = (overrides: Partial<WindowsJobHost<EventEmitter>>) => {
    const { plans, launch } = start(overrides);
    launch();
    const [plan] = plans;
    assert.ok(plan);
    return plan;
  };
  const standard = planFor({});
  for (const comSpec of ['E:\\Commands\\cmd.exe', 'E:\\My Commands\\cmd.exe', 'C:\\Windows\\System32\\cmd.exe']) {
    const plan = planFor({ comSpec });
    assert.equal(plan.env['ComSpec'], comSpec);
    assert.deepEqual(plan.args, standard.args);
  }
  const rejected = [
    undefined, '', 'cmd.exe', '.\\cmd.exe', '\\cmd.exe', 'E:cmd.exe', 'E:\\', 'E:\\Commands\\', 'E:/Commands/cmd.exe',
    '\\\\server\\share\\cmd.exe', 'E:\\Commands\\..\\cmd.exe', '"E:\\Commands\\cmd.exe"', '%SystemRoot%\\System32\\cmd.exe',
  ];
  for (const comSpec of rejected) {
    assert.equal(planFor({ comSpec }).env['ComSpec'], 'C:\\Windows\\System32\\cmd.exe');
  }
  assert.equal(planFor({ systemRoot: 'D:\\WinNT', comSpec: 'cmd.exe' }).env['ComSpec'], 'D:\\WinNT\\System32\\cmd.exe');
});

test('the Windows job script stays the same for every node, relay and scratch path', () => {
  const first = start();
  const second = start({ node: 'E:\\node.exe', relay: 'E:\\relay.js', makeScratch: () => 'E:\\two' });
  first.launch();
  second.launch();
  assert.deepEqual(first.plans[0]?.args, second.plans[0]?.args);
});

test('the Windows job script restores the host temporary directories before it starts the relay', () => {
  const { plans, launch } = start();
  launch();
  assert.match(
    plans[0]?.args.at(-1) ?? '',
    /::Own\(\)\s+\$env:TEMP = \$env:SVEGA_JOB_TEMP\s+\$env:TMP = \$env:SVEGA_JOB_TMP\s[\s\S]*::Start\(/,
  );
});

test('the Windows job script loads its commands from the system shell before it compiles, owns the job and starts the relay', () => {
  const { plans, launch } = start();
  launch();
  const script = plans[0]?.args.at(-1) ?? '';
  const positions = [
    "$PSModuleAutoLoadingPreference = 'None'",
    "Import-Module ($PSHOME + '\\Modules\\Microsoft.PowerShell.Utility\\Microsoft.PowerShell.Utility.psd1')",
    'Add-Type ',
    '[SvegaJob]::Own()',
    'New-Object ',
    '::Start(',
  ].map((step) => script.indexOf(step));
  assert.ok(positions.every((position) => position >= 0));
  assert.deepEqual(positions, [...positions].sort((left, right) => left - right));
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
  for (const order of [['error', 'exit'], ['exit', 'error']]) {
    const { child, events, launch } = start();
    launch();
    for (const event of order) child.emit(event);
    assert.deepEqual(events, ['make', 'spawn', `remove ${scratch}`]);
  }
  const failure = new Error('spawn refused');
  const thrown = start({ spawn: () => { throw failure; } });
  assert.throws(thrown.launch, failure);
  assert.deepEqual(thrown.events, ['make', `remove ${scratch}`]);
});

test('retiring the scratch directory at readiness leaves nothing for later events to remove', () => {
  const { child, events, launch } = start();
  const { retireScratch } = launch();
  retireScratch();
  assert.deepEqual(events, ['make', 'spawn', `remove ${scratch}`]);
  retireScratch();
  child.emit('error');
  child.emit('exit');
  assert.deepEqual(events, ['make', 'spawn', `remove ${scratch}`]);
});

test('a finished launch never removes a later launch that reuses its scratch path', () => {
  const live = new Set<string>();
  const workspace = {
    makeScratch: () => {
      live.add(scratch);
      return scratch;
    },
    removeScratch: (path: string) => { live.delete(path); },
  };
  const first = start(workspace);
  first.launch().retireScratch();
  const second = start(workspace);
  second.launch();
  first.child.emit('exit');
  assert.deepEqual([...live], [scratch]);
  second.child.emit('exit');
  assert.deepEqual([...live], []);
});
