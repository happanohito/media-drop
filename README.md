# Media Drop

個別の動画ページのURLや手元の音声・動画ファイルを変換して保存するアプリです。

## 初版の要件

| 項目 | 仕様 |
| --- | --- |
| 入力 | yt-dlp が取得できる個別動画の HTTP・HTTPS URL、または512 MB以下の音声・動画ファイル |
| 出力 | 音声は MP3・M4A・WAV、動画は MP4・WebM |
| 操作 | URL入力、形式選択、変換、ブラウザで保存 |
| 状態表示 | 動画取得の進捗、変換中、保存可能、エラーを日本語で表示 |
| 実行環境 | Docker Compose で動作し、アクセス先は起動した端末の `127.0.0.1:3000` |
| 作業ファイル | 変換は1件ずつ。完了したファイルは30分間、コンテナ内に保持 |

## 起動

Docker と Docker Compose を使える環境で、プロジェクトフォルダから実行します。Node.js、yt-dlp、FFmpeg はイメージのビルド時に導入されます。

```sh
docker compose up --build
```

ブラウザで [http://127.0.0.1:3000](http://127.0.0.1:3000) を開きます。動画のURLを貼り付け、形式を選んで **変換する** を押します。完了後に **ファイルを保存** を押してください。

手元のファイルをエンコードするには **ローカルファイル** を選びます。MP4、MOV、WebM、MKV、AVI、MP3、M4A、WAV、FLAC、Ogg などを読み込めます。出力用の音声形式には音声トラック、動画形式には映像トラックが必要です。

停止するには Ctrl+C を押します。コンテナを片付ける場合は `docker compose down` を実行します。

保存する権利があるコンテンツにご利用ください。取得できる動画は配信サイトの状態や yt-dlp のバージョンによって変わります。[yt-dlp の対応サイト一覧](https://github.com/yt-dlp/yt-dlp/blob/master/supportedsites.md)

## VS Code で開発

VS Code に Dev Containers 拡張機能を入れ、このプロジェクトフォルダを開きます。コマンドパレットで **Dev Containers: Reopen in Container** を実行すると、開発用コンテナが起動します。[VS Code の手順](https://code.visualstudio.com/docs/devcontainers/containers/)

開発用コンテナではアプリが自動で起動します。[http://127.0.0.1:3000](http://127.0.0.1:3000) で確認でき、`server.mjs` を保存するとサーバーが自動で再起動します。通常起動をすでに実行している場合は、開き直す前に停止してください。
