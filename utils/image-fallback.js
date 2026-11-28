// utils/image-fallback.js

/**
 * @fileoverview Service Worker と Content Script 間の画像取得・SVGラスタライズ・CORSフォールバック連携
 */

// メッセージ契約の依存解決 (Node.js CommonJS / ブラウザ環境)
const imageFallbackMessageContract = (typeof globalThis !== 'undefined' && globalThis.AltAssistantMessageContract)
    ? globalThis.AltAssistantMessageContract
    : (typeof require === 'function' ? require('./message-contract.js') : null);
if (!imageFallbackMessageContract) {
    throw new Error('image-fallback.js: AltAssistantMessageContract を解決できませんでした。');
}
const IMAGE_FALLBACK_CONTENT_ACTIONS = imageFallbackMessageContract.CONTENT_ACTIONS;

// image-extractor ユーティリティの依存解決 (Node.js CommonJS / ブラウザ環境)
let imageExtractorModule;
if (typeof require !== 'undefined') {
    try {
        imageExtractorModule = require('./image-extractor.js');
    } catch {
        // ES Module やバンドル環境
    }
}
if (!imageExtractorModule && typeof self !== 'undefined' && self.AltAssistantImageExtractor) {
    imageExtractorModule = self.AltAssistantImageExtractor;
}

// retry ユーティリティの依存解決 (Node.js CommonJS / ブラウザ環境)
let retryModule;
if (typeof require !== 'undefined') {
    try {
        retryModule = require('./retry.js');
    } catch {
        // ES Module やバンドル環境
    }
}
if (!retryModule && typeof self !== 'undefined' && self.AltAssistantRetry) {
    retryModule = self.AltAssistantRetry;
}

const _retry = retryModule || (typeof self !== 'undefined' ? self.AltAssistantRetry : null) || {};
const _DEFAULT_TIMEOUT_CONFIG = _retry.DEFAULT_TIMEOUT_CONFIG || (typeof DEFAULT_TIMEOUT_CONFIG !== 'undefined' ? DEFAULT_TIMEOUT_CONFIG : { imageFetchMs: 15000 });
const _runWithTimeout = _retry.runWithTimeout || (typeof runWithTimeout === 'function'
    ? runWithTimeout
    : (op) => op(null));
const _retryWithBackoff = _retry.retryWithBackoff || (typeof retryWithBackoff === 'function'
    ? retryWithBackoff
    : (op) => op());

function shouldRetryImageFetch(error) {
    if (!error) return false;
    const status = error.status || error.statusCode;
    return status === 429 || (typeof status === 'number' && status >= 500 && status < 600);
}

/**
 * タイムアウト・5xx など元々のネットワークエラー分類を保持したまま再送出する
 * @param {Error|null} fetchError
 */
function throwPreservedImageFetchError(fetchError) {
    if (!fetchError) return;
    if (fetchError.isTimeout || fetchError.name === 'TimeoutError') {
        throw fetchError;
    }
    if (typeof fetchError.status === 'number' && fetchError.status >= 500 && fetchError.status < 600) {
        throw fetchError;
    }
}

// Service Worker (WorkerGlobalScope) 等で既に同名識別子が宣言されている場合の再宣言SyntaxErrorを防ぐため、
// 個別のトップレベル識別子の再宣言を避け、参照オブジェクト経由で安全に解決する
const _extractor = imageExtractorModule || (typeof self !== 'undefined' ? self.AltAssistantImageExtractor : null) || {};

const _isSvgImage = _extractor.isSvgImage || (typeof isSvgImage === 'function' ? isSvgImage : () => false);
const _validateAndParseDataUri = _extractor.validateAndParseDataUri || (typeof validateAndParseDataUri === 'function' ? validateAndParseDataUri : () => ({ valid: false }));
const _calculateScaledDimensions = _extractor.calculateScaledDimensions || (typeof calculateScaledDimensions === 'function' ? calculateScaledDimensions : (w, h) => ({ width: w, height: h }));
const _rasterizeSvg = _extractor.rasterizeSvg || (typeof rasterizeSvg === 'function' ? rasterizeSvg : async () => ({ success: false }));
const _validateImageFormat = _extractor.validateImageFormat || (typeof validateImageFormat === 'function' ? validateImageFormat : () => ({ valid: true, supported: true, isSvg: false, mimeType: '' }));
const _createUnsupportedFormatError = _extractor.createUnsupportedFormatError || (typeof createUnsupportedFormatError === 'function' ? createUnsupportedFormatError : (res) => new Error(res?.error || '未対応の画像形式です。'));
const _detectImageFormatFromUrl = _extractor.detectImageFormatFromUrl || (typeof detectImageFormatFromUrl === 'function' ? detectImageFormatFromUrl : () => null);
const _DEFAULT_MAX_DIMENSION = _extractor.DEFAULT_MAX_DIMENSION ?? (typeof DEFAULT_MAX_DIMENSION !== 'undefined' ? DEFAULT_MAX_DIMENSION : 1536);
const _DEFAULT_MAX_DATA_URI_SIZE = _extractor.DEFAULT_MAX_DATA_URI_SIZE ?? (typeof DEFAULT_MAX_DATA_URI_SIZE !== 'undefined' ? DEFAULT_MAX_DATA_URI_SIZE : 20 * 1024 * 1024);
const _DEFAULT_JPEG_QUALITY = _extractor.DEFAULT_JPEG_QUALITY ?? (typeof DEFAULT_JPEG_QUALITY !== 'undefined' ? DEFAULT_JPEG_QUALITY : 0.85);

