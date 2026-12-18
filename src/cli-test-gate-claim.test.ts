import assert from 'node:assert/strict';
import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import test from 'node:test';
import { defaultWorkStorePath, workArtifactsDir } from './core/work.js';
import { makeFixture } from './work-cli.test.fixture.js';

for (const action of ['live-failure', 'aborted', 'success'] as const) {
  test(`repeat gate claim retires old proof during ${action}`, async (t) => {
    const fx = makeFixture(t, { 'app.js': 'module.exports=1\n' });
    const run = (...args: string[]) => fx.run(['task', ...args, '--json']);
    const must = async (result: ReturnType<typeof run>) => {
      const value = await result;
      assert.equal(value.code, 0, value.stderr + value.stdout);
      return value;
    };
    await must(run('add', 'Test availability during repeat', '--bug', '--owner', 'owner', '--base', 'main'));
    const store = defaultWorkStorePath(fx.stateDir());
    const item = () => JSON.parse(readFileSync(store, 'utf8')).items[0] as Record<string, unknown>;
    const worktree = item().binding as { worktreeRoot: string };
    const artifact = join(workArtifactsDir(fx.stateDir(), String(item().id)), 'gate.json');
    const armed = join(fx.root, 'rerun');
    const abort = action === 'aborted' ? "process.kill(process.pid,'SIGTERM');" : '';
    const command = `if(require('./app.js')!==42)process.exit(7);const fs=require('node:fs'),a=${JSON.stringify(armed)};if(fs.existsSync(a)){fs.writeFileSync(a+'.ready','1');const end=Date.now()+30000;while(!fs.existsSync(a+'.release')&&Date.now()<end)Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,30);${abort}process.exit(fs.existsSync(a+'.success')?0:9)}`;
    await must(fx.run(['task', 'reproduce', 'task-1', '--json', '--', process.execPath, '-e', command]));
    writeFileSync(join(worktree.worktreeRoot, 'app.js'), 'module.exports=42\n');
    fx.git(worktree.worktreeRoot, 'add', 'app.js');
    fx.git(worktree.worktreeRoot, 'commit', '-m', 'fix');
    await must(run('run-checks', 'task-1'));
    const first = item();
    assert.equal(first.stage, 'checks-passed');
    writeFileSync(armed, '1');
    if (action === 'success') writeFileSync(armed + '.success', '1');
    const repeat = run('run-checks', 'task-1');
    const review = () => run('record-review', 'task-1', '--pass', '--by', 'verifier-1', '--evidence', 'Synthetic verification');
    let rejected = false;
    let mid: Record<string, unknown> | undefined;
    let priorArtifact = true;
    try {
      const until = Date.now() + 20000;
      while (!existsSync(armed + '.ready') && Date.now() < until) await delay(25);
      assert.ok(existsSync(armed + '.ready'), 'repeat did not reach barrier');
      mid = item();
      assert.equal((mid.activeRun as { pid: number }).pid, process.pid);
      const archive = join(dirname(artifact), `gate-${(mid.activeRun as { token: string }).token}.json`);
      assert.equal(existsSync(archive), true);
      assert.equal((JSON.parse(readFileSync(archive, 'utf8')) as { passed: boolean }).passed, true);
      priorArtifact = existsSync(artifact) && (JSON.parse(readFileSync(artifact, 'utf8')) as { passed: boolean }).passed;
      const archives = readdirSync(dirname(artifact)).filter((name) => name.startsWith('gate-') && name.endsWith('.json')).sort();
      const other = await run('run-checks', 'task-1');
      assert.notEqual(other.code, 0);
      assert.equal((item().activeRun as { token: string }).token, (mid.activeRun as { token: string }).token);
      assert.deepEqual(readdirSync(dirname(artifact)).filter((name) => name.startsWith('gate-') && name.endsWith('.json')).sort(), archives);
      rejected = (await review()).code !== 0;
    } finally {
      writeFileSync(armed + '.release', '1');
    }
    const { code } = await repeat;
    const next = JSON.parse((await must(run('next'))).stdout) as { actor: string }[];
    const current = item();
    const reviewCode = (await review()).code;
    const valid = mid !== undefined && !('gate' in mid) && mid.stage === 'in-progress' && !priorArtifact && !current.activeRun
      && (action === 'success'
        ? rejected && code === 0 && current.stage === 'checks-passed' && current.gate !== undefined && reviewCode === 0
        : rejected && code !== 0 && current.stage === 'in-progress' && current.gate === undefined && next[0]?.actor !== 'verifier' && reviewCode !== 0);
    assert.equal(valid, true, JSON.stringify({ action, mid: mid?.stage, priorArtifact, rejected, code, stage: current.stage, reviewCode }));
  });
}
