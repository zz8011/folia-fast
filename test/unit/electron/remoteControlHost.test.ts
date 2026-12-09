import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const require = createRequire(import.meta.url);
const { createRemoteControlHost } = require('../../../electron/remoteControlHost.cjs');
const {
    REMOTE_CONTROL_CLICK_THROUGH_SETTING_KEY,
    REMOTE_CONTROL_WINDOW_POSITION_SETTING_KEY,
} = require('../../../electron/remoteControlWindowSettings.cjs');
const {
    getInitialRemoteControlWindowPosition,
    resolveRemoteControlWindowPosition,
} = require('../../../electron/remoteControlWindowGeometry.cjs');

// test/unit/electron/remoteControlHost.test.ts：遥控窗口宿主的隔离边界（来源、平台）与错误路径（无窗口、存的位置失效、队列收起）。

const ALWAYS_ON_TOP_KEY = 'REMOTE_CONTROL_ALWAYS_ON_TOP';
const MAIN = { id: 1 };
const REMOTE = { id: 2 };
const OUTSIDER = { id: 3 };
const WORK_AREA = { x: 0, y: 0, width: 1920, height: 1040 };
type Handler = (...args: unknown[]) => void;

const makeRemoteWindow = (events: Map<string, Handler>) => ({
    isDestroyed: () => false,
    isVisible: () => true,
    isMinimized: () => false,
    getBounds: () => ({ x: 300, y: 200, width: 416, height: 640 }),
    isAlwaysOnTop: () => true,
    setTitle: vi.fn(),
    show: vi.fn(),
    focus: vi.fn(),
    close: vi.fn(),
    moveTop: vi.fn(),
    setAlwaysOnTop: vi.fn(),
    setSkipTaskbar: vi.fn(),
    setBounds: vi.fn(),
    setMinimumSize: vi.fn(),
    setMaximumSize: vi.fn(),
    setIgnoreMouseEvents: vi.fn(),
    on: (event: string, handler: Handler) => { events.set(event, handler); },
    once: (event: string, handler: Handler) => { events.set(event, handler); },
    webContents: { send: vi.fn(), isDestroyed: () => false },
});
type RemoteWindow = ReturnType<typeof makeRemoteWindow>;

const build = (overrides: Record<string, unknown> = {}) => {
    const handlers = new Map<string, (event: unknown, ...args: unknown[]) => unknown>();
    const events = new Map<string, Handler>();
    const remoteWindow = makeRemoteWindow(events);
    const mainWindow = { isDestroyed: () => false, isVisible: () => false, show: vi.fn(), webContents: { send: vi.fn() } };
    const settings: Record<string, boolean> = {};
    const saved: Record<string, unknown> = {};
    let current: RemoteWindow | null = overrides.existingWindow ? remoteWindow : null;
    const shell = vi.fn<(position: unknown, presentation: unknown) => RemoteWindow>(() => remoteWindow);
    const deps: Record<string, unknown> = {
        ipcMain: { handle: (channel: string, handler: (event: unknown, ...args: unknown[]) => unknown) => handlers.set(channel, handler) },
        screen: {
            getAllDisplays: () => [{ bounds: WORK_AREA, workArea: WORK_AREA }],
            getPrimaryDisplay: () => ({ workArea: WORK_AREA }),
            getDisplayMatching: () => ({ workArea: WORK_AREA }),
            getCursorScreenPoint: () => ({ x: 0, y: 0 }),
        },
        store: { get: (key: string) => saved[key], set: vi.fn() },
        getRemoteControlWindow: () => current,
        setRemoteControlWindow: (win: RemoteWindow | null) => { current = win; },
        getMainWindow: () => mainWindow,
        getMainWindowClickThroughEnabled: () => false,
        getMainWindowAlwaysOnTop: () => false,
        createRemoteControlWindowShell: shell,
        REMOTE_CONTROL_WINDOW_TITLE: 'Folia Remote',
        REMOTE_CONTROL_ALWAYS_ON_TOP_SETTING_KEY: ALWAYS_ON_TOP_KEY,
        REMOTE_CONTROL_SKIP_TASKBAR_SETTING_KEY: 'REMOTE_CONTROL_SKIP_TASKBAR',
        WINDOW_STATE_SAVE_DEBOUNCE_MS: 300,
        onWayland: false,
        windowAlwaysOnTopSupported: true,
        isWallpaperWrapped: () => false,
        readStoredBoolean: (key: string, fallback: boolean) => (key in settings ? settings[key] : fallback),
        isTrustedMainWindowContents: (sender: { id: number } | null) => sender?.id === MAIN.id,
        isTrustedRemoteControlContents: (sender: { id: number } | null) => sender?.id === REMOTE.id,
        loadAppEntry: vi.fn(),
        refreshTrayMenu: vi.fn(),
        broadcastPlaybackSyncBridgeStatus: vi.fn(),
        getPublicSettings: () => ({}),
        ...overrides,
    };
    const host = createRemoteControlHost(deps);
    host.registerIpc();
    const invoke = (channel: string, sender: { id: number } | null, ...args: unknown[]) =>
        (handlers.get(channel) as (event: unknown, ...rest: unknown[]) => unknown)({ sender }, ...args);
    const storeSet = () => (deps.store as { set: ReturnType<typeof vi.fn> }).set;
    return { host, deps, handlers, events, remoteWindow, mainWindow, shell, saved, invoke, storeSet, current: () => current };
};

