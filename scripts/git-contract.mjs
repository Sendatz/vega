import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const scriptPath = fileURLToPath(import.meta.url);
const fixtureOnlyCommands = [
  ['checkout', 'side'],
  ['switch', 'side'],
  ['restore', 'app.txt'],
  ['merge', 'side'],
  ['mv', 'app.txt', 'moved.txt'],
  ['cherry-pick', 'side'],
  ['rm', 'app.txt'],
  ['clean', '-fd'],
  ['reset', '--hard'],
  ['rebase', 'side'],
];

export function checkInstalledGit(temp, packageRoot) {
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^(?:GIT_.*|SVEGA_NATIVE_GIT)$/i.test(key)));
  execFileSync(process.execPath, [scriptPath, temp, packageRoot], { env, stdio: 'inherit' });
}

async function compareInstalledGit(temp, packageRoot) {
  const dist = join(packageRoot, 'dist');
  const testFiles = readdirSync(dist, { recursive: true }).filter((name) => /\.test\./.test(name));
  assert.deepEqual(testFiles, [], 'Installed package must not contain test files');
  const { resolvedInitialSystemGitPath, tryExecGitResultInProcess, tryExecGitSyncInProcess } = await import(pathToFileURL(join(dist, 'core', 'git.js')).href);
  const gitPath = resolvedInitialSystemGitPath();
  assert.ok(gitPath, 'Git must be available on PATH');

  const root = mkdtempSync(join(realpathSync(temp), 'git-contract-'));
  try {
    const home = join(root, 'home');
    mkdirSync(home);
    const env = {
      ...process.env,
      HOME: home,
      XDG_CONFIG_HOME: join(home, '.config'),
      GIT_CONFIG_NOSYSTEM: '1',
      GIT_CONFIG_GLOBAL: '/dev/null',
      GIT_ATTR_NOSYSTEM: '1',
    };
    const dates = { GIT_AUTHOR_DATE: '2024-01-01T00:00:00Z', GIT_COMMITTER_DATE: '2024-01-01T00:00:00Z' };
    const native = (cwd, args) => execFileSync(gitPath, ['-c', 'core.hooksPath=/dev/null', ...args], {
      cwd, env: { ...env, ...dates }, encoding: 'utf8',
    });
    const fast = (cwd, args) => {
      const output = tryExecGitSyncInProcess(cwd, args, env);
      assert.notEqual(output, undefined, `Installed fast path did not run: git ${args.join(' ')}`);
      return output;
    };
    assert.match(native(root, ['--version']), /^git version /);

    const createHistory = (name) => {
      const repo = join(root, name);
      mkdirSync(repo);
      native(repo, ['init', '-q', '--template=', '-b', 'main']);
      const commit = (content, message) => {
        writeFileSync(join(repo, 'app.txt'), content);
        native(repo, ['add', 'app.txt']);
        native(repo, ['-c', 'user.name=Smoke Test', '-c', 'user.email=smoke@example.test', 'commit', '-q', '-m', message]);
      };
      commit('one\n', 'first');
      native(repo, ['branch', 'side']);
      commit('two\n', 'second');
      return repo;
    };
    const expected = createHistory('native');
    const actual = createHistory('installed');
    for (const args of [['rev-parse', 'HEAD'], ['merge-base', 'main', 'side'], ['status', '--porcelain']]) {
      assert.equal(fast(actual, args), native(actual, args), `git ${args.join(' ')} must match Git`);
    }

    const head = ['rev-parse', 'HEAD'];
    assert.deepEqual(
      tryExecGitResultInProcess(actual, head, env),
      { exitCode: 0, stdout: native(actual, head), stderr: '' },
      'Installed production entry must handle git rev-parse HEAD',
    );
    for (const args of fixtureOnlyCommands) {
      assert.equal(
        tryExecGitResultInProcess(actual, args, env), undefined,
        `Installed production entry must decline: git ${args.join(' ')}`,
      );
    }

    for (const repo of [expected, actual]) {
      mkdirSync(join(repo, 'docs'));
      writeFileSync(join(repo, 'app.txt'), 'three\n');
      writeFileSync(join(repo, 'docs', 'guide.txt'), 'guide\n');
    }
    const add = ['add', 'app.txt', 'docs/guide.txt'];
    assert.equal(fast(actual, add), native(expected, add));
    for (const args of [['ls-files', '--stage'], ['status', '--porcelain']]) {
      assert.equal(native(actual, args), native(expected, args), `Staged result must match Git: ${args.join(' ')}`);
    }
  } finally {
    rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
  }
}

if (process.argv[1] === scriptPath) {
  const [temp, packageRoot] = process.argv.slice(2);
  assert.ok(temp && packageRoot, 'git-contract requires the temporary directory and the installed package');
  await compareInstalledGit(temp, packageRoot);
}
