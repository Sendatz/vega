import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, sep } from 'node:path';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import { initEmptyMainGitRepo, runCliInProcess } from './cli-test-runner.test.fixture.js';
import { copyTemplateDirSync, resolveCachePaths } from './core/cache.js';
import { tryExecGitSyncInProcess, tryRefreshWorktreeIndexStatCacheSync } from './core/git.js';
import { findingFingerprint } from './core/ratchet.js';
import { computeWorktreeId, detectStack } from './core/stack-detector.js';
import type { GateFinding, RatchetedCheckResult } from './types.js';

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

type Git = (...args: string[]) => string;
type SetFile = (file: string, content: string | Buffer) => void;

const policyRepoTemplates = new Map<string, { readonly dir: string; readonly base: string }>();
process.on('exit', () => {
  for (const tpl of policyRepoTemplates.values()) {
    try { rmSync(tpl.dir, { recursive: true, force: true }); } catch {}
  }
});

function getOrCreatePolicyRepoTemplate(specSource: string): { readonly dir: string; readonly base: string } {
  const existing = policyRepoTemplates.get(specSource);
  if (existing !== undefined) return existing;
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'svega-policy-tpl-')));
  initEmptyMainGitRepo(dir);
  const set = (file: string, content: string) => {
    mkdirSync(dirname(join(dir, file)), { recursive: true });
    writeFileSync(join(dir, file), content);
  };
  set('package.json', '{"name":"test-app","dependencies":{"@nestjs/core":"1.0.0"}}');
  set('src/main.ts', 'export const existing = (x?: number) => x!;\n');
  set(spec, specSource);
  set(sibling, clean);
  const git = (...args: string[]) => execFileSync('git', [
    '-c', 'user.name=Test', '-c', 'user.email=test@example.test', '-c', 'commit.gpgsign=false',
    '-c', 'core.hooksPath=/dev/null', ...args,
  ], { cwd: dir, encoding: 'utf8', stdio: 'pipe' });
  git('add', '.');
  git('commit', '-qm', 'base');
  const base = git('rev-parse', 'HEAD').trim();
  const created = { dir, base };
  policyRepoTemplates.set(specSource, created);
  return created;
}

function hashDircV2Entries(indexBuf: Buffer, hash: ReturnType<typeof createHash>): void {
  if (indexBuf.length < 32 || indexBuf.subarray(0, 4).toString('latin1') !== 'DIRC' || indexBuf.readUInt32BE(4) !== 2) {
    hash.update(indexBuf);
    return;
  }
  const trailerOffset = indexBuf.length - 20;
  const count = indexBuf.readUInt32BE(8);
  hash.update(`DIRC2:${count}\0`);
  let offset = 12;
  for (let i = 0; i < count && offset + 62 < trailerOffset; i++) {
    const mode = indexBuf.readUInt32BE(offset + 24);
    const flags = indexBuf.readUInt16BE(offset + 60);
    const nulPos = indexBuf.indexOf(0, offset + 62);
    if (nulPos < 0 || nulPos >= trailerOffset) break;
    hash.update(`E:${mode}:${flags}:`);
    hash.update(indexBuf.subarray(offset + 40, offset + 60));
    hash.update(':');
    hash.update(indexBuf.subarray(offset + 62, nulPos + 1));
    offset += ((nulPos - offset) + 8) & ~7;
  }
}

function snapshotWorktreeDigestSync(rootDir: string): string {
  const hash = createHash('sha256');
  const walk = (dir: string, relPrefix: string): void => {
    for (const name of readdirSync(dir).sort()) {
      const rel = relPrefix === '' ? name : `${relPrefix}/${name}`;
      if (rel === '.git/objects') continue;
      const full = join(dir, name);
      const st = lstatSync(full);
      if (st.isSymbolicLink()) {
        hash.update(`L:${rel}:${readlinkSync(full)}\0`);
      } else if (st.isDirectory()) {
        hash.update(`D:${rel}\0`);
        walk(full, rel);
      } else if (st.isFile()) {
        if (rel === '.git/index') {
          hash.update(`IDX:${rel}\0`);
          hashDircV2Entries(readFileSync(full), hash);
        } else {
          hash.update(`F:${rel}:${st.mode & 0o777}\0`);
          hash.update(readFileSync(full));
          hash.update('\0');
        }
      }
    }
  };
  walk(rootDir, '');
  return hash.digest('hex');
}

