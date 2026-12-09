// src/core/math-state/hmm.ts
// 精确连续时间隐马尔可夫在线滤子（CTMC-HMM）：6 隐状态 × 12 维连续观测，
// 转移矩阵用 Scaling-and-Squaring + 阶数 6 Taylor 级数精确计算 exp(Q·dt)，
// 对数域前向更新 + 指数遗忘 + 香农熵置信门控，0 堆分配。

export const STATE_COUNT = 6;
export const OBS_DIM = 12;

/** 6 个离散隐状态（固定下标 0..5）。 */
export const STATE_NAMES: readonly string[] = [
    'DeepFocus',
    'ImmersedFlow',
    'HighEnergy',
    'ActiveExploring',
    'AmbientIdle',
    'DegradedRecovery',
];

// 生成元矩阵 Q：非对角 ≥ 0、行和为 0（对角 = -Σ_{j≠i} q_ij）。
// 单位：每秒转移率。主对角保留较高自持率，ActiveExploring/DegradedRecovery 更快切换。
const Q = new Float32Array([
    -0.6, 0.15, 0.10, 0.10, 0.15, 0.10,
    0.15, -0.6, 0.15, 0.10, 0.10, 0.10,
    0.10, 0.15, -0.7, 0.20, 0.10, 0.15,
    0.10, 0.10, 0.20, -0.7, 0.10, 0.20,
    0.15, 0.10, 0.10, 0.10, -0.6, 0.15,
    0.10, 0.10, 0.15, 0.20, 0.15, -0.7,
]);

// 观测均值 μ（6 状态 × 12 维），全部归一化到 [0,1]：
// [0..5] rms, spectralFlux, beatPhase, beatConfidence, vocalDrumRatio, renderHealth
// [6..11] skipRate, earlyExitRatio, seekDensity, volumeSlope, lyricFocus, idleNorm
export const STATE_MEANS: Readonly<Float32Array> = new Float32Array([
    0.30, 0.20, 0.50, 0.55, 0.45, 0.95, 0.03, 0.03, 0.03, 0.50, 0.75, 0.10, // DeepFocus
    0.45, 0.50, 0.50, 0.90, 0.55, 0.95, 0.03, 0.05, 0.04, 0.50, 0.95, 0.06, // ImmersedFlow
    0.90, 0.80, 0.50, 0.95, 0.65, 0.90, 0.15, 0.10, 0.10, 0.55, 0.45, 0.25, // HighEnergy
    0.50, 0.55, 0.50, 0.60, 0.50, 0.85, 0.85, 0.65, 0.75, 0.70, 0.15, 0.35, // ActiveExploring
    0.05, 0.05, 0.50, 0.05, 0.50, 0.90, 0.02, 0.02, 0.02, 0.50, 0.05, 0.90, // AmbientIdle
    0.35, 0.15, 0.50, 0.15, 0.40, 0.15, 0.25, 0.20, 0.20, 0.50, 0.25, 0.55, // DegradedRecovery
]);

// 观测标准差 σ（6 状态 × 12 维，逐维基准复用）：beatPhase 作为线性值放宽，判别维收紧。
const SIGMA_BASE = new Float32Array([
    0.20, 0.20, 0.35, 0.15, 0.25, 0.15, 0.18, 0.20, 0.20, 0.20, 0.12, 0.15,
]);
export const STATE_SIGMAS: Readonly<Float32Array> = (() => {
    const out = new Float32Array(STATE_COUNT * OBS_DIM);
    for (let s = 0; s < STATE_COUNT; s += 1) out.set(SIGMA_BASE, s * OBS_DIM);
    return out;
})();

/** CTMC-HMM 在线滤子：内部所有临时矩阵/向量在创建时一次分配，advance/transitionMatrix 0 堆分配。 */
export interface CtmcHmm {
    /** 前向一步：就地更新 posterior/logPost，返回归一化香农熵 H ∈ [0,1]。 */
    advance(posterior: Float32Array, logPost: Float32Array, obs: Float32Array, dt: number, tau: number): number;
    /** 把 exp(Q·dt) 写入 out（36 个 float），行和恒为 1、元素 ≥ 0。 */
    transitionMatrix(dt: number, out: Float32Array): void;
}

