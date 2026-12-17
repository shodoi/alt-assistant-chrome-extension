// test/dialog-drag.test.js

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');

const {
    createPositionStore,
    attachDialogDrag
} = require('../utils/dialog-drag.js');

/**
 * テスト用の軽量 DOM / Window / ResizeObserver ハーネス。
 * 実際のブラウザの DOM API（getBoundingClientRect, classList, style, closest, Pointer Capture, EventTarget）
 * の外部仕様を再現し、公開インターフェース経由の振る舞いだけを検証する。
 */
function createDragHarness(options = {}) {
    let viewportWidth = options.viewportWidth ?? 1200;
    let viewportHeight = options.viewportHeight ?? 800;
    let dialogWidth = options.dialogWidth ?? 400;
    let dialogHeight = options.dialogHeight ?? 260;
    const initialLeft = options.initialLeft ?? 20;
    const initialTop = options.initialTop ?? 20;

    function createEventTarget() {
        const listeners = [];
        return {
            listeners,
            addEventListener(type, handler, captureOrOptions) {
                const capture = typeof captureOrOptions === 'boolean'
                    ? captureOrOptions
                    : Boolean(captureOrOptions && captureOrOptions.capture);
                listeners.push({ type, handler, capture });
            },
            removeEventListener(type, handler, captureOrOptions) {
                const capture = typeof captureOrOptions === 'boolean'
                    ? captureOrOptions
                    : Boolean(captureOrOptions && captureOrOptions.capture);
                for (let i = listeners.length - 1; i >= 0; i -= 1) {
                    const entry = listeners[i];
                    if (entry.type === type && entry.handler === handler && entry.capture === capture) {
                        listeners.splice(i, 1);
                    }
                }
            },
            listenerCount(type) {
                return type
                    ? listeners.filter((entry) => entry.type === type).length
                    : listeners.length;
            },
            dispatch(type, eventInit = {}, phase = 'all') {
                const event = {
                    type,
                    defaultPrevented: false,
                    propagationStopped: false,
                    immediatePropagationStopped: false,
                    preventDefault() {
                        this.defaultPrevented = true;
                    },
                    stopPropagation() {
                        this.propagationStopped = true;
                    },
                    stopImmediatePropagation() {
                        this.propagationStopped = true;
                        this.immediatePropagationStopped = true;
                    },
                    ...eventInit
                };
                const snapshot = [...listeners].filter((entry) => {
                    if (entry.type !== type) return false;
                    if (phase === 'capture') return entry.capture;
                    if (phase === 'bubble') return !entry.capture;
                    return true;
                });
                for (const entry of snapshot) {
                    if (event.immediatePropagationStopped) break;
                    entry.handler(event);
                }
                return event;
            }
        };
    }

    function createElement(tagName, classNames = []) {
        const target = createEventTarget();
        const classes = new Set(classNames);
        const capturedPointers = new Set();
        const element = {
            ...target,
            tagName: tagName.toUpperCase(),
            isConnected: true,
            parentNode: null,
            style: {},
            classList: {
                add(name) { classes.add(name); },
                remove(name) { classes.delete(name); },
                contains(name) { return classes.has(name); }
            },
            closest(selector) {
                const parts = selector.split(',').map((part) => part.trim());
                let current = element;
                while (current) {
                    for (const part of parts) {
                        if (part.startsWith('.') && current.classList.contains(part.slice(1))) {
                            return current;
                        }
                        if (current.tagName.toLowerCase() === part.toLowerCase()) {
                            return current;
                        }
                    }
                    current = current.parentNode;
                }
                return null;
            },
            setPointerCapture(pointerId) {
                capturedPointers.add(pointerId);
            },
            releasePointerCapture(pointerId) {
                capturedPointers.delete(pointerId);
            },
            hasPointerCapture(pointerId) {
                return capturedPointers.has(pointerId);
            }
        };
        return element;
    }

    const dialog = createElement('div', ['gemini-dialog', 'gemini-dialog-chat']);
    const header = createElement('div', ['gemini-dialog-header']);
    const title = createElement('h3', ['gemini-dialog-title']);
    const moveButton = createElement('button', ['gemini-drag-handle']);
    const closeButton = createElement('button', ['gemini-close-btn']);

    header.parentNode = dialog;
    title.parentNode = header;
    moveButton.parentNode = header;
    closeButton.parentNode = header;

    const parsePx = (value, fallback) => {
        if (typeof value !== 'string' || value === '') return fallback;
        const parsed = Number.parseFloat(value);
        return Number.isFinite(parsed) ? parsed : fallback;
    };

    dialog.getBoundingClientRect = () => {
        const left = parsePx(dialog.style.left, initialLeft);
        const top = parsePx(dialog.style.top, initialTop);
        return {
            left,
            top,
            width: dialogWidth,
            height: dialogHeight,
            right: left + dialogWidth,
            bottom: top + dialogHeight
        };
    };

    const windowTarget = createEventTarget();
    const mockWindow = {
        ...windowTarget,
        get innerWidth() { return viewportWidth; },
        get innerHeight() { return viewportHeight; }
    };

    const resizeObservers = [];
    class MockResizeObserver {
        constructor(callback) {
            this.callback = callback;
            this.observed = new Set();
            this.disconnected = false;
            resizeObservers.push(this);
        }
        observe(el) {
            this.observed.add(el);
        }
        disconnect() {
            this.disconnected = true;
            this.observed.clear();
        }
        trigger() {
            if (!this.disconnected) this.callback([]);
        }
    }

    const announcements = [];

    return {
        dialog,
        header,
        title,
        moveButton,
        closeButton,
        window: mockWindow,
        ResizeObserver: MockResizeObserver,
        resizeObservers,
        announcements,
        announce: (msg) => announcements.push(msg),
        setViewport(width, height) {
            viewportWidth = width;
            viewportHeight = height;
        },
        setDialogSize(width, height) {
            dialogWidth = width;
            dialogHeight = height;
        },
        dispatchResize() {
            mockWindow.dispatch('resize');
        },
        triggerResizeObserver() {
            for (const observer of resizeObservers) {
                observer.trigger();
            }
        }
    };
}

