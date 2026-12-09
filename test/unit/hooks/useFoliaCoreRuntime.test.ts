// @vitest-environment jsdom
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import React, { StrictMode, act, useEffect } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import type * as ReactI18next from 'react-i18next';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { FoliaContractError } from '@/core/kernel';
import type * as CoreRuntimeModule from '@/core/runtime/index';
import {
    createBlendCancelController,
    type BlendAutomixSurface,
    type BlendCancelControllerDeps,
} from '@/components/app/playback/createBlendCancelController';
import { useAppWindowActions, type UseAppWindowActionsResult } from '@/components/app/navigation/useAppWindowActions';
import { buildDebugSnapshot } from '@/components/app/presentation/buildDebugSnapshot';
import { useFoliaCoreRuntime, type FoliaCoreDebugHandle, type UseFoliaCoreRuntimeOptions } from '@/hooks/useFoliaCoreRuntime';
import { currentTime } from '@/stores/motionSignals';
import { usePlaybackStore, type TransitionDisplay } from '@/stores/usePlaybackStore';
import { useStatusMessageStore } from '@/stores/useStatusMessageStore';
import { PlayerState, type Album, type Artist, type DualTheme, type SongResult } from '@/types';
import { getPlaybackSongKey } from '@/utils/appPlaybackGuards';
// test/unit/hooks/useFoliaCoreRuntime.test.ts
// 运行时核的真实主链接线，以及宿主侧围着它的三块：采样定时器只在播放时转、交互事件按约定归一化、
// 卸载后不留定时器/窗口句柄/活着的运行时；混音取消控制器、窗口动作、调试快照，和 App.tsx 交给它们的接线。

const external = vi.hoisted(() => ({
    cancelPendingPause: vi.fn<() => boolean>(),
    seekExternalPlayback: vi.fn<(time: number, options: { resume?: boolean }) => boolean>(),
    seekHifiRoute: vi.fn<(time: number, options: { resume?: boolean }) => boolean>(),
    readLiveLyricTime: vi.fn<() => number>(),
    seekExternalSongIfNotLoaded: vi.fn<(time: number, playSong: unknown) => boolean>(),
    resolveSongCatalogRef: vi.fn(),
}));

/** 本文件建过的每一个运行时核，按建立顺序。要盯 pushAudioFrame 收到什么时取最后一个：那是活着的那个。 */
const runtimes = vi.hoisted((): Array<{ pushAudioFrame(pcm: Float32Array, sampleRate: number, nowMs: number): void }> => []);

const t = vi.hoisted(() => (key: string) => key);

vi.mock('@/services/playbackFade', () => ({ playbackFade: { cancelPendingPause: external.cancelPendingPause } }));
vi.mock('@/services/onlineMusic/externalPlayback', () => ({ seekExternalPlayback: external.seekExternalPlayback }));
vi.mock('@/components/hifi/hifiRouteTransport', () => ({ seekHifiRoute: external.seekHifiRoute }));
vi.mock('@/components/app/backgroundThrottling/backgroundLyricHoldStore', () => ({ readLiveLyricTime: external.readLiveLyricTime }));
vi.mock('@/components/app/playback/start/externalSongStart', () => ({ seekExternalSongIfNotLoaded: external.seekExternalSongIfNotLoaded }));
vi.mock('@/services/onlineMusic/catalogRefs', () => ({ resolveSongCatalogRef: external.resolveSongCatalogRef }));
vi.mock('react-i18next', async importOriginal => ({
    ...await importOriginal<typeof ReactI18next>(),
    // 真实的 useTranslation 在语言不变时给同一个 t；这里同样给稳定引用，回调身份才和线上一致。
    useTranslation: () => ({ t }),
}));
// 真核照常建，只是把建出来的实例记下来：采样率只经 pushAudioFrame 的入参可见，公开快照里没有它。
vi.mock('@/core/runtime/index', async importOriginal => {
    const actual = await importOriginal<typeof CoreRuntimeModule>();
    return {
        ...actual,
        createFoliaCoreRuntime: (options?: Parameters<typeof actual.createFoliaCoreRuntime>[0]) => {
            const runtime = actual.createFoliaCoreRuntime(options);
            runtimes.push(runtime);
            return runtime;
        },
    };
});

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const song = (id: string, name = id): SongResult => ({ id, name } as unknown as SongResult);
const silence = (channel: 'log' | 'warn') => vi.spyOn(console, channel).mockImplementation(() => undefined);

/** 每个用例挂过的 root：统一在收尾时卸载，半路断言失败也不把定时器漏给下一个用例。 */
const roots: Root[] = [];

afterEach(() => {
    for (const root of roots.splice(0)) act(() => root.unmount());
    vi.useRealTimers();
    vi.restoreAllMocks();
});

// ---------------------------------------------------------------------------------------------
// useFoliaCoreRuntime
// ---------------------------------------------------------------------------------------------

type DebugWindow = { __foliaCoreDebug?: FoliaCoreDebugHandle };

const debugHandle = (): FoliaCoreDebugHandle | undefined => (window as unknown as DebugWindow).__foliaCoreDebug;
const setDebugHandle = (handle: FoliaCoreDebugHandle | undefined) => {
    (window as unknown as DebugWindow).__foliaCoreDebug = handle;
};

const songs = new Map<string, SongResult>();
/** 一首本地歌，连同它在 App 眼里的播放键：hook 收到的 songKey 与 store 里的 currentSong 必须是同一首。 */
const track = (id: string): { key: string; song: SongResult } => {
    const song = { id, name: id, isLocal: true, localRef: { songId: id }, sourceRef: { kind: 'local', mediaId: id } } as unknown as SongResult;
    const key = getPlaybackSongKey(song);
    songs.set(key, song);
    return { key, song };
};
const firstTrack = track('song-a');

const baseProps = (overrides: Partial<UseFoliaCoreRuntimeOptions> = {}): UseFoliaCoreRuntimeOptions => ({
    analyserRef: { current: null },
    playerState: PlayerState.PAUSED,
    songKey: firstTrack.key,
    durationSec: 200,
    effectiveVolume: 0.5,
    ...overrides,
});

/**
 * App 的 currentSong / playerState 取自 usePlaybackStore，hook 靠 store 认“钟面上的进度属于哪首歌”。
 * 线上也是这个次序：store 先动，React 才提交。
 */
const syncStore = (props: UseFoliaCoreRuntimeOptions): void => {
    usePlaybackStore.setState({
        currentSong: props.songKey === null ? null : songs.get(props.songKey) ?? null,
        playerState: props.playerState,
    });
};

/** 一份假的 AnalyserNode：`fill` 往调用方给的缓冲里写采样。 */
const createAnalyser = (fftSize = 1024, fill: (index: number, length: number) => number = () => 0.25, sampleRate = 44100) => {
    const read = vi.fn((target: Float32Array<ArrayBuffer>) => {
        for (let index = 0; index < target.length; index += 1) target[index] = fill(index, target.length);
    });
    const analyser = { fftSize, context: { sampleRate }, getFloatTimeDomainData: read } as unknown as AnalyserNode;
    return { analyser, read };
};

/** 一首很响、频谱每拍都在变的歌：每拍换一段确定性伪随机噪声，幅度 ±1.55（rms ≈ 0.9），谱通量顶到钳位后的 1。 */
const createLoudAnalyser = () => {
    let beat = 0;
    return createAnalyser(1024, (index) => {
        if (index === 0) beat += 1;
        const scrambled = Math.sin(index * 12.9898 + beat * 78.233) * 43758.5453;
        return ((scrambled - Math.floor(scrambled)) * 2 - 1) * 1.55;
    });
};

const flightRecords = () => debugHandle()!.dumpFlightRecorder();
/** 观测引擎收到的交互信号，按时间顺序。 */
const userSignals = () => flightRecords()
    .filter(record => record.module === 'runtime' && record.event === 'user_event')
    .map(record => record.state_before);
const stateName = (): string => debugHandle()!.snapshot().stateName;
/** 活着的那个运行时核（非 StrictMode 下就是唯一建过的那个）。 */
const liveRuntime = () => runtimes.at(-1)!;

const mount = (initial: UseFoliaCoreRuntimeOptions, options: { strict?: boolean; reportOnMount?: boolean } = {}) => {
    const captured: { handle: ReturnType<typeof useFoliaCoreRuntime> | null } = { handle: null };
    function Probe(props: UseFoliaCoreRuntimeOptions) {
        const handle = useFoliaCoreRuntime(props);
        captured.handle = handle;
        // 与 App 相同的接法：宿主组件自己有一个"挂载即上报"的 effect，排在 hook 的 effect 之后。
        const { reportOnMount } = options;
        useEffect(() => {
            if (reportOnMount) handle.recordLyricFocus(true);
        }, [handle, reportOnMount]);
        return null;
    }
    const root: Root = createRoot(document.createElement('div'));
    roots.push(root);
    const render = (props: UseFoliaCoreRuntimeOptions) => {
        syncStore(props);
        const probe = React.createElement(Probe, props);
        act(() => { root.render(options.strict ? React.createElement(StrictMode, null, probe) : probe); });
    };
    render(initial);
    return {
        render,
        /**
         * 切歌的同步段（usePlaybackQueueController.playSong）：store 里的歌已换、钟面归零、transport 落 IDLE，
         * 而 React 还没提交——夹在中间的那一拍 64ms tick 就落在这里。
         */
        landSongInStore: (props: UseFoliaCoreRuntimeOptions) => {
            syncStore(props);
            currentTime.set(0);
        },
        unmount: () => { act(() => root.unmount()); },
        handle: () => {
            if (captured.handle === null) throw new Error('useFoliaCoreRuntime is not mounted');
            return captured.handle;
        },
    };
};

