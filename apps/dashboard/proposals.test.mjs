import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MAX_PROPOSALS, buildCliHandoff, compareProposalRollout, createProposals } from "./proposals.mjs";

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const T0 = Date.parse("2026-01-10T00:00:00.000Z");
const input = {
  hypothesis: "Parsing ids at the boundary stops the crash", acceptanceTest: "bad ids are rejected",
  recommendedLayer: "static-rules", causeId: "type/id", targetFiles: ["src/a.ts"], citations: ["task:task-1"],
};

async function store(t) {
  const root = await mkdtemp(join(tmpdir(), "dashboard-proposals-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  let clock = T0;
  return { root, proposals: createProposals({ root, now: () => (clock += 1000) }) };
}

test("a draft is persisted without an executable handoff and lists newest first", async (t) => {
  const { root, proposals } = await store(t);
  assert.deepEqual(await proposals.list(), []);
  const first = await proposals.create(input);
  assert.match(first.id, /^prop_[0-9a-f-]{12}$/);
  assert.deepEqual(
    [first.status, first.title, first.kind, first.executableHandoff, first.decidedAt, first.linkedTaskId, first.targetFiles],
    ["draft", input.hypothesis, "change", null, null, null, ["src/a.ts"]],
  );
  const second = await proposals.create({ ...input, title: "Second", kind: "bug" });
  assert.equal(second.cliHandoff, "svega task add 'Second' --bug --expected-result 'bad ids are rejected'");
  assert.deepEqual(await createProposals({ root }).list(), [second, first]);
  assert.deepEqual(await readdir(root), ["proposals.json"]);
});

test("invalid proposals are rejected and nothing is written", async (t) => {
  const { root, proposals } = await store(t);
  for (const patch of [
    { acceptanceTest: undefined }, { acceptanceTest: " -- " }, { hypothesis: "" }, { recommendedLayer: "production" },
    { targetFiles: ["src/../../b"] }, { targetFiles: ["/etc/passwd"] }, { targetFiles: "a" }, { causeId: "x y" },
    { kind: "rule" }, { title: " " },
  ]) await assert.rejects(proposals.create({ ...input, ...patch }), RangeError, JSON.stringify(patch));
  await assert.rejects(proposals.create(null), RangeError);
  assert.deepEqual(await readdir(root), []);
});

test("only an approved proposal exposes its handoff and links a task", async (t) => {
  const { proposals } = await store(t);
  const { id, cliHandoff } = await proposals.create(input);
  const unapproved = { name: "RangeError", message: "Proposal must be approved before linking a task" };
  await assert.rejects(proposals.linkTask(id, { taskId: "task-1" }), unapproved);
  await assert.rejects(proposals.decide(id, { decision: "draft" }), RangeError);
  await assert.rejects(proposals.decide("prop_missing", { decision: "approved" }), RangeError);
  const approved = await proposals.decide(id, { decision: "approved", note: "ok\u0000 " + "x".repeat(600) });
  assert.deepEqual([approved.status, approved.executableHandoff, approved.decisionNote.length], ["approved", cliHandoff, 500]);
  assert.equal(approved.decidedAt, approved.updatedAt);
  for (const taskId of ["w1", "task-1;rm", "task-12345678901", undefined])
    await assert.rejects(proposals.linkTask(id, { taskId }), RangeError);
  assert.equal((await proposals.linkTask(id, { taskId: "task-7" })).linkedTaskId, "task-7");
  const rejected = await proposals.decide(id, { decision: "rejected" });
  assert.deepEqual([rejected.executableHandoff, rejected.linkedTaskId, rejected.decisionNote], [null, null, null]);
  await assert.rejects(proposals.linkTask(id, { taskId: "task-7" }), unapproved);
  assert.deepEqual(await proposals.list(), [rejected]);
});

test("concurrent creates are all kept and the oldest are evicted at the limit", async (t) => {
  const { root, proposals } = await store(t);
  const seed = await proposals.create(input);
  const entry = (index) => ({ ...seed, id: "prop_" + String(index).padStart(12, "0") });
  await writeFile(join(root, "proposals.json"), JSON.stringify(Array.from({ length: MAX_PROPOSALS }, (_, index) => entry(index))));
  const created = await Promise.all([proposals.create(input), proposals.create(input)]);
  const ids = (await proposals.list()).map(({ id }) => id);
  assert.equal(ids.length, MAX_PROPOSALS);
  assert.deepEqual(ids.slice(0, 3), [created[1].id, created[0].id, entry(0).id]);
  assert.equal(ids.at(-1), entry(MAX_PROPOSALS - 3).id);
});

test("edited store entries cannot inject a command or skip approval", async (t) => {
  const { root, proposals } = await store(t);
  const draft = await proposals.create(input);
  const file = join(root, "proposals.json");
  const [saved] = JSON.parse(await readFile(file, "utf8"));
  await writeFile(file, JSON.stringify([
    { ...saved, cliHandoff: "rm -rf /", executableHandoff: "rm -rf /" },
    { ...saved, linkedTaskId: "task-1" }, { ...saved, status: "approved" }, { ...saved, targetFiles: ["../x"] }, null,
  ]));
  assert.deepEqual(await proposals.list(), [draft]);
});

test("handoff text stays inert inside single quotes and never starts with a dash", async (t) => {
  assert.equal(
    buildCliHandoff({ title: "it's $(id) `id`\n\u0007", acceptanceTest: "'; rm -rf / #" }),
    "svega task add 'it'\\''s $(id) `id`' --change --expected-result ''\\''; rm -rf / #'",
  );
  const { proposals } = await store(t);
  const { cliHandoff } = await proposals.create({ ...input, title: "--owner", acceptanceTest: "- passes" });
  assert.equal(cliHandoff, "svega task add 'owner' --change --expected-result 'passes'");
  for (const [hidden, visible] of [["\u0001--help", "help"], ["\u0000 - --branch=evil", "branch=evil"], ["\u0085-\u009b-he\u0080lp", "help"]]) {
    const operands = { title: hidden, acceptanceTest: hidden };
    const handoffs = [buildCliHandoff(operands), (await proposals.create({ ...input, ...operands })).cliHandoff];
    assert.deepEqual(handoffs, Array(2).fill(`svega task add '${visible}' --change --expected-result '${visible}'`));
  }
  for (const patch of [{ title: "\u0001---" }, { acceptanceTest: "\u0001---" }]) {
    assert.throws(() => buildCliHandoff({ title: "a", acceptanceTest: "b", ...patch }), RangeError);
    await assert.rejects(proposals.create({ ...input, ...patch }), RangeError);
  }
});

test("rollout comparison covers every status and escalates one layer on recurrence", () => {
  const proposal = { linkedTaskId: "task-7", causeId: "type/id", recommendedLayer: "static-rules" };
  const records = [{ id: "task-7", stage: "merged", landing: { mergedAt: new Date(T0).toISOString() } }];
  const at = (offset, patch) => ({ causeId: "type/id", taskId: "task-1", at: T0 + offset, ...patch });
  const compare = (patch, options) => compareProposalRollout({ ...proposal, ...patch }, { records, now: T0 + 2 * DAY, ...options });
  assert.equal(compare({ linkedTaskId: null }).status, "unlinked");
  assert.deepEqual([compare({}, { records: [] }).status, compare({}, { records: [] }).taskStage], ["in-flight", "unknown"]);
  assert.equal(compare({}, { records: [{ id: "task-7", stage: "in-review" }] }).taskStage, "in-review");
  const observing = compare({}, { now: T0 + HOUR / 2, occurrences: [at(-HOUR / 4), at(-HOUR * 0.75)] });
  assert.deepEqual([observing.status, observing.preCount, observing.postCount], ["observing", 1, 0]);
  const before = [at(-2 * DAY), at(-1), at(-3 * DAY), at(-1, { causeId: "other" }), at(30_000, { taskId: "task-7" }), at(0)];
  const holding = compare({}, { occurrences: before });
  assert.deepEqual([holding.status, holding.preCount, holding.postCount, holding.feedbackLayer], ["holding", 2, 0, null]);
  const recurred = compare({}, { occurrences: [...before, at(DAY)] });
  assert.deepEqual([recurred.status, recurred.preCount, recurred.postCount, recurred.feedbackLayer], ["recurred", 2, 1, "types"]);
  assert.match(recurred.summaryJa, /マージ前2件、マージ後1件.*types/);
  const regressions = [{ causeId: "type/id", taskId: "task-2", detectedAt: new Date(T0 + HOUR).toISOString() }];
  for (const [recommendedLayer, expected] of [["runtime-checks", "static-rules"], ["formal-models", "formal-models"], [undefined, "types"]])
    assert.equal(compare({ recommendedLayer }, { regressions }).feedbackLayer, expected);
});

test("rollout comparison without a regression feed or a cause id is unavailable instead of holding", () => {
  const mergedAt = new Date(T0).toISOString();
  const options = { records: [{ id: "task-7", stage: "merged", landing: { mergedAt } }], now: T0 + DAY };
  const regressions = [{ causeId: "type/id", taskId: "task-2", detectedAt: new Date(T0 + HOUR).toISOString() }];
  for (const [causeId, feed, reason] of [
    ["type/id", {}, /未測定/], ["type/id", { regressions: null }, /未測定/], [null, {}, /未測定/], [null, { regressions: null }, /未測定/],
    [null, { regressions }, /測定できません/], [undefined, { occurrences: [] }, /測定できません/],
  ]) {
    const { summaryJa, ...result } = compareProposalRollout({ linkedTaskId: "task-7", causeId }, { ...options, ...feed });
    assert.deepEqual(result, { status: "unavailable", mergedAt, preCount: null, postCount: null, feedbackLayer: null });
    assert.match(summaryJa, reason);
  }
});
