// @vitest-environment jsdom
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { motionValue, type MotionValue } from 'framer-motion';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useVisualizerSongCommit, type VisualizerSongCommit } from '../../../src/components/visualizer/songHandover';
import type { Line } from '../../../src/types';

// test/unit/visualizer/songHandoverWatch.test.ts
// useVisualizerSongCommit 的守望循环（纯判定在 songHandover.test.ts）：一帧一帧地问，定了就停，
// 卸载之后迟到的回调既不提交也不再排帧。

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const required = <T>(value: T | undefined): T => {
    if (value === undefined) throw new Error('缺了应有的值');
    return value;
};

const line: Line = { id: 'line-a', startTime: 0, endTime: 4, fullText: 'a', words: [], isChorus: false };

let committed: VisualizerSongCommit;

const Probe = ({ seed, lines, currentTime }: { seed: string; lines: Line[]; currentTime: MotionValue<number> }) => {
    committed = useVisualizerSongCommit({ seed, lines, currentTime });
    return null;
};

let root: Root;
let host: HTMLDivElement;
let frames: Map<number, FrameRequestCallback>;

const mount = (seed: string, lines: Line[], currentTime: MotionValue<number>) => act(() => {
    root.render(createElement(Probe, { seed, lines, currentTime }));
});
/** 像浏览器的一帧那样把排着的回调一起跑掉。 */
const tick = (nowMs: number) => act(() => {
    const callbacks = [...frames.values()];
    frames.clear();
    for (const callback of callbacks) callback(nowMs);
});

beforeEach(() => {
    frames = new Map();
    let handle = 0;
    vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => {
        handle += 1;
        frames.set(handle, callback);
        return handle;
    });
    vi.stubGlobal('cancelAnimationFrame', (id: number) => frames.delete(id));
    host = document.createElement('div');
    document.body.append(host);
    root = createRoot(host);
});

afterEach(() => {
    act(() => root.unmount());
    host.remove();
    vi.unstubAllGlobals();
});

describe('useVisualizerSongCommit 的守望循环', () => {
    it('一帧一帧地问，定了就停，之后不再排帧', () => {
        const currentTime = motionValue(0.5);
        mount('song-a', [], currentTime);
        expect(frames.size).toBe(1);
        tick(16);
        expect(committed.isInstrumental).toBe(false);
        expect(frames.size).toBe(1);
        currentTime.set(2.5);
        tick(32);
        expect(committed.isInstrumental).toBe(true);
        expect(committed.lines).toEqual([]);
        expect(frames.size).toBe(0);
    });

    it('卸载之后迟到的回调不再排帧', () => {
        const currentTime = motionValue(0.5);
        mount('song-a', [], currentTime);
        const late = required([...frames.values()][0]);
        act(() => root.unmount());
        expect(frames.size).toBe(0);
        late(16);
        expect(frames.size).toBe(0);
        expect(committed.isInstrumental).toBe(false);
    });

    it('歌词到了就当场提交，守望跟着停；它迟到的回调不再提交', () => {
        const currentTime = motionValue(0.5);
        mount('song-a', [], currentTime);
        expect(frames.size).toBe(1);
        const late = required([...frames.values()][0]);
        mount('song-a', [line], currentTime);
        expect(committed.lines).toEqual([line]);
        expect(committed.isInstrumental).toBe(false);
        expect(frames.size).toBe(0);
        const settled = committed;
        act(() => {
            currentTime.set(2.5);
            late(32);
        });
        expect(committed).toBe(settled);
        expect(frames.size).toBe(0);
    });
});