describe('DialogDrag: ポインタドラッグとビューポートクランプ', () => {
    it('ヘッダーを左ボタンドラッグするとダイアログがポインタ移動量どおりに移動し、ドロップでドラッグ中クラスが解除されること', () => {
        const h = createDragHarness({ viewportWidth: 1200, viewportHeight: 800, dialogWidth: 400, dialogHeight: 260, initialLeft: 20, initialTop: 20 });
        const cleanup = attachDialogDrag({
            dialog: h.dialog,
            handle: h.header,
            moveButton: h.moveButton,
            window: h.window,
            ResizeObserver: h.ResizeObserver,
            announce: h.announce
        });

        h.header.dispatch('pointerdown', { button: 0, isPrimary: true, pointerId: 1, clientX: 120, clientY: 40, target: h.title });
        h.window.dispatch('pointermove', { pointerId: 1, clientX: 420, clientY: 240 });

        assert.equal(h.dialog.classList.contains('is-dragging'), true);
        assert.equal(h.dialog.style.left, '320px');
        assert.equal(h.dialog.style.top, '220px');

        h.window.dispatch('pointerup', { pointerId: 1, clientX: 420, clientY: 240 });
        assert.equal(h.dialog.classList.contains('is-dragging'), false);
        assert.equal(h.dialog.style.left, '320px');
        assert.equal(h.dialog.style.top, '220px');

        cleanup();
    });

    it('画面外へドラッグしても四辺 0px 内側にクランプされること', () => {
        const h = createDragHarness({ viewportWidth: 1000, viewportHeight: 700, dialogWidth: 400, dialogHeight: 260, initialLeft: 20, initialTop: 20 });
        const cleanup = attachDialogDrag({
            dialog: h.dialog,
            handle: h.header,
            moveButton: h.moveButton,
            window: h.window,
            ResizeObserver: h.ResizeObserver
        });

        h.header.dispatch('pointerdown', { button: 0, isPrimary: true, pointerId: 1, clientX: 100, clientY: 40, target: h.header });
        // 右下方向へ大きく画面外へドラッグ
        h.window.dispatch('pointermove', { pointerId: 1, clientX: 2000, clientY: 1500 });
        assert.equal(h.dialog.style.left, '600px');
        assert.equal(h.dialog.style.top, '440px');

        // 左上方向へ大きく画面外へドラッグ
        h.window.dispatch('pointermove', { pointerId: 1, clientX: -500, clientY: -300 });
        assert.equal(h.dialog.style.left, '0px');
        assert.equal(h.dialog.style.top, '0px');

        h.window.dispatch('pointerup', { pointerId: 1, clientX: -500, clientY: -300 });
        cleanup();
    });

    it('狭小ビューポート（ダイアログより小さい iframe 等）では上端・左端 0px が優先されること', () => {
        const h = createDragHarness({ viewportWidth: 320, viewportHeight: 200, dialogWidth: 400, dialogHeight: 260, initialLeft: 20, initialTop: 20 });
        const cleanup = attachDialogDrag({
            dialog: h.dialog,
            handle: h.header,
            moveButton: h.moveButton,
            window: h.window,
            ResizeObserver: h.ResizeObserver
        });

        h.header.dispatch('pointerdown', { button: 0, isPrimary: true, pointerId: 1, clientX: 50, clientY: 30, target: h.header });
        h.window.dispatch('pointermove', { pointerId: 1, clientX: 200, clientY: 150 });
        assert.equal(h.dialog.style.left, '0px');
        assert.equal(h.dialog.style.top, '0px');

        h.window.dispatch('pointerup', { pointerId: 1, clientX: 200, clientY: 150 });
        cleanup();
    });

    it('閉じるボタン上や右クリック（非プライマリボタン）ではドラッグを開始しないこと', () => {
        const h = createDragHarness({ initialLeft: 20, initialTop: 20 });
        const cleanup = attachDialogDrag({
            dialog: h.dialog,
            handle: h.header,
            moveButton: h.moveButton,
            window: h.window,
            ResizeObserver: h.ResizeObserver
        });

        // 閉じるボタン上
        h.header.dispatch('pointerdown', { button: 0, isPrimary: true, pointerId: 1, clientX: 390, clientY: 35, target: h.closeButton });
        h.window.dispatch('pointermove', { pointerId: 1, clientX: 500, clientY: 200 });
        assert.equal(h.dialog.classList.contains('is-dragging'), false);
        assert.equal(h.dialog.style.left, undefined);

        // 右クリック
        h.header.dispatch('pointerdown', { button: 2, isPrimary: true, pointerId: 2, clientX: 100, clientY: 35, target: h.header });
        h.window.dispatch('pointermove', { pointerId: 2, clientX: 500, clientY: 200 });
        assert.equal(h.dialog.classList.contains('is-dragging'), false);
        assert.equal(h.dialog.style.left, undefined);

        cleanup();
    });
});

