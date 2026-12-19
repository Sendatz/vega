import { test } from "node:test";
import assert from "node:assert/strict";
import { csv } from "./ui/export.mjs";
test("CSV preserves ordering and quoted task names without evaluating formulas", () => {
  const output = csv(
    [
      { id: "task-10", title: " =1+2" },
      { id: "task-5", title: '一,二"三' },
    ],
    false,
  );
  assert.ok(output.startsWith("\uFEFF"));
  assert.ok(output.includes('"\' =1+2"'));
  assert.ok(output.includes('"一,二""三"'));
  assert.ok(output.indexOf("task-10") < output.indexOf("task-5"));
  assert.ok(
    !csv(
      [{ jobId: "job", passed: false, task: { title: "private" } }],
      true,
    ).includes("private"),
  );
});

test("export keeps the original alongside its Japanese translation", () => {
  const output = csv(
    [{ title: "翻訳", originalTitle: "English", titleJa: "翻訳" }],
    false,
  );
  assert.match(output, /"English","翻訳"/);
});
