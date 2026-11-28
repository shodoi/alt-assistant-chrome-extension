// background.js

// ユーティリティスクリプトの同期読み込み (Service Worker)
importScripts('utils/message-contract.js', 'utils/validation.js', 'utils/handshake.js', 'utils/retry.js', 'utils/gemini-client.js', 'utils/image-extractor.js', 'utils/image-fallback.js', 'utils/command-handler.js', 'utils/generation-state.js', 'utils/input-history.js', 'utils/generation-flow.js');

// --- メッセージ契約 ---
/** Content Script → Service Worker のアクション名 */
const { BACKGROUND_ACTIONS } = AltAssistantMessageContract;

// --- 定数定義 (Constants) ---
/** 使用するGeminiモデルID（高速かつ高性能な最新モデル） */
const GEMINI_MODEL_ID = 'gemini-4-hydrogen';

/** UI表示用のモデルラベル */
const GEMINI_MODEL_LABEL = 'Gemini 4 Hydrogen';

/** Gemini API送信用の画像長辺の最大ピクセル数（認識精度と通信速度・トークン効率のトレードオフ最適値） */
const MAX_IMAGE_DIMENSION = 1536;

/** 再圧縮をスキップする非圧縮ファイルサイズ上限（1MB）。小サイズ画像での無駄な再エンコードを防止 */
const MAX_UNCOMPRESSED_IMAGE_SIZE = 1024 * 1024;

/** リサイズ画像の JPEG 圧縮品質（85%） */
const JPEG_COMPRESSION_QUALITY = 0.85;

/** 同一画像の Regeneration で画像取得・再圧縮を再利用するための境界付きキャッシュ */
const preparedImageCache = typeof createPreparedImageCache === 'function'
    ? createPreparedImageCache({ maxEntries: 20 })
    : null;

/** Gemini API へのリクエストを 1 箇所に集約するクライアント */
const geminiClient = AltAssistantGeminiClient.createGeminiClient({
    getApiKey: async () => {
        const { geminiApiKey } = await chrome.storage.local.get('geminiApiKey');
        return geminiApiKey;
    }
});

/**
 * 生成フローの順序規則を 1 箇所に集約するモジュール。
 * chrome API・画像取得・Gemini 呼び出しはアダプタとしてここから注入する。
 */
const generationFlow = AltAssistantGenerationFlow.createGenerationFlow({
    ensureReady: (tabId, frameId) => ensureContentScriptReady(tabId, frameId),
    send: (tabId, message, frameId) => sendTabMessage(tabId, message, { frameId }),
    generate: (request) => generateAltText(request),
    classify: (error) => (typeof classifyApiError === 'function' ? classifyApiError(error) : null),
    modelLabel: GEMINI_MODEL_LABEL,
    aiProvider: 'Gemini'
});

/**
 * 対象のタブおよびフレームへコンテンツスクリプトをオンデマンドで動的注入（Dynamic Script Injection）する
 * 
 * PINGハンドシェイク（ensureContentScriptReady）により、すでにロード済みの場合は注入をスキップし、
 * リスナーの重複登録やレースコンディションを防止する。
 *
 * @param {number} tabId - 注入対象のタブID
 * @param {number} [frameId=0] - 注入対象のフレームID
 * @returns {Promise<void>}
 */
async function ensureContentScriptInjected(tabId, frameId = 0) {
    return ensureContentScriptReady(tabId, frameId);
}

/**
 * タブへ安全にメッセージを送信する
 * タブやフレームが閉じられている場合でも未処理の Promise 拒否を発生させない
 * @param {number} tabId
 * @param {object} message
 * @param {object} [options={}]
 * @returns {Promise<{ ok: boolean, response?: any, error?: Error }>}
 */
