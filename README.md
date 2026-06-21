# Pyodide Anywhere

指定したワークフォルダ内だけを読み書きできる、Tauri + Pyodide製のローカルNotebook環境です。Python、Jupyter、Node.jsを利用者の実行環境に要求しません。

## 目的

- PythonはWebView内のPyodide Workerで実行
- 起動時に指定したフォルダ以下だけを読み書き
- `.ipynb`形式の読み書き
- pure Python wheelおよびPyodide対応wheelを`micropip`で追加
- パッケージ取得中以外は外部ネットワークを遮断
- ダウンロード済みパッケージをアプリキャッシュに保存
- セル実行ごとにPyodide側の変更をワークフォルダへ書き戻し

Tauriのfilesystem/shellプラグインは有効化していません。フロントエンドから利用できるファイル操作は、Rust側でワークフォルダ境界を検証する専用コマンドだけです。絶対パス、`..`、シンボリックリンクは拒否します。

## 開発

必要なもの:

- Node.js（ビルド時のみ）
- Rust
- Tauri 2のOS依存パッケージ

```bash
npm install
npm run tauri dev -- .
```

別フォルダを開く場合:

```bash
npm run tauri dev -- /path/to/workspace
```

## 配布ビルド

```bash
npm run tauri build
```

生成された実行ファイル名は`pya`です。PATHへ追加すると、次のように起動できます。

```bash
pya .
pya /path/to/workspace
```

配布後の利用者にはNode.js、Rust、Pythonは不要です。Pyodideのコアランタイムはアプリへ同梱されます。追加パッケージは初回インストール時にPyPIまたはPyodide CDNから取得され、その後アプリキャッシュから再利用されます。

## パッケージ

画面右上へrequirements形式のパッケージ名を入力します。

```text
numpy
pandas==2.3.0
plotly
```

インストール成功時、指定内容は以下へ保存されます。

```text
.pya/requirements.txt
```

次回起動時に同じ環境を再構築します。通常のCPython向けC/Rust拡張wheelは利用できません。pure Python wheel、またはPyodide/Emscripten対応wheelが必要です。

## ネットワーク制御

WebViewのCSPは外部接続、外部画像、iframe、フォーム送信を禁止しています。外部リソース取得はRust側の許可制ダウンローダーだけが担当し、接続先を以下に限定します。

- `pypi.org`
- `files.pythonhosted.org`
- `cdn.jsdelivr.net`

パッケージ準備中だけネットワークフラグを有効にし、完了後は無効に戻します。キャッシュ済みリソースはネットワーク無効時にも利用できます。

## 現在の制約

Pyodideのファイル操作は同期APIですが、Tauri IPCは非同期です。このため現在はワークフォルダをPyodideの`/workspace`へメモリミラーしています。

- ミラー全体: 最大256 MiB
- 1ファイル: 最大128 MiB
- `.git`、`node_modules`、`target`ディレクトリは対象外
- 起動後に外部プログラムが変更したファイルは「Reload workspace」で再読込
- シンボリックリンクは安全上読み込み対象外
- 真のOSスレッド、multiprocessing、socketなど、WebAssemblyで利用できない機能は使用不可

大容量データを扱う場合は、将来的にSharedArrayBufferを利用した同期IPCファイルシステム、またはデータをチャンク単位で読み込む専用APIが必要です。

