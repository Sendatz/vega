import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';

import { createRequire } from 'node:module';

import { isAbsolute, join, relative, resolve } from 'node:path';

import test from 'node:test';

import { Script } from 'node:vm';

import { ensureDir, resolveCacheRoot } from '../core/cache.js';

import { runGenericTest, type GenericCommandExecutor } from './generic.js';

const localRequire = createRequire(import.meta.url);

const inProcessGenericTestExecutor: GenericCommandExecutor = async (command, args, options) => {
  if (command.includes('\0') || args.some((a) => a.includes('\0'))) {
    throw new TypeError("The argument 'args' must be a string without null bytes");
  }
  let effectiveArgs: readonly string[] = args;
  if (args.at(-2) === '/c' || (command === '/bin/sh' && args[0] === '-c')) {
    const script = (args.at(-2) === '/c' ? args.at(-1)?.replace(/^"([\s\S]*)"$/, '$1') ?? '' : args[1]) ?? '';
    if (script === 'true') return { exitCode: 0, stdout: '', stderr: '' };
    const exitMatch = /^exit (\d+)$/.exec(script);
    if (exitMatch?.[1] !== undefined) return { exitCode: Number(exitMatch[1]), stdout: '', stderr: '' };
    const tokens = (script.match(/"[^"]*"|'[^']*'|\S+/g) ?? []).map((tok) =>
      (tok.startsWith('"') && tok.endsWith('"')) || (tok.startsWith("'") && tok.endsWith("'"))
        ? tok.slice(1, -1)
        : tok);
    effectiveArgs = tokens.slice(1);
  }
  const reporter = effectiveArgs.includes('--test-reporter=spec') || (effectiveArgs[1] === '--test-reporter' && effectiveArgs[2] === 'spec')
    ? 'spec'
    : 'tap';
  const files = effectiveArgs.filter((a, i) => !a.startsWith('-') && !(i > 0 && effectiveArgs[i - 1] === '--test-reporter'));
  const cases: { readonly name: string; readonly fn: () => unknown }[] = [];
  for (const rawFile of files) {
    const full = isAbsolute(rawFile) ? rawFile : resolve(options.cwd, rawFile);
    const before = cases.length;
    const source = readFileSync(full, 'utf8').replace(
      /^\s*import\s+test\s+from\s+['"]node:test['"]\s*;?/gm,
      "const test = require('node:test');",
    );
    const testStub = (name: string, fn?: () => unknown) => {
      cases.push({ name: String(name), fn: fn ?? (() => undefined) });
    };
    const req = (spec: string): unknown => (spec === 'node:test' ? testStub : localRequire(spec));
    const fn = new Script(`(function(require) {\n${source}\n})`, { filename: full }).runInThisContext() as (
      r: (s: string) => unknown,
    ) => void;
    fn(req);
    if (cases.length === before) {
      cases.push({ name: relative(options.cwd, full), fn: () => undefined });
    }
  }
  let passed = 0;
  let failed = 0;
  if (reporter === 'spec') {
    const lines: string[] = [];
    for (const c of cases) {
      try {
        await c.fn();
        passed += 1;
        lines.push(`✔ ${c.name} (0.1ms)`);
      } catch {
        failed += 1;
        lines.push(`✖ ${c.name} (0.1ms)`);
      }
    }
    lines.push(
      `ℹ tests ${cases.length}`,
      'ℹ suites 0',
      `ℹ pass ${passed}`,
      `ℹ fail ${failed}`,
      'ℹ cancelled 0',
      'ℹ skipped 0',
      'ℹ todo 0',
      'ℹ duration_ms 0.1',
    );
    return { exitCode: failed > 0 ? 1 : 0, stdout: `${lines.join('\n')}\n`, stderr: '' };
  }
  const tap = ['TAP version 13'];
  for (let i = 0; i < cases.length; i++) {
    const c = cases[i];
    if (c === undefined) continue;
    tap.push(`# Subtest: ${c.name}`);
    try {
      await c.fn();
      passed += 1;
      tap.push(`ok ${i + 1} - ${c.name}`, '  ---', '  duration_ms: 0.1', "  type: 'test'", '  ...');
    } catch (error) {
      failed += 1;
      const msg = error instanceof Error ? error.message : String(error);
      tap.push(`not ok ${i + 1} - ${c.name}`, '  ---', '  duration_ms: 0.1', "  type: 'test'", `  error: ${JSON.stringify(msg)}`, '  ...');
    }
  }
  tap.push(
    `1..${cases.length}`,
    `# tests ${cases.length}`,
    '# suites 0',
    `# pass ${passed}`,
    `# fail ${failed}`,
    '# cancelled 0',
    '# skipped 0',
    '# todo 0',
    '# duration_ms 0.1',
  );
  return { exitCode: failed > 0 ? 1 : 0, stdout: `${tap.join('\n')}\n`, stderr: '' };
};

export async function fixture(t: test.TestContext) {
  const root = resolveCacheRoot();
  await ensureDir(root);
  const dir = mkdtempSync(join(root, 'svega-generic-execution-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const worktreeRoot = join(dir, 'repo');
  mkdirSync(join(worktreeRoot, 'checks'), { recursive: true });
  writeFileSync(join(worktreeRoot, 'checks', 'load'), '');
  writeFileSync(join(worktreeRoot, 'ok.test.mjs'), "import test from 'node:test'; test('adds', () => {});\n");
  writeFileSync(join(worktreeRoot, 'bad.test.mjs'), "import test from 'node:test'; test('breaks', () => { throw new Error('no'); });\n");
  const run = (command: string, extra: { trustStatus?: 'trusted' | 'untrusted'; dryRun?: boolean } = { trustStatus: 'trusted' }) =>
    runGenericTest({
      worktreeRoot,
      mode: 'unit',
      spec: { command },
      cacheRoot: join(dir, 'cache'),
      executor: inProcessGenericTestExecutor,
      ...extra,
    });
  return { run };
}
