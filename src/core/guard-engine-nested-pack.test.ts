import assert from 'node:assert/strict';
import test from 'node:test';
import type { BlockedCommandRule, ResolvedPolicySet } from '../types.js';
import { evaluateBashCommand } from './guard-engine.js';
import { mergePolicyPacks } from './policy-pack.js';
import { manifest } from './policy-pack-guard.test.fixture.js';

const guidance = { reason: 'Review required', suggestedCommand: 'deploy --plan' };
const anchored = { ...guidance, id: 'pack/no-deploy', match: '^deploy\\s+prod$', isRegex: true, enforce: 'locked' } as const;

function policyWith(...blockedCommands: readonly BlockedCommandRule[]) {
  return mergePolicyPacks([{ manifest: { ...manifest, guard: { blockedCommands } }, source: 'file:release' }]);
}

function blockedBy(command: string, policy: ResolvedPolicySet) {
  const verdict = evaluateBashCommand(command, policy);
  assert.equal(verdict.action, 'block', command);
  return [verdict.ruleId, verdict.locked];
}

function nest(command: string, depth: number): string {
  let nested = command;
  for (let level = 0; level < depth; level++) nested = `sh -c '${nested.replaceAll("'", "'\\''")}'`;
  return nested;
}

test('applies anchored pack rules to nested shells, wrappers, and command chains', () => {
  const policy = policyWith(anchored);
  for (const command of [
    'deploy prod', "sh -c 'deploy prod'", 'bash -lc "deploy prod"', "/bin/zsh -c ' deploy  prod '",
    "env VAR=1 sh -c 'deploy prod'", "sh -c 'VAR=1 command deploy prod'", "sh -c 'env -u VAR deploy prod'",
    'true && deploy prod', 'false || deploy prod', 'true; deploy prod', 'deploy prod | cat', '(deploy prod)',
    'deploy "prod" > out.log', "bash -c 'if true; then deploy prod; fi'", "sh -c 'true && bash -lc \"deploy prod\"'",
  ]) assert.deepEqual(blockedBy(command, policy), ['pack/no-deploy', true], command);
});

test('leaves commands that only mention or resemble the blocked command allowed', () => {
  const policy = policyWith(anchored);
  for (const command of [
    'echo "deploy prod"', "sh -c 'echo deploy prod'", "echo sh -c 'deploy prod'", "sh -c 'deploy staging'",
    'sudo -u deploy prod', "sh -c '# deploy prod'", 'git commit -m "true && deploy prod"',
  ]) assert.deepEqual(evaluateBashCommand(command, policy), { action: 'allow' }, command);
});

test('does not evaluate an empty candidate for a bare environment assignment', () => {
  const policy = policyWith({ ...anchored, match: '^$' });
  assert.deepEqual(evaluateBashCommand('VAR=1', policy), { action: 'allow' });
});

test('matches substring rules after unquoting and skips disabled rules', () => {
  const substring = { ...guidance, id: 'pack/no-delete', match: 'delete bucket' };
  const command = "sh -c 'cli \"delete\" bucket example'";
  assert.deepEqual(blockedBy(command, policyWith(substring)), ['pack/no-delete', false]);
  assert.deepEqual(evaluateBashCommand(command, policyWith({ ...substring, disabled: true })), { action: 'allow' });
});

test('prefers a locked nested match over an earlier default match and keeps core rules first', () => {
  const fallback = { ...anchored, id: 'pack/default', match: '^sh\\b', enforce: 'default' } as const;
  const policy = policyWith(fallback, anchored);
  assert.deepEqual(blockedBy("sh -c 'deploy prod'", policy), ['pack/no-deploy', true]);
  assert.deepEqual(blockedBy("sh -c 'deploy staging'", policy), ['pack/default', false]);
  assert.deepEqual(blockedBy("sh -c 'deploy prod; git push --force'", policy), ['core/no-force-push', true]);
});

test('unpacks eight nested shells and terminates beyond that bound', () => {
  const policy = policyWith(anchored);
  assert.equal(evaluateBashCommand(nest('deploy prod', 8), policy).action, 'block');
  assert.deepEqual(evaluateBashCommand(nest('deploy prod', 10), policy), { action: 'allow' });
});
