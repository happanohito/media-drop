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

## サーバーで招待制にする

Cloud DNS でサブドメインをサーバーに向け、既存の Nginx または Caddy で HTTPS を設定します。プロキシがホスト上で動いている場合、転送先は `127.0.0.1:3000` です。プロキシもコンテナで動かしている場合は、プロキシ専用の Docker ネットワークを共有し、コンテナのポート `3000` に転送します。公開ドメインの `Host` ヘッダーを維持してください。Nginx では `proxy_set_header Host $http_host;` を指定します。ファイル変換を使う場合は、プロキシでも最大 512 MB のリクエストを受け付けるようにします。

### 管理者パスワードを登録する

Google Cloud の対象プロジェクトで Secret Manager API を有効にし、空のシークレット（例 `media-drop-admin-verifier`）を作成します。Node.js と gcloud を使える端末で、リポジトリから以下を実行します。入力した16バイト以上のパスワードは表示されず、Secret Manager にはランダムなソルト付きの scrypt 検証値が登録されます。同じ手順で新しいバージョンを登録してパスワードを変更できます。

```bash
export MEDIA_DROP_SECRET_PROJECT=your-google-cloud-project-id
export MEDIA_DROP_ADMIN_SECRET=media-drop-admin-verifier
(
  set +x
  set -o pipefail
  IFS= read -rs -p 'Media Drop 管理者パスワード: ' media_drop_password || exit
  printf '\n'
  printf '%s' "$media_drop_password" |
    node --input-type=module -e 'import { readFileSync } from "node:fs"; import { hashAdminPassword } from "./access.mjs"; process.stdout.write(hashAdminPassword(readFileSync(0, "utf8")));' |
    gcloud secrets versions add "$MEDIA_DROP_ADMIN_SECRET" --project="$MEDIA_DROP_SECRET_PROJECT" --data-file=-
)
```

### サーバーで起動する

サーバー上で gcloud に認証し、デプロイに使う ID に対象シークレットの `roles/secretmanager.secretAccessor` を付与します。デプロイスクリプトは起動時に検証値を取得し、Compose に渡します。取得に失敗すると起動処理は中止されます。コンテナ内の検証値は Docker の管理権限を持つユーザーから参照できます。変換コンテナには Google Cloud の認証情報を渡さないでください。

```sh
export MEDIA_DROP_PUBLIC_ORIGIN=https://media.example.com
export MEDIA_DROP_SECRET_PROJECT=your-google-cloud-project-id
export MEDIA_DROP_ADMIN_SECRET=media-drop-admin-verifier
bash deploy-invite.sh
```

デプロイ時の取得対象は既定で最新バージョンです。固定する場合は `MEDIA_DROP_ADMIN_SECRET_VERSION` にバージョン番号を設定してください。パスワード変更を反映するには、スクリプトを再実行します。

`https://media.example.com/admin` にアクセスして管理者パスワードでログインします。招待リンクを発行して相手に送ります。リンクは一度だけ引き換えられ、利用期限は発行時刻の24時間後です。管理画面で無効化すると、開封済みのブラウザからの以後のアクセスも拒否されます。リンクは発行直後にコピーしてください。招待の状態は Docker ボリュームに保存されます。招待制ではアプリを1コンテナで動かしてください。

招待ユーザーが入力した動画URLはサーバーから取得されます。公開前に、変換コンテナから他サービス・プライベートネットワーク・クラウドのメタデータサービスへの通信を遮断してください。

## VS Code で開発

VS Code に Dev Containers 拡張機能を入れ、このプロジェクトフォルダを開きます。コマンドパレットで **Dev Containers: Reopen in Container** を実行すると、開発用コンテナが起動します。[VS Code の手順](https://code.visualstudio.com/docs/devcontainers/containers/)

開発用コンテナではアプリが自動で起動します。[http://127.0.0.1:3000](http://127.0.0.1:3000) で確認でき、`server.mjs` を保存するとサーバーが自動で再起動します。通常起動をすでに実行している場合は、開き直す前に停止してください。
