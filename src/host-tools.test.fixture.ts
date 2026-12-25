import { execFileSync } from 'node:child_process';
import { statSync, symlinkSync } from 'node:fs';
import { delimiter, dirname, join } from 'node:path';
import { resolvedInitialSystemGitPath } from './core/git.js';

let cachedGitBinary: string | undefined;

export function cachedRealGitPath(): string {
  if (cachedGitBinary === undefined) {
    const initial = resolvedInitialSystemGitPath();
    if (initial !== undefined) {
      cachedGitBinary = initial;
      return cachedGitBinary;
    }
    if (process.platform !== 'win32') {
      for (const dir of (process.env.PATH ?? '').split(delimiter)) {
        if (!dir) continue;
        const candidate = join(dir, 'git');
        const st = statSync(candidate, { throwIfNoEntry: false });
        if (st?.isFile() && (st.mode & 0o111) !== 0) {
          cachedGitBinary = candidate;
          return cachedGitBinary;
        }
      }
    }
    const cmd = process.platform === 'win32' ? 'where' : 'which';
    const raw = execFileSync(cmd, ['git'], { encoding: 'utf8' }).trim();
    cachedGitBinary = raw.split(/\r?\n/)[0]?.trim() ?? 'git';
  }
  return cachedGitBinary;
}

export function linkHostTools(bin: string): NodeJS.ProcessEnv {
  if (process.platform === 'win32') {
    return { PATH: [bin, dirname(process.execPath), dirname(cachedRealGitPath())].join(delimiter), ComSpec: process.env.ComSpec };
  }
  symlinkSync(process.execPath, join(bin, 'node'));
  symlinkSync(cachedRealGitPath(), join(bin, 'git'));
  return { PATH: bin };
}
