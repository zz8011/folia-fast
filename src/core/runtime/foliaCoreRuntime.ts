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
    getControlSnapshot(): ControlSnapshot;
    dispose(): void;
}

const fail = (field: string, message: string, received: unknown): never => {
    throw new FoliaContractError({ code: 'INVALID_ARGUMENT', field, message, received });
};

/** 6 维交互微信号 → 观测向量的固定通道映射（观测维 6..11）。 */
const EVENT_CHANNELS: Readonly<Record<keyof UserEventSignal, number>> = {
    skip: 6,
    earlyExit: 7,
    seek: 8,
    volumeSlope: 9,
    lyricFocus: 10,
    idle: 11,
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
    const recorder: FlightRecorder = options.recorder ?? createFlightRecorder();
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

    let lastRms = 0;
    let lastFlux = 0;
    let lastNowMs = 0;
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
            recorder.record({
                module: 'runtime',
                event: 'error',
                err_code: cause instanceof FoliaContractError ? cause.code : 'INTERNAL_INVARIANT',
                cause,
            });
        } catch {
            // 记录器自身故障绝不能掩盖原始控制流。
        }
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
        try {
            recorder.record({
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
        for (const channel of Object.keys(EVENT_CHANNELS) as (keyof UserEventSignal)[]) {
            const value = event[channel];
            if (value === undefined) continue;
            if (!Number.isFinite(value)) {
                fail(channel, `${channel} must be a finite signal`, value);
            }
            obs[EVENT_CHANNELS[channel]] = value;
        }
        observer.step(obs, nowMs);
        lastNowMs = nowMs;
        try {
            recorder.record({
                module: 'runtime',
                event: 'user_event',
                state_before: event,
                state_after: { dominantState: observer.dominantState },
            });
        } catch (cause) {
            recordError(cause);
        }
    };

    const getControlSnapshot = (): ControlSnapshot => {
        guard();
        const state = observer.state;
        const dominantState = observer.dominantState;
        const controls = Array.from({ length: CONTROL_NAMES.length }, (_, channel) => state[STATE_LAYOUT.CTRL_X + channel]);
        let lyricLineIndex = -1;
        if (cursor !== null) {
            try {
                lyricLineIndex = cursor.locate(lastNowMs);
            } catch (cause) {
                recordError(cause);
            }
        }
        if (renderHost !== null && renderHost.mountedEffectId !== null) {
            try {
                renderHost.setParam('rms', lastRms);
                renderHost.setParam('spectralFlux', lastFlux);
                renderHost.setParam('visualGain', controls[0]);
                renderHost.setParam('lyricBreath', controls[2]);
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
            recorder.record({ module: 'runtime', event: 'control_snapshot', state_after: snapshot });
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
            recorder.record({ module: 'runtime', event: 'dispose', state_before: { dominantState: observer.dominantState } });
        } catch {
            // 销毁路径上的记录失败不应二次抛出。
        }
    };

    return { pushAudioFrame, recordUserEvent, getControlSnapshot, dispose };
};
