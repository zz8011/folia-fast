import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';

// test/unit/electron/renderedFonts.test.ts：调试用的字体报告（debug-get-rendered-fonts）搬出 main.cjs 后的来源边界、
// 选择器的收口，以及主进程调试器“谁附上的谁摘掉”。窗口和调试器都是替身，不起 Electron。

const require = createRequire(import.meta.url);
const { createRenderedFontReportHost } = require('../../../electron/debug/renderedFonts.cjs');

type Sender = { id: number } | null;
type IpcEvent = { sender: Sender };
type Report = { selector: string; tagName: string; platformFonts: Array<{ familyName: string }> };

const MAIN: Sender = { id: 1 };
const OUTSIDER: Sender = { id: 3 };
const CHANNEL = 'debug-get-rendered-fonts';
const PLATFORM_FONTS = [{ familyName: 'Noto Sans CJK SC', isCustomFont: false, glyphCount: 12 }];

const build = ({ withWindow = true, attached = false, element = { selector: '.line', tagName: 'DIV' } }: {
    withWindow?: boolean;
    attached?: boolean;
    element?: Record<string, unknown> | null;
} = {}) => {
    const handlers = new Map<string, (event: IpcEvent, ...args: unknown[]) => unknown>();
    const sendCommand = vi.fn(async (method: string) => {
        if (method === 'DOM.getDocument') {
            return { root: { nodeId: 1 } };
        }
        if (method === 'DOM.querySelector') {
            return { nodeId: element ? 7 : 0 };
        }
        if (method === 'CSS.getPlatformFontsForNode') {
            return { fonts: PLATFORM_FONTS };
        }
        return {};
    });
    // 调试器的替身记得自己此刻是不是附着着的，就像真的那样。
    let attachedNow = attached;
    const debuggerApi = {
        isAttached: vi.fn(() => attachedNow),
        attach: vi.fn(() => { attachedNow = true; }),
        detach: vi.fn(() => { attachedNow = false; }),
        sendCommand,
    };
    const mainWindow = { isDestroyed: () => false, webContents: { executeJavaScript: vi.fn(async (code: string) => { void code; return element; }), debugger: debuggerApi } };
    const host = createRenderedFontReportHost({
        ipcMain: { handle: (channel: string, handler: (event: IpcEvent, ...args: unknown[]) => unknown) => { handlers.set(channel, handler); } },
        getMainWindow: () => (withWindow ? mainWindow : null),
        isTrustedMainWindowContents: (sender: Sender) => sender === MAIN,
    });
    host.registerIpc();
    const invoke = (sender: Sender, selector: unknown) =>
        (handlers.get(CHANNEL) as (event: IpcEvent, selector: unknown) => unknown)({ sender }, selector) as Promise<Report>;
    return { handlers, invoke, mainWindow, debuggerApi, sendCommand };
};