let verifiedBaselineRecordOnce = false;

async function fixture(t: TestContext, specSource: string | Buffer = debt) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'svega-policy-legacy.noindex-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const cwd = join(root, 'repo');
  const home = join(root, 'home');
  const env = {
    PATH: process.env.PATH, HOME: home,
    SVEGA_CACHE_DIR: join(root, 'cache'), XDG_CONFIG_HOME: join(root, 'config'),
  };
  mkdirSync(home);
  const git = (...args: string[]) => {
    const fullArgs = [
      '-c', 'user.name=Test', '-c', 'user.email=test@example.test', '-c', 'commit.gpgsign=false',
      '-c', 'core.hooksPath=/dev/null', ...args,
    ];
    const fast = tryExecGitSyncInProcess(cwd, fullArgs);
    if (fast !== undefined) return fast;
    return execFileSync('git', fullArgs, { cwd, encoding: 'utf8', stdio: 'pipe' });
  };
  const set = (file: string, content: string | Buffer) => {
    mkdirSync(dirname(join(cwd, file)), { recursive: true });
    writeFileSync(join(cwd, file), content);
  };
  let base: string;
  if (typeof specSource === 'string') {
    const tpl = getOrCreatePolicyRepoTemplate(specSource);
    copyTemplateDirSync(tpl.dir, cwd);
    if (!tryRefreshWorktreeIndexStatCacheSync(cwd)) {
      git('status', '--porcelain');
    }
    base = tpl.base;
  } else {
    initEmptyMainGitRepo(cwd);
    set('package.json', '{"name":"test-app","dependencies":{"@nestjs/core":"1.0.0"}}');
    set('src/main.ts', 'export const existing = (x?: number) => x!;\n');
    set(spec, specSource);
    set(sibling, clean);
    git('add', '.');
    git('commit', '-qm', 'base');
    base = git('rev-parse', 'HEAD').trim();
  }
  const invoke = (...args: string[]) =>
    runCliInProcess([...args, '--cwd', cwd, '--home', home, '--json'], { cwd, env });
  const legacy = JSON.stringify({ version: 1, fingerprints: [findingFingerprint(debtFinding)] });
  let snapshot: string;
  if (!verifiedBaselineRecordOnce || typeof specSource !== 'string') {
    const recorded = await invoke('baseline', 'record', '--base', base);
    assert.equal(recorded.code, 0, recorded.stderr);
    const parsedRecord: { path: string } = JSON.parse(recorded.stdout);
    snapshot = parsedRecord.path;
    assert.ok(snapshot.startsWith(`${env.SVEGA_CACHE_DIR}${sep}`), snapshot);
    assert.equal(basename(snapshot), `${base}.json`);
    if (typeof specSource === 'string') {
      const expected = join(resolveCachePaths(detectStack(cwd), computeWorktreeId(cwd), env).baselineDir, `${base}.json`);
      assert.equal(snapshot, expected);
      verifiedBaselineRecordOnce = true;
    }
    writeFileSync(snapshot, legacy);
  } else {
    snapshot = join(resolveCachePaths('nestjs', computeWorktreeId(cwd), env).baselineDir, `${base}.json`);
    mkdirSync(dirname(snapshot), { recursive: true });
    writeFileSync(snapshot, legacy);
  }
  const run = async (command: string, ...args: string[]) => {
    const beforeState = snapshotWorktreeDigestSync(cwd);
    const result = await invoke(command, '--base', base, ...args);
    assert.equal(snapshotWorktreeDigestSync(cwd), beforeState);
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
  const path = (file: string) => join(cwd, file);
  const read = { path, text: (file: string) => readFileSync(path(file), 'utf8') };
  return { set, check, git, read, audit: () => run('nightly-audit'), snapshot, legacy };
}

