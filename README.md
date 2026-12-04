# discord-presence

Claude Code の対話セッションを、Discord の Rich Presence として自分のプロフィールに出す Claude Code の mod です。

```
Claude Code
Opus 5.5 · 考え中
12.3M tokens · ctx 42%
01:23:45 経過
```

## 必要なもの

- function hooks の mod を読み込める Claude Code
- `python3`（標準ライブラリだけを使うので、追加の install は要りません）
- Discord のデスクトップアプリ（macOS か Linux。Windows には対応していません）

## インストール

Claude Code のプロンプトで:

```
/plugin install discord-presence --marketplace koh11235813/claude-discord-mod
```

`y` でマーケットプレイスを追加し、scope を選びます。

シェルからなら:

```
claude plugin install discord-presence --marketplace koh11235813/claude-discord-mod
```

デスクトップアプリでは、プロンプト欄の横の + から Plugins を開き、Add marketplace に `koh11235813/claude-discord-mod` を入れてから Add plugin を選びます。

## 設定

1. [Discord Developer Portal](https://discord.com/developers/applications) で New Application を作ります。アプリの名前が「〜をプレイ中」の部分に出るので、「Claude Code」などにします。
2. General Information の Application ID をコピーします。
3. Claude Code で `/config` を開き、discord-presence の「Discord Application ID」に貼ります。
4. 表示が始まらなければ Claude Code を再起動します。

## 出すもの

| 位置 | 中身 |
|---|---|
| 1行目 | モデル名と、セッションの状態（考え中・入力待ち・待機中） |
| 2行目 | 起動してからの token の合計と、context window の使用率 |
| 経過時間 | Claude Code を起動してからの時間 |

- モデル名は ID を短くして出します（`claude-opus-5-5` は Opus 5.5、`claude-haiku-4-5-20251001` は Haiku 4.5）。`claude-` を含まない ID（Bedrock の ARN など）は「Claude」とだけ出します。プロフィールは他人から見えるので、アカウント ID などを出さないためです。
- token の合計は、input・output・cache 読み出し・cache 書き込みの4種を、subagent と compaction の分も含めて足したものです。
- 送るのはこの表の中身だけです。パス、repo 名、プロンプトの文面は送りません。

## 仕組み

- mod が5秒ごとに表示の中身を見て、変わっていればプラグインのデータフォルダの `presence-<session id>.json` に書きます。
- mod がセッションごとに起動する `helper/discord-presence.py` が、Discord の IPC ソケットに繋いだままそのファイルを読み、`SET_ACTIVITY` で送ります。Discord の制限に合わせ、送るのは15秒に1回までです。Discord を再起動すれば自分で繋ぎ直します。
- 対話セッションを複数開いているときは、先に起動したセッションの helper だけが `flock` でロックを持って表示します。そのセッションを閉じると、待っていた次のセッションの表示に替わります。
- `claude -p` の実行では何もしません。対話セッションの表示を奪わないためです。

## 通知

次のときは Claude Code に toast を出します。

- Discord が見つからない（起動すれば自動で繋がります）
- Discord が Application ID を拒否した
- helper が自分で終了した
- 表示の中身をファイルに書けなかった

## 制限

- token の合計は `/cost` より少なめに出ます。advisor、Web ツール、auto mode の classifier、他の mod のモデル呼び出しは数えていません。
- 画像は出しません。表示には画像の指定（`assets`）を含めていません。

## 開発

```
claude plugin test .
cd helper && python3 -m unittest test_discord_presence.py
```

## License

MIT
