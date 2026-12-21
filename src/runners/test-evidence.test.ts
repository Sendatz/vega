import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { classifyTestExecution } from './test-evidence.js';
import {
  assertions, cacheDirectory, execMemoNodeTest, oneTestReport, passingChild, printedPoints, skippedChild, splitLoads, suiteFile,
} from './test-evidence.test.fixture.js';

const realSpecExecution = async (context: TestContext, files: Readonly<Record<string, string>>, env: NodeJS.ProcessEnv = {}) => {
  const root = await cacheDirectory(context);
  for (const [name, contents] of Object.entries(files)) writeFileSync(join(root, name), contents);
  return async (...args: readonly string[]) => {
    const { status, stdout, stderr } = await execMemoNodeTest(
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
  return async (...args: readonly string[]) => (await execute(...args)).status;
};

test('does not count the first line of a Node 22 spec file load name split by a line feed', async (context) => {
  const run = await realSpecRun(context, { 'x\n': '', 'health.cjs': suiteFile('routes', passingChild) });
  assert.deepEqual(await Promise.all([run('x\n'), run('x\n', 'health.cjs')]), ['unknown', 'success']);
});

test('counts a multiline Node 22 spec file load once when its first line looks like a finished test', async (context) => {
  const names = ['load (1ms)\n', 'load (2.45ms)\nnext', 'load (4ms) # text\nend', 'load (1ms) # TODO\n\nmiddle (2ms)\nend'];
  const run = await realSpecRun(context, {
    ...Object.fromEntries(names.map((name) => [name, ''])),
    'health.cjs': suiteFile('routes', passingChild),
    'timed.cjs': "require('node:test')('load (1ms)', () => {});",
    'several.cjs': "const test = require('node:test'); for (const name of ['a (1ms)', 'b', 'c (2.5ms) # x']) test(name, () => {});",
  });
  await Promise.all(names.map(async (name) => {
    assert.equal(await run(name), 'unknown', name);
    assert.equal(await run(name, 'health.cjs'), 'success', name);
  }));
  assert.deepEqual(await Promise.all([run('timed.cjs'), run('several.cjs')]), ['success', 'success']);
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
  await Promise.all(names.map(async (name) => {
    const [alone, h, s] = await Promise.all([run(name), run(name, 'health.cjs'), run(name, 'several.cjs')]);
    assert.equal(alone, 'unknown', name);
    assert.equal(h, 'success', name);
    assert.equal(s, 'success', name);
  }));
});

test('tells a decorated Node 22 spec suite from the file load sharing its name', async (context) => {
  const names = [' plain (1ms) # sample ', ' empty '];
  await Promise.all(names.map(async (name) => {
    const run = await realSpecRun(context, {
      [name]: '', 'passing.cjs': suiteFile(name, passingChild), 'skipped.cjs': suiteFile(name, skippedChild),
    });
    const [a, p, s] = await Promise.all([run(name), run(name, 'passing.cjs'), run(name, 'skipped.cjs')]);
    assert.equal(a, 'unknown', name);
    assert.equal(p, 'success', name);
    assert.equal(s, 'unknown', name);
  }));
});

test('does not take a numeric count inside a split Node 22 spec file load name as a report total', async (context) => {
  const names = ['batch (12ms)\nℹ tests 1\n✔ last', 'batch (12ms)\nℹ tests 0\n✔ last', 'batch (12ms)\nℹ suites 3\n✔ last'];
  const execute = await realSpecExecution(context, {
    ...Object.fromEntries(names.map((name) => [name, ''])),
    'health.cjs': suiteFile('routes', passingChild),
  });
  await Promise.all(names.map(async (name) => {
    const [alone, beside] = await Promise.all([execute(name), execute(name, 'health.cjs')]);
    assert.deepEqual([alone.status, alone.total, alone.passed], ['unknown', 1, 1], name);
    assert.deepEqual([beside.status, beside.total, beside.passed], ['success', 2, 2], name);
  }));
});

test('keeps the longest Node 22 spec file load name when a shorter file matches its start', async (context) => {
  const names = ['run (2ms)\nsegment (3ms)\nℹ tests archived\nend', 'run (2ms)\nsegment (3ms)\n✔ more'];
  await Promise.all(names.map(async (name) => {
    const files = { [name]: '', 'health.cjs': suiteFile('routes', passingChild) };
    const [execute, shorter] = await Promise.all([
      realSpecExecution(context, files),
      realSpecExecution(context, { ...files, 'run (2ms)\nsegment': '' }),
    ]);
    await Promise.all([execute, shorter].map(async (run) => {
      const [alone, beside] = await Promise.all([run(name), run(name, 'health.cjs')]);
      assert.deepEqual([alone.status, alone.total, alone.passed], ['unknown', 1, 1], name);
      assert.deepEqual([beside.status, beside.total, beside.passed], ['success', 2, 2], name);
    }));
  }));
});

test('finds every split Node 22 spec file load before trying longer names', async (context) => {
  const names = Array.from({ length: 20 }, (_, index) => `load (1ms)\n✔ second${index}`);
  const run = await realSpecRun(context, Object.fromEntries(names.map((name) => [name, ''])));
  assert.equal(await run(...names), 'unknown');
});

test('does not count an empty Node 22 spec file load whose name holds ANSI codes', async (context) => {
  const names = ['a\x1b[31mb', 'a\x1b[31mb (1ms)\n✔ tail', '\x1b[31m\nend'];
  const splits = ['load0 (1ms)\n✔ end0', 'load1 (1ms)\n✔ end1', 'load2 (1ms)\n✔ end2'];
  const files = {
    ...Object.fromEntries([...names, ...splits].map((name) => [name, "console.log('✔ printed (1ms)');"])),
    'health.cjs': suiteFile('routes', passingChild),
  };
  await Promise.all(['0', '1'].map(async (color) => {
    const run = await realSpecRun(context, files, { FORCE_COLOR: color });
    assert.equal(await run('health.cjs'), 'success', color);
    await Promise.all(names.flatMap((name) =>
      [[name], [name, ...splits], [...splits, name]].map(async (loads) => {
        const [alone, beside] = await Promise.all([run(...loads), run(...loads, 'health.cjs')]);
        assert.equal(alone, 'unknown', `${color} ${loads.join()}`);
        assert.equal(beside, 'success', `${color} ${loads.join()}`);
      })));
  }));
});

test('does not count an empty Node 22 spec file load whose name starts with a line feed', async (context) => {
  const execute = await Promise.all(['0', '1'].map((color) => realSpecExecution(context, {
    '\nend': "console.log('✔ printed (1ms)');",
    'real.cjs': "require('node:test')('actual', () => require('node:assert/strict').equal(2 + 2, 4));",
  }, { FORCE_COLOR: color })));
  await Promise.all(execute.map(async (run) => {
    const [alone, beside] = await Promise.all([run('\nend'), run('\nend', 'real.cjs')]);
    assert.deepEqual([alone.status, alone.total, alone.passed], ['unknown', 1, 1]);
    assert.deepEqual([beside.status, beside.total, beside.passed], ['success', 2, 2]);
  }));
});

test('does not count an empty Node 22 spec file load whose name holds carriage returns', async (context) => {
  const names = ['a\rb (1ms)\n✔ tail', 'a\r\nb (1ms)\n✔ tail', 'a\x1b[31mb (1ms)\r\x1b[31m\n✔ tail'];
  const files = {
    ...Object.fromEntries(names.map((name) => [name, "console.log('✔ printed (1ms)');"])),
    'real.cjs': "require('node:test')('actual', () => require('node:assert/strict').equal(2 + 2, 4));",
  };
  await Promise.all(['0', '1'].map(async (color) => {
    const run = await realSpecExecution(context, files, { FORCE_COLOR: color });
    await Promise.all(names.map(async (name) => {
      const [alone, beside] = await Promise.all([run(name), run(name, 'real.cjs')]);
      assert.deepEqual([alone.status, alone.total, alone.passed], ['unknown', 1, 1], `${color} ${JSON.stringify(name)}`);
      assert.deepEqual([beside.status, beside.total, beside.passed], ['success', 2, 2], `${color} ${JSON.stringify(name)}`);
    }));
  }));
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
  await Promise.all([(file: string) => [name, file], (file: string) => [file, name]].map(async (order) => {
    const [hollow, proven] = await Promise.all([execute(...order('hollow.cjs')), execute(...order('proven.cjs'))]);
    assert.deepEqual([hollow.status, hollow.total, hollow.passed], ['unknown', 1, 1]);
    assert.deepEqual([proven.status, proven.total, proven.passed], ['success', 2, 2]);
  }));
});

test('does not count Node 22 spec file loads left unresolved by the crossing probe limit', async (context) => {
  await Promise.all([32, 33, 40].flatMap((count) => [true, false].map(async (printed) => {
    const files = splitLoads(count, printed);
    const names = Object.keys(files);
    const run = await realSpecRun(context, { ...files, 'one.cjs': assertions(1), 'many.cjs': assertions(100) });
    assert.equal(await run(...names), 'unknown', `${count} ${printed}`);
    assert.equal(await run(...names, 'many.cjs'), 'success', `${count} ${printed}`);
    if (!printed) assert.equal(await run(...names, 'one.cjs'), 'success', `${count} ${printed}`);
  })));
});

test('counts a Node 22 spec test that probed labels leave no room to be a split file load', async (context) => {
  await Promise.all([32, 33, 40].map(async (count) => {
    const run = await realSpecRun(context, {
      ...splitLoads(count, true), 'small.cjs': assertions(1), 'many.cjs': assertions(100),
    });
    const names = Object.keys(splitLoads(count, true));
    assert.deepEqual(await Promise.all([run(...names), run(...names, 'small.cjs')]), ['unknown', 'success'], `${count}`);
  }));
  const logs = printedPoints(5).map((line) => `console.log(${JSON.stringify(line)});`).join('');
  assert.equal(await (await realSpecRun(context, { 'small.cjs': logs + assertions(5) }))('small.cjs'), 'success');
});

test('does not rule out a Node 22 spec file load whose name the output normalization changed', async (context) => {
  await Promise.all(['\x1b[31m', '\r'].map(async (code) => {
    const printed = { [`a${code}b (1ms)\n✔ tail`]: "console.log('✔ printed (1ms)');" };
    const files = { ...printed, ...splitLoads(20, false) };
    assert.equal(await (await realSpecRun(context, files))(...Object.keys(files)), 'unknown', JSON.stringify(code));
  }));
});

test('does not count an empty Node TAP file load whose name holds ANSI codes', async (context) => {
  const name = 'label\x1b[31mred';
  const root = await cacheDirectory(context);
  writeFileSync(join(root, name), '');
  writeFileSync(join(root, 'real.cjs'), "require('node:test')('actual', () => require('node:assert/strict').equal(2 + 2, 4));");
  await Promise.all(['0', '1'].map(async (color) => {
    const execute = async (...args: readonly string[]) => {
      const { status, stdout, stderr } = await execMemoNodeTest(
        ['--test', '--test-reporter', 'tap'],
        args,
        root,
        { ...process.env, NODE_TEST_CONTEXT: undefined, FORCE_COLOR: color },
      );
      assert.equal(status, 0, stdout + stderr);
      return classifyTestExecution({ exitCode: status, stdout, stderr, workspace: { cwd: root, root } });
    };
    const [alone, beside] = await Promise.all([execute(name), execute(name, 'real.cjs')]);
    assert.deepEqual([alone.status, alone.format, alone.total], ['unknown', 'tap', 1], color);
    assert.deepEqual([beside.status, beside.format, beside.total], ['success', 'tap', 2], color);
  }));
});

test('keeps a noisy Node 22 spec report proven in a directory of 300 entries', async (context) => {
  const filler = Object.fromEntries(Array.from({ length: 299 }, (_, index) => [`fill${index}.cjs`, '']));
  const logs = printedPoints(40).join('\n');
  const run = await realSpecRun(context, {
    ...filler, 'noisy.cjs': `console.log(${JSON.stringify(logs)}); ${assertions(100)}`,
  });
  assert.equal(await run('noisy.cjs'), 'success');
});

test('counts just one real Node spec test after noisy printed points and rejects logging alone', async (context) => {
  const logs = "console.log(Array(40).fill('✔ printed (1ms)').join('\\n'));";
  const execute = await realSpecExecution(context, {
    'empty.cjs': logs,
    empty: logs,
    'sample.cjs': logs + "require('node:test')('real', () => require('node:assert/strict').equal(2 + 2, 4));",
  });
  const [e1, e2, sample] = await Promise.all([execute('empty.cjs'), execute('empty'), execute('sample.cjs')]);
  assert.equal(e1.status, 'unknown');
  assert.equal(e2.status, 'unknown');
  assert.deepEqual(sample, {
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
  await Promise.all(['empty.cjs', 'line\u2028break.cjs', 'paragraph\u2029break.cjs'].map(async (name) => {
    assert.equal(await run(name), 'unknown', name);
  }));
});

test('requires enough points in the summary color mode for each noisy Node spec block and stream', async (context) => {
  await Promise.all(['0', '1'].map(async (color) => {
    const root = await cacheDirectory(context);
    const classify = (stdout: string, stderr = '') =>
      classifyTestExecution({ exitCode: 0, stdout, stderr, workspace: { cwd: root, root } }).status;
    const printed = color === '1' ? '✔ printed (1ms)' : '\x1b[32m✔ printed \x1b[90m(1ms)\x1b[39m\x1b[39m';
    const logs = `console.log(${JSON.stringify(Array(40).fill(printed).join('\n'))});`;
    const run = async (name: string, code: string) => {
      writeFileSync(join(root, name), logs + code);
      const { status, stdout, stderr } = await execMemoNodeTest(
        ['--test', '--test-reporter', 'spec'],
        [name],
        root,
        { ...process.env, NODE_TEST_CONTEXT: undefined, FORCE_COLOR: color, NO_COLOR: undefined, NODE_DISABLE_COLORS: undefined },
      );
      assert.equal(status, 0, stdout + stderr);
      return stdout;
    };
    const [empty, passing] = await Promise.all([run('empty.cjs', ''), run('pass.cjs', assertions(2))]);
    const missing = empty.split('\n').filter((line) => !line.includes('✔ empty.cjs')).join('\n');
    assert.notEqual(missing, empty);
    assert.equal(classify(empty), 'unknown', color);
    assert.equal(classify(missing), 'unknown', color);
    assert.equal(classify('', missing), 'unknown', color);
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
  }));
});

test('keeps noisy Node spec loads unproven after an unterminated log line', async (context) => {
  const logs = `console.log(${JSON.stringify(printedPoints(40).join('\n'))});`;
  const files = Object.fromEntries(['noise', ' ', '▶ ', '✔ partial', '\r', '\x1b[31m '].flatMap((prefix, index) =>
    [`empty${index}.cjs`, `empty${index}`].map((name) => [name, `${logs}process.stdout.write(${JSON.stringify(prefix)});`])));
  await Promise.all(['0', '1'].map(async (color) => {
    const run = await realSpecRun(context, {
      ...files,
      'pass.cjs': logs + assertions(1),
      'summary.cjs': logs + `console.log(${JSON.stringify(oneTestReport.join('\n'))});`,
    }, { FORCE_COLOR: color, NO_COLOR: undefined, NODE_DISABLE_COLORS: undefined });
    assert.equal(await run('pass.cjs'), 'success', color);
    assert.equal(await run('summary.cjs'), 'unknown', color);
    await Promise.all(Object.keys(files).map(async (name) => {
      assert.equal(await run(name), 'unknown', `${color} ${name}`);
    }));
  }));
});
