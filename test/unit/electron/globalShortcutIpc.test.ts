import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// test/unit/electron/globalShortcutIpc.test.ts：全局快捷键的 IPC 搬出 main.cjs 后的来源边界、对后端的回答、按下快捷键时转给主窗口，
// 以及退出时的释放。登记快捷键的那套规则（哪些组合算数、换了一组之后怎么增减）在 globalShortcuts.test.ts 里。electron 的
// globalShortcut 是替身。

const require = createRequire(import.meta.url);
const { createGlobalShortcutHost } = require('../../../electron/globalShortcutIpc.cjs');

type Sender = { id: number } | null;
type IpcEvent = { sender: Sender };

const MAIN: Sender = { id: 1 };
// 遥控窗口也是第一方窗口，但不是主窗口：设置快捷键只认主窗口。
const REMOTE: Sender = { id: 2 };
const OUTSIDER: Sender = { id: 3 };
const BACKEND = 'global-shortcuts-backend';
const SET = 'global-shortcuts-set';
// 一把合法的、但在替身里被系统拒掉的钥匙：模拟它正被别的程序占着。
const TAKEN = 'Control+Alt+Return';

const build = ({ ozonePlatform = 'x11', withWindow = true }: { ozonePlatform?: string; withWindow?: boolean } = {}) => {
    const handlers = new Map<string, (event: IpcEvent, ...args: unknown[]) => unknown>();
    const presses = new Map<string, () => void>();
    const globalShortcut = {
        register: vi.fn((accelerator: string, onPressed: () => void) => {
            if (accelerator === TAKEN) {
                return false;
            }
            presses.set(accelerator, onPressed);
            return true;
        }),
        unregister: vi.fn((accelerator: string) => {
            presses.delete(accelerator);
        }),
    };
    const mainWindow = { isDestroyed: () => false, webContents: { send: vi.fn() } };
    const host = createGlobalShortcutHost({
        app: { commandLine: { getSwitchValue: (name: string) => (name === 'ozone-platform' ? ozonePlatform : '') } },
        globalShortcut,
        ipcMain: { handle: (channel: string, handler: (event: IpcEvent, ...args: unknown[]) => unknown) => { handlers.set(channel, handler); } },
        getMainWindow: () => (withWindow ? mainWindow : null),
        isTrustedMainWindowContents: (sender: Sender) => sender === MAIN,
    });
    host.registerIpc();
    const invoke = (channel: string, sender: Sender, ...args: unknown[]) =>
        (handlers.get(channel) as (event: IpcEvent, ...rest: unknown[]) => unknown)({ sender }, ...args);
    return { handlers, invoke, globalShortcut, presses, mainWindow, host };
};

const realPlatform = process.platform;
const onPlatform = (platform: string) => {
    Object.defineProperty(process, 'platform', { value: platform, configurable: true });
};

beforeEach(() => {
    // 登记有增减时控制器会往控制台记一行。
    vi.spyOn(console, 'info').mockImplementation(() => {});
});

afterEach(() => {
    onPlatform(realPlatform);
    vi.restoreAllMocks();
});

