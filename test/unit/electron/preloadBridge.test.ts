import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it, vi, type Mock } from 'vitest';
import { scanPreloadChannels } from '../../../dev/dedicatus/ipc/scanIpc.mjs';

// test/unit/electron/preloadBridge.test.ts
// preload.cjs 交给渲染进程的那一座桥（window.electron）的形状。渲染进程只能经它找主进程，所以这里钉住：
// 暴露了哪些键；每个监听方法注册在哪个通道上、消息怎么送到回调、交回的解绑函数摘掉的是不是自己那一条；
// 原始的 ipcRenderer 和它的方法没有以任何形式交出去。preload 只 require('electron')：换成假的
// contextBridge / ipcRenderer 原样执行。

const ROOT = path.resolve(__dirname, '../../..');
const SOURCE = readFileSync(path.join(ROOT, 'electron/preload.cjs'), 'utf8');

type Bridge = Record<string, unknown>;
type Listener = (...args: unknown[]) => void;
type Subscribe = (callback: (...args: never[]) => void) => () => void;
type Method = (...args: unknown[]) => unknown;
interface FakeIpcRenderer {
    invoke: Mock<() => Promise<undefined>>;
    send: Mock<(channel: string, ...args: unknown[]) => void>;
    on: Mock<(channel: string, listener: Listener) => FakeIpcRenderer>;
    removeListener: Mock<(channel: string, listener: Listener) => FakeIpcRenderer>;
    removeAllListeners: Mock<(channel: string) => FakeIpcRenderer>;
}

