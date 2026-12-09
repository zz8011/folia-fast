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
    const h = !Number.isFinite(H) ? 1 : H < 0 ? 0 : H > 1 ? 1 : H;
    // fail-closed：角频率非有限或非正时回退默认值，且保证上限 ≥ 下限
    const safeOmegaMin = Number.isFinite(omegaMin) && omegaMin > 0 ? omegaMin : 2.0;
    let safeOmegaMax = Number.isFinite(omegaMax) && omegaMax > 0 ? omegaMax : 20.0;
    if (safeOmegaMax < safeOmegaMin) safeOmegaMax = safeOmegaMin;
    const omega = safeOmegaMin + (1 - h) * (safeOmegaMax - safeOmegaMin);
    const a = Math.exp(-omega * dtc);
    for (let c = 0; c < CONTROL_CHANNELS; c += 1) {
        const e0 = x[c] - target[c];
        // 临界阻尼无超调不变锥：熵突增导致 omega 骤降时约束保留速度，严格单调趋近 target
        let vc = v[c];
        if (e0 < 0 && vc > -omega * e0) {
            vc = -omega * e0;
        } else if (e0 > 0 && vc < -omega * e0) {
            vc = -omega * e0;
        } else if (e0 === 0) {
            vc = 0;
        }
        x[c] = target[c] + a * (e0 + (vc + omega * e0) * dtc);
        v[c] = a * (vc - omega * (vc + omega * e0) * dtc);
    }
}
