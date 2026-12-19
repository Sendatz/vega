import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createPullRequestReader } from "./pr.mjs";
import { fillTranslations } from "./translate.mjs";

const repo = "example/project";
const pr = {
  number: 17,
  title: "Save",
  body: "Write a file.",
  url: "https://github.com/example/project/pull/17",
  createdAt: "2024-01-01T00:00:00Z",
  updatedAt: "2024-01-02T00:00:00Z",
  state: "MERGED",
};

async function cache(t) {
  const parent =
    process.env.SVEGA_CACHE_DIR ||
    join(process.env.XDG_CACHE_HOME || join(homedir(), ".cache"), "svega");
  await mkdir(parent, { recursive: true });
  const root = await mkdtemp(join(parent, "pr-test-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  await fillTranslations(
    [{ title: pr.title, contract: pr.body }],
    root,
    async function* () {
      yield [pr.title, "保存する"];
      yield [pr.body, "ファイルに書き込む。"];
    },
  );
  return root;
}

test("opens historical PRs by number and reuses local title and body translations", async (t) => {
  const root = await cache(t);
  const calls = [];
  const read = createPullRequestReader({
    repo,
    root,
    command(bin, args) {
      calls.push([bin, ...args]);
      return JSON.stringify(pr);
    },
  });
  assert.equal(calls.length, 0);
  const [first, second] = await Promise.all([read(17), read(17)]);
  assert.deepEqual(first, {
    ...pr,
    titleJa: "保存する",
    bodyJa: "ファイルに書き込む。",
  });
  assert.deepEqual(second, first);
  assert.deepEqual(await read(17), first);
  assert.equal(calls.length, 1);
  const [call] = calls;
  assert.deepEqual(call.slice(0, 4), ["gh", "pr", "view", "17"]);
  assert.equal(call[call.indexOf("--repo") + 1], repo);
  assert.deepEqual(
    call[call.indexOf("--json") + 1].split(",").sort(),
    Object.keys(pr).sort(),
  );
});

test("an open PR can have no description and refreshes after one minute", async (t) => {
  const root = await cache(t);
  t.mock.timers.enable({ apis: ["Date"] });
  let current = { ...pr, state: "OPEN", body: "" };
  const read = createPullRequestReader({
    repo,
    root,
    command: () => JSON.stringify(current),
  });
  const opened = await read(17);
  assert.deepEqual(opened, { ...current, titleJa: "保存する", bodyJa: "" });
  current = pr;
  t.mock.timers.tick(59_999);
  assert.deepEqual(await read(17), opened);
  t.mock.timers.tick(1);
  assert.equal((await read(17)).state, "MERGED");
});

test("offline mode, missing repositories and invalid numbers never launch gh", async () => {
  let calls = 0;
  const command = () => {
    calls++;
  };
  await assert.rejects(
    createPullRequestReader({ repo, command, offline: true })(17),
  );
  await assert.rejects(createPullRequestReader({ command })(17));
  const read = createPullRequestReader({ repo, command });
  for (const invalid of [
    null,
    0,
    -1,
    1.5,
    "--help",
    Number.MAX_SAFE_INTEGER + 1,
  ])
    await assert.rejects(read(invalid));
  assert.equal(calls, 0);
});

test("failed lookups can retry and an unreadable translation cache preserves original text", async () => {
  const responses = [
    "?",
    JSON.stringify({ ...pr, number: 18 }),
    JSON.stringify(pr),
  ];
  const read = createPullRequestReader({
    repo,
    root: import.meta.filename,
    command: () => responses.shift(),
  });
  await assert.rejects(read(17));
  await assert.rejects(read(17));
  assert.deepEqual(await read(17), { ...pr, titleJa: "", bodyJa: "" });
});

test("disabled translation keeps cached fields and falls back to the current PR body", async (t) => {
  const root = await cache(t);
  const previous = process.env.VEGA_TRANSLATE;
  process.env.VEGA_TRANSLATE = "0";
  t.after(() => {
    if (previous === undefined) delete process.env.VEGA_TRANSLATE;
    else process.env.VEGA_TRANSLATE = previous;
  });
  const other = {
    ...pr,
    number: 18,
    url: "https://github.com/example/project/pull/18",
    body: "A different change.",
  };
  const read = createPullRequestReader({
    repo,
    root,
    command: (_, args) => JSON.stringify(args[2] === "17" ? pr : other),
  });
  assert.equal((await read(17)).bodyJa, "ファイルに書き込む。");
  assert.deepEqual(await read(18), {
    ...other,
    titleJa: "保存する",
    bodyJa: "",
  });
});
