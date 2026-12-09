import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { PlayerState } from '../types';
import { currentTime } from '../stores/motionSignals';
import { usePlaybackStore } from '../stores/usePlaybackStore';
import { getPlaybackSongKey } from '../utils/appPlaybackGuards';
import {
    createFoliaCoreRuntime,
    type ControlSnapshot,
    type FoliaCoreRuntime,
} from '../core/runtime/index';
import {
    createFlightRecorder,
    type FlightRecorder,
    type LogRecord,
} from '../core/kernel/index';
// src/hooks/useFoliaCoreRuntime.ts
// 真实播放主链接线：把运行时核、飞行记录器、64ms 音频帧定时器、交互事件与窗口只读诊断句柄收进一个 React hook；静止期零 CPU，analyser 偶发异常只落结构化脱敏记录，不打断主播放器。

const FRAME_SIZE = 1024;
const TIMER_INTERVAL_MS = 64;
const RECENT_EVENTS = 10;
const RECORDER_CAPACITY = 512;

/** 诊断快照：控制快照全字段 + 最近若干条脱敏飞行记录。 */
export interface FoliaCoreDebugSnapshot extends ControlSnapshot {
    readonly recentEvents: ReadonlyArray<Readonly<LogRecord>>;
}

/** 挂在 window.__foliaCoreDebug 上的只读诊断句柄。 */
export interface FoliaCoreDebugHandle {
    readonly snapshot: () => FoliaCoreDebugSnapshot;
    readonly dumpFlightRecorder: (limit?: number) => ReadonlyArray<Readonly<LogRecord>>;
}

export interface UseFoliaCoreRuntimeOptions {
    analyserRef: { current: AnalyserNode | null };
    playerState: PlayerState;
    /** 当前歌的播放键（getPlaybackSongKey）：不同来源的同 id 歌曲是两个键。 */
    songKey: string | null;
    durationSec: number;
    effectiveVolume: number;
}

export interface FoliaCoreRuntimeHandle {
    getDebugSnapshot: () => FoliaCoreDebugSnapshot;
    recordSeek: (fromSec: number, toSec: number) => void;
    recordLyricFocus: (active: boolean) => void;
}

type Core = { runtime: FoliaCoreRuntime; recorder: FlightRecorder };

type FoliaCoreDebugWindow = typeof window & { __foliaCoreDebug?: FoliaCoreDebugHandle };

const clamp = (value: number, min: number, max: number): number => Math.min(max, Math.max(min, value));

const finiteOr = (value: number, fallback: number): number => (Number.isFinite(value) ? value : fallback);