describe('全局快捷键的 IPC', () => {
    it('两条通道都登记了', () => {
        expect([...build().handlers.keys()]).toEqual([BACKEND, SET]);
    });

    it('问后端：Linux 的 Wayland 上走桌面的门户，X11 和别的系统走原生的那套；谁来问都答', () => {
        onPlatform('linux');
        expect(build({ ozonePlatform: 'wayland' }).invoke(BACKEND, OUTSIDER)).toBe('portal');
        expect(build({ ozonePlatform: 'x11' }).invoke(BACKEND, MAIN)).toBe('native');

        onPlatform('darwin');
        expect(build({ ozonePlatform: 'wayland' }).invoke(BACKEND, null)).toBe('native');
    });

    it('设置快捷键只认主窗口：遥控窗口和外来的窗口都被拒，一把钥匙都没去登记', () => {
        const { invoke, globalShortcut } = build();

        for (const sender of [REMOTE, OUTSIDER, null]) {
            expect(() => invoke(SET, sender, ['Control+Alt+Space'])).toThrow('Untrusted renderer attempted to set global shortcuts.');
        }
        expect(globalShortcut.register).not.toHaveBeenCalled();
    });

    it('主窗口来设置：答的是走的那一套后端，和每一把钥匙登记上了没有；系统占着的那把如实答没登记上', () => {
        onPlatform('linux');

        const native = build();
        expect(native.invoke(SET, MAIN, ['Control+Alt+Space', TAKEN])).toEqual({
            backend: 'native',
            results: [
                { accelerator: 'Control+Alt+Space', registered: true },
                { accelerator: TAKEN, registered: false },
            ],
        });

        expect(build({ ozonePlatform: 'wayland' }).invoke(SET, MAIN, ['Control+Alt+Space']))
            .toMatchObject({ backend: 'portal', results: [{ accelerator: 'Control+Alt+Space', registered: true }] });
    });

    it('按下登记过的快捷键：把钥匙的名字转给主窗口；主窗口没了或者已经关了，什么都不做', () => {
        const withWindow = build();
        withWindow.invoke(SET, MAIN, ['Control+Alt+Space']);
        withWindow.presses.get('Control+Alt+Space')!();
        expect(withWindow.mainWindow.webContents.send).toHaveBeenCalledWith('global-shortcut-triggered', 'Control+Alt+Space');

        const noWindow = build({ withWindow: false });
        noWindow.invoke(SET, MAIN, ['Control+Alt+Space']);
        expect(() => noWindow.presses.get('Control+Alt+Space')!()).not.toThrow();

        const closedWindow = build();
        closedWindow.mainWindow.isDestroyed = () => true;
        closedWindow.invoke(SET, MAIN, ['Control+Alt+Space']);
        expect(() => closedWindow.presses.get('Control+Alt+Space')!()).not.toThrow();
        expect(closedWindow.mainWindow.webContents.send).not.toHaveBeenCalled();
    });

    it('登记快捷键的那一套用到才建：没人设置过就不去碰 globalShortcut，释放也没事；设置过的，释放时把登记过的都放开', () => {
        const idle = build();
        idle.invoke(BACKEND, MAIN);
        expect(() => idle.host.dispose()).not.toThrow();
        expect(idle.globalShortcut.register).not.toHaveBeenCalled();
        expect(idle.globalShortcut.unregister).not.toHaveBeenCalled();

        const used = build();
        used.invoke(SET, MAIN, ['Control+Alt+Space', 'Control+Alt+P']);
        used.host.dispose();
        expect(used.globalShortcut.unregister.mock.calls.map(([accelerator]) => accelerator).sort())
            .toEqual(['Control+Alt+P', 'Control+Alt+Space']);
    });
});

describe('main.cjs 接线', () => {
    const mainCjs = readFileSync(path.resolve(__dirname, '../../../electron/main.cjs'), 'utf8');

    it('全局快捷键的 IPC 已搬走：main.cjs 把 app、globalShortcut、ipcMain、惰性取到的主窗口和主窗口判定交给宿主，退出时释放', () => {
        expect(mainCjs).toContain("const { createGlobalShortcutHost } = require('./globalShortcutIpc.cjs');");
        expect(mainCjs).toContain([
            'const globalShortcutHost = createGlobalShortcutHost({',
            '  app,',
            '  globalShortcut,',
            '  ipcMain,',
            '  getMainWindow: () => mainWindow,',
            '  isTrustedMainWindowContents,',
            '});',
            'globalShortcutHost.registerIpc();',
        ].join('\n'));
        expect(mainCjs).toMatch(/app\.on\('will-quit', \(\) => \{[^}]*globalShortcutHost\.dispose\(\);/);
        for (const gone of ["ipcMain.handle('global-shortcuts-", 'getGlobalShortcutController', 'globalShortcutController', 'createGlobalShortcutController']) {
            expect(mainCjs).not.toContain(gone);
        }
    });
});
