import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { initEmptyMainGitRepo, runCliInProcess } from './cli-test-runner.test.fixture.js';
import { execGit, tryCommitAllLooseSync, tryResolveLooseHeadSync } from './core/git.js';
import type { RatchetedCheckResult } from './types.js';

function snapshotWorktree(dir: string): string {
  return readdirSync(dir, { withFileTypes: true })
    .filter((entry) => entry.name !== '.git')
    .sort((a, b) => a.name.localeCompare(b.name))
    .map((entry) => {
      const full = join(dir, entry.name);
      return entry.isDirectory() ? `${entry.name}/${snapshotWorktree(full)}` : `${entry.name}:${readFileSync(full).toString('base64')}`;
    })
    .join('\n');
}

const spec = 'test/café app/already.e2e-spec.ts';
const nonNull = 'ts/no-non-null-assertion';

const render = (opener: string, closer: string) => [
  'export function render(input?: string) {', opener, '  input!.trim();', closer,
  "  const text = input ?? '';", '  text.trim();', '  input!.trim();', '}',
];
const without = (lines: readonly string[], ...removed: readonly number[]) =>
  `${lines.filter((_, index) => !removed.includes(index + 1)).join('\n')}\n`;
const variants = [
  { name: 'block comment', source: render('  /*', '  */') },
  { name: 'template text', source: render('  `', '  `;') },
];

async function fixture(t: test.TestContext, source: string | Buffer, baseline: boolean) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'svega-policy-uncomment-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const cwd = join(root, 'repo');
  const home = join(root, 'home');
  const env = {
    ...process.env, HOME: home,
    XDG_CONFIG_HOME: join(home, '.config'), XDG_CACHE_HOME: join(home, '.cache'),
    SVEGA_CACHE_DIR: join(root, 'cache'),
  };
  mkdirSync(home);
  initEmptyMainGitRepo(cwd);
  const set = (file: string, content: string | Buffer) => {
    mkdirSync(dirname(join(cwd, file)), { recursive: true });
    writeFileSync(join(cwd, file), content);
  };
  set('package.json', '{"name":"test-app","dependencies":{"@nestjs/core":"1.0.0"}}');
  set('tsconfig.json', '{}\n');
  set('src/main.ts', 'export const ok = 1;\n');
  set(spec, source);
  const committed = tryCommitAllLooseSync(cwd, { message: 'base' });
  if (committed === undefined) {
    execFileSync('git', ['add', '.'], { cwd });
    execFileSync('git', ['commit', '-qm', 'base'], { cwd });
  }
  const base = committed ?? tryResolveLooseHeadSync(cwd) ?? (await execGit(cwd, ['rev-parse', 'HEAD'])).trim();
  const invoke = (...args: string[]) => runCliInProcess([...args, '--cwd', cwd, '--home', home, '--json'], { cwd, env });
  if (baseline) {
    const recorded = await invoke('baseline', 'record', '--base', base);
    assert.equal(recorded.code, 0, recorded.stderr || recorded.stdout);
  }
  const run = async (command: string, ...args: string[]) => {
    const status = snapshotWorktree(cwd);
    const result = await invoke(command, '--base', base, ...args);
    assert.equal(snapshotWorktree(cwd), status);
    const report = JSON.parse(result.stdout) as { checks: RatchetedCheckResult[] };
    const policy = report.checks.find(({ tool }) => tool === 'policy');
    assert.ok(policy, result.stdout);
    return {
      code: result.code,
      mode: policy.mode,
      status: policy.status,
      suppressed: policy.suppressedBaselineCount,
      blocking: policy.blocking.map(({ ruleId, line, column }) => `${ruleId}:${line}:${column}`),
      error: policy.error,
    };
  };
  const strict = (...args: string[]) => run('check', '--preset', 'strict', ...args);
  return { set, run, strict };
}

const blocked = (suppressed: number, ...blocking: readonly string[]) => ({
  code: 1, mode: 'diff-lines', status: 'fail', suppressed, blocking, error: undefined,
});

