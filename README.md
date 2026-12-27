# llm-gateway

Anthropic Messages API の形式でリクエストを受け付け、裏側の `claude` CLI に処理させて返す中継サーバー。クライアントの Claude Code や自作のアプリから、サーバーにログインした Claude のプランを使えるようにする。

- `POST /v1/messages`（ストリームとストリームなしの両方）、`GET /v1/models`、`GET /healthz`
- ツールはクライアント側で実行する。モデルがツールを呼ぶと、その呼び出しをクライアントに返し、結果を受け取ってから続ける。サーバー側では、ファイルの操作もコマンドの実行もしない
- キーはこのサーバーが発行し、ハッシュだけを保存する
- キーごとに使用量を数え、5時間と1週間の枠に上限を設けられる
- 管理の窓口（Unix ドメインソケット）から、管理画面がキーと使用量を扱える

設計の判断は [docs/design.md](docs/design.md) にある。

## 仕組み

```
クライアント                     サーバー                              モデル提供元
Claude Code ──/v1/messages──→ llm-gateway ──→ claude（CLI）──→ Anthropic
自作アプリ  ←──SSE──────────  （127.0.0.1）  └─ 窓口ツール
                                                 （実行せず、結果を待つ）
```

- CLI は Agent SDK（`@anthropic-ai/claude-agent-sdk`）を通して動かす。SDK のバージョンは固定している。会話の作り直しが、公開された仕様ではない記録の形式に頼っているため（設計書2章・13章）
- 会話の履歴は、毎回クライアントが全件送る。サーバーは会話を持たず、リクエストのたびに、届いた履歴から CLI の会話を作り直す（設計書6章）
- CLI にはサーバーの環境変数を引き継がせず、許可したものだけを渡す。`ANTHROPIC_API_KEY`、`ANTHROPIC_AUTH_TOKEN`、`ANTHROPIC_BASE_URL` は渡さないので、CLI は必ずログインしたプランを使う（設計書5章）
- `127.0.0.1` だけで、2つのポートで待ち受ける。直接つなぐ用と、Cloudflare Tunnel の転送先の2つ（設計書9章「公開」）

| 役割 | 使っているもの |
| --- | --- |
| 言語・実行環境 | TypeScript、Node.js v26（`.ts` をそのまま動かす） |
| CLI の起動 | @anthropic-ai/claude-agent-sdk（0.3.337 に固定） |
| 窓口ツール | @modelcontextprotocol/sdk |
| 設定とキーのファイル | smol-toml |
| 検証 | zod |
| テスト | node:test と、台本どおりに返す模擬の Messages API（`test/mock-anthropic/`） |

## 必要なもの

- macOS か Linux（常駐の手順は macOS の LaunchAgent のもの）
- Node.js v26 以上
- サーバーで `claude` にログインしたプラン。CLI は SDK に入っているものを使うので、別に入れる必要はない

## 準備

```sh
npm ci
npm run typecheck
```

設定を `~/.config/llm-gateway/config.toml` に置く（例は [config.example.toml](config.example.toml)）。

| 項目 | 中身 |
| --- | --- |
| `[listen]` | 直接つなぐ用のポート（`direct_port`）と、Tunnel の転送先のポート（`tunnel_port`） |
| `[limits]` | 省略可。同時に動かすターンの数、本文の大きさ、ツールの結果を待つ時間 |
| `[auth]` | 省略可。認証の失敗の回数と、数える時間 |
| `[claude_cli]` | CLI の作業フォルダ（サーバー専用の空フォルダ） |
| `[usage]` | 1週間の枠が戻る曜日と時刻（`weekly_reset`）、その時差（`utc_offset`）、使用量の帳簿の場所（`file`、省略可） |
| `[admin]` | 省略可。管理の窓口のソケットの場所（`socket`） |
| `[client]` | 省略可。クライアントのセットアップ用スクリプトに埋め込む公開の URL（`public_url`、`https://<ホスト>`）。省略すると配らない |
| `[[models]]` | クライアントに見せるモデル名（`id`）、裏側（`backend`）、裏側での実際のモデル名（`model`）、料金表（`price`。入力が長い呼び出しの料金があるモデルは `long_context` も） |

- 料金表は、使用量を API の料金に換算するのに使う。値は Anthropic の料金のページに合わせる。省略できない
- 設定を変えたら、サーバーを起動し直す

## キー

```sh
node src/cli.ts keys add <名前> [--web-search]     # 発行。キーは一度だけ標準出力に出る
node src/cli.ts keys list                          # 一覧（ハッシュは出さない）
node src/cli.ts keys revoke <名前>                 # 失効
node src/cli.ts keys set-limit <名前> --five-hour-usd <金額|none> --weekly-usd <金額|none>
                                                   # 上限を変える。none で上限なし
node src/cli.ts keys set-capture <名前> <on|off>   # 要求と応答を中身ごと残すか（画像を含む）。
                                                   # ~/.local/state/llm-gateway/capture/<名前>/ に書く。画像は別のファイルにも書き出す。消すのは手で
```

