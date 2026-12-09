import { createCtmcHmm, OBS_DIM, STATE_COUNT } from './hmm.ts';
import { advanceSpring, CONTROL_CHANNELS } from './spring.ts';
// src/core/math-state/observer.ts
// 统一扁平内存状态结构体：单个 Float32Array(64) 装下观测、后验、对数后验、5 通道控制量与
// 熵/主导态/单调时钟围栏/序列围栏，step() 全程 0 堆分配，封死时钟回拨与并发切歌竞态。

/** 扁平内存精确偏移常量（Float32Array(64)）。 */
export const STATE_LAYOUT = {
    OBS: 0,
    POSTERIOR: 12,
    LOG_POST: 18,
    CTRL_X: 24,
    CTRL_V: 29,
    CTRL_TARGET: 34,
    ENTROPY: 39,
    DOMINANT_STATE: 40,
    LAST_MONO_MS: 41,
    SEQ: 42,
    TICKS: 43,
    SIZE: 64,
} as const;

/** 引擎可调参数。 */
export interface MathStateConfig {
    /** 指数遗忘时间常数（秒），默认 2.0。 */
    tau?: number;
    /** 熵门控角频率下限（rad/s），默认 2.0。 */
    omegaMin?: number;
    /** 熵门控角频率上限（rad/s），默认 20.0。 */
    omegaMax?: number;
    /** 5 通道控制目标初值，默认 [1, 1, 0.5, 0.5, 60]。 */
    targets?: ArrayLike<number>;
    /** 5 通道控制状态初值，默认与 targets 相同。 */
    initialX?: ArrayLike<number>;
}

export interface MathStateEngine {
    step(obs: ArrayLike<number>, nowMonoMs: number, seq?: number): Readonly<Float32Array>;
    resetTrackContext(seq: number, nowMonoMs: number): void;
    setTarget(channel: number, value: number): void;
    setTargets(targets: ArrayLike<number>): void;
    readonly state: Readonly<Float32Array>;
    readonly posterior: Readonly<Float32Array>;
    readonly entropy: number;
    readonly dominantState: number;
    readonly lastSeq: number;
}

const DEFAULT_TARGETS: readonly number[] = [1, 1, 0.5, 0.5, 60];

/** Float32 能装下的有限值：1e40 这类数在 double 里有限，写进 Float32Array 却静默溢出成 Infinity。 */
const isFloat32Finite = (value: number): boolean => Number.isFinite(value) && Number.isFinite(Math.fround(value));