describe('useFoliaCoreRuntime', () => {
    beforeEach(() => {
        vi.useFakeTimers();
        currentTime.set(0);
        setDebugHandle(undefined);
        runtimes.length = 0;
    });

    it('mounts a frozen read-only debug handle whose snapshot carries every control field and the newest records', () => {
        mount(baseProps());
        const handle = debugHandle();
        expect(handle).toBeDefined();
        expect(Object.isFrozen(handle)).toBe(true);

        const snapshot = handle!.snapshot();
        expect(snapshot).toMatchObject({
            stateName: expect.any(String),
            dominantState: expect.any(Number),
            confidenceEntropy: expect.any(Number),
            rms: 0,
            spectralFlux: 0,
            lyricLineIndex: -1,
            lastError: null,
        });
        expect(snapshot.controls).toHaveLength(5);
        expect(snapshot.recentEvents.at(-1)?.event).toBe('control_snapshot');
        expect(snapshot.recentEvents.every(record => Object.isFrozen(record))).toBe(true);
        expect(() => { (handle as unknown as { snapshot: unknown }).snapshot = null; }).toThrow(TypeError);
    });

    it('reads the analyser once per 64ms tick only while playing, and reads nothing at rest', () => {
        const { analyser, read } = createAnalyser();
        const app = mount(baseProps({ analyserRef: { current: analyser }, playerState: PlayerState.PAUSED }));
        vi.advanceTimersByTime(1000);
        expect(read).not.toHaveBeenCalled();

        app.render(baseProps({ analyserRef: { current: analyser }, playerState: PlayerState.PLAYING }));
        vi.advanceTimersByTime(63);
        expect(read).not.toHaveBeenCalled();
        vi.advanceTimersByTime(1);
        expect(read).toHaveBeenCalledTimes(1);
        vi.advanceTimersByTime(128);
        expect(read).toHaveBeenCalledTimes(3);

        app.render(baseProps({ analyserRef: { current: analyser }, playerState: PlayerState.IDLE }));
        vi.advanceTimersByTime(1000);
        expect(read).toHaveBeenCalledTimes(3);
        expect(flightRecords().filter(record => record.event === 'audio_frame')).toHaveLength(3);
    });

    it('hands the runtime the preallocated 1024-point buffer, reused tick after tick', () => {
        const { analyser, read } = createAnalyser(1024, () => 0.25);
        mount(baseProps({ analyserRef: { current: analyser }, playerState: PlayerState.PLAYING }));
        vi.advanceTimersByTime(192);
        expect(read).toHaveBeenCalledTimes(3);
        const [first, second, third] = read.mock.calls.map(([buffer]) => buffer);
        expect(first).toBeInstanceOf(Float32Array);
        expect(first).toHaveLength(1024);
        expect(second).toBe(first);
        expect(third).toBe(first);
        // 采样原样到了运行时：全 0.25 的一帧 rms 就是 0.25。
        expect(debugHandle()!.snapshot().rms).toBeCloseTo(0.25, 6);
    });

    it('reads a 2048-point analyser into one grown buffer and keeps only its newest 1024 points', () => {
        // 前一半全 0、后一半全 1：取到的是最新的一半 rms 恰为 1，取错半边会是 0。
        const { analyser, read } = createAnalyser(2048, (index, length) => (index < length / 2 ? 0 : 1));
        mount(baseProps({ analyserRef: { current: analyser }, playerState: PlayerState.PLAYING }));
        vi.advanceTimersByTime(128);
        expect(read).toHaveBeenCalledTimes(2);
        const [first, second] = read.mock.calls.map(([buffer]) => buffer);
        expect(first).toHaveLength(2048);
        expect(second).toBe(first);
        expect(debugHandle()!.snapshot().rms).toBeCloseTo(1, 6);
    });

    it('drops the samples an older, longer read buffer left behind when the analyser shrinks', () => {
        const big = createAnalyser(4096, () => 1);
        const app = mount(playing(firstTrack.key, 200, big.analyser));
        vi.advanceTimersByTime(64);
        expect(debugHandle()!.snapshot().rms).toBeCloseTo(1, 6);

        // 换了一块窗口更短、此刻静音的 analyser：读缓冲若还按上一块的长度留着，尾部就是上一块的旧采样。
        const shorter = createAnalyser(2048, () => 0);
        app.render(playing(firstTrack.key, 200, shorter.analyser));
        vi.advanceTimersByTime(64);
        expect(shorter.read.mock.calls[0][0]).toHaveLength(2048);
        expect(debugHandle()!.snapshot().rms).toBe(0);
    });

    it('right-aligns a shorter analyser window in the frame and clears the room the last one left', () => {
        const wide = createAnalyser(2048, () => 1);
        const app = mount(playing(firstTrack.key, 200, wide.analyser));
        vi.advanceTimersByTime(64);

        // 窗口缩到 512：读进帧的尾半段，帧首清零——不清的话上一拍留下的还是 1，rms 会停在 1。
        const narrow = createAnalyser(512, () => 1);
        app.render(playing(firstTrack.key, 200, narrow.analyser));
        vi.advanceTimersByTime(128);
        const [first] = narrow.read.mock.calls[0];
        const [second] = narrow.read.mock.calls[1];
        expect(first).toHaveLength(512);
        expect(first.buffer).toBe(second.buffer);
        expect(first.byteOffset).toBe(2048);
        expect(first.byteLength).toBe(2048);
        expect(debugHandle()!.snapshot().rms).toBeCloseTo(Math.SQRT1_2, 6);
    });

    it("passes the analyser's own sample rate along with every frame, and only falls back when it reports none", () => {
        for (const [reported, expected] of [[44_100, 44_100], [96_000, 96_000], [48_000, 48_000], [0, 48_000]] as const) {
            const { analyser } = createAnalyser(1024, () => 0.25, reported);
            runtimes.length = 0;
            const app = mount(playing(firstTrack.key, 200, analyser));
            const push = vi.spyOn(liveRuntime(), 'pushAudioFrame');
            vi.advanceTimersByTime(192);
            expect(push.mock.calls.map(([, sampleRate]) => sampleRate)).toEqual([expected, expected, expected]);
            app.unmount();
        }
    });

    it('writes an analyser failure to the flight recorder as a frozen copy and keeps ticking', () => {
        const failure = new Error('analyser detached');
        failure.name = 'InvalidStateError';
        const read = vi.fn(() => { throw failure; });
        const analyser = { fftSize: 1024, context: { sampleRate: 48000 }, getFloatTimeDomainData: read } as unknown as AnalyserNode;
        mount(baseProps({ analyserRef: { current: analyser }, playerState: PlayerState.PLAYING }));
        vi.advanceTimersByTime(128);
        expect(read).toHaveBeenCalledTimes(2);

        const records = flightRecords().filter(record => record.event === 'analyser_read_error');
        expect(records).toHaveLength(2);
        expect(records[0]).toMatchObject({
            module: 'foliaCore',
            err_code: 'InvalidStateError',
            hint: 'Analyser read failed; the player keeps running.',
            recovery: 'Ignore for one tick; the next timer tick retries.',
        });
        // 记录里是冻结的纯数据副本，不是那个活的 Error 对象。
        expect(records[0].cause).not.toBe(failure);
        expect(records[0].cause).toMatchObject({ name: 'InvalidStateError', message: 'analyser detached' });
        expect(Object.isFrozen(records[0])).toBe(true);
        expect(Object.isFrozen(records[0].cause)).toBe(true);
        // 偶发的读取失败不进运行时的错误槽，也不打断采样。
        expect(flightRecords().filter(record => record.event === 'audio_frame')).toHaveLength(0);
        expect(debugHandle()!.snapshot().lastError).toBeNull();
    });

    it('codes a non-error throw from the analyser as ANALYSER_READ_FAILED', () => {
        const read = vi.fn(() => { throw 'detached'; });
        const analyser = { fftSize: 1024, context: { sampleRate: 48000 }, getFloatTimeDomainData: read } as unknown as AnalyserNode;
        mount(baseProps({ analyserRef: { current: analyser }, playerState: PlayerState.PLAYING }));
        vi.advanceTimersByTime(64);
        expect(flightRecords().at(-1)).toMatchObject({ event: 'analyser_read_error', err_code: 'ANALYSER_READ_FAILED', cause: 'detached' });
    });

    it('does nothing at all without an analyser', () => {
        mount(baseProps({ playerState: PlayerState.PLAYING }));
        expect(() => vi.advanceTimersByTime(1000)).not.toThrow();
        expect(flightRecords()).toEqual([]);
    });

    /** 在播的一首歌；换歌就是换它的 songKey。 */
    const playing = (key: string | null, durationSec: number, analyser: AnalyserNode | null = null): UseFoliaCoreRuntimeOptions => baseProps({
        analyserRef: { current: analyser },
        playerState: PlayerState.PLAYING,
        songKey: key,
        durationSec,
    });

    it('calls a song left before 65% an early exit, and a song left later an ordinary skip', () => {
        const app = mount(playing(track('a').key, 200));
        currentTime.set(20);
        vi.advanceTimersByTime(64);
        app.render(playing(track('b').key, 180));
        expect(userSignals().at(-1)).toEqual({ skip: 1, earlyExit: 1 });

        currentTime.set(150);
        vi.advanceTimersByTime(64);
        app.render(playing(track('c').key, 240));
        expect(userSignals().at(-1)).toEqual({ skip: 0, earlyExit: 0 });

        // 恰好 65% 不算早退。
        currentTime.set(156);
        vi.advanceTimersByTime(64);
        app.render(playing(track('d').key, 90));
        expect(userSignals()).toEqual([{ skip: 1, earlyExit: 1 }, { skip: 0, earlyExit: 0 }, { skip: 0, earlyExit: 0 }]);
    });

    it('measures the position where playback was paused, not where the clock drifted afterwards', () => {
        const app = mount(playing(track('a').key, 200));
        currentTime.set(30);
        vi.advanceTimersByTime(64);
        app.render(baseProps({ playerState: PlayerState.PAUSED, songKey: track('a').key, durationSec: 200 }));
        currentTime.set(140);
        vi.advanceTimersByTime(1000);
        app.render(baseProps({ playerState: PlayerState.PAUSED, songKey: track('b').key, durationSec: 200 }));
        expect(userSignals()).toEqual([{ idle: 1 }, { skip: 1, earlyExit: 1 }]);
    });

    it('keeps where the song was left when a tick lands after the next song has already reset the clock', () => {
        const { analyser } = createAnalyser();
        const next = track('b');
        const app = mount(playing(track('a').key, 200, analyser));
        currentTime.set(150);
        vi.advanceTimersByTime(64);

        // 切歌的同步段跑完、React 还没提交：store 里已是下一首，钟面归零。夹在中间的这一拍读到的是新歌的 0，
        // 不是上一首的离开位置——播到 150 秒自然切歌不能因此被记成早退。
        app.landSongInStore(baseProps({ analyserRef: { current: analyser }, playerState: PlayerState.IDLE, songKey: next.key, durationSec: 0 }));
        vi.advanceTimersByTime(64);

        app.render(playing(next.key, 180, analyser));
        expect(userSignals()).toEqual([{ skip: 0, earlyExit: 0 }]);
    });

    it('does not sample a stale clock while the queue is empty, so the next song left early is still an early exit', () => {
        const app = mount(playing(track('a').key, 200));
        currentTime.set(150);
        vi.advanceTimersByTime(64);

        // 队列走空：songKey 归 null，但钟面没有归零（仍停在 150）。夹在这一段的 tick 绝不能把 150 采作离开位置。
        app.render(playing(null, 0));
        vi.advanceTimersByTime(64);

        // 下一首一进来就切走，没在它上面跑过 tick：它的离开位置是 0，不是上一首残留的 150。
        app.render(playing(track('b').key, 180));
        app.render(playing(track('c').key, 200));
        expect(userSignals()).toEqual([{ skip: 0, earlyExit: 0 }, { skip: 1, earlyExit: 1 }]);
    });

    it('takes a seek as the new position of the song being left', () => {
        const app = mount(playing(track('a').key, 200));
        currentTime.set(5);
        vi.advanceTimersByTime(64);
        app.handle().recordSeek(5, 170);
        app.render(playing(track('b').key, 200));
        expect(userSignals()).toEqual([{ seek: 1 }, { skip: 0, earlyExit: 0 }]);
    });

    it('never calls a song of ten seconds or less, or of unknown length, an early exit', () => {
        // 0、NaN（刚换源，时长还没到）、Infinity（直播流）：三种“不知道多长”和十秒以内一样不判早退。
        const lengths = [['ten-seconds', 10], ['zero-length', 0], ['unknown-length', Number.NaN], ['live', Number.POSITIVE_INFINITY]] as const;
        const app = mount(playing(track(lengths[0][0]).key, lengths[0][1]));
        const notEarly = { skip: 0, earlyExit: 0 };
        for (const [id, durationSec] of lengths.slice(1)) {
            // 每一首都只听了 2 秒就换歌。
            currentTime.set(2);
            vi.advanceTimersByTime(64);
            app.render(playing(track(id).key, durationSec));
            expect(userSignals().at(-1)).toEqual(notEarly);
        }
        currentTime.set(2);
        vi.advanceTimersByTime(64);
        app.render(playing(track('final').key, 300));
        expect(userSignals()).toEqual([notEarly, notEarly, notEarly, notEarly]);
    });

    it('compares nothing on the first song, and nothing when the same song is refreshed', () => {
        const same = track('a').key;
        const app = mount(playing(same, 200));
        currentTime.set(2);
        vi.advanceTimersByTime(64);
        app.render(playing(same, 201));
        expect(userSignals()).toEqual([]);
        // 队列走空（songKey 归 null）同样算离开这首歌。
        app.render(playing(null, 201));
        expect(userSignals()).toEqual([{ skip: 1, earlyExit: 1 }]);
    });

    it('tells two songs that share an id but not a source apart', () => {
        const online = {
            id: 'song-a',
            name: 'song-a',
            providerId: 'netease',
            sourceRef: { kind: 'online', providerId: 'netease', mediaId: 'song-a' },
        } as unknown as SongResult;
        songs.set(getPlaybackSongKey(online), online);
        expect(online.id).toBe(songs.get(firstTrack.key)!.id);
        expect(getPlaybackSongKey(online)).not.toBe(firstTrack.key);

        const app = mount(playing(firstTrack.key, 200));
        currentTime.set(20);
        vi.advanceTimersByTime(64);
        // 本地版换成在线版：id 没变，歌变了。
        app.render(playing(getPlaybackSongKey(online), 200));
        expect(userSignals()).toEqual([{ skip: 1, earlyExit: 1 }]);
    });

    it('reports each volume change as a normalized slope, and nothing when the volume stands still', () => {
        const app = mount(baseProps({ effectiveVolume: 0.5 }));
        expect(userSignals()).toEqual([]);
        app.render(baseProps({ effectiveVolume: 0.7 }));
        expect(userSignals().at(-1)).toMatchObject({ volumeSlope: expect.closeTo(0.4, 10) });
        app.render(baseProps({ effectiveVolume: 0.7 }));
        expect(userSignals()).toHaveLength(1);
        app.render(baseProps({ effectiveVolume: 0.2 }));
        expect(userSignals().at(-1)).toMatchObject({ volumeSlope: expect.closeTo(-1, 10) });
        app.render(baseProps({ effectiveVolume: 0.95 }));
        expect(userSignals().at(-1)).toMatchObject({ volumeSlope: expect.closeTo(1, 10) });
        expect(userSignals()).toHaveLength(3);
    });

    it('ignores a non-finite volume instead of throwing, and keeps measuring from the last real one', () => {
        const app = mount(baseProps({ effectiveVolume: Number.NaN }));
        // NaN / Infinity 不进观测器：运行时核对非有限信号 Fail-Fast，而根树上没有 ErrorBoundary。
        expect(() => app.render(baseProps({ effectiveVolume: Number.NaN }))).not.toThrow();
        expect(() => app.render(baseProps({ effectiveVolume: Number.POSITIVE_INFINITY }))).not.toThrow();
        expect(() => app.render(baseProps({ effectiveVolume: Number.NEGATIVE_INFINITY }))).not.toThrow();
        expect(userSignals()).toEqual([]);
        expect(app.handle().getDebugSnapshot().lastError).toBeNull();

        // 第一个合法音量只记基线，之后的音量变化照常成斜率。
        app.render(baseProps({ effectiveVolume: 0.6 }));
        app.render(baseProps({ effectiveVolume: 0.8 }));
        expect(userSignals()).toEqual([{ volumeSlope: expect.closeTo(0.4, 10) }]);

        // 合法值之后的非法值同样不污染基线：0.8 → NaN → 0.9 仍从 0.8 起算。
        app.render(baseProps({ effectiveVolume: Number.NaN }));
        app.render(baseProps({ effectiveVolume: 0.9 }));
        expect(userSignals().at(-1)).toMatchObject({ volumeSlope: expect.closeTo(0.2, 10) });
        expect(userSignals()).toHaveLength(2);
        expect(app.handle().getDebugSnapshot().lastError).toBeNull();
    });

    it('reports idle as a level: raised on leaving the playing state, cleared on entering it', () => {
        const app = mount(baseProps({ playerState: PlayerState.PAUSED }));
        app.render(baseProps({ playerState: PlayerState.IDLE }));
        app.render(baseProps({ playerState: PlayerState.PLAYING }));
        expect(userSignals()).toEqual([{ idle: 0 }]);
        app.render(baseProps({ playerState: PlayerState.PAUSED }));
        app.render(baseProps({ playerState: PlayerState.IDLE }));
        expect(userSignals()).toEqual([{ idle: 0 }, { idle: 1 }]);

        // 一挂载就在播，不算“进入”播放态：那条 idle 本来就是 0。
        app.unmount();
        const fromPlay = mount(baseProps({ playerState: PlayerState.PLAYING }));
        expect(userSignals()).toEqual([]);
        fromPlay.render(baseProps({ playerState: PlayerState.PAUSED }));
        expect(userSignals()).toEqual([{ idle: 1 }]);
    });

    it('lets the energy of the new song take the state back after a song change, instead of parking it on idle', () => {
        const loud = createLoudAnalyser();
        const next = track('b');
        const app = mount(playing(track('a').key, 200, loud.analyser));
        // 人不在播放页：歌词不在焦点上，状态只由音频和播放态决定。
        app.handle().recordLyricFocus(false);
        vi.advanceTimersByTime(64 * 30);
        expect(stateName()).toBe('HighEnergy');

        // 第 20 秒就切歌：上一首算早退。主链先落 IDLE 再回 PLAYING，两次提交之间没有音频帧。
        currentTime.set(20);
        vi.advanceTimersByTime(64);
        app.landSongInStore(baseProps({ analyserRef: { current: loud.analyser }, playerState: PlayerState.IDLE, songKey: next.key, durationSec: 0 }));
        app.render(baseProps({ analyserRef: { current: loud.analyser }, playerState: PlayerState.IDLE, songKey: next.key, durationSec: 0 }));
        app.render(playing(next.key, 180, loud.analyser));
        expect(userSignals().slice(-3)).toEqual([{ skip: 1, earlyExit: 1 }, { idle: 1 }, { idle: 0 }]);

        // 新歌响起来：同类音频帧继续喂，状态回到能量主导，不卡在 AmbientIdle（空闲）也不卡在 ActiveExploring（上一首的早退）。
        vi.advanceTimersByTime(64 * 30);
        expect(stateName()).toBe('HighEnergy');
        expect(debugHandle()!.snapshot().controls.every(control => Number.isFinite(control))).toBe(true);
    });

    it('reports a seek with a normalized magnitude and writes a bare-numbers record beside it', () => {
        const app = mount(baseProps());
        app.handle().recordSeek(10, 40);
        app.handle().recordSeek(10, 12);
        app.handle().recordSeek(40, 10);
        expect(userSignals()).toEqual([{ seek: 1 }, { seek: 0.1 }, { seek: 1 }]);
        expect(flightRecords().filter(record => record.event === 'seek')).toEqual([
            expect.objectContaining({
                module: 'foliaCore',
                event: 'seek',
                state_before: { fromSec: 10, toSec: 40 },
                state_after: { seek: 1 },
                err_code: null,
                cause: null,
                hint: null,
            }),
            expect.objectContaining({ state_before: { fromSec: 10, toSec: 12 }, state_after: { seek: 0.1 } }),
            expect.objectContaining({ state_before: { fromSec: 40, toSec: 10 }, state_after: { seek: 1 } }),
        ]);
    });

    it('turns non-finite seek positions into zeros instead of poisoning the runtime', () => {
        const app = mount(baseProps());
        expect(() => app.handle().recordSeek(Number.NaN, Number.POSITIVE_INFINITY)).not.toThrow();
        expect(userSignals()).toEqual([{ seek: 0.1 }]);
        expect(app.handle().getDebugSnapshot().lastError).toBeNull();
    });

    it('reports whether the lyrics are in focus', () => {
        const app = mount(baseProps());
        app.handle().recordLyricFocus(true);
        app.handle().recordLyricFocus(false);
        expect(userSignals()).toEqual([{ lyricFocus: 1 }, { lyricFocus: 0 }]);
    });

    it('keeps its callbacks stable across renders and the newest ten records in the snapshot', () => {
        const app = mount(baseProps());
        const first = app.handle();
        app.render(baseProps({ effectiveVolume: 0.9 }));
        expect(app.handle()).toBe(first);
        for (let index = 0; index < 6; index += 1) first.recordSeek(0, 30);

        // hook 自己只暴露三个回调；完整记录带走窗口上的只读句柄。
        // 13 条（1 次音量 + 6 次定位各 2 条）；取快照这个动作本身再落一条 control_snapshot，恰好被它自己收入。
        expect(debugHandle()!.dumpFlightRecorder()).toHaveLength(13);
        const snapshot = first.getDebugSnapshot();
        const after = debugHandle()!.dumpFlightRecorder();
        expect(after).toHaveLength(14);
        expect(snapshot.recentEvents).toEqual(after.slice(-10));
        expect(snapshot.recentEvents.at(-1)?.event).toBe('control_snapshot');
        expect(debugHandle()!.dumpFlightRecorder(2)).toEqual(after.slice(-2));
        expect(debugHandle()!.dumpFlightRecorder(500)).toEqual(after);
        expect(debugHandle()!.dumpFlightRecorder(0)).toEqual([]);
    });

    it('cleans up on unmount: the timer, the window handle and the runtime itself', () => {
        const log = silence('log');
        const { analyser, read } = createAnalyser();
        const app = mount(baseProps({ analyserRef: { current: analyser }, playerState: PlayerState.PLAYING }));
        vi.advanceTimersByTime(64);
        expect(read).toHaveBeenCalledTimes(1);
        const stale = debugHandle()!;
        const callbacks = app.handle();
        app.handle().recordSeek(0, 30);

        app.unmount();
        expect(debugHandle()).toBeUndefined();
        vi.advanceTimersByTime(1000);
        expect(read).toHaveBeenCalledTimes(1);
        // 窗口句柄已随卸载摘除，攥着旧句柄的调用方拿到明确的契约错误；被各处桥接长期持有的上报回调则静默丢弃。
        expect(() => stale.snapshot()).toThrow(FoliaContractError);
        expect(() => callbacks.recordSeek(0, 30)).not.toThrow();
        expect(() => callbacks.recordLyricFocus(true)).not.toThrow();
        expect(stale.dumpFlightRecorder().filter(record => record.event === 'user_event')).toHaveLength(1);
        expect(log).not.toHaveBeenCalled();
    });

    it('leaves a debug handle alone that another instance has put in its place', () => {
        const app = mount(baseProps());
        const other = { snapshot: () => null, dumpFlightRecorder: () => [] } as unknown as FoliaCoreDebugHandle;
        setDebugHandle(other);
        app.unmount();
        expect(debugHandle()).toBe(other);
    });

    it('takes what the seek controller reports, including positions that controller passes through raw', () => {
        const app = mount(baseProps());
        const audio = makeTail('blob:main');
        const { deps } = makeDeps({ audioRef: { current: audio } });
        const controller = createBlendCancelController({ ...deps, onSeek: app.handle().recordSeek });
        currentTime.set(12);

        controller.seekMainAudio(42);
        controller.seekMainAudio(-8);
        expect(() => controller.seekMainAudio(Number.NaN)).not.toThrow();
        expect(audio.currentTime).toBe(Number.NaN);
        expect(userSignals()).toEqual([
            { seek: 1 },
            { seek: expect.closeTo(2 / 3, 10) },
            { seek: 0.4 },
        ]);
        expect(app.handle().getDebugSnapshot().lastError).toBeNull();
    });

    it("comes back with a live runtime after StrictMode's simulated unmount and remount", () => {
        const { analyser, read } = createAnalyser();
        const app = mount(baseProps({ analyserRef: { current: analyser }, playerState: PlayerState.PLAYING }), { strict: true });
        vi.advanceTimersByTime(64);
        expect(read).toHaveBeenCalledTimes(1);
        const snapshot = debugHandle()!.snapshot();
        expect(snapshot.rms).toBeCloseTo(0.25, 6);
        expect(snapshot.lastError).toBeNull();

        app.render(baseProps({ analyserRef: { current: analyser }, playerState: PlayerState.PAUSED }));
        app.unmount();
        expect(debugHandle()).toBeUndefined();
    });

    it("lets the host's own mount-time report land on a live runtime through StrictMode's replay", () => {
        const app = mount(baseProps(), { strict: true, reportOnMount: true });
        // 重放那一轮里宿主的 effect 再跑一次，必须落到换上的新运行时：不抛错、不丢、也不重复。
        expect(userSignals()).toEqual([{ lyricFocus: 1 }]);
        expect(flightRecords().filter(record => record.event === 'dispose')).toEqual([]);

        app.render(baseProps({ playerState: PlayerState.PLAYING }));
        currentTime.set(4);
        vi.advanceTimersByTime(64);
        app.render(baseProps({ playerState: PlayerState.PLAYING, songKey: track('b').key }));
        expect(userSignals()).toEqual([{ lyricFocus: 1 }, { idle: 0 }, { skip: 1, earlyExit: 1 }]);
        app.unmount();
        expect(debugHandle()).toBeUndefined();
    });
});

