'use strict';

const path = require('path');
const macWallpaperModule = require('./wallpaper/macWallpaperController.cjs');
const {
    MAX_HIT_PANELS: defaultMaxHitPanels,
    coversWholeWallpaper: defaultCoversWholeWallpaper,
    createMacWallpaperHitPanels: defaultCreateMacWallpaperHitPanels,
    readStageManagerDesktop: defaultReadStageManagerDesktop,
    toScreenHitRects: defaultToScreenHitRects,
} = require('./wallpaper/macWallpaperHitPanels.cjs');
const {
    createMacDesktopClickGuard: defaultCreateMacDesktopClickGuard,
    isAccessibilityTrusted: defaultIsAccessibilityTrusted,
} = require('./wallpaper/macDesktopClickGuard.cjs');
// electron/macWallpaperMode.cjs：macOS 壁纸模式——把主窗口就地沉到 Finder 图标下方、转发桌面点击进渲染进程、点击捕手与 Dock 自动隐藏，切换不重启、不需要辅助窗口。

const WALLPAPER_MODE_SETTING_KEY = 'wallpaper_mode';
const WALLPAPER_FORWARD_MOUSE_SETTING_KEY = 'wallpaper_forward_mouse';
const WALLPAPER_MAC_AUTOHIDE_DOCK_SETTING_KEY = 'wallpaper_mac_autohide_dock';
const WALLPAPER_MAC_ACCESSIBILITY_ASKED_KEY = 'wallpaper_mac_accessibility_asked';

