import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { chmodSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { delimiter, join } from 'node:path';
import test from 'node:test';

import { ensureDir, resolveCacheRoot } from './cache.js';

const reserved = [
  'SVEGA_SIGNING_KEY', 'SVEGA_VERIFIER_SIGNING_KEY', 'SVEGA_ROOT_SIGNING_KEY',
  'SVEGA_EXPECTED_JSON', 'SVEGA_BEFORE_JSON',
];
const preserved = ['SVEGA_FIXTURE_MARKER', 'UNRELATED_MARKER', 'GIT_AUTHOR_NAME', 'GIT_OPTIONAL_LOCKS', 'PATH'];

test('Git subprocesses receive no signing key or observation oracle', { skip: process.platform === 'win32' }, async (t) => {
  const parent = join(resolveCacheRoot(), 'test-tmp');
  await ensureDir(parent);
  const root = realpathSync(mkdtempSync(join(parent, 'git-environment-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  writeFileSync(join(root, 'git'), `#!/bin/sh
${reserved.map((name) => `echo "${name}=\${${name}+present}"`).join('\n')}
${preserved.map((name) => `echo "${name}=$${name}"`).join('\n')}
`);
  chmodSync(join(root, 'git'), 0o700);
  const env: Record<string, string> = {
    ...Object.fromEntries(reserved.map((name) => [name, 'synthetic'])),
    SVEGA_FIXTURE_MARKER: 'svega-kept',
    UNRELATED_MARKER: 'unrelated-kept',
    GIT_AUTHOR_NAME: 'fixture-author',
    GIT_OPTIONAL_LOCKS: '0',
    PATH: `${root}${delimiter}/usr/bin${delimiter}/bin`,
  };
  const script = `
    import { execGit } from ${JSON.stringify(new URL('./git.js', import.meta.url).href)};
    const before = JSON.stringify(process.env);
    const seen = await execGit(process.cwd(), ['probe']);
    process.stdout.write(JSON.stringify({ seen, unmodified: JSON.stringify(process.env) === before }));
  `;

  const output = execFileSync(process.execPath, ['--input-type=module', '--eval', script], {
    cwd: root, env, encoding: 'utf8',
  });

  assert.deepEqual(JSON.parse(output), {
    seen: [
      ...reserved.map((name) => `${name}=`),
      ...preserved.map((name) => `${name}=${env[name]}`),
      '',
    ].join('\n'),
    unmodified: true,
  });
});