// ---------------------------------------------------------------------------------------------
// createBlendCancelController
// ---------------------------------------------------------------------------------------------

/**
 * 一块当作 audio deck 的假元素：地址、暂停态、进度可设可断言，play/pause 是桩。
 * 不用 jsdom 的 media 元素——它对 currentTime 自带钳位，会掩盖“原样下发”这条等价性。
 */
const makeTail = (currentSrc: string | null = 'blob:tail', paused = true) => {
    const play = vi.fn(() => Promise.resolve());
    const pause = vi.fn();
    const state = { currentTime: 0, currentSrc, paused };
    const element = Object.assign(state as unknown as HTMLAudioElement, { play, pause });
    return Object.assign(element, { state });
};

const makeAutomix = (state: {
    audible?: boolean;
    display?: TransitionDisplay | null;
    tailSrc?: string | null;
    element?: HTMLAudioElement | null;
    armed?: boolean;
} = {}) => {
    const spies = {
        isTransitionAudible: vi.fn(() => state.audible === true),
        getDisplayElement: vi.fn((): HTMLAudioElement | null => state.element ?? null),
        cancelBlendKeepingTail: vi.fn(() => state.armed === true),
    };
    const automix: BlendAutomixSurface = {
        ...spies,
        transitionDisplay: state.display ?? null,
        tailSrc: state.tailSrc ?? null,
        suppressAutoplayRef: { current: false },
    };
    return { automix, spies };
};

