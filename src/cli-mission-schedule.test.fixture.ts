import { missionTestBinary } from './mission-exercise.test.fixture.js';

import { initCommittedGitRepo, runCliInProcess } from './cli-test-runner.test.fixture.js';

import assert from 'node:assert/strict';

import { execFileSync } from 'node:child_process';

import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';

import { tmpdir } from 'node:os';

import { delimiter, dirname, join } from 'node:path';

import type { TestContext } from 'node:test';

import type { AgentJobSpec } from './core/agent-router.js';

import { ensureDir, resolveCacheRoot } from './core/cache.js';

import { tryExecGitSyncInProcess } from './core/git.js';

import type { MissionReport } from './runners/mission.js';

export const posixOnly = { skip: process.platform === 'win32', timeout: 120_000 };

const builder = `#!/bin/sh
set -eu
task=''
id=''
while IFS= read -r line || [ -n "$line" ]; do
  case "$line" in
    'Task: '*)
      if [ -z "$task" ]; then task="\${line#Task: }"; fi
      ;;
    'Implement job '*)
      if [ -z "$id" ]; then
        rest="\${line#Implement job }"
        id="\${rest%% *}"
      fi
      ;;
  esac
done
log="$FIXTURE_EVENTS"
pair_log="$log.pair"
printf 'start %s\\n' "$id" >> "$log"
case "$task" in
  *PAIR*)
    printf '%s\\n' "$id" >> "$pair_log"
    tries=0
    while :; do
      uniq_count=0
      seen_ids=' '
      while IFS= read -r pid || [ -n "$pid" ]; do
        [ -n "$pid" ] || continue
        case "$seen_ids" in
          *" $pid "*) ;;
          *) seen_ids="$seen_ids$pid "; uniq_count=$((uniq_count + 1)) ;;
        esac
      done < "$pair_log"
      [ "$uniq_count" -ge 2 ] && break
      tries=$((tries + 1))
      if [ "$tries" -gt 1500 ]; then exit 3; fi
      sleep 0.02
    done
    ;;
esac
case "$task" in
  *WAIT*) sleep 0.08 ;;
esac
for step in $task; do
  action="\${step%%=*}"
  value="\${step#*=}"
  if [ "$action" = "$step" ]; then continue; fi
  case "$action" in
    write)
      case "$value" in
        *:*) file="\${value%%:*}"; lines="\${value#*:}" ;;
        *) file="$value"; lines=1 ;;
      esac
      case "$file" in
        */*) mkdir -p "\${file%/*}" ;;
      esac
      if [ "$lines" -eq 1 ]; then
        printf 'changed\\n' > "$file"
      else
        awk -v n="$lines" 'BEGIN { for (i = 0; i < n; i++) print "changed" }' > "$file"
      fi
      ;;
    binary)
      printf '\\000\\012\\000\\012' > "$value"
      ;;
    move)
      src="\${value%%:*}"
      dst="\${value#*:}"
      git mv "$src" "$dst"
      ;;
    remove)
      git rm -q "$value"
      ;;
  esac
done
printf 'end %s\\n' "$id" >> "$log"
`;

const verifier = `#!/bin/sh
id=''
reject=0
while IFS= read -r line || [ -n "$line" ]; do
  case "$line" in
    'Independently review job '*)
      if [ -z "$id" ]; then
        rest="\${line#Independently review job }"
        id="\${rest%% *}"
      fi
      ;;
    'Task: '*REJECT*)
      reject=1
      ;;
  esac
done
printf '%s\\n' "$id" >> "$FIXTURE_LOG"
if [ "$reject" -eq 1 ]; then
  printf '%s' '{"verdict":"reject","summary":"Rejected","blockingReasons":["fixture rejection"]}'
else
  printf '%s' '{"verdict":"approve","summary":"Approved"}'
fi
`;

let sharedScheduleBinDir: string | undefined;

function ensureSharedScheduleShims(): string {
  if (sharedScheduleBinDir !== undefined) return sharedScheduleBinDir;
  const dir = mkdtempSync(join(tmpdir(), 'svega-sched-shims-'));
  process.once('exit', () => {
    try { rmSync(dir, { recursive: true, force: true }); } catch {}
  });
  writeFileSync(join(dir, 'claude'), builder, { mode: 0o755 });
  writeFileSync(join(dir, 'codex'), verifier, { mode: 0o755 });
  writeFileSync(join(dir, 'gh'), '#!/bin/sh\nexit 1\n', { mode: 0o755 });
  sharedScheduleBinDir = dir;
  return dir;
}