export const useFoliaCoreRuntime = (options: UseFoliaCoreRuntimeOptions): FoliaCoreRuntimeHandle => {
    const { analyserRef, playerState, songKey, durationSec, effectiveVolume } = options;

    // StrictMode 会把 useState 的初始化函数调两次：经 ref 让两次拿到同一个实例（见 useLibraryAccountController）。
    const seedRef = useRef<Core | null>(null);
    const createCore = useCallback((): Core => {
        const recorder = createFlightRecorder({ capacity: RECORDER_CAPACITY });
        const runtime = createFoliaCoreRuntime({ recorder });
        return { runtime, recorder };
    }, []);
    const [seedCore] = useState<Core>(() => (seedRef.current ??= createCore()));

    // 此刻该用的运行时。回调与 effect 一律在调用时读它，不闭包某个实例：开发版 StrictMode 先模拟卸载再
    // 挂载，同一轮 effect 重放里排在后面的宿主 effect 必须落到换上的新实例，不能撞上已 dispose 的旧实例。
    const coreRef = useRef<Core>(seedCore);
    const disposedRef = useRef(false);

    useEffect(() => {
        if (disposedRef.current) {
            // 模拟卸载那一步已经 dispose 了上一个运行时：换一个新的接着用。
            disposedRef.current = false;
            coreRef.current = createCore();
        }
        const owned = coreRef.current;
        return () => {
            owned.runtime.dispose();
            disposedRef.current = true;
        };
    }, [createCore]);

    // 复用 1024 点采样缓冲，飞行记录器每拍仍会为 audio_frame 记录分配对象。
    const [pcmBuf] = useState(() => new Float32Array(FRAME_SIZE));
    const analyserReadBufRef = useRef<Float32Array<ArrayBuffer> | null>(null);

    const readAnalyserFrame = useCallback((analyser: AnalyserNode): Float32Array => {
        // getFloatTimeDomainData 只写前 min(fftSize, length) 个元素、窗口末是最新采样；窗口比 1024 帧
        // 长取最新 1024 点，比帧短右对齐写帧尾、帧首清零，避免带上旧采样。
        const size = analyser.fftSize;
        if (size === pcmBuf.length) {
            analyser.getFloatTimeDomainData(pcmBuf);
            return pcmBuf;
        }
        if (size < pcmBuf.length) {
            pcmBuf.fill(0, 0, pcmBuf.length - size);
            analyser.getFloatTimeDomainData(pcmBuf.subarray(pcmBuf.length - size));
            return pcmBuf;
        }
        let readBuf = analyserReadBufRef.current;
        // 读缓冲跟着当前窗口的长度走：换了一块 fftSize 更小的 analyser 时旧缓冲更长，尾部留着上一块的旧采样。
        if (readBuf === null || readBuf.length !== size) {
            readBuf = new Float32Array(size);
            analyserReadBufRef.current = readBuf;
        }
        analyser.getFloatTimeDomainData(readBuf);
        pcmBuf.set(readBuf.subarray(size - pcmBuf.length));
        return pcmBuf;
    }, [pcmBuf]);

    const recordAnalyserError = useCallback((cause: unknown): void => {
        try {
            coreRef.current.recorder.record({
                module: 'foliaCore',
                event: 'analyser_read_error',
                err_code: cause instanceof Error ? cause.name : 'ANALYSER_READ_FAILED',
                cause,
                hint: 'Analyser read failed; the player keeps running.',
                recovery: 'Ignore for one tick; the next timer tick retries.',
            });
        } catch {
            // 记录器自身故障不得影响主播放器。
        }
    }, []);

    // 上一首切歌早退检测用的“离开位置”：PLAYING 时每个 tick 刷新，暂停时定格，seek 时重写。
    const lastElapsedSecRef = useRef(0);
    const prevSongRef = useRef<{ key: string | null; durationSec: number }>({ key: null, durationSec: 0 });

    // 把钟面上的进度记作当前这首歌的离开位置。切歌的同步段已经把 store 里的歌换掉、进度归零，切歌 effect
    // 却要等 React 提交才跑：夹在中间的这一拍读到的是新歌的 0，不是上一首的离开位置，不采——否则播完
    // 切歌会被记成从 0 秒离开，判成早退。
    const sampleElapsed = useCallback((): void => {
        const song = usePlaybackStore.getState().currentSong;
        const currentSongKey = song === null ? null : getPlaybackSongKey(song);
        // 无歌态（currentSongKey === null）绝不采样：钟面可能还停在上一首的离开位置，采了会把陈旧
        // 进度记成离开位置，等下一首真正切走时把“听过整首”误判成早退。
        if (currentSongKey !== null && currentSongKey === prevSongRef.current.key) {
            lastElapsedSecRef.current = currentTime.get();
        }
    }, []);

    useEffect(() => {
        if (playerState !== PlayerState.PLAYING) return undefined;
        const timer = setInterval(() => {
            const analyser = analyserRef.current;
            const nowMs = Date.now();
            if (analyser !== null) {
                try {
                    coreRef.current.runtime.pushAudioFrame(readAnalyserFrame(analyser), analyser.context.sampleRate || 48000, nowMs);
                } catch (cause) {
                    recordAnalyserError(cause);
                }
            }
            sampleElapsed();
        }, TIMER_INTERVAL_MS);
        return () => clearInterval(timer);
    }, [playerState, analyserRef, readAnalyserFrame, recordAnalyserError, sampleElapsed]);

    // 切歌早退检测：歌换了就按上一首的时长与离开位置上报 skip/earlyExit。时长未知的歌（直播流的
    // Infinity、刚换源的 NaN）不判早退。
    useEffect(() => {
        const prev = prevSongRef.current;
        if (prev.key !== null && prev.key !== songKey) {
            const knownDurationSec = Number.isFinite(prev.durationSec) && prev.durationSec > 0 ? prev.durationSec : 0;
            const ratio = knownDurationSec > 0 ? lastElapsedSecRef.current / knownDurationSec : 0;
            const earlyExit = knownDurationSec > 10 && ratio < 0.65;
            coreRef.current.runtime.recordUserEvent(earlyExit ? { skip: 1, earlyExit: 1 } : { skip: 0, earlyExit: 0 }, Date.now());
            // skip / earlyExit / seek 是落在上一首歌上的动作，新歌开始就清掉，不把上一首的一次性交互电平带过去。
            coreRef.current.runtime.resetTrackContext(Date.now());
            lastElapsedSecRef.current = 0;
        }
        prevSongRef.current = { key: songKey, durationSec };
    }, [songKey, durationSec]);

    // 音量 / 静音变化：归一化斜率，进观测器。没有可比的上一拍时（首拍就非法）只记基线，不上报。
    const prevVolumeRef = useRef<number | null>(Number.isFinite(effectiveVolume) ? effectiveVolume : null);
    useEffect(() => {
        // 非有限音量（mod 宿主或 folium services 会给出 NaN / Infinity）直接忽略：clamp 挡不住 NaN，
        // 上报会抛契约错并击穿没有 ErrorBoundary 的根树；也不写回 prevVolumeRef，下一拍仍从上一个合法值起算。
        if (!Number.isFinite(effectiveVolume)) return;
        const prev = prevVolumeRef.current;
        if (prev === effectiveVolume) return;
        if (prev !== null) {
            const slope = clamp((effectiveVolume - prev) * 2, -1, 1);
            coreRef.current.runtime.recordUserEvent({ volumeSlope: slope }, Date.now());
        }
        prevVolumeRef.current = effectiveVolume;
    }, [effectiveVolume]);

    // 播放态切换：离开播放态时定格离开位置并上报 idle；回到播放态时把 idle 归零。idle 是电平，
    // 切歌时主链先落 IDLE 再回 PLAYING，不归零就一直停在“空闲”上。
    const prevStateRef = useRef(playerState);
    useEffect(() => {
        const prev = prevStateRef.current;
        if (prev !== playerState) {
            if (prev === PlayerState.PLAYING) {
                sampleElapsed();
                coreRef.current.runtime.recordUserEvent({ idle: 1 }, Date.now());
            }
            if (playerState === PlayerState.PLAYING) {
                coreRef.current.runtime.recordUserEvent({ idle: 0 }, Date.now());
            }
        }
        prevStateRef.current = playerState;
    }, [playerState, sampleElapsed]);

    // 上报回调被各处桥接长期持有（混音取消控制器、方向键与远控两条播放桥），卸载后仍可能被打到：
    // 那时静默丢弃。诊断设施任何情况都不打断宿主。
    const recordSeek = useCallback((fromSec: number, toSec: number): void => {
        if (disposedRef.current) return;
        const core = coreRef.current;
        const from = finiteOr(fromSec, 0);
        const to = finiteOr(toSec, 0);
        const magnitude = clamp(Math.abs(to - from) / 30, 0.1, 1);
        lastElapsedSecRef.current = Math.max(0, to);
        core.runtime.recordUserEvent({ seek: magnitude }, Date.now());
        core.recorder.record({
            module: 'foliaCore',
            event: 'seek',
            state_before: { fromSec: from, toSec: to },
            state_after: { seek: magnitude },
        });
    }, []);

    const recordLyricFocus = useCallback((active: boolean): void => {
        if (disposedRef.current) return;
        coreRef.current.runtime.recordUserEvent({ lyricFocus: active ? 1 : 0 }, Date.now());
    }, []);

    const getDebugSnapshot = useCallback((): FoliaCoreDebugSnapshot => {
        const core = coreRef.current;
        const control = core.runtime.getControlSnapshot();
        return { ...control, recentEvents: core.recorder.dumpRecent(RECENT_EVENTS) };
    }, []);

    // 只读诊断句柄，实例身份守卫：仅当当前槽位仍指向本实例时才卸载删除，防止并发挂载互相误删。
    useEffect(() => {
        const handle: FoliaCoreDebugHandle = Object.freeze({
            snapshot: getDebugSnapshot,
            dumpFlightRecorder: (limit?: number) => coreRef.current.recorder.dumpRecent(limit),
        });
        const target = window as FoliaCoreDebugWindow;
        target.__foliaCoreDebug = handle;
        return () => {
            if (target.__foliaCoreDebug === handle) {
                delete target.__foliaCoreDebug;
            }
        };
    }, [getDebugSnapshot]);

    return useMemo(
        () => ({ getDebugSnapshot, recordSeek, recordLyricFocus }),
        [getDebugSnapshot, recordSeek, recordLyricFocus],
    );
};