const TOP_LEVEL_KEYS = [
    'webUtils', 'runBeatThis', 'getBeatThisGpuWeights', 'getHtdemucsGpuWeights', 'openPerfCheck',
    'getPerfCheckMetrics', 'applyPerfCheckChoice', 'logPerfCheck', 'finishPerfCheck', 'onPerfCheckState',
    'onPerfCheckApply', 'separateStems', 'setAutomixEnabled', 'getAutomixModelsPresent', 'diagMark',
    'sceneAcoustics', 'sceneScreen', 'checkLegacyModels', 'resolveLegacyModels', 'openLegacyModelsFolder',
    'debugGetState', 'debugSetState', 'debugOpenLogs', 'debugWriteRuntimeLines', 'onDebugMainLines',
    'debugRendererMemory', 'debugReportRendererMemory', 'onDebugMemorySample', 'platform', 'isLinuxX11',
    'nativeBlurSupported', 'getSettings', 'saveSettings', 'onWallpaperModeChanged', 'onWallpaperTransparentRefused',
    'onWallpaperEntryRequested', 'onWallpaperInputMonitorRequested', 'onWallpaperAccessibilitySuggested', 'getGpuPreferenceState', 'getWallpaperDisplays',
    'setWallpaperDisplay', 'onWallpaperDisplaysChanged', 'setWallpaperHitRegions', 'setPlaybackDisplaySleepBlockingActive', 'getBackgroundThrottlingState',
    'onBackgroundThrottlingChanged', 'setAppLocale', 'checkQishuiRetiredNotice', 'answerQishuiRetiredNotice', 'getCacheDirectory',
    'chooseCacheDirectory', 'resetCacheDirectory', 'getUpdateStatus', 'checkForUpdates', 'markUpdateSeen',
    'openUpdateReleasePage', 'openExternalUrl', 'downloadUpdate', 'quitAndInstallUpdate', 'onUpdateStatusChanged',
    'getAudioCache', 'hasAudioCache', 'saveAudioCache', 'setMediaCacheLimit', 'removeAudioCache',
    'getAudioCacheUsage', 'getAudioCacheStats', 'clearAudioCache', 'requestTranscodeFallback', 'cancelTranscodeFallback',
    'getCoverCache', 'saveCoverCache', 'removeCoverCache', 'getCoverCacheUsage', 'clearCoverCache',
    'hasLocalCoverAsset', 'saveLocalCoverAsset', 'removeLocalCoverAsset', 'clearLocalCoverAssets', 'generateTheme',
    'segmentLyrics', 'testAiConnection', 'listAiModels', 'fetchLyricProxy', 'getLoginDiagnostics',
    'runLoginSelfCheck', 'minimizeWindow', 'toggleMaximizeWindow', 'toggleFullscreenWindow', 'closeWindow',
    'quitApp', 'isWindowMaximized', 'isWindowFullscreen', 'hasNativeTrafficLights', 'setTrafficLightsVisible',
    'onWindowFullscreenChanged', 'getWindowTransparentMode', 'setWindowTransparentMode', 'consumeWindowPlaybackHandoff', 'submitWindowPlaybackHandoff',
    'onWindowPlaybackHandoffRequested', 'setNativeTheme', 'setKeyCaptureActive', 'getMainWindowClickThroughEnabled', 'setMainWindowClickThroughEnabled',
    'setPageZoomFactor', 'getPageZoomFactor', 'setMainWindowClickThroughUnlockHover', 'getMainWindowAlwaysOnTop', 'setMainWindowAlwaysOnTop',
    'onMainWindowClickThroughChanged', 'getObsBrowserSourceStatus', 'setObsBrowserSourceEnabled', 'regenerateObsBrowserSourceToken', 'publishObsBrowserSourceConfig',
    'publishObsBrowserSourceClock', 'publishObsBrowserSourceAudio', 'getLyricApiStatus', 'setLyricApiEnabled', 'publishLyricApiData',
    'onLyricApiStatusChanged', 'getDiscordPresenceStatus', 'publishDiscordPresenceSnapshot', 'getPlaybackSyncBridgeStatus', 'getVoiceInputPauseStatus',
    'onVoiceInputStateChanged', 'onPlaybackSyncBridgeStatusChanged', 'onDiscordPresenceStatusChanged', 'onObsBrowserSourceStatusChanged', 'getGlobalShortcutBackend',
    'setGlobalShortcuts', 'onGlobalShortcut', 'updateTaskbarControls', 'onTaskbarControl', 'openRemoteControl',
    'toggleRemoteControl', 'closeRemoteControl', 'getRemoteControlAlwaysOnTop', 'setRemoteControlAlwaysOnTop', 'getRemoteControlWindowSettings',
    'onRemoteControlWindowSettingsChanged', 'getRemoteControlPointerInside', 'setRemoteControlQueueExpansion', 'onRemoteControlPointerInside', 'publishRemoteControlSnapshot',
    'getRemoteControlSnapshot', 'sendRemoteControlCommand', 'onRemoteControlCommand', 'onRemoteControlSnapshot', 'chooseVideoExportPath',
    'reportDevicePixelRatio', 'prepareVideoExportWindow', 'restoreVideoExportWindow', 'openVideoExportFile', 'appendVideoExportChunk',
    'finishVideoExportFile', 'abortVideoExportFile', 'getVideoExportFfmpegStatus', 'chooseVideoExportFfmpeg', 'clearVideoExportFfmpeg',
    'startAlphaVideoExport', 'cancelAlphaVideoExport', 'onAlphaVideoExportProgress', 'getStageStatus', 'setStageEnabled',
    'regenerateStageToken', 'clearStageState', 'completeStageExternalPlayRequest', 'publishStagePlayerSnapshot', 'completeStagePlayerControlRequest',
    'completeStagePlayerQueueRequest', 'completeStagePlayerSearchRequest', 'onStageSessionUpdated', 'onStageSessionCleared', 'onStageLyricsClockUpdated',
    'onStageExternalPlayRequest', 'onStagePlayerControlRequest', 'onStagePlayerQueueRequest', 'onStagePlayerSearchRequest', 'debugGetRenderedFonts',
    'mods', 'hifi',
];

