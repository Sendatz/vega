# `@sendatz/vega` (`svega`)

[English](README.md)

**Vega はコードの変更をチェックし、タスクごとにレビューとマージの状況を記録します。**

`@sendatz/vega` (`svega`) は、AI 支援によるソフトウェア開発向けの CLI およびルール管理ツールです。設定・キャッシュ・ロック・実行結果を対象の作業ツリーの外に保存し、エージェントによるレビューの前に静的チェックを実行します。どの開発ツールからも、通常のターミナルからも利用できます。

---

## 変更を確認する手順

変更をチェックする → 別の担当者が確認して記録する → PR をマージできるか確認する。

1. **静的チェックと操作制限.** エージェントがレビューする前に、標準チェックとプロジェクト固有の静的チェックを実行します。チェックを無効にする新しい記述や `filePatternChecks` の一致を検出し、開発ツールのフックで危険なコマンド実行や保護対象ファイルへの書き込みを止めます。
2. **別の担当者による確認.** 実装していない別の担当者が実際の入口から動作を確認し、コミットに対する確認結果と根拠を記録します。パッチ ID とルールのハッシュが一致するクリーンなリベースでは、有効なレビュー記録を引き継げます。
3. **マージ条件の確認と再発防止.** マージ前に対象ブランチとの差分やルール要件を確認します。Git 履歴や実行履歴で繰り返す問題が見つかったら、チェックや操作制限として追加できます。

### 作業ツリー外の保存と共通ルール

- **作業ツリーの外に保存.** 設定は `~/.config/svega`（または `$XDG_CONFIG_HOME/svega`）、キャッシュ・作業ツリー・ロック・記録は `~/.cache/svega`（または `SVEGA_CACHE_DIR`）に保存します。利用者が承認したプロジェクトコマンドは、その実行環境が許可する範囲へ書き込みを行えます。
- **共通ルールと適用順.** ルールセットは `personal → org → team → product → project → repo` の順で重ね合わせます。上位の共通ルールで `enforce: "locked"` を指定した項目は、リポジトリ側の設定から上書きや無効化ができません。
- **任意連携.** 基本機能は **Node.js 22 以上と Git だけ** で動作します。開発ツール連携は **Claude Code・Codex・Cursor・Windsurf・Gemini CLI・OpenCode・Grok Build・Devin CLI・T3** に対応しており、スキル・ネイティブフック・CLI を使います（MCP サーバーは不要です）。作業環境の管理ツール（Git worktree・Orca・T3・Conductor・Superset・Vibe Kanban）や `pstack` は任意です。

---

## クイックスタート

**動作要件:** Linux、macOS、または Windows、Node.js 22 以上、Git。（`svega pack bundle`、`svega pack export-shared`、アーカイブ形式のルールセットには `PATH` 上の `tar` が必要です。）

GitHub から直接インストールします（npm 公開後はパッケージ名でも導入できます）。

```sh
npm install -g github:Sendatz/vega
# npm 公開後:
npm install -g @sendatz/vega
```

Git リポジトリで初期設定を行い、プロジェクト用のルール案を確認・適用します。

```sh
svega init                   # 検出した開発ツールにスキルと安全フックを組み込む
svega pack generate         # スクリプト・CI・履歴からルール案を作成（コマンドは実行しない）
svega pack generate --apply # ルール書き出し・チェックサム固定・配布元の承認・既存指摘の記録を実行
svega check                  # 現在の変更に静的チェックを実行
```

### `/svega` スキルとセッション開始時の案内

導入済みの開発ツールでは `/svega` が共通の入口です。設定や作業内容をそのまま依頼します。

```text
/svega このリポジトリのチェックを設定して
```

```text
/svega 検索結果が0件のときに画面が空白になります。再現して修正してください。
```

**Claude Code**・**Codex**・**Gemini CLI**・**Devin CLI** では、`svega init` が読み取り専用の `SessionStart` フック（`svega hook session-start <tool>`）を登録します。標準チェックのみのリポジトリでは設定の案内を 1 行表示し、承認待ちのプロジェクトコマンドがある場合は `svega trust status` を案内します。設定済みのリポジトリや Git 外では、更新の案内が必要な場合を除き何も表示しません。セッション開始時の案内を止めるには `SVEGA_SESSION_REMINDER=off`（互換用の `SVEGA_SESSION_NUDGE=off` も有効）を設定します。

### ワーカーの起動方法を選ぶ

今回の作業でワーカーをどう起動するかは `/svega` に伝えます。スキルは選択を `svega context` に渡します。direct の場合は `svega context --worker-launch direct --json` を実行します。Orca を選ぶ指定は `--worker-launch orca` です。`--worker-launch auto` は既定値で、指定なしと同じです。選択が有効なのはその呼び出しだけで、`context` はエージェントを起動しません。

- **`auto`**（指定なし）: 既定の起動方法です。
- **`orca`**: 使用中または利用可能な Orca を使い、なければエラーになります。ワーカーの作成と追跡は Orca が行います。
- **`direct`**: 選べるのは利用者本人だけです。開発ツールが許可する場合に、割り当てられたハーネスをタスクの作業ツリーで非対話実行します。Orca はこのワーカーを追跡しません。失敗しても別の起動方法には切り替えず、チェックと独立レビューは変わらず必要です。

```text
/svega この作業は direct のワーカーを使って。検索結果が0件のときの表示を直して。
```

Claude Code の direct ワーカーは、依頼内容を標準入力から読みます。`MODEL_ID` には省略しない正確なモデル ID を設定します。`REQUEST_FILE` には、コーディネーターが作業ツリーの外に書いた信頼できる依頼ファイルを設定します。実行中の権限確認には回答できません。権限確認の回避は指定しないでください。

