// src/core/runtime/foliaCoreRuntime.ts
// 一体化运行时核：把飞行记录器、状态观测引擎、音频频谱环、歌词游标与渲染宿主串成单一挂载点。
// 零第三方依赖、零 any、零 console.log；全入口 Fail-Fast 结构化契约错误。
import {
    FoliaContractError,
    createFlightRecorder,
    type FlightRecorder,
} from '../kernel/index.ts';
import {
    CONTROL_NAMES,
    OBS_DIM,
    STATE_LAYOUT,
    STATE_NAMES,
    createMathStateEngine,
    type MathStateEngine,
} from '../math-state/index.ts';
import {
    createFloat32Ring,
    createLyricCursor,
    createSpectralAnalyzer,
    type Float32Ring,
    type LyricCursor,
    type LyricsFlat,
    type SpectralAnalyzer,
} from '../data/index.ts';
import type { UnifiedRenderHost } from '../render-host/index.ts';

export interface FoliaCoreRuntimeOptions {
    /** FFT 尺寸（2 的幂），默认 1024。 */
    sampleRate?: number;
    fftSize?: number;
    /** 可选歌词时间轴；提供后快照会同步推进歌词游标。 */
    lyrics?: LyricsFlat | null;
    /** 可选渲染宿主；提供后快照会把控制量写入其 uniform slab。 */
    renderHost?: UnifiedRenderHost | null;
    /** 可选飞行记录器；不传则内部自建一个。 */
    recorder?: FlightRecorder | null;
    /** 5 通道控制目标初值。 */
    targets?: ArrayLike<number>;
    /** 6 态 → 5 通道控制目标矩阵（顺序对齐 STATE_NAMES / CONTROL_NAMES），可覆写。 */
    stateTargets?: ArrayLike<ArrayLike<number>>;
}

export interface UserEventSignal {
    skip?: number;
    earlyExit?: number;
    seek?: number;
    volumeSlope?: number;
    lyricFocus?: number;
    idle?: number;
}

export interface ControlSnapshot {
    readonly stateName: string;
    readonly dominantState: number;
    readonly confidenceEntropy: number;
    readonly controls: readonly number[];
    readonly rms: number;
    readonly spectralFlux: number;
    readonly lyricLineIndex: number;
    readonly lastError: string | null;
}

export interface FoliaCoreRuntime {
    pushAudioFrame(pcm: Float32Array, sampleRate: number, nowMs: number): void;
    recordUserEvent(event: UserEventSignal, nowMs: number): void;
    /** 曲首调用：清掉上一首歌的一次性交互电平（skip / earlyExit / seek），后验向均匀回退一半；持续电平保留。 */
    resetTrackContext(nowMs: number): void;
    setControlTarget(channel: number, value: number): void;
    setControlTargets(targets: ArrayLike<number>): void;
    clearControlTargetOverride(): void;
    setPlaybackPosition(positionMs: number): void;
    getControlSnapshot(playbackPositionMs?: number): ControlSnapshot;
    dispose(): void;
}

const fail = (field: string, message: string, received: unknown): never => {
    throw new FoliaContractError({ code: 'INVALID_ARGUMENT', field, message, received });
};

/** Float32 能装下的有限值：1e40 这类数在 double 里有限，写进 Float32Array 却静默溢出成 Infinity。 */
const isFloat32Finite = (value: number): boolean => Number.isFinite(value) && Number.isFinite(Math.fround(value));

/** 6 维交互微信号 → 观测向量的固定通道映射（观测维 6..11）。 */
const EVENT_CHANNELS: Readonly<Record<keyof UserEventSignal, number>> = {
    skip: 6,
    earlyExit: 7,
    seek: 8,
    volumeSlope: 9,
    lyricFocus: 10,
    idle: 11,
};

/**
 * 6 态（顺序对齐 STATE_NAMES）→ 5 通道（顺序对齐 CONTROL_NAMES）的默认控制目标矩阵：
 * DeepFocus / ImmersedFlow / HighEnergy / ActiveExploring / AmbientIdle / DegradedRecovery。
 */
const DEFAULT_STATE_CONTROL_TARGETS: ReadonlyArray<readonly number[]> = [
    [0.8, 0.7, 0.4, 0.3, 60],
    [0.9, 0.9, 0.6, 0.4, 60],
    [1.0, 0.7, 0.9, 0.9, 60],
    [0.85, 0.6, 0.5, 0.7, 60],
    [0.4, 0.3, 0.2, 0.2, 30],
    [0.5, 0.3, 0.3, 0.4, 45],
];

