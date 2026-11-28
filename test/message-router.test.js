// test/message-router.test.js

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');

const { createMessageRouter } = require('../utils/message-router.js');
const { CONTENT_ACTIONS } = require('../utils/message-contract.js');

/** sendResponse の呼び出しを記録する */
function createSendResponseSpy() {
    const calls = [];
    return {
        calls,
        fn: (value) => {
            calls.push(value);
        }
    };
}

/** 非同期ハンドラの解決を待つ */
function flushMicrotasks() {
    return new Promise((resolve) => setImmediate(resolve));
}

/** console.error を黙らせてから実行する */
async function withoutErrorLogs(run) {
    const originalError = console.error;
    const logged = [];
    console.error = (...args) => logged.push(args);
    try {
        await run();
    } finally {
        console.error = originalError;
    }
    return logged;
}

describe('Message Router: 同期応答', () => {
    it('ハンドラの戻り値を sendResponse に渡し、false を返すこと', () => {
        const router = createMessageRouter({
            handlers: {
                [CONTENT_ACTIONS.PING]: () => ({ status: 'ok', pong: true })
            }
        });
        const spy = createSendResponseSpy();

        const returnValue = router.route({ action: CONTENT_ACTIONS.PING }, {}, spy.fn);

        assert.equal(returnValue, false, '同期応答では false を返すこと');
        assert.deepEqual(spy.calls, [{ status: 'ok', pong: true }]);
    });
});

describe('Message Router: 非同期応答', () => {
    it('Promise の解決値を sendResponse に渡し、true を返すこと', async () => {
        const router = createMessageRouter({
            handlers: {
                [CONTENT_ACTIONS.EXTRACT_IMAGE_FROM_DOM]: async () => ({ success: true, base64Image: 'AAA' })
            }
        });
        const spy = createSendResponseSpy();

        const returnValue = router.route({ action: CONTENT_ACTIONS.EXTRACT_IMAGE_FROM_DOM }, {}, spy.fn);
        assert.equal(returnValue, true, '非同期応答では true を返すこと');
        assert.deepEqual(spy.calls, [], '解決前は応答しないこと');

        await flushMicrotasks();
        assert.deepEqual(spy.calls, [{ success: true, base64Image: 'AAA' }]);
    });
});

describe('Message Router: 未知アクション', () => {
    it('ハンドラが無いアクションは応答せず false を返すこと', () => {
        const router = createMessageRouter({
            handlers: {
                [CONTENT_ACTIONS.PING]: () => ({ status: 'ok' })
            }
        });
        const spy = createSendResponseSpy();

        const returnValue = router.route({ action: 'notRegistered' }, {}, spy.fn);

        assert.equal(returnValue, false);
        assert.deepEqual(spy.calls, [], '応答しないこと');
    });

    it('action を持たないメッセージも応答せず false を返すこと', () => {
        const router = createMessageRouter({ handlers: {} });
        const spy = createSendResponseSpy();

        assert.equal(router.route({}, {}, spy.fn), false);
        assert.deepEqual(spy.calls, []);
    });
});

describe('Message Router: 組み立て時の検証', () => {
    it('契約に無いアクションを登録すると TypeError で失敗すること', () => {
        assert.throws(
            () => createMessageRouter({ handlers: { notAnAction: () => ({}) } }),
            /契約に無いアクション/
        );
    });

    it('ハンドラが関数でない場合は TypeError で失敗すること', () => {
        assert.throws(
            () => createMessageRouter({ handlers: { [CONTENT_ACTIONS.PING]: 'not a function' } }),
            /ハンドラが関数ではありません/
        );
    });

    it('handlers 自体が無い場合は TypeError で失敗すること', () => {
        assert.throws(() => createMessageRouter(), /handlers/);
    });
});

describe('Message Router: ハンドラの例外', () => {
    it('同期ハンドラが throw したら、エラー応答を返して false を返すこと', async () => {
        const router = createMessageRouter({
            handlers: {
                [CONTENT_ACTIONS.PING]: () => {
                    throw new Error('boom');
                }
            }
        });
        const spy = createSendResponseSpy();

        const logged = await withoutErrorLogs(() => {
            const returnValue = router.route({ action: CONTENT_ACTIONS.PING }, {}, spy.fn);
            assert.equal(returnValue, false);
        });

        assert.deepEqual(spy.calls, [{ success: false, error: 'boom' }]);
        assert.equal(logged.length, 1);
    });

    it('非同期ハンドラが reject したら、エラー応答を返すこと', async () => {
        const router = createMessageRouter({
            handlers: {
                [CONTENT_ACTIONS.EXTRACT_IMAGE_FROM_DOM]: async () => {
                    throw new Error('async boom');
                }
            }
        });
        const spy = createSendResponseSpy();

        await withoutErrorLogs(async () => {
            const returnValue = router.route({ action: CONTENT_ACTIONS.EXTRACT_IMAGE_FROM_DOM }, {}, spy.fn);
            assert.equal(returnValue, true);
            await flushMicrotasks();
        });

        assert.deepEqual(spy.calls, [{ success: false, error: 'async boom' }]);
    });
});
