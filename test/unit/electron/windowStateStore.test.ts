import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';

// test/unit/electron/windowStateStore.test.ts：主窗口的位置和最大化状态搬出 main.cjs 后的行为——读回存下来的边界（落在所有屏幕之外就挪回主屏）、
// 立刻存与延后存各写什么，以及哪些窗口的位置不该存。设置、屏幕和窗口都是替身。

const require = createRequire(import.meta.url);
const { createWindowStateStore, WINDOW_STATE_SAVE_DEBOUNCE_MS } = require('../../../electron/windowStateStore.cjs');

type Bounds = { x: number; y: number; width: number; height: number };
type Options = { settings?: Record<string, unknown>; displays?: Bounds[]; wallpaperMode?: boolean; wallpaperWindows?: Set<unknown> };

const PRIMARY: Bounds = { x: 0, y: 0, width: 1920, height: 1040 };
const SIDE_MONITOR: Bounds = { x: 1920, y: 0, width: 1080, height: 1920 };
const DEFAULT_BOUNDS = { width: 1200, height: 800 };
const SAVED: Bounds = { x: 120, y: 80, width: 640, height: 480 };
const MOVED: Bounds = { x: 300, y: 240, width: 800, height: 600 };

const build = ({ settings = {}, displays = [PRIMARY], wallpaperMode = false, wallpaperWindows = new Set<unknown>() }: Options = {}) => {
    const store = { get: vi.fn((name: string) => settings[name]), set: vi.fn() };
    const screen = {
        getAllDisplays: vi.fn(() => displays.map((workArea) => ({ workArea }))),
        getPrimaryDisplay: vi.fn(() => ({ workArea: PRIMARY })),
    };
    const state = createWindowStateStore({
        store,
        screen,
        isX11WallpaperMode: () => wallpaperMode,
        isX11WallpaperWindow: (win: unknown) => wallpaperWindows.has(win),
    });
    return { ...state, store, screen };
};

const windowStub = (bounds: Bounds, { maximized = false, destroyed = false } = {}) => ({
    isDestroyed: () => destroyed,
    isMaximized: vi.fn(() => maximized),
    getBounds: vi.fn(() => bounds),
    isFullScreen: vi.fn(() => false),
    setFullScreen: vi.fn(),
});

const realPlatform = process.platform;
const onPlatform = (platform: string) => {
    Object.defineProperty(process, 'platform', { value: platform, configurable: true });
};

afterEach(() => {
    onPlatform(realPlatform);
    vi.useRealTimers();
});

describe('读回存下来的窗口状态', () => {
    it('没存过，或者存的宽高不是数：用默认的边界，不算最大化', () => {
        for (const invalid of [undefined, null, { width: 'wide', height: 600 }, { width: 640 }, { height: 480 }]) {
            const { getStoredWindowState } = build({ settings: { WINDOW_BOUNDS: invalid } });

            expect(getStoredWindowState(), String(invalid)).toEqual({ bounds: DEFAULT_BOUNDS, isMaximized: false });
        }
    });

    it('存过的边界原样读回，最大化的记号也读回', () => {
        const { getStoredWindowState } = build({ settings: { WINDOW_BOUNDS: SAVED, WINDOW_IS_MAXIMIZED: true } });

        expect(getStoredWindowState()).toEqual({ bounds: SAVED, isMaximized: true });
    });
});

describe('窗口不能落在所有屏幕之外', () => {
    it('还与某块屏幕的工作区有重叠：位置不动', () => {
        const { ensureWindowBoundsVisible } = build({ displays: [PRIMARY, SIDE_MONITOR] });
        const onSideMonitor = { x: 2000, y: 100, width: 400, height: 300 };

        expect(ensureWindowBoundsVisible(onSideMonitor)).toBe(onSideMonitor);
    });

    it('那块屏幕拔掉了：挪回主屏的正中，原来的宽高不变', () => {
        const { ensureWindowBoundsVisible } = build();

        expect(ensureWindowBoundsVisible({ x: 2000, y: 100, width: 400, height: 300 })).toEqual({ x: 760, y: 370, width: 400, height: 300 });
    });

    it('刚好贴着屏幕的边、一点没重叠：同样算看不见', () => {
        const { ensureWindowBoundsVisible } = build();

        expect(ensureWindowBoundsVisible({ x: 1920, y: 0, width: 100, height: 100 })).toEqual({ x: 910, y: 470, width: 100, height: 100 });
    });

    it('比主屏还大：缩到主屏那么大，贴着主屏的左上角', () => {
        const { ensureWindowBoundsVisible } = build();

        expect(ensureWindowBoundsVisible({ x: 5000, y: 5000, width: 4000, height: 3000 })).toEqual(PRIMARY);
    });

    it('边界里没有位置，或者一块屏幕都没有：原样交回，不去问主屏', () => {
        const notPlaced = { width: 640, height: 480 };
        expect(build().ensureWindowBoundsVisible(notPlaced)).toBe(notPlaced);

        const { ensureWindowBoundsVisible, screen } = build({ displays: [] });
        const offScreen = { x: 9000, y: 9000, width: 640, height: 480 };
        expect(ensureWindowBoundsVisible(offScreen)).toBe(offScreen);
        expect(screen.getPrimaryDisplay).not.toHaveBeenCalled();
    });
});