- キーのファイルは `~/.config/llm-gateway/keys.toml`。保存するのは、名前、ハッシュ、作った日時、Web 検索を許すか、上限だけ
- 動いているサーバーは、次のリクエストでキーのファイルを読み直す。発行・失効・上限の変更に、起動し直しは要らない
- 名前は英小文字・数字・ハイフンの32文字まで（記録に残すため）
- `--web-search` を付けたキーからの、ツールのないリクエストでだけ、Web 検索を使える
- `--json` を付けると、結果を1つの JSON で出す（形は設計書9章「管理画面からの操作」）

## 使用量と上限

```sh
node src/cli.ts usage      # キーごとの、5時間の枠と1週間の枠の使用量
```

- 使った量は、トークンの種類（入力、キャッシュへの書き込み、キャッシュからの読み込み、出力）ごとの料金で、USD に換算して数える。定額プランの利用枠の計算式は公開されていないので、この金額は目安
- 5時間の枠は、キーごとに、最初のリクエストで始まり、5時間後に戻る。1週間の枠は、設定した曜日・時刻で戻る
- 上限に達したキーには、作業の途中の続きも含めて 429 と戻る時刻を返す
- 帳簿は `~/.local/state/llm-gateway/usage.json`。書くのはサーバーだけで、会話の中身は書かない

## 管理の窓口

サーバーは、`~/.local/state/llm-gateway/admin.sock` で管理の窓口を開く。ソケットの上で HTTP を話し、キーの一覧・発行・失効・上限の変更と、使用量の確認ができる。管理画面（server-console）はここに問い合わせる。

- TCP のポートではないので、Tunnel からは届かない。ソケットは本人だけが読み書きできる権限にする
- 応答の形は `--json` と同じ（設計書9章「管理画面からの操作」）

```sh
curl --unix-socket ~/.local/state/llm-gateway/admin.sock http://admin/usage
```

## 常に動かす（LaunchAgent）

[deploy/launchagent.example.plist](deploy/launchagent.example.plist) のラベル・パス・ユーザー名を書き換えて、`~/Library/LaunchAgents/` に置く。

```sh
mkdir -p ~/Library/Logs/llm-gateway
launchctl bootstrap gui/$(id -u) ~/Library/LaunchAgents/<ラベル>.plist
launchctl kickstart -k gui/$(id -u)/<ラベル>     # 起動し直す（コードや設定を変えたとき）
```

- launchd は利用者のシェルの設定を読まないので、plist には node のフルパスと、`PATH`・`HOME` を書く
- LaunchDaemon にはしない。CLI のログイン情報は利用者のキーチェーンにあると考えられ、ログインしていない状態では読めないおそれがあるため
- ログは `~/Library/Logs/llm-gateway/server.log`。1行に1つの JSON で、日時、キーの名前、モデル、所要時間、トークン数、結果を書く。会話の中身とキーは書かない

## 外に公開する

- ポートは開けず、Cloudflare Tunnel を通す。`cloudflared` の転送先は、Tunnel の転送先のポート（`tunnel_port`）にする
- 認証の失敗の回数は接続元ごとに数える。キーを送ってこない要求は数えない（Claude Code はキーなしで `/api/hello` を呼ぶ）。Tunnel の転送先のポートでだけ、`CF-Connecting-IP` を接続元として信用する

## クライアントの Claude Code をつなぐ

クライアントで1行を実行し、キーを貼り付けて、今つなぐか（y/n）に答えれば終わる（Claude Code が入っていなければ、それも入れる）。設定の `[client]` に `public_url` を書いたときだけ、サーバーがスクリプトを配る。

```sh
curl -fsSL https://llm.example.com/install | sh       # Mac
irm https://llm.example.com/install.ps1 | iex         # Windows（PowerShell）
```

そのあとは `llm-gateway off` で直接の接続に戻し、`llm-gateway on` で経由に戻す。うまくいかないときは `llm-gateway doctor` で、つながるまでの各段階を確かめられる。切り替えのコマンドを新しくするときは `llm-gateway update`。サーバーの `/` で、コマンドに慣れていない人向けの案内のページを出す。詳しくは [docs/client-setup.md](docs/client-setup.md)。

## 開発

```sh
npm test            # テスト（模擬の API を使い、モデルの利用枠を使わない）
npm run typecheck   # 型の検査（フォルダごとの参照の向きも検査する）
node src/main.ts    # LaunchAgent を使わずに動かす
```

| フォルダ | 中身 |
| --- | --- |
| `src/core/` | リクエスト・ターン・裏側の型と、ツールの結果を待つターンの管理。`http/` と `backends/` を参照しない |
| `src/http/` | 窓口、認証、SSE、エラーの変換、記録 |
| `src/auth/` | キーの発行・確認と、本人であることを表す型（`Owner`） |
| `src/backends/claude-cli/` | CLI の起動設定、窓口ツール、会話の記録の組み立て |
| `src/usage/` | 使用量の換算、枠、帳簿 |
| `src/admin/` | 管理の窓口と、キー・使用量の JSON の形 |
| `client/` | クライアントのセットアップ用スクリプトと切り替えのコマンド（Mac 用と Windows 用） |
| `test/mock-anthropic/` | 台本どおりに返す、模擬の Messages API |
| `spike/stage0/` | 段階0の検証スクリプト（本番のコードではない） |

- 本物のモデルを呼ぶ実行は、利用枠を使う。自動テストは模擬の API だけを使う
- SDK を更新するのは、模擬の API を使うテスト（設計書11章）が通ったときだけ