describe('DialogDrag: 同一ページ内記憶・希望座標保持・動的再クランプ', () => {
    it('ドラッグ後に閉じて新しいダイアログを開き直すと、同一ページ内の記憶位置が引き継がれること', () => {
        const store = createPositionStore();

        const h1 = createDragHarness({ viewportWidth: 1200, viewportHeight: 800, dialogWidth: 400, dialogHeight: 260, initialLeft: 20, initialTop: 20 });
        const cleanup1 = attachDialogDrag({
            dialog: h1.dialog,
            handle: h1.header,
            moveButton: h1.moveButton,
            positionStore: store,
            window: h1.window,
            ResizeObserver: h1.ResizeObserver
        });

        h1.header.dispatch('pointerdown', { button: 0, isPrimary: true, pointerId: 1, clientX: 120, clientY: 40, target: h1.header });
        h1.window.dispatch('pointermove', { pointerId: 1, clientX: 720, clientY: 500 });
        h1.window.dispatch('pointerup', { pointerId: 1, clientX: 720, clientY: 500 });
        assert.equal(h1.dialog.style.left, '620px');
        assert.equal(h1.dialog.style.top, '480px');
        cleanup1();

        // 別の画像でダイアログを開き直す（同じ store を共有）
        const h2 = createDragHarness({ viewportWidth: 1200, viewportHeight: 800, dialogWidth: 400, dialogHeight: 260, initialLeft: 20, initialTop: 20 });
        const cleanup2 = attachDialogDrag({
            dialog: h2.dialog,
            handle: h2.header,
            moveButton: h2.moveButton,
            positionStore: store,
            window: h2.window,
            ResizeObserver: h2.ResizeObserver
        });

        assert.equal(h2.dialog.style.left, '620px');
        assert.equal(h2.dialog.style.top, '480px');
        cleanup2();
    });

    it('チャット伸長（ResizeObserver）やウィンドウ縮小で一時的に押し戻されても希望座標は上書きされず、次の短いダイアログで希望位置へ戻ること', () => {
        const store = createPositionStore();
        const h1 = createDragHarness({ viewportWidth: 1200, viewportHeight: 800, dialogWidth: 400, dialogHeight: 260, initialLeft: 20, initialTop: 20 });
        const cleanup1 = attachDialogDrag({
            dialog: h1.dialog,
            handle: h1.header,
            moveButton: h1.moveButton,
            positionStore: store,
            window: h1.window,
            ResizeObserver: h1.ResizeObserver
        });

        // 右下付近（left=760, top=520）へ配置
        h1.header.dispatch('pointerdown', { button: 0, isPrimary: true, pointerId: 1, clientX: 120, clientY: 40, target: h1.header });
        h1.window.dispatch('pointermove', { pointerId: 1, clientX: 860, clientY: 540 });
        h1.window.dispatch('pointerup', { pointerId: 1, clientX: 860, clientY: 540 });
        assert.equal(h1.dialog.style.left, '760px');
        assert.equal(h1.dialog.style.top, '520px');

        // Regeneration でチャット高さが 500px へ伸長 → 上方向（800 - 500 = 300px）へ自動押し戻し
        h1.setDialogSize(400, 500);
        h1.triggerResizeObserver();
        assert.equal(h1.dialog.style.left, '760px');
        assert.equal(h1.dialog.style.top, '300px');

        // ウィンドウ幅が 900px へ縮小 → 左方向（900 - 400 = 500px）へ自動押し戻し
        h1.setViewport(900, 800);
        h1.dispatchResize();
        assert.equal(h1.dialog.style.left, '500px');
        assert.equal(h1.dialog.style.top, '300px');
        cleanup1();

        // ウィンドウ幅が元に戻り、次の短いダイアログ（高さ 260px）を開くと元の希望座標（760, 520）へ戻る
        const h2 = createDragHarness({ viewportWidth: 1200, viewportHeight: 800, dialogWidth: 400, dialogHeight: 260, initialLeft: 20, initialTop: 20 });
        const cleanup2 = attachDialogDrag({
            dialog: h2.dialog,
            handle: h2.header,
            moveButton: h2.moveButton,
            positionStore: store,
            window: h2.window,
            ResizeObserver: h2.ResizeObserver
        });
        assert.equal(h2.dialog.style.left, '760px');
        assert.equal(h2.dialog.style.top, '520px');
        cleanup2();
    });

    it('一時押し戻し後に再ドラッグを開始したとき、希望座標ではなく現在の実描画位置を起点に滑らかに動くこと', () => {
        const store = createPositionStore();
        const h = createDragHarness({ viewportWidth: 1200, viewportHeight: 800, dialogWidth: 400, dialogHeight: 260, initialLeft: 20, initialTop: 20 });
        const cleanup = attachDialogDrag({
            dialog: h.dialog,
            handle: h.header,
            moveButton: h.moveButton,
            positionStore: store,
            window: h.window,
            ResizeObserver: h.ResizeObserver
        });

        // 下端（top=520）へ配置後、高さ 500px に伸びて top=300 へ押し戻される
        h.header.dispatch('pointerdown', { button: 0, isPrimary: true, pointerId: 1, clientX: 120, clientY: 40, target: h.header });
        h.window.dispatch('pointermove', { pointerId: 1, clientX: 220, clientY: 540 });
        h.window.dispatch('pointerup', { pointerId: 1, clientX: 220, clientY: 540 });
        h.setDialogSize(400, 500);
        h.triggerResizeObserver();
        assert.equal(h.dialog.style.top, '300px');

        // 実描画位置（left=120, top=300）から左に 20px・上に 50px ドラッグ → (100, 250) へジャンプせず移動
        h.header.dispatch('pointerdown', { button: 0, isPrimary: true, pointerId: 2, clientX: 150, clientY: 320, target: h.header });
        h.window.dispatch('pointermove', { pointerId: 2, clientX: 130, clientY: 270 });
        assert.equal(h.dialog.style.left, '100px');
        assert.equal(h.dialog.style.top, '250px');

        h.window.dispatch('pointerup', { pointerId: 2, clientX: 130, clientY: 270 });
        cleanup();
    });
});

