import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { tryExecGitSyncInProcess } from './git.js';

const env: NodeJS.ProcessEnv = {
  PATH: process.env.PATH,
  GIT_CONFIG_NOSYSTEM: '1',
  GIT_CONFIG_GLOBAL: '/dev/null',
  GIT_ATTR_NOSYSTEM: '1',
};

for (const setting of ['absent', 'false', 'true']) {
  test(`composed add arguments stage only names stored that way with precomposeunicode ${setting}`, (t) => {
    const repo = realpathSync(mkdtempSync(join(tmpdir(), 'svega-add-literal-')));
    t.after(() => rmSync(repo, { recursive: true, force: true }));
    const add = (...args: string[]) => tryExecGitSyncInProcess(repo, ['add', ...args], env);
    const index = join(repo, '.git', 'index');
    const stored = () => ({
      index: readFileSync(index),
      objects: readdirSync(join(repo, '.git', 'objects'), { recursive: true }).map(String).sort(),
    });
    const place = (name: string, folder: string) => {
      writeFileSync(join(repo, name), `${name}\n`);
      mkdirSync(join(repo, folder));
      writeFileSync(join(repo, folder, 'inner.txt'), `${folder}\n`);
    };

    assert.notEqual(tryExecGitSyncInProcess(repo, ['init', '-q', '-b', 'main'], env), undefined);
    const config = join(repo, '.git', 'config');
    const base = readFileSync(config, 'utf8').replace(/^\s*precomposeunicode.*\n/gim, '');
    const line = setting === 'absent' ? '' : `\tprecomposeunicode = ${setting}\n`;
    writeFileSync(config, base.replace(/^\s*bare = false\n/m, (bare) => `${bare}${line}`));
    writeFileSync(join(repo, 'plain.txt'), 'plain\n');
    assert.equal(add('--', 'plain.txt'), '');

    for (const sample of ['é', 'が']) {
      const folder = sample.normalize('NFC');
      const name = `${folder}.txt`;
      const inner = `${folder}/inner.txt`;
      writeFileSync(join(repo, 'plain.txt'), `changed beside ${sample}\n`);
      place(name.normalize('NFD'), folder.normalize('NFD'));
      const before = stored();
      for (const args of [['--', name], ['--', 'plain.txt', name], ['-f', '--', 'plain.txt', name], ['--', folder], ['--', inner]]) {
        assert.equal(add(...args), undefined, args.join(' '));
      }
      assert.deepEqual(stored(), before);

      rmSync(join(repo, name.normalize('NFD')));
      rmSync(join(repo, folder.normalize('NFD')), { recursive: true });
      place(name, folder);
      const names = readdirSync(repo);
      const exact = names.includes(name) && names.includes(folder);
      const expected = exact ? '' : undefined;
      assert.equal(add('--', 'plain.txt', name, inner), expected);
      assert.equal(add('-f', '--', folder), expected);
      for (const path of [name, inner]) assert.equal(readFileSync(index).includes(path), exact, path);

      rmSync(join(repo, name));
      assert.equal(add('--', name), expected);
      assert.equal(readFileSync(index).includes(name), false);
    }
    assert.equal(add('--', 'plain.txt'), '');
  });
}
