// @vitest-environment jsdom
import { act } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from 'vitest';
import type { WallHandoffHomePeer, WallHandoffSession } from '@/stores/useWallHandoffStore';
import { useWallHandoffStore } from '@/stores/useWallHandoffStore';
import { useLibraryPlayerOcclusionStore } from '@/stores/useLibraryPlayerOcclusionStore';
import { useWallHandoffLayers, type WallHandoffLayersDeps, type WallHandoffLayersState } from '@/components/app/wall-layers/useWallHandoffLayers';
import { mountHook, type HookProbe } from '../helpers/probe';

// test/unit/app/wall-layers/useWallHandoffLayers.test.ts — 首页层与 Lattice 两面墙怎么摆：首页层何时整个卸掉、翻牌交接期间留不留、visualizer 何时卸掉何时垫着、Lattice 何时预取。

const mocks = vi.hoisted(() => ({
    loadLattice: vi.fn(),
    useWallHandoffDirector: vi.fn(),
    useMorphKeepsHost: vi.fn((): boolean => false),
}));

vi.mock('@/components/app/lattice/latticeLoader', () => ({ loadLattice: mocks.loadLattice }));
vi.mock('@/components/app/presentation/wallHandoffDirector', () => ({ useWallHandoffDirector: mocks.useWallHandoffDirector }));
vi.mock('@/components/collectionFlight', () => ({ useMorphKeepsHost: mocks.useMorphKeepsHost }));

const owner = { suiteId: 'suite' };
const peer: WallHandoffHomePeer = { canHandoff: () => true, seeThrough: () => true, reduced: () => false };
const session = (patch: Partial<WallHandoffSession> = {}): WallHandoffSession => ({
    id: 1,
    direction: 'to-lattice',
    mode: 'flip',
    phase: 'closing',
    homeReady: true,
    latticeReady: false,
    origin: null,
    startedAt: 1,
    seeThrough: true,
    align: null,
    timing: { waveMs: 700, fadeMs: 300, openMs: 400, closeTimeoutMs: 1200, waitTimeoutMs: 1200 },
    ...patch,
});
const up = { isUp: true, fadesIn: false, hasWallLeft: true };
const occlusion = useLibraryPlayerOcclusionStore.getState;

let deps: WallHandoffLayersDeps;
let setIsHomeFullyHidden: Mock<(next: boolean) => void>;
let probe: HookProbe<WallHandoffLayersState> | null = null;

const mount = () => {
    probe = mountHook(() => useWallHandoffLayers(deps));
    return probe;
};
const tick = (ms: number) => {
    act(() => { vi.advanceTimersByTime(ms); });
};
const reportOccluding = (occludes: boolean) => {
    act(() => { occlusion().report(owner, occludes); });
};

beforeEach(() => {
    vi.useFakeTimers();
    setIsHomeFullyHidden = vi.fn<(next: boolean) => void>();
    deps = {
        currentView: 'home',
        isSettingsModalOpen: false,
        isPanelOpen: false,
        visualizerAroundWall: up,
        setIsHomeFullyHidden,
    };
    useWallHandoffStore.setState({ session: null, homePeer: null, latticePeer: null });
    occlusion().mount(owner);
});

afterEach(() => {
    probe?.unmount();
    probe = null;
    occlusion().release(owner);
    vi.useRealTimers();
    vi.clearAllMocks();
});