describe('DialogDrag: 単一ポインタ代替（四隅循環）と移動閾値', () => {
    it('移動ハンドルボタンのクリックで四隅（左上→右上→右下→左下→左上）を循環移動し、アナウンスと希望座標記憶を更新すること', () => {
        const store = createPositionStore();
        // viewport 1200x800, dialog 400x260, margin 20px:
        // 左上: (20, 20), 右上: (780, 20), 右下: (780, 520), 左下: (20, 520)
        const h = createDragHarness({ viewportWidth: 1200, viewportHeight: 800, dialogWidth: 400, dialogHeight: 260, initialLeft: 20, initialTop: 20 });
        const cleanup = attachDialogDrag({
            dialog: h.dialog,
            handle: h.header,
            moveButton: h.moveButton,
            positionStore: store,
            window: h.window,
            ResizeObserver: h.ResizeObserver,
            announce: h.announce
        });

        h.moveButton.dispatch('click', { target: h.moveButton });
        assert.equal(h.dialog.style.left, '780px');
        assert.equal(h.dialog.style.top, '20px');
        assert.equal(h.announcements[0], 'ダイアログを右上に移動しました');
        assert.deepEqual(store.get(), { left: 780, top: 20 });

        h.moveButton.dispatch('click', { target: h.moveButton });
        assert.equal(h.dialog.style.left, '780px');
        assert.equal(h.dialog.style.top, '520px');
        assert.equal(h.announcements[1], 'ダイアログを右下に移動しました');

        h.moveButton.dispatch('click', { target: h.moveButton });
        assert.equal(h.dialog.style.left, '20px');
        assert.equal(h.dialog.style.top, '520px');
        assert.equal(h.announcements[2], 'ダイアログを左下に移動しました');

        h.moveButton.dispatch('click', { target: h.moveButton });
        assert.equal(h.dialog.style.left, '20px');
        assert.equal(h.dialog.style.top, '20px');
        assert.equal(h.announcements[3], 'ダイアログを左上に移動しました');

        cleanup();
    });

    it('手動ドラッグで右上付近へ移動した後に移動ハンドルボタンをクリックすると、最寄り（右上）の次である右下へ移動すること', () => {
        const h = createDragHarness({ viewportWidth: 1200, viewportHeight: 800, dialogWidth: 400, dialogHeight: 260, initialLeft: 20, initialTop: 20 });
        const cleanup = attachDialogDrag({
            dialog: h.dialog,
            handle: h.header,
            moveButton: h.moveButton,
            window: h.window,
            ResizeObserver: h.ResizeObserver,
            announce: h.announce
        });

        // 手動で右上付近 (760, 30) へドラッグ
        h.header.dispatch('pointerdown', { button: 0, isPrimary: true, pointerId: 1, clientX: 120, clientY: 40, target: h.header });
        h.window.dispatch('pointermove', { pointerId: 1, clientX: 860, clientY: 50 });
        h.window.dispatch('pointerup', { pointerId: 1, clientX: 860, clientY: 50 });
        assert.equal(h.dialog.style.left, '760px');
        assert.equal(h.dialog.style.top, '30px');

        // クリックで最寄り（右上）の次＝右下へ移動
        h.moveButton.dispatch('click', { target: h.moveButton });
        assert.equal(h.dialog.style.left, '780px');
        assert.equal(h.dialog.style.top, '520px');
        assert.equal(h.announcements[0], 'ダイアログを右下に移動しました');

        cleanup();
    });

    it('移動ハンドルボタン上では 4px 未満の動きはクリック（四隅移動）として通り、4px 以上のドラッグ後は直後のクリック誤発火を抑止すること', () => {
        const h = createDragHarness({ viewportWidth: 1200, viewportHeight: 800, dialogWidth: 400, dialogHeight: 260, initialLeft: 20, initialTop: 20 });
        const cleanup = attachDialogDrag({
            dialog: h.dialog,
            handle: h.header,
            moveButton: h.moveButton,
            window: h.window,
            ResizeObserver: h.ResizeObserver,
            announce: h.announce
        });

        // 1) 移動ハンドル上で 2px だけブレて離す → ドラッグ扱いにならず、click で右上へ移動する
        h.header.dispatch('pointerdown', { button: 0, isPrimary: true, pointerId: 1, clientX: 35, clientY: 35, target: h.moveButton });
        h.window.dispatch('pointermove', { pointerId: 1, clientX: 37, clientY: 36 });
        assert.equal(h.dialog.classList.contains('is-dragging'), false);
        h.window.dispatch('pointerup', { pointerId: 1, clientX: 37, clientY: 36 });
        h.moveButton.dispatch('click', { target: h.moveButton });
        assert.equal(h.dialog.style.left, '780px');
        assert.equal(h.dialog.style.top, '20px');

        // 2) 移動ハンドル上から 100px ドラッグ → 自由移動し、直後の click イベントは四隅移動を発火させない
        h.header.dispatch('pointerdown', { button: 0, isPrimary: true, pointerId: 2, clientX: 795, clientY: 35, target: h.moveButton });
        h.window.dispatch('pointermove', { pointerId: 2, clientX: 695, clientY: 135 });
        assert.equal(h.dialog.classList.contains('is-dragging'), true);
        assert.equal(h.dialog.style.left, '680px');
        assert.equal(h.dialog.style.top, '120px');
        h.window.dispatch('pointerup', { pointerId: 2, clientX: 695, clientY: 135 });

        const clickAfterDrag = h.moveButton.dispatch('click', { target: h.moveButton });
        assert.equal(clickAfterDrag.defaultPrevented, true);
        assert.equal(h.dialog.style.left, '680px');
        assert.equal(h.dialog.style.top, '120px');
        assert.equal(h.announcements.length, 1);

        cleanup();
    });
});

