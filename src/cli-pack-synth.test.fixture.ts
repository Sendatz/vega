import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';

import { tmpdir } from 'node:os';

import { join } from 'node:path';

import type test from 'node:test';

import { runCliInProcess } from './cli-test-runner.test.fixture.js';

export const rule = { id: 'no-console', pattern: 'console.log(', reason: 'Use structured logger' };

export function setup(t: test.TestContext) {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'svega-pack-synth-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const home = join(root, 'home');
  const cwd = join(root, 'work');
  mkdirSync(cwd);
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    HOME: home,
    XDG_CONFIG_HOME: join(home, '.config'),
    XDG_CACHE_HOME: join(home, '.cache'),
    SVEGA_CACHE_DIR: join(root, 'cache'),
  };
  const run = async (...args: string[]) => runCliInProcess([
    'pack', ...args, '--cwd', cwd, '--home', home, '--json',
  ], { cwd, env, timeoutMs: 60_000 });
  const synth = (...args: string[]) => run(
    'synth-rule', '--id', rule.id, '--pattern', rule.pattern, '--reason', rule.reason, ...args,
  );
  const write = (content: string) => writeFileSync(join(cwd, 'samples.json'), content);
  const createPack = (name: string, extra: object = {}) => {
    const dir = join(cwd, name);
    mkdirSync(dir, { recursive: true });
    const manifestPath = join(dir, 'svega-pack.json');
    writeFileSync(manifestPath, JSON.stringify({ version: 1, id: 'team-pack', name: 'Team Pack', scope: 'team', ...extra }));
    return { dir, manifestPath, read: () => readFileSync(manifestPath, 'utf8') };
  };
  return { home, cwd, run, synth, write, createPack };
}

export const sample = (content: string, expectMatch: boolean) => ({ file: 'src/app.ts', content, expectMatch });

export const passingSamples = JSON.stringify([sample('console.log(value);', true), sample('logger.info(value);', false)]);
