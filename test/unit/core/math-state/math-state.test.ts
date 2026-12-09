import { describe, expect, it } from 'vitest';
import {
    Float32Ring,
    computeRms,
    computeSpectralFlux,
    circularMeanConfidence,
    createInPlaceFft,
    createCtmcHmm,
    createMathStateEngine,
    advanceSpring,
    OBS_DIM,
    STATE_COUNT,
    STATE_LAYOUT,
    STATE_MEANS,
    STATE_NAMES,
} from '@/core/math-state/index.ts';
// test/unit/core/math-state/math-state.test.ts
// 直击线上事故的 5 组破坏性对抗测试 + 性能微基准：
// 时钟回拨/NaN/Tab 休眠、并发乱序切歌竞态、极端音频与 FFT 帕塞瓦尔、6 隐状态辨识、吞吐与零分配。

/** 确定性伪随机（LCG），避免依赖第三方库。 */
function makeLcg(seed: number): () => number {
    let s = seed >>> 0;
    return () => {
        s = (s * 1664525 + 1013904223) >>> 0;
        return s / 4294967296;
    };
}

function assertFinite(buf: Float32Array): void {
    for (let i = 0; i < buf.length; i += 1) {
        expect(Number.isFinite(buf[i])).toBe(true);
    }
}

function posteriorSum(state: Float32Array): number {
    let s = 0;
    for (let i = STATE_LAYOUT.POSTERIOR; i < STATE_LAYOUT.POSTERIOR + STATE_COUNT; i += 1) {
        s += state[i];
    }
    return s;
}

function timeEnergy(samples: ArrayLike<number>): number {
    let e = 0;
    for (let i = 0; i < samples.length; i += 1) e += samples[i] * samples[i];
    return e;
}

function expectParseval(real: Float32Array, imag: Float32Array, timeE: number): void {
    const n = real.length;
    let fe = 0;
    for (let i = 0; i < n; i += 1) fe += real[i] * real[i] + imag[i] * imag[i];
    fe /= n;
    expect(Math.abs(fe - timeE) / Math.max(timeE, 1)).toBeLessThan(1e-4);
}

describe('Float32Ring 2 的幂环形缓冲', () => {
    it('非法容量抛错、掩码环绕写入、窗口按时间顺序复制', () => {
        expect(() => new Float32Ring(3)).toThrow();
        expect(() => new Float32Ring(0)).toThrow();
        expect(() => new Float32Ring(4.5)).toThrow();
        const ring = new Float32Ring(4);
        for (let i = 0; i < 7; i += 1) ring.push(i);
        expect(ring.length).toBe(4);
        expect(ring.at(0)).toBe(3);
        const dst = new Float32Array(3);
        ring.copyWindowInto(dst);
        expect(Array.from(dst)).toEqual([4, 5, 6]);
        const dst4 = new Float32Array(4);
        ring.copyWindowInto(dst4);
        expect(Array.from(dst4)).toEqual([3, 4, 5, 6]);
        const ring2 = new Float32Ring(4);
        ring2.pushBlock([1, 2, 3]);
        const d2 = new Float32Array(4);
        ring2.copyWindowInto(d2);
        expect(Array.from(d2.slice(0, 3))).toEqual([1, 2, 3]);
    });
});

