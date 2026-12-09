'use strict';

const path = require('path');

// electron/videoExportHost.cjs：视频导出在主进程的一侧——导出尺寸与窗口贴合、标签页捕获只给导出中的主窗口、导出前后的窗口存取与写文件的 IPC。

function createVideoExportHost(deps) {
    const {
        ipcMain,
        session,
        dialog,
        app,
        screen,
        electronWebContents,
        getMainWindow,
        isTrustedMainWindowContents,
        backgroundThrottling,
        isMainWindowFullscreen,
        setMainWindowFullscreen,
        videoExportFileWriter,
    } = deps;

    let videoExportWindowRestoreState = null;

    function sanitizeVideoExportSize(size) {
        const width = Math.round(Number(size?.width));
        const height = Math.round(Number(size?.height));

        if (!Number.isFinite(width) || !Number.isFinite(height) || width < 320 || height < 320) {
            return null;
        }

        return {
            width: Math.min(width, 3840),
            height: Math.min(height, 3840),
        };
    }

    // Resize the main window so its content area renders exactly the requested export size in
    // physical pixels. Recording captures the main webContents itself (see
    // setupVideoExportDisplayMediaHandler), so only the content area matters: OS window
    // decoration, DWM borders and the window manager never reach the captured frames, and content
    // that extends past the screen edge is still rendered and captured. Content usually lands a
    // pixel or two above the preset (DPR rounding); the renderer's frame pipeline crops that off.
    function fitMainWindowBoundsToExportSize(exportSize) {
        if (!getMainWindow() || getMainWindow().isDestroyed()) {
            return null;
        }

        // The renderer's devicePixelRatio counts the page zoom (界面缩放, #1264); window sizes are in
        // window pixels, so take it back out to get physical pixels per window pixel.
        const pageDpr = getMainWindow().__dpr && getMainWindow().__dpr > 0 ? getMainWindow().__dpr : 1;
        const zoom = getMainWindow().webContents.getZoomFactor();
        const exportDpr = zoom > 0 ? pageDpr / zoom : pageDpr;
        const cssWidth = Math.max(1, Math.round(exportSize.width / exportDpr));
        const cssHeight = Math.max(1, Math.round(exportSize.height / exportDpr));
        getMainWindow().setContentSize(cssWidth, cssHeight, false);

        // Keep the window on whichever display it already lives on and center it there. Windows
        // larger than the work area are allowed to overflow it; the capture does not depend on it.
        const workArea = screen.getDisplayMatching(getMainWindow().getBounds()).workArea;
        const bounds = getMainWindow().getBounds();
        // `| 0` folds Math.round's -0 (an overflowing window centered on an origin-0 display) into
        // 0; Electron's integer conversion rejects -0.
        getMainWindow().setPosition(
            Math.round(workArea.x + (workArea.width - bounds.width) / 2) | 0,
            Math.round(workArea.y + (workArea.height - bounds.height) / 2) | 0,
            false,
        );

        return { exportDpr, cssWidth, cssHeight };
    }

    // Video export records the main window's own webContents (Chromium tab capture) instead of
    // picking an OS window out of desktopCapturer. Matching that window by id or title is
    // unreliable — under Wayland the portal returns nameless sources whose ids never match
    // getMediaSourceId() (#632) — and a window capture also drags in DWM decoration. Tab capture
    // needs no OS capture permission, keeps rendering when the window is covered, and its frames
    // are exactly the content area. Requests are granted only to the main window while an export
    // has prepared the window, so nothing else can silently capture the player.
    function setupVideoExportDisplayMediaHandler() {
        session.defaultSession.setDisplayMediaRequestHandler((request, callback) => {
            const requester = request.frame ? electronWebContents.fromFrame(request.frame) : null;
            if (!videoExportWindowRestoreState || !isTrustedMainWindowContents(requester)) {
                callback({});
                return;
            }

            callback({ video: getMainWindow().webContents.mainFrame });
        });
    }

    function isWindowPrepared() {
        return Boolean(videoExportWindowRestoreState);
    }

    function registerIpc() {
        // Cache the main window's device pixel ratio so export window sizing can be
        // expressed in physical pixels (see resize-main-window / video-export-prepare-window).
        ipcMain.handle('report-device-pixel-ratio', (event, ratio) => {
            if (!isTrustedMainWindowContents(event.sender)) return;
            // Tab capture may raise the captured page's device scale factor while recording; that is a
            // capture artifact, not the monitor's DPR, so it must not leak into window sizing.
            if (videoExportWindowRestoreState) return;
            const dpr = Number(ratio);
            if (Number.isFinite(dpr) && dpr > 0) {
                getMainWindow().__dpr = dpr;
            }
        });

        ipcMain.handle('video-export-choose-path', async (event, defaultName, extension, displayName) => {
            if (!isTrustedMainWindowContents(event.sender)) {
                throw new Error('Untrusted renderer attempted to choose a video export path.');
            }

            if (!getMainWindow() || getMainWindow().isDestroyed()) {
                return { canceled: true, filePath: null };
            }

            const safeExtension = extension === 'mp4' ? 'mp4' : 'webm';
            const safeDisplayName = typeof displayName === 'string' && displayName.trim()
                ? displayName.trim()
                : (safeExtension === 'mp4' ? 'MP4 Video' : 'WebM Video');
            const safeDefaultName = typeof defaultName === 'string' && defaultName.trim()
                ? defaultName.replace(/[<>:"/\\|?*\x00-\x1F]/g, '_')
                : `folia-export.${safeExtension}`;
            const defaultFileName = safeDefaultName.endsWith(`.${safeExtension}`)
                ? safeDefaultName
                : `${safeDefaultName.replace(/\.[^.]+$/, '')}.${safeExtension}`;
            const result = await dialog.showSaveDialog(getMainWindow(), {
                title: 'Save video export',
                defaultPath: path.join(app.getPath('videos'), defaultFileName),
                filters: [{ name: safeDisplayName, extensions: [safeExtension] }],
            });

            return {
                canceled: result.canceled || !result.filePath,
                filePath: result.filePath || null,
            };
        });

        ipcMain.handle('video-export-prepare-window', (event, size) => {
            if (!isTrustedMainWindowContents(event.sender)) {
                throw new Error('Untrusted renderer attempted to resize the main window for export.');
            }

            const exportSize = sanitizeVideoExportSize(size);
            if (!getMainWindow() || getMainWindow().isDestroyed() || !exportSize) {
                return false;
            }

            // The renderer sends its DPR at the moment of export; the mount-time report can be missing
            // or stale, and sizing with the wrong DPR renders the content at the wrong physical size.
            const reportedDpr = Number(size?.dpr);
            if (Number.isFinite(reportedDpr) && reportedDpr > 0) {
                getMainWindow().__dpr = reportedDpr;
            }

            if (!videoExportWindowRestoreState) {
                videoExportWindowRestoreState = {
                    bounds: getMainWindow().__transparentFullscreen === true
                        ? (getMainWindow().__transparentFullscreenRestoreBounds || getMainWindow().getBounds())
                        : getMainWindow().getBounds(),
                    isMaximized: getMainWindow().isMaximized(),
                    isFullScreen: isMainWindowFullscreen(getMainWindow()),
                };
                backgroundThrottling.refresh();
            }

            if (isMainWindowFullscreen(getMainWindow())) {
                setMainWindowFullscreen(getMainWindow(), false);
            }

            if (getMainWindow().isMaximized()) {
                getMainWindow().unmaximize();
            }

            const fit = fitMainWindowBoundsToExportSize(exportSize);
            if (!fit) {
                return false;
            }
            const { exportDpr } = fit;
            getMainWindow().focus();
            return {
                success: true,
                dpr: exportDpr,
            };
        });

        ipcMain.handle('video-export-restore-window', (event) => {
            if (!isTrustedMainWindowContents(event.sender)) {
                throw new Error('Untrusted renderer attempted to restore the main window after export.');
            }

            if (!getMainWindow() || getMainWindow().isDestroyed() || !videoExportWindowRestoreState) {
                videoExportWindowRestoreState = null;
                backgroundThrottling.refresh();
                return false;
            }

            const restoreState = videoExportWindowRestoreState;
            videoExportWindowRestoreState = null;
            backgroundThrottling.refresh();
            getMainWindow().setBounds(restoreState.bounds, true);

            if (restoreState.isFullScreen) {
                setMainWindowFullscreen(getMainWindow(), true);
            } else if (restoreState.isMaximized) {
                getMainWindow().maximize();
            }

            return true;
        });

        // The export file is written chunk by chunk while recording (see videoExportFileWriter.cjs);
        // a whole-file write would need the entire video in memory and in a single IPC message.
        const assertTrustedVideoExportWriter = (event) => {
            if (!isTrustedMainWindowContents(event.sender)) {
                throw new Error('Untrusted renderer attempted to write a video export file.');
            }
        };

        ipcMain.handle('video-export-open-file', (event, filePath) => {
            assertTrustedVideoExportWriter(event);
            return videoExportFileWriter.open(filePath);
        });

        ipcMain.handle('video-export-append-chunk', (event, sessionId, data) => {
            assertTrustedVideoExportWriter(event);
            return videoExportFileWriter.append(sessionId, data);
        });

        ipcMain.handle('video-export-finish-file', (event, sessionId) => {
            assertTrustedVideoExportWriter(event);
            return videoExportFileWriter.finish(sessionId);
        });

        ipcMain.handle('video-export-abort-file', (event, sessionId) => {
            assertTrustedVideoExportWriter(event);
            return videoExportFileWriter.abort(sessionId);
        });
    }

    return {
        sanitizeSize: sanitizeVideoExportSize,
        fitMainWindowBounds: fitMainWindowBoundsToExportSize,
        setupDisplayMediaHandler: setupVideoExportDisplayMediaHandler,
        isWindowPrepared,
        registerIpc,
    };
}

module.exports = { createVideoExportHost };
