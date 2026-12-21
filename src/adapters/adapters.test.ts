import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';
import { fixture } from './adapters.test.fixture.js';
import { installHarnesses } from './harness-installer.js';
import { generateScheduleArtifact } from './schedules.js';

test('Docker setup emits a runnable crontab line without literal shell quotes', async (t) => {
  const root = await fixture(t);
  const { content } = generateScheduleArtifact({
    target: 'docker', mode: 'full-check', repoRoot: root, hour: 3, minute: 15,
  });
  const setup = content.split('\n').find((line) => line.trimStart().startsWith('printf '));
  assert.ok(setup);
  const line = setup.trim().replace(' > /etc/crontabs/root', '');
  const crontab = execFileSync('sh', ['-ec', line], { cwd: root, encoding: 'utf8' });
  assert.equal(crontab, '15 3 * * * cd /repo && SVEGA_CACHE_DIR=/var/cache/svega svega check --full\n');
});

test('generated OpenCode plugin exports v2 default definition and preserves v1 Svega export', async (t) => {
  const home = await fixture(t);
  const bundle = join(home, 'bundle');
  for (const name of ['svega', 'svega-help', 'svega-pack', 'svega-verify', 'svega-autopilot', 'svega-evolve']) {
    await mkdir(join(bundle, 'skills', name), { recursive: true });
    await writeFile(join(bundle, 'skills', name, 'SKILL.md'), `# ${name}\n`);
  }

  const svegaBin = join(process.cwd(), 'bin', 'svega');
  await installHarnesses({
    homeDir: home,
    env: { XDG_CONFIG_HOME: join(home, '.config') },
    svegaRoot: bundle,
    harnesses: ['opencode'],
    svegaBin,
  });

  const openCodePluginPath = join(home, '.config', 'opencode', 'plugins', 'svega-safety.js');
  const imported: unknown = await import(`${pathToFileURL(openCodePluginPath).href}?t=${Date.now()}`);
  assert.equal(typeof imported, 'object');
  assert.ok(imported !== null);

  const mod = imported as {
    readonly default?: {
      readonly id?: unknown;
      readonly setup?: (ctx: {
        readonly location: { readonly directory: string };
        readonly tool: {
          readonly hook: (
            name: string,
            handler: (event: { readonly tool: string; readonly input: unknown }) => void,
          ) => void;
        };
      }) => Promise<void>;
    };
    readonly Svega?: (opts?: { readonly directory?: string }) => Promise<{
      readonly 'tool.execute.before'?: (
        meta: { readonly tool: string },
        payload: { readonly args: unknown },
      ) => Promise<void>;
    }>;
  };

  assert.equal(mod.default?.id, 'svega-safety');
  assert.equal(typeof mod.default?.setup, 'function');

  let registeredName: string | undefined;
  let executeBefore: ((event: { readonly tool: string; readonly input: unknown }) => void) | undefined;
  await mod.default?.setup?.({
    location: { directory: process.cwd() },
    tool: {
      hook(name, handler) {
        registeredName = name;
        executeBefore = handler;
      },
    },
  });

  assert.equal(registeredName, 'execute.before');
  assert.equal(typeof executeBefore, 'function');

  assert.throws(() => {
    executeBefore?.({ tool: 'shell', input: { command: 'git push --force' } });
  }, Error);
  assert.doesNotThrow(() => {
    executeBefore?.({ tool: 'shell', input: { command: 'git status' } });
  });
  assert.doesNotThrow(() => {
    executeBefore?.({ tool: 'read', input: { filePath: 'README.md' } });
  });
  assert.doesNotThrow(() => {
    executeBefore?.({ tool: 'shell', input: null });
  });

  assert.equal(typeof mod.Svega, 'function');
  const v1 = await mod.Svega?.({ directory: process.cwd() });
  assert.equal(typeof v1?.['tool.execute.before'], 'function');
  await assert.rejects(async () => {
    await v1?.['tool.execute.before']?.({ tool: 'bash' }, { args: { command: 'git push --force' } });
  }, Error);
  await assert.doesNotReject(async () => {
    await v1?.['tool.execute.before']?.({ tool: 'bash' }, { args: { command: 'git status' } });
  });
});