describe('useWallHandoffLayers', () => {
    it('the home page is interactive and shown; under the settings window it is shown but not interactive; under a panel it is neither', () => {
        occlusion().reportBackdrop(owner, { lyrics: false, blur: true });
        const view = mount();
        expect(mocks.useWallHandoffDirector).toHaveBeenCalledOnce();
        expect(view.last()).toMatchObject({
            shouldShowHomeSurface: true,
            isHomeSurfaceRevealed: true,
            shouldMountVisualizer: true,
            blursVisualizerBackdrop: true,
        });
        expect(setIsHomeFullyHidden).toHaveBeenCalledWith(false);

        deps = { ...deps, isSettingsModalOpen: true };
        view.rerender();
        expect(view.last()).toMatchObject({ shouldShowHomeSurface: false, isHomeSurfaceRevealed: true, blursVisualizerBackdrop: true });

        deps = { ...deps, isPanelOpen: true };
        view.rerender();
        expect(view.last()).toMatchObject({ shouldShowHomeSurface: false, isHomeSurfaceRevealed: false, blursVisualizerBackdrop: false });
        expect(mocks.loadLattice).not.toHaveBeenCalled();
    });

    it('leaving the home page takes it fully down once its fade is over; coming back first, or unmounting, drops that', () => {
        const timesHidden = () => setIsHomeFullyHidden.mock.calls.filter(([hidden]) => hidden === true).length;
        const view = mount();
        expect(setIsHomeFullyHidden).toHaveBeenCalledWith(false);

        deps = { ...deps, currentView: 'player' };
        view.rerender();
        tick(349);
        expect(timesHidden()).toBe(0);

        deps = { ...deps, currentView: 'home' };
        view.rerender();
        tick(350);
        expect(timesHidden()).toBe(0);

        deps = { ...deps, currentView: 'player' };
        view.rerender();
        tick(350);
        expect(timesHidden()).toBe(1);
        expect(setIsHomeFullyHidden).toHaveBeenLastCalledWith(true);

        deps = { ...deps, currentView: 'lattice' };
        view.rerender();
        view.unmount();
        probe = null;
        tick(350);
        expect(timesHidden()).toBe(1);
    });

    it('a handoff into Lattice keeps the home layer mounted and shown under the wall, and has Lattice fetched ahead once the wall can hand off', () => {
        useWallHandoffStore.setState({ session: session(), homePeer: peer });
        deps = { ...deps, currentView: 'lattice' };
        const view = mount();

        expect(view.last().wallHandoff).toMatchObject({ keepsHome: true, keepsLattice: false, active: true });
        expect(view.last().isHomeSurfaceRevealed).toBe(true);
        expect(setIsHomeFullyHidden).toHaveBeenCalledWith(false);
        tick(1499);
        expect(mocks.loadLattice).not.toHaveBeenCalled();
        tick(1);
        expect(mocks.loadLattice).toHaveBeenCalledOnce();
        tick(5000);
        expect(mocks.loadLattice).toHaveBeenCalledOnce();
        tick(350);
        expect(setIsHomeFullyHidden).toHaveBeenCalledOnce();
    });

    it('the prefetch is dropped when the wall stops being able to hand off, or the layers unmount, before it is due', () => {
        useWallHandoffStore.setState({ homePeer: peer });
        const view = mount();
        tick(1000);
        act(() => { useWallHandoffStore.setState({ homePeer: null }); });
        tick(1000);
        expect(mocks.loadLattice).not.toHaveBeenCalled();

        act(() => { useWallHandoffStore.setState({ homePeer: peer }); });
        view.unmount();
        probe = null;
        tick(2000);
        expect(mocks.loadLattice).not.toHaveBeenCalled();
    });

    it('the window still open during the handoff keeps the visualizer up under Lattice until the flip starts', () => {
        useWallHandoffStore.setState({ session: session() });
        deps = { ...deps, currentView: 'lattice', visualizerAroundWall: { ...up, isUp: false, hasWallLeft: false } };
        const view = mount();
        expect(view.last().shouldMountVisualizer).toBe(true);

        act(() => { useWallHandoffStore.setState({ session: session({ phase: 'flipping' }) }); });
        expect(view.last().shouldMountVisualizer).toBe(false);

        act(() => { useWallHandoffStore.setState({ session: session({ direction: 'from-lattice', phase: 'flipping' }) }); });
        expect(view.last().wallHandoff).toMatchObject({ keepsHome: false, keepsLattice: true, keepsVisualizer: true });
        expect(view.last().shouldMountVisualizer).toBe(true);
    });

    it('under Lattice the visualizer is down and comes back once the wall has left; an opaque home wall takes it down only once its paint has settled', () => {
        deps = { ...deps, currentView: 'lattice' };
        const view = mount();
        expect(view.last().shouldMountVisualizer).toBe(false);

        // 离开 Lattice：墙的退场没放完，visualizer 先不装回。
        deps = { ...deps, currentView: 'player', visualizerAroundWall: { ...up, isUp: false } };
        view.rerender();
        expect(view.last().shouldMountVisualizer).toBe(false);

        deps = { ...deps, visualizerAroundWall: up };
        view.rerender();
        expect(view.last().shouldMountVisualizer).toBe(true);

        deps = { ...deps, currentView: 'home' };
        view.rerender();
        reportOccluding(true);
        tick(299);
        expect(view.last().shouldMountVisualizer).toBe(true);
        tick(1);
        expect(view.last().shouldMountVisualizer).toBe(false);

        // 面板一盖住首页，或墙不再遮挡，立刻装回。
        deps = { ...deps, isPanelOpen: true };
        view.rerender();
        expect(view.last().shouldMountVisualizer).toBe(true);

        deps = { ...deps, isPanelOpen: false };
        view.rerender();
        expect(view.last().shouldMountVisualizer).toBe(true);
        tick(300);
        expect(view.last().shouldMountVisualizer).toBe(false);

        reportOccluding(false);
        expect(view.last().shouldMountVisualizer).toBe(true);
    });

    it('the blur behind the home wall is only on while the wall is shown and the stage reports it', () => {
        const view = mount();
        expect(view.last().blursVisualizerBackdrop).toBe(false);

        act(() => { occlusion().reportBackdrop(owner, { lyrics: false, blur: true }); });
        expect(view.last().blursVisualizerBackdrop).toBe(true);

        deps = { ...deps, isPanelOpen: true };
        view.rerender();
        expect(view.last().blursVisualizerBackdrop).toBe(false);
    });

    it('a collection page flying back to its tile keeps the home layer up under the wall until the flight is over', () => {
        mocks.useMorphKeepsHost.mockReturnValue(true);
        deps = { ...deps, currentView: 'lattice', visualizerAroundWall: { ...up, isUp: false, hasWallLeft: false } };
        const view = mount();

        expect(view.last()).toMatchObject({ holdsHomeForFlight: true, isHomeSurfaceRevealed: true, shouldShowHomeSurface: false });
        expect(setIsHomeFullyHidden).toHaveBeenCalledWith(false);
        tick(350);
        expect(setIsHomeFullyHidden).toHaveBeenCalledOnce();
    });
});