/**
 * 同一画像に対する Regeneration で再取得・再圧縮を避けるための境界付きキャッシュを生成する
 * @param {object} [options={}]
 * @param {number} [options.maxEntries=20] - 最大保持件数
 * @param {number} [options.ttlMs=600000] - 有効期間（ミリ秒、デフォルト10分）
 * @param {Function} [options.now=Date.now] - 現在時刻取得関数
 * @returns {object}
 */
function createPreparedImageCache(options = {}) {
    const maxEntries = options.maxEntries ?? 20;
    const ttlMs = options.ttlMs ?? 10 * 60 * 1000;
    const nowFn = options.now || (() => Date.now());
    const entries = new Map();

    function get(key) {
        if (!key || !entries.has(key)) return null;
        const entry = entries.get(key);
        if (ttlMs > 0 && nowFn() - entry.createdAt > ttlMs) {
            entries.delete(key);
            return null;
        }
        // LRU: 最近参照したエントリを末尾へ移動
        entries.delete(key);
        entries.set(key, entry);
        return entry.value;
    }

    function set(key, value) {
        if (!key || !value || !value.base64Image) return;
        if (entries.has(key)) {
            entries.delete(key);
        }
        entries.set(key, {
            value: {
                base64Image: value.base64Image,
                mimeType: value.mimeType
            },
            createdAt: nowFn()
        });
        while (entries.size > maxEntries) {
            const oldestKey = entries.keys().next().value;
            entries.delete(oldestKey);
        }
    }

    function del(key) {
        entries.delete(key);
    }

    function clear() {
        entries.clear();
    }

    function size() {
        return entries.size;
    }

    return { get, set, delete: del, clear, size };
}

/**
 * 最適化済み画像キャッシュのキーを構築する
 * @param {string} imageUrl
 * @param {object} [options={}]
 * @returns {string}
 */
function buildPreparedImageCacheKey(imageUrl, options = {}) {
    if (options.cacheKey) return String(options.cacheKey);
    if (options.requestId) {
        return `req:${options.requestId}:${imageUrl}`;
    }
    return `url:${options.tabId ?? ''}:${options.frameId ?? 0}:${options.targetElementId ?? ''}:${imageUrl}`;
}

/**
 * ArrayBuffer を Base64 文字列へ変換するヘルパー
 * @param {ArrayBuffer} buffer
 * @returns {string}
 */
function bufferToBase64Fallback(buffer) {
    if (typeof Buffer !== 'undefined') {
        return Buffer.from(buffer).toString('base64');
    }
    const bytes = new Uint8Array(buffer);
    let binary = '';
    const chunkSize = 8192;
    for (let i = 0; i < bytes.byteLength; i += chunkSize) {
        const chunk = bytes.subarray(i, i + chunkSize);
        binary += String.fromCharCode.apply(null, chunk);
    }
    return btoa(binary);
}

