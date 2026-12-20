import { execFile, execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { runCli } from './cli-main.js';
import { copyTemplateDirSync } from './core/cache.js';
import { tryCommitAllLooseSync } from './core/git.js';
import { withAmbientEnv } from './core/signing-env.js';

const execFileAsync = promisify(execFile);
const cliEntrypoint = fileURLToPath(new URL('./cli.js', import.meta.url));

let cachedGitBinary: string | undefined;
let templateRootDir: string | undefined;
let emptyMainGitTemplate: string | undefined;
const seenCommittedRepoKeys = new Set<string>();
const committedRepoTemplates = new Map<string, string>();

function ensureTemplateRoot(): string {
  if (templateRootDir === undefined) {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), 'svega-git-tpl.noindex-')));
    templateRootDir = dir;
    process.once('exit', () => {
      try {
        rmSync(dir, { recursive: true, force: true });
      } catch {}
    });
  }
  return templateRootDir;
}

export function cachedRealGitPath(): string {
  if (cachedGitBinary === undefined) {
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

const cleanTemplateGitEnv: NodeJS.ProcessEnv = {
  PATH: process.env.PATH,
  GIT_CONFIG_NOSYSTEM: '1',
  GIT_CONFIG_GLOBAL: '/dev/null',
  GIT_ATTR_NOSYSTEM: '1',
  GIT_AUTHOR_NAME: 'Test User',
  GIT_AUTHOR_EMAIL: 'test@example.com',
  GIT_COMMITTER_NAME: 'Test User',
  GIT_COMMITTER_EMAIL: 'test@example.com',
};

export function initEmptyMainGitRepo(
  targetRepoDir: string,
  user = { name: 'Test User', email: 'test@example.com' },
): void {
  if (
    (process.platform === 'darwin' || process.platform === 'linux')
    && !/[\r\n]/.test(user.name)
    && !/[\r\n]/.test(user.email)
  ) {
    const dotGit = join(targetRepoDir, '.git');
    for (const sub of ['objects/info', 'objects/pack', 'refs/heads', 'refs/tags']) {
      mkdirSync(join(dotGit, sub), { recursive: true });
    }
    writeFileSync(join(dotGit, 'HEAD'), 'ref: refs/heads/main\n');
    const darwinLines = process.platform === 'darwin' ? '\tignorecase = true\n\tprecomposeunicode = true\n' : '';
    writeFileSync(
      join(dotGit, 'config'),
      `[core]\n\trepositoryformatversion = 0\n\tfilemode = true\n\tbare = false\n\tlogallrefupdates = true\n${darwinLines}[user]\n\tname = ${user.name}\n\temail = ${user.email}\n`,
    );
    return;
  }
  if (
    emptyMainGitTemplate === undefined
    && user.name === 'Test User'
    && user.email === 'test@example.com'
  ) {
    const tpl = join(ensureTemplateRoot(), 'empty-main');
    mkdirSync(tpl, { recursive: true });
    execFileSync('git', ['init', '--template=', '-qb', 'main'], { cwd: tpl, env: cleanTemplateGitEnv });
    execFileSync('git', ['config', 'user.name', user.name], { cwd: tpl, env: cleanTemplateGitEnv });
    execFileSync('git', ['config', 'user.email', user.email], { cwd: tpl, env: cleanTemplateGitEnv });
    emptyMainGitTemplate = join(tpl, '.git');
  }
  mkdirSync(targetRepoDir, { recursive: true });
  if (emptyMainGitTemplate !== undefined && user.name === 'Test User' && user.email === 'test@example.com') {
    copyTemplateDirSync(emptyMainGitTemplate, join(targetRepoDir, '.git'));
    return;
  }
  execFileSync('git', ['init', '--template=', '-qb', 'main'], { cwd: targetRepoDir, env: cleanTemplateGitEnv });
  execFileSync('git', ['config', 'user.name', user.name], { cwd: targetRepoDir, env: cleanTemplateGitEnv });
  execFileSync('git', ['config', 'user.email', user.email], { cwd: targetRepoDir, env: cleanTemplateGitEnv });
}

export function initCommittedGitRepo(
  targetRepoDir: string,
  files: Readonly<Record<string, string>>,
  commitMessage = 'init',
): void {
  const key = JSON.stringify([commitMessage, Object.entries(files).sort(([a], [b]) => a.localeCompare(b))]);
  if (seenCommittedRepoKeys.has(key)) {
    let tpl = committedRepoTemplates.get(key);
    if (tpl === undefined && committedRepoTemplates.size < 16) {
      const tplDir = join(ensureTemplateRoot(), `committed-${committedRepoTemplates.size}`);
      tpl = tplDir;
      initEmptyMainGitRepo(tplDir);
      for (const [rel, content] of Object.entries(files)) {
        const abs = join(tplDir, rel);
        mkdirSync(dirname(abs), { recursive: true });
        writeFileSync(abs, content);
      }
      const committed = withAmbientEnv(cleanTemplateGitEnv, () =>
        tryCommitAllLooseSync(tplDir, { message: commitMessage, allowEmpty: Object.keys(files).length === 0 }));
      if (committed === undefined) {
        if (Object.keys(files).length > 0) {
          execFileSync('git', ['add', '.'], { cwd: tplDir, env: cleanTemplateGitEnv });
          execFileSync('git', ['commit', '-qm', commitMessage], { cwd: tplDir, env: cleanTemplateGitEnv });
        } else {
          execFileSync('git', ['commit', '--allow-empty', '-qm', commitMessage], { cwd: tplDir, env: cleanTemplateGitEnv });
        }
      }
      committedRepoTemplates.set(key, tplDir);
    }
    if (tpl !== undefined) {
      copyTemplateDirSync(tpl, targetRepoDir);
      return;
    }
  } else {
    seenCommittedRepoKeys.add(key);
  }
  initEmptyMainGitRepo(targetRepoDir);
  for (const [rel, content] of Object.entries(files)) {
    const abs = join(targetRepoDir, rel);
    mkdirSync(dirname(abs), { recursive: true });
    writeFileSync(abs, content);
  }
  const fastCommitted = withAmbientEnv(cleanTemplateGitEnv, () =>
    tryCommitAllLooseSync(targetRepoDir, { message: commitMessage, allowEmpty: Object.keys(files).length === 0 }));
  if (fastCommitted !== undefined) {
    return;
  }
  if (Object.keys(files).length > 0) {
    execFileSync('git', ['add', '.'], { cwd: targetRepoDir, env: cleanTemplateGitEnv });
    execFileSync('git', ['commit', '-qm', commitMessage], { cwd: targetRepoDir, env: cleanTemplateGitEnv });
  } else {
    execFileSync('git', ['commit', '--allow-empty', '-qm', commitMessage], { cwd: targetRepoDir, env: cleanTemplateGitEnv });
  }
}

export interface CliRunResult {
  readonly code: number;
  readonly status: number;
  readonly stdout: string;
  readonly stderr: string;
}

function isObjectRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

async function* singleChunkStream(text: string): AsyncGenerator<string> {
  yield text;
}

export async function runCliInProcess(
  argv: readonly string[],
  options: {
    readonly cwd?: string;
    readonly env?: NodeJS.ProcessEnv;
    readonly input?: string;
    readonly timeoutMs?: number;
  } = {},
): Promise<CliRunResult> {
  if (options.env?.NODE_OPTIONS) {
    try {
      const subprocessPromise = execFileAsync(
        process.execPath,
        [cliEntrypoint, ...argv],
        {
          cwd: options.cwd,
          env: options.env,
          timeout: options.timeoutMs ?? 60_000,
          maxBuffer: 16 * 1024 * 1024,
        },
      );
      if (options.input !== undefined && subprocessPromise.child.stdin !== null) {
        subprocessPromise.child.stdin.end(options.input);
      }
      const { stdout, stderr } = await subprocessPromise;
      return { code: 0, status: 0, stdout, stderr };
    } catch (error) {
      const code = isObjectRecord(error) && typeof error.code === 'number' ? error.code : 1;
      const stdout = isObjectRecord(error) && typeof error.stdout === 'string' ? error.stdout : '';
      const stderr = isObjectRecord(error) && typeof error.stderr === 'string' ? error.stderr : '';
      return { code, status: code, stdout, stderr };
    }
  }
  let stdout = '';
  let stderr = '';
  const execute = () => runCli(argv, {
    ...(options.cwd === undefined ? {} : { cwd: options.cwd }),
    ...(options.env === undefined ? {} : { env: options.env }),
    ...(options.input === undefined ? {} : { stdin: singleChunkStream(options.input) }),
    stdout: { write: (chunk: string) => { stdout += chunk; return true; } },
    stderr: { write: (chunk: string) => { stderr += chunk; return true; } },
  });
  const code = options.env !== undefined ? await withAmbientEnv(options.env, execute) : await execute();
  return { code, status: code, stdout, stderr };
}
