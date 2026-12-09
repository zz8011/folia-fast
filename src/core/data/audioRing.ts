// src/core/data/audioRing.ts
// 定长 Float32 环形缓冲 + 零分配原地 Radix-2 FFT + 频谱特征与圆相位置信度。
// 只依赖标准 TypedArray / Math 与 src/core/kernel 的契约错误，零第三方依赖。
import { FoliaContractError } from '../kernel/index.ts';

const TWO_PI = Math.PI * 2;

function fail(field: string, message: string, fixExample: string): never {
    throw new FoliaContractError({ code: 'INVALID_ARGUMENT', field, message, fixExample });
}

function assertPow2(value: unknown, field: string): asserts value is number {
    if (typeof value !== 'number' || !Number.isInteger(value) || value < 2 || (value & (value - 1)) !== 0) {
        fail(field, `${field} must be an integer power of two >= 2`, `{ "${field}": 1024 }`);
    }
}

export interface Float32Ring {
    readonly capacity: number;
    readonly mask: number;
    readonly length: number;
    push(value: number): void;
    pushBlock(src: ArrayLike<number>): void;
    copyWindowInto(dst: Float32Array): void;
    at(index: number): number | undefined;
    clear(): void;
}

class Float32RingImpl implements Float32Ring {
    readonly capacity: number;
    readonly mask: number;
    private readonly buf: Float32Array;
    private head = 0;
    private count = 0;

    constructor(capacityPow2: number) {
        this.capacity = capacityPow2;
        this.mask = capacityPow2 - 1;
        this.buf = new Float32Array(capacityPow2);
    }

    get length(): number {
        return this.count;
    }

    push(value: number): void {
        this.buf[this.head & this.mask] = value;
        this.head += 1;
        if (this.count < this.capacity) this.count += 1;
    }

    pushBlock(src: ArrayLike<number>): void {
        for (let i = 0; i < src.length; i += 1) this.push(src[i]);
    }

    copyWindowInto(dst: Float32Array): void {
        const n = Math.min(this.count, dst.length);
        for (let i = 0; i < n; i += 1) dst[i] = this.buf[(this.head - n + i) & this.mask];
    }

    at(index: number): number | undefined {
        if (!Number.isInteger(index) || index < 0 || index >= this.count) return undefined;
        return this.buf[(this.head - this.count + index) & this.mask];
    }

    clear(): void {
        this.head = 0;
        this.count = 0;
    }
}

// 容量强制为 2 的幂：位掩码写入读取，热路径 0 堆分配。
export function createFloat32Ring(capacityPow2: number): Float32Ring {
    assertPow2(capacityPow2, 'capacityPow2');
    return new Float32RingImpl(capacityPow2);
}

