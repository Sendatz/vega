# `@sendatz/vega` (`svega`)

[English](README.md)

**AI コーディングの速さを殺さずに、コードの破壊・ルールの抜け道・無駄なトークン消費を止める外部検証ゲート。**

`@sendatz/vega` (`svega`) は、AI コーディングエージェントの変更を**リポジトリの外側から**決定的に検証し、危険操作を事前に遮断し、Builder と Verifier を分離して運用するための CLI・Policy Pack エンジンです。対象リポジトリに設定ファイルを 1 つも増やさず、どのコーディングエージェントからも使えます。

---

## なぜ Vega を作ったのか

AI コーディングエージェントは速い一方で、実務のリポジトリでは同じ失敗を繰り返します。

- **エラーをごまかす**. 根本原因を直さず `eslint-disable`、`@ts-ignore`、`any` を足してチェックを通そうとする。
- **自然言語の規約を忘れる**. `AGENTS.md` や `CLAUDE.md` が長くなるほど、コンテキストの奥にあるルールが守られなくなる。
- **危ない操作を実行する**. `git push --force`、`terraform apply`、ローカル DB を壊すテストコマンドを叩いたり、人間管理の `db/migrations` を書き換えてしまう。
- **高いモデルを安いミス修正に溶かす**. コンパイラやリンターなら 2 秒・0 円で分かる型エラーや import 漏れを、高コストな推論モデルで延々と直している。
- **既存リポジトリを汚す**. エージェント用の設定・キャッシュ・証跡をリポジトリ内に入れると、既存チームに不要な差分や導入コストを押し付けることになる。

Vega は、検証ゲート・安全ガード・組織ルールを**リポジトリの外へ切り出し**、高コストな推論モデルにレビューさせる前に 0 トークンの決定的チェックで確実に弾くことで、これらをまとめて解決します。

---

## 4 つの設計思想

### 1. Zero-touch（リポジトリを汚さない・改ざんさせない）

設定・キャッシュ・ロック・検証の証跡はすべて `~/.cache/svega`（または `SVEGA_CACHE_DIR`）と `~/.config/svega` に保存し、対象ワークツリーには一切書き込みません。

- 既存プロジェクトにツール導入 PR を出さなくても、今日から手元で使い始められる。
- `git status` を常にクリーンに保てる。
- エージェントが自分自身のガードレールを編集・無効化できない。

### 2. Inverted Pyramid（まず 0 トークンの決定的ゲート、高いモデルは本当に必要な検証だけ）

型・規約・抑制チート・API 契約ズレなど機械的に判定できるものは 0 トークンで即座に落とし、高コストな推論モデルは「本当に動くか」の独立検証だけに集中させます。

```text
  ┌──────────────────────────────────────────────────────────┐
  │  1. 決定的ゲート＆安全ガード               (0 LLM トークン) │
  │     差分ラチェット・抑制監査・危険コマンド/保護パス遮断     │
  │     パターン検査・隔離テスト・契約照合・Quint 形式検証      │
  └────────────────────────────┬─────────────────────────────┘
                               │ ゲート通過後だけ次へ進む
                               ▼
  ┌──────────────────────────────────────────────────────────┐
  │  2. 独立した Verifier                     (高推論モデル)  │
  │     実動作を独立確認・証跡付き Verdict を記録               │
  └────────────────────────────┬─────────────────────────────┘
                               │ クリーンなリベースなら再検証不要
                               ▼
  ┌──────────────────────────────────────────────────────────┐
  │  3. 安全な着地＆自己進化                                   │
  │     着地ガード・trunk 影響判定・再発ミスをルールへ昇格      │
  └──────────────────────────────────────────────────────────┘
```

### 3. Prose → Locked Policy（お願いから強制へ、階層ロック）

プロンプトに書いたお願いは破られます。Vega では強制力のある **Policy Pack** を次の階層で重ね合わせます。

```text
personal → org → team → product → project → repo
```