/** 校验并拷贝用户提供的 stateTargets：行数对齐状态、列数对齐通道、每项必须有限。 */
const validateStateTargets = (raw: ArrayLike<ArrayLike<number>>): number[][] => {
    if (raw.length !== STATE_NAMES.length) {
        fail('stateTargets', `stateTargets must have ${STATE_NAMES.length} rows (one per state)`, raw.length);
    }
    const matrix: number[][] = [];
    for (let s = 0; s < STATE_NAMES.length; s += 1) {
        const row = raw[s];
        if (row === undefined || row === null || row.length !== CONTROL_NAMES.length) {
            fail(`stateTargets[${s}]`, `stateTargets[${s}] must have ${CONTROL_NAMES.length} finite values`, row);
        }
        const copy: number[] = [];
        for (let c = 0; c < CONTROL_NAMES.length; c += 1) {
            if (!isFloat32Finite(row[c])) {
                fail(`stateTargets[${s}][${c}]`, 'stateTargets values must be finite values a Float32 can hold', row[c]);
            }
            copy.push(row[c]);
        }
        matrix.push(copy);
    }
    return matrix;
};

export const createFoliaCoreRuntime = (options: FoliaCoreRuntimeOptions = {}): FoliaCoreRuntime => {
    const fftSize = options.fftSize ?? 1024;
    if (typeof fftSize !== 'number' || !Number.isInteger(fftSize) || fftSize < 2 || (fftSize & (fftSize - 1)) !== 0) {
        fail('fftSize', 'fftSize must be an integer power of two >= 2', fftSize);
    }
    const sampleRate = options.sampleRate ?? 48000;
    if (typeof sampleRate !== 'number' || !Number.isFinite(sampleRate) || sampleRate <= 0) {
        fail('sampleRate', 'sampleRate must be a finite positive number', sampleRate);
    }
    const stateTargets: ReadonlyArray<readonly number[]> = options.stateTargets !== undefined
        ? validateStateTargets(options.stateTargets)
        : DEFAULT_STATE_CONTROL_TARGETS;

    const visualGainChannel = CONTROL_NAMES.indexOf('visualGain');
    const lyricBreathChannel = CONTROL_NAMES.indexOf('lyricBreath');
    if (visualGainChannel < 0 || lyricBreathChannel < 0) {
        fail('CONTROL_NAMES', 'CONTROL_NAMES must contain visualGain and lyricBreath', CONTROL_NAMES);
    }

    const ownsRecorder = options.recorder === undefined || options.recorder === null;
    let recorder: FlightRecorder | null = options.recorder ?? createFlightRecorder();
    const ring: Float32Ring = createFloat32Ring(fftSize);
    const analyzer: SpectralAnalyzer = createSpectralAnalyzer(fftSize, sampleRate);
    const observer: MathStateEngine = createMathStateEngine({ targets: options.targets });
    const renderHost = options.renderHost ?? null;
    const cursor: LyricCursor | null = options.lyrics !== undefined && options.lyrics !== null
        ? createLyricCursor(options.lyrics)
        : null;

    const scratch = new Float32Array(fftSize);
    const obs = new Float32Array(OBS_DIM);
    // 音频未到齐前保持中性基线与零交互：仅 rms / spectralFlux 由实时帧驱动。
    obs[2] = 0.5;
    obs[3] = 0.5;
    obs[4] = 0.5;
    obs[5] = 1;

    const weightedTargets = new Float32Array(CONTROL_NAMES.length);

    let lastRms = 0;
    let lastFlux = 0;
    let lastNowMs = 0;
    let lastPlaybackPositionMs = 0;
    let manualTargetOverride = false;
    let lastError: string | null = null;
    let disposed = false;

    const guard = (): void => {
        if (disposed) fail('runtime', 'runtime is disposed', null);
    };

    const recordError = (cause: unknown): void => {
        if (cause instanceof FoliaContractError) {
            lastError = `${cause.code}:${cause.field ?? ''}`;
        } else if (cause instanceof Error) {
            lastError = cause.message.slice(0, 120);
        } else {
            lastError = 'unknown error';
        }
        try {
            recorder?.record({
                module: 'runtime',
                event: 'error',
                err_code: cause instanceof FoliaContractError ? cause.code : 'INTERNAL_INVARIANT',
                cause,
            });
        } catch {
            // 记录器自身故障绝不能掩盖原始控制流。
        }
    };

    /** 未处于手动目标覆写时，用后验概率对 stateTargets 加权求和（复用预分配数组，0 堆分配）。 */
    const applyPosteriorTargets = (): void => {
        if (manualTargetOverride) return;
        const posterior = observer.posterior;
        for (let c = 0; c < CONTROL_NAMES.length; c += 1) {
            let weighted = 0;
            for (let s = 0; s < STATE_NAMES.length; s += 1) {
                weighted += posterior[s] * stateTargets[s][c];
            }
            weightedTargets[c] = weighted;
        }
        observer.setTargets(weightedTargets);
    };

    const pushAudioFrame = (pcm: Float32Array, frameSampleRate: number, nowMs: number): void => {
        guard();
        if (!(pcm instanceof Float32Array) || pcm.length === 0) {
            fail('pcm', 'pcm must be a non-empty Float32Array', pcm);
        }
        for (let i = 0; i < pcm.length; i += 1) {
            if (!Number.isFinite(pcm[i])) {
                fail('pcm', `pcm[${i}] must be a finite sample`, pcm[i]);
            }
        }
        if (!Number.isFinite(frameSampleRate) || frameSampleRate <= 0) {
            fail('sampleRate', 'sampleRate must be a finite positive number', frameSampleRate);
        }
        if (!Number.isFinite(nowMs)) {
            fail('nowMs', 'nowMs must be a finite timestamp', nowMs);
        }
        ring.pushBlock(pcm);
        if (ring.length < fftSize) return;
        ring.copyWindowInto(scratch);
        const frame = analyzer.analyzeFrame(scratch);
        lastRms = frame.rms;
        lastFlux = frame.spectralFlux;
        obs[0] = frame.rms;
        obs[1] = frame.spectralFlux;
        observer.step(obs, nowMs);
        lastNowMs = nowMs;
        applyPosteriorTargets();
        try {
            recorder?.record({
                module: 'runtime',
                event: 'audio_frame',
                state_after: { rms: frame.rms, spectralFlux: frame.spectralFlux, dominantState: observer.dominantState },
            });
        } catch (cause) {
            recordError(cause);
        }
    };

    const recordUserEvent = (event: UserEventSignal, nowMs: number): void => {
        guard();
        const candidate: unknown = event;
        if (candidate === null || typeof candidate !== 'object' || Array.isArray(candidate)) {
            fail('event', 'event must be a user event object', event);
        }
        if (!Number.isFinite(nowMs)) {
            fail('nowMs', 'nowMs must be a finite timestamp', nowMs);
        }
        // 阶段 1：先全量校验所有提供的字段，任一非法立即 fail——此时 obs 零写入、不步进、不更新时间。
        const channels = Object.keys(EVENT_CHANNELS) as (keyof UserEventSignal)[];
        for (const channel of channels) {
            const value = event[channel];
            if (value === undefined) continue;
            if (!Number.isFinite(value)) {
                fail(channel, `${channel} must be a finite signal`, value);
            }
        }
        // 阶段 2：全部字段通过后才统一写入 obs，并原子推进观测与后验加权目标。
        for (const channel of channels) {
            const value = event[channel];
            if (value === undefined) continue;
            obs[EVENT_CHANNELS[channel]] = value;
        }
        observer.step(obs, nowMs);
        lastNowMs = nowMs;
        applyPosteriorTargets();
        try {
            recorder?.record({
                module: 'runtime',
                event: 'user_event',
                state_before: event,
                state_after: { dominantState: observer.dominantState },
            });
        } catch (cause) {
            recordError(cause);
        }
    };

    const resetTrackContext = (nowMs: number): void => {
        guard();
        if (!Number.isFinite(nowMs)) {
            fail('nowMs', 'nowMs must be a finite timestamp', nowMs);
        }
        // skip / earlyExit / seek 是落在某一首歌上的一次性动作，曲首归零，否则下一整首都被上一首的动作拉着走；
        // volumeSlope / lyricFocus / idle 是持续电平，说的是此刻的音量、页面和播放态，换歌不变，照原值留着。
        // 观测向量由本运行时持有、每次 step 整份交给观测引擎，所以归零要落在这一份上。
        obs[EVENT_CHANNELS.skip] = 0;
        obs[EVENT_CHANNELS.earlyExit] = 0;
        obs[EVENT_CHANNELS.seek] = 0;
        observer.resetTrackContext(observer.lastSeq, nowMs);
        applyPosteriorTargets();
        try {
            recorder?.record({
                module: 'runtime',
                event: 'track_reset',
                state_after: { dominantState: observer.dominantState },
            });
        } catch (cause) {
            recordError(cause);
        }
    };

    const setControlTarget = (channel: number, value: number): void => {
        guard();
        if (!Number.isInteger(channel) || channel < 0 || channel >= CONTROL_NAMES.length) {
            fail('channel', `channel must be an integer in 0..${CONTROL_NAMES.length - 1}`, channel);
        }
        if (!isFloat32Finite(value)) {
            fail('value', 'value must be a finite control target a Float32 can hold', value);
        }
        manualTargetOverride = true;
        observer.setTarget(channel, value);
    };

    const setControlTargets = (targets: ArrayLike<number>): void => {
        guard();
        if (targets.length !== CONTROL_NAMES.length) {
            fail('targets', `targets must have ${CONTROL_NAMES.length} finite values`, targets.length);
        }
        for (let c = 0; c < CONTROL_NAMES.length; c += 1) {
            if (!isFloat32Finite(targets[c])) {
                fail(`targets[${c}]`, 'targets values must be finite values a Float32 can hold', targets[c]);
            }
        }
        manualTargetOverride = true;
        observer.setTargets(targets);
    };

    const clearControlTargetOverride = (): void => {
        guard();
        manualTargetOverride = false;
        applyPosteriorTargets();
    };

    const setPlaybackPosition = (positionMs: number): void => {
        guard();
        if (!Number.isFinite(positionMs) || positionMs < 0) {
            fail('positionMs', 'positionMs must be a finite non-negative timestamp', positionMs);
        }
        lastPlaybackPositionMs = positionMs;
    };

    const getControlSnapshot = (playbackPositionMs?: number): ControlSnapshot => {
        guard();
        let positionMs = lastPlaybackPositionMs;
        if (playbackPositionMs !== undefined) {
            if (!Number.isFinite(playbackPositionMs) || playbackPositionMs < 0) {
                fail('playbackPositionMs', 'playbackPositionMs must be a finite non-negative timestamp', playbackPositionMs);
            }
            positionMs = playbackPositionMs;
        }
        const state = observer.state;
        const dominantState = observer.dominantState;
        const controls = Array.from({ length: CONTROL_NAMES.length }, (_, channel) => state[STATE_LAYOUT.CTRL_X + channel]);
        let lyricLineIndex = -1;
        if (cursor !== null) {
            try {
                lyricLineIndex = cursor.locate(positionMs);
            } catch (cause) {
                recordError(cause);
            }
        }
        if (renderHost !== null && renderHost.mountedEffectId !== null) {
            try {
                renderHost.setParam('rms', lastRms);
                renderHost.setParam('spectralFlux', lastFlux);
                renderHost.setParam('visualGain', controls[visualGainChannel]);
                renderHost.setParam('lyricBreath', controls[lyricBreathChannel]);
            } catch (cause) {
                recordError(cause);
            }
        }
        const snapshot: ControlSnapshot = Object.freeze({
            stateName: STATE_NAMES[dominantState],
            dominantState,
            confidenceEntropy: observer.entropy,
            controls: Object.freeze(controls),
            rms: lastRms,
            spectralFlux: lastFlux,
            lyricLineIndex,
            lastError,
        });
        try {
            recorder?.record({ module: 'runtime', event: 'control_snapshot', state_after: snapshot });
        } catch (cause) {
            recordError(cause);
        }
        return snapshot;
    };

    const dispose = (): void => {
        if (disposed) return;
        disposed = true;
        try {
            renderHost?.dispose();
        } catch (cause) {
            recordError(cause);
        }
        try {
            recorder?.record({ module: 'runtime', event: 'dispose', state_before: { dominantState: observer.dominantState } });
        } catch {
            // 销毁路径上的记录失败不应二次抛出。
        }
        // 释放自建飞行记录器（及其环形缓冲）供 GC 回收；外部传入的 recorder 保持引用语义。
        if (ownsRecorder) recorder = null;
    };

    return {
        pushAudioFrame,
        recordUserEvent,
        resetTrackContext,
        setControlTarget,
        setControlTargets,
        clearControlTargetOverride,
        setPlaybackPosition,
        getControlSnapshot,
        dispose,
    };
};
