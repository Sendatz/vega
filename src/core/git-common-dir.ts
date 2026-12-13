import { isAbsolute } from 'node:path';

export async function resolveGitCommonDirectory(
  cwd: string,
  run: (cwd: string, args: readonly string[]) => Promise<string>,
): Promise<string | undefined> {
  try {
    const output = await run(cwd, ['rev-parse', '--path-format=absolute', '--git-common-dir']);
    if (!output.endsWith('\n') || output.includes('\0')) return undefined;
    const directory = output.slice(0, -1);
    return isAbsolute(directory) ? directory : undefined;
  } catch {
    return undefined;
  }
}