- 組織やチームの譲れないルールに `enforce: "locked"` を付けると、下流のプロジェクト設定やリポジトリ設定から上書き・無効化できません。
- パックはローカル、Git、npm、HTTPS、S3、GCS、カスタムリゾルバーから配布でき、SHA-256 ピン留めと明示的な [リポジトリ信頼モデル](SECURITY.md#repository-trust-model) で保護されます。
- `svega pack add-rule` で信頼承認不要の宣言的パターン検査を追加でき、`svega pack promote` でプロジェクトパックをチーム・組織パックへ昇格し、`svega evolve` で Git 履歴から再発ミスを掘り起こせます。

### 4. Zero-MCP / Harness-Agnostic（コンテキストを食わず、どのエージェントでも動く）

常駐 MCP サーバーは 1 ターン目からコンテキストウィンドウを圧迫します。Vega は軽量スキル・ネイティブ安全フック・オンデマンド CLI だけで動くため、MCP サーバーを一切必要としません。

- **Claude Code / Codex / Cursor / Windsurf / Gemini CLI / OpenCode / Grok Build / T3** および通常のターミナルで利用できます。
- **Node.js 22 以上と Git だけ**で全コア機能が動きます。オーケストレーター（Git worktree, Orca, T3, Conductor, Superset, Vibe Kanban）や `pstack` はすべて任意連携です。

---

## クイックスタート

**動作要件:** Linux または macOS、Node.js 22 以上、Git。（`svega pack bundle`、`svega pack promote`、アーカイブ形式パックの利用には `PATH` 上の `tar` が必要です。ネイティブ Windows 対応は [#6](https://github.com/Sendatz/vega/issues/6) で追跡しています。）

npm からインストール：

```sh
npm install -g @sendatz/vega
```

検証したい Git リポジトリで初期化し、プロジェクト用 Policy Pack を自動提案・適用します：

```sh
svega init                    # 検出済みエージェントにスキルと安全フックを導入
svega pack bootstrap          # scripts・CI・履歴から Policy Pack を提案（リポジトリ内の実行は一切なし）
svega pack bootstrap --apply  # パック書き出し・SHA-256 ピン留め・信頼登録・ベースライン作成を一括実行
svega check                   # リポジトリを汚さずに現在の Git 差分を検証
```

### スキルと SessionStart 通知

すべての導入済みハーネスで `/svega` が唯一の入口です。`/svega` に続けて実装・修正・検証・セットアップの依頼を書いてください。

```text
/svega set up
```

```text
/svega リトライ処理のタイムアウト不具合を修正して、再現から最終確認まで検証してください。
```

**Claude Code**・**Codex**・**Gemini CLI** では、`svega init` が軽量・読み取り専用の `SessionStart` フック（`svega hook session-start <harness>`）も登録します。Policy Pack が適用されていない `bare` なリポジトリでセッションを開始したときだけ、`/svega` でのセットアップを促す 1 行メッセージを表示します。`bootstrapped` や `governed` になったリポジトリ（および Git 外）では何も出力しません。無効化したい場合は `SVEGA_SESSION_NUDGE=off` を設定してください。

---

## 小さく始めて、必要な分だけ広げる

Vega は `svega status` と `svega check` でリポジトリの準備段階（Readiness）を 3 段階で表示します。

### `bare` — 設定ゼロで 1 分から組み込みチェック

手元の Git リポジトリで `svega check` または `svega status` を実行します。スタックを自動検出し、組み込みの差分ラチェット（`tsc`/`vue-tsc`、`js-syntax`、ポリシー監査、抑制監査）を動かし、入力ゼロでスキップされたチェックや未ゲート化の `package.json`・CI コマンドを正直に表示します。

```sh
svega status   # 準備段階・有効なチェック・進行中の作業・次の一手を確認
svega check    # 今回増えた問題と新規の抑制ディレクティブだけを検出
```

### `bootstrapped` — プロジェクト Policy Pack・パターン検査・検証サーフェス

`svega pack bootstrap --apply` でリポジトリ外にプロジェクトパックを作り、再発防止の宣言的パターン検査（`guard.patternChecks`）や実行時検証（`verify.surfaces`）を足していきます。

```sh
svega pack bootstrap --apply
svega pack add-rule my-repo --id no-raw-sql --pattern "queryRawUnsafe" --files "src/**/*.ts" --reason "パラメータ化クエリを使うこと"
svega pack explain             # 有効なルール一覧と宣言元パックを確認
svega test --mode unit         # 名前付きテスト実行（隔離定義があれば --isolated）
svega verify                   # パック定義のブラウザ / サーフェス検証を実行
```

### `governed` — チーム・組織のロック済みパック・着地ガード・自律検証

運用が固まったプロジェクトパックをチームや組織向けに昇格し、譲れないルールを `enforce: "locked"` で固定します。

```sh
svega pack promote my-repo --to org --match-org my-org
```

ロック済みパックに `guard.requireLandingVerdict`・`svega work`・`svega evolve` を組み合わせることで、複数リポジトリ・複数ハーネス横断で独立検証を徹底できます。詳細は [Fleet プレイブック（英語）](skills/svega/playbooks/fleet.md) と [自己進化プレイブック（英語）](skills/svega/playbooks/evolve.md) を参照してください。

---

## 1 タスク 1 ルート

`svega work` はすべての不具合修正・機能変更を 1 つの証跡駆動ステートマシンで管理します。ステージを手動で書き換えることはできず、再現コマンドの実行結果・ゲート通過証跡・独立 Verdict・実際の Git/PR 状態によってのみ前へ進みます。

```text
framed ─► repro-verified ─► building ─► gated ─► verified ─► merged
                                                               │
                                         (stop-the-line) ──────┴─► stopped
```

再現から検証済みマージまでの 6 ステップ例：

```sh
svega work add "503 時のリトライタイムアウトを修正" --bug
svega work repro w1 -- npm test -- retry.test.ts
svega work gate w1
svega work verdict w1 --pass --by verifier-1 --evidence "npm test retry.test.ts passed"
svega work land w1 --merge
svega work status
```

---

## 着地ガード

Policy Pack で `guard.requireLandingVerdict` を有効にすると、エージェントが `/svega` を使っていない場合でも、導入済みの PreToolUse フックが未検証のマージや保護ブランチへの直接プッシュを遮断します。

```json
{
  "guard": {
    "requireLandingVerdict": {
      "enabled": true,
      "enforce": "locked",
      "branches": ["main", "release/*"]
    }
  }
}
```

- **有効な独立 Verdict がない場合に遮断される操作:** `gh pr merge`（番号・URL・ブランチ名・現在ブランチ）、`gh api repos/<org>/<repo>/pulls/<n>/merge -X PUT`、保護ブランチ宛の直接 `git push`（refspec、`--all`/`--mirror`、削除、`git -C`、ラッパー、入れ子 `sh -c` を含む）。`branches` を省略するとリポジトリのデフォルトブランチが自動解決されます。
- **許可される操作:** 保護対象外のフィーチャーブランチへの push、タグ push、`gh pr view`/`gh pr create`、現在パッチに対して有効な独立 Verdict かつ trunk 影響判定が `merge` の PR マージ、および Vega 自身の `svega work land <id> --merge`。
- **フックで捕捉しない経路:** GitHub Web UI からのマージ、`curl` 等の直接 HTTP 呼び出し、MCP サーバー経由のマージツール。PreToolUse フックはシェル操作エージェント向けのシートベルトであり、迂回不能な最終防壁はサーバー側のブランチ保護・ルールセットです。

---

## コマンド早見表

`svega --help` は主要 7 コマンドを表示します。全コマンドは `svega help --all`、個別オプションは `svega <command> --help` で確認できます。

| コマンド | 主なサブコマンド | 概要 |
| --- | --- | --- |
| `init` | `--dry-run`, `--preset`, `--no-pstack` | 検出済みハーネスへスキル・PreToolUse フック・`SessionStart` 通知を導入。 |
| `status` | *（Git リポジトリ内の既定動作）* | 準備段階（`bare`/`bootstrapped`/`governed`）・未ゲート化コマンド・進行中作業・次の一手を表示。 |
| `check` | `--base`, `--files`, `--full` | 差分ラチェット検証・抑制監査・`guard.patternChecks` を実行。 |
| `pack` | `bootstrap [--apply]`, `promote`, `add-rule`, `add`, `sync`, `explain`, `validate`, `test-guard` | 階層 Policy Pack の自動生成・昇格・ルール追加・ピン留め・説明・テスト。 |
| `work` | `add`, `repro`, `gate`, `verdict`, `land`, `status`, `next`, `stop` | 証跡駆動の Builder / Verifier / 着地ステートマシンを実行。 |
| `trust` | `status`, `approve`, `revoke`, `add-source`, `remove-source` | リポジトリ設定の SHA-256 信頼承認と信頼済みパックソースを管理。 |
| `doctor` | `--pstack`, `--no-pstack` | Node・Git・ハーネス・ロック・信頼状態・パック・ベースラインを診断。 |

<details>
<summary>補助コマンド・配管コマンド一覧（<code>svega help --all</code>）</summary>

- **ゲート・設定:** `context`, `config`, `install`, `test`, `verify`, `contract`, `formal`, `baseline`, `scope`, `extend`
- **自己進化・履歴:** `evolve`, `digest`, `log`
- **自動化:** `agents`, `route`, `run`, `batch`, `scout`, `schedule`, `nightly-audit`, `nightly-fix`, `ticket-harvester`, `impact-scout`, `orchestrators`
- **配管（Plumbing）:** `hook`（`<harness>` および `session-start <claude|codex|gemini>`）、`fleet`、`verdict`、`land`、`mission`

</details>

---

## セキュリティと信頼境界

未承認リポジトリ内の実行可能設定（`.dependency-cruiser.cjs` 等）、カスタムチェック、テストコマンド、ルート抽出スクリプトは、`svega trust approve` で SHA-256 を承認するまで自動実行されません。`svega pack bootstrap` のプレビューはリポジトリ内のコマンドを一切実行せず（`--apply` が明示的な信頼ステップ）、`guard.patternChecks` もシェルを起動せずプロセス内で安全に評価されます。信頼モデル・ブートストラップ境界・着地ガードの限界・オプトイン署名レシート・脆弱性の非公開報告手順の詳細は [SECURITY.md](SECURITY.md) を参照してください。

## 関連ドキュメント

- [Inverted Pyramid アーキテクチャ再設計（英語）](docs/architecture/inverted-pyramid-redesign.md)
- [セキュリティポリシーと脆弱性の非公開報告（英語）](SECURITY.md)
- [コントリビューションガイド（英語）](CONTRIBUTING.md)
- [変更履歴（英語）](CHANGELOG.md)
- [Policy Pack 作成・テンプレート（英語）](skills/svega/references/pack-templates.md)
- [Fleet プレイブック（英語）](skills/svega/playbooks/fleet.md)
- [自己進化プレイブック（英語）](skills/svega/playbooks/evolve.md)

`@sendatz/vega` は Apache License, Version 2.0 ([LICENSE](LICENSE)) で公開されています。