export function createMathStateEngine(config: MathStateConfig = {}): MathStateEngine {
    // fail-closed：非有限或非正的配置项回退默认值，杜绝 NaN/Inf 渗入热路径
    const tau = config.tau !== undefined && Number.isFinite(config.tau) && config.tau > 0
        ? config.tau
        : 2.0;
    const omegaMin = config.omegaMin !== undefined && Number.isFinite(config.omegaMin) && config.omegaMin > 0
        ? config.omegaMin
        : 2.0;
    let omegaMax = config.omegaMax !== undefined && Number.isFinite(config.omegaMax) && config.omegaMax > 0
        ? config.omegaMax
        : 20.0;
    if (omegaMax < omegaMin) omegaMax = omegaMin;

    const slab = new Float32Array(STATE_LAYOUT.SIZE);
    const obs = slab.subarray(STATE_LAYOUT.OBS, STATE_LAYOUT.OBS + OBS_DIM);
    const posterior = slab.subarray(STATE_LAYOUT.POSTERIOR, STATE_LAYOUT.POSTERIOR + STATE_COUNT);
    const logPost = slab.subarray(STATE_LAYOUT.LOG_POST, STATE_LAYOUT.LOG_POST + STATE_COUNT);
    const x = slab.subarray(STATE_LAYOUT.CTRL_X, STATE_LAYOUT.CTRL_X + CONTROL_CHANNELS);
    const v = slab.subarray(STATE_LAYOUT.CTRL_V, STATE_LAYOUT.CTRL_V + CONTROL_CHANNELS);
    const target = slab.subarray(STATE_LAYOUT.CTRL_TARGET, STATE_LAYOUT.CTRL_TARGET + CONTROL_CHANNELS);

    const hmm = createCtmcHmm();

    // 后验初始化为均匀分布
    const uniform = 1 / STATE_COUNT;
    for (let s = 0; s < STATE_COUNT; s += 1) {
        posterior[s] = uniform;
        logPost[s] = Math.log(uniform);
    }
    slab[STATE_LAYOUT.ENTROPY] = 1;
    slab[STATE_LAYOUT.DOMINANT_STATE] = 0;
    slab[STATE_LAYOUT.SEQ] = 0;
    slab[STATE_LAYOUT.LAST_MONO_MS] = 0;

    // 控制目标与初始状态
    for (let c = 0; c < CONTROL_CHANNELS; c += 1) {
        const rawTarget = config.targets !== undefined && c < config.targets.length
            ? config.targets[c]
            : DEFAULT_TARGETS[c];
        const t = isFloat32Finite(rawTarget) ? rawTarget : DEFAULT_TARGETS[c];
        target[c] = t;
        const rawInit = config.initialX !== undefined && c < config.initialX.length
            ? config.initialX[c]
            : t;
        x[c] = isFloat32Finite(rawInit) ? rawInit : t;
        v[c] = 0;
    }

    let lastMonoMs = NaN;
    let lastSeq = 0;

    const step = (obsIn: ArrayLike<number>, nowMonoMs: number, seq?: number): Readonly<Float32Array> => {
        // 并发切歌/Seek 序列围栏：迟到旧事件直接忽略（Last-Write-Wins）
        if (seq !== undefined) {
            if (!Number.isFinite(seq) || seq < lastSeq) return slab;
            lastSeq = seq;
        }
        // 单调时钟围栏：回拨/非有限 → 钳位到上次时间（dt = 0），绝不倒流
        let t = nowMonoMs;
        if (!Number.isFinite(t)) {
            t = lastMonoMs;
        } else if (lastMonoMs === lastMonoMs && t < lastMonoMs) {
            t = lastMonoMs;
        }
        const dtMs = lastMonoMs === lastMonoMs ? t - lastMonoMs : 0;
        lastMonoMs = t;
        const dt = dtMs / 1000;

        // 观测清洗：NaN/Inf/越界 → 钳位到 [0,1]，彻底阻断 NaN/Inf 进入滤子
        for (let k = 0; k < OBS_DIM; k += 1) {
            const raw = k < obsIn.length ? obsIn[k] : 0;
            const val = Number.isFinite(raw) ? raw : 0;
            obs[k] = val < 0 ? 0 : val > 1 ? 1 : val;
        }

        // CTMC-HMM 前向更新 → 归一化香农熵
        const H = hmm.advance(posterior, logPost, obs, dt, tau);
        slab[STATE_LAYOUT.ENTROPY] = H;

        // 主导隐状态
        let dom = 0;
        let best = posterior[0];
        for (let s = 1; s < STATE_COUNT; s += 1) {
            if (posterior[s] > best) {
                best = posterior[s];
                dom = s;
            }
        }
        slab[STATE_LAYOUT.DOMINANT_STATE] = dom;

        // 熵门控临界阻尼弹簧
        advanceSpring(x, v, target, dt, H, omegaMin, omegaMax);
        // 同步扁平槽位：序列围栏与单调时钟对外可见
        slab[STATE_LAYOUT.SEQ] = lastSeq;
        if (Number.isFinite(lastMonoMs)) {
            slab[STATE_LAYOUT.LAST_MONO_MS] = lastMonoMs;
        }
        slab[STATE_LAYOUT.TICKS] += 1;
        return slab;
    };

    const resetTrackContext = (seq: number, nowMonoMs: number): void => {
        // Last-Write-Wins 序列围栏：迟到/非有限 seq 直接拒收
        if (!Number.isFinite(seq) || seq < lastSeq) return;
        lastSeq = seq;
        // 单调时钟围栏：绝不因迟到/乱序重置而倒流
        if (Number.isFinite(nowMonoMs) && (lastMonoMs !== lastMonoMs || nowMonoMs > lastMonoMs)) {
            lastMonoMs = nowMonoMs;
        }
        // 平滑衰减交互累积、保留长期习惯基线：后验向均匀回退一半，交互观测清零
        for (let s = 0; s < STATE_COUNT; s += 1) {
            posterior[s] = 0.5 * posterior[s] + 0.5 * uniform;
            logPost[s] = Math.log(posterior[s] < 1e-12 ? 1e-12 : posterior[s]);
        }
        for (let k = 6; k < OBS_DIM; k += 1) {
            obs[k] = 0;
        }
        // 同步重算主导隐状态，避免 posterior/logPost/DOMINANT_STATE 脱节
        let dom = 0;
        let best = posterior[0];
        for (let s = 1; s < STATE_COUNT; s += 1) {
            if (posterior[s] > best) {
                best = posterior[s];
                dom = s;
            }
        }
        slab[STATE_LAYOUT.DOMINANT_STATE] = dom;
        // 诊断熵由衰减后的真实 posterior 重算，与 hmm.advance 的归一化香农熵同一口径。
        let h = 0;
        for (let s = 0; s < STATE_COUNT; s += 1) {
            h -= posterior[s] * Math.log(posterior[s] + 1e-12);
        }
        slab[STATE_LAYOUT.ENTROPY] = Math.min(1, Math.max(0, h / Math.log(STATE_COUNT)));
        slab[STATE_LAYOUT.SEQ] = lastSeq;
        if (Number.isFinite(lastMonoMs)) {
            slab[STATE_LAYOUT.LAST_MONO_MS] = lastMonoMs;
        }
    };

    // 非法值一律拒收、保留先前的合法态（与配置项同一条 fail-closed 规矩）：范围含超出 Float32 的有限数。
    const setTarget = (channel: number, value: number): void => {
        if (!Number.isInteger(channel) || channel < 0 || channel >= CONTROL_CHANNELS || !isFloat32Finite(value)) return;
        target[channel] = value;
    };

    const setTargets = (targets: ArrayLike<number>): void => {
        for (let c = 0; c < CONTROL_CHANNELS; c += 1) {
            if (c < targets.length && isFloat32Finite(targets[c])) target[c] = targets[c];
        }
    };

    return {
        step,
        resetTrackContext,
        setTarget,
        setTargets,
        get state(): Readonly<Float32Array> {
            return slab;
        },
        get posterior(): Readonly<Float32Array> {
            return posterior;
        },
        get entropy(): number {
            return slab[STATE_LAYOUT.ENTROPY];
        },
        get dominantState(): number {
            return slab[STATE_LAYOUT.DOMINANT_STATE];
        },
        get lastSeq(): number {
            return lastSeq;
        },
    };
}