describe('DialogDrag: キーボード操作（WCAG 2.2 SC 2.1.1）', () => {
    it('移動ハンドルボタンの矢印キーで 24px、Shift+矢印キーで 80px 移動し、ビューポート内へクランプして希望座標を更新すること', () => {
        const store = createPositionStore();
        const h = createDragHarness({ viewportWidth: 1000, viewportHeight: 700, dialogWidth: 400, dialogHeight: 260, initialLeft: 20, initialTop: 20 });
        const cleanup = attachDialogDrag({
            dialog: h.dialog,
            handle: h.header,
            moveButton: h.moveButton,
            positionStore: store,
            window: h.window,
            ResizeObserver: h.ResizeObserver,
            announce: h.announce
        });

        // ArrowRight (+24px)
        const eRight = h.moveButton.dispatch('keydown', { key: 'ArrowRight', shiftKey: false });
        assert.equal(eRight.defaultPrevented, true);
        assert.equal(h.dialog.style.left, '44px');
        assert.equal(h.dialog.style.top, '20px');
        assert.deepEqual(store.get(), { left: 44, top: 20 });

        // Shift + ArrowDown (+80px)
        const eShiftDown = h.moveButton.dispatch('keydown', { key: 'ArrowDown', shiftKey: true });
        assert.equal(eShiftDown.defaultPrevented, true);
        assert.equal(h.dialog.style.left, '44px');
        assert.equal(h.dialog.style.top, '100px');

        // Shift + ArrowLeft (-80px -> 0px にクランプ)
        const eShiftLeft = h.moveButton.dispatch('keydown', { key: 'ArrowLeft', shiftKey: true });
        assert.equal(eShiftLeft.defaultPrevented, true);
        assert.equal(h.dialog.style.left, '0px');
        assert.equal(h.dialog.style.top, '100px');

        // ArrowUp (-24px -> 76px)
        const eUp = h.moveButton.dispatch('keydown', { key: 'ArrowUp', shiftKey: false });
        assert.equal(eUp.defaultPrevented, true);
        assert.equal(h.dialog.style.left, '0px');
        assert.equal(h.dialog.style.top, '76px');
        assert.deepEqual(store.get(), { left: 0, top: 76 });

        // 修飾キー（Ctrl / Alt / Meta）併用や矢印以外は横取りしない
        const eCtrlRight = h.moveButton.dispatch('keydown', { key: 'ArrowRight', ctrlKey: true });
        assert.equal(eCtrlRight.defaultPrevented, false);
        assert.equal(h.dialog.style.left, '0px');

        cleanup();
    });

    it('矢印キー連打時はライブリージョン通知をまとめて 1 回だけ通知し、端に達したときは境界到達を伝えること', () => {
        const scheduled = [];
        let nextTimerId = 1;
        const fakeSetTimeout = (fn) => {
            const id = nextTimerId++;
            scheduled.push({ id, fn, cleared: false });
            return id;
        };
        const fakeClearTimeout = (id) => {
            const entry = scheduled.find((item) => item.id === id);
            if (entry) entry.cleared = true;
        };
        const flushTimers = () => {
            for (const item of scheduled.splice(0)) {
                if (!item.cleared) item.fn();
            }
        };

        const h = createDragHarness({ viewportWidth: 1000, viewportHeight: 700, dialogWidth: 400, dialogHeight: 260, initialLeft: 20, initialTop: 20 });
        const cleanup = attachDialogDrag({
            dialog: h.dialog,
            handle: h.header,
            moveButton: h.moveButton,
            window: h.window,
            ResizeObserver: h.ResizeObserver,
            announce: h.announce,
            setTimeout: fakeSetTimeout,
            clearTimeout: fakeClearTimeout
        });

        // 右へ 3 回連打 → 通知は 1 回に集約される
        h.moveButton.dispatch('keydown', { key: 'ArrowRight' });
        h.moveButton.dispatch('keydown', { key: 'ArrowRight' });
        h.moveButton.dispatch('keydown', { key: 'ArrowRight' });
        assert.equal(h.announcements.length, 0);
        flushTimers();
        assert.equal(h.announcements.length, 1);
        assert.equal(h.announcements[0], 'ダイアログを右へ移動しました');

        // 左端（0px）まで戻したあと、さらに左を押すと境界到達を通知する
        h.moveButton.dispatch('keydown', { key: 'ArrowLeft', shiftKey: true });
        h.moveButton.dispatch('keydown', { key: 'ArrowLeft', shiftKey: true });
        flushTimers();
        assert.equal(h.dialog.style.left, '0px');
        assert.equal(h.announcements[1], 'ダイアログが左端に達しました');

        cleanup();
    });
});

