// createFrameLoop 的契约单测：按需排一帧、去重、stop / dispose 围栏，出错后还能重新起。

import { describe, expect, it, vi } from 'vitest';
import { RenderHostError, createFrameLoop } from '../../../../src/core/render-host/index.ts';

// test/unit/core/render-host/frameLoop.test.ts

type FrameCallback = (nowMs: number) => void;

/** 手动驱动的 rAF 队列：循环排的帧留在这里，run() 像浏览器的一帧那样把它们一起跑掉。 */
function createFakeRaf() {
    const queue = new Map<number, FrameCallback>();
    let nextHandle = 1;
    return {
        raf: (callback: FrameCallback) => {
            nextHandle += 1;
            queue.set(nextHandle, callback);
            return nextHandle;
        },
        caf: (handle: number) => {
            queue.delete(handle);
        },
        get size() {
            return queue.size;
        },
        run: (nowMs: number): number => {
            const callbacks = [...queue.values()];
            queue.clear();
            for (const callback of callbacks) callback(nowMs);
            return callbacks.length;
        },
    };
}

const required = <T>(value: T | undefined): T => {
    if (value === undefined) throw new Error('缺了应有的值');
    return value;
};

function expectHostError(fn: () => void, code: string, field: string): void {
    try {
        fn();
    } catch (error) {
        expect(error).toBeInstanceOf(RenderHostError);
        const hostError = error as RenderHostError;
        expect(hostError.code).toBe(code);
        expect(hostError.field).toBe(field);
        expect(hostError.fixExample.length).toBeGreaterThan(0);
        return;
    }
    throw new Error(`预期抛出 RenderHostError(${code})，但调用正常返回`);
}

