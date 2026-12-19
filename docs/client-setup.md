# クライアントの Claude Code をつなぐ

クライアントの Mac の Claude Code を、llm-gateway を経由させたり、直接の接続に戻したりする手順。設計の理由は `docs/design.md` の10章「クライアントの Claude Code の設定」にある。

以下の `https://llm.example.com` は例。実際のサーバーの URL に置き換える。

## 1. 準備（最初の1回だけ）

1. サーバーでキーを発行する（`node src/cli.ts keys add <名前>`）。動いているサーバーは、起動し直さずに新しいキーを使えるようになる。キーのファイルを、クライアントの `~/.config/llm-gateway/` に置く。置くキーのファイルは1つだけにする
   ```
   mkdir -p ~/.config/llm-gateway
   chmod 600 ~/.config/llm-gateway/<名前>.key
   ```
2. このリポジトリの `client/llm-gateway` を、クライアントの PATH の通ったフォルダ（例：`~/.local/bin`）にコピーし、実行できるようにする
   ```
   chmod +x ~/.local/bin/llm-gateway
   ```

## 2. 切り替える

```
llm-gateway on https://llm.example.com   # 経由にする（URL は初回だけ。2回目からは llm-gateway on）
llm-gateway off                          # 直接の接続に戻す
llm-gateway status                       # 今どちらかを表示する
```

- 切り替えたら、Claude Code を起動し直す（動いているセッションには効かない）
- 書き換えるのは `~/.claude/settings.json` のうち、llm-gateway のための項目だけ。`off` で、`on` の前の状態に戻る
- 手元のファイルを書き換えるだけなので、サーバーが止まっていても `off` で戻せる

## 3. 経由している間の注意

- Claude Code の Remote Control は使えない
- Claude Code の Web 検索（WebSearch）は使えない（禁止の設定を入れる）
- デスクトップアプリには効かない。ターミナルの `claude` で使う
- claude.ai のアカウントに登録したスキルと、claude.ai のコネクタ（Notion など）は読み込まれない。手元のファイルにある `CLAUDE.md` やスキル、手元に登録した MCP のサーバー（`claude mcp add`）は使える
- 利用量は、サーバーのログインの枠から使われる。クライアントのログインは、`off` にすればそのまま使える
