// test/generation-flow.test.js

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');

const { createGenerationFlow } = require('../utils/generation-flow.js');
const { classifyApiError } = require('../utils/retry.js');

const MODEL_LABEL = 'Gemini 4 Hydrogen';
const DEFAULT_INSTRUCTION = { prompt: 'この画像を説明してください' };

/**
 * インメモリのポートでフローを組み立てる
 * chrome も Service Worker も起動せず、順序と送信内容だけを観測する
 */
function createFlowHarness(options = {}) {
    const calls = { ensureReady: [], send: [], generate: [] };

    const sendHandler = options.sendHandler || ((message) => {
        if (message.action === 'showInstructionDialog') {
            return { ok: true, response: options.instruction ?? DEFAULT_INSTRUCTION };
        }
        return { ok: true, response: { success: true } };
    });

    const classify = options.classify || classifyApiError;

    const flow = createGenerationFlow({
        ensureReady: async (tabId, frameId) => {
            calls.ensureReady.push({ tabId, frameId });
            if (options.ensureReadyError) throw options.ensureReadyError;
        },
        send: async (tabId, message, frameId) => {
            calls.send.push({ tabId, message, frameId });
            return sendHandler(message, tabId, frameId);
        },
        generate: async (request) => {
            calls.generate.push(request);
            if (options.generate) return options.generate(request);
            return { success: true, altText: '生成されたAltテキスト' };
        },
        classify,
        modelLabel: MODEL_LABEL,
        aiProvider: 'Gemini'
    });

    return { flow, calls };
}

/** console への出力を横取りして、フローが warn / error をどう使い分けたか観測する */
async function captureLogs(run) {
    const logs = { warn: [], error: [] };
    const originalWarn = console.warn;
    const originalError = console.error;
    console.warn = (...args) => logs.warn.push(args);
    console.error = (...args) => logs.error.push(args);
    try {
        await run();
    } finally {
        console.warn = originalWarn;
        console.error = originalError;
    }
    return logs;
}

function findMessage(calls, action) {
    return calls.send.find((entry) => entry.message.action === action);
}

function findMessages(calls, action) {
    return calls.send.filter((entry) => entry.message.action === action);
}