```sh
claude -p --model "${MODEL_ID:?}" --output-format json --no-session-persistence < "${REQUEST_FILE:?}"
```

`--worker-launch` には、このオプションに対応したバージョンの CLI が必要です。`svega context --help` で確認してください。

### 旧バージョンからのアップデート

開発ツール上で `/svega` にそのまま任せると、本体更新から設定移行まで自動で実行します。

```text
/svega Vega を最新にアップデートして
```

`/svega` は導入元（GitHub・npm・ローカルの Git クローン）に合わせて CLI を更新し、`svega upgrade --apply` でフック・スキル・ローカルのルールファイルを移行します。また、手動で CLI を更新したあとに `/svega` を使った場合も、古いフック・スキル・ルール形式が残っていれば自動で `svega upgrade --apply` を実行します。

ターミナルから手動で更新する場合は以下を実行します。

```sh
svega upgrade --check-remote         # 上流の最新コミットや npm リリースを読み取り専用で確認
npm install -g github:Sendatz/vega   # npm 公開後: npm install -g @sendatz/vega@latest
svega upgrade                        # フック・スキル・ローカルルールの移行内容を確認（オフライン）
svega upgrade --apply                # コンテンツ指紋を検証して一括更新しチェックサムを再固定
svega doctor                         # 最新状態になっているか確認
```

ローカルのアップグレード検査は常にオフラインで実行され、同梱スキル（ネストされたリファレンスを含む）の SHA-256 コンテンツ指紋とフック定義の意味的整合性を検証します。ローカルで手動編集されたスキルコピーや Vega 管理外のプラグインは上書きせず、手動確認項目として報告します。

旧バージョンのコマンド名（`svega rules`・`svega work`・`svega verify`・`svega verdict`・`svega land` 等）や既存の `w1` タスクも互換エイリアスとして引き続き動作します。

---

## チェック設定の段階

`svega status` と `svega check` はリポジトリのチェック設定を次の 3 段階で表示します。

### `built-in-only` — 標準チェックのみ

ルール設定ファイルを作らずに Git リポジトリで `svega status` や `svega check` を実行できます。Vega はプロジェクト構成を自動検出し、標準チェック（`tsc`/`vue-tsc`、`js-syntax`、コード規約のチェック、警告やチェックを無効にする記述の確認）を実行します。スキップしたチェックの理由と、チェック対象外の `package.json`・CI コマンドも表示します。

```sh
svega status   # チェック設定・チェック対象外のコマンド・未完了のタスク・次の操作を表示
svega check    # 今回の差分で増えた指摘やチェック無効化の記述を検出
```

### `custom-configured` — 独自のチェック・テスト・手順を設定済み

`svega pack generate --apply` で作業ツリーの外にプロジェクト用ルールセットを作成します。必要に応じてファイル内の文字列・正規表現チェック（`filePatternChecks`）や動作確認の対象（`verify.targets`）を追加できます。以下の例ではルールセット ID を `search-app` としています（実際に `svega pack generate` が表示した ID に置き換えてください）。

```sh
svega pack generate --apply
svega pack add-pattern-check search-app --id no-debugger-statement --pattern 'debugger;' --files 'src/**/*.js' --reason 'Remove the debugger statement before merging.'
svega pack show-active        # 適用中のルールと定義元のファイル・配布元を表示
svega test --mode unit         # 名前付きのテストを実行（隔離設定があれば --isolated を追加）
svega test-ui                  # 設定した Playwright や独自の画面確認を実行
```

`test-ui` は 30 分（1800000 ミリ秒）でコマンドを停止します。上限を変えるには、ルールセットまたは `.svega.json` の `verify.timeoutMs` に正の整数を指定します。タイムアウトは、その後コマンドが終了コード 0 で終了してもエラーです。切り離された子プロセスの後始末は保証しません。

これらのチェックはフォアグラウンドの処理として実行してください。同じプロセス管理の対象は、`test-ui` とその `verify` コマンド、独自のチェックと設定したテストコマンド、Vega が計測する Node のテスト単位ごとの実行です。Linux と macOS ではコマンドごとに専用のプロセスグループを作り、コマンドの完了時や停止時に、そのグループに残ったプロセスを終了します。意図してグループを抜けるサービスや、実行前から動いているサービスは対象外なので、自分で管理してください。Windows では、システムの Windows PowerShell が用意する Job Object の中でコマンドを実行します。用意できない場合は、管理なしでは実行せず、コマンドの実行を拒否します。Windows の起動準備にかかる時間もタイムアウトに含まれます。コマンドを停止した後は、出力が閉じるのを短時間待つことがあります。対象は今回の実行で起動したコマンドだけです。システム全体のプロセスは調べません。異常終了や、確認できない再起動の後の後始末は保証しません。

`filePatternChecks` はシェルを起動せずプロセス内でファイル内容を照合します。`debugger;` のような文字列指定はコメント内も含めて一致を検出し、既定では変更行の指摘だけを対象にします。

### `shared-rules-locked` — 上書きできない共通ルールあり

運用が固まったプロジェクト用ルールセットからチーム・組織向けの配布用コピーを書き出し、必須ルールに `enforce: "locked"` を設定できます。

```sh
svega pack export-shared search-app --to team --match-repo example/search-app
```

このコマンドは共有用のルール設定ファイル（またはアーカイブ）を別ファイルとして出力し、メンバー向けの登録コマンドを表示します。既定では実行コマンドを含む `checks`・`tests`・`verify` を除外して書き出し（含める場合は `--include-checks-tests-and-verify` を指定）、同僚の環境へ自動的に配布・有効化することはありません。

