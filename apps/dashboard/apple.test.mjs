import assert from "node:assert/strict";
import childProcess from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { generateApple } from "./apple.mjs";

test("Apple responses through a subprocess pipe", { skip: process.platform !== "darwin" }, async (t) => {
  const root = await mkdtemp(join(tmpdir(), "vega-apple-"));
  t.after(() => rm(root, { recursive: true, force: true }));

  const fixture = `
    let input = "";
    process.stdin.setEncoding("utf8");
    process.stdin.on("data", chunk => { input += chunk; });
    process.stdin.on("end", () => {
      if (JSON.parse(input).stream) {
        process.stdout.write(JSON.stringify("確認中。") + "\\n");
        process.stdout.write(JSON.stringify("完了。") + "\\n");
      } else {
        process.stdout.write("  完了。\\n");
      }
    });
  `;
  const execFile = childProcess.execFile;
  t.mock.method(childProcess, "execFile", (_command, _args, options, callback) =>
    execFile(process.execPath, ["-e", fixture], options, callback));
  syncBuiltinESMExports();
  t.after(() => {
    t.mock.restoreAll();
    syncBuiltinESMExports();
  });

  const request = { root, operation: "task-ask" };
  await t.test("decodes streamed JSON lines", async () => {
    const deltas = [];
    await generateApple(request, {
      signal: AbortSignal.timeout(5000),
      delta: async (text) => { deltas.push(text); },
    });
    assert.deepEqual(deltas, ["確認中。", "完了。"]);
  });

  await t.test("returns trimmed text for a non-streamed response", async () => {
    assert.equal(await generateApple(request), "完了。");
  });
});