describe('存窗口状态', () => {
    it('立刻存：普通窗口连位置一起存，最大化的窗口只存那个记号', () => {
        const { saveWindowState, store } = build();

        saveWindowState(windowStub(SAVED));
        expect(store.set).toHaveBeenLastCalledWith({ WINDOW_IS_MAXIMIZED: false, WINDOW_BOUNDS: SAVED });

        const maximized = windowStub(SAVED, { maximized: true });
        saveWindowState(maximized);
        expect(store.set).toHaveBeenLastCalledWith({ WINDOW_IS_MAXIMIZED: true });
        expect(maximized.getBounds).not.toHaveBeenCalled();
    });

    it('延后存：最后一次移动之后等 300 毫秒才写', () => {
        vi.useFakeTimers();
        const { saveWindowState, store } = build();
        expect(WINDOW_STATE_SAVE_DEBOUNCE_MS).toBe(300);

        saveWindowState(windowStub(SAVED), { deferred: true });
        vi.advanceTimersByTime(299);
        expect(store.set).not.toHaveBeenCalled();

        vi.advanceTimersByTime(1);
        expect(store.set).toHaveBeenCalledTimes(1);
        expect(store.set).toHaveBeenLastCalledWith({ WINDOW_IS_MAXIMIZED: false, WINDOW_BOUNDS: SAVED });
    });

    it('延后存连着来：计时从头再等，到点只写最后那一次，之后不再重复写', () => {
        vi.useFakeTimers();
        const { saveWindowState, store } = build();

        saveWindowState(windowStub(SAVED), { deferred: true });
        vi.advanceTimersByTime(200);
        saveWindowState(windowStub(MOVED), { deferred: true });
        vi.advanceTimersByTime(150);
        expect(store.set).not.toHaveBeenCalled();

        vi.advanceTimersByTime(150);
        expect(store.set).toHaveBeenCalledTimes(1);
        expect(store.set).toHaveBeenLastCalledWith({ WINDOW_IS_MAXIMIZED: false, WINDOW_BOUNDS: MOVED });

        vi.advanceTimersByTime(1000);
        expect(store.set).toHaveBeenCalledTimes(1);
    });

    it('延后存的还没写就来了立刻存：以立刻存的那次为准，之前等着的那次作废', () => {
        vi.useFakeTimers();
        const { saveWindowState, store } = build();

        saveWindowState(windowStub(SAVED), { deferred: true });
        saveWindowState(windowStub(MOVED));

        expect(store.set).toHaveBeenCalledTimes(1);
        expect(store.set).toHaveBeenLastCalledWith({ WINDOW_IS_MAXIMIZED: false, WINDOW_BOUNDS: MOVED });
        expect(vi.getTimerCount()).toBe(0);

        vi.advanceTimersByTime(1000);
        expect(store.set).toHaveBeenCalledTimes(1);
    });
});

describe('这些窗口的位置不存', () => {
    /** 立刻存和延后存都不写设置，也不留定时器。 */
    const expectNothingSaved = ({ saveWindowState, store }: ReturnType<typeof build>, win: unknown) => {
        saveWindowState(win);
        saveWindowState(win, { deferred: true });
        expect(store.set).not.toHaveBeenCalled();
        expect(vi.getTimerCount()).toBe(0);
    };

    it('窗口已经没了或销毁了、X11 壁纸模式下的窗口、壁纸窗口本身', () => {
        vi.useFakeTimers();

        expectNothingSaved(build(), null);
        expectNothingSaved(build(), windowStub(SAVED, { destroyed: true }));
        expectNothingSaved(build({ wallpaperMode: true }), windowStub(SAVED));

        const wallpaperWindow = windowStub(SAVED);
        expectNothingSaved(build({ wallpaperWindows: new Set([wallpaperWindow]) }), wallpaperWindow);
    });

    it('Windows 上按壁纸摆过位置的窗口，和透明全屏中的窗口：不拿它们的边界盖掉正常窗口存下的那份', () => {
        vi.useFakeTimers();

        expectNothingSaved(build(), { ...windowStub(SAVED), __wallpaperGeometry: true });
        expectNothingSaved(build(), { ...windowStub(SAVED), __transparentFullscreen: true });
    });
});

