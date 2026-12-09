// 单一全局 rAF 帧时钟：一套句柄、单调围栏、dt 钳位与预分配环形遥测。
import { fail } from './caps.ts';
export interface FrameClockOptions {
    readonly raf?: (callback: (nowMs: number) => void) => number;
    readonly caf?: (handle: number) => void;
    readonly now?: () => number;
    readonly targetFps?: number;
    readonly telemetryWindow?: number;
}
export interface FrameTelemetry {
    readonly frames: number;
    readonly droppedFrames: number;
    readonly p50Ms: number;
    readonly p95Ms: number;
    readonly p99Ms: number;
    readonly lastDtMs: number;
    readonly active: boolean;
}
export interface FrameClock {
    start(onFrame?: (dtSec: number, nowMs: number) => void): void;
    stop(): void;
    dispose(): void;
    setTargetFps(fps: number): void;
    setVisible(visible: boolean): void;
    stepFrame(nowMs: number): void;
    getTelemetry(): FrameTelemetry;
    readonly active: boolean;
}
const MAX_DT_SEC = 0.1;
function validateFps(fps: number): number {
    if (typeof fps !== 'number' || !Number.isFinite(fps) || fps < 1 || fps > 240) fail('clock.targetFps', 'targetFps', fps, '必须是 [1, 240] 内的有限数', 'setTargetFps(60)');
    return fps;
}
function percentile(sorted: Float32Array, count: number, p: number): number {
    if (count === 0) return 0;
    return sorted[Math.min(count - 1, Math.max(0, Math.ceil(p * count) - 1))];
}
export function createFrameClock(options: FrameClockOptions = {}): FrameClock {
    const rawOptions: unknown = options;
    if (rawOptions === null || typeof rawOptions !== 'object') fail('clock.options', 'options', rawOptions, '必须是普通对象', 'createFrameClock({ targetFps: 60 })');
    const raf = options.raf ?? (typeof globalThis.requestAnimationFrame === 'function' ? globalThis.requestAnimationFrame.bind(globalThis) : undefined);
    const caf = options.caf ?? (typeof globalThis.cancelAnimationFrame === 'function' ? globalThis.cancelAnimationFrame.bind(globalThis) : undefined);
    const now = options.now ?? (() => (typeof performance === 'undefined' ? Date.now() : performance.now()));
    let targetFps = validateFps(options.targetFps ?? 60);
    const windowSize = options.telemetryWindow ?? 256;
    if (!Number.isInteger(windowSize) || windowSize < 8 || windowSize > 4096) fail('clock.telemetryWindow', 'telemetryWindow', windowSize, '必须是 [8, 4096] 内的整数', 'createFrameClock({ telemetryWindow: 256 })');
    const samples = new Float32Array(windowSize);
    const scratch = new Float32Array(windowSize);
    let sampleCount = 0;
    let sampleCursor = 0;
    let frames = 0;
    let droppedFrames = 0;
    let handle: number | null = null;
    let running = false;
    let visible = true;
    let disposed = false;
    let onFrame: ((dtSec: number, nowMs: number) => void) | null = null;
    let lastNow: number | null = null;
    let pendingSec = 0, elapsedSec = 0;
    let lastDtMs = 0;
    let generation = 0;
    const cancel = (): void => {
        if (handle !== null && caf) caf(handle);
        handle = null;
    };
    const alive = (): void => {
        if (disposed) fail('clock.disposed', 'clock', 'disposed', 'dispose() 之后不能继续使用时钟', '重新 createFrameClock()');
    };
    const schedule = (): void => {
        if (disposed || !running || !visible || handle !== null) return;
        if (!raf) fail('clock.noRaf', 'raf', raf, '必须注入或由浏览器提供 requestAnimationFrame', 'createFrameClock({ raf: requestAnimationFrame, caf: cancelAnimationFrame })');
        const gen = generation;
        handle = raf((nowMs) => tick(nowMs, gen));
    };
    const deliver = (dtSec: number, nowMs: number): void => {
        const dtMs = dtSec * 1000;
        lastDtMs = dtMs;
        samples[sampleCursor] = dtMs;
        sampleCursor = (sampleCursor + 1) % windowSize;
        sampleCount = Math.min(sampleCount + 1, windowSize);
        frames += 1;
        if (dtMs > (1000 / targetFps) * 2) droppedFrames += 1;
        onFrame?.(dtSec, nowMs);
    };
    const advance = (nowMs: number): number => {
        if (lastNow === null) {
            lastNow = nowMs;
            return 0;
        }
        const rawSec = (nowMs - lastNow) / 1000;
        if (!Number.isFinite(rawSec) || rawSec <= 0) return 0;
        lastNow = nowMs;
        return Math.min(rawSec, MAX_DT_SEC);
    };
    const tick = (nowMs: number, gen: number): void => {
        if (gen !== generation) return;
        handle = null;
        if (disposed || !running || !visible) return;
        const stamp = Number.isFinite(nowMs) ? nowMs : now();
        const dt = advance(stamp);
        pendingSec += dt;
        elapsedSec += dt;
        const minFrameSec = 1 / targetFps;
        if (pendingSec + 1e-9 < minFrameSec) { schedule(); return; }
        const emitSec = Math.min(elapsedSec, MAX_DT_SEC);
        elapsedSec = 0;
        pendingSec = Math.max(0, Math.min(pendingSec - minFrameSec, minFrameSec));
        deliver(emitSec, stamp);
        schedule();
    };
    return {
        get active() {
            return handle !== null;
        },
        start(callback) {
            alive();
            if (callback !== undefined) onFrame = callback;
            if (running) return;
            running = true;
            lastNow = null;
            pendingSec = elapsedSec = 0;
            schedule();
        },
        stop() {
            running = false;
            pendingSec = elapsedSec = 0;
            lastNow = null;
            generation += 1;
            cancel();
        },
        dispose() {
            if (disposed) return;
            disposed = true;
            running = false;
            onFrame = null;
            generation += 1;
            cancel();
        },
        setTargetFps(fps) {
            alive();
            targetFps = validateFps(fps);
        },
        setVisible(nextVisible) {
            alive();
            if (typeof nextVisible !== 'boolean') fail('clock.visible', 'visible', nextVisible, '必须是 boolean', 'setVisible(false)');
            if (visible === nextVisible) return;
            visible = nextVisible;
            if (!visible) {
                generation += 1;
                cancel();
                return;
            }
            lastNow = null;
            pendingSec = elapsedSec = 0;
            schedule();
        },
        stepFrame(nowMs) {
            alive();
            if (typeof nowMs !== 'number' || !Number.isFinite(nowMs)) fail('clock.step', 'nowMs', nowMs, '必须是有限毫秒时间戳', 'stepFrame(performance.now())');
            deliver(advance(nowMs), nowMs);
        },
        getTelemetry() {
            const count = sampleCount;
            const start = sampleCount === windowSize ? sampleCursor : 0;
            for (let i = 0; i < count; i += 1) scratch[i] = samples[(start + i) % windowSize];
            const sorted = scratch.subarray(0, count).sort();
            return {
                frames,
                droppedFrames,
                p50Ms: percentile(sorted, count, 0.5),
                p95Ms: percentile(sorted, count, 0.95),
                p99Ms: percentile(sorted, count, 0.99),
                lastDtMs,
                active: handle !== null,
            };
        },
    };
}
