// utils/generation-flow.js

/**
 * @fileoverview Altテキスト生成フローの順序規則
 *
 * 「URL 検証 → Content Script 疎通 → Instruction → 生成開始通知 → 生成 → 結果/エラー通知」
 * という順序と、その各段階で Content Script へ送るメッセージの形を 1 箇所に集約する。
 *
 * chrome API・画像取得・Gemini 呼び出しはポートとして注入され、このモジュール自身は
 * ブラウザ API に触れない。これにより順序規則は Service Worker を起動せずに検証できる。
 *
 * 公開する入口は startGeneration の 1 つだけ。
 */

(function initGenerationFlow(globalScope) {
    'use strict';

    /** 生成リクエスト ID の接頭辞 */
    const REQUEST_ID_PREFIX = 'gemini-req-';

    /** エラー詳細が欠落している場合に使う、生成失敗の既定案内文 */
    const DEFAULT_GENERATION_ERROR_MESSAGE = 'Altテキストの生成に失敗しました。';

    /**
     * 画像URLバリデータを解決する
     * Service Worker では validation.js がグローバル関数として定義する
     * @returns {Function|null}
     */
    function resolveImageUrlValidator() {
        if (globalScope && typeof globalScope.validateImageUrl === 'function') {
            return globalScope.validateImageUrl;
        }
        if (typeof require === 'function') {
            try {
                return require('./validation.js').validateImageUrl;
            } catch {
                return null;
            }
        }
        return null;
    }

    /**
     * プロンプト組み立てユーティリティを解決する
     * @returns {object|null}
     */
    function resolveInputHistory() {
        if (globalScope && globalScope.AltAssistantInputHistory) {
            return globalScope.AltAssistantInputHistory;
        }
        if (typeof require === 'function') {
            try {
                return require('./input-history.js');
            } catch {
                return null;
            }
        }
        return null;
    }

    /**
     * メッセージ契約を解決する
     * @returns {object|null}
     */
    function resolveMessageContract() {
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
     * 画像生成リクエストを一意に識別する ID を生成する
     * @returns {string}
     */
    function createRequestId() {
        return `${REQUEST_ID_PREFIX}${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    }

    /**
     * ユーザー指示を検証し、前後の空白を除去した値を返す
     * 空または空白のみの場合は、UI でそのまま案内できる分類済みエラーを投げる
     *
     * @param {string} rawInstruction - 検証対象の指示（初回 Instruction / 再生成の追加指示）
     * @param {object} inputHistory - validateInstruction を提供するユーティリティ
     * @returns {string} 前後の空白を除去した指示
     * @throws {Error} 空または空白のみの場合（classified 付き）
     */
    function requireInstruction(rawInstruction, inputHistory) {
        const validation = inputHistory.validateInstruction(rawInstruction);
        if (validation.valid) return validation.value;

        const invalidInstructionError = new Error(validation.error);
        invalidInstructionError.classified = {
            type: 'CLIENT_ERROR',
            userMessage: validation.error,
            retryable: false
        };
        throw invalidInstructionError;
    }

    /**
     * エラー詳細の欠落に耐えながら、UI へ渡す非空のエラー案内文を解決する
     * @param {any} error - 捕捉した例外（Error・文字列・null 等）
     * @param {object|null} [classified] - 分類済みエラー情報
     * @returns {string}
     */
    function resolveUserFacingErrorMessage(error, classified = null) {
        if (classified && typeof classified.userMessage === 'string' && classified.userMessage.trim()) {
            return classified.userMessage;
        }
        if (error && typeof error.message === 'string' && error.message.trim()) {
            return error.message;
        }
        if (typeof error === 'string' && error.trim()) {
            return error;
        }
        return DEFAULT_GENERATION_ERROR_MESSAGE;
    }

    /**
     * 必須ポートが関数であることを検証する
     * @param {string} name - ポート名（エラーメッセージ用）
     * @param {any} value - 検証対象
     * @returns {Function}
     */
    function assertPort(name, value) {
        if (typeof value !== 'function') {
            throw new TypeError(`createGenerationFlow: ${name} は関数である必要があります。`);
        }
        return value;
    }

    /**
     * 生成フローを組み立てる
     *
     * @param {object} options
     * @param {Function} options.ensureReady - (tabId, frameId) => Promise<void> Content Script の疎通保証
     * @param {Function} options.send - (tabId, message, frameId) => Promise<{ok, response?, error?}> Content Script への送信
     * @param {Function} options.generate - (request) => Promise<{success, altText?, error?}> 生成の実行
     * @param {Function} options.classify - (error) => object|null エラー分類
     * @param {string} [options.modelLabel] - UI 表示用のモデルラベル
     * @param {string} [options.aiProvider] - UI 表示用のプロバイダー名
     * @returns {{ startGeneration: Function }}
     */
    function createGenerationFlow(options = {}) {
        const ensureReady = assertPort('ensureReady', options.ensureReady);
        const send = assertPort('send', options.send);
        const generate = assertPort('generate', options.generate);
        const classify = assertPort('classify', options.classify);

        const validateImageUrl = resolveImageUrlValidator();
        if (typeof validateImageUrl !== 'function') {
            throw new TypeError('createGenerationFlow: validateImageUrl を解決できませんでした。');
        }

        const inputHistory = resolveInputHistory();
        if (!inputHistory) {
            throw new TypeError('createGenerationFlow: AltAssistantInputHistory を解決できませんでした。');
        }

        const messageContract = resolveMessageContract();
        if (!messageContract || !messageContract.CONTENT_ACTIONS) {
            throw new TypeError('createGenerationFlow: AltAssistantMessageContract を解決できませんでした。');
        }
        const { CONTENT_ACTIONS } = messageContract;

        const modelLabel = typeof options.modelLabel === 'string' ? options.modelLabel : '';
        const aiProvider = typeof options.aiProvider === 'string' ? options.aiProvider : 'Gemini';

        /**
         * 生成失敗を分類・記録し、UI へ通知する
         * 送信自体の失敗は想定内として警告に留める（呼び出し元の Promise を拒否させない）
         * @param {object} params
         */
        async function notifyFailure({ tabId, frameId, imageUrl, targetElementId, requestId, error }) {
            const classified = error?.classified || classify(error);

            if (classified && classified.type !== 'UNKNOWN') {
                console.warn('生成プロセスを中断しました:', classified.type, error?.message);
            } else {
                console.error('生成プロセスでエラーが発生しました:', error);
            }

            // エラー詳細に使用モデル名を含め、どのUI（ダイアログ・ステータス・読み上げ）でも一貫して表示できるようにする
            const errorDetails = classified
                ? { ...classified, modelLabel, aiProvider }
                : null;

            const payload = {
                action: CONTENT_ACTIONS.ERROR_ALT_TEXT_GENERATION,
                imageUrl,
                errorMessage: resolveUserFacingErrorMessage(error, errorDetails),
                errorDetails,
                errorType: errorDetails?.type || 'UNKNOWN',
                targetElementId,
                requestId,
                frameId,
                aiProvider,
                modelLabel
            };

            try {
                const sendResult = await send(tabId, payload, frameId);
                if (!sendResult.ok) {
                    console.warn('エラーメッセージ送信失敗（タブが閉じられた可能性があります）:', sendResult.error?.message);
                }
            } catch (sendError) {
                console.warn('エラーメッセージ送信失敗（タブが閉じられた可能性があります）:', sendError?.message);
            }
        }

        /**
         * Altテキスト生成の全プロセスを実行する
         *
         * @param {object} params
         * @param {string} params.imageUrl - 対象の画像URL
         * @param {number} params.tabId - タブのID
         * @param {number} [params.frameId=0] - フレームのID
         * @param {string|null} [params.targetElementId] - 対象要素のID
         * @param {object} [params.context={}] - 再生成時の文脈情報
         * @returns {Promise<void>}
         */
        async function startGeneration({ imageUrl, tabId, frameId = 0, targetElementId = null, context = {} } = {}) {
            const safeContext = context && typeof context === 'object' ? context : {};
            const requestId = safeContext.requestId || createRequestId();
            let effectiveImageUrl = imageUrl;
            let effectiveTargetElementId = targetElementId || null;

            try {
                // 1. 画像URLの安全性・プロトコルバリデーション（javascript:, file: 等の危険/非想定プロトコル遮断。blob: はDOM抽出フォールバックで処理）
                const urlValidation = validateImageUrl(effectiveImageUrl);
                if (!urlValidation.valid) {
                    // エラー表示をWebページUIに届けるため、可能であればContent Scriptの疎通を試みる
                    try {
                        await ensureReady(tabId, frameId);
                    } catch {
                        // 保護されたページ等で注入できない場合は無視して例外を投げる
                    }
                    throw new Error(urlValidation.error || '無効な画像URLです。');
                }

                // 2. コンテンツスクリプトの疎通確認（PINGハンドシェイク & 未ロード時のみオンデマンド動的注入）
                await ensureReady(tabId, frameId);

                let userChoice;
                let finalPrompt;

                // 初回生成時（history が空文字でも再生成は初回扱いにしない）
                if (!inputHistory.isRegenerationContext(safeContext)) {
                    const instructionResult = await send(tabId, {
                        action: CONTENT_ACTIONS.SHOW_INSTRUCTION_DIALOG,
                        imageUrl: effectiveImageUrl,
                        targetElementId: effectiveTargetElementId,
                        requestId,
                        frameId
                    }, frameId);

                    // タブ消失時は、従来どおりエラー経路へ落とす
                    if (!instructionResult.ok) {
                        if (instructionResult.error) throw instructionResult.error;
                        throw new Error('指示ダイアログを開けませんでした。');
                    }

                    userChoice = instructionResult.response;
                    if (userChoice) {
                        finalPrompt = inputHistory.createInitialPrompt(requireInstruction(userChoice.prompt, inputHistory));
                        if (userChoice.resolvedImageUrl && validateImageUrl(userChoice.resolvedImageUrl).valid) {
                            effectiveImageUrl = userChoice.resolvedImageUrl;
                        }
                        if (userChoice.targetElementId) {
                            effectiveTargetElementId = userChoice.targetElementId;
                        }
                    }
                } else {
                    // 再生成時 (文脈あり)
                    finalPrompt = inputHistory.createRegenerationPrompt({
                        ...safeContext,
                        additionalInstruction: requireInstruction(safeContext.additionalInstruction, inputHistory)
                    });
                    userChoice = {
                        prompt: finalPrompt,
                        isRegeneration: true
                    };
                }

                if (!userChoice || !finalPrompt) {
                    return;
                }

                // 3. UIに生成開始を通知（タブ消失時も未処理の拒否にしない）
                send(tabId, {
                    action: CONTENT_ACTIONS.START_ALT_TEXT_GENERATION,
                    imageUrl: effectiveImageUrl,
                    targetElementId: effectiveTargetElementId,
                    requestId,
                    frameId
                }, frameId);

                // 4. 生成の実行。進捗はこのフローの send ポート経由で UI へ流す
                const result = await generate({
                    imageUrl: effectiveImageUrl,
                    promptText: finalPrompt,
                    tabId,
                    frameId,
                    targetElementId: effectiveTargetElementId,
                    requestId,
                    onProgress: (progress) => {
                        send(tabId, {
                            action: CONTENT_ACTIONS.UPDATE_MODEL_STATUS,
                            imageUrl: effectiveImageUrl,
                            targetElementId: effectiveTargetElementId,
                            requestId,
                            frameId,
                            ...progress
                        }, frameId);
                    }
                });

                // 5. 結果の通知
                if (result && result.success) {
                    const sendResult = await send(tabId, {
                        action: CONTENT_ACTIONS.UPDATE_ALT_TEXT,
                        imageUrl: effectiveImageUrl,
                        altText: result.altText,
                        targetElementId: effectiveTargetElementId,
                        requestId,
                        frameId,
                        modelLabel,
                        aiProvider
                    }, frameId);

                    if (!sendResult.ok) {
                        console.warn('メッセージ送信エラー（タブが閉じられた可能性があります）:', sendResult.error?.message);
                    }
                } else {
                    throw (result && result.error) || new Error(DEFAULT_GENERATION_ERROR_MESSAGE);
                }
            } catch (error) {
                await notifyFailure({
                    tabId,
                    frameId,
                    imageUrl: effectiveImageUrl,
                    targetElementId: effectiveTargetElementId,
                    requestId,
                    error
                });
            }
        }

        return { startGeneration };
    }

    const api = { createGenerationFlow };

    // CommonJS (Node.js テスト用)
    if (typeof module !== 'undefined' && module.exports) {
        module.exports = api;
    }

    // ブラウザ / Service Worker グローバル公開
    if (globalScope) {
        globalScope.AltAssistantGenerationFlow = api;
    }
})(typeof globalThis !== 'undefined' ? globalThis : this);