const NAMESPACE_KEYS: Record<string, string[]> = {
    sceneAcoustics: ['available', 'computeRoom'],
    sceneScreen: ['capture'],
    mods: [
        'listMods', 'setModEnabled', 'reloadMods', 'invokeModRpc', 'invokeModStorage',
        'invokeModSecrets', 'invokeModNetFetch', 'invokeModPickFile', 'invokeModRestoreFile', 'invokeModReleaseFile',
        'cancelExport', 'pushRuntimeSnapshot', 'getFfmpegStatus', 'openModsDirectory', 'installModFromZip',
        'installModFromPickedZip', 'setCommunityMods', 'getModStorageUsage', 'clearModCache', 'getModCallStats',
        'reportModsStartSettled', 'reportModsStartAlive', 'getSourceStates', 'setSourceState', 'answerSourcesOnboarding',
        'describeSourceData', 'getSourceStorageUsage', 'clearSourceData', 'confirmModOverride', 'assignSourceClaim',
        'reportSourcesRegistered', 'uninstallMod', 'allowExpiredModRange', 'revokeExpiredModRange', 'getMarketCatalog',
        'getMarketReadme', 'installFromMarket', 'onMarketProgress', 'onModsStateChanged', 'onExportProgress',
        'onModLog', 'onModRpcMessage', 'onModSecretChanged', 'onSourceStatesChanged', 'onCommunityModsChanged',
        'onSourcesStopping',
    ],
    hifi: [
        'getRuntimeStatus', 'detectRuntime', 'pickRuntimePath', 'installRuntime', 'cancelInstall',
        'configure', 'listDevices', 'load', 'play', 'pause',
        'seek', 'stop', 'setLoopFile', 'preloadNext', 'clearNext',
        'getSnapshot', 'probeOutput', 'respondRead', 'setMprisState', 'setMprisArtwork',
        'onMprisCommand', 'onMprisStatus', 'onState', 'onClock', 'onError',
        'onInstallProgress', 'onReadRequest',
    ],
};

/**
 * 每个监听方法注册的通道，键是它在桥上的位置（顶层的 `键`，或 `层.键`）。这张表就是「与以前一致」的那一份：
 * 改了一个通道、增删一个监听方法，都要在这里改，让改动在评审里看得见。
 */
const LISTEN_CHANNELS: Record<string, string> = {
    onPerfCheckState: 'perf-check-state',
    onPerfCheckApply: 'perf-check-apply',
    onDebugMainLines: 'debug-main-lines',
    onDebugMemorySample: 'debug-memory-sample',
    onWallpaperModeChanged: 'wallpaper-mode-changed',
    onWallpaperTransparentRefused: 'wallpaper-transparent-refused',
    onWallpaperEntryRequested: 'wallpaper-entry-requested',
    onWallpaperInputMonitorRequested: 'wallpaper-input-monitor-requested',
    onWallpaperAccessibilitySuggested: 'wallpaper-accessibility-suggested',
    onWallpaperDisplaysChanged: 'wallpaper-displays-changed',
    onBackgroundThrottlingChanged: 'background-throttling-changed',
    onUpdateStatusChanged: 'update-status-changed',
    onWindowFullscreenChanged: 'window-fullscreen-changed',
    onWindowPlaybackHandoffRequested: 'window-playback-handoff-requested',
    onMainWindowClickThroughChanged: 'main-window-click-through-changed',
    onLyricApiStatusChanged: 'lyric-api-status-changed',
    onVoiceInputStateChanged: 'voice-input-state-changed',
    onPlaybackSyncBridgeStatusChanged: 'playback-sync-bridge-status-changed',
    onDiscordPresenceStatusChanged: 'discord-presence-status-changed',
    onObsBrowserSourceStatusChanged: 'obs-browser-source-status-changed',
    onGlobalShortcut: 'global-shortcut-triggered',
    onTaskbarControl: 'thumbar-action',
    onRemoteControlWindowSettingsChanged: 'remote-control-window-settings-changed',
    onRemoteControlPointerInside: 'remote-control-pointer-inside',
    onRemoteControlCommand: 'remote-control-command',
    onRemoteControlSnapshot: 'remote-control-snapshot',
    onAlphaVideoExportProgress: 'video-export-alpha-progress',
    onStageSessionUpdated: 'stage-session-updated',
    onStageSessionCleared: 'stage-session-cleared',
    onStageLyricsClockUpdated: 'stage-lyrics-clock-updated',
    onStageExternalPlayRequest: 'stage-external-play-request',
    onStagePlayerControlRequest: 'stage-player-control-request',
    onStagePlayerQueueRequest: 'stage-player-queue-request',
    onStagePlayerSearchRequest: 'stage-player-search-request',
    'mods.onMarketProgress': 'folia-mods:market-progress',
    'mods.onModsStateChanged': 'folia-mods:state-changed',
    'mods.onExportProgress': 'folia-mods:export-progress',
    'mods.onModLog': 'folia-mods:log',
    'mods.onModRpcMessage': 'folia-mods:rpc-message',
    'mods.onModSecretChanged': 'folia-mods:secret-changed',
    'mods.onSourceStatesChanged': 'folia-mods:source-states-changed',
    'mods.onCommunityModsChanged': 'folia-mods:community-changed',
    'mods.onSourcesStopping': 'folia-mods:sources-stopping',
    'hifi.onMprisCommand': 'hifi:mpris-command',
    'hifi.onMprisStatus': 'hifi:mpris-status',
    'hifi.onState': 'hifi:state',
    'hifi.onClock': 'hifi:clock',
    'hifi.onError': 'hifi:error',
    'hifi.onInstallProgress': 'hifi:install-progress',
    'hifi.onReadRequest': 'hifi:read',
};