function sendTabMessage(tabId, message, options = {}) {
    const sendMessage = chrome.tabs.sendMessage.bind(chrome.tabs);
    if (typeof sendMessageSafely === 'function') {
        return sendMessageSafely(sendMessage, tabId, message, options);
    }

    try {
        const responsePromise = sendMessage(tabId, message, options);
        if (responsePromise && typeof responsePromise.catch === 'function') {
            responsePromise.catch(() => {});
        }
    } catch {
        // タブ消失時は無視（呼び出し元はUIを保持しない）
    }
    return Promise.resolve({ ok: false });
}

/**
 * 送信元メッセージから数値のタブIDを取り出す
 * 送信元が拡張機能ページ等でタブ情報を持たない場合は null を返す
 * @param {object|null|undefined} sender
 * @returns {number|null}
 */
function getSenderTabId(sender) {
    const tabId = sender?.tab?.id;
    return typeof tabId === 'number' ? tabId : null;
}

/**
 * テストまたは実行時設定からタイムアウトとリトライの上書き設定を取得する
 * @returns {{ timeouts: object, retryOverrides: object }}
 */
function resolveNetworkConfig() {
    return {
        timeouts: (typeof globalThis !== 'undefined' && globalThis.__altAssistantTimeouts) || {},
        retryOverrides: (typeof globalThis !== 'undefined' && globalThis.__altAssistantRetryOverrides) || {}
    };
}

/**
 * Altテキスト生成の全プロセスを開始するメイン関数。
 * 順序規則は Generation Flow が所有し、ここでは chrome アダプタを配線するだけに留める。
 *
 * @param {string} imageUrl - 対象の画像URL
 * @param {number} tabId - タブのID
 * @param {number} frameId - フレームのID
 * @param {string} targetElementId - 対象要素のID
 * @param {object} [context={}] - 再生成時の文脈情報
 * @returns {Promise<void>}
 */
function startGenerationProcess(imageUrl, tabId, frameId, targetElementId, context = {}) {
    return generationFlow.startGeneration({
        imageUrl,
        tabId,
        frameId,
        targetElementId,
        context
    });
}

/**
 * 生成プロセスを起動し、想定外の例外が未処理の Promise 拒否にならないようにする
 * @param {...any} args - startGenerationProcess へ渡す引数
 * @returns {Promise<void>}
 */
function runGenerationProcess(...args) {
    return startGenerationProcess(...args).catch((error) => {
        console.error('生成プロセスの実行に失敗しました:', error);
    });
}

/**
 * 単一モデル（Gemini 4 Hydrogen）を用いてAltテキストを生成する
 * 
 * 指数バックオフ＋ジッターによる 429 レート制限の自動再試行を行い、
 * 進捗は onProgress コールバックで呼び出し元（Generation Flow）へ渡す。
 * chrome への送信は行わない（Generation Flow の send ポートが担う）。
 *
 * @param {object} request - 生成リクエスト
 * @param {string} request.imageUrl - 対象画像URL
 * @param {string} request.promptText - 指示プロンプト
 * @param {number} request.tabId - タブID
 * @param {number} request.frameId - フレームID
 * @param {string|null} [request.targetElementId] - 対象要素ID
 * @param {string|null} [request.requestId] - リクエスト相関ID
 * @param {Function} [request.onProgress] - 進捗通知 (progress) => void
 * @returns {Promise<{ success: boolean, altText?: string, error?: any }>}
 */