beforeEach(() => {
    vi.useFakeTimers();
    vi.spyOn(console, 'info').mockImplementation(() => {});
});

afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
});

describe('遥控 IPC 的来源边界', () => {
    // main：只认主窗口；remote：只认遥控窗口；both：两个都认。
    const scope: Record<string, 'main' | 'remote' | 'both'> = {
        'remote-control-open': 'main',
        'remote-control-toggle': 'main',
        'remote-control-publish-snapshot': 'main',
        'remote-control-close': 'both',
        'remote-control-get-always-on-top': 'both',
        'remote-control-get-window-settings': 'both',
        'remote-control-get-snapshot': 'both',
        'remote-control-set-always-on-top': 'remote',
        'remote-control-get-pointer-inside': 'remote',
        'remote-control-set-queue-expansion': 'remote',
    };

    const acceptedBy = (allowed: 'main' | 'remote' | 'both', sender: { id: number } | null) =>
        sender !== null && (allowed === 'both' || (allowed === 'main' ? sender === MAIN : sender === REMOTE));

    it('十条通道都登记了，信任范围之外的来源一律被拒，且不碰窗口和设置', () => {
        const { handlers, invoke, shell, storeSet } = build();
        expect([...handlers.keys()].sort()).toEqual(Object.keys(scope).sort());

        for (const [channel, allowed] of Object.entries(scope)) {
            // 外人和不相关的那扇窗口一律不执行处理函数：遥控窗口自己开不了自己，主窗口也改不了遥控窗口的开关。
            for (const sender of [MAIN, REMOTE, OUTSIDER, null].filter(candidate => !acceptedBy(allowed, candidate))) {
                expect(() => invoke(channel, sender, null, {}), `${channel} <- ${sender?.id}`).toThrow(/Untrusted renderer/);
            }
        }
        expect(shell).not.toHaveBeenCalled();
        expect(storeSet()).not.toHaveBeenCalled();
    });

    it('信任范围之内的来源都放行', () => {
        const { invoke } = build();
        for (const [channel, allowed] of Object.entries(scope)) {
            for (const sender of [MAIN, REMOTE].filter(candidate => acceptedBy(allowed, candidate))) {
                expect(() => invoke(channel, sender, null, {}), `${channel} <- ${sender.id}`).not.toThrow();
            }
        }
    });

    it('没有遥控窗口时，读状态答空值而不是抛错', () => {
        const { invoke } = build();
        expect(invoke('remote-control-get-snapshot', REMOTE)).toBeNull();
        expect(invoke('remote-control-get-window-settings', REMOTE)).toMatchObject({ clickThrough: false, expandCover: true });
        expect(invoke('remote-control-close', MAIN)).toBe(false);
    });
});