/** 回调不带参数的监听：主进程发消息只是通知一声，消息里带着的东西不往下传。 */
const NO_PAYLOAD = new Set(['onWallpaperEntryRequested', 'onWallpaperInputMonitorRequested', 'onWallpaperAccessibilitySuggested']);
/** 回调拿到的不只是消息本身，下面各测各的。 */
const SPECIAL = new Set([...NO_PAYLOAD, 'onDebugMainLines', 'onRemoteControlPointerInside']);

const required = <T>(value: T | undefined): T => {
    if (value === undefined) throw new Error('缺了应有的值');
    return value;
};

const isNamespace = (value: unknown): value is Bridge => (
    typeof value === 'object' && value !== null && Object.getPrototypeOf(value) === Object.prototype
);

/** 假的 ipcRenderer：按通道记下监听器；`emit` 是主进程发来的一条消息。 */
const createIpcRenderer = () => {
    const registered = new Map<string, Listener[]>();
    const listenersOn = (channel: string): Listener[] => registered.get(channel) ?? [];
    const ipcRenderer: FakeIpcRenderer = {
        invoke: vi.fn(async () => undefined),
        send: vi.fn<(channel: string, ...args: unknown[]) => void>(),
        on: vi.fn((channel: string, listener: Listener) => {
            registered.set(channel, [...listenersOn(channel), listener]);
            return ipcRenderer;
        }),
        removeListener: vi.fn((channel: string, listener: Listener) => {
            registered.set(channel, listenersOn(channel).filter(item => item !== listener));
            return ipcRenderer;
        }),
        removeAllListeners: vi.fn((channel: string) => {
            registered.set(channel, []);
            return ipcRenderer;
        }),
    };
    const emit = (channel: string, ...args: unknown[]): void => {
        for (const listener of [...listenersOn(channel)]) listener(...args);
    };
    return { ipcRenderer, emit, listenersOn };
};

interface BridgeProcess {
    platform: string;
    env: Record<string, string>;
    getSystemVersion?: () => string;
}

