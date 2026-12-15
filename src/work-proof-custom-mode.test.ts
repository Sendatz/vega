import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, readdirSync, readlinkSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { basename, delimiter, dirname, isAbsolute, join, relative, sep } from 'node:path';
import test from 'node:test';
import { resolveCacheRoot } from './core/cache.js';
import { defaultWorkStorePath } from './core/work.js';
import type { WorkStore } from './types.js';
import { makeFixture } from './work-cli.test.fixture.js';

const scenarios = [
  { name: 'empty', source: '' },
  { name: 'absent', source: null },
  {
    name: 'passed',
    source: "const { test } = require('node:test'); test('sum', () => require('node:assert/strict').equal(require('./math.js'), 42));",
  },
  {
    name: 'failed',
    source: "const { test } = require('node:test'); test('sum', () => require('node:assert/strict').equal(require('./math.js'), 43));",
  },
  { name: 'unconfigured', source: null },
] as const;

for (const scenario of scenarios) {
  test(`custom unit mode ${scenario.name} ${scenario.name === 'unconfigured' ? 'does not advance without configuration' : 'requires real passing assertions'}`, async (t) => {
    const fx = makeFixture(t, { 'math.js': 'module.exports = 41;\n' });
    try {
      assert.equal(dirname(fx.root), realpathSync(resolveCacheRoot()));
      assert.ok(basename(fx.root).startsWith('svega-work-cli-'));
      assert.equal(fx.home, join(fx.root, 'home'));
      assert.equal(fx.env.HOME, fx.home);
      assert.equal(fx.env.XDG_CONFIG_HOME, join(fx.home, '.config'));
      assert.equal(fx.env.XDG_CACHE_HOME, join(fx.home, '.cache'));
      assert.equal(fx.env.SVEGA_CACHE_DIR, fx.cacheDir);
      assert.equal(fx.cacheDir, join(fx.root, 'cache'));
      assert.deepEqual(readdirSync(fx.home), []);
      assert.equal(fx.env.PATH?.split(delimiter)[0], join(fx.root, 'node-bin'));
      assert.equal(readlinkSync(join(fx.root, 'node-bin', 'node')), process.execPath);

      const packDir = join(fx.root, 'verification');
      if (scenario.name !== 'unconfigured') {
        mkdirSync(packDir);
        writeFileSync(join(packDir, 'svega-pack.json'), JSON.stringify({
          version: 1,
          id: `custom-mode-${scenario.name}`,
          name: 'Synthetic unit execution proof',
          scope: 'team',
          tests: { unit: { command: 'node --test --test-reporter=tap' } },
        }));
        for (const args of [['pack', 'add', packDir], ['trust', 'add-source', packDir]] as const) {
          const result = await fx.run(args);
          assert.equal(result.code, 0, `${args.join(' ')} failed: ${result.stderr}\n${result.stdout}`);
        }
      }

      const added = await fx.run([
        'task', 'add', 'Change result', '--change', '--expected-result', 'math is 42',
        '--owner', 'worker', '--base', 'main', '--json',
      ]);
      assert.equal(added.code, 0, added.stderr || added.stdout);

      const storePath = defaultWorkStorePath(fx.stateDir());
      const readItem = () => {
        const store = JSON.parse(readFileSync(storePath, 'utf8')) as WorkStore;
        const item = store.items.find((entry) => entry.id === 'task-1');
        assert.ok(item);
        return item;
      };
      const worktree = readItem().binding.worktreeRoot;
      const relativeWorktree = relative(fx.cacheDir, worktree);
      assert.ok(relativeWorktree !== '' && relativeWorktree !== '..');
      assert.ok(!relativeWorktree.startsWith(`..${sep}`));
      assert.ok(!isAbsolute(relativeWorktree));
      writeFileSync(join(worktree, 'math.js'), 'module.exports = 42;\n');
      if (scenario.source !== null) {
        writeFileSync(join(worktree, 'sum.test.js'), `${scenario.source}\n`);
      }
      fx.git(worktree, 'add', '.');
      fx.git(worktree, 'commit', '-m', 'change result');

      const directTest = await fx.run(['test', '--mode', 'unit', '--json'], { cwd: worktree });
      if (scenario.name === 'passed') {
        assert.equal(directTest.code, 0, directTest.stderr || directTest.stdout);
        const result = JSON.parse(directTest.stdout) as { execution?: { status?: string; total?: number; passed?: number; failed?: number } };
        assert.deepEqual(result.execution, { status: 'success', format: 'tap', total: 1, passed: 1, failed: 0, skipped: 0, cancelled: 0 });
      } else if (scenario.name === 'failed') {
        assert.equal(directTest.code, 1);
        const result = JSON.parse(directTest.stdout) as { execution?: { status?: string; total?: number; passed?: number; failed?: number } };
        assert.deepEqual(result.execution, { status: 'failure', format: 'tap', total: 1, passed: 0, failed: 1, skipped: 0, cancelled: 0 });
      } else if (scenario.name === 'empty') {
        assert.equal(directTest.code, 0, directTest.stderr || directTest.stdout);
        const result = JSON.parse(directTest.stdout) as { execution?: { status?: string } };
        assert.equal(result.execution?.status, 'unknown');
      } else if (scenario.name === 'absent') {
        assert.equal(directTest.code, 0, directTest.stderr || directTest.stdout);
        const result = JSON.parse(directTest.stdout) as { execution?: { status?: string } };
        assert.equal(result.execution?.status, 'not-run');
      } else {
        assert.equal(directTest.code, 1);
      }

      const checked = await fx.run(['task', 'run-checks', 'task-1', '--test-mode', 'unit', '--json']);
      const item = readItem();
      if (scenario.name === 'passed') {
        assert.equal(checked.code, 0, checked.stderr || checked.stdout);
        assert.equal(item.stage, 'checks-passed');
        assert.ok('gate' in item);
        if ('gate' in item) {
          assert.deepEqual(item.gate.testExecution, {
            status: 'success', format: 'tap', total: 1, passed: 1, failed: 0, skipped: 0, cancelled: 0,
          });
        }
      } else {
        assert.equal(checked.code, 1, `${scenario.name} unexpectedly advanced: ${checked.stdout}\n${checked.stderr}`);
        assert.equal(item.stage, 'in-progress');
        assert.ok(!('gate' in item));
        const expectedFailure = scenario.name === 'empty'
          ? 'test:unit (execution unknown)'
          : scenario.name === 'absent'
            ? 'test:unit (execution not-run)'
            : scenario.name === 'failed'
              ? 'test:unit (exit 1)'
              : undefined;
        if (expectedFailure !== undefined) {
          assert.ok('lastGate' in item);
          if ('lastGate' in item) {
            assert.deepEqual(item.lastGate.failing, [expectedFailure]);
          }
        }
        if (scenario.name === 'unconfigured') {
          assert.match(checked.stderr, /No test command for mode "unit"/);
        }
      }
    } finally {
      rmSync(fx.root, { recursive: true, force: true });
      assert.equal(existsSync(fx.root), false);
      assert.equal(existsSync(fx.home), false);
    }
  });
}
