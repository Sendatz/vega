# Vega Dashboard

## 分析画面を開く

Node.js 22 以上と Git を使用します。リポジトリのルートで実行してください。

```sh
npm ci --prefix apps/dashboard
npm start --prefix apps/dashboard
```

[概要](http://127.0.0.1:4310/)で数字を選ぶと元のレコードを確認できます。[24時間以上滞留](http://127.0.0.1:4310/#active/stale) と [初回不合格](http://127.0.0.1:4310/#quality/failed) は直接開けます。タスク名で履歴を開き、PR番号からGitHubへ移動します。スラッシュキーで Ask Vega を開きます。例えば「どこで滞留している？」「遅いタスクは？」「目標ペースは？」に対応します。

## ビルド済みの画面を再起動する

ビルド前でも、追加インストールなしで簡易表示を起動できます。

```sh
node apps/dashboard/server.mjs
```

[ダッシュボードを開く](http://127.0.0.1:4310/)。停止は Ctrl+C。別のリポジトリはコマンド末尾にそのパスを指定します。PORT でポートを変更できます。ローカル専用で、同じマシンの他のプロセスからも読めるため、外部公開や転送は避けてください。

- Git の共通ディレクトリから Vega のキャッシュを特定し、work.json と economics の JSONL を読み取ります。SVEGA_CACHE_DIR と XDG_CACHE_HOME に対応しています。
- GitHub の origin と認証済み gh があれば、マージ済み PR と main への push に対する CI ワークフローを読み取ります。GitHub のデータは最大60秒間再利用します。各フィードは最大1,000件です。上限に達した場合や同期に失敗した場合は画面に警告が出ます。VEGA_OFFLINE=1 で GitHub への問い合わせを無効化できます。
- 期間ボタンから直近の任意の分・時間・日数、または開始と終了の日時（JST）を指定できます。開始を含み終了を含みません。左右の矢印で同じ幅だけ移動し、「現在」で直近に戻ります。自動更新はオフ、15秒、30秒、1分、5分、ライブから選べます。選択はブラウザーに保存されます。ライブでは、表示中に Vega のタスク・判定・コスト記録の変更を検知して再取得します。GitHub は通常どおり約1分の取得間隔を保ちます。ライブ接続を利用できない場合も、表示中は1分ごとに更新します。更新ボタンは GitHub のキャッシュを使わずに読み直します。比較対象は直前の同じ長さの期間です。初回合格率の分母は初回の判定数で、全判定には再試行も含みます。タスクの作成からマージまでの時間は本番投入までの時間とは異なります。
- Ask Vega は開発データの分析や文章作成に使える全体チャットです。既定では端末内で処理し、タスクを操作しません。人間の介入、回帰、同一原因の再発、費用対効果には追加の計測が必要です。

```sh
curl 'http://127.0.0.1:4310/api/overview?days=1'
curl -G 'http://127.0.0.1:4310/api/ask' --data-urlencode 'q=あれからどうなった？'
node --test apps/dashboard/*.test.mjs
```

## CI ジョブを OS 別に見る

「CI と SLO」の実行時間で「CI ジョブ（OS別）」を選ぶと、推移・散布図・ヒートマップを同じ取得結果から表示します。「全体」ではジョブの詳細を取得しません。

- 最初に最大4ワークフローを取得し、残りは応答の約5秒後に最大4件ずつ自動で取得します。GitHub API の負荷を抑えるため、画面ごとの取得は同時に1回だけです。取得済みの実行は再取得しません。
- 「取得を一時停止」は表示形式や指標を切り替えても有効です。「残りを取得」ですぐに1回取得し、自動取得を再開します。期間を変えるか「全体」から「CI ジョブ（OS別）」に戻すと、新しい取得を始めるため一時停止は解除されます。タブが非表示の間や「全体」の表示中は続きを取得しません。
- 失敗の増加、応答エラー、進捗なしのいずれかで自動取得を停止します。取得に失敗した実行は30秒後からボタンで再試行できます。
- 取得率の分母は、把握できた完了済みワークフローです。実行一覧が不完全な場合はその旨を表示します。一部取得、OS ごとの計測なし、開始前キャンセルは別々に数えます。
- 正規化したジョブの計測値だけをキャッシュに保存します。上限は5,000件または16 MiB で、超えると古いものから削除します。保存できない場合は一時的にメモリー上で保持します。

## Prometheus と Grafana

`VEGA_PROMETHEUS=1` を付けて起動すると、ローカル専用の `GET /metrics` が有効になります。既定では無効で、404 を返します。既存の Host 検査は変わらず、許可しない Host ヘッダーでは 403 です。

```sh
VEGA_PROMETHEUS=1 npm start --prefix apps/dashboard
curl http://127.0.0.1:4310/metrics
```

スクレイプごとに Git、GitHub CLI、外部コマンドは実行しません。Vega の証跡ファイルとメモリー上のキャッシュを読みます。GitHub の origin と認証済み gh がある場合は、有効化したプロセスが UI を開かなくても 5 分ごとに 30 日間をカバーする GitHub キャッシュを更新します。30 日間をカバーしないキャッシュや 10 分以上古いキャッシュは使いません。`VEGA_OFFLINE=1` または未取得の間は CI 系列を出しません。入力が読めない指標は 0 にせず省略し、`vega_metrics_source_available` で欠測を判別できます。

GitHub の各フィードは最大 1,000 件です。マージ済み PR が上限に達した場合はローリング期間のマージ件数・スループット・サイクルタイム・CI 指標をすべて省略し、CI 実行だけが上限に達した場合は CI 指標だけを省略して完全なマージ指標は残します。どちらでも `vega_metrics_source_available{source="github"}` は 0 です。PR 状態の全期間バックフィルが上限に達しても、ローリング集計の完全性には影響しません。

指標は固定の集計ゲージだけです。タスク ID、タイトル、本文、所有者、モデル、実行トークンなどの個別識別子は出しません。現在値は進行中 `vega_live_work_items`、実行中あり `vega_live_work_items_with_active_run`、滞留 `vega_stale_work_items`、未計測 `vega_unmeasured_work_items` です。滞留しきい値は `vega_stale_threshold_seconds` に秒で出します。期間集計は `window="1d"`、`window="7d"`、`window="30d"` のローリング期間で、マージ件数 `vega_merged_pull_requests`、1日換算 `vega_merge_throughput_per_day`、サイクルタイム秒 `vega_cycle_time_seconds`（`percentile="p50"`・`percentile="p95"`）、初回レビュー合格率 `vega_first_pass_rate_percent`、CI 成功率 `vega_ci_success_rate_percent` と CI 件数 `vega_ci_completed`・`vega_ci_failed`・`vega_ci_pending`・`vega_ci_unknown` です。パーセントは 0 から 100 です。

Prometheus の設定例は [prometheus-scrape.yml](observability/prometheus-scrape.yml) にあります。既存の `prometheus.yml` に `scrape_configs` の項目を結合するか、単独設定の確認に使ってください。ターゲットは `127.0.0.1:4310` で、ポートを変えた場合は合わせます。

Grafana には [grafana-dashboard.json](observability/grafana-dashboard.json) を取り込めます。Grafana で Dashboards → New → Import を開き、この JSON をアップロードし、Prometheus のデータソースを選んでください。進行中・滞留件数、入力データの利用可否、マージスループット、7日間のサイクルタイム、初回レビュー合格率、CI 成功率を表示します。

所要時間は完了時刻を基準に同じローリング期間で集計します。計測件数は `vega_timing_samples`、計測済みの失敗・エラー件数は `vega_timing_failures`、秒単位の P50・P95 は `vega_timing_duration_seconds` です。ラベルは固定の `kind` と `window`、所要時間のみ `percentile` です。Grafana の所要時間パネルは 7 日間の集計値をスクレイプ時刻ごとに表示します。

- `test` は `svega test` と `svega task run-checks` の test モードがリポジトリの Vega 状態ディレクトリに記録する `test-timings.jsonl` を使います。履歴を蓄積するには計測対応版の Vega でテストを実行します。
- `gate` はワークツリーごとの既存のゲートログにあるチェック時間の合計です。並列実行分も加算されるため、ゲート全体の経過時間とは異なります。
- `ci` は設定済みの GitHub push ワークフローの最新試行が完了したときの、開始から最終更新までの推定時間です。GitHub キャッシュの取得には対象リポジトリの origin と認証済みの `gh` が必要です。
- `wait` は CI ワークフローの作成から開始までの時間です。ジョブのランナー待ち時間は計測対象外です。再実行分は省略します。

計測値がある失敗も所要時間の集計に含みます。期間内に有効な計測値がなければ、その系列は出力しません。計測値があり失敗が 0 件のときは失敗件数に 0 を出します。既存のゲート合計からテスト時間を補完することはありません。

[今後の設計と計測方針](../../docs/architecture/control-plane.md)

## 配布とライセンス

React、TanStack Table、Recharts、Radix UI、Lucide をダッシュボード専用にインストールします。ルートの CLI には追加しません。ビルド後は dist の画面を優先します。未ビルド時は依存なしの簡易表示です。外部 CDN は使用しません。配布時には dist/NOTICE.txt を含めてください。ビルド時にバンドル対象のライセンス文を集めます。

進行中の件数は全期間の Vega タスク記録を使います。記録更新が途絶えたタスクも含むため、現在動作中のエージェント数とは異なります。マージ数と所要時間はマージ時刻、レビュー判定は記録時刻で区切ります。グラフの時刻は日本時間です。

[設計判断・試用時の予算案](DECISIONS.ja.md)

一覧下部のリンクボタンは期間、表示対象、検索語、ステージ、判定の条件をコピーします。同じ端末で検索結果を開き直す用途です。直近指定は開いた時点に追従し、日時指定は固定されます。検索語もURLに含まれるので、共有時には内容を確認してください。CSVボタンはフィルターと並べ替えを反映した全ページの結果を保存します。


## 健全性とタスク詳細

[健全性](http://127.0.0.1:4310/#health) では [Google SRE の監視の考え方](https://sre.google/sre-book/monitoring-distributed-systems/) を開発プロセスに応用しています。処理量はマージ数、遅延はタスク作成・PR作成からマージまでの P50 と P95、エラーは main の CI 失敗率です。負荷の目安に現工程が24時間以上の未完了タスクを用います。過去の期間を指定しても未完了と滞留は現在の状況です。[DORA](https://dora.dev/guides/dora-metrics/) の本番デプロイや障害復旧は未計測です。

[エラーバジェット](https://sre.google/workbook/implementing-slos/) は CI 成功率の目標を選ぶと表示します。目標はブラウザー内にリポジトリごとに保存します。選択期間にマージした PR のうち、対応する最新の CI が成功・失敗で確定した件数に許容失敗率を掛け、切り捨ててから失敗件数を引きます。未確定や未取得は成功扱いしません。

[タスク一覧](http://127.0.0.1:4310/#tasks) からタスク名を開くと、作成時刻と PR の作成時刻、作業要件、履歴を確認できます。ヘッダーで日本語と原文を切り替えられます。原文と訳文の両方を検索できます。機械翻訳の識別子やコマンドは原文で確認してください。

macOS 26 以上で Xcode Command Line Tools とシステム設定の「言語と地域」の翻訳言語（英語・日本語）をインストールすると、読み込み時に未訳のタスクをバックグラウンドで翻訳します。結果は次の更新時に反映されます。端末内の翻訳キャッシュは Vega のキャッシュ配下の translations に保存します。VEGA_TRANSLATE=0 で自動翻訳を停止できます。キャッシュにない箇所は原文を表示します。まとめて準備するには `node apps/dashboard/translate.mjs <work.jsonのパス>` を実行します。

テストは `npm test --prefix apps/dashboard`、起動中のビルド済み画面に対する Chrome テストは `npm run test:browser --prefix apps/dashboard` です。

## 開発の推移と表示設定

[ステータス別の推移](http://127.0.0.1:4310/?trend=statuses#overview) はタスクの作成、ステージ履歴、停止とマージの記録から、区間の境界直前に各工程にいたタスク数を復元します。各時点の内訳と合計はグラフにカーソルを合わせると確認できます。凡例の件数は期間の末尾です。マージ済みと停止は初期状態で非表示です。凡例を押すと個別に表示できます。記録に欠落がある場合は復元できる範囲の参考値です。

最近のタスクは 5・10・20・50・100 件から選べます。表示件数、グラフの指標、ヘッダーのテーマ（システム設定・ダーク・ライト）はこのブラウザーに保存します。タスクを開くと、対応する PR のタイトルと本文を GitHub から取得し、翻訳を準備できた時点で反映します。PR 情報は取得後 1 分間再利用します。VEGA_OFFLINE=1 は GitHub の取得だけを止めます。

## AI 設定

ヘッダーの歯車アイコン、⌘,、またはタスク詳細の「AI 設定」から設定の AI 章を開きます。本文の要約と本文の翻訳は別の行で、それぞれオフ・手動・自動と接続先・モデル・推論量を独立して保存します。初期状態は両方オフです。自動の場合は開いたタスクと関連 PR がそれぞれ処理対象です。タスクと PR の両方で要約・翻訳を自動にすると、未処理の詳細 1 件で最大 4 操作です。設定変更時に開いている詳細も対象です。一方の接続先・モデル・推論量を変えると、その行だけの自動実行が手動に戻り、もう一方の自動実行は続きます。以前の共有モデル設定は、移行時に要約と翻訳の両方へ同じ接続先・モデル・推論量として引き継がれます。本文の上限は 16,000 文字です。結果は操作・接続先・モデル・推論量・原文ごとに Vega のリポジトリ別キャッシュ配下の ai に保存します。誤訳・誤要約の可能性があるため判断に迷ったら原文を確認してください。

- 本文の要約と翻訳には Apple Intelligence、Ollama、OpenAI、Claude、Gemini のモデルを個別に選べます。Apple Intelligence の利用には対応する Mac、macOS 26 以上、Swift が必要です。Ollama を使う場合は localhost のポート 11434 にインストール済みのモデルを指定してください。タイトル翻訳では、「タイトル翻訳の対象」で一覧と詳細のどちらを翻訳するかを先に保存し、一覧用と詳細用の接続先は別行で保存します。対象を選ぶと、保存前に保存済みの接続先・モデル・外部送信または端末内処理と適用範囲を表示します。対象がオフの間はタイトルを送信せず、接続先とモデルだけ先に保存できます。
- Ask Vega とタスク詳細の「質問」では、コード、文章作成、Markdown 形式や言語の指定などを自由に入力できます。モデルには、1 件あたり最大 64,000 文字の質問と、最大 160,000 文字の直近のやり取り（最大 256 往復）を渡します。モデル固有の入力上限も適用されます。
- Ask Vega は利用可能なら Apple Intelligence、次に設定済みの Ollama を端末内で使います。どちらも利用できない場合の既定値は「集計のみ」です。「集計のみ」ではモデルを使わず Vega の開発指標に答えます。モデルを使う場合は表示期間または質問で指定した期間の開発データを既定で含めます。
- タスク質問は設定済みの Ollama または利用可能な Apple Intelligence で始められます。開いているタスクの情報と作業履歴を既定で含めます。どちらのチャットでも送信設定で参照データをオフにできます。関連 PR の本文は、タスク質問で明示的にチェックした場合にだけ含めます。
- OpenAI、Claude、Gemini を使うにはモデルと API キーを設定してから、使うチャットのモデル欄で選択します。選択は全体チャットとタスク質問で個別に保存されます。モデルをオフにしても利用可能な Apple Intelligence は使えます。従来の `VEGA_LOCAL_MODEL` は Ask Vega のモデルを設定していない場合の Ollama の初期値です。

| 接続先 | キーを取得するページ | 環境変数 |
|---|---|---|
| OpenAI | [OpenAI API Keys](https://platform.openai.com/api-keys) | OPENAI_API_KEY |
| Claude | [Anthropic Console](https://platform.claude.com/settings/keys) | ANTHROPIC_API_KEY |
| Gemini | [Google AI Studio](https://aistudio.google.com/apikey) | GEMINI_API_KEY または GOOGLE_API_KEY |

外部プロバイダーで詳細を生成すると原文のタイトルと本文が送信されます。タスク質問で外部モデルを使う場合は、質問、直近のやり取り、送信設定で有効なタスク情報・作業履歴・関連 PR の本文が送信されます。API の利用料は接続先の契約に従います。入力したキーはプロセスのメモリにのみ保持し、削除時や再起動時は環境変数から取得します。モデルの設定は Vega のキャッシュに保存します。

### Ask conversation history

The dashboard shares saved conversations between devices connected to the same
server and repository. Ask Vega uses the global scope. Task conversations use
the exact task ID. Existing Ask endpoints continue to generate answers, and a
separate save request records completed turns.

- `GET /api/v2/conversations` lists summaries newest updated first.
- `GET /api/v2/conversations/<id>` returns the summary and turns.
- `POST /api/v2/conversations` saves a completed turn with
  `{id, taskId, version, engine, turn}`. Create with a null ID and version 0.
  Append with the engine and current version from the saved thread.
- `DELETE /api/v2/conversations/<id>?version=<version>` deletes a thread.

On reads and deletes, add the encoded `taskId` query parameter for task history.
On saves, use a null `taskId` for global history. A stale write returns 409 and
an ID absent from the requested scope returns 404. The API uses the dashboard's
origin protections and sends `Cache-Control: no-store`.

The repository cache stores the transcripts in `conversations/threads.json`
with private permissions. Questions and answers retain their original Markdown.
Each saved turn includes source labels and may include the `prUnavailable` and
`truncated` flags. The configured engine identity includes provider, model, and
effort names.