/** 执行 preload，交回它暴露给 window.electron 的对象和假的 ipcRenderer。 */
const loadBridge = (process: BridgeProcess = { platform: 'linux', env: {} }) => {
    const { ipcRenderer, emit, listenersOn } = createIpcRenderer();
    const exposedTo: Bridge = {};
    const electron = {
        contextBridge: {
            exposeInMainWorld: vi.fn((key: string, api: Bridge) => { exposedTo[key] = api; }),
        },
        ipcRenderer,
        webFrame: { setZoomFactor: vi.fn(), getZoomFactor: vi.fn(() => 1) },
        webUtils: { getPathForFile: vi.fn(() => '') },
    };
    const fakeProcess = {
        platform: process.platform,
        env: process.env,
        pid: 4242,
        getSystemVersion: process.getSystemVersion,
    };
    new Function('require', 'process', SOURCE)((name: string) => {
        if (name !== 'electron') throw new Error(`preload required ${name}`);
        return electron;
    }, fakeProcess);
    const bridge = exposedTo.electron as Bridge | undefined;
    if (!bridge) throw new Error('preload 没有暴露 window.electron');
    return { bridge, electron, ipcRenderer, emit, listenersOn, exposedTo };
};

/** 桥上的每个方法：路径（`键` 或 `层.键`）和函数。 */
const methodsOf = (bridge: Bridge): [at: string, method: Method][] => {
    const found: [string, Method][] = [];
    const visit = (object: Bridge, prefix: string) => {
        for (const [key, value] of Object.entries(object)) {
            if (isNamespace(value)) visit(value, `${prefix}${key}.`);
            else if (typeof value === 'function') found.push([`${prefix}${key}`, value as Method]);
        }
    };
    visit(bridge, '');
    return found;
};

/** 桥上所有监听方法（名字是 on 加大写字母开头的），路径和它的订阅函数。 */
const listenMethods = (bridge: Bridge): [at: string, subscribe: Subscribe][] => {
    const found: [string, Subscribe][] = [];
    const visit = (object: Bridge, prefix: string) => {
        for (const [key, value] of Object.entries(object)) {
            if (isNamespace(value)) visit(value, `${prefix}${key}.`);
            else if (typeof value === 'function' && /^on[A-Z]/.test(key)) found.push([`${prefix}${key}`, value as Subscribe]);
        }
    };
    visit(bridge, '');
    return found;
};

const isThenable = (value: unknown): value is PromiseLike<unknown> => (
    typeof value === 'object' && value !== null && 'then' in value && typeof (value as { then: unknown }).then === 'function'
);

describe('the preload bridge: what it exposes', () => {
    it('exposes exactly one object, as window.electron, with exactly these keys', () => {
        const { bridge, electron, exposedTo } = loadBridge();
        expect(Object.keys(exposedTo)).toEqual(['electron']);
        expect(electron.contextBridge.exposeInMainWorld).toHaveBeenCalledTimes(1);
        expect(electron.contextBridge.exposeInMainWorld).toHaveBeenCalledWith('electron', bridge);
        expect(Object.keys(bridge)).toEqual(TOP_LEVEL_KEYS);
        for (const [namespace, keys] of Object.entries(NAMESPACE_KEYS)) {
            expect(Object.keys(required(bridge[namespace] as Bridge | undefined)), namespace).toEqual(keys);
        }
    });

    it('says about itself only what the platform decides: platform, whether the session is X11, native blur', () => {
        const self = (process: BridgeProcess) => {
            const { bridge } = loadBridge(process);
            return [bridge.platform, bridge.isLinuxX11, bridge.nativeBlurSupported];
        };
        expect(self({ platform: 'linux', env: {} })).toEqual(['linux', true, false]);
        expect(self({ platform: 'linux', env: { WAYLAND_DISPLAY: 'wayland-0' } })).toEqual(['linux', false, false]);
        expect(self({ platform: 'darwin', env: {} })).toEqual(['darwin', false, true]);
        // Windows 11 22H2（build 22621）起才有原生毛玻璃。
        expect(self({ platform: 'win32', env: {}, getSystemVersion: () => '10.0.22631.3' })).toEqual(['win32', false, true]);
        expect(self({ platform: 'win32', env: {}, getSystemVersion: () => '10.0.19045.4' })).toEqual(['win32', false, false]);
    });
});

