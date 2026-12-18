import { missionTestBinary } from './mission-exercise.test.fixture.js';
import { initCommittedGitRepo, runCliInProcess } from './cli-test-runner.test.fixture.js';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join } from 'node:path';
import test, { type TestContext } from 'node:test';
import type { AgentJobSpec } from './core/agent-router.js';
import { ensureDir, resolveCacheRoot } from './core/cache.js';
import { tryExecGitSyncInProcess } from './core/git.js';
import type { MissionReport } from './runners/mission.js';

const posixOnly = { skip: process.platform === 'win32', timeout: 120_000 };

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

async function setup(t: TestContext) {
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

function job(id: string, prompt: string, ownedPaths?: readonly string[]): AgentJobSpec {
  return { id, role: 'implement', prompt, ...(ownedPaths === undefined ? {} : { ownedPaths }) };
}

const outside = (file: string) => ['escalate', ['Mission scope budget exceeded', `${file}: not-allowed`]];

test('job-run orders dependencies without --parallel', posixOnly, async (t) => {
  const { jobRun, events, reviews } = await setup(t);
  const report = await jobRun([
    { ...job('child', 'write=child.txt'), dependsOn: ['parent'] },
    job('parent', 'write=parent.txt'),
  ]);

  assert.deepEqual(report, { code: 0, jobs: [['child', 'approve', []], ['parent', 'approve', []]] });
  assert.deepEqual(events(), ['start parent', 'end parent', 'start child', 'end child']);
  assert.deepEqual(reviews(), ['parent', 'child']);
});

test('plan-waves and job-run dispatch the same ordered dependency waves', posixOnly, async (t) => {
  const { assertParity } = await setup(t);
  await assertParity([
    { ...job('child', 'inspect'), dependsOn: ['parent'], ownedPaths: ['child.txt'] },
    job('parent', 'inspect', ['parent.txt']),
  ], [['parent'], ['child']]);
});

test('plan-waves and job-run dispatch the same path, feature, and resource waves', posixOnly, async (t) => {
  const paths = await setup(t);
  await paths.assertParity([
    job('directory', 'inspect', ['dir/']),
    job('descendant', 'inspect', ['dir/file.txt']),
  ], [['directory'], ['descendant']]);

  const folded = await setup(t);
  await folded.assertParity([
    job('upper', 'inspect', ['Café/']),
    job('lower', 'inspect', ['café/file.txt']),
  ], [['upper'], ['lower']]);

  const disjoint = await setup(t);
  await disjoint.assertParity([
    job('dir', 'inspect PAIR', ['dir/']),
    job('dir2', 'inspect PAIR', ['dir2/file.txt']),
  ], [['dir', 'dir2']]);

  const feature = await setup(t);
  await feature.assertParity([
    { ...job('feature-a', 'inspect', ['a.txt']), features: ['login'] },
    { ...job('feature-b', 'inspect', ['b.txt']), features: ['login'] },
  ], [['feature-a'], ['feature-b']]);

  const resource = await setup(t);
  await resource.assertParity([
    { ...job('resource-a', 'inspect', ['a.txt']), resources: ['db'] },
    { ...job('resource-b', 'inspect', ['b.txt']), resources: ['db'] },
  ], [['resource-a'], ['resource-b']]);
});

test('plan-waves and job-run account for both paths of a rename declaration', posixOnly, async (t) => {
  const { assertParity } = await setup(t);
  await assertParity([
    job('rename', 'inspect', ['old.txt', 'new.txt']),
    job('old-side', 'inspect PAIR', ['old.txt']),
    job('new-side', 'inspect PAIR', ['new.txt']),
  ], [['rename'], ['old-side', 'new-side']]);
});

test('job-run missing scope matches plan-waves with an explicit empty scope', posixOnly, async (t) => {
  const { assertParity } = await setup(t);
  await assertParity([job('unknown-scope', 'inspect'), job('other', 'inspect', ['other.txt'])], [['unknown-scope'], ['other']]);
});

test('job-run skips descendants of a failed dependency without --parallel', posixOnly, async (t) => {
  const { runJobs, events, reviews } = await setup(t);
  const report = await runJobs([
    { ...job('grandchild', 'write=grandchild.txt'), dependsOn: ['child'] },
    { ...job('child', 'write=child.txt'), dependsOn: ['parent'] },
    job('parent', 'write=parent.txt REJECT'),
    job('solo', 'write=solo.txt'),
  ]);

  assert.equal(report.code, 1);
  assert.deepEqual(report.jobs.map(({ jobId, verdict, attempts }) => [jobId, verdict, attempts.length]), [
    ['grandchild', 'escalate', 0], ['child', 'escalate', 0], ['parent', 'escalate', 1], ['solo', 'approve', 1],
  ]);
  assert.deepEqual(report.jobs.slice(0, 2).map(({ summary }) => summary),
    ['Skipped: dependency child did not pass', 'Skipped: dependency parent did not pass']);
  assert.deepEqual(events(), ['start parent', 'end parent', 'start solo', 'end solo']);
  assert.deepEqual(reviews(), ['parent', 'solo']);
});

test('job-run runs independent jobs together and never dispatches descendants of a failed job', posixOnly, async (t) => {
  const { runJobs, events, reviews } = await setup(t);
  const report = await runJobs([
    { ...job('grandchild', 'write=grandchild.txt', ['grandchild.txt']), dependsOn: ['child'] },
    { ...job('child', 'write=child.txt', ['child.txt']), dependsOn: ['parent'] },
    job('parent', 'write=parent.txt PAIR REJECT', ['parent.txt']),
    job('solo', 'write=solo.txt PAIR', ['solo.txt']),
  ], '--parallel', '2');

  assert.equal(report.code, 1);
  assert.deepEqual(report.jobs.map(({ jobId, verdict, attempts }) => [jobId, verdict, attempts.length]), [
    ['grandchild', 'escalate', 0], ['child', 'escalate', 0], ['parent', 'escalate', 1], ['solo', 'approve', 1],
  ]);
  assert.deepEqual(report.jobs.slice(0, 2).map(({ summary }) => summary),
    ['Skipped: dependency child did not pass', 'Skipped: dependency parent did not pass']);
  assert.deepEqual(events().slice(0, 2).sort(), ['start parent', 'start solo']);
  assert.deepEqual(events().slice(2).sort(), ['end parent', 'end solo']);
  assert.deepEqual(reviews().sort(), ['parent', 'solo']);
});

test('job-run serializes missing, empty or overlapping scopes and shared features or resources', posixOnly, async (t) => {
  const { jobRun, events } = await setup(t);
  const a = job('a', 'write=a.txt WAIT', ['a.txt']);
  const b = job('b', 'write=b.txt WAIT', ['b.txt']);
  const cases = [
    [job('a', 'write=a.txt WAIT'), job('b', 'write=b.txt WAIT')],
    [job('a', 'inspect WAIT', []), b],
    [job('a', 'write=dir/a.txt WAIT', ['dir/']), job('b', 'write=dir/b.txt WAIT', ['dir/b.txt'])],
    [{ ...a, features: ['login'] }, { ...b, features: ['login'] }],
    [{ ...a, resources: ['db'] }, { ...b, resources: ['db'] }],
  ];
  for (const jobs of cases) {
    const before = events().length;
    const report = await jobRun(jobs, '--parallel', '2');
    assert.equal(report.code, 0, JSON.stringify(report.jobs));
    assert.deepEqual(events().slice(before), ['start a', 'end a', 'start b', 'end b'], JSON.stringify(jobs));
  }
});

test('job-run rejects unusable or repeated run options before dispatch and keeps them off other actions', posixOnly, async (t) => {
  const { run, cache, manifest, events } = await setup(t);
  writeFileSync(manifest, JSON.stringify([job('a', 'write=a.txt')]));
  const rejects = async (message: RegExp, ...args: string[]) => {
    const result = await run('job-run', 'run', '--jobs', manifest, '--builder', 'cheap', '--verifier', 'strong', ...args);
    assert.equal(result.status, 1, args.join(' '));
    assert.match(result.stderr, message, args.join(' '));
  };
  for (const flag of ['--parallel', '--max-diff-lines']) {
    const once = new RegExp(`${flag} may be given only once`);
    for (const [first, second] of [['2x', '2'], ['2', '2x'], ['2', '2'], ['2x', '2x']]) {
      await rejects(once, `${flag}=${first}`, `${flag}=${second}`);
    }
    await rejects(once, flag, '2x', `${flag}=2`);
    await rejects(once, `${flag}=2x`, flag, '2');
    for (const value of ['0', '-1', '+1', '1.5', '2x', 'junk', '1e1', ' 2', '2 ', '', '9007199254740992']) {
      await rejects(new RegExp(`${flag} must be an integer of at least 1`), `${flag}=${value}`);
    }
    await rejects(new RegExp(`Option '${flag}(?: <value>)?' argument`), flag);
    for (const action of ['prepare', 'run-checks', 'gate', 'finish', 'finalize']) {
      const result = await run('mission', action, flag, '2');
      assert.equal(result.status, 1, action);
      assert.match(result.stderr, new RegExp(`Unknown option '${flag}'`), action);
    }
  }
  assert.deepEqual(events(), []);
  assert.equal(existsSync(join(cache, 'runs')), false);
});

test('job-run enforces --max-diff-lines on the actual diff and preserves ownership checks', posixOnly, async (t) => {
  const { jobRun, reviews } = await setup(t);
  const report = await jobRun([
    job('over', 'write=over.txt:4'),
    job('deletion', 'write=new.txt:3 remove=keep.txt'),
    job('within', 'write=within.txt:3 binary=data.bin'),
    job('outside', 'write=stray.txt', ['owned.txt']),
  ], '--max-diff-lines', '3');

  const over = ['escalate', ['Mission scope budget exceeded', 'changed lines 4 exceed budget 3']];
  assert.equal(report.code, 1);
  assert.deepEqual(report.jobs, [
    ['over', ...over], ['deletion', ...over], ['within', 'approve', []], ['outside', ...outside('stray.txt')],
  ]);
  assert.deepEqual(reviews(), ['within']);
});

test('mission accepts both run options when the action is implicit', posixOnly, async (t) => {
  const { run, manifest, events, proof } = await setup(t);
  writeFileSync(manifest, JSON.stringify([job('a', 'write=a.txt:5')]));
  const result = await run('mission', '--jobs', manifest, '--builder', 'cheap', '--verifier', 'strong',
    '--parallel', '2', '--max-diff-lines=5', '--test-mode', 'unit', '--svega-bin', proof);
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(events(), ['start a', 'end a']);
});

test('job-run stops changes outside ownedPaths before review, including either side of a rename', posixOnly, async (t) => {
  const { jobRun, reviews } = await setup(t);
  const report = await jobRun([
    job('untracked', 'write=owned.txt write=stray.txt', ['owned.txt']),
    job('source', 'move=keep.txt:moved.txt', ['moved.txt']),
    job('destination', 'move=keep.txt:moved.txt', ['keep.txt']),
    job('deleted', 'remove=keep.txt', ['owned.txt']),
    job('sibling', 'write=owned-not.txt', ['owned']),
    job('backslash', 'write=owned\\x.txt', ['owned']),
    job('file-as-directory', 'write=owned.txt', ['owned.txt/']),
    job('constructor', 'write=owned.txt', []),
    job('inside', 'write=owned/a.txt write=deep/b.txt move=keep.txt:owned/kept.txt', ['keep.txt', 'owned', 'deep/']),
    job('unspecified', 'write=other.txt'),
  ]);

  assert.equal(report.code, 1);
  assert.deepEqual(report.jobs, [
    ['untracked', ...outside('stray.txt')],
    ['source', ...outside('keep.txt')],
    ['destination', ...outside('moved.txt')],
    ['deleted', ...outside('keep.txt')],
    ['sibling', ...outside('owned-not.txt')],
    ['backslash', ...outside('owned\\x.txt')],
    ['file-as-directory', ...outside('owned.txt')],
    ['constructor', ...outside('owned.txt')],
    ['inside', 'approve', []],
    ['unspecified', 'approve', []],
  ]);
  assert.deepEqual(reviews().sort(), ['inside', 'unspecified']);
});

test('job-run allows an unchanged empty scope and leaves undeclared paths unrestricted', posixOnly, async (t) => {
  const { jobRun } = await setup(t);
  const report = await jobRun([job('unchanged', 'inspect', []), job('constructor', 'write=other.txt')]);
  assert.deepEqual(report, { code: 0, jobs: [['unchanged', 'approve', []], ['constructor', 'approve', []]] });
});

test('job-run accepts another Unicode spelling reported by Git only for the same file', posixOnly, async (t) => {
  const { root, jobRun } = await setup(t);
  const nfc = 'café';
  const nfd = nfc.normalize('NFD');
  writeFileSync(join(root, nfd), '');
  const aliases = existsSync(join(root, nfc));
  const report = await jobRun([
    job('file', `write=${nfd}.txt`, [`${nfd}.txt`]),
    job('directory', `write=${nfd}/a.txt`, [`${nfd}/`]),
    job('case', `write=${nfd}.txt`, [`${nfd.toUpperCase()}.txt`]),
    job('sibling', `write=${nfd}.txt write=${nfd}-not.txt`, [`${nfd}.txt`]),
    job('file-as-directory', `write=${nfd}.txt`, [`${nfd}.txt/`]),
  ]);

  const reported = process.platform === 'darwin' ? nfc : nfd;
  const same = (file: string) => file.startsWith(nfd) || aliases ? ['approve', []] : outside(file);
  assert.equal(report.code, 1);
  assert.deepEqual(report.jobs, [
    ['file', ...same(`${reported}.txt`)],
    ['directory', ...same(`${reported}/a.txt`)],
    ['case', ...outside(`${reported}.txt`)],
    ['sibling', ...outside(`${reported}-not.txt`)],
    ['file-as-directory', ...outside(`${reported}.txt`)],
  ]);
});

test('job-run keeps distinct Unicode spellings apart when Git does', posixOnly, async (t) => {
  const nfc = 'café.txt';
  const nfd = nfc.normalize('NFD');
  const literal = await setup(t);
  literal.git('config', 'core.precomposeunicode', 'false');
  const distinct = await literal.jobRun([job('literal', `write=${nfd}`, [nfc])]);
  assert.deepEqual(distinct, { code: 1, jobs: [['literal', ...outside(nfd)]] });

  const tracked = await setup(t);
  const blob = tracked.git('hash-object', '-w', 'keep.txt');
  for (const name of [nfc, nfd]) {
    writeFileSync(join(tracked.repo, name), 'keep\n');
    tracked.git('-c', 'core.precomposeunicode=false', 'update-index', '--add', '--cacheinfo', `100644,${blob},${name}`);
  }
  tracked.git('commit', '-qm', 'both spellings');
  const both = await tracked.jobRun([job('both', `write=${nfc}`, [nfd])]);
  assert.deepEqual(both, { code: 1, jobs: [['both', ...outside(nfc)]] });
});
