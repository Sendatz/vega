# `@sendatz/vega` (`svega`)

[English](README.md)

**決定論的なループで、検証済みの Outcome を自律的に量産する。**

`@sendatz/vega` (`svega`) は、[Lauren Tan (`poteto`)](https://github.com/poteto) 氏の思想（*All Code Is Slop (Except Mine)* / *Loops You Can Trust* / **信頼の逆ピラミッド**）をあらゆるリポジトリとコーディングエージェントに外付けする、**自律ソフトウェア Outcome エンジン**です。

- **人間の差分精読を律速にしない自律ループ（Loops You Can Trust）**：課題の発掘（`suggest-tasks`）・衝突のない並列 Wave 分割（`plan-waves`）・再現固定・隔離実装（Builder）・別セッションの実入口検収（Verifier）・着地・事後監視までを一貫した閉ループで回す
- **信頼の逆ピラミッドで「生成速度」を「出荷可能な成果」に変える**：プロンプトのお願いに頼らず、型・依存境界・ゼロ起動パターン検査・外部固定テスト・決定論的 `testBudget`・Quint 形式モデルが誤った成功（False Green）を機械的に弾き返し、高速・安価なモデルでも自己修正しながら正しい成果へ収束させる
- **コードベースと Policy Pack を「複利の記憶」にする**：一度起きた手戻りや不具合はバックテスト付きルール（`find-recurring-issues` / `synth-rule`）として定着。何百・何千本の PR を重ねても劣化せず、ループを回すほど次の変更が速く安全になる
- **対象リポジトリ完全非汚染・マルチハーネス（Zero-Touch / Zero-MCP）**：設定・ルール・隔離 worktree・証跡はすべて `~/.config/svega` と `~/.cache/svega` に保持。Claude Code・Codex・Cursor・Gemini CLI・Windsurf・OpenCode・Grok Build・Devin CLI・T3 を横断し、**Node.js 22+ と Git だけ**で動く
- **トークン消費ではなく「正しい Outcome の単価」を測る**：失敗リトライ込みの成功単価、人間の介入分数、7日／30日コホート回帰率、逆ピラミッド各層の捕捉率を CLI（`agents economics`）とローカル Control Plane（[control-plane.md](docs/architecture/control-plane.md)）で計測

---

## 15 秒で見る自律 Outcome ループ

Vega の目的はエージェントを縛って遅くすることではなく、**人間がつきっきりで監視しなくても並列・連続で本物の成果（Outcome）を届け続けられる決定論的レール**を敷くことです。

```sh
# 1. 保守ドリフトから課題を自動抽出して修正（チケット取り込みは --source tickets --tracker github --backlog ~/issues.json）
$ svega suggest-tasks --source maintenance --json
$ svega fix-suggestions

# 2. ジョブマニフェスト（~/jobs.json）をファイル衝突のない並列 Wave に分割して自律バッチ実行
$ svega task plan-waves --tasks ~/jobs.json
$ svega job-run run --jobs ~/jobs.json --parallel 4

# 3. ! 非 null アサーションや禁止パターン、未検収のままのマージを即座に機械遮断 → 自己修正へ戻す
$ svega check
[svega] node-ts FAIL (394 ms)
  policy FAIL (12 ms, 0 suppressed)
    src/search.ts:42:19 [error ts/no-non-null-assertion] Check for null or undefined before using this value.
  pattern FAIL (2 ms, 0 suppressed)
    src/search.ts:18 [error no-raw-env] Use config module instead.

$ gh pr merge 42 --squash
svega blocked landing/required (org-core, org) [locked]: No valid passing independent review for head commit. Try svega pr check-merge --pr 42
```

対話ツール上では、1 件の実装なら `/svega`、複数 PR の並列自律実行なら `/svega-autopilot` を呼ぶだけでこの閉ループが起動します。

```text
/svega-autopilot 検索の0件表示バグ、CSV出力のタイムゾーンずれ、設定画面のバリデーション不足を並列PRで片付けて
```

---

## Why Vega：Poteto 氏の思想と「信頼できる自律ループ」

コーディングエージェントが高速化した今、開発のスループットを決めるボトルネックは「コードを書く時間」から**「生成された変更が本物の Outcome かどうかを検証し、コードベースの劣化（Slop）を防ぐ時間」**に移りました。

エージェントをただ並列で走らせても、`AGENTS.md` の注意書きはコンテキストが伸びれば忘れられます。自分の変更を通すために TypeScript や ESLint の抑制コメント、非 null アサーション（!）で検査をかわし、テストの期待値を緩め、モックだけ緑にして実画面を壊し、`sleep` だらけの遅いテストを増殖させれば、結局人間が全差分を精読する羽目になりスケールしません。

Lauren Tan（`poteto`）氏が *All Code Is Slop (Except Mine)* と *Loops You Can Trust* で示した原則は明快です。

> **プロンプトでお願いするな。環境と検証を決定論的にすれば、自律ループは信頼でき、Outcome はスケールする。**

### `pstack` (`/poteto-mode`) と Vega の役割分担

Vega は [`pstack`](https://github.com/cursor/plugins/tree/main/pstack) と補完し合う設計になっています（Vega は導入済みの `pstack` を自動検出し、未導入環境では同梱の最小規律 `discipline.md` を使います）。

| 領域 | 担い手 |
| --- | --- |
| エージェント自身の思考原則・設計の審美眼・タスク分解の作法 | **`pstack` (`/poteto-mode`)**（未導入時は Vega 同梱の `discipline.md`） |
| **エージェントが礼儀正しく振る舞うかに依存しない外付けの決定論的レールと自律実行基盤** | **Vega (`svega`)**（全ハーネス共通フック・逆ピラミッド検査・Builder ≠ Verifier 検収・並列 Wave 実行・事後監視・経済性計測） |

### 信頼の逆ピラミッド（Inverted Pyramid of Trust）

人間や検収エージェントが一度見つけた失敗は、二度と人間のレビュー時間を使わないよう、できるだけ下の決定論的な層へ押し下げます（詳細：[inverted-pyramid-redesign.md](docs/architecture/inverted-pyramid-redesign.md)）。

```text
  高レバレッジ  ┌──────────────────────────────────────────────────────────────────┐
  （確実・高速） │ 1. 構造・型・依存境界（architecture / TypeScript strict）          │  誤った設計をコンパイル時に拒否
      ▲        ├──────────────────────────────────────────────────────────────────┤
      │        │ 2. ゼロ起動静的ルール & PreToolUse フック（抑制監査・パターン遮断） │  ミリ秒で違反を弾き自己修正へ戻す
      │        ├──────────────────────────────────────────────────────────────────┤
      │        │ 3. 外部固定テスト・決定論的 testBudget・UI/API 契約・Quint モデル   │  テスト改ざんと肥大化・状態バグを阻止
      │        ├──────────────────────────────────────────────────────────────────┤
      │        │ 4. 隔離された別エージェントによる実入口検収（Builder ≠ Verifier）  │  実際の CLI / API / 画面で動作証明
      │        ├──────────────────────────────────────────────────────────────────┤
      ▼        │ 5. 機能別証跡・段階的自律着地・マージ後監視（Verified Changes）     │  低リスク領域の無人化と異常時の自動保留
  最小限に絞る   ├──────────────────────────────────────────────────────────────────┤
               │ 6. 短い手順書と人間の判断（Playbooks & Human Judgment）            │  機械化できない仕様判断だけに集中する
               └──────────────────────────────────────────────────────────────────┘
```

Vega 自身もこのループをドッグフーディングして開発されており、並列 Wave の Builder / Verifier ループで **1,150 本以上の PR** を統合しながら、`testBudget` によって **6,400 件超のテストスイートを約 18 秒**に保っています。

---

## 自律 Outcome 生成の 5 ステージ

```text
  ① 発掘・Wave 分割       ② 再現 / 契約の外部固定      ③ 隔離実装 & 高速自己修正     ④ 別 AI の実入口検収      ⑤ 着地・事後監視・ルール進化
suggest-tasks / waves ──► svega task reproduce ────► Builder + run-checks ───► Verifier record-review ──► merge / watch / synth-rule
```

### 1. 課題の発掘と衝突ゼロの並列化（Discover & Wave-Plan）
人間が毎回プロンプトを手書きしなくても、`svega suggest-tasks --source <bugs|tickets|maintenance|impact>`（GitHub / Linear 対応）で候補を抽出し、`svega task plan-waves` が編集対象パス（`ownedPaths`）や共有リソースの競合を検査して安全に同時実行できる Wave に分割します（[parallel-tasks.md](skills/svega/playbooks/parallel-tasks.md)）。非対話バッチ（`svega job-run` / `fix-suggestions` / `schedule`）にも対応しています。

### 2. 再現と要件契約の外部固定（Reproduce & Anchor）
- **バグ修正**：変更前のコードで失敗を再現して記録するまで実装に入れません。
- **機能追加・仕様変更**：「既存動作の回帰テスト（変更前で PASS）」と「新要件テスト（変更前で FAIL）」の 2 本をワークツリー外に固定登録（`--existing-test` / `--requirement-test`）でき、実装エージェントがテストを書き換えて通す抜け道を構造的に塞ぎます（[fixed-tests.md](skills/svega/references/fixed-tests.md)）。

### 3. 高速自己修正と独立検収（Self-Correct & Blind Verifier）
隔離 worktree 内の Builder はミリ秒〜数秒の決定論的ゲート（`run-checks`）で素早く自己修正します。ゲート通過後は、**そのコードを書いておらず実装者の言い訳も渡されていない別エージェント（Verifier）**が実際の入口（CLI・API・ブラウザ）を動かして検収し、コミットに対する証跡を記録します（`git patch-id` とルールハッシュが一致するクリーンな rebase では証跡を自動継承）。

### 4. リスクに応じた自律着地と事後監視（Verified Changes）
すべての PR を永遠に人間が読むのではなく、検証ドライバが整備され明示許可された低リスク機能から段階的に自律着地へ進めます（[verified-changes.md](docs/architecture/verified-changes.md)）。
- 変更候補に対する機能単位の動作証跡発行（`svega pr verify-features`）と無人マージ適格性の判定（`svega pr check-features`、抜き取り監査率設定可）
- マージ後の実コミット再検証と、回帰検出時の機能単位の自動保留・解除（`svega pr watch-post-merge --recheck-features --record-holds`、`list-holds`、`resolve-hold --recheck-ref`）

### 5. 複利の記憶化と Outcome 経済性（Compound & Measure）
- **手戻りの自動ルール化**：`svega pack find-recurring-issues` と `svega pack synth-rule` が過去の失敗履歴から再発パターンを抽出し、正常コードで誤検知しないかバックテストしたうえで外部 Policy Pack（`personal → org → team → product → project → repo`、`enforce: "locked"` で上書き禁止化可能）へ昇格させます（[prevent-recurring-issues.md](skills/svega/playbooks/prevent-recurring-issues.md)）。
- **決定論的テスト予算（`testBudget`）**：揺らぎやすい実行秒数ではなく、テスト 1 ファイルあたりの構造サイズと副作用（新規ユニットテスト既定：サブプロセス `0`・Worker `0`・実タイマー `0`・ネットワーク `0`・`<= 64` ケース・`<= 128 KiB`）を制限し、数百 PR 後のテスト鈍重化を防ぎます（[test-budget.md](docs/architecture/test-budget.md)）。
- **Outcome Economics**：単純な PR 数やトークン単価ではなく、「失敗リトライや人間介入も含めた、回帰のない正しい Outcome 1 件あたりの総費用」を `svega agents economics` / `agents compare` とローカル Control Plane（`apps/dashboard`、[control-plane.md](docs/architecture/control-plane.md)）で追跡します。

---

## Quickstart（3 分で始める）

**要件**：Node.js 22 以上、Git（macOS / Linux / Windows 対応）

```sh
npm install -g @sendatz/vega
```

対象リポジトリで初期設定と外部 Policy Pack の生成を行います。対象リポジトリ内に設定ファイルや未追跡ファイルは一切作られません。

```sh
svega init                   # 検出したコーディングツールにスキルと PreToolUse 安全フックを導入
svega pack generate          # package.json・CI・Git 履歴からルール案をプレビュー（何も実行しない）
svega pack generate --apply  # リポジトリ外にルールを保存し、実行コマンドを SHA-256 で承認
svega status                 # 設定段階・有効なチェック・次の一手を確認
```

### 対話から自律並列ファクトリーまでの使い分け

`svega init` 後は、普通に会話しているだけでも裏で `PreToolUse` 安全フックが常時稼働します。作業のスケールに応じて段階を引き上げられます。

| スケール | 使い方 | 動くループ |
| --- | --- | --- |
| **普段の質問・調査・設計相談** | そのまま普通に会話する | `PreToolUse` フックが危険コマンド・保護パス改変・未検収マージを常時遮断 |
| **既存差分の独立検収だけ** | `/svega-verify` | 静的ゲート + 設定済みテスト + 別セッションの実入口検収 |
| **1 件のバグ修正・機能実装** | `/svega <やりたいこと>` | 再現／契約固定 → 隔離実装 → 決定論的ゲート → 独立検収 |
| **複数 PR の並列自律生成** | `/svega-autopilot <課題群>` または `svega job-run` | 衝突ゼロの Wave 分割 → 並列 worktree 実装＆独立検収 → マージ判定 |
| **継続的な課題発掘・定期自律実行** | `svega suggest-tasks` / `fix-suggestions` / `schedule` | チケット・バグ・保守課題の自動抽出とスケジュール実行 |

---

## 設計境界：Vega が保証すること・前提とすること

自律システムを本番で信頼するために、Vega は自身の境界を曖昧にしません。

- **無人化は「明示許可された機能」から段階的に広げる**：テストが未整備なリポジトリでいきなり全 PR を無人マージするのではなく、機能ドライバと検証証跡が揃い明示オプトインされた範囲（`Verified Changes`）だけを自律着地の対象にします。
- **ローカルフックとサーバー側保護の二段構え**：`PreToolUse` フックは対応コーディングツール内の操作を決定論的に遮断しますが、素のシェルからの直接 push まで防ぐ最終権限は GitHub Branch Protection / Required Checks（および `svega check` を呼ぶ CI）にあります。
- **未承認リポジトリコードの不実行（Repository Trust）**：クローンしただけのリポジトリにある `.svega.json` やスクリプトは、`svega trust approve` で SHA-256 ハッシュを承認しない限り一切実行されません（[SECURITY.md](SECURITY.md#approving-commands)）。

---

## コマンド一覧

`svega --help` で基本の 7 コマンド、`svega help --all` で自律実行を含む全コマンド（[cli.md](skills/svega/references/cli.md)）を表示します。

### 基本コマンド（`svega --help`）

| コマンド | 役割 |
| --- | --- |
| `svega init` | 検出したコーディングツールにスキルと安全フックを導入する |
| `svega status` | リポジトリのチェック設定段階・進行中タスク・次の一手を表示する |
| `svega check` | 現在の変更差分に対して静的チェック・依存境界・抑制監査・パターン検査を実行する |
| `svega pack` | 外部 Policy Pack の生成・再発ルール合成（`synth-rule`）・共有書き出し・検証を行う |
| `svega trust` | リポジトリや配布元のコマンド実行承認（SHA-256）を管理する |
| `svega task` | 課題の作成・再現固定・検査・独立検収・Wave 計画（`plan-waves`）・マージ判定を管理する |
| `svega doctor` | 導入状態・ツール連携・ルール整合性を診断する（更新は `svega upgrade --apply`） |

### 自律実行・検証・経済性コマンド（`svega help --all` 抜粋）

| コマンド | 役割 |
| --- | --- |
| `svega suggest-tasks` / `fix-suggestions` | バグ・GitHub/Linear チケット・保守・影響範囲から課題を抽出し、非対話修正を回す |
| `svega job-run` / `run-jobs` / `schedule` | マニフェストに基づく並列 Builder/Verifier サイクル実行と定期ジョブ設定を生成する |
| `svega agents` | 役割別モデル割当、失敗込みの成功単価（`economics`）、同一課題でのモデル比較（`compare`）を行う |
| `svega test-ui` / `check-api` / `check-model` | Playwright 等による UI 検証、OpenAPI 契約整合、[Quint](https://quint.sh/) 有界形式モデル検査を実行する（[model-checks.md](skills/svega/references/model-checks.md)） |
| `svega pr` | PR 単位の検収記録、機能証跡（`verify-features` / `check-features`）、事後監視と保留管理（`watch-post-merge`）を行う |

---

## ドキュメント

- [アーキテクチャ設計と思想（信頼の逆ピラミッドと `pstack` 分担）](docs/architecture/inverted-pyramid-redesign.md)
- [決定論的テスト予算（`testBudget`）](docs/architecture/test-budget.md)
- [Verified Changes（機能証跡・段階的無人着地・事後監視）](docs/architecture/verified-changes.md)
- [Vega Control Plane（ローカル観測ダッシュボード・Outcome Economics）](docs/architecture/control-plane.md)
- [アーキテクチャ構造監査ガイド](docs/architecture/analysis.md)
- [CLI 全コマンドリファレンス](skills/svega/references/cli.md) / [Policy Pack テンプレート集](skills/svega/references/pack-templates.md)
- [セキュリティポリシー](SECURITY.md) / [コントリビューションガイド](CONTRIBUTING.md) / [変更履歴](CHANGELOG.md)

Licensed under the Apache License, Version 2.0 ([LICENSE](LICENSE)).
