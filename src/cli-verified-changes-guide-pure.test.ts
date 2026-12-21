import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

test('the Verified Changes guides link to the workflow and use the same PR identity and commands', () => {
  const guide = 'docs/architecture/verified-changes.md';
  const reference = 'skills/svega/references/cli.md';
  const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as { repository: { url: string } };
  const publishedGuide = pkg.repository.url.replace(/\.git$/u, '') + '/blob/main/' + guide;
  for (const path of [guide, reference, 'README.md', 'README.ja.md']) {
    const url = new URL('../' + path, import.meta.url);
    const text = readFileSync(url, 'utf8');
    const links = [...text.matchAll(/\]\(([^)#\s]+)/gu)].map(match => new URL(match[1] ?? '', url).href);
    const target = path === reference ? publishedGuide : new URL('../' + guide, import.meta.url).href;
    assert.ok(links.includes(target), path);
    assert.doesNotMatch(text, /\$\{?PR_(?:NUMBER|HEAD_SHA)\b/u, path);
    for (const token of ['svega pr verify-features', 'svega pr check-features', 'svega pr watch-post-merge',
      '--recheck-features', '--record-holds', 'list-holds', 'resolve-hold', '--recheck-ref']) {
      assert.ok(text.includes(token), path + ' lacks ' + token);
    }
    if (path === guide || path === reference) {
      for (const token of ['--pr <n> --by <reviewer>', '--pr <n> --mode <shadow|enforce>', 'SVEGA_PR_NUMBER',
        'SVEGA_PR_HEAD_SHA', 'svega land', 'svega work', '--auto-merge', '--merge-queue', '--stacked', '--mode stack',
        '--expected-check', '--release-check', 'resolve-hold <full-id> --by <login> --reason <text> --recheck-ref']) {
        assert.ok(text.includes(token), path + ' lacks ' + token);
      }
      for (const command of ['pr check-merge', 'pr merge', 'task check-merge', 'task merge']) {
        assert.match(text, new RegExp('svega ' + command + ' [^\n]*--risk-auto'), path);
      }
    }
    if (path === guide) {
      assert.match(text, /assert_live_head\(\)/u);
      assert.match(text, /check-features --pr "\$SVEGA_PR_NUMBER".*--trunk "\$SVEGA_MERGE_GROUP_BASE_SHA"/u);
      assert.match(text, /agents compare --input/u);
      assert.match(text, /node scripts\/vega-replay\.mjs/u);
    }
  }
});
