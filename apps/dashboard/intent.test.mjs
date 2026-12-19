import assert from "node:assert/strict";
import { test } from "node:test";
import { isOverallQuestion } from "./intent.mjs";

test("recognizes everyday Japanese requests for overall status", () => {
  for (const question of [
    "今の状況は？",
    "最近どう？",
    "どんな感じ？",
    "全体的にどう？",
    "最近どんな感じ？",
    "今どんな感じなの？",
    "現在の状況を教えて",
    "状況は？",
    "最近の状況",
    "進捗どう？",
    "いまの開発の進捗を教えてください。",
    "直近のプロジェクトはどうですか？",
    "開発全体の調子はいかがですか？",
  ]) {
    assert.equal(isOverallQuestion(question), true, question);
  }
});

test("requires the whole question to ask about overall status", () => {
  for (const question of [
    "最近の CI の状況は？",
    "task-832 の進捗どう？",
    "今の天気はどう？",
    "全体的にコストはどう？",
    "開発のリードタイムはどんな感じ？",
    "状況は？ CI も教えて",
    "最近の開発",
  ]) {
    assert.equal(isOverallQuestion(question), false, question);
  }
});