describe('主窗口的全屏', () => {
    it('Windows 的透明壁纸窗口全屏时 isFullScreen() 不可信：以记下的记号为准，不再去问窗口', () => {
        const { isMainWindowFullscreen } = build();
        const marked = { ...windowStub(SAVED), __transparentFullscreen: true, isFullScreen: vi.fn(() => false) };

        expect(isMainWindowFullscreen(marked)).toBe(true);
        expect(marked.isFullScreen).not.toHaveBeenCalled();

        const plain = windowStub(SAVED);
        expect(isMainWindowFullscreen(plain)).toBe(false);
        expect(plain.isFullScreen).toHaveBeenCalledTimes(1);
    });

    it('Windows 的透明壁纸窗口：进全屏前先把位置存下，退出时只摘记号，不再存', () => {
        onPlatform('win32');
        const { setMainWindowFullscreen, store } = build();
        const window = { ...windowStub(SAVED), __wallpaperWindowTransparent: true };

        setMainWindowFullscreen(window, true);
        expect(store.set).toHaveBeenCalledTimes(1);
        expect(store.set).toHaveBeenLastCalledWith({ WINDOW_IS_MAXIMIZED: false, WINDOW_BOUNDS: SAVED });
        expect(window).toMatchObject({ __transparentFullscreen: true, __transparentFullscreenRestoreBounds: SAVED });
        expect(window.setFullScreen).toHaveBeenLastCalledWith(true);

        // 已经在全屏里了：窗口不动，也不重复存。
        setMainWindowFullscreen(window, true);
        expect(window.setFullScreen).toHaveBeenCalledTimes(1);
        expect(store.set).toHaveBeenCalledTimes(1);

        setMainWindowFullscreen(window, false);
        expect(window).toMatchObject({ __transparentFullscreen: false });
        expect(window.setFullScreen).toHaveBeenLastCalledWith(false);
        expect(store.set).toHaveBeenCalledTimes(1);
    });

    it('不是这一种窗口，或者不在 Windows 上：直接转给窗口，不存位置也不留记号', () => {
        const plain = windowStub(SAVED);
        onPlatform('win32');
        build().setMainWindowFullscreen(plain, true);
        expect(plain.setFullScreen).toHaveBeenCalledWith(true);
        expect(plain).not.toHaveProperty('__transparentFullscreen');

        const transparent = { ...windowStub(SAVED), __wallpaperWindowTransparent: true };
        onPlatform('linux');
        const { setMainWindowFullscreen, store } = build();
        setMainWindowFullscreen(transparent, true);
        expect(transparent.setFullScreen).toHaveBeenCalledWith(true);
        expect(transparent).not.toHaveProperty('__transparentFullscreen');
        expect(store.set).not.toHaveBeenCalled();
    });
});

describe('main.cjs 接线', () => {
    const mainCjs = readFileSync(path.resolve(__dirname, '../../../electron/main.cjs'), 'utf8');

    it('窗口状态的存取已搬走：main.cjs 把设置、屏幕和两个壁纸判定交给它，并且建在壁纸模式之前', () => {
        expect(mainCjs).toContain("const { createWindowStateStore, WINDOW_STATE_SAVE_DEBOUNCE_MS } = require('./windowStateStore.cjs');");
        const wired = [
            '} = createWindowStateStore({',
            '  store,',
            '  screen,',
            '  isX11WallpaperMode,',
            '  isX11WallpaperWindow: (win) => x11WallpaperWindows.has(win),',
            '});',
        ].join('\n');
        expect(mainCjs).toContain(wired);

        // 壁纸模式按值取用读回的那份边界：这个要建在它前面。X11 壁纸窗口的集合建在后面，所以每次现取。
        const builtAt = mainCjs.indexOf(wired);
        expect(builtAt).toBeGreaterThan(mainCjs.indexOf("require('./windowStateStore.cjs')"));
        expect(builtAt).toBeLessThan(mainCjs.indexOf('const macWallpaperMode = createMacWallpaperMode({'));
        expect(builtAt).toBeLessThan(mainCjs.indexOf('const x11WallpaperWindows = new WeakSet();'));
        for (const leftBehind of [
            'DEFAULT_WINDOW_BOUNDS', 'pendingWindowStateSave', 'windowStateSaveTimer',
            'function getStoredWindowState', 'function ensureWindowBoundsVisible', 'function saveWindowState',
            'function persistWindowStateSnapshot', 'function isMainWindowFullscreen', 'function setMainWindowFullscreen',
        ]) {
            expect(mainCjs).not.toContain(leftBehind);
        }
    });
});