function createMacWallpaperMode(deps) {
    const {
        app,
        screen,
        store,
        getMainWindow,
        getMainWindowAlwaysOnTop,
        setMainWindowAlwaysOnTop,
        refreshBackgroundThrottling,
        isWallpaperModeEnabled,
        getChosenOrPrimaryWallpaperDisplay,
        getStoredWindowState,
        isTransparentPlayerBackgroundEnabled,
        setMainWindowClickThroughEnabled,
        refreshTrayMenu,
        getPublicSettings,
        createMacWallpaperController = macWallpaperModule.createMacWallpaperController,
        MAX_HIT_PANELS = defaultMaxHitPanels,
        coversWholeWallpaper = defaultCoversWholeWallpaper,
        createMacWallpaperHitPanels = defaultCreateMacWallpaperHitPanels,
        readStageManagerDesktop = defaultReadStageManagerDesktop,
        toScreenHitRects = defaultToScreenHitRects,
        createMacDesktopClickGuard = defaultCreateMacDesktopClickGuard,
        isAccessibilityTrusted = defaultIsAccessibilityTrusted,
    } = deps;

    let macWallpaperControllerInstance = null;
    let isMacWallpaperActive = false;
    let isMacWallpaperInteractionEnabled = false;
    let macWallpaperTapFailures = 0;
    let macWallpaperTapRetryTimer = null;
    let macWallpaperSavedState = null; // { bounds, resizable, movable, maximizable, nativeBlurEnabled }
    let macWallpaperMouseDownAt = { at: 0, x: 0, y: 0 };
    let macWallpaperPendingDrag = null;
    let macWallpaperDragTimer = null;
    // Deferred-entry state: entering wallpaper mode while the window is in native (Space-based)
    // full screen must wait for the exit animation to land before sinking the window (see
    // deferMacWallpaperEnterUntilFullScreenExit). These timers/flags are single-flight and bounded
    // so they can never reschedule themselves off resize events (that looped once before).
    let macWallpaperPendingEnter = false; // posture deferred until a full-screen exit has landed
    let macWallpaperEnterPollElapsed = 0;
    let macWallpaperEnterPollTimer = null;
    let macWallpaperSettleTimer = null;
    let macWallpaperSettleAttempts = 0;
    // Click catchers over the wallpaper's controls, so a click on them never reaches Finder's desktop
    // and Stage Manager does not react to it (issue #698; macWallpaperHitPanels.cjs). The renderer
    // reports the controls' rects (viewport CSS px).
    let macWallpaperHitPanelsInstance = null;
    let macWallpaperHitRects = [];
    // Stage Manager (issue #698). With the desktop items hidden while it is on: one catcher over the
    // whole wallpaper (macWallpaperHitPanels.cjs), no grant needed. With the icons shown: the click
    // guard library (macDesktopClickGuard.cjs) once Folia holds the Accessibility grant, else the
    // catchers over the controls only and a one-time hint. Stage Manager's settings and the grant are
    // re-read on a slow timer while the wallpaper takes input, so changes apply without a restart.
    let macWallpaperStageState = { enabled: false, hidesDesktopItems: false, trusted: false };
    let macWallpaperStageManagerTimer = null;
    let macWallpaperClickGuardInstance = null;
    let macWallpaperAccessibilityHinted = false;
    const MAC_WALLPAPER_STAGE_MANAGER_POLL_MS = 3000;
    const MAC_WALLPAPER_TAP_RETRY_DELAY_MS = 2000;
    const MAC_WALLPAPER_TAP_FAILURE_THRESHOLD = 3;
    const MAC_WALLPAPER_DRAG_FLUSH_MS = 16;
    const MAC_WALLPAPER_FULLSCREEN_EXIT_POLL_MS = 250;
    const MAC_WALLPAPER_FULLSCREEN_EXIT_MAX_WAIT_MS = 6000;
    const MAC_WALLPAPER_FRAME_SETTLE_DELAY_MS = 1000;
    const MAC_WALLPAPER_FRAME_SETTLE_MAX_ATTEMPTS = 4;

    // The controller needs app.getPath('userData') (Dock crash marker), which is only available
    // after app ready; it is created lazily on first use.
    function getMacWallpaperController() {
        if (process.platform !== 'darwin') {
            return null;
        }
        if (!macWallpaperControllerInstance) {
            try {
                macWallpaperControllerInstance = createMacWallpaperController({
                    store,
                    userDataPath: () => app.getPath('userData'),
                });
            } catch (error) {
                console.warn('[WallpaperMac] controller init failed:', error && error.message);
                macWallpaperControllerInstance = null;
            }
        }
        return macWallpaperControllerInstance;
    }

    function isMacSimpleFullScreen(win) {
        if (!win || win.isDestroyed() || typeof win.isSimpleFullScreen !== 'function') {
            return false;
        }
        try {
            return win.isSimpleFullScreen();
        } catch {
            return false;
        }
    }

    // Ambient wallpaper posture: present on every Space, sunk below the Finder icons, click-through.
    // The all-spaces + FullScreenAuxiliary collection bits come from Electron's own API here; a raw
    // koffi setCollectionBehavior(81) would clobber the FullScreenAuxiliary bit (controller note).
    function applyMacAmbientLevel() {
        const controller = getMacWallpaperController();
        if (!controller || !getMainWindow() || getMainWindow().isDestroyed()) {
            return false;
        }
        try {
            getMainWindow().setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true });
        } catch {
            // ignore
        }
        controller.setLevel(getMainWindow(), controller.desktopLevel());
        try {
            getMainWindow().setIgnoreMouseEvents(true, { forward: true });
        } catch {
            // ignore
        }
        return true;
    }

    // True full-bleed: a plain setBounds(display.bounds) is clamped to the workArea on macOS, so a
    // menu-bar strip and dock gap would leak the real wallpaper. Simple full screen covers the whole
    // display. The caller re-asserts the ambient level afterwards (the presentation change rewrites
    // it). NOTE: simple full screen must be entered FIRST — setBounds(display.bounds) beforehand is
    // clamped by macOS to (0, menuBarHeight, displayW, displayH) (full height, bottom off-screen),
    // and the origin-shift animation into simple full screen can leave the web-contents view offset
    // by the menu-bar height inside the window (measured: the page paints full height, the screen
    // shows an empty menu-bar strip of the desktop behind it).
    function applyMacWallpaperFrame() {
        const controller = getMacWallpaperController();
        if (!controller || !getMainWindow() || getMainWindow().isDestroyed()) {
            return false;
        }
        try {
            // The display chosen in Settings while it is connected, else the primary display.
            const target = getChosenOrPrimaryWallpaperDisplay().bounds;
            const current = getMainWindow().getBounds();
            const frameChanged = current.x !== target.x
                || current.y !== target.y
                || current.width !== target.width
                || current.height !== target.height;
            if (!isMacSimpleFullScreen(getMainWindow())) {
                // Enters simple full screen in ONE animation straight from the current frame: Electron
                // frames the window to the full display itself, so no workArea-clamped intermediate
                // frame exists for the content view to get stuck on.
                getMainWindow().setSimpleFullScreen(true);
            }
            if (frameChanged && isMacSimpleFullScreen(getMainWindow())) {
                // The window is in simple full screen at another frame than the target display's (a
                // display chosen in Settings, or a changed display): re-framing it is safe (setBounds is
                // not blocked in simple full screen).
                getMainWindow().setBounds(target, false);
            }
            return true;
        } catch (error) {
            console.warn('[WallpaperMac] apply wallpaper frame failed:', error && error.message);
            return false;
        }
    }

    // Drops every deferred-entry / settle timer the entry may have left behind. Called from the
    // exit path (toggle off, rollback, window closed) so a cancelled entry can never sink the
    // window after the fact.
    function clearMacWallpaperDeferredState() {
        macWallpaperPendingEnter = false;
        macWallpaperEnterPollElapsed = 0;
        if (macWallpaperEnterPollTimer) {
            clearTimeout(macWallpaperEnterPollTimer);
            macWallpaperEnterPollTimer = null;
        }
        if (macWallpaperSettleTimer) {
            clearTimeout(macWallpaperSettleTimer);
            macWallpaperSettleTimer = null;
        }
        macWallpaperSettleAttempts = 0;
    }

    // One bounded, timer-driven re-assert of the full-bleed frame after the wallpaper posture
    // lands: the simple-full-screen entry animates, and any residual clamping shows up a beat
    // later. Single-flight and capped so it can never loop (a resize-event-driven re-assert was
    // an infinite loop once — never schedule this off events).
    function scheduleMacWallpaperFrameSettleVerify() {
        if (macWallpaperSettleTimer) {
            clearTimeout(macWallpaperSettleTimer);
            macWallpaperSettleTimer = null;
        }
        if (macWallpaperSettleAttempts >= MAC_WALLPAPER_FRAME_SETTLE_MAX_ATTEMPTS) {
            return;
        }
        macWallpaperSettleTimer = setTimeout(() => {
            macWallpaperSettleTimer = null;
            if (!isMacWallpaperActive || macWallpaperPendingEnter || !getMainWindow() || getMainWindow().isDestroyed()) {
                return;
            }
            if (getMainWindow().isFullScreen()) {
                return; // a full-screen transition owns the frame; nothing to settle
            }
            macWallpaperSettleAttempts += 1;
            try {
                const target = getChosenOrPrimaryWallpaperDisplay().bounds;
                const current = getMainWindow().getBounds();
                const frameMatches = current.x === target.x
                    && current.y === target.y
                    && current.width === target.width
                    && current.height === target.height;
                if (!frameMatches) {
                    applyMacWallpaperFrame(); // no-op when the frame already matches
                    applyMacAmbientLevel(); // the presentation change rewrites the level
                    scheduleMacWallpaperFrameSettleVerify();
                }
            } catch {
                // ignore
            }
            // The window may have moved to another display at the same size: the renderer reports no new
            // rects then, so the catchers follow the frame here.
            syncMacWallpaperHitPanels();
        }, MAC_WALLPAPER_FRAME_SETTLE_DELAY_MS);
    }

    // The wallpaper posture part of the entry: window locks, vibrancy drop, ambient level +
    // full-bleed frame, Dock auto-hide, interaction tap, stored flag + renderer notify. Runs
    // inline for an already-normal window, or exactly once after a full-screen exit has landed
    // (see enterMacWallpaperMode / deferMacWallpaperEnterUntilFullScreenExit) — never while the
    // exit animation is still in flight.
    function applyMacWallpaperPosture(controller) {
        if (!controller || !isMacWallpaperActive || !getMainWindow() || getMainWindow().isDestroyed()) {
            return false;
        }
        try {
            if (getMainWindow().isFullScreen() || isMacSimpleFullScreen(getMainWindow())) {
                return false; // the full-screen exit has not landed yet; the caller retries later
            }
            if (!macWallpaperSavedState) {
                // Deferred entry: capture the true normal state only now, once the full-screen exit
                // restored the window's own frame (capturing earlier, while native-fullscreen, records
                // the full-screen Space frame that exitMacWallpaperMode would then restore).
                macWallpaperSavedState = {
                    bounds: getMainWindow().getBounds(),
                    resizable: getMainWindow().isResizable(),
                    movable: getMainWindow().isMovable(),
                    maximizable: getMainWindow().isMaximizable(),
                    nativeBlurEnabled: store.get('enable_player_page_native_blur') === true,
                };
            }
            if (getMainWindow().isMaximized()) {
                getMainWindow().unmaximize();
            }
            getMainWindow().setResizable(false);
            getMainWindow().setMovable(false);
            // Wallpaper geometry is dictated by the display; stop persisting window bounds while it
            // spans the screen (same guard the Windows/X11 geometry windows use).
            getMainWindow().__wallpaperGeometry = true;
            // vibrancy at the desktop layer renders behind the icons (the "wallpaper stuck" AppKit trap);
            // drop it for the session and restore it on exit if the user had native blur on.
            if (macWallpaperSavedState.nativeBlurEnabled) {
                try {
                    getMainWindow().setVibrancy(null);
                } catch {
                    // ignore
                }
            }
            // Enter the full-bleed simple-full-screen frame BEFORE sinking the window: the
            // all-spaces + FullScreenAuxiliary collection behavior applied by applyMacAmbientLevel
            // makes macOS treat the window as a full-screen auxiliary surface whose content the
            // system insets below the menu bar (measured: an empty menu-bar strip on top of the
            // wallpaper) when it is set while the window is already in simple full screen.
            applyMacWallpaperFrame();
            applyMacAmbientLevel();
            // Hide the Dock while the wallpaper is up when the decision says so (default: only a bottom
            // Dock, overridable by an explicit user on/off). The window already spans the full display and
            // a visible Dock draws above it either way.
            if (shouldMacWallpaperAutohideDock(controller)) {
                void controller.setDockAutohide(true);
            }
            isMacWallpaperInteractionEnabled = store.get(WALLPAPER_FORWARD_MOUSE_SETTING_KEY) !== false;
            startMacWallpaperInteraction();
            store.set(WALLPAPER_MODE_SETTING_KEY, true);
            notifyMacWallpaperModeChanged();
            scheduleMacWallpaperFrameSettleVerify();
            return true;
        } catch (error) {
            console.warn('[WallpaperMac] enter wallpaper mode failed:', error && error.message);
            try {
                exitMacWallpaperMode();
            } catch {
                // ignore
            }
            return false;
        }
    }

    // Entering wallpaper mode while the window is in native (Space-based) full screen used to
    // sink the window while the exit animation was still in flight; Electron's simple-full-screen
    // frame then gets overridden by the tail of the native exit, leaving the window stuck at the
    // visible frame (a menu-bar strip of the real desktop shows through the translucent menu bar)
    // with the simple-full-screen flag already set and no later event to re-assert it — measured
    // on-device. The posture is therefore deferred until the exit has fully landed.
    // 'leave-full-screen' is the primary signal; a bounded poller is the fallback when the event
    // never arrives (e.g. an exit the system cancelled mid-flight).
    function deferMacWallpaperEnterUntilFullScreenExit() {
        if (!isMacWallpaperActive || !getMainWindow() || getMainWindow().isDestroyed()) {
            return;
        }
        macWallpaperPendingEnter = true;
        macWallpaperEnterPollElapsed = 0;
        let leftFullScreenSeen = false;
        let masksClearSince = 0; // timestamp once both full-screen kinds report off
        const applyPosture = () => {
            if (!macWallpaperPendingEnter || !isMacWallpaperActive || !getMainWindow() || getMainWindow().isDestroyed()) {
                return false;
            }
            if (getMainWindow().isFullScreen() || isMacSimpleFullScreen(getMainWindow())) {
                return false;
            }
            macWallpaperPendingEnter = false;
            if (macWallpaperEnterPollTimer) {
                clearTimeout(macWallpaperEnterPollTimer);
                macWallpaperEnterPollTimer = null;
            }
            macWallpaperEnterPollElapsed = 0;
            const controller = getMacWallpaperController();
            return applyMacWallpaperPosture(controller);
        };
        const onLeftFullScreen = () => {
            if (!macWallpaperPendingEnter || !getMainWindow() || getMainWindow().isDestroyed()) {
                return;
            }
            leftFullScreenSeen = true;
            applyPosture();
        };
        getMainWindow().once('leave-full-screen', onLeftFullScreen);
        if (getMainWindow().isFullScreen()) {
            getMainWindow().setFullScreen(false);
        }
        if (isMacSimpleFullScreen(getMainWindow())) {
            getMainWindow().setSimpleFullScreen(false);
        }
        const poll = () => {
            macWallpaperEnterPollTimer = null;
            if (!macWallpaperPendingEnter || !isMacWallpaperActive || !getMainWindow() || getMainWindow().isDestroyed()) {
                return;
            }
            const nativeOn = getMainWindow().isFullScreen();
            const simpleOn = isMacSimpleFullScreen(getMainWindow());
            if (nativeOn || simpleOn) {
                masksClearSince = 0;
            } else if (masksClearSince === 0) {
                masksClearSince = Date.now();
            }
            // Apply once the exit has fully landed: the leave event, or masks clear AND stable for a
            // beat (the native exit animation can outlive the mask flip by a few hundred ms — applying
            // during it is exactly the stuck-frame state this deferral exists to avoid).
            if (!nativeOn && !simpleOn) {
                if (leftFullScreenSeen || Date.now() - masksClearSince >= 1000) {
                    applyPosture();
                }
            }
            if (!macWallpaperPendingEnter) {
                return; // the posture ran (or rolled back); stop polling
            }
            macWallpaperEnterPollElapsed += MAC_WALLPAPER_FULLSCREEN_EXIT_POLL_MS;
            if (macWallpaperEnterPollElapsed >= MAC_WALLPAPER_FULLSCREEN_EXIT_MAX_WAIT_MS) {
                // The exit never settled: do not sink the window mid-transition (the exact failure this
                // deferral exists to avoid) — roll the mode back instead of leaving it half-entered.
                console.warn('[WallpaperMac] full-screen exit did not settle, wallpaper mode rolled back');
                macWallpaperPendingEnter = false;
                try {
                    exitMacWallpaperMode();
                } catch {
                    // ignore
                }
                return;
            }
            macWallpaperEnterPollTimer = setTimeout(poll, MAC_WALLPAPER_FULLSCREEN_EXIT_POLL_MS);
        };
        macWallpaperEnterPollTimer = setTimeout(poll, MAC_WALLPAPER_FULLSCREEN_EXIT_POLL_MS);
    }

    function notifyMacWallpaperModeChanged() {
        refreshTrayMenu();
        // macOS switches wallpaper mode in place, not always through save-settings: every change ends here.
        refreshBackgroundThrottling();
        if (getMainWindow() && !getMainWindow().isDestroyed()) {
            getMainWindow().webContents.send('wallpaper-mode-changed', getPublicSettings());
        }
    }

    // Input Monitoring is required to forward desktop clicks/hover into the wallpaper window. When it
    // is missing the renderer shows a toast pointing at System Settings (mirrors the Windows
    // wallpaper-transparent-refused prompt pattern).
    function notifyMacWallpaperInputMonitoringNeeded() {
        if (getMainWindow() && !getMainWindow().isDestroyed()) {
            getMainWindow().webContents.send('wallpaper-input-monitor-requested', null);
        }
    }

    // Dock auto-hide during a wallpaper session is position-aware: the Dock is hidden only while it
    // sits at the bottom edge (where it overlaps the wallpaper's lower content); side Docks are never
    // touched. The stored on/off switch is the override — off disables even a bottom Dock. Whatever
    // the decision, exit/quit restore the user's original Dock state.
    function shouldMacWallpaperAutohideDock(controller) {
        if (!controller) {
            return false;
        }
        if (store.get(WALLPAPER_MAC_AUTOHIDE_DOCK_SETTING_KEY) === false) {
            return false;
        }
        try {
            return controller.isDockAtBottom();
        } catch {
            return false;
        }
    }

    function enterMacWallpaperMode() {
        if (process.platform !== 'darwin' || !getMainWindow() || getMainWindow().isDestroyed()) {
            return false;
        }
        if (isMacWallpaperActive) {
            return true;
        }
        // Every failure path below rolls the setting back: the renderer keys its chrome off of the
        // stored wallpaper_mode, so leaving a stale true would strip the titlebar controls from a
        // window that is not actually acting as a wallpaper.
        const revertStoredWallpaperMode = () => {
            store.set(WALLPAPER_MODE_SETTING_KEY, false);
            notifyMacWallpaperModeChanged();
        };
        const controller = getMacWallpaperController();
        if (!controller || !controller.isAvailable()) {
            console.warn('[WallpaperMac] FFI bridge unavailable, wallpaper mode stays off');
            revertStoredWallpaperMode();
            return false;
        }
        // Interactivity is the point of the mac wallpaper (the sunk window can only be reached through
        // the tap); refuse entry instead of leaving a dead, unclickable wallpaper behind the icons.
        if (!controller.hasPermission()) {
            try {
                controller.requestPermission(); // surfaces the macOS Input Monitoring prompt
            } catch {
                // ignore
            }
            notifyMacWallpaperInputMonitoringNeeded();
            revertStoredWallpaperMode();
            return false;
        }
        try {
            if (getMainWindow().isMinimized()) {
                getMainWindow().restore();
            }
            if (!getMainWindow().isVisible()) {
                // The toggle can come from the tray while the window is hidden-to-tray; the wallpaper must
                // still appear. showInactive keeps focus on whatever the user is doing (the sunk window
                // never takes key focus anyway).
                try {
                    getMainWindow().showInactive();
                } catch {
                    getMainWindow().show();
                }
            }
            // Mark active BEFORE the mutating calls so a mid-setup throw is rolled back by
            // exitMacWallpaperMode (which clears the flag and restores whatever it can).
            isMacWallpaperActive = true;
            setMainWindowClickThroughEnabled(false);
            // Wallpaper mode owns the z-order (FFI level sink below the icons), so an always-on-top
            // preference cannot survive the session. Flip the STORED flag only — calling Electron's
            // setAlwaysOnTop here (or from the tray before the entry) poisons the simple-full-screen
            // presentation of this window (measured: content presented 33pt low, empty menu-bar
            // strip above the wallpaper).
            if (getMainWindowAlwaysOnTop()) {
                setMainWindowAlwaysOnTop(false);
            }
            if (getMainWindow().isFullScreen() || isMacSimpleFullScreen(getMainWindow())) {
                // Leaving native (Space-based) full screen is async, and any geometry we set while the
                // exit animation is in flight gets overwritten by it — leaving the window stuck at the
                // visible frame (measured: menu-bar strip of real desktop above the wallpaper, no later
                // event to re-assert). Defer the whole posture until the exit has fully landed.
                deferMacWallpaperEnterUntilFullScreenExit();
                return true;
            }
            macWallpaperSavedState = {
                bounds: getMainWindow().getBounds(),
                resizable: getMainWindow().isResizable(),
                movable: getMainWindow().isMovable(),
                maximizable: getMainWindow().isMaximizable(),
                nativeBlurEnabled: store.get('enable_player_page_native_blur') === true,
            };
            return applyMacWallpaperPosture(controller);
        } catch (error) {
            console.warn('[WallpaperMac] enter wallpaper mode failed:', error && error.message);
            try {
                exitMacWallpaperMode();
            } catch {
                // ignore
            }
            return false;
        }
    }

    // Electron's simple-full-screen entry sets APP-LEVEL AutoHideDock|AutoHideMenuBar options
    // (they apply whenever this app is frontmost) and its exit restores the value captured at
    // entry. When a window is destroyed while still in simple full screen (window close /
    // transparent-toggle rebuild), no exit runs and the bits survive; the next session then
    // captures them as "the value to restore", stranding macOS in auto-hide every time this app
    // is focused. After every wallpaper teardown, clear exactly those two bits. Only ever called
    // once the window is restored/gone — never during a full-screen transition, and never with
    // the FullScreen bit (clearing that mid-transition made an earlier fix loop).
    function clearMacWallpaperAutoHideLeftovers() {
        const controller = getMacWallpaperController();
        if (!controller || typeof controller.clearAutoHidePresentationOptions !== 'function') {
            return false;
        }
        try {
            return controller.clearAutoHidePresentationOptions();
        } catch {
            return false;
        }
    }

    function exitMacWallpaperMode() {
        if (process.platform !== 'darwin') {
            return false;
        }
        const controller = getMacWallpaperController();
        // These are system/process state: they must be restored even when the window is already gone.
        if (macWallpaperTapRetryTimer) {
            clearTimeout(macWallpaperTapRetryTimer);
            macWallpaperTapRetryTimer = null;
        }
        if (macWallpaperDragTimer) {
            clearTimeout(macWallpaperDragTimer);
            macWallpaperDragTimer = null;
        }
        macWallpaperPendingDrag = null;
        isMacWallpaperInteractionEnabled = false;
        macWallpaperTapFailures = 0;
        // A deferred entry (full-screen exit still in flight) must not sink the window after a
        // toggle-off / rollback / window close; stop its timers and pending latch.
        clearMacWallpaperDeferredState();
        if (controller) {
            try {
                controller.stop();
            } catch {
                // ignore
            }
            try {
                void controller.restoreDock();
            } catch {
                // ignore
            }
        }
        const wasActive = isMacWallpaperActive;
        isMacWallpaperActive = false;
        macWallpaperHitRects = [];
        syncMacWallpaperHitPanels(); // takes the click catchers down
        if (!getMainWindow() || getMainWindow().isDestroyed()) {
            macWallpaperSavedState = null;
            if (wasActive) {
                store.set(WALLPAPER_MODE_SETTING_KEY, false);
                notifyMacWallpaperModeChanged();
            }
            // A destroyed window never ran Electron's simple-full-screen exit, so the app-level
            // AutoHide bits it set on entry survive unless cleared here.
            clearMacWallpaperAutoHideLeftovers();
            return wasActive;
        }
        if (!wasActive) {
            clearMacWallpaperAutoHideLeftovers();
            return false;
        }
        try {
            if (controller) {
                controller.setLevel(getMainWindow(), controller.normalLevel());
            }
            try {
                getMainWindow().setVisibleOnAllWorkspaces(false);
            } catch {
                // ignore
            }
            try {
                getMainWindow().setIgnoreMouseEvents(false);
            } catch {
                // ignore
            }
            // Resolve the frame to restore BEFORE leaving simple full screen: Electron's simple-full-
            // screen exit animates the window back to the frame that was current when it ENTERED —
            // which is the clamped pre-wallpaper display frame (setBounds is clamped to the workArea
            // on macOS), not the user's window. Restoring the bounds after the exit call races and
            // loses to that animation, leaving the window at the clamped full-display frame (measured
            // on-device: (0, menuBarHeight, displayW, displayH) — bottom off-screen). Pointing the
            // exit at the real restore frame first (setBounds updates Electron's recorded original
            // frame) makes the exit animation land exactly there.
            let macWallpaperRestoreBounds = null;
            if (macWallpaperSavedState && macWallpaperSavedState.bounds) {
                // Entering wallpaper from native full screen records the full-display frame; macOS
                // restores the real pre-fullscreen frame only for the window itself, so fall back to the
                // persisted normal bounds when the saved frame looks like a full-display rect.
                macWallpaperRestoreBounds = macWallpaperSavedState.bounds;
                try {
                    const displayBounds = screen.getPrimaryDisplay().bounds;
                    const looksLikeFullDisplay = macWallpaperRestoreBounds.x === displayBounds.x
                        && macWallpaperRestoreBounds.y === displayBounds.y
                        && macWallpaperRestoreBounds.width === displayBounds.width
                        && macWallpaperRestoreBounds.height === displayBounds.height;
                    if (looksLikeFullDisplay) {
                        const storedNormal = getStoredWindowState();
                        if (storedNormal.bounds && !storedNormal.isMaximized) {
                            macWallpaperRestoreBounds = storedNormal.bounds;
                        }
                    }
                } catch {
                    // ignore
                }
            }
            if (isMacSimpleFullScreen(getMainWindow())) {
                if (macWallpaperRestoreBounds) {
                    try {
                        // Updates Electron's recorded original frame so its exit animation lands here.
                        getMainWindow().setBounds(macWallpaperRestoreBounds, false);
                    } catch {
                        // ignore
                    }
                }
                try {
                    getMainWindow().setSimpleFullScreen(false);
                } catch {
                    // ignore
                }
            }
            if (macWallpaperSavedState) {
                getMainWindow().setResizable(macWallpaperSavedState.resizable);
                getMainWindow().setMovable(macWallpaperSavedState.movable);
                // setResizable(false) + simple full screen flip maximizable as an AppKit side effect and
                // neither setter restores it; put it back explicitly (after setResizable, which rewrites
                // the zoom-button style mask).
                try {
                    getMainWindow().setMaximizable(macWallpaperSavedState.maximizable !== false);
                } catch {
                    // ignore
                }
                if (!isTransparentPlayerBackgroundEnabled() && store.get('enable_player_page_native_blur') === true) {
                    try {
                        getMainWindow().setVibrancy('fullscreen-ui');
                    } catch {
                        // ignore
                    }
                }
            } else {
                getMainWindow().setResizable(true);
                getMainWindow().setMovable(true);
                try {
                    getMainWindow().setMaximizable(true);
                } catch {
                    // ignore
                }
            }
            if (macWallpaperRestoreBounds) {
                getMainWindow().setBounds(macWallpaperRestoreBounds, false);
            }
            // Restore the geometry guard only after the saved bounds are back, so the restore-induced
            // move/resize events cannot persist an intermediate geometry.
            getMainWindow().__wallpaperGeometry = false;
            getMainWindow().show();
            getMainWindow().focus();
        } catch (error) {
            console.warn('[WallpaperMac] exit wallpaper mode restore issue:', error && error.message);
        } finally {
            macWallpaperSavedState = null;
            store.set(WALLPAPER_MODE_SETTING_KEY, false);
            notifyMacWallpaperModeChanged();
            // Runs after Electron's simple-full-screen exit restored its (possibly stale) capture;
            // this is the last word on the app-level AutoHide bits.
            clearMacWallpaperAutoHideLeftovers();
        }
        return true;
    }

    // The transparent-background toggle rebuilds the main window (the `transparent` flag is fixed at
    // window creation), destroying the window the wallpaper session was sunk into. The session's
    // per-window state — level, geometry, click-through, saved state — dies with it, so re-assert the
    // full wallpaper posture on the replacement. Without this the window comes back as an ordinary
    // window while the stored wallpaper_mode stays on: the renderer keeps its wallpaper chrome but the
    // mode is visually gone (the in-place macOS path otherwise never rebuilds the window).
    function rebindMacWallpaperSessionToCurrentWindow() {
        const controller = getMacWallpaperController();
        if (process.platform !== 'darwin' || !isMacWallpaperActive || !controller || !controller.isAvailable()) {
            return false;
        }
        if (!getMainWindow() || getMainWindow().isDestroyed()) {
            return false;
        }
        if (macWallpaperTapRetryTimer) {
            clearTimeout(macWallpaperTapRetryTimer);
            macWallpaperTapRetryTimer = null;
        }
        if (macWallpaperDragTimer) {
            clearTimeout(macWallpaperDragTimer);
            macWallpaperDragTimer = null;
        }
        macWallpaperPendingDrag = null;
        // The replacement window starts clean; drop any deferred-entry/settle timers the destroyed
        // window's session may still carry.
        clearMacWallpaperDeferredState();
        try {
            if (getMainWindow().isMinimized()) {
                getMainWindow().restore();
            }
            if (!getMainWindow().isVisible()) {
                try {
                    getMainWindow().showInactive();
                } catch {
                    getMainWindow().show();
                }
            }
            // Capture the replacement's normal state before mutating it — the recorded state from the
            // destroyed wallpaper window describes a frame that no longer exists.
            macWallpaperSavedState = {
                bounds: getMainWindow().getBounds(),
                resizable: getMainWindow().isResizable(),
                movable: getMainWindow().isMovable(),
                maximizable: getMainWindow().isMaximizable(),
                nativeBlurEnabled: store.get('enable_player_page_native_blur') === true,
            };
            if (getMainWindow().isMaximized()) {
                getMainWindow().unmaximize();
            }
            if (isMacSimpleFullScreen(getMainWindow())) {
                getMainWindow().setSimpleFullScreen(false);
            }
            getMainWindow().setResizable(false);
            getMainWindow().setMovable(false);
            // The wallpaper frame is dictated by the display; never persist the replacement's geometry
            // while it spans the screen (same guard enterMacWallpaperMode sets).
            getMainWindow().__wallpaperGeometry = true;
            // vibrancy at the desktop layer renders behind the icons (the "wallpaper stuck" AppKit trap);
            // drop it for the session and restore it on exit if the user had native blur on.
            if (macWallpaperSavedState.nativeBlurEnabled) {
                try {
                    getMainWindow().setVibrancy(null);
                } catch {
                    // ignore
                }
            }
            // Frame first, then ambient — same order the posture uses (see applyMacWallpaperPosture).
            applyMacWallpaperFrame();
            applyMacAmbientLevel();
            if (shouldMacWallpaperAutohideDock(controller)) {
                void controller.setDockAutohide(true);
            }
            // Re-arm the tap against the replacement window. When interactivity was already disabled
            // this degrades gracefully instead of failing the rebind.
            startMacWallpaperInteraction();
            scheduleMacWallpaperFrameSettleVerify();
            return true;
        } catch (error) {
            console.warn('[WallpaperMac] re-sink wallpaper after window swap failed:', error && error.message);
            return false;
        }
    }

    // Bare-desktop events only matter where the wallpaper window actually is. The tap is session-wide,
    // so on a multi-display setup the other screens' bare desktop would otherwise start gestures that
    // this window (spanning one display only) must never receive.
    function macWallpaperWindowHitTest(x, y) {
        if (!getMainWindow() || getMainWindow().isDestroyed()) {
            return false;
        }
        try {
            const b = getMainWindow().getBounds();
            return x >= b.x && x < b.x + b.width && y >= b.y && y < b.y + b.height;
        } catch {
            return false;
        }
    }

    // Toggle the "click the wallpaper directly" behaviour (default ON in wallpaper mode). Starts or
    // stops the listen-only mouse tap. Needs the Input Monitoring grant; until it is granted the
    // wallpaper stays on but non-interactive.
    function startMacWallpaperInteraction() {
        const controller = getMacWallpaperController();
        if (!isMacWallpaperActive || !controller || !controller.isAvailable()) {
            return false;
        }
        if (!isMacWallpaperInteractionEnabled) {
            controller.stop();
            return false;
        }
        if (!controller.hasPermission()) {
            try {
                controller.requestPermission();
            } catch {
                // ignore
            }
            isMacWallpaperInteractionEnabled = false;
            // The grant may have been revoked mid-session: catchers without a tap would leave the
            // controls dead to every click.
            syncMacWallpaperHitPanels();
            notifyMacWallpaperInputMonitoringNeeded();
            return false;
        }
        const started = controller.start(forwardMacWallpaperMouse, macWallpaperWindowHitTest);
        if (!started) {
            macWallpaperTapFailures += 1;
            if (macWallpaperTapFailures >= MAC_WALLPAPER_TAP_FAILURE_THRESHOLD) {
                // Repeated failure -> degrade to a non-interactive wallpaper instead of a retry loop.
                console.warn('[WallpaperMac] event tap keeps failing, wallpaper is now non-interactive');
                isMacWallpaperInteractionEnabled = false;
                controller.stop();
                syncMacWallpaperHitPanels();
                notifyMacWallpaperInputMonitoringNeeded();
                return false;
            }
            if (!macWallpaperTapRetryTimer) {
                macWallpaperTapRetryTimer = setTimeout(() => {
                    macWallpaperTapRetryTimer = null;
                    if (isMacWallpaperActive && isMacWallpaperInteractionEnabled) {
                        startMacWallpaperInteraction();
                    }
                }, MAC_WALLPAPER_TAP_RETRY_DELAY_MS);
                if (typeof macWallpaperTapRetryTimer?.unref === 'function') {
                    macWallpaperTapRetryTimer.unref();
                }
            }
            return false;
        }
        macWallpaperTapFailures = 0;
        syncMacWallpaperHitPanels();
        return true;
    }

    function stopMacWallpaperInteraction() {
        isMacWallpaperInteractionEnabled = false;
        const controller = getMacWallpaperController();
        if (controller) {
            try {
                controller.stop();
            } catch {
                // ignore
            }
        }
        syncMacWallpaperHitPanels();
    }

    function getMacWallpaperHitPanels(controller) {
        if (!macWallpaperHitPanelsInstance) {
            macWallpaperHitPanelsInstance = createMacWallpaperHitPanels({
                // One above the Finder icons (the wallpaper sits one below them): above the desktop,
                // below every normal window, the Dock and the menu bar.
                level: controller.desktopLevel() + 2,
                primaryHeight: () => screen.getPrimaryDisplay().bounds.height,
            });
        }
        return macWallpaperHitPanelsInstance;
    }

    // Puts the click catchers over the controls the renderer last reported (or one over the whole
    // wallpaper while Stage Manager hides the desktop items), or takes them all down.
    // They are only up while the tap runs: a catcher takes the click away from Finder, and only the
    // tap hands it on to the wallpaper, so without it the controls would go dead.
    function syncMacWallpaperHitPanels() {
        if (process.platform !== 'darwin') {
            return;
        }
        const controller = getMacWallpaperController();
        const live = isMacWallpaperActive
            && isMacWallpaperInteractionEnabled
            && !macWallpaperPendingEnter
            && controller
            && controller.isRunning()
            && getMainWindow()
            && !getMainWindow().isDestroyed();
        if (!live) {
            if (macWallpaperStageManagerTimer) {
                clearInterval(macWallpaperStageManagerTimer);
                macWallpaperStageManagerTimer = null;
            }
            if (macWallpaperClickGuardInstance) {
                macWallpaperClickGuardInstance.stop();
            }
            if (macWallpaperHitPanelsInstance) {
                macWallpaperHitPanelsInstance.clear();
            }
            return;
        }
        if (!macWallpaperStageManagerTimer) {
            macWallpaperStageState = readMacWallpaperStageState();
            macWallpaperStageManagerTimer = setInterval(() => {
                const next = readMacWallpaperStageState();
                const prev = macWallpaperStageState;
                if (next.enabled !== prev.enabled || next.hidesDesktopItems !== prev.hidesDesktopItems || next.trusted !== prev.trusted) {
                    macWallpaperStageState = next;
                    syncMacWallpaperHitPanels();
                }
            }, MAC_WALLPAPER_STAGE_MANAGER_POLL_MS);
            if (typeof macWallpaperStageManagerTimer.unref === 'function') {
                macWallpaperStageManagerTimer.unref();
            }
        }
        try {
            const bounds = getMainWindow().getBounds();
            const frame = { x: bounds.x, y: bounds.y, width: bounds.width, height: bounds.height };
            const stage = macWallpaperStageState;
            const coversWhole = coversWholeWallpaper(stage);
            const wantsGuard = stage.enabled && !stage.hidesDesktopItems;
            let guardRunning = false;
            if (wantsGuard && stage.trusted) {
                guardRunning = getMacWallpaperClickGuard().start(frame);
            } else if (macWallpaperClickGuardInstance) {
                macWallpaperClickGuardInstance.stop();
            }
            // Granted while Folia was running: macOS can report the grant but refuse the tap until Folia
            // restarts. Same one-time hint, which says to restart Folia.
            const staleGrant = wantsGuard && stage.trusted && !guardRunning
                && macWallpaperClickGuardInstance?.lastFailure() === 'tap-failed';
            if (staleGrant && !macWallpaperAccessibilityHinted) {
                macWallpaperAccessibilityHinted = true;
                notifyMacWallpaperAccessibilitySuggested();
            }
            if (wantsGuard && !stage.trusted && !macWallpaperAccessibilityHinted
                && store.get(WALLPAPER_MAC_ACCESSIBILITY_ASKED_KEY) !== true) {
                macWallpaperAccessibilityHinted = true;
                store.set(WALLPAPER_MAC_ACCESSIBILITY_ASKED_KEY, true);
                getMacWallpaperClickGuard().requestAccess();
                notifyMacWallpaperAccessibilitySuggested();
            }
            const rects = coversWhole
                ? [frame]
                : toScreenHitRects(macWallpaperHitRects, bounds, getMainWindow().webContents.getZoomFactor());
            getMacWallpaperHitPanels(controller).apply(rects);
        } catch (error) {
            console.warn('[WallpaperMac] hit panel sync failed:', error && error.message);
        }
    }

    // Stage Manager's switch and "hide desktop items", plus whether Folia holds the Accessibility
    // grant the click guard needs. Both cheap: CFPreferences and AXIsProcessTrusted, no child process.
    function readMacWallpaperStageState() {
        const stage = readStageManagerDesktop() || { enabled: false, hidesDesktopItems: false };
        return {
            enabled: stage.enabled === true,
            hidesDesktopItems: stage.hidesDesktopItems === true,
            trusted: stage.enabled === true && stage.hidesDesktopItems !== true && isAccessibilityTrusted(),
        };
    }

    // Packaged: Resources/libfolia_click_guard.dylib (built by packaging/macos/build-desktop-click-guard.mjs).
    // FOLIA_DESKTOP_CLICK_GUARD_PATH overrides it for local runs.
    function resolveMacDesktopClickGuardPath() {
        if (process.env.FOLIA_DESKTOP_CLICK_GUARD_PATH) {
            return process.env.FOLIA_DESKTOP_CLICK_GUARD_PATH;
        }
        return path.join(process.resourcesPath, 'libfolia_click_guard.dylib');
    }

    function getMacWallpaperClickGuard() {
        if (!macWallpaperClickGuardInstance) {
            macWallpaperClickGuardInstance = createMacDesktopClickGuard({ libraryPath: resolveMacDesktopClickGuardPath });
        }
        return macWallpaperClickGuardInstance;
    }

    // Stage Manager is on with the desktop icons shown and Folia lacks the Accessibility grant: clicks
    // on the bare wallpaper still send the stage aside. Asked once per session; never turns the
    // wallpaper off.
    function notifyMacWallpaperAccessibilitySuggested() {
        if (getMainWindow() && !getMainWindow().isDestroyed()) {
            getMainWindow().webContents.send('wallpaper-accessibility-suggested', null);
        }
    }

    function flushMacWallpaperPendingDrag() {
        if (macWallpaperDragTimer) {
            clearTimeout(macWallpaperDragTimer);
            macWallpaperDragTimer = null;
        }
        if (!macWallpaperPendingDrag) {
            return;
        }
        const dragEvent = macWallpaperPendingDrag;
        macWallpaperPendingDrag = null;
        sendMacWallpaperMouseEvent(dragEvent);
    }

    // The tap only reports events it verified as bare-desktop, so nothing an app/Dock/window owns is
    // ever hijacked. Down/up/scroll pass through immediately; drag events are coalesced to the latest
    // position and flushed at ~display rate so the main -> renderer IPC does not flood.
    function forwardMacWallpaperMouse(event) {
        if (!isMacWallpaperActive || !isMacWallpaperInteractionEnabled) {
            return;
        }
        if (event.kind === 'drag' || event.kind === 'rdrag') {
            macWallpaperPendingDrag = event; // only the most recent position survives
            if (!macWallpaperDragTimer) {
                macWallpaperDragTimer = setTimeout(flushMacWallpaperPendingDrag, MAC_WALLPAPER_DRAG_FLUSH_MS);
            }
            return;
        }
        flushMacWallpaperPendingDrag(); // emit any pending move first (event order + final position)
        sendMacWallpaperMouseEvent(event);
    }

    // Inject one screen-space desktop mouse event into the wallpaper renderer via sendInputEvent
    // (the behind-icons window never receives these natively). Screen point -> window content point.
    function sendMacWallpaperMouseEvent(event) {
        if (!isMacWallpaperActive || !isMacWallpaperInteractionEnabled || !getMainWindow() || getMainWindow().isDestroyed()) {
            return;
        }
        try {
            const bounds = getMainWindow().getBounds();
            const x = Math.round(event.x - bounds.x);
            const y = Math.round(event.y - bounds.y);
            const webContents = getMainWindow().webContents;
            switch (event.kind) {
                case 'down': {
                    // clickCount must be synthesised: injected events bypass the OS multi-click detector.
                    const now = Date.now();
                    const isDoubleClick = now - macWallpaperMouseDownAt.at < 500
                        && Math.abs(event.x - macWallpaperMouseDownAt.x) <= 8
                        && Math.abs(event.y - macWallpaperMouseDownAt.y) <= 8;
                    macWallpaperMouseDownAt = { at: now, x: event.x, y: event.y };
                    webContents.sendInputEvent({
                        type: 'mouseDown',
                        x,
                        y,
                        button: 'left',
                        clickCount: isDoubleClick ? 2 : 1,
                        modifiers: ['leftbuttondown'],
                    });
                    return;
                }
                case 'up':
                    webContents.sendInputEvent({ type: 'mouseUp', x, y, button: 'left', clickCount: 1 });
                    return;
                case 'drag': {
                    // Injected mouseMove events carry no button state of their own; the modifier is what
                    // keeps MouseEvent.buttons=1 so Chromium does not tear the drag down mid-gesture.
                    webContents.sendInputEvent({ type: 'mouseMove', x, y, modifiers: ['leftbuttondown'] });
                    return;
                }
                case 'rdrag': {
                    // Right-drag mirrors the left-drag case with the right-button modifier (buttons=2).
                    webContents.sendInputEvent({ type: 'mouseMove', x, y, modifiers: ['rightbuttondown'] });
                    return;
                }
                case 'rdown':
                    webContents.sendInputEvent({
                        type: 'mouseDown',
                        x,
                        y,
                        button: 'right',
                        clickCount: 1,
                        modifiers: ['rightbuttondown'],
                    });
                    return;
                case 'rup':
                    webContents.sendInputEvent({ type: 'mouseUp', x, y, button: 'right', clickCount: 1 });
                    return;
                case 'move': {
                    if (x < 0 || y < 0 || x > bounds.width || y > bounds.height) {
                        return; // nothing to hover outside the window
                    }
                    webContents.sendInputEvent({ type: 'mouseMove', x, y });
                    return;
                }
                case 'scroll': {
                    if (x < 0 || y < 0 || x > bounds.width || y > bounds.height) {
                        return;
                    }
                    // Quartz line deltas scale to CSS px for Chromium's mouseWheel (calibrated with the same
                    // multiplier the reference implementation uses on-device).
                    webContents.sendInputEvent({
                        type: 'mouseWheel',
                        x,
                        y,
                        deltaX: (event.dx || 0) * 16,
                        deltaY: (event.dy || 0) * 16,
                        canScroll: true,
                    });
                    return;
                }
                default:
                    break;
            }
        } catch {
            // ignore
        }
    }
    return {
        isActive: () => isMacWallpaperActive,
        isModeEnabled: () => process.platform === 'darwin' && isWallpaperModeEnabled(),
        canEnter() {
            const controller = getMacWallpaperController();
            return Boolean(controller && controller.isAvailable() && controller.hasPermission());
        },
        notifyModeChanged: notifyMacWallpaperModeChanged,
        reassertFrameIfActive() {
            if (!isMacWallpaperActive || macWallpaperPendingEnter) {
                return false;
            }
            const win = getMainWindow();
            if (!win || win.isDestroyed()) {
                return false;
            }
            applyMacWallpaperFrame();
            applyMacAmbientLevel();
            return true;
        },
        enter: enterMacWallpaperMode,
        exit: exitMacWallpaperMode,
        rebindToCurrentWindow: rebindMacWallpaperSessionToCurrentWindow,
        configureDockRecovery() {
            const controller = getMacWallpaperController();
            if (controller) {
                controller.configureDockRecovery();
                void controller.recoverStrandedDock();
            }
        },
        cleanupForQuit() {
            if (macWallpaperTapRetryTimer) {
                clearTimeout(macWallpaperTapRetryTimer);
                macWallpaperTapRetryTimer = null;
            }
            if (macWallpaperDragTimer) {
                clearTimeout(macWallpaperDragTimer);
                macWallpaperDragTimer = null;
            }
            macWallpaperPendingDrag = null;
            isMacWallpaperActive = false;
            isMacWallpaperInteractionEnabled = false;
            macWallpaperSavedState = null;
            const macController = getMacWallpaperController();
            if (macWallpaperStageManagerTimer) {
                clearInterval(macWallpaperStageManagerTimer);
                macWallpaperStageManagerTimer = null;
            }
            if (macWallpaperClickGuardInstance) {
                macWallpaperClickGuardInstance.stop();
            }
            if (macWallpaperHitPanelsInstance) {
                macWallpaperHitPanelsInstance.destroy();
            }
            if (macController) {
                try {
                    macController.stop();
                } catch {
                    // ignore
                }
                try {
                    macController.restoreDockSync();
                } catch {
                    // ignore
                }
            }
        },
        setHitRegions(rects) {
            macWallpaperHitRects = Array.isArray(rects) ? rects.slice(0, MAX_HIT_PANELS) : [];
            syncMacWallpaperHitPanels();
        },
        setInteractionEnabled(enabled) {
            if (!isMacWallpaperActive) {
                return;
            }
            isMacWallpaperInteractionEnabled = Boolean(enabled);
            if (isMacWallpaperInteractionEnabled) {
                startMacWallpaperInteraction();
            } else {
                stopMacWallpaperInteraction();
            }
        },
        applyDockAutohideSetting(enabled) {
            if (!isMacWallpaperActive) {
                return;
            }
            const macController = getMacWallpaperController();
            if (!macController) {
                return;
            }
            if (enabled) {
                try {
                    if (macController.isDockAtBottom()) {
                        void macController.setDockAutohide(true);
                    }
                } catch {
                    // ignore
                }
            } else {
                void macController.restoreDock();
            }
        },
    };
}

module.exports = { createMacWallpaperMode };
