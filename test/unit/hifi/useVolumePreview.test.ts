// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// test/unit/hifi/useVolumePreview.test.ts
// App 的音量预览（src/components/app/hifi/useVolumePreview.ts）：拖动过程中每一帧把音量送到 Web 增益节点、
// 外部播放器，以及 HiFi 路线上开了软件音量时的 mpv；同一帧里的多次拖动合成一次；没有增益节点时退回元素音量。

vi.mock('@/services/onlineMusic/externalPlayback', async (importOriginal) => {
    const actual = await importOriginal<object>();
    return { ...actual, previewExternalPlaybackVolume: vi.fn() };
});

const { useVolumePreview } = await import('@/components/app/hifi/useVolumePreview');
const { usePlaybackStore } = await import('@/stores/usePlaybackStore');
const { useHifiSettingsStore, selectHifiEngineConfig } = await import('@/stores/useHifiSettingsStore');
const { hifiEngine } = await import('@/services/hifi/hifiEngine');
const { previewExternalPlaybackVolume } = await import('@/services/onlineMusic/externalPlayback');

type Refs = Parameters<typeof useVolumePreview>[0];

const makeRefs = (isMuted = false): Refs => ({
    audioRef: { current: null },
    audioContextRef: { current: null },
    gainNodeRef: { current: null },
    volumePreviewFrameRef: { current: null },
    pendingVolumePreviewRef: { current: null },
    isMuted,
});

const makeAudio = () => {
    const element = document.createElement('audio');
    document.body.appendChild(element);
    return element;
};

const makeGainGraph = () => {
    const setTargetAtTime = vi.fn();
    const setValueAtTime = vi.fn();
    const gain = { gain: { setTargetAtTime, setValueAtTime } } as unknown as GainNode;
    const context = { currentTime: 12.5 } as unknown as AudioContext;
    return { gain, context, setTargetAtTime, setValueAtTime };
};

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
let root: Root | null = null;
let frames: FrameRequestCallback[] = [];

const flushFrame = () => {
    const pending = frames;
    frames = [];
    act(() => pending.forEach((callback) => callback(16)));
};

/** 挂上 hook，交回最新的两个回调；`rerender` 换一份 refs 再渲染。 */
const mount = (refs: Refs) => {
    let latest: ReturnType<typeof useVolumePreview> | null = null;
    function Probe({ input }: { input: Refs }) {
        latest = useVolumePreview(input);
        return null;
    }
    root = createRoot(document.createElement('div'));
    act(() => root!.render(React.createElement(Probe, { input: refs })));
    const read = () => latest!;
    const rerender = (next: Refs) => act(() => root!.render(React.createElement(Probe, { input: next })));
    return { read, rerender };
};

beforeEach(() => {
    frames = [];
    vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => {
        frames.push(callback);
        return frames.length;
    });
    usePlaybackStore.setState({ playbackRoute: 'web' });
    useHifiSettingsStore.setState({ enabled: true, softwareVolume: false });
    vi.mocked(previewExternalPlaybackVolume).mockReset();
    vi.spyOn(hifiEngine, 'configure').mockResolvedValue(undefined);
});

afterEach(() => {
    if (root) act(() => root!.unmount());
    root = null;
    document.body.innerHTML = '';
    usePlaybackStore.setState({ playbackRoute: 'web' });
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
});

