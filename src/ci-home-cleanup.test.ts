import assert from 'node:assert/strict';
import {
  existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, writeFileSync,
} from 'node:fs';
import { dirname, join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { resolveCacheRoot } from './core/cache.js';

interface Reply {
  readonly status: number;
  readonly stdout: string;
}

interface Ports {
  readonly cwd: string;
  readonly env: NodeJS.ProcessEnv;
  readonly download: (url: string, path: string) => Promise<void>;
  readonly command: (file: string, args: string[]) => Reply;
  readonly stdout: (text: string) => void;
  readonly stderr: (text: string) => void;
}

interface Outcome {
  readonly label: string;
  readonly changed: string;
  readonly status: number;
  readonly stderr: RegExp;
  readonly gate: () => Reply;
}

interface RunOptions {
  readonly supplied?: string;
  readonly onUse?: (home: string) => void;
}

const { runCiSelfCheck }: { runCiSelfCheck: (argv: string[], deps: Ports) => Promise<number> } =
  await import(new URL('../scripts/ci-self-check.mjs', import.meta.url).href);

const base = 'a'.repeat(40);
const neighborName = 'svega-ci-home-neighbor';

const passed: Outcome = {
  label: 'a passing report', changed: 'README.md', status: 0, stderr: /^$/,
  gate: () => ({ status: 0, stdout: '{"status":"pass","models":[]}' }),
};
const failed: Outcome = {
  label: 'a failed report', changed: 'README.md', status: 1, stderr: /report status is fail/,
  gate: () => ({ status: 1, stdout: '{"status":"fail","models":[]}' }),
};
const thrown: Outcome = {
  label: 'a thrown command', changed: 'README.md', status: 1, stderr: /gate command crashed/,
  gate: () => { throw new Error('gate command crashed'); },
};
const unprepared: Outcome = {
  label: 'a preparation failure', changed: 'src/covered.ts', status: 1, stderr: /archive unavailable/,
  gate: () => { throw new Error('gate must not start'); },
};
const outcomes = [passed, failed, thrown, unprepared];

function fixture(t: TestContext) {
  const cache = resolveCacheRoot();
  mkdirSync(cache, { recursive: true });
  const outer = realpathSync(mkdtempSync(join(cache, 'ci-home-cleanup-')));
  t.after(() => rmSync(outer, { force: true, recursive: true }));
  const root = join(outer, 'candidate');
  const formal = join(root, 'formal');
  const runner = join(outer, 'runner');
  const neighbor = join(runner, neighborName);
  mkdirSync(formal, { recursive: true });
  mkdirSync(neighbor, { recursive: true });
  writeFileSync(join(neighbor, 'evidence'), 'neighbor');
  writeFileSync(join(formal, 'tiny.qnt'), 'module Tiny {}\n');
  writeFileSync(join(formal, 'tiny.broken.qnt'), 'module Tiny {}\n');
  writeFileSync(join(formal, 'manifest.json'), JSON.stringify({
    specs: [{ id: 'tiny', file: 'tiny.qnt', witnessTest: 'src/tiny.test.ts', coveredFiles: ['src/covered.ts'] }],
  }));

  async function run(outcome: Outcome, options: RunOptions = {}) {
    const homes: string[] = [];
    const homePresentAtPass: boolean[] = [];
    let stdout = '';
    let stderr = '';
    function use(home: string): void {
      homes.push(home);
      mkdirSync(join(home, 'nested'), { recursive: true });
      writeFileSync(join(home, 'nested', 'evidence'), 'used');
      options.onUse?.(home);
    }
    const argv = options.supplied === undefined ? [] : ['--home', options.supplied];
    const status = await runCiSelfCheck(argv, {
      cwd: root,
      env: { PR_BASE_SHA: base, RUNNER_TEMP: runner },
      stdout(text) {
        stdout += text;
        if (text.includes('ci-self-check pass')) homePresentAtPass.push(homes.some(home => existsSync(home)));
      },
      stderr(text) { stderr += text; },
      async download(_url, path) {
        use(dirname(dirname(path)));
        throw new Error('archive unavailable');
      },
      command(file, args) {
        if (file === 'git') {
          if (args[0] === 'rev-parse') return { status: 0, stdout: `${base}\n` };
          if (args[0] === 'merge-base') return { status: 0, stdout: '' };
          if (args[0] === 'diff') return { status: 0, stdout: `${outcome.changed}\0` };
        }
        if (file !== process.execPath) throw new Error(`unexpected command ${file}`);
        const home = args[args.indexOf('--home') + 1];
        assert.ok(home);
        use(home);
        return outcome.gate();
      },
    });
    const [home] = homes;
    assert.ok(home, stderr);
    assert.equal(homes.length, 1);
    return { status, stdout, stderr, home, homePresentAtPass };
  }

  return { outer, runner, neighbor, run };
}

for (const outcome of outcomes) {
  test(`an automatic CI home is removed after ${outcome.label}`, async t => {
    const f = fixture(t);
    const result = await f.run(outcome);
    assert.equal(result.status, outcome.status, result.stderr);
    assert.match(result.stderr, outcome.stderr);
    assert.doesNotMatch(result.stderr, /cleanup failed/);
    assert.equal(dirname(result.home), f.runner);
    assert.equal(existsSync(result.home), false);
    assert.deepEqual(result.homePresentAtPass, outcome.status === 0 ? [false] : []);
    assert.deepEqual(readdirSync(f.runner), [neighborName]);
    assert.equal(readFileSync(join(f.neighbor, 'evidence'), 'utf8'), 'neighbor');
  });

  test(`a supplied CI home with the temporary prefix is kept after ${outcome.label}`, async t => {
    const f = fixture(t);
    const supplied = join(f.runner, 'svega-ci-home-supplied');
    const result = await f.run(outcome, { supplied });
    assert.equal(result.status, outcome.status, result.stderr);
    assert.match(result.stderr, outcome.stderr);
    assert.equal(result.home, supplied);
    assert.equal(readFileSync(join(supplied, 'nested', 'evidence'), 'utf8'), 'used');
    assert.deepEqual(result.homePresentAtPass, outcome.status === 0 ? [true] : []);
    assert.equal(readFileSync(join(f.neighbor, 'evidence'), 'utf8'), 'neighbor');
  });
}

for (const outcome of [passed, thrown]) {
  for (const replaced of [true, false]) {
    test(`a ${replaced ? 'replaced' : 'missing'} automatic CI home fails cleanup after ${outcome.label}`, async t => {
      const f = fixture(t);
      const moved = join(f.outer, 'moved');
      const result = await f.run(outcome, {
        onUse(home) {
          renameSync(home, moved);
          if (!replaced) return;
          mkdirSync(home);
          writeFileSync(join(home, 'evidence'), 'replacement');
        },
      });
      assert.equal(result.status, 1);
      assert.doesNotMatch(result.stdout, /ci-self-check pass/);
      assert.ok(result.stderr.includes(`CI home cleanup failed for ${result.home}: `), result.stderr);
      assert.match(result.stderr, replaced ? /replaced the created directory/ : /no longer at this path/);
      if (outcome === thrown) assert.match(result.stderr, outcome.stderr);
      assert.equal(readFileSync(join(moved, 'nested', 'evidence'), 'utf8'), 'used');
      assert.equal(existsSync(result.home), replaced);
      if (replaced) assert.equal(readFileSync(join(result.home, 'evidence'), 'utf8'), 'replacement');
      assert.equal(readFileSync(join(f.neighbor, 'evidence'), 'utf8'), 'neighbor');
    });
  }
}
