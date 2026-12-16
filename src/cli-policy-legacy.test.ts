import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, sep } from 'node:path';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import { findingFingerprint } from './core/ratchet.js';
import type { GateFinding, RatchetedCheckResult } from './types.js';

const cli = fileURLToPath(new URL('./cli.js', import.meta.url));
const spec = 'test/café app/already.e2e-spec.ts';
const sibling = 'test/other/already.e2e-spec.ts';
const debtLines = Array.from({ length: 51 }, (_, index) => `export function f${index}(x?: number) { return x!; }\n`);
const debt = debtLines.join('');
const clean = 'export const ok = 1;\n';
const added = 'export const added = (x?: number) => x!;\n';
const addedColumn = added.indexOf('!;') + 1;
const debtFinding: GateFinding = {
  tool: 'policy', ruleId: 'ts/no-non-null-assertion', file: 'src/main.ts', line: 1, severity: 'error',
  message: 'Check for null or undefined before using this value.',
};

function fixture(t: TestContext, specSource: string | Buffer = debt) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'svega-policy-legacy-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const cwd = join(root, 'repo');
  const home = join(root, 'home');
  const env = {
    PATH: process.env.PATH, HOME: home,
    SVEGA_CACHE_DIR: join(root, 'cache'), XDG_CONFIG_HOME: join(root, 'config'),
  };
  mkdirSync(cwd);
  mkdirSync(home);
  const git = (...args: string[]) => execFileSync('git', [
    '-c', 'user.name=Test', '-c', 'user.email=test@example.test', '-c', 'commit.gpgsign=false',
    '-c', 'core.hooksPath=/dev/null', ...args,
  ], { cwd, encoding: 'utf8', stdio: 'pipe' });
  const set = (file: string, content: string | Buffer) => {
    mkdirSync(dirname(join(cwd, file)), { recursive: true });
    writeFileSync(join(cwd, file), content);
  };
  set('package.json', '{"name":"test-app","dependencies":{"@nestjs/core":"1.0.0"}}');
  set('src/main.ts', 'export const existing = (x?: number) => x!;\n');
  set(spec, specSource);
  set(sibling, clean);
  git('init', '-q');
  git('add', '.');
  git('commit', '-qm', 'base');
  const base = git('rev-parse', 'HEAD').trim();
  const invoke = (...args: string[]) => {
    const { status, stdout, stderr } = spawnSync(process.execPath, [cli, ...args, '--cwd', cwd, '--home', home, '--json'], {
      env, encoding: 'utf8',
    });
    return { code: status, stdout, stderr };
  };
  const recorded = invoke('baseline', 'record', '--base', base);
  assert.equal(recorded.code, 0, recorded.stderr);
  const { path: snapshot }: { path: string } = JSON.parse(recorded.stdout);
  assert.ok(snapshot.startsWith(`${env.SVEGA_CACHE_DIR}${sep}`), snapshot);
  assert.equal(basename(snapshot), `${base}.json`);
  const legacy = JSON.stringify({ version: 1, fingerprints: [findingFingerprint(debtFinding)] });
  writeFileSync(snapshot, legacy);
  const run = (command: string, ...args: string[]) => {
    const status = git('status', '--porcelain');
    const result = invoke(command, '--base', base, ...args);
    assert.equal(git('status', '--porcelain'), status);
    const report: { checks: RatchetedCheckResult[] } = JSON.parse(result.stdout);
    const policy = report.checks.find(({ tool }) => tool === 'policy');
    assert.ok(policy, result.stdout);
    return {
      code: result.code,
      suppressed: policy.suppressedBaselineCount,
      blocking: policy.blocking.map(({ file, line, column }) => `${file}:${line}:${column}`),
      error: policy.error,
    };
  };
  const check = (...args: string[]) => run('check', ...args);
  return { set, check, audit: () => run('nightly-audit'), snapshot, legacy };
}

test('a saved baseline without test findings forgives unchanged assertion sites only', async (t) => {
  const { set, check, audit, snapshot, legacy } = fixture(t);

  await t.test('unrelated append', async () => {
    set(spec, debt + clean);
    assert.deepEqual(check(), { code: 0, suppressed: 51, blocking: [], error: undefined });
  });

  await t.test('shifted lines', async () => {
    set(spec, clean + debt);
    assert.deepEqual(check(), { code: 0, suppressed: 51, blocking: [], error: undefined });
  });

  await t.test('new assertion', async () => {
    set(spec, debt + added);
    assert.deepEqual(check(), {
      code: 1, suppressed: 51, blocking: [`${spec}:52:${addedColumn}`], error: undefined,
    });
  });

  await t.test('one removed and one added', async () => {
    set(spec, debtLines.slice(1).join('') + added);
    assert.deepEqual(check(), {
      code: 1, suppressed: 50, blocking: [`${spec}:51:${addedColumn}`], error: undefined,
    });
  });

  await t.test('same filename in another directory', async () => {
    set(spec, debt + clean);
    set(sibling, added);
    assert.deepEqual(check(), {
      code: 1, suppressed: 51, blocking: [`${sibling}:1:${addedColumn}`], error: undefined,
    });
  });

  await t.test('selected files', async () => {
    set(sibling, clean);
    set(spec, debt);
    assert.deepEqual(check('--files', spec), { code: 0, suppressed: 51, blocking: [], error: undefined });
    set(spec, debt + added);
    assert.deepEqual(check('--files', spec), {
      code: 1, suppressed: 51, blocking: [`${spec}:52:${addedColumn}`], error: undefined,
    });
  });

  await t.test('full and strict are not widened', async () => {
    set(spec, clean);
    assert.deepEqual(audit(), {
      code: 1, suppressed: 0, blocking: ['src/main.ts:1:42'], error: undefined,
    });
    set(spec, debt + added);
    assert.deepEqual(check('--preset', 'strict').blocking, [`${spec}:52:${addedColumn}`]);
  });

  assert.equal(readFileSync(snapshot, 'utf8'), legacy);
});