describe('遥控窗口的开关', () => {
    it('窗口还在就复用：不再建窗，抬到最前，并刷新托盘和桥状态', () => {
        const { host, remoteWindow, shell, deps } = build({ existingWindow: true });

        expect(host.open()).toBe(remoteWindow);
        expect(shell).not.toHaveBeenCalled();
        expect(remoteWindow.show).toHaveBeenCalledTimes(1);
        expect(remoteWindow.focus).toHaveBeenCalledTimes(1);
        expect(deps.refreshTrayMenu).toHaveBeenCalledTimes(1);
        expect(deps.broadcastPlaybackSyncBridgeStatus).toHaveBeenCalledTimes(1);
    });

    it('窗口没了才建窗：位置用存下来的那个', () => {
        const { host, shell, saved } = build();
        saved[REMOTE_CONTROL_WINDOW_POSITION_SETTING_KEY] = { x: 300, y: 200 };

        host.open();

        expect(shell).toHaveBeenCalledTimes(1);
        const position = shell.mock.calls[0][0];
        expect(position).toEqual(resolveRemoteControlWindowPosition({ x: 300, y: 200 }, [WORK_AREA], true));
        expect(position).not.toEqual(getInitialRemoteControlWindowPosition(WORK_AREA));
    });

    it('存的位置落在已经不在的显示器上：退回居中的默认位置', () => {
        const { host, shell, saved } = build();
        saved[REMOTE_CONTROL_WINDOW_POSITION_SETTING_KEY] = { x: 99999, y: 99999 };

        host.open();

        expect(shell.mock.calls[0][0]).toEqual(getInitialRemoteControlWindowPosition(WORK_AREA));
    });

    it('建窗后记下窗口并载入遥控页；窗口关掉后放开它、停掉指针轮询，再刷新托盘和桥状态', () => {
        const { host, current, events, deps, remoteWindow } = build();

        host.open();

        expect(current()).toBe(remoteWindow);
        expect(deps.loadAppEntry).toHaveBeenCalledWith(remoteWindow, { remote: '1' });
        expect(vi.getTimerCount()).toBe(1);
        (deps.broadcastPlaybackSyncBridgeStatus as ReturnType<typeof vi.fn>).mockClear();
        (deps.refreshTrayMenu as ReturnType<typeof vi.fn>).mockClear();

        events.get('closed')!();

        expect(current()).toBeNull();
        expect(vi.getTimerCount()).toBe(0);
        expect(deps.broadcastPlaybackSyncBridgeStatus).toHaveBeenCalledTimes(1);
        expect(deps.refreshTrayMenu).toHaveBeenCalledTimes(1);
    });

    it('关掉的已经不是当前那个窗口（重建过）时，不动当前窗口和它的轮询', () => {
        const { host, current, events, deps } = build();
        host.open();
        const replacement = makeRemoteWindow(new Map());
        (deps.setRemoteControlWindow as (win: RemoteWindow) => void)(replacement);

        events.get('closed')!();

        expect(current()).toBe(replacement);
        expect(vi.getTimerCount()).toBe(1);
    });

    it('窗口关闭时记下卡片的位置，下次开在原处', () => {
        const { host, events, storeSet } = build();
        host.open();

        events.get('close')!();

        expect(storeSet()).toHaveBeenCalledTimes(1);
        const [key, value] = storeSet().mock.calls[0] as [string, { x: number; y: number }];
        expect(key).toBe(REMOTE_CONTROL_WINDOW_POSITION_SETTING_KEY);
        expect(Number.isFinite(value.x) && Number.isFinite(value.y)).toBe(true);
    });
});

describe('平台退化', () => {
    it('Wayland 上不知道光标在哪：不轮询，指针问题答 null', () => {
        const { host, invoke } = build({ onWayland: true });

        host.open();

        expect(vi.getTimerCount()).toBe(0);
        expect(invoke('remote-control-get-pointer-inside', REMOTE)).toBeNull();
    });

    it('不支持置顶的平台：读一律 false，写不落盘也不套到窗口上', () => {
        const { invoke, remoteWindow, storeSet } = build({ existingWindow: true, windowAlwaysOnTopSupported: false });

        expect(invoke('remote-control-get-always-on-top', REMOTE)).toBe(false);
        expect(invoke('remote-control-set-always-on-top', REMOTE, true)).toBe(false);
        expect(storeSet()).not.toHaveBeenCalled();
        expect(remoteWindow.setAlwaysOnTop).not.toHaveBeenCalled();
    });

    it('支持置顶的平台：遥控窗口的开关落盘并以 screen-saver 层级套到窗口上', () => {
        const { invoke, remoteWindow, storeSet } = build({ existingWindow: true });

        expect(invoke('remote-control-set-always-on-top', REMOTE, true)).toBe(true);
        expect(storeSet()).toHaveBeenCalledWith(ALWAYS_ON_TOP_KEY, true);
        expect(remoteWindow.setAlwaysOnTop).toHaveBeenCalledWith(true, 'screen-saver');
    });
});

