import { createRequire } from 'module';
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// test/unit/electron/macWallpaperMode.test.ts
// 钉住 electron/macWallpaperMode.cjs 的公开接线：非 darwin / 无窗口退化、激活态 frame/ambient 重申、
// before-quit 清理、点击区上限裁剪、鼠标穿透开关，以及 main.cjs 里的五处委托与 IPC 守卫。

const require = createRequire(import.meta.url);
const { createMacWallpaperMode } = require('../../../electron/macWallpaperMode.cjs') as {
    createMacWallpaperMode: (deps: Record<string, unknown>) => MacWallpaperMode;
};

type Rect = { x: number; y: number; width: number; height: number };
type MacWallpaperMode = {
    isActive: () => boolean;
    isModeEnabled: () => boolean;
    canEnter: () => boolean;
    notifyModeChanged: () => void;
    reassertFrameIfActive: () => boolean;
    enter: () => boolean;
    exit: () => boolean;
    rebindToCurrentWindow: () => boolean;
    configureDockRecovery: () => void;
    cleanupForQuit: () => void;
    setHitRegions: (rects: unknown) => void;
    setInteractionEnabled: (enabled: boolean) => void;
    applyDockAutohideSetting: (enabled: boolean) => void;
};

const realPlatform = process.platform;
const setPlatform = (platform: NodeJS.Platform) => {
    Object.defineProperty(process, 'platform', { value: platform, configurable: true });
};

const makeWindow = () => ({
    isDestroyed: () => false,
    getBounds: (): Rect => ({ x: 0, y: 0, width: 100, height: 100 }),
    isFullScreen: () => false,
    isSimpleFullScreen: () => false,
    isResizable: () => true,
    isMovable: () => true,
    isMaximizable: () => true,
    isMaximized: () => false,
    isMinimized: () => false,
    isVisible: () => true,
    setVisibleOnAllWorkspaces: vi.fn(),
    setIgnoreMouseEvents: vi.fn(),
    setSimpleFullScreen: vi.fn(),
    setFullScreen: vi.fn(),
    setBounds: vi.fn(),
    setResizable: vi.fn(),
    setMovable: vi.fn(),
    setMaximizable: vi.fn(),
    setVibrancy: vi.fn(),
    unmaximize: vi.fn(),
    restore: vi.fn(),
    showInactive: vi.fn(),
    show: vi.fn(),
    focus: vi.fn(),
    once: vi.fn(),
    webContents: {
        send: vi.fn(),
        getZoomFactor: () => 1,
        sendInputEvent: vi.fn(),
    },
    __wallpaperGeometry: false,
});

const makeController = () => ({
    isAvailable: () => true,
    hasPermission: () => true,
    requestPermission: vi.fn(),
    isRunning: () => true,
    start: vi.fn(() => true),
    stop: vi.fn(),
    setLevel: vi.fn(),
    desktopLevel: () => -1,
    normalLevel: () => 0,
    setDockAutohide: vi.fn(() => Promise.resolve()),
    restoreDock: vi.fn(() => Promise.resolve()),
    restoreDockSync: vi.fn(),
    isDockAtBottom: () => true,
    configureDockRecovery: vi.fn(),
    recoverStrandedDock: vi.fn(() => Promise.resolve()),
    clearAutoHidePresentationOptions: vi.fn(() => true),
});

const makeStore = () => ({ get: vi.fn(), set: vi.fn() });

const buildMode = (overrides: Record<string, unknown> = {}) => {
    const store = (overrides.store as ReturnType<typeof makeStore>) ?? makeStore();
    const window = (overrides.getMainWindow as () => unknown)?.() ?? makeWindow();
    const deps: Record<string, unknown> = {
        app: { getPath: () => '/tmp/folia' },
        screen: { getPrimaryDisplay: () => ({ bounds: { x: 0, y: 0, width: 100, height: 100 } }) },
        store,
        getMainWindow: () => window,
        getMainWindowAlwaysOnTop: () => false,
        setMainWindowAlwaysOnTop: vi.fn(),
        refreshBackgroundThrottling: vi.fn(),
        isWallpaperModeEnabled: () => false,
        getChosenOrPrimaryWallpaperDisplay: () => ({ bounds: { x: 0, y: 0, width: 100, height: 100 } }),
        getStoredWindowState: () => ({ bounds: null, isMaximized: false }),
        isTransparentPlayerBackgroundEnabled: () => false,
        setMainWindowClickThroughEnabled: vi.fn(),
        refreshTrayMenu: vi.fn(),
        getPublicSettings: () => ({}),
        createMacWallpaperController: () => makeController(),
        MAX_HIT_PANELS: 8,
        coversWholeWallpaper: () => false,
        createMacWallpaperHitPanels: () => ({ apply: vi.fn(), clear: vi.fn(), destroy: vi.fn() }),
        readStageManagerDesktop: () => ({ enabled: false, hidesDesktopItems: false }),
        toScreenHitRects: (rects: unknown[]) => rects,
        createMacDesktopClickGuard: () => ({
            start: vi.fn(() => true),
            stop: vi.fn(),
            lastFailure: () => null,
            requestAccess: vi.fn(),
        }),
        isAccessibilityTrusted: () => false,
        ...overrides,
    };
    return { mode: createMacWallpaperMode(deps), deps, store };
};