describe('DialogDrag: ドラッグ中割り込み（Escape / pointercancel / blur）とクリーンアップ', () => {
    it('ドラッグ中に Escape を押すとイベントを消費してドラッグ開始前の位置と希望座標へ戻し、ドロップ後の Escape は横取りしないこと', () => {
        const store = createPositionStore();
        store.set({ left: 100, top: 80 });
        const h = createDragHarness({ viewportWidth: 1200, viewportHeight: 800, dialogWidth: 400, dialogHeight: 260, initialLeft: 20, initialTop: 20 });
        const cleanup = attachDialogDrag({
            dialog: h.dialog,
            handle: h.header,
            moveButton: h.moveButton,
            positionStore: store,
            window: h.window,
            ResizeObserver: h.ResizeObserver
        });

        assert.equal(h.dialog.style.left, '100px');
        assert.equal(h.dialog.style.top, '80px');

        // ドラッグ開始して (350, 280) へ移動中に Escape
        h.header.dispatch('pointerdown', { button: 0, isPrimary: true, pointerId: 1, clientX: 150, clientY: 100, target: h.header });
        h.window.dispatch('pointermove', { pointerId: 1, clientX: 400, clientY: 300 });
        assert.equal(h.dialog.style.left, '350px');
        assert.equal(h.dialog.style.top, '280px');

        const escDuringDrag = h.window.dispatch('keydown', { key: 'Escape' }, 'capture');
        assert.equal(escDuringDrag.defaultPrevented, true);
        assert.equal(escDuringDrag.propagationStopped, true);
        assert.equal(h.dialog.classList.contains('is-dragging'), false);
        assert.equal(h.dialog.style.left, '100px');
        assert.equal(h.dialog.style.top, '80px');
        assert.deepEqual(store.get(), { left: 100, top: 80 });

        // キャンセル後の Escape は横取りしない（ダイアログクローズ側へ通す）
        const escAfterCancel = h.window.dispatch('keydown', { key: 'Escape' }, 'capture');
        assert.equal(escAfterCancel.defaultPrevented, false);
        assert.equal(escAfterCancel.propagationStopped, false);

        cleanup();
    });

    it('未配置の初回ドラッグ中に pointercancel が起きると元のインライン未指定状態へ戻り、希望座標も未設定のままであること', () => {
        const store = createPositionStore();
        const h = createDragHarness({ viewportWidth: 1200, viewportHeight: 800, dialogWidth: 400, dialogHeight: 260, initialLeft: 20, initialTop: 20 });
        const cleanup = attachDialogDrag({
            dialog: h.dialog,
            handle: h.header,
            moveButton: h.moveButton,
            positionStore: store,
            window: h.window,
            ResizeObserver: h.ResizeObserver
        });

        h.header.dispatch('pointerdown', { button: 0, isPrimary: true, pointerId: 1, clientX: 100, clientY: 40, target: h.header });
        h.window.dispatch('pointermove', { pointerId: 1, clientX: 300, clientY: 200 });
        assert.equal(h.dialog.style.left, '220px');

        h.window.dispatch('pointercancel', { pointerId: 1 });
        assert.equal(h.dialog.classList.contains('is-dragging'), false);
        assert.equal(h.dialog.style.left, '');
        assert.equal(h.dialog.style.top, '');
        assert.equal(store.get(), null);

        cleanup();
    });

    it('ドラッグ中に window の blur が起きると現在のクランプ位置で安全に終了し、状態とリスナーを解放すること', () => {
        const store = createPositionStore();
        const h = createDragHarness({ viewportWidth: 1200, viewportHeight: 800, dialogWidth: 400, dialogHeight: 260, initialLeft: 20, initialTop: 20 });
        const cleanup = attachDialogDrag({
            dialog: h.dialog,
            handle: h.header,
            moveButton: h.moveButton,
            positionStore: store,
            window: h.window,
            ResizeObserver: h.ResizeObserver
        });

        h.header.dispatch('pointerdown', { button: 0, isPrimary: true, pointerId: 1, clientX: 100, clientY: 40, target: h.header });
        h.window.dispatch('pointermove', { pointerId: 1, clientX: 300, clientY: 240 });
        assert.equal(h.dialog.style.left, '220px');
        assert.equal(h.dialog.style.top, '220px');

        h.window.dispatch('blur');
        assert.equal(h.dialog.classList.contains('is-dragging'), false);
        assert.equal(h.dialog.style.left, '220px');
        assert.equal(h.dialog.style.top, '220px');
        assert.deepEqual(store.get(), { left: 220, top: 220 });

        // blur 後の pointermove には追従しない
        h.window.dispatch('pointermove', { pointerId: 1, clientX: 500, clientY: 400 });
        assert.equal(h.dialog.style.left, '220px');

        cleanup();
    });

    it('cleanup() 呼び出し後はすべてのリスナーと ResizeObserver が解放されること', () => {
        const h = createDragHarness();
        const cleanup = attachDialogDrag({
            dialog: h.dialog,
            handle: h.header,
            moveButton: h.moveButton,
            window: h.window,
            ResizeObserver: h.ResizeObserver
        });

        // ドラッグ中に cleanup してもリークしないこと
        h.header.dispatch('pointerdown', { button: 0, isPrimary: true, pointerId: 1, clientX: 100, clientY: 40, target: h.header });
        cleanup();

        assert.equal(h.dialog.classList.contains('is-dragging'), false);
        assert.equal(h.header.listenerCount(), 0);
        assert.equal(h.moveButton.listenerCount(), 0);
        assert.equal(h.window.listenerCount(), 0);
        assert.equal(h.resizeObservers.length, 1);
        assert.equal(h.resizeObservers[0].disconnected, true);
    });
});
