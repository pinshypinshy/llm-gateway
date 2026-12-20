# クライアントの Claude Code をつなぐ

クライアントの Claude Code を、llm-gateway を経由させたり、直接の接続に戻したりする手順。設計の理由は `docs/design.md` の10章「クライアントの Claude Code の設定」「クライアントのセットアップ」にある。

以下の `https://llm.example.com` は例。実際のサーバーの URL に置き換える。

## 1. サーバーでキーを発行する

管理画面（server-console）の LLM の画面か、サーバーのコマンド（`node src/cli.ts keys add <名前>`）で、そのマシン用のキーを発行する。動いているサーバーは、起動し直さずに新しいキーを使えるようになる。

## 2. クライアントで1行を実行する

コマンドに慣れていない人向けの案内のページを、サーバーが `https://llm.example.com/` で出している。以下はその要約。

Mac（ターミナル）：

```
curl -fsSL https://llm.example.com/install | sh
```

Windows（PowerShell）：

```
irm https://llm.example.com/install.ps1 | iex
```

キーを聞かれたら、発行したキーを貼り付ける（画面には出ない）。終わったら、新しいターミナルを開いて `claude` を起動する。

スクリプトがすること：

1. Claude Code が入っていなければ入れ、`~/.local/bin` を PATH に足す。手順は公式のインストーラと同じで、ダウンロードの進み具合を表示し、IPv4 と IPv6 のうち速い方を使う
2. キーをサーバーで確かめ、`~/.config/llm-gateway/gateway.key` に保存する。前のキーのファイルは `.key.bak-<日時>` に名前を変えて残す
3. 切り替えのコマンド `llm-gateway` を置き、今つなぐかを聞く（`y` で経由する設定にし、`n` なら切り替えない。あとから `llm-gateway on` でつなげる）

キーを入れ替えるときや、切り替えのコマンドを新しくするときも、同じ1行を実行する。

## 3. 切り替える

```
llm-gateway off      # 直接の接続に戻す
llm-gateway on       # 経由にする
llm-gateway status   # 今どちらかを表示する
llm-gateway doctor   # うまくいかないとき：つながるまでの各段階を確かめる（キーは表示しない）
llm-gateway update   # このコマンド自身を最新版にする（キーと設定には触れない）
```

- 切り替えたら、Claude Code を起動し直す（動いているセッションには効かない）
- 書き換えるのは `~/.claude/settings.json`（Windows は `%USERPROFILE%\.claude\settings.json`）のうち、llm-gateway のための項目だけ。`off` で、最初に `on` した前の状態に戻る
- 手元のファイルを書き換えるだけなので、サーバーが止まっていても `off` で戻せる

## 4. 経由している間の注意

- Claude Code の Remote Control は使えない
- Claude Code の Web 検索（WebSearch）は使えない（禁止の設定を入れる）
- デスクトップアプリには効かない。ターミナルの `claude` で使う
- claude.ai のアカウントに登録したスキルと、claude.ai のコネクタ（Notion など）は読み込まれない。手元のファイルにある `CLAUDE.md` やスキル、手元に登録した MCP のサーバー（`claude mcp add`）は使える
- 利用量は、サーバーのログインの枠から使われる。クライアントにログインがあれば、`off` にすればそのまま使える
- Windows で Git for Windows が入っていなければ、Claude Code はコマンドを Bash ではなく PowerShell で動かす（公式の文書による）
