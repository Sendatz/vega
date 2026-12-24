import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { basename, delimiter, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import ts from 'typescript';

const prNumber = 90;
const mergeSha = 'a'.repeat(40);
const repoName = 'fixture/repo';
const commitEndpoint = `repos/${repoName}/commits/${mergeSha}`;
const parentsProjection = '{sha,parents:[.parents[].sha]}';
const checkRunsEndpoint = `${commitEndpoint}/check-runs?filter=latest&per_page=100`;
const checkRunsProjection = '{total_count,check_runs:[.check_runs[] | {id,head_sha,name,status,conclusion,details_url}]}';
const completed = (name, conclusion) => ({ name, status: 'completed', conclusion });
const build = completed('build', 'success');
const expectBuild = ['--expected-check', 'build'];
const scenarios = [
  { id: 'healthy', checks: [build], flags: expectBuild },
  { id: 'completed-null-conclusion-63', checks: [completed('build', null)], flags: expectBuild },
  { id: 'completed-unknown-conclusion-63', checks: [completed('build', 'unknown')], flags: expectBuild },
  { id: 'required-failure', checks: [completed('build', 'failure')], flags: expectBuild },
  { id: 'missing-expected', checks: [completed('lint', 'success')], flags: expectBuild },
  { id: 'publish-only-90', checks: [build, completed('publish', 'failure')], flags: [...expectBuild, '--release-check', 'publish'] },
];

function requiredEnv(name) {
  const value = process.env[name];
  if (!value) throw new Error(`${name} must be set`);
  return resolve(value);
}

function canonical(path) {
  try {
    return realpathSync(path);
  } catch (error) {
    if (error.code !== 'ENOENT' || dirname(path) === path) throw error;
    return join(canonical(dirname(path)), basename(path));
  }
}

function outside(root, path) {
  const target = canonical(path);
  const related = relative(root, target);
  if (related !== '..' && !related.startsWith(`..${sep}`) && !isAbsolute(related)) {
    throw new Error(`${path} must be outside SVEGA_REPO_ROOT`);
  }
  return target;
}

function compile(repo, candidate) {
  const source = join(repo, 'src');
  for (const entry of readdirSync(source, { recursive: true, withFileTypes: true })) {
    if (!entry.isFile() || !entry.name.endsWith('.ts') || /\.(?:test|d)\.ts$/.test(entry.name)) continue;
    const path = join(entry.parentPath, entry.name);
    const { outputText, diagnostics = [] } = ts.transpileModule(readFileSync(path, 'utf8'), {
      fileName: path,
      reportDiagnostics: true,
      compilerOptions: { target: ts.ScriptTarget.ES2023, module: ts.ModuleKind.ESNext, verbatimModuleSyntax: true },
    });
    if (diagnostics.length > 0) {
      throw new Error(`${path}: ${diagnostics.map((item) => ts.flattenDiagnosticMessageText(item.messageText, '\n')).join('; ')}`);
    }
    const output = join(candidate, 'dist', relative(source, path).replace(/\.ts$/, '.js'));
    mkdirSync(dirname(output), { recursive: true });
    writeFileSync(output, outputText);
  }
  const { name, version } = JSON.parse(readFileSync(join(repo, 'package.json'), 'utf8'));
  writeFileSync(join(candidate, 'package.json'), JSON.stringify({ name, version, type: 'module' }));
  const typescript = createRequire(import.meta.url).resolve('typescript/package.json');
  symlinkSync(dirname(dirname(typescript)), join(candidate, 'node_modules'), 'junction');
  return join(candidate, 'dist', 'cli.js');
}

function findOnPath(command) {
  for (const dir of (process.env.PATH ?? '').split(delimiter)) {
    try {
      return realpathSync(join(dir, command));
    } catch (error) {
      if (error.code !== 'ENOENT' && error.code !== 'ENOTDIR') throw error;
    }
  }
  throw new Error(`${command} was not found on PATH`);
}

const shellQuote = (value) => `'${value.replaceAll("'", "'\\''")}'`;

function fakeGh(bin, data, log) {
  const script = join(bin, 'gh.cjs');
  writeFileSync(script, `const fs = require('node:fs');
const args = process.argv.slice(2);
const { checks } = JSON.parse(fs.readFileSync(${JSON.stringify(data)}, 'utf8'));
fs.appendFileSync(${JSON.stringify(log)}, JSON.stringify(args) + '\\n');
const reject = () => { process.stderr.write('unexpected gh call: ' + args.join(' ')); process.exit(1); };
const views = {
  'pr view': { positionals: ['${prNumber}'], fields: { state: 'MERGED', mergeCommit: { oid: '${mergeSha}' }, baseRefName: 'main', changedFiles: 1 } },
  'repo view': { positionals: [], fields: { nameWithOwner: '${repoName}' } },
};
const view = views[args.slice(0, 2).join(' ')];
if (view) {
  const rest = args.slice(2);
  const jsonAt = rest.indexOf('--json');
  if (jsonAt < 0) reject();
  const requested = (rest.splice(jsonAt, 2)[1] ?? '').split(',');
  const exact = JSON.stringify(rest) === JSON.stringify(view.positionals);
  if (!exact || !requested.every((field) => Object.hasOwn(view.fields, field))) reject();
  process.stdout.write(JSON.stringify(Object.fromEntries(requested.map((field) => [field, view.fields[field]]))));
} else {
  const call = JSON.stringify(args);
  const page = { total_count: checks.length, check_runs: checks.map((check, index) => ({ id: index + 1, head_sha: '${mergeSha}', ...check, details_url: null })) };
  const commit = { sha: '${mergeSha}', parents: ['${'b'.repeat(40)}'] };
  if (call === JSON.stringify(['api', '--paginate', '${checkRunsEndpoint}', '--jq', '${checkRunsProjection}'])) process.stdout.write(JSON.stringify(page) + '\\n');
  else if (call === JSON.stringify(['api', '${commitEndpoint}', '--jq', '${parentsProjection}'])) process.stdout.write(JSON.stringify(commit) + '\\n');
  else reject();
}
`);
  writeFileSync(join(bin, 'gh'), `#!/bin/sh\nexec ${shellQuote(process.execPath)} ${shellQuote(script)} "$@"\n`, { mode: 0o755 });
}

function parseReport(stdout) {
  try {
    return JSON.parse(stdout);
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error;
    return undefined;
  }
}

function run(command, args, options) {
  const result = spawnSync(command, args, { ...options, encoding: 'utf8', timeout: 30_000 });
  if (result.error) throw result.error;
  return result;
}

function revertAdvice(verdict) {
  if (typeof verdict !== 'object' || verdict === null) return null;
  const { revertBranch, revertCommand } = verdict;
  if (revertBranch === undefined && revertCommand === undefined) return false;
  const valid = revertBranch === `svega/revert-pr-${prNumber}`
    && isDeepStrictEqual(revertCommand, ['git', 'revert', '--no-edit', mergeSha]);
  return valid ? true : null;
}

function observe(scratch, cli) {
  const [bin, home, repo] = ['bin', 'home', 'repo'].map((name) => join(scratch, name));
  for (const dir of [bin, home, repo]) mkdirSync(dir);
  symlinkSync(findOnPath('git'), join(bin, 'git'));
  const data = join(scratch, 'scenario.json');
  const log = join(scratch, 'gh.log');
  fakeGh(bin, data, log);
  const env = {
    PATH: bin,
    HOME: home,
    TMPDIR: scratch,
    XDG_CONFIG_HOME: join(home, '.config'),
    XDG_CACHE_HOME: join(home, '.cache'),
    SVEGA_CACHE_DIR: join(scratch, 'cache'),
    GIT_CONFIG_NOSYSTEM: '1',
  };
  const init = run('git', ['init', '-q', '-b', 'main'], { cwd: repo, env });
  if (init.status !== 0) throw new Error(`git init failed: ${init.stderr}`);
  return scenarios.map(({ id, checks, flags }) => {
    writeFileSync(data, JSON.stringify({ checks }));
    writeFileSync(log, '');
    const args = ['--cwd', repo, '--home', home, 'pr', 'watch-post-merge', String(prNumber), ...flags, '--json'];
    const { status, stdout, stderr } = run(process.execPath, [cli, ...args], { cwd: repo, env });
    const report = parseReport(stdout);
    const verdict = report?.verdict;
    return {
      id,
      checks,
      flags,
      observation: {
        exit: status,
        status: typeof verdict?.status === 'string' ? verdict.status : null,
        revertAdvice: revertAdvice(verdict),
      },
      stdout,
      stderr,
      ghCalls: readFileSync(log, 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line)),
    };
  });
}

function writeJson(path, value) {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, `${JSON.stringify(value, null, 2)}\n`);
}

const repo = realpathSync(requiredEnv('SVEGA_REPO_ROOT'));
const observedPath = outside(repo, requiredEnv('SVEGA_OBSERVED_JSON'));
const evidenceDir = outside(repo, requiredEnv('SVEGA_EVIDENCE_DIR'));
const workdir = outside(repo, requiredEnv('SVEGA_WORKDIR'));
outside(repo, tmpdir());
rmSync(observedPath, { force: true });
mkdirSync(workdir, { recursive: true });
const scratch = mkdtempSync(join(workdir, 'watch-post-merge-'));
try {
  const candidate = join(scratch, 'candidate');
  mkdirSync(candidate);
  const results = observe(scratch, compile(repo, candidate));
  writeJson(join(evidenceDir, 'watch-post-merge-scenarios.json'), results);
  writeJson(observedPath, { scenarios: Object.fromEntries(results.map(({ id, observation }) => [id, observation])) });
} finally {
  rmSync(scratch, { recursive: true, force: true });
}
