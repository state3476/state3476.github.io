# 王国ポータル（3476）

公開URL: https://state3476.github.io/ （組織 `state3476` のリポジトリ `state3476.github.io`）

王国3476の勢力図・イベント日程・王国のルール・ツールをまとめたサイトです。
GitHub Pages で公開し、ランキングは Whiteout Stats API から毎日自動で取得します。サーバーは不要です。

## ページ

| ページ | 中身 | 更新のしかた |
|---|---|---|
| 勢力図 | 王国の概要、各同盟のトップ（箱主の目安）、施設（砦・拠点など）の持ち主、同盟ランキング、次のイベント | 自動（毎日 4:00） |
| ランキング | 地底探検（総合と6エリア）、個人戦力、領主装備、領主宝石、ペット、専門家 | 自動 |
| 同盟の名簿 | 戦力上位の同盟のメンバー一覧（地底探検の順位つき） | 自動 |
| 日程 | イベントの予定 | 管理ページ、または `public/content/events.json` を編集 |
| ルール | NAP・王城の持ち回り・砦の割り振りなど | 管理ページ、または `public/content/rules.json` を編集 |
| ツール | ツールへのリンク | 管理ページ、または `public/content/tools.json` を編集 |

サイト名やリンク（同盟サイト・Discord）は `public/content/site.json` で変えられます。

## 管理ページ

https://state3476.github.io/admin/ で、ルール・日程・ツール・サイト設定をフォームで編集できます。「保存して公開」を押すと、GitHub に直接コミットされ、1〜2分でサイトに反映されます。

- ログインには、GitHub の **Fine-grained token** を使います（mog-alliance で作成。Resource owner を `state3476`、Repository access を `state3476.github.io` だけ、Permissions の Contents を「Read and write」）。
- トークンはそのブラウザの中にだけ保存され、GitHub 以外には送られません。「このブラウザに保存する」を付けなければ、ブラウザを閉じると消えます。
- 管理ページで保存したあとにローカルで作業するときは、先に `git pull --rebase` をしてください。
- 同時に別の場所で同じファイルが更新されていた場合は、上書きせずに止まります（「読み直す」で最新を読み込んでから編集し直す）。

## 構成

- `public/index.html` … サイト本体
- `public/admin/index.html` … 管理ページ
- `public/content/` … 手で編集する内容（日程・ルール・ツール・サイト名）
- `public/data/` … 自動で取得したデータ（リポジトリには入れず、Actions のキャッシュで引き継ぐ）
- `history/snapshots/` … 毎日の記録（1日10〜20KB。前回比の計算に使う。自動でコミットされる）
- `scripts/fetch.mjs` … データ取得
- `scripts/build-history.mjs` … 記録の一覧づくり
- `.github/workflows/update.yml` … 毎日 4:00（日本時間）に取得して公開。内容を編集して push したときは公開だけ行う
- `config.json` … 取得の設定

## config.json

| 項目 | 意味 | 初期値 |
|---|---|---|
| `kid` | 王国の番号 | 3476 |
| `roster_alliances` | 名簿を取る同盟の数（戦力上位から） | 12 |
| `board_limit` | ランキングを何位まで取るか | 100 |
| `daily_safety_margin` | API の1日の回数枠のうち、使わずに残す回数 | 50 |
| `history_days_on_site` | サイトに載せる記録の日数 | 60 |

1回の更新で使う API の回数は「2 + roster_alliances」です（王国・施設・名簿。初期設定で14回）。

## 最初の設定

1. 組織 `state3476` に、Public のリポジトリ `state3476.github.io` としてこの中身を置く（この名前にすると、URLが https://state3476.github.io/ になる。Public なら Actions が無料）。
2. 組織の Settings > Secrets and variables > Actions で、`WOS_API_KEY` に Whiteout Stats API のキーを登録する（同盟サイトと共用できる）。
3. Settings > Pages で、Source を「GitHub Actions」にする。
4. Actions タブで「データ更新とサイト公開」を開き、「Run workflow」で1回実行する。

### API キーについての注意

無料キーの回数枠は1日5,000回です。WoS 王国データ（wos-data）と同じキーを使う場合、wos-data は1回の実行で枠の大半を使う設定（`detail_per_run: 4800`）になっています。このサイトは 4:00、wos-data は 4:30 に動くので、こちらが先に取れますが、wos-data を止めるか `detail_per_run` を減らすと安全です。

## 日程の書き方（events.json）

```json
{ "start": "2026-12-28", "end": "2027-01-03", "kind": "svs", "title": "SvS", "time": "未定", "note": "対戦相手は #0000" }
```

- `start` / `end` は `YYYY-MM-DD`。1日だけのイベントは `end` を省略。
- `kind` は `castle`（王城戦）、`fortress`（砦戦）、`svs`、`foundry`（兵器）、`canyon`（峡谷）、`bear`（熊狩り）、`joe`（クレイジージョイ）、`transfer`（移民）、`other`。
- 終わったイベントは自動で「終わったイベント」にまとめられます。

## ルールの書き方（rules.json）

各項目の `status` を「未定」「検討中」「決定」などにし、`items` に1行ずつ書きます。「決定」は緑で表示されます。

非公式のファンサイトです。Century Games Pte. Ltd. とは関係ありません。