describe('Generation Flow: 初期生成の順序', () => {
    it('疎通 → Instruction → 生成開始通知 → 生成 → 結果通知 の順に進むこと', async () => {
        const { flow, calls } = createFlowHarness();

        await flow.startGeneration({
            imageUrl: 'https://example.com/a.png',
            tabId: 7,
            frameId: 3,
            targetElementId: 'img-1'
        });

        assert.deepEqual(calls.ensureReady, [{ tabId: 7, frameId: 3 }]);
        assert.deepEqual(
            calls.send.map((entry) => entry.message.action),
            ['showInstructionDialog', 'startAltTextGeneration', 'updateAltText']
        );
        assert.equal(calls.generate.length, 1);

        const generateRequest = calls.generate[0];
        assert.equal(generateRequest.imageUrl, 'https://example.com/a.png');
        assert.equal(generateRequest.tabId, 7);
        assert.equal(generateRequest.frameId, 3);
        assert.equal(generateRequest.targetElementId, 'img-1');
        assert.equal(generateRequest.promptText.includes('この画像を説明してください'), true);

        const updateMessage = findMessage(calls, 'updateAltText').message;
        assert.equal(updateMessage.altText, '生成されたAltテキスト');
        assert.equal(updateMessage.modelLabel, MODEL_LABEL);
        assert.equal(updateMessage.aiProvider, 'Gemini');
        assert.equal(updateMessage.requestId, generateRequest.requestId, '同じ requestId が引き回されること');
    });

    it('フレーム指定が全メッセージの送信オプションに引き継がれること', async () => {
        const { flow, calls } = createFlowHarness();

        await flow.startGeneration({
            imageUrl: 'https://example.com/a.png',
            tabId: 7,
            frameId: 3,
            targetElementId: 'img-1'
        });

        assert.ok(calls.send.length > 0);
        for (const entry of calls.send) {
            assert.equal(entry.frameId, 3, `${entry.message.action} が frameId を引き継ぐこと`);
        }
    });

    it('生成の進捗が updateModelStatus として送られること', async () => {
        const { flow, calls } = createFlowHarness({
            generate: async (request) => {
                request.onProgress({ statusText: 'リトライ中 (1/3)...', isRetry: true, attempt: 1 });
                return { success: true, altText: '完了' };
            }
        });

        await flow.startGeneration({
            imageUrl: 'https://example.com/a.png',
            tabId: 7,
            frameId: 0,
            targetElementId: null
        });

        const progress = findMessage(calls, 'updateModelStatus').message;
        assert.equal(progress.statusText, 'リトライ中 (1/3)...');
        assert.equal(progress.isRetry, true);
        assert.equal(progress.attempt, 1);
        assert.equal(progress.requestId, calls.generate[0].requestId);
    });

    it('Instruction が resolvedImageUrl と targetElementId を返したら以降のメッセージで使うこと', async () => {
        const { flow, calls } = createFlowHarness({
            instruction: {
                prompt: 'この画像を説明してください',
                resolvedImageUrl: 'https://cdn.example.com/resolved.png',
                targetElementId: 'resolved-target'
            }
        });

        await flow.startGeneration({
            imageUrl: 'https://example.com/a.png',
            tabId: 7,
            frameId: 0,
            targetElementId: 'img-1'
        });

        const startMessage = findMessage(calls, 'startAltTextGeneration').message;
        assert.equal(startMessage.imageUrl, 'https://cdn.example.com/resolved.png');
        assert.equal(startMessage.targetElementId, 'resolved-target');

        const generateRequest = calls.generate[0];
        assert.equal(generateRequest.imageUrl, 'https://cdn.example.com/resolved.png');
        assert.equal(generateRequest.targetElementId, 'resolved-target');
    });
});

describe('Generation Flow: 再生成', () => {
    it('history が空文字でも Instruction を開かず、再生成プロンプトで生成すること', async () => {
        const { flow, calls } = createFlowHarness();

        await flow.startGeneration({
            imageUrl: 'https://example.com/a.png',
            tabId: 7,
            frameId: 0,
            targetElementId: 'img-1',
            context: { history: '', additionalInstruction: '英語で', requestId: 'req-empty-history' }
        });

        assert.equal(findMessage(calls, 'showInstructionDialog'), undefined, '初回ダイアログを開かないこと');
        assert.equal(calls.generate.length, 1);
        assert.equal(calls.generate[0].requestId, 'req-empty-history');
        assert.equal(calls.generate[0].promptText.includes('Output in English.'), true);
        assert.equal(calls.generate[0].promptText.includes('Output in Japanese'), false);
        assert.ok(findMessage(calls, 'updateAltText'), 'updateAltText が送信されること');
    });

    it('空白のみの追加指示では生成せず、理由付きでエラー通知すること', async () => {
        const { flow, calls } = createFlowHarness();

        const logs = await captureLogs(() => flow.startGeneration({
            imageUrl: 'https://example.com/a.png',
            tabId: 7,
            frameId: 0,
            targetElementId: 'img-1',
            context: { history: '- PREVIOUS_AI_RESPONSE: 青い空', additionalInstruction: '   \t\n ', isRegeneration: true }
        }));

        assert.equal(calls.generate.length, 0, '空白のみの指示では生成しないこと');
        const errorMessage = findMessage(calls, 'errorAltTextGeneration').message;
        assert.equal(errorMessage.errorType, 'CLIENT_ERROR');
        assert.ok(errorMessage.errorMessage.trim().length > 0);
        assert.equal(logs.error.length, 0, '分類済みエラーは console.error を使わないこと');
    });
});

