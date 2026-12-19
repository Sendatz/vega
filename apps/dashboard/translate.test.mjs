import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fillTranslations, translateTasks } from "./translate.mjs";

async function cache(t) {
  const parent = join(homedir(), ".cache", "svega");
  await mkdir(parent, { recursive: true });
  const root = await mkdtemp(join(parent, "translation-test-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  return root;
}

test("cached translations follow source edits and retain the original tasks", async (t) => {
  const root = await cache(t);
  const items = [
    Object.freeze({ id: "one", title: "Save", contract: "Write a file." }),
    Object.freeze({ id: 2, title: "Save" }),
  ];
  assert.deepEqual(await translateTasks(items, root), new Map());
  await fillTranslations(items, root, async function* (texts) {
    assert.deepEqual(texts, ["Save", "Write a file."]);
    yield ["Save", "保存する"];
    yield ["Write a file.", "ファイルに書き込む。"];
  });
  assert.deepEqual(
    await translateTasks(items, root),
    new Map([
      ["one", { titleJa: "保存する", descriptionJa: "ファイルに書き込む。" }],
      [2, { titleJa: "保存する", descriptionJa: "" }],
    ]),
  );
  const edited = [{ ...items[0], contract: "New instructions" }];
  assert.deepEqual((await translateTasks(edited, root)).get("one"), {
    titleJa: "保存する",
    descriptionJa: "",
  });
  await fillTranslations(edited, root, async function* (texts) {
    assert.deepEqual(texts, ["New instructions"]);
    yield ["New instructions", "新しい手順"];
  });
  assert.equal(
    (await translateTasks(edited, root)).get("one").descriptionJa,
    "新しい手順",
  );
});

test("synthetic review notes reuse the local translation cache", async (t) => {
  const root = await cache(t);
  const note = "Please handle the empty response.";
  const records = [{ id: "review:task-7:3", note }];
  await fillTranslations(records, root, async function* (texts) {
    assert.deepEqual(texts, [note]);
    yield [note, "空の応答を処理してください。"];
  });
  assert.deepEqual(await translateTasks(records, root), new Map([
    ["review:task-7:3", { titleJa: "", descriptionJa: "", noteJa: "空の応答を処理してください。" }],
  ]));
});

test("an interrupted fill keeps completed work and retries only missing text", async (t) => {
  const root = await cache(t);
  const items = [{ id: "t", title: "Open", contract: "Close" }];
  await assert.rejects(
    fillTranslations(items, root, async function* () {
      yield ["Open", "開く"];
      throw new Error("offline model stopped");
    }),
    /offline model stopped/,
  );
  await fillTranslations(items, root, async function* (texts) {
    assert.deepEqual(texts, ["Close"]);
    yield ["Close", "閉じる"];
  });
  await fillTranslations(items, root, () => assert.fail("already translated"));
  assert.equal(
    (await translateTasks(items, root)).get("t").descriptionJa,
    "閉じる",
  );
});

test("one failed field does not hide other results or poison a later retry", async (t) => {
  const root = await cache(t);
  const items = [{ id: "t", title: "Show", contract: "First. ".repeat(900) }];
  await assert.rejects(
    fillTranslations(items, root, async function* () {
      yield ["Other", "別のタスク"];
      yield [items[0].contract, "  "];
      yield ["Show", "表示する"];
    }),
    /1 text/,
  );
  assert.deepEqual(
    await translateTasks([...items, { id: "other", title: "Other" }], root),
    new Map([["t", { titleJa: "表示する", descriptionJa: "" }]]),
  );
  await fillTranslations(items, root, async function* (texts) {
    assert.deepEqual(texts, [items[0].contract]);
    yield [texts[0], "最初。".repeat(900)];
  });
  assert.equal(
    (await translateTasks(items, root)).get("t").descriptionJa,
    "最初。".repeat(900),
  );
});
