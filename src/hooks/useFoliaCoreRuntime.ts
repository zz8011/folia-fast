// src/hooks/useFoliaCoreRuntime.ts
// 真实播放主链接线：把 createFoliaCoreRuntime、飞行记录器、64ms 音频帧定时器、真实交互事件与
// 窗口只读诊断句柄收进一个 React hook。采样周期只读预分配缓冲，静止期零 CPU；任何 analyser
// 偶发异常只落结构化脱敏记录，绝不打断主播放器。
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { PlayerState } from '../types';
import { currentTime } from '../stores/motionSignals';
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

const FRAME_SIZE = 1024;
const TIMER_INTERVAL_MS = 64;
const RECENT_EVENTS = 10;
const RECORDER_CAPACITY = 512;

/** 3AM P0 诊断快照：控制快照全字段 + 最近若干条脱敏飞行记录。 */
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
    currentSongId: string | number | null;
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
    const { analyserRef, playerState, currentSongId, durationSec, effectiveVolume } = options;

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

    // 单个复用采样缓冲（1024 点），采样周期零堆分配。
    const [pcmBuf] = useState(() => new Float32Array(FRAME_SIZE));
    const analyserReadBufRef = useRef<Float32Array<ArrayBuffer> | null>(null);

    const readAnalyserFrame = useCallback((analyser: AnalyserNode): Float32Array | null => {
        // 共享 analyser 的 fftSize 是 2048，而运行时消费 1024 点窗口；数组小于 fftSize 会抛
        // IndexSizeError，因此只在需要时懒扩一个可复用读缓冲，并把最新 1024 点拷进 pcmBuf。
        if (analyser.fftSize <= pcmBuf.length) {
            analyser.getFloatTimeDomainData(pcmBuf);
            return pcmBuf;
        }
        let readBuf: Float32Array<ArrayBuffer> | null = analyserReadBufRef.current;
        if (readBuf === null || readBuf.length < analyser.fftSize) {
            readBuf = new Float32Array(analyser.fftSize);
            analyserReadBufRef.current = readBuf;
        }
        analyser.getFloatTimeDomainData(readBuf);
        pcmBuf.set(readBuf.subarray(readBuf.length - pcmBuf.length));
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

    // 上一首切歌早退检测用的“离开前”位置：PLAYING 时每个 tick 刷新，暂停时定格，seek 时重写。
    const lastElapsedSecRef = useRef(0);
    const prevSongRef = useRef<{ id: string | number | null; durationSec: number }>({ id: null, durationSec: 0 });

    useEffect(() => {
        if (playerState !== PlayerState.PLAYING) return undefined;
        const timer = setInterval(() => {
            const analyser = analyserRef.current;
            const nowMs = Date.now();
            if (analyser !== null) {
                try {
                    const frame = readAnalyserFrame(analyser);
                    if (frame !== null) {
                        coreRef.current.runtime.pushAudioFrame(frame, analyser.context.sampleRate || 48000, nowMs);
                    }
                } catch (cause) {
                    recordAnalyserError(cause);
                }
            }
            lastElapsedSecRef.current = currentTime.get();
        }, TIMER_INTERVAL_MS);
        return () => clearInterval(timer);
    }, [playerState, analyserRef, readAnalyserFrame, recordAnalyserError]);

    // 切歌早退检测：id 变更时按上一首的时长与离开位置，上报 skip/earlyExit。
    useEffect(() => {
        const prev = prevSongRef.current;
        if (prev.id !== null && prev.id !== currentSongId) {
            const ratio = prev.durationSec > 0 ? lastElapsedSecRef.current / prev.durationSec : 0;
            const earlyExit = prev.durationSec > 10 && ratio < 0.65;
            coreRef.current.runtime.recordUserEvent(earlyExit ? { skip: 1, earlyExit: 1 } : { skip: 0, earlyExit: 0 }, Date.now());
            lastElapsedSecRef.current = 0;
        }
        prevSongRef.current = { id: currentSongId, durationSec };
    }, [currentSongId, durationSec]);

    // 音量 / 静音变化：归一化斜率，进观测器。
    const prevVolumeRef = useRef(effectiveVolume);
    useEffect(() => {
        const prev = prevVolumeRef.current;
        if (prev === effectiveVolume) return;
        const slope = clamp((effectiveVolume - prev) * 2, -1, 1);
        coreRef.current.runtime.recordUserEvent({ volumeSlope: slope }, Date.now());
        prevVolumeRef.current = effectiveVolume;
    }, [effectiveVolume]);

    // 暂停 / 空闲切换：进入非播放态时上报 idle，并定格离开位置供早退检测。
    const prevStateRef = useRef(playerState);
    useEffect(() => {
        const prev = prevStateRef.current;
        if (prev === PlayerState.PLAYING && playerState !== PlayerState.PLAYING) {
            lastElapsedSecRef.current = currentTime.get();
            coreRef.current.runtime.recordUserEvent({ idle: 1 }, Date.now());
        }
        prevStateRef.current = playerState;
    }, [playerState]);

    // 上报回调被各处桥接长期持有（seek 回调经控制器传给远控/快捷键），卸载后仍可能被打到：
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
