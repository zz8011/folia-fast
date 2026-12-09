// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { SongResult } from '@/types';
import { resolveNextUpTrack } from '@/components/app/overlays/now-playing-toast/resolveNextUpTrack';
import { useStageTrackPill, type StageTrackPillDeps } from '@/components/app/overlays/now-playing-toast/useStageTrackPill';
import { mountHook } from '../../helpers/probe';

// test/unit/app/overlays/now-playing-toast/useStageTrackPill.test.ts — 「正在播放」卡片与曲末倒计时的取数：此刻能不能上屏、自然结束会切到哪一首、混合期间报的是画面上那一首的后继。

const mocks = vi.hoisted(() => ({ suiteId: vi.fn((): string => 'grid') }));

vi.mock('@/library/app/librarySuiteChoice', () => ({
    useActiveLibrarySuiteId: mocks.suiteId,
    isWallLibrarySuite: (suiteId: string) => suiteId === 'bravais',
}));
vi.mock('@/components/app/overlays/now-playing-toast/resolveNextUpTrack', async (importOriginal) => {
    const actual = await importOriginal<{ resolveNextUpTrack: typeof resolveNextUpTrack }>();
    return { ...actual, resolveNextUpTrack: vi.fn(actual.resolveNextUpTrack) };
});

const song = (id: number): SongResult => ({
    id, name: `Track ${id}`, artists: [], album: { id: 1, name: 'Album' }, durationMs: 1000,
} as SongResult);
const queue = [song(1), song(2), song(3)];
let deps: StageTrackPillDeps;

beforeEach(() => {
    mocks.suiteId.mockReturnValue('grid');
    deps = {
        stageTrackPillMode: 'always',
        currentView: 'player',
        stageTrackPillOnHome: false,
        playQueue: queue,
        currentSong: queue[1],
        effectiveLoopMode: 'off',
        isFmMode: false,
        isNowPlayingStageActive: false,
        displaySong: null,
        isShowingTail: false,
    };
});

afterEach(() => {
    vi.clearAllMocks();
});

describe('useStageTrackPill', () => {
    it('the card may show on the player page and on Lattice; on the home page only when asked for, or because that page is a wall', () => {
        const probe = mountHook(() => useStageTrackPill(deps));
        expect(probe.last().stageTrackPillOnScreen).toBe(true);

        deps = { ...deps, currentView: 'lattice' };
        probe.rerender();
        expect(probe.last().stageTrackPillOnScreen).toBe(true);

        deps = { ...deps, currentView: 'home' };
        probe.rerender();
        expect(probe.last().stageTrackPillOnScreen).toBe(false);

        deps = { ...deps, stageTrackPillOnHome: true };
        probe.rerender();
        expect(probe.last().stageTrackPillOnScreen).toBe(true);

        deps = { ...deps, stageTrackPillOnHome: false };
        mocks.suiteId.mockReturnValue('bravais');
        probe.rerender();
        expect(probe.last().stageTrackPillOnScreen).toBe(true);

        deps = { ...deps, stageTrackPillMode: 'never', currentView: 'player' };
        probe.rerender();
        expect(probe.last().stageTrackPillOnScreen).toBe(false);
    });

    it('a plain track end announces the queue successor, the queue head when the song is not in the queue or the list wraps', () => {
        const probe = mountHook(() => useStageTrackPill(deps));
        expect(probe.last().nextUpTrack).toBe(queue[2]);

        deps = { ...deps, currentSong: song(9) };
        probe.rerender();
        expect(probe.last().nextUpTrack).toBe(queue[0]);

        deps = { ...deps, currentSong: queue[2], effectiveLoopMode: 'all' };
        probe.rerender();
        expect(probe.last().nextUpTrack).toBe(queue[0]);

        deps = { ...deps, effectiveLoopMode: 'off' };
        probe.rerender();
        expect(probe.last().nextUpTrack).toBeNull();
    });

    it('nothing is announced for a single loop, a stage track, an empty queue or no song', () => {
        const nextUp = (patch: Partial<StageTrackPillDeps>) => {
            deps = { ...deps, ...patch };
            probe.rerender();
            return probe.last().nextUpTrack;
        };
        const probe = mountHook(() => useStageTrackPill(deps));

        expect(nextUp({ effectiveLoopMode: 'one' })).toBeNull();
        expect(nextUp({ effectiveLoopMode: 'off', isNowPlayingStageActive: true })).toBeNull();
        expect(nextUp({ isNowPlayingStageActive: false, playQueue: [] })).toBeNull();
        expect(nextUp({ playQueue: queue, currentSong: null })).toBeNull();
    });

    it('on private FM the last song has nothing to preview, since what follows is still to be fetched', () => {
        const probe = mountHook(() => useStageTrackPill(deps));

        deps = { ...deps, isFmMode: true, currentSong: queue[0] };
        probe.rerender();
        expect(probe.last().nextUpTrack).toBe(queue[1]);

        deps = { ...deps, currentSong: queue[2] };
        probe.rerender();
        expect(probe.last().nextUpTrack).toBeNull();
    });

    it('while a blend holds the picture the card announces the successor of the song still on screen, never of the one the queue already moved to', () => {
        const probe = mountHook(() => useStageTrackPill(deps));

        deps = { ...deps, isShowingTail: true, displaySong: queue[0], currentSong: queue[2] };
        probe.rerender();
        expect(probe.last().stageNextUpTrack).toBe(queue[1]);
        expect(probe.last().nextUpTrack).toBeNull();

        // 那一首不在队列里：队列在混合期间动过，宁可不报。
        deps = { ...deps, displaySong: song(9) };
        probe.rerender();
        expect(probe.last().stageNextUpTrack).toBeNull();

        deps = { ...deps, isShowingTail: false };
        probe.rerender();
        expect(probe.last().stageNextUpTrack).toBe(probe.last().nextUpTrack);
    });

    it('the next-up is worked out again only when what it reads changes', () => {
        const probe = mountHook(() => useStageTrackPill(deps));
        const calls = () => vi.mocked(resolveNextUpTrack).mock.calls.length;
        expect(calls()).toBe(1);

        probe.rerender();
        expect(calls()).toBe(1);

        deps = { ...deps, playQueue: [...queue] };
        probe.rerender();
        expect(calls()).toBe(2);

        deps = { ...deps, isFmMode: true };
        probe.rerender();
        expect(calls()).toBe(3);
    });
});