beforeEach(() => {
    vi.useFakeTimers();
});

afterEach(() => {
    setPlatform(realPlatform);
    vi.restoreAllMocks();
    vi.useRealTimers();
});

describe('非 darwin / 无窗口安全退化', () => {
    it('非 darwin：enter / reassert / exit 都拒绝，canEnter 与 isModeEnabled 为假', () => {
        setPlatform('linux');
        const { mode } = buildMode();

        expect(mode.isModeEnabled()).toBe(false);
        expect(mode.canEnter()).toBe(false);
        expect(mode.enter()).toBe(false);
        expect(mode.reassertFrameIfActive()).toBe(false);
        expect(mode.exit()).toBe(false);
        expect(mode.isActive()).toBe(false);
    });

    it('darwin 但没有主窗口：enter 与 reassert 安全退回', () => {
        setPlatform('darwin');
        const { mode } = buildMode({ getMainWindow: () => null });

        expect(mode.enter()).toBe(false);
        expect(mode.reassertFrameIfActive()).toBe(false);
        expect(mode.isActive()).toBe(false);
    });

    it('setInteractionEnabled / setHitRegions 在未激活时不会崩溃', () => {
        setPlatform('darwin');
        const { mode } = buildMode({ getMainWindow: () => null });

        expect(() => mode.setInteractionEnabled(true)).not.toThrow();
        expect(() => mode.setHitRegions([{ x: 1, y: 2, width: 3, height: 4 }])).not.toThrow();
    });
});

describe('激活态 frame/ambient 重申', () => {
    it('进入后 isActive 为真，reassert 重新套用 frame 与 ambient level', () => {
        setPlatform('darwin');
        const window = makeWindow();
        const controller = makeController();
        const { mode } = buildMode({
            getMainWindow: () => window,
            createMacWallpaperController: () => controller,
        });

        expect(mode.enter()).toBe(true);
        expect(mode.isActive()).toBe(true);
        expect(controller.setLevel).toHaveBeenCalled();
        expect(controller.setDockAutohide).toHaveBeenCalledWith(true);
        expect(window.setSimpleFullScreen).toHaveBeenCalledWith(true);
        expect(window.webContents.send).toHaveBeenCalledWith('wallpaper-mode-changed', expect.anything());

        controller.setLevel.mockClear();
        expect(mode.reassertFrameIfActive()).toBe(true);
        expect(controller.setLevel).toHaveBeenCalled();
    });

    it('非激活或窗口已销毁时 reassert 返回假且不触 level', () => {
        setPlatform('darwin');
        const controller = makeController();
        const { mode } = buildMode({ createMacWallpaperController: () => controller });

        expect(mode.reassertFrameIfActive()).toBe(false);
        expect(controller.setLevel).not.toHaveBeenCalled();
    });
});

