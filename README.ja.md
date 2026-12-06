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
  │     単体/隔離テスト・OpenAPI 契約・Quint 形式検証           │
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
  │     trunk 影響判定・30秒ブリーフ・再発ミスをルールへ昇格    │
  └──────────────────────────────────────────────────────────┘
```

### 3. Prose → Locked Policy（お願いから強制へ、階層ロック）

プロンプトに書いたお願いは破られます。Vega では強制力のある **Policy Pack** を次の階層で重ね合わせます。

```text
personal → org → team → product → project → repo
```

- 組織やチームの譲れないルールに `enforce: "locked"` を付けると、下流のプロジェクト設定やリポジトリ設定から上書き・無効化できません。
- パックはローカル、Git、npm、HTTPS、S3、GCS、カスタムリゾルバーから配布でき、SHA-256 ピン留めと明示的な [リポジトリ信頼モデル](SECURITY.md#repository-trust-model) で保護されます。
- 繰り返すミスは `svega evolve` で Policy Pack のルールへ昇格し、過去の失敗を検出できることを証明したうえで、重複した `AGENTS.md` の指示文を**削除**します。

### 4. Zero-MCP / Harness-Agnostic（コンテキストを食わず、どのエージェントでも動く）

常駐 MCP サーバーは 1 ターン目からコンテキストウィンドウを圧迫します。Vega は軽量スキル・ネイティブ安全フック・オンデマンド CLI だけで動くため、MCP サーバーを一切必要としません。

- **Claude Code / Codex / Cursor / Windsurf / Gemini CLI / OpenCode / Grok Build / T3** および通常のターミナルで利用できます。
- **Node.js 22 以上と Git だけ**で全コア機能が動きます。オーケストレーター（Git worktree, Orca, T3, Conductor, Superset, Vibe Kanban）や `pstack` はすべて任意連携です。

---

## 小さく始めて、必要な分だけ広げる

初日から全機能を使う必要はありません。3 段階で無理なく導入できます。

### Level 1 — 既存リポジトリで 1 分から（設定ゼロ）

手元の Git リポジトリで `svega check` を叩くだけです。スタックを自動検出し、既存の技術的負債には触れずに**今回の差分だけで増えた問題**と、差分に追加された `eslint-disable` / `@ts-ignore` だけを検出します。

```sh
svega context   # 検出されたスタック・比較元・変更範囲を確認
svega check     # 今回増えた問題と新規の抑制ディレクティブだけを検出
```

### Level 2 — チームの安全網・フック・Policy Pack

ネイティブ安全フックと Policy Pack を入れると、危険コマンドや保護パス（`db/migrations` や `ops/production` 等）を**実行前にブロック**し、複数リポジトリに同じ品質基準を横展開できます。

```sh
svega init                            # 検出したエージェントにスキルと安全フックを導入
svega pack add ~/.config/svega/packs/my-team --scope team
svega pack explain                    # 有効なルール一覧と宣言元パックを確認
svega test --mode unit                # 名前付きテスト実行（隔離定義があれば --isolated）
svega contract --spec openapi.json    # クライアント呼び出しと OpenAPI / バックエンドを照合
svega verify                          # パック同梱の Playwright 検証を実行（証跡は外部保存）
svega formal                          # Quint モデル検証と対象ファイルのドリフト検出
```

新しいパックの作成は `/svega-pack` スキル、保護ルールの事前テストは `svega pack test-guard` を使います。[Policy Pack テンプレート（英語）](skills/svega-pack/references/pack-templates.md)

### Level 3 — 自律 Builder / Verifier ループ＆自己進化

並行エージェントや自律実行を回す段階では、作成者（低コスト）と独立検証者（高推論）を構造的に分離します。

- **隔離ミッション (`svega mission`)**. タスクごとに外部ワークツリーを作り、リポジトリ固有のスキルや規約を Builder / Verifier の役割に応じて渡し、ゲート通過後に独立検証へ進めます。
- **Verdict Ledger (`svega verdict`) と安全な着地 (`svega land`)**. 独立した実動作検証の判定を記録します。`main` にリベースしてもパッチ ID と有効ポリシーが変わらなければ判定を引き継げるため、無駄な再検証を省けます。ゲートを緩める変更には責任者の承認署名（countersign）が必要です。
- **30 秒運用ブリーフ (`svega fleet ketchup`)**. ワークツリー横断で、停滞ワーカー・判定結果・リバート率・初回通過率を一覧します。
- **自己進化 (`svega evolve`)**. リバート・修正コミット・失敗記録から再発ミスを掘り起こし、Policy Pack のルールへ定着させ、不要になった指示文を整理します。

詳細は [Inverted Pyramid Autopilot 手順（英語）](skills/svega-autopilot/SKILL.md) と [自己進化手順（英語）](skills/svega-evolve/SKILL.md) を参照してください。

---

## クイックスタート

**動作要件:** Linux または macOS、Node.js 22 以上、Git。（`svega pack bundle` やアーカイブ形式パックの利用には `PATH` 上の `tar` が必要です。ネイティブ Windows 対応は [#6](https://github.com/Sendatz/vega/issues/6) で追跡しています。）

ソースからインストール：

```sh
git clone https://github.com/Sendatz/vega.git vega
cd vega
npm ci
npm run build
npm link
```

*（npm 公開後は `npm install -g @sendatz/vega` でも導入できます。）*

検証したい Git ワークツリーで最初の 3 コマンドを実行します：

```sh
svega doctor    # Node・Git・検出済みエージェント・ベースライン状態を確認
svega init      # 検出済みエージェントにスキルと安全フックを導入
svega check     # リポジトリを汚さずに現在の Git 差分を検証
```

### エージェントにそのまま貼れるプロンプト例

`svega init` 後、コーディングエージェントのチャットに貼って使えます。

```text
/svega このワークツリーの変更差分を確認してチェックを実行し、既存の指摘と今回新しく増えた問題・抑制ディレクティブを分けて報告してください。
```

```text
/svega-pack ~/.config/svega/packs/my-team にチーム用 Policy Pack を作成してください。.github/workflows と db/migrations の編集を enforce: locked で保護し、破壊的なデプロイコマンドを遮断するルールを提案してください。
```

---

## コマンド早見表

全コマンドとオプションの一覧は `svega --help`（個別ヘルプは `svega <command> --help`）で確認できます。

| 用途 | 主なコマンド | 概要 |
| --- | --- | --- |
| **日々の検証** | `check`, `context`, `baseline`, `test`, `verify`, `contract`, `formal` | 差分ラチェット検証、抑制監査、隔離テスト、Playwright 検証、OpenAPI / ルート契約照合、Quint 形式検証。 |
| **Policy Pack・安全制御** | `pack`, `trust`, `install`, `scope`, `extend`, `config` | 階層ルール管理、パック資産の静的検証、実行可能設定の信頼承認、フック・スキル導入、任意連携の切替（`pstack` は `SVEGA_PSTACK=0` または `context`/`doctor`/`init`/`mission` の `--no-pstack` で無効化可）。 |
| **自律ループ・運用** | `scout`, `mission`, `verdict`, `land`, `fleet`, `agents`, `schedule`, `digest` | Builder / Verifier 隔離実行、リベース跨ぎの判定引き継ぎ、trunk 影響確認・マージキュー検証、30 秒ブリーフ、定期監査スケジュール生成。 |
| **自己進化・診断** | `evolve`, `doctor`, `orchestrators`, `log` | 再発ミスのルール化、重複プロンプト監査、環境診断、外部監査ログの閲覧。 |

---

## セキュリティと信頼境界

未承認リポジトリ内の実行可能設定（`.dependency-cruiser.cjs` 等）、カスタムチェック、テストコマンド、ルート抽出スクリプトは、`svega trust approve` で SHA-256 を承認するまで自動実行されません。信頼モデル・テスト隔離の限界・オプトイン署名レシート・脆弱性の非公開報告手順の詳細は [SECURITY.md](SECURITY.md) を参照してください。

## 関連ドキュメント

- [セキュリティポリシーと脆弱性の非公開報告（英語）](SECURITY.md)
- [コントリビューションガイド（英語）](CONTRIBUTING.md)
- [変更履歴（英語）](CHANGELOG.md)
- [Policy Pack 作成・テンプレート（英語）](skills/svega-pack/references/pack-templates.md)
- [Inverted Pyramid Autopilot 手順（英語）](skills/svega-autopilot/SKILL.md)
- [自己進化手順（英語）](skills/svega-evolve/SKILL.md)

`@sendatz/vega` は Apache License, Version 2.0 ([LICENSE](LICENSE)) で公開されています。