describe('1. 时钟回拨 / 阶梯 / NaN / Tab 休眠', () => {
    it('畸形时钟注入下 64 维状态零 NaN/Inf、概率和恒为 1', () => {
        const engine = createMathStateEngine({ omegaMin: 8, omegaMax: 40 });
        const obs = STATE_MEANS.subarray(0, OBS_DIM);
        let t = 1000;
        for (let i = 0; i < 10; i += 1) {
            engine.step(obs, t, i);
            t += 16;
        }
        const timeline = [
            t - 100,
            t,
            t,
            NaN,
            Infinity,
            -Infinity,
            t + 1e9,
            t + 1e9 + 1,
        ];
        for (let i = 0; i < timeline.length; i += 1) {
            const state = engine.step(obs, timeline[i], 100 + i);
            assertFinite(state);
            expect(posteriorSum(state)).toBeCloseTo(1, 5);
        }
    });

    it('Tab 休眠 dt=1e9ms 单步收敛、临界阻尼零超调/零发散', () => {
        const engine = createMathStateEngine({
            omegaMin: 8,
            omegaMax: 40,
            targets: [1, 1, 1, 1, 1],
            initialX: [0, 0, 0, 0, 0],
        });
        const obs = STATE_MEANS.subarray(0, OBS_DIM);
        let t = 1000;
        for (let i = 0; i < 20; i += 1) {
            engine.step(obs, t, i);
            t += 16;
        }
        const before = engine.state[STATE_LAYOUT.CTRL_X];
        expect(before).toBeLessThan(1);
        engine.step(obs, t + 1e9, 30);
        const x = engine.state[STATE_LAYOUT.CTRL_X];
        expect(Number.isFinite(x)).toBe(true);
        expect(x).toBeGreaterThanOrEqual(before);
        expect(x).toBeLessThanOrEqual(1 + 1e-6);
        expect(x).toBeCloseTo(1, 3);
    });

    it('v0=0 时临界阻尼逼近目标单调、零超调', () => {
        const engine = createMathStateEngine({
            omegaMin: 6,
            omegaMax: 40,
            targets: [1, 1, 1, 1, 1],
            initialX: [0, 0, 0, 0, 0],
        });
        const obs = STATE_MEANS.subarray(0, OBS_DIM);
        let t = 1000;
        let prevX = 0;
        for (let i = 0; i < 400; i += 1) {
            engine.step(obs, t, i);
            t += 16;
            const x = engine.state[STATE_LAYOUT.CTRL_X];
            expect(Number.isFinite(x)).toBe(true);
            expect(x).toBeLessThanOrEqual(1 + 1e-6);
            expect(x).toBeGreaterThanOrEqual(prevX - 1e-6);
            prevX = x;
        }
        expect(prevX).toBeCloseTo(1, 3);
    });
});

describe('2. 并发乱序切歌与 Seek 竞态', () => {
    it('迟到旧 seq 事件零污染、单调最后写胜', () => {
        const engine = createMathStateEngine();
        const t0 = 5000;
        engine.resetTrackContext(10, t0);
        engine.step(STATE_MEANS.subarray(0, OBS_DIM), t0 + 16, 10);
        const snapshot = Array.from(engine.state);
        for (let i = 0; i < 50; i += 1) {
            const garbage = new Float32Array(OBS_DIM).fill(1);
            const st = engine.step(garbage, t0 + 1000 + i, 9 - i);
            expect(st).toBe(engine.state);
        }
        expect(Array.from(engine.state)).toEqual(snapshot);
        expect(engine.lastSeq).toBe(10);
        // 乱序：先 12 后 11 → 12 胜，11 被忽略
        engine.step(STATE_MEANS.subarray(OBS_DIM, OBS_DIM * 2), t0 + 32, 12);
        const after12 = Array.from(engine.state);
        engine.step(STATE_MEANS.subarray(OBS_DIM * 2, OBS_DIM * 3), t0 + 48, 11);
        expect(Array.from(engine.state)).toEqual(after12);
        expect(engine.lastSeq).toBe(12);
    });
});