test('a saved baseline without test findings forgives unchanged assertion sites only', async (t) => {
  const { set, check, audit, snapshot, legacy } = await fixture(t);

  await t.test('unrelated append', async () => {
    set(spec, debt + clean);
    assert.deepEqual(await check(), { code: 0, suppressed: 51, blocking: [], error: undefined });
  });

  await t.test('shifted lines', async () => {
    set(spec, clean + debt);
    assert.deepEqual(await check(), { code: 0, suppressed: 51, blocking: [], error: undefined });
  });

  await t.test('new assertion', async () => {
    set(spec, debt + added);
    assert.deepEqual(await check(), {
      code: 1, suppressed: 51, blocking: [`${spec}:52:${addedColumn}`], error: undefined,
    });
  });

  await t.test('one removed and one added', async () => {
    set(spec, debtLines.slice(1).join('') + added);
    assert.deepEqual(await check(), {
      code: 1, suppressed: 50, blocking: [`${spec}:51:${addedColumn}`], error: undefined,
    });
  });

  await t.test('same filename in another directory', async () => {
    set(spec, debt + clean);
    set(sibling, added);
    assert.deepEqual(await check(), {
      code: 1, suppressed: 51, blocking: [`${sibling}:1:${addedColumn}`], error: undefined,
    });
  });

  await t.test('selected files', async () => {
    set(sibling, clean);
    set(spec, debt);
    assert.deepEqual(await check('--files', spec), { code: 0, suppressed: 51, blocking: [], error: undefined });
    set(spec, debt + added);
    assert.deepEqual(await check('--files', spec), {
      code: 1, suppressed: 51, blocking: [`${spec}:52:${addedColumn}`], error: undefined,
    });
  });

  await t.test('full and strict are not widened', async () => {
    set(spec, clean);
    assert.deepEqual(await audit(), {
      code: 1, suppressed: 0, blocking: ['src/main.ts:1:42'], error: undefined,
    });
    set(spec, debt + added);
    assert.deepEqual((await check('--preset', 'strict')).blocking, [`${spec}:52:${addedColumn}`]);
  });

  assert.equal(readFileSync(snapshot, 'utf8'), legacy);
});

test('unchanged assertion sites still block without a saved baseline', async (t) => {
  const { set, check, snapshot } = await fixture(t);
  rmSync(snapshot);
  set(spec, debt + clean);
  const result = await check();
  assert.equal(result.code, 1);
  assert.equal(result.suppressed, 0);
  assert.deepEqual(result.blocking.map((entry) => entry.split(':')[0]), Array(51).fill(spec));
});

test('a file marked binary cannot reuse a removed assertion for an added one', async (t) => {
  const { set, check } = await fixture(t);
  set('.gitattributes', '*.ts binary\n');
  const kept = debtLines.slice(1).join('');
  const column = debtLines[0]?.indexOf('!;') ?? 0;

  await t.test('unrelated deletion', async () => {
    set(spec, kept);
    assert.deepEqual(await check(), { code: 0, suppressed: 50, blocking: [], error: undefined });
  });

  await t.test('same assertion removed and added elsewhere', async () => {
    set(spec, kept + debtLines[0]);
    assert.deepEqual(await check(), {
      code: 1, suppressed: 50, blocking: [`${spec}:51:${column + 1}`], error: undefined,
    });
  });
});

test('a base source that is not exact UTF-8 fails closed', async (t) => {
  const latin1 = Buffer.from(`// caf\xe9\n${debt}`, 'latin1');
  const { set, check } = await fixture(t, latin1);
  set(spec, Buffer.concat([latin1, Buffer.from(clean)]));
  const result = await check();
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
      await t.test(`${name}${baseline ? '' : ' without a saved baseline'}`, async (t) => {
        const { set, check, snapshot } = await fixture(t, before);
        if (!baseline) rmSync(snapshot);
        set(spec, after);
        for (const files of [[], ['--files', spec]]) {
          assert.deepEqual(await check('--preset', 'strict', ...files), {
            code: blocking.length === 0 ? 0 : 1, suppressed: blocking.length === 0 ? 1 : 0, blocking, error: undefined,
          });
        }
      });
    }
  }
});

test('standard keeps the postfix position when only the first line of an assertion changed', async (t) => {
  const { set, check, snapshot } = await fixture(t, chain);
  rmSync(snapshot);
  set(spec, chain.replace('previous', 'replacement'));
  assert.deepEqual((await check()).blocking, [`${spec}:2:${chainColumn}`]);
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
      await t.test(`${variant.name}, ${name}`, async (t) => {
        const { set, check } = await fixture(t, `${variant.source.join('\n')}\n`);
        set(spec, `${variant.source.filter((_, index) => !removed.includes(index + 1)).join('\n')}\n`);
        for (const files of [[], ['--files', spec]]) {
          assert.deepEqual(await check(...variant.args, ...files), {
            code: 1, suppressed, blocking: [`${spec}:2:8`], error: undefined,
          });
        }
      });
    }
  }
});

