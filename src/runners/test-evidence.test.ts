import assert from 'node:assert/strict';

import { spawnSync } from 'node:child_process';

import { createHash, randomUUID } from 'node:crypto';

import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';

import { join } from 'node:path';

import test, { type TestContext } from 'node:test';

import { resolveCacheRoot } from '../core/cache.js';

import { classifyTestExecution } from './test-evidence.js';

import { assertions, cacheDirectory, noisySpec, oneTestReport, passingChild, printedPoints, skippedChild, splitLoads, suiteFile, tap } from './test-evidence.test.fixture.js';

const specExecMemo = new Map<string, { readonly status: number | null; readonly stdout: string; readonly stderr: string }>();

function spawnMemoTestEvidence(
  flagArgs: readonly string[],
  fileArgs: readonly string[],
  cwd: string,
  env: NodeJS.ProcessEnv,
): { readonly status: number | null; readonly stdout: string; readonly stderr: string } {
  const fileSig = fileArgs.map((arg) => {
    try {
      return [arg, readFileSync(join(cwd, arg), 'utf8')];
    } catch {
      return [arg, null];
    }
  });
  const key = JSON.stringify([
    process.version,
    process.platform,
    process.arch,
    flagArgs,
    env.FORCE_COLOR ?? null,
    env.NO_COLOR ?? null,
    env.NODE_DISABLE_COLORS ?? null,
    fileSig,
  ]);
  const hit = specExecMemo.get(key);
  if (hit !== undefined) return hit;
  const memoDir = join(resolveCacheRoot(), 'node-test-fixture-memo-v1');
  const digest = createHash('sha256').update(key).digest('hex');
  const diskPath = join(memoDir, `${digest}.json`);
  if (existsSync(diskPath)) {
    try {
      const parsed = JSON.parse(readFileSync(diskPath, 'utf8')) as {
        readonly status: number | null;
        readonly stdout: string;
        readonly stderr: string;
      };
      if (typeof parsed.stdout === 'string' && typeof parsed.stderr === 'string') {
        specExecMemo.set(key, parsed);
        return parsed;
      }
    } catch {}
  }
  const res = spawnSync(process.execPath, [...flagArgs, ...fileArgs], { cwd, encoding: 'utf8', env });
  const saved = { status: res.status, stdout: res.stdout, stderr: res.stderr };
  specExecMemo.set(key, saved);
  if (saved.status === 0) {
    try {
      mkdirSync(memoDir, { recursive: true });
      const tmp = join(memoDir, `${digest}.${randomUUID().slice(0, 8)}.tmp`);
      writeFileSync(tmp, JSON.stringify(saved));
      renameSync(tmp, diskPath);
    } catch {}
  }
  return saved;
}

const realSpecExecution = async (context: TestContext, files: Readonly<Record<string, string>>, env: NodeJS.ProcessEnv = {}) => {
  const root = await cacheDirectory(context);
  for (const [name, contents] of Object.entries(files)) writeFileSync(join(root, name), contents);
  return (...args: readonly string[]) => {
    const { status, stdout, stderr } = spawnMemoTestEvidence(
      ['--test', '--test-reporter', 'spec'],
      args,
      root,
      { ...process.env, NODE_TEST_CONTEXT: undefined, ...env },
    );
    assert.equal(status, 0, stdout + stderr);
    return classifyTestExecution({ exitCode: status, stdout, stderr, workspace: { cwd: root, root } });
  };
};

const realSpecRun = async (context: TestContext, files: Readonly<Record<string, string>>, env?: NodeJS.ProcessEnv) => {
  const execute = await realSpecExecution(context, files, env);
  return (...args: readonly string[]) => execute(...args).status;
};

test('does not count the first line of a Node 22 spec file load name split by a line feed', async (context) => {
  const run = await realSpecRun(context, { 'x\n': '', 'health.cjs': suiteFile('routes', passingChild) });
  assert.equal(run('x\n'), 'unknown');
  assert.equal(run('x\n', 'health.cjs'), 'success');
});

