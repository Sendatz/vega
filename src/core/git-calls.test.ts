import assert from 'node:assert/strict';
import test from 'node:test';
import { assertReviewedGitCalls, scanGitCalls } from './git-calls.test.fixture.js';

test('every production Git call is a fast read or a reviewed command', () => {
  assertReviewedGitCalls(true, {
    'src/core/committed-sources.ts': {
      wrappers: { readObjects: 1 },
      routed: ['?'],
      direct: ['cat-file', 'ls-tree', 'rev-parse'],
    },
    'src/core/evolve.ts': { routed: ['native diff-tree'] },
    'src/core/git-common-dir.ts': { wrappers: { run: 1 }, direct: ['rev-parse'] },
    'src/core/git.ts': {
      wrappers: { readGit: 0 },
      routed: ['?', 'native config --get --bool core.bare'],
      direct: ['?', '?', 'for-each-ref'],
    },
    'src/core/landing-guard.ts': {
      wrappers: { readGit: 0 },
      routed: ['?'],
      direct: ['for-each-ref', 'symbolic-ref --quiet --no-recurse ?'],
    },
    'src/core/pack-sources.ts': {
      wrappers: { git: 'spread' },
      direct: [
        '?', 'checkout --detach --no-recurse-submodules ? --', 'clone --no-checkout --no-recurse-submodules -- ? ?', 'rev-parse',
      ],
    },
    'src/core/test-inventory.ts': { direct: ['cat-file'] },
    'src/core/verdict-ledger.ts': { routed: ['native diff'], direct: ['diff', 'diff', 'patch-id'] },
  });
});

test('the call scan reports new commands, hidden arguments and aliases', () => {
  const sample = `
    const extra = ['-c', 'a=b', 'gc'];
    execGit(root, ['-C', dir, 'reset', '--hard']);
    execGit(root, [...extra]);
    execGit(root, ['rev-parse', 'merge']);
    execGit(root, ['config', 'user.name', 'x']);
    execGit(root, ['config', ...hidden]);
    execGit(root, ['-C', ...hidden, 'status']);
    git(root, ['config', '--local', 'a', 'b']);
    load('./git-setup.test.fixture.js');
    execFile('git', ['-C', dir, 'stash', 'drop']);
    start('git', build());
    const tool = 'git';
    const alias = execGit;
    tryExecGitSyncInProcess(root, ['merge', 'topic']);
  `;
  assert.deepEqual(scanGitCalls('src/sample.ts', sample, { git: 1 }), {
    routed: ['?', 'alias', 'alias', 'config ...', 'fixture', 'native config user.name x', 'native gc', 'native reset --hard'],
    direct: ['?', '?', 'config --local a b', 'stash drop'],
  });
});