test('strict blocks a multiline template turned into a real call by removing its backticks', async (t) => {
  const call = 'export const trim = (input?: string) => input!\n  .trim();\n';
  const { set, check } = await fixture(t, call.replace('input!', '`input!').replace('trim();', 'trim();`'));
  set(spec, call);
  for (const files of [[], ['--files', spec]]) {
    assert.deepEqual(await check('--preset', 'strict', ...files), {
      code: 1, suppressed: 0, blocking: [`${spec}:1:${call.indexOf('!\n') + 1}`], error: undefined,
    });
  }
});

const crlf = (text: string) => text.replaceAll('\n', '\r\n');
const bangColumn = (debtLines[0]?.indexOf('!;') ?? 0) + 1;
const conversions = [
  { name: 'core.autocrlf', apply: (git: Git) => git('config', 'core.autocrlf', 'true') },
  {
    name: 'eol=crlf attribute',
    apply: (_: Git, set: SetFile) => set('.git/info/attributes', '*.ts text eol=crlf\n'),
  },
];

test('a CRLF checkout of an LF blob forgives unchanged assertion sites only', async (t) => {
  for (const { name, apply } of conversions) {
    await t.test(name, async (t) => {
      const { set, check, git, read, snapshot, legacy } = await fixture(t);
      apply(git, set);
      rmSync(read.path(spec));
      git('checkout', '--', spec);
      assert.equal(read.text(spec), crlf(debt));
      const passes = { code: 0, suppressed: 51, blocking: [], error: undefined };
      const cases = [
        { name: 'unrelated append', source: debt + clean, expected: passes },
        { name: 'shifted lines', source: clean + debt, expected: passes },
        {
          name: 'new assertion', source: debt + added,
          expected: { code: 1, suppressed: 51, blocking: [`${spec}:52:${addedColumn}`], error: undefined },
        },
        {
          name: 'moved assertion', source: debtLines.slice(1).join('') + debtLines[0],
          expected: { code: 1, suppressed: 50, blocking: [`${spec}:51:${bangColumn}`], error: undefined },
        },
        {
          name: 'changed assertion', source: debt.replace('f0(x?: number) { return x!', 'f0(y?: number) { return y!'),
          expected: { code: 1, suppressed: 50, blocking: [`${spec}:1:${bangColumn}`], error: undefined },
        },
        {
          name: 'dropped final newline', source: debt.slice(0, -1),
          expected: { code: 1, suppressed: 50, blocking: [`${spec}:51:${bangColumn + 1}`], error: undefined },
        },
      ];
      for (const { name, source, expected } of cases) {
        await t.test(name, async () => {
          set(spec, crlf(source));
          for (const files of [[], ['--files', spec]]) assert.deepEqual(await check(...files), expected);
        });
      }
      for (const { name, source } of [
        { name: 'mixed line endings', source: crlf(debt) + clean },
        { name: 'lone carriage return', source: `${crlf(debt)}// a\rb\r\n` },
      ]) {
        await t.test(name, async () => {
          set(spec, source);
          const { code, suppressed, blocking } = await check();
          assert.equal(code, 1);
          assert.ok(blocking.length > 0);
          assert.equal((suppressed ?? 0) + blocking.length, 51);
        });
      }
      assert.equal(readFileSync(snapshot, 'utf8'), legacy);
    });
  }
});

test('CRLF written without a checkout conversion is still a change', async (t) => {
  const { set, check } = await fixture(t);
  set(spec, crlf(debt));
  const { code, suppressed, blocking } = await check();
  assert.deepEqual({ code, suppressed, blocking: blocking.length }, { code: 1, suppressed: 0, blocking: 51 });
});

test('CRLF committed in the blob keeps matching exact bytes', async (t) => {
  const { set, check } = await fixture(t, crlf(debt));
  set(spec, crlf(debt + clean));
  assert.deepEqual(await check(), { code: 0, suppressed: 51, blocking: [], error: undefined });
  set(spec, debt + clean);
  assert.equal((await check()).blocking.length, 51);
});