describe('渲染字体的调试报告', () => {
    it('只登记这一条通道', () => {
        expect([...build().handlers.keys()]).toEqual([CHANNEL]);
    });

    it('不是主窗口来的：拒掉，页面脚本和调试器都不碰', async () => {
        for (const sender of [OUTSIDER, null]) {
            const { invoke, mainWindow, debuggerApi } = build();
            await expect(invoke(sender, '.line')).rejects.toThrow('Untrusted renderer attempted to read rendered font data.');
            expect(mainWindow.webContents.executeJavaScript).not.toHaveBeenCalled();
            expect(debuggerApi.attach).not.toHaveBeenCalled();
        }
    });

    it('选择器不是字符串、是空的或只有空白：一句话拒掉，什么都不执行', async () => {
        const { invoke, mainWindow, debuggerApi } = build();
        for (const selector of [undefined, null, 42, {}, '', '   ']) {
            await expect(invoke(MAIN, selector)).rejects.toThrow('A non-empty CSS selector is required.');
        }
        expect(mainWindow.webContents.executeJavaScript).not.toHaveBeenCalled();
        expect(debuggerApi.attach).not.toHaveBeenCalled();
    });

    it('选择器先去掉首尾空白，再截到 512 个字符', async () => {
        const expected = '.a'.repeat(256);
        const { invoke, mainWindow, debuggerApi } = build();
        await invoke(MAIN, `   ${'.a'.repeat(300)}   `);

        const script = mainWindow.webContents.executeJavaScript.mock.calls[0][0] as string;
        expect(script).toContain(`document.querySelector(${JSON.stringify(expected)})`);
        expect(debuggerApi.sendCommand).toHaveBeenCalledWith('DOM.querySelector', { nodeId: 1, selector: expected });
    });

    it('主窗口已经没了：说窗口不可用，什么都不执行', async () => {
        const { invoke, debuggerApi } = build({ withWindow: false });
        await expect(invoke(MAIN, '.line')).rejects.toThrow('Main window is not available.');
        expect(debuggerApi.attach).not.toHaveBeenCalled();
    });

    it('页面上找不到匹配的元素：带着选择器报出来，不去附调试器', async () => {
        const { invoke, debuggerApi } = build({ element: null });
        await expect(invoke(MAIN, '.missing')).rejects.toThrow('No element matched selector: .missing');
        expect(debuggerApi.attach).not.toHaveBeenCalled();
    });

    it('查到一半元素没了（nodeId 为 0）：报告这一步同样说找不到，调试器照样摘掉', async () => {
        const { invoke, debuggerApi } = build();
        debuggerApi.sendCommand.mockImplementation(async (method: string) => (method === 'DOM.getDocument' ? { root: { nodeId: 1 } } : { nodeId: 0 }));

        await expect(invoke(MAIN, '.line')).rejects.toThrow('No element matched selector: .line');
        expect(debuggerApi.detach).toHaveBeenCalledTimes(1);
    });

    it('报告：页面里声明的样式，加上平台实际用来画的字体', async () => {
        const { invoke, debuggerApi } = build();

        const report = await invoke(MAIN, '  .line  ');

        expect(report).toEqual({ selector: '.line', tagName: 'DIV', platformFonts: PLATFORM_FONTS });
        expect(debuggerApi.sendCommand.mock.calls.map(([method]) => method))
            .toEqual(['DOM.enable', 'CSS.enable', 'DOM.getDocument', 'DOM.querySelector', 'CSS.getPlatformFontsForNode']);
    });

    it('调试器是这里附上的：用完就摘掉；原本就附着的，留给附它的那一方', async () => {
        const attachedHere = build();
        await attachedHere.invoke(MAIN, '.line');
        expect(attachedHere.debuggerApi.attach).toHaveBeenCalledWith('1.3');
        expect(attachedHere.debuggerApi.detach).toHaveBeenCalledTimes(1);

        const alreadyAttached = build({ attached: true });
        await alreadyAttached.invoke(MAIN, '.line');
        expect(alreadyAttached.debuggerApi.attach).not.toHaveBeenCalled();
        expect(alreadyAttached.debuggerApi.detach).not.toHaveBeenCalled();
    });

    it('调试器那一步失败了：照样摘掉，再把错误交回去', async () => {
        const { invoke, debuggerApi } = build();
        debuggerApi.sendCommand.mockImplementation(async () => { throw new Error('Debugger stepped away'); });

        await expect(invoke(MAIN, '.line')).rejects.toThrow('Debugger stepped away');
        expect(debuggerApi.attach).toHaveBeenCalledWith('1.3');
        expect(debuggerApi.detach).toHaveBeenCalledTimes(1);
    });
});

describe('main.cjs 接线', () => {
    const mainCjs = readFileSync(path.resolve(__dirname, '../../../electron/main.cjs'), 'utf8');

    it('字体报告已搬走：main.cjs 把 ipcMain、惰性取到的主窗口和主窗口判定交给宿主', () => {
        expect(mainCjs).toContain("const { createRenderedFontReportHost } = require('./debug/renderedFonts.cjs');");
        expect(mainCjs).toContain('const renderedFontReportHost = createRenderedFontReportHost({\n  ipcMain,\n  getMainWindow: () => mainWindow,\n  isTrustedMainWindowContents,\n});\nrenderedFontReportHost.registerIpc();');
        for (const gone of [`ipcMain.handle('${CHANNEL}'`, 'normalizeDebugSelector', 'withMainWindowDebugger', 'getRenderedFontReport']) {
            expect(mainCjs).not.toContain(gone);
        }
    });
});