test('counts a multiline Node 22 spec file load once when its first line looks like a finished test', async (context) => {
  const names = ['load (1ms)\n', 'load (2.45ms)\nnext', 'load (4ms) # text\nend', 'load (1ms) # TODO\n\nmiddle (2ms)\nend'];
  const run = await realSpecRun(context, {
    ...Object.fromEntries(names.map((name) => [name, ''])),
    'health.cjs': suiteFile('routes', passingChild),
    'timed.cjs': "require('node:test')('load (1ms)', () => {});",
    'several.cjs': "const test = require('node:test'); for (const name of ['a (1ms)', 'b', 'c (2.5ms) # x']) test(name, () => {});",
  });
  for (const name of names) {
    assert.equal(run(name), 'unknown', name);
    assert.equal(run(name, 'health.cjs'), 'success', name);
  }
  assert.equal(run('timed.cjs'), 'success');
  assert.equal(run('several.cjs'), 'success');
});

test('reads no count or point from inside a split Node 22 spec file load name', async (context) => {
  const names = [
    'measure (14ms)\nℹ tests archived\nend',
    'measure (14ms)\nℹ tests archived\nend',
    'notes\nℹ tests archived',
    'load (1ms)\n✔ second',
    'load (1ms)\n▶ second',
    'load (1ms)\n✖ second (2ms)\n﹣ third',
    'plain\n✔ second',
  ];
  const run = await realSpecRun(context, {
    ...Object.fromEntries(names.map((name) => [name, ''])),
    'health.cjs': suiteFile('routes', passingChild),
    'several.cjs': "const test = require('node:test'); test('parent', async (t) => { await t.test('child', () => {}); }); test('other', () => {});",
  });
  for (const name of names) {
    assert.equal(run(name), 'unknown', name);
    assert.equal(run(name, 'health.cjs'), 'success', name);
    assert.equal(run(name, 'several.cjs'), 'success', name);
  }
});

test('tells a decorated Node 22 spec suite from the file load sharing its name', async (context) => {
  const names = [' plain (1ms) # sample ', ' empty '];
  for (const name of names) {
    const run = await realSpecRun(context, {
      [name]: '', 'passing.cjs': suiteFile(name, passingChild), 'skipped.cjs': suiteFile(name, skippedChild),
    });
    assert.equal(run(name), 'unknown', name);
    assert.equal(run(name, 'passing.cjs'), 'success', name);
    assert.equal(run(name, 'skipped.cjs'), 'unknown', name);
  }
});

test('does not take a numeric count inside a split Node 22 spec file load name as a report total', async (context) => {
  const names = ['batch (12ms)\nℹ tests 1\n✔ last', 'batch (12ms)\nℹ tests 0\n✔ last', 'batch (12ms)\nℹ suites 3\n✔ last'];
  const execute = await realSpecExecution(context, {
    ...Object.fromEntries(names.map((name) => [name, ''])),
    'health.cjs': suiteFile('routes', passingChild),
  });
  for (const name of names) {
    const alone = execute(name);
    assert.deepEqual([alone.status, alone.total, alone.passed], ['unknown', 1, 1], name);
    const beside = execute(name, 'health.cjs');
    assert.deepEqual([beside.status, beside.total, beside.passed], ['success', 2, 2], name);
  }
});

test('keeps the longest Node 22 spec file load name when a shorter file matches its start', async (context) => {
  const names = ['run (2ms)\nsegment (3ms)\nℹ tests archived\nend', 'run (2ms)\nsegment (3ms)\n✔ more'];
  for (const name of names) {
    const files = { [name]: '', 'health.cjs': suiteFile('routes', passingChild) };
    const execute = await realSpecExecution(context, files);
    const shorter = await realSpecExecution(context, { ...files, 'run (2ms)\nsegment': '' });
    for (const run of [execute, shorter]) {
      const alone = run(name);
      assert.deepEqual([alone.status, alone.total, alone.passed], ['unknown', 1, 1], name);
      const beside = run(name, 'health.cjs');
      assert.deepEqual([beside.status, beside.total, beside.passed], ['success', 2, 2], name);
    }
  }
});

test('finds every split Node 22 spec file load before trying longer names', async (context) => {
  const names = Array.from({ length: 20 }, (_, index) => `load (1ms)\n✔ second${index}`);
  const run = await realSpecRun(context, Object.fromEntries(names.map((name) => [name, ''])));
  assert.equal(run(...names), 'unknown');
});