describe('Generation Flow: 失敗経路', () => {
    it('不正な URL では疎通だけ試してからエラー通知し、生成しないこと', async () => {
        const { flow, calls } = createFlowHarness();

        await flow.startGeneration({
            imageUrl: 'javascript:alert(1)',
            tabId: 7,
            frameId: 0,
            targetElementId: 'img-1'
        });

        assert.equal(calls.ensureReady.length, 1, 'エラーをページへ届けるため疎通だけ試すこと');
        assert.equal(calls.generate.length, 0);
        assert.equal(findMessage(calls, 'showInstructionDialog'), undefined);

        const errorMessage = findMessage(calls, 'errorAltTextGeneration').message;
        assert.ok(errorMessage.errorMessage.trim().length > 0);
        assert.doesNotMatch(errorMessage.errorMessage, /undefined/);
    });

    it('疎通に失敗した場合も、エラー通知の送信を試みること', async () => {
        const { flow, calls } = createFlowHarness({
            ensureReadyError: new Error('このページでは拡張機能を実行できません。')
        });

        await flow.startGeneration({
            imageUrl: 'https://example.com/a.png',
            tabId: 7,
            frameId: 0,
            targetElementId: 'img-1'
        });

        assert.equal(calls.generate.length, 0);
        const errorMessage = findMessage(calls, 'errorAltTextGeneration').message;
        assert.match(errorMessage.errorMessage, /このページでは拡張機能を実行できません/);
    });

    it('Instruction の送信が失敗したら生成せず、エラー通知へ落とすこと', async () => {
        const { flow, calls } = createFlowHarness({
            sendHandler: (message) => {
                if (message.action === 'showInstructionDialog') {
                    return { ok: false, error: new Error('port closed') };
                }
                return { ok: true, response: { success: true } };
            }
        });

        const logs = await captureLogs(() => flow.startGeneration({
            imageUrl: 'https://example.com/a.png',
            tabId: 7,
            frameId: 0,
            targetElementId: 'img-1'
        }));

        assert.equal(calls.generate.length, 0);
        const errorMessage = findMessage(calls, 'errorAltTextGeneration').message;
        assert.equal(errorMessage.errorType, 'UNKNOWN');
        assert.match(errorMessage.errorMessage, /port closed/);
        assert.equal(logs.error.length, 1, '未分類エラーは console.error で記録すること');
    });

    it('エラー詳細が欠落した送信失敗 (null) でも空でない案内文を送ること', async () => {
        const { flow, calls } = createFlowHarness({
            sendHandler: (message) => {
                if (message.action === 'showInstructionDialog') {
                    return { ok: false, error: null };
                }
                return { ok: true, response: { success: true } };
            }
        });

        await captureLogs(() => flow.startGeneration({
            imageUrl: 'https://example.com/a.png',
            tabId: 7,
            frameId: 0,
            targetElementId: 'img-1'
        }));

        const errorMessage = findMessage(calls, 'errorAltTextGeneration').message;
        assert.equal(typeof errorMessage.errorMessage, 'string');
        assert.ok(errorMessage.errorMessage.trim().length > 0);
        assert.doesNotMatch(errorMessage.errorMessage, /undefined/);
    });

    it('message を持たない例外オブジェクトでも案内文を空にしないこと', async () => {
        const { flow, calls } = createFlowHarness({
            sendHandler: (message) => {
                if (message.action === 'showInstructionDialog') {
                    return { ok: false, error: { code: 'E_WITHOUT_MESSAGE' } };
                }
                return { ok: true, response: { success: true } };
            }
        });

        await captureLogs(() => flow.startGeneration({
            imageUrl: 'https://example.com/a.png',
            tabId: 7,
            frameId: 0,
            targetElementId: 'img-1'
        }));

        const errorMessage = findMessage(calls, 'errorAltTextGeneration').message;
        assert.ok(errorMessage.errorMessage.trim().length > 0);
    });

    it('分類済みの生成失敗は console.warn で記録し、分類情報を UI へ渡すこと', async () => {
        const classified = {
            type: 'API_KEY_INVALID',
            userMessage: 'APIキーを設定してください。',
            retryable: false
        };
        const { flow, calls } = createFlowHarness({
            generate: async () => ({
                success: false,
                error: Object.assign(new Error('API key not valid'), { classified })
            })
        });

        const logs = await captureLogs(() => flow.startGeneration({
            imageUrl: 'https://example.com/a.png',
            tabId: 7,
            frameId: 0,
            targetElementId: 'img-1'
        }));

        assert.equal(logs.error.length, 0, '分類済みエラーで console.error を呼ばないこと');
        assert.ok(logs.warn.length > 0, 'console.warn で診断ログを出力すること');

        const errorMessage = findMessage(calls, 'errorAltTextGeneration').message;
        assert.equal(errorMessage.errorType, 'API_KEY_INVALID');
        assert.equal(errorMessage.errorMessage, 'APIキーを設定してください。');
        assert.equal(errorMessage.errorDetails?.type, 'API_KEY_INVALID');
        assert.equal(errorMessage.modelLabel, MODEL_LABEL);
        assert.equal(errorMessage.aiProvider, 'Gemini');
    });

    it('未分類の生成失敗は console.error で記録すること', async () => {
        const { flow, calls } = createFlowHarness({
            generate: async () => ({ success: false, error: new Error('Totally unexpected internal bug') })
        });

        const logs = await captureLogs(() => flow.startGeneration({
            imageUrl: 'https://example.com/a.png',
            tabId: 7,
            frameId: 0,
            targetElementId: 'img-1'
        }));

        assert.equal(logs.error.length, 1);
        const errorMessage = findMessage(calls, 'errorAltTextGeneration').message;
        assert.equal(errorMessage.errorType, 'UNKNOWN');
        assert.match(errorMessage.errorMessage, /Totally unexpected internal bug/);
    });

    it('結果通知の送信が失敗してもフローを拒否させないこと', async () => {
        const { flow } = createFlowHarness({
            sendHandler: (message) => {
                if (message.action === 'showInstructionDialog') {
                    return { ok: true, response: DEFAULT_INSTRUCTION };
                }
                if (message.action === 'updateAltText') {
                    return { ok: false, error: new Error('tab closed') };
                }
                return { ok: true, response: { success: true } };
            }
        });

        const logs = await captureLogs(async () => {
            await assert.doesNotReject(() => flow.startGeneration({
                imageUrl: 'https://example.com/a.png',
                tabId: 7,
                frameId: 0,
                targetElementId: 'img-1'
            }));
        });

        assert.ok(
            logs.warn.some((args) => String(args[0]).includes('タブが閉じられた')),
            'タブ消失は警告に留めること'
        );
    });
});