describe('3. 极端音频输入与 FFT 帕塞瓦尔能量守恒', () => {
    it('全 0 静音、满幅 ±1e6、Dirac 脉冲、纯正弦均满足 Parseval 且有限', () => {
        const N = 1024;
        const fft = createInPlaceFft(N);
        const real = new Float32Array(N);
        const imag = new Float32Array(N);

        // 全 0 静音
        real.fill(0);
        imag.fill(0);
        const eSilence = timeEnergy(real);
        fft.forward(real, imag);
        expectParseval(real, imag, eSilence);
        for (let i = 0; i < N; i += 1) {
            expect(real[i]).toBe(0);
            expect(imag[i]).toBe(0);
        }

        // 满幅 ±1e6 随机（溢出削波尺度）
        const rng = makeLcg(7);
        for (let i = 0; i < N; i += 1) real[i] = (rng() * 2 - 1) * 1e6;
        imag.fill(0);
        const eFull = timeEnergy(real);
        fft.forward(real, imag);
        expectParseval(real, imag, eFull);
        assertFinite(real);
        assertFinite(imag);

        // Dirac 脉冲 → 平坦谱
        real.fill(0);
        imag.fill(0);
        real[0] = 1;
        const eDirac = timeEnergy(real);
        fft.forward(real, imag);
        expectParseval(real, imag, eDirac);
        for (let i = 0; i < N; i += 1) {
            expect(Math.hypot(real[i], imag[i])).toBeCloseTo(1, 5);
        }

        // 纯正弦 → 单峰
        const bin = 17;
        real.fill(0);
        imag.fill(0);
        for (let i = 0; i < N; i += 1) real[i] = Math.sin((2 * Math.PI * bin * i) / N);
        const eSine = timeEnergy(real);
        fft.forward(real, imag);
        expectParseval(real, imag, eSine);
        const mag = new Float32Array(N);
        fft.magnitudeInto(real, imag, mag);
        for (let i = 0; i < N; i += 1) {
            if (i === bin || i === N - bin) expect(mag[i]).toBeCloseTo(N / 2, 0);
            else expect(mag[i]).toBeLessThan(1e-2);
        }
    });

    it('spectralFlux 与 circularMeanConfidence 有限且单调合理', () => {
        expect(computeRms(new Float32Array([1, -1]))).toBe(1);
        expect(computeRms([])).toBe(0);
        const prev = Float32Array.from([0, 0, 0, 0]);
        const curr = Float32Array.from([1, 2, 3, 4]);
        expect(computeSpectralFlux(curr, prev)).toBe(10);
        expect(computeSpectralFlux(prev, curr)).toBe(0);
        expect(computeSpectralFlux(curr, curr)).toBe(0);

        const phases = new Float32Array(8);
        for (let i = 0; i < 8; i += 1) phases[i] = (2 * Math.PI * i) / 8;
        const [meanU, rU] = circularMeanConfidence(phases);
        expect(Number.isFinite(meanU)).toBe(true);
        expect(rU).toBeLessThan(0.1);

        const concentrated = new Float32Array(8).fill(Math.PI / 4);
        const [meanC, rC] = circularMeanConfidence(concentrated);
        expect(rC).toBeGreaterThan(0.999);
        expect(meanC).toBeCloseTo(Math.PI / 4, 5);

        const [meanW, rW] = circularMeanConfidence([0, Math.PI], [3, 1]);
        expect(rW).toBeCloseTo(0.5, 5);
        expect(meanW).toBeCloseTo(0, 5);
    });
});

describe('4. 6 隐状态精准辨识与数学正确性', () => {
    it('exp(Q·dt) 行和恒为 1、元素 ≥ 0、dt→0 趋近 I、大 dt 收敛平稳', () => {
        const hmm = createCtmcHmm();
        const p = new Float32Array(STATE_COUNT * STATE_COUNT);
        for (const dt of [0, 0.016, 0.5, 2.0]) {
            hmm.transitionMatrix(dt, p);
            for (let i = 0; i < STATE_COUNT; i += 1) {
                let sum = 0;
                for (let j = 0; j < STATE_COUNT; j += 1) {
                    expect(p[i * STATE_COUNT + j]).toBeGreaterThanOrEqual(0);
                    sum += p[i * STATE_COUNT + j];
                }
                expect(sum).toBeCloseTo(1, 5);
            }
        }
        hmm.transitionMatrix(0, p);
        for (let i = 0; i < STATE_COUNT; i += 1) {
            for (let j = 0; j < STATE_COUNT; j += 1) {
                expect(p[i * STATE_COUNT + j]).toBeCloseTo(i === j ? 1 : 0, 6);
            }
        }
        hmm.transitionMatrix(100, p);
        for (let i = 1; i < STATE_COUNT; i += 1) {
            for (let j = 0; j < STATE_COUNT; j += 1) {
                expect(p[i * STATE_COUNT + j]).toBeCloseTo(p[j], 4);
            }
        }
    });

    it('6 种典型音频×用户行为轨迹分别收敛到对应隐状态', () => {
        for (let s = 0; s < STATE_COUNT; s += 1) {
            const engine = createMathStateEngine({ omegaMin: 8, omegaMax: 40 });
            const profile = STATE_MEANS.subarray(s * OBS_DIM, (s + 1) * OBS_DIM);
            let t = 1000;
            for (let i = 0; i < 400; i += 1) {
                engine.step(profile, t, i);
                t += 50;
            }
            const state = engine.state;
            expect(state[STATE_LAYOUT.DOMINANT_STATE], `state ${s} (${STATE_NAMES[s]})`).toBe(s);
            expect(state[STATE_LAYOUT.POSTERIOR + s]).toBeGreaterThan(0.9);
            expect(state[STATE_LAYOUT.ENTROPY]).toBeLessThan(0.35);
        }
    });
});

