// utils/message-router.js

/**
 * @fileoverview メッセージのディスパッチ
 *
 * action → ハンドラの表引きと、「どのアクションが非同期で応答するか」という
 * 規約を 1 箇所に集約する。ハンドラは「値」か「Promise」を返すだけでよく、
 * sendResponse の呼び出しと、リスナーが返す true / false の判断は router が持つ。
 *
 * このモジュールは DOM にも chrome にも触れない。
 */

(function initMessageRouter(globalScope) {
    'use strict';

    /**
     * メッセージ契約を解決する
     * @returns {object|null}
     */
    function resolveContract() {
        if (globalScope && globalScope.AltAssistantMessageContract) {
            return globalScope.AltAssistantMessageContract;
        }
        if (typeof require === 'function') {
            try {
                return require('./message-contract.js');
            } catch {
                return null;
            }
        }
        return null;
    }

    /**
     * Promise 風の値かどうかを判定する
     * @param {any} value
     * @returns {boolean}
     */
    function isPromiseLike(value) {
        return Boolean(value) && typeof value.then === 'function';
    }

    /**
     * メッセージルーターを組み立てる
     *
     * handlers は「action 文字列 → (message) => value | Promise<value>」の表。
     * 契約に無い action を登録した場合は組み立て時に失敗する。
     *
     * @param {object} options
     * @param {object} options.handlers - action → ハンドラの表
     * @returns {{ route: Function }}
     */
    function createMessageRouter({ handlers } = {}) {
        if (!handlers || typeof handlers !== 'object') {
            throw new TypeError('createMessageRouter: handlers はオブジェクトである必要があります。');
        }

        const contract = resolveContract();
        if (!contract || !contract.CONTENT_ACTIONS) {
            throw new TypeError('createMessageRouter: AltAssistantMessageContract を解決できませんでした。');
        }

        const knownActions = new Set(Object.values(contract.CONTENT_ACTIONS));
        for (const action of Object.keys(handlers)) {
            if (!knownActions.has(action)) {
                throw new TypeError(`createMessageRouter: 契約に無いアクション "${action}" が登録されています。`);
            }
            if (typeof handlers[action] !== 'function') {
                throw new TypeError(`createMessageRouter: "${action}" のハンドラが関数ではありません。`);
            }
        }

        /**
         * chrome.runtime.onMessage のリスナーとして登録できる関数
         * sender は受け取るが使わない（配送先の制御は送信側の frameId 指定が担う）
         *
         * @param {object} message
         * @param {object} _sender - 未使用
         * @param {Function} sendResponse
         * @returns {boolean} 非同期で応答する場合のみ true
         */
        function route(message, _sender, sendResponse) {
            const action = message?.action;
            const handler = action ? handlers[action] : undefined;
            if (!handler) {
                return false;
            }

            let result;
            try {
                result = handler(message);
            } catch (error) {
                console.error(`メッセージ処理で例外が発生しました (${action}):`, error);
                sendResponse({ success: false, error: error?.message || 'メッセージ処理に失敗しました。' });
                return false;
            }

            if (isPromiseLike(result)) {
                result
                    .then((value) => sendResponse(value))
                    .catch((error) => {
                        console.error(`メッセージ処理で例外が発生しました (${action}):`, error);
                        sendResponse({ success: false, error: error?.message || 'メッセージ処理に失敗しました。' });
                    });
                return true;
            }

            sendResponse(result);
            return false;
        }

        return { route };
    }

    const api = { createMessageRouter };

    // CommonJS (Node.js テスト用)
    if (typeof module !== 'undefined' && module.exports) {
        module.exports = api;
    }

    // ブラウザ / Content Script グローバル公開
    if (globalScope) {
        globalScope.AltAssistantMessageRouter = api;
    }
})(typeof globalThis !== 'undefined' ? globalThis : this);
