// 单一全局 rAF 帧时钟：一套句柄、单调围栏、dt 钳位与预分配环形遥测。
// 同一文件里还有不限帧的单帧循环 createFrameLoop（按需排一帧，返回 true 才接下一帧），给自己管 dt 的可视化器用。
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
        // 先清句柄再取消：自定义的 caf 抛错时时钟也得回到没有挂帧的状态，不然 active 一直为真、之后的每一帧都被 schedule 去重掉。
        const pending = handle;
        handle = null;
        if (pending !== null) caf?.(pending);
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

export interface FrameLoopOptions {
    readonly raf?: (callback: (nowMs: number) => void) => number;
    readonly caf?: (handle: number) => void;
}
export interface FrameLoop {
    /**
     * 排一帧（已排不重排）；`onFrame` 返回 true 就接着排下一帧，false 就停（下次 wake 再起）。
     * 返回 true 只在这次真的把循环从空闲叫醒了（之前没有已排的帧）；已有 pending 帧只去重，返回 false。
     */
    wake(onFrame: (nowMs: number) => boolean): boolean;
    /** 取消已排的帧。 */
    stop(): void;
    /** dispose 之后 wake 返回 false，迟到的帧不跑；重复调用无作用。 */
    dispose(): void;
}
// 每次排帧、取消时才取全局的 rAF：跟着调用时的环境走，不在循环建成时绑死。
const globalRaf = (): FrameLoopOptions['raf'] => (typeof globalThis.requestAnimationFrame === 'function' ? globalThis.requestAnimationFrame.bind(globalThis) : undefined);
const globalCaf = (): FrameLoopOptions['caf'] => (typeof globalThis.cancelAnimationFrame === 'function' ? globalThis.cancelAnimationFrame.bind(globalThis) : undefined);
/**
 * 不限帧的单帧循环：可视化器自己管 dt、自己决定下一帧还要不要画时用它，帧率跟浏览器 rAF 一样（不像
 * createFrameClock 按目标帧率限帧）。排帧、去重、stop / dispose 的样板只有这一份。
 */
export function createFrameLoop(options: FrameLoopOptions = {}): FrameLoop {
    const rawOptions: unknown = options;
    if (rawOptions === null || typeof rawOptions !== 'object') fail('loop.options', 'options', rawOptions, '必须是普通对象', 'createFrameLoop()');
    let disposed = false;
    // 句柄非空就是有帧挂着：去重、stop 都只看它。
    let handle: number | null = null;
    let onFrame: (nowMs: number) => boolean = () => false;
    let generation = 0;
    const schedule = (): boolean => {
        if (disposed || handle !== null) return false;
        const raf = options.raf ?? globalRaf();
        if (!raf) fail('loop.noRaf', 'raf', raf, '必须注入或由浏览器提供 requestAnimationFrame', 'createFrameLoop({ raf: requestAnimationFrame, caf: cancelAnimationFrame })');
        const gen = generation;
        // raf 抛错时句柄留空：循环还是空闲的，下次 wake 能重新起。
        handle = raf(nowMs => tick(nowMs, gen));
        return true;
    };
    const tick = (nowMs: number, gen: number): void => {
        // stop / dispose 之后才跑到的帧属于已经作废的一轮：不跑，也不重排。
        if (gen !== generation) return;
        handle = null;
        // onFrame 抛错时错误照常冒出去，循环停在这一帧，同手写的 rAF 循环；状态留在空闲，wake 能重新起。
        const again = onFrame(nowMs);
        // 帧里卸载或停掉了（都换一代）就不再重排；帧里又 wake 过的，schedule 自己去重。
        if (!again || gen !== generation) return;
        schedule();
    };
    const stop = (): void => {
        generation += 1;
        // 先清句柄再取消：自定义的 caf 抛错时循环也得回到空闲，不然之后的 wake 全被当成「已有帧」去重掉。
        const pending = handle;
        handle = null;
        if (pending !== null) (options.caf ?? globalCaf())?.(pending);
    };
    return {
        wake(frame) {
            if (typeof frame !== 'function') fail('loop.frame', 'onFrame', frame, '必须是返回 boolean 的函数', 'loop.wake(() => true)');
            onFrame = frame;
            return schedule();
        },
        stop,
        dispose() {
            if (disposed) return;
            disposed = true;
            stop();
        },
    };
}