describe('save-settings 的六个开关（applySavedSetting）', () => {
    it('置顶只套到窗口上：save-settings 自己落盘，这里不重复写', () => {
        const { host, remoteWindow, storeSet } = build({ existingWindow: true });

        host.applySavedSetting(ALWAYS_ON_TOP_KEY, true);

        expect(remoteWindow.setAlwaysOnTop).toHaveBeenCalledWith(true, 'screen-saver');
        expect(remoteWindow.moveTop).toHaveBeenCalledTimes(1);
        expect(storeSet()).not.toHaveBeenCalled();
    });

    it('点击穿透通知遥控窗口并刷新托盘；别的键什么都不做', () => {
        const { host, deps, remoteWindow } = build({ existingWindow: true });

        host.applySavedSetting(REMOTE_CONTROL_CLICK_THROUGH_SETTING_KEY, true);

        expect(host.isClickThroughEnabled()).toBe(true);
        expect(remoteWindow.webContents.send).toHaveBeenCalledWith('remote-control-window-settings-changed', expect.objectContaining({ clickThrough: true }));
        expect(deps.refreshTrayMenu).toHaveBeenCalledTimes(1);
        (remoteWindow.webContents.send as ReturnType<typeof vi.fn>).mockClear();

        host.applySavedSetting('UNRELATED_KEY', true);

        expect(remoteWindow.webContents.send).not.toHaveBeenCalled();
        expect(deps.refreshTrayMenu).toHaveBeenCalledTimes(1);
    });

    it('窗口已经没了：开关照样记下状态，不往窗口上套', () => {
        const { host, invoke } = build();

        expect(() => host.applySavedSetting(ALWAYS_ON_TOP_KEY, true)).not.toThrow();
        expect(invoke('remote-control-get-always-on-top', REMOTE)).toBe(true);
    });

    it('托盘解锁：setClickThroughEnabled 落盘、通知遥控窗口并刷新托盘', () => {
        const { host, deps, storeSet } = build({ existingWindow: true });

        expect(host.setClickThroughEnabled(false)).toBe(false);
        expect(host.isClickThroughEnabled()).toBe(false);
        expect(storeSet()).toHaveBeenCalledWith(REMOTE_CONTROL_CLICK_THROUGH_SETTING_KEY, false);
        expect(deps.refreshTrayMenu).toHaveBeenCalledTimes(1);
    });
});

