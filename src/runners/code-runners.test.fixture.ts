import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';

import { tmpdir } from 'node:os';

import { dirname, join } from 'node:path';

import type { TestContext } from 'node:test';

import { fileURLToPath } from 'node:url';

import { resolveCachePaths } from '../core/cache.js';

import type { StaticCheckOptions } from '../types.js';

export async function fixture(context: TestContext): Promise<StaticCheckOptions> {
  const directory = await realpath(await mkdtemp(join(tmpdir(), 'svega-code-runners-')));
  context.after(() => rm(directory, { recursive: true, force: true }));
  const worktreeRoot = join(directory, 'target');
  await mkdir(worktreeRoot);
  return {
    profile: {
      stack: 'node-ts', worktreeRoot, worktreeId: 'fixture', projectName: 'fixture',
      baseRef: 'HEAD', baseSha: 'base',
      scope: { baseRef: 'HEAD', baseSha: 'base', changedFiles: [], changedLines: new Map() },
      workspaceRoots: [], policyPreset: 'standard',
    },
    cachePaths: resolveCachePaths('node-ts', 'fixture', { SVEGA_CACHE_DIR: join(directory, 'cache') }),
    svegaRoot: fileURLToPath(new URL('../..', import.meta.url)),
  };
}

export const printScratchDirectories = `"${process.execPath}" -e "for(const k of ['TMPDIR','XDG_CACHE_HOME']){const d=process.env[k];fs.readdirSync(d);console.log(d)}"`;

export async function put(root: string, file: string, contents: string, mode?: number): Promise<void> {
  const path = join(root, file);
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, contents, mode === undefined ? {} : { mode });
}
