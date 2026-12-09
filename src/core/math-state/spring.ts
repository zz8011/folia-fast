// src/core/math-state/spring.ts
// 5 通道精确解析二阶临界阻尼动力学（zeta=1），无条件稳定：
// 以偏差 e0 = x0 - target 演化（不是 x0），熵门控调谐角频率，dt 钳位 [1/240, 2.0] 并校验有限。

export const CONTROL_CHANNELS = 5;

/** 5 个连续控制通道（固定下标 0..4）。 */
export const CONTROL_NAMES: readonly string[] = [
    'visualGain',
    'shaderComplexity',
    'lyricBreath',
    'automixAggression',
    'targetFps',
];

const DT_MIN = 1 / 240;
const DT_MAX = 2.0;

/** 钳位并校验 dt：非有限值按最小步长处理，保证 Tab 休眠唤醒等极端 dt 下单步收敛、绝无发散/NaN。 */
export function clampSpringDt(dt: number): number {
    if (!Number.isFinite(dt)) return DT_MIN;
    if (dt < DT_MIN) return DT_MIN;
    if (dt > DT_MAX) return DT_MAX;
    return dt;
}

/**
 * 临界阻尼弹簧单步解析解（0 堆分配），就地更新 5 通道 x/v：
 * e0 = x - target; a = exp(-ω·dt)
 * x1 = target + a·(e0 + (v + ω·e0)·dt)
 * v1 = a·(v - ω·(v + ω·e0)·dt)
 */
export function advanceSpring(
    x: Float32Array,
    v: Float32Array,
    target: Float32Array,
    dt: number,
    H: number,
    omegaMin: number,
    omegaMax: number,
): void {
    const dtc = clampSpringDt(dt);
    const h = H < 0 ? 0 : H > 1 ? 1 : H;
    const omega = omegaMin + (1 - h) * (omegaMax - omegaMin);
    const a = Math.exp(-omega * dtc);
    for (let c = 0; c < CONTROL_CHANNELS; c += 1) {
        const e0 = x[c] - target[c];
        const vc = v[c];
        x[c] = target[c] + a * (e0 + (vc + omega * e0) * dtc);
        v[c] = a * (vc - omega * (vc + omega * e0) * dtc);
    }
}
