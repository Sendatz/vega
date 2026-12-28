import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { copyTemplateDirSync } from './core/cache.js';
import { tryCommitAllLooseSync, tryExecGitSyncInProcess } from './core/git.js';
import { withAmbientEnv } from './core/signing-env.js';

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

export function checkOutLinkCommit(repo: string, worktree: string, branch: string, commit: string): void {
  const git = (cwd: string, ...args: string[]): void => {
    if (tryExecGitSyncInProcess(cwd, args, cleanTemplateGitEnv) === undefined) {
      throw new Error(`Unsupported in-process git fixture command: git ${args.join(' ')}`);
    }
  };
  git(repo, 'worktree', 'add', '-q', '-b', branch, worktree, `${commit}~1`);
  git(worktree, 'update-ref', `refs/heads/${branch}`, commit);
  git(worktree, 'read-tree', commit);
}

export const hermeticGitEnv = {
  GIT_CONFIG_NOSYSTEM: '1',
  GIT_CONFIG_GLOBAL: '/dev/null',
  GIT_ATTR_NOSYSTEM: '1',
} as const;

const cleanTemplateGitEnv: NodeJS.ProcessEnv = {
  PATH: process.env.PATH,
  ...hermeticGitEnv,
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
    ['darwin', 'linux', 'win32'].includes(process.platform)
    && !/[\r\n]/.test(user.name)
    && !/[\r\n]/.test(user.email)
  ) {
    const dotGit = join(targetRepoDir, '.git');
    for (const sub of ['objects/pack', 'refs/heads', 'refs/tags']) {
      mkdirSync(join(dotGit, sub), { recursive: true });
    }
    writeFileSync(join(dotGit, 'HEAD'), 'ref: refs/heads/main\n');
    const darwinLines = process.platform === 'darwin' ? '\tignorecase = true\n\tprecomposeunicode = true\n' : process.platform === 'win32' ? '\tignorecase = true\n' : '';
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
