# VTR-PON2 2.6.9　Mac版への引き継ぎ

2026年12月16日　対象は Apple シリコン搭載 Mac（arm64）。

Windows 版の更新時点では、[公式ページ](https://pondashi.com/vtrpon/) の Mac 版は 2.6.8 のまま。Mac 版の 2.6.9 は実機ビルド、動作確認、DMG の公開が残っている。Windows の検証結果だけで Mac 版を公開済みにしない。

## 変更点

| 対象 | 内容 |
| --- | --- |
| 両 OS | [v2.6.9](https://github.com/pondashicom/vtrpon/tree/v2.6.9) を使用する。Electron は 43.8.1 を維持。ビルド用の tar、cross-spawn、minimatch、glob、semver と、glob を利用する @electron/asar を更新した。 |
| Windows のみ | 2.6.8 で欠けていた winax 3.6.9 を同梱し、ビルド前後に COM 呼び出しを検査する。PPTX 変換の失敗時には理由を表示する。 |
| Mac | PPTX 変換は引き続き非対応。winax は任意依存のままにする。Mac では Windows 用の検査をスキップする。 |

Windows 版 2.6.8 で報告された OFF AIR と ON AIR の切り替え時の音声の乱れは、今回の修正範囲に含めていない。

## ソースとビルド

Apple シリコン上のターミナルで、arm64 版の Node.js 22.12 以降の 22 系、npm、Git LFS、Xcode Command Line Tools を使用する。以下は新しい作業ディレクトリを作る手順。各コマンドが成功してから次へ進む。

```sh
git clone --branch v2.6.9 https://github.com/pondashicom/vtrpon.git vtrpon-mac-2.6.9
cd vtrpon-mac-2.6.9
git lfs pull
git lfs fsck
git rev-parse HEAD
git rev-list -n 1 v2.6.9
git status --short
node -p "process.platform + '-' + process.arch + ' ' + process.version"
```

2 つのコミット ID が一致し、作業ツリーがクリーンで、実行環境が `darwin-arm64` であることを確認する。Windows の node_modules や生成物はコピーしない。

```sh
npm ci
npm audit
npm test
npm run verify:playlist-rendering
npm run verify:release-source
npm run dist:mac-arm64
shasum -a 256 dist/*.dmg
```

- Windows 専用の winax テスト 2 件は Mac ではスキップされる。
- 配布ビルドは公開タグ、作業ツリー、同梱バイナリを照合する。FFmpeg は 6.0、FFprobe は 4.4 系を想定している。
- 同梱検査の成功はログの `VTRPON2_BEFORE_PACK_BINARY_GATE_PASS` と `VTRPON2_AFTER_PACK_BINARY_GATE_PASS` で確認する。
- タグの内容に修正が必要になった場合は、新しい版でビルドする。Windows 版が参照する公開タグは移動しない。

## DMG の実機確認

1. 作成した DMG を開く。
2. アプリを検証用の場所にコピーする。
3. アプリの署名状態を確認する。
4. 配布時と同じ条件で起動できるか確認する。
5. アプリのバージョン表示が 2.6.9 であることを確認する。
6. 既存のプレイリストのコピーを開く。
7. 動画を再生する。
8. 外部ディスプレイの全画面出力を確認する。
9. 音声出力を確認する。
10. 静止画から動画への変換を確認する。
11. カメラ入力を確認する。
12. アプリの `Contents/Resources/SOURCE.txt` が v2.6.9 を指すことを確認する。

## 公開担当者へ渡す情報

コミット ID、Mac の機種と OS、Node.js の版、テスト結果、署名・公証の確認結果、実機での未確認項目、DMG のファイル名・バイト数・SHA-256 を記録する。

1. 検証した DMG を既存の Mac 配布先に新しい名前で配置する。予定 URL は `https://pondashi.com/vtrpon/download/mac/VTR-PON2-2.6.9-arm64.dmg`。
2. 公開 URL から DMG を取得する。
3. SHA-256 を手元の DMG と照合する。
4. 公開中のページと照合した上で、`readme/index.html` の Mac 用リンクをページ上部とインストール手順の 2 か所で更新する。
5. Mac 版の公開日と共通のライブラリ更新を履歴に追記する。
6. ソースコードへの案内に Mac 版も明記する。
7. 公開後に Windows と Mac の両方のリンクを確認する。

既存の 2.6.8 DMG と Windows 版の ZIP は上書きしない。Windows 固有の PPTX 修正は Mac 版の機能変更に含めない。