const makeDeps = (overrides: Partial<BlendCancelControllerDeps> = {}) => {
    const spies = {
        adoptActiveDeckSource: vi.fn<(src: string) => void>(),
        setAudioSrc: vi.fn<(src: string) => void>(),
        setPlayerState: vi.fn<(state: PlayerState) => void>(),
        setDuration: vi.fn<(seconds: number) => void>(),
        setLyrics: vi.fn(),
        setCachedCoverUrl: vi.fn(),
        // App.tsx 交进来的两步（D310 登记在它名下）：这里只记调用，顺序由控制器定。
        showExitingSong: vi.fn<(song: SongResult) => void>(),
        putExitingSongBack: vi.fn<(song: SongResult) => void>(),
        playSong: vi.fn<(...args: unknown[]) => Promise<void>>(async () => undefined),
        publishStagePlayerPlaybackUpdate: vi.fn(),
        syncStageLyricsClock: vi.fn(),
    };
    const { automix } = makeAutomix();
    const deps: BlendCancelControllerDeps = {
        ...spies,
        automix,
        currentSong: song('incoming'),
        audioSrc: 'blob:incoming',
        audioRef: { current: null },
        isNowPlayingControlDisabled: false,
        activePlaybackContext: 'main',
        stageActiveEntryKind: null,
        duration: 200,
        playerState: PlayerState.PAUSED,
        stageLyricsClockRef: { current: { startTimeSec: 0 } },
        ...overrides,
    };
    return { deps, spies };
};

