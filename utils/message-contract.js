// utils/message-contract.js

/**
 * @fileoverview 拡張機能内部メッセージの契約
 *
 * Service Worker と Content Script がやり取りする action 名の単一定義。
 * 送信側・受信側の両方がこの定数を参照することで、文字列のタイポが
 * 実行時の「静かに何も起きない」に化けるのを防ぐ。
 *
 * 値は従来の文字列のまま維持する（wire 上の挙動は変えない）。
 */

(function initMessageContract(globalScope) {
    'use strict';

    /** Service Worker → Content Script のアクション */
    const CONTENT_ACTIONS = Object.freeze({
        /** 疎通確認（ハンドシェイク） */
        PING: 'ping',
        /** キーボードショートカットからの画像要素検出要請 */
        DETECT_FOCUSED_IMAGE: 'detectFocusedImageForShortcut',
        /** 初回 Instruction ダイアログの表示 */
        SHOW_INSTRUCTION_DIALOG: 'showInstructionDialog',
        /** 生成開始の通知 */
        START_ALT_TEXT_GENERATION: 'startAltTextGeneration',
        /** 生成中ステータス（リトライ進捗を含む）の更新 */
        UPDATE_MODEL_STATUS: 'updateModelStatus',
        /** 生成結果の反映 */
        UPDATE_ALT_TEXT: 'updateAltText',
        /** 生成失敗の通知 */
        ERROR_ALT_TEXT_GENERATION: 'errorAltTextGeneration',
        /** DOM 経由の画像抽出要請 */
        EXTRACT_IMAGE_FROM_DOM: 'extractImageFromDom'
    });

    /** Content Script → Service Worker のアクション */
    const BACKGROUND_ACTIONS = Object.freeze({
        /** オプション画面を開く */
        OPEN_OPTIONS_PAGE: 'open_options_page',
        /** 同じ画像で生成をやり直す */
        START_OVER: 'start_over',
        /** 会話履歴を引き継いで再生成する */
        REGENERATE_WITH_CONTEXT: 'regenerate_with_context'
    });

    const api = { CONTENT_ACTIONS, BACKGROUND_ACTIONS };

    // CommonJS (Node.js テスト用)
    if (typeof module !== 'undefined' && module.exports) {
        module.exports = api;
    }

    // ブラウザ / Service Worker / Content Script グローバル公開
    if (globalScope) {
        globalScope.AltAssistantMessageContract = api;
    }
})(typeof globalThis !== 'undefined' ? globalThis : this);