describe('before-quit 完整清理', () => {
    it('清 Stage Manager 计时器、clickGuard/hitPanels 停止、restoreDockSync 调用、状态归零', () => {
        setPlatform('darwin');
        const window = makeWindow();
        const controller = makeController();
        const hitPanels = { apply: vi.fn(), clear: vi.fn(), destroy: vi.fn() };
        const clickGuard = { start: vi.fn(() => true), stop: vi.fn(), lastFailure: () => null, requestAccess: vi.fn() };
        const { mode } = buildMode({
            getMainWindow: () => window,
            createMacWallpaperController: () => controller,
            createMacWallpaperHitPanels: () => hitPanels,
            createMacDesktopClickGuard: () => clickGuard,
            readStageManagerDesktop: () => ({ enabled: true, hidesDesktopItems: false }),
            isAccessibilityTrusted: () => true,
        });
        expect(mode.enter()).toBe(true);

        const clearIntervalSpy = vi.spyOn(global, 'clearInterval');
        mode.cleanupForQuit();

        expect(controller.stop).toHaveBeenCalled();
        expect(controller.restoreDockSync).toHaveBeenCalled();
        expect(hitPanels.destroy).toHaveBeenCalled();
        expect(clickGuard.stop).toHaveBeenCalled();
        expect(mode.isActive()).toBe(false);
        expect(clearIntervalSpy).toHaveBeenCalled();
    });

    it('tap 持续失败时清掉重试计时器', () => {
        setPlatform('darwin');
        const window = makeWindow();
        const controller = makeController();
        controller.start = vi.fn(() => false);
        const { mode } = buildMode({
            getMainWindow: () => window,
            createMacWallpaperController: () => controller,
        });
        expect(mode.enter()).toBe(true);

        const clearTimeoutSpy = vi.spyOn(global, 'clearTimeout');
        mode.cleanupForQuit();

        expect(clearTimeoutSpy).toHaveBeenCalled();
        expect(mode.isActive()).toBe(false);
    });
});

describe('setHitRegions 上限裁剪', () => {
    it('按 MAX_HIT_PANELS 裁剪，非数组输入兜底为空', () => {
        setPlatform('darwin');
        const window = makeWindow();
        const controller = makeController();
        const hitPanels = { apply: vi.fn(), clear: vi.fn(), destroy: vi.fn() };
        const { mode } = buildMode({
            getMainWindow: () => window,
            createMacWallpaperController: () => controller,
            createMacWallpaperHitPanels: () => hitPanels,
            MAX_HIT_PANELS: 2,
            toScreenHitRects: (rects: unknown[]) => rects,
        });
        expect(mode.enter()).toBe(true);
        hitPanels.apply.mockClear();

        mode.setHitRegions([{ x: 1 }, { x: 2 }, { x: 3 }, { x: 4 }]);
        expect(hitPanels.apply).toHaveBeenCalledWith([{ x: 1 }, { x: 2 }]);

        hitPanels.apply.mockClear();
        mode.setHitRegions('not-an-array');
        expect(hitPanels.apply).toHaveBeenCalledWith([]);
    });
});

describe('setInteractionEnabled 开关切换', () => {
    it('关时停 tap，开时重新启动 tap', () => {
        setPlatform('darwin');
        const window = makeWindow();
        const controller = makeController();
        const { mode } = buildMode({
            getMainWindow: () => window,
            createMacWallpaperController: () => controller,
        });
        expect(mode.enter()).toBe(true);
        controller.start.mockClear();
        controller.stop.mockClear();

        mode.setInteractionEnabled(false);
        expect(controller.stop).toHaveBeenCalled();

        mode.setInteractionEnabled(true);
        expect(controller.start).toHaveBeenCalled();
    });
});

describe('main.cjs 接线源码契约', () => {
    const mainCjs = fs.readFileSync(path.resolve(__dirname, '../../../electron/main.cjs'), 'utf8');

    it('五处委托与 require 都在，壁纸模式簇的内联定义已搬走', () => {
        expect(mainCjs).toContain("require('./macWallpaperMode.cjs')");
        expect(mainCjs).toContain('macWallpaperMode.reassertFrameIfActive()');
        expect(mainCjs).toContain('macWallpaperMode.cleanupForQuit()');
        expect(mainCjs).toContain('macWallpaperMode.setHitRegions(rects)');
        expect(mainCjs).toContain('macWallpaperMode.setInteractionEnabled(Boolean(nextValue))');
        expect(mainCjs).toContain('macWallpaperMode.applyDockAutohideSetting(Boolean(nextValue))');
        expect(mainCjs).not.toMatch(/^function enterMacWallpaperMode\(/m);
        expect(mainCjs).not.toMatch(/^function sendMacWallpaperMouseEvent\(/m);
    });

    it('wallpaper-hit-regions 的 IPC 守卫保留 darwin 平台与主窗口信任校验', () => {
        const handler = mainCjs.match(/ipcMain\.on\('wallpaper-hit-regions'[\s\S]*?\n\}\);/)?.[0] ?? '';
        expect(handler).toContain("process.platform !== 'darwin'");
        expect(handler).toContain('isTrustedMainWindowContents(event.sender)');
        expect(handler).toContain('macWallpaperMode.setHitRegions(rects)');
    });
});
