import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { link, mkdir, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import {
  buildHarnessCommand,
  createAutoAgentRoutingConfig,
  defaultAgentConfigPath,
  formatRoutingPlan,
  isAgentEffort,
  isAgentHarness,
  loadAgentRoutingConfig,
  parseRatioSpec,
  resolveCommandLaunch,
  routeJobs,
  saveAgentRoutingConfig,
} from './agent-router.js';
import {
  appendOutcomeTrail,
  buildMorningDigest,
  candidatesToJobs,
  computeRoiScore,
  formatMorningDigestMarkdown,
  formatMorningDigestText,
  loadCandidates,
  rankCandidates,
  readOutcomeTrail,
  resolveOutcomeDir,
  saveCandidates,
} from './outcome-trail.js';

async function temporaryCache(t: TestContext): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'svega-routing-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

test('auto-routing has no assignments when no harness is detected', () => {
  const config = createAutoAgentRoutingConfig([]);
  assert.deepEqual(config.targets, []);
  assert.deepEqual(routeJobs(config, []), []);
  assert.throws(() => routeJobs(config, [{ id: 'one', role: 'implement' }]), /target/i);
});

test('auto-routing uses the only detected harness for implementation and review with native defaults', () => {
  const config = createAutoAgentRoutingConfig(['gemini', 'gemini']);
  assert.deepEqual(config.targets, [{ id: 'gemini', harness: 'gemini' }]);
  const assignments = routeJobs(config, [{ id: 'one', role: 'implement' }, { id: 'two', role: 'review' }]);
  assert.deepEqual(assignments.map(({ target }) => target.harness), ['gemini', 'gemini']);
});

test('auto-routing assigns different harnesses to implementation and review when available', () => {
  const config = createAutoAgentRoutingConfig(['codex', 'claude', 'opencode']);
  assert.deepEqual(config.targets.map(({ harness }) => harness), ['codex', 'claude', 'opencode']);
  const assignments = routeJobs(config, [{ id: 'one', role: 'implement' }, { id: 'two', role: 'review' }]);
  assert.deepEqual(assignments.map(({ target }) => target.harness), ['codex', 'claude']);
});

test('auto-routing counts cursor and build on the same binary as one harness', () => {
  const options = { resolveBinary: (harness: string) => harness === 'codex' ? '/bin/codex' : '/bin/agent' };
  const jobs = [{ id: 'one', role: 'implement' }, { id: 'two', role: 'review' }];
  const withAliases = createAutoAgentRoutingConfig(['cursor', 'build'], options);
  assert.deepEqual(routeJobs(withAliases, jobs).map(({ target }) => target.harness), ['cursor', 'cursor']);
  const withCodex = createAutoAgentRoutingConfig(['cursor', 'build', 'codex'], options);
  assert.deepEqual(routeJobs(withCodex, jobs).map(({ target }) => target.harness), ['cursor', 'codex']);
});

test('Windows auto-routing resolves aliases in PATHEXT order', async (t) => {
  const bin = await temporaryCache(t);
  const shim = join(bin, 'cursor-agent.CMD');
  await writeFile(shim, '');
  await link(shim, join(bin, 'grok.BAT'));
  await writeFile(join(bin, 'cursor-agent.EXE'), '');

  const previousPath = process.env.PATH;
  const previousPathExt = process.env.PATHEXT;
  const platform = process.platform;
  t.after(() => {
    if (previousPath === undefined) delete process.env.PATH;
    else process.env.PATH = previousPath;
    if (previousPathExt === undefined) delete process.env.PATHEXT;
    else process.env.PATHEXT = previousPathExt;
    Object.defineProperty(process, 'platform', { value: platform });
  });
  Object.defineProperty(process, 'platform', { value: 'win32' });
  process.env.PATH = bin;
  process.env.PATHEXT = '.CMD;.BAT;.EXE';
  assert.deepEqual(createAutoAgentRoutingConfig(['cursor', 'build']).strategy, { kind: 'fixed' });
});

test('Windows batch dispatch quotes safe arguments and rejects shell control characters', async (t) => {
  const bin = await temporaryCache(t);
  const shim = join(bin, 'agent.BAT');
  const interpreter = process.platform === 'win32' ? process.env.ComSpec : join(bin, 'cmd.exe');
  assert.ok(interpreter);
  await writeFile(shim, `@echo off\r\n"${process.execPath}" -p "JSON.stringify(process.argv.slice(1))" -- %*\r\n`);
  const platform = process.platform;
  t.after(() => Object.defineProperty(process, 'platform', { value: platform }));
  Object.defineProperty(process, 'platform', { value: 'win32' });
  const env = { ...process.env, PATH: bin, PATHEXT: '.BAT', ComSpec: interpreter };
  const args = ['review this', '', 'C:\\work tree\\'];

  const launch = resolveCommandLaunch('agent', args, env);
  assert.equal(launch.command, interpreter);
  assert.deepEqual(launch.args, ['/d', '/s', '/v:off', '/c', `""${shim}" "review this" "" "C:\\work tree\\\\""`]);
  assert.equal(launch.windowsVerbatimArguments, true);
  assert.throws(() => resolveCommandLaunch('agent', ['%PATH%', 'one & two'], env), /batch.*argument/i);
  if (platform === 'win32') {
    const child = spawnSync(launch.command, launch.args, { env, windowsVerbatimArguments: true, encoding: 'utf8' });
    assert.equal(child.status, 0, child.stderr);
    assert.deepEqual(JSON.parse(child.stdout), args);
  }
});

test('harness commands pass the prompt as data and opt in to bypass flags', () => {
  const cwd = '/cache/work tree';
  const prompt = '--help; review this\nsecond line';
  const codex = { id: 'c', harness: 'codex', model: 'local-model', effort: 'high' } as const;
  const claude = { id: 'a', harness: 'claude', model: 'sonnet', effort: 'xhigh' } as const;
  assert.deepEqual(buildHarnessCommand(codex, prompt, cwd), {
    command: 'codex', cwd, stdin: prompt,
    args: ['exec', '-C', cwd, '--model', 'local-model', '-c', 'model_reasoning_effort="high"',
      '--sandbox', 'workspace-write'],
  });
  assert.deepEqual(buildHarnessCommand(claude, prompt, cwd), {
    command: 'claude', cwd, stdin: prompt,
    args: ['-p', '--model', 'sonnet', '--effort', 'xhigh', '--permission-mode', 'acceptEdits'],
  });
  assert.ok(buildHarnessCommand(codex, prompt, cwd, { unsafeAutoApprove: true })
    .args.includes('--dangerously-bypass-approvals-and-sandbox'));
  assert.ok(buildHarnessCommand(claude, prompt, cwd, { unsafeAutoApprove: true })
    .args.includes('--dangerously-skip-permissions'));
  assert.deepEqual(buildHarnessCommand({ id: 'o', harness: 'opencode' }, prompt, cwd).args, ['run', '--', prompt]);
  assert.deepEqual(buildHarnessCommand({ id: 'u', harness: 'cursor' }, prompt, cwd).args,
    ['--print', '--workspace', cwd, '--', prompt]);
  assert.deepEqual(buildHarnessCommand({ id: 'b', harness: 'build' }, prompt, cwd).args,
    ['--cwd', cwd, `--single=${prompt}`]);
  assert.deepEqual(buildHarnessCommand({ id: 'g', harness: 'gemini' }, prompt, cwd).args,
    ['--approval-mode', 'auto_edit', `--prompt=${prompt}`]);
  assert.deepEqual(buildHarnessCommand({ id: 'd', harness: 'devin', model: 'sonnet' }, prompt, cwd).args,
    ['-p', '--model', 'sonnet', '--permission-mode', 'accept-edits', '--', prompt]);
  assert.deepEqual(buildHarnessCommand({ id: 'd', harness: 'devin' }, prompt, cwd, { unsafeAutoApprove: true }).args,
    ['-p', '--permission-mode', 'dangerous', '--', prompt]);
});

test('weighted round-robin spreads assignments smoothly and rejects invalid ratios', () => {
  const weights = parseRatioSpec('codex:3, claude:2');
  assert.deepEqual(weights, [{ target: 'codex', weight: 3 }, { target: 'claude', weight: 2 }]);
  for (const invalid of ['', 'claude:0', 'claude:-1', 'claude:2,claude:1', 'claude:2x']) {
    assert.throws(() => parseRatioSpec(invalid), /ratio/i);
  }
  const config = {
    ...createAutoAgentRoutingConfig(['codex', 'claude']),
    strategy: { kind: 'ratio', targets: weights, algorithm: 'smooth-round-robin' },
  } as const;
  const jobs = Array.from({ length: 5 }, (_, id) => ({ id: String(id), role: 'implement' }));
  assert.deepEqual(routeJobs(config, jobs).map(({ target }) => target.id),
    ['codex', 'claude', 'codex', 'claude', 'codex']);
});

test('seeded routing assigns a job consistently across batch size and order', () => {
  const config = {
    ...createAutoAgentRoutingConfig(['codex', 'claude']),
    strategy: { kind: 'ratio', targets: parseRatioSpec('codex:1,claude:1'), algorithm: 'seeded-hash', seed: 'wave' },
  } as const;
  const jobs = Array.from({ length: 32 }, (_, id) => ({ id: String(id), role: 'review' }));
  const targets = new Map(routeJobs(config, jobs).map(({ job, target }) => [job.id, target.id]));
  assert.equal(new Set(targets.values()).size, 2);
  for (const { job, target } of routeJobs(config, jobs.toReversed())) {
    assert.equal(target.id, targets.get(job.id));
    assert.equal(routeJobs(config, [job])[0]?.target.id, target.id);
  }
});

test('per-task routing applies explicit assignments, overrides, and failure escalation', () => {
  const config = {
    ...createAutoAgentRoutingConfig(['codex', 'claude']),
    strategy: { kind: 'per-task', tasks: { review: 'claude' }, fallback: 'codex' },
    escalation: { afterFailures: 2, target: 'claude' },
  } as const;
  const jobs = ['review', 'fallback', 'retry', 'override', 'constructor'].map((id) => ({ id, role: 'review' }));
  const plan = routeJobs(config, jobs, { byJob: { override: 'codex' }, failedAttempts: { retry: 2, override: 2 } });
  assert.deepEqual(plan.map(({ target }) => target.id), ['claude', 'codex', 'claude', 'codex', 'codex']);
  assert.match(formatRoutingPlan(plan), /retry.*review.*claude/);
  assert.throws(() => routeJobs(config, jobs, { target: 'missing' }), /target.*missing/i);
});

test('agent configuration uses XDG, round-trips, and rejects unknown targets', async (t) => {
  const cache = await temporaryCache(t);
  const path = defaultAgentConfigPath('/home/test', { XDG_CONFIG_HOME: cache });
  assert.equal(path, join(cache, 'svega', 'agents.json'));
  const fallback = join('/home/test', '.config', 'svega', 'agents.json');
  assert.equal(defaultAgentConfigPath('/home/test', {}), fallback);
  assert.equal(defaultAgentConfigPath('/home/test', { XDG_CONFIG_HOME: 'relative' }), fallback);
  assert.equal(isAgentEffort('xhigh'), true);
  assert.equal(isAgentEffort('ultra'), false);
  assert.equal(isAgentHarness('build'), true);
  assert.equal(isAgentHarness('devin'), true);
  assert.equal(isAgentHarness('toString'), false);
  assert.equal(await loadAgentRoutingConfig(path), undefined);
  const config = {
    version: 1, targets: [{ id: 'fast', harness: 'codex', effort: 'low' }],
    strategy: { kind: 'fixed', target: 'fast' },
  } as const;
  await saveAgentRoutingConfig(config, path);
  assert.deepEqual(await loadAgentRoutingConfig(path), config);
  await writeFile(path, JSON.stringify({ ...config, strategy: { kind: 'fixed', target: 'missing' } }));
  await assert.rejects(loadAgentRoutingConfig(path), /unknown.*target.*missing/i);
});

test('the outcome trail keeps an existing record without a final newline separate from the next append', async (t) => {
  const cache = await temporaryCache(t);
  const outcome = resolveOutcomeDir({ worktreeDir: cache });
  const first = { timestamp: '2026-12-03T00:00:00Z', jobId: 'one', status: 'succeeded' } as const;
  const next = { timestamp: '2026-12-04T00:00:00Z', jobId: 'two', status: 'failed', summary: 'first\nsecond' } as const;
  await appendOutcomeTrail(outcome, first);
  await writeFile(join(outcome, 'trail.jsonl'), JSON.stringify(first));
  await appendOutcomeTrail(outcome, next);
  assert.deepEqual(await readOutcomeTrail(outcome), [first, next]);
});

test('trail appends reclaim a PID-bearing lock left by a dead process', async (t) => {
  const outcome = await temporaryCache(t);
  const lockDir = join(outcome, 'trail.jsonl.locks');
  await mkdir(lockDir);
  let deadPid = 999_999;
  while (deadPid > 2) {
    try {
      process.kill(deadPid, 0);
      deadPid -= 1;
    } catch (error) {
      if (error instanceof Error && 'code' in error && error.code === 'ESRCH') break;
      deadPid -= 1;
    }
  }
  await writeFile(join(lockDir, `${deadPid}-abandoned.lock`), '1');
  const entry = { timestamp: '2026-12-04T00:00:00Z', jobId: 'recovered', status: 'succeeded' } as const;
  await appendOutcomeTrail(outcome, entry);
  assert.deepEqual(await readOutcomeTrail(outcome), [entry]);
  assert.deepEqual(await readdir(lockDir), []);
});

test('an interrupted JSONL record leaves surrounding complete records readable', async (t) => {
  const outcome = await temporaryCache(t);
  const before = { timestamp: '2026-12-04T00:00:00Z', jobId: 'before', status: 'started' } as const;
  const after = { ...before, jobId: 'after' };
  await writeFile(join(outcome, 'trail.jsonl'), `${JSON.stringify(before)}\n{"timestamp":`);
  await appendOutcomeTrail(outcome, after);
  assert.deepEqual(await readOutcomeTrail(outcome), [before, after]);
});

test('candidate ranking discounts uncertain impact and orders equal scores by ID', () => {
  const base = { title: 'Improve verification', prompt: 'Add a gate', impact: 12, effort: 3 };
  const candidates = [
    { ...base, id: 'later' },
    { ...base, id: 'uncertain', confidence: 0.25 },
    { ...base, id: 'first', effort: 2 },
    { ...base, id: 'equal' },
  ];
  assert.equal(computeRoiScore({ ...base, confidence: 0.25 }), 1);
  assert.throws(() => computeRoiScore({ ...base, effort: 0 }), /effort/i);
  assert.deepEqual(rankCandidates(candidates).map(({ id }) => id), ['first', 'equal', 'later', 'uncertain']);
  assert.equal(candidates[0]?.id, 'later');
});

test('saved candidates can be loaded and routed with their prompt and workspace', async (t) => {
  const outcome = await temporaryCache(t);
  assert.deepEqual(await loadCandidates(outcome), []);
  const candidate = { id: 'c1', title: 'Add a gate', prompt: 'Verify the gate', impact: 2, effort: 1, cwd: outcome };
  await saveCandidates(outcome, [candidate]);
  const loaded = await loadCandidates(outcome);
  assert.deepEqual(loaded, [candidate]);
  const plan = routeJobs(createAutoAgentRoutingConfig(['codex']), candidatesToJobs(loaded));
  assert.deepEqual(plan[0]?.job, { id: 'c1', role: 'implement', prompt: 'Verify the gate', cwd: outcome });
  await writeFile(join(outcome, 'candidates.json'), JSON.stringify([{ ...candidate, effort: -1 }]));
  await assert.rejects(loadCandidates(outcome), /candidate|effort/i);
});

test('the digest reports recent job outcomes and ranks remaining candidates', () => {
  const candidate = { id: 'done', title: 'Complete this check', prompt: 'Run the check', impact: 2, effort: 1 };
  const backlog = { ...candidate, id: 'next', title: 'Inspect | *gate*', impact: 3 };
  const entries = [
    { timestamp: '2026-12-03T23:00:00Z', jobId: 'verify', status: 'succeeded', candidateId: 'done' },
    { timestamp: '2026-12-03T22:00:00Z', jobId: 'verify', status: 'started', candidateId: 'done' },
    { timestamp: '2026-12-01T01:00:00Z', jobId: 'old', status: 'failed' },
    { timestamp: '2026-12-04T01:00:00Z', jobId: 'broken', status: 'failed', summary: 'A gate failed' },
  ] as const;
  const digest = buildMorningDigest([candidate, backlog], entries, { now: new Date('2026-12-04T08:00:00Z') });
  assert.equal(digest.counts.succeeded, 1);
  assert.equal(digest.counts.failed, 1);
  assert.equal(digest.counts.started, 0);
  assert.deepEqual(digest.nextCandidates.map(({ id }) => id), ['next']);
  assert.match(formatMorningDigestText(digest), /broken.*A gate failed/);
  assert.match(formatMorningDigestMarkdown(digest), /^# Morning digest/m);
  assert.ok(formatMorningDigestMarkdown(digest).includes('Inspect \\| \\*gate\\*'));
});