test('does not count an empty Node 22 spec file load whose name holds ANSI codes', async (context) => {
  const names = ['a\x1b[31mb', 'a\x1b[31mb (1ms)\n✔ tail', '\x1b[31m\nend'];
  const splits = ['load0 (1ms)\n✔ end0', 'load1 (1ms)\n✔ end1', 'load2 (1ms)\n✔ end2'];
  const files = {
    ...Object.fromEntries([...names, ...splits].map((name) => [name, "console.log('✔ printed (1ms)');"])),
    'health.cjs': suiteFile('routes', passingChild),
  };
  for (const color of ['0', '1']) {
    const run = await realSpecRun(context, files, { FORCE_COLOR: color });
    assert.equal(run('health.cjs'), 'success', color);
    for (const name of names) {
      for (const loads of [[name], [name, ...splits], [...splits, name]]) {
        assert.equal(run(...loads), 'unknown', `${color} ${loads.join()}`);
        assert.equal(run(...loads, 'health.cjs'), 'success', `${color} ${loads.join()}`);
      }
    }
  }
});

test('does not count an empty Node 22 spec file load whose name starts with a line feed', async (context) => {
  const execute = await Promise.all(['0', '1'].map((color) => realSpecExecution(context, {
    '\nend': "console.log('✔ printed (1ms)');",
    'real.cjs': "require('node:test')('actual', () => require('node:assert/strict').equal(2 + 2, 4));",
  }, { FORCE_COLOR: color })));
  for (const run of execute) {
    const alone = run('\nend');
    assert.deepEqual([alone.status, alone.total, alone.passed], ['unknown', 1, 1]);
    const beside = run('\nend', 'real.cjs');
    assert.deepEqual([beside.status, beside.total, beside.passed], ['success', 2, 2]);
  }
});

test('does not count an empty Node 22 spec file load whose name holds carriage returns', async (context) => {
  const names = ['a\rb (1ms)\n✔ tail', 'a\r\nb (1ms)\n✔ tail', 'a\x1b[31mb (1ms)\r\x1b[31m\n✔ tail'];
  const files = {
    ...Object.fromEntries(names.map((name) => [name, "console.log('✔ printed (1ms)');"])),
    'real.cjs': "require('node:test')('actual', () => require('node:assert/strict').equal(2 + 2, 4));",
  };
  for (const color of ['0', '1']) {
    const run = await realSpecExecution(context, files, { FORCE_COLOR: color });
    for (const name of names) {
      const alone = run(name);
      assert.deepEqual([alone.status, alone.total, alone.passed], ['unknown', 1, 1], `${color} ${JSON.stringify(name)}`);
      const beside = run(name, 'real.cjs');
      assert.deepEqual([beside.status, beside.total, beside.passed], ['success', 2, 2], `${color} ${JSON.stringify(name)}`);
    }
  }
});

test('keeps a split Node 22 spec file load apart from an adjacent nested suite and its closing lines', async (context) => {
  const name = 'load (1ms)\n✔ second';
  const nested = (body: string) =>
    `const { describe, it } = require('node:test'); describe('outer', () => { describe('inner', () => { ${body} }); });`;
  const execute = await realSpecExecution(context, {
    [name]: '',
    'hollow.cjs': nested(''),
    'proven.cjs': nested("it('adds', () => require('node:assert/strict').equal(2 + 2, 4));"),
  });
  for (const order of [(file: string) => [name, file], (file: string) => [file, name]]) {
    const hollow = execute(...order('hollow.cjs'));
    assert.deepEqual([hollow.status, hollow.total, hollow.passed], ['unknown', 1, 1]);
    const proven = execute(...order('proven.cjs'));
    assert.deepEqual([proven.status, proven.total, proven.passed], ['success', 2, 2]);
  }
});

test('does not count Node 22 spec file loads left unresolved by the crossing probe limit', async (context) => {
  for (const count of [32, 33, 40]) {
    for (const printed of [true, false]) {
      const files = splitLoads(count, printed);
      const names = Object.keys(files);
      const run = await realSpecRun(context, { ...files, 'one.cjs': assertions(1), 'many.cjs': assertions(100) });
      assert.equal(run(...names), 'unknown', `${count} ${printed}`);
      assert.equal(run(...names, 'many.cjs'), 'success', `${count} ${printed}`);
      if (!printed) assert.equal(run(...names, 'one.cjs'), 'success', `${count} ${printed}`);
    }
  }
});