describe('syncOutputGain', () => {
    it('drives the gain node with the app clock while there is one, and leaves the element at full volume, unmuted', () => {
        const refs = makeRefs(true);
        const graph = makeGainGraph();
        const element = makeAudio();
        element.volume = 0.2;
        element.muted = true;
        refs.gainNodeRef.current = graph.gain;
        refs.audioContextRef.current = graph.context;
        refs.audioRef.current = element;
        const { read } = mount(refs);

        act(() => read().syncOutputGain(0.8));

        // 0.015 is the default smoothing.
        expect(graph.setTargetAtTime).toHaveBeenCalledOnce();
        expect(graph.setTargetAtTime).toHaveBeenCalledWith(0.8, 12.5, 0.015);
        expect(element.volume).toBe(1);
        expect(element.muted).toBe(false);
    });

    it('sets the value at once when asked for no smoothing', () => {
        const refs = makeRefs();
        const graph = makeGainGraph();
        refs.gainNodeRef.current = graph.gain;
        refs.audioContextRef.current = graph.context;
        const { read } = mount(refs);

        act(() => read().syncOutputGain(0.5, 0));

        expect(graph.setValueAtTime).toHaveBeenCalledOnce();
        expect(graph.setValueAtTime).toHaveBeenCalledWith(0.5, 12.5);
        expect(graph.setTargetAtTime).not.toHaveBeenCalled();
    });

    it('clamps what it is given to a media level', () => {
        const refs = makeRefs();
        const graph = makeGainGraph();
        refs.gainNodeRef.current = graph.gain;
        refs.audioContextRef.current = graph.context;
        const { read } = mount(refs);

        act(() => {
            read().syncOutputGain(2);
            read().syncOutputGain(-1);
        });

        expect(graph.setTargetAtTime.mock.calls.map(([level]) => level)).toEqual([1, 0]);
    });

    it('falls back to the element while only half of the gain graph exists, and keeps the mute then', () => {
        const refs = makeRefs(true);
        const graph = makeGainGraph();
        const element = makeAudio();
        refs.audioRef.current = element;
        refs.audioContextRef.current = graph.context;
        const { read } = mount(refs);

        act(() => read().syncOutputGain(0.4));

        expect(graph.setTargetAtTime).not.toHaveBeenCalled();
        expect(element.volume).toBe(0.4);
        expect(element.muted).toBe(true);
    });

    it('clears the element mute on the fallback when the app is not muted', () => {
        const refs = makeRefs(false);
        const element = makeAudio();
        element.muted = true;
        refs.audioRef.current = element;
        const { read } = mount(refs);

        act(() => read().syncOutputGain(0.4));

        expect(element.volume).toBe(0.4);
        expect(element.muted).toBe(false);
    });

    it('tolerates having nothing to write, smoothed or not', () => {
        const { read } = mount(makeRefs(false));

        expect(() => act(() => read().syncOutputGain(0.4))).not.toThrow();
        expect(() => act(() => read().syncOutputGain(0.4, 0))).not.toThrow();
    });
});

