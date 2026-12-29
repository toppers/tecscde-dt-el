# V0.5.0 Windows 検証

## V0.4.0 の基準

Windows のインストール済み 0.4.0（情報ダイアログ表示は `a0848fa`）を、主 CDL、編集可能な参照 CDL、`-S` 配下の閲覧専用 CDL を含む一時セッションで起動した。

| 確認 | 結果 |
| --- | --- |
| 単一選択・Ctrl+A・Delete | リージョン表示から所属 CDL と編集可否は判別できない。Ctrl+A 後の Delete で編集可能なセルが消え、閲覧専用セルは残った。 |
| 参照 CDL の保存 | 編集した参照 CDL へ書き戻された。閲覧専用 CDL の本文は変化しなかった。 |
| 空の主文書 | 「消去」の後も閲覧専用の参照セルは表示された。 |
| 情報ダイアログ | ビューポート 1264 × 761 px で本文は 1477 px、ダイアログの表示領域は 711 px。「閉じる」は末尾までスクロールすると表示された。 |
| Issue #1 | 現在のズーム操作でステータス表示は 100% から 125% に追従した。旧版の「+」ボタンに代わるスライダーで測定した。 |
| Issue #2 | `File → Exit` の入口は公開版に無かった。 |
| Issue #3 | `BrowserWindow.close()` で保存済みの終了と、未保存時のキャンセル・破棄を確認した。確認ダイアログの応答はテストで差し替えた。 |

## V0.5.0

- `npm run check` でビルド成功、1,387 件成功、5 件スキップ、依存境界違反 0 件。
- `node tests/verification/v040-stage4-diagnostic-source.electron.cjs` で、構文・型診断のソース表示、キャレット、スクロール、欠落ファイル、図の状態維持を確認した。tecsgen の標準出力はフィクスチャを使用した。
- `node tests/verification/v050-electron.cjs` で、実際の Electron を一時プロファイルとテスト専用の CDL で起動した。本文の先頭・中間・末尾で「閉じる」の位置を調べ、1200 × 730 px と 1200 × 340 px のビューポートでマウスとキーボードによる操作を確認した。
- 選択表示、Ctrl+A、削除、Undo/Redo、変更した参照 CDL だけへの書き込み、主ファイルなしのセッション再起動を確認した。
- 書き込み先の参照 CDL を一時的に同名ディレクトリに置き換え、主ファイルだけ書き込めた場合に診断が失敗・成功のパスを表示することを確認した。参照 CDL を元に戻すと、主ファイルを再書き込みせずに参照 CDL の保存を再試行できた。
- `BrowserWindow.close()` と「ファイル → 終了」で、保存済みの終了と未保存時のキャンセル・破棄を確認した。確認ダイアログの応答はテストで差し替えた。

## タグから生成した配布候補

Windows・macOS・Linux の各ジョブがタグ `v0.5.0` のコミット `7c64d77e32e4c07dee068055d0bf26152dde1be2` をチェックアウトし、配布物の作成と下書きリリースへのアップロードに成功した。Windows のクリーンなチェックアウトでの `npm run check` は 1,383 件成功、5 件スキップ、依存境界違反 0 件だった。[Release 実行 49296371988](https://github.com/toppers/tecscde-dt-el/actions/runs/49296371988)

| 配布物 | ダウンロードしたファイルの SHA-256 |
| --- | --- |
| `RELEASES` | `1a341a43a629ce9947f3021ac478ff960ac3d4e67a683a7d785b37ab3ce200e5` |
| `tecscde-dt-el-0.5.0.Setup.exe` | `6ddfaf529dde259c9b17fbc225147a28b182192367ab438188270b9385318769` |
| `tecscde_dt_el-0.5.0-full.nupkg` | `81eebcc571887824c7a5abe36467c34294dc54abd6d931ad7357c0e4b447fbd6` |
| `tecscde-dt-el-0.5.0-arm64.dmg` | `9b6472e46a67e398cb3ad4969851602ac1b76b2da827155335979c60fe798803` |
| `tecscde-dt-el-darwin-arm64-0.5.0.zip` | `ff286dae4dc6b2994828a74b2ac3065223fc45651225e91e4fd59fef90751ec2` |
| `tecscde-dt-el_0.5.0_amd64.deb` | `6f8f1e1292928dcd79046c228acc66f5de10a128a57c5ac7dfb60dfcb552df92` |
| `tecscde-dt-el-0.5.0-1.x86_64.rpm` | `49b88f4f0677ce5714393ab1844f8870110663d7912fbfdeb2be2b72e54e3bc5` |

ダウンロードした7件すべての SHA-256 とサイズが GitHub のアセット情報と一致した。`RELEASES` に記録された SHA-1 とサイズも `.nupkg` と一致した。`Setup.exe` から取り出した `.nupkg` と `RELEASES` の SHA-256 は、個別に配布された同名ファイルとそれぞれ一致した。

Windows パッケージを一時ディレクトリに展開し、情報ダイアログの版 `0.5.0` とビルド `7c64d77`、F1〜F4、セッション復元、保存の部分失敗と再試行、両終了経路、診断ソースの該当行とキャレットを確認した。

## Windows インストール後の検証（2026-12-15）

- SHA-256 を照合した `Setup.exe` を `--silent` で実行し、終了コード 0 を確認した。インストール先 `%LOCALAPPDATA%\tecscde_dt_el\app-0.5.0\tecscde-dt-el.exe` の製品バージョンと、Windows のアンインストール情報はともに `0.5.0` だった。
- インストール先の実行ファイルを対象に、`TECSCDE_V050_TEST_COMMIT=7c64d77` を指定して `tests/verification/v050-electron.cjs` を実行した。一時プロファイルとテスト専用 CDL を使い、上記の確認項目を再検証した。6 件の PASS が出力され、終了コードは 0 だった。