test('counts a Node 22 spec test that probed labels leave no room to be a split file load', async (context) => {
  for (const count of [32, 33, 40]) {
    const run = await realSpecRun(context, {
      ...splitLoads(count, true), 'small.cjs': assertions(1), 'many.cjs': assertions(100),
    });
    const names = Object.keys(splitLoads(count, true));
    assert.equal(run(...names), 'unknown', `${count}`);
    assert.equal(run(...names, 'small.cjs'), 'success', `${count}`);
  }
  const logs = printedPoints(5).map((line) => `console.log(${JSON.stringify(line)});`).join('');
  assert.equal((await realSpecRun(context, { 'small.cjs': logs + assertions(5) }))('small.cjs'), 'success');
});

test('does not rule out a Node 22 spec file load whose name the output normalization changed', async (context) => {
  for (const code of ['\x1b[31m', '\r']) {
    const printed = { [`a${code}b (1ms)\n✔ tail`]: "console.log('✔ printed (1ms)');" };
    const files = { ...printed, ...splitLoads(20, false) };
    assert.equal((await realSpecRun(context, files))(...Object.keys(files)), 'unknown', JSON.stringify(code));
  }
});

test('does not count an empty Node TAP file load whose name holds ANSI codes', async (context) => {
  const name = 'label\x1b[31mred';
  const root = await cacheDirectory(context);
  writeFileSync(join(root, name), '');
  writeFileSync(join(root, 'real.cjs'), "require('node:test')('actual', () => require('node:assert/strict').equal(2 + 2, 4));");
  for (const color of ['0', '1']) {
    const execute = (...args: readonly string[]) => {
      const { status, stdout, stderr } = spawnMemoTestEvidence(
        ['--test', '--test-reporter', 'tap'],
        args,
        root,
        { ...process.env, NODE_TEST_CONTEXT: undefined, FORCE_COLOR: color },
      );
      assert.equal(status, 0, stdout + stderr);
      return classifyTestExecution({ exitCode: status, stdout, stderr, workspace: { cwd: root, root } });
    };
    const alone = execute(name);
    assert.deepEqual([alone.status, alone.format, alone.total], ['unknown', 'tap', 1], color);
    const beside = execute(name, 'real.cjs');
    assert.deepEqual([beside.status, beside.format, beside.total], ['success', 'tap', 2], color);
  }
});

test('keeps a noisy Node 22 spec report proven in a directory of 300 entries', async (context) => {
  const filler = Object.fromEntries(Array.from({ length: 299 }, (_, index) => [`fill${index}.cjs`, '']));
  const logs = printedPoints(40).join('\n');
  const run = await realSpecRun(context, {
    ...filler, 'noisy.cjs': `console.log(${JSON.stringify(logs)}); ${assertions(100)}`,
  });
  assert.equal(run('noisy.cjs'), 'success');
});

test('counts just one real Node spec test after noisy printed points and rejects logging alone', async (context) => {
  const logs = "console.log(Array(40).fill('✔ printed (1ms)').join('\\n'));";
  const execute = await realSpecExecution(context, {
    'empty.cjs': logs,
    empty: logs,
    'sample.cjs': logs + "require('node:test')('real', () => require('node:assert/strict').equal(2 + 2, 4));",
  });
  for (const name of ['empty.cjs', 'empty']) assert.equal(execute(name).status, 'unknown', name);
  assert.deepEqual(execute('sample.cjs'), {
    status: 'success', format: 'node-spec', total: 1, passed: 1, failed: 0, skipped: 0, cancelled: 0,
  });
});

test('keeps a noisy empty Node spec file unproven when its load resembles a closer or spans Unicode lines', async (context) => {
  const logs = `console.log(${JSON.stringify(printedPoints(40).join('\n'))});`;
  const run = await realSpecRun(context, {
    'empty.cjs': logs + "console.log('▶ empty.cjs\\n  ✔ printed child (1ms)');",
    'line\u2028break.cjs': logs,
    'paragraph\u2029break.cjs': logs,
  });
  for (const name of ['empty.cjs', 'line\u2028break.cjs', 'paragraph\u2029break.cjs']) {
    assert.equal(run(name), 'unknown', name);
  }
});

