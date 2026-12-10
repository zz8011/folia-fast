'use strict';

const { createGlobalShortcutController, usesGlobalShortcutsPortal } = require('./globalShortcuts.cjs');

// electron/globalShortcutIpc.cjs：全局快捷键的 IPC——问后端、登记一组快捷键，触发时转给主窗口。

function createGlobalShortcutHost(deps) {
    const { app, globalShortcut, ipcMain, getMainWindow, isTrustedMainWindowContents } = deps;

    // Created on first use: globalShortcut only works once the app is ready, and the renderer asks
    // only after its window has loaded.
    let globalShortcutController = null;
    const getGlobalShortcutController = () => {
        if (!globalShortcutController) {
            globalShortcutController = createGlobalShortcutController({
                globalShortcut,
                backend: usesGlobalShortcutsPortal({ ozonePlatform: app.commandLine.getSwitchValue('ozone-platform') }) ? 'portal' : 'native',
                // TODO: macOS keeps the app running after its window closes, so the keys stay held and a
                // press with no window does nothing. Reopening the window, or letting the keys go on `closed`,
                // is undecided until it can be tried on a Mac.
                onTrigger: (accelerator) => {
                    const mainWindow = getMainWindow();
                    if (mainWindow && !mainWindow.isDestroyed()) {
                        mainWindow.webContents.send('global-shortcut-triggered', accelerator);
                    }
                },
            });
        }
        return globalShortcutController;
    };

    function registerIpc() {
        ipcMain.handle('global-shortcuts-backend', () => (
            usesGlobalShortcutsPortal({ ozonePlatform: app.commandLine.getSwitchValue('ozone-platform') }) ? 'portal' : 'native'
        ));

        ipcMain.handle('global-shortcuts-set', (event, accelerators) => {
            if (!isTrustedMainWindowContents(event.sender)) {
                throw new Error('Untrusted renderer attempted to set global shortcuts.');
            }

            return getGlobalShortcutController().apply(accelerators);
        });
    }

    return { registerIpc, dispose: () => globalShortcutController?.dispose() };
}

module.exports = { createGlobalShortcutHost };