describe('Generation Flow: リクエスト ID', () => {
    it('context に requestId があれば全メッセージで同じ値を使うこと', async () => {
        const { flow, calls } = createFlowHarness();

        await flow.startGeneration({
            imageUrl: 'https://example.com/a.png',
            tabId: 7,
            frameId: 0,
            targetElementId: 'img-1',
            context: { requestId: 'req-fixed' }
        });

        const ids = calls.send
            .filter((entry) => entry.message.requestId !== undefined)
            .map((entry) => entry.message.requestId);
        assert.ok(ids.length > 0);
        for (const id of ids) {
            assert.equal(id, 'req-fixed');
        }
    });

    it('requestId が無ければ生成し、全メッセージで引き回すこと', async () => {
        const { flow, calls } = createFlowHarness();

        await flow.startGeneration({
            imageUrl: 'https://example.com/a.png',
            tabId: 7,
            frameId: 0,
            targetElementId: 'img-1'
        });

        const ids = calls.send
            .filter((entry) => entry.message.requestId !== undefined)
            .map((entry) => entry.message.requestId);
        assert.ok(ids.length > 0);
        assert.match(ids[0], /^gemini-req-/);
        for (const id of ids) {
            assert.equal(id, ids[0]);
        }
    });
});

describe('Generation Flow: インターフェースの防御性', () => {
    it('必須ポートが欠けていれば組み立て時に明示的に失敗すること', () => {
        assert.throws(
            () => createGenerationFlow({ send: async () => ({ ok: true }), generate: async () => ({ success: true }), classify: () => null }),
            /ensureReady/
        );
    });
});
