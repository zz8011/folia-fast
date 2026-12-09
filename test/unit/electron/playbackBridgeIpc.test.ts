import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';

// test/unit/electron/playbackBridgeIpc.test.ts：播放状态通向别的程序的那几座桥（OBS 浏览器源、歌词 API、Discord、Stage）
// 搬出 main.cjs 后的来源边界：只认主窗口的通道，遥控窗口也调不了；Stage 的四条状态通道两个第一方窗口都能调。

const require = createRequire(import.meta.url);
const { createPlaybackBridgeHost } = require('../../../electron/playbackBridgeIpc.cjs');

type Sender = { id: number } | null;
type IpcEvent = { sender: Sender };
/** 通道，它落到哪个服务的哪个方法，调用时带的参数，以及方法实际收到的参数（默认相同）。 */
type Route = [channel: string, target: string, args: unknown[], received?: unknown[]];

const MAIN: Sender = { id: 1 };
const REMOTE: Sender = { id: 2 };
const OUTSIDER: Sender = { id: 3 };

const SERVICES: Record<string, string[]> = {
    obsBrowserSource: ['setEnabled', 'regenerateToken', 'publishConfig', 'publishClock', 'publishAudio'],
    lyricApi: ['buildStatus', 'setEnabled', 'publishLyricData'],
    discordPresence: ['getStatus', 'publishSnapshot'],
    voiceInputPauseMonitor: ['getStatus'],
    stageApi: [
        'buildStageStatus', 'setStageEnabled', 'regenerateStageToken', 'clearStageState',
        'completeStageExternalPlayRequest', 'publishStagePlayerSnapshot', 'completeStagePlayerControlRequest',
        'completeStagePlayerQueueRequest', 'completeStagePlayerSearchRequest',
    ],
};

// 只认主窗口的十七条通道。
const MAIN_ONLY: Route[] = [
    ['obs-browser-source-set-enabled', 'obsBrowserSource.setEnabled', [true]],
    ['obs-browser-source-regenerate-token', 'obsBrowserSource.regenerateToken', []],
    ['obs-browser-source-publish-config', 'obsBrowserSource.publishConfig', [{ url: 'http://127.0.0.1:4815/overlay' }]],
    ['obs-browser-source-publish-clock', 'obsBrowserSource.publishClock', [{ positionMs: 1200, startedAt: 7 }]],
    ['obs-browser-source-publish-audio', 'obsBrowserSource.publishAudio', [[0.1, 0.2]]],
    ['lyric-api-get-status', 'lyricApi.buildStatus', []],
    ['lyric-api-set-enabled', 'lyricApi.setEnabled', [1], [true]],
    // 歌词 API 的那一条对别的窗口只答 false，见下面单独的一条用例。
    ['lyric-api-publish', 'lyricApi.publishLyricData', ['[00:01.00] 词', 1000, 0]],
    ['discord-presence-get-status', 'discordPresence.getStatus', []],
    ['discord-presence-publish-snapshot', 'discordPresence.publishSnapshot', [{ title: 'Song' }]],
    ['playback-sync-bridge-get-status', 'buildPlaybackSyncBridgeStatus', []],
    ['voice-input-pause-get-status', 'voiceInputPauseMonitor.getStatus', []],
    ['stage-complete-external-play', 'stageApi.completeStageExternalPlayRequest', [{ ok: true }]],
    ['stage-publish-player-snapshot', 'stageApi.publishStagePlayerSnapshot', [{ playing: true }, { force: true }]],
    ['stage-complete-player-control', 'stageApi.completeStagePlayerControlRequest', [{ ok: false, error: 'nope' }]],
    ['stage-complete-player-queue', 'stageApi.completeStagePlayerQueueRequest', [[{ id: 'a' }]]],
    ['stage-complete-player-search', 'stageApi.completeStagePlayerSearchRequest', [[{ id: 'b' }]]],
];

// 第一方窗口（主窗口和遥控窗口）都能调的四条。
const FIRST_PARTY: Route[] = [
    ['stage-get-status', 'stageApi.buildStageStatus', []],
    ['stage-set-enabled', 'stageApi.setStageEnabled', [false]],
    ['stage-regenerate-token', 'stageApi.regenerateStageToken', []],
    ['stage-clear-state', 'stageApi.clearStageState', []],
];

// 对别的窗口直接抛错的通道：只认主窗口的去掉那条只答 false 的，和那条处理函数是 async 的开关。
const REFUSED: Route[] = MAIN_ONLY.filter(([channel]) => channel !== 'lyric-api-publish' && channel !== 'obs-browser-source-set-enabled');
const TOGGLE_OBS_SOURCE = 'obs-browser-source-set-enabled';