export async function setup(t: TestContext) {
  const cacheRoot = resolveCacheRoot();
  await ensureDir(cacheRoot);
  const root = realpathSync(mkdtempSync(join(cacheRoot, 'mission-schedule-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const repo = join(root, 'repo');
  const home = join(root, 'home');
  const bin = join(root, 'bin');
  const configDir = join(home, '.config', 'svega');
  const log = join(root, 'reviews.log');
  const builds = join(root, 'events.log');
  for (const dir of [repo, bin, configDir]) mkdirSync(dir, { recursive: true });
  writeFileSync(join(configDir, 'agents.json'), JSON.stringify({
    version: 1,
    targets: [{ id: 'cheap', harness: 'claude' }, { id: 'strong', harness: 'codex' }],
    strategy: { kind: 'fixed', target: 'cheap' },
  }));
  const sharedBin = ensureSharedScheduleShims();
  symlinkSync(join(sharedBin, 'claude'), join(bin, 'claude'));
  symlinkSync(join(sharedBin, 'codex'), join(bin, 'codex'));
  symlinkSync(join(sharedBin, 'gh'), join(bin, 'gh'));
  const env = {
    PATH: [bin, dirname(process.execPath), '/usr/bin', '/bin'].join(delimiter),
    HOME: home, XDG_CONFIG_HOME: dirname(configDir), XDG_CACHE_HOME: join(home, '.cache'),
    SVEGA_CACHE_DIR: join(root, 'cache'), TMPDIR: root, FIXTURE_LOG: log, FIXTURE_EVENTS: builds,
    GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null',
  };
  const git = (...args: string[]) => {
    const fast = tryExecGitSyncInProcess(repo, args, env);
    if (fast !== undefined) return fast.trim();
    return execFileSync('git', args, { cwd: repo, env, encoding: 'utf8' }).trim();
  };
  initCommittedGitRepo(repo, { 'keep.txt': 'keep\n' }, 'init');

  const run = async (...args: string[]) => runCliInProcess(
    [...args, '--cwd', repo, '--home', home],
    { cwd: repo, env, timeoutMs: 110_000 },
  );
  const proof = missionTestBinary(root);
  const manifest = join(root, 'jobs.json');
  const runJobs = async (jobs: readonly AgentJobSpec[], ...args: string[]) => {
    writeFileSync(manifest, JSON.stringify(jobs));
    const result = await run('job-run', 'run', '--jobs', manifest, '--builder', 'cheap', '--verifier', 'strong',
      '--max-fix-rounds', '0', '--test-mode', 'unit', '--svega-bin', proof, '--json', ...args);
    assert.ok(result.stdout, result.stderr);
    const report: MissionReport = JSON.parse(result.stdout);
    for (const { attempts } of report.jobs) {
      for (const { gate } of attempts) {
        const test = gate?.checks.find(({ id }) => id === 'test');
        if (gate?.status !== 'pass') continue;
        assert.equal(test?.status, 'pass', JSON.stringify(gate));
        assert.equal(test?.command?.command, proof);
        assert.match(test?.stdout ?? '', /^ok 1 - Built-in test ran$/m);
      }
    }
    return { code: result.status, jobs: report.jobs };
  };
  const planWaves = async (jobs: readonly AgentJobSpec[]) => {
    writeFileSync(manifest, JSON.stringify(jobs.map(({ id, ownedPaths, dependsOn, features, resources }) => ({
      id, ownedPaths: ownedPaths ?? [], ...(dependsOn === undefined ? {} : { dependsOn }),
      ...(features === undefined ? {} : { features }), ...(resources === undefined ? {} : { resources }),
    }))));
    const result = await run('task', 'plan-waves', '--tasks', manifest, '--json');
    assert.equal(result.status, 0, result.stderr);
    const parsed: unknown = JSON.parse(result.stdout);
    assert.ok(typeof parsed === 'object' && parsed !== null && 'waves' in parsed && Array.isArray(parsed.waves));
    return (parsed.waves as unknown[]).map((wave: unknown) => {
      assert.ok(typeof wave === 'object' && wave !== null && 'tasks' in wave && Array.isArray(wave.tasks));
      return (wave.tasks as unknown[]).map((task: unknown) => {
        assert.ok(typeof task === 'object' && task !== null && 'id' in task && typeof task.id === 'string');
        return task.id;
      });
    });
  };
  const jobRun = async (jobs: readonly AgentJobSpec[], ...args: string[]) => {
    const { code, jobs: outcomes } = await runJobs(jobs, ...args);
    return { code, jobs: outcomes.map(({ jobId, verdict, blockingReasons }) => [jobId, verdict, blockingReasons]) };
  };
  const reviews = () => readFileSync(log, 'utf8').trim().split('\n');
  const events = () => existsSync(builds) ? readFileSync(builds, 'utf8').trim().split('\n') : [];
  const dispatchWaves = () => {
    const waves: string[][] = [];
    let active = new Set<string>();
    let wave: string[] = [];
    for (const event of events()) {
      const [action, id] = event.split(' ');
      assert.ok(id);
      if (action === 'start') {
        if (active.size === 0) wave = [];
        active.add(id);
        wave.push(id);
      } else {
        assert.equal(action, 'end');
        assert.ok(active.delete(id), event);
        if (active.size === 0) waves.push(wave.sort());
      }
    }
    assert.equal(active.size, 0);
    return waves;
  };
  const assertParity = async (jobs: readonly AgentJobSpec[], expected: readonly (readonly string[])[]) => {
    assert.deepEqual(await planWaves(jobs), expected);
    const { code } = await runJobs(jobs, '--parallel', '2');
    assert.equal(code, 0);
    assert.deepEqual(dispatchWaves(), expected.map((wave) => [...wave].sort()));
  };
  return { root, repo, git, jobRun, runJobs, reviews, events, dispatchWaves, assertParity, run, manifest, proof, cache: env.SVEGA_CACHE_DIR };
}

export function job(id: string, prompt: string, ownedPaths?: readonly string[]): AgentJobSpec {
  return { id, role: 'implement', prompt, ...(ownedPaths === undefined ? {} : { ownedPaths }) };
}

export const outside = (file: string) => ['escalate', ['Mission scope budget exceeded', `${file}: not-allowed`]];
