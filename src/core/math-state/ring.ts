// src/core/math-state/ring.ts
// 零分配的音频/频谱基础算法：2 的幂环形缓冲、原地基-2 FFT、纯数学特征提取。
// 只用 TypedArray + Math 标准能力，不依赖任何第三方库与 src/core/kernel/。

/** 2 的幂环形缓冲，掩码写入（idx & (cap - 1)），push/pushBlock/copyWindowInto 全程 0 堆分配。 */
export class Float32Ring {
    readonly capacity: number;
    private readonly mask: number;
    private readonly buf: Float32Array;
    private head = 0;
    private count = 0;

    constructor(capacity: number) {
        if (!Number.isInteger(capacity) || capacity < 2 || (capacity & (capacity - 1)) !== 0) {
            throw new Error(`[math-state] Float32Ring 容量必须是 2 的幂（≥2），收到 ${capacity}`);
        }
        this.capacity = capacity;
        this.mask = capacity - 1;
        this.buf = new Float32Array(capacity);
    }

    /** 已写入的样本数（最多 capacity）。 */
    get length(): number {
        return this.count;
    }

    push(v: number): void {
        this.buf[this.head & this.mask] = v;
        this.head += 1;
        if (this.count < this.capacity) this.count += 1;
    }

    pushBlock(src: ArrayLike<number>): void {
        for (let i = 0; i < src.length; i += 1) {
            this.push(src[i]);
        }
    }

    /** 把最近 min(count, dst.length) 个样本按时间顺序写入 dst（最旧在前）。 */
    copyWindowInto(dst: Float32Array): void {
        const n = Math.min(this.count, dst.length);
        for (let i = 0; i < n; i += 1) {
            dst[i] = this.buf[(this.head - n + i) & this.mask];
        }
    }

    /** 按时间顺序取第 i 个样本（0 = 最旧），越界返回 undefined。 */
    at(i: number): number | undefined {
        if (!Number.isInteger(i) || i < 0 || i >= this.count) return undefined;
        return this.buf[(this.head - this.count + i) & this.mask];
    }

    clear(): void {
        this.head = 0;
        this.count = 0;
    }
}

/** 预计算位反转表与旋转因子表的原地基-2 Cooley-Tukey FFT。 */
export interface InPlaceFft {
    readonly size: number;
    forward(real: Float32Array, imag: Float32Array): void;
    magnitudeInto(real: Float32Array, imag: Float32Array, outMag: Float32Array): void;
}

/** 创建原地 FFT：位反转表与 cos/sin 旋转因子表只在创建时分配一次，forward/magnitudeInto 0 堆分配。 */
export function createInPlaceFft(size: number): InPlaceFft {
    if (!Number.isInteger(size) || size < 2 || (size & (size - 1)) !== 0) {
        throw new Error(`[math-state] FFT 尺寸必须是 2 的幂（≥2），收到 ${size}`);
    }

    // 位反转表
    const rev = new Uint32Array(size);
    let bits = 0;
    while ((1 << bits) < size) bits += 1;
    for (let i = 0; i < size; i += 1) {
        let r = 0;
        let x = i;
        for (let b = 0; b < bits; b += 1) {
            r = (r << 1) | (x & 1);
            x >>= 1;
        }
        rev[i] = r;
    }

    // 旋转因子表：cosT[half + k] / sinT[half + k] = exp(-i·π·k/half)，half 取 1,2,4,...,size/2
    const cosT = new Float32Array(size);
    const sinT = new Float32Array(size);
    for (let half = 1; half < size; half <<= 1) {
        for (let k = 0; k < half; k += 1) {
            const angle = (Math.PI * k) / half;
            cosT[half + k] = Math.cos(angle);
            sinT[half + k] = -Math.sin(angle);
        }
    }

    const forward = (real: Float32Array, imag: Float32Array): void => {
        // 位反转重排
        for (let i = 0; i < size; i += 1) {
            const j = rev[i];
            if (i < j) {
                const tr = real[i];
                real[i] = real[j];
                real[j] = tr;
                const ti = imag[i];
                imag[i] = imag[j];
                imag[j] = ti;
            }
        }
        // 蝶形
        for (let len = 2; len <= size; len <<= 1) {
            const half = len >> 1;
            for (let i = 0; i < size; i += len) {
                for (let k = 0; k < half; k += 1) {
                    const cos = cosT[half + k];
                    const sin = sinT[half + k];
                    const idx = i + k;
                    const jdx = idx + half;
                    const tr = real[jdx] * cos - imag[jdx] * sin;
                    const ti = real[jdx] * sin + imag[jdx] * cos;
                    real[jdx] = real[idx] - tr;
                    imag[jdx] = imag[idx] - ti;
                    real[idx] += tr;
                    imag[idx] += ti;
                }
            }
        }
    };

    const magnitudeInto = (real: Float32Array, imag: Float32Array, outMag: Float32Array): void => {
        for (let i = 0; i < size; i += 1) {
            outMag[i] = Math.hypot(real[i], imag[i]);
        }
    };

    return { size, forward, magnitudeInto };
}

/** 均方根（RMS），空输入返回 0。 */
export function computeRms(samples: ArrayLike<number>): number {
    const n = samples.length;
    if (n === 0) return 0;
    let sum = 0;
    for (let i = 0; i < n; i += 1) {
        const v = samples[i];
        sum += v * v;
    }
    return Math.sqrt(sum / n);
}

/** 半波整流正频谱通量：Σ max(0, |X_t(k)| - |X_{t-1}(k)|)，单次遍历 0 分配。 */
export function computeSpectralFlux(currMag: ArrayLike<number>, prevMag: ArrayLike<number>): number {
    const n = Math.min(currMag.length, prevMag.length);
    let flux = 0;
    for (let i = 0; i < n; i += 1) {
        const d = currMag[i] - prevMag[i];
        if (d > 0) flux += d;
    }
    return flux;
}

/** 圆均值与合向量长度：返回 [meanPhase, resultantLength R ∈ [0,1]]，单次遍历 0 分配。 */
export function circularMeanConfidence(
    phases: ArrayLike<number>,
    weights?: ArrayLike<number>,
): [number, number] {
    const n = phases.length;
    if (n === 0) return [0, 0];
    let sumCos = 0;
    let sumSin = 0;
    let sumW = 0;
    if (weights !== undefined) {
        const m = Math.min(n, weights.length);
        for (let i = 0; i < m; i += 1) {
            const w = weights[i];
            if (!Number.isFinite(w) || w <= 0 || !Number.isFinite(phases[i])) continue;
            sumCos += Math.cos(phases[i]) * w;
            sumSin += Math.sin(phases[i]) * w;
            sumW += w;
        }
    } else {
        for (let i = 0; i < n; i += 1) {
            if (!Number.isFinite(phases[i])) continue;
            sumCos += Math.cos(phases[i]);
            sumSin += Math.sin(phases[i]);
            sumW += 1;
        }
    }
    if (!Number.isFinite(sumW) || sumW <= 0) return [0, 0];
    const r = Math.hypot(sumCos, sumSin) / sumW;
    const mean = Math.atan2(sumSin, sumCos);
    return [mean, r < 0 ? 0 : r > 1 ? 1 : r];
}