describe('快照与队列', () => {
    it('歌词和队列只在本次带来时才换；没带队列的那次不把队列转发给遥控窗口', () => {
        const { invoke, remoteWindow } = build({ existingWindow: true });
        const send = remoteWindow.webContents.send;

        expect(invoke('remote-control-publish-snapshot', MAIN, { playing: true, lyrics: ['a'], queue: ['q1'] })).toBe(true);
        expect(send).toHaveBeenLastCalledWith('remote-control-snapshot', expect.objectContaining({ playing: true, lyrics: ['a'], queue: ['q1'] }));

        invoke('remote-control-publish-snapshot', MAIN, { playing: false });
        const forwarded = send.mock.calls[1][1] as Record<string, unknown>;
        expect(forwarded).toMatchObject({ playing: false, lyrics: ['a'] });
        expect(Object.prototype.hasOwnProperty.call(forwarded, 'queue')).toBe(false);
        // 遥控窗口自己来读时，拿到的是完整的最后一份。
        expect(invoke('remote-control-get-snapshot', REMOTE)).toMatchObject({ playing: false, lyrics: ['a'], queue: ['q1'] });

        invoke('remote-control-publish-snapshot', MAIN, null);
        expect(invoke('remote-control-get-snapshot', REMOTE)).toBeNull();
    });

    // PR #20 留下的 P2-1：补丁自己也可能带队列（队列变了，又正好发了一次补丁）。遥控窗口在时，
    // 转发给它的那份照样要把 queue 剥掉；完整的最后一份只在它自己来读时才给。
    it('补丁快照带了 queue：遥控窗口在时，转发给它的那份不含 queue，完整的一份留给它自己来读', () => {
        const { host, invoke, remoteWindow } = build({ existingWindow: true });
        const send = remoteWindow.webContents.send;

        invoke('remote-control-publish-snapshot', MAIN, { playing: true, queue: ['q1'] });
        host.patchSnapshot({ playing: false, queue: ['q2'] });

        expect(send).toHaveBeenCalledTimes(2);
        const [channel, forwarded] = send.mock.calls[1] as [string, Record<string, unknown>];
        expect(channel).toBe('remote-control-snapshot');
        // 主窗口的两个开关随每份快照一起带过去；队列不在里面。
        expect(forwarded).toEqual({ playing: false, mainWindowClickThroughEnabled: false, mainWindowAlwaysOnTop: false });
        expect(Object.prototype.hasOwnProperty.call(forwarded, 'queue')).toBe(false);
        // 遥控窗口自己来读时，拿到的是合并后的那一份，带着新的队列。
        expect(invoke('remote-control-get-snapshot', REMOTE))
            .toEqual({ playing: false, mainWindowClickThroughEnabled: false, mainWindowAlwaysOnTop: false, queue: ['q2'] });
    });

    it('没有遥控窗口时发布快照不抛错', () => {
        const { host, invoke } = build();
        expect(invoke('remote-control-publish-snapshot', MAIN, { playing: true })).toBe(true);
        expect(() => host.patchSnapshot({ playing: false })).not.toThrow();
        expect(invoke('remote-control-get-snapshot', MAIN)).toMatchObject({ playing: false });
    });

    it('队列：preview 只回答不改窗口；高度无效就把队列收起', () => {
        const { invoke, remoteWindow } = build({ existingWindow: true });

        invoke('remote-control-set-queue-expansion', REMOTE, 300, { preview: true, direction: 'down' });
        expect(remoteWindow.setBounds).not.toHaveBeenCalled();

        expect(invoke('remote-control-set-queue-expansion', REMOTE, 'tall', {})).toBeNull();
        expect(remoteWindow.setBounds).toHaveBeenCalledTimes(1);
    });
});

describe('main.cjs 接线', () => {
    const mainCjs = readFileSync(path.resolve(__dirname, '../../../electron/main.cjs'), 'utf8');
    const moduleCjs = readFileSync(path.resolve(__dirname, '../../../electron/remoteControlHost.cjs'), 'utf8');

    it('遥控簇已搬走，建窗与 isolateFirstPartyWindow 仍成对留在 main.cjs（D605 按 main.cjs 数带 preload 的窗口）', () => {
        expect(mainCjs).toContain("const { createRemoteControlHost } = require('./remoteControlHost.cjs');");
        expect(mainCjs).toContain('const remoteControlHost = createRemoteControlHost({');
        expect(mainCjs).toContain('remoteControlHost.registerIpc();');
        expect(mainCjs).toContain('remoteControlHost.applySavedSetting(key, nextValue);');
        expect(mainCjs).not.toMatch(/ipcMain\.handle\('remote-control-(open|toggle|close|publish-snapshot)'/);
        expect(moduleCjs).toMatch(/ipcMain\.handle\('remote-control-open'/);
        // 建窗交回 main.cjs 的壳：壳里建好窗口就隔离，宿主拿到的是已隔离的窗口。
        expect(moduleCjs).toContain('const win = createRemoteControlWindowShell(position, {');
        expect(moduleCjs).not.toContain('isolateFirstPartyWindow(');

        const preloadWindows = mainCjs.match(/preload: path\.join\(__dirname, 'preload\.cjs'\)/g) ?? [];
        const isolated = mainCjs.match(/\bisolateFirstPartyWindow\(win\);/g) ?? [];
        expect(preloadWindows).toHaveLength(2);
        expect(isolated).toHaveLength(preloadWindows.length);
        const shell = mainCjs.match(/function createRemoteControlWindowShell\(position, \{ alwaysOnTop, skipTaskbar \}\) \{[\s\S]*?\n\}/)?.[0] ?? '';
        expect(shell).toContain("preload: path.join(__dirname, 'preload.cjs')");
        expect(shell).toContain('isolateFirstPartyWindow(win);');
    });
});