for (const baseline of [true, false]) {
  const suffix = baseline ? 'with a saved baseline' : 'without a saved baseline';

  test(`strict blocks an assertion activated by removing only its delimiters ${suffix}`, async (t) => {
    const cases = [
      { name: 'old site retained', removed: [2, 4], suppressed: 1 },
      { name: 'old site removed', removed: [2, 4, 7], suppressed: 0 },
    ];
    for (const variant of variants) {
      for (const { name, removed, suppressed } of cases) {
        const { set, strict } = await fixture(t, without(variant.source), baseline);
        set(spec, without(variant.source, ...removed));
        assert.deepEqual(await strict(), blocked(suppressed, `${nonNull}:2:8`), `${variant.name}, ${name}`);
        const selected = suppressed === 1 ? [`${nonNull}:2:8`, `${nonNull}:5:8`] : [`${nonNull}:2:8`];
        assert.deepEqual(await strict('--files', spec), blocked(0, ...selected), `${variant.name}, ${name}`);
      }
    }
  });

  test(`strict keeps any findings and existing blockers in source order ${suffix}`, async (t) => {
    const debt = 'export const old = (x: any) => x;\n';
    const source = render('  /*', '  */');
    const { set, strict } = await fixture(t, debt + without(source), baseline);
    set(spec, `${debt}${without(source, 2, 4)}export const added = (x?: any) => x!;\n`);
    for (const files of [[], ['--files', spec]]) {
      assert.deepEqual(await strict(...files), blocked(2,
        `${nonNull}:3:8`, 'ts/no-explicit-any:8:27', `${nonNull}:8:36`));
    }
  });

  test(`strict keeps its previous result for an unrelated deletion ${suffix}`, async (t) => {
    const source = render('  // kept', '  // kept too');
    const { set, strict } = await fixture(t, without(source), baseline);
    set(spec, without(source, 6));
    assert.deepEqual(await strict(), {
      code: 0, mode: 'diff-lines', status: 'pass', suppressed: 2, blocking: [], error: undefined,
    });
    assert.deepEqual(await strict('--files', spec), blocked(0, `${nonNull}:3:8`, `${nonNull}:6:8`));
  });

  const unreadable = Buffer.from('// caf\xe9\nexport const old = (x?: number) => x!;\n', 'latin1');

  test(`strict fails closed when a residual assertion has an unreadable base ${suffix}`, async (t) => {
    const { set, strict } = await fixture(t, unreadable, baseline);
    set(spec, Buffer.concat([unreadable, Buffer.from('export const added = 1;\n')]));
    const { error, ...result } = await strict();
    assert.deepEqual(result, { code: 1, mode: 'diff-lines', status: 'error', suppressed: 1, blocking: [] });
    assert.match(error ?? '', /is not exact UTF-8 text/);
  });

  test(`strict does not read the base when every assertion already blocks ${suffix}`, async (t) => {
    const { set, strict } = await fixture(t, unreadable, baseline);
    set(spec, 'export const added = (x?: number) => x!;\n');
    assert.deepEqual(await strict(), blocked(0, `${nonNull}:1:39`));
  });
}

test('standard and full audits do not use the strict diff-lines addition', async (t) => {
  const source = render('  /*', '  */');
  const { set, run } = await fixture(t, without(source), false);
  set(spec, without(source, 2, 4));
  const standard = await run('check', '--preset', 'standard');
  assert.deepEqual([standard.mode, standard.suppressed, standard.blocking],
    ['baseline-fingerprint', 0, [`${nonNull}:2:8`, `${nonNull}:5:8`]]);
  set(spec, 'export const clean = 1;\n');
  set('src/main.ts', 'export const force = (x?: number) => x!;\n');
  const full = await run('nightly-audit', '--preset', 'strict');
  assert.deepEqual([full.mode, full.suppressed, full.blocking], ['diff-lines', 0, [`${nonNull}:1:39`]]);
});