上書きできない共通ルールに `guard.requirePassingReview`、`svega task`、`svega pack find-recurring-issues` を組み合わせると、複数リポジトリ横断で独立レビューを運用できます。手順の詳細は [並行タスク手順（英語）](skills/svega/playbooks/parallel-tasks.md) と [再発防止手順（英語）](skills/svega/playbooks/prevent-recurring-issues.md) を参照してください。

---

## 繰り返す修正を見つける

修正内容は、コミットメッセージの最後の段落に `Invariant`・`Feature`・`Repro` トレーラーを付けて記録します。

```text
fix(invoices): store refund totals in cents

Invariant: invoice.minor-units
Feature: invoicing
Repro: test/refund-total.test.ts
```

次のコマンドで、2 回以上起きた原因を一覧にします。Vega は直近の Git コミット（既定は 100 件、`--lookback` で変更）と、失敗または差し戻しになった実行履歴を読み取ります。

```sh
svega pack find-recurring-issues --min-occurrences 2 --json
```

`Invariant` が同じ修正は、ディレクトリが違っても 1 つの原因にまとまります。その中で `Repro` が同じ記録は 1 件と数えます。`Repro` は文字列として比較するだけで、Vega が実行することはありません。

`causes[].coverage` の `totalOccurrences` は重複をまとめた後の件数です。`representedOccurrences` は過去の事例で試せるルールを適用できた件数で、残りの参照元が `uncoveredRefs` に並びます。このルールは、`db/migrations/` 配下の修正やメッセージに書かれた破壊的なコマンドといった機械的なパターンから作られます。`representedOccurrences` に含まれていても、ルールが検出できたとは限りません。

| `causes[].replay.verdict` | 意味 |
| --- | --- |
| `caught` | ルールが過去の違反を 1 件以上検出して見逃しがなく、正しいとみなした近くの追跡ファイル（1 件以上）をすべて許可しました。すべての件が確認対象に含まれています。 |
| `false-positive` | ルールがそのような正しいとみなしたファイルに一致しました。使う前に対象を絞ってください。 |
| `inconclusive` | 判定する材料が足りません。過去の事例で試せるルールがない場合や、確認対象外の件がある場合などです。理由は `replay.reason` を確認してください。 |

`missed` は、ルールが過去の違反を見逃したことを示します。見逃しと誤検出が両方ある場合、全体の判定は `false-positive` になります。`caught` は近くの追跡ファイルに基づく経験則の判定で（`replay.basis` は `tracked-neighbor-heuristic`）、再発の可能性は残ります。このコマンドは結果を報告するだけで、ルールは追加しません。

`Invariant` のない修正は、まず機械的なパターンごとに別々のグループにまとめます。どのパターンにも当てはまらない修正だけをディレクトリごとにまとめます。どのグループも単独でしきい値に届く必要があります。たとえば、パターンに当てはまる `lib/config.json` の修正 1 件と `lib/total.ts` の修正 1 件は、同じ `lib` にあっても合わせて 2 件にはなりません。

ディレクトリでまとめたグループは `basis: "directory-fallback"`、`confidence: "low"` になります。`Repro` と `Feature` は使わず、過去の事例で試せるルールもないため `inconclusive` のままです。調査の手がかりとして扱ってください。

---

## トラッカーの課題を Scout 候補に取り込む

1 回の実行で選ぶ入力元は、ローカル Vega JSON、GitHub、Linear のいずれか 1 つです。
トラッカー入力では `tickets` レンズだけを使います。GitHub のプルリクエストとクローズ済み課題を除外します。
Linear のアーカイブ済み・完了・キャンセル・重複課題も除外します。
候補 ID には `tickets:` が付きます。例は `tickets:github:41632`、`tickets:linear:fcbf810c-5708-4ef6-b6e9-c09586a81089`、`tickets:local-8` です。GitHub の ID は API のデータベース ID で、人が見る課題番号とは異なります。Linear の ID は課題 ID です。
タイトルは信頼しない表示データとして扱います。Scout は説明やコマンドを評価しません。
外部候補はすべて人の承認が必要です。Scout はタスクを作成せず、課題も更新しません。
Vega はトラッカーの認証情報を扱いません。課題の状態はトラッカーが管理し、Vega は試行の記録を保存します。
`--dry-run` は候補一覧をプレビューします。外すと既存の検出候補一覧を置き換えます。

ローカル Vega JSON は `{ "id": "...", "title": "..." }` を要素とする `tickets` 配列です。次の JSON をワークツリー外の未使用の新しいファイルに保存し、そのパスをローカル例で指定してください。

```json
{"tickets":[{"id":"local-8","title":"Document the keyboard shortcuts"}]}
```

入力元ごとの例は 1 回に 1 つ実行してください。

```sh
svega scout --source tickets --backlog "$HOME/vega-tickets.json" --dry-run --json
```

```sh
gh api 'repos/OWNER/REPO/issues?state=open&per_page=100' --paginate --slurp | svega scout --tracker github --backlog - --dry-run --json
```

```sh
svega scout --tracker linear --backlog "$HOME/linear-issues.json" --dry-run --json
```

Linear では前ページの `endCursor` を `after` に渡して次のページを取得し、`hasNextPage` が false になるまで続けます。全ページは順序を保ち、それぞれの `data` ラッパーを含めて 1 つの JSON 配列に保存するか、完全な応答 1 件を保存してください。エラーや途中で切れた一覧は使わないでください。静的なエクスポートだけでは先頭ページの欠落を確認できません。