export function createCtmcHmm(): CtmcHmm {
    const a = new Float32Array(STATE_COUNT * STATE_COUNT);
    const term = new Float32Array(STATE_COUNT * STATE_COUNT);
    const tmp = new Float32Array(STATE_COUNT * STATE_COUNT);
    const acc = new Float32Array(STATE_COUNT * STATE_COUNT);
    const p = new Float32Array(STATE_COUNT * STATE_COUNT);
    const logLike = new Float32Array(STATE_COUNT);
    const logJoint = new Float32Array(STATE_COUNT);
    const prior = new Float32Array(STATE_COUNT);

    const matMul = (x: Float32Array, y: Float32Array, out: Float32Array): void => {
        for (let i = 0; i < STATE_COUNT; i += 1) {
            const row = i * STATE_COUNT;
            for (let j = 0; j < STATE_COUNT; j += 1) {
                let s = 0;
                for (let k = 0; k < STATE_COUNT; k += 1) {
                    s += x[row + k] * y[k * STATE_COUNT + j];
                }
                out[row + j] = s;
            }
        }
    };

    const transitionMatrix = (dt: number, out: Float32Array): void => {
        let t = dt;
        if (!Number.isFinite(t) || t < 0) t = 0;
        // A = Q·t，同时算 ∞ 范数
        let norm = 0;
        for (let i = 0; i < STATE_COUNT; i += 1) {
            const row = i * STATE_COUNT;
            let rowAbs = 0;
            for (let j = 0; j < STATE_COUNT; j += 1) {
                const v = Q[row + j] * t;
                a[row + j] = v;
                rowAbs += Math.abs(v);
            }
            if (rowAbs > norm) norm = rowAbs;
        }
        // Scaling-and-Squaring：缩放到 ‖A‖∞ ≤ 0.5
        let scale = 1;
        let squarings = 0;
        while (norm > 0.5) {
            norm /= 2;
            scale *= 2;
            squarings += 1;
        }
        for (let i = 0; i < STATE_COUNT * STATE_COUNT; i += 1) a[i] /= scale;
        // Taylor 阶数 6：acc = Σ_{k=0..6} A^k / k!
        for (let i = 0; i < STATE_COUNT * STATE_COUNT; i += 1) {
            acc[i] = 0;
            term[i] = 0;
        }
        for (let d = 0; d < STATE_COUNT; d += 1) {
            acc[d * (STATE_COUNT + 1)] = 1;
            term[d * (STATE_COUNT + 1)] = 1;
        }
        for (let k = 1; k <= 6; k += 1) {
            matMul(term, a, tmp);
            const inv = 1 / k;
            for (let i = 0; i < STATE_COUNT * STATE_COUNT; i += 1) term[i] = tmp[i] * inv;
            for (let i = 0; i < STATE_COUNT * STATE_COUNT; i += 1) acc[i] += term[i];
        }
        // 平方 squarings 次
        for (let s = 0; s < squarings; s += 1) {
            matMul(acc, acc, tmp);
            for (let i = 0; i < STATE_COUNT * STATE_COUNT; i += 1) acc[i] = tmp[i];
        }
        // 保证随机矩阵：非负 + 行和 = 1（含 NaN/Inf 防护）
        for (let i = 0; i < STATE_COUNT; i += 1) {
            const row = i * STATE_COUNT;
            let rowSum = 0;
            for (let j = 0; j < STATE_COUNT; j += 1) {
                let v = acc[row + j];
                if (!(v >= 0)) v = 0;
                out[row + j] = v;
                rowSum += v;
            }
            if (Number.isFinite(rowSum) && rowSum > 0) {
                for (let j = 0; j < STATE_COUNT; j += 1) out[row + j] /= rowSum;
            } else {
                for (let j = 0; j < STATE_COUNT; j += 1) out[row + j] = 1 / STATE_COUNT;
            }
        }
    };

    const advance = (
        posterior: Float32Array,
        logPost: Float32Array,
        obs: Float32Array,
        dt: number,
        tau: number,
    ): number => {
        transitionMatrix(dt, p);
        // 指数遗忘 + 均匀先验平滑混合防锁定
        let gamma = Math.exp(-dt / tau);
        if (!Number.isFinite(gamma)) gamma = 0;
        const uniform = 1 / STATE_COUNT;
        for (let s = 0; s < STATE_COUNT; s += 1) {
            prior[s] = gamma * posterior[s] + (1 - gamma) * uniform;
        }
        // 预测步（对数域加下界 1e-12）
        for (let s = 0; s < STATE_COUNT; s += 1) {
            let sum = 0;
            for (let sp = 0; sp < STATE_COUNT; sp += 1) {
                sum += prior[sp] * p[sp * STATE_COUNT + s];
            }
            logPost[s] = Math.log(sum < 1e-12 ? 1e-12 : sum);
        }
        // 更新步：对角高斯发射对数似然
        for (let s = 0; s < STATE_COUNT; s += 1) {
            const muRow = s * OBS_DIM;
            let ll = 0;
            for (let k = 0; k < OBS_DIM; k += 1) {
                const sigma = STATE_SIGMAS[muRow + k];
                const d = obs[k] - STATE_MEANS[muRow + k];
                const inv = 1 / sigma;
                ll += -0.5 * d * d * inv * inv - Math.log(sigma);
            }
            logLike[s] = ll;
        }
        // Log-Sum-Exp 归一化
        let max = logPost[0] + logLike[0];
        for (let s = 1; s < STATE_COUNT; s += 1) {
            const v = logPost[s] + logLike[s];
            if (v > max) max = v;
        }
        let sumExp = 0;
        for (let s = 0; s < STATE_COUNT; s += 1) {
            logJoint[s] = logPost[s] + logLike[s];
            sumExp += Math.exp(logJoint[s] - max);
        }
        const logZ = max + Math.log(sumExp);
        let h = 0;
        for (let s = 0; s < STATE_COUNT; s += 1) {
            const lp = logJoint[s] - logZ;
            logPost[s] = lp;
            const pr = Math.exp(lp);
            posterior[s] = pr;
            h -= pr * Math.log(pr + 1e-12);
        }
        const entropy = h / Math.log(STATE_COUNT);
        return entropy > 1 ? 1 : entropy < 0 ? 0 : entropy;
    };

    return { advance, transitionMatrix };
}