describe('createFrameLoop：按需排一帧', () => {
    it('wake 只在循环空闲时排帧并返回 true；连着 wake 只去重，返回 false', () => {
        const fake = createFakeRaf();
        const loop = createFrameLoop(fake);
        const frame = vi.fn(() => false);
        expect(loop.wake(frame)).toBe(true);
        expect(loop.wake(frame)).toBe(false);
        expect(loop.wake(frame)).toBe(false);
        expect(fake.size).toBe(1);
        expect(fake.run(16)).toBe(1);
        expect(frame).toHaveBeenCalledTimes(1);
        expect(frame).toHaveBeenCalledWith(16);
        expect(fake.size).toBe(0);
        loop.dispose();
    });

    it('已有帧挂着时又 wake 了别的回调：那一帧跑的是最后给的，不另排', () => {
        const fake = createFakeRaf();
        const loop = createFrameLoop(fake);
        const first = vi.fn(() => true);
        const second = vi.fn(() => false);
        expect(loop.wake(first)).toBe(true);
        expect(loop.wake(second)).toBe(false);
        expect(fake.run(16)).toBe(1);
        expect(first).not.toHaveBeenCalled();
        expect(second).toHaveBeenCalledTimes(1);
        expect(fake.size).toBe(0);
        loop.dispose();
    });

    it('onFrame 返回 true 就一帧接一帧，返回 false 就停；停了以后第一次 wake 才返回 true', () => {
        const fake = createFakeRaf();
        const loop = createFrameLoop(fake);
        let left = 2;
        const frame = vi.fn(() => {
            if (left === 0) return false;
            left -= 1;
            return true;
        });
        loop.wake(frame);
        expect(fake.run(0)).toBe(1);
        expect(fake.size).toBe(1);
        expect(fake.run(16)).toBe(1);
        expect(fake.run(32)).toBe(1);
        expect(fake.size).toBe(0);
        expect(frame).toHaveBeenCalledTimes(3);
        expect(loop.wake(frame)).toBe(true);
        expect(loop.wake(frame)).toBe(false);
        loop.dispose();
    });

    it('stop 取消已排的帧；之后 wake 重新叫醒返回 true，再 wake 只是去重', () => {
        const fake = createFakeRaf();
        const loop = createFrameLoop(fake);
        const frame = vi.fn(() => true);
        loop.wake(frame);
        loop.stop();
        expect(fake.size).toBe(0);
        expect(fake.run(16)).toBe(0);
        expect(frame).not.toHaveBeenCalled();
        expect(loop.wake(frame)).toBe(true);
        expect(loop.wake(frame)).toBe(false);
        expect(fake.size).toBe(1);
        loop.dispose();
    });

    it('帧里又 wake：同一帧里不排两帧', () => {
        const fake = createFakeRaf();
        const loop = createFrameLoop(fake);
        const frame = vi.fn(() => {
            loop.wake(frame);
            return true;
        });
        loop.wake(frame);
        expect(fake.run(16)).toBe(1);
        expect(fake.size).toBe(1);
        expect(fake.run(32)).toBe(1);
        expect(fake.size).toBe(1);
        expect(frame).toHaveBeenCalledTimes(2);
        loop.dispose();
    });

    it('全局的 rAF 在循环建成之后才换上：排帧、取消用的是当时那一份', () => {
        const fake = createFakeRaf();
        vi.stubGlobal('requestAnimationFrame', fake.raf);
        vi.stubGlobal('cancelAnimationFrame', fake.caf);
        try {
            const loop = createFrameLoop();
            expect(loop.wake(() => true)).toBe(true);
            expect(fake.size).toBe(1);
            loop.dispose();
            expect(fake.size).toBe(0);
        } finally {
            vi.unstubAllGlobals();
        }
    });

    it('全局的 rAF / cAF 带着全局对象调用：挂在 Window 上、要看 this 的实现也能用', () => {
        const queue = new Map<number, FrameCallback>();
        let nextHandle = 0;
        const receivers: unknown[] = [];
        // 浏览器把 rAF 挂在 Window 上，this 不是 Window 就抛 Illegal invocation。
        const browser = {
            requestAnimationFrame(this: unknown, callback: FrameCallback): number {
                receivers.push(this);
                nextHandle += 1;
                queue.set(nextHandle, callback);
                return nextHandle;
            },
            cancelAnimationFrame(this: unknown, handle: number): void {
                receivers.push(this);
                queue.delete(handle);
            },
        };
        vi.stubGlobal('requestAnimationFrame', browser.requestAnimationFrame);
        vi.stubGlobal('cancelAnimationFrame', browser.cancelAnimationFrame);
        try {
            const loop = createFrameLoop();
            expect(loop.wake(() => true)).toBe(true);
            loop.dispose();
        } finally {
            vi.unstubAllGlobals();
        }
        expect(receivers).toEqual([globalThis, globalThis]);
        expect(queue.size).toBe(0);
    });
});

describe('createFrameLoop：dispose 与迟到的帧', () => {
    it('dispose 之后 wake 返回 false、不排帧；stop / dispose 重复调用无作用', () => {
        const fake = createFakeRaf();
        const loop = createFrameLoop(fake);
        const frame = vi.fn(() => true);
        loop.wake(frame);
        loop.dispose();
        expect(fake.size).toBe(0);
        loop.dispose();
        loop.stop();
        expect(loop.wake(frame)).toBe(false);
        expect(fake.size).toBe(0);
    });

    it('dispose 之后才跑到的帧回调不跑 onFrame，也不重排', () => {
        let late: FrameCallback | undefined;
        let asked = 0;
        const loop = createFrameLoop({
            raf: callback => {
                late = callback;
                asked += 1;
                return asked;
            },
            // 浏览器已经出队的帧取消不掉：这里什么都不做，那一帧照样会跑。
            caf: () => undefined,
        });
        const frame = vi.fn(() => true);
        loop.wake(frame);
        loop.dispose();
        required(late)(16);
        expect(frame).not.toHaveBeenCalled();
        expect(asked).toBe(1);
        expect(loop.wake(frame)).toBe(false);
        expect(asked).toBe(1);
    });

    it('没有 caf 时：stop 后马上 wake，旧一轮迟到的回调不碰新一轮', () => {
        const queue: FrameCallback[] = [];
        const loop = createFrameLoop({
            raf: callback => {
                queue.push(callback);
                return queue.length;
            },
        });
        const frame = vi.fn(() => true);
        loop.wake(frame);
        const stale = required(queue.shift());
        loop.stop();
        loop.wake(frame);
        expect(queue).toHaveLength(1);
        stale(16);
        expect(frame).not.toHaveBeenCalled();
        expect(queue).toHaveLength(1);
        required(queue.shift())(16);
        expect(frame).toHaveBeenCalledTimes(1);
        expect(queue).toHaveLength(1);
        loop.dispose();
    });
});

