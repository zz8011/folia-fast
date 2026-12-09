// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useOutputGainSync, type OutputGainSyncDeps } from '@/components/app/playback/useOutputGainSync';
import { mountHook } from '../helpers/probe';

// test/unit/app/playback/useOutputGainSync.test.ts — 目标音量写到输出：有 gain 节点和 AudioContext 时走 WebAudio（可带平滑），否则直接写到音频元素上并带上静音。

let audio: { volume: number; muted: boolean };
let gain: { gain: { setValueAtTime: ReturnType<typeof vi.fn>; setTargetAtTime: ReturnType<typeof vi.fn> } };
let context: { currentTime: number };

const makeDeps = (patch: Partial<OutputGainSyncDeps> = {}): OutputGainSyncDeps => ({
    audioRef: { current: audio } as unknown as OutputGainSyncDeps['audioRef'],
    audioContextRef: { current: context } as unknown as OutputGainSyncDeps['audioContextRef'],
    gainNodeRef: { current: gain } as unknown as OutputGainSyncDeps['gainNodeRef'],
    isMuted: false,
    ...patch,
});

beforeEach(() => {
    audio = { volume: 0, muted: true };
    gain = { gain: { setValueAtTime: vi.fn(), setTargetAtTime: vi.fn() } };
    context = { currentTime: 12.5 };
});

afterEach(() => {
    vi.clearAllMocks();
});

describe('useOutputGainSync', () => {
    it('with a gain node and a context the volume goes through WebAudio: smoothed by default, set at once when asked', () => {
        const probe = mountHook(() => useOutputGainSync(makeDeps()));

        probe.last()(0.5);
        expect(gain.gain.setTargetAtTime).toHaveBeenCalledWith(0.5, 12.5, 0.015);
        expect(gain.gain.setValueAtTime).not.toHaveBeenCalled();

        probe.last()(0.25, 0);
        probe.last()(0.3, -1);
        expect(gain.gain.setValueAtTime).toHaveBeenCalledTimes(2);
        expect(gain.gain.setValueAtTime).toHaveBeenLastCalledWith(0.3, 12.5);
        expect(gain.gain.setTargetAtTime).toHaveBeenCalledOnce();
    });

    it('on that route the element itself is left at full volume and unmuted, whatever the mute flag says', () => {
        const probe = mountHook(() => useOutputGainSync(makeDeps({ isMuted: true })));

        probe.last()(0.5);
        expect(audio).toEqual({ volume: 1, muted: false });
    });

    it('without both the node and the context the volume is written to the element, with the mute flag', () => {
        let deps = makeDeps({ gainNodeRef: { current: null }, isMuted: true });
        const probe = mountHook(() => useOutputGainSync(deps));

        probe.last()(0.5);
        expect(audio).toEqual({ volume: 0.5, muted: true });
        expect(gain.gain.setValueAtTime).not.toHaveBeenCalled();
        expect(gain.gain.setTargetAtTime).not.toHaveBeenCalled();

        deps = makeDeps({ audioContextRef: { current: null } });
        probe.rerender();
        probe.last()(0.2);
        expect(audio).toEqual({ volume: 0.2, muted: false });
        expect(gain.gain.setValueAtTime).not.toHaveBeenCalled();
    });

    it('nothing to write to: with no element the volume is dropped without a word', () => {
        const probe = mountHook(() => useOutputGainSync(makeDeps({ audioRef: { current: null }, gainNodeRef: { current: null } })));

        expect(() => probe.last()(0.5)).not.toThrow();
    });

    it('the volume is kept inside the media range', () => {
        const probe = mountHook(() => useOutputGainSync(makeDeps()));

        probe.last()(2);
        expect(gain.gain.setTargetAtTime).toHaveBeenLastCalledWith(1, 12.5, 0.015);
        probe.last()(-1);
        expect(gain.gain.setTargetAtTime).toHaveBeenLastCalledWith(0, 12.5, 0.015);
    });

    it('the same function for the same mute flag, a new one when the flag flips', () => {
        let deps = makeDeps();
        const probe = mountHook(() => useOutputGainSync(deps));
        const first = probe.last();

        probe.rerender();
        expect(probe.last()).toBe(first);

        // 只翻静音标志、引用对象原样不动：静音会变，函数就得换一个。
        deps = { ...deps, isMuted: true };
        probe.rerender();
        const muted = probe.last();
        expect(muted).not.toBe(first);

        deps = { ...deps, isMuted: false };
        probe.rerender();
        expect(probe.last()).not.toBe(first);
        expect(probe.last()).not.toBe(muted);
    });
});