// 原地迭代 Cooley-Tukey Radix-2 FFT（未归一化）：位反转置换 + 蝶形，0 堆分配。
export function fftInPlace(real: Float32Array, imag: Float32Array): void {
    const n = real.length;
    assertPow2(n, 'real');
    if (imag.length !== n) fail('imag', `imag must have the same length as real (${n})`, 'fftInPlace(real, new Float32Array(real.length))');
    let bits = 0;
    while ((1 << bits) < n) bits += 1;
    for (let i = 0; i < n; i += 1) {
        let r = 0;
        let x = i;
        for (let b = 0; b < bits; b += 1) {
            r = (r << 1) | (x & 1);
            x >>= 1;
        }
        if (i < r) {
            const tr = real[i];
            real[i] = real[r];
            real[r] = tr;
            const ti = imag[i];
            imag[i] = imag[r];
            imag[r] = ti;
        }
    }
    for (let len = 2; len <= n; len <<= 1) {
        const half = len >> 1;
        const angleStep = -TWO_PI / len;
        for (let i = 0; i < n; i += len) {
            for (let k = 0; k < half; k += 1) {
                const angle = angleStep * k;
                const cos = Math.cos(angle);
                const sin = Math.sin(angle);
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
}

export interface SpectralFrame {
    rms: number;
    spectralFlux: number;
    centroidHz: number;
    peakBin: number;
}

export interface SpectralAnalyzer {
    readonly size: number;
    readonly sampleRate: number;
    analyzeFrame(samples: ArrayLike<number>): SpectralFrame;
}

// 工作缓冲（real/imag/prevMag/Hann 窗）与分析结果对象预分配，analyzeFrame 热路径 0 堆分配。
class SpectralAnalyzerImpl implements SpectralAnalyzer {
    readonly size: number;
    readonly sampleRate: number;
    private readonly real: Float32Array;
    private readonly imag: Float32Array;
    private readonly prevMag: Float32Array;
    private readonly window: Float32Array;
    private readonly frame: SpectralFrame;
    private readonly binHz: number;
    private readonly half: number;

    constructor(size: number, sampleRate: number) {
        this.size = size;
        this.sampleRate = sampleRate;
        this.real = new Float32Array(size);
        this.imag = new Float32Array(size);
        this.prevMag = new Float32Array(size);
        this.window = new Float32Array(size);
        this.frame = { rms: 0, spectralFlux: 0, centroidHz: 0, peakBin: 0 };
        this.binHz = sampleRate / size;
        this.half = size >> 1;
        for (let i = 0; i < size; i += 1) this.window[i] = 0.5 * (1 - Math.cos((TWO_PI * i) / size));
    }

    analyzeFrame(samples: ArrayLike<number>): SpectralFrame {
        if (samples.length !== this.size) {
            fail('samples', `samples must be an ArrayLike of length ${this.size}`, 'analyzer.analyzeFrame(new Float32Array(analyzer.size))');
        }
        const { real, imag, window, prevMag, size, half } = this;
        let sumSq = 0;
        for (let i = 0; i < size; i += 1) {
            const v = samples[i];
            sumSq += v * v;
            real[i] = v * window[i];
            imag[i] = 0;
        }
        fftInPlace(real, imag);
        let flux = 0;
        let centroidNum = 0;
        let magSum = 0;
        let peakMag = -1;
        let peakBin = 0;
        for (let i = 0; i <= half; i += 1) {
            const mag = Math.hypot(real[i], imag[i]);
            const diff = mag - prevMag[i];
            if (diff > 0) flux += diff;
            prevMag[i] = mag;
            if (i > 0) {
                centroidNum += i * this.binHz * mag;
                magSum += mag;
            }
            if (mag > peakMag) {
                peakMag = mag;
                peakBin = i;
            }
        }
        this.frame.rms = Math.sqrt(sumSq / size);
        this.frame.spectralFlux = flux;
        this.frame.centroidHz = magSum > 0 ? centroidNum / magSum : 0;
        this.frame.peakBin = peakBin;
        return this.frame;
    }
}

export function createSpectralAnalyzer(fftSizePow2: number, sampleRate = 48000): SpectralAnalyzer {
    assertPow2(fftSizePow2, 'fftSizePow2');
    if (typeof sampleRate !== 'number' || !Number.isFinite(sampleRate) || sampleRate <= 0) {
        fail('sampleRate', 'sampleRate must be a finite positive number', 'createSpectralAnalyzer(1024, 48000)');
    }
    return new SpectralAnalyzerImpl(fftSizePow2, sampleRate);
}

// 圆相位合矢量长度 R ∈ [0, 1]：同相趋近 1，均匀分布趋近 0，零分配。
export function circularPhaseConfidence(phasesRad: Float32Array, count: number): number {
    if (!Number.isInteger(count) || count < 0 || count > phasesRad.length) {
        fail('count', `count must be an integer in [0, ${phasesRad.length}]`, 'circularPhaseConfidence(phases, phases.length)');
    }
    let sumCos = 0;
    let sumSin = 0;
    let valid = 0;
    for (let i = 0; i < count; i += 1) {
        const phase = phasesRad[i];
        if (!Number.isFinite(phase)) continue;
        sumCos += Math.cos(phase);
        sumSin += Math.sin(phase);
        valid += 1;
    }
    if (valid === 0) return 0;
    const r = Math.hypot(sumCos, sumSin) / valid;
    return r < 0 ? 0 : r > 1 ? 1 : r;
}