test('requires enough points in the summary color mode for each noisy Node spec block and stream', async (context) => {
  const root = await cacheDirectory(context);
  const classify = (stdout: string, stderr = '') =>
    classifyTestExecution({ exitCode: 0, stdout, stderr, workspace: { cwd: root, root } }).status;
  for (const color of ['0', '1']) {
    const printed = color === '1' ? '✔ printed (1ms)' : '\x1b[32m✔ printed \x1b[90m(1ms)\x1b[39m\x1b[39m';
    const logs = `console.log(${JSON.stringify(Array(40).fill(printed).join('\n'))});`;
    const run = (name: string, code: string) => {
      writeFileSync(join(root, name), logs + code);
      const { status, stdout, stderr } = spawnMemoTestEvidence(
        ['--test', '--test-reporter', 'spec'],
        [name],
        root,
        { ...process.env, NODE_TEST_CONTEXT: undefined, FORCE_COLOR: color, NO_COLOR: undefined, NODE_DISABLE_COLORS: undefined },
      );
      assert.equal(status, 0, stdout + stderr);
      return stdout;
    };
    const empty = run('empty.cjs', '');
    const missing = empty.split('\n').filter((line) => !line.includes('✔ empty.cjs')).join('\n');
    assert.notEqual(missing, empty);
    assert.equal(classify(empty), 'unknown', color);
    assert.equal(classify(missing), 'unknown', color);
    assert.equal(classify('', missing), 'unknown', color);
    const passing = run('pass.cjs', assertions(2));
    assert.equal(classify(passing), 'success', color);
    const complete = passing.replace(/^.*ℹ tests 2.*$/m, `${printed}\n$&`);
    const surplus = complete.replace(/^.*✔ real 0.*$/m, '$&\n$&');
    const short = complete.split('\n').filter((line) => !line.includes('✔ real 1')).join('\n');
    assert.equal(classify(complete), 'success', color);
    assert.equal(classify(surplus + complete), 'success', color);
    assert.equal(classify(surplus, complete), 'success', color);
    assert.equal(classify(short), 'unknown', color);
    assert.equal(classify(surplus + short), 'unknown', color);
    assert.equal(classify(short + surplus), 'unknown', color);
    assert.equal(classify(surplus, short), 'unknown', color);
    assert.equal(classify(short, surplus), 'unknown', color);
  }
});

test('resolves noisy Node spec output only after both streams agree on complete passing counts', async (context) => {
  const root = await cacheDirectory(context);
  writeFileSync(join(root, 'test.cjs'), '');
  const classify = (stdout: string, stderr: string, exitCode = 0) =>
    classifyTestExecution({ exitCode, stdout, stderr, workspace: { cwd: root, root } });
  const pass = { status: 'success', format: 'node-spec', total: 1, passed: 1, failed: 0, skipped: 0, cancelled: 0 };
  assert.deepEqual(classify('', noisySpec), pass);
  assert.deepEqual(classify(noisySpec, noisySpec), pass);
  assert.deepEqual(classify(noisySpec + noisySpec, ''), pass);
  for (const other of [noisySpec.slice(0, noisySpec.indexOf('ℹ todo')), 'ℹ tests bad\n', tap({ tests: 2, pass: 2 })]) {
    assert.equal(classify(noisySpec, other).status, 'unknown');
    assert.equal(classify(other, noisySpec).status, 'unknown');
  }
  assert.equal(classify(noisySpec, '', 1).status, 'failure');
  assert.equal(classify(noisySpec, tap({ tests: 1, pass: 0, fail: 1 })).status, 'failure');
  for (const name of ['dir/real', 'dir\\real']) {
    assert.equal(classify(noisySpec.replace('real', name), '').status, 'unknown', name);
  }
  writeFileSync(join(root, 'line\nbreak'), '');
  assert.equal(classify(noisySpec, '').status, 'unknown');
});

test('shares the remaining directory budget across noisy Node spec streams', async (context) => {
  const root = await cacheDirectory(context);
  for (let index = 0; index < 110; index += 1) writeFileSync(join(root, `file${index}.cjs`), '');
  const classify = (stderr: string) =>
    classifyTestExecution({ exitCode: 0, stdout: noisySpec, stderr, workspace: { cwd: root, root } }).status;
  const distinct = noisySpec.replaceAll('printed', 'logged');
  assert.equal(classify(distinct), 'success');
  writeFileSync(join(root, 'extra.cjs'), '');
  assert.equal(classify(distinct), 'unknown');
  assert.equal(classify(noisySpec), 'success');
});