const frozenPicture: TransitionDisplay = { song: song('outgoing', 'Outgoing'), lyrics: null, coverUrl: 'blob:cover', duration: 212.5 };

/** 一个桩第一次 / 最后一次被调时的全局序号，以及一组桩里最晚的那次：只用来比较谁先谁后。 */
type Spy = { mock: { invocationCallOrder: number[] } };
const firstCall = (spy: Spy): number => spy.mock.invocationCallOrder[0];
const lastCall = (spy: Spy): number => spy.mock.invocationCallOrder[spy.mock.invocationCallOrder.length - 1];
const latestCallOf = (spies: Spy[]): number => Math.max(...spies.flatMap(spy => spy.mock.invocationCallOrder));
/** 取消路径上除“回挪 key”以外的所有桩：automix 的三个与宿主依赖里的其余各个。 */
const spiesCalledBeforePutBack = (automix: Record<string, Spy>, actions: Record<string, Spy>): Spy[] => [
    ...Object.values(automix),
    ...Object.entries(actions).filter(([name]) => name !== 'putExitingSongBack').map(([, spy]) => spy),
];

describe('createBlendCancelController', () => {
    let log: ReturnType<typeof silence>;

    beforeEach(() => {
        vi.resetAllMocks();
        log = silence('log');
        external.cancelPendingPause.mockReturnValue(false);
        external.seekExternalPlayback.mockReturnValue(false);
        external.seekHifiRoute.mockReturnValue(false);
        external.readLiveLyricTime.mockReturnValue(0);
        external.seekExternalSongIfNotLoaded.mockReturnValue(false);
        currentTime.set(0);
    });

    it('cancels a seek onto the displayed deck and hands it back the whole frozen picture', () => {
        const tail = makeTail();
        const { automix, spies } = makeAutomix({ audible: true, display: frozenPicture, tailSrc: 'blob:tail', element: tail, armed: true });
        const { deps, spies: actions } = makeDeps({ automix });
        const controller = createBlendCancelController(deps);

        expect(controller.cancelBlendToDisplayedTrack(true)).toBe(tail);
        expect(spies.isTransitionAudible).toHaveBeenCalledTimes(1);
        expect(actions.adoptActiveDeckSource).toHaveBeenCalledWith('blob:tail');
        expect(spies.cancelBlendKeepingTail).toHaveBeenCalledTimes(1);
        expect(actions.setAudioSrc).toHaveBeenCalledWith('blob:tail');
        // 先告诉桥这块 deck 已持有该地址，再取消到它上面，最后才改 audioSrc：顺序反了会触发重载。
        expect(firstCall(actions.adoptActiveDeckSource)).toBeLessThan(firstCall(spies.cancelBlendKeepingTail));
        expect(firstCall(spies.cancelBlendKeepingTail)).toBeLessThan(firstCall(actions.setAudioSrc));
        // D310 的两步：改完 audioSrc 才亮出正在离开的歌，恢复完画面才把 key 挪回去，而且回挪是最后一步。
        expect(actions.showExitingSong).toHaveBeenCalledTimes(1);
        expect(actions.showExitingSong).toHaveBeenCalledWith(frozenPicture.song);
        expect(firstCall(actions.setAudioSrc)).toBeLessThan(firstCall(actions.showExitingSong));
        expect(firstCall(actions.showExitingSong)).toBeLessThan(firstCall(actions.setDuration));
        expect(actions.setPlayerState).toHaveBeenCalledTimes(1);
        expect(actions.setPlayerState).toHaveBeenCalledWith(PlayerState.PLAYING);
        expect(automix.suppressAutoplayRef.current).toBe(false);
        expect(actions.setDuration).toHaveBeenCalledWith(212.5);
        expect(actions.setLyrics).toHaveBeenCalledWith(null);
        expect(actions.setCachedCoverUrl).toHaveBeenCalledWith('blob:cover');
        expect(actions.putExitingSongBack).toHaveBeenCalledTimes(1);
        expect(actions.putExitingSongBack).toHaveBeenCalledWith(frozenPicture.song);
        expect(lastCall(actions.putExitingSongBack)).toBeGreaterThan(latestCallOf(spiesCalledBeforePutBack(spies, actions)));
        expect(log).toHaveBeenCalledTimes(1);
        expect(log).toHaveBeenCalledWith('[Automix] blend cancelled by a seek while armed, staying on "Outgoing" (212.5s long)');
    });

    it('suppresses the autoplay intent a pause interrupts while the blend is still armed', () => {
        const { automix, spies } = makeAutomix({ audible: true, display: frozenPicture, element: makeTail(), armed: true });
        const { deps, spies: actions } = makeDeps({ automix });
        const controller = createBlendCancelController(deps);

        expect(controller.cancelBlendToDisplayedTrack(false)).not.toBeNull();
        expect(automix.suppressAutoplayRef.current).toBe(true);
        expect(actions.setPlayerState).not.toHaveBeenCalled();
        // 暂停走的也是同一条：先亮出正在离开的歌，最后才回挪 key。
        expect(firstCall(actions.showExitingSong)).toBeLessThan(firstCall(actions.setCachedCoverUrl));
        expect(lastCall(actions.putExitingSongBack)).toBeGreaterThan(latestCallOf(spiesCalledBeforePutBack(spies, actions)));
        expect(log).toHaveBeenCalledWith('[Automix] blend cancelled by a pause while armed, staying on "Outgoing" (212.5s long)');
    });

    it('leaves the autoplay intent alone when the pause lands mid-fade', () => {
        const { automix } = makeAutomix({ audible: true, element: makeTail(), armed: false });
        const { deps, spies: actions } = makeDeps({ automix });
        const controller = createBlendCancelController(deps);

        controller.cancelBlendToDisplayedTrack(false);
        expect(automix.suppressAutoplayRef.current).toBe(false);
        expect(actions.setPlayerState).not.toHaveBeenCalled();
        // 没有冻结画面时歌曲取 currentSong，时长记 0。
        expect(actions.showExitingSong).toHaveBeenCalledWith(song('incoming'));
        expect(actions.showExitingSong).toHaveBeenCalledTimes(1);
        expect(actions.putExitingSongBack).toHaveBeenCalledWith(song('incoming'));
        expect(actions.setDuration).not.toHaveBeenCalled();
        expect(log).toHaveBeenCalledWith('[Automix] blend cancelled by a pause while fading, staying on "incoming" (0.0s long)');
    });

    it("keeps the deck's own address when the session names none, and falls back further only then", () => {
        const deck = makeTail('blob:deck');
        const first = makeDeps({ automix: makeAutomix({ audible: true, element: deck }).automix });
        createBlendCancelController(first.deps).cancelBlendToDisplayedTrack(true);
        expect(first.spies.adoptActiveDeckSource).toHaveBeenCalledWith('blob:deck');
        expect(first.spies.setAudioSrc).toHaveBeenCalledWith('blob:deck');

        // deck 报不出地址：退到 audioSrc。
        const second = makeDeps({ automix: makeAutomix({ audible: true, element: makeTail(null) }).automix });
        createBlendCancelController(second.deps).cancelBlendToDisplayedTrack(true);
        expect(second.spies.adoptActiveDeckSource).toHaveBeenCalledWith('blob:incoming');
        expect(second.spies.setAudioSrc).toHaveBeenCalledWith('blob:incoming');

        // 地址是空串：什么都不采用、什么都不改写，但取消本身照常完成。
        const third = makeDeps({ automix: makeAutomix({ audible: true, element: makeTail('') }).automix });
        expect(createBlendCancelController(third.deps).cancelBlendToDisplayedTrack(false)).not.toBeNull();
        expect(third.spies.adoptActiveDeckSource).not.toHaveBeenCalled();
        expect(third.spies.setAudioSrc).not.toHaveBeenCalled();
    });

    it('returns null without touching anything when there is no blend, no deck or no song', () => {
        const idle = makeDeps({ automix: makeAutomix({ audible: false, element: makeTail() }).automix });
        const controller = createBlendCancelController(idle.deps);
        expect(controller.cancelBlendToDisplayedTrack(true)).toBeNull();
        expect(idle.spies.setPlayerState).not.toHaveBeenCalled();
        expect(idle.spies.setAudioSrc).not.toHaveBeenCalled();

        const noDeck = makeDeps({ automix: makeAutomix({ audible: true, element: null }).automix });
        controller.setDeps(noDeck.deps);
        expect(controller.cancelBlendToDisplayedTrack(false)).toBeNull();
        const noSong = makeDeps({
            currentSong: null,
            automix: makeAutomix({ audible: true, element: makeTail(), display: { ...frozenPicture, song: null } }).automix,
        });
        controller.setDeps(noSong.deps);
        expect(controller.cancelBlendToDisplayedTrack(false)).toBeNull();

        // 三次都没走到 D310 的两步：歌没被亮出来，key 也没动。
        for (const { spies } of [idle, noDeck, noSong]) {
            expect(spies.showExitingSong).not.toHaveBeenCalled();
            expect(spies.putExitingSongBack).not.toHaveBeenCalled();
        }
        expect(log).not.toHaveBeenCalled();
    });

    it('lets the external route, then the HiFi route, take a seek before any blend is cancelled', () => {
        const { automix, spies } = makeAutomix({ audible: true, element: makeTail() });
        const controller = createBlendCancelController(makeDeps({ automix }).deps);

        external.seekExternalPlayback.mockReturnValue(true);
        expect(controller.seekDuringTransition(30)).toBe(true);
        external.seekExternalPlayback.mockReturnValue(false);
        external.seekHifiRoute.mockReturnValue(true);
        expect(controller.seekDuringTransition(30)).toBe(true);
        expect(external.seekExternalPlayback).toHaveBeenCalledTimes(2);
        expect(external.seekExternalPlayback).toHaveBeenCalledWith(30, { resume: true });
        expect(external.seekHifiRoute).toHaveBeenCalledWith(30, { resume: true });
        expect(spies.isTransitionAudible).not.toHaveBeenCalled();
        expect(spies.cancelBlendKeepingTail).not.toHaveBeenCalled();

        // 负数进度原样到达路由，不在这一层钳位。
        controller.seekDuringTransition(-7);
        expect(external.seekExternalPlayback).toHaveBeenLastCalledWith(-7, { resume: true });
    });

    it('moves the displayed deck and the on-screen clock when a seek cancels a blend', () => {
        const tail = makeTail();
        const { automix } = makeAutomix({ audible: true, element: tail });
        const { deps, spies: actions } = makeDeps({ automix });
        const controller = createBlendCancelController(deps);

        currentTime.set(11);
        expect(controller.seekDuringTransition(30)).toBe(true);
        expect(tail.currentTime).toBe(30);
        expect(currentTime.get()).toBe(30);
        expect(controller.seekDuringTransition(-4)).toBe(true);
        expect(tail.currentTime).toBe(0);
        expect(currentTime.get()).toBe(0);
        // 经 seek 取消时两步各走一遍、次序不变：先亮歌，key 回挪完才轮到挪 deck。
        expect(actions.showExitingSong).toHaveBeenCalledTimes(2);
        expect(actions.putExitingSongBack).toHaveBeenCalledTimes(2);
        expect(firstCall(actions.showExitingSong)).toBeLessThan(firstCall(actions.putExitingSongBack));
    });

    it('answers false and moves nothing when a seek or a pause lands with no blend running', () => {
        const tail = makeTail();
        const { automix } = makeAutomix({ audible: false, element: tail });
        const controller = createBlendCancelController(makeDeps({ automix }).deps);

        currentTime.set(9);
        expect(controller.seekDuringTransition(30)).toBe(false);
        expect(controller.pauseDuringTransition()).toBe(false);
        expect(tail.currentTime).toBe(0);
        expect(tail.pause).not.toHaveBeenCalled();
        expect(currentTime.get()).toBe(9);
    });

    it('stops the displayed deck, without forcing a playing state, when a pause cancels a blend', () => {
        const tail = makeTail();
        const { automix } = makeAutomix({ audible: true, element: tail });
        const { deps, spies: actions } = makeDeps({ automix });
        const controller = createBlendCancelController(deps);

        expect(controller.pauseDuringTransition()).toBe(true);
        expect(tail.pause).toHaveBeenCalledTimes(1);
        expect(actions.setPlayerState).not.toHaveBeenCalled();
        // 歌重新成为当前歌之后才停 deck。
        expect(lastCall(actions.putExitingSongBack)).toBeLessThan(firstCall(tail.pause));
    });

    it('takes back a pending pause, moves the main deck, resumes it and reports the seek', () => {
        const audio = makeTail('blob:main');
        const { deps, spies: actions } = makeDeps({ audioRef: { current: audio } });
        const onSeek = vi.fn<(fromSec: number, toSec: number) => void>();
        const controller = createBlendCancelController({ ...deps, onSeek });
        external.cancelPendingPause.mockReturnValue(true);
        currentTime.set(12);

        controller.seekMainAudio(48);
        // 一次来自收回淡出、一次来自恢复播放。
        expect(actions.setPlayerState).toHaveBeenCalledTimes(2);
        expect(actions.setPlayerState.mock.calls.every(([state]) => state === PlayerState.PLAYING)).toBe(true);
        expect(audio.currentTime).toBe(48);
        expect(audio.play).toHaveBeenCalledTimes(1);
        expect(actions.publishStagePlayerPlaybackUpdate).toHaveBeenCalledTimes(1);
        expect(onSeek).toHaveBeenCalledTimes(1);
        expect(onSeek).toHaveBeenCalledWith(12, 48);

        // 没有挂起的淡出就不再碰播放状态；已经在播就不重按播放；负数进度原样下发（清洗留给诊断回调），
        // 上报的也是调用方给的原始值。
        external.cancelPendingPause.mockReturnValue(false);
        audio.state.paused = false;
        controller.seekMainAudio(-3);
        expect(actions.setPlayerState).toHaveBeenCalledTimes(2);
        expect(audio.play).toHaveBeenCalledTimes(1);
        expect(audio.currentTime).toBe(-3);
        expect(onSeek).toHaveBeenCalledTimes(2);
        expect(onSeek).toHaveBeenLastCalledWith(12, -3);
    });

    it('reports a seek exactly once on each of the other two routes: the cancelled blend, a not-yet-loaded external song', () => {
        // deck 那条路由的次数由上一条用例钉着；这两条各自只报一次，且报的都是调用方给的原始值。
        const tail = makeTail();
        const audio = makeTail('blob:main');
        const blend = makeDeps({ automix: makeAutomix({ audible: true, element: tail }).automix, audioRef: { current: audio } });
        const onBlend = vi.fn<(fromSec: number, toSec: number) => void>();
        currentTime.set(3);
        createBlendCancelController({ ...blend.deps, onSeek: onBlend }).seekMainAudio(48);
        expect(tail.currentTime).toBe(48);
        expect(audio.currentTime).toBe(0);
        expect(onBlend).toHaveBeenCalledTimes(1);
        expect(onBlend).toHaveBeenCalledWith(3, 48);
        expect(blend.spies.publishStagePlayerPlaybackUpdate).not.toHaveBeenCalled();

        currentTime.set(3);
        external.seekExternalSongIfNotLoaded.mockReturnValue(true);
        const externalDeps = makeDeps({ audioRef: { current: audio } });
        const onExternal = vi.fn<(fromSec: number, toSec: number) => void>();
        createBlendCancelController({ ...externalDeps.deps, onSeek: onExternal }).seekMainAudio(48);
        expect(external.seekExternalSongIfNotLoaded).toHaveBeenCalledWith(48, externalDeps.spies.playSong);
        expect(audio.currentTime).toBe(0);
        expect(onExternal).toHaveBeenCalledTimes(1);
        expect(onExternal).toHaveBeenCalledWith(3, 48);
        expect(externalDeps.spies.publishStagePlayerPlaybackUpdate).not.toHaveBeenCalled();
    });

    it('reports no seek when there is no deck to move, and works without an onSeek hook', () => {
        const onSeek = vi.fn<(fromSec: number, toSec: number) => void>();
        const empty = makeDeps({ audioRef: { current: null } });
        expect(() => createBlendCancelController({ ...empty.deps, onSeek }).seekMainAudio(48)).not.toThrow();
        expect(onSeek).not.toHaveBeenCalled();
        expect(empty.spies.setPlayerState).not.toHaveBeenCalled();

        const bare = makeDeps({ audioRef: { current: makeTail('blob:main') } });
        expect(() => createBlendCancelController(bare.deps).seekMainAudio(48)).not.toThrow();
        expect(bare.spies.publishStagePlayerPlaybackUpdate).toHaveBeenCalledTimes(1);
    });

    it('ignores a lyric-line seek while the now-playing control is disabled', () => {
        const audio = makeTail('blob:main');
        const { deps, spies: actions } = makeDeps({ audioRef: { current: audio }, isNowPlayingControlDisabled: true });
        const onSeek = vi.fn<(fromSec: number, toSec: number) => void>();
        const controller = createBlendCancelController({ ...deps, onSeek });

        controller.handleMonetLyricLineSeek(20);
        expect(audio.currentTime).toBe(0);
        expect(actions.setPlayerState).not.toHaveBeenCalled();
        expect(actions.syncStageLyricsClock).not.toHaveBeenCalled();
        expect(onSeek).not.toHaveBeenCalled();
    });

    it('moves the stage lyric clock by the lyric offset and reports where the seek really lands', () => {
        const { deps, spies: actions } = makeDeps({
            activePlaybackContext: 'stage',
            stageActiveEntryKind: 'lyrics',
            audioSrc: null,
            playerState: PlayerState.PAUSED,
            stageLyricsClockRef: { current: { startTimeSec: 7 } },
        });
        const onSeek = vi.fn<(fromSec: number, toSec: number) => void>();
        const controller = createBlendCancelController({ ...deps, onSeek });
        currentTime.set(100);
        external.readLiveLyricTime.mockReturnValue(95);

        // 歌词钟比播放钟慢 5 秒：第 20 秒的那一行在播放轴的第 25 秒。
        controller.handleMonetLyricLineSeek(20);
        expect(actions.syncStageLyricsClock).toHaveBeenCalledWith(25, 200, PlayerState.PAUSED, 7);
        expect(currentTime.get()).toBe(25);
        expect(actions.setPlayerState).toHaveBeenCalledTimes(1);
        expect(actions.setPlayerState).toHaveBeenCalledWith(PlayerState.PLAYING);
        expect(actions.publishStagePlayerPlaybackUpdate).toHaveBeenCalledTimes(1);
        expect(onSeek).toHaveBeenCalledTimes(1);
        expect(onSeek).toHaveBeenCalledWith(100, 25);

        // 行时间早于歌曲开头时钳到 0。
        controller.handleMonetLyricLineSeek(-200);
        expect(currentTime.get()).toBe(0);
        expect(onSeek).toHaveBeenLastCalledWith(25, 0);
    });

    it('seeks the audio for every other context', () => {
        const audio = makeTail('blob:main');
        const stageTrack = makeDeps({ audioRef: { current: audio }, activePlaybackContext: 'stage', stageActiveEntryKind: 'track' });
        external.readLiveLyricTime.mockReturnValue(90);
        currentTime.set(100);
        createBlendCancelController(stageTrack.deps).handleMonetLyricLineSeek(20);
        expect(audio.currentTime).toBe(30);
        expect(stageTrack.spies.syncStageLyricsClock).not.toHaveBeenCalled();

        external.readLiveLyricTime.mockReturnValue(0);
        currentTime.set(40);
        const withAudio = makeDeps({ audioRef: { current: audio }, audioSrc: 'blob:main', activePlaybackContext: 'stage', stageActiveEntryKind: 'lyrics' });
        createBlendCancelController(withAudio.deps).handleMonetLyricLineSeek(10);
        expect(audio.currentTime).toBe(50);
        expect(withAudio.spies.syncStageLyricsClock).not.toHaveBeenCalled();
    });

    it('reads the dependencies of the latest render, not the ones it was created with', () => {
        const first = makeTail('blob:one');
        const second = makeTail('blob:two');
        const controller = createBlendCancelController(makeDeps({ audioRef: { current: first } }).deps);
        const identities = Object.values(controller);
        controller.setDeps(makeDeps({ audioRef: { current: second } }).deps);

        controller.seekMainAudio(5);
        expect(first.currentTime).toBe(0);
        expect(second.currentTime).toBe(5);
        expect(Object.values(controller)).toEqual(identities);
    });
});

