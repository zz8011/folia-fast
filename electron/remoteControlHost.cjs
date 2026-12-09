'use strict';

const {
    REMOTE_CONTROL_HIDE_TITLEBAR_SETTING_KEY,
    REMOTE_CONTROL_CLICK_THROUGH_SETTING_KEY,
    REMOTE_CONTROL_EXPAND_COVER_SETTING_KEY,
    REMOTE_CONTROL_TEXT_SHADE_SETTING_KEY,
    REMOTE_CONTROL_WINDOW_POSITION_SETTING_KEY,
    readRemoteControlWindowSettings,
    applyRemoteControlMouseIgnore,
} = require('./remoteControlWindowSettings.cjs');
const {
    getInitialRemoteControlWindowPosition,
    isPointOverRemoteControlStrip,
    clampRemoteControlWindowX,
    resolveRemoteControlWindowPosition,
    getRemoteControlQueueExpansion,
    getRemoteControlWindowBounds,
    getRemoteControlCardPosition,
} = require('./remoteControlWindowGeometry.cjs');

// electron/remoteControlHost.cjs：遥控窗口的宿主——呈现开关、指针轮询、队列展开、位置记忆、快照与遥控 IPC；建窗（带 preload、isolateFirstPartyWindow）留在 main.cjs。

function createRemoteControlHost(deps) {
    const {
        ipcMain,
        screen,
        store,
        getRemoteControlWindow,
        setRemoteControlWindow,
        getMainWindow,
        getMainWindowClickThroughEnabled,
        getMainWindowAlwaysOnTop,
        createRemoteControlWindowShell,
        REMOTE_CONTROL_WINDOW_TITLE,
        REMOTE_CONTROL_ALWAYS_ON_TOP_SETTING_KEY,
        REMOTE_CONTROL_SKIP_TASKBAR_SETTING_KEY,
        WINDOW_STATE_SAVE_DEBOUNCE_MS,
        onWayland,
        windowAlwaysOnTopSupported,
        isWallpaperWrapped,
        readStoredBoolean,
        isTrustedMainWindowContents,
        isTrustedRemoteControlContents,
        loadAppEntry,
        refreshTrayMenu,
        broadcastPlaybackSyncBridgeStatus,
        getPublicSettings,
    } = deps;

    let latestRemoteControlSnapshot = null;
    let remoteControlAlwaysOnTop = readStoredBoolean(REMOTE_CONTROL_ALWAYS_ON_TOP_SETTING_KEY, true);
    let remoteControlSkipTaskbarEnabled = readStoredBoolean(REMOTE_CONTROL_SKIP_TASKBAR_SETTING_KEY, false);
    let remoteControlHideTitlebarEnabled = false;
    let remoteControlClickThroughEnabled = false;
    let remoteControlExpandCoverEnabled = true;
    let remoteControlTextShadeEnabled = false;
    {
        const remoteWindowSettings = readRemoteControlWindowSettings(readStoredBoolean);
        remoteControlHideTitlebarEnabled = remoteWindowSettings.hideTitlebar;
        remoteControlClickThroughEnabled = remoteWindowSettings.clickThrough;
        remoteControlExpandCoverEnabled = remoteWindowSettings.expandCover;
        remoteControlTextShadeEnabled = remoteWindowSettings.textShade;
    }

    function applyRemoteControlAlwaysOnTop(win) {
        if (!win || win.isDestroyed()) {
            return false;
        }

        win.setAlwaysOnTop(remoteControlAlwaysOnTop, 'screen-saver');
        if (remoteControlAlwaysOnTop && typeof win.moveTop === 'function') {
            win.moveTop();
        }
        return remoteControlAlwaysOnTop;
    }

    function applyRemoteControlSkipTaskbar(win) {
        if (!win || win.isDestroyed()) {
            return false;
        }

        win.setSkipTaskbar(remoteControlSkipTaskbarEnabled);
        return remoteControlSkipTaskbarEnabled;
    }

    function buildRemoteControlWindowSettings() {
        return {
            hideTitlebar: remoteControlHideTitlebarEnabled,
            clickThrough: remoteControlClickThroughEnabled,
            expandCover: remoteControlExpandCoverEnabled,
            textShade: remoteControlTextShadeEnabled,
            alwaysOnTopSupported: windowAlwaysOnTopSupported,
        };
    }

    // Applies click-through to the remote window and tells its renderer about its switches.
    function applyRemoteControlWindowPresentation(win) {
        if (!win || win.isDestroyed()) {
            return false;
        }

        syncRemoteControlMouseIgnore();
        if (!win.webContents.isDestroyed()) {
            win.webContents.send('remote-control-window-settings-changed', buildRemoteControlWindowSettings());
        }
        return true;
    }

    // Tray / command palette unlock path: persist, apply, and let the main renderer's store follow.
    function setRemoteControlClickThroughEnabled(enabled) {
        remoteControlClickThroughEnabled = Boolean(enabled);
        store.set(REMOTE_CONTROL_CLICK_THROUGH_SETTING_KEY, remoteControlClickThroughEnabled);
        applyRemoteControlWindowPresentation(getRemoteControlWindow());
        refreshTrayMenu();
        if (getMainWindow() && !getMainWindow().isDestroyed()) {
            getMainWindow().webContents.send('wallpaper-mode-changed', getPublicSettings());
        }
        return remoteControlClickThroughEnabled;
    }

    /** The snapshot without its queue, for sends that do not change it (the remote keeps the last one). */
    function withoutRemoteControlQueue(snapshot) {
        const { queue: _queue, ...rest } = snapshot;
        return rest;
    }

    function patchRemoteControlSnapshot(patch) {
        if (!latestRemoteControlSnapshot) {
            return;
        }

        // updatedAt stays: it is when the main window read the playback time, and the time is not re-read here.
        latestRemoteControlSnapshot = {
            ...latestRemoteControlSnapshot,
            ...patch,
        };
        sendRemoteControlSnapshot(withoutRemoteControlQueue(latestRemoteControlSnapshot));
    }

    function sendRemoteControlSnapshot(snapshot) {
        if (!getRemoteControlWindow() || getRemoteControlWindow().isDestroyed()) {
            return false;
        }

        getRemoteControlWindow().webContents.send('remote-control-snapshot', snapshot);
        return true;
    }

    // The remote window is draggable by everything that is not a button, and on Windows a drag
    // region is non-client area: the page gets no mouse events over it. So "is the pointer in the
    // window" is answered here, from the cursor's screen position, and pushed to the page when it
    // changes. Click-through never reports the pointer: the page must not light up under a cursor
    // it cannot serve.
    // "In the window" is the whole window, also the empty part left of the card in use: the idle
    // look's large cover fills that part, so a pointer resting there must not swap the looks back
    // and forth. That part lets clicks through while the cursor is over it; the cursor is then in the
    // window, so the card is in use and the part is empty.
    // On a Wayland session this cannot be answered: a client is told neither where the cursor is
    // on the screen nor where its own window is. There nothing is polled, the question is answered
    // with null, and the page uses its own mouse events instead.
    const REMOTE_CONTROL_POINTER_POLL_INTERVAL_MS = 80;
    let remoteControlPointerInside = false;
    let remoteControlPointerTimer = null;
    let remoteControlMouseIgnored = false;

    function isCursorInsideRemoteControlWindow() {
        const win = getRemoteControlWindow();
        if (!win || win.isDestroyed() || !win.isVisible() || win.isMinimized() || remoteControlClickThroughEnabled) {
            return false;
        }

        const bounds = win.getBounds();
        const cursor = screen.getCursorScreenPoint();
        return cursor.x >= bounds.x
            && cursor.x < bounds.x + bounds.width
            && cursor.y >= bounds.y
            && cursor.y < bounds.y + bounds.height;
    }

    function syncRemoteControlPointerInside() {
        const inside = isCursorInsideRemoteControlWindow();
        if (inside === remoteControlPointerInside) {
            return;
        }

        remoteControlPointerInside = inside;
        if (getRemoteControlWindow() && !getRemoteControlWindow().isDestroyed() && !getRemoteControlWindow().webContents.isDestroyed()) {
            getRemoteControlWindow().webContents.send('remote-control-pointer-inside', inside);
        }
    }

    // The whole window ignores the mouse in click-through; otherwise only the part left of the card.
    function syncRemoteControlMouseIgnore() {
        const win = getRemoteControlWindow();
        if (!win || win.isDestroyed()) {
            return;
        }

        const ignore = remoteControlClickThroughEnabled
            || (!onWayland && isPointOverRemoteControlStrip(win.getBounds(), screen.getCursorScreenPoint()));
        if (ignore !== remoteControlMouseIgnored) {
            remoteControlMouseIgnored = applyRemoteControlMouseIgnore(win, ignore);
        }
    }

    function pollRemoteControlPointer() {
        syncRemoteControlPointerInside();
        syncRemoteControlMouseIgnore();
    }

    // Dragged past the outer left edge of the screens, the idle look's cover would be cut off. On
    // Windows the move can be held there as it happens; elsewhere a move cannot be refused. With the
    // cover collapsed only the card in use is held, so it can reach the edge.
    function keepRemoteControlCoverOnScreen(win, event, newBounds) {
        const x = clampRemoteControlWindowX(
            newBounds,
            screen.getAllDisplays().map(display => display.bounds),
            remoteControlExpandCoverEnabled,
        );
        if (x !== newBounds.x) {
            // Windows then keeps the window where this puts it, and the drag slides along the edge.
            event.preventDefault();
            // setBounds rather than setPosition: this window's size is fixed (resizable: false, min ===
            // max; only showing the queue changes it). Stating it on every move keeps the window the size
            // the page is laid out to, instead of leaving the platform to re-derive it.
            const { width, height } = getRemoteControlWindowBounds(newBounds, remoteControlQueueExpansion);
            win.setBounds({ x, y: newBounds.y, width, height });
        }
    }

    // Switching the cover back on where the card was dragged to the edge: the strip left of the card
    // is off screen, so the window steps right until the cover fits, as a drag would have held it.
    function bringRemoteControlCoverOnScreen(win) {
        if (process.platform !== 'win32' || !win || win.isDestroyed()) {
            return;
        }

        const bounds = win.getBounds();
        const x = clampRemoteControlWindowX(bounds, screen.getAllDisplays().map(display => display.bounds), true);
        if (x !== bounds.x) {
            const { width, height } = getRemoteControlWindowBounds(bounds, remoteControlQueueExpansion);
            win.setBounds({ x, y: bounds.y, width, height });
        }
    }

    // The play queue opens below or above the card, wherever the screen has room
    // (getRemoteControlQueueExpansion), so the window grows that way and the card stays where it is.
    // While shown it keeps that side; a queue that gets longer or shorter only changes the height.
    // What is remembered as the window's spot is always the card's (getRemoteControlCardPosition).
    let remoteControlQueueExpansion = null;

    function resizeRemoteControlWindow(win, bounds) {
        const current = win.getBounds();
        // min === max: open the limit on the side the window moves to first, or the platform clamps it.
        if (bounds.height >= current.height) {
            win.setMaximumSize(bounds.width, bounds.height);
            win.setMinimumSize(bounds.width, bounds.height);
        } else {
            win.setMinimumSize(bounds.width, bounds.height);
            win.setMaximumSize(bounds.width, bounds.height);
        }
        win.setBounds(bounds);
    }

    /**
     * Shows the queue `wantedHeight` px tall (null hides it); returns where it went, or null. With
     * `preview` it only says where it would go: the page anchors the card on that side first, so the
     * window can then grow without the card moving. `direction` is the side the page anchored for; it
     * is kept while it has room, as is the side of a queue already shown.
     */
    function setRemoteControlQueueExpansion(win, wantedHeight, { preview = false, direction = null } = {}) {
        if (!win || win.isDestroyed()) {
            return null;
        }

        const card = getRemoteControlCardPosition(win.getBounds(), remoteControlQueueExpansion);
        const cardBounds = getRemoteControlWindowBounds(card, null);
        const next = Number.isFinite(wantedHeight) && wantedHeight > 0
            ? getRemoteControlQueueExpansion(
                cardBounds,
                onWayland ? null : screen.getDisplayMatching(cardBounds).workArea,
                wantedHeight,
                remoteControlQueueExpansion?.direction ?? direction,
            )
            : null;
        if (preview) {
            return next;
        }
        if (next?.direction !== remoteControlQueueExpansion?.direction || next?.height !== remoteControlQueueExpansion?.height) {
            console.info('[RemoteControl] Queue', next ? `shown ${next.direction}, ${next.height} px` : 'hidden');
        }
        remoteControlQueueExpansion = next;
        resizeRemoteControlWindow(win, getRemoteControlWindowBounds(card, next));
        return next;
    }

    // Wallpaper mode (Wayland): windowtolayer turns the first window it sees into the layer
    // surface and passes every later one through to xdg-shell as an ordinary window. The main
    // window claims that slot at startup, but a hidden window has no surface at all, so show it
    // again before building a secondary window — otherwise the secondary window would become the
    // wallpaper. No-op outside a wrapped session.
    function ensureWallpaperLayerHeldByMainWindow() {
        if (!isWallpaperWrapped() || !getMainWindow() || getMainWindow().isDestroyed()) {
            return;
        }
        if (!getMainWindow().isVisible()) {
            getMainWindow().show();
        }
    }

    // Where the remote control window last sat, read back safely. A position saved on a display that is
    // no longer there (monitor unplugged, resolution changed) falls back to the centred default: what is
    // drawn (the whole window, or only the card in use with the cover collapsed) has to fit inside one
    // display's work area, so it never opens off-screen or under the taskbar.
    function getRestoredRemoteControlWindowPosition() {
        const saved = store.get(REMOTE_CONTROL_WINDOW_POSITION_SETTING_KEY);
        return resolveRemoteControlWindowPosition(
            saved,
            screen.getAllDisplays().map(display => display.workArea),
            remoteControlExpandCoverEnabled,
        );
    }

    function open() {
        if (getRemoteControlWindow() && !getRemoteControlWindow().isDestroyed()) {
            getRemoteControlWindow().setTitle(REMOTE_CONTROL_WINDOW_TITLE);
            applyRemoteControlAlwaysOnTop(getRemoteControlWindow());
            applyRemoteControlSkipTaskbar(getRemoteControlWindow());
            applyRemoteControlWindowPresentation(getRemoteControlWindow());
            getRemoteControlWindow().show();
            getRemoteControlWindow().focus();
            broadcastPlaybackSyncBridgeStatus();
            refreshTrayMenu();
            return getRemoteControlWindow();
        }

        ensureWallpaperLayerHeldByMainWindow();

        const workArea = screen.getPrimaryDisplay().workArea;
        const position = getRestoredRemoteControlWindowPosition()
            ?? getInitialRemoteControlWindowPosition(workArea);
        const win = createRemoteControlWindowShell(position, {
            alwaysOnTop: remoteControlAlwaysOnTop,
            skipTaskbar: remoteControlSkipTaskbarEnabled,
        });
        setRemoteControlWindow(win);
        remoteControlQueueExpansion = null;
        remoteControlPointerInside = false;
        remoteControlMouseIgnored = false;
        clearInterval(remoteControlPointerTimer);
        remoteControlPointerTimer = onWayland
            ? null
            : setInterval(pollRemoteControlPointer, REMOTE_CONTROL_POINTER_POLL_INTERVAL_MS);
        broadcastPlaybackSyncBridgeStatus();
        win.on('page-title-updated', (event) => {
            event.preventDefault();
            win.setTitle(REMOTE_CONTROL_WINDOW_TITLE);
        });
        if (process.platform === 'win32') {
            win.on('will-move', (event, newBounds) => keepRemoteControlCoverOnScreen(win, event, newBounds));
        }
        // Remember where the window last sat: after a drag, and again when it closes so an undragged
        // window keeps the spot it opened on.
        // macOS fires 'moved' on every frame of a drag and electron-store rewrites config.json
        // synchronously on each set, so the save after a move waits until the window has settled, the
        // same way the main window's state is saved; 'close' saves at once and drops the pending one.
        let remoteControlPositionSaveTimer = null;
        const clearRemoteControlPositionSaveTimer = () => {
            clearTimeout(remoteControlPositionSaveTimer);
            remoteControlPositionSaveTimer = null;
        };
        const persistRemoteControlPosition = () => {
            clearRemoteControlPositionSaveTimer();
            if (!win.isDestroyed()) {
                const { x, y } = getRemoteControlCardPosition(win.getBounds(), remoteControlQueueExpansion);
                store.set(REMOTE_CONTROL_WINDOW_POSITION_SETTING_KEY, { x, y });
            }
        };
        win.on('moved', () => {
            clearRemoteControlPositionSaveTimer();
            remoteControlPositionSaveTimer = setTimeout(persistRemoteControlPosition, WINDOW_STATE_SAVE_DEBOUNCE_MS);
        });
        win.on('close', persistRemoteControlPosition);
        applyRemoteControlAlwaysOnTop(win);
        syncRemoteControlMouseIgnore();
        loadAppEntry(win, { remote: '1' });

        win.once('ready-to-show', () => {
            win.setTitle(REMOTE_CONTROL_WINDOW_TITLE);
            applyRemoteControlAlwaysOnTop(win);
            applyRemoteControlWindowPresentation(win);
            if (latestRemoteControlSnapshot) {
                sendRemoteControlSnapshot(latestRemoteControlSnapshot);
            }
        });

        win.on('closed', () => {
            clearRemoteControlPositionSaveTimer();
            if (getRemoteControlWindow() === win) {
                setRemoteControlWindow(null);
                remoteControlQueueExpansion = null;
                clearInterval(remoteControlPointerTimer);
                remoteControlPointerTimer = null;
            }
            broadcastPlaybackSyncBridgeStatus();
            refreshTrayMenu();
        });

        refreshTrayMenu();
        return win;
    }

    // save-settings 的尾部：遥控窗口的六个开关，各自记下状态、套到窗口上。
    function applySavedSetting(key, nextValue) {
        if (key === REMOTE_CONTROL_ALWAYS_ON_TOP_SETTING_KEY) {
            remoteControlAlwaysOnTop = Boolean(nextValue);
            applyRemoteControlAlwaysOnTop(getRemoteControlWindow());
        }

        if (key === REMOTE_CONTROL_SKIP_TASKBAR_SETTING_KEY) {
            remoteControlSkipTaskbarEnabled = Boolean(nextValue);
            applyRemoteControlSkipTaskbar(getRemoteControlWindow());
        }

        if (key === REMOTE_CONTROL_HIDE_TITLEBAR_SETTING_KEY) {
            remoteControlHideTitlebarEnabled = Boolean(nextValue);
            applyRemoteControlWindowPresentation(getRemoteControlWindow());
        }

        if (key === REMOTE_CONTROL_CLICK_THROUGH_SETTING_KEY) {
            remoteControlClickThroughEnabled = Boolean(nextValue);
            applyRemoteControlWindowPresentation(getRemoteControlWindow());
            refreshTrayMenu();
        }

        if (key === REMOTE_CONTROL_EXPAND_COVER_SETTING_KEY) {
            remoteControlExpandCoverEnabled = Boolean(nextValue);
            if (remoteControlExpandCoverEnabled) {
                bringRemoteControlCoverOnScreen(getRemoteControlWindow());
            }
            applyRemoteControlWindowPresentation(getRemoteControlWindow());
        }

        if (key === REMOTE_CONTROL_TEXT_SHADE_SETTING_KEY) {
            remoteControlTextShadeEnabled = Boolean(nextValue);
            applyRemoteControlWindowPresentation(getRemoteControlWindow());
        }
    }

    function registerIpc() {
        ipcMain.handle('remote-control-open', (event) => {
            if (!isTrustedMainWindowContents(event.sender)) {
                throw new Error('Untrusted renderer attempted to open the remote control window.');
            }

            open();
            return true;
        });

        ipcMain.handle('remote-control-toggle', (event) => {
            if (!isTrustedMainWindowContents(event.sender)) {
                throw new Error('Untrusted renderer attempted to toggle the remote control window.');
            }

            if (getRemoteControlWindow() && !getRemoteControlWindow().isDestroyed()) {
                getRemoteControlWindow().close();
                return false;
            }

            open();
            return true;
        });

        ipcMain.handle('remote-control-close', (event) => {
            // The remote window closes itself; the main window closes it from Settings → Remote Control.
            if (!isTrustedRemoteControlContents(event.sender) && !isTrustedMainWindowContents(event.sender)) {
                throw new Error('Untrusted renderer attempted to close the remote control window.');
            }

            if (!getRemoteControlWindow() || getRemoteControlWindow().isDestroyed()) {
                return false;
            }

            getRemoteControlWindow().close();
            return true;
        });

        ipcMain.handle('remote-control-get-always-on-top', (event) => {
            if (!isTrustedRemoteControlContents(event.sender) && !isTrustedMainWindowContents(event.sender)) {
                throw new Error('Untrusted renderer attempted to read remote control always-on-top state.');
            }

            // On native Wayland isAlwaysOnTop() only echoes the last request, never the compositor's state.
            if (!windowAlwaysOnTopSupported) {
                return false;
            }

            if (getRemoteControlWindow() && !getRemoteControlWindow().isDestroyed()) {
                remoteControlAlwaysOnTop = getRemoteControlWindow().isAlwaysOnTop();
            }

            return remoteControlAlwaysOnTop;
        });

        ipcMain.handle('remote-control-set-always-on-top', (event, nextAlwaysOnTop) => {
            if (!isTrustedRemoteControlContents(event.sender)) {
                throw new Error('Untrusted renderer attempted to update remote control always-on-top state.');
            }

            if (!windowAlwaysOnTopSupported) {
                return false;
            }

            remoteControlAlwaysOnTop = Boolean(nextAlwaysOnTop);
            store.set(REMOTE_CONTROL_ALWAYS_ON_TOP_SETTING_KEY, remoteControlAlwaysOnTop);

            applyRemoteControlAlwaysOnTop(getRemoteControlWindow());

            return remoteControlAlwaysOnTop;
        });

        ipcMain.handle('remote-control-get-window-settings', (event) => {
            if (!isTrustedRemoteControlContents(event.sender) && !isTrustedMainWindowContents(event.sender)) {
                throw new Error('Untrusted renderer attempted to read remote control window settings.');
            }

            return buildRemoteControlWindowSettings();
        });

        ipcMain.handle('remote-control-get-pointer-inside', (event) => {
            if (!isTrustedRemoteControlContents(event.sender)) {
                throw new Error('Untrusted renderer attempted to read the remote control pointer state.');
            }

            if (onWayland) {
                return null;
            }

            remoteControlPointerInside = isCursorInsideRemoteControlWindow();
            return remoteControlPointerInside;
        });

        ipcMain.handle('remote-control-set-queue-expansion', (event, wantedHeight, options) => {
            if (!isTrustedRemoteControlContents(event.sender)) {
                throw new Error('Untrusted renderer attempted to resize the remote control window.');
            }

            return setRemoteControlQueueExpansion(
                getRemoteControlWindow(),
                typeof wantedHeight === 'number' ? wantedHeight : null,
                {
                    preview: options?.preview === true,
                    direction: options?.direction === 'up' || options?.direction === 'down' ? options.direction : null,
                },
            );
        });

        ipcMain.handle('remote-control-publish-snapshot', (event, snapshot) => {
            if (!isTrustedMainWindowContents(event.sender)) {
                throw new Error('Untrusted renderer attempted to publish remote control state.');
            }

            latestRemoteControlSnapshot = snapshot
                ? {
                    ...(latestRemoteControlSnapshot && !Object.prototype.hasOwnProperty.call(snapshot, 'lyrics')
                        ? { lyrics: latestRemoteControlSnapshot.lyrics }
                        : {}),
                    // The queue, like the lyrics, is only sent when it changed.
                    ...(latestRemoteControlSnapshot && !Object.prototype.hasOwnProperty.call(snapshot, 'queue')
                        ? { queue: latestRemoteControlSnapshot.queue }
                        : {}),
                    ...snapshot,
                    mainWindowClickThroughEnabled: getMainWindowClickThroughEnabled(),
                    mainWindowAlwaysOnTop: getMainWindowAlwaysOnTop(),
                }
                : null;
            if (latestRemoteControlSnapshot) {
                // The remote keeps the queue it was last sent: forward it only when this publish carried it.
                sendRemoteControlSnapshot(Object.prototype.hasOwnProperty.call(snapshot, 'queue')
                    ? latestRemoteControlSnapshot
                    : withoutRemoteControlQueue(latestRemoteControlSnapshot));
            }
            return true;
        });

        ipcMain.handle('remote-control-get-snapshot', (event) => {
            if (!isTrustedRemoteControlContents(event.sender) && !isTrustedMainWindowContents(event.sender)) {
                throw new Error('Untrusted renderer attempted to read remote control state.');
            }

            return latestRemoteControlSnapshot;
        });
    }

    return {
        open,
        patchSnapshot: patchRemoteControlSnapshot,
        applySavedSetting,
        isClickThroughEnabled: () => remoteControlClickThroughEnabled,
        setClickThroughEnabled: setRemoteControlClickThroughEnabled,
        registerIpc,
    };
}

module.exports = { createRemoteControlHost };