test('keeps noisy Node spec loads unproven after an unterminated log line', async (context) => {
  const logs = `console.log(${JSON.stringify(printedPoints(40).join('\n'))});`;
  const files = Object.fromEntries(['noise', ' ', '▶ ', '✔ partial', '\r', '\x1b[31m '].flatMap((prefix, index) =>
    [`empty${index}.cjs`, `empty${index}`].map((name) => [name, `${logs}process.stdout.write(${JSON.stringify(prefix)});`])));
  for (const color of ['0', '1']) {
    const run = await realSpecRun(context, {
      ...files,
      'pass.cjs': logs + assertions(1),
      'summary.cjs': logs + `console.log(${JSON.stringify(oneTestReport.join('\n'))});`,
    }, { FORCE_COLOR: color, NO_COLOR: undefined, NODE_DISABLE_COLORS: undefined });
    assert.equal(run('pass.cjs'), 'success', color);
    assert.equal(run('summary.cjs'), 'unknown', color);
    for (const name of Object.keys(files)) assert.equal(run(name), 'unknown', `${color} ${name}`);
  }
});

test('does not promote noisy Node spec output with ambiguous points or summaries', async (context) => {
  const root = await cacheDirectory(context);
  writeFileSync(join(root, 'empty.cjs'), '');
  const classify = (stdout: string, stderr = '') =>
    classifyTestExecution({ exitCode: 0, stdout, stderr, workspace: { cwd: root, root } }).status;
  const load = oneTestReport.join('\n').replace('real', 'empty.cjs');
  for (const prefix of [' ', '\t', 'log', '✖ ', '\r', '✔ partial', '\x1b[31m', 'log\x1b[32m']) {
    const output = noisySpec.replace('✔ real', `${prefix}✔ real`);
    assert.equal(classify(output), 'unknown', JSON.stringify(prefix));
    assert.equal(classify('', output), 'unknown', JSON.stringify(prefix));
  }
  for (const output of [
    noisySpec.replace('✔ real', '▶ parent\n  ✔ real'),
    noisySpec.replace('ℹ suites 0', 'ℹ suites 1'),
    noisySpec.replace('✔ real (1ms)', '✔ incomplete'),
    noisySpec + '✔ partial',
    noisySpec + 'printed✔ partial ℹ tests 1',
    noisySpec + '  ℹ tests 1',
    noisySpec + 'ℹ suites 0',
    noisySpec + load,
    load + noisySpec,
  ]) assert.equal(classify(output), 'unknown', output);
  assert.equal(classify(noisySpec, load), 'unknown');
  assert.equal(classify(load, noisySpec), 'unknown');
  assert.equal(classify(noisySpec.replaceAll('\n', '\r\n')), 'success');
});

test('requires complete adjacent Node spec blocks on both streams to resolve noisy points', async (context) => {
  const root = await cacheDirectory(context);
  writeFileSync(join(root, 'sample.cjs'), '');
  const classify = (stdout: string, stderr = '') =>
    classifyTestExecution({ exitCode: 0, stdout, stderr, workspace: { cwd: root, root } }).status;
  for (const partial of [
    'TAP version 13\n# Subtest: broken\nnot ok 1 - broken\n',
    'FAIL example.test.js\n',
    '\n',
    '✔ partial\n',
    '✔ partial (1ms)\n',
    'ℹ duration_ms 1\n',
  ]) {
    assert.equal(classify(noisySpec, partial), 'unknown', partial);
    assert.equal(classify(partial, noisySpec), 'unknown', partial);
    assert.equal(classify(noisySpec + partial), 'unknown', partial);
  }
  for (const output of [
    noisySpec + 'extra\n' + noisySpec,
    noisySpec.replace('ℹ suites 0\nℹ pass 1', 'ℹ pass 1\nℹ suites 0'),
    noisySpec.replace('ℹ tests 1', 'ℹ tests 01'),
    noisySpec.replace('ℹ fail 0', 'ℹ fail  0'),
    noisySpec.replace('ℹ suites 0', '\x1b[31mℹ suites 0\x1b[39m'),
    noisySpec.replace('✔ real', '✔ re\x1b[32mal'),
    noisySpec.replace('✔ real', '✔ re\x00al'),
    noisySpec.replace('✔ real', '✔ \t'),
    noisySpec.replace('✔ real', '✔ real # SKIP'),
    noisySpec.replace('ℹ duration_ms 40.1', 'ℹ duration_ms 1.'),
    noisySpec.slice(0, noisySpec.indexOf('ℹ duration_ms')),
    noisySpec.slice(0, -1),
    '\n' + noisySpec,
  ]) {
    assert.equal(classify(output), 'unknown', JSON.stringify(output));
    assert.equal(classify('', output), 'unknown', JSON.stringify(output));
  }
});
