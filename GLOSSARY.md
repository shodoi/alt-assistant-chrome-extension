# GLOSSARY

## Domain Terms

### Alt Text (代替テキスト)
画像の視覚的コンテンツをテキストで記述したもの。スクリーンリーダーユーザーや画像が読み込まれない状況のために提供される。

### Instruction (指示)
ユーザーが画像に対して与える具体的な要求。例：「簡潔に日本語で説明してください」「詳細な商品説明を書いてください」。

### Regeneration (再生成)
既に生成されたAltテキストに対して、追加の指示や修正を加えて再び生成すること。会話履歴を維持した対話的な改善プロセス。

### Generation Process (生成プロセス)
画像URLを受け取り、ユーザー指示を収集し、Altテキストを生成してUIに反映するまでの一連のフロー。

## Technical Terms

### Dynamic Script Injection (動的スクリプト注入)
ユーザー操作（右クリックやキーボードショートカット）で必要になったタイミングでのみコンテンツスクリプトを注入するパターン。常時注入によるメモリ消費を削減する。

### Shadow DOM
拡張機能のUIスタイルをホストページのCSSから隔離するためのカプセル化技術。

### Gemini Client
Gemini API へのリクエスト構築・タイムアウト・リトライ・応答正規化を担うモジュール。Alt テキスト生成と API キー検証の 2 つの入口を持ち、fetch とリトライユーティリティは呼び出し側から注入される。

### Generation Flow
Generation Process の順序規則（疎通 → Instruction → 生成開始通知 → 生成 → 結果/エラー通知）と、各段階で Content Script へ送るメッセージの形を所有するモジュール。Content Script の疎通・送信・生成・エラー分類はポートとして注入され、chrome API には触れない。

### Message Contract
Service Worker と Content Script がやり取りする action 名の単一定義。`CONTENT_ACTIONS`（Service Worker → Content Script）と `BACKGROUND_ACTIONS`（Content Script → Service Worker）に分かれ、送信側・受信側の両方が同じ定数を参照する。

### Message Router
action → ハンドラの表引きと、「どのアクションが非同期で応答するか」という規約を所有するモジュール。ハンドラは値か Promise を返すだけでよく、`sendResponse` の呼び出しとリスナーの戻り値（true / false）は router が決める。

### Offscreen Canvas
Service Worker環境で利用可能なオフスクリーン描画API。DOM要素なしで画像のリサイズ・圧縮を行う。

### Focus Trap (フォーカストラップ)
キーボードナビゲーションでフォーカスがダイアログ外に漏れないように制御するアクセシビリティパターン。

### Focus Restoration (フォーカス復帰)
ダイアログを閉じた後に、元のフォーカス位置に戻すアクセシビリティ機能。