describe('the preload bridge: listeners', () => {
    it('has a listener method for each entry of the table, and no other', () => {
        expect(listenMethods(loadBridge().bridge).map(([at]) => at)).toEqual(Object.keys(LISTEN_CHANNELS));
    });

    it('registers one listener per call, on the channel the table names', () => {
        const { bridge, ipcRenderer } = loadBridge();
        for (const [at, subscribe] of listenMethods(bridge)) {
            const before = ipcRenderer.on.mock.calls.length;
            const off = subscribe(vi.fn());
            expect(ipcRenderer.on.mock.calls.length, at).toBe(before + 1);
            expect(ipcRenderer.on.mock.calls.at(-1)?.[0], at).toBe(LISTEN_CHANNELS[at]);
            expect(off, at).toBeInstanceOf(Function);
        }
        // 只有主进程日志那一个在订阅时先回话：告诉主进程这一页准备好了。
        expect(ipcRenderer.send.mock.calls).toEqual([['debug-main-lines-ready']]);
    });

    it('subscribes, by name, to exactly the channels the D605 scan reads off preload.cjs, and releases each by name', () => {
        const { bridge, ipcRenderer } = loadBridge();
        for (const [, subscribe] of listenMethods(bridge)) subscribe(vi.fn());
        const scanned = (kind: string) => scanPreloadChannels(ROOT).filter(entry => entry.kind === kind).map(entry => entry.channel).sort();
        // 扫描器只认写在 ipcRenderer.on('<通道>') 里的字面量：运行时订到了别的通道上，就是它看不见的通道。
        expect(ipcRenderer.on.mock.calls.map(call => call[0]).sort()).toEqual(scanned('on'));
        expect(scanned('removeListener')).toEqual(scanned('on'));
    });

    it('hands the callback the message after the event object, the very same value, and only that one', () => {
        const { bridge, emit } = loadBridge();
        for (const [at, subscribe] of listenMethods(bridge)) {
            if (SPECIAL.has(at)) continue;
            const channel = required(LISTEN_CHANNELS[at]);
            const callback = vi.fn();
            subscribe(callback);
            const message = { listener: at };
            emit(channel, { sender: 'the event object' }, message);
            expect(callback.mock.calls, at).toEqual([[message]]);
            expect(callback.mock.calls[0]?.[0], at).toBe(message);
            emit(channel, 'the event object', 42, 'not handed over');
            expect(callback.mock.calls[1], at).toEqual([42]);
        }
    });

    it('tells the three notification listeners nothing at all, even when the message carries something', () => {
        const { bridge, emit } = loadBridge();
        for (const at of NO_PAYLOAD) {
            const callback = vi.fn();
            required(listenMethods(bridge).find(([found]) => found === at))[1](callback);
            emit(required(LISTEN_CHANNELS[at]), 'the event object', { not: 'handed over' });
            expect(callback.mock.calls, at).toEqual([[]]);
        }
    });

    it('boils the pointer message down to a boolean', () => {
        const { bridge, emit } = loadBridge();
        const callback = vi.fn();
        required(bridge.onRemoteControlPointerInside as Subscribe)(callback);
        for (const inside of [1, 'yes', 0, '', undefined, null]) {
            emit('remote-control-pointer-inside', 'the event object', inside);
            expect(callback.mock.calls.at(-1), String(inside)).toEqual([Boolean(inside)]);
        }
    });

    it('drops the main log bursts that arrive before the backlog, then hands over backlog and bursts alike', () => {
        const { bridge, emit } = loadBridge();
        const callback = vi.fn();
        required(bridge.onDebugMainLines as Subscribe)(callback);
        emit('debug-main-lines', 'the event object', ['burst before the backlog'], false);
        expect(callback).not.toHaveBeenCalled();
        emit('debug-main-lines', 'the event object', ['backlog'], true);
        emit('debug-main-lines', 'the event object', ['burst'], false);
        emit('debug-main-lines', 'the event object', ['no flag at all']);
        expect(callback.mock.calls).toEqual([[['backlog']], [['burst']], [['no flag at all']]]);
    });

    /** 主进程往这个通道发一句 `text` 之后，别的订阅者（不是被解绑的那个）收到的那一次调用的参数。 */
    const heard = (at: string, text: string): unknown[] => {
        if (NO_PAYLOAD.has(at)) return [];
        if (at === 'onRemoteControlPointerInside') return [true];
        return [text];
    };

    it('returns an unsubscribe that removes its own listener, nobody else\'s, and is safe to call again', () => {
        const { bridge, ipcRenderer, emit, listenersOn } = loadBridge();
        for (const [at, subscribe] of listenMethods(bridge)) {
            const channel = required(LISTEN_CHANNELS[at]);
            // 主进程日志那一个要等积压送到才开始交付：这里每条消息都标成积压。
            const deliver = (text: string) => emit(channel, 'the event object', text, ...(at === 'onDebugMainLines' ? [true] : []));
            const first = vi.fn();
            const mine = vi.fn();
            const last = vi.fn();
            subscribe(first);
            const off = subscribe(mine);
            const own = required(ipcRenderer.on.mock.calls.at(-1)?.[1]);
            subscribe(last);
            // 这个通道上现在有三条监听，中间那条是刚订阅的。
            expect(listenersOn(channel), at).toHaveLength(3);
            expect(listenersOn(channel)[1], at).toBe(own);

            off();
            expect(ipcRenderer.removeListener).toHaveBeenLastCalledWith(channel, own);
            deliver('still listening');
            expect(mine.mock.calls, at).toEqual([]);
            expect(first.mock.calls, at).toEqual([heard(at, 'still listening')]);
            expect(last.mock.calls, at).toEqual([heard(at, 'still listening')]);

            // 再解绑一次：不抛错，也摘不掉别人的。
            expect(() => off()).not.toThrow();
            deliver('again');
            expect(first.mock.calls, at).toEqual([heard(at, 'still listening'), heard(at, 'again')]);
            expect(last.mock.calls, at).toEqual([heard(at, 'still listening'), heard(at, 'again')]);
            expect(mine.mock.calls, at).toEqual([]);
        }
    });
});

