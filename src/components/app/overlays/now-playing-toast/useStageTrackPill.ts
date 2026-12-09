import { useMemo } from 'react';
import type { SongResult } from '../../../../types';
import type { AppView } from '../../../../stores/useAppViewStore';
import { isWallLibrarySuite, useActiveLibrarySuiteId } from '../../../../library/app/librarySuiteChoice';
import { resolveNextUpTrack } from './resolveNextUpTrack';
import { shouldShowNowPlayingToast } from './nowPlayingToastVisibility';

// src/components/app/overlays/now-playing-toast/useStageTrackPill.ts — 「正在播放」卡片与曲末倒计时的取数：卡片此刻能不能上屏、自然结束会切到哪一首、混合期间报的是哪一首。

export interface StageTrackPillDeps {
    stageTrackPillMode: Parameters<typeof shouldShowNowPlayingToast>[0]['mode'];
    currentView: AppView;
    stageTrackPillOnHome: Parameters<typeof shouldShowNowPlayingToast>[0]['showOnHome'];
    playQueue: SongResult[];
    currentSong: SongResult | null;
    effectiveLoopMode: Parameters<typeof resolveNextUpTrack>[0]['loopMode'];
    isFmMode: boolean;
    isNowPlayingStageActive: boolean;
    displaySong: SongResult | null;
    isShowingTail: boolean;
}

export interface StageTrackPillState {
    stageTrackPillOnScreen: boolean;
    nextUpTrack: SongResult | null;
    /** The track the card shows while announcing a switch: the blend's, or the plain track-end's. */
    stageNextUpTrack: SongResult | null;
}

export const useStageTrackPill = (deps: StageTrackPillDeps): StageTrackPillState => {
    const {
        stageTrackPillMode, currentView, stageTrackPillOnHome, playQueue, currentSong, effectiveLoopMode,
        isFmMode, isNowPlayingStageActive, displaySong, isShowingTail,
    } = deps;

    /**
     * The now playing card is allowed on screen right now.
     *
     * One definition for two readers - the overlay model, which mounts the card, and the track-end
     * countdown below, which is only worth running while something can show its result. The lyrics
     * player and Lattice pages always allow it; the home page is opt-in, and that opt-in is the
     * whole rule: how the app arrived at the home page does not enter into it, so a cold start that
     * lands there and a walk back from another page behave the same.
     */
    const activeLibrarySuiteId = useActiveLibrarySuiteId();
    const stageTrackPillOnScreen = shouldShowNowPlayingToast({
        mode: stageTrackPillMode,
        view: currentView,
        showOnHome: stageTrackPillOnHome,
        // bravais 的墙与 Lattice 同类：卡片在墙上常在，不看「在首页显示」（2026-10-10）。
        homeIsWall: isWallLibrarySuite(activeLibrarySuiteId),
    });

    /**
     * The queue track a plain track-end would advance to, or null when nothing resolvable.
     * Mirrors handleNextTrack's index rules so the preview is always the track that will actually play.
     */
    const nextUpTrack = useMemo(() => resolveNextUpTrack({
        playQueue,
        song: currentSong,
        loopMode: effectiveLoopMode,
        isFmMode,
        isStageActive: isNowPlayingStageActive,
        fallbackToQueueHead: true,
    }), [playQueue, currentSong, effectiveLoopMode, isFmMode, isNowPlayingStageActive]);

    /**
     * The track a running blend is bringing in: the queue successor of the DISPLAYED song.
     * The displayed picture is frozen on the outgoing track for the whole blend, while currentSong
     * advances asynchronously at the arm — reading the successor of the displayed song is correct
     * from the first frame and stays correct until settle. No queue-head fallback here: mid-blend a
     * song missing from the queue means the queue moved under the blend, and guessing would announce
     * a track that is not arriving.
     */
    const blendNextUpTrack = useMemo(() => (isShowingTail ? resolveNextUpTrack({
        playQueue,
        song: displaySong,
        loopMode: effectiveLoopMode,
        isFmMode,
        isStageActive: isNowPlayingStageActive,
    }) : null), [isShowingTail, displaySong, playQueue, effectiveLoopMode, isFmMode, isNowPlayingStageActive]);

    /**
     * The track the card shows while announcing a switch.
     * During a blend the arriving track comes from the queue successor of the displayed
     * (outgoing) song — never from currentSong, which lags the arm by a few async frames and
     * briefly made the card announce the OUTGOING song as "next".
     */
    const stageNextUpTrack = isShowingTail ? blendNextUpTrack : nextUpTrack;

    return { stageTrackPillOnScreen, nextUpTrack, stageNextUpTrack };
};
