# discord-presence

Claude Code の対話セッションを、Discord の Rich Presence として自分のプロフィールに出す Claude Code の mod です。

![Discord のプロフィールに出た表示の例](assets/img/example.png)

## 必要なもの

- function hooks の mod を読み込める Claude Code
- `python3`
- Discord のデスクトップアプリ
- macOS もしくはLinux (Windows非対応)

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
| 画像 | Claude Monet の絵9枚から、セッションごとにランダムに選んだ1枚（ホバーで作品名と年） |

- モデル名は ID を短くして出します（`claude-opus-5-5` は Opus 5.5、`claude-haiku-4-5-20251001` は Haiku 4.5）。`claude-` を含まない ID（Bedrock の ARN など）は「Claude」とだけ出します。プロフィールは他人から見えるので、アカウント ID などを出さないためです。
- token の合計は、input・output・cache 読み出し・cache 書き込みの4種を、subagent と compaction の分も含めて足したものです。
- 送るのはこの表の中身と、画像の URL だけです。パス、repo 名、プロンプトの文面は送りません。

## 仕組み

- mod が5秒ごとに表示の中身を見て、変わっていればプラグインのデータフォルダの `presence-<session id>.json` に書きます。
- mod がセッションごとに起動する `helper/discord-presence.py` が、Discord の IPC ソケットに繋いだまま、データフォルダの `presence-*.json` のうち、helper が動いているセッションのファイルで最後に書かれたものを読み、`SET_ACTIVITY` で送ります。Discord の制限に合わせ、送るのは15秒に1回までです。Discord を再起動すれば自分で繋ぎ直します。
- 対話セッションを複数開いているときは、最後に動いたセッションを出します。「動いた」とは、状態・token・context の表示が変わった事です。長いツールの実行中など、考え中のまま表示が何も変わらないセッションは動いていない扱いになり、あとから表示が変わった別のセッションのほうが出ます。表示中のセッションを閉じるとそのファイルが消え、残りのうち最後に動いたセッションの表示に替わります。
- Discord に繋ぐのは、データフォルダの `presence.lock` に `flock` の排他ロックを取った helper 1つだけです。その helper のセッションを閉じると、待っていた helper のどれかがロックを取って繋ぎ直します。
- helper は動いている間、自分のセッションのファイルに `flock` の共有ロックを掛けておきます。プロセスを kill されたときなど、後始末をせずに終わったセッションのファイルは残りますが、誰もロックを掛けていないので表示しません。
- `claude -p` の実行では何もしません。対話セッションの表示を奪わないためです。

## 通知

次のときは Claude Code に toast を出します。

- Discord が見つからない（起動すれば自動で繋がります）
- Discord が Application ID を拒否した
- helper が自分で終了した
- 表示の中身をファイルに書けなかった

## 制限

- token の合計は `/cost` より少なめに出ます。advisor、Web ツール、auto mode の classifier、他の mod のモデル呼び出しは数えていません。
- 画像は GitHub 上のこの repo の `assets/monet/` から Discord が取りに行きます。

## 開発

```
claude plugin test .
cd helper && python3 -m unittest test_discord_presence.py
```

## 画像について

Anthropic のロゴは、商標ガイドラインで事前の許可が要るとされているので使っていません。代わりに、(ネタとして) Claude Monet の絵を使っています。セッションを起動するたびに次の9枚から1枚を選び、そのセッションの間は変えません。ただし、設定を変えたときや更新を取り込んだときなど、プラグインが読み込み直されると選び直します。

どれも [WikiArt](https://www.wikiart.org/) の作品ページでパブリックドメインと表示され、パブリックドメインの作品の画像は複製・配布・表示を無制限に許すと書かれています。題名と年は作品ページの表記のままです。どれも正方形に切り抜き、1024×1024 に縮小しました。

| 作品 | 年 | ファイル（`assets/monet/`） |
|---|---|---|
| [The Japanese Bridge (The Bridge in Monet's Garden)](https://www.wikiart.org/en/claude-monet/the-japanese-bridge-the-bridge-in-monet-s-garden-1896) | 1895 - 1896 | `the-japanese-bridge-the-bridge-in-monet-s-garden-1896.jpg` |
| [The Japanese Bridge (The Water-Lily Pond)](https://www.wikiart.org/en/claude-monet/the-japanese-bridge-the-water-lily-pond-1899) | 1897 - 1899 | `the-japanese-bridge-the-water-lily-pond-1899.jpg` |
| [Water Lilies](https://www.wikiart.org/en/claude-monet/water-lilies-4) | 1904 | `water-lilies-4.jpg` |
| [Water Lilies](https://www.wikiart.org/en/claude-monet/water-lilies-7) | 1904 | `water-lilies-7.jpg` |
| [Water Lilies](https://www.wikiart.org/en/claude-monet/water-lilies-6) | 1904 | `water-lilies-6.jpg` |
| [Impression, sunrise](https://www.wikiart.org/en/claude-monet/impression-sunrise) | 1872 | `impression-sunrise.jpg` |
| [The Road to the Farm of Saint-Simeon in Winter](https://www.wikiart.org/en/claude-monet/the-road-to-the-farm-of-saint-simeon-in-winter) | 1867 | `the-road-to-the-farm-of-saint-simeon-in-winter.jpg` |
| [Portrait of Jean Monet Wearing a Hat with a Pompom](https://www.wikiart.org/en/claude-monet/portrait-of-jean-monet-wearing-a-hat-with-a-pompom) | 1869 | `portrait-of-jean-monet-wearing-a-hat-with-a-pompom.jpg` |
| [The Promenade, Woman with a Parasol](https://www.wikiart.org/en/claude-monet/the-promenade-woman-with-a-parasol) | 1875 | `the-promenade-woman-with-a-parasol.jpg` |

## License

コードは MIT です。`assets/monet/` の画像はパブリックドメインの絵画で、MIT の対象ではありません。
