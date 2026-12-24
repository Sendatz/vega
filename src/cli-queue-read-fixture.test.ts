import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { installFakeGh } from './cli-landing-install.test.fixture.js';
import { tryRunInstalledFakeGhInProcess } from './cli-landing.test.fixture.js';

const trunk = '1'.repeat(40);
const head = '2'.repeat(40);
const query = 'query=query($owner:String!,$name:String!,$branch:String!,$qualified:String!)'
  + '{repository(owner:$owner,name:$name){nameWithOwner ref(qualifiedName:$qualified){name target{oid}} mergeQueue(branch:$branch){id}}}';
const bare = [
  'api', 'graphql', '-f', query, '-f', 'owner=org', '-f', 'name=repo',
  '-f', 'branch=main', '-f', 'qualified=refs/heads/main',
];
const forms = [bare, [...bare, '--hostname', 'github.com']];
const absent = {
  data: { repository: { nameWithOwner: 'org/repo', ref: { name: 'main', target: { oid: trunk } }, mergeQueue: null } },
};

function install(context: TestContext, marker: boolean): (args: readonly string[]) => { exitCode: number | null; stdout: string } {
  const root = mkdtempSync(join(tmpdir(), 'svega-queue-read-'));
  context.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, '.git'));
  writeFileSync(join(root, '.git', 'HEAD'), 'ref: refs/heads/main\n');
  const bin = join(root, 'bin');
  installFakeGh(bin, join(root, 'gh.log'), head, trunk);
  if (marker) writeFileSync(join(bin, 'gh-queue-absence'), '');
  return args => {
    const result = tryRunInstalledFakeGhInProcess(args, { cwd: root, env: { PATH: bin } });
    assert.ok(result);
    return { exitCode: result.exitCode, stdout: result.stdout.toString() };
  };
}

test('fake gh answers the repository queue read with and without the github.com hostname', context => {
  const gh = install(context, true);
  for (const args of forms) {
    const result = gh(args);
    assert.equal(result.exitCode, 0, `${args.length} arguments`);
    assert.deepEqual(JSON.parse(result.stdout), absent);
  }
});

test('fake gh rejects the repository queue read without the queue absence marker', context => {
  const gh = install(context, false);
  for (const args of forms) assert.deepEqual(gh(args), { exitCode: 1, stdout: '' }, `${args.length} arguments`);
});

test('fake gh rejects every changed, missing or extra repository queue read token', context => {
  const gh = install(context, true);
  const rejected = [
    ...forms.flatMap(args => args.map((token, index) => args.with(index, `${token}x`))),
    ...forms.flatMap(args => [args.slice(0, -1), [...args, 'extra']]),
    [...bare, '--hostname', 'github.example'],
    [...bare, '--hostname=github.com'],
    bare.with(9, 'branch=other').with(11, 'qualified=refs/heads/other'),
    bare.with(3, 'query=mutation($owner:String!){deleteRef(input:{refId:$owner}){clientMutationId}}'),
    bare.with(3, 'query=query($owner:String!,$name:String!){repository(owner:$owner,name:$name){id}}'),
  ];
  for (const [index, args] of rejected.entries()) {
    assert.deepEqual(gh(args), { exitCode: 1, stdout: '' }, `rejected case ${index}`);
  }
});
