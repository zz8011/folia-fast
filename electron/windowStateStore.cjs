'use strict';

// electron/windowStateStore.cjs：主窗口的位置和最大化状态——读回存下来的边界（落在屏幕外就挪回主屏）、防抖落盘，以及 Windows 透明全屏的记录。

// 窗口最后一次移动或缩放之后，等这么久才把边界写进设置。
const WINDOW_STATE_SAVE_DEBOUNCE_MS = 300;
const DEFAULT_WINDOW_BOUNDS = {
    width: 1200,
    height: 800,
};

function createWindowStateStore(deps) {
    const { store, screen, isX11WallpaperMode, isX11WallpaperWindow } = deps;
    let pendingWindowStateSave = null;
    let windowStateSaveTimer = null;

    function getStoredWindowState() {
        const storedBounds = store.get('WINDOW_BOUNDS');
        const storedMaximized = store.get('WINDOW_IS_MAXIMIZED');

        return {
            bounds:
                storedBounds &&
                    typeof storedBounds.width === 'number' &&
                    typeof storedBounds.height === 'number'
                    ? storedBounds
                    : DEFAULT_WINDOW_BOUNDS,
            isMaximized: Boolean(storedMaximized),
        };
    }

    function ensureWindowBoundsVisible(bounds) {
        if (typeof bounds.x !== 'number' || typeof bounds.y !== 'number') {
            return bounds;
        }

        const displays = screen.getAllDisplays();

        if (!displays.length) {
            return bounds;
        }

        const visibleDisplay = displays.find(({ workArea }) => {
            const horizontalOverlap =
                Math.min(bounds.x + bounds.width, workArea.x + workArea.width) - Math.max(bounds.x, workArea.x);
            const verticalOverlap =
                Math.min(bounds.y + bounds.height, workArea.y + workArea.height) - Math.max(bounds.y, workArea.y);

            return horizontalOverlap > 0 && verticalOverlap > 0;
        });

        if (visibleDisplay) {
            return bounds;
        }

        const primaryWorkArea = screen.getPrimaryDisplay().workArea;

        return {
            width: Math.min(bounds.width, primaryWorkArea.width),
            height: Math.min(bounds.height, primaryWorkArea.height),
            x: primaryWorkArea.x + Math.max(0, Math.floor((primaryWorkArea.width - Math.min(bounds.width, primaryWorkArea.width)) / 2)),
            y: primaryWorkArea.y + Math.max(0, Math.floor((primaryWorkArea.height - Math.min(bounds.height, primaryWorkArea.height)) / 2)),
        };
    }

    function persistWindowStateSnapshot(snapshot) {
        if (!snapshot) {
            return;
        }

        const nextState = {
            WINDOW_IS_MAXIMIZED: snapshot.isMaximized,
        };

        if (!snapshot.isMaximized && snapshot.bounds) {
            nextState.WINDOW_BOUNDS = snapshot.bounds;
        }

        store.set(nextState);
    }

    function clearWindowStateSaveTimer() {
        if (windowStateSaveTimer) {
            clearTimeout(windowStateSaveTimer);
            windowStateSaveTimer = null;
        }
    }

    function saveWindowState(win, options = {}) {
        // A wallpaper window's geometry is dictated by the display; persisting it would clobber the
        // bounds a normal window restores to after leaving wallpaper mode (same reason as the X11
        // guards — the Windows wallpaper path just has no separate window set to check against).
        if (!win || win.isDestroyed() || isX11WallpaperMode() || isX11WallpaperWindow(win) || win.__wallpaperGeometry === true || win.__transparentFullscreen === true) {
            return;
        }

        const isMaximized = win.isMaximized();
        const snapshot = {
            isMaximized,
            bounds: isMaximized ? null : win.getBounds(),
        };

        if (options.deferred) {
            pendingWindowStateSave = snapshot;
            clearWindowStateSaveTimer();
            windowStateSaveTimer = setTimeout(() => {
                persistWindowStateSnapshot(pendingWindowStateSave);
                pendingWindowStateSave = null;
                windowStateSaveTimer = null;
            }, WINDOW_STATE_SAVE_DEBOUNCE_MS);
            return;
        }

        pendingWindowStateSave = null;
        clearWindowStateSaveTimer();
        persistWindowStateSnapshot(snapshot);
    }

    // Electron sizes Windows transparent windows to the display without updating isFullScreen().
    // Track that path per window so F11 can restore its original bounds on the next press.
    function isMainWindowFullscreen(win) {
        return win.__transparentFullscreen === true || win.isFullScreen();
    }

    function setMainWindowFullscreen(win, fullscreen) {
        if (process.platform === 'win32' && win.__wallpaperWindowTransparent === true) {
            if (isMainWindowFullscreen(win) === fullscreen) {
                return;
            }
            if (fullscreen) {
                saveWindowState(win);
                win.__transparentFullscreenRestoreBounds = win.getBounds();
            }
            win.__transparentFullscreen = fullscreen;
        }
        win.setFullScreen(fullscreen);
    }

    return {
        getStoredWindowState,
        ensureWindowBoundsVisible,
        saveWindowState,
        isMainWindowFullscreen,
        setMainWindowFullscreen,
    };
}

module.exports = { createWindowStateStore, WINDOW_STATE_SAVE_DEBOUNCE_MS };

