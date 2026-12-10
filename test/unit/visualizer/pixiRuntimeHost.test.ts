// @vitest-environment jsdom
import { act, createElement, useRef } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from 'vitest';
import { useVisualizerPixiHost, type VisualizerPixiHostOptions } from '../../../src/components/visualizer/pixi/pixiRuntimeHost';
import { FirstFrameContext } from '../../../src/components/visualizer/styleTransition/firstFrame';

// test/unit/visualizer/pixiRuntimeHost.test.ts
// useVisualizerPixiHost 排的那一帧（运行时建好以后报首帧）：只排一帧、跑过就完；卸载时取消；
// 运行时还没建好就卸载的，迟到的运行时直接销毁，一帧也不排。

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

type Runtime = { id: string };
/** 探针自己建 hostRef，其余原样交给 hook。 */
type Options = Omit<VisualizerPixiHostOptions<Runtime, string>, 'hostRef'>;

/** 最小宿主：一个挂运行时的 div，别的什么都不做。 */
const Harness = ({ options }: { options: Options }) => {
    const hostRef = useRef<HTMLDivElement | null>(null);
    useVisualizerPixiHost({ ...options, hostRef });
    return createElement('div', { ref: hostRef });
};

const required = <T>(value: T | undefined): T => {
    if (value === undefined) throw new Error('缺了应有的值');
    return value;
};

const stable = (): Options => ({
    label: 'Probe',
    rebuildKey: [],
    song: 'song-a',
    create: async () => ({ id: 'runtime' }),
    swap: () => undefined,
    destroy: () => undefined,
});

let root: Root;
let host: HTMLDivElement;
let frames: Map<number, FrameRequestCallback>;
let drawn: Mock<() => void>;

const mount = (options: Options) => act(() => {
    root.render(createElement(FirstFrameContext.Provider, { value: { claim: () => undefined, drawn } }, createElement(Harness, { options })));
});
/** create 的 promise 落地、它的 then 跑完所需的微任务。 */
const settle = async () => {
    for (let turn = 0; turn < 6; turn += 1) await Promise.resolve();
};
/** 像浏览器的一帧那样把排着的回调跑掉；跑过的帧不再留在队列里。 */
const tick = (nowMs: number) => {
    const callbacks = [...frames.values()];
    frames.clear();
    for (const callback of callbacks) callback(nowMs);
};

beforeEach(() => {
    frames = new Map();
    let handle = 0;
    vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => {
        handle += 1;
        frames.set(handle, callback);
        return handle;
    });
    vi.stubGlobal('cancelAnimationFrame', (id: number) => frames.delete(id));
    drawn = vi.fn<() => void>();
    host = document.createElement('div');
    document.body.append(host);
    root = createRoot(host);
});

afterEach(() => {
    act(() => root.unmount());
    host.remove();
    vi.unstubAllGlobals();
});

describe('useVisualizerPixiHost 的首帧', () => {
    it('运行时建好后排一帧报首帧，只排一帧', async () => {
        const create = vi.fn(async () => ({ id: 'runtime' }));
        mount({ ...stable(), create });
        expect(frames.size).toBe(0);
        await act(settle);
        expect(create).toHaveBeenCalledTimes(1);
        expect(frames.size).toBe(1);
        expect(drawn).not.toHaveBeenCalled();
        tick(16);
        expect(drawn).toHaveBeenCalledTimes(1);
        expect(frames.size).toBe(0);
    });

    it('那一帧还没跑就卸载：取消它，首帧不再报', async () => {
        mount(stable());
        await act(settle);
        expect(frames.size).toBe(1);
        await act(async () => root.unmount());
        expect(frames.size).toBe(0);
        expect(drawn).not.toHaveBeenCalled();
    });

    it('运行时建好之前卸载：迟到的运行时被销毁，一帧也不排', async () => {
        let finish: ((runtime: Runtime) => void) | undefined;
        const create = () => new Promise<Runtime>((resolve) => {
            finish = resolve;
        });
        const destroy = vi.fn();
        mount({ ...stable(), create, destroy });
        await act(async () => root.unmount());
        await act(async () => {
            required(finish)({ id: 'late' });
            await settle();
        });
        expect(destroy).toHaveBeenCalledTimes(1);
        expect(destroy).toHaveBeenCalledWith({ id: 'late' });
        expect(frames.size).toBe(0);
        expect(drawn).not.toHaveBeenCalled();
    });
});