describe('createFrameLoop：出错', () => {
    it('raf 抛错：wake 原样抛出，不留「已排」的假状态，之后能重新起', () => {
        const fake = createFakeRaf();
        let exploding = true;
        const loop = createFrameLoop({
            raf: callback => {
                if (exploding) throw new Error('raf exploded');
                return fake.raf(callback);
            },
            caf: fake.caf,
        });
        expect(() => loop.wake(() => true)).toThrow('raf exploded');
        exploding = false;
        expect(loop.wake(() => true)).toBe(true);
        expect(fake.size).toBe(1);
        loop.dispose();
    });

    it('caf 抛错：stop 照样清掉句柄，错误冒出去之后 wake 还排得进帧', () => {
        const queue: FrameCallback[] = [];
        const loop = createFrameLoop({
            raf: callback => {
                queue.push(callback);
                return queue.length;
            },
            caf: () => {
                throw new Error('caf exploded');
            },
        });
        loop.wake(() => true);
        expect(() => loop.stop()).toThrow('caf exploded');
        // 句柄要是还留着，这次 wake 会被当成「已有帧」去重掉，循环从此再也不跑。
        expect(loop.wake(() => false)).toBe(true);
        expect(queue).toHaveLength(2);
        required(queue.pop())(16);
        loop.dispose();
    });

    it('onFrame 抛错：错误冒出去，循环停在这一帧不重排；状态是空闲的，wake 能重新起', () => {
        const fake = createFakeRaf();
        const loop = createFrameLoop(fake);
        loop.wake(() => {
            throw new Error('frame exploded');
        });
        expect(() => fake.run(16)).toThrow('frame exploded');
        expect(fake.size).toBe(0);
        const frame = vi.fn(() => true);
        expect(loop.wake(frame)).toBe(true);
        expect(fake.run(32)).toBe(1);
        expect(frame).toHaveBeenCalledTimes(1);
        loop.dispose();
    });

    it('帧里 dispose 了就不再重排，哪怕 onFrame 返回 true', () => {
        const fake = createFakeRaf();
        const loop = createFrameLoop(fake);
        const frame = vi.fn(() => {
            loop.dispose();
            return true;
        });
        loop.wake(frame);
        expect(fake.run(16)).toBe(1);
        expect(frame).toHaveBeenCalledTimes(1);
        expect(fake.size).toBe(0);
    });

    it('帧里 stop 了也不再重排；之后还能 wake', () => {
        const fake = createFakeRaf();
        const loop = createFrameLoop(fake);
        const frame = vi.fn(() => {
            loop.stop();
            return true;
        });
        loop.wake(frame);
        expect(fake.run(16)).toBe(1);
        expect(fake.size).toBe(0);
        const next = vi.fn(() => false);
        expect(loop.wake(next)).toBe(true);
        expect(fake.run(32)).toBe(1);
        expect(next).toHaveBeenCalledTimes(1);
        loop.dispose();
    });
});

describe('createFrameLoop：参数', () => {
    it('options 不是对象、onFrame 不是函数、没有 rAF：结构化报错', () => {
        expectHostError(() => createFrameLoop(null as never), 'loop.options', 'options');
        const loop = createFrameLoop(createFakeRaf());
        expectHostError(() => loop.wake(undefined as never), 'loop.frame', 'onFrame');
        // 这个文件跑在 node 环境里：不注入就是没有 rAF。
        expectHostError(() => createFrameLoop().wake(() => true), 'loop.noRaf', 'raf');
    });
});