describe('handlePreviewVolume', () => {
    it('applies the newest dragged level once per frame, and only once the frame runs', () => {
        const refs = makeRefs();
        const graph = makeGainGraph();
        refs.gainNodeRef.current = graph.gain;
        refs.audioContextRef.current = graph.context;
        const { read } = mount(refs);

        act(() => {
            read().handlePreviewVolume(0.2);
            read().handlePreviewVolume(0.5);
            read().handlePreviewVolume(0.7);
        });
        expect(frames).toHaveLength(1);
        expect(graph.setTargetAtTime).not.toHaveBeenCalled();
        expect(previewExternalPlaybackVolume).not.toHaveBeenCalled();

        flushFrame();

        expect(graph.setTargetAtTime).toHaveBeenCalledOnce();
        expect(graph.setTargetAtTime).toHaveBeenCalledWith(0.7, 12.5, 0.015);
        expect(previewExternalPlaybackVolume).toHaveBeenCalledOnce();
        expect(previewExternalPlaybackVolume).toHaveBeenCalledWith(0.7);
        expect(refs.volumePreviewFrameRef.current).toBeNull();

        // The frame is spent: the next drag asks for a new one.
        act(() => read().handlePreviewVolume(0.9));
        expect(frames).toHaveLength(1);
    });

    it('configures mpv with the previewed level and the mute, only on the HiFi route with software volume on', async () => {
        const refs = makeRefs(true);
        const graph = makeGainGraph();
        refs.gainNodeRef.current = graph.gain;
        refs.audioContextRef.current = graph.context;
        const { read } = mount(refs);

        usePlaybackStore.setState({ playbackRoute: 'web' });
        useHifiSettingsStore.setState({ softwareVolume: true });
        act(() => read().handlePreviewVolume(0.6));
        flushFrame();
        expect(hifiEngine.configure).not.toHaveBeenCalled();

        usePlaybackStore.setState({ playbackRoute: 'hifi' });
        useHifiSettingsStore.setState({ softwareVolume: false });
        act(() => read().handlePreviewVolume(0.6));
        flushFrame();
        expect(hifiEngine.configure).not.toHaveBeenCalled();
        // The Web engine's gain still follows the drag on HiFi without software volume.
        expect(graph.setTargetAtTime).toHaveBeenCalledTimes(2);

        useHifiSettingsStore.setState({ softwareVolume: true });
        act(() => read().handlePreviewVolume(0.6));
        flushFrame();
        await Promise.resolve();
        expect(hifiEngine.configure).toHaveBeenCalledOnce();
        // The same config the release builds: the level on mpv's curve, plus the mute the callback was built with.
        const config = vi.mocked(hifiEngine.configure).mock.calls[0][0];
        expect(config).toEqual(selectHifiEngineConfig(useHifiSettingsStore.getState(), 0.6, true));
        expect(config).toMatchObject({ volume: Math.cbrt(0.6) * 100, muted: true, softwareVolume: true });
    });

    it('reads the route and the software-volume switch when the frame runs, not when the drag started', () => {
        const refs = makeRefs();
        const graph = makeGainGraph();
        refs.gainNodeRef.current = graph.gain;
        refs.audioContextRef.current = graph.context;
        const { read } = mount(refs);

        act(() => read().handlePreviewVolume(0.6));
        usePlaybackStore.setState({ playbackRoute: 'hifi' });
        useHifiSettingsStore.setState({ softwareVolume: true });
        flushFrame();

        expect(hifiEngine.configure).toHaveBeenCalledOnce();
    });

    it('keeps the mute each callback was built with: a new mute gives new callbacks, the old ones keep the old mute', () => {
        const graph = makeGainGraph();
        const unmuted = makeRefs(false);
        unmuted.gainNodeRef.current = graph.gain;
        unmuted.audioContextRef.current = graph.context;
        const { read, rerender } = mount(unmuted);
        const builtWhileUnmuted = read();

        const muted = makeRefs(true);
        muted.gainNodeRef.current = graph.gain;
        muted.audioContextRef.current = graph.context;
        rerender(muted);
        const builtWhileMuted = read();
        expect(builtWhileMuted.handlePreviewVolume).not.toBe(builtWhileUnmuted.handlePreviewVolume);
        expect(builtWhileMuted.syncOutputGain).not.toBe(builtWhileUnmuted.syncOutputGain);

        usePlaybackStore.setState({ playbackRoute: 'hifi' });
        useHifiSettingsStore.setState({ softwareVolume: true });
        act(() => builtWhileUnmuted.handlePreviewVolume(0.6));
        flushFrame();
        act(() => builtWhileMuted.handlePreviewVolume(0.6));
        flushFrame();

        expect(vi.mocked(hifiEngine.configure).mock.calls.map(([config]) => config.muted)).toEqual([false, true]);
    });

    it('does nothing in the frame when the pending level was taken meanwhile', () => {
        const refs = makeRefs();
        const graph = makeGainGraph();
        refs.gainNodeRef.current = graph.gain;
        refs.audioContextRef.current = graph.context;
        const { read } = mount(refs);

        act(() => read().handlePreviewVolume(0.3));
        refs.pendingVolumePreviewRef.current = null;
        flushFrame();

        expect(graph.setTargetAtTime).not.toHaveBeenCalled();
        expect(previewExternalPlaybackVolume).not.toHaveBeenCalled();
        expect(refs.volumePreviewFrameRef.current).toBeNull();
    });
});