describe('5. 吞吐与零分配微基准', () => {
    it('100,000 次 step 概率守恒、零 NaN，打印 ns/step', () => {
        const engine = createMathStateEngine();
        const profile = STATE_MEANS.subarray(0, OBS_DIM);
        let t = 1000;
        for (let i = 0; i < 1000; i += 1) {
            engine.step(profile, t, i);
            t += 16;
        }
        const t0 = performance.now();
        for (let i = 0; i < 100_000; i += 1) {
            engine.step(profile, t, i);
            t += 16;
            if (i % 1000 === 0) {
                const st = engine.state;
                expect(posteriorSum(st)).toBeCloseTo(1, 5);
                assertFinite(st);
            }
        }
        const t1 = performance.now();
        const nsPerStep = ((t1 - t0) * 1e6) / 100_000;
        const stepsPerSec = 100_000 / ((t1 - t0) / 1000);
        console.log(`[math-state] 微基准：${nsPerStep.toFixed(1)} ns/step，${Math.round(stepsPerSec).toLocaleString('en-US')} steps/sec`);
        expect(t1 - t0).toBeLessThan(30_000);
        expect(posteriorSum(engine.state)).toBeCloseTo(1, 5);
        assertFinite(engine.state);
    });
});

describe('6. PR3-R2 硬化：fail-closed / 序列围栏 / 无超调 / 圆权重防护', () => {
    it('配置/目标/角频率非有限输入 fail-closed，整块 64 维零 NaN/Inf', () => {
        const engine = createMathStateEngine({
            tau: NaN,
            omegaMin: NaN,
            omegaMax: Infinity,
            targets: [1, NaN, Infinity, -Infinity, 60],
            initialX: [NaN, 1, 0.5, 0.5, 60],
        });
        engine.setTarget(0, NaN);
        engine.setTargets([2, Infinity, NaN, 0.25, 120]);
        const springX = new Float32Array([0, 0, 0.2, 0.9, 30]);
        const springV = new Float32Array(5);
        const springT = new Float32Array([1, 1, 0.5, 0.5, 60]);
        advanceSpring(springX, springV, springT, NaN, NaN, NaN, NaN);
        assertFinite(engine.state);
        assertFinite(springX);
        assertFinite(springV);
        // 有效通道正确更新
        expect(engine.state[STATE_LAYOUT.CTRL_TARGET]).toBe(2);
        expect(engine.state[STATE_LAYOUT.CTRL_TARGET + 3]).toBe(0.25);
        expect(engine.state[STATE_LAYOUT.CTRL_TARGET + 4]).toBe(120);
        // 非法通道不受污染（回退默认值）
        expect(engine.state[STATE_LAYOUT.CTRL_TARGET + 1]).toBe(1);
        expect(engine.state[STATE_LAYOUT.CTRL_TARGET + 2]).toBe(0.5);
        expect(engine.state[STATE_LAYOUT.CTRL_X]).toBe(1);
        expect(engine.state[STATE_LAYOUT.CTRL_X + 4]).toBe(60);
    });

    it('目标超出 Float32 范围（1e40）同样拒收：先前的合法目标保留，step 之后整块零 NaN/Inf', () => {
        // 1e40 在 double 里有限、Math.fround 之后是 Infinity：放进 Float32Array 会静默溢出，再被弹簧一路传染。
        const engine = createMathStateEngine({ targets: [1, 1, 1e40, 1, 60], initialX: [1, 1e40, 0.5, 0.5, 60] });
        engine.setTargets([2, 1, 0.25, 0.75, 120]);
        engine.setTarget(0, 1e40);
        engine.setTarget(1, -1e40);
        engine.setTargets([1e40, 1e40, 0.5, 0.25, 1e40]);
        // 配置里的 1e40 回退默认值；之后写进的 1e40 一个都没落盘。
        expect(engine.state[STATE_LAYOUT.CTRL_TARGET]).toBe(2);
        expect(engine.state[STATE_LAYOUT.CTRL_TARGET + 1]).toBe(1);
        expect(engine.state[STATE_LAYOUT.CTRL_TARGET + 2]).toBe(0.5);
        expect(engine.state[STATE_LAYOUT.CTRL_TARGET + 3]).toBe(0.25);
        expect(engine.state[STATE_LAYOUT.CTRL_TARGET + 4]).toBe(120);
        expect(engine.state[STATE_LAYOUT.CTRL_X + 1]).toBe(1);
        expect(engine.state[STATE_LAYOUT.CTRL_X + 2]).toBe(0.5);

        const obs = STATE_MEANS.subarray(0, OBS_DIM);
        for (let i = 0; i < 20; i += 1) {
            assertFinite(engine.step(obs, 1000 + i * 64));
        }
        // 合法目标照常生效，控制量向它收敛。
        engine.setTarget(0, 0.5);
        for (let i = 20; i < 60; i += 1) {
            assertFinite(engine.step(obs, 1000 + i * 64));
        }
        expect(engine.state[STATE_LAYOUT.CTRL_X]).toBeCloseTo(0.5, 2);
    });

    it('乱序 resetTrackContext 拒收与时钟单调不倒流', () => {
        const engine = createMathStateEngine();
        const obs = STATE_MEANS.subarray(0, OBS_DIM);
        engine.step(obs, 1000, 10);
        engine.resetTrackContext(9, 500);
        expect(engine.lastSeq).toBe(10);
        expect(engine.state[STATE_LAYOUT.SEQ]).toBe(10);
        expect(engine.state[STATE_LAYOUT.LAST_MONO_MS]).toBe(1000);
        const snapshot = Array.from(engine.state);
        engine.step(obs, 1100, 9);
        expect(Array.from(engine.state)).toEqual(snapshot);
        engine.resetTrackContext(11, 500);
        expect(engine.lastSeq).toBe(11);
        expect(engine.state[STATE_LAYOUT.SEQ]).toBe(11);
        expect(engine.state[STATE_LAYOUT.LAST_MONO_MS]).toBe(1000);
    });

    it('扁平槽位 LAST_MONO_MS / SEQ 实时同步', () => {
        const engine = createMathStateEngine();
        const obs = STATE_MEANS.subarray(0, OBS_DIM);
        engine.step(obs, 2000, 5);
        expect(engine.state[STATE_LAYOUT.SEQ]).toBe(5);
        expect(engine.state[STATE_LAYOUT.LAST_MONO_MS]).toBe(2000);
        engine.step(obs, 2016, 6);
        expect(engine.state[STATE_LAYOUT.SEQ]).toBe(6);
        expect(engine.state[STATE_LAYOUT.LAST_MONO_MS]).toBe(2016);
        engine.resetTrackContext(7, 2500);
        expect(engine.state[STATE_LAYOUT.SEQ]).toBe(7);
        expect(engine.state[STATE_LAYOUT.LAST_MONO_MS]).toBe(2500);
        engine.resetTrackContext(8, 2400);
        expect(engine.state[STATE_LAYOUT.SEQ]).toBe(8);
        expect(engine.state[STATE_LAYOUT.LAST_MONO_MS]).toBe(2500);
    });

    it('logPost 与 posterior 数值一致（首步 DeepFocus 与重置后）', () => {
        const engine = createMathStateEngine();
        const obs = STATE_MEANS.subarray(0, OBS_DIM);
        engine.step(obs, 1000, 1);
        expect(engine.state[STATE_LAYOUT.POSTERIOR]).toBeGreaterThan(0.9);
        for (let s = 0; s < STATE_COUNT; s += 1) {
            expect(Math.abs(
                Math.exp(engine.state[STATE_LAYOUT.LOG_POST + s]) - engine.state[STATE_LAYOUT.POSTERIOR + s],
            )).toBeLessThan(1e-4);
        }
        engine.resetTrackContext(2, 1016);
        for (let s = 0; s < STATE_COUNT; s += 1) {
            expect(Math.abs(
                Math.exp(engine.state[STATE_LAYOUT.LOG_POST + s]) - engine.state[STATE_LAYOUT.POSTERIOR + s],
            )).toBeLessThan(1e-4);
        }
    });

    it('resetTrackContext 重算的诊断熵与衰减后 posterior 一致（不是硬编码回 1）', () => {
        const engine = createMathStateEngine();
        const obs = STATE_MEANS.subarray(0, OBS_DIM);
        // 先收敛到 DeepFocus，让后验偏离均匀，再触发曲首衰减。
        engine.step(obs, 1000, 1);
        engine.resetTrackContext(2, 1016);

        let h = 0;
        for (let s = 0; s < STATE_COUNT; s += 1) {
            const pr = engine.state[STATE_LAYOUT.POSTERIOR + s];
            h -= pr * Math.log(pr + 1e-12);
        }
        const expected = Math.min(1, Math.max(0, h / Math.log(STATE_COUNT)));
        expect(expected).toBeLessThan(1);
        expect(engine.state[STATE_LAYOUT.ENTROPY]).toBeCloseTo(expected, 6);
    });

    it('熵突增无超调（正向 + 反向）', () => {
        // 正向：x=0 → target=1，H=0 一步后 H=1 骤增
        const xf = new Float32Array([0, 0, 0, 0, 0]);
        const vf = new Float32Array(5);
        const tf = new Float32Array([1, 1, 1, 1, 1]);
        advanceSpring(xf, vf, tf, 0.05, 0, 2, 20);
        let prevF = xf[0];
        for (let i = 0; i < 50; i += 1) {
            advanceSpring(xf, vf, tf, 0.016, 1, 2, 20);
            expect(xf[0]).toBeGreaterThanOrEqual(prevF - 1e-6);
            expect(xf[0]).toBeLessThanOrEqual(1 + 1e-6);
            prevF = xf[0];
        }
        // 反向：x=2 → target=1，H=0 一步后 H=1 骤增
        const xr = new Float32Array([2, 2, 2, 2, 2]);
        const vr = new Float32Array(5);
        const tr = new Float32Array([1, 1, 1, 1, 1]);
        advanceSpring(xr, vr, tr, 0.05, 0, 2, 20);
        let prevR = xr[0];
        for (let i = 0; i < 50; i += 1) {
            advanceSpring(xr, vr, tr, 0.016, 1, 2, 20);
            expect(xr[0]).toBeLessThanOrEqual(prevR + 1e-6);
            expect(xr[0]).toBeGreaterThanOrEqual(1 - 1e-6);
            prevR = xr[0];
        }
    });

    it('circularMeanConfidence 负权重 / NaN 防护', () => {
        const [mNeg, rNeg] = circularMeanConfidence([0, Math.PI], [-1, -2]);
        expect(mNeg).toBe(0);
        expect(rNeg).toBe(0);
        const [mMix, rMix] = circularMeanConfidence([0, Math.PI], [1, -5]);
        expect(mMix).toBeCloseTo(0, 5);
        expect(rMix).toBeCloseTo(1, 5);
        expect(rMix).toBeGreaterThanOrEqual(0);
        expect(rMix).toBeLessThanOrEqual(1);
        const [mNan, rNan] = circularMeanConfidence([0, NaN], [1, 1]);
        expect(mNan).toBeCloseTo(0, 5);
        expect(rNan).toBeCloseTo(1, 5);
        const [mNan2, rNan2] = circularMeanConfidence([0, NaN]);
        expect(mNan2).toBeCloseTo(0, 5);
        expect(rNan2).toBeCloseTo(1, 5);
    });
});