```graphql
query Issues($after: String) {
  issues(first: 100, after: $after) {
    nodes { id title url archivedAt state { type } }
    pageInfo { hasNextPage endCursor }
  }
}
```

## タスクの並列実行を計画する

タスクの登録やワーカーの起動をせずに、並列で進められるタスクを確認できます。`format` は `parse` に依存するため、`Wave 1: parse, docs` と `Wave 2: format` が表示されます。

```sh
svega task plan-waves --tasks - <<'JSON'
[
  {"id":"parse","title":"Parse CSV","ownedPaths":["src/parse.ts"]},
  {"id":"docs","title":"Document CSV","ownedPaths":["README.md"]},
  {"id":"format","title":"Format rows","ownedPaths":["src/format.ts"],"dependsOn":["parse"]}
]
JSON
```

実装ごとに作業ツリーを分け、同じファイルを編集するタスクは順番に進めます。マージする前に、各変更を実装者以外の担当者にレビューしてもらいます。

`plan-waves` はプレビューだけで、何も起動しません。`svega job-run run` はジョブごとにビルダーとベリファイアのエージェントを起動します。ジョブをマニフェストとしてリポジトリの外（例: `~/svega-jobs/csv.json`）に保存します。各ジョブには `id` と `role` が必要です。`prompt` には作業内容を書き、省略するとジョブ ID が使われます。`ownedPaths` はリポジトリからの相対パスで書きます。

```json
[
  {"id":"parse","role":"implement","prompt":"Parse CSV rows in src/parse.ts.","ownedPaths":["src/parse.ts"]},
  {"id":"docs","role":"implement","prompt":"Document CSV support in README.md.","ownedPaths":["README.md"]},
  {"id":"format","role":"implement","prompt":"Format parsed rows in src/format.ts.","ownedPaths":["src/format.ts"],"dependsOn":["parse"]}
]
```

`svega task plan-waves --tasks ~/svega-jobs/csv.json` は同じファイルを読み、上のプランを表示します。実行するときは、`svega agents list` に表示される異なる 2 つのターゲットを指定します。

```sh
svega job-run run --jobs ~/svega-jobs/csv.json --parallel 2 --max-diff-lines 40 \
  --builder claude --verifier codex
```

- `--parallel 2` は同時に最大 2 ジョブを実行します。同じウェーブのジョブは、所有パス、`features`、`resources` を共有できません。`ownedPaths` のないジョブは単独で実行されます。
- 各ジョブが変更できるのは `ownedPaths` の範囲だけで、変更行数（追加と削除の合計）は 40 行までです。超えた場合はビルダーに差し戻され、それでも収まらなければ失敗します。
- `parse` が通らなければ `format` はスキップされ、失敗として数えられます。どのジョブの作業ツリーも同じベースコミットから始まるため、`format` から `parse` の変更は見えません。

[並行タスク手順（英語）](skills/svega/playbooks/parallel-tasks.md)に沿って通知をまとめ、文面が同じでも個別の結果はすべて残します。

---

## 不具合修正を追跡する

`svega task` は、実行結果・チェック結果・別の担当者による確認結果・Git/PR の状態をもとにタスクの進捗を記録します。

```text
created ─► (不具合: base-result-recorded) ─► in-progress ─► checks-passed ─► review-passed ─► merged
   ▲                                           ▲  │             │               │
   │                                           └──┴─────────────┴───────────────┘ (新しいコミット・確認差し戻し)
   └────────── stopped（未完了のどの段階からでも終了可能）─────────────────────────┘
```

通常の機能変更では `created → in-progress → checks-passed → review-passed → merged` の順に進みます。不具合修正では通常、変更前のコードで失敗を再現して記録してから修正に進みます。未完了のどの段階からでも作業を終了（`stopped`）できます。

**例の前提:** `search-app` リポジトリには、検索結果が 0 件のときに失敗する Node テスト `test/search.test.js` がすでにあるものとします。以下の `task-1` は `svega task add` が表示した自分のタスク ID に置き換えて実行してください。

```sh
svega task add "検索結果が0件のときの表示を修正" --bug --owner implementer
# Created task-1  検索結果が0件のときの表示を修正 (bug)
svega task reproduce task-1 -- node --test test/search.test.js
```

タスクを実装するハーネス（実行ツール）とモデルを記録するには、作成時に両方を指定します。`--owner` はそれとは別の値です。次は一例で、既定値ではありません。

```sh
svega task add "検索フィルターを追加" --change --owner implementer --harness claude --model claude-sonnet-5-5
```