async function generateAltText({
    imageUrl,
    promptText,
    tabId,
    frameId,
    targetElementId = null,
    requestId = null,
    onProgress = () => {}
}) {
    try {
        // 画像を一度だけ取得・最適化（SVGラスタライズ・CORSフォールバック・Regenerationキャッシュ再利用対応）
        const preparedImage = await prepareOptimizedImage(imageUrl, tabId, frameId, targetElementId, requestId);

        // UIに「Gemini 4 Hydrogen で生成中...」と通知
        onProgress({ statusText: `${GEMINI_MODEL_LABEL} で生成中...` });

        console.log(`Generating alt text with ${GEMINI_MODEL_ID}...`);
        const { timeouts: timeoutOverrides, retryOverrides } = resolveNetworkConfig();
        const maxRetries = retryOverrides.maxRetries ?? 3;
        const defaultGeminiTimeoutMs = typeof DEFAULT_TIMEOUT_CONFIG !== 'undefined'
            ? DEFAULT_TIMEOUT_CONFIG.geminiApiMs
            : 30000;
        const timeoutMs = timeoutOverrides.geminiApiMs ?? defaultGeminiTimeoutMs;

        const altText = await geminiClient.generateAltText({
            image: preparedImage,
            model: GEMINI_MODEL_ID,
            promptText,
            timeoutMs,
            retryOptions: { maxRetries: 3, baseDelay: 1000, ...retryOverrides },
            onRetry: (err, attempt, delayMs) => {
                console.warn(`Gemini API 一時エラー (試行 ${attempt}/${maxRetries})、${Math.round(delayMs)}ms 後に再試行します:`, err);
                const classifiedRetry = err?.classified || (typeof classifyApiError === 'function' ? classifyApiError(err) : null);
                let retryStatusText = `アクセス集中のため再試行中 (${attempt}/${maxRetries})...`;
                if (classifiedRetry?.type === 'TIMEOUT') {
                    retryStatusText = `通信タイムアウトのため再試行中 (${attempt}/${maxRetries})...`;
                } else if (classifiedRetry?.type === 'SERVER_ERROR' || classifiedRetry?.type === 'NETWORK_ERROR') {
                    retryStatusText = `通信エラーのため再試行中 (${attempt}/${maxRetries})...`;
                }
                onProgress({ statusText: retryStatusText, isRetry: true, attempt });
            }
        });

        return {
            success: true,
            altText: altText
        };
    } catch (error) {
        console.warn(`Altテキスト生成エラー (${GEMINI_MODEL_ID}):`, error);
        return {
            success: false,
            error
        };
    }
}

// --- イベントリスナー --- //

/**
 * APIキーの有無に応じてコンテキストメニューの状態を更新します。
 * メニュー未作成（インストール直後・Service Worker 再起動後など）でも
 * 未処理の Promise 拒否にしないため、失敗は想定内として警告に留めます。
 */
async function updateContextMenuState() {
    try {
        const { geminiApiKey } = await chrome.storage.local.get('geminiApiKey');
        const hasValidKey = !!geminiApiKey;

        await chrome.contextMenus.update("instructWithGemini", {
            enabled: hasValidKey,
            title: hasValidKey ? "Geminiで画像に指示" : "⚠️ APIキーを設定してください"
        });
    } catch (error) {
        console.warn('コンテキストメニューの更新をスキップしました（未作成の可能性）:', error?.message || error);
    }
}

chrome.runtime.onInstalled.addListener(() => {
    // 以前のバージョンで保存されていた不要なモデル優先順位データをクリーンアップ
    chrome.storage.sync.remove('geminiModelPriorityOrder').catch(() => {});
    chrome.storage.local.remove(['lastModel', 'lastModelLabel']).catch(() => {});

    chrome.contextMenus.removeAll(() => {
      chrome.contextMenus.create({
        id: "instructWithGemini",
        title: "Geminiで画像に指示",
        contexts: ["image"]
      }, () => {
        // メニュー作成後にAPIキー状態をチェックして更新
        updateContextMenuState();
      });
    });
});

// 拡張機能起動時（ブラウザ再起動後など）にもAPIキー状態をチェック
chrome.runtime.onStartup.addListener(() => {
    updateContextMenuState();
});

// APIキーが変更されたらコンテキストメニューの状態を更新
chrome.storage.onChanged.addListener((changes, areaName) => {
    if (areaName === 'local' && changes.geminiApiKey) {
        updateContextMenuState();
    }
});
  
chrome.contextMenus.onClicked.addListener((info, tab) => {
    if (info.menuItemId === "instructWithGemini" && tab && typeof tab.id === 'number') {
        runGenerationProcess(info.srcUrl, tab.id, info.frameId, info.targetElementId);
    }
});

