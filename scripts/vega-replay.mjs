import { execFileSync, spawnSync } from 'node:child_process';
import { lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { homedir } from 'node:os';
import { basename, dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const defaultRepoRoot = fileURLToPath(new URL('..', import.meta.url));
let cachedTs;
function loadTs() {
  cachedTs ??= createRequire(import.meta.url)('typescript');
  return cachedTs;
}

const testCases = [
  {
    pr: 63,
    fixPr: 75,
    name: 'post-merge-watch',
    oldRevision: '700b60219bf24a860d40d3a3fe0b9e2bcbe60a36',
    fixedRevision: '20d5c2b87e2944a8a5427e334488924e6dc320bf',
  },
  {
    pr: 50,
    fixPr: 76,
    name: 'task-wave-planner',
    oldRevision: '0ac8fdb7fb2b0d59fd5d3269aa6d22974eb02981',
    fixedRevision: '26d27e4c1b84f11bbffc4e6471998987820c2836',
  },
  {
    pr: 53,
    fixPr: 78,
    name: 'routing-economics',
    oldRevision: '7710491b5d2252ee5528acaa222ea32ead9cfe09',
    fixedRevision: 'a35d425d4a026beadaec1a26db84ebb59373fe8d',
  },
];

function git(args, root = defaultRepoRoot, env = process.env) {
  return execFileSync('git', args, {
    cwd: root,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...env, GIT_NO_LAZY_FETCH: '1', GIT_NO_REPLACE_OBJECTS: '1' },
  });
}

function realTarget(path) {
  try {
    return realpathSync(path);
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    return join(realTarget(dirname(path)), relative(dirname(path), path));
  }
}

function tryInspectRepoPure(startDir, env) {
  if (
    env.GIT_DIR || env.GIT_WORK_TREE || env.GIT_COMMON_DIR
    || env.GIT_OBJECT_DIRECTORY || env.GIT_ALTERNATE_OBJECT_DIRECTORIES
    || env.GIT_CONFIG_PARAMETERS || (env.GIT_CONFIG_COUNT && env.GIT_CONFIG_COUNT !== '0')
  ) {
    return undefined;
  }
  let cur;
  try {
    cur = realpathSync(startDir);
  } catch {
    return undefined;
  }
  let gitDir;
  for (;;) {
    const dotGit = join(cur, '.git');
    const st = statSync(dotGit, { throwIfNoEntry: false });
    if (st !== undefined) {
      if (st.isDirectory()) {
        if (!statSync(join(dotGit, 'HEAD'), { throwIfNoEntry: false })?.isFile()) return undefined;
        gitDir = realpathSync(dotGit);
        break;
      }
      if (st.isFile()) {
        const raw = readFileSync(dotGit, 'utf8');
        const match = /^gitdir:\s*(.+?)\r?\n?$/.exec(raw);
        if (!match) return undefined;
        const target = resolve(cur, match[1]);
        if (!statSync(join(target, 'HEAD'), { throwIfNoEntry: false })?.isFile()) return undefined;
        gitDir = realpathSync(target);
        break;
      }
      return undefined;
    }
    if (lstatSync(dotGit, { throwIfNoEntry: false }) !== undefined) return undefined;
    const parent = dirname(cur);
    if (parent === cur) return undefined;
    cur = parent;
  }

  const commondirFile = join(gitDir, 'commondir');
  let commonDir = gitDir;
  if (statSync(commondirFile, { throwIfNoEntry: false })?.isFile()) {
    const rel = readFileSync(commondirFile, 'utf8').replace(/\r?\n$/, '');
    if (!rel) return undefined;
    try {
      commonDir = realpathSync(resolve(gitDir, rel));
    } catch {
      return undefined;
    }
  }
  const configPath = join(commonDir, 'config');
  const objectsDir = join(commonDir, 'objects');
  if (
    !statSync(configPath, { throwIfNoEntry: false })?.isFile()
    || !statSync(objectsDir, { throwIfNoEntry: false })?.isDirectory()
  ) {
    return undefined;
  }
  const cfg = readFileSync(configPath, 'utf8');
  if (/\[(?:include|includeIf)\b/i.test(cfg)) return undefined;
  let inCore = false;
  let isBare = false;
  let configuredWorktree;
  for (const rawLine of cfg.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#') || line.startsWith(';')) continue;
    const sec = /^\[([^\]]+)\]$/.exec(line);
    if (sec) {
      inCore = /^core$/i.test(sec[1].trim());
      continue;
    }
    if (inCore) {
      const bareMatch = /^bare\s*=\s*(true|false)$/i.exec(line);
      if (bareMatch) {
        isBare = bareMatch[1].toLowerCase() === 'true';
        continue;
      }
      if (/^worktree\s*=/i.test(line)) {
        const val = line.slice(line.indexOf('=') + 1).trim();
        if (!val || /["\\;#]/.test(val)) return undefined;
        configuredWorktree = resolve(commonDir, val);
      }
    }
  }
  const primaryWorktree = configuredWorktree !== undefined
    ? configuredWorktree
    : isBare
      ? commonDir
      : basename(commonDir) === '.git'
        ? dirname(commonDir)
        : commonDir;
  const worktrees = [primaryWorktree];
  const wtBase = join(commonDir, 'worktrees');
  if (statSync(wtBase, { throwIfNoEntry: false })?.isDirectory()) {
    for (const entry of readdirSync(wtBase, { withFileTypes: true })) {
      if (!entry.isDirectory()) return undefined;
      const gitdirFile = join(wtBase, entry.name, 'gitdir');
      if (!statSync(gitdirFile, { throwIfNoEntry: false })?.isFile()) return undefined;
      const gitdirTarget = readFileSync(gitdirFile, 'utf8').replace(/\r?\n$/, '');
      if (!gitdirTarget) return undefined;
      worktrees.push(dirname(resolve(join(wtBase, entry.name), gitdirTarget)));
    }
  }
  const hasAlternates = statSync(join(objectsDir, 'info', 'alternates'), { throwIfNoEntry: false }) !== undefined;
  const packDir = join(objectsDir, 'pack');
  const hasPacks = statSync(packDir, { throwIfNoEntry: false })?.isDirectory() === true
    && readdirSync(packDir).some((name) => name.endsWith('.pack'));
  return {
    roots: [startDir, commonDir, ...worktrees],
    pureLooseObjectsDir: !hasAlternates && !hasPacks ? objectsDir : undefined,
  };
}

function hasObject(object, root, env, inspected) {
  const oid = /^([0-9a-f]{40}):/.exec(object)?.[1];
  if (oid !== undefined && inspected?.pureLooseObjectsDir !== undefined) {
    if (!statSync(join(inspected.pureLooseObjectsDir, oid.slice(0, 2), oid.slice(2)), { throwIfNoEntry: false })?.isFile()) {
      return false;
    }
  }
  try {
    git(['cat-file', '-e', object], root, env);
    return true;
  } catch {
    return false;
  }
}

function repositoryRoots(root, env, inspected) {
  if (inspected !== undefined) return inspected.roots;
  const worktrees = git(['worktree', 'list', '--porcelain', '-z'], root, env)
    .split('\0')
    .filter((field) => field.startsWith('worktree '))
    .map((field) => field.slice('worktree '.length));
  const commonDir = git(['rev-parse', '--path-format=absolute', '--git-common-dir'], root, env).replace(/\n$/, '');
  return [root, commonDir, ...worktrees];
}

function fileIdentity(path) {
  const stats = statSync(path, { bigint: true, throwIfNoEntry: false });
  return stats && `${stats.dev}:${stats.ino}`;
}

function isInsideRepo(path, root, env, inspected) {
  const roots = new Set(repositoryRoots(root, env, inspected).map(fileIdentity).filter(Boolean));
  for (let current = path; ; current = dirname(current)) {
    if (roots.has(fileIdentity(current))) return true;
    if (current === dirname(current)) return false;
  }
}

function createScratch(root, cwd, env, inspected) {
  const cacheDir = env.SVEGA_CACHE_DIR
    || join(env.XDG_CACHE_HOME || join(env.HOME || homedir(), '.cache'), 'svega');
  const target = realTarget(resolve(cwd, cacheDir, 'replay'));
  if (isInsideRepo(target, root, env, inspected)) {
    throw new Error('The cache directory must be outside the repository.');
  }
  mkdirSync(target, { recursive: true });
  return mkdtempSync(join(target, 'run-'));
}

function runSpec(scratch, name, implementation, spec, root, env) {
  const cwd = mkdtempSync(join(scratch, `${name}-`));
  writeFileSync(join(cwd, 'package.json'), JSON.stringify({ type: 'module' }));
  const ts = loadTs();
  for (const [object, stem] of [[implementation, name], [spec, `${name}.test`]]) {
    const output = ts.transpileModule(git(['cat-file', 'blob', object], root, env), {
      compilerOptions: { target: ts.ScriptTarget.ES2023, module: ts.ModuleKind.ESNext },
    });
    writeFileSync(join(cwd, `${stem}.js`), output.outputText);
  }
  const childEnv = { ...env };
  delete childEnv.NODE_TEST_CONTEXT;
  const run = spawnSync(process.execPath, ['--test', '--test-reporter=tap', `${name}.test.js`], {
    cwd,
    env: childEnv,
    encoding: 'utf8',
    timeout: 60_000,
  });
  const count = (label) => {
    const match = run.stdout.match(new RegExp(`^# ${label} (\\d+)$`, 'm'));
    if (!match) throw new Error(`The ${name} test run reported no ${label} count.`);
    return Number(match[1]);
  };
  const failed = [...run.stdout.matchAll(/^not ok \d+ - (.*)$/gm)].map((match) => match[1]);
  return {
    exitCode: run.status,
    tests: count('tests'),
    pass: count('pass'),
    fail: count('fail'),
    assertionFailures: run.stdout.match(/^ +code: 'ERR_ASSERTION'$/gm)?.length ?? 0,
    failed,
  };
}

function replay(scratch, { pr, fixPr, name, oldRevision, fixedRevision }, root, env, inspected) {
  const identity = { pr, fixPr, name, oldRevision, fixedRevision };
  const oldImplementation = `${oldRevision}:src/core/${name}.ts`;
  const fixedImplementation = `${fixedRevision}:src/core/${name}.ts`;
  const fixedSpec = `${fixedRevision}:src/core/${name}.test.ts`;
  const missing = [oldImplementation, fixedImplementation, fixedSpec].filter((object) => !hasObject(object, root, env, inspected));
  if (missing.length > 0) return { ...identity, status: 'missing', missing };

  const before = runSpec(scratch, name, oldImplementation, fixedSpec, root, env);
  const after = runSpec(scratch, name, fixedImplementation, fixedSpec, root, env);
  const failsOnBehavior = before.exitCode === 1
    && before.tests === after.tests
    && before.fail > 0
    && before.assertionFailures === before.fail;
  const passes = after.exitCode === 0 && after.tests > 0 && after.pass === after.tests;
  return { ...identity, status: failsOnBehavior && passes ? 'reproduced' : 'not-reproduced', before, after };
}

function main(root, cwd, env, argv) {
  if (argv.length > 0) throw new Error('vega-replay takes no arguments.');
  const inspected = tryInspectRepoPure(root, env);
  if (inspected === undefined) git(['rev-parse', '--git-dir'], root, env);
  const scratch = createScratch(root, cwd, env, inspected);
  try {
    const cases = testCases.map((testCase) => replay(scratch, testCase, root, env, inspected));
    if (cases.some((item) => item.status === 'missing')) return { status: 'missing', exitCode: 2, cases };
    const reproduced = cases.every((item) => item.status === 'reproduced');
    return { status: reproduced ? 'ok' : 'failed', exitCode: reproduced ? 0 : 1, cases };
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

export function runVegaReplay(options = {}) {
  const root = options.repoRoot ? resolve(options.repoRoot) : defaultRepoRoot;
  const cwd = options.cwd ? resolve(options.cwd) : (options.repoRoot ? root : process.cwd());
  const env = options.env ?? process.env;
  const argv = options.argv ?? process.argv.slice(2);
  let report;
  try {
    report = main(root, cwd, env, argv);
  } catch (error) {
    report = { status: 'error', exitCode: 1, error: error instanceof Error ? error.message : String(error) };
  }
  const { exitCode, ...body } = report;
  return { exitCode, report: { schemaVersion: 1, ...body } };
}

if (process.argv[1] && realTarget(resolve(process.argv[1])) === realTarget(fileURLToPath(import.meta.url))) {
  const { exitCode, report } = runVegaReplay();
  process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
  process.exitCode = exitCode;
}
