import test from 'node:test';
import { assertReviewedGitCalls } from './git-calls.test.fixture.js';

const repeat = (label: string, count: number): string[] => Array<string>(count).fill(label);

test('every production Git call is a fast read or a reviewed command', () => {
  assertReviewedGitCalls(false, {
    'src/adapters/hook-bridge.ts': {
      wrappers: { gitValue: 1 },
      direct: ['?', 'config --get remote.origin.url', 'rev-parse'],
    },
    'src/adapters/orchestrators.ts': {
      routed: [
        'branch -d -- ?', 'native check-ref-format', 'worktree add -- ? ?', 'worktree add --no-track -b ? -- ? ?', 'worktree remove -- ?',
      ],
    },
    'src/adapters/remote-version.ts': {
      wrappers: { readGit: 1 },
      direct: ['?', 'config --get remote.origin.url', 'rev-parse', 'rev-parse', 'status'],
    },
    'src/cli-main.ts': { routed: ['worktree add --detach -- ? ?', 'worktree remove --force -- ?'] },
    'src/runners/agent-dispatch.ts': {
      routed: ['add --all', 'branch -D -- ?', 'commit -m Complete agent job ?', 'worktree add -b ? ? ?', 'worktree remove --force -- ?'],
    },
    'src/runners/architecture-cat-file.ts': { direct: ['cat-file'] },
    'src/runners/candidate.ts': {
      wrappers: { git: 2, gitBytes: 2, read: 'spread', run: 'spread' },
      direct: [
        ...repeat('?', 4), 'commit-tree ? -p ? -p ? -m svega candidate', ...repeat('config --local core.hooksPath /dev/null', 2),
        ...repeat('config --local core.precomposeunicode false', 2), 'diff',
        ...repeat('init --quiet --template= --object-format=?', 2), 'ls-files', 'merge-base', 'merge-tree --write-tree ? ?',
        'reset --hard --quiet', ...repeat('rev-parse', 9), 'status', 'worktree list --porcelain -z',
      ],
    },
    'src/runners/mission.ts': {
      wrappers: { git: 'spread' },
      routed: [
        ...repeat('branch -D -- ?', 2), 'commit -m ?', 'push origin ?', 'read-tree ?', 'worktree add -b ? ? ?',
        ...repeat('worktree remove --force -- ?', 2),
      ],
      direct: ['?', 'add --all --', 'read-tree ?', 'write-tree', 'write-tree'],
    },
    'src/runners/ts-assertion-ratchet.ts': { routed: ['native diff'] },
    'src/runners/work.ts': { direct: [...repeat('merge-base', 4), 'rev-parse', 'rev-parse', 'status'] },
  });
});