// ---------------------------------------------------------------------------------------------
// App.tsx 的接线（App 挂不进单测，按仓内惯例读源码核对）
// ---------------------------------------------------------------------------------------------

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');

/**
 * 剥掉 `//` 行注释与块注释，字符串字面量里的注释符原样保留。
 * 源码契约测试在匹配前用它，确保把接线行整行注释掉时测试必红（注释化的逃逸变异）。
 */
const stripComments = (source: string): string => {
    let out = '';
    let index = 0;
    while (index < source.length) {
        const ch = source[index];
        if (ch === '"' || ch === "'" || ch === '`') {
            const quote = ch;
            out += ch;
            index += 1;
            while (index < source.length) {
                const c = source[index];
                out += c;
                index += 1;
                if (c === '\\') {
                    if (index < source.length) {
                        out += source[index];
                        index += 1;
                    }
                    continue;
                }
                if (c === quote) break;
            }
            continue;
        }
        if (ch === '/' && source[index + 1] === '/') {
            index += 2;
            while (index < source.length && source[index] !== '\n') index += 1;
            continue;
        }
        if (ch === '/' && source[index + 1] === '*') {
            index += 2;
            while (index < source.length && !(source[index] === '*' && source[index + 1] === '/')) index += 1;
            index = Math.min(source.length, index + 2);
            continue;
        }
        out += ch;
        index += 1;
    }
    return out;
};