/**
 * 画像URLを取得・最適化し、API送信用の Base64 文字列と MIME タイプを生成する。
 * 
 * 以下のフォールバックチェーン（Fallback Chain）を段階的に実行する:
 * 1. Data URI の場合: 20MB上限検証とパース（SVGの場合はDOMラスタライズへ委譲）
 * 2. SVG 画像の場合: 直接 fetch をバイパスし、Content Script 側の DOM/Canvas ラスタライズを実行
 * 3. 通常画像の場合:
 *    a. まず Service Worker 側で直接 fetch を試行
 *    b. fetch 成功かつSVGの場合は DOM/Canvas ラスタライズへ委譲
 *    c. fetch 失敗 (401/403/CORS/Failed to fetch) 時は Content Script へフォールバックし
 *       DOM の <img> 要素からピクセルデータを救出
 *
 * @param {string} imageUrl - 画像URLまたはData URI
 * @param {object} [options={}] - オプション
 * @param {Function} [options.fetch] - カスタム fetch 実装（テスト用・Service Worker用）
 * @param {Function} [options.sendMessage] - chrome.tabs.sendMessage 代替
 * @param {number} [options.tabId] - タブID
 * @param {number} [options.frameId=0] - フレームID
 * @param {string} [options.targetElementId] - DOM上の対象要素ID
 * @param {number} [options.maxSizeBytes=_DEFAULT_MAX_DATA_URI_SIZE] - Data URI 上限
 * @param {Function} [options.optimizeImageBlob] - Blob 最適化関数
 * @returns {Promise<{ base64Image: string, mimeType: string }>} 最適化済み画像データ
 */
