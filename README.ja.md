# `@sendatz/vega` 日本語ガイド

[English](README.md)

`svega` は、AI コーディングで生じた変更を対象リポジトリの外から検証するツールです。ターミナルやコーディングエージェントから使えるほか、変更を作る Builder と結果を判定する Verifier を分けて実行できます。

## クイックスタート

Linux または macOS 環境に Node.js 22 以上と Git を用意します（ネイティブ Windows 対応は [#6](https://github.com/Sendatz/vega/issues/6) で追跡しています）。npm での公開後は、次のコマンドでグローバルにインストールできます。

```sh
npm install -g @sendatz/vega
```

ソースからインストールする場合は次を実行します。

```sh
git clone https://github.com/Sendatz/vega.git vega
cd vega
npm ci
npm run build
npm link
```

検証したい Git ワークツリーで `svega init` を実行すると、検出されたコーディングエージェントにスキルが導入されます。`svega context` で技術スタック、比較元の Git リビジョン、変更範囲を確認します。変更の検証には `svega check`、ツールや連携機能の確認には `svega doctor` を使います。

## ワークツリーの外から変更を検証する

`svega check` は Git の差分から変更ファイルと変更行を特定します。ラチェット方式では、チェックの種類に応じて、変更箇所の指摘を検出するか、指摘のフィンガープリントをベースラインと比較します。抑制監査では、差分に追加・変更された抑制ディレクティブを検出します。

生成した設定、キャッシュ、ロック、検証の証跡は対象ワークツリーの外に保存します。キャッシュの既定値は `~/.cache/svega` です。`XDG_CACHE_HOME` が設定されている場合は `$XDG_CACHE_HOME/svega` を使います。保存先を指定するには `SVEGA_CACHE_DIR` を使います。ユーザー設定は `~/.config/svega` または `$XDG_CONFIG_HOME/svega` にあります。

## 階層型 Policy Pack を使う

組み込みの既定ルールに続いて、次の順に Policy Pack を適用します。

`personal` → `org` → `team` → `product` → `project` → `repo`

各パックの `svega-pack.json` には、パスやコマンドの保護ルール、チェック、名前付きのテストモード、UI 検証、API 契約、Quint モデルを定義できます。ワークフローフック、スキル、規約、レビュー基準も追加できます。最後の `repo` はリポジトリ固有の上書き設定です。組織などの管理層で保護ルールに `enforce: "locked"` を指定すると、プロジェクトやリポジトリの設定から上書きや無効化ができなくなります。`guard.protectedPaths` に `ops/production` のようなディレクトリ名を指定すると、既定の `matchMode: "auto"` でその配下のファイルも保護します。

パックは、リポジトリ内の相対パス、ローカルの `file:`、Git の `git+https://` や `git+ssh://`、`npm:`、HTTPS、Amazon S3 の `s3://`、Google Cloud Storage の `gs://`、独自スキームのカスタムリゾルバーから読み込めます。ひな形の作成には `/svega-pack`、適用結果の確認には `svega pack explain` を使います。[Policy Pack のひな形（英語）](skills/svega-pack/references/pack-templates.md)

`svega pack bundle` でアーカイブを作成するときや、パックのアーカイブを展開するときは、`PATH` 上に `tar` が必要です。

### パックに定義した検証を実行する

- `svega check` は SARIF (`sarif`)、ESLint JSON (`eslint-json`)、Vega JSON (`vega-json`) などの出力を指摘として取り込みます。各チェックの `ratchetMode` に応じて、変更行、変更ファイル、またはベースラインとのフィンガープリント比較で指摘を絞り込みます。
- `mode` に `unit`、`integration`、`migration-check` など、`tests` で定義した名前を設定し、`svega test --mode "$mode"` を実行します。`isolatedCommand` が定義されているモードでは `--isolated` を指定できます。`requireEnvFile` は指定した環境変数ファイルの値を実行前に照合し、`scrubEnv` は指定した変数を継承環境から除外します。`readOnlyWorktree` は macOS でホスト上のコマンドからワークツリーへの書き込みを禁止します。Docker を直接起動する場合や他の OS では、別途ファイルシステムを隔離してください。[テスト実行時の制御（英語）](SECURITY.md#test-execution-controls)
- `svega verify` はパックの Playwright 設定と環境変数を使います。`verify.command` で UI 検証用のコマンドを指定できます。
- `openapi_spec` に OpenAPI 仕様のパスを設定し、`svega contract --spec "$openapi_spec"` でクライアントのメソッドとパスを仕様と照合します。`api_dir` にバックエンドのソースディレクトリを設定し、`svega contract --api-cwd "$api_dir"` でルートを検出します。`contract.routeExtractor` で別の方法によるルート抽出も追加できます。仕様とバックエンドのルートが両方あれば、食い違いを報告します。
- `svega formal` は `formalDir` の Quint モデルを検証します。モデルが対象とするファイルに同期時点のコミットから変更があれば報告します。

カスタムチェック、`tests` のコマンド、`verify.command`、`contract.routeExtractor` の実行には、設定元に応じた信頼の承認が必要です。[リポジトリの信頼モデル（英語）](SECURITY.md#repository-trust-model)

## MCP サーバーを使わずにエージェントから操作する

スキルは作業に必要な手順や規約を段階的に読み込みます。安全フックは対応するエージェントのイベントでコマンドや編集を確認します。エージェントは必要なときに CLI を呼び出し、ホストやオーケストレーターのサブエージェントに作業を委任できます。

`pstack` は自動検出されます。環境変数 `SVEGA_PSTACK=0` を設定すると、その環境でのすべての実行で無効になります。1 回の実行だけ無効にするには、`context`、`doctor`、`init`、`mission` に `--no-pstack` を渡します。ユーザー設定で無効にするには `svega config set pstack off` を使います。環境変数、CLI フラグ、リポジトリ設定、ユーザー設定の順に優先されます。

### コピーして使えるプロンプト

スキルを導入したコーディングエージェントのチャットに、目的に合う行を貼り付けます。

現在の差分を検証し、今回追加された問題を調べます。

```text
/svega このワークツリーの変更範囲と比較元を確認してからチェックを実行し、既存の指摘と今回増えた指摘を分けて報告してください。
```

チーム用のパックを試作し、適用結果を確認します。

```text
/svega-pack チーム用 Policy Pack を作りたいです。.github/workflows と配下のファイルを保護する enforce: locked のルールを提案してください。保護の理由と代替手順を確認してから、対象ワークツリーの外に svega-pack.json を作ってください。
```

初回セットアップと診断方法を確認します。

```text
/svega-help 初回セットアップ後に /svega が表示されません。今の環境で確認すべきことと、次に実行するコマンドを 1 つ教えてください。
```

## Inverted Pyramid Autopilot

まずコードの構造を整え、Policy Pack に決定的なチェックを定義します。小さな PR ごとに低コストの担当を割り当て、チェックの指摘は担当自身が修正します。決定的なチェックの実行にはモデルのトークンを消費しません。

1. `svega scout` で作業候補を探します。担当を割り当てる前に不具合を再現し、計画作業なら観測できる完了条件を書きます。不具合を再現できない場合や安全に検証できない場合は作業を止めます。
2. 独立した PR ごとに隔離ワークツリーを用意します。ヘッドレスで実行する場合は `jobs` にジョブマニフェストのパスを設定し、`svega mission run --jobs "$jobs"` を実行します。`svega fleet audit` で停滞した担当を見つけます。`item` に作業 ID、`new_owner` と `new_model` に交代後の担当とモデルを設定し、`svega fleet update --id "$item" --owner "$new_owner" --model "$new_model"` を実行します。
3. チェックが通ったら、作成者とは別の Verifier が実際の動作を確認し、証跡を記録します。`pr` に PR 番号を設定します。幹ブランチにリベースした後は、PR のワークツリーで `svega verdict check --pr "$pr"` を実行します。パッチ ID、差分のフィンガープリント、適用ポリシーが一致すれば判定を引き継げます。チェックを緩める変更にはポリシー責任者の承認署名が必要です。
4. 幹ブランチの最新コミットを取得し、`svega land check --mode full --pr "$pr"` を実行します。スタック内の PR では `stack_base` に親ブランチの ref を設定し、`svega land check --mode stack --pr "$pr" --base "$stack_base"` を使います。検証済みのスタックを引き渡すには `svega land merge --mode stack --pr "$pr" --base "$stack_base"` を実行します。幹ブランチへのマージが許可され、マージキューを使う場合は `svega land merge --mode full --pr "$pr" --merge-queue` を実行します。GitHub でマージを確認してから作業状態を更新します。
5. `svega fleet ketchup` で運用担当向けの 30 秒要約を読みます。`svega fleet metrics` でマージ済み PR 数、リバート率、初回通過率、マージあたりの費用を確認します。

対応ホストでは `/svega-autopilot` を開きます。ターミナルからも同じ手順を実行できます。毎晩 02:00 に監査する cron 設定は `svega schedule --target cron --mode nightly-audit --hour 2 --minute 0` で生成します。ミッションの実行結果は `svega digest` で確認できます。[Inverted Pyramid Autopilot の手順（英語）](skills/svega-autopilot/SKILL.md)

## 繰り返すミスを Policy Pack のルールにする

`svega evolve mine --json` で、リバート、修正コミット、却下された作業の記録から繰り返すミスを探します。`pack` に外部パックのパス、`class_id` に確認済みのミスの分類 ID を設定します。`svega evolve apply --pack "$pack" --ids "$class_id"` でルールを反映し、過去のミスを検出できることを確かめます。登録済みのパックを変更した場合は、差分と登録済みの配布元を確認してから `svega pack sync --force` で固定ハッシュを更新します。`svega evolve audit-prose` で、新しいルールと重複する指示文を探します。[自己改善の手順（英語）](skills/svega-evolve/SKILL.md)

## CLI リファレンス

以下は主なコマンドの一覧です。全コマンドを確認するには `svega --help` を実行してください。

| コマンド | 用途 |
| --- | --- |
| `svega init` | 利用環境に合わせて初期化する。 |
| `svega context` | 技術スタック、Git の比較元、変更範囲を表示する。 |
| `svega check` | チェックを実行し、ベースラインから増えた指摘を検出する。 |
| `svega test --help` | テストモードと隔離実行のオプションを表示する。 |
| `svega verify` | Playwright で検証し、証跡を保存する。 |
| `svega contract --help` | OpenAPI 仕様またはバックエンドのルートと照合するためのオプションを表示する。 |
| `svega formal` | Quint による形式検証を実行する。 |
| `svega pack` | Policy Pack を管理し、適用後のルールを確認する。 |
| `svega config` | `pstack` などのユーザー設定を確認・更新する。 |
| `svega trust` | リポジトリの信頼状態を確認・承認・取り消しし、信頼するパックの配布元を管理する。 |
| `svega scout` | ミッションの作業候補を探す。 |
| `svega mission --help` | Builder と Verifier の作業を準備・検証・完了・一括実行するためのオプションを表示する。 |
| `svega verdict` | 独立した実動作の判定を記録・照合し、チェックを緩める変更への承認を記録する。 |
| `svega fleet` | PR の担当と進捗を追跡し、実績を集計する。 |
| `svega land --help` | 幹ブランチへの影響確認、検証済み PR のマージと引き渡しに使うオプションを表示する。 |
| `svega evolve` | 繰り返すミスを調べ、Policy Pack のルールを反映し、重複する指示文を探す。 |
| `svega digest` | 記録されたミッション結果を要約する。 |
| `svega schedule --help` | 定期実行用のターゲットとモードを表示する。 |
| `svega agents` | エージェントの能力を確認し、Builder と Verifier の割り当てを決める。 |
| `svega scope` | 対象とするリポジトリやディレクトリの範囲を管理する。 |
| `svega extend` | Policy Pack が提供する拡張を確認する。 |
| `svega install` | 対応エージェントにスキルと安全フックを導入する。 |
| `svega doctor` | 必要なツールや連携先の利用可否を確認する。 |
| `svega orchestrators` | 検出したワークツリーやエージェントのオーケストレーターを表示する。 |
| `svega baseline` | キャッシュ済みのベースラインを確認・管理する。 |
| `svega log` | 監査ログを読む。 |

## プロジェクト情報

- [セキュリティポリシーと脆弱性の非公開報告（英語）](SECURITY.md)
- [コントリビューションガイド（英語）](CONTRIBUTING.md)
- [変更履歴（英語）](CHANGELOG.md)

`@sendatz/vega` は Apache License, Version 2.0 (Apache-2.0) で公開されています。[ライセンス本文](LICENSE)