/** App.tsx 交给 createBlendCancelController 的那份依赖：从 `blendCancelDeps` 起到建控制器止。 */
const readBlendCancelDeps = async (): Promise<string> => {
    const source = stripComments(await readFile(path.join(repoRoot, 'src/App.tsx'), 'utf8'));
    const start = source.indexOf('const blendCancelDeps = {');
    const end = source.indexOf('createBlendCancelController(blendCancelDeps)', start);
    expect(start).toBeGreaterThanOrEqual(0);
    expect(end).toBeGreaterThan(start);
    return source.slice(start, end);
};

/** `head` 起那次调用的原文：从 head 到与它左括号配平的右括号（实参里的注释与括号都原样留着）。 */
const readCall = (source: string, head: string): string => {
    const start = source.indexOf(head);
    expect(start, head).toBeGreaterThanOrEqual(0);
    let depth = 0;
    for (let index = source.indexOf('(', start); index < source.length; index += 1) {
        if (source[index] === '(') depth += 1;
        else if (source[index] === ')' && (depth -= 1) === 0) return source.slice(start, index + 1);
    }
    throw new Error(`${head} is never closed`);
};

describe('what App.tsx hands the controller and the runtime', () => {
    it('keeps the two registered steps in App.tsx, once each, and hands both to the controller', async () => {
        const source = stripComments(await readFile(path.join(repoRoot, 'src/App.tsx'), 'utf8'));
        const deps = await readBlendCancelDeps();
        // D310 的登记表记的是 App.tsx 这一对：亮歌与回挪 key 的调用留在原处，各一次，先后由控制器定。
        expect(source.match(/\bshowSong\(/g)).toEqual(['showSong(']);
        expect(source.match(/\baskForSong\(/g)).toEqual(['askForSong(']);
        expect(deps).toMatch(/showExitingSong:\s*\((\w+):\s*SongResult\)\s*=>\s*showSong\(\1\),/);
        // putBack：正在离开的歌从未停过，不能被算作一次新的开始。
        expect(deps).toMatch(/putExitingSongBack:\s*\((\w+):\s*SongResult\)\s*=>\s*askForSong\(\1,\s*\{\s*putBack:\s*true\s*\}\),/);
    });

    it('reports every seek to the runtime and keeps the mid-blend controls on the refs that held them', async () => {
        const source = stripComments(await readFile(path.join(repoRoot, 'src/App.tsx'), 'utf8'));
        expect(await readBlendCancelDeps()).toMatch(/onSeek:\s*foliaCoreRuntime\.recordSeek,/);
        expect(source).toContain('seekDuringTransitionRef.current = blendCancelController.seekDuringTransition;');
        expect(source).toContain('pauseDuringTransitionRef.current = blendCancelController.pauseDuringTransition;');
        expect(source).toContain('const seekMainAudio = blendCancelController.seekMainAudio;');
        expect(source).toContain('const handleMonetLyricLineSeek = blendCancelController.handleMonetLyricLineSeek;');
        expect(source).toContain('foliaCoreRuntime.recordLyricFocus(currentView === \'player\')');
        expect(source).toContain('foliaCore: foliaCoreRuntime.getDebugSnapshot()');
    });

    it('hands the blend-cancel controller the deps of every render: setDeps is the statement right after the controller is built', async () => {
        const source = stripComments(await readFile(path.join(repoRoot, 'src/App.tsx'), 'utf8'));
        const built = 'const [blendCancelController] = useState(() => createBlendCancelController(blendCancelDeps));';
        const at = source.indexOf(built);
        expect(at).toBeGreaterThanOrEqual(0);
        // 组件体这一层的缩进（4 空格），紧跟在建控制器之后：不在 effect 或回调里，每次渲染都跑到。
        expect(source.slice(at + built.length, at + built.length * 2)).toMatch(/^\n {4}blendCancelController\.setDeps\(blendCancelDeps\);\n/);
        expect(source.match(/\bsetDeps\(/g)).toEqual(['setDeps(']);
    });

    it('feeds the runtime the live song key, length and volume, and builds it before either playback bridge', async () => {
        const source = stripComments(await readFile(path.join(repoRoot, 'src/App.tsx'), 'utf8'));
        // 歌键带来源（跨源的同 id 是两首歌）；时长与音量是 store 里和静音之后的实时值，不是过渡期间按住的画面。
        expect(readCall(source, 'useFoliaCoreRuntime({')).toBe(`useFoliaCoreRuntime({
        analyserRef,
        playerState,
        songKey: currentSong ? getPlaybackSongKey(currentSong) : null,
        durationSec: duration,
        effectiveVolume: getTargetPlaybackVolume(),
    })`);

        // 两条播放桥建的时候就要拿到它的上报回调，所以它先建。
        const runtimeAt = source.indexOf('useFoliaCoreRuntime({');
        expect(source.indexOf('= useElectronPlaybackBridge({')).toBeGreaterThan(runtimeAt);
        expect(source.indexOf('= usePlaybackInteractionBridge({')).toBeGreaterThan(runtimeAt);
        // seek 的三条旁路（主进度、远控、方向键）接到同一个上报上。
        expect(await readBlendCancelDeps()).toMatch(/onSeek:\s*foliaCoreRuntime\.recordSeek,/);
        expect(readCall(source, '= useElectronPlaybackBridge({')).toContain('onRemoteSeek: foliaCoreRuntime.recordSeek,');
        expect(readCall(source, '= usePlaybackInteractionBridge({')).toContain('onSeek: foliaCoreRuntime.recordSeek,');
    });
});

// ---------------------------------------------------------------------------------------------
// useAppWindowActions
// ---------------------------------------------------------------------------------------------

type ElectronStub = {
    toggleFullscreenWindow?: () => Promise<boolean>;
    toggleRemoteControl?: () => Promise<boolean>;
    getMainWindowAlwaysOnTop?: () => Promise<boolean>;
    setMainWindowAlwaysOnTop?: (enabled: boolean) => Promise<boolean>;
};

const setElectron = (stub: ElectronStub | undefined) => {
    (window as unknown as { electron?: ElectronStub }).electron = stub;
};

const fullscreen = {
    element: null as Element | null,
    request: vi.fn<() => Promise<void>>(),
    exit: vi.fn<() => Promise<void>>(),
};
Object.defineProperty(document, 'fullscreenElement', { configurable: true, get: () => fullscreen.element });
document.documentElement.requestFullscreen = fullscreen.request;
document.exitFullscreen = fullscreen.exit;

const mountActions = () => {
    const pausePlayback = vi.fn<(playerState?: PlayerState) => void>();
    const navigateToCollection = vi.fn();
    const captured: { current: UseAppWindowActionsResult | null } = { current: null };
    function Probe() {
        captured.current = useAppWindowActions({ pausePlayback, navigateToCollection });
        return null;
    }
    const root: Root = createRoot(document.createElement('div'));
    roots.push(root);
    const render = () => { act(() => { root.render(React.createElement(Probe)); }); };
    render();
    return {
        actions: () => captured.current!,
        pausePlayback,
        navigateToCollection,
        render,
    };
};

describe('useAppWindowActions', () => {
    beforeEach(() => {
        setElectron(undefined);
        fullscreen.element = null;
        useStatusMessageStore.setState({ message: null });
    });

    it('leaves fullscreen to the desktop bridge when the window has one', async () => {
        const bridge = vi.fn(async () => false);
        setElectron({ toggleFullscreenWindow: bridge });
        expect(await mountActions().actions().toggleBrowserFullscreen()).toBe(false);
        expect(bridge).toHaveBeenCalledTimes(1);
        expect(fullscreen.request).not.toHaveBeenCalled();
        expect(fullscreen.exit).not.toHaveBeenCalled();
    });

    it('leaves browser fullscreen when already in it, and enters it otherwise', async () => {
        fullscreen.element = document.documentElement;
        const app = mountActions();
        expect(await app.actions().toggleBrowserFullscreen()).toBe(true);
        expect(fullscreen.exit).toHaveBeenCalledTimes(1);
        expect(fullscreen.request).not.toHaveBeenCalled();

        fullscreen.element = null;
        expect(await app.actions().toggleBrowserFullscreen()).toBe(true);
        expect(fullscreen.request).toHaveBeenCalledTimes(1);
    });

    it('answers false and warns when the browser refuses fullscreen', async () => {
        const warn = silence('warn');
        const refusal = new DOMException('Permission check failed', 'NotAllowedError');
        fullscreen.request.mockRejectedValueOnce(refusal);
        expect(await mountActions().actions().toggleBrowserFullscreen()).toBe(false);
        expect(warn).toHaveBeenCalledWith('[CommandPalette] Failed to toggle browser fullscreen:', refusal);
    });

    it('toggles the remote-control window only through the bridge, and passes its answer through', async () => {
        expect(await mountActions().actions().toggleRemoteControlWindow()).toBe(false);
        setElectron({ toggleRemoteControl: async () => false });
        expect(await mountActions().actions().toggleRemoteControlWindow()).toBe(false);
        const shown = vi.fn(async () => true);
        setElectron({ toggleRemoteControl: shown });
        expect(await mountActions().actions().toggleRemoteControlWindow()).toBe(true);
        expect(shown).toHaveBeenCalledTimes(1);
    });

    it('flips always-on-top from its current value, and does nothing with half a bridge', async () => {
        expect(await mountActions().actions().toggleMainWindowAlwaysOnTop()).toBe(false);

        const getMainWindowAlwaysOnTop = vi.fn(async () => true);
        const setMainWindowAlwaysOnTop = vi.fn<(enabled: boolean) => Promise<boolean>>(async () => true);
        setElectron({ getMainWindowAlwaysOnTop });
        expect(await mountActions().actions().toggleMainWindowAlwaysOnTop()).toBe(false);
        expect(getMainWindowAlwaysOnTop).not.toHaveBeenCalled();

        setElectron({ getMainWindowAlwaysOnTop, setMainWindowAlwaysOnTop });
        expect(await mountActions().actions().toggleMainWindowAlwaysOnTop()).toBe(true);
        expect(getMainWindowAlwaysOnTop).toHaveBeenCalledTimes(1);
        expect(setMainWindowAlwaysOnTop).toHaveBeenCalledTimes(1);
        expect(setMainWindowAlwaysOnTop).toHaveBeenCalledWith(false);

        getMainWindowAlwaysOnTop.mockResolvedValue(false);
        expect(await mountActions().actions().toggleMainWindowAlwaysOnTop()).toBe(true);
        expect(setMainWindowAlwaysOnTop).toHaveBeenLastCalledWith(true);
    });

    it('pauses playback and says so once when the sleep timer runs out', () => {
        const app = mountActions();
        app.actions().handleSleepTimerExpireFallback();
        expect(app.pausePlayback).toHaveBeenCalledTimes(1);
        expect(useStatusMessageStore.getState().message).toEqual({ type: 'info', text: 'notifications.sleepTimerPlaybackPaused' });
    });

    it("opens the song's album from the player panel, named after the album", async () => {
        const app = mountActions();
        const track = song('s1');
        const album: Album = { id: 'al-1', name: 'Blue', coverUrl: 'blob:cover' };
        external.resolveSongCatalogRef.mockResolvedValue({ providerId: 'p', kind: 'album', id: 'al-1' });

        await app.actions().handlePlayerPanelAlbumSelect(track, album);
        expect(external.resolveSongCatalogRef).toHaveBeenCalledWith(track, 'album', album);
        expect(app.navigateToCollection).toHaveBeenCalledWith({ source: 'online', providerId: 'p', id: 'al-1', type: 'album', name: 'Blue', coverUrl: 'blob:cover' }, 'player');
        expect(useStatusMessageStore.getState().message).toBeNull();

        // 专辑没有名字时用界面自己的叫法。
        await app.actions().handlePlayerPanelAlbumSelect(track, { id: 'al-1', name: '' });
        expect(app.navigateToCollection).toHaveBeenLastCalledWith({ source: 'online', providerId: 'p', id: 'al-1', type: 'album', name: 'home.albums' }, 'player');
    });

    it("opens the song's artist from the player panel", async () => {
        const app = mountActions();
        const track = song('s1');
        const artist: Artist = { id: 'ar-1', name: 'Muse' };
        external.resolveSongCatalogRef.mockResolvedValue({ providerId: 'p', kind: 'artist', id: 'ar-1' });

        await app.actions().handlePlayerPanelArtistSelect(track, artist);
        expect(external.resolveSongCatalogRef).toHaveBeenCalledWith(track, 'artist', artist);
        expect(app.navigateToCollection).toHaveBeenCalledWith({ source: 'online', providerId: 'p', id: 'ar-1', type: 'artist', name: 'Muse' }, 'player');

        await app.actions().handlePlayerPanelArtistSelect(track, { id: 'ar-1', name: '' });
        expect(app.navigateToCollection).toHaveBeenLastCalledWith({ source: 'online', providerId: 'p', id: 'ar-1', type: 'artist', name: 'navidrome.artists' }, 'player');
        expect(useStatusMessageStore.getState().message).toBeNull();
    });

    it('says the catalog is unavailable when the album or artist cannot be resolved', async () => {
        const warn = silence('warn');
        const app = mountActions();
        const track = song('s1');
        const album: Album = { id: 'al-1', name: 'Blue' };
        const artist: Artist = { id: 'ar-1', name: 'Muse' };
        const unavailable = { type: 'error', text: 'search.catalogUnavailable' };

        external.resolveSongCatalogRef.mockResolvedValue(null);
        await app.actions().handlePlayerPanelAlbumSelect(track, album);
        expect(app.navigateToCollection).not.toHaveBeenCalled();
        expect(useStatusMessageStore.getState().message).toEqual(unavailable);
        expect(warn).not.toHaveBeenCalled();

        const offline = new Error('provider offline');
        external.resolveSongCatalogRef.mockRejectedValue(offline);
        await app.actions().handlePlayerPanelArtistSelect(track, artist);
        expect(app.navigateToCollection).not.toHaveBeenCalled();
        expect(warn).toHaveBeenCalledWith('[CatalogNavigation] Failed to resolve player artist:', offline);
        expect(useStatusMessageStore.getState().message).toEqual(unavailable);
    });

    it('keeps every callback stable across renders while its two dependencies stand still', () => {
        const app = mountActions();
        const before = app.actions();
        app.render();
        const after = app.actions();
        expect(Object.keys(after)).toEqual(Object.keys(before));
        for (const name of Object.keys(before) as Array<keyof UseAppWindowActionsResult>) {
            expect(after[name]).toBe(before[name]);
        }
    });
});

// ---------------------------------------------------------------------------------------------
// buildDebugSnapshot
// ---------------------------------------------------------------------------------------------

const debugArgs = () => ({
    shortcutLabel: 'Ctrl+Shift+D',
    currentSong: null,
    currentView: 'player',
    playerState: PlayerState.PAUSED,
    visualizerMode: 'classic',
    lyrics: null,
    currentLineIndex: -1,
    currentTimeValue: 0,
    audioSrc: null,
    coverUrl: null,
    nowPlayingDebug: null,
    themeMode: 'default' as const,
    activeDualTheme: {} as unknown as DualTheme,
});

describe('buildDebugSnapshot', () => {
    beforeEach(() => {
        vi.useFakeTimers();
        currentTime.set(0);
        setDebugHandle(undefined);
    });

    it('reports no runtime to callers that pass none, and leaves every other field as it was', () => {
        const snapshot = buildDebugSnapshot(debugArgs());
        expect(snapshot.foliaCore).toBeNull();
        expect(snapshot).toMatchObject({ shortcutLabel: 'Ctrl+Shift+D', currentView: 'player', playerState: PlayerState.PAUSED, songKey: null, totalLines: 0 });
        expect(buildDebugSnapshot({ ...debugArgs(), foliaCore: null }).foliaCore).toBeNull();
    });

    it('passes the runtime snapshot through untouched', () => {
        const { analyser } = createAnalyser();
        const app = mount(baseProps({ analyserRef: { current: analyser }, playerState: PlayerState.PLAYING }));
        vi.advanceTimersByTime(64);
        app.handle().recordLyricFocus(true);
        const core = app.handle().getDebugSnapshot();

        const snapshot = buildDebugSnapshot({ ...debugArgs(), foliaCore: core });
        expect(snapshot.foliaCore).toBe(core);
        expect(snapshot.foliaCore?.controls).toHaveLength(5);
        expect(snapshot.foliaCore?.recentEvents.at(-1)?.event).toBe('control_snapshot');
        expect(snapshot.foliaCore?.lastError).toBeNull();
    });
});