async function prepareOptimizedImageWithFallback(imageUrl, options = {}) {
    const fetchFn = options.fetch || (typeof fetch === 'function' ? fetch : null);
    const sendMessageFn = options.sendMessage || (
        typeof chrome !== 'undefined' && chrome.tabs && chrome.tabs.sendMessage.bind(chrome.tabs)
    );
    const tabId = options.tabId;
    const frameId = options.frameId ?? 0;
    const targetElementId = options.targetElementId;
    const maxSizeBytes = options.maxSizeBytes ?? _DEFAULT_MAX_DATA_URI_SIZE;

    if (!imageUrl || typeof imageUrl !== 'string') {
        throw new Error('画像URLが指定されていないか無効です。');
    }

    const trimmedUrl = imageUrl.trim();
    const cache = options.cache || null;
    const cacheKey = cache ? buildPreparedImageCacheKey(trimmedUrl, options) : null;

    if (cache && cacheKey) {
        const cached = cache.get(cacheKey);
        if (cached && cached.base64Image) {
            return {
                base64Image: cached.base64Image,
                mimeType: cached.mimeType || 'image/jpeg'
            };
        }
    }

    const storeInCache = (result) => {
        if (cache && cacheKey && result && result.base64Image) {
            cache.set(cacheKey, result);
        }
        return result;
    };

    // --- 1. Data URI のハンドリング ---
    if (trimmedUrl.startsWith('data:')) {
        const parsed = _validateAndParseDataUri(trimmedUrl, { maxSizeBytes });
        if (!parsed.valid) {
            throw new Error(parsed.error || '無効な Data URI 画像です。');
        }

        // SVG の Data URI の場合はラスタライズ委譲
        if (parsed.isSvg) {
            let domResult = null;
            if (tabId && sendMessageFn) {
                domResult = await requestDomImageExtraction(sendMessageFn, tabId, frameId, trimmedUrl, targetElementId);
                if (domResult.success && domResult.base64Image) {
                    return storeInCache({ base64Image: domResult.base64Image, mimeType: domResult.mimeType || 'image/jpeg' });
                }
            }
            // Service Worker 内でラスタライズ試行
            const rasterResult = await _rasterizeSvg(trimmedUrl);
            if (rasterResult.success && rasterResult.base64Image) {
                return storeInCache({ base64Image: rasterResult.base64Image, mimeType: rasterResult.mimeType || 'image/jpeg' });
            }
            if (domResult?.isCorsBlocked) {
                const corsErr = new Error(domResult.error || 'SVG画像の取得がCORS制限によりブロックされました。');
                corsErr.isCorsBlocked = true;
                throw corsErr;
            }
            throw new Error(domResult?.error || 'SVG形式の Data URI をラスタライズできませんでした。');
        }

        const formatCheck = _validateImageFormat({ mimeType: parsed.mimeType, url: trimmedUrl });
        if (!formatCheck.valid) {
            throw _createUnsupportedFormatError(formatCheck);
        }

        // 通常ラスター画像の Data URI はそのまま利用
        return storeInCache({
            base64Image: parsed.base64Data,
            mimeType: formatCheck.mimeType || parsed.mimeType
        });
    }

    // --- 2. SVG 画像URLのハンドリング（拡張子 .svg 等） ---
    // Gemini API は SVG を直接受け付けないため、Service Worker fetch を経由せず
    // ページ上でレンダリングされている DOM/Canvas 経由でのラスタライズを最優先する
    if (_isSvgImage(trimmedUrl)) {
        if (tabId && sendMessageFn) {
            const domResult = await requestDomImageExtraction(sendMessageFn, tabId, frameId, trimmedUrl, targetElementId);
            if (domResult.success && domResult.base64Image) {
                return storeInCache({
                    base64Image: domResult.base64Image,
                    mimeType: domResult.mimeType || 'image/jpeg'
                });
            }
            if (domResult.isCorsBlocked) {
                const corsErr = new Error(domResult.error || 'SVG画像の取得がCORS制限によりブロックされました。');
                corsErr.isCorsBlocked = true;
                throw corsErr;
            }
            if (domResult.error) {
                throw new Error(domResult.error);
            }
        }
        throw new Error('SVG画像はそのまま送信できないため変換が必要ですが、ページ上で画像へ変換できませんでした。');
    }

    // --- 3. 通常画像URLの取得とCORSフォールバック ---
    let fetchError = null;
    if (fetchFn) {
        const timeoutMs = options.timeoutMs ?? _DEFAULT_TIMEOUT_CONFIG.imageFetchMs;
        const retryOptions = options.retryOptions || {};
        try {
            const { response, blob } = await _retryWithBackoff(async () => {
                return _runWithTimeout(async (signal) => {
                    const res = await fetchFn(trimmedUrl, signal ? { signal } : {});
                    if (!res.ok) {
                        const httpError = new Error(`画像fetchエラー: HTTP ${res.status} ${res.statusText || ''}`.trim());
                        httpError.status = res.status;
                        throw httpError;
                    }
                    const fetchedBlob = await res.blob();
                    return { response: res, blob: fetchedBlob };
                }, { timeoutMs });
            }, {
                shouldRetry: shouldRetryImageFetch,
                ...retryOptions
            });
            if (typeof blob.size === 'number' && blob.size === 0) {
                throw new Error('画像データが空（0バイト）のため処理できません。');
            }

            const headerMime = response.headers && typeof response.headers.get === 'function'
                ? (response.headers.get('content-type') || '')
                : '';
            const declaredMime = blob.type || headerMime;

            // レスポンスが SVG だった場合のフォールバック（生の image/svg+xml は返さない）
            if (_isSvgImage(trimmedUrl, declaredMime)) {
                if (tabId && sendMessageFn) {
                    const domResult = await requestDomImageExtraction(sendMessageFn, tabId, frameId, trimmedUrl, targetElementId);
                    if (domResult.success && domResult.base64Image) {
                        return storeInCache({
                            base64Image: domResult.base64Image,
                            mimeType: domResult.mimeType || 'image/jpeg'
                        });
                    }
                    if (domResult.error) {
                        throw new Error(domResult.error);
                    }
                }
                throw new Error('SVG画像はそのまま送信できないため変換が必要ですが、ページ上で画像へ変換できませんでした。');
            }

            let headerBytes = null;
            if (typeof blob.slice === 'function') {
                try {
                    const headerBuf = await blob.slice(0, 64).arrayBuffer();
                    headerBytes = new Uint8Array(headerBuf);
                } catch {
                    headerBytes = null;
                }
            }

            const formatCheck = _validateImageFormat({
                mimeType: declaredMime,
                url: trimmedUrl,
                bytes: headerBytes
            });
            if (!formatCheck.valid) {
                throw _createUnsupportedFormatError(formatCheck);
            }

            // 画像の最適化（リサイズ & 圧縮）
            if (typeof options.optimizeImageBlob === 'function') {
                const { blob: optimizedBlob, mimeType } = await options.optimizeImageBlob(blob);
                const postFormatCheck = _validateImageFormat({ mimeType });
                if (!postFormatCheck.valid) {
                    throw _createUnsupportedFormatError(postFormatCheck);
                }
                const arrayBuffer = await optimizedBlob.arrayBuffer();
                const base64Image = bufferToBase64Fallback(arrayBuffer);
                return storeInCache({ base64Image, mimeType: postFormatCheck.mimeType || mimeType });
            }

            // optimizeImageBlob 未指定時の標準処理
            const arrayBuffer = await blob.arrayBuffer();
            if (!headerBytes) {
                const bodyFormatCheck = _validateImageFormat({
                    mimeType: declaredMime,
                    url: trimmedUrl,
                    bytes: new Uint8Array(arrayBuffer.slice(0, 64))
                });
                if (!bodyFormatCheck.valid) {
                    throw _createUnsupportedFormatError(bodyFormatCheck);
                }
            }
            const base64Image = bufferToBase64Fallback(arrayBuffer);
            return storeInCache({
                base64Image,
                mimeType: formatCheck.mimeType || declaredMime || 'image/jpeg'
            });
        } catch (err) {
            if (err && err.isUnsupportedFormat) {
                throw err;
            }
            console.warn(`Service Worker での画像直接 fetch に失敗しました (${trimmedUrl}):`, err.message);
            fetchError = err;
        }
    }

    // URL拡張子が明確な未対応形式（.gif / .avif 等）の場合は DOM Canvas で別形式化せず明示エラーを返す
    const urlFormat = _detectImageFormatFromUrl(trimmedUrl);
    if (urlFormat) {
        const urlFormatCheck = _validateImageFormat({ mimeType: urlFormat, url: trimmedUrl });
        if (!urlFormatCheck.valid) {
            throw _createUnsupportedFormatError(urlFormatCheck);
        }
    }

    // --- 4. fetch 失敗時の Content Script (DOM / Canvas) フォールバック ---
    if (tabId && sendMessageFn) {
        console.info(`Content Script 側の DOM / Canvas からの画像救出（フォールバック）を試行します: ${trimmedUrl}`);
        const domResult = await requestDomImageExtraction(sendMessageFn, tabId, frameId, trimmedUrl, targetElementId);
        
        if (domResult.success && domResult.base64Image) {
            return storeInCache({
                base64Image: domResult.base64Image,
                mimeType: domResult.mimeType || 'image/jpeg'
            });
        }

        if (domResult.isCorsBlocked) {
            const corsErr = new Error('この画像はセキュリティ制限（CORS）のため、ブラウザからピクセルを抽出できませんでした。');
            corsErr.isCorsBlocked = true;
            throw corsErr;
        }

        throwPreservedImageFetchError(fetchError);

        if (domResult.error) {
            const fallbackErr = new Error(`画像の取得に失敗しました: ${domResult.error}`);
            if (fetchError && typeof fetchError.status === 'number') {
                fallbackErr.status = fetchError.status;
                fallbackErr.isImageFetchError = true;
            }
            throw fallbackErr;
        }
    }

    // フォールバックも不可または失敗した場合の最終エラー
    if (fetchError) {
        throwPreservedImageFetchError(fetchError);
        if (fetchError.status === 404) {
            const notFoundErr = new Error('画像が見つかりませんでした（HTTP 404）。画像のURLまたはページ上の表示をご確認ください。');
            notFoundErr.status = 404;
            notFoundErr.isImageFetchError = true;
            throw notFoundErr;
        }
        const finalErr = new Error(`画像の取得に失敗しました（${fetchError.message}）。認証が必要な画像やCORS制限画像の可能性があります。`);
        if (typeof fetchError.status === 'number') {
            finalErr.status = fetchError.status;
            finalErr.isImageFetchError = true;
        }
        throw finalErr;
    }

    throw new Error('画像の取得に失敗しました。');
}