describe('the preload bridge: the boundary', () => {
    /** 原始的 ipcRenderer 和它的各个方法。 */
    const rawOf = (ipcRenderer: FakeIpcRenderer) => new Set<unknown>([
        ipcRenderer, ipcRenderer.invoke, ipcRenderer.send, ipcRenderer.on, ipcRenderer.removeListener, ipcRenderer.removeAllListeners,
    ]);
    const IPC_RENDERER_METHODS = ['invoke', 'send', 'sendSync', 'on', 'once', 'removeListener', 'removeAllListeners'];

    it('has no key named like an ipcRenderer method, and no value that is the ipcRenderer or one of its methods', () => {
        const { bridge, ipcRenderer } = loadBridge();
        const raw = rawOf(ipcRenderer);
        for (const [at, value] of Object.entries(bridge).map(([key, item]) => [`electron.${key}`, item] as [string, unknown])) {
            expect(raw.has(value), at).toBe(false);
        }
        for (const [at, method] of methodsOf(bridge)) {
            expect(raw.has(method), at).toBe(false);
            expect(IPC_RENDERER_METHODS, at).not.toContain(at.split('.').at(-1));
        }
    });

    it('gives no caller the ipcRenderer back, whether right away or later', async () => {
        const { bridge, ipcRenderer } = loadBridge();
        const raw = rawOf(ipcRenderer);
        for (const [at, method] of methodsOf(bridge)) {
            const returned = method({}, {}, {}, {}, {});
            expect(raw.has(returned), at).toBe(false);
            if (isThenable(returned)) {
                const settled = await returned;
                expect(raw.has(settled), at).toBe(false);
            }
        }
    });
});