// ツールバーアイコンから設定画面へ直接導線を張る（ポップアップは使わない）
chrome.action.onClicked.addListener(() => {
    chrome.runtime.openOptionsPage();
});

// キーボードショートカット (chrome.commands / Alt+A) リスナー
chrome.commands.onCommand.addListener(async (command, tab) => {
    if (typeof handleCommandShortcut === 'function') {
        await handleCommandShortcut(command, tab, {
            ensureContentScriptReady,
            sendMessage: (tabId, msg) => chrome.tabs.sendMessage(tabId, msg),
            queryTabs: (query) => chrome.tabs.query(query),
            startGenerationProcess: runGenerationProcess
        });
    }
});

// content.jsからのメッセージリスナー
chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
    const action = message?.action;
    const senderTabId = getSenderTabId(sender);
    const senderFrameId = typeof sender?.frameId === 'number' ? sender.frameId : 0;

    switch (action) {
        case BACKGROUND_ACTIONS.OPEN_OPTIONS_PAGE:
            chrome.runtime.openOptionsPage();
            sendResponse({ accepted: true });
            break;
        case BACKGROUND_ACTIONS.START_OVER:
            if (senderTabId === null) {
                sendResponse({ accepted: false });
                break;
            }
            // 送信側の Promise を「受理済み」で解決し、生成完了は別メッセージで通知する
            sendResponse({ accepted: true });
            runGenerationProcess(
                message.imageUrl, 
                senderTabId, 
                senderFrameId, 
                message.targetElementId,
                { requestId: message.requestId }
            );
            break;
        case BACKGROUND_ACTIONS.REGENERATE_WITH_CONTEXT:
            if (senderTabId === null) {
                sendResponse({ accepted: false });
                break;
            }
            sendResponse({ accepted: true });
            runGenerationProcess(
                message.imageUrl, 
                senderTabId, 
                senderFrameId, 
                message.targetElementId, 
                { 
                    history: message.history, 
                    additionalInstruction: message.additionalInstruction,
                    isRegeneration: true,
                    requestId: message.requestId
                }
            );
            break;
    }
    return false;
});


/**
 * 画像Blobを適切な解像度にリサイズしJPEG圧縮する
 * 
 * サービスワーカー（Service Worker）環境では DOM の HTMLImageElement や HTMLCanvasElement が
 * 利用できないため、createImageBitmap と OffscreenCanvas を用いて処理する。
 * 高解像度（4K等）の画像をそのまま送信すると転送量やAPIペイロード（payload）が
 * 肥大化しレイテンシが増大するため、長辺を最大1536pxに制限する。
 *
 * @param {Blob} originalBlob - 元画像のBlobオブジェクト
 * @param {number} [maxDimension=MAX_IMAGE_DIMENSION] - 許容する長辺の最大ピクセルサイズ
 * @returns {Promise<{ blob: Blob, mimeType: string }>} 最適化されたBlobとMIMEタイプ
 */
