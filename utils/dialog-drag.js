// utils/dialog-drag.js

/**
 * @fileoverview Alt Text 生成結果ダイアログのドラッグ移動・クランプ・代替操作を制御するユーティリティ
 *
 * Content Script から classic script として注入されるため、
 * グローバル公開（AltAssistantDialogDrag）と CommonJS の二方式で提供する。
 */

(function initDialogDrag(globalScope) {
    'use strict';

    const DRAGGING_CLASS = 'is-dragging';
    const INTERACTIVE_SELECTOR = 'button, input, select, textarea, a';
    const DEFAULT_MARGIN_PX = 20;
    const DRAG_THRESHOLD_PX = 4;
    const STEP_PX = 24;
    const LARGE_STEP_PX = 80;
    const ANNOUNCE_DEBOUNCE_MS = 300;

    const CORNER_SPECS = Object.freeze([
        { key: 'top-left', label: '左上' },
        { key: 'top-right', label: '右上' },
        { key: 'bottom-right', label: '右下' },
        { key: 'bottom-left', label: '左下' }
    ]);

    const ARROW_MOVES = Object.freeze({
        ArrowUp: { dx: 0, dy: -1, moveLabel: '上', edgeLabel: '上端' },
        ArrowDown: { dx: 0, dy: 1, moveLabel: '下', edgeLabel: '下端' },
        ArrowLeft: { dx: -1, dy: 0, moveLabel: '左', edgeLabel: '左端' },
        ArrowRight: { dx: 1, dy: 0, moveLabel: '右', edgeLabel: '右端' }
    });

    /**
     * 同一ページ内（リロード前）の希望座標を保持するストアを生成する
     * @returns {{ get: () => ({ left: number, top: number } | null), set: (pos: { left: number, top: number } | null) => void }}
     */
    function createPositionStore() {
        let preferred = null;
        return {
            get() {
                return preferred ? { left: preferred.left, top: preferred.top } : null;
            },
            set(pos) {
                if (!pos || !Number.isFinite(pos.left) || !Number.isFinite(pos.top)) {
                    preferred = null;
                    return;
                }
                preferred = { left: pos.left, top: pos.top };
            }
        };
    }

    /**
     * ダイアログ全体がビューポート四辺 0px 内側に収まるようクランプする
     * ビューポートよりダイアログが大きい軸は 0px（上端・左端）を優先する
     * @param {number} left
     * @param {number} top
     * @param {{ width: number, height: number }} size
     * @param {{ width: number, height: number }} viewport
     * @returns {{ left: number, top: number, maxLeft: number, maxTop: number }}
     */
    function clampToViewport(left, top, size, viewport) {
        const maxLeft = Math.round(Math.max(0, viewport.width - size.width));
        const maxTop = Math.round(Math.max(0, viewport.height - size.height));
        return {
            left: Math.round(Math.max(0, Math.min(left, maxLeft))),
            top: Math.round(Math.max(0, Math.min(top, maxTop))),
            maxLeft,
            maxTop
        };
    }

    /**
     * ダイアログへドラッグ移動・クランプ・四隅循環・キーボード移動をアタッチする
     * @param {object} options
     * @param {HTMLElement} options.dialog - 移動対象のダイアログ要素
     * @param {HTMLElement} options.dragArea - ドラッグ開始を受け付けるヘッダー領域
     * @param {HTMLElement|null} [options.moveButton] - 単一ポインタ・キーボード操作用の移動ハンドルボタン
     * @param {{ get: Function, set: Function }} [options.positionStore] - 同一ページ内の希望座標ストア
     * @param {Function} [options.announce] - スクリーンリーダー向けライブリージョン通知関数
     * @param {number} [options.marginPx=20] - 四隅移動時の基準余白（1.25rem 相当）
     * @param {Window} [options.window] - 対象ウィンドウ（テスト用 DI）
     * @param {Function|null} [options.ResizeObserver] - ResizeObserver コンストラクタ（テスト用 DI）
     * @param {Function} [options.setTimeout] - タイマー登録関数（テスト用 DI）
     * @param {Function} [options.clearTimeout] - タイマー解除関数（テスト用 DI）
     * @returns {Function & { reclamp: () => void }} cleanup - 解除関数（reclamp() で同期再クランプ可能）
     */
    function attachDialogDrag(options = {}) {
        const { dialog, dragArea, moveButton = null } = options;
        if (!dialog || !dragArea) return () => {};

        const win = options.window || (typeof window !== 'undefined' ? window : null);
        if (!win) return () => {};

        const store = options.positionStore || createPositionStore();
        const announce = typeof options.announce === 'function' ? options.announce : null;
        const marginPx = Number.isFinite(options.marginPx) ? options.marginPx : DEFAULT_MARGIN_PX;
        const scheduleTimeout = options.setTimeout || (typeof setTimeout === 'function' ? setTimeout : null);
        const cancelTimeout = options.clearTimeout || (typeof clearTimeout === 'function' ? clearTimeout : null);
        const ResizeObserverCtor = options.ResizeObserver !== undefined
            ? options.ResizeObserver
            : (typeof ResizeObserver !== 'undefined' ? ResizeObserver : null);

        let disposed = false;
        let dragSession = null;
        let resizeObserver = null;
        let suppressNextClick = false;
        let suppressClickTimer = null;
        let pendingAnnounceTimer = null;

        function getRect() {
            const rect = dialog.getBoundingClientRect();
            const layoutWidth = Number.isFinite(dialog.offsetWidth) && dialog.offsetWidth > 0
                ? dialog.offsetWidth
                : (Number.isFinite(rect.width) ? rect.width : 0);
            const layoutHeight = Number.isFinite(dialog.offsetHeight) && dialog.offsetHeight > 0
                ? dialog.offsetHeight
                : (Number.isFinite(rect.height) ? rect.height : 0);
            return {
                left: Number.isFinite(rect.left) ? rect.left : 0,
                top: Number.isFinite(rect.top) ? rect.top : 0,
                width: layoutWidth,
                height: layoutHeight
            };
        }

        function getViewport() {
            const docEl = win.document && win.document.documentElement;
            const width = docEl && Number.isFinite(docEl.clientWidth) && docEl.clientWidth > 0
                ? docEl.clientWidth
                : (Number.isFinite(win.innerWidth) ? win.innerWidth : 0);
            const height = docEl && Number.isFinite(docEl.clientHeight) && docEl.clientHeight > 0
                ? docEl.clientHeight
                : (Number.isFinite(win.innerHeight) ? win.innerHeight : 0);
            return { width, height };
        }

        function applyPosition(left, top) {
            const rect = getRect();
            const viewport = getViewport();
            const clamped = clampToViewport(left, top, rect, viewport);
            dialog.style.right = 'auto';
            dialog.style.bottom = 'auto';
            dialog.style.left = `${clamped.left}px`;
            dialog.style.top = `${clamped.top}px`;
            return clamped;
        }

        function clearSuppressClickState() {
            suppressNextClick = false;
            if (suppressClickTimer !== null && cancelTimeout) {
                cancelTimeout(suppressClickTimer);
            }
            suppressClickTimer = null;
        }

        function armSuppressNextClick() {
            clearSuppressClickState();
            suppressNextClick = true;
            if (scheduleTimeout) {
                suppressClickTimer = scheduleTimeout(() => {
                    suppressClickTimer = null;
                    suppressNextClick = false;
                }, 0);
            }
        }

        function tryCapture(pointerId) {
            if (typeof dragArea.setPointerCapture !== 'function') return;
            try {
                dragArea.setPointerCapture(pointerId);
            } catch {
                // テスト等の合成イベントでは pointerId が未登録で例外になるため無視する
            }
        }

        function tryReleaseCapture(pointerId) {
            if (typeof dragArea.releasePointerCapture !== 'function') return;
            try {
                if (typeof dragArea.hasPointerCapture !== 'function' || dragArea.hasPointerCapture(pointerId)) {
                    dragArea.releasePointerCapture(pointerId);
                }
            } catch {
                // すでに解放済みの場合は無視する
            }
        }

        function getCornerPositions(rect, viewport) {
            const raw = [
                { ...CORNER_SPECS[0], left: marginPx, top: marginPx },
                { ...CORNER_SPECS[1], left: viewport.width - rect.width - marginPx, top: marginPx },
                { ...CORNER_SPECS[2], left: viewport.width - rect.width - marginPx, top: viewport.height - rect.height - marginPx },
                { ...CORNER_SPECS[3], left: marginPx, top: viewport.height - rect.height - marginPx }
            ];
            return raw.map((corner) => {
                const clamped = clampToViewport(corner.left, corner.top, rect, viewport);
                return { key: corner.key, label: corner.label, left: clamped.left, top: clamped.top };
            });
        }

        function cycleToNextCorner() {
            const rect = getRect();
            const viewport = getViewport();
            const corners = getCornerPositions(rect, viewport);
            const currentLeft = Math.round(rect.left);
            const currentTop = Math.round(rect.top);

            let nearestIndex = 0;
            let nearestDistSq = Infinity;
            for (let i = 0; i < corners.length; i += 1) {
                const dx = currentLeft - corners[i].left;
                const dy = currentTop - corners[i].top;
                const distSq = dx * dx + dy * dy;
                if (distSq < nearestDistSq) {
                    nearestDistSq = distSq;
                    nearestIndex = i;
                }
            }

            // 狭幅・狭高で隣接する隅が同一座標に縮退した場合は、現在位置と異なる最初の隅へ進める
            let nextCorner = null;
            for (let offset = 1; offset <= corners.length; offset += 1) {
                const candidate = corners[(nearestIndex + offset) % corners.length];
                if (candidate.left !== currentLeft || candidate.top !== currentTop) {
                    nextCorner = candidate;
                    break;
                }
            }

            if (!nextCorner) return;

            const clamped = applyPosition(nextCorner.left, nextCorner.top);
            store.set({ left: clamped.left, top: clamped.top });
            if (announce) {
                announce(`ダイアログを${nextCorner.label}に移動しました`);
            }
        }

        function endDrag(mode = {}) {
            if (!dragSession) return;
            const session = dragSession;
            dragSession = null;

            win.removeEventListener('pointermove', handlePointerMove);
            win.removeEventListener('pointerup', handlePointerUp);
            win.removeEventListener('pointercancel', handlePointerCancel);
            win.removeEventListener('blur', handleWindowBlur);
            win.removeEventListener('keydown', handleDragKeyDown, true);

            if (session.activated) {
                dialog.classList.remove(DRAGGING_CLASS);
                tryReleaseCapture(session.pointerId);
                if (session.fromMoveButton) {
                    armSuppressNextClick();
                }
            }

            if (mode.revert) {
                dialog.style.left = session.initialInlineLeft;
                dialog.style.top = session.initialInlineTop;
                dialog.style.right = session.initialInlineRight;
                dialog.style.bottom = session.initialInlineBottom;
                store.set(session.initialPreferred);
            } else if (mode.commit && session.activated && session.lastClamped) {
                store.set({ left: session.lastClamped.left, top: session.lastClamped.top });
            }
        }

        function handlePointerMove(event) {
            if (!dragSession || event.pointerId !== dragSession.pointerId) return;

            if (!dragSession.activated) {
                const dx = event.clientX - dragSession.startX;
                const dy = event.clientY - dragSession.startY;
                if (Math.hypot(dx, dy) < DRAG_THRESHOLD_PX) return;
                dragSession.activated = true;
                dialog.classList.add(DRAGGING_CLASS);
                tryCapture(dragSession.pointerId);
            }

            const nextLeft = event.clientX - dragSession.offsetX;
            const nextTop = event.clientY - dragSession.offsetY;
            dragSession.lastClamped = applyPosition(nextLeft, nextTop);
        }

        function handlePointerUp(event) {
            if (!dragSession || event.pointerId !== dragSession.pointerId) return;
            endDrag({ commit: true });
        }

        function handlePointerCancel(event) {
            if (!dragSession || event.pointerId !== dragSession.pointerId) return;
            endDrag({ revert: true });
        }

        function handleWindowBlur() {
            if (!dragSession) return;
            endDrag({ commit: true });
        }

        function handleDragKeyDown(event) {
            if (!dragSession || !dragSession.activated) return;
            if (event.key !== 'Escape' || event.isComposing) return;

            if (typeof event.preventDefault === 'function') event.preventDefault();
            if (typeof event.stopImmediatePropagation === 'function') {
                event.stopImmediatePropagation();
            } else if (typeof event.stopPropagation === 'function') {
                event.stopPropagation();
            }
            endDrag({ revert: true });
        }

        function handlePointerDown(event) {
            if (disposed || dragSession) return;
            if (event.isPrimary === false || event.button !== 0) return;

            const target = event.target;
            const interactive = target && typeof target.closest === 'function'
                ? target.closest(INTERACTIVE_SELECTOR)
                : null;
            if (interactive && interactive !== moveButton && interactive !== dragArea) return;

            clearSuppressClickState();

            const fromMoveButton = Boolean(moveButton && interactive === moveButton);
            const rect = getRect();
            dragSession = {
                pointerId: event.pointerId,
                startX: event.clientX,
                startY: event.clientY,
                offsetX: event.clientX - rect.left,
                offsetY: event.clientY - rect.top,
                fromMoveButton,
                activated: !fromMoveButton,
                initialInlineLeft: dialog.style.left || '',
                initialInlineTop: dialog.style.top || '',
                initialInlineRight: dialog.style.right || '',
                initialInlineBottom: dialog.style.bottom || '',
                initialPreferred: store.get(),
                lastClamped: null
            };

            if (dragSession.activated) {
                dialog.classList.add(DRAGGING_CLASS);
                tryCapture(event.pointerId);
            }
            win.addEventListener('pointermove', handlePointerMove);
            win.addEventListener('pointerup', handlePointerUp);
            win.addEventListener('pointercancel', handlePointerCancel);
            win.addEventListener('blur', handleWindowBlur);
            win.addEventListener('keydown', handleDragKeyDown, true);
        }

        function clearPendingAnnounce() {
            if (pendingAnnounceTimer !== null && cancelTimeout) {
                cancelTimeout(pendingAnnounceTimer);
            }
            pendingAnnounceTimer = null;
        }

        function scheduleAnnounce(message) {
            if (!announce) return;
            clearPendingAnnounce();
            if (!scheduleTimeout) {
                announce(message);
                return;
            }
            pendingAnnounceTimer = scheduleTimeout(() => {
                pendingAnnounceTimer = null;
                if (!disposed) announce(message);
            }, ANNOUNCE_DEBOUNCE_MS);
        }

        function handleMoveButtonClick(event) {
            if (disposed) return;
            if (suppressNextClick) {
                clearSuppressClickState();
                if (event && typeof event.preventDefault === 'function') {
                    event.preventDefault();
                }
                return;
            }
            clearPendingAnnounce();
            cycleToNextCorner();
        }

        function handleMoveButtonKeyDown(event) {
            if (disposed || dragSession) return;
            if (event.isComposing || event.ctrlKey || event.metaKey || event.altKey) return;

            if (event.key === 'Enter' || event.key === ' ') {
                clearSuppressClickState();
                return;
            }

            const move = ARROW_MOVES[event.key];
            if (!move) return;

            if (typeof event.preventDefault === 'function') {
                event.preventDefault();
            }

            const step = event.shiftKey ? LARGE_STEP_PX : STEP_PX;
            const rect = getRect();
            const targetLeft = rect.left + move.dx * step;
            const targetTop = rect.top + move.dy * step;
            const clamped = applyPosition(targetLeft, targetTop);
            store.set({ left: clamped.left, top: clamped.top });

            const hitEdge = (move.dx < 0 && clamped.left <= 0)
                || (move.dx > 0 && clamped.left >= clamped.maxLeft)
                || (move.dy < 0 && clamped.top <= 0)
                || (move.dy > 0 && clamped.top >= clamped.maxTop);
            const message = hitEdge
                ? `ダイアログが${move.edgeLabel}に達しました`
                : `ダイアログを${move.moveLabel}へ移動しました`;
            scheduleAnnounce(message);
        }

        function reclampPosition() {
            if (disposed || dragSession) return;
            if (dialog.isConnected === false) {
                cleanup();
                return;
            }
            const preferred = store.get();
            if (preferred) {
                applyPosition(preferred.left, preferred.top);
                return;
            }
            // 未移動ダイアログでも狭小ビューポート・縮小リサイズ・チャット伸長ではみ出した場合のみ画面内へ収める
            const rect = getRect();
            const viewport = getViewport();
            const overflows = rect.left < 0
                || rect.top < 0
                || rect.left + rect.width > viewport.width
                || rect.top + rect.height > viewport.height;
            if (overflows) {
                applyPosition(rect.left, rect.top);
            }
        }

        reclampPosition();

        dragArea.addEventListener('pointerdown', handlePointerDown);
        if (moveButton) {
            moveButton.addEventListener('click', handleMoveButtonClick);
            moveButton.addEventListener('keydown', handleMoveButtonKeyDown);
        }
        win.addEventListener('resize', reclampPosition);

        if (typeof ResizeObserverCtor === 'function') {
            resizeObserver = new ResizeObserverCtor(reclampPosition);
            resizeObserver.observe(dialog);
        }

        function cleanup() {
            if (disposed) return;
            disposed = true;
            clearPendingAnnounce();
            clearSuppressClickState();
            endDrag();
            dragArea.removeEventListener('pointerdown', handlePointerDown);
            if (moveButton) {
                moveButton.removeEventListener('click', handleMoveButtonClick);
                moveButton.removeEventListener('keydown', handleMoveButtonKeyDown);
            }
            win.removeEventListener('resize', reclampPosition);
            if (resizeObserver) {
                resizeObserver.disconnect();
                resizeObserver = null;
            }
        }

        cleanup.reclamp = reclampPosition;
        return cleanup;
    }

    const api = {
        createPositionStore,
        attachDialogDrag
    };

    if (typeof module !== 'undefined' && module.exports) {
        module.exports = api;
    }
    if (globalScope && typeof globalScope === 'object') {
        globalScope.AltAssistantDialogDrag = api;
    }
})(typeof globalThis !== 'undefined' ? globalThis : (typeof window !== 'undefined' ? window : this));
