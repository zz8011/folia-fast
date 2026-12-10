'use strict';

// electron/debug/renderedFonts.cjs：调试用，报告主窗口里一个选择器匹配到的元素实际渲染用的字体（声明的样式和平台字体）。

function createRenderedFontReportHost(deps) {
    const { ipcMain, getMainWindow, isTrustedMainWindowContents } = deps;

    function normalizeDebugSelector(selector) {
        if (typeof selector !== 'string') {
            return '';
        }

        return selector.trim().slice(0, 512);
    }

    async function withMainWindowDebugger(task) {
        const mainWindow = getMainWindow();
        if (!mainWindow || mainWindow.isDestroyed()) {
            throw new Error('Main window is not available.');
        }

        const { debugger: webDebugger } = mainWindow.webContents;
        const attachedHere = !webDebugger.isAttached();

        if (attachedHere) {
            webDebugger.attach('1.3');
        }

        try {
            await webDebugger.sendCommand('DOM.enable');
            await webDebugger.sendCommand('CSS.enable');
            return await task(webDebugger);
        } finally {
            if (attachedHere && webDebugger.isAttached()) {
                webDebugger.detach();
            }
        }
    }

    async function getRenderedFontReport(selector) {
        const normalizedSelector = normalizeDebugSelector(selector);

        if (!normalizedSelector) {
            throw new Error('A non-empty CSS selector is required.');
        }

        const mainWindow = getMainWindow();
        if (!mainWindow || mainWindow.isDestroyed()) {
            throw new Error('Main window is not available.');
        }

        const elementSummary = await mainWindow.webContents.executeJavaScript(`
            (() => {
                const element = document.querySelector(${JSON.stringify(normalizedSelector)});
                if (!element) {
                    return null;
                }

                const style = window.getComputedStyle(element);
                return {
                    selector: ${JSON.stringify(normalizedSelector)},
                    tagName: element.tagName,
                    className: element.className || '',
                    textSample: (element.textContent || '').trim().slice(0, 160),
                    declaredFontFamily: style.fontFamily,
                    declaredFontSize: style.fontSize,
                    declaredFontWeight: style.fontWeight,
                };
            })()
        `, true);

        if (!elementSummary) {
            throw new Error(`No element matched selector: ${normalizedSelector}`);
        }

        const platformFonts = await withMainWindowDebugger(async (webDebugger) => {
            const { root } = await webDebugger.sendCommand('DOM.getDocument', { depth: -1 });
            const { nodeId } = await webDebugger.sendCommand('DOM.querySelector', {
                nodeId: root.nodeId,
                selector: normalizedSelector,
            });

            if (!nodeId) {
                throw new Error(`No element matched selector: ${normalizedSelector}`);
            }

            const result = await webDebugger.sendCommand('CSS.getPlatformFontsForNode', { nodeId });
            return Array.isArray(result.fonts) ? result.fonts : [];
        });

        return {
            ...elementSummary,
            platformFonts,
        };
    }

    function registerIpc() {
        ipcMain.handle('debug-get-rendered-fonts', async (event, selector) => {
            if (!isTrustedMainWindowContents(event.sender)) {
                throw new Error('Untrusted renderer attempted to read rendered font data.');
            }

            return getRenderedFontReport(selector);
        });
    }

    return { registerIpc };
}

module.exports = { createRenderedFontReportHost };

