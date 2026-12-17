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
    const DEFAULT_DRAG_THRESHOLD_PX = 4;
    const DEFAULT_STEP_PX = 24;
    const DEFAULT_LARGE_STEP_PX = 80;
    const DEFAULT_ANNOUNCE_DEBOUNCE_MS = 300;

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
     * @param {number} dialogWidth
     * @param {number} dialogHeight
     * @param {number} viewportWidth
     * @param {number} viewportHeight
     * @returns {{ left: number, top: number }}
     */
    function clampToViewport(left, top, dialogWidth, dialogHeight, viewportWidth, viewportHeight) {
        const maxLeft = Math.max(0, viewportWidth - dialogWidth);
        const maxTop = Math.max(0, viewportHeight - dialogHeight);
        return {
            left: Math.round(Math.max(0, Math.min(left, maxLeft))),
            top: Math.round(Math.max(0, Math.min(top, maxTop)))
        };
    }

    /**
     * ダイアログへドラッグ移動・クランプ機能をアタッチする
     * @param {object} options
     * @param {HTMLElement} options.dialog
     * @param {HTMLElement} options.handle
     * @param {HTMLElement|null} [options.moveButton]
     * @param {{ get: Function, set: Function }} [options.positionStore]
     * @param {Window} [options.window]
     * @returns {Function} cleanup
     */
    function attachDialogDrag(options = {}) {
        const { dialog, handle, moveButton = null } = options;
        if (!dialog || !handle) return () => {};

        const win = options.window || (typeof window !== 'undefined' ? window : null);
        if (!win) return () => {};

        const store = options.positionStore || createPositionStore();
        const announce = typeof options.announce === 'function' ? options.announce : null;
        const marginPx = Number.isFinite(options.marginPx) ? options.marginPx : DEFAULT_MARGIN_PX;
        const dragThresholdPx = Number.isFinite(options.dragThresholdPx) ? options.dragThresholdPx : DEFAULT_DRAG_THRESHOLD_PX;
        const stepPx = Number.isFinite(options.stepPx) ? options.stepPx : DEFAULT_STEP_PX;
        const largeStepPx = Number.isFinite(options.largeStepPx) ? options.largeStepPx : DEFAULT_LARGE_STEP_PX;
        const announceDebounceMs = Number.isFinite(options.announceDebounceMs) ? options.announceDebounceMs : DEFAULT_ANNOUNCE_DEBOUNCE_MS;
        const scheduleTimeout = options.setTimeout || (typeof setTimeout === 'function' ? setTimeout : null);
        const cancelTimeout = options.clearTimeout || (typeof clearTimeout === 'function' ? clearTimeout : null);
        const ResizeObserverCtor = options.ResizeObserver !== undefined
            ? options.ResizeObserver
            : (typeof ResizeObserver !== 'undefined' ? ResizeObserver : null);

        let disposed = false;
        let dragSession = null;
        let resizeObserver = null;
        let suppressNextClick = false;
        let pendingAnnounceTimer = null;

        function getRect() {
            const rect = dialog.getBoundingClientRect();
            return {
                left: Number.isFinite(rect.left) ? rect.left : 0,
                top: Number.isFinite(rect.top) ? rect.top : 0,
                width: Number.isFinite(rect.width) ? rect.width : 0,
                height: Number.isFinite(rect.height) ? rect.height : 0
            };
        }

        function getViewport() {
            return {
                width: Number.isFinite(win.innerWidth) ? win.innerWidth : 0,
                height: Number.isFinite(win.innerHeight) ? win.innerHeight : 0
            };
        }

        function applyPosition(left, top) {
            const rect = getRect();
            const viewport = getViewport();
            const clamped = clampToViewport(left, top, rect.width, rect.height, viewport.width, viewport.height);
            dialog.style.left = `${clamped.left}px`;
            dialog.style.top = `${clamped.top}px`;
            return clamped;
        }

        function tryCapture(pointerId) {
            if (typeof handle.setPointerCapture !== 'function') return;
            try {
                handle.setPointerCapture(pointerId);
            } catch {
                // テスト等の合成イベントでは pointerId が未登録で例外になるため無視する
            }
        }

        function tryReleaseCapture(pointerId) {
            if (typeof handle.releasePointerCapture !== 'function') return;
            try {
                if (typeof handle.hasPointerCapture !== 'function' || handle.hasPointerCapture(pointerId)) {
                    handle.releasePointerCapture(pointerId);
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
                const clamped = clampToViewport(corner.left, corner.top, rect.width, rect.height, viewport.width, viewport.height);
                return { key: corner.key, label: corner.label, left: clamped.left, top: clamped.top };
            });
        }

        function cycleToNextCorner() {
            const rect = getRect();
            const viewport = getViewport();
            const corners = getCornerPositions(rect, viewport);

            let nearestIndex = 0;
            let nearestDistSq = Infinity;
            for (let i = 0; i < corners.length; i += 1) {
                const dx = rect.left - corners[i].left;
                const dy = rect.top - corners[i].top;
                const distSq = dx * dx + dy * dy;
                if (distSq < nearestDistSq) {
                    nearestDistSq = distSq;
                    nearestIndex = i;
                }
            }

            const nextCorner = corners[(nearestIndex + 1) % corners.length];
            const clamped = applyPosition(nextCorner.left, nextCorner.top);
            store.set(clamped);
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
                    suppressNextClick = true;
                }
            }

            if (mode.revert) {
                dialog.style.left = session.initialInlineLeft;
                dialog.style.top = session.initialInlineTop;
                store.set(session.initialPreferred);
            } else if (mode.commit && session.activated && session.lastClamped) {
                store.set(session.lastClamped);
            }
        }

        function handlePointerMove(event) {
            if (!dragSession || event.pointerId !== dragSession.pointerId) return;

            if (!dragSession.activated) {
                const dx = event.clientX - dragSession.startX;
                const dy = event.clientY - dragSession.startY;
                if (Math.hypot(dx, dy) < dragThresholdPx) return;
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
            if (interactive && interactive !== moveButton && interactive !== handle) return;

            suppressNextClick = false;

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
            if (!scheduleTimeout || announceDebounceMs <= 0) {
                announce(message);
                return;
            }
            pendingAnnounceTimer = scheduleTimeout(() => {
                pendingAnnounceTimer = null;
                if (!disposed) announce(message);
            }, announceDebounceMs);
        }

        function handleMoveButtonClick(event) {
            if (disposed) return;
            if (suppressNextClick) {
                suppressNextClick = false;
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
                suppressNextClick = false;
                return;
            }

            const move = ARROW_MOVES[event.key];
            if (!move) return;

            if (typeof event.preventDefault === 'function') {
                event.preventDefault();
            }

            const step = event.shiftKey ? largeStepPx : stepPx;
            const rect = getRect();
            const viewport = getViewport();
            const maxLeft = Math.max(0, Math.round(viewport.width - rect.width));
            const maxTop = Math.max(0, Math.round(viewport.height - rect.height));
            const targetLeft = rect.left + move.dx * step;
            const targetTop = rect.top + move.dy * step;
            const clamped = applyPosition(targetLeft, targetTop);
            store.set(clamped);

            const hitEdge = (move.dx < 0 && clamped.left <= 0)
                || (move.dx > 0 && clamped.left >= maxLeft)
                || (move.dy < 0 && clamped.top <= 0)
                || (move.dy > 0 && clamped.top >= maxTop);
            const message = hitEdge
                ? `ダイアログが${move.edgeLabel}に達しました`
                : `ダイアログを${move.moveLabel}へ移動しました`;
            scheduleAnnounce(message);
        }

        function reclampFromStore() {
            if (disposed || dragSession) return;
            if (dialog.isConnected === false) {
                cleanup();
                return;
            }
            const preferred = store.get();
            if (!preferred) return;
            applyPosition(preferred.left, preferred.top);
        }

        function handleWindowResize() {
            reclampFromStore();
        }

        const initialPreferred = store.get();
        if (initialPreferred) {
            applyPosition(initialPreferred.left, initialPreferred.top);
        }

        handle.addEventListener('pointerdown', handlePointerDown);
        if (moveButton) {
            moveButton.addEventListener('click', handleMoveButtonClick);
            moveButton.addEventListener('keydown', handleMoveButtonKeyDown);
        }
        win.addEventListener('resize', handleWindowResize);

        if (typeof ResizeObserverCtor === 'function') {
            resizeObserver = new ResizeObserverCtor(() => {
                reclampFromStore();
            });
            resizeObserver.observe(dialog);
        }

        function cleanup() {
            if (disposed) return;
            disposed = true;
            clearPendingAnnounce();
            endDrag();
            handle.removeEventListener('pointerdown', handlePointerDown);
            if (moveButton) {
                moveButton.removeEventListener('click', handleMoveButtonClick);
                moveButton.removeEventListener('keydown', handleMoveButtonKeyDown);
            }
            win.removeEventListener('resize', handleWindowResize);
            if (resizeObserver) {
                resizeObserver.disconnect();
                resizeObserver = null;
            }
        }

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