const build = () => {
    const handlers = new Map<string, (event: IpcEvent, ...args: unknown[]) => unknown>();
    const spied: Record<string, ReturnType<typeof vi.fn>> = {};
    const deps: Record<string, unknown> = {};
    for (const [service, methods] of Object.entries(SERVICES)) {
        deps[service] = Object.fromEntries(methods.map((method) => {
            const spy = vi.fn(async (...args: unknown[]) => ({ via: `${service}.${method}`, args }));
            spied[`${service}.${method}`] = spy;
            return [method, spy];
        }));
    }
    const bridgeStatus = vi.fn(() => ({ via: 'buildPlaybackSyncBridgeStatus', args: [] }));
    deps.buildPlaybackSyncBridgeStatus = bridgeStatus;
    spied.buildPlaybackSyncBridgeStatus = bridgeStatus;
    const host = createPlaybackBridgeHost({
        ipcMain: { handle: (channel: string, handler: (event: IpcEvent, ...args: unknown[]) => unknown) => { handlers.set(channel, handler); } },
        isTrustedMainWindowContents: (sender: Sender) => sender === MAIN,
        isFirstPartyWindowContents: (event: IpcEvent) => event.sender === MAIN || event.sender === REMOTE,
        ...deps,
    });
    host.registerIpc();
    const invoke = (channel: string, sender: Sender, ...args: unknown[]) =>
        (handlers.get(channel) as (event: IpcEvent, ...rest: unknown[]) => unknown)({ sender }, ...args);
    return { handlers, invoke, spied };
};

describe('播放桥接的 IPC', () => {
    it('二十一条通道都登记了', () => {
        expect([...build().handlers.keys()].sort()).toEqual([...MAIN_ONLY, ...FIRST_PARTY].map(([channel]) => channel).sort());
    });

    it('只认主窗口的通道：主窗口调到的就是同名的那个方法，参数原样带过去，结果原样交回', async () => {
        const { invoke, spied } = build();

        for (const [channel, target, args, received = args] of MAIN_ONLY) {
            const service = spied[target];
            expect(await invoke(channel, MAIN, ...args), channel).toEqual({ via: target, args: received });
            expect(service.mock.calls, channel).toEqual([received]);
        }
    });

    it('只认主窗口的通道：遥控窗口和外来的窗口一律被拒，身后的服务一次都没被碰到', () => {
        const { invoke, spied } = build();

        for (const [channel, , args] of REFUSED) {
            for (const sender of [REMOTE, OUTSIDER, null]) {
                expect(() => invoke(channel, sender, ...args), `${channel} <- ${sender?.id}`).toThrow(`Untrusted renderer attempted to`);
            }
        }
        for (const service of Object.values(spied)) {
            expect(service).not.toHaveBeenCalled();
        }
    });

    // 这一条的处理函数是 async 的：拒的时候不是当场抛出，而是交回一个落空的 Promise。
    it('开关 OBS 浏览器源的那一条对别的窗口同样被拒，只是落在一个落空的 Promise 上', async () => {
        const { invoke, spied } = build();

        for (const sender of [REMOTE, OUTSIDER, null]) {
            await expect(invoke(TOGGLE_OBS_SOURCE, sender, true)).rejects.toThrow('Untrusted renderer attempted to toggle OBS browser source.');
        }
        expect(spied['obsBrowserSource.setEnabled']).not.toHaveBeenCalled();
    });

    it('歌词 API 的那一条对别的窗口只答 false：不抛错，也不发布', async () => {
        const { invoke, spied } = build();

        for (const sender of [REMOTE, OUTSIDER, null]) {
            expect(await invoke('lyric-api-publish', sender, '词', 0, 0)).toBe(false);
        }
        expect(spied['lyricApi.publishLyricData']).not.toHaveBeenCalled();
    });

    it('Stage 的四条状态通道：遥控窗口也调得到，外来的窗口被拒', async () => {
        const { invoke, spied } = build();

        for (const [channel, target, args] of FIRST_PARTY) {
            for (const sender of [MAIN, REMOTE]) {
                expect(await invoke(channel, sender, ...args), `${channel} <- ${sender.id}`).toEqual({ via: target, args });
            }
            for (const sender of [OUTSIDER, null]) {
                expect(() => invoke(channel, sender, ...args), `${channel} <- ${sender?.id}`)
                    .toThrow(`Untrusted renderer attempted to call the ${channel} channel.`);
            }
            expect(spied[target].mock.calls, channel).toEqual([args, args]);
        }
    });
});

describe('main.cjs 接线', () => {
    const mainCjs = readFileSync(path.resolve(__dirname, '../../../electron/main.cjs'), 'utf8');

    it('桥接的通道已搬走：main.cjs 把 ipcMain、两个判定和各家的服务交给宿主；读浏览器源状态的 get-status 留在原处', () => {
        expect(mainCjs).toContain("const { createPlaybackBridgeHost } = require('./playbackBridgeIpc.cjs');");
        expect(mainCjs).toContain([
            'const playbackBridgeHost = createPlaybackBridgeHost({',
            '  ipcMain,',
            '  isTrustedMainWindowContents,',
            '  isFirstPartyWindowContents,',
            '  obsBrowserSource,',
            '  lyricApi,',
            '  discordPresence,',
            '  voiceInputPauseMonitor,',
            '  stageApi,',
            '  buildPlaybackSyncBridgeStatus,',
            '});',
            'playbackBridgeHost.registerIpc();',
        ].join('\n'));
        for (const [channel] of [...MAIN_ONLY, ...FIRST_PARTY]) {
            expect(mainCjs).not.toContain(`ipcMain.handle('${channel}'`);
        }
        expect(mainCjs).toContain("ipcMain.handle('obs-browser-source-get-status'");
    });
});