async function optimizeImageBlob(originalBlob, maxDimension = MAX_IMAGE_DIMENSION) {
    if (!originalBlob || (typeof originalBlob.size === 'number' && originalBlob.size === 0)) {
        throw new Error('画像データが空（0バイト）のため処理できません。');
    }

    const formatCheck = typeof validateImageFormat === 'function'
        ? validateImageFormat({ mimeType: originalBlob.type })
        : { valid: true, isSvg: originalBlob.type === 'image/svg+xml', mimeType: originalBlob.type };

    if (!formatCheck.valid) {
        throw (typeof createUnsupportedFormatError === 'function'
            ? createUnsupportedFormatError(formatCheck)
            : new Error(formatCheck.error || '未対応の画像形式です。'));
    }

    // ベクター画像（SVG）はラスタライズ・圧縮処理をバイパスする（上流でDOMラスタライズ処理）
    if (formatCheck.isSvg) {
        return { blob: originalBlob, mimeType: 'image/svg+xml' };
    }

    const effectiveMime = formatCheck.mimeType || originalBlob.type || 'image/jpeg';

    try {
        const imageBitmap = await createImageBitmap(originalBlob);
        const { width, height } = imageBitmap;

        // 長辺が上限以下かつファイルサイズが1MB未満なら、再エンコードによる画質劣化を避けるためそのまま利用
        if (width <= maxDimension && height <= maxDimension && originalBlob.size <= MAX_UNCOMPRESSED_IMAGE_SIZE) {
            imageBitmap.close();
            return { blob: originalBlob, mimeType: effectiveMime };
        }

        // アスペクト比（aspect ratio）を維持したリサイズ後寸法の計算
        const scaled = typeof calculateScaledDimensions === 'function'
            ? calculateScaledDimensions(width, height, maxDimension)
            : { width, height };
        const targetWidth = scaled.width;
        const targetHeight = scaled.height;

        // オフスクリーンキャンバス（OffscreenCanvas）で縮小描画
        const canvas = new OffscreenCanvas(targetWidth, targetHeight);
        const ctx = canvas.getContext('2d');
        ctx.drawImage(imageBitmap, 0, 0, targetWidth, targetHeight);
        imageBitmap.close(); // メモリリーク防止のためビットマップリソースを即座に解放

        // Geminiの入力として十分な画質を保ちつつファイルサイズを極小化するため JPEG (quality 0.85) で出力
        const resizedBlob = await canvas.convertToBlob({
            type: 'image/jpeg',
            quality: JPEG_COMPRESSION_QUALITY
        });

        return { blob: resizedBlob, mimeType: 'image/jpeg' };
    } catch (err) {
        if (err && err.isUnsupportedFormat) {
            throw err;
        }
        // Gemini API が対応する HEIC / HEIF は Chromium の createImageBitmap 非対応のため元 Blob をそのまま渡す
        if (effectiveMime === 'image/heic' || effectiveMime === 'image/heif') {
            console.warn(`${effectiveMime} はオフスクリーンデコードをスキップし、元画像を使用します:`, err);
            return { blob: originalBlob, mimeType: effectiveMime };
        }
        console.warn('画像のデコードまたはリサイズに失敗しました:', err);
        throw new Error('画像の読み込みまたは変換に失敗しました。破損しているか未対応の画像データの可能性があります。');
    }
}

/**
 * 画像URLを取得・最適化し、API送信用の Base64 文字列と MIME タイプを生成する
 * 
 * SVG画像のDOM/Canvasラスタライズや、CORS制限画像に対するContent Scriptへの
 * 安全なフォールバックチェーン（prepareOptimizedImageWithFallback）を実行する。
 *
 * @param {string} imageUrl - 取得対象の画像URL
 * @param {number|null} [tabId=null] - タブID
 * @param {number} [frameId=0] - フレームID
 * @param {string|null} [targetElementId=null] - 対象要素ID
 * @param {string|null} [requestId=null] - リクエスト相関ID（Regeneration時のキャッシュ再利用に使用）
 * @returns {Promise<{ base64Image: string, mimeType: string }>} 最適化済み画像データ
 */
async function prepareOptimizedImage(imageUrl, tabId = null, frameId = 0, targetElementId = null, requestId = null) {
    const { timeouts: timeoutOverrides, retryOverrides } = resolveNetworkConfig();
    const defaultImageTimeoutMs = typeof DEFAULT_TIMEOUT_CONFIG !== 'undefined'
        ? DEFAULT_TIMEOUT_CONFIG.imageFetchMs
        : 15000;
    const imageTimeoutMs = timeoutOverrides.imageFetchMs ?? defaultImageTimeoutMs;

    return prepareOptimizedImageWithFallback(imageUrl, {
        tabId,
        frameId,
        targetElementId,
        requestId,
        cache: preparedImageCache,
        optimizeImageBlob,
        timeoutMs: imageTimeoutMs,
        retryOptions: retryOverrides
    });
}