test('unchanged assertion sites still block without a saved baseline', async (t) => {
  const { set, check, snapshot } = fixture(t);
  rmSync(snapshot);
  set(spec, debt + clean);
  const result = check();
  assert.equal(result.code, 1);
  assert.equal(result.suppressed, 0);
  assert.deepEqual(result.blocking.map((entry) => entry.split(':')[0]), Array(51).fill(spec));
});

test('a file marked binary cannot reuse a removed assertion for an added one', async (t) => {
  const { set, check } = fixture(t);
  set('.gitattributes', '*.ts binary\n');
  const kept = debtLines.slice(1).join('');
  const column = debtLines[0]?.indexOf('!;') ?? 0;

  await t.test('unrelated deletion', () => {
    set(spec, kept);
    assert.deepEqual(check(), { code: 0, suppressed: 50, blocking: [], error: undefined });
  });

  await t.test('same assertion removed and added elsewhere', () => {
    set(spec, kept + debtLines[0]);
    assert.deepEqual(check(), {
      code: 1, suppressed: 50, blocking: [`${spec}:51:${column + 1}`], error: undefined,
    });
  });
});

test('a base source that is not exact UTF-8 fails closed', (t) => {
  const latin1 = Buffer.from(`// caf\xe9\n${debt}`, 'latin1');
  const { set, check } = fixture(t, latin1);
  set(spec, Buffer.concat([latin1, Buffer.from(clean)]));
  const result = check();
  assert.equal(result.code, 1);
  assert.equal(result.suppressed, 0);
  assert.equal(result.blocking.length, 51);
  assert.match(result.error ?? '', /is not exact UTF-8 text/);
});

const chain = 'export const s = previous\n  .get()!;\n';
const wide = 'export const s = previous\n  .find(1)\n  .get()!;\n';
const chainColumn = '  .get()'.length + 1;

test('strict blocks a multiline assertion when any of its lines changed', async (t) => {
  const cases = [
    {
      name: 'first line', before: chain, after: chain.replace('previous', 'replacement'),
      blocking: [`${spec}:1:${'export const s = '.length + 1}`],
    },
    {
      name: 'middle line', before: wide, after: wide.replace('find(1)', 'find(2)'),
      blocking: [`${spec}:2:1`],
    },
    {
      name: 'last line', before: chain, after: chain.replace('get', 'take'),
      blocking: [`${spec}:2:${'  .take()'.length + 1}`],
    },
    {
      name: 'first and last lines', before: chain, after: chain.replace('previous', 'replacement').replace('get', 'got'),
      blocking: [`${spec}:2:${chainColumn}`],
    },
    {
      name: 'unrelated lines around', before: clean + chain + clean.replace('ok', 'after'),
      after: clean.replace('1', '2') + chain + clean.replace('ok', 'later'), blocking: [],
    },
  ];
  for (const baseline of [true, false]) {
    for (const { name, before, after, blocking } of cases) {
      await t.test(`${name}${baseline ? '' : ' without a saved baseline'}`, (t) => {
        const { set, check, snapshot } = fixture(t, before);
        if (!baseline) rmSync(snapshot);
        set(spec, after);
        for (const files of [[], ['--files', spec]]) {
          assert.deepEqual(check('--preset', 'strict', ...files), {
            code: blocking.length === 0 ? 0 : 1, suppressed: blocking.length === 0 ? 1 : 0, blocking, error: undefined,
          });
        }
      });
    }
  }
});

test('standard keeps the postfix position when only the first line of an assertion changed', (t) => {
  const { set, check, snapshot } = fixture(t, chain);
  rmSync(snapshot);
  set(spec, chain.replace('previous', 'replacement'));
  assert.deepEqual(check().blocking, [`${spec}:2:${chainColumn}`]);
});

test('a deleted identical statement never stands in for the old assertion line', async (t) => {
  const render = (opener: string, closer: string) => [
    'export function render(input?: string) {', opener, '  input!.trim();', closer,
    "  const text = input ?? '';", '  text.trim();', '  input!.trim();', '}',
  ];
  const variants = [
    { name: 'commented out statement', source: render('  /*', '  */'), args: [] },
    { name: 'template text', source: render('  `', '  `;'), args: [] },
  ];
  const cases = [
    { name: 'old line deleted too', removed: [2, 4, 7], suppressed: 0 },
    { name: 'old line kept', removed: [2, 4], suppressed: 1 },
  ];
  for (const variant of variants) {
    for (const { name, removed, suppressed } of cases) {
      await t.test(`${variant.name}, ${name}`, (t) => {
        const { set, check } = fixture(t, `${variant.source.join('\n')}\n`);
        set(spec, `${variant.source.filter((_, index) => !removed.includes(index + 1)).join('\n')}\n`);
        for (const files of [[], ['--files', spec]]) {
          assert.deepEqual(check(...variant.args, ...files), {
            code: 1, suppressed, blocking: [`${spec}:2:8`], error: undefined,
          });
        }
      });
    }
  }
});

test('strict blocks a multiline template turned into a real call by removing its backticks', (t) => {
  const call = 'export const trim = (input?: string) => input!\n  .trim();\n';
  const { set, check } = fixture(t, call.replace('input!', '`input!').replace('trim();', 'trim();`'));
  set(spec, call);
  for (const files of [[], ['--files', spec]]) {
    assert.deepEqual(check('--preset', 'strict', ...files), {
      code: 1, suppressed: 0, blocking: [`${spec}:1:${call.indexOf('!\n') + 1}`], error: undefined,
    });
  }
});