/**
 * Content Script へ DOM 経由での画像抽出（extractImageFromDom）を要請する
 * 
 * @param {Function} sendMessageFn - chrome.tabs.sendMessage
 * @param {number} tabId - タブID
 * @param {number} frameId - フレームID
 * @param {string} imageUrl - 画像URL
 * @param {string} [targetElementId] - 対象要素ID
 * @returns {Promise<{ success: boolean, base64Image?: string, mimeType?: string, isCorsBlocked?: boolean, error?: string }>}
 */
async function requestDomImageExtraction(sendMessageFn, tabId, frameId, imageUrl, targetElementId) {
    try {
        const response = await sendMessageFn(tabId, {
            action: IMAGE_FALLBACK_CONTENT_ACTIONS.EXTRACT_IMAGE_FROM_DOM,
            imageUrl,
            targetElementId,
            frameId
        }, { frameId });

        return response || { success: false, error: 'Content Script から応答がありませんでした。' };
    } catch (err) {
        return {
            success: false,
            error: `Content Script との通信エラー: ${err.message}`
        };
    }
}

// CommonJS (Node.js テスト用) とブラウザ/Service Worker環境の互換性サポート
if (typeof module !== 'undefined' && module.exports) {
    module.exports = {
        prepareOptimizedImageWithFallback,
        requestDomImageExtraction,
        bufferToBase64Fallback,
        createPreparedImageCache,
        buildPreparedImageCacheKey
    };
}

// グローバルスコープへの公開（Service Worker用）
if (typeof self !== 'undefined') {
    self.AltAssistantImageFallback = {
        prepareOptimizedImageWithFallback,
        requestDomImageExtraction,
        bufferToBase64Fallback,
        createPreparedImageCache,
        buildPreparedImageCacheKey
    };
}