`--model` には完全なモデル ID を指定し、単独でも使えます。`--harness` には `--model` が必要です。分からない場合は両方とも省略してください。詳しくは [CLI リファレンス](skills/svega/references/cli.md#implementation-harness-and-model)を参照してください。

**既存の動作と新しい要件を1件の変更で確かめる**

作業前に2つのテストを登録します。変更前のコミットで、既存の動作は全件合格し、新しい要件は少なくとも1件で期待値と実際の結果が異なることを確認します。次のリリースまでは、0.6.0 より新しいソースからのビルドが必要です。以下の `task-2` は `svega task add` が表示した ID に、パスは自分のテストファイルの絶対パスに置き換えてください。

```sh
svega task add "カテゴリーフィルターを追加" --change --owner implementer --expected-result "検索でカテゴリーを絞り込め、1ページ20件の表示は変わらない"
svega task reproduce task-2 --accept-passing-base --existing-test "/absolute/path/to/existing.cjs" --requirement-test "/absolute/path/to/requirement.cjs"
# task add が表示した作業ツリーで変更をコミットします。
svega task run-checks task-2 --json
```

`run-checks` は、コミットした変更に対して同じ2つのファイルをもう一度実行します。両方のテストがすべて成功する必要があり、ほかのチェックも通常どおり行います。失敗したら、修正してコミットし、もう一度実行します。2つのファイルはすべての Git 作業ツリーの外に置き、内容も場所も変えないでください。ファイルの例、結果の見方、制限は [CLI リファレンス](skills/svega/references/cli.md#paired-fixed-tests)（英語）を参照してください。

<details>
<summary><strong>1 回の実行にかかった費用を記録する</strong></summary>

1 件の記録を JSON ファイル（例: `execution.json`）に書きます。次の値は架空の例です。

```json
{
  "runId": "run-1",
  "jobId": "job-1",
  "attempt": 0,
  "phase": "implementation",
  "executionId": "exec-1",
  "source": "manual-entry",
  "durationMs": 90000,
  "model": { "observed": "claude-sonnet-5-5", "harness": "claude" },
  "charge": { "kind": "estimated", "usd": 0.25 }
}
```

```sh
svega agents record-execution execution.json
svega agents executions
```

`record-execution` は書かれた内容を保存するだけです。エージェントの起動、作業の検証、料金の計算はしません。9 個の項目はすべて必須で、それ以外の項目は指定できません。`phase` は `implementation`、`verification`、`review`、`ci` のいずれかです。`attempt` は 0 以上の整数、`durationMs` はミリ秒単位の整数です。モデルが分からない場合や使っていない場合は `"model": { "missing": "<理由>" }` と書きます。

`charge.kind` は、米ドルの金額（`usd`）の出どころを表します。

- `measured`: この実行に対して実際に報告された請求額。
- `estimated`: 自分で計算した見積額。
- `missing`: 金額が分からない。0 を書かず、`{ "kind": "missing", "reason": "<理由>" }` と書きます。

`runId`、`jobId`、`attempt`、`phase`、`executionId` の組み合わせが 1 回の実行を表します。同じファイルをもう一度記録しても何も変わりません。組み合わせが同じで他の値が違う記録は拒否されます。再試行は、`attempt` を 1 などの新しい値にして別の記録を書きます。これは別の実行として数えられます。過去の記録を訂正する目的で `attempt` を変えないでください。二重に数えられます。

`agents executions` は別に表示する集計で、このリポジトリが対象です（リンクされた作業ツリーでも共有します）。フェーズごとに、実行数、合計時間（ミリ秒）、実測と見積それぞれの件数と米ドル合計、金額がない件数を表示します。`total measured (USD)` は、そのフェーズの全実行が `measured` でない限り `missing` になります。`--json` を付けると機械で読める形式になり、金額がない欄は `null` になります。

</details>

<details>
<summary><strong>レビュー済みタスクの実測費用を記録する</strong></summary>

```sh
svega agents record-cost --run-id task-1 --job-id task-1 --attempt 1 --cost-usd 0.25
```

`--run-id` と `--job-id` の両方にタスク ID を指定します。`--attempt` は記録されたレビューの番号で、1 から始まり、不合格のレビューも数えます。`svega task status task-1 --json` の `history` で `"cause": "verdict"` の項目を数えてください。実行記録の `attempt` から推測しないでください。そのレビューの記録がすでに存在している必要があります。

`0.25` は説明用の例です。実際に測定した請求額だけを米ドルで入力します。実測の `0` は費用として扱います。費用が分からない場合は記録しないでください。費用未記録の試行が 1 件でもあれば、それを含む合計は不明のままです。同じコマンドをもう一度実行しても何も変わりません。同じ試行への別の金額や、存在しない試行は拒否されます。`record-execution` と違い、こちらはレビューの記録に費用を付けます。支払いも検証も行いません。

</details>

実装担当者は作成された作業ツリーとブランチ（`svega/task-1`）で不具合を修正してコミットします。続いてタスクのチェックを実行します。

```sh
svega task run-checks task-1
```

表示されたレビュー手順は、修正を書いていない人に渡します。担当者はテストの前に、その作業ツリーで `git status --short` に何も表示されないことと、コミットが表示された `Head` と一致することを確かめます。変更全体にも目を通します。`BASE_COMMIT` は表示された `Base` に置き換えます。

```sh
git status --short
git rev-parse HEAD
git diff BASE_COMMIT HEAD
node --test test/search.test.js
```

このテストは修正の中で書き換えられるので、成功しただけでは足りません。担当者は元のテストを再実行し、補助コードを含めて今も0件の検索を確かめているかを調べます。これとは別に、人が承認した確認を、修正側が編集できない場所に置きます。この確認では、該当が1件とわかっている `apple` を検索します。2つの検索はどちらも、人がアプリで確かめられます。0件の検索ではエラーが出ずに結果が空になり、`apple` の検索では該当の1件が表示されれば正常です。

そのブランチに PR がなければ作成します。記録の前に、`123` を PR 番号に置き換えて次を実行します。

```sh
svega task status --json
gh pr view 123 --json headRefOid
```

`.id` が `task-1` の項目で、`.pr` がその番号であることを確かめます。`.gate.headSha` と `headRefOid` は、どちらもテストしたコミットと一致する必要があります。食い違う値や読み取れない値があれば、いったん止めて解消してから記録します。

合格を記録するのは、すべての確認が通ったときだけです。引用符内の2つの仮の文は、実際に見た内容に置き換えます。

```sh
svega task record-review task-1 --pass --by reviewer --evidence "<実行した内容と見た結果>" --summary "<判断の要約>"
```

確認に失敗したら `--fail` に変え、`--evidence` と `--summary` に問題を書きます。合格を記録した後は、マージ条件を確認します。

```sh
svega task check-merge task-1
```

ソースのチェックアウトでは[架空の不具合修正9件](https://github.com/Sendatz/vega/blob/main/examples/repro-verification/USAGE.md)（英語、パッケージ外）も任意で試せて、`taskPassed` は `svega task run-checks` の合否を、`kind` は追加テストを使ったこの例独自の判定を示します。

マージ可能と確認でき、マージを実行する判断を下したら、明示的にマージを依頼して最終状態を確認します。

```sh
svega task merge task-1
svega task status
```

既定は squash マージです。レビュー済みコミットの SHA を対象ブランチの履歴に残すには、`svega task check-merge <id> --merge-commit` で確認してから、`svega task merge <id> --merge-commit` でマージコミットを作成します。使えるのは、人が立ち会う通常（full）のマージだけです。`--auto-merge`、`--merge-queue`、`--risk-auto`、`--stacked`、`--mode stack` との併用は拒否します。対象ブランチがマージキューを必須にしている場合や、キューがないと確認できない場合も `task merge` は停止します。GitHub がマージコミットを拒否しても、別のマージ方式には切り替えません。

### 再起動後もチェックが待ち状態のとき

共有するタスク一覧では、タスクの全体チェックは一度に1件だけ実行します。`svega task run-checks task-2` の実行時に、別のチェックが実行中として記録されていると、終了コード 1 で終了します。この待ち状態は実行の空きがないという意味で、テストの失敗ではありません。`--json` を付けると次のように返ります。

```json
{"status":"waiting","retryable":true,"reason":"full-check-capacity","blockingTasks":["task-1"]}
```

`.items[]` から待ちの原因になっているタスクを探し、`.activeRun` を確認します。記録されたプロセス ID（PID）と開始時刻がわかります。

```sh
svega task status --json
```

Linux では、確認済みの起動情報、PID 名前空間、プロセス開始時刻がそろうと、同じ起動と名前空間の中で PID が再利用されたことを判別できます。再起動後や別の名前空間から実行した場合、または情報が足りない場合は、その PID が見えなくても古い実行が保留のまま残ることがあります。古い記録や、こうした情報がない環境では、PID が生きているかで判断します。

実行を開始したコンピューターで、元の実行ログと、ワーカーまたはオーケストレーターを確認してください。記録された PID は別のプログラムが使っている可能性があるので、シグナルを送らないでください。タスクの記録も編集しないでください。処理が動いている場合や、終了を確認できない場合は、待つか調査を続けます。

以前の処理が確実に終了していて、そのタスクを打ち切ると決めた場合に限り停止します。権限がないまま他の人のタスクを停止しないでください。

```sh
svega task stop task-1 --reason user-requested-stop --note "Confirmed the original worker ended" --json
```

これは Vega 上のタスクを完全に打ち切る操作で、プロセスは終了しません。返答に `keptWorktree` がある場合は、そのディレクトリを残して変更内容を確認します。その後、待っていたタスクを再実行します。

```sh
svega task run-checks task-2
```

打ち切った作業をやり直すには、新しいタスクを登録します。以前の変更を確認してから、必要なものだけを取り込みます。

```sh
svega task add "<タイトル>" --change --expected-result "<期待する結果>" --owner "<担当者>"
```

### 非nullアサーション1件をタスク単位で承認する

TypeScript の `value!` の `!` はコンパイル時に消えるため、実行時には値を確認しません。まず指摘を修正してください。`if (value === null || value === undefined)` のような実行時の確認を優先します。

過去からある指摘に承認は要りません。スナップショットは作業ツリーごとに保存されるため、何かを変更する前にそのチェックアウトで記録してください。ベースコミットの保存済みスナップショットがあれば、組み込みの `standard` プリセットがそのコミットと自動的に照合します。免除するのは、対応する箇所の式が変わっていない場合だけです。古いスナップショットに載っていないテスト内の箇所も対象です。過去の指摘を1件消して件数が同じになっても、新しい箇所や別の箇所は失敗します。この確認ができなければ何も免除せず、変更していないコードにこれ以外の免除もありません。変更後の作業ツリーからスナップショットを記録・更新しないでください。新しい指摘が過去の指摘として通ってしまいます。過去の分を含むすべての指摘は `svega check --full` で一覧できます。`--preset strict` は例外を一切受け付けません。

例外を使えるのは、`standard` のタスクで他がすべて合格していて、組み込みチェック `ts/no-non-null-assertion` の指摘1件だけが失敗している場合に限ります。失敗したチェックは、次の例のように対象 ID を表示します。

```text
task-1: src/search.ts:12:5 violates ts/no-non-null-assertion. Prefer fixing the finding over requesting an exception. Exception target <target-id>.
```

承認するかどうかは、別に権限を与えられた承認者（Root）が判断します。タスクの担当者は承認できません。信頼できる実行環境に、この独立した承認者の名前を含む `SVEGA_AUTHORIZED_ROOTS` と `SVEGA_ROOT_SIGNING_KEY` があらかじめ設定されている必要があります。鍵をコマンドラインに書いたり、作業エージェントに渡したりしないでください。この環境で UTC の有効期限を付けて承認を記録し、同じタスクを再チェックします。

```sh
svega task approve-exception task-1 --finding '<target-id>' --by '<approver-id>' \
  --reason '<why-no-runtime-check>' --proof '<evidence-the-value-exists>' \
  --expires-at '<YYYY-MM-DDTHH:MM:SSZ>'
svega task run-checks task-1
```

承認だけではチェックに合格しません。担当者でも承認者でもない第三者による独立レビューも引き続き必要です。レビューの記録とマージ条件の確認も信頼できる実行環境で行いますが、レビュー担当者には鍵を渡しません。署名付きの承認はタスクの履歴に残ります。新しいコミット、ベースやルールの変更、有効期限切れのいずれかで無効になります。そのコミットで CI を実行し直してから、`svega task merge` を `--auto-merge` やキューのオプションなしで手動実行して反映してください。

---

## Verified Changes（マージ候補の検証）

1. **機能を検証する。** 独立レビュー後に `svega pr verify-features --pr <n> --by <reviewer>` でマージ候補の動作を検証します。`svega pr check-features --pr <n> --mode shadow --json` で `eligible` と `reasons` を確認し、無人マージの前に `--mode enforce` の通過を必須にします。
2. **無人マージの条件を確認する。** 信頼できる CI イベントから `SVEGA_PR_NUMBER` と `SVEGA_PR_HEAD_SHA` を設定します。低リスクで、検証結果が有効であり、オプトインした機能の検証でカバーされ、必須 CI に合格し、該当する保留がない候補だけを対象にします。テストバジェットの検証結果が有効でも、動作の証明にはなりません。共通の無人マージ判定を使うビルドは、必須の機能がない候補を `no-required-features` として拒否しますが、古いビルドは対象と判定することがあります。有人でマージするか、[budget-only の判定の抜け（英語）](docs/architecture/verified-changes.md#budget-only-admission-gap) の手順で機能のカバレッジを明示的に追加してください。
3. **マージ後の状態を確認する。** `svega pr watch-post-merge <pr>` は読み取り専用です。失敗や証跡不足を保留として記録するには `--recheck-features --record-holds` の両方を指定します。`svega pr list-holds` で一覧を確認し、再検証の証跡を `--recheck-ref` に指定して `svega pr resolve-hold` で解除します。

CI の設定、マージキュー、保留の範囲については [Verified Changes の運用ガイド（英語）](docs/architecture/verified-changes.md) を参照してください。

---

## 保護対象ブランチへの変更前チェック

ルールセットで `guard.requirePassingReview` を有効にすると、エージェントが `/svega` を使っていない場合でも、導入済みの `PreToolUse` フックが未確認のマージや保護対象ブランチへの直接プッシュを止めます。

```json
{
  "guard": {
    "requirePassingReview": {
      "enabled": true,
      "enforce": "locked",
      "branches": ["main", "release/*"]
    }
  }
}
```

- **有効な独立レビューがない場合に止める操作:** `gh pr merge`（番号・URL・ブランチ名・現在ブランチ）、`gh api repos/<org>/<repo>/pulls/<n>/merge -X PUT`、保護対象ブランチへの直接 `git push`（refspec、`--all`/`--mirror`、削除、`git -C`、ラッパー、入れ子 `sh -c` を含む）。`branches` を省略するとリポジトリのデフォルトブランチが対象になります。
- **許可する操作:** 保護対象外のブランチへの push、タグ push、`gh pr view`/`gh pr create`、現在の変更に対して有効な独立レビューがありマージ可能と判定された PR のマージ、および `svega task merge <id>`。
- **フックで捕捉しない経路:** GitHub Web UI からのマージ、`curl` などの直接 HTTP 呼び出し、MCP サーバー経由のマージ操作。このフックは対応するシェル実行ツールでのみ動作します。迂回できない最終制御として、GitHub 側のブランチ保護とルールセットを併用してください。

---

## 実用的な形式検証（Quint モデル）

リトライ、権限失効、ジョブの排他取得、再開可能なマイグレーションのような状態遷移に対して、対象ファイルに紐づく小さな有界 [Quint](https://quint.sh/) モデルを追加できます。

- **対象ファイル変更時の自動選択:** `formal/manifest.json`（リポジトリ内の `formal/`、`repositoryModelDirs`、または外部ルールセットの `formalDir`）の `coveredFiles` に一致するファイルが変更されると、`svega check` と `svega task run-checks` が該当モデルを自動で選択・実行します。無関係な変更ではソルバを起動しません。
- **既定はアドバイザリ、`requiredModelChecks` で必須化:** 性質違反の反例や壊れたミュータント（`*.broken.qnt`）の通過はどちらのモードでもブロックします。ツール未導入や実装ドリフトは既定では警告として報告し、ルールセットで `requiredModelChecks` に登録するとブロックします。
- **任意ツールチェーン・未使用時は無音:** モデルを持たないリポジトリでは `svega status` や `svega doctor` に Quint 関連の表示や導入案内を出しません。モデルを利用する場合は外部に Quint と JDK 21 以上を導入します（`npm install -g @informalsystems/quint`）。
- **作成と独立レビューのガイド:** `/svega` は [Quint によるモデル検証手順（英語）](skills/svega/references/model-checks.md) に沿って、モデル化の判断、正常経路テスト（`witnessTest`）、循環しない `syncedCommitSha` の更新、および独立レビューでのミュータント再検証を案内します。

---

## 決定論的テストバジェット（`testBudget`）

実行環境によって揺れる実時間（wall-clock）の合否閾値を使わずに、大量の小規模 PR マージでテストが徐々に重くなるのを防ぐため、ルールセットまたは `.svega.json` の `testBudget`（および `.svega-test-budget.json` または `scripts/test-budget-baseline.json` の単調ラチェットベースライン）でテスト単位の計算資源・副作用を制限できます。

- **純粋ユニットテストの副作用ゼロ強制:** 新規および純粋ユニットテストは既定で `cases <= 64`（`strict` は `32`）、`sourceBytes <= 128 KiB`（`strict` は `64 KiB`）、リテラル実行時依存閉包 `moduleBytes <= 12 MiB`（`strict` は `8 MiB`）、および `spawnAttempts`・`workerStarts`・`realTimerRequests`・`requestedDelayMs`・`blockingWaits`・`networkAttempts` がすべて `0` に制限されます。さらに `fsOps` と `fixtureBytes` により、Node 内部ローダーや V8 コンパイルキャッシュを除外した直接の `node:fs` / `node:fs/promises` / `FileHandle` 呼び出し回数と読み書きバイト数の上限を設定できます。
- **既存レガシーテストの単調ラチェット:** `schemaVersion: 2` ベースラインに登録された既存テストは上限の引き下げまたは純粋テストへの卒業のみが許可され、ベースコミット比での新規レガシー登録・個別上限の引き上げ・許可副作用の追加は `svega check`・`detectGateLoosening`・候補検証でブロックされます。
- **計測境界と非対応領域の明示:** `moduleBytes` は TypeScript の `import type` / `export type` を除いた静的リテラル依存グラフ（`literal-import-closure-v1`）を計測し、未解決・クエリ付き・ワークツリー外参照は `partial`（`incomplete`）として扱います。アーキテクチャ間で決定論的に保証できない汎用 V8 命令数（`fuel`）は偽の `0` を返さず `unsupported`（要求時は `incomplete`）とし、無限ループ等のハングはプロセス監視タイムアウトで `incomplete` として分離します。

---

## コマンド一覧

`svega --help` は主要 7 コマンドを表示します。全コマンドは `svega help --all`、個別オプションは `svega <command> --help` で確認できます。

| コマンド | 主なサブコマンド | 概要 |
| --- | --- | --- |
| `init` | `--dry-run`, `--preset`, `--no-pstack` | Vega を初期設定し、検出した開発ツールに組み込む。 |
| `doctor` | `--pstack`, `--no-pstack` | インストールやリポジトリ設定の問題を調べる。 |
| `status` | *（Git リポジトリ内の既定動作）* | チェックの設定、未完了のタスク、次に行う操作を表示する。 |
| `check` | `--base`, `--files`, `--full` | 現在の変更に静的チェック（`filePatternChecks` を含む）を実行する。 |
| `pack` | `generate [--apply]`, `export-shared`, `add-pattern-check`, `register`, `sync`, `show-active`, `validate`, `test-restriction` | チェック、テスト、操作制限のルールパックを作成・管理する。 |
| `trust` | `status`, `approve`, `revoke`, `add-source`, `remove-source` | リポジトリやルールの配布元に含まれるコマンドの実行許可を管理する。 |
| `task` | `add`, `reproduce`, `run-checks`, `record-review`, `approve-exception`, `check-merge`, `merge`, `status`, `next`, `stop`, `plan-waves` | 不具合修正や変更をタスクに登録し、レビューとマージまで追跡する。 |

<details>
<summary>全コマンド一覧（<code>svega help --all</code>）</summary>

- **初期設定:** `init`, `doctor`, `integrations`, `config`, `upgrade`, `help`
- **リポジトリ:** `status`, `context`, `repositories`, `extensions`
- **チェック:** `check`, `pack`, `trust`, `test`, `test-ui`, `check-api`, `check-model`, `baseline`
- **タスク:** `task`, `run-summary`, `check-history`
- **自動化:** `agents`, `select-agent`, `run-agent`, `run-jobs`, `suggest-tasks`, `schedule`, `fix-suggestions`, `worker-tools`
- **詳細コマンド:** `pr`, `job-run`, `parallel-tasks`, `hook`

</details>

---

## セキュリティとコマンドの承認

未承認リポジトリ内の実行可能設定、独自チェック、テストコマンド、ルート抽出スクリプトは、`svega trust approve` で SHA-256 を承認するまで自動実行されません。`svega pack generate` のプレビューはリポジトリ内のコマンドを一切実行せず（`--apply` が明示的な承認操作）、`filePatternChecks` もシェルを使わずにプロセス内で照合します。コマンドの実行許可・保護対象ブランチのフックの限界・任意の署名付きレビュー記録・読み取り専用レビュー・脆弱性の非公開報告手順の詳細は [SECURITY.md](SECURITY.md#approving-commands) を参照してください。

## 関連ドキュメント

- [アーキテクチャ概要（英語）](docs/architecture/inverted-pyramid-redesign.md)
- [アーキテクチャ解析の開発者向けガイド（英語）](docs/architecture/analysis.md)
- [定型作業でのエージェント比較と過去の不具合の再現手順（英語）](docs/architecture/verified-changes.md#compare-agents-on-routine-changes)
- [セキュリティポリシーと脆弱性の非公開報告（英語）](SECURITY.md)
- [コントリビューションガイド（英語）](CONTRIBUTING.md)
- [変更履歴（英語）](CHANGELOG.md)
- [ルールセット作成・テンプレート（英語）](skills/svega/references/pack-templates.md)
- [Quint によるモデル検証手順（英語）](skills/svega/references/model-checks.md)
- [並行タスク手順（英語）](skills/svega/playbooks/parallel-tasks.md)
- [再発防止手順（英語）](skills/svega/playbooks/prevent-recurring-issues.md)

`@sendatz/vega` は Apache License, Version 2.0 ([LICENSE](LICENSE)) で公開されています。
